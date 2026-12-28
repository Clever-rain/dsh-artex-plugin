/**
 * 角色工具策略：单一事实来源。
 *
 * 之前 engine 里三份 *_DENY 常量硬编码了 31 处工具名，新增工具要改三处且容易漏。
 * 现在只维护"每个角色允许哪些 artex 工具"，deny 列表由注册到的工具名自动推导；
 * 控制类工具（run/start/stop/status/hint）只给所有者，不出现在角色白名单里。
 */

/** 全量工具名（与 tools.js 的注册必须一致，测试会校验）。 */
export const TOOL_NAMES = [
  'artex_run_task',
  'artex_start_task',
  'artex_task_status',
  'artex_stop_task',
  'artex_add_hint',
  'artex_resume_task',
  'artex_graph_overview',
  'artex_node_detail',
  'artex_trace',
  'artex_add_intent',
  'artex_promote_intent',
  'artex_set_brief',
  'artex_prove_goal',
  'artex_set_todos',
  'artex_plan',
  'artex_record_fact',
  'artex_report_finding',
  'artex_add_resource',
  'artex_exec',
  'artex_parse',
  'artex_set_analysis',
  'artex_record_conflict',
  'artex_retract_fact',
  'artex_retest_finding',
  'artex_coverage_report',
  'artex_request_approval',
  'artex_resolve_approval',
  'artex_add_assets',
  'artex_list_assets',
  'artex_add_task_scope',
  'artex_list_untested_assets',
  'artex_set_goals',
  'artex_set_constraints',
  'artex_steer_work',
  'artex_kill_work',
  'artex_traffic_search',
  'artex_traffic_get',
  'artex_list_findings',
  'artex_update_finding_report',
  'artex_expand_digest',
  'artex_export_report',
  'artex_resolve_tool_approval',
  'artex_goal_met',
  'artex_list_facts',
  'artex_get_worker_output',
  'artex_update_goal',
  'artex_delete_goal',
  'artex_get_finding_traffic',
  'artex_bind_finding_traffic',
  'artex_list_companies',
  'artex_add_company_scope',
]

/** 每个角色允许调用的 artex 工具（读工具可被多个角色共享）。 */
export const ROLE_ALLOW = {
  planner: [
    'artex_graph_overview', 'artex_node_detail', 'artex_trace',
    'artex_set_brief', 'artex_add_intent', 'artex_promote_intent',
    'artex_prove_goal', 'artex_set_todos', 'artex_plan',
    'artex_retract_fact', 'artex_coverage_report', 'artex_retest_finding',
    // 原版 planner 工具面：kill_work/steer_work、资产、任务范围、未测资产、流量检索。
    'artex_add_assets', 'artex_list_assets', 'artex_add_task_scope', 'artex_list_untested_assets',
    'artex_steer_work', 'artex_kill_work',
    'artex_traffic_search', 'artex_traffic_get', 'artex_list_findings', 'artex_expand_digest',
    // 原版 PlannerTools 含 add_finding / goal_met / update_goal，以及分页读、公司列表。
    'artex_report_finding', 'artex_goal_met', 'artex_update_goal', 'artex_list_facts', 'artex_get_worker_output',
    'artex_get_finding_traffic', 'artex_list_companies',
  ],
  worker: [
    'artex_graph_overview', 'artex_node_detail', 'artex_trace',
    'artex_record_fact', 'artex_report_finding', 'artex_add_resource',
    'artex_record_conflict', 'artex_coverage_report',
    'artex_request_approval',
    // 原版 worker 工具面：资产登记/列表、流量检索、发现列表/更新。
    'artex_add_assets', 'artex_list_assets', 'artex_list_untested_assets',
    'artex_traffic_search', 'artex_traffic_get', 'artex_list_findings', 'artex_update_finding_report',
    'artex_list_facts', 'artex_get_worker_output', 'artex_get_finding_traffic', 'artex_bind_finding_traffic', 'artex_list_companies',
    // 沙箱启用后，worker 的执行只走这两个工具（宿主执行工具被 tools.guard 拒绝）。
    'artex_exec', 'artex_parse',
  ],
  analyst: [
    'artex_graph_overview', 'artex_node_detail', 'artex_trace',
    'artex_set_analysis', 'artex_record_conflict', 'artex_coverage_report',
    'artex_list_assets', 'artex_list_untested_assets', 'artex_list_findings', 'artex_traffic_search', 'artex_traffic_get', 'artex_expand_digest',
    'artex_list_facts', 'artex_get_worker_output', 'artex_get_finding_traffic', 'artex_list_companies',
  ],
  // 独立验证者：只验证单条 finding，不参与规划（P1-8：防止角色膨胀）。
  verifier: [
    'artex_graph_overview', 'artex_node_detail', 'artex_trace',
    'artex_record_fact', 'artex_retest_finding', 'artex_coverage_report',
    'artex_add_assets', 'artex_list_assets', 'artex_traffic_search', 'artex_traffic_get',
    'artex_list_findings', 'artex_update_finding_report', 'artex_expand_digest',
    'artex_list_facts', 'artex_get_worker_output', 'artex_get_finding_traffic', 'artex_bind_finding_traffic', 'artex_list_companies',
    'artex_exec', 'artex_parse',
  ],
  // 原版 goals 子代理：把任务描述拆成可核验目标并登记测试范围。
  goals: ['artex_graph_overview', 'artex_node_detail', 'artex_set_goals', 'artex_add_task_scope', 'artex_add_assets', 'artex_list_assets'],
}

/** 该角色应被禁用的工具（只列 artex_*，内置工具不受影响）。 */
export function denyForRole(role, toolNames = TOOL_NAMES) {
  const allow = new Set(ROLE_ALLOW[role] || [])
  return toolNames.filter(name => !allow.has(name))
}

/**
 * 交互 / 会话控制类宿主工具：ARTEX 子会话（planner/worker/analyst/verifier）一律禁用。
 * 子会话不是"和用户对话的助手"——向用户提问会让本轮挂住，之后引擎按"没有可执行意图"判停滞
 * 并自行终止任务（这正是 dsh-artex-plugin 与 ARTEX 原版最明显的 autonomie 差距）；
 * 派生代理/给别的会话发消息/改日程同样绕过了编排。只读认知角色（planner/analyst）
 * 连宿主读写/执行工具也不给，真正对齐"规划者不动手"。
 */
export const ROLE_HOST_DENY = [
  'ask_user_question', 'present', 'send_message', 'interrupt_agent',
  'subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code', 'spawn_teammate',
  'team_task_create', 'team_task_update', 'team_task_get', 'team_task_list',
  'schedule_create', 'schedule_update', 'schedule_delete',
  'list_agents', 'wait_agent', 'job_kill',
]

/** 纯决策角色：除 ROLE_ALLOW 的 artex_* 工具外，只放行下面与 ARTEX 原版对齐的宿主工具。 */
export const COGNITIVE_ROLES = new Set(['planner', 'analyst', 'goals'])

/**
 * 原版 ARTEX 的 planner 工具面 = PlannerTools() + actool.DefaultTools()
 * （Read/Write/Edit/MultiEdit/LS/Glob/Grep/Bash，提示词允许开局做 ≤3 次只读探测）。
 * 这里给 DSH planner 同名同款的宿主读写/执行工具；交互类（ask_user_question 等）仍由
 * ROLE_HOST_DENY 拦截。analyst 只读，给 read/glob/grep。
 */
export const PLANNER_HOST_TOOLS = [
  'read', 'glob', 'grep', 'bash', 'pwsh',
  'terminal_open', 'terminal_send', 'terminal_close', 'terminal_read',
  'write', 'edit', 'apply_patch',
]
export const ANALYST_HOST_TOOLS = ['read', 'glob', 'grep']

/** 该角色可用的宿主工具白名单（仅对 COGNITIVE_ROLES 生效；worker/verifier 不受白名单约束）。 */
export function hostAllowForRole(role) {
  if (role === 'planner') return PLANNER_HOST_TOOLS
  if (role === 'analyst') return ANALYST_HOST_TOOLS
  return undefined
}

/**
 * 任务级沙箱策略落成工具的 deny 名（P0-4）。
 * 已知写/执行类宿主工具名：各 Harness profile 不完全一致，收掉不存在的名字是无害 no-op，
 * 主作用是产出确定性 deny 清单（供 tools.guard 在调用入口拒绝），而不是只写进提示词。
 * read_only、allowed_tools 任一开启即生效；allowed_tools 在白名单里优先级高于 read_only 收名单。
 */
export const HOST_WRITE_TOOL_NAMES = [
  'pwsh', 'bash', 'edit', 'write', 'read', // read 保留对但有命名歧义——从 deny 列表独立处理
  'terminal_open', 'terminal_send', 'terminal_close', 'terminal_signal',
  'workflow', 'ralph', 'subagent', 'subagent_fork', 'spawn_teammate',
  'plugin_manager', 'plugin_market', 'create_worktree', 'working_directory',
  'team_task_create', 'team_task_update', 'team_task_get', 'send_message', 'interrupt_agent',
  'schedule_create', 'schedule_update', 'schedule_delete', 'record_goal', 'create_goal', 'update_goal',
  'present', 'job_kill',
]

/** 计算任务策略 deny：read_only/allowed_tools 之外的写类宿主工具；artex_* 走角色白名单。 */
export function policyDenyForTask(policy = {}, role, toolNames = TOOL_NAMES) {
  const denied = new Set(denyForRole(role, toolNames))
  for (const name of ROLE_HOST_DENY) denied.add(name)
  const allow = new Set((policy.allowedTools || []).map(n => String(n).trim()).filter(Boolean))
  if (policy.readOnly === true) {
    for (const name of HOST_WRITE_TOOL_NAMES) {
      if (name === 'read') continue // 读 API 绝不能被收口
      if (!allow.has(name)) denied.add(name)
    }
  }
  if (allow.size > 0) {
    // 精确白名单：白名单之外的已知写/执行宿主工具一并收掉。
    for (const name of HOST_WRITE_TOOL_NAMES) {
      if (name === 'read') continue
      if (!allow.has(name)) denied.add(name)
    }
  }
  return [...denied]
}

/**
 * 沙箱模式要收掉的宿主执行工具。沙箱一旦启用，worker 只能通过 artex_exec /
 * artex_parse 动手；这几个名字覆盖 DSH 各 preset 的 shell 与派生子会话入口，
 * 收掉不存在的名字是无害 no-op。
 */
export const SANDBOX_EXEC_DENY = [
  'pwsh', 'bash', 'run_code',
  'terminal_open', 'terminal_send', 'terminal_close', 'terminal_signal',
  'workflow', 'ralph',
  'subagent', 'subagent_fork', 'subagent_codex', 'subagent_claude_code',
  'spawn_teammate', 'send_message', 'interrupt_agent',
  'plugin_manager', 'plugin_market', 'create_worktree', 'working_directory',
  'team_task_create', 'team_task_update', 'team_task_get',
  'schedule_create', 'schedule_update', 'schedule_delete',
  'create_goal', 'update_goal', 'record_goal',
  'dsh_browser_execute',
]

/** strict 模式额外收掉文件读写：让凭据与产物只能走沙箱，不在宿主暴露。 */
export const SANDBOX_FS_DENY = ['read', 'write', 'edit', 'read_image', 'apply_patch', 'str_replace_editor', 'glob', 'grep']

/**
 * 沙箱模式的 deny 清单。
 * - parse：只收执行工具（解析走 artex_parse）；
 * - work：同 parse（工作执行走 artex_exec，文件读写仍在宿主）；
 * - strict：连文件读写一起收，凭据读不到、产物只经 artex_parse。
 */
export function sandboxDenyForMode(mode) {
  if (mode === 'off' || mode === undefined) return []
  if (mode === 'strict') return [...SANDBOX_EXEC_DENY, ...SANDBOX_FS_DENY]
  return [...SANDBOX_EXEC_DENY]
}

/**
 * 子会话的工具边界（DSH 0.3.0-rc.5 起含 0.4.0-rc.1，subagent 启动不再接受 toolFilter）：
 * 角色收掉的 artex 工具与任务沙箱收掉的宿主工具，在调用入口拒绝。
 * @returns 拒绝原因；undefined 表示不是子会话或不在 deny 清单里。
 */
export function guardDenialForExecution(engine, execution) {
  const agentId = execution?.agent?.id
  const name = execution?.name
  if (agentId === undefined || typeof name !== 'string') return undefined
  const role = typeof engine?.roleOf === 'function' ? engine.roleOf(String(agentId)) : undefined
  if (!role) return undefined
  const rt = engine?.tasks?.get?.(role.taskId)
  if (!rt || !rt.task) return undefined
  // 纯决策角色：放行白名单里的 artex_* 工具 + 原版同款宿主工具（planner: 读/写/执行，用于少量只读探测；
  // analyst: 只读）。其余宿主工具（尤其 ask_user_question/present/subagent 等交互类）一律拒绝。
  if (COGNITIVE_ROLES.has(role.role)) {
    const artexAllowed = (ROLE_ALLOW[role.role] || []).includes(name)
    const hostAllowed = (hostAllowForRole(role.role) || []).includes(name)
    if (!artexAllowed && !hostAllowed) {
      return `工具 ${name} 在 ${role.role} 会话不可用：${role.role} 只允许白名单内的 artex_* 工具与原版同款的只读/基础宿主工具`
    }
  }
  if (ROLE_HOST_DENY.includes(name)) {
    return `工具 ${name} 在 ${role.role} 子会话不可用：子会话不得向用户提问、派生代理或控制其它会话`
  }
  let denied
  try {
    denied = engine.denyForTask(rt.task, role.role)
  } catch {
    return undefined
  }
  if (!Array.isArray(denied) || !denied.includes(name)) return undefined
  const mode = typeof engine.sandboxMode === 'function' ? engine.sandboxMode(rt.task) : 'off'
  return `工具 ${name} 在 ${role.role} 会话不可用：角色策略或沙箱模式（${mode}）已禁用`
}

/**
 * 一致性校验：TOOL_NAMES 与真实注册的工具名一致；角色白名单引用的工具都存在；
 * 每个工具要么属于某个角色，要么是 owner-only 控制工具。
 */
export function assertPolicyCoverage(toolNames) {
  const known = new Set(toolNames)
  if (TOOL_NAMES.length !== toolNames.length || TOOL_NAMES.some(n => !known.has(n))) {
    throw new Error(`policy.TOOL_NAMES 与注册工具不一致：policy=${TOOL_NAMES.length}, actual=${toolNames.length}`)
  }
  const assigned = new Set()
  for (const [role, list] of Object.entries(ROLE_ALLOW)) {
    for (const name of list) {
      if (!known.has(name)) throw new Error(`角色 ${role} 引用了不存在的工具 ${name}`)
      assigned.add(name)
    }
  }
  const ownerOnly = toolNames.filter(n => !assigned.has(n))
  const expectedOwnerOnly = ['artex_run_task', 'artex_start_task', 'artex_task_status', 'artex_stop_task', 'artex_add_hint', 'artex_resume_task', 'artex_resolve_approval', 'artex_set_constraints', 'artex_export_report', 'artex_resolve_tool_approval', 'artex_delete_goal', 'artex_add_company_scope']
  if (ownerOnly.length !== expectedOwnerOnly.length || expectedOwnerOnly.some(n => !ownerOnly.includes(n))) {
    throw new Error(`owner-only 工具集合变化：${ownerOnly.join(', ')}`)
  }
  return { assigned: assigned.size, ownerOnly }
}
