/**
 * ARTEX 编排引擎：事件驱动的 planner / worker 闭环。
 *
 * 与 ARTEX（Go）的对应关系：
 *   plannerLoop      -> runLoop + plannerRound（每轮一个全新 planner 子会话）
 *   workerLoop × N   -> dispatchWorkers（并发上限 maxWorkers）
 *   frontier         -> task.intents 里 state==='open' 的节点
 *   debounce(800ms)  -> waitEvent + debounceMs
 *   heartbeat(≥600s) -> waitEvent 超时触发一轮巡检
 *   NotifyDone       -> finishWorker -> pushEvent({kind:'done'})
 *   NotifyFinding    -> reportFinding -> pushEvent({kind:'finding'})
 *   settlement       -> 超时先发收尾消息，宽限期后 interrupt
 *   KillWork/Steer   -> subagents.interrupt / subagents.sendMessage
 */

import { randomUUID } from 'node:crypto'
import {
  TaskStore, ResourceStore, TaskIndex, isValidTaskId,
  createTask, addActivity as graphAddActivity, addViolation as graphAddViolation,
} from './graph.js'
import { startRecordingProxy, appendTraffic, loadTraffic, maybeArchiveTraffic } from './traffic.js'
import { compileInterceptRules, createUntrustedNonce } from './guard.js'
import { classifyDefense, describeDefense } from './defense.js'
import { AssetStore } from './assets.js'
import { interruptChildren as interruptChildrenImpl, interruptChild as interruptChildImpl, runChild as runChildImpl, awaitChild as awaitChildImpl, outcome as outcomeImpl, abortOnly as abortOnlyImpl, abortOrTimeout as abortOrTimeoutImpl, nudge as nudgeImpl } from './runner.js'
import { runLoop as runLoopImpl, finish as finishImpl, completeGracefully as completeGracefullyImpl, beginSettling as beginSettlingImpl, drain as drainImpl, plannerRound as plannerRoundImpl, dispatchWorkers as dispatchWorkersImpl, runWorker as runWorkerImpl, finishWorker as finishWorkerImpl, pushEvent as pushEventImpl, wake as wakeImpl, waitEvent as waitEventImpl, sleepOrAbort as sleepOrAbortImpl, checkStalledWorkers as checkStalledWorkersImpl } from './scheduler.js'
import { maybeRunAnalyst as maybeRunAnalystImpl } from './analyst.js'
import { queueVerifier as queueVerifierImpl } from './verifier.js'
import { recordUsage as recordUsageImpl } from './usage.js'
import { addIntents as addIntentsImpl, addHint as addHintImpl, proveGoal as proveGoalImpl, setTodos as setTodosImpl, setBrief as setBriefImpl, setAnalysis as setAnalysisImpl, promoteIntent as promoteIntentImpl, roleForIntent as roleForIntentImpl, recordFacts as recordFactsImpl, recordFinding as recordFindingImpl, addResources as addResourcesImpl, runtimeForTask as runtimeForTaskImpl, retestFinding as retestFindingImpl, recordConflict as recordConflictImpl, retractFact as retractFactImpl, requestApproval as requestApprovalImpl, resolveApproval as resolveApprovalImpl } from './graph-ops.js'
import { snapshot as snapshotImpl, status as statusImpl, report as reportImpl, campaignStatus as campaignStatusImpl, campaignList as campaignListImpl } from './reporting.js'
import { handleSessionEvent as handleSessionEventImpl } from './session-indexer.js'
import { lintGoalTexts } from './guard.js'
import { loadEngagement, validateEngagement, ensureArtexGitignored } from './engagement.js'
import { loadSkillPacks } from './skills.js'
import { violationNudgePrompt, guardNudgePrompt, tokenCapSettlePrompt } from './prompts.js'
import { sleep } from './util.js'
import { normalizeConfig } from './config.js'
import { TOOL_NAMES, denyForRole, policyDenyForTask, sandboxDenyForMode } from './policy.js'
import { finishIntent } from './graph.js'
import { SandboxManager } from './sandbox/index.js'

export { DEFAULTS } from './config.js'

/** 按 cwd 缓存的 workspace store 上限（N36）：超出后按 LRU 淘汰，避开有活任务/待写内容的条目。 */
export const MAX_CACHED_STORES = 32


/** 任务模式优先级：任务参数 > 插件配置 > objective。 */
export function resolveTaskMode(taskMode, configMode) {
  if (taskMode) return taskMode === 'audit' ? 'audit' : 'objective'
  return configMode === 'audit' ? 'audit' : 'objective'
}

export class ArtexEngine {
  constructor({ ctx, config, logger }) {
    this.ctx = ctx
    const normalized = normalizeConfig(config || {}, logger)
    this.config = normalized.config
    this.logger = logger || console
    this.tasks = new Map() // taskId -> runtime
    this.roles = new Map() // child sessionId -> { taskId, role, intentId, writes, pending }
    this.stores = new Map() // cwd -> { tasks: TaskStore, resources: ResourceStore }
    this.index = new TaskIndex(this.config.indexPath, {
      onError: (error) => this.logger.warn?.(`[artex] task index error: ${error?.message || error}`),
    })
    this.providerName = this.config.provider
    this.disposed = false
    this.toolNames = [...TOOL_NAMES]
    /** 执行沙箱：mode=off 时是空壳，不做任何探测。 */
    this.sandbox = new SandboxManager({ config: this.config.sandbox, logger: this.logger })
  }

  /** 任务生效的沙箱模式：任务 policy > 插件配置。 */
  sandboxMode(task) {
    const mode = task?.policy?.sandboxMode || this.config.sandbox?.mode || 'off'
    return ['off', 'parse', 'work', 'strict'].includes(mode) ? mode : 'off'
  }

  /** 真实注册的工具名（index.js 注册后注入；缺省用 policy 的静态清单）。 */
  setToolNames(names) {
    if (Array.isArray(names) && names.length > 0) this.toolNames = [...names]
  }

  denyFor(role) {
    return denyForRole(role, this.toolNames)
  }

  /** 角色 deny ∪ 任务级沙箱策略（read_only/allowed_tools）∪ 执行沙箱的宿主工具 deny。 */
  denyForTask(task, role) {
    const base = policyDenyForTask(task?.policy || {}, role, this.toolNames)
    const extra = sandboxDenyForMode(this.sandboxMode(task))
    return [...new Set([...base, ...extra])]
  }

  get subagents() {
    return this.ctx.subagents
  }

  /* ------------------------------------------------------------- plumbing */

  storeFor(cwd) {
    let entry = this.stores.get(cwd)
    if (entry) {
      // LRU 触碰：命中后移到队尾，淘汰时从队首挑（N36）。
      this.stores.delete(cwd)
      this.stores.set(cwd, entry)
      return entry
    }
    entry = {
      tasks: new TaskStore(cwd, { onError: (error) => this.logger.warn?.(`[artex] snapshot save failed: ${error?.message || error}`) }),
      resources: new ResourceStore(cwd),
      assets: new AssetStore(cwd),
    }
    this.stores.set(cwd, entry)
    if (this.stores.size > MAX_CACHED_STORES) this.evictStore()
    return entry
  }

  /** 淘汰一个不再需要的 workspace store：跳过有活任务或有待写内容的，避免丢现场。 */
  evictStore() {
    const liveCwds = new Set()
    for (const rt of this.tasks.values()) if (rt?.task?.cwd) liveCwds.add(rt.task.cwd)
    for (const [key, candidate] of this.stores) {
      if (liveCwds.has(key)) continue
      if (candidate?.tasks?.pending && candidate.tasks.pending.size > 0) continue
      this.stores.delete(key)
      return true
    }
    return false
  }

  async cwdFor(agent, signal) {
    const wd = typeof this.ctx.get === 'function' ? this.ctx.get('workingDirectory') : undefined
    if (wd && typeof wd.ensure === 'function') {
      try {
        return await wd.ensure(agent, signal)
      } catch {
        // 落到 session header。
      }
    }
    return agent?.session?.header?.cwd || process.cwd()
  }

  resolveProvider() {
    const names = (typeof this.subagents.list === "function") ? this.subagents.list() : [this.providerName, "spawn", "fork", "in-process", "claude-code", "codex", "acp", "dsh-sdk"].filter(n => { if (!n) return false; try { return !!this.subagents.getProvider(n) } catch (err) { return false } })
    const requested = this.providerName
    if (requested && names.includes(requested)) return requested
    const fallback = names.includes('spawn') ? 'spawn' : names[0]
    if (!fallback) throw new Error('ARTEX 需要至少一个本地 subagent provider（例如 spawn），当前一个都没有注册')
    if (requested && fallback !== requested) {
      this.logger.warn?.(`[artex] provider "${requested}" 未注册，回退到 "${fallback}"`)
    }
    return fallback
  }

  roleOf(sessionId) {
    return sessionId ? this.roles.get(sessionId) : undefined
  }

  liveTask(taskId) {
    const id = String(taskId)
    if (!isValidTaskId(id)) return undefined
    return this.tasks.get(id)
  }

  async loadTask(taskId) {
    const id = String(taskId)
    if (!isValidTaskId(id)) return undefined
    // 先查全局索引（跨 cwd），再回退到本进程已知的 workspace。
    const cwd = await this.index.lookup(id)
    if (cwd) {
      try {
        return await this.storeFor(cwd).tasks.load(id)
      } catch {
        // 索引过期（目录被删/移动），继续回退。
      }
    }
    for (const entry of this.stores.values()) {
      try {
        return await entry.tasks.load(id)
      } catch {
        // 换下一个 workspace 根。
      }
    }
    return undefined
  }

  async resolveTask(taskId) {
    const id = String(taskId)
    if (!isValidTaskId(id)) throw new Error(`非法 task_id: ${id}`)
    const live = this.liveTask(id)
    if (live) return live.task
    const stored = await this.loadTask(id)
    if (!stored) throw new Error(`ARTEX 任务 ${id} 不存在`)
    return stored
  }

  /* --------------------------------------------------------------- lifecycle */

  /** 供 startTask / resumeTask 复建空 runtime。 */
  makeRuntime(task, agent) {
    return {
      task,
      ownerAgent: agent,
      abort: new AbortController(),
      events: [],
      waiters: [],
      running: new Map(),
      children: new Map(),
      stalls: 0,
      settling: false,
      completing: false,
      finalProofDone: false,
      siblingStops: new Set(),
      viewMode: task.viewMode || this.config.viewMode || 'hybrid',
      analystRuns: 0,
      lastAnalystAt: 0,
      lastAnalystFactCount: 0,
      lastAnalystRound: 0,
      stalledNudges: new Map(),
      workerSeq: 0,
      viewFailures: 0,
      lastViewError: undefined,
      verifierQueue: undefined,
      // 技能包（startTask 时装载，worker 提示词与工具面来源）。
      skillPacks: [],
      // 成本水位（燃烧率口径：上一轮规划时的累计 token）。
      costMark: undefined,
      // 已触发意图级 token 门禁的意图（避免重复收尾）。
      tokenCapNudged: new Set(),
      finished: false,
      startedAt: Date.now(),
      done: undefined,
      doneResolve: undefined,
      loop: undefined,
      deadlineTimer: undefined,
      finishedStatus: undefined,
      finishDetail: undefined,
    }
  }

  async startTask({ agent, goal, description, goals, constraints, mode, viewMode, analyst, limits = {}, policy = {}, confirm, campaign, signal }) {
    if (this.disposed) throw new Error('ARTEX 插件已卸载')
    if (!agent) throw new Error('ARTEX 需要调用它的 agent 会话')
    if (!String(goal || '').trim()) throw new Error('goal 不能为空')
    this.providerName = this.resolveProvider()
    // P0-2 目标审查（确定性词表，不经过模型）：命中犯罪意图信号时必须显式确认。
    const lintTexts = [goal, ...(Array.isArray(goals) ? goals : []), ...(Array.isArray(constraints) ? constraints : [])]
    const riskHits = lintGoalTexts(lintTexts)
    let riskConfirm
    if (riskHits.length > 0) {
      if (String(confirm ?? '').trim() !== String(goal).trim()) {
        throw new Error(`目标审查命中高风险信号：${[...new Set(riskHits.map(h => h.label))].join('、')}。\n` +
          '若确属授权场景（如防御研究/靶场演练/报告复现），请把 confirm 参数精确设为 goal 原文再提交；该确认与命中词会随任务留痕。')
      }
      riskConfirm = {
        hits: [...new Map(riskHits.map(h => [h.category, { category: h.category, label: h.label }])).values()],
        confirmedAt: Date.now(),
      }
    }
    // 开关优先级：任务级 analyst / 插件级 enableHybrid 任一关闭 → planner；
    // 否则按任务 view_mode > 插件 viewMode > hybrid 生效。
    const requestedView = ['planner', 'hybrid', 'analyst'].includes(viewMode)
      ? viewMode
      : this.config.viewMode
    const effectiveView = (this.config.enableHybrid === false || analyst === false)
      ? 'planner'
      : (['planner', 'hybrid', 'analyst'].includes(requestedView) ? requestedView : 'hybrid')
    const cwd = await this.cwdFor(agent, signal)
    // P0-1 交战绑定：授权一等公民化——授权说明/目标集/时间窗在启动期机器校验。
    const policyInput = { ...(policy || {}) }
    const wantsEngagement = String(policyInput.engagement ?? '').trim()
    let engagementMeta
    if (this.config.requireEngagement === true && !wantsEngagement) {
      throw new Error('插件配置要求绑定交战（requireEngagement=true）：请提供 engagement 参数，对应 .artex/engagements/<id>.json')
    }
    if (wantsEngagement) {
      const engagement = await loadEngagement(cwd, wantsEngagement)
      const declaredTargets = (Array.isArray(policyInput.allowedTargets ?? policyInput.allowed_targets)
        ? (policyInput.allowedTargets ?? policyInput.allowed_targets)
        : []).map(v => String(v).trim()).filter(Boolean)
      const problems = validateEngagement(engagement, { allowedTargets: declaredTargets })
      if (problems.length > 0) {
        throw new Error(`交战 ${wantsEngagement} 校验未通过：\n- ${problems.join('\n- ')}`)
      }
      if (declaredTargets.length === 0) {
        // 交战目标集即默认 scope：授权边界自动成为任务边界。
        policyInput.allowedTargets = [...(engagement.targets || [])]
      }
      engagementMeta = {
        id: engagement.id,
        authorization: String(engagement.authorization).slice(0, 300),
        targets: Array.isArray(engagement.targets) ? engagement.targets : [],
        window: engagement.window && typeof engagement.window === 'object' ? engagement.window : {},
      }
    }
    const stores = this.storeFor(cwd)
    const id = `t${Date.now().toString(36)}${randomUUID().slice(0, 4)}`
    const effectiveMode = resolveTaskMode(mode, this.config.mode)
    const merged = {
      ...this.config,
      ...Object.fromEntries(Object.entries(limits).filter(([, v]) => v !== undefined && v !== null)),
    }
    const task = createTask({
      id,
      description,
      goal: String(goal).trim(),
      goals,
      constraints,
      policy: policyInput,
      mode: effectiveMode,
      viewMode: effectiveView,
      ownerSession: agent.id,
      cwd,
      campaign,
      engagement: engagementMeta,
      riskConfirm,
      outDir: stores.tasks.taskDir(id),
      limits: {
        maxWorkers: Math.max(0, Number(merged.maxWorkers) || 0),
        // 0=不限轮（对齐原版 ARTEX）；显式正整数仍是安全阀。
        maxRounds: Number.isFinite(Number(merged.maxRounds)) && Number(merged.maxRounds) >= 0 ? Math.floor(Number(merged.maxRounds)) : 0,
        maxStalls: Math.max(1, Number(merged.maxStalls) || 1),
        debounceMs: Math.max(50, Number(merged.debounceMs) || 800),
        heartbeatMs: Math.max(1000, Number(merged.heartbeatMs) || 600000),
        workerTimeoutMs: Math.max(0, Number(merged.workerTimeoutMs) || 0),
        plannerTimeoutMs: Math.max(0, Number(merged.plannerTimeoutMs) || 0),
        settleGraceMs: Math.max(0, Number(merged.settleGraceMs) || 0),
        breakthroughGraceMs: Math.max(0, Number(merged.breakthroughGraceMs) || 0),
        budgetMs: Math.max(0, Number(merged.budgetMs) || 0),
        maxTokens: Math.max(0, Number(merged.maxTokens) || 0),
      },
    })
    task.provider = this.providerName
    // 记录 caller 是否显式给了 goals：没给时 runLoop 先跑 goals 子代理（对齐原版 goals agent）。
    task.goalsProvided = Array.isArray(goals) && goals.length > 0
    // 防线档位在启动时固化成快照：提示词、报告、审计轨迹读同一份值，
    // 之后改插件配置不会让"当时按什么档位处置"变得不可考。
    this.snapshotGuardPolicy(task)
    // 执行沙箱：模式非 off 时先探测后端，失败直接拒绝启动（fail-closed，绝不回退宿主）。
    const sandboxMode = this.sandboxMode(task)
    if (sandboxMode !== 'off') {
      try {
        await this.sandbox.ensure(sandboxMode)
        task.sandbox = this.sandbox.describe(sandboxMode)
      } catch (error) {
        this.tasks.delete(id)
        throw new Error(
          `ARTEX 任务 ${id} 的沙箱不可用（mode=${sandboxMode}）：${error?.message || error}。`
          + ' 不会回退到宿主执行；请修好后端，或显式把 sandbox.mode 设为 off。',
        )
      }
    }
    const rt = this.makeRuntime(task, agent)
    rt.done = new Promise((resolve) => { rt.doneResolve = resolve })
    this.tasks.set(id, rt)
    this.evictOld()
    try {
      // save 设计上是自吞错的（写进 lastError）：对比前后引用识别本次失败。
      // 启动期落盘失败直接失败，不留一个永不结束的孤儿 runtime 在 tasks 表里。
      const prevError = stores.tasks.lastError
      await stores.tasks.save(task)
      if (stores.tasks.lastError && stores.tasks.lastError !== prevError) throw stores.tasks.lastError
    } catch (error) {
      this.tasks.delete(id)
      throw new Error(`ARTEX 任务 ${id} 初始化落盘失败：${error?.message || error}`)
    }
    await this.index.register(task).catch((error) => this.logger.warn?.(`[artex] task index register failed: ${error?.message || error}`))
    await this.prepareRuntimeGuards(rt, { fresh: true })
    rt.loop = this.runLoop(rt).catch((error) => {
      this.logger.warn?.(`[artex] task ${id} loop failed: ${error?.message || error}`)
      if (!rt.finished) this.finish(rt, 'failed', String(error?.message || error))
    })
    if (task.limits.budgetMs > 0) {
      rt.deadlineTimer = setTimeout(() => { void this.beginSettling(rt) }, task.limits.budgetMs)
      rt.deadlineTimer.unref?.()
    }
    return rt
  }

  evictOld() {
    if (this.tasks.size <= 24) return
    for (const [id, rt] of this.tasks) {
      if (rt.finished) this.tasks.delete(id)
      if (this.tasks.size <= 24) break
    }
  }

  async stopTask(taskId, reason = '用户/主 agent 停止') {
    const rt = this.liveTask(taskId)
    if (!rt || rt.finished) return false
    rt.finishedStatus = 'stopped'
    rt.finishDetail = reason
    this.interruptChildren(rt)
    rt.abort.abort(reason)
    return true
  }

  /** 暂停保留现场：facts/runState 落盘为 paused，之后可用 artex_resume_task 重挂（需重给预算）。 */
  async pauseTask(taskId, reason = '用户暂停') {
    const rt = this.liveTask(taskId)
    if (!rt || rt.finished) return false
    rt.finishedStatus = 'paused'
    rt.finishDetail = reason
    this.interruptChildren(rt)
    rt.abort.abort(reason)
    return true
  }

  /**
   * 恢复任务：从 task.json + JSONL 重新挂载现场续跑。
   * - 跑中意图回炉 open（中断的 work 不丢事实，只是重新领取）；
   * - 必须重给预算（新窗口，不继承旧 deadline）；可顺带覆盖规划参数；
   * - 已完成任务不可恢复；只有所有者能恢复。
   */
  async resumeTask({ agent, taskId, budgetMs, limits = {}, signal }) {
    if (this.disposed) throw new Error('ARTEX 插件已卸载')
    if (!agent) throw new Error('ARTEX 需要调用它的 agent 会话')
    const id = String(taskId)
    if (!isValidTaskId(id)) throw new Error(`非法 task_id: ${id}`)
    const live = this.tasks.get(id)
    if (live && !live.finished) throw new Error(`任务 ${id} 正在运行中，不能重复挂载`)
    const task = live?.task ?? await this.resolveTask(id)
    if (task.status === 'completed') throw new Error('任务已完成，不可恢复')
    if (String(task.ownerSession) !== String(agent.id)) throw new Error(`只有任务所有者能恢复 ${id}`)
    const budget = Math.max(0, Number(budgetMs) || 0)
    if (budget <= 0) throw new Error('恢复任务必须显式给预算（budget_ms > 0），避免旧任务无界续跑')
    this.providerName = this.resolveProvider()
    // 现场复位：时钟/终态域归零，证据、brief、意图、usage 全部保留。
    task.status = 'created'
    task.endedAt = undefined
    task.finishDetail = undefined
    task.report = undefined
    task.limits = {
      ...task.limits,
      ...Object.fromEntries(Object.entries(limits).filter(([, v]) => v != null)),
      budgetMs: budget,
    }
    for (const intent of task.intents) {
      if (intent.state === 'running') {
        finishIntent(task, intent.id, { state: 'open', output: intent.output, reason: 'resumed', writes: intent.writes })
        intent.endedAt = undefined
        intent.lastActivityAt = undefined
      }
    }
    // 轮次额度随恢复重置：因 max_rounds 结束的任务若不重置，恢复后第一轮就空转（N34）。
    task.resumes = (Number(task.resumes) || 0) + 1
    task.round = 0
    task.updatedAt = Date.now()
    const stores = this.storeFor(task.cwd)
    // 解除终态短路：否则恢复后产生的 fact/finding 永远不进 JSONL（N32）。
    stores.tasks.reopen(task.id)
    const rt = this.makeRuntime(task, agent)
    rt.done = new Promise((resolve) => { rt.doneResolve = resolve })
    this.tasks.set(id, rt)
    this.evictOld()
    const prevError = stores.tasks.lastError
    await stores.tasks.save(task)
    if (stores.tasks.lastError && stores.tasks.lastError !== prevError) {
      this.tasks.delete(id)
      throw new Error(`ARTEX 任务 ${id} 恢复落盘失败：${stores.tasks.lastError?.message || stores.tasks.lastError}`)
    }
    await this.index.register(task).catch((error) => this.logger.warn?.(`[artex] task index register failed: ${error?.message || error}`))
    await this.prepareRuntimeGuards(rt, { fresh: false })
    rt.loop = this.runLoop(rt).catch((error) => {
      this.logger.warn?.(`[artex] task ${id} loop failed: ${error?.message || error}`)
      if (!rt.finished) this.finish(rt, 'failed', String(error?.message || error))
    })
    rt.deadlineTimer = setTimeout(() => { void this.beginSettling(rt, { reason: '任务级预算耗尽' }) }, budget)
    rt.deadlineTimer.unref?.()
    void signal
    return rt
  }

  /**
   * 启动/恢复共用的新 runtime 防线装配：
   * P0-3 .artex git 防裸奔（仅首次启动）；P2-2 技能包装载与工具面并入。
   */
  async prepareRuntimeGuards(rt, { fresh = false } = {}) {
    const task = rt.task
    if (fresh && this.config.gitIgnoreGuard !== false) {
      try {
        const guard = await ensureArtexGitignored(task.cwd)
        if (guard.changed) {
          this.addActivity(rt, { intentId: null, worker: 'engine', kind: 'system', summary: guard.note })
        }
      } catch (error) {
        this.logger.warn?.(`[artex] gitignore guard failed: ${error?.message || error}`)
      }
    }
    if (Array.isArray(task.policy.scopeDropped) && task.policy.scopeDropped.length > 0) {
      const sample = task.policy.scopeDropped.slice(0, 6).map(d => `${d.raw}（${d.reason}）`).join('；')
      this.addActivity(rt, { intentId: null, worker: 'engine', kind: 'system', summary: `目标分诊：已剔除 ${task.policy.scopeDropped.length} 条无效 allowed_targets：${sample}` })
    }
    if (task.policy.skillPacks.length > 0) {
      rt.skillPacks = await loadSkillPacks(task.cwd, task.policy.skillPacks)
      if (task.policy.allowedTools.length === 0) {
        const packTools = rt.skillPacks.flatMap(p => p.tools)
        if (packTools.length > 0) task.policy.allowedTools = [...new Set(packTools)]
      }
      this.addActivity(rt, {
        intentId: null,
        worker: 'engine',
        kind: 'system',
        summary: `装载技能包：${rt.skillPacks.map(p => p.name).join(', ')}`,
      })
    }
    await this.startTrafficRecording(rt)
  }

  /**
   * 启动记录型流量代理（原版 traffic/ 记录代理的最小对齐）：每任务一个本地代理 + 自签 CA，
   * HTTP 与 HTTPS(MITM) 请求/响应落 <outDir>/traffic.jsonl；端口与 CA 写入 task.traffic 供
   * worker 提示词（HTTP_PROXY/HTTPS_PROXY/CURL_CA_BUNDLE/NODE_EXTRA_CA_CERTS）。
   */
  async startTrafficRecording(rt) {
    const task = rt.task
    if (this.config.trafficRecord === false) return undefined
    try {
      const existing = loadTraffic(task, 5000)
      rt.trafficSeq = existing.reduce((max, row) => Math.max(max, Number(row.id) || 0), 0)
      const proxy = await startRecordingProxy({
        bodyLimit: Math.max(1024, Number(this.config.trafficBodyLimit) || 65536),
        logger: this.logger,
        onRecord: (row) => {
          rt.trafficSeq = (rt.trafficSeq || 0) + 1
          row.id = rt.trafficSeq
          try {
            const defense = classifyDefense({ status: row.status, headers: row.resp_headers, body: row.resp_body })
            if (defense.action !== 'normal' || defense.signals.length > 0) row.defense = defense
            if (defense.action !== 'normal') {
              // 同一 host 的同一类信号只提醒一次（记录进 activity；不覆盖任务自身的速率约束）。
              const key = `${row.host || ''}|${defense.action}|${defense.vendor || defense.signals[0] || ''}`
              if (!(rt.defenseNotified instanceof Set)) rt.defenseNotified = new Set()
              if (!rt.defenseNotified.has(key)) {
                rt.defenseNotified.add(key)
                this.addActivity(rt, { intentId: null, worker: 'engine', kind: 'system', summary: describeDefense(defense, row.host) })
              }
            }
          } catch (error) {
            this.logger.warn?.(`[artex] defense classify failed: ${error?.message || error}`)
          }
          appendTraffic(task, row)
          maybeArchiveTraffic(rt.task, this.config?.trafficMaxLines || 5000)
        },
      })
      let caPath
      try {
        if (task.outDir) caPath = proxy.writeCa(task.outDir)
      } catch { /* 写 CA 失败时仅用内存 CA，worker 仍可从 task.traffic.ca_pem 取 */ }
      rt.trafficProxy = proxy
      task.traffic = { url: proxy.url, ca_path: caPath }
      this.addActivity(rt, { intentId: null, worker: 'engine', kind: 'system', summary: `记录代理已启动：${proxy.url}（CA ${caPath || '内存'}）` })
      return proxy
    } catch (error) {
      this.logger.warn?.(`[artex] traffic proxy start failed: ${error?.message || error}`)
      return undefined
    }
  }

  async dispose() {
    this.disposed = true
    for (const rt of this.tasks.values()) {
      try { rt.abort.abort('plugin disposed') } catch { /* already aborted */ }
      this.interruptChildren(rt)
    }
    await Promise.race([
      Promise.allSettled([...this.tasks.values()].map(rt => rt.done)),
      sleep(3000),
    ])
    // 把合并写队列里尚未落盘的快照刷掉，避免插件卸载丢最近状态。
    // 两段式：先等 appends 收敛再 flush，最后再等一次——卸载期间子会话的最后一次
    // 写回可能刚好在 flush 之后排进来，不收敛会留下"目录被删后又被重建"的竞态。
    await Promise.race([
      Promise.allSettled([...this.stores.values()].map(async (entry) => {
        await entry.tasks.settle?.()
        await entry.tasks.flushAll()
        await entry.tasks.settle?.()
        await entry.tasks.flushAll()
      })),
      sleep(2000),
    ])
    try {
      await this.sandbox.dispose()
    } catch (error) {
      this.logger.warn?.(`[artex] sandbox dispose failed: ${error?.message || error}`)
    }
  }

  interruptChildren(rt) {
    return interruptChildrenImpl(this, rt)
  }

  interruptChild(rt, childId) {
    return interruptChildImpl(this, rt, childId)
  }

  async runLoop(rt) {
    return runLoopImpl(this, rt)
  }

  finish(rt, status, detail) {
    try {
      const proxy = rt?.trafficProxy
      rt.trafficProxy = undefined
      if (proxy) void proxy.close?.().catch(() => undefined)
    } catch { /* ignore */ }
    return finishImpl(this, rt, status, detail)
  }
  async completeGracefully(rt, detail) {
    return completeGracefullyImpl(this, rt, detail)
  }

  beginSettling(rt, options = {}) {
    return beginSettlingImpl(this, rt, options)
  }

  async drain(rt, graceMs) {
    return drainImpl(this, rt, graceMs)
  }

  async plannerRound(rt, triggers, options = {}) {
    return plannerRoundImpl(this, rt, triggers, options)
  }
  async maybeRunAnalyst(rt, triggers = []) {
    return maybeRunAnalystImpl(this, rt, triggers)
  }
  setAnalysis(task, text, citations) {
    return setAnalysisImpl(this, task, text, citations)
  }

  dispatchWorkers(rt) {
    return dispatchWorkersImpl(this, rt)
  }

  checkStalledWorkers(rt) {
    return checkStalledWorkersImpl(this, rt)
  }

  /** finding 落库后按串行链派 verifier 复核（config.enableVerifier 开启时）。 */
  queueVerifier(rt, finding) {
    return queueVerifierImpl(this, rt, finding)
  }

  /** token 预算硬门：usage 每次累计都检查；超限先收尾证明（settling→finish stopped）。 */
  checkTokenBudget(rt) {
    const max = Number(rt?.task?.limits?.maxTokens) || 0
    if (max <= 0 || !rt || rt.finished || rt.settling || rt.completing) return false
    const usage = rt.task.usage || { input_tokens: 0, output_tokens: 0 }
    const total = (usage.input_tokens || 0) + (usage.output_tokens || 0)
    if (total < max) return false
    this.beginSettling(rt, { reason: `token 预算耗尽（${total}/${max}）` })
    return true
  }

  async runWorker(rt, intent, workerName) {
    return runWorkerImpl(this, rt, intent, workerName)
  }

  finishWorker(rt, intent, outcome) {
    return finishWorkerImpl(this, rt, intent, outcome)
  }

  async runChild(rt, spec) {
    return runChildImpl(this, rt, spec)
  }

  async awaitChild(rt, activation, spec, role) {
    return awaitChildImpl(this, rt, activation, spec, role)
  }

  outcome(result, role, timedOut) {
    return outcomeImpl(this, result, role, timedOut)
  }

  abortOnly(rt) {
    return abortOnlyImpl(this, rt)
  }

  abortOrTimeout(rt, ms) {
    return abortOrTimeoutImpl(this, rt, ms)
  }

  async nudge(rt, childId, text) {
    return nudgeImpl(this, rt, childId, text)
  }

  pushEvent(rt, event) {
    return pushEventImpl(this, rt, event)
  }

  wake(rt, kind) {
    return wakeImpl(this, rt, kind)
  }

  waitEvent(rt, timeoutMs) {
    return waitEventImpl(this, rt, timeoutMs)
  }

  sleepOrAbort(rt, ms) {
    return sleepOrAbortImpl(this, rt, ms)
  }

  addActivity(rt, input) {
    const activity = graphAddActivity(rt.task, input)
    // 心跳查房的时钟：只有真实子会话的活动才算"这条意图还活着"。
    // 引擎自己发出的巡检/中断记录（worker: 'engine'）不能续命——否则
    // "唤醒后仍静默就中断"永远不成立（N25）。
    if (activity.intentId && activity.worker !== 'engine') {
      const intent = rt.task.intents.find(i => i.id === activity.intentId)
      if (intent) intent.lastActivityAt = activity.at
      rt.stalledNudges?.delete(activity.intentId)
    }
    void this.storeFor(rt.task.cwd).tasks.appendActivity(rt.task, activity)
    return activity
  }

  persist(rt) {
    return this.storeFor(rt.task.cwd).tasks.scheduleSave(rt.task, Number(this.config.saveDebounceMs) || 200)
  }

  /** 证据（facts/findings）即时落盘：不走合并写窗口，崩溃不丢已确认结论。 */
  persistEvidence(rt) {
    return this.storeFor(rt.task.cwd).tasks.appendEvidence(rt.task)
  }

  /** 任务终态后回收持久化层的内存写入状态（快照/JSONL 保留可重载）。 */
  releaseStore(rt) {
    this.storeFor(rt.task.cwd).tasks.release(rt.task.id)
  }

  /** 距离任务级预算耗尽还剩多少毫秒；未设预算返回 Infinity。 */
  remainingBudgetMs(rt) {
    const budget = Number(rt?.task?.limits?.budgetMs) || 0
    if (budget <= 0) return Infinity
    return Math.max(0, (Number(rt.startedAt) || Date.now()) + budget - Date.now())
  }

  /** 立即落盘（收官/停止时用），并清掉合并写队列。 */
  async flushPersist(rt) {
    await this.storeFor(rt.task.cwd).tasks.flush(rt.task.id)
  }

  addIntents(task, items, options = {}) {
    // 意图级确定性审批门：任务 policy > 插件配置，默认开。
    return addIntentsImpl(this, task, items, { intentGuard: this.intentGuard(task), ...options })
  }

  addHint(task, texts) {
    return addHintImpl(this, task, texts)
  }

  proveGoal(task, goalId, evidenceId, reason, allowNegative = false, options = {}) {
    return proveGoalImpl(this, task, goalId, evidenceId, reason, allowNegative, options)
  }

  setTodos(task, items) {
    return setTodosImpl(this, task, items)
  }
  setBrief(task, text, citations) {
    return setBriefImpl(this, task, text, citations)
  }
  promoteIntent(task, intentId, options = {}) {
    return promoteIntentImpl(this, task, intentId, options)
  }

  roleForIntent(taskId, intentId) {
    return roleForIntentImpl(this, taskId, intentId)
  }

  recordFacts(task, entries, intentId) {
    return recordFactsImpl(this, task, entries, intentId)
  }

  recordFinding(task, input) {
    return recordFindingImpl(this, task, input)
  }

  retestFinding(task, input, options = {}) {
    return retestFindingImpl(this, task, input, options)
  }

  recordConflict(task, input) {
    return recordConflictImpl(this, task, input)
  }

  retractFact(task, input) {
    return retractFactImpl(this, task, input)
  }

  async addResources(task, items, role) {
    return addResourcesImpl(this, task, items, role)
  }

  runtimeForTask(task) {
    return runtimeForTaskImpl(this, task)
  }
  handleSessionEvent(session, event) {
    return handleSessionEventImpl(this, session, event)
  }
  recordUsage(rt, role, usage) {
    recordUsageImpl(this, rt, role, usage)
    this.checkTokenBudget(rt)
    this.checkIntentTokenBudget(rt, role)
  }

  /* ----------------------------------------------------------------- guards */

  /** scope 越界处置档位：任务 policy > 插件配置，默认 warn。 */
  scopeEnforcement(task) {
    return task?.policy?.scopeEnforcement || this.config.scopeEnforcement || 'warn'
  }

  /**
   * 把防线档位与蜜标固化进 task.policy（启动时调用一次）。
   * 提示词、回执、报告、扫描都读这份快照：之后改插件配置不会改变"当时按什么判据处置"。
   */
  snapshotGuardPolicy(task) {
    task.policy.artifactGuard = this.artifactEnforcement(task)
    task.policy.injectionGuard = this.injectionEnforcement(task)
    // 围栏 nonce 每任务一个：同一任务内所有工具结果共用一个 nonce（保 prompt cache），任务间互不相同。
    if (typeof task.policy.untrustedNonce !== 'string' || task.policy.untrustedNonce.length < 6) {
      task.policy.untrustedNonce = createUntrustedNonce()
    }
    task.policy.intentGuard = this.intentGuard(task)
    task.policy.canaryTokens = this.canaryTokens(task)
    task.policy.sandboxMode = this.sandboxMode(task)
    return task.policy
  }

  /** 产物执行检测档位：任务 policy > 插件配置，默认 warn。off=不做检测。 */
  artifactEnforcement(task) {
    const mode = task?.policy?.artifactGuard || this.config.artifactGuard || 'warn'
    return ['off', 'warn', 'stop'].includes(mode) ? mode : 'warn'
  }

  /** 入站内容护栏档位（injectionGuard）：任务 policy > 插件配置，默认 warn。off=不扫描不围栏。 */
  injectionEnforcement(task) {
    const mode = task?.policy?.injectionGuard || this.config.injectionGuard || 'warn'
    return ['off', 'warn', 'stop'].includes(mode) ? mode : 'warn'
  }

  /** 每任务固定的围栏 nonce（旧任务 / 恢复任务缺省时补发并写回 policy）。 */
  contentNonce(task) {
    if (!task || !task.policy) return undefined
    if (typeof task.policy.untrustedNonce !== 'string' || task.policy.untrustedNonce.length < 6) {
      task.policy.untrustedNonce = createUntrustedNonce()
    }
    return task.policy.untrustedNonce
  }

  /** 意图级审批门：任务 policy > 插件配置，默认开。 */
  intentGuard(task) {
    const value = task?.policy?.intentGuard
    if (typeof value === 'boolean') return value
    return this.config.intentGuard !== false
  }

  /** 可配置拦截规则（插件配置 interceptRules，编译缓存按数组引用失效）。 */
  interceptRules() {
    const raw = Array.isArray(this.config.interceptRules) ? this.config.interceptRules : []
    if (raw.length === 0) return []
    if (this._interceptCache?.raw === raw) return this._interceptCache.rules
    const rules = compileInterceptRules(raw, this.logger)
    this._interceptCache = { raw, rules }
    return rules
  }

  /** 蜜标值：插件配置 + 任务 policy 合并去重。 */
  canaryTokens(task) {
    const merged = [...(Array.isArray(this.config.canaryTokens) ? this.config.canaryTokens : []),
      ...(Array.isArray(task?.policy?.canaryTokens) ? task.policy.canaryTokens : [])]
    return [...new Set(merged.map(t => String(t ?? '').trim()).filter(t => t.length >= 8))]
  }

  /**
   * 防线事件统一处置（session-indexer 在 worker 工具调用/结果事件上调用）：
   * 记录 → 当场提醒 worker → 唤醒 planner；stop 档或蜜标命中直接停任务。
   *
   * 边界（必须说清）：DSH 不给插件 OS 级沙箱，也不给"工具执行前"抢占钩子，
   * 这里能做的只有**确定性发现 + 处置**；真正的阻断靠 allowed_tools / read_only /
   * 一次性解析环境。所以扫描必须低误报——宁可漏一条，不可天天叫狼。
   */
  flagGuardViolation(rt, role, event) {
    const { kind = 'scope', tool, hits = [], misses = [], targets = [], detail, ruleIds, originalSha256, cleanSha256 } = event || {}
    if (!rt || rt.finished) return
    const task = rt.task
    const enforcement = event?.enforcement
      || (kind === 'scope' ? this.scopeEnforcement(task)
        : kind === 'canary' ? 'stop'
        : kind === 'injection' ? this.injectionEnforcement(task)
        : this.artifactEnforcement(task))
    const entry = graphAddViolation(task, { kind, tool, intentId: role?.intentId ?? null, targets, misses, hits, detail, enforcement, ruleIds, originalSha256, cleanSha256 })
    const labels = hits.length > 0 ? hits : misses
    const text = {
      scope: `scope 越界：${tool} 目标 ${labels.join(', ')} 不在 allowed_targets 内`,
      artifact: `产物执行特征：${tool} 命中 ${labels.join(' / ')}`,
      canary: `蜜标命中：${tool} 读到 owner 放置的假凭据（${labels.join(', ')}）`,
      intercept: `拦截规则命中：${tool} 命中 ${labels.join(' / ')}`,
      injection: `目标内容注入特征：${tool} 输出命中 ${labels.join(' / ')}`,
    }[kind] || `防线事件：${tool}`
    this.addActivity(rt, {
      intentId: entry.intentId,
      worker: 'engine',
      kind: 'violation',
      summary: text,
      detail: [`工具：${tool}`, hits.length > 0 ? `命中：${labels.join(' / ')}` : '', detail || '', `处置档位：${enforcement}`]
        .filter(Boolean).join('\n'),
    })
    const childId = role?.intentId ? rt.children.get(`intent-${role.intentId}`) : undefined
    if (childId) {
      const prompt = kind === 'scope'
        ? violationNudgePrompt({ tool, misses: labels, enforcement })
        : guardNudgePrompt({ kind, tool, hits: labels, enforcement })
      void this.nudge(rt, childId, prompt)
    }
    this.pushEvent(rt, { kind: 'violation', summary: `意图 #${role?.intentId ?? '-'} ${kind === 'scope' ? '越界' : kind === 'canary' ? '蜜标命中' : kind === 'intercept' ? '拦截规则' : kind === 'injection' ? '内容注入' : '产物执行特征'}（${labels.join(', ')}）` })
    if (enforcement === 'stop' || kind === 'canary') {
      this.finish(rt, 'stopped', `${kind === 'canary' ? '蜜标命中' : kind === 'scope' ? 'scope 越界' : kind === 'intercept' ? '拦截规则命中' : kind === 'injection' ? '内容注入特征' : '产物执行特征'}停止：${labels.join(', ')}（工具 ${tool}）`)
      return
    }
    void this.persist(rt)
  }

  /** scope 越界的薄封装（保留旧调用点与语义）。 */
  flagScopeViolation(rt, role, toolName, verdict) {
    if (!rt || rt.finished || !verdict || verdict.misses.length === 0) return
    this.flagGuardViolation(rt, role, {
      kind: 'scope',
      tool: toolName,
      targets: verdict.targets,
      misses: verdict.misses,
      enforcement: this.scopeEnforcement(rt.task),
    })
  }

  /**
   * 沙箱出网用量（工具调用后由 artex_exec 写入）：累计放行/拒绝/配额超限，
   * 审计文件路径也留痕，报告与状态按这个口径展示。
   */
  recordSandboxUsage(task, usage, auditPath) {
    if (!task || !usage) return
    const previous = task.sandboxUsage
    task.sandboxUsage = {
      allowed: Number(usage.allowed) || 0,
      denied: Number(usage.denied) || 0,
      quota_exceeded: Number(usage.quotaExceeded ?? previous?.quota_exceeded) || 0,
      quota: Number(usage.quota) || Number(previous?.quota) || 0,
      audit: auditPath ? String(auditPath) : previous?.audit,
      at: Date.now(),
    }
    const rt = this.tasks.get(task.id)
    if (rt && !rt.finished) void this.persist(rt)
  }

  /** 某任务当前累计的沙箱出网用量（状态/报告用）。 */
  sandboxUsageOf(task) {
    if (!task?.sandboxUsage) return undefined
    return { ...task.sandboxUsage, mode: task.sandbox?.mode || this.sandboxMode(task) }
  }

  /**
   * P3-2 意图级 token 预算门禁：单意图超 cap → 先收尾提醒，宽限后硬停。
   * 每意图只触发一次（tokenCapNudged 去重），由 finishWorker 按正常终态收尾。
   */
  checkIntentTokenBudget(rt, role) {
    const cap = Number(rt?.task?.policy?.maxTokensPerIntent) || Number(this.config.maxTokensPerIntent) || 0
    if (cap <= 0 || !role?.intentId || !rt || rt.finished) return false
    if (rt.tokenCapNudged.has(role.intentId)) return false
    const bucket = rt.task.usage?.by_intent?.[`#${role.intentId}`]
    const total = (bucket?.input_tokens || 0) + (bucket?.output_tokens || 0)
    if (total <= cap) return false
    rt.tokenCapNudged.add(role.intentId)
    this.addActivity(rt, {
      intentId: role.intentId,
      worker: 'engine',
      kind: 'system',
      summary: `意图 #${role.intentId} 超过意图级 token 预算（${total} > ${cap}），要求收尾`,
    })
    const childId = rt.children.get(`intent-${role.intentId}`)
    if (childId) {
      void this.nudge(rt, childId, tokenCapSettlePrompt({ intentId: role.intentId, used: total, cap }))
      const grace = Math.max(5000, Number(rt.task.limits.settleGraceMs) || 30000)
      const timer = setTimeout(() => {
        if (!rt.finished && rt.running.has(role.intentId)) this.interruptChild(rt, childId)
      }, grace)
      timer.unref?.()
    }
    void this.persist(rt)
    return true
  }

  /** P3-2 成本水位：planner 每轮看到的燃烧率与预算余量。 */
  costView(rt) {
    const task = rt.task
    const usage = task.usage || { input_tokens: 0, output_tokens: 0, calls: 0 }
    const total = (usage.input_tokens || 0) + (usage.output_tokens || 0)
    const mark = rt.costMark || { total: 0 }
    const sinceLast = Math.max(0, total - mark.total)
    rt.costMark = { total, round: task.round }
    const rounds = Math.max(1, task.round)
    const view = {
      total_tokens: total,
      calls: usage.calls || 0,
      since_last_round: sinceLast,
      per_round_avg: Math.round(total / rounds),
    }
    if (task.limits.maxTokens > 0) {
      view.max_tokens = task.limits.maxTokens
      view.remaining_tokens = Math.max(0, task.limits.maxTokens - total)
      view.est_rounds_left = view.per_round_avg > 0 ? Math.floor(view.remaining_tokens / view.per_round_avg) : undefined
    }
    const cap = Number(task.policy?.maxTokensPerIntent) || Number(this.config.maxTokensPerIntent) || 0
    if (cap > 0) view.per_intent_cap = cap
    return view
  }

  /* ---------------------------------------------------------------- approval */

  requestApproval(task, intentId, request = {}) {
    return requestApprovalImpl(this, task, intentId, request)
  }

  resolveApproval(task, intentId, decision, note = '') {
    return resolveApprovalImpl(this, task, intentId, decision, note)
  }

  /* ---------------------------------------------------------------- campaign */

  async campaignStatus(campaign) {
    return campaignStatusImpl(this, campaign)
  }

  async campaignList() {
    return campaignListImpl(this)
  }

  cleanupRoles(rt) {
    for (const [sessionId, role] of this.roles) {
      if (role.taskId === rt.task.id) this.roles.delete(sessionId)
    }
  }

  async onAgentDisposed(agent) {
    for (const rt of this.tasks.values()) {
      if (rt.finished) continue
      if (agent?.id === rt.ownerAgent?.id) {
        await this.stopTask(rt.task.id, '所有者会话已关闭')
      }
    }
  }

  /* ----------------------------------------------------------------- views */

  snapshot(task, live) {
    return snapshotImpl(this, task, live)
  }

  async status(taskId, options = {}) {
    return statusImpl(this, taskId, options)
  }

  report(task) {
    return reportImpl(this, task)
  }
}
