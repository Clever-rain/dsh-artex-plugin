/**
 * 探索图领域模型：目标 / 意图 / 事实 / 发现 / 提示 / 待办 / brief / 分析。
 * 纯数据函数，不依赖文件系统（guard.js 同样是纯函数层，可互引）。
 */

import { redactText, lintIntentRisk, stripUntrustedMarkers, filterTargetEntries } from './guard.js'

const now = () => Date.now()

function emptyStats() {
  return { intents: 0, facts: 0, findings: 0, hints: 0, resources: 0, activities: 0 }
}

/** 任务级工具/沙箱策略：任务参数的规范化形状（真实门禁在 tools.guard / 沙箱 / 引擎 scope 校验，提示词进 prompt）。 */
export function normalizePolicy(policy = {}) {
  const clean = value => (Array.isArray(value) ? [...new Set(value.map(v => String(v).trim()).filter(Boolean))] : [])
  const enforcement = ['warn', 'stop', 'off'].includes(policy.scopeEnforcement ?? policy.scope_enforcement)
    ? (policy.scopeEnforcement ?? policy.scope_enforcement)
    : undefined
  const artifactGuard = ['off', 'warn', 'stop'].includes(policy.artifactGuard ?? policy.artifact_guard)
    ? (policy.artifactGuard ?? policy.artifact_guard)
    : undefined
  const injectionGuard = ['off', 'warn', 'stop'].includes(policy.injectionGuard ?? policy.injection_guard)
    ? (policy.injectionGuard ?? policy.injection_guard)
    : undefined
  const intentGuard = policy.intentGuard ?? policy.intent_guard
  const sandboxMode = ['off', 'parse', 'work', 'strict'].includes(policy.sandboxMode ?? policy.sandbox_mode)
    ? (policy.sandboxMode ?? policy.sandbox_mode)
    : undefined
  const maxTokensPerIntent = Number(policy.maxTokensPerIntent ?? policy.max_tokens_per_intent)
  // 目标分诊：allowed_targets 先过占位符/合法性/规范化去重（见 guard.filterTargetEntries）。
  const targetTriage = filterTargetEntries(clean(policy.allowedTargets ?? policy.allowed_targets))
  return {
    allowedTools: clean(policy.allowedTools ?? policy.allowed_tools),
    readOnly: policy.readOnly === true || policy.read_only === true,
    allowedPaths: clean(policy.allowedPaths ?? policy.allowed_paths),
    // P0 防线：目标白名单（域名/IP/CIDR），引擎在 worker 工具调用上做确定性越界检测。
    allowedTargets: targetTriage.kept,
    // 分诊剔除项（占位符/非法/重复）：引擎启动时记一条活动，便于回看输入为何被丢弃。
    scopeDropped: targetTriage.dropped,
    // 越界处置：warn=记录+提醒；stop=停任务；off=只提示词约束。undefined=继承插件配置。
    scopeEnforcement: enforcement,
    // 产物执行检测档位（ArtexPot 类攻击）：undefined=继承插件配置。
    artifactGuard,
    // 入站内容护栏档位（目标注入扫描 / 围栏）：undefined=继承插件配置。
    injectionGuard,
    // 意图级审批门：false=关闭引擎自动挂审批（不推荐）。
    intentGuard: typeof intentGuard === 'boolean' ? intentGuard : undefined,
    // 执行沙箱模式：undefined=继承插件配置。
    sandboxMode,
    // 蜜标值：worker 工具调用/结果里出现即视为产物执行链已通。
    canaryTokens: clean(policy.canaryTokens ?? policy.canary_tokens).filter(v => v.length >= 8),
    // 交战绑定：.artex/engagements/<id>.json（授权说明/目标集/时间窗）。
    engagement: policy.engagement ? String(policy.engagement).trim() : '',
    // 证据脱敏：undefined=继承插件配置（默认开）；false=任务显式关闭。
    redactEvidence: policy.redactEvidence ?? policy.redact_evidence,
    // 意图级 token 预算（0/NaN=不限）。
    maxTokensPerIntent: Number.isFinite(maxTokensPerIntent) && maxTokensPerIntent > 0 ? maxTokensPerIntent : 0,
    // 技能包：声明加载的打法与工具面（skills.js）。
    skillPacks: clean(policy.skillPacks ?? policy.skill_packs),
  }
}

/** Create the in-memory shape of one task's exploration graph. */
export function createTask(input) {
  const t = {
    v: 1,
    id: input.id,
    description: input.description || '未命名任务',
    goal: input.goal,
    constraints: Array.isArray(input.constraints) ? input.constraints.filter(Boolean) : [],
    policy: normalizePolicy(input.policy),
    ownerSession: input.ownerSession,
    cwd: input.cwd,
    outDir: input.outDir,
    // 战役归属（跨任务聚合视图）；交战绑定摘要与目标审查留痕随快照持久化。
    campaign: input.campaign ? String(input.campaign).trim() : undefined,
    engagement: input.engagement && typeof input.engagement === 'object' ? input.engagement : undefined,
    riskConfirm: input.riskConfirm && typeof input.riskConfirm === 'object' ? input.riskConfirm : undefined,
    // scope 越界事件（引擎写入，持久化供报告与审计；有界截断）。
    violations: [],
    status: 'created',
    mode: input.mode === 'audit' ? 'audit' : 'objective',
    viewMode: ['planner', 'hybrid', 'analyst'].includes(input.viewMode) ? input.viewMode : undefined,
    lastPlannerRoundAt: 0,
    createdAt: now(),
    updatedAt: now(),
    limits: { ...input.limits },
    round: 0,
    nodeSeq: 0,
    activitySeq: 0,
    brief: undefined,
    analysis: undefined,
    goals: [],
    intents: [],
    facts: [],
    findings: [],
    hints: [],
    todos: [],
    activities: [],
    conflicts: [],
    // 原版对齐：资产表 / 任务范围 / 冷摘要（见 assets.js / digest）。
    assets: [],
    taskScope: [],
    digests: [],
    // 原版 guard/intercept 的工具级审批队列（PreToolUse 拒落后由 owner 裁决）。
    toolApprovals: [],
    toolApprovalSeq: 0,
    assetSeq: 0,
    scopeSeq: 0,
    digestSeq: 0,
    findingSeq: 0,
    stats: emptyStats(),
    usage: { input_tokens: 0, output_tokens: 0, calls: 0, by_role: {}, by_intent: {} },
    report: undefined,
  }
  const goalTexts = Array.isArray(input.goals) && input.goals.length > 0 ? input.goals : [input.goal]
  for (const text of goalTexts) {
    t.goals.push({ id: nextNodeId(t), text: String(text), status: 'open', reason: undefined, evidence: undefined, metAt: undefined })
  }
  return t
}

function nextNodeId(task) {
  task.nodeSeq += 1
  return task.nodeSeq
}

function nextActivityId(task) {
  task.activitySeq += 1
  return task.activitySeq
}

export function allGoalsMet(task) {
  return task.goals.length > 0 && task.goals.every(g => g.status === 'met')
}

export function openIntents(task) {
  return task.intents.filter(i => i.state === 'open')
}

export function runningIntents(task) {
  return task.intents.filter(i => i.state === 'running')
}

export function intentById(task, id) {
  return task.intents.find(i => i.id === Number(id))
}

export function nodeById(task, id) {
  const n = Number(id)
  return task.goals.find(x => x.id === n)
    || task.intents.find(x => x.id === n)
    || task.facts.find(x => x.id === n)
    || task.findings.find(x => x.id === n)
    || task.hints.find(x => x.id === n)
    || undefined
}

export function nodeKind(task, id) {
  const n = Number(id)
  if (task.goals.some(x => x.id === n)) return 'goal'
  if (task.intents.some(x => x.id === n)) return 'intent'
  if (task.facts.some(x => x.id === n)) return 'fact'
  if (task.findings.some(x => x.id === n)) return 'finding'
  if (task.hints.some(x => x.id === n)) return 'hint'
  return undefined
}

/* ---------------------------------------------------------------- mutations */

/** Planner dispatch: batch of intents (max 4, like ARTEX add_intent). */
export function addIntents(task, items, options = {}) {
  const out = []
  // 默认单批 4 条（artex_add_intent 的护栏），artex_plan 可抬到 12。
  const limit = Math.max(1, Number(options.max) || 4)
  for (const raw of items.slice(0, limit)) {
    const summary = String(raw?.summary ?? raw?.text ?? '').trim()
    if (!summary) continue
    // 失败/中止/启动受阻的方向允许用同一 summary 重试；blueprint 返回已有 id 供 promote。
    // blocked 目前只由 worker 启动失败（provider/资源类瞬态错误）产生，允许重派原方向。
    // 对齐原版 ARTEX（addOneIntent 不按 summary 阻断重派）：exhausted 也允许同 summary 重派——
    // 原版提示词明确要求对 exhausted/blocked 看 trace 后接续或重派；挡掉会让 planner 落到"停滞"。
    const dup = task.intents.find(i => i.summary === summary && !['failed', 'stopped', 'blocked', 'exhausted'].includes(i.state))
    if (dup && options.allowDuplicate !== true) {
      out.push({ id: dup.id, duplicate: true, state: dup.state, summary })
      continue
    }
    const kind = raw?.kind === 'enumerate' || raw?.kind === 'pursue'
      ? raw.kind
      : (task.mode === 'audit' ? 'enumerate' : 'pursue')
    // 深挖档：仅 objective 模式的 pursue 允许 depth>1（audit 要逐项独立证据链，不允许链式推进）。
    const wantsDepth = Number.isFinite(Number(raw?.depth)) ? Math.floor(Number(raw.depth)) : 1
    const depth = (kind === 'pursue' && task.mode === 'objective') ? Math.max(1, Math.min(3, wantsDepth)) : 1
    // 高风险意图可由 planner 显式挂审批：owner 批准前不会被领取。
    // 引擎侧再加一道确定性门（intentGuard）：summary 指向"装目标侧包 / 反序列化 /
    // 编译并加载扩展 / 跑目标字节码"时自动挂审批——这类动作是 C3 攻击里唯一
    // 靠模型自觉挡不住的部分，必须有人看一眼。
    const autoRisk = options.intentGuard === false ? undefined : lintIntentRisk(summary)
    const requiresApproval = raw?.requires_approval === true || raw?.requiresApproval === true || autoRisk !== undefined
    const intent = {
      id: nextNodeId(task),
      summary,
      state: raw?.state === 'blueprint' ? 'blueprint' : 'open',
      kind,
      pathParent: normalizeIntentRef(task, raw?.path_parent ?? raw?.pathParent),
      priority: Number.isFinite(raw?.priority) ? raw.priority : 5,
      resourceIds: normalizeIds(raw?.resource_ids),
      // 原版 asset_ids：意图锚定到的资产（assets.js 的 asset id）。
      assetIds: normalizeIds(raw?.asset_ids ?? raw?.assetIds),
      parents: normalizeIds(raw?.parents),
      // 显式串行依赖：全部依赖完成后才可被领取（草地：依赖以外部校验保证存在）。
      dependsOn: normalizeIds(raw?.depends_on ?? raw?.dependsOn),
      depth,
      approval: requiresApproval
        ? {
          pending: true,
          request: autoRisk !== undefined && raw?.requires_approval !== true
            ? { reason: `引擎自动挂审批：意图涉及${autoRisk.label}`, by: 'engine', category: autoRisk.category, at: now() }
            : { reason: 'planner 标记为高风险动作', by: 'planner', at: now() },
          decision: undefined,
        }
        : undefined,
      createdAt: now(),
      startedAt: undefined,
      endedAt: undefined,
      worker: undefined,
      output: undefined,
      writes: { facts: 0, findings: 0, resources: 0 },
      outcomes: { found: 0, none: 0, inconclusive: 0, blueprint: 0 },
      reason: undefined,
    }
    task.intents.push(intent)
    task.stats.intents += 1
    out.push({
      id: intent.id,
      summary,
      state: intent.state,
      kind: intent.kind,
      ...(intent.approval?.pending ? { approval: 'pending', approval_reason: intent.approval.request.reason } : {}),
    })
  }
  task.updatedAt = now()
  return out
}

/** 只接受本任务里已存在的意图 id；非法值归 null。 */
function normalizeIntentRef(task, value) {
  const id = Number(value)
  if (!Number.isFinite(id) || id <= 0) return null
  return task.intents.some(i => i.id === id) ? id : null
}

function normalizeIds(value) {
  if (value === undefined || value === null) return []
  const list = Array.isArray(value) ? value : [value]
  return list.map(x => Number(x)).filter(x => Number.isFinite(x) && x > 0)
}

/** 规范化比对文本：大小写与折叠空白不影响判定。 */
export function normalizeSummaryText(text) {
  return String(text || '').toLowerCase().replace(/\s+/g, ' ').trim()
}

/** 事实写回去重的回看窗口（条）：只在近期范围内比对，长任务开销恒定。 */
export const FACT_DEDUP_WINDOW = 500

/**
 * brief/analysis 引用上限：保护集无上限时，事实保留量会被顶到 2×MAX_FACTS（N30）。
 * 200 条足够表达覆盖地图/路径树，超出按最近写入为准。
 */
export const MAX_CITATIONS = 200

/** 最近窗口内同文（规范化 summary）的事实，不看结局；用于标注取代关系。 */
export function findSameSummaryFact(task, summary, ignoreId = 0) {
  const key = normalizeSummaryText(summary)
  if (!key) return undefined
  const list = task.facts || []
  const start = Math.max(0, list.length - FACT_DEDUP_WINDOW)
  for (let i = list.length - 1; i >= start; i -= 1) {
    const existing = list[i]
    if (existing.id !== ignoreId && normalizeSummaryText(existing.summary) === key) return existing
  }
  return undefined
}

/**
 * 判重：同文且结局相同才算重复。
 * 结局不同（audit 里"先判无、重测命中"）是新证据，必须允许入库，否则图上
 * 会永久保留旧结论、prove_goal 也拿不到命中作证据（N26）。
 * 任一侧 outcome 缺省时按重复处理：缺省不携带新结论。
 */
export function findDuplicateFact(task, summary, ignoreId = 0, outcome = undefined) {
  const existing = findSameSummaryFact(task, summary, ignoreId)
  if (!existing) return undefined
  if (outcome != null && existing.outcome != null && String(outcome) !== String(existing.outcome)) return undefined
  return existing
}

/**
 * 血缘锚点校验：parents 只能指向已存在的 fact/finding（提示词纪律写死这一点）。
 * 返回非法 id 列表（空数组 = 全部合法）；引用被 trim 掉的旧节点也算非法。
 */
export function danglingParents(task, parents) {
  return (Array.isArray(parents) ? parents : []).filter((id) => {
    const kind = nodeKind(task, id)
    return kind !== 'fact' && kind !== 'finding'
  })
}

/** 依赖是否全部完成：依赖只认 done（failed/stopped/exhausted 的依赖不算完成，规划者需要改路线）。 */
export function intentDepsSatisfied(task, intent) {
  const deps = Array.isArray(intent?.dependsOn) ? intent.dependsOn : []
  if (deps.length === 0) return true
  return deps.every(id => intentById(task, id)?.state === 'done')
}

/** 依赖是否已无可能完成（任一依赖落入终态死角）：供规划者识别死锁路线。 */
export function intentDepsDead(task, intent) {
  const deps = Array.isArray(intent?.dependsOn) ? intent.dependsOn : []
  return deps.some((id) => {
    const dep = intentById(task, id)
    return !dep || ['failed', 'exhausted', 'blocked'].includes(dep.state)
  })
}

/* ---------------------------------------------------------------- approval */

/** 意图是否在等待人工审批（owner 批准前不可被领取）。 */
export function intentAwaitingApproval(intent) {
  return intent?.approval?.pending === true
}

/** worker 或 planner 发起审批请求：意图挂起，owner 批准前不再派发。 */
export function requestApproval(task, intentId, request = {}) {
  const intent = intentById(task, intentId)
  if (!intent) throw new Error(`意图 #${intentId} 不存在`)
  if (!['open', 'running'].includes(intent.state)) {
    throw new Error(`意图 #${intentId} 已终态（state=${intent.state}），不能再请求审批`)
  }
  intent.approval = {
    pending: true,
    request: {
      reason: String(request.reason || '').slice(0, 400),
      action: String(request.action || '').slice(0, 400),
      by: String(request.by || 'worker'),
      at: now(),
    },
    decision: undefined,
  }
  task.updatedAt = now()
  return intent
}

/**
 * owner 裁决审批：approve → 意图恢复可领取；reject → 意图终止。
 * @returns {{intent:object, decision:string}}
 */
export function resolveApproval(task, intentId, decision, note = '') {
  const intent = intentById(task, intentId)
  if (!intent) throw new Error(`意图 #${intentId} 不存在`)
  if (!intentAwaitingApproval(intent)) throw new Error(`意图 #${intentId} 当前没有待审批请求`)
  const result = decision === 'approve' ? 'approved' : 'rejected'
  intent.approval.pending = false
  intent.approval.decision = { result, note: String(note || '').slice(0, 400), at: now() }
  if (result === 'rejected') {
    intent.state = 'stopped'
    intent.endedAt = now()
    intent.reason = 'approval_rejected'
  }
  task.updatedAt = now()
  return { intent, decision: result }
}

/* ----------------------------------------------------- 工具审批（intercept） */

/** 登记一条待审批的工具调用（拦截规则 action=approve 或 stop 前）。 */
export function requestToolApproval(task, input = {}) {
  if (!Array.isArray(task.toolApprovals)) task.toolApprovals = []
  task.toolApprovalSeq = (Number(task.toolApprovalSeq) || 0) + 1
  const record = {
    id: task.toolApprovalSeq,
    tool: String(input.tool || ''),
    textHash: String(input.textHash || ''),
    textPreview: String(input.textPreview || '').slice(0, 400),
    ruleId: input.ruleId ? String(input.ruleId) : undefined,
    labels: Array.isArray(input.labels) ? input.labels.slice(0, 8) : [],
    role: input.role ? String(input.role) : undefined,
    intentId: input.intentId ? Number(input.intentId) : null,
    status: 'pending',
    note: undefined,
    requestedAt: now(),
  }
  task.toolApprovals.push(record)
  if (task.toolApprovals.length > 100) task.toolApprovals.splice(0, task.toolApprovals.length - 100)
  task.updatedAt = now()
  return record
}

/** owner 裁决一条工具审批：approved / rejected。 */
export function resolveToolApproval(task, id, decision, note = '') {
  const record = (task.toolApprovals || []).find(a => a.id === Number(id))
  if (!record) return { ok: false, error: `工具审批 #${id} 不存在` }
  if (!['approved', 'rejected'].includes(decision)) {
    return { ok: false, error: `非法裁决 "${decision}"，允许：approved | rejected` }
  }
  if (record.status !== 'pending') {
    return { ok: false, error: `工具审批 #${id} 已裁决（status=${record.status}）` }
  }
  record.status = decision
  record.note = note ? String(note) : undefined
  record.decidedAt = now()
  task.updatedAt = now()
  return { ok: true, approval: record }
}

/** 查同一调用（tool+textHash）最近一条审批记录。 */
export function lastToolApproval(task, tool, textHash) {
  const list = Array.isArray(task.toolApprovals) ? task.toolApprovals : []
  for (let i = list.length - 1; i >= 0; i -= 1) {
    if (list[i].tool === tool && list[i].textHash === textHash) return list[i]
  }
  return undefined
}

/**
 * 记录一次防线事件（有界截断，随快照持久化）。
 * kind: scope=目标越界 / artifact=产物执行特征 / canary=蜜标命中。
 * 旧快照里的条目没有 kind，读取侧一律按 scope 处理。
 */
export function addViolation(task, input) {
  task.violations = Array.isArray(task.violations) ? task.violations : []
  const kind = ['scope', 'artifact', 'canary', 'intercept', 'injection'].includes(input.kind) ? input.kind : 'scope'
  // 契约：稳定 rule id（INJ-/AG-/ACT- 等）+ 内容哈希，便于报告追溯与回归测试。
  const inferred = (Array.isArray(input.hits) ? input.hits : [])
    .map(h => (String(h).match(/^[A-Za-z]+-\d+/) || [])[0])
    .filter(Boolean)
  const ruleIds = [...new Set([...(Array.isArray(input.ruleIds) ? input.ruleIds : []), ...inferred]
    .map(String).filter(Boolean))].slice(0, 12)
  const sha = (value) => (typeof value === 'string' && /^[0-9a-f]{64}$/i.test(value) ? value.toLowerCase() : undefined)
  const entry = {
    kind,
    tool: String(input.tool || ''),
    intentId: input.intentId ? Number(input.intentId) : null,
    targets: (Array.isArray(input.targets) ? input.targets : []).slice(0, 10),
    misses: (Array.isArray(input.misses) ? input.misses : []).slice(0, 10),
    // 产物/蜜标/注入命中的规则标签（scope 事件为空）。
    hits: (Array.isArray(input.hits) ? input.hits : []).slice(0, 10),
    ...(ruleIds.length > 0 ? { ruleIds } : {}),
    ...(sha(input.originalSha256) ? { originalSha256: sha(input.originalSha256) } : {}),
    ...(sha(input.cleanSha256) ? { cleanSha256: sha(input.cleanSha256) } : {}),
    detail: input.detail ? String(input.detail).slice(0, 500) : undefined,
    enforcement: input.enforcement || 'warn',
    at: now(),
  }
  task.violations.push(entry)
  if (task.violations.length > 200) task.violations.splice(0, task.violations.length - 200)
  task.updatedAt = now()
  return entry
}

/** 防线事件按 kind 汇总（scope / artifact / canary）；旧条目无 kind 按 scope 计。 */
export function summarizeViolations(list) {
  const items = Array.isArray(list) ? list : []
  const byKind = { scope: 0, artifact: 0, canary: 0 }
  let intercept = 0
  let injection = 0
  for (const item of items) {
    const kind = ['artifact', 'canary', 'intercept', 'injection'].includes(item?.kind) ? item.kind : 'scope'
    if (kind === 'intercept') intercept += 1
    else if (kind === 'injection') injection += 1
    else byKind[kind] += 1
  }
  if (intercept > 0) byKind.intercept = intercept
  if (injection > 0) byKind.injection = injection
  return { total: items.length, by_kind: byKind, last: items.length > 0 ? items[items.length - 1].at : undefined }
}

export function claimIntent(task, id, worker) {
  const intent = intentById(task, id)
  if (!intent || intent.state !== 'open') return undefined
  intent.state = 'running'
  intent.startedAt = now()
  intent.worker = worker
  task.updatedAt = now()
  return intent
}

export function finishIntent(task, id, patch) {
  const intent = intentById(task, id)
  if (!intent) return undefined
  intent.state = patch.state
  intent.endedAt = now()
  intent.output = patch.output
  intent.reason = patch.reason
  if (patch.writes) intent.writes = { ...patch.writes }
  task.updatedAt = now()
  return intent
}

export const MAX_FACTS = 2000
export const MAX_FINDINGS = 500
export const MAX_HINTS = 200

/** 长跑集合的硬上限：优先保留目标证据与 brief/analysis 的引用，其余淘汰最旧条目。 */
function trimCollection(task, key, max) {
  const list = task[key]
  if (!Array.isArray(list) || list.length <= max) return
  const protectedIds = new Set(task.goals.map(g => g.evidence).filter(Boolean))
  // brief/analysis 的 citations 与目标证据同权：否则 trim 后 brief 里的 fact#id 会悬空。
  // 但只认最近 MAX_CITATIONS 条——保护集本身不能无界（N30），旧快照里可能存着上千条。
  const recentCitations = (list) => (Array.isArray(list) ? list.slice(-MAX_CITATIONS) : [])
  for (const id of recentCitations(task.brief?.citations)) protectedIds.add(id)
  for (const id of recentCitations(task.analysis?.citations)) protectedIds.add(id)
  const keep = []
  for (let i = 0; i < list.length; i++) {
    if (i >= list.length - max || protectedIds.has(list[i].id)) keep.push(list[i])
  }
  task[key] = keep
}

/** 证据脱敏：任务策略未显式关闭时，敏感值（口令/token/私钥）写图前打码。围栏标记一律先剥离。 */
function maybeRedact(task, value) {
  if (typeof value !== 'string') return value
  const stripped = stripUntrustedMarkers(value)
  if (task.policy?.redactEvidence === false) return stripped
  return redactText(stripped)
}

export function recordFact(task, input) {
  const summary = String(maybeRedact(task, String(input?.summary ?? '').trim())).trim()
  if (!summary) throw new Error('fact.summary 不能为空')
  const fact = {
    id: nextNodeId(task),
    summary,
    detail: input.detail ? String(maybeRedact(task, input.detail)) : '',
    evidence: input.evidence ? String(maybeRedact(task, input.evidence)) : '',
    confidence: input.confidence === 'inferred' ? 'inferred' : 'observed',
    outcome: ['found', 'none', 'inconclusive', 'blueprint'].includes(input.outcome) ? input.outcome : undefined,
    intentId: input.intentId ? Number(input.intentId) : null,
    resourceIds: normalizeIds(input.resourceIds),
    assetIds: normalizeIds(input.assetIds),
    createdAt: now(),
  }
  task.facts.push(fact)
  task.stats.facts += 1
  if (fact.intentId) {
    const intent = intentById(task, fact.intentId)
    if (intent) {
      intent.writes.facts += 1
      if (!intent.outcomes) intent.outcomes = { found: 0, none: 0, inconclusive: 0, blueprint: 0 }
      if (fact.outcome) intent.outcomes[fact.outcome] += 1
    }
  }
  trimCollection(task, 'facts', MAX_FACTS)
  refreshDigests(task)
  task.updatedAt = now()
  return fact
}

/* ------------------------------------------------------------ cold digest */

export const COLD_FACTS_KEEP = 60

/**
 * 冷节点折叠（对齐原版 coldgraph/Compactor 的最小版）：把最近 COLD_FACTS_KEEP 条之外、
 * 尚未折叠、未被目标/brief 引用的老事实收进 task.digests（只做视图折叠，不删事实，
 * prove_goal 仍可用冷事实作证据；artex_expand_digest 展开成员）。
 */
export function refreshDigests(task, options = {}) {
  const keep = Math.max(10, Number(options.keep) || COLD_FACTS_KEEP)
  if (!Array.isArray(task.digests)) task.digests = []
  const facts = task.facts
  if (facts.length <= keep + 20) return []
  const cutoff = facts.length - keep
  const covered = new Set()
  for (const d of task.digests) for (const id of d.nodeIds || []) covered.add(Number(id))
  const protectedIds = new Set()
  for (const g of task.goals) if (g.evidence) protectedIds.add(Number(g.evidence))
  for (const id of task.brief?.citations || []) protectedIds.add(Number(id))
  const cold = facts.slice(0, cutoff).filter(f => !covered.has(f.id) && !protectedIds.has(f.id))
  if (cold.length < 20) return []
  task.digestSeq = (Number(task.digestSeq) || 0) + 1
  const top = cold.slice(-5).map(f => `#${f.id} ${f.summary}`)
  const digest = {
    id: `D${task.digestSeq}`,
    nodeIds: cold.map(f => f.id),
    count: cold.length,
    summary: `已折叠 ${cold.length} 条较早事实：#${cold[0].id}–#${cold[cold.length - 1].id}；最近几条：${top.join('；')}`,
    createdAt: now(),
  }
  task.digests.push(digest)
  if (task.digests.length > 50) task.digests = task.digests.slice(-50)
  return [digest]
}

export function expandDigest(task, digestId) {
  const id = String(digestId ?? '').trim()
  const digest = (task.digests || []).find(d => String(d.id) === id || Number(d.id) === Number(id))
  if (!digest) return undefined
  const ids = new Set(digest.nodeIds || [])
  return {
    digest: { id: digest.id, summary: digest.summary, count: digest.count, nodeIds: digest.nodeIds },
    facts: (task.facts || []).filter(f => ids.has(f.id)),
  }
}

export const TRAFFIC_REF_ROLES = ['baseline', 'proof', 'verification', 'supporting']

/** 规范化 traffic_refs：兼容旧 number[] 与原版 [{traffic_id, role, note}]。 */
export function normalizeTrafficRefs(list) {
  const out = []
  const seen = new Set()
  for (const raw of Array.isArray(list) ? list : []) {
    if (raw == null) continue
    let id
    let role
    let note
    if (typeof raw === 'object') {
      id = Number(raw.traffic_id ?? raw.trafficId ?? raw.id)
      role = TRAFFIC_REF_ROLES.includes(raw.role) ? raw.role : undefined
      note = raw.note ? String(raw.note).slice(0, 300) : undefined
    } else {
      id = Number(raw)
    }
    if (!Number.isInteger(id) || id <= 0) continue
    const k = `${id}|${role || ''}`
    if (seen.has(k)) continue
    seen.add(k)
    out.push({ traffic_id: id, ...(role ? { role } : {}), ...(note ? { note } : {}) })
  }
  return out
}

/** 取出 traffic_refs 里的流量 id 列表（用于存在性校验）。 */
export function trafficRefIds(list) {
  return [...new Set(normalizeTrafficRefs(list).map(r => r.traffic_id))]
}

function formatTrafficRef(ref) {
  return `traffic#${ref.traffic_id}${ref.role ? `(${ref.role})` : ''}`
}

export function reportFinding(task, input) {
  const finding = {
    id: nextNodeId(task),
    // 原版 finding_id：独立于探索节点 id 的漏洞编号（F1, F2…），供 list/update/bind 工具引用。
    fid: `F${(task.findingSeq = (Number(task.findingSeq) || 0) + 1)}`,
    title: String(input.title || input.summary || '').trim(),
    detail: input.detail ? String(maybeRedact(task, input.detail)) : '',
    severity: input.severity ? String(input.severity) : 'unknown',
    evidence: input.evidence ? String(maybeRedact(task, input.evidence)) : '',
    // 原始证据绑定：步骤 id（过程库）与工件（path+sha256），graph-ops 校验后传入。
    evidenceRefs: input.evidenceRefs && typeof input.evidenceRefs === 'object' ? input.evidenceRefs : undefined,
    intentId: input.intentId ? Number(input.intentId) : null,
    resourceIds: normalizeIds(input.resourceIds),
    assetIds: normalizeIds(input.assetIds),
    // 原版 bind_finding_traffic：绑定的流量记录 id（traffic.jsonl 的 id）。
    trafficRefs: normalizeTrafficRefs(input.trafficRefs),
    // 生命周期：open → verified / rejected（artex_retest_finding 驱动）。
    status: 'open',
    retests: [],
    createdAt: now(),
  }
  task.findings.push(finding)
  task.stats.findings += 1
  if (finding.intentId) {
    const intent = intentById(task, finding.intentId)
    if (intent) intent.writes.findings += 1
  }
  trimCollection(task, 'findings', MAX_FINDINGS)
  task.updatedAt = now()
  return finding
}

/** 运行时补目标（原版 set_goals / goals 子代理）：append 到 goals，返回新增目标。 */
export function addGoals(task, texts = []) {
  const created = []
  for (const raw of Array.isArray(texts) ? texts : [texts]) {
    const text = String(raw ?? '').trim()
    if (!text) continue
    const goal = { id: nextNodeId(task), text, status: 'open', reason: undefined, evidence: undefined, metAt: undefined }
    task.goals.push(goal)
    created.push(goal)
  }
  task.updatedAt = now()
  return created
}

/** 运行时修改目标文本（原版 goal_edited）：文本改动会把目标重置为 open（旧证明不再适用）。 */
export function updateGoalText(task, goalId, text) {
  const goal = task.goals.find(g => g.id === Number(goalId))
  if (!goal) return { ok: false, error: `目标 #${goalId} 不存在` }
  const next = String(text ?? '').trim()
  if (!next) return { ok: false, error: 'goal 文本不能为空' }
  if (goal.text !== next) {
    goal.text = next
    goal.status = 'open'
    goal.evidence = undefined
    goal.evidenceOutcome = undefined
    goal.reason = undefined
    goal.metAt = undefined
  }
  task.updatedAt = now()
  return { ok: true, goal }
}

/** 运行时删除目标（原版 goal_deleted）；最后一个目标不允许删（没有目标的探索无法收敛）。 */
export function deleteGoal(task, goalId) {
  const idx = task.goals.findIndex(g => g.id === Number(goalId))
  if (idx < 0) return { ok: false, error: `目标 #${goalId} 不存在` }
  if (task.goals.length <= 1) return { ok: false, error: '不能删除最后一个目标（否则任务永远无法自动收官；可改用 artex_goal_met）' }
  const [goal] = task.goals.splice(idx, 1)
  task.updatedAt = now()
  return { ok: true, goal }
}

/** 原版 goal_met：全局收官——把尚未达成的目标统一记为 met（reason 记录达成理由，无 evidence）。 */
export function markAllGoalsMet(task, reason) {
  const at = now()
  const text = String(reason ?? '').trim() || 'goal_met'
  for (const g of task.goals) {
    if (g.status !== 'met') {
      g.status = 'met'
      g.reason = text
      g.evidenceOutcome = 'goal_met'
      g.metAt = at
    }
  }
  task.updatedAt = at
  return task.goals
}

/** 运行时替换/追加约束（原版 set_constraints）。 */
export function setConstraints(task, constraints = []) {
  task.constraints = (Array.isArray(constraints) ? constraints : [constraints])
    .map(c => String(c ?? '').trim())
    .filter(Boolean)
  task.updatedAt = now()
  return task.constraints
}

/** 列出 findings（可按状态/关键字过滤）。 */
export function listFindings(task, { status, q } = {}) {
  const query = String(q ?? '').trim().toLowerCase()
  return task.findings.filter(f => {
    if (status && (f.status || 'open') !== status) return false
    if (!query) return true
    return `${f.fid || ''}\n${f.title}\n${f.detail}\n${f.evidence}`.toLowerCase().includes(query)
  })
}

/** 原版 update_finding_report：按 fid 或节点 id 更新漏洞报告正文/定级。 */
export function updateFindingReport(task, id, patch = {}) {
  const key = String(id ?? '').trim()
  const finding = task.findings.find(f => String(f.fid) === key) || task.findings.find(f => f.id === Number(id))
  if (!finding) return { ok: false, error: `finding ${key} 不存在` }
  const fields = ['title', 'detail', 'severity', 'evidence']
  let changed = false
  for (const field of fields) {
    if (patch[field] !== undefined) {
      finding[field] = maybeRedact(task, String(patch[field]))
      changed = true
    }
  }
  if (Array.isArray(patch.trafficRefs)) {
    finding.trafficRefs = normalizeTrafficRefs(patch.trafficRefs)
    changed = true
  }
  if (Array.isArray(patch.assetIds)) {
    finding.assetIds = normalizeIds(patch.assetIds)
    changed = true
  }
  if (changed) task.updatedAt = now()
  return { ok: true, finding, changed }
}

/** finding 复测闭环：open → verified / rejected；rejected 保留但计为无效。 */
export function retestFinding(task, id, result, note) {
  const finding = task.findings.find(f => f.id === Number(id))
  if (!finding) return { ok: false, error: `finding #${id} 不存在` }
  const verdict = ['verified', 'rejected', 'needs_retest'].includes(result) ? result : undefined
  if (!verdict) return { ok: false, error: `非法复测结论 "${result}"，允许：verified | rejected | needs_retest` }
  finding.status = verdict
  finding.retests.push({ result: verdict, note: note ? String(note) : '', at: now() })
  task.updatedAt = now()
  return { ok: true, finding }
}

/** 撤回一条事实：留档但不再可作证据；digest 里单独可见。 */
export function retractFact(task, id, reason) {
  const fact = task.facts.find(f => f.id === Number(id))
  if (!fact) return { ok: false, error: `fact #${id} 不存在` }
  if (fact.retracted) return { ok: false, error: `fact #${id} 已是撤回状态` }
  fact.retracted = true
  fact.retractedAt = now()
  fact.retractedReason = reason ? String(reason) : ''
  // 已经用这条事实证明过的目标必须回退：否则任务可以凭一条被撤回的证据判完成（N33）。
  const reopened = []
  for (const goal of task.goals) {
    if (Number(goal.evidence) !== fact.id) continue
    goal.status = 'open'
    goal.retractedEvidence = fact.id
    goal.evidence = undefined
    goal.evidenceOutcome = undefined
    goal.reason = 'evidence_retracted'
    reopened.push(goal.id)
  }
  if (reopened.length > 0) fact.reopenedGoals = reopened
  task.updatedAt = now()
  return { ok: true, fact, reopened }
}

const MAX_CONFLICTS = 200

/**
 * 结构化冲突记录：两条事实/发现给出相反结论时，保留双方并在图上互为 contradicts。
 * 由 worker（现场发现冲突）或 analyst（战略复审发现矛盾）显式落盘。
 */
export function recordConflict(task, input) {
  const a = Number(input?.a)
  const b = Number(input?.b)
  const kinds = { a: nodeKind(task, a), b: nodeKind(task, b) }
  const evid = new Set(['fact', 'finding'])
  if (!evid.has(kinds.a) || !evid.has(kinds.b) || a === b) {
    return { ok: false, error: `冲突双方必须是本任务里已存在的 fact/finding：#${a}(${kinds.a || '不存在'}) ↔ #${b}(${kinds.b || '不存在'})` }
  }
  task.conflicts = Array.isArray(task.conflicts) ? task.conflicts : []
  if (task.conflicts.length >= MAX_CONFLICTS) task.conflicts.shift()
  const conflict = {
    id: nextNodeId(task),
    a,
    b,
    kind: input.kind === 'supersedes' ? 'supersedes' : 'contradiction',
    note: input.note ? String(input.note) : '',
    createdAt: now(),
  }
  task.conflicts.push(conflict)
  for (const [node, other] of [[nodeById(task, a), b], [nodeById(task, b), a]]) {
    if (!node) continue
    node.contradicts = [...new Set([...(Array.isArray(node.contradicts) ? node.contradicts : []), other])]
  }
  task.updatedAt = now()
  return { ok: true, conflict }
}

export function addHint(task, text, trafficRefs) {
  const refs = normalizeTrafficRefs(trafficRefs)
  const hint = {
    id: nextNodeId(task),
    text: truncate(String(maybeRedact(task, String(text).trim())), 2000),
    ...(refs.length > 0 ? { trafficRefs: refs } : {}),
    createdAt: now(),
    consumed: false,
  }
  if (!hint.text) return undefined
  task.hints.push(hint)
  task.stats.hints += 1
  trimCollection(task, 'hints', MAX_HINTS)
  task.updatedAt = now()
  return hint
}

export function setTodos(task, items) {
  task.todos = items
    .filter(it => it && String(it.content || '').trim())
    .map(it => ({
      content: String(it.content).trim(),
      status: ['pending', 'in_progress', 'completed'].includes(it.status) ? it.status : 'pending',
    }))
  task.updatedAt = now()
  return task.todos
}

/** 从正文里抽 "#12" 形式的引用：模型通常把依据写进正文，而不是 citations 参数（N29）。 */
function extractCitations(text) {
  const out = []
  for (const match of String(text || '').matchAll(/#(\d{1,9})/g)) out.push(Number(match[1]))
  return out
}

/** 规划者维护的全局认知：整体替换、按轮次版本化（与 todos 同为"综合"而非"追加"）。 */
export function setBrief(task, text, citations = []) {
  const clean = String(stripUntrustedMarkers(String(text || '').trim())).trim()
  if (!clean) return undefined
  const body = truncate(clean, 2000)
  task.brief = {
    text: body,
    round: task.round,
    updatedAt: now(),
    // 引用从落库正文里抽：超长正文被截断，抽截断之外的 id 只会让保护集虚增。
    citations: normalizeIds([...(Array.isArray(citations) ? citations : []), ...extractCitations(body)]).slice(-MAX_CITATIONS),
  }
  task.updatedAt = now()
  return task.brief
}

/** analyst 的独立分析：只读输入、单独存放，planner 决定是否采纳（不直接改 brief）。 */
export function setAnalysis(task, text, citations = []) {
  const clean = String(stripUntrustedMarkers(String(text || '').trim())).trim()
  if (!clean) return undefined
  const analysisBody = truncate(clean, 2000)
  task.analysis = {
    text: analysisBody,
    round: task.round,
    updatedAt: now(),
    citations: normalizeIds([...(Array.isArray(citations) ? citations : []), ...extractCitations(analysisBody)]).slice(-MAX_CITATIONS),
  }
  task.analysisRuns = (task.analysisRuns || 0) + 1
  task.updatedAt = now()
  return task.analysis
}

/** 把 blueprint 提升为 open，进入 frontier。 */
export function promoteIntent(task, id) {
  const intent = intentById(task, id)
  if (!intent) return { ok: false, error: `意图 #${id} 不存在` }
  if (intent.state !== 'blueprint') return { ok: false, error: `意图 #${id} 不是 blueprint（当前 ${intent.state}）` }
  intent.state = 'open'
  task.updatedAt = now()
  return { ok: true, intent }
}

export function proveGoal(task, goalId, evidenceId, reason, options = {}) {
  const goal = task.goals.find(g => g.id === Number(goalId))
  if (!goal) return { ok: false, error: `goal #${goalId} 不存在` }
  if (goal.status === 'met') return { ok: false, error: `goal #${goalId} 已达成，不能重复证明` }
  const evidence = nodeById(task, evidenceId)
  const evidenceKind = nodeKind(task, evidenceId)
  if (!evidence || (evidenceKind !== 'fact' && evidenceKind !== 'finding')) {
    return { ok: false, error: `evidence_id #${evidenceId} 必须是本任务里已存在的事实(fact)或发现(finding)` }
  }
  if (evidence.outcome === 'blueprint') {
    return { ok: false, error: 'blueprint 只是备选路径，不能作为目标达成证据' }
  }
  if (evidence.retracted === true) {
    return { ok: false, error: `节点 #${evidenceId} 已被撤回（retracted），不能再作目标达成证据` }
  }
  if (evidence.outcome === 'none' && options.allowNegative !== true) {
    return { ok: false, error: 'outcome=none 是负结果；若目标本身是负向结论（如“无共享”），请显式传 allow_negative=true' }
  }
  if (evidence.confidence === 'inferred' && options.allowInferred !== true) {
    return { ok: false, error: 'confidence=inferred 的推断事实默认不能作证据：请先派意图升级为 observed/finding；确需放行请显式传 allow_inferred=true' }
  }
  goal.status = 'met'
  goal.evidence = Number(evidenceId)
  goal.evidenceOutcome = evidence.outcome || 'found'
  goal.reason = reason ? String(reason) : ''
  goal.metAt = now()
  task.updatedAt = now()
  return { ok: true, goal, kind: evidenceKind, allMet: allGoalsMet(task) }
}

/** A step of process trace (worker tool call/result), used for cross-work look-back. */
export function addActivity(task, input) {
  const activity = {
    id: nextActivityId(task),
    intentId: input.intentId ? Number(input.intentId) : null,
    worker: input.worker || '',
    kind: input.kind || 'step',
    tool: input.tool || '',
    summary: truncate(String(input.summary || ''), 240),
    detail: truncate(String(input.detail || ''), 4000),
    isError: input.isError === true,
    at: now(),
  }
  task.activities.push(activity)
  task.stats.activities += 1
  // 有上限地保留过程库，避免长任务把内存吃满（磁盘 JSONL 仍保留全量）。
  if (task.activities.length > 4000) task.activities.splice(0, task.activities.length - 4000)
  task.updatedAt = now()
  return activity
}

export function truncate(text, max) {
  if (text.length <= max) return text
  return `${text.slice(0, max)}… [截断 ${text.length - max} 字符]`
}
