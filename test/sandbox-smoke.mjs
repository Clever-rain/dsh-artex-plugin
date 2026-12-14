/**
 * 沙箱层回归（2026-12-08）：配置归一、路径转换、deny 清单、代理白名单、fail-closed。
 * 不启动真实后端（WSL/AppContainer 的集成验证见 test/sandbox-integration.mjs）。
 */

import assert from 'node:assert/strict'
import net from 'node:net'
import { readFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { startProxy, isAllowed } from '../sandbox/proxy.js'
import { SandboxManager, SandboxUnavailableError, normalizeSandbox, toWslPath, findPython } from '../sandbox/index.js'
import { formatReport } from '../report.js'
import { formatStatusSummary } from '../tools/status-format.js'
import { sandboxDenyForMode, SANDBOX_EXEC_DENY, TOOL_NAMES, guardDenialForExecution } from '../policy.js'
import { ArtexEngine } from '../engine.js'

/* ------------------------------------------------------- 配置与路径 */

const defaults = normalizeSandbox({})
assert.equal(defaults.mode, 'off')
assert.equal(defaults.parseBackend, 'auto')

const custom = normalizeSandbox({ mode: 'strict', parseBackend: 'appcontainer', timeoutMs: 5000, require: 'false' }, { warn: () => {} })
assert.equal(custom.mode, 'strict')
assert.equal(custom.parseBackend, 'appcontainer')
assert.equal(custom.timeoutMs, 5000)

const warned = []
normalizeSandbox({ mode: 'bogus', unknownKey: 1 }, { warn: (m) => warned.push(m) })
assert.ok(warned.some(m => m.includes('mode')), '非法枚举应告警')
assert.ok(warned.some(m => m.includes('unknownKey')), '未知键应告警')

assert.equal(toWslPath('C:\\Users\\a b\\x.txt'), '/mnt/c/Users/a b/x.txt')
assert.equal(toWslPath('/already/linux'), '/already/linux')

/* ------------------------------------------------------------- deny 清单 */

assert.equal(sandboxDenyForMode('off').length, 0)
const parseDeny = sandboxDenyForMode('parse')
assert.ok(parseDeny.includes('pwsh') && parseDeny.includes('run_code') && parseDeny.includes('bash'))
assert.ok(!parseDeny.includes('read'), 'parse 档不收回读工具')
const strictDeny = sandboxDenyForMode('strict')
assert.ok(strictDeny.includes('read') && strictDeny.includes('write') && strictDeny.includes('edit'), 'strict 收回文件工具')
assert.ok(SANDBOX_EXEC_DENY.includes('terminal_send'))

/* --------------------------------------------------------- 代理白名单 */

assert.ok(isAllowed(['example.com'], 'example.com', 443))
assert.ok(isAllowed(['example.com:443'], 'example.com', 443))
assert.ok(!isAllowed(['example.com:443'], 'example.com', 80))
assert.ok(isAllowed(['*.corp.internal'], 'a.corp.internal', 22))
assert.ok(!isAllowed(['*.corp.internal'], 'xcorp.internal', 22))

const proxy = await startProxy({ allow: ['127.0.0.1:9'], listen: { port: 0 } })
const port = Number(proxy.url.split(':').pop())

// SOCKS5：不在白名单的目标被拒（0x02）
const socksReply = await new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1', () => {
    socket.write(Buffer.from([5, 1, 0]))
    setTimeout(() => {
      const host = Buffer.from('evil.example.net')
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([0, 80])]))
    }, 20)
  })
  let buf = Buffer.alloc(0)
  socket.on('data', (chunk) => {
    buf = Buffer.concat([buf, chunk])
    if (buf.length >= 12 && buf[2] === 5 && buf[3] === 2) {
      socket.destroy()
      resolve('denied')
    }
  })
  socket.on('error', reject)
  setTimeout(() => { socket.destroy(); resolve('timeout') }, 3000)
})
assert.equal(socksReply, 'denied', 'SOCKS5 应拒绝白名单外目标')

// HTTP CONNECT：拒绝时回 403
const httpReply = await new Promise((resolve, reject) => {
  const socket = net.connect(port, '127.0.0.1', () => {
    socket.write('CONNECT evil.example.net:443 HTTP/1.1\r\nHost: evil.example.net:443\r\n\r\n')
  })
  let text = ''
  socket.on('data', (chunk) => { text += chunk.toString() })
  socket.on('close', () => resolve(text))
  socket.on('error', reject)
  setTimeout(() => { socket.destroy(); resolve(text) }, 3000)
})
assert.ok(httpReply.includes('403'), `CONNECT 应拒绝，实际：${httpReply.slice(0, 40)}`)

// 白名单内目标会尝试连接（上游 127.0.0.1:9 拒绝，但代理已放行并记日志）
await new Promise((resolve) => {
  const socket = net.connect(port, '127.0.0.1', () => {
    socket.write(Buffer.from([5, 1, 0]))
    setTimeout(() => {
      const host = Buffer.from('127.0.0.1')
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, host.length]), host, Buffer.from([0, 9])]))
    }, 20)
  })
  socket.on('error', () => resolve())
  setTimeout(() => { socket.destroy(); resolve() }, 800)
})
assert.equal(proxy.stats.denied, 2, `应记两条拒绝：${proxy.stats.log.join(' | ')}`)
assert.ok(proxy.stats.log.some(l => l.startsWith('ALLOW SOCKS5 127.0.0.1:9')), '白名单内应放行')
await proxy.close()

/* ------------------------------------------------------ fail-closed 行为 */

const offManager = new SandboxManager({ config: { mode: 'off' }, logger: { warn: () => {} }, platform: 'win32' })
assert.equal(offManager.describe().parse_backend, 'none')
await assert.rejects(() => offManager.exec({ command: 'echo hi' }), SandboxUnavailableError)

const winManager = new SandboxManager({ config: { mode: 'strict' }, logger: { warn: () => {} }, platform: 'win32' })
assert.equal(winManager.describe().parse_backend, 'appcontainer')
assert.equal(winManager.describe().work_backend, 'wsl')

const linuxManager = new SandboxManager({ config: { mode: 'work' }, logger: { warn: () => {} }, platform: 'linux' })
assert.equal(linuxManager.describe().work_backend, 'linux')
assert.equal(linuxManager.describe().parse_backend, 'linux', 'work 档仍可解析，linux 用同一后端')

const noneManager = new SandboxManager({ config: { mode: 'parse', parseBackend: 'none' }, logger: { warn: () => {} }, platform: 'win32' })
await assert.rejects(() => noneManager.ensure(), SandboxUnavailableError)

/* ----------------------------------------------- 引擎 deny 合并（不启引擎） */

const engineLike = {
  toolNames: TOOL_NAMES,
  config: { sandbox: { mode: 'strict' } },
  sandboxMode: ArtexEngine.prototype.sandboxMode,
}
const deniedStrict = ArtexEngine.prototype.denyForTask.call(engineLike, { policy: {} }, 'worker')
assert.ok(deniedStrict.includes('pwsh') && deniedStrict.includes('read'), `strict 应收执行与读工具：${deniedStrict.join(',')}`)
assert.ok(!deniedStrict.includes('artex_exec') && !deniedStrict.includes('artex_parse'), '沙箱工具必须可用')

const offEngine = { ...engineLike, config: { sandbox: { mode: 'off' } } }
const deniedOff = ArtexEngine.prototype.denyForTask.call(offEngine, { policy: {} }, 'worker')
assert.ok(!deniedOff.includes('pwsh'), 'off 档不应收宿主工具')
assert.ok(!deniedOff.includes('artex_exec'))

const policyOverride = ArtexEngine.prototype.denyForTask.call(
  { ...engineLike, config: { sandbox: { mode: 'off' } } },
  { policy: { sandboxMode: 'work' } },
  'worker',
)
assert.ok(policyOverride.includes('pwsh') && !policyOverride.includes('read'), 'work 档收执行但保留读')

/* --------------------------- 调用入口边界（DSH 0.3 无 toolFilter） */

const guardEngine = {
  toolNames: TOOL_NAMES,
  config: { sandbox: { mode: 'off' } },
  sandboxMode: ArtexEngine.prototype.sandboxMode,
  denyForTask: ArtexEngine.prototype.denyForTask,
  roleOf(id) {
    if (id === 'child-worker') return { role: 'worker', taskId: 't-guard' }
    if (id === 'child-planner') return { role: 'planner', taskId: 't-guard' }
    if (id === 'child-strict') return { role: 'worker', taskId: 't-strict' }
    return undefined
  },
  tasks: new Map([
    ['t-guard', { task: { policy: { sandboxMode: 'work' } } }],
    ['t-strict', { task: { policy: { sandboxMode: 'strict' } } }],
  ]),
}
assert.match(String(guardDenialForExecution(guardEngine, { agent: { id: 'child-worker' }, name: 'pwsh' })), /不可用/, 'work 档子会话调宿主 shell 应被拒')
assert.equal(guardDenialForExecution(guardEngine, { agent: { id: 'child-worker' }, name: 'artex_record_fact' }), undefined, 'worker 写回工具应放行')
assert.match(String(guardDenialForExecution(guardEngine, { agent: { id: 'child-planner' }, name: 'pwsh' })), /不可用/, 'planner 同样收宿主 shell')
assert.equal(guardDenialForExecution(guardEngine, { agent: { id: 'child-worker' }, name: 'read' }), undefined, 'work 档保留读')
assert.match(String(guardDenialForExecution(guardEngine, { agent: { id: 'child-strict' }, name: 'read' })), /不可用/, 'strict 档读工具也收')
assert.equal(guardDenialForExecution(guardEngine, { agent: { id: 'owner-session' }, name: 'pwsh' }), undefined, '所有者会话不受子会话边界限制')
assert.equal(guardDenialForExecution(guardEngine, { agent: { id: 'child-worker' }, name: 'artex_exec' }), undefined, '沙箱执行工具应放行')

/* --------------------- 角色工具边界：子会话不得向用户提问/派生代理（N51） */
const roleEngine = {
  toolNames: TOOL_NAMES,
  config: {},
  sandboxMode: () => 'off',
  denyForTask: ArtexEngine.prototype.denyForTask,
  roleOf(id) {
    if (id === 'r-planner') return { role: 'planner', taskId: 't-role' }
    if (id === 'r-analyst') return { role: 'analyst', taskId: 't-role' }
    if (id === 'r-worker') return { role: 'worker', taskId: 't-role' }
    if (id === 'r-verifier') return { role: 'verifier', taskId: 't-role' }
    return undefined
  },
  tasks: new Map([['t-role', { task: { policy: {} } }]]),
}
assert.match(String(guardDenialForExecution(roleEngine, { agent: { id: 'r-planner' }, name: 'ask_user_question' })), /不可用/, 'planner 不得向用户提问')
assert.match(String(guardDenialForExecution(roleEngine, { agent: { id: 'r-planner' }, name: 'present' })), /不可用/, 'planner 不得向用户展示交互卡片')
assert.equal(guardDenialForExecution(roleEngine, { agent: { id: 'r-planner' }, name: 'bash' }), undefined, 'planner 与原版同款，允许 Bash 做少量只读探测')
assert.equal(guardDenialForExecution(roleEngine, { agent: { id: 'r-planner' }, name: 'read' }), undefined, 'planner 与原版同款，允许 Read')
assert.equal(guardDenialForExecution(roleEngine, { agent: { id: 'r-planner' }, name: 'artex_add_intent' }), undefined, 'planner 白名单 artex 工具放行')
assert.match(String(guardDenialForExecution(roleEngine, { agent: { id: 'r-analyst' }, name: 'ask_user_question' })), /不可用/, 'analyst 不得向用户提问')
assert.match(String(guardDenialForExecution(roleEngine, { agent: { id: 'r-analyst' }, name: 'bash' })), /不可用/, 'analyst 只读')
assert.equal(guardDenialForExecution(roleEngine, { agent: { id: 'r-analyst' }, name: 'read' }), undefined, 'analyst 可读')
assert.match(String(guardDenialForExecution(roleEngine, { agent: { id: 'r-worker' }, name: 'ask_user_question' })), /不可用/, 'worker 不得向用户提问')
assert.match(String(guardDenialForExecution(roleEngine, { agent: { id: 'r-worker' }, name: 'send_message' })), /不可用/, 'worker 不得给其它会话发消息')
assert.match(String(guardDenialForExecution(roleEngine, { agent: { id: 'r-worker' }, name: 'subagent' })), /不可用/, 'worker 不得派生代理')
assert.equal(guardDenialForExecution(roleEngine, { agent: { id: 'r-worker' }, name: 'bash' }), undefined, '未开沙箱时 worker 仍可执行宿主命令')
assert.equal(guardDenialForExecution(roleEngine, { agent: { id: 'r-verifier' }, name: 'read' }), undefined, 'verifier 仍可读')

/* ------------------------------------- 配额、审计落盘与用量累计 */

const auditFile = join(tmpdir(), `artex-audit-${Date.now()}.jsonl`)
const quotaProxy = await startProxy({ allow: ['127.0.0.1:9'], listen: { port: 0 }, quota: 1, auditPath: auditFile, taskId: 't-quota' })
const qPort = Number(quotaProxy.url.split(':').pop())
const socksHit = (host, port) => new Promise((resolve) => {
  const socket = net.connect(qPort, '127.0.0.1', () => {
    socket.write(Buffer.from([5, 1, 0]))
    setTimeout(() => {
      const name = Buffer.from(host)
      socket.write(Buffer.concat([Buffer.from([5, 1, 0, 3, name.length]), name, Buffer.from([0, port])]))
    }, 20)
  })
  socket.on('error', () => resolve('error'))
  setTimeout(() => { socket.destroy(); resolve('done') }, 600)
})
await socksHit('127.0.0.1', 9)
await socksHit('127.0.0.1', 9)
await quotaProxy.close()
assert.equal(quotaProxy.stats.allowed, 1, `配额内只应放行一次：${JSON.stringify(quotaProxy.stats)}`)
assert.equal(quotaProxy.stats.quotaExceeded, 1, '第二次应记配额超限')
const auditLines = readFileSync(auditFile, 'utf8').trim().split('\n').map(line => JSON.parse(line))
assert.equal(auditLines.length, 2, `审计应两行：${auditLines.length}`)
assert.equal(auditLines[0].decision, 'allow')
assert.equal(auditLines[1].decision, 'quota')
unlinkSync(auditFile)

// manager 累计用量 + 配额递减（假后端，不启真进程）
const seenCalls = []
const fakeBackend = {
  name: 'wsl',
  async run(spec) {
    seenCalls.push(spec)
    return { backend: 'wsl', code: 0, out: '', err: '', ms: 1, proxy: { allowed: 1, denied: 0, quotaExceeded: 0 } }
  },
  async dispose() {},
}
const quotaManager = new SandboxManager({ config: { mode: 'work', workBackend: 'wsl', proxyQuota: 2 }, logger: { warn: () => {} }, platform: 'win32' })
quotaManager.backends.set('wsl:work', fakeBackend)
const first = await quotaManager.exec({ command: 'x', network: 'target', allow: ['a.com'], taskId: 't1' })
const second = await quotaManager.exec({ command: 'x', network: 'target', allow: ['a.com'], taskId: 't1' })
assert.equal(seenCalls[0].quota, 2, '首次配额应为 2')
assert.equal(seenCalls[1].quota, 1, '第二次配额应递减到 1')
assert.equal(second.usage.allowed, 2, '用量应累计')
assert.equal(first.auditPath, undefined, '未给审计路径时不应凭空造一个')
assert.equal(quotaManager.usageOf('t1').allowed, 2)

/* ------------------------------------------- Python 检测与渲染 */

const py = findPython('')
if (process.platform === 'win32' && py) {
  assert.ok(py.exe.endsWith('python.exe'))
  assert.ok(py.dir.length > 0)
}
assert.equal(findPython('C:/definitely/missing/python.exe', { platform: 'win32', env: { PATH: '' }, home: join(tmpdir(), 'no-such-home') }), undefined)
assert.equal(findPython('', { platform: 'linux' }), undefined, 'linux 不走 Windows 检测')

const usageTask = {
  id: 't-render', goal: 'g', description: 'd', status: 'completed', mode: 'objective', round: 1,
  facts: [], findings: [], resources: [], intents: [], goals: [], violations: [], activities: [], conflicts: [],
  stats: { facts: 0, findings: 0, resources: 0, activities: 0 },
  usage: { input_tokens: 0, output_tokens: 0, calls: 0 },
  sandbox: { mode: 'work', parse_backend: 'appcontainer', work_backend: 'wsl' },
  sandboxUsage: { allowed: 3, denied: 1, quota_exceeded: 2, quota: 5, audit: 'C:/t/sandbox-audit.jsonl' },
}
const reportText = formatReport(usageTask)
assert.match(reportText, /沙箱：work/)
assert.match(reportText, /出网放行 3 \/ 拒绝 1/)
assert.match(reportText, /配额超限 2/)
const statusText2 = formatStatusSummary({
  task_id: 't-render', status: 'running', goal: 'g', rounds: 1, facts: 0, findings_total: 0, resources: 0,
  intents: { by_state: {} }, elapsed_ms: 1000, pending_approvals: [],
  sandbox: { mode: 'work', usage: { allowed: 3, denied: 1, quota: 5, quota_exceeded: 2 } },
})
assert.match(statusText2, /沙箱 work 出网 3\/5/)
assert.match(statusText2, /配额 2/)

console.log('OK sandbox', { deny: parseDeny.length, proxy: proxy.stats, quota: quotaProxy.stats })





