/**
 * 沙箱管理层：把"解析不可信产物"和"工作执行"送到受控环境，宿主工具被收掉。
 *
 * 两个后端：
 * - AppContainer（Windows，无需管理员）：无 capability，出网与用户目录都不可达；
 *   只能跑"解析"这类不需要外网的命令。
 * - WSL / Linux 网络命名空间（win32 走 wsl.exe，linux 直接跑）：`unshare -Urnm`
 *   给独立的网络与挂载视图；需要出网时只连 unix socket 上的白名单代理。
 *
 * 失败一律 fail-closed：后端不可用就抛 SandboxUnavailableError，绝不回退宿主执行。
 */

import { spawn } from 'node:child_process'
import { closeSync, copyFileSync, fstatSync, mkdirSync, mkdtempSync, openSync, readdirSync, rmSync, statSync, unlinkSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const HERE = dirname(fileURLToPath(import.meta.url))
const APP_CONTAINER_PS1 = join(HERE, 'appcontainer-host.ps1')
const WSL_HOST = join(HERE, 'wsl-host.mjs')

/** 沙箱配置默认值（插件级）。 */
export const SANDBOX_DEFAULTS = {
  /** off=不启用；parse=只给解析沙箱；work=工作执行进沙箱；strict=两者都要求。 */
  mode: 'off',
  /** auto=按平台选（win32: appcontainer→wsl；linux: wsl；darwin: 无）。 */
  parseBackend: 'auto',
  /** auto=按平台选（win32/linux: wsl；darwin: 无）。 */
  workBackend: 'auto',
  wslDistro: 'Ubuntu-24.04',
  /** 单条命令默认超时（毫秒）。 */
  timeoutMs: 120000,
  /** 单条命令输出上限（字节）。 */
  outputBytes: 65536,
  /** AppContainer 内可用的 Python：python.exe 路径或安装目录；空=自动探测。 */
  pythonPath: '',
  /** 工作沙箱单进程内存上限（MB，0=不限）；Windows 用 Job Object，Linux 用 ulimit -v。 */
  memoryLimitMb: 0,
  /** 工作沙箱 CPU 时间上限（秒，0=不限）；Linux 用 ulimit -t。 */
  cpuLimitSeconds: 0,
  /** 工作沙箱进程数上限（0=不限）；Windows 用 Job Object，Linux 用 ulimit -u。 */
  processLimit: 0,
  /** 每任务允许的白名单出网连接数（0=不限）；超限一律拒绝并记审计。 */
  proxyQuota: 0,
}

const ENUMS = {
  mode: ['off', 'parse', 'work', 'strict'],
  parseBackend: ['auto', 'appcontainer', 'wsl', 'none'],
  workBackend: ['auto', 'wsl', 'none'],
}

export class SandboxUnavailableError extends Error {
  constructor(message) {
    super(message)
    this.name = 'SandboxUnavailableError'
    this.code = 'SANDBOX_UNAVAILABLE'
  }
}

/** 归一化 sandbox 配置；非法值回退默认并告警。 */
export function normalizeSandbox(raw, logger) {
  const config = { ...SANDBOX_DEFAULTS }
  const source = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}
  for (const [key, value] of Object.entries(source)) {
    if (!Object.hasOwn(SANDBOX_DEFAULTS, key)) {
      logger?.warn?.(`[artex] sandbox: 未知配置键 "${key}"，已忽略`)
      continue
    }
    if (value === undefined || value === null) continue
    if (Object.hasOwn(ENUMS, key)) {
      if (ENUMS[key].includes(value)) config[key] = value
      else logger?.warn?.(`[artex] sandbox.${key} 的值 "${value}" 非法，允许：${ENUMS[key].join(' | ')}；使用默认`)
      continue
    }
    if (key === 'timeoutMs' || key === 'outputBytes' || key === 'memoryLimitMb' || key === 'cpuLimitSeconds' || key === 'processLimit' || key === 'proxyQuota') {
      const numeric = Number(value)
      if (Number.isFinite(numeric) && numeric >= 0) config[key] = Math.floor(numeric)
      else logger?.warn?.(`[artex] sandbox.${key} 需要正数，收到 "${value}"；使用默认`)
      continue
    }
    config[key] = String(value)
  }
  return config
}

/** Windows 路径 → WSL 路径（C:\a\b → /mnt/c/a/b）。非 Windows 形式原样返回。 */
export function toWslPath(path) {
  const text = String(path ?? '')
  const match = /^([A-Za-z]):[\\/](.*)$/.exec(text)
  if (!match) return text.replaceAll('\\', '/')
  return `/mnt/${match[1].toLowerCase()}/${match[2].replaceAll('\\', '/')}`
}

/**
 * 常驻的行协议子进程：stdin 一行一个 JSON 请求，stdout 一行一个 JSON 响应。
 * 启动失败或进程退出时，所有在途请求立刻失败（fail-closed，不无限等）。
 */
class LineHost {
  constructor({ command, args, label, logger, spawnImpl = spawn }) {
    this.label = label
    this.logger = logger
    this.spawnImpl = spawnImpl
    this.pending = new Map()
    this.seq = 0
    this.buffer = ''
    this.stderr = ''
    this.exited = false
    this.readyPromise = new Promise((resolveReady, rejectReady) => {
      this._resolveReady = resolveReady
      this._rejectReady = rejectReady
    })
    this.child = spawnImpl(command, args, { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })
    this.child.stdout.setEncoding('utf8')
    this.child.stdout.on('data', (chunk) => this._onData(chunk))
    this.child.stderr.setEncoding('utf8')
    this.child.stderr.on('data', (chunk) => {
      this.stderr += chunk
      if (this.stderr.length > 8000) this.stderr = this.stderr.slice(-8000)
    })
    this.child.on('error', (error) => this._failAll(error))
    this.child.on('exit', (code) => {
      this.exited = true
      this._failAll(new Error(`${this.label} 退出（code=${code}）${this.stderr ? `：${this.stderr.slice(-400)}` : ''}`))
    })
  }

  _onData(chunk) {
    this.buffer += chunk
    let index
    while ((index = this.buffer.indexOf('\n')) >= 0) {
      const line = this.buffer.slice(0, index).trim()
      this.buffer = this.buffer.slice(index + 1)
      if (!line) continue
      let message
      try {
        message = JSON.parse(line)
      } catch {
        continue
      }
      if (message.ready !== undefined) {
        if (message.ready) this._resolveReady(message)
        else this._rejectReady(new Error(`${this.label} 启动失败：${message.error || 'unknown'}`))
        continue
      }
      const waiter = message.id !== undefined ? this.pending.get(message.id) : undefined
      if (waiter) {
        this.pending.delete(message.id)
        waiter(message)
      }
    }
  }

  _failAll(error) {
    this._rejectReady(error)
    for (const waiter of this.pending.values()) waiter({ error: String(error?.message || error) })
    this.pending.clear()
  }

  /** 等待宿主就绪（带超时）。 */
  async ready(timeoutMs = 20000) {
    let timer
    const timeout = new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error(`${this.label} 启动超时（${timeoutMs}ms）`)), timeoutMs)
    })
    try {
      return await Promise.race([this.readyPromise, timeout])
    } finally {
      clearTimeout(timer)
    }
  }

  /** 发一个请求并等响应；超时或进程退出都以 error 返回。 */
  request(payload, timeoutMs) {
    if (this.exited) return Promise.resolve({ error: `${this.label} 已退出` })
    const id = `r${++this.seq}`
    return new Promise((resolveRequest) => {
      const timer = setTimeout(() => {
        this.pending.delete(id)
        resolveRequest({ error: `${this.label} 请求超时（${timeoutMs}ms）` })
      }, Math.max(1000, timeoutMs))
      this.pending.set(id, (message) => {
        clearTimeout(timer)
        resolveRequest(message)
      })
      try {
        this.child.stdin.write(`${JSON.stringify({ id, ...payload })}\n`)
      } catch (error) {
        clearTimeout(timer)
        this.pending.delete(id)
        resolveRequest({ error: String(error?.message || error) })
      }
    })
  }

  async dispose() {
    try {
      await this.request({ op: 'shutdown' }, 3000).catch(() => {})
    } catch {
      /* ignore */
    }
    try {
      this.child.stdin.end()
    } catch {
      /* ignore */
    }
    try {
      this.child.kill()
    } catch {
      /* ignore */
    }
  }
}

/** WSL / 原生 Linux 后端。 */
class LinuxBackend {
  constructor({ distro, platform, logger }) {
    this.name = platform === 'win32' ? 'wsl' : 'linux'
    this.distro = distro
    this.platform = platform
    this.logger = logger
    this.host = undefined
  }

  async start() {
    const helper = this.platform === 'win32' ? toWslPath(WSL_HOST) : WSL_HOST
    const command = this.platform === 'win32' ? 'wsl.exe' : process.execPath
    const args = this.platform === 'win32'
      ? ['-d', this.distro, '--', 'node', helper]
      : [WSL_HOST]
    this.host = new LineHost({ command, args, label: `artex-${this.name}`, logger: this.logger })
    await this.host.ready(25000)
    const probe = await this.host.request({ op: 'probe', timeoutMs: 15000 }, 25000)
    if (probe?.ok !== true) {
      throw new SandboxUnavailableError(
        `${this.name} 沙箱不可用：unshare 探测失败（${probe?.error || probe?.detail?.err || 'unknown'}）`,
      )
    }
    return this
  }

  async run({ command, work, artifact, network, allow, timeoutMs, outputBytes, quota = 0, quotaLimited = false, auditPath, limits = {} }) {
    const request = {
      op: 'run',
      command,
      work: work ? (this.platform === 'win32' ? toWslPath(work) : work) : undefined,
      artifact: artifact ? (this.platform === 'win32' ? toWslPath(artifact) : artifact) : undefined,
      network: network === 'proxy' ? 'proxy' : 'none',
      allow: network === 'proxy' ? allow : [],
      timeoutMs,
      outputBytes,
      quota,
      quotaLimited: quotaLimited === true,
      auditPath: auditPath ? (this.platform === 'win32' ? toWslPath(auditPath) : auditPath) : undefined,
      memoryKb: limits.memoryLimitMb > 0 ? limits.memoryLimitMb * 1024 : 0,
      cpuSeconds: limits.cpuLimitSeconds > 0 ? limits.cpuLimitSeconds : 0,
      processLimit: limits.processLimit > 0 ? limits.processLimit : 0,
    }
    const result = await this.host.request(request, timeoutMs + 20000)
    return {
      backend: this.name,
      code: typeof result.code === 'number' ? result.code : 126,
      out: String(result.out ?? ''),
      err: String(result.err ?? result.error ?? ''),
      ms: Number(result.ms) || 0,
      timeout: result.timeout === true,
      proxy: result.proxy,
    }
  }

  async dispose() {
    await this.host?.dispose()
  }
}

/** 找可用的 Windows Python：显式配置 → 环境变量 → DSH 运行时 → PATH。 */
export function findPython(explicit, { platform = process.platform, env = process.env, home = homedir() } = {}) {
  if (platform !== 'win32') return undefined
  const candidates = []
  const add = (value) => {
    if (value) candidates.push(String(value))
  }
  add(explicit)
  add(env.ARTEX_PYTHON)
  const runtimes = join(home, '.dsh', 'dsh-runtimes')
  try {
    for (const name of readdirSync(runtimes)) add(join(runtimes, name, 'dependencies', 'python', 'python.exe'))
  } catch {
    /* 没有 DSH 运行时目录就跳过 */
  }
  for (const dir of String(env.PATH || '').split(';')) {
    const trimmed = dir.trim()
    if (trimmed) add(join(trimmed, 'python.exe'))
  }
  for (const exe of candidates) {
    try {
      if (statSync(exe).isFile()) return { exe, dir: dirname(exe) }
    } catch {
      /* 下一个候选 */
    }
  }
  return undefined
}

/** Windows AppContainer 后端（无需管理员；无网、读不到用户目录）。 */
class AppContainerBackend {
  constructor({ logger, python, limits = {} }) {
    this.name = 'appcontainer'
    this.logger = logger
    this.python = python
    this.limits = limits
    this.host = undefined
    this.workRoot = undefined
    this.info = undefined
    /** 串行化 parse：PowerShell 宿主一次只跑一条命令，且暂存目录要跑完即删（N48）。 */
    this.lock = Promise.resolve()
  }

  withLock(fn) {
    const run = this.lock.then(fn, fn)
    this.lock = run.then(() => undefined, () => undefined)
    return run
  }

  async start() {
    this.workRoot = mkdtempSync(join(tmpdir(), 'artex-sandbox-'))
    const args = ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', APP_CONTAINER_PS1, '-Work', this.workRoot]
    if (this.python?.dir) args.push('-PythonDir', this.python.dir)
    if (this.limits.memoryLimitMb > 0) args.push('-MemoryMb', String(this.limits.memoryLimitMb))
    if (this.limits.processLimit > 0) args.push('-Processes', String(this.limits.processLimit))
    this.host = new LineHost({
      command: 'powershell.exe',
      args,
      label: 'artex-appcontainer',
      logger: this.logger,
    })
    const ready = await this.host.ready(60000)
    const probe = await this.host.request({ op: 'probe', timeoutMs: 20000 }, 30000)
    if (probe?.ok !== true) {
      throw new SandboxUnavailableError(`AppContainer 沙箱不可用：探测失败（${probe?.error || probe?.code || 'unknown'}）`)
    }
    this.info = { ...ready, probe: probe.ok === true }
    return this.info
  }

  async run({ command, cwd, timeoutMs, outputBytes }) {
    const result = await this.host.request(
      { op: 'run', command, cwd: cwd || this.workRoot, timeoutMs, outputBytes },
      timeoutMs + 20000,
    )
    return {
      backend: this.name,
      code: typeof result.code === 'number' ? result.code : 126,
      out: String(result.out ?? ''),
      err: String(result.err ?? result.error ?? ''),
      ms: Number(result.ms) || 0,
      timeout: result.code === 124,
    }
  }

  /** 解析完清掉这个暂存目录：任务之间只共享 workRoot 这一层，不再留可见的 inbox。 */
  cleanupStaged(stagedPath) {
    try {
      rmSync(dirname(stagedPath), { recursive: true, force: true })
    } catch {
      /* 容器还占着就留给系统清理 */
    }
  }

  /** 把产物复制进被 ACL 授权的目录：AppContainer 读不到授权范围之外的路径。 */
  stageArtifact(artifact) {
    // 打开源文件拿 fd 并记下身份；复制前后各核对一次路径仍指向同一个文件，
    // 缩小"检查后把产物换成指向外部的符号链接/junction"的 TOCTOU 窗口。
    let before
    const fd = openSync(artifact, 'r')
    try {
      before = fstatSync(fd, { bigint: true })
    } finally {
      closeSync(fd)
    }
    if (!before.isFile()) throw new Error(`artex_parse 只接受单个文件：${artifact}`)
    const inbox = join(this.workRoot, `inbox-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`)
    mkdirSync(inbox, { recursive: true })
    const target = join(inbox, basename(artifact))
    try {
      copyFileSync(artifact, target)
      const current = statSync(artifact, { bigint: true })
      const copied = statSync(target, { bigint: true })
      if (current.dev !== before.dev || current.ino !== before.ino || current.size !== before.size || copied.size !== before.size) {
        throw new Error(`artex_parse 产物在校验期间发生变化，已拒绝：${artifact}`)
      }
    } catch (error) {
      try { unlinkSync(target) } catch { /* 可能尚未写出 */ }
      throw error
    }
    return target
  }

  async dispose() {
    await this.host?.dispose()
    if (this.workRoot) {
      try {
        rmSync(this.workRoot, { recursive: true, force: true })
      } catch {
        /* 目录可能被 AppContainer 占用，留给系统清理 */
      }
    }
  }
}

/** 沙箱管理器：选择后端、准备产物、执行、收敛。 */
export class SandboxManager {
  constructor({ config, logger, platform = process.platform, spawnImpl }) {
    this.config = normalizeSandbox(config, logger)
    this.logger = logger
    this.platform = platform
    this.spawnImpl = spawnImpl
    this.backends = new Map()
    /** 模式 → 就绪 promise（任务级 mode 覆盖也走这里，N47）。 */
    this.readyStates = new Map()
    /** taskId → 出网统计（配额与审计用）。 */
    this.usage = new Map()
    /** taskId → 串行锁：同任务并发 exec 不绕过 proxyQuota。 */
    this.taskLocks = new Map()
    this.python = findPython(this.config.pythonPath, { platform, env: process.env, home: homedir() })
  }

  get mode() {
    return this.config.mode
  }

  /** 解析出本任务生效的沙箱模式（任务策略 > 插件配置），非法值回退配置。 */
  resolveMode(mode) {
    return ['off', 'parse', 'work', 'strict'].includes(mode) ? mode : this.config.mode
  }

  needsParse(mode = this.config.mode) {
    return ['parse', 'strict'].includes(this.resolveMode(mode))
  }

  needsWork(mode = this.config.mode) {
    return ['work', 'strict'].includes(this.resolveMode(mode))
  }

  /** 解析后端名（auto 按平台）。返回 'appcontainer' | 'wsl' | 'linux' | 'none'。 */
  parseBackendName() {
    const configured = this.config.parseBackend
    if (configured !== 'auto') return configured
    if (this.platform === 'win32') return 'appcontainer'
    if (this.platform === 'linux') return 'linux'
    return 'none'
  }

  /** 工作后端名（auto 按平台）。 */
  workBackendName() {
    const configured = this.config.workBackend
    if (configured !== 'auto') return configured
    if (this.platform === 'win32') return 'wsl'
    if (this.platform === 'linux') return 'linux'
    return 'none'
  }

  async backend(name, kind) {
    if (name === 'none') throw new SandboxUnavailableError(`${kind} 沙箱后端被配置为 none`)
    const key = `${name}:${kind}`
    if (this.backends.has(key)) return this.backends.get(key)
    let backend
    if (name === 'appcontainer') {
      if (this.platform !== 'win32') throw new SandboxUnavailableError('AppContainer 只在 Windows 上可用')
      backend = new AppContainerBackend({ logger: this.logger, python: this.python, limits: this.config })
    } else if (name === 'wsl' || name === 'linux') {
      if (name === 'wsl' && this.platform !== 'win32') throw new SandboxUnavailableError('wsl 后端只在 Windows 上可用')
      if (name === 'linux' && this.platform !== 'linux') throw new SandboxUnavailableError('linux 后端只在 Linux 上可用')
      backend = new LinuxBackend({ distro: this.config.wslDistro, platform: this.platform, logger: this.logger })
    } else {
      throw new SandboxUnavailableError(`未知沙箱后端：${name}`)
    }
    try {
      await backend.start()
    } catch (error) {
      this.backends.delete(key)
      throw error instanceof SandboxUnavailableError
        ? error
        : new SandboxUnavailableError(`${kind} 沙箱启动失败：${error?.message || error}`)
    }
    this.backends.set(key, backend)
    return backend
  }

  /**
   * 任务启动时调用：按 mode 探测所需后端，失败抛错（引擎据此拒绝启动任务）。
   * mode 为空时用插件配置；任务级 sandbox_mode 覆盖必须显式传入（N47）。
   */
  async ensure(mode) {
    const effective = this.resolveMode(mode)
    if (effective === 'off') return this.describe(effective)
    const cached = this.readyStates.get(effective)
    if (cached) {
      try { return await cached } catch { this.readyStates.delete(effective) }
    }
    const promise = (async () => {
      const result = { mode: effective, parse: undefined, work: undefined }
      if (this.needsParse(effective)) {
        result.parse = await this.backend(this.parseBackendName(), 'parse')
      }
      if (this.needsWork(effective)) {
        result.work = await this.backend(this.workBackendName(), 'work')
      }
      return result
    })()
    this.readyStates.set(effective, promise)
    try {
      return await promise
    } catch (error) {
      this.readyStates.delete(effective)
      throw error
    }
  }

  /**
   * 工作执行：仅当 mode 为 work/strict 且 work 后端可用。
   * @param {{command: string, work?: string, timeoutMs?: number, network?: 'none'|'target', allow?: string[]}} spec
   */
  async exec(spec) {
    const effective = this.resolveMode(spec?.mode)
    if (effective === 'off' || effective === 'parse') {
      throw new SandboxUnavailableError('本任务未启用工作沙箱（sandbox.mode 不是 work/strict）')
    }
    const backend = await this.backend(this.workBackendName(), 'work')
    const taskKey = spec?.taskId ? String(spec.taskId) : undefined
    if (taskKey) {
      // 同任务并发 exec 串行化：配额余量在进入时算出，不会两个请求都读到旧用量。
      const prev = this.taskLocks.get(taskKey) ?? Promise.resolve()
      const next = prev.then(() => this._execWith(backend, spec), () => this._execWith(backend, spec))
      this.taskLocks.set(taskKey, next.then(() => undefined, () => undefined))
      return next
    }
    return this._execWith(backend, spec)
  }

  async _execWith(backend, spec) {
    const allow = Array.isArray(spec.allow) ? spec.allow : []
    const network = spec.network === 'target' && allow.length > 0 ? 'proxy' : 'none'
    const taskId = spec.taskId ? String(spec.taskId) : undefined
    const usage = taskId ? (this.usage.get(taskId) || { allowed: 0, denied: 0, quotaExceeded: 0 }) : undefined
    const quota = this.config.proxyQuota > 0 && taskId
      ? Math.max(0, this.config.proxyQuota - (usage?.allowed || 0))
      : 0
    const result = await backend.run({
      command: spec.command,
      work: spec.work,
      network,
      allow,
      timeoutMs: spec.timeoutMs || this.config.timeoutMs,
      outputBytes: this.config.outputBytes,
      quota,
      quotaLimited: this.config.proxyQuota > 0,
      auditPath: spec.auditPath,
      limits: this.config,
    })
    if (taskId && result.proxy) {
      const next = {
        allowed: (usage?.allowed || 0) + (Number(result.proxy.allowed) || 0),
        denied: (usage?.denied || 0) + (Number(result.proxy.denied) || 0),
        quotaExceeded: (usage?.quotaExceeded || 0) + (Number(result.proxy.quotaExceeded) || 0),
      }
      this.usage.set(taskId, next)
      result.usage = next
      result.quota = this.config.proxyQuota
    }
    return result
  }

  /**
   * 解析不可信产物：只在 parse/strict 模式下可用，永远无网。
   * appcontainer 后端会先把产物复制进授权目录；linux 后端只读 bind。
   */
  async parse({ artifact, command, timeoutMs, mode }) {
    const effective = this.resolveMode(mode)
    if (effective === 'off') {
      throw new SandboxUnavailableError('本任务未启用沙箱（sandbox.mode=off）')
    }
    const name = this.parseBackendName()
    const backend = await this.backend(name, 'parse')
    const limit = timeoutMs || this.config.timeoutMs
    if (backend.name === 'appcontainer') {
      // 串行 + 用完即删：任务 B 的暂存 inbox 不可能在任务 A 的命令执行期间存在（N48）。
      return backend.withLock(async () => {
        const staged = backend.stageArtifact(artifact)
        try {
          // AppContainer 下 dir/vol 会因读不到卷信息报 "Access is denied"，列目录用 for。
          const script = command || 'for %%i in (*) do @echo %%~zi %%~nxi'
          const result = await backend.run({ command: script, cwd: dirname(staged), timeoutMs: limit, outputBytes: this.config.outputBytes })
          return { ...result, artifact: staged, staged: true }
        } finally {
          backend.cleanupStaged(staged)
        }
      })
    }
    const script = command || 'ls -l /tmp/artex/in/artifact; file /tmp/artex/in/artifact 2>/dev/null || true'
    const result = await backend.run({
      command: script,
      artifact,
      network: 'none',
      allow: [],
      timeoutMs: limit,
      outputBytes: this.config.outputBytes,
    })
    return { ...result, artifact, staged: false }
  }

  /** 当前配置与可用性（写进启动回执/报告，不触发探测）。 */
  describe(mode) {
    const effective = this.resolveMode(mode)
    return {
      mode: effective,
      parse_backend: effective === 'off' ? 'none' : this.parseBackendName(),
      work_backend: ['work', 'strict'].includes(effective) ? this.workBackendName() : 'none',
      timeout_ms: this.config.timeoutMs,
      python: this.python ? this.python.exe : 'none',
      limits: {
        memory_mb: this.config.memoryLimitMb,
        cpu_seconds: this.config.cpuLimitSeconds,
        processes: this.config.processLimit,
      },
      proxy_quota: this.config.proxyQuota,
    }
  }

  /** 某任务累计的出网统计（报告与状态用）。 */
  usageOf(taskId) {
    const usage = this.usage.get(String(taskId ?? ''))
    return usage ? { ...usage, quota: this.config.proxyQuota } : undefined
  }

  async dispose() {
    for (const backend of this.backends.values()) {
      try {
        await backend.dispose()
      } catch {
        /* 单个后端收尾失败不影响其它 */
      }
    }
    this.backends.clear()
    this.readyStates.clear()
    this.taskLocks.clear()
  }
}




