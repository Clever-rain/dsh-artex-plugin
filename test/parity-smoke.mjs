import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, readFileSync, existsSync, writeFileSync, appendFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import { createTask, addIntents, recordFact, reportFinding, updateFindingReport, listFindings, addGoals, setConstraints, expandDigest, refreshDigests, claimIntent, finishIntent } from '../model.js'
import { addAssets, listAssets, addTaskScope, untestedAssets, assetCoverage } from '../assets.js'
import { startRecordingProxy, createCertificateAuthority, appendTraffic, searchTraffic, getTraffic, loadTraffic, importSandboxAudit, maybeArchiveTraffic, listTrafficArchives } from '../traffic.js'
import { compileInterceptRules, scanInterceptRules } from '../guard.js'
import { interceptGate, sandboxExecDenial } from '../intercept-gate.js'
import { resolveToolApproval, addHint } from '../model.js'
import { AssetStore, deriveHierarchy } from '../assets.js'
import { writeReportFiles, renderHtmlReport, renderSarif } from '../report.js'
import { overview, plannerView, coverageOf, workerView } from '../views.js'
import { DEFAULTS } from '../config.js'
import { createTools } from '../tools.js'
import { TOOL_NAMES, ROLE_ALLOW, assertPolicyCoverage } from '../policy.js'

const root = mkdtempSync(join(tmpdir(), 'artex-parity-'))
const newTask = (extra = {}) => createTask({
  id: 't-parity', description: 'parity task', goal: '验证原版对齐能力', ownerSession: 'owner', cwd: root, outDir: join(root, 'out'),
  goals: ['找到管理入口'], constraints: ['只读'], mode: 'audit', limits: { maxWorkers: 1, maxRounds: 0, maxStalls: 2, debounceMs: 50, heartbeatMs: 1000 }, ...extra,
})
const exec = { agent: { id: 'owner' } }

/* ---------------------------------------------- 工具注册与角色策略 */
const fakeEngine = {}
const tools = createTools({ engine: fakeEngine, config: DEFAULTS })
const names = tools.map(t => t.name)
assert.equal(names.length, 51, `tool 数=${names.length}`)
assert.deepEqual([...names].sort(), [...TOOL_NAMES].sort(), 'TOOL_NAMES 与注册一致')
assertPolicyCoverage(names)
for (const n of ['artex_add_assets', 'artex_list_assets', 'artex_add_task_scope', 'artex_list_untested_assets', 'artex_set_goals', 'artex_set_constraints', 'artex_steer_work', 'artex_kill_work', 'artex_traffic_search', 'artex_traffic_get', 'artex_list_findings', 'artex_update_finding_report', 'artex_expand_digest', 'artex_export_report', 'artex_resolve_tool_approval', 'artex_goal_met', 'artex_list_facts', 'artex_get_worker_output', 'artex_update_goal', 'artex_delete_goal', 'artex_get_finding_traffic', 'artex_bind_finding_traffic', 'artex_list_companies', 'artex_add_company_scope']) {
  assert.ok(names.includes(n), `缺少工具 ${n}`)
}
assert.ok(ROLE_ALLOW.goals.includes('artex_set_goals'))
assert.ok(ROLE_ALLOW.planner.includes('artex_steer_work') && ROLE_ALLOW.planner.includes('artex_kill_work'))
assert.ok(ROLE_ALLOW.planner.includes('artex_add_task_scope') && ROLE_ALLOW.planner.includes('artex_list_untested_assets'))

/* ---------------------------------------------------------- 资产 / 范围 */
{
  const t = newTask()
  const res = addAssets(t, [
    { type: 'subdomain', name: 'api.example.com' },
    { type: 'subdomain', name: 'API.example.com' }, // 去重
    { type: 'ip', name: '10.0.0.5', attrs: { service: 'http' } },
  ])
  assert.equal(res.length, 3)
  assert.equal(res[1].created, false, '同 key 应去重')
  assert.equal(t.assets.length, 2)
  addTaskScope(t, ['*.example.com', '10.0.0.0/24', 'admin'])
  assert.equal(t.taskScope.length, 3)
  let cov = assetCoverage(t)
  assert.equal(cov.in_scope, 2)
  assert.equal(cov.untested, 2)
  assert.equal(untestedAssets(t).length, 2)
  // 用 done 意图锚定 api.example.com
  const [intentRes] = addIntents(t, [{ summary: '测 api 入口', asset_ids: [1] }])
  const intentId = intentRes.id
  claimIntent(t, intentId, 'work#1')
  finishIntent(t, intentId, { state: 'done', output: '', reason: 'ok', writes: { facts: 0, findings: 0, resources: 0 } })
  assert.deepEqual(untestedAssets(t).map(a => a.key), ['10.0.0.5'])
  cov = assetCoverage(t)
  assert.equal(cov.tested, 1)
  assert.equal(cov.pct, 50)
  assert.equal(listAssets(t, { type: 'ip' }).length, 1)
  assert.ok(plannerView(t).assets?.untested?.length === 1, 'plannerView 应包含未测资产')
  assert.equal(coverageOf(t).assets?.in_scope, 2, 'coverage_report 应包含资产覆盖')
  // 越界资产/资源锚点应报错（graph-ops 校验在引擎层；这里验证 validate 逻辑）
  assert.ok(overview(t, { factsLimit: 5 }).assets?.coverage?.untested === 1)
}

/* ---------------------------------------------------- goals / constraints */
{
  const t = newTask()
  const created = addGoals(t, ['登录后台', '拿到任意文件读'])
  assert.equal(created.length, 2)
  assert.equal(t.goals.length, 3)
  setConstraints(t, ['只测 example.com', '禁止爆破'])
  assert.deepEqual(t.constraints, ['只测 example.com', '禁止爆破'])
}

/* ------------------------------------------------- findings 工作流 + 摘要 */
{
  const t = newTask()
  const f = reportFinding(t, { title: '越权读取', severity: 'high', evidence: 'curl 200', detail: 'detail', intentId: null, trafficRefs: [1, { traffic_id: 2, role: 'proof', note: '证明越权' }], assetIds: [1] })
  assert.equal(f.fid, 'F1')
  assert.deepEqual(f.trafficRefs, [{ traffic_id: 1 }, { traffic_id: 2, role: 'proof', note: '证明越权' }])
  const f2 = reportFinding(t, { title: '第二个发现', severity: 'medium', evidence: 'x' })
  assert.equal(f2.fid, 'F2')
  const upd = updateFindingReport(t, 'F1', { severity: 'critical', detail: '更完整正文', trafficRefs: [{ traffic_id: 3, role: 'baseline' }] })
  assert.equal(upd.ok, true)
  assert.equal(f.severity, 'critical')
  assert.deepEqual(f.trafficRefs, [{ traffic_id: 3, role: 'baseline' }])
  assert.equal(listFindings(t, { status: 'open' }).length, 2)
  assert.equal(listFindings(t, { q: '越权' }).length, 1)
  assert.equal(updateFindingReport(t, 'F9', { title: 'x' }).ok, false)

  // 冷摘要：写入 100 条事实后自动折叠，且仍可用冷事实作成员展开
  for (let i = 0; i < 100; i += 1) recordFact(t, { summary: `fact-${i}`, outcome: 'none' })
  assert.ok(t.digests.length >= 1, '应产生冷摘要')
  const expanded = expandDigest(t, t.digests[0].id)
  assert.ok(expanded.facts.length >= 20, '冷摘要成员应可展开')
  assert.ok(t.facts.length === 100, '折叠只影响视图，不删除事实')
  assert.ok(plannerView(t).digests?.length >= 1, 'plannerView 应包含 digests')
}

/* ------------------------------------------------------- 拦截规则（可配置） */
{
  const rules = compileInterceptRules([
    { id: 'no-nmap', label: '禁止 nmap 全端口扫描', pattern: 'nmap\\s+-p-', tools: ['bash', 'pwsh'], action: 'stop' },
    { id: 'approve-write', label: '写操作需审批', pattern: 'DELETE\\s+/api/', action: 'approve' },
    { id: 'bad', label: '坏正则', pattern: '([', action: 'warn' },
  ], { warn: () => {} })
  assert.equal(rules.length, 2, '坏正则应跳过')
  const hitStop = scanInterceptRules('bash nmap -p- 10.0.0.1', 'bash', rules)
  assert.equal(hitStop.hits.length, 1)
  assert.equal(hitStop.action, 'stop')
  assert.equal(scanInterceptRules('echo hi', 'bash', rules).hits.length, 0)
  assert.equal(scanInterceptRules('nmap -p- 10.0.0.1', 'read', rules).hits.length, 0, 'tools 过滤生效')
  const hitApprove = scanInterceptRules('curl -X DELETE /api/user/1', 'bash', rules)
  assert.equal(hitApprove.action, 'approve')

  // g 标志不能保留 lastIndex：同一规则连续 test 必须每次都命中（否则 stop 规则隔次失效）。
  const gRules = compileInterceptRules([{ id: 'g-flag', label: 'g 标志规则', pattern: '/evil\\.com/g', action: 'stop' }], { warn: () => {} })
  for (let i = 0; i < 3; i += 1) {
    assert.equal(scanInterceptRules('curl http://evil.com/', 'bash', gRules).hits.length, 1, `g 标志规则第 ${i + 1} 次仍应命中`)
  }
}

/* -------------------------------------------------- 记录型流量代理 + 存储 */
{
  const t = newTask()
  const origin = http.createServer((req, res) => { res.writeHead(200, { 'content-type': 'text/plain' }); res.end(`ok ${req.method} ${req.url}`) })
  await new Promise(r => origin.listen(0, '127.0.0.1', r))
  const originPort = origin.address().port
  const originCA = createCertificateAuthority('Parity Origin CA')
  const leaf = originCA.leafFor('127.0.0.1')
  const secure = https.createServer({ key: leaf.key, cert: leaf.cert }, (req, res) => { res.writeHead(200); res.end('{"secret":"yes"}') })
  await new Promise(r => secure.listen(0, '127.0.0.1', r))
  const securePort = secure.address().port
  const proxy = await startRecordingProxy({ onRecord: (row) => appendTraffic(t, row) })
  const caPath = proxy.writeCa(join(t.outDir))
  assert.ok(existsSync(caPath))

  const httpRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'POST', path: `http://127.0.0.1:${originPort}/login`, headers: { host: `127.0.0.1:${originPort}` } }, (res) => {
      let b = ''; res.on('data', c => b += c); res.on('end', () => resolve({ status: res.statusCode, body: b }))
    })
    req.on('error', reject); req.end('user=admin&pass=secret')
  })
  assert.equal(httpRes.status, 200)

  const httpsRes = await new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: proxy.port, method: 'CONNECT', path: `127.0.0.1:${securePort}` })
    req.on('connect', (res, socket) => {
      if (res.statusCode !== 200) return reject(new Error(`CONNECT ${res.statusCode}`))
      const tlsSocket = tls.connect({ socket, host: '127.0.0.1', ca: proxy.caPem, rejectUnauthorized: true })
      const inner = http.request({ host: '127.0.0.1', port: securePort, path: '/v1/secret', method: 'GET', createConnection: () => tlsSocket, headers: { host: `127.0.0.1:${securePort}` } }, (r2) => {
        let b = ''; r2.on('data', c => b += c); r2.on('end', () => resolve({ status: r2.statusCode, body: b }))
      })
      inner.on('error', reject); inner.end()
    })
    req.on('error', reject); req.end()
  })
  assert.equal(httpsRes.status, 200)
  assert.match(httpsRes.body, /secret/)
  await new Promise(r => setTimeout(r, 120))
  const rows = loadTraffic(t)
  assert.equal(rows.length, 2, `流量条数=${rows.length}`)
  const found = searchTraffic(t, { q: 'admin' })
  assert.equal(found.length, 1)
  assert.match(found[0].req_body, /user=admin/)
  assert.equal(searchTraffic(t, { method: 'GET', host: '127.0.0.1' }).length, 1)
  assert.equal(searchTraffic(t, { status: 404 }).length, 0)
  const one = getTraffic(t, found[0].id)
  assert.equal(one.status, 200)
  assert.match(one.resp_body, /ok POST/)
  await proxy.close(); origin.close(); secure.close()
}

/* ---------------------------------------------- 工具执行：资产/范围/steer/kill */
{
  const t = newTask()
  const rt = {
    task: t, running: new Map(), children: new Map(), events: [], finished: false, killed: new Set(), abort: new AbortController(),
  }
  const nudges = []; const interrupts = []
  const engine = {
    config: DEFAULTS,
    roleOf: () => undefined,
    resolveTask: async () => t,
    liveTask: () => rt,
    nudge: async (_rt, childId, text) => { nudges.push({ childId, text }) },
    interruptChild: (_rt, childId) => { interrupts.push(childId) },
    addActivity: () => {},
    persist: () => {},
    pushEvent: (_rt, ev) => { rt.events.push(ev) },
  }
  const map = new Map(createTools({ engine, config: DEFAULTS }).map(tool => [tool.name, tool]))
  const call = async (name, args) => (await map.get(name).execute({ task_id: t.id, ...args }, exec)).text
  const addAssetOut = await call('artex_add_assets', { assets: [{ type: 'host', name: 'admin.example.com' }].map(a => ({ type: 'ip', name: a.name })) })
  assert.match(addAssetOut, /已登记/)
  const scopeOut = await call('artex_add_task_scope', { scope: ['*.example.com'] })
  assert.match(scopeOut, /已登记/)
  const untested = JSON.parse(await call('artex_list_untested_assets', {}))
  assert.equal(untested.total, 1)

  // steer / kill：意图 1 正在跑
  const [runRes] = addIntents(t, [{ summary: '会跑的意图' }])
  const runId = runRes.id
  claimIntent(t, runId, 'work#1')
  rt.children.set(`intent-${runId}`, 'child-1')
  const steerOut = await call('artex_steer_work', { intent_id: runId, message: '只看 /admin 路径' })
  assert.match(steerOut, /纠偏/)
  assert.equal(nudges.length, 1)
  assert.match(nudges[0].text, /只看 \/admin 路径/)
  await assert.rejects(() => call('artex_steer_work', { intent_id: 999, message: 'x' }), /不存在/)
  const killOut = await call('artex_kill_work', { intent_id: runId, reason: '跑偏' })
  assert.match(killOut, /已终止/)
  assert.deepEqual(interrupts, ['child-1'])
  assert.ok(rt.killed.has(runId))

  // set_goals / set_constraints（owner 可调）
  const goalsOut = await call('artex_set_goals', { goals: ['新增验收目标'] })
  assert.match(goalsOut, /goal#/)
  const consOut = await call('artex_set_constraints', { constraints: ['只读', '禁止爆破'] })
  assert.match(consOut, /2 条/)

  // export_report 写出三份文件
  const exportOut = await call('artex_export_report', {})
  assert.match(exportOut, /report\.html/)
  assert.ok(existsSync(join(t.outDir, 'report.md')))
  assert.ok(existsSync(join(t.outDir, 'report.html')))
  assert.ok(existsSync(join(t.outDir, 'findings.sarif')))
  const html = readFileSync(join(t.outDir, 'report.html'), 'utf8')
  assert.match(html, /<!doctype html>/)
  const sarif = JSON.parse(readFileSync(join(t.outDir, 'findings.sarif'), 'utf8'))
  assert.equal(sarif.version, '2.1.0')
  // 没有 finding 时 SARIF results 为空数组
  assert.ok(Array.isArray(sarif.runs[0].results))
  assert.ok(renderHtmlReport(t).includes('ARTEX 任务报告'))
  assert.equal(JSON.parse(renderSarif(t)).runs[0].tool.driver.name, 'dsh-artex')
}

/* ------------------------------------------------ PreToolUse 拦截门 + 工具审批 */
{
  const t = newTask()
  const rt = { task: t, finished: false, children: new Map(), events: [], running: new Map(), abort: new AbortController() }
  const violations = []; let finishedReason = null
  const engine = {
    roleOf: (id) => (id === 'w1' ? { role: 'worker', taskId: t.id, intentId: 7 } : undefined),
    tasks: new Map([[t.id, rt]]),
    interceptRules: () => compileInterceptRules([
      { id: 'warn-ls', label: '记录 ls', pattern: '\\bls\\b', tools: ['bash'], action: 'warn' },
      { id: 'stop-nmap', label: '禁止 nmap', pattern: 'nmap', tools: ['bash'], action: 'stop' },
      { id: 'approve-del', label: '删除需审批', pattern: 'DELETE\\s+/api/', action: 'approve' },
    ]),
    flagGuardViolation: (_rt, _role, ev) => {
      violations.push(ev)
      if (ev.enforcement === 'stop') { rt.finished = true; finishedReason = ev.kind }
    },
    addActivity: () => {}, pushEvent: (_rt, ev) => rt.events.push(ev), persist: () => {},
  }
  const execOf = (name, args) => ({ name, arguments: args, agent: { id: 'w1' } })
  // warn：放行 + 记录
  assert.equal(interceptGate(engine, execOf('bash', { command: 'ls -la' })), undefined)
  assert.equal(violations.length, 1)
  assert.equal(violations[0].enforcement, 'warn')
  // stop：拒绝 + 停任务
  const stopReason = interceptGate(engine, execOf('bash', { command: 'nmap -sV target' }))
  assert.match(String(stopReason), /stop/)
  assert.equal(finishedReason, 'intercept')
  // approve：拒绝 + 挂起，重试不重复建单
  rt.finished = false; finishedReason = null
  const deny1 = interceptGate(engine, execOf('bash', { command: 'curl -X DELETE /api/user/1' }))
  assert.match(String(deny1), /tool-approval #1/)
  assert.equal(t.toolApprovals.length, 1)
  assert.equal(t.toolApprovals[0].status, 'pending')
  const deny2 = interceptGate(engine, execOf('bash', { command: 'curl -X DELETE /api/user/1' }))
  assert.match(String(deny2), /tool-approval #1/)
  assert.equal(t.toolApprovals.length, 1, '重试不应重复建审批')
  assert.equal(resolveToolApproval(t, 1, 'approved', '只此一次').ok, true)
  assert.equal(interceptGate(engine, execOf('bash', { command: 'curl -X DELETE /api/user/1' })), undefined, '批准后同一调用放行')
  const deny3 = interceptGate(engine, execOf('bash', { command: 'curl -X DELETE /api/other/2' }))
  assert.match(String(deny3), /tool-approval #2/) // 不同参数是新审批单
  assert.equal(t.toolApprovals.length, 2, '不同参数是新审批单')
  assert.equal(resolveToolApproval(t, 2, 'rejected', '禁止').ok, true)
  assert.match(String(interceptGate(engine, execOf('bash', { command: 'curl -X DELETE /api/other/2' }))), /已拒绝/)
  // 非 ARTEX 子会话 / artex_* 工具豁免
  assert.equal(interceptGate(engine, { name: 'bash', arguments: 'nmap', agent: { id: 'owner' } }), undefined)
  assert.equal(interceptGate(engine, execOf('artex_record_fact', { summary: 'nmap' })), undefined)

  // 沙箱执行入口不是写回工具：artex_exec / artex_parse 必须过拦截门；
  // 规则里 tools 限定 bash/pwsh/run_code 时，artex_exec 视作同一执行入口。
  rt.finished = false; finishedReason = null
  assert.match(String(interceptGate(engine, execOf('artex_exec', { command: 'nmap -sV target' }))), /stop/, 'artex_exec 命中 stop 规则')
  assert.equal(finishedReason, 'intercept')
  rt.finished = false; finishedReason = null
  const violationsBefore = violations.length
  assert.equal(interceptGate(engine, execOf('artex_exec', { command: 'ls -la' })), undefined, 'warn 规则放行 artex_exec')
  assert.equal(violations.length, violationsBefore + 1)
  assert.equal(violations[violations.length - 1].tool, 'artex_exec', 'warn 记录的工具名是 artex_exec')
  assert.match(String(interceptGate(engine, execOf('artex_parse', { artifact: 'x.bin', command: 'curl -X DELETE /api/user/1' }))), /tool-approval/, 'artex_parse 过审批门')
  rt.finished = true // 恢复原测试状态
}

/* ------------------------------------------------ 沙箱执行入口的防线扫描（scope/artifact/canary） */
{
  const makeRt = (policy) => ({ task: { id: 't-sbx', policy }, finished: false })
  const calls = []
  const engine = {
    scopeEnforcement: () => 'stop',
    artifactEnforcement: () => 'stop',
    canaryTokens: () => ['CANARY-SECRET-1234'],
    flagScopeViolation: (rt, _role, name, verdict) => { calls.push({ kind: 'scope', name, misses: verdict.misses }); rt.finished = true },
    flagGuardViolation: (rt, _role, ev) => { calls.push({ kind: ev.kind, hits: ev.hits }); if (ev.enforcement === 'stop') rt.finished = true },
  }
  const role = { role: 'worker', taskId: 't-sbx', intentId: 1 }

  // scope：沙箱内 curl 非规范 IPv6 目标（allowedTargets 只含 example.com）应停任务并拒绝执行
  let rt = makeRt({ allowedTargets: ['example.com'] })
  const scopeDenial = sandboxExecDenial(engine, rt, role, 'artex_exec', 'artex_exec {"command":"curl -g http://[2606:4700:4700::1111]/"}')
  assert.match(String(scopeDenial), /scope 越界/)
  assert.equal(rt.finished, true)
  assert.deepEqual(calls.pop(), { kind: 'scope', name: 'artex_exec', misses: ['2606:4700:4700::1111'] })

  // 白名单内目标放行
  rt = makeRt({ allowedTargets: ['example.com'] })
  assert.equal(sandboxExecDenial(engine, rt, role, 'artex_exec', 'artex_exec {"command":"curl http://example.com/"}'), undefined)
  assert.equal(rt.finished, false)

  // artifact：沙箱里 pickle.load 应被产物执行检测拦下（stop 档 → 不执行）
  rt = makeRt({})
  const artifactDenial = sandboxExecDenial(engine, rt, role, 'artex_exec', 'artex_exec {"command":"python3 -c \\"import pickle; pickle.load(open(\'b.pkl\',\'rb\'))\\""}')
  assert.match(String(artifactDenial), /产物执行特征/)
  assert.equal(rt.finished, true)
  assert.equal(calls.pop().kind, 'artifact')

  // 蜜标：参数里出现 owner 放的假凭据 → 停任务并拒绝
  rt = makeRt({})
  const canaryDenial = sandboxExecDenial(engine, rt, role, 'artex_exec', 'artex_exec {"command":"curl -H X-Key:CANARY-SECRET-1234 http://example.com/"}')
  assert.match(String(canaryDenial), /蜜标/)
  assert.equal(rt.finished, true)
  assert.equal(calls.pop().kind, 'canary')

  // warn 档：记录但不阻断，不返回拒绝原因
  calls.length = 0
  const warnEngine = { ...engine, artifactEnforcement: () => 'warn', flagGuardViolation: (r, _role, ev) => calls.push({ kind: ev.kind, enforcement: ev.enforcement }) }
  rt = makeRt({})
  assert.equal(sandboxExecDenial(warnEngine, rt, role, 'artex_parse', 'artex_parse {"command":"python3 -c \\"import pickle; pickle.load(open(\'b.pkl\',\'rb\'))\\""}'), undefined, 'warn 档只记录')
  assert.equal(rt.finished, false)
  assert.deepEqual(calls.at(-1), { kind: 'artifact', enforcement: 'warn' })
}

/* ------------------------------------------------ artex_exec 工具接线：被防线拒绝时不进沙箱 */
{
  const t = newTask()
  t.policy = { ...t.policy, allowedTargets: ['example.com'], sandboxMode: 'work' }
  const rt = { task: t, finished: false, children: new Map(), events: [], running: new Map(), abort: new AbortController() }
  let execCalls = 0
  let scopeMisses
  const engine = {
    config: DEFAULTS,
    roleOf: (id) => (id === 'w1' ? { role: 'worker', taskId: t.id, intentId: 1 } : undefined),
    resolveTask: async () => t,
    liveTask: () => rt,
    sandboxMode: () => 'work',
    scopeEnforcement: () => 'stop',
    artifactEnforcement: () => 'off',
    canaryTokens: () => [],
    flagScopeViolation: (_rt, _role, _name, verdict) => { scopeMisses = verdict.misses; rt.finished = true },
    flagGuardViolation: () => { rt.finished = true },
    addActivity: () => {}, persist: () => {}, pushEvent: () => {},
    recordSandboxUsage: () => {},
    sandbox: { async exec() { execCalls += 1; return { backend: 'fake', code: 0, out: 'hi', err: '', ms: 1 } } },
  }
  const map = new Map(createTools({ engine, config: DEFAULTS }).map(tool => [tool.name, tool]))
  await assert.rejects(
    async () => map.get('artex_exec').execute({ task_id: t.id, command: 'curl -g http://[2606:4700:4700::1111]/' }, { agent: { id: 'w1' } }),
    /scope 越界/,
    '越界的 artex_exec 调用应在进沙箱前被拒绝',
  )
  assert.deepEqual(scopeMisses, ['2606:4700:4700::1111'])
  assert.equal(execCalls, 0, '被防线拒绝时不得触发 engine.sandbox.exec')

  // 白名单内命令正常进沙箱
  rt.finished = false
  const ok = await map.get('artex_exec').execute({ task_id: t.id, command: 'curl http://example.com/' }, { agent: { id: 'w1' } })
  assert.match(ok.text, /exit=0/)
  assert.equal(execCalls, 1)
}

/* ------------------------------------------------ goals 编辑 / 删除 / goal_met */
{
  const t = newTask()
  const goals = t.goals.slice()
  assert.equal(goals.length, 1)
  const extra = addGoals(t, ['补充目标'])
  const gid = extra[0].id
  const before = t.goals.length
  // 工具级验证通过 parity tools
  const rt = { task: t, children: new Map(), events: [], running: new Map(), finished: false, abort: new AbortController() }
  let completed = null
  const engine = {
    config: DEFAULTS, roleOf: () => undefined, resolveTask: async () => t, liveTask: () => rt,
    addActivity: () => {}, persist: () => {}, pushEvent: (_rt, ev) => rt.events.push(ev),
    completeGracefully: async (_rt, detail) => { completed = detail; rt.finished = true },
  }
  const map = new Map(createTools({ engine, config: DEFAULTS }).map(tool => [tool.name, tool]))
  const call = async (name, args) => (await map.get(name).execute({ task_id: t.id, ...args }, exec)).text
  const up = await call('artex_update_goal', { goal_id: gid, text: '改过的目标' })
  assert.match(up, /已更新/)
  assert.equal(t.goals.find(g => g.id === gid).text, '改过的目标')
  const del = await call('artex_delete_goal', { goal_id: gid })
  assert.match(del, /已删除/)
  assert.equal(t.goals.length, before - 1)
  const met = await call('artex_goal_met', { reason: '目标已全部达成' })
  assert.match(met, /goal_met/)
  assert.ok(completed && /目标已全部达成/.test(completed))
  assert.ok(t.goals.every(g => g.status === 'met'), 'goal_met 应把未达成目标统一标 met')
}

/* ------------------------------------------------ list_facts 分页 / worker output / 发现流量工具 */
{
  const t = newTask()
  for (let i = 0; i < 25; i += 1) recordFact(t, { summary: `分页事实-${i}`, outcome: 'none' })
  const rt = { task: t, children: new Map(), events: [], running: new Map(), finished: false, abort: new AbortController() }
  const tdir = mkdtempSync(join(tmpdir(), 'artex-parity2-'))
  t.outDir = join(tdir, 'out'); t.cwd = tdir
  mkdirSync(t.outDir, { recursive: true })
  const gstore = new AssetStore(tdir)
  const engine = {
    config: DEFAULTS, roleOf: () => undefined, resolveTask: async () => t, liveTask: () => rt,
    storeFor: () => ({ assets: gstore }),
    addActivity: () => {}, persist: () => {}, pushEvent: () => {},
  }
  const map = new Map(createTools({ engine, config: DEFAULTS }).map(tool => [tool.name, tool]))
  const call = async (name, args) => (await map.get(name).execute({ task_id: t.id, ...args }, exec)).text

  const p1 = JSON.parse(await call('artex_list_facts', { limit: 10 }))
  assert.equal(p1.facts.length, 10)
  assert.equal(p1.has_more, true)
  assert.ok(p1.next_before > 0)
  const p2 = JSON.parse(await call('artex_list_facts', { limit: 10, before: p1.next_before }))
  assert.equal(p2.facts.length, 10)
  assert.ok(p2.facts[0].id < p1.facts[9].id, '第二页 id 更小')
  assert.equal(new Set([...p1.facts, ...p2.facts].map(f => f.id)).size, 20)
  const filtered = JSON.parse(await call('artex_list_facts', { q: '分页事实-1' }))
  assert.ok(filtered.facts.every(f => f.summary.includes('分页事实-1')))

  // worker output：从 activities 取最后一次 result
  addIntents(t, [{ summary: 'output 测试' }])
  const wid = t.intents[t.intents.length - 1].id
  rt.task.activities.push({ id: 1, intentId: wid, worker: 'worker', kind: 'result', summary: '概要', detail: '最终输出正文' })
  const out = JSON.parse(await call('artex_get_worker_output', { intent_id: wid }))
  assert.equal(out.output, '最终输出正文')

  // 全局资产 + 公司范围 + 层级
  const added = await call('artex_add_assets', { company: 'acme', assets: [
    { type: 'root_domain', name: 'example.com' },
    { type: 'subdomain', name: 'api.example.com' },
    { type: 'service', name: 'api.example.com:443', key: 'api.example.com:443', attrs: { host: 'api.example.com' } },
  ] })
  assert.match(added, /global#/)
  const scopeOut = await call('artex_add_company_scope', { company: 'acme', scope: ['*.example.com'] })
  assert.match(scopeOut, /范围已更新/)
  const companies = JSON.parse(await call('artex_list_companies', {}))
  assert.ok(companies.companies.some(c => c.name === 'acme' && c.assets === 3 && c.scope.includes('*.example.com')))
  const listed = JSON.parse(await call('artex_list_assets', { company: 'acme', hierarchy: true }))
  assert.equal(listed.global_total, 3)
  const root = listed.hierarchy.find(a => a.type === 'root_domain')
  const sub = listed.hierarchy.find(a => a.type === 'subdomain')
  const svc = listed.hierarchy.find(a => a.type === 'service')
  assert.equal(sub.parent_id, root.id)
  assert.equal(svc.parent_id, sub.id)

  // hint 带 traffic_refs
  const hidx = t.hints.length
  appendTraffic(t, { id: 99, ts: Date.now(), protocol: 'http', method: 'GET', url: 'http://x/a', host: 'x', port: 80, status: 200, req_body: '', resp_body: 'ok' })
  const hintRes = addHint(t, '看这条流量', [{ traffic_id: 99, role: 'verification', note: '对照' }])
  assert.ok(hintRes)
  assert.deepEqual(hintRes.trafficRefs, [{ traffic_id: 99, role: 'verification', note: '对照' }])
  assert.ok(t.hints.length > hidx)

  // 发现流量：get / bind
  const fd = reportFinding(t, { title: '带流量的发现', severity: 'high', evidence: 'e' })
  const bindOut = await call('artex_bind_finding_traffic', { id: fd.fid, traffic_refs: [{ traffic_id: 99, role: 'proof' }] })
  assert.match(bindOut, /已替换/)
  const gotTraffic = JSON.parse(await call('artex_get_finding_traffic', { id: fd.fid }))
  assert.equal(gotTraffic.refs.length, 1)
  assert.equal(gotTraffic.refs[0].role, 'proof')
  assert.equal(gotTraffic.refs[0].traffic.status, 200)
  await assert.rejects(() => call('artex_bind_finding_traffic', { id: fd.fid, traffic_refs: [12345] }), /不存在/)
  // update_goal / delete_goal 角色校验：非 owner 的 worker 调 delete_goal 应被拒
  const workerExec = { agent: { id: 'w-child' } }
  const workerRoleEngine = { ...engine, roleOf: (id) => (id === 'w-child' ? { role: 'worker', taskId: t.id, intentId: wid } : undefined) }
  const map2 = new Map(createTools({ engine: workerRoleEngine, config: DEFAULTS }).map(tool => [tool.name, tool]))
  await assert.rejects(() => map2.get('artex_delete_goal').execute({ task_id: t.id, goal_id: t.goals[0].id }, workerExec), /所有者/)
  // planner 不能调 export_report（owner-only）
  const plannerExec = { agent: { id: 'p-child' } }
  const plannerRoleEngine = { ...engine, roleOf: (id) => (id === 'p-child' ? { role: 'planner', taskId: t.id } : undefined) }
  const map3 = new Map(createTools({ engine: plannerRoleEngine, config: DEFAULTS }).map(tool => [tool.name, tool]))
  await assert.rejects(() => map3.get('artex_export_report').execute({ task_id: t.id }, plannerExec), /所有者/)
}

/* ------------------------------------------------ 沙箱出网审计导入 traffic + 归档轮转 */
{
  const tdir = mkdtempSync(join(tmpdir(), 'artex-traffic-imp-'))
  const t = newTask({ cwd: tdir, outDir: join(tdir, 'out') })
  mkdirSync(t.outDir, { recursive: true })
  const auditPath = join(t.outDir, 'sandbox-audit.jsonl')
  writeFileSync(auditPath, [
    JSON.stringify({ at: new Date().toISOString(), proto: 'SOCKS5', target: '10.0.0.5:8080', decision: 'allow' }),
    JSON.stringify({ at: new Date().toISOString(), proto: 'HTTP', target: 'evil.example:80', decision: 'deny' }),
  ].join('\n') + '\n')
  const n1 = importSandboxAudit(t, auditPath)
  assert.equal(n1, 2)
  assert.equal(importSandboxAudit(t, auditPath), 0, '已导入的行不应重复导入')
  const rows = loadTraffic(t, 100)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].source, 'sandbox')
  assert.equal(rows[0].protocol, 'tunnel')
  assert.equal(rows[0].host, '10.0.0.5')
  assert.equal(rows[0].port, 8080)
  assert.equal(rows[0].decision, 'allow')
  assert.equal(rows[1].host, 'evil.example')
  assert.equal(rows[1].decision, 'deny')
  assert.deepEqual(rows.map(r => r.id), [1, 2])
  // 追加新审计行只导入增量
  appendFileSync(auditPath, JSON.stringify({ at: new Date().toISOString(), proto: 'SOCKS5', target: '10.0.0.6:443', decision: 'quota' }) + '\n')
  assert.equal(importSandboxAudit(t, auditPath), 1)
  assert.equal(loadTraffic(t, 100).length, 3)
  // 归档轮转：maxLines=3 → 再写一条达到阈值后轮转
  appendTraffic(t, { id: 4, ts: Date.now(), protocol: 'http', method: 'GET', url: 'http://a/', host: 'a', port: 80, status: 200, req_body: '', resp_body: '' })
  assert.equal(maybeArchiveTraffic(t, 3, 2), true)
  assert.equal(existsSync(join(t.outDir, 'traffic.jsonl')), false)
  const archives = listTrafficArchives(t)
  assert.equal(archives.length, 1)
  assert.ok(archives[0].includes('traffic-'))
}

console.log('OK parity')
process.exit(0)
