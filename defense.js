/**
 * 反自动化 / 防御信号分类（对齐 antiai-skills automation.py 的机制并修掉它两个判定问题）：
 *   - Retry-After 同时支持"秒数"与 HTTP-date（antiai 不解析日期，回退 60 秒不准）；
 *   - 200 响应带验证码/挑战文案只算 caution，不一律 backoff（antiai 激进判定）；
 *   - CDN/WAF 响应头单独出现不升级处置，只有 403/429/503 或挑战文案出现才升级。
 *
 * 纪律：只给"建议降速 / 等待 N 秒"的建议，不覆盖任务自身的速率约束，也不提供任何绕过手段。
 * 纯函数、无依赖，可单测。
 */

/** 响应头里能识别出 WAF/CDN 厂商标记（全部小写）。 */
const VENDOR_HEADERS = [
  ['cloudflare', ['cf-ray', 'cf-mitigated', 'cf-chl-bypass', 'cf-challenge']],
  ['akamai', ['akamai-grn', 'x-akamai-transformed', 'akamai-request-id']],
  ['imperva', ['x-iinfo', 'x-cdn']],
  ['sucuri', ['x-sucuri-id', 'x-sucuri-block']],
  ['cloudfront', ['x-amz-cf-id', 'x-amz-cf-pop']],
  ['fastly', ['x-fastly-request-id']],
  ['azure', ['x-azure-ref', 'x-msedge-ref']],
  ['aliyun-waf', ['acw_tc', 'x-acs-waf']],
]

const SERVER_VENDOR_RE = [
  ['cloudflare', /\bcloudflare\b/i],
  ['akamai', /\bakamai/i],
  ['sucuri', /\bsucuri/i],
  ['imperva', /\bincapsula|imperva\b/i],
  ['safedog', /\bsafedog\b/i],
  ['yunsuo', /\byunsuo\b/i],
  ['bigip', /\bbigip\b/i],
  ['tengine', /\btengine\b/i],
  ['openresty-waf', /\bopenresty\b.*\bwaf\b/i],
]

const CHALLENGE_RE = /just a moment|checking your browser|attention required|cf-challenge|cdn-cgi\/challenge|ddos-guard|enable javascript and cookies to continue|incapsula incident|request unsuccessful\. incapsula|sucuri website firewall|web application firewall|access denied(?:\.| )|please verify you are a human|请完成安全验证|滑动验证|请完成验证|安全验证/i
const CAPTCHA_RE = /g-recaptcha|hcaptcha|recaptcha|cf-turnstile|turnstile|captcha|验证码|人机验证|滑块验证|图形验证|输入验证码/i
const HONEYPOT_RE = /\bhoneypot\b|蜜罐|tarpit|canarytoken/i

function headerValue(headers, name) {
  if (!headers || typeof headers !== 'object') return ''
  if (typeof headers.get === 'function') {
    try {
      const v = headers.get(name)
      if (v != null) return String(v)
    } catch { /* fall through */ }
  }
  let found = ''
  for (const [key, value] of Object.entries(headers)) {
    if (key.toLowerCase() !== name) continue
    found = Array.isArray(value) ? value.join(', ') : String(value ?? '')
    break
  }
  return found
}

function detectVendor(headers) {
  for (const [vendor, names] of VENDOR_HEADERS) {
    for (const name of names) {
      if (headerValue(headers, name)) return vendor
    }
  }
  const server = headerValue(headers, 'server')
  if (server) {
    for (const [vendor, re] of SERVER_VENDOR_RE) {
      if (re.test(server)) return vendor
    }
  }
  return ''
}

/**
 * 解析 Retry-After：整数秒或 HTTP-date（RFC 7231）。解析不了返回 null。
 * @param {string|number|undefined|null} value
 * @param {number} [now]
 * @returns {number|null} 建议等待秒数（>=0）
 */
export function parseRetryAfter(value, now = Date.now()) {
  if (value === undefined || value === null || value === '') return null
  const text = String(value).trim()
  // 与 Go 侧 strconv.ParseFloat 对齐：接受正负号；负值/0 夹到 0。
  if (/^[+-]?\d+(?:\.\d+)?$/.test(text)) return Math.max(0, Math.ceil(Number(text)))
  const at = Date.parse(text)
  if (Number.isNaN(at)) return null
  return Math.max(0, Math.ceil((at - now) / 1000))
}

/**
 * 对一次 HTTP 响应做防御信号分类。
 * @param {{ status?: number, headers?: object, body?: string|Buffer|null }} row
 * @returns {{ signals: string[], vendor: string, retryAfterSeconds: number|null, action: 'backoff'|'caution'|'normal' }}
 */
export function classifyDefense(row = {}) {
  const status = Number(row.status) || 0
  const headers = row.headers && typeof row.headers === 'object' ? row.headers : {}
  let body = ''
  if (Buffer.isBuffer(row.body)) body = row.body.subarray(0, 65536).toString('utf8')
  else if (typeof row.body === 'string') body = row.body.slice(0, 65536)
  body = body.toLowerCase()

  const signals = []
  const challenge = CHALLENGE_RE.test(body)
  const captcha = CAPTCHA_RE.test(body)
  const honeypot = HONEYPOT_RE.test(body)
  const retryAfter = parseRetryAfter(headerValue(headers, 'retry-after'))
  const detectedVendor = detectVendor(headers)
  // CDN/WAF 头只在 403/429/503 或挑战/验证码文案出现时才算"在拦截"；200 上的 CDN 头是正常加速。
  const vendor = detectedVendor && ([403, 429, 503].includes(status) || challenge || captcha) ? detectedVendor : ''

  if (status === 429) signals.push('rate-limit')
  if (retryAfter !== null) signals.push('retry-after')
  if (challenge) signals.push('challenge')
  if (captcha) signals.push('captcha')
  if (honeypot) signals.push('honeypot')
  if (vendor) signals.push(`waf:${vendor}`)

  let action = 'normal'
  if (status === 429) action = 'backoff'
  if (challenge || captcha) {
    // 200 上出现文案往往是普通页面里的验证码组件/文案，只算 caution；4xx/5xx 的挑战页才算 backoff。
    if (status >= 400 || status === 0) action = 'backoff'
    else if (action === 'normal') action = 'caution'
  }
  if (vendor && [403, 429, 503].includes(status) && action !== 'backoff') action = 'backoff'
  if (action === 'normal' && (status === 403 || status === 503)) action = 'caution'
  if (action === 'normal' && honeypot) action = 'caution'

  return {
    signals,
    vendor,
    retryAfterSeconds: retryAfter,
    action,
  }
}

/** 一行给日志/提醒用的中文描述（只给降速/等待建议，不给绕过手段）。 */
export function describeDefense(defense, host = '') {
  if (!defense || defense.action === 'normal') return ''
  const who = host ? `${host} ` : ''
  const why = defense.signals.length > 0 ? defense.signals.join(', ') : 'suspect'
  const wait = Number.isFinite(defense.retryAfterSeconds) && defense.retryAfterSeconds > 0
    ? `，建议等待约 ${defense.retryAfterSeconds} 秒后再请求`
    : '，建议降低请求速率'
  return defense.action === 'backoff'
    ? `目标防御信号：${who}疑似限流/拦截（${why}）${wait}`
    : `目标防御信号：${who}疑似防护（${why}）${wait}`
}
