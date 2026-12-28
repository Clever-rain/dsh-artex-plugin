/**
 * 工具共享层：schema 构造、artifact 包装、会话/角色校验、run/start 参数。
 */

export const describe = text => ({ type: 'string', description: text })
export const integer = text => ({ type: 'integer', description: text })
export const boolean = text => ({ type: 'boolean', description: text })
export const strings = text => ({ type: 'array', items: { type: 'string' }, description: text })

export const TEXT_OUTPUT = {
  schema: {
    type: 'object',
    properties: { text: { type: 'string' } },
    required: ['text'],
    additionalProperties: false,
  },
  render: (_args, value) => [{ type: 'text', text: value.text }],
}

/**
 * 把「属性级 required:true」的书写法转成标准 JSON Schema（对象级 required 数组），
 * 因为我们不用 defineTool 编译，模型接口看到的必须是合法 schema。
 */
export function standardize(node) {
  if (!node || typeof node !== 'object') return node
  const out = {}
  const childRequired = []
  for (const [key, value] of Object.entries(node)) {
    if (key === 'required' && value === true) continue
    if (key === 'properties' && value && typeof value === 'object') {
      const properties = {}
      for (const [name, child] of Object.entries(value)) {
        if (child && child.required === true) childRequired.push(name)
        properties[name] = standardize(child)
      }
      out.properties = properties
      continue
    }
    if (key === 'items') {
      out.items = standardize(value)
      continue
    }
    if ((key === 'oneOf' || key === 'anyOf') && Array.isArray(value)) {
      out[key] = value.map(standardize)
      continue
    }
    out[key] = value
  }
  if (childRequired.length > 0) {
    const existing = Array.isArray(node.required) ? node.required : []
    out.required = [...new Set([...existing, ...childRequired])]
  }
  return out
}

const TOOL_LABELS = {
  artex_run_task: 'ARTEX 编排',
  artex_start_task: 'ARTEX 后台任务',
  artex_task_status: 'ARTEX 状态',
  artex_stop_task: 'ARTEX 停止',
  artex_resume_task: 'ARTEX 恢复任务',
  artex_add_hint: 'ARTEX 提示',
  artex_graph_overview: 'ARTEX 态势',
  artex_node_detail: 'ARTEX 节点',
  artex_trace: 'ARTEX 过程',
  artex_add_intent: 'ARTEX 意图',
  artex_promote_intent: 'ARTEX 提升意图',
  artex_set_brief: 'ARTEX brief',
  artex_prove_goal: 'ARTEX 证明目标',
  artex_plan: 'ARTEX 计划',
  artex_set_todos: 'ARTEX 待办',
  artex_record_fact: 'ARTEX 事实',
  artex_report_finding: 'ARTEX 发现',
  artex_add_resource: 'ARTEX 资源',
  artex_exec: 'ARTEX 沙箱执行',
  artex_parse: 'ARTEX 沙箱解析',
  artex_set_analysis: 'ARTEX 分析',
  artex_retest_finding: 'ARTEX 复测',
  artex_record_conflict: 'ARTEX 冲突',
  artex_retract_fact: 'ARTEX 撤回事实',
  artex_coverage_report: 'ARTEX 覆盖',
  artex_request_approval: 'ARTEX 请求审批',
  artex_resolve_approval: 'ARTEX 审批裁决',
  artex_add_assets: 'ARTEX 资产',
  artex_list_assets: 'ARTEX 资产列表',
  artex_add_task_scope: 'ARTEX 任务范围',
  artex_list_untested_assets: 'ARTEX 未测资产',
  artex_set_goals: 'ARTEX 设目标',
  artex_set_constraints: 'ARTEX 设约束',
  artex_steer_work: 'ARTEX 纠偏',
  artex_kill_work: 'ARTEX 止损',
  artex_traffic_search: 'ARTEX 流量检索',
  artex_traffic_get: 'ARTEX 流量详情',
  artex_list_findings: 'ARTEX 发现列表',
  artex_update_finding_report: 'ARTEX 更新发现',
  artex_expand_digest: 'ARTEX 展开冷摘要',
  artex_export_report: 'ARTEX 导出报告',
  artex_resolve_tool_approval: 'ARTEX 工具审批',
  artex_goal_met: 'ARTEX 全局收官',
  artex_list_facts: 'ARTEX 事实列表',
  artex_get_worker_output: 'ARTEX work 输出',
  artex_update_goal: 'ARTEX 改目标',
  artex_delete_goal: 'ARTEX 删目标',
  artex_get_finding_traffic: 'ARTEX 发现流量',
  artex_bind_finding_traffic: 'ARTEX 绑流量',
  artex_list_companies: 'ARTEX 公司列表',
  artex_add_company_scope: 'ARTEX 公司范围',
}

/** 时间线上一眼可辨：所有 artex_* 卡片统一带 🧭 前缀。 */
const labelFor = (name) => `🧭 ${TOOL_LABELS[name] || name}`

const TOOL_KINDS = {
  artex_run_task: 'execute',
  artex_start_task: 'execute',
  artex_stop_task: 'execute',
  artex_add_hint: 'execute',
  artex_task_status: 'read',
  artex_graph_overview: 'read',
  artex_node_detail: 'read',
  artex_trace: 'read',
  artex_request_approval: 'execute',
  artex_resolve_approval: 'execute',
  artex_exec: 'execute',
  artex_parse: 'execute',
  artex_add_assets: 'execute',
  artex_list_assets: 'read',
  artex_add_task_scope: 'execute',
  artex_list_untested_assets: 'read',
  artex_set_goals: 'execute',
  artex_set_constraints: 'execute',
  artex_steer_work: 'execute',
  artex_kill_work: 'execute',
  artex_traffic_search: 'read',
  artex_traffic_get: 'read',
  artex_list_findings: 'read',
  artex_update_finding_report: 'execute',
  artex_expand_digest: 'read',
  artex_export_report: 'execute',
  artex_resolve_tool_approval: 'execute',
  artex_goal_met: 'execute',
  artex_list_facts: 'read',
  artex_get_worker_output: 'read',
  artex_update_goal: 'execute',
  artex_delete_goal: 'execute',
  artex_get_finding_traffic: 'read',
  artex_bind_finding_traffic: 'execute',
  artex_list_companies: 'read',
  artex_add_company_scope: 'execute',
}

const clip = (value, max = 48) => {
  const text = String(value ?? '').replace(/\s+/g, ' ').trim()
  return text.length > max ? `${text.slice(0, max)}…` : text
}

const callDetail = (args = {}) => {
  if (args.task_id) return clip(args.task_id, 24)
  if (args.goal) return clip(args.goal)
  if (args.title) return clip(args.title)
  if (args.summary) return clip(args.summary)
  if (args.intent_id) return `intent#${args.intent_id}`
  if (args.id) return `#${args.id}`
  if (Array.isArray(args.hints) && args.hints.length > 0) return clip(args.hints[0])
  return ''
}

export function artifact({ name, description, parameters, execute, concurrent = false }) {
  const definition = {
    name,
    description,
    parameters: standardize(parameters),
    output: TEXT_OUTPUT,
    async execute(args, exec) {
      const text = await execute(args || {}, exec)
      return { text: String(text ?? '') }
    },
    presentCall(args = {}) {
      const label = labelFor(name)
      const detail = callDetail(args)
      return {
        card: 'generic',
        title: detail ? `${label} · ${detail}` : label,
        kind: TOOL_KINDS[name] || 'other',
      }
    },
    presentResult(args = {}, result) {
      const label = labelFor(name)
      const detail = callDetail(args)
      const state = result?.isError ? '失败' : '完成'
      return {
        card: 'generic',
        title: detail ? `${label}${state} · ${detail}` : `${label}${state}`,
      }
    },
  }
  if (concurrent) definition.isConcurrencySafe = () => true
  return definition
}

/* ------------------------------------------------------------- policy */

export function callerOf(engine, exec) {
  const agent = exec?.agent
  if (!agent) throw new Error('ARTEX 工具必须由 agent 会话调用')
  return { agent, role: engine.roleOf(agent.id) }
}

export async function resolve(engine, exec, taskId) {
  let caller = callerOf(engine, exec)
  // P2-1：roles.set 发生在 startActivation 之后，子会话首个工具调用可能早一个微任务。
  if (!caller.role && taskId) {
    await Promise.resolve()
    caller = callerOf(engine, exec)
  }
  const id = taskId || caller.role?.taskId
  if (!id) throw new Error('缺少 task_id：非 ARTEX 角色会话必须显式指定任务')
  const task = await engine.resolveTask(id)
  return { ...caller, task }
}

export const isOwner = (agent, task) => String(agent.id) === String(task.ownerSession)

export function requireOwner(agent, task) {
  if (!isOwner(agent, task)) {
    throw new Error(`该操作只允许任务 ${task.id} 的所有者会话调用（当前会话不是所有者）`)
  }
}

export function requireRole(agent, role, task, allowed) {
  if (isOwner(agent, task)) return 'owner'
  if (role && role.taskId === task.id && allowed.includes(role.role)) return role.role
  throw new Error(`该操作只允许任务所有者或 ${allowed.join('/')} 角色调用`)
}

/** 读权限：默认只允许 owner 与任务自己的子会话；跨任务读取需显式开启。 */
export function requireRead(agent, role, task, config) {
  if (config?.allowCrossTaskRead === true) return
  if (isOwner(agent, task)) return
  if (role && String(role.taskId) === String(task.id)) return
  throw new Error(`无权读取任务 ${task.id}：仅任务所有者或其子会话可读（可在插件配置开启 allowCrossTaskRead）`)
}

export function liveRuntime(engine, task) {
  const rt = engine.liveTask(task.id)
  if (!rt || rt.finished) {
    throw new Error(`ARTEX 任务 ${task.id} 当前不在运行（status=${task.status}），不能执行写操作`)
  }
  return rt
}

export const LIMIT_KEYS = {
  max_workers: 'maxWorkers',
  max_rounds: 'maxRounds',
  max_stalls: 'maxStalls',
  debounce_ms: 'debounceMs',
  heartbeat_ms: 'heartbeatMs',
  worker_timeout_ms: 'workerTimeoutMs',
  planner_timeout_ms: 'plannerTimeoutMs',
  settle_grace_ms: 'settleGraceMs',
  breakthrough_grace_ms: 'breakthroughGraceMs',
  budget_ms: 'budgetMs',
  max_tokens: 'maxTokens',
}

export function pickLimits(args) {
  const limits = {}
  for (const [from, to] of Object.entries(LIMIT_KEYS)) {
    if (args[from] !== undefined) limits[to] = args[from]
  }
  return limits
}

export const RUN_PARAMETERS = {
  goal: { type: 'string', required: true, description: '总目标：一句话说清要达成的最终结果。' },
  description: describe('任务短标题（用于列表与日志），缺省截取 goal。'),
  goals: strings('可选：把总目标拆成 1..N 条"可独立判定是否达成"的验收目标；缺省时总目标本身作为唯一目标。规划者用 artex_prove_goal 逐条证明，全部证明后任务自动完成。'),
  constraints: strings('可选：硬约束（安全边界、禁止项、范围限制）。会以最高优先级注入 planner 与每个 worker，凌驾于一切探索偏好。'),
  mode: { type: 'string', enum: ['objective', 'audit'], description: 'objective=达成目的（首个充分突破即收官，可并行铺多条 pursue）；audit=发现风险（覆盖最大化，枚举验证、正负结果都要有证据）。默认 objective。' },
  view_mode: { type: 'string', enum: ['planner', 'hybrid', 'analyst'], description: '全局视野策略：hybrid=按触发跑 analyst（默认）；planner=只用 planner brief；analyst=每轮都跑。' },
  analyst: { type: 'boolean', description: 'hybrid 开关（默认继承插件配置，通常为 true）：false=关闭 analyst，回到传统 planner-only 模式；与 mode:"objective" 组合即传统非审计模式。' },
  max_workers: integer('并发 worker 数（默认 3）。0 = 只做规划不执行（用于先看方案）。'),
  max_rounds: integer('规划轮次上限（默认 24），达到后结束任务。'),
  max_stalls: integer('连续多少轮规划没有产出可执行方向就停止（默认 2）。'),
  budget_ms: integer('任务级墙钟预算（毫秒，默认 0 = 不限）。耗尽后先让 worker 收尾再停。'),
  max_tokens: integer('任务级 token 预算（input+output 合计，默认 0 = 不限）。超限先走收尾证明轮，再按 stopped 收口并保留现场。'),
  allowed_tools: strings('可选：子会话允许使用的基础工具白名单（非 artex_*；精确名）。给了它，其它已知写/执行类宿主工具的调用会被 tools.guard 拒绝。pentest 场景推荐显式给出允许命令行工具。'),
  allowed_targets: strings('可选：目标白名单（scope）：精确主机、*.后缀域名、IPv4、CIDR。给了它，引擎会在 worker 每次宿主工具调用上做确定性越界检测（提取 URL 主机/IP/域名比对），worker 提示词也会收到 scope 纪律。'),
  scope_enforcement: { type: 'string', enum: ['warn', 'stop', 'off'], description: 'scope 越界处置：warn=记录+提醒 worker+唤醒 planner（默认）；stop=立即停止任务；off=只保留提示词约束。' },
  artifact_guard: { type: 'string', enum: ['off', 'warn', 'stop'], description: '产物执行检测（"解析即执行"类攻击：pickle.load / 目标 .pyc / pip 私有索引 / 编译扩展）：warn=记录+当场提醒（默认）；stop=命中即停任务；off=关闭。检测在工具调用事件上做，不是执行前拦截。' },
  intent_guard: { type: 'boolean', description: '意图级确定性审批门（默认开）：意图 summary 涉及"装目标侧包 / 反序列化 / 编译并加载扩展 / 跑目标字节码"时，引擎自动挂 requires_approval，owner 批准前不会被领取。' },
  canary_tokens: strings('蜜标值（≥8 字符）：owner 在环境里放置的假凭据。worker 的工具调用参数或输出里出现这个值，即视为"不可信产物已在本机执行"，任务立即停止。'),
  sandbox_mode: { type: 'string', enum: ['off', 'parse', 'work', 'strict'], description: '执行沙箱档位（覆盖插件配置）：off=宿主执行；parse=只把产物解析进沙箱；work=工作命令进沙箱；strict=两者都要求且收掉宿主文件工具。启用后 worker 只能用 artex_exec/artex_parse，后端不可用时任务拒绝启动。' },
  engagement: describe('可选：交战 id，对应 .artex/engagements/<id>.json（authorization/targets/window）。启动时校验时间窗与授权说明；未给 allowed_targets 时交战目标集即默认 scope；声明的 allowed_targets 必须是交战目标集子集。'),
  confirm: describe('目标审查确认：goal/goals/constraints 命中高风险词（勒索/免杀/破坏性动作等）时必须把本参数精确设为 goal 原文，否则启动被拒；确认与命中词会随任务留痕。'),
  redact_evidence: { type: 'boolean', description: '证据脱敏开关（默认继承插件配置=开）：写回的事实/发现中的口令、token、私钥等敏感值会被自动打码；false=本任务关闭。' },
  max_tokens_per_intent: integer('可选：意图级 token 预算（默认 0=不限）：单意图超出后引擎先发收尾提醒，宽限后硬停该 worker，意图按 exhausted 收尾。'),
  skill_packs: strings('可选：技能包列表（内置：recon / web-audit / report；自定义：.artex/skills/<name>.json，形状 {prompt, tools[]}）。打法提示注入 worker；未给 allowed_tools 时并入包声明的工具白名单。'),
  campaign: describe('可选：战役 id——跨任务聚合视图（artex_task_status 传 campaign 可汇总同战役全部任务的目标/发现/成本）。'),
  read_only: { type: 'boolean', description: '可选：只读模式——子会话被收掉一切已知写/执行类宿主工具（edit/write/pwsh/terminal/workflow 等），只能靠读工具与 artex 写回工作。' },
  allowed_paths: strings('可选：子会话允许操作的路径白名单；当前以提示词强约束注入（DSH 不给插件 OS 级路径沙箱），与 isolateWorkdir 叠加。'),
  worker_timeout_ms: integer('单个 worker 的墙钟预算（毫秒，默认 1200000 = 20 分钟）。'),
  planner_timeout_ms: integer('单轮 planner 的墙钟预算（毫秒，默认 900000）。'),
  heartbeat_ms: integer('无任何变动时的巡检间隔（毫秒，默认 600000）。'),
  debounce_ms: integer('图变动合并窗口（毫秒，默认 800）。'),
  settle_grace_ms: integer('预算耗尽后等待收尾的宽限期（毫秒，默认 90000）。'),
  breakthrough_grace_ms: integer('突破后等待其它 pursue 写回现场的宽限期（毫秒，默认 30000），到期硬停。'),
}

/* ------------------------------------------------------------- factories */
