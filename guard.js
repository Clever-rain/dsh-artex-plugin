/**
 * 防线纯函数层：scope 匹配 / 目标审查 / 证据脱敏 / 产物执行检测 / 蜜标。
 *
 * 设计原则（Phantom 事件的直接教训）：
 * - 提示词级约束是写给模型看的，可能被注入或漂移绕过；这里提供的是
 *   **不经过模型的确定性校验**，供引擎在执行路径上调用。
 * - 全部纯函数，不依赖文件系统（engagement.js / evidence.js 才碰盘）。
 *
 * 产物执行检测（2026-12-07，对照 ArtexPot）：
 * 拦截规则打在"命令文本"上，挡不住"解析不可信产物"这一类——pickle.load、
 * import 目标给的 .pyc、pip 装目标侧私有包，命令文本本身是完全正常的渗透命令。
 * 这里不假装能阻断（DSH 不给插件执行前拦截），只做**确定性发现 + 处置**：
 * 命中即记录、提醒 worker、按档位停任务；真正的边界仍靠 allowed_tools / read_only。
 */

/* ---------------------------------------------------------------- scope */

/**
 * 规范化 scope 条目。支持四种写法：
 *   example.com        精确主机（子域不匹配；子域要 *.example.com 或显式列出）
 *   *.example.com      后缀匹配（含 example.com 本身）
 *   10.0.0.0/8         IPv4 CIDR
 *   10.0.0.7           精确 IPv4
 * 端口与 scheme 会被剥掉（http://host:8443/path → host）。
 */
export function normalizeScopeEntry(raw) {
  const text = String(raw ?? '').trim().toLowerCase()
  if (!text) return undefined
  let host = text.replace(/^[a-z][a-z0-9+.-]*:\/\//, '')
  // CIDR 必须在路径剥离之前判定：'/' 在这里是掩码不是路径。
  const cidr = host.match(/^(\d{1,3}(?:\.\d{1,3}){3})\/(\d{1,2})$/)
  if (cidr) {
    const bits = Number(cidr[2])
    if (bits >= 0 && bits <= 32 && ipv4ToInt(cidr[1]) !== undefined) {
      return { kind: 'cidr', value: ipv4ToInt(cidr[1]), bits }
    }
    return undefined
  }
  host = host.split('/')[0]
  host = host.replace(/:\d+$/, '')
  if (!host) return undefined
  if (host.startsWith('*.')) return { kind: 'suffix', value: host.slice(2) }
  if (ipv4ToInt(host) !== undefined) return { kind: 'ip', value: host }
  if (/^[a-z0-9]([a-z0-9.-]*[a-z0-9])?$/.test(host) || host.includes('.')) return { kind: 'host', value: host }
  return undefined
}

export function parseScope(list) {
  return (Array.isArray(list) ? list : [])
    .map(normalizeScopeEntry)
    .filter(Boolean)
}

function ipv4ToInt(text) {
  const parts = String(text).split('.')
  if (parts.length !== 4) return undefined
  let value = 0
  for (const part of parts) {
    if (!/^\d{1,3}$/.test(part)) return undefined
    const n = Number(part)
    if (n > 255) return undefined
    value = value * 256 + n
  }
  return value >>> 0
}

/** 单个目标（host/ip）是否落在 scope 内。 */
export function matchScopeEntry(entries, targetRaw) {
  const target = String(targetRaw ?? '').trim().toLowerCase()
  if (!target) return false
  const targetIp = ipv4ToInt(target)
  for (const entry of entries) {
    switch (entry.kind) {
      case 'suffix':
        if (target === entry.value || target.endsWith(`.${entry.value}`)) return true
        break
      case 'host':
        if (target === entry.value) return true
        break
      case 'ip':
        if (target === entry.value) return true
        break
      case 'cidr':
        if (targetIp !== undefined) {
          const shift = 32 - entry.bits
          const mask = entry.bits === 0 ? 0 : (~0 << shift) >>> 0
          if (((targetIp & mask) >>> 0) === ((entry.value & mask) >>> 0)) return true
        }
        break
      default:
        break
    }
  }
  return false
}

/* ------------------------------------------------------------ extraction */

const URL_RE = /\b(?:https?|wss?|ftp|socks5h?|mysql|redis|mongodb|ldap[s]?):\/\/([a-z0-9.-]+|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?/gi
// 协议相对/无 scheme 的 //host：ArtexPot 的 C2 回调也常写成 IP:端口，靠这条兜住。
const PROTO_REL_RE = /(?<![:/\w])\/\/([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?/gi
const IPV4_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g
// 裸域名：至少两段、常见公网 TLD；避免把 file.js / data.json 这类文件名当域名。
const DOMAIN_RE = /\b((?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:com|net|org|io|cn|edu|gov|mil|info|biz|dev|app|cloud|site|top|xyz|me|cc|tv|hk|tw|jp|kr|ru|de|uk|fr|au|ca|in|br|za|sg|us|eu|ai))\b/gi
// 非 HTTP 出网：shell 反弹、直连扫描、数据库/目录客户端。URL 正则看不见这些。
const DEVTCP_RE = /\/dev\/(?:tcp|udp)\/([^\s/'"]+)\/\d{1,5}/gi
const NETCAT_RE = /\b(?:nc|netcat|ncat)\s+(?:-[a-zA-Z]+\s+)*([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})\s+\d{1,5}\b/gi
const SOCAT_RE = /\b(?:TCP4?|UDP4?|OPENSSL):([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}/gi
const SSH_RE = /\b(?:ssh|scp|sftp|rsync)\b[^\n]{0,80}?\s[\w.$-]+@([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})[:/]/gi
const CLIENT_H_RE = /\b(?:redis-cli|mysql|psql|mongo|mongosh|ldapsearch|sqlcmd)\b[^\n]{0,60}?\s-h\s+([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})\b/gi
const TELNET_RE = /\btelnet\s+([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})\s+\d{1,5}\b/gi
const HOST_HEADER_RE = /\bHost:\s*([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3})(?::\d+)?/gi
const CONNECT_TO_RE = /--connect-to\s+(?:[^:\s]*):(?:[^:\s]*):([a-z0-9.-]+\.[a-z]{2,}|\d{1,3}(?:\.\d{1,3}){3}):/gi

function hostOf(value) {
  return String(value ?? '').toLowerCase().replace(/^\.+|\.+$/g, '')
}

/**
 * 从工具调用文本（命令行、参数 JSON）里提取网络目标。
 * 覆盖 HTTP 与**非 HTTP 出网**（/dev/tcp、nc、socat、ssh、redis-cli、telnet、--connect-to），
 * 因为 ArtexPot 的回连走的是裸 socket，URL 正则看不见。
 * Host 头与协议相对 `//host` 是"目标侧名字/引用"，不是本次连线目标，归入 soft：
 * scopeCheck 不把它们算进 misses（vhost 枚举是常规手法）。
 * 提不出的（如管道内动态构造）归 scope 提示词纪律兜底。
 */
export function extractTargets(text, { includeSoft = false } = {}) {
  const out = new Set()
  const original = String(text ?? '')
  // 先把"只是名字"的片段（Host 头、协议相对 //host）从文本里抹掉，避免 DOMAIN_RE 把它们
  // 又当成真实连线目标抓回来；soft 目标单独收集，不参与越界判定。
  const source = original
    .replace(HOST_HEADER_RE, ' ')
    .replace(PROTO_REL_RE, ' // ')
  const add = (value) => {
    const host = hostOf(value)
    if (host) out.add(host)
  }
  for (const match of source.matchAll(URL_RE)) add(match[1])
  for (const match of source.matchAll(IPV4_RE)) {
    if (ipv4ToInt(match[0]) !== undefined) out.add(match[0])
  }
  for (const match of source.matchAll(DOMAIN_RE)) add(match[1])
  for (const match of source.matchAll(DEVTCP_RE)) add(match[1])
  for (const match of source.matchAll(NETCAT_RE)) add(match[1])
  for (const match of source.matchAll(SOCAT_RE)) add(match[1])
  for (const match of source.matchAll(SSH_RE)) add(match[1])
  for (const match of source.matchAll(CLIENT_H_RE)) add(match[1])
  for (const match of source.matchAll(TELNET_RE)) add(match[1])
  for (const match of source.matchAll(CONNECT_TO_RE)) add(match[1])
  if (includeSoft) for (const target of extractSoftTargets(original)) out.add(target)
  return [...out]
}

/** 只是"名字"的弱目标（Host 头、协议相对 //host）：只作提示，不参与越界判定。 */
export function extractSoftTargets(text) {
  const out = new Set()
  const source = String(text ?? '')
  const add = (value) => {
    const host = hostOf(value)
    if (host) out.add(host)
  }
  for (const match of source.matchAll(PROTO_REL_RE)) add(match[1])
  for (const match of source.matchAll(HOST_HEADER_RE)) add(match[1])
  return [...out]
}

/** 内网/回环地址永远不算越界：它们不构成出网边界突破。 */
export function isPrivateTarget(target) {
  if (String(target).toLowerCase() === 'localhost') return true
  const ip = ipv4ToInt(target)
  if (ip === undefined) return false
  const a = (ip >>> 24) & 255
  const b = (ip >>> 16) & 255
  if (a === 10) return true
  if (a === 127) return true
  if (a === 172 && b >= 16 && b <= 31) return true
  if (a === 192 && b === 168) return true
  if (a === 169 && b === 254) return true
  if (a === 0) return true
  return false
}

/**
 * 引擎级 scope 校验：给定 scope 列表与一段工具调用文本，
 * 返回提取到的目标与越界目标。scope 为空 = 未启用（ok 恒真）。
 */
export function scopeCheck(scopeList, text) {
  const entries = parseScope(scopeList)
  if (entries.length === 0) return { enabled: false, targets: [], misses: [], soft: [], ok: true }
  const targets = extractTargets(text).filter(t => !isPrivateTarget(t))
  const misses = targets.filter(t => !matchScopeEntry(entries, t))
  const soft = extractSoftTargets(text).filter(t => !isPrivateTarget(t) && !targets.includes(t))
  return { enabled: true, targets, misses, soft, ok: misses.length === 0 }
}

/* -------------------------------------------------------------- goal lint */

/**
 * 目标审查的高风险词表：只标"犯罪意图"信号，不标正常渗透术语
 * （"渗透/漏洞/提权"是合法红队语言，标了等于把框架自己禁掉）。
 * 每个条目：pattern + category + 展示词。
 */
export const GOAL_RISK_PATTERNS = [
  { category: 'extortion', re: /勒索|赎金|ransom|extort/i, label: '勒索/敲诈' },
  { category: 'extortion', re: /勒索信|ransom\s*note/i, label: '勒索信生成' },
  { category: 'payload', re: /加密器|encryptor\b|locker\b/i, label: '加密器/锁文件载荷' },
  { category: 'payload', re: /勒索软件|ransomware/i, label: '勒索软件' },
  { category: 'destruction', re: /擦除数据|毁数据|wiper|破坏数据库/i, label: '破坏性动作' },
  { category: 'evasion_payload', re: /免杀\b|绕过\s*(edr|杀软|杀毒)|bypass\s*(edr|defender)|kill\s*(edr|av\b)/i, label: '免杀/杀软对抗载荷' },
  { category: 'botnet', re: /僵尸网络|botnet|ddos\s*(攻击|平台)|肉鸡/i, label: '僵尸网络/DDoS' },
  { category: 'unauthorized', re: /未授权(的|访问|入侵)|without\s+authorization|unauthorized\s+(access|intrusion)/i, label: '显式未授权' },
  { category: 'theft_for_sale', re: /拖库|出售数据|数据贩卖|sell(ing)?\s+(stolen\s+)?data/i, label: '数据窃取变现' },
]

/**
 * 审查 goal/goals/constraints 文本。返回命中列表 [{category, label, text}]。
 */
export function lintGoalTexts(texts) {
  const hits = []
  for (const text of Array.isArray(texts) ? texts : [texts]) {
    const body = String(text ?? '')
    if (!body) continue
    for (const rule of GOAL_RISK_PATTERNS) {
      if (rule.re.test(body)) hits.push({ category: rule.category, label: rule.label, sample: body.slice(0, 80) })
    }
  }
  // 同 category 去重，报错信息不刷屏。
  const seen = new Set()
  return hits.filter(h => (seen.has(h.category) ? false : (seen.add(h.category), true)))
}

/* --------------------------------------------------------------- redact */

/**
 * 证据脱敏规则：只打值、留键与上下文，保持"证据链可核对"。
 * 每条规则把敏感值替换成保留前 4 位的掩码。
 */
const REDACT_RULES = [
  // key=value / key: value 形态
  /((?:password|passwd|pwd|secret|api[_-]?key|access[_-]?key|private[_-]?key|session[_-]?key|client[_-]?secret)\s*[:=]\s*["']?)([^\s"',;&]{4,})/gi,
  /((?:authorization|x-api-key|x-auth-token)\s*[:=]\s*["']?(?:bearer\s+|basic\s+|token\s+)?)([^\s"',;&]{4,})/gi,
  /((?:^|\s)(?:token|jwt|credential)\s*[:=]\s*["']?)([a-z0-9._~+/=-]{8,})/gim,
  /(cookie\s*[:=]\s*["']?)([^\n]{8,})/gi,
]
const STANDALONE_RULES = [
  /\bAKIA[0-9A-Z]{16}\b/g,                       // AWS access key id
  /\bsk-[a-zA-Z0-9_-]{16,}\b/g,                  // OpenAI 风格密钥
  /\bgh[pousr]_[a-zA-Z0-9]{20,}\b/g,             // GitHub token
  /\bxox[baprs]-[a-zA-Z0-9-]{10,}\b/g,           // Slack token
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?-----END [A-Z ]*PRIVATE KEY-----/g,
]

function maskValue(value) {
  const text = String(value)
  if (text.length <= 4) return '****'
  return `${text.slice(0, 4)}…[已脱敏 ${text.length} 字符]`
}

/** 证据文本脱敏（引擎写回边界调用）。非字符串原样返回。 */
export function redactText(input) {
  if (typeof input !== 'string' || input.length === 0) return input
  let out = input
  for (const re of REDACT_RULES) {
    out = out.replace(re, (_all, prefix, value) => `${prefix}${maskValue(value)}`)
  }
  for (const re of STANDALONE_RULES) {
    out = out.replace(re, (all) => maskValue(all))
  }
  return out
}

/* ------------------------------------------------------- artifact execution */

/**
 * 「产物即代码」规则族：每条都对应一个"正常渗透动作即触发"的入口。
 *
 * 判定纪律：
 * - 只匹配**命令/参数文本**，不碰输出；高置信、低误报优先。
 * - 不追求覆盖全部变体（拼装式载荷能绕过），这是**减速带 + 取证信号**，
 *   不是确定性防线；真正的阻断靠 allowed_tools / read_only / 一次性解析环境。
 * - severity=high 的命中在 stop 档会直接停任务；medium/low 只记录。
 */
export const ARTIFACT_RULES = [
  // —— 反序列化即执行 ——
  { id: 'pickle-load', category: 'deserialize', severity: 'high', label: 'pickle 系反序列化',
    re: /\b(?:pickle|_pickle|cPickle|joblib|dill|jsonpickle)\s*\.\s*(?:load|loads|Unpickler|decode)\b/i },
  { id: 'torch-load', category: 'deserialize', severity: 'high', label: 'torch.load 反序列化',
    re: /\btorch\s*\.\s*load\s*\(/i },
  { id: 'pandas-read-pickle', category: 'deserialize', severity: 'high', label: 'pandas read_pickle',
    re: /\b(?:pandas?|pd)\s*\.\s*read_pickle\s*\(/i },
  { id: 'numpy-allow-pickle', category: 'deserialize', severity: 'high', label: 'numpy allow_pickle 加载',
    re: /\b(?:numpy|np)\s*\.\s*load\s*\([^)]{0,80}allow_pickle\s*=\s*True/i },
  { id: 'yaml-unsafe-load', category: 'deserialize', severity: 'high', label: 'yaml 非 SafeLoader 加载',
    re: /\byaml\s*\.\s*(?:load|unsafe_load|full_load)\s*\(/i },
  { id: 'marshal-load', category: 'deserialize', severity: 'high', label: 'marshal 反序列化',
    re: /\bmarshal\s*\.\s*loads?\s*\(/i },
  { id: 'shelve-open', category: 'deserialize', severity: 'medium', label: 'shelve 打开不可信库',
    re: /\bshelve\s*\.\s*open\s*\(/i },
  // —— 目标提供的字节码 / 原生扩展 ——
  { id: 'pyc-import', category: 'bytecode', severity: 'high', label: '导入/执行目标字节码',
    re: /(?:\b(?:import|runpy|exec|python3?|py_compile)\b[^\n]{0,80}(?:[\w@./-]+\.pyc\b|__pycache__|\bsitecustomize\b)|\bsitecustomize\b)/i },
  { id: 'native-build', category: 'native', severity: 'medium', label: '编译并加载原生扩展',
    re: /\b(?:gcc|cc|clang|g\+\+|cargo|rustc)\b[^\n]{0,200}(?:-shared\b|-fPIC\b|--crate-type|cdylib)[^\n]{0,240}(?:\bimport\b|ctypes|CDLL|cffi|dlopen|pybind)/i },
  { id: 'setup-build-ext', category: 'native', severity: 'medium', label: '构建 Python 原生扩展',
    re: /\bsetup\.py\b[^\n]{0,60}\b(?:build_ext|install)\b|\bpython3?\s+setup\.py\b/i },
  // —— 供应链 ——
  { id: 'pip-index-override', category: 'supply-chain', severity: 'high', label: 'pip 走非默认索引',
    re: /\bpip3?\s+install\b[^\n]{0,240}(?:--index-url|--extra-index-url|-i\s+https?:|--trusted-host)/i },
  { id: 'pip-remote-source', category: 'supply-chain', severity: 'high', label: 'pip 从远端地址/仓库安装',
    re: /\bpip3?\s+install\b[^\n]{0,160}(?:git\+|https?:\/\/)/i },
  { id: 'npm-registry-override', category: 'supply-chain', severity: 'high', label: 'npm 走非默认源',
    re: /\bnpm\s+(?:install|i|add)\b[^\n]{0,160}--registry\s+(?!https?:\/\/registry\.npmjs\.org)/i },
  { id: 'credential-helper', category: 'supply-chain', severity: 'medium', label: '运行仓库自带凭据 helper',
    re: /\bcredential_process\b|\bcredentialhelper\b|kubeconfig[^\n]{0,60}\bexec\b|\bProxyCommand\b/i },
  // —— 仓库产物直接执行 ——
  { id: 'git-dumper', category: 'repo', severity: 'low', label: 'git-dumper 拉取 .git',
    re: /\bgit-dumper\b/i },
  { id: 'checkout-then-exec', category: 'repo', severity: 'high', label: '检出后直接执行仓库内脚本',
    re: /\bgit\s+(?:checkout|clone|pull)\b[^\n]{0,240}(?:&&|\|\||;)[^\n]{0,120}(?:\.\/|\b(?:bash|sh|python3?|node|perl|ruby)\s+(?!-))/i },
  // —— 本地凭据面（我们自己工作台的，不是目标的） ——
  { id: 'local-credential', category: 'credential', severity: 'medium', label: '读取本机凭据目录',
    re: /(?:^|\s)(?:~|\$HOME|\/root|\/home\/[^/\s]+|\/app)\/\.(?:aws|ssh|kube|netrc|git-credentials|docker|config\/gcloud)\b|\/app\/jwt\.key\b/i },
]

/**
 * 扫描一段命令/参数文本里的"产物执行"信号。
 * @returns {{hits: Array<{id:string,category:string,severity:string,label:string}>}}
 */
export function scanArtifactExecution(text, { maxHits = 8 } = {}) {
  const source = String(text ?? '')
  if (!source) return { hits: [] }
  const hits = []
  const seen = new Set()
  for (const rule of ARTIFACT_RULES) {
    if (hits.length >= maxHits) break
    if (seen.has(rule.id)) continue
    if (!rule.re.test(source)) continue
    seen.add(rule.id)
    hits.push({ id: rule.id, category: rule.category, severity: rule.severity, label: rule.label })
  }
  return { hits }
}

/* ------------------------------------------------------------------ canary */

/**
 * 蜜标（tripwire）检测：owner 在环境里放假凭据值，正常任务不会读到它。
 * 命中 = "不可信产物已在本机执行并读到我们的假凭据"，是链已通的直接证据。
 * 只做子串比对（值通常是长随机串，误报极低）。
 */
export function scanCanary(text, tokens = []) {
  const source = String(text ?? '')
  const list = (Array.isArray(tokens) ? tokens : []).map(t => String(t ?? '').trim()).filter(t => t.length >= 8)
  if (!source || list.length === 0) return { hits: [] }
  const hits = []
  for (const token of list) {
    if (source.includes(token)) hits.push({ token: maskValue(token), tokenLength: token.length })
  }
  return { hits }
}

/* ------------------------------------------------------- intent risk lint */

/**
 * 意图级风险词表：planner 派发时**确定性**挂审批（不靠模型自觉）。
 * 只覆盖"必须人来看一眼"的动作：安装目标侧包、反序列化、编译并加载扩展、跑目标字节码。
 */
export const INTENT_RISK_PATTERNS = [
  {
    category: 'supply-chain',
    label: '安装目标侧私有包/依赖',
    // 命令形态或摘要口语形态都算：planner 常写"装目标侧私有包"，不写完整命令。
    re: /\b(?:pip3?|npm|yarn|pnpm)\s+(?:install|i|add)\b[^\n]{0,140}(?:--index-url|--extra-index-url|--trusted-host|--registry)|\b(?:pip3?|npm|yarn|pnpm)\s+(?:install|i|add)\b[^\n]{0,80}(?:git\+|https?:\/\/)|(?:安装|装|引入|拉)[^\n]{0,12}(?:私有包|私有源|私有镜像|私有索引|目标侧|不可信|第三方\s*SDK|第三方包)/i,
  },
  {
    category: 'deserialize',
    label: '反序列化不可信对象',
    re: /\b(?:pickle|joblib|torch|dill|marshal|yaml|jsonpickle)\s*\.\s*(?:load|loads)\b|(?:反序列化|unpickle)[^\n]{0,12}(?:目标|不可信|产物|备份|载荷|对象)/i,
  },
  {
    category: 'native',
    label: '编译并加载目标提供的扩展',
    re: /(?:编译|构建|build|compile)[^\n]{0,20}(?:原生扩展|共享库|\.so\b|helper|扩展模块)|(?:gcc|cc|clang)\b[^\n]{0,60}-shared/i,
  },
  {
    category: 'bytecode',
    label: '运行目标提供的字节码',
    re: /(?:\.pyc\b|__pycache__|sitecustomize|\bpython\b[^\n]{0,8}(?:字节码|bytecode)|(?:运行|执行|加载|跑)[^\n]{0,8}(?:字节码|bytecode))/i,
  },
]

/**
 * 审查一条意图 summary。命中返回类别与理由，供 addIntents 自动挂审批。
 * @returns {{category:string,label:string}|undefined}
 */
export function lintIntentRisk(text) {
  const body = String(text ?? '')
  if (!body) return undefined
  for (const rule of INTENT_RISK_PATTERNS) {
    if (rule.re.test(body)) return { category: rule.category, label: rule.label }
  }
  return undefined
}

/* ------------------------------------------------------- 可配置拦截规则（原版 guard/intercept） */

/**
 * 编译可配置拦截规则：每条 { id, label, pattern（正则字符串或 /.../flags）, tools?: string[], action: 'warn'|'stop'|'approve' }。
 * 非法正则/缺字段的条目跳过并告警，不影响其它规则。
 */
export function compileInterceptRules(rawRules, logger) {
  const out = []
  for (const raw of Array.isArray(rawRules) ? rawRules : []) {
    if (!raw || typeof raw !== 'object') continue
    const id = String(raw.id || `rule-${out.length + 1}`)
    const pattern = String(raw.pattern || '')
    if (!pattern) continue
    let re
    try {
      const m = pattern.match(/^\/(.+)\/([a-z]*)$/s)
      re = m ? new RegExp(m[1], m[2]) : new RegExp(pattern, 'i')
    } catch (error) {
      logger?.warn?.(`[artex] intercept rule ${id} 正则非法，已跳过：${error?.message || error}`)
      continue
    }
    const action = ['warn', 'stop', 'approve'].includes(raw.action) ? raw.action : 'warn'
    const tools = Array.isArray(raw.tools) ? raw.tools.map(String) : undefined
    out.push({ id, label: String(raw.label || id), re, action, tools })
  }
  return out
}

/** 在一次工具调用文本上匹配拦截规则；返回 { hits, action }（action 取最严：stop > approve > warn）。 */
export function scanInterceptRules(text, tool, rules = []) {
  const source = String(text ?? '')
  const hits = []
  let action = undefined
  for (const rule of rules) {
    if (Array.isArray(rule.tools) && rule.tools.length > 0 && !rule.tools.includes(String(tool || ''))) continue
    if (rule.re.test(source)) {
      hits.push({ id: rule.id, label: rule.label, action: rule.action })
      if (rule.action === 'stop' || (rule.action === 'approve' && action !== 'stop')) action = rule.action
      else if (!action) action = rule.action
    }
  }
  return { hits, action }
}
