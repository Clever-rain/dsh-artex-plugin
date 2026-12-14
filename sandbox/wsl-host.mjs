/**
 * Linux 侧沙箱宿主：在 WSL 或原生 Linux 里常驻，按行收 JSON、在命名空间里执行命令。
 *
 * 隔离由 `unshare -Urnm` 提供（普通用户即可，不需要 root）：
 * - `-U` 用户命名空间：映射 root，但不拥有宿主权限；
 * - `-n` 网络命名空间：只有 loopback；需要出网时只能连本进程起的中继；
 * - `-m` 挂载命名空间：tmpfs 盖掉 /mnt 与 /home，任务目录 bind 进来，产物只读 bind。
 *
 * 协议：stdin 一行一个 JSON 请求，stdout 一行一个 JSON 响应。
 * 请求：{id, op: 'probe'|'run'|'shutdown', command?, work?, artifact?, network?, allow?, timeoutMs?, outputBytes?}
 */

import { createInterface } from 'node:readline'
import { spawn } from 'node:child_process'
import { writeFileSync } from 'node:fs'
import { randomUUID } from 'node:crypto'
import { startProxy } from './proxy.js'

const RELAY_PATH = `/tmp/artex-relay-${process.pid}.mjs`
const RELAY_SRC = `import net from 'node:net'
const [port, sock] = process.argv.slice(2)
net.createServer((c) => {
  c.on('error', () => c.destroy())
  const up = net.connect(sock, () => { up.pipe(c); c.pipe(up) })
  up.on('error', () => c.destroy())
}).listen(Number(port), '127.0.0.1')
`
writeFileSync(RELAY_PATH, RELAY_SRC)

const send = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`)

/** 单引号转义，路径里有空格也能挂。 */
function q(value) {
  return `'${String(value).replaceAll("'", `'\\''`)}'`
}

/** 在命名空间里执行的脚本。 */
function buildScript(req) {
  const work = req.work ? String(req.work) : ''
  const artifact = req.artifact ? String(req.artifact) : ''
  const lines = [
    'mount --make-rprivate / 2>/dev/null || true',
    'mkdir -p /tmp/artex/work /tmp/artex/in',
    'touch /tmp/artex/in/artifact 2>/dev/null || true',
  ]
  if (work) lines.push(`[ -d ${q(work)} ] && mount --bind ${q(work)} /tmp/artex/work || true`)
  if (artifact) {
    lines.push(`[ -f ${q(artifact)} ] && mount --bind ${q(artifact)} /tmp/artex/in/artifact && mount -o remount,bind,ro /tmp/artex/in/artifact || true`)
  }
  lines.push('mount -t tmpfs none /mnt 2>/dev/null || true')
  lines.push('mount -t tmpfs none /home 2>/dev/null || true')
  lines.push('ip link set lo up 2>/dev/null || true')
  let relayPid = ''
  if (req.network === 'proxy') {
    // 中继先起来：它要占 V8 的地址空间，不能被下面的 ulimit -v 掐死。
    lines.push(`node ${q(RELAY_PATH)} 1080 ${q(req.proxyPath)} >/dev/null 2>&1 & __artex_relay=$!`)
    lines.push('sleep 0.3')
    relayPid = '$__artex_relay'
  }
  if (req.memoryKb > 0) lines.push(`ulimit -v ${req.memoryKb} 2>/dev/null || true`)
  if (req.cpuSeconds > 0) lines.push(`ulimit -t ${req.cpuSeconds} 2>/dev/null || true`)
  if (req.processLimit > 0) lines.push(`ulimit -u ${req.processLimit} 2>/dev/null || true`)
  lines.push('cd /tmp/artex/work 2>/dev/null || cd /tmp')
  // 不用 set -e：命令失败也要走收尾（杀掉后台中继），退出码显式回传。
  lines.push('__artex_rc=0')
  // 遮罩后必须把 CAP_SYS_ADMIN 从 bounding/ambient/inheritable 里摘掉：否则命令可在同一 userns
  // 里 `umount /mnt` 摘掉 tmpfs 遮罩，宿主 C: 盘重新可见（N44）。setpriv 用 util-linux 自带；
  // 找不到就 fail-closed，不退回去裸跑。
  lines.push('if command -v setpriv >/dev/null 2>&1; then')
  lines.push(`  setpriv --bounding-set -sys_admin --inh-caps -sys_admin --ambient-caps -sys_admin sh -c ${q(String(req.command))} || __artex_rc=$?`)
  lines.push('else')
  lines.push('  echo "artex-sandbox: setpriv not found; refusing to run without dropping CAP_SYS_ADMIN" >&2')
  lines.push('  __artex_rc=126')
  lines.push('fi')
  if (relayPid) lines.push(`kill ${relayPid} 2>/dev/null || true`)
  lines.push('exit $__artex_rc')
  return lines.join('\n')
}

function run(req) {
  return new Promise((resolve) => {
    const timeoutMs = Math.max(1000, Number(req.timeoutMs) || 120000)
    const script = buildScript(req)
    const started = Date.now()
    const child = spawn('unshare', ['-Urnm', 'sh', '-c', script], {
      detached: true,
      env: {
        PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin',
        HOME: '/tmp',
        LANG: 'C.UTF-8',
        ...(req.network === 'proxy'
          ? {
            ALL_PROXY: 'socks5h://127.0.0.1:1080',
            all_proxy: 'socks5h://127.0.0.1:1080',
            HTTP_PROXY: 'http://127.0.0.1:1080',
            HTTPS_PROXY: 'http://127.0.0.1:1080',
            http_proxy: 'http://127.0.0.1:1080',
            https_proxy: 'http://127.0.0.1:1080',
          }
          : {}),
      },
    })
    let out = ''
    let err = ''
    const cap = Math.max(1024, Number(req.outputBytes) || 65536)
    child.stdout.on('data', (c) => {
      if (out.length < cap) out += c.toString('utf8').slice(0, cap - out.length)
    })
    child.stderr.on('data', (c) => {
      if (err.length < cap) err += c.toString('utf8').slice(0, cap - err.length)
    })
    let settled = false
    const finish = (code, extra) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      resolve({ id: req.id, code, out, err, ms: Date.now() - started, ...extra })
    }
    const timer = setTimeout(() => {
      try {
        process.kill(-child.pid, 'SIGKILL')
      } catch {
        /* 进程可能已退出 */
      }
      finish(124, { timeout: true })
    }, timeoutMs)
    child.on('error', (error) => finish(127, { error: String(error?.message || error) }))
    child.on('close', (code) => finish(code ?? 1))
  })
}

const rl = createInterface({ input: process.stdin })
rl.on('line', (line) => {
  let req
  try {
    req = JSON.parse(line)
  } catch {
    return
  }
  void (async () => {
    if (req.op === 'shutdown') {
      send({ id: req.id, done: true })
      process.exit(0)
    }
    if (req.op === 'probe') {
      const probe = await run({ ...req, command: 'id -u >/dev/null && echo sandbox-ok', network: 'none', work: '', artifact: '' })
      send({ id: req.id, ok: probe.code === 0 && probe.out.includes('sandbox-ok'), detail: probe })
      return
    }
    let proxy
    try {
      if (req.network === 'proxy') {
        const proxyPath = `/tmp/artex-proxy-${randomUUID()}.sock`
        proxy = await startProxy({ allow: req.allow || [], listen: { path: proxyPath }, quota: req.quota || 0, quotaLimited: req.quotaLimited === true, auditPath: req.auditPath, taskId: req.taskId })
        req.proxyPath = proxyPath
      }
      const result = await run(req)
      send({ ...result, proxy: proxy ? { allowed: proxy.stats.allowed, denied: proxy.stats.denied, quotaExceeded: proxy.stats.quotaExceeded, log: proxy.stats.log.slice(-20) } : undefined })
    } catch (error) {
      send({ id: req.id, code: 126, out: '', err: String(error?.message || error), ms: 0 })
    } finally {
      await proxy?.close()
    }
  })()
})

send({ ready: true, pid: process.pid })


