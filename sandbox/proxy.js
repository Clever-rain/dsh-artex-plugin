/**
 * 出网白名单代理：一个监听端口上同时说 SOCKS5 与 HTTP(CONNECT)。
 *
 * 判定顺序：白名单 → 每任务配额；拒绝与放行都写审计（JSONL，落盘路径由调用方给）。
 * 监听可以是 TCP（Windows/macOS）或 unix socket（Linux/WSL 网络命名空间用）。
 */

import net from 'node:net'
import http from 'node:http'
import { appendFileSync, mkdirSync, unlinkSync } from 'node:fs'
import { dirname } from 'node:path'

/** 主机名归一：小写、去尾点。 */
export function hostKey(host) {
  return String(host || '').toLowerCase().replace(/\.$/, '')
}

/** IPv4 点分十进制 → uint32；非法返回 undefined。 */
function ipv4ToInt(ip) {
  const parts = String(ip).split('.')
  if (parts.length !== 4) return undefined
  let n = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const v = Number(part)
    if (v > 255) return undefined
    n = n * 256 + v
  }
  return n >>> 0
}

/** IPv4 CIDR（`10.0.0.0/8`）匹配；非法条目返回 false。 */
function cidrMatch(entry, ip) {
  const slash = entry.indexOf('/')
  if (slash <= 0) return false
  const base = entry.slice(0, slash)
  const bits = Number(entry.slice(slash + 1))
  if (!Number.isInteger(bits) || bits < 0 || bits > 32) return false
  const b = ipv4ToInt(base)
  const a = ipv4ToInt(ip)
  if (a === undefined || b === undefined) return false
  if (bits === 0) return true
  const mask = (0xffffffff << (32 - bits)) >>> 0
  return (a & mask) === (b & mask)
}

/**
 * 白名单匹配：支持 `host:port`、`host`（任意端口）、`*.suffix`、IPv4 CIDR（`10.0.0.0/8`，任意端口）。
 * 与 guard.js 的 scope 写法保持同一套语法（scope 放行的 CIDR 在代理层也必须能出去）。
 */
export function isAllowed(allow, host, port) {
  const key = hostKey(host)
  if (!key) return false
  for (const raw of Array.isArray(allow) ? allow : []) {
    const entry = String(raw || '').trim().toLowerCase()
    if (!entry) continue
    if (entry === key || entry === `${key}:${port}`) return true
    if (entry.startsWith('*.')) {
      const suffix = entry.slice(1)
      if (key === entry.slice(2) || key.endsWith(suffix)) return true
    }
    if (entry.includes('/') && cidrMatch(entry, key)) return true
  }
  return false
}

/** SOCKS5 请求解析（返回 {host, port, rest}、{invalid:true} 或 undefined 表示数据不够）。 */
function parseSocksRequest(buf) {
  if (buf.length < 2) return undefined
  if (buf[0] !== 5 || buf[1] !== 1) return { invalid: true }
  if (buf.length < 5) return undefined
  const atyp = buf[3]
  if (atyp === 1) {
    if (buf.length < 10) return undefined
    return { host: [...buf.subarray(4, 8)].join('.'), port: buf.readUInt16BE(8), rest: buf.subarray(10) }
  }
  if (atyp === 3) {
    const len = buf[4]
    if (buf.length < 5 + len + 2) return undefined
    return { host: buf.subarray(5, 5 + len).toString('utf8'), port: buf.readUInt16BE(5 + len), rest: buf.subarray(5 + len + 2) }
  }
  return { invalid: true }
}

/**
 * 启动代理。
 * @param {{
 *   allow?: string[],
 *   listen?: {port?: number, path?: string},
 *   quota?: number,
 *   auditPath?: string,
 *   taskId?: string,
 *   logger?: {info?: Function, warn?: Function},
 * }} options
 * @returns {Promise<{url: string, close: () => Promise<void>, stats: {allowed: number, denied: number, quotaExceeded: number, log: string[]}}>}
 */
export async function startProxy({ allow = [], listen, quota = 0, quotaLimited = false, auditPath, taskId, logger } = {}) {
  const stats = { allowed: 0, denied: 0, quotaExceeded: 0, log: [] }
  const limit = Math.max(0, Number(quota) || 0)
  // quota=0 在配额开启时表示"一次都不许"，不能当成不限。
  const limited = quotaLimited === true || limit > 0
  let auditReady = false

  const writeAudit = (entry) => {
    if (!auditPath) return
    try {
      if (!auditReady) {
        mkdirSync(dirname(auditPath), { recursive: true })
        auditReady = true
      }
      appendFileSync(auditPath, `${JSON.stringify(entry)}\n`)
    } catch (error) {
      try {
        logger?.warn?.(`[artex-proxy] 审计落盘失败：${error?.message || error}`)
      } catch {
        /* 日志失败不影响代理 */
      }
    }
  }

  /**
   * 一次判定：白名单优先，其次配额。拒绝也计数并落审计。
   * @returns {'allow'|'deny'|'quota'}
   */
  const decide = (proto, host, port) => {
    const target = `${hostKey(host)}:${port}`
    let decision = 'allow'
    if (!isAllowed(allow, host, port)) decision = 'deny'
    else if (limited && stats.allowed >= limit) decision = 'quota'
    if (decision === 'allow') stats.allowed += 1
    else if (decision === 'deny') stats.denied += 1
    else stats.quotaExceeded += 1
    const line = `${decision === 'allow' ? 'ALLOW' : decision === 'deny' ? 'DENY' : 'QUOTA'} ${proto} ${target}`
    stats.log.push(line)
    if (stats.log.length > 200) stats.log.splice(0, stats.log.length - 200)
    writeAudit({ at: new Date().toISOString(), task: taskId, proto, target, decision })
    try {
      logger?.info?.(`[artex-proxy] ${line}`)
    } catch {
      /* ignore */
    }
    return decision
  }

  /* ---------------------------------------------------------- HTTP CONNECT */

  const httpServer = http.createServer((req, res) => {
    let target
    try {
      target = new URL(req.url)
    } catch {
      res.writeHead(400).end('bad url')
      return
    }
    const host = hostKey(target.hostname)
    const port = Number(target.port || 80)
    const decision = decide('GET', host, port)
    if (decision !== 'allow') {
      res.writeHead(403, { 'content-type': 'text/plain' }).end(`egress ${decision === 'quota' ? 'quota exceeded' : 'denied'} by artex proxy\n`)
      return
    }
    const upstream = http.request(
      { host, port, path: target.pathname + target.search, method: req.method, headers: req.headers },
      (up) => {
        res.writeHead(up.statusCode || 502, up.headers)
        up.pipe(res)
      },
    )
    upstream.on('error', (error) => {
      if (!res.headersSent) res.writeHead(502)
      res.end(String(error?.message || error))
    })
    req.pipe(upstream)
  })

  httpServer.on('connect', (req, socket, head) => {
    socket.on('error', () => socket.destroy())
    const [hostRaw, portRaw] = String(req.url || '').split(':')
    const host = hostKey(hostRaw)
    const port = Number(portRaw || 443)
    const decision = decide('CONNECT', host, port)
    if (decision !== 'allow') {
      socket.end(`HTTP/1.1 403 ${decision === 'quota' ? 'Quota Exceeded' : 'Forbidden'}\r\n\r\n`)
      return
    }
    const upstream = net.connect(port, host, () => {
      socket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
      if (head?.length) upstream.write(head)
      upstream.pipe(socket)
      socket.pipe(upstream)
    })
    upstream.on('error', () => socket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n'))
  })

  /* --------------------------------------------------------------- SOCKS5 */

  const server = net.createServer((socket) => {
    socket.on('error', () => socket.destroy())
    let buf = Buffer.alloc(0)
    let mode = 'sniff'

    const advance = () => {
      for (;;) {
        if (mode === 'sniff') {
          if (buf.length < 1) return
          if (buf[0] === 0x05) {
            mode = 'greet'
            continue
          }
          mode = 'http'
          socket.removeListener('data', onData)
          socket.unshift(buf)
          httpServer.emit('connection', socket)
          return
        }
        if (mode === 'greet') {
          if (buf.length < 2) return
          const n = buf[1]
          if (buf.length < 2 + n) return
          buf = buf.subarray(2 + n)
          socket.write(Buffer.from([5, 0]))
          mode = 'request'
          continue
        }
        if (mode === 'request') {
          const parsed = parseSocksRequest(buf)
          if (parsed === undefined) return
          if (parsed.invalid) {
            socket.destroy()
            return
          }
          buf = Buffer.alloc(0)
          const decision = decide('SOCKS5', parsed.host, parsed.port)
          if (decision !== 'allow') {
            socket.end(Buffer.from([5, decision === 'quota' ? 2 : 2, 0, 1, 0, 0, 0, 0, 0, 0]))
            return
          }
          mode = 'piping'
          const upstream = net.connect(parsed.port, parsed.host, () => {
            socket.write(Buffer.from([5, 0, 0, 1, 0, 0, 0, 0, 0, 0]))
            if (parsed.rest.length) upstream.write(parsed.rest)
            socket.removeListener('data', onData)
            upstream.pipe(socket)
            socket.pipe(upstream)
          })
          upstream.on('error', () => socket.destroy())
          return
        }
        return
      }
    }

    const onData = (chunk) => {
      buf = Buffer.concat([buf, chunk])
      advance()
    }
    socket.on('data', onData)
  })

  const target = listen?.path
    ? { path: listen.path }
    : { port: Number(listen?.port ?? 0), host: '127.0.0.1' }
  const sockets = new Set()
  server.on('connection', (socket) => {
    sockets.add(socket)
    socket.on('close', () => sockets.delete(socket))
  })
  if (target.path) {
    try {
      unlinkSync(target.path)
    } catch {
      /* 残留文件不影响 bind */
    }
  }
  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(target, () => resolve())
  })

  const close = async () => {
    for (const socket of sockets) {
      try {
        socket.destroy()
      } catch {
        /* ignore */
      }
    }
    await new Promise((resolve) => server.close(resolve))
    if (target.path) {
      try {
        unlinkSync(target.path)
      } catch {
        /* ignore */
      }
    }
  }

  const address = server.address()
  const url = target.path ? `unix:${target.path}` : `http://127.0.0.1:${address?.port ?? target.port}`
  return { url, close, stats }
}
