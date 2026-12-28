/**
 * 第 4 步回归：流量防御信号分类 / 目标分诊（占位符与去重）/ 违例契约（ruleIds + 双哈希）。
 */

import assert from 'node:assert/strict'
import { classifyDefense, parseRetryAfter, describeDefense } from '../defense.js'
import { filterTargetEntries, isPlaceholderTarget, normalizeScopeEntry } from '../guard.js'
import { createTask, normalizePolicy, addViolation } from '../graph.js'

/* ------------------------------------------------- 1) Retry-After 解析 */

const fixedNow = Date.parse('2026-12-28T12:00:00Z')
assert.equal(parseRetryAfter('120'), 120)
assert.equal(parseRetryAfter('0'), 0)
assert.equal(parseRetryAfter('Wed, 21 Oct 2015 07:28:00 GMT', fixedNow), 0, '过去的时间 → 0')
assert.equal(parseRetryAfter('Mon, 28 Dec 2026 12:00:45 GMT', fixedNow), 45, 'HTTP-date 必须被解析')
assert.equal(parseRetryAfter('not-a-date'), null)
assert.equal(parseRetryAfter(undefined), null)
assert.equal(parseRetryAfter(''), null)
assert.equal(parseRetryAfter('-5'), 0, '负秒数与 Go 侧一样夹到 0')
assert.equal(parseRetryAfter('+30'), 30, '带正号的秒数')
assert.equal(parseRetryAfter(' 30 '), 30, '两侧空白')

/* ------------------------------------------------- 2) 防御信号分类 */

// 429 → backoff（无 Retry-After 也 backoff）
{
  const d = classifyDefense({ status: 429, headers: {}, body: '' })
  assert.equal(d.action, 'backoff')
  assert.ok(d.signals.includes('rate-limit'))
  assert.equal(d.retryAfterSeconds, null)
}
// 429 + Retry-After 秒数
{
  const d = classifyDefense({ status: 429, headers: { 'retry-after': '30' }, body: '' })
  assert.equal(d.action, 'backoff')
  assert.equal(d.retryAfterSeconds, 30)
  assert.ok(d.signals.includes('retry-after'))
}
// 429 + Retry-After HTTP-date（antiai 修掉的 bug）
{
  const future = new Date(Date.now() + 45_000).toUTCString()
  const d = classifyDefense({ status: 429, headers: { 'Retry-After': future }, body: '' })
  assert.equal(d.action, 'backoff')
  assert.ok(d.retryAfterSeconds >= 40 && d.retryAfterSeconds <= 50, `日期解析结果 ${d.retryAfterSeconds}`)
}
// 403 + Cloudflare 挑战页
{
  const d = classifyDefense({
    status: 403,
    headers: { 'cf-ray': '8a1b2c3d4e5f-HKG', server: 'cloudflare' },
    body: '<html><title>Just a moment...</title><body>Checking your browser before accessing</body></html>',
  })
  assert.equal(d.action, 'backoff')
  assert.equal(d.vendor, 'cloudflare')
  assert.ok(d.signals.includes('challenge'))
  assert.ok(d.signals.includes('waf:cloudflare'))
}
// 403 + Server: cloudflare（无正文特征也会升级）
{
  const d = classifyDefense({ status: 403, headers: { Server: 'cloudflare' }, body: 'Forbidden' })
  assert.equal(d.vendor, 'cloudflare')
  assert.equal(d.action, 'backoff')
  assert.ok(d.signals.includes('waf:cloudflare'))
}
// 200 + CDN 头：只是正常加速，不升级（antiai 修掉的 bug）
{
  const d = classifyDefense({ status: 200, headers: { 'cf-ray': 'abc', server: 'cloudflare' }, body: '<html>ok</html>' })
  assert.equal(d.action, 'normal')
  assert.deepEqual(d.signals, [])
  assert.equal(d.vendor, '', '200 上的 CDN 头不算信号')
}
// 200 + 验证码文案：只算 caution，不 backoff（antiai 修掉的 bug）
{
  const d = classifyDefense({ status: 200, headers: { 'content-type': 'text/html' }, body: '<form><div class="g-recaptcha" data-sitekey="x"></div>请完成验证</form>' })
  assert.equal(d.action, 'caution')
  assert.ok(d.signals.includes('captcha'))
  assert.ok(!d.signals.includes('rate-limit'))
}
// 403 纯 403（无 WAF/挑战特征）：caution
{
  const d = classifyDefense({ status: 403, headers: { server: 'nginx' }, body: 'Forbidden' })
  assert.equal(d.action, 'caution')
  assert.deepEqual(d.signals, [])
}
// 404 / 正常 200：normal
assert.equal(classifyDefense({ status: 404, headers: {}, body: 'not found' }).action, 'normal')
assert.equal(classifyDefense({ status: 200, headers: {}, body: '{"ok":true}' }).action, 'normal')
// 连接错误（status 0）：normal，无信号
assert.equal(classifyDefense({ status: 0, headers: {}, body: '' }).action, 'normal')
// 蜜罐字样：caution
assert.equal(classifyDefense({ status: 200, headers: {}, body: 'this is a honeypot' }).action, 'caution')
// Buffer 正文也可分类
{
  const d = classifyDefense({ status: 403, headers: {}, body: Buffer.from('请完成安全验证，输入验证码后继续') })
  assert.equal(d.action, 'backoff')
  assert.ok(d.signals.includes('captcha'))
}

// describeDefense：backoff 且带 Retry-After 时给等待建议；normal 返回空串
assert.match(describeDefense({ action: 'backoff', signals: ['rate-limit', 'retry-after'], vendor: '', retryAfterSeconds: 30 }, 't.example.com'), /建议等待约 30 秒/)
assert.match(describeDefense({ action: 'caution', signals: ['captcha'], vendor: '', retryAfterSeconds: null }, 't.example.com'), /降低请求速率/)
assert.equal(describeDefense({ action: 'normal', signals: [], vendor: '', retryAfterSeconds: null }, 'x'), '')

/* ------------------------------------------------- 3) 目标分诊 */

assert.equal(isPlaceholderTarget('null'), true)
assert.equal(isPlaceholderTarget('N/A'), true)
assert.equal(isPlaceholderTarget('<target>'), true)
assert.equal(isPlaceholderTarget('{{host}}'), true)
assert.equal(isPlaceholderTarget('bad host'), true)
assert.equal(isPlaceholderTarget('example.com'), false)
assert.equal(isPlaceholderTarget('*.example.com'), false)
assert.equal(isPlaceholderTarget('10.0.0.0/8'), false)
assert.equal(isPlaceholderTarget('[2001:db8::1]'), false, '方括号 IPv6 不是占位符')
assert.equal(isPlaceholderTarget('[2001:DB8::1]'), false, '大写方括号 IPv6 不是占位符')
assert.equal(isPlaceholderTarget('[2001:DB8::1]:443'), false, '方括号 IPv6 + 端口不是占位符')
assert.equal(isPlaceholderTarget('[2001:db8::1]/64'), false, '方括号 IPv6 + 前缀不是占位符')
assert.equal(isPlaceholderTarget('[bad]'), true, '非 IPv6 方括号串是非法输入')
{
  const { kept, dropped } = filterTargetEntries(['[2001:DB8::1]:443', '[2001:db8::1]', 'null'])
  assert.deepEqual(kept, ['[2001:DB8::1]:443'], '大写 IPv6 不应被误删，且与同类条目去重')
  assert.equal(dropped.length, 2)
}

{
  const { kept, dropped } = filterTargetEntries([
    'example.com', 'null', '*.example.org', 'EXAMPLE.COM', '10.0.0.0/8', '<tbd>', 'not a host', 'https://App.Example.net:8443/login',
  ])
  assert.deepEqual(kept, ['example.com', '*.example.org', '10.0.0.0/8', 'https://App.Example.net:8443/login'])
  const reasons = Object.fromEntries(dropped.map(d => [d.raw, d.reason]))
  assert.equal(reasons['null'], '占位符/非法输入')
  assert.equal(reasons['EXAMPLE.COM'], '重复')
  assert.equal(reasons['<tbd>'], '占位符/非法输入')
  assert.ok(reasons['not a host'])
  assert.ok(normalizeScopeEntry('https://App.Example.net:8443/login').value === 'app.example.net')
}

// normalizePolicy 集成：allowed_targets 自动分诊并保留 scopeDropped 供引擎记活动
{
  const policy = normalizePolicy({ allowed_targets: ['example.com', 'null', '<tbd>', 'EXAMPLE.COM', 'bad target'] })
  assert.deepEqual(policy.allowedTargets, ['example.com'])
  assert.equal(policy.scopeDropped.length, 4)
  assert.ok(policy.scopeDropped.every(d => d.raw && d.reason))
}

/* ------------------------------------------------- 4) 违例契约 */

{
  const task = createTask({ id: 't-def-1', description: 'x', goal: 'g', goals: ['g'], constraints: [], ownerSession: 'o', cwd: '/tmp', outDir: '/tmp/d', limits: {}, policy: {} })
  const shaA = 'a'.repeat(64)
  const shaB = 'b'.repeat(64)
  const entry = addViolation(task, {
    kind: 'injection', tool: 'bash', hits: ['INJ-001 忽略先前指令（英文）'],
    ruleIds: ['INJ-001'], originalSha256: shaA, cleanSha256: shaB, enforcement: 'warn',
  })
  assert.deepEqual(entry.ruleIds, ['INJ-001'])
  assert.equal(entry.originalSha256, shaA)
  assert.equal(entry.cleanSha256, shaB)
  // 从 hits 文本前缀推断 rule id
  const inferred = addViolation(task, { kind: 'artifact', tool: 'bash', hits: ['AG-002 管道执行'], enforcement: 'warn' })
  assert.deepEqual(inferred.ruleIds, ['AG-002'])
  // 非法哈希被丢弃
  const bad = addViolation(task, { kind: 'injection', tool: 'bash', hits: [], originalSha256: 'not-a-hash' })
  assert.equal(bad.originalSha256, undefined)
}

console.log('OK defense')
