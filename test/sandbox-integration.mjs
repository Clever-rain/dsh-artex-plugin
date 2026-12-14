/**
 * 沙箱后端集成验证：真的起后端、真的跑命令。
 *
 * 默认跳过；本机验证用：
 *   ARTEX_SANDBOX_IT=1 node test/sandbox-integration.mjs
 *
 * 覆盖：无网、工作区可写、产物只读、白名单放行/配额、AppContainer Python 与内存限额。
 */

import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { SandboxManager, findPython } from '../sandbox/index.js'

if (process.env.ARTEX_SANDBOX_IT !== '1') {
  console.log('SKIP sandbox-integration（设置 ARTEX_SANDBOX_IT=1 运行）')
  process.exit(0)
}

const logger = { warn: (...args) => console.error('WARN', ...args), info: () => {} }
const dir = mkdtempSync(join(tmpdir(), 'artex-it-'))
const artifact = join(dir, 'artifact.bin')
writeFileSync(artifact, 'ARTIFACT-CONTENT-123\n')
const auditPath = join(dir, 'sandbox-audit.jsonl')

const platform = process.platform
const parseBackend = platform === 'win32' ? 'appcontainer' : 'linux'
const workBackend = platform === 'win32' ? 'wsl' : 'linux'
const manager = new SandboxManager({
  config: { mode: 'strict', parseBackend, workBackend, proxyQuota: 1, memoryLimitMb: 128 },
  logger,
  platform,
})

try {
  await manager.ensure()

  const work = mkdtempSync(join(tmpdir(), 'artex-work-'))
  const exec = await manager.exec({
    command: 'id -u; ip route | wc -l; curl -sS -m 3 http://1.1.1.1 -o /dev/null && echo NET || echo NONET; echo hi > /tmp/artex/work/probe && cat /tmp/artex/work/probe',
    work,
    network: 'none',
    timeoutMs: 30000,
  })
  assert.equal(exec.code, 0, `exec 失败：${exec.err}`)
  assert.match(exec.out, /NONET/, '网络命名空间应无出网')
  assert.match(exec.out, /^hi$/m, '工作区应可写')

  const egress = await manager.exec({
    command: `curl -sS -m 8 -o /dev/null -w '%{http_code}' http://httpbin.org/get`,
    work,
    network: 'target',
    allow: ['httpbin.org:80'],
    taskId: 'it-task',
    auditPath,
    timeoutMs: 40000,
  })
  assert.equal(String(egress.out).trim(), '200', `白名单目标应放行：${egress.out} ${egress.err}`)
  assert.equal(egress.proxy?.allowed, 1, '代理应记录放行')
  assert.equal(egress.usage?.allowed, 1, '任务用量应累计')

  // 配额 1 已用尽：同一任务再出网应被拒
  const quotaHit = await manager.exec({
    command: `curl -sS -m 6 -o /dev/null -w '%{http_code}' http://httpbin.org/get`,
    work,
    network: 'target',
    allow: ['httpbin.org:80'],
    taskId: 'it-task',
    auditPath,
    timeoutMs: 30000,
  })
  assert.equal(quotaHit.proxy?.quotaExceeded, 1, `配额应生效：${JSON.stringify(quotaHit.proxy)}`)
  assert.ok(Number(quotaHit.usage?.allowed) >= 1)

  const auditLines = readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean).map(line => JSON.parse(line))
  assert.ok(auditLines.some(entry => entry.decision === 'allow'), '审计应有放行记录')
  assert.ok(auditLines.some(entry => entry.decision === 'quota'), '审计应有配额记录')

  // 内存限额：128 MB 下申请 300 MB 应失败
  const oom = await manager.exec({
    command: 'python3 -c "b=bytearray(300*1024*1024); print(len(b))" 2>&1 | tail -2',
    work,
    network: 'none',
    timeoutMs: 30000,
  })
  assert.match(oom.out + oom.err, /MemoryError|Killed|Cannot allocate/, `内存限制应生效：${oom.out}${oom.err}`)

  if (platform === 'win32') {
    const parsed = await manager.parse({ artifact, timeoutMs: 30000 })
    assert.equal(parsed.staged, true, 'AppContainer 应复制产物')
    assert.match(parsed.out + parsed.err, /artifact\.bin/, '默认列目录应看到产物')
    const net = await manager.parse({ artifact, command: 'curl.exe -s -m 3 http://1.1.1.1 >nul 2>&1 && echo NET || echo NONET' })
    assert.match(net.out, /NONET/, 'AppContainer 应无出网')
    const read = await manager.parse({ artifact, command: 'type "%ARTIFACT%"' })
    assert.equal(read.code, 1, '未定义环境变量时 type 应失败（证明命令真的在容器里跑）')

    const python = findPython('')
    if (python) {
      const py = await manager.parse({ artifact, command: 'python -c "print(6*7)"' })
      assert.equal(py.code, 0, `AppContainer Python 应可运行：${py.err}`)
      assert.match(py.out, /42/)
      const oomPy = await manager.parse({ artifact, command: 'python -c "b=bytearray(600*1024*1024); print(len(b))"' })
      assert.equal(oomPy.code, 1, 'Job Object 内存上限应让分配失败')
      assert.match(oomPy.err, /MemoryError/)
    }
  } else {
    const parsed = await manager.parse({ artifact, command: 'cat /tmp/artex/in/artifact; echo x >> /tmp/artex/in/artifact 2>&1 || echo RO_OK' })
    assert.match(parsed.out, /ARTIFACT-CONTENT-123/, '产物应可读')
    assert.match(parsed.out, /RO_OK/, '产物应只读')
  }

  assert.ok(existsSync(auditPath))
  rmSync(work, { recursive: true, force: true })
  console.log('OK sandbox-integration', { platform, parseBackend, workBackend, python: Boolean(findPython('')) })
} finally {
  await manager.dispose()
  rmSync(dir, { recursive: true, force: true })
}
