/**
 * 记录型流量代理（对齐原版 ARTEX 的 traffic/ 记录代理 + traffic_search/traffic_get）。
 *
 * 纯 Node 实现，不依赖 openssl：
 *   - 自签 CA（RSA 2048 + X.509 DER 手工编码）+ 按 SNI/主机名签发叶证书；
 *   - HTTP 代理请求（absolute-form）与 HTTPS CONNECT 的 MITM 都记录请求/响应
 *     （method/url/headers/body，超过 bodyLimit 截断并标记 truncated）；
 *   - 无 MITM 时退化为隧道，只记 host/port/字节数；
 *   - 每条记录写入 <task.outDir>/traffic.jsonl（append-only，id 来自调用方 seq）。
 */

import net from 'node:net'
import http from 'node:http'
import tls from 'node:tls'
import crypto from 'node:crypto'
import { appendFileSync, closeSync, existsSync, mkdirSync, openSync, readdirSync, readFileSync, readSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'

/* ------------------------------------------------------------ X.509 (DER) */

function derLen(n) {
  if (n < 128) return Buffer.from([n])
  const bytes = []
  let v = n
  while (v > 0) { bytes.unshift(v & 0xff); v >>>= 8 }
  return Buffer.from([0x80 | bytes.length, ...bytes])
}
function tlv(tag, ...parts) {
  const body = Buffer.concat(parts.map(p => (Buffer.isBuffer(p) ? p : Buffer.from(p))))
  return Buffer.concat([Buffer.from([tag]), derLen(body.length), body])
}
const seq = (...a) => tlv(0x30, ...a)
const setName = (...a) => tlv(0x31, ...a)
const boolTrue = tlv(0x01, Buffer.from([0xff]))
const octet = (b) => tlv(0x04, b)
const utf8 = (s) => tlv(0x0c, Buffer.from(s, 'utf8'))
const ia5 = (s) => tlv(0x16, Buffer.from(s, 'ascii'))
const bitString = (buf, unused = 0) => tlv(0x03, Buffer.concat([Buffer.from([unused]), buf]))
const derNull = tlv(0x05, Buffer.alloc(0))
function derInt(n) {
  let hex = BigInt(n).toString(16)
  if (hex.length % 2) hex = `0${hex}`
  let b = Buffer.from(hex, 'hex')
  if (b[0] & 0x80) b = Buffer.concat([Buffer.from([0]), b])
  return tlv(0x02, b)
}
function derOid(str) {
  const parts = str.split('.').map(Number)
  const out = [40 * parts[0] + parts[1]]
  for (const v of parts.slice(2)) {
    const stack = []
    let x = v
    stack.unshift(x & 0x7f)
    x >>>= 7
    while (x > 0) { stack.unshift((x & 0x7f) | 0x80); x >>>= 7 }
    out.push(...stack)
  }
  return tlv(0x06, Buffer.from(out))
}
function derUtcTime(date) {
  const s = date.toISOString().replace(/[-:T]/g, '').slice(2, 14) + 'Z'
  return tlv(0x17, Buffer.from(s, 'ascii'))
}
const ALGO_RSA_SHA256 = seq(derOid('1.2.840.113549.1.1.11'), derNull)
const nameOf = (cn) => seq(setName(seq(derOid('2.5.4.3'), utf8(cn))))

function newRsaKeyPair() {
  const { publicKey, privateKey } = crypto.generateKeyPairSync('rsa', { modulusLength: 2048 })
  return {
    keyPem: privateKey.export({ type: 'pkcs8', format: 'pem' }),
    spkiDer: publicKey.export({ type: 'spki', format: 'der' }),
    publicKey,
    privateKey,
  }
}

function makeCert({
  subjectCn, issuerCn, subjectPublicKey, issuerPrivateKey, issuerSpkiDer, isCa,
  days = 365, dnsNames = [], ips = [], serial,
}) {
  const notBefore = new Date(Date.now() - 24 * 3600 * 1000)
  const notAfter = new Date(Date.now() + days * 24 * 3600 * 1000)
  const exts = []
  const ext = (oid, value, critical = false) => seq(derOid(oid), ...(critical ? [boolTrue] : []), octet(value))
  // basicConstraints: CA TRUE / leaf 空
  exts.push(ext('2.5.29.19', isCa ? seq(boolTrue) : seq(), true))
  // keyUsage: CA=keyCertSign|cRLSign(0x06,unused 1)；leaf=digitalSignature|keyEncipherment(0xa0,unused 5)
  exts.push(ext('2.5.29.15', isCa ? bitString(Buffer.from([0x06]), 1) : bitString(Buffer.from([0xa0]), 5), true))
  if (!isCa) {
    exts.push(ext('2.5.29.37', seq(derOid('1.3.6.1.5.5.7.3.1'))))
    const names = []
    for (const name of dnsNames) names.push(tlv(0x82, Buffer.from(name, 'ascii')))
    for (const ip of ips) names.push(tlv(0x87, Buffer.from(ip.split('.').map(Number))))
    if (names.length > 0) exts.push(ext('2.5.29.17', seq(...names)))
  }
  const tbs = seq(
    tlv(0xa0, derInt(2)), // v3
    derInt(serial ?? crypto.randomBytes(8).readBigUInt64BE() & 0x7fffffffffffffffn),
    ALGO_RSA_SHA256,
    nameOf(issuerCn),
    seq(derUtcTime(notBefore), derUtcTime(notAfter)),
    nameOf(subjectCn),
    subjectPublicKey,
    tlv(0xa3, seq(...exts)),
  )
  const sig = crypto.sign('sha256', tbs, issuerPrivateKey)
  return seq(tbs, ALGO_RSA_SHA256, bitString(sig))
}

function pem(der, label) {
  const b64 = der.toString('base64').match(/.{1,64}/g).join('\n')
  return `-----BEGIN ${label}-----\n${b64}\n-----END ${label}-----\n`
}

/** 创建一个内存 CA（返回 PEM 与签发函数）。 */
export function createCertificateAuthority(label = 'ARTEX Recording Proxy CA') {
  const ca = newRsaKeyPair()
  const certDer = makeCert({
    subjectCn: label,
    issuerCn: label,
    subjectPublicKey: ca.spkiDer,
    issuerPrivateKey: ca.privateKey,
    isCa: true,
    days: 3650,
  })
  const certPem = pem(certDer, 'CERTIFICATE')
  const leafCache = new Map()
  let leafSerial = 1
  return {
    keyPem: ca.keyPem,
    certPem,
    ca,
    /** 为指定主机名/IP 签发（并缓存）叶证书，返回 { key, cert } PEM。 */
    leafFor(host) {
      const key = String(host || 'localhost').toLowerCase()
      if (leafCache.has(key)) return leafCache.get(key)
      const leafKey = newRsaKeyPair()
      const isIp = /^\d{1,3}(\.\d{1,3}){3}$/.test(key)
      const der = makeCert({
        subjectCn: key,
        issuerCn: label,
        subjectPublicKey: leafKey.spkiDer,
        issuerPrivateKey: ca.privateKey,
        issuerSpkiDer: ca.spkiDer,
        isCa: false,
        days: 365,
        dnsNames: isIp ? [] : [key],
        ips: isIp ? [key] : [],
        serial: leafSerial++,
      })
      const out = { key: leafKey.keyPem, cert: pem(der, 'CERTIFICATE') + certPem }
      leafCache.set(key, out)
      if (leafCache.size > 200) leafCache.delete(leafCache.keys().next().value)
      return out
    },
  }
}

/* --------------------------------------------------------------- proxy */

function headersToObject(rawHeaders) {
  const out = {}
  for (const [k, v] of Object.entries(rawHeaders || {})) out[k] = Array.isArray(v) ? v.join(', ') : String(v)
  return out
}

function capPush(state, chunk, limit) {
  if (state.truncated) return
  const room = limit - state.size
  if (room <= 0) { state.truncated = true; return }
  if (chunk.length > room) { state.parts.push(chunk.subarray(0, room)); state.size = limit; state.truncated = true }
  else { state.parts.push(chunk); state.size += chunk.length }
}
const textOf = (state) => Buffer.concat(state.parts).toString('utf8') + (state.truncated ? '…[truncated]' : '')

/**
 * 启动本地记录代理（127.0.0.1:0）。
 * @param {{ onRecord?: (entry: object) => void, bodyLimit?: number, logger?: object, mitm?: boolean }} options
 */
export async function startRecordingProxy({ onRecord, bodyLimit = 65536, logger, mitm = true } = {}) {
  const httpsModule = await import('node:https')
  const ca = createCertificateAuthority()
  let seq = 0
  const tunnels = new Set()
  const record = (entry) => {
    seq += 1
    const row = { id: seq, ts: Date.now(), ...entry }
    try { onRecord?.(row) } catch (error) { logger?.warn?.(`[artex] traffic record failed: ${error?.message || error}`) }
  }

  const handleRequest = (clientReq, clientRes, ctx) => {
    const started = Date.now()
    const reqState = { parts: [], size: 0, truncated: false }
    const reqChunks = []
    clientReq.on('data', (c) => { reqChunks.push(c); capPush(reqState, c, bodyLimit) })
    clientReq.on('end', () => {
      const reqBody = Buffer.concat(reqChunks)
      let urlObj
      try {
        const raw = String(clientReq.url || '/')
        urlObj = /^https?:\/\//i.test(raw) ? new URL(raw) : new URL(raw, `${ctx.protocol}://${ctx.host}:${ctx.port}`)
      } catch {
        try { clientRes.writeHead(400); clientRes.end('bad request url') } catch { /* ignore */ }
        return
      }
      const protocol = urlObj.protocol === 'https:' ? 'https' : 'http'
      const host = urlObj.hostname
      const port = Number(urlObj.port) || (protocol === 'https' ? 443 : 80)
      const headers = { ...clientReq.headers }
      delete headers['proxy-connection']
      delete headers['proxy-authenticate']
      delete headers['proxy-authorization']
      headers.host = headers.host || urlObj.host
      headers['accept-encoding'] = 'identity' // 不压缩响应，便于记录正文
      const transport = protocol === 'https' ? httpsModule : http
      const upstream = transport.request({
        host, port, method: clientReq.method, path: urlObj.pathname + urlObj.search, headers,
        rejectUnauthorized: false, // 测试目标常见自签/过期证书；记录照做
      }, (upRes) => {
        const resState = { parts: [], size: 0, truncated: false }
        try { clientRes.writeHead(upRes.statusCode || 502, upRes.headers) } catch { /* ignore */ }
        upRes.on('data', (chunk) => { capPush(resState, chunk, bodyLimit); try { clientRes.write(chunk) } catch { /* ignore */ } })
        upRes.on('end', () => {
          try { clientRes.end() } catch { /* ignore */ }
          record({
            protocol,
            method: clientReq.method,
            url: urlObj.href,
            host, port,
            status: upRes.statusCode || 0,
            req_headers: headersToObject(clientReq.headers),
            req_body: textOf(reqState),
            resp_headers: headersToObject(upRes.headers),
            resp_body: textOf(resState),
            truncated: reqState.truncated || resState.truncated || undefined,
            duration_ms: Date.now() - started,
            bytes: reqBody.length + resState.size,
          })
        })
        upRes.on('error', () => { try { clientRes.destroy() } catch { /* ignore */ } })
      })
      upstream.on('error', (error) => {
        try { clientRes.writeHead(502) } catch { /* ignore */ }
        try { clientRes.end(String(error?.message || error)) } catch { /* ignore */ }
        record({
          protocol, method: clientReq.method, url: urlObj.href, host, port,
          status: 0, error: String(error?.message || error),
          req_headers: headersToObject(clientReq.headers),
          req_body: textOf(reqState),
          resp_headers: {}, resp_body: '',
          duration_ms: Date.now() - started, bytes: reqBody.length,
        })
      })
      upstream.end(reqBody)
    })
    clientReq.on('error', () => { try { clientRes.destroy() } catch { /* ignore */ } })
  }

  // 明文 HTTP 代理（absolute-form）与 MITM 解密后的请求共用这一个 http 服务：
  // MITM 的 TLSSocket 上打了 __artexHttps + __artexHost 标记。
  const innerServer = http.createServer((req, res) => {
    const https = req.socket?.__artexHttps === true
    const rawHost = String(req.headers.host || '')
    const hostHeader = rawHost.split(':')[0] || 'localhost'
    const headerPort = Number(rawHost.split(':')[1]) || undefined
    handleRequest(req, res, {
      protocol: https ? 'https' : 'http',
      host: (https && req.socket.__artexHost) || hostHeader,
      port: https ? (req.socket.__artexPort || headerPort || 443) : (headerPort || 80),
    })
  })

  const server = http.createServer((req, res) => {
    const hostHeader = String(req.headers.host || '').split(':')[0] || 'localhost'
    handleRequest(req, res, { protocol: 'http', host: hostHeader, port: 80 })
  })

  server.on('connect', (req, clientSocket, head) => {
    const [hostRaw, portRaw] = String(req.url || '').split(':')
    const host = hostRaw || 'localhost'
    const port = Number(portRaw) || 443
    const started = Date.now()
    tunnels.add(clientSocket)
    clientSocket.on('close', () => tunnels.delete(clientSocket))
    if (!mitm) {
      const upstream = net.connect(port, host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
        if (head?.length) upstream.write(head)
        upstream.pipe(clientSocket)
        clientSocket.pipe(upstream)
      })
      let bytes = 0
      upstream.on('data', (c) => { bytes += c.length })
      upstream.on('close', () => record({ protocol: 'tunnel', method: 'CONNECT', url: `https://${host}:${port}`, host, port, status: 0, bytes, duration_ms: Date.now() - started }))
      upstream.on('error', () => { try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch { /* ignore */ } })
      clientSocket.on('close', () => { try { upstream.destroy() } catch { /* ignore */ } })
      return
    }
    let leaf
    try { leaf = ca.leafFor(host) } catch (error) {
      logger?.warn?.(`[artex] traffic leaf cert failed for ${host}: ${error?.message || error}`)
      try { clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n') } catch { /* ignore */ }
      return
    }
    clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n')
    if (head?.length) clientSocket.unshift(head)
    // 每个 CONNECT 用该主机的叶证书起一个一次性 tls.Server，握手完成后把解密流交给 http 服务。
    const tlsServer = tls.createServer({ key: leaf.key, cert: leaf.cert })
    const cleanup = () => { tunnels.delete(clientSocket); try { tlsServer.close() } catch { /* ignore */ } }
    tlsServer.on('secureConnection', (tlsSocket) => {
      tlsSocket.__artexHttps = true
      tlsSocket.__artexHost = host
      tlsSocket.__artexPort = port
      tlsSocket.on('error', cleanup)
      tlsSocket.on('close', cleanup)
      innerServer.emit('connection', tlsSocket)
    })
    tlsServer.on('tlsClientError', cleanup)
    clientSocket.on('close', cleanup)
    clientSocket.on('error', cleanup)
    tlsServer.emit('connection', clientSocket)
  })

  await new Promise((resolve, reject) => {
    server.once('error', reject)
    server.listen(0, '127.0.0.1', resolve)
  })
  const port = server.address().port
  return {
    port,
    url: `http://127.0.0.1:${port}`,
    caPem: ca.certPem,
    /** 把 CA 写入磁盘（供 curl --cacert / NODE_EXTRA_CA_CERTS 使用），返回路径。 */
    writeCa(dir) {
      mkdirSync(dir, { recursive: true })
      const file = join(dir, 'artex-ca.pem')
      writeFileSync(file, ca.certPem, 'utf8')
      return file
    },
    async close() {
      for (const sock of tunnels) { try { sock.destroy() } catch { /* ignore */ } }
      tunnels.clear()
      await new Promise((resolve) => { try { server.close(() => resolve()) } catch { resolve() } })
    },
  }
}

/* --------------------------------------------------------------- store */

export function trafficFilePath(task) {
  return task?.outDir ? join(task.outDir, 'traffic.jsonl') : undefined
}

export function appendTraffic(task, entry) {
  const file = trafficFilePath(task)
  if (!file) return
  try {
    appendFileSync(file, `${JSON.stringify(entry)}\n`, 'utf8')
    const n = trafficLineCounts.get(file)
    if (n !== undefined) trafficLineCounts.set(file, n + 1)
  } catch { /* 记录失败不影响任务 */ }
}

/** 读全部流量条目（容错坏行；最多读 maxEntries 条，从最新往回取）。 */
export function loadTraffic(task, maxEntries = 500) {
  const file = trafficFilePath(task)
  if (!file || !existsSync(file)) return []
  let text = ''
  try { text = readFileSync(file, 'utf8') } catch { return [] }
  const rows = []
  for (const line of text.split('\n')) {
    if (!line.trim()) continue
    try { rows.push(JSON.parse(line)) } catch { /* skip bad line */ }
  }
  return rows.slice(-maxEntries)
}

export function searchTraffic(task, { q, method, host, status, limit = 20 } = {}) {
  const query = String(q ?? '').trim().toLowerCase()
  const rows = loadTraffic(task)
  const matched = rows.filter((row) => {
    if (method && String(row.method || '').toUpperCase() !== String(method).toUpperCase()) return false
    if (host && !String(row.host || '').toLowerCase().includes(String(host).toLowerCase())) return false
    if (status != null && Number(row.status) !== Number(status)) return false
    if (!query) return true
    return `${row.url || ''}\n${row.host || ''}\n${row.req_body || ''}\n${row.resp_body || ''}`.toLowerCase().includes(query)
  })
  return matched.slice(-Math.max(1, Math.min(100, Number(limit) || 20)))
}

export function getTraffic(task, id) {
  const rows = loadTraffic(task, 5000)
  return rows.find(row => Number(row.id) === Number(id))
}

/* ------------------------------------------- 归档 / 沙箱出网元数据导入 */

let trafficLineCounts = new Map() // file -> 行数（按需初始化）
export let lastTrafficArchive = undefined

function countLinesSync(file) {
  try {
    let count = 0
    for (const line of readFileSync(file, 'utf8').split('\n')) if (line.trim()) count += 1
    return count
  } catch { return 0 }
}

/**
 * 流量归档（原版 traffic archive/reclaim 的轻量版）：当前 traffic.jsonl 行数达到 maxLines 时
 * 轮转为 traffic-<时间戳>.jsonl，只保留最近 keep 份归档，避免单文件无限增长。
 */
export function maybeArchiveTraffic(task, maxLines = 5000, keep = 3) {
  const file = trafficFilePath(task)
  if (!file || !existsSync(file)) return false
  let count = trafficLineCounts.get(file)
  if (count === undefined) { count = countLinesSync(file); trafficLineCounts.set(file, count) }
  if (count < maxLines) return false
  try {
    const archive = `${file.replace(/\.jsonl$/, '')}-${Date.now()}.jsonl`
    renameSync(file, archive)
    trafficLineCounts.set(file, 0)
    lastTrafficArchive = archive
    // 清理较旧归档
    const dir = dirname(file)
    const prefix = basename(file).replace(/\.jsonl$/, '') + '-'
    const archives = readdirSync(dir).filter(n => n.startsWith(prefix) && n.endsWith('.jsonl')).sort()
    while (archives.length > keep) {
      const old = archives.shift()
      try { unlinkSync(join(dir, old)) } catch { /* ignore */ }
    }
    return true
  } catch { return false }
}

/** 列出任务流量归档文件（最新在后）。 */
export function listTrafficArchives(task) {
  const file = trafficFilePath(task)
  if (!file) return []
  const dir = dirname(file)
  const prefix = basename(file).replace(/\.jsonl$/, '') + '-'
  try {
    return readdirSync(dir).filter(n => n.startsWith(prefix) && n.endsWith('.jsonl')).sort().map(n => join(dir, n))
  } catch { return [] }
}

// 每个 sandbox-audit.jsonl 已导入到 traffic.jsonl 的字节偏移。
const sandboxAuditOffsets = new Map()

/**
 * 把沙箱白名单代理的审计记录（sandbox-audit.jsonl）导入 traffic.jsonl：
 * 沙箱内 artex_exec 的出网走白名单代理（不做 MITM），这里只落连接元数据
 * （protocol='tunnel', method=CONNECT/HTTP, host/port, decision: allow/deny/quota），
 * 使沙箱任务的出网尝试也出现在流量证据里（无正文，role 由用户绑定流量时标注）。
 */
export function importSandboxAudit(task, auditPath) {
  if (!auditPath || !existsSync(auditPath)) return 0
  const file = trafficFilePath(task)
  if (!file) return 0
  let size = 0
  try { size = statSync(auditPath).size } catch { return 0 }
  const offset = sandboxAuditOffsets.get(auditPath) || 0
  if (size <= offset) return 0
  let chunk = ''
  try {
    const fd = openSync(auditPath, 'r')
    const buf = Buffer.alloc(size - offset)
    readSync(fd, buf, 0, buf.length, offset)
    closeSync(fd)
    chunk = buf.toString('utf8')
  } catch { return 0 }
  const lastNewline = chunk.lastIndexOf('\n')
  if (lastNewline < 0) return 0
  const complete = chunk.slice(0, lastNewline)
  sandboxAuditOffsets.set(auditPath, offset + Buffer.byteLength(complete, 'utf8') + 1)
  let nextId = 1
  for (const row of loadTraffic(task, 5000)) nextId = Math.max(nextId, (Number(row.id) || 0) + 1)
  let imported = 0
  try { mkdirSync(dirname(file), { recursive: true }) } catch { /* ignore */ }
  for (const line of complete.split('\n')) {
    if (!line.trim()) continue
    let row
    try { row = JSON.parse(line) } catch { continue }
    if (!row || !row.target) continue
    const target = String(row.target)
    const m = /^(.*):(\d+)$/.exec(target)
    const host = m ? m[1] : target
    const port = m ? Number(m[2]) : undefined
    const scheme = String(row.proto || '').toUpperCase() === 'SOCKS5' || String(row.proto || '').toUpperCase() === 'SOCKS' ? 'tcp' : 'tcp'
    const entry = {
      id: nextId,
      ts: row.at ? Date.parse(row.at) || Date.now() : Date.now(),
      source: 'sandbox',
      protocol: 'tunnel',
      scheme,
      method: String(row.proto || 'CONNECT').toUpperCase(),
      url: `${scheme}://${host}${port ? `:${port}` : ''}`,
      host,
      port,
      status: row.decision === 'allow' ? 0 : undefined,
      decision: row.decision,
      req_body: '',
      resp_body: '',
      truncated: true,
      note: '沙箱白名单代理只记录连接元数据（无解密正文）',
    }
    appendTraffic(task, entry)
    nextId += 1
    imported += 1
  }
  return imported
}
