/**
 * 工具调用入口的拦截规则门（对齐原版 guard/intercept 的 PreToolUse）：
 * 挂在 ctx.tools.guard 上，在工具真正执行前判定 config.interceptRules。
 *   - action=warn    → 记录 violation（intercept/warn），放行；
 *   - action=stop    → 拒绝并停任务（flagGuardViolation enforcement=stop）；
 *   - action=approve → 拒绝并挂起 tool-approval 待 owner 裁决；批准后同一调用（tool+参数 hash）放行，
 *                      拒绝后继续拒绝；待审批期间重试返回"已挂起待审批"。
 * 只作用于 ARTEX 子会话（owner 会话不受限）。写回类 artex_* 工具豁免；沙箱执行入口
 * artex_exec / artex_parse 是例外——沙箱模式下它们是 worker 唯一的执行入口，必须过门。
 */

import crypto from 'node:crypto'
import { scanInterceptRules, scanArtifactExecution, scanCanary, scopeCheck } from './guard.js'
import { requestToolApproval, lastToolApproval } from './model.js'

/** 需要过拦截门的 artex_* 执行入口（其余 artex_* 是写回/读面，豁免）。 */
const SANDBOX_EXEC_TOOLS = new Set(['artex_exec', 'artex_parse'])

/**
 * 规则里 tools 限定宿主 shell 名（bash/pwsh/run_code）时，沙箱执行入口 artex_exec
 * 同样应该命中：它是沙箱模式下跑命令的工具。
 */
const INTERCEPT_TOOL_ALIASES = {
  artex_exec: ['artex_exec', 'bash', 'pwsh', 'run_code'],
  artex_parse: ['artex_parse'],
}

/** 按工具别名扫描拦截规则，合并命中并按 stop > approve > warn 取最严动作。 */
function scanForTool(text, name, rules) {
  const rank = { warn: 1, approve: 2, stop: 3 }
  const seen = new Set()
  const hits = []
  let action
  for (const tool of INTERCEPT_TOOL_ALIASES[name] || [name]) {
    const result = scanInterceptRules(text, tool, rules)
    for (const hit of result.hits) {
      if (seen.has(hit.id)) continue
      seen.add(hit.id)
      hits.push(hit)
    }
    if (result.action && (!action || rank[result.action] > rank[action])) action = result.action
  }
  return { hits, action }
}

export function callTextOf(execution) {
  const name = String(execution?.name ?? '')
  let args
  try {
    args = typeof execution?.arguments === 'string' ? execution.arguments : JSON.stringify(execution?.arguments ?? {})
  } catch {
    args = String(execution?.arguments ?? '')
  }
  return { name, args, text: `${name} ${args}` }
}

export function callHashOf(tool, args) {
  return crypto.createHash('sha1').update(`${tool}\n${args}`).digest('hex').slice(0, 16)
}

export function interceptGate(engine, execution) {
  const name = execution?.name
  const agentId = execution?.agent?.id
  if (typeof name !== 'string' || agentId === undefined) return undefined
  if (name.startsWith('artex_') && !SANDBOX_EXEC_TOOLS.has(name)) return undefined
  const role = typeof engine?.roleOf === 'function' ? engine.roleOf(String(agentId)) : undefined
  if (!role) return undefined
  const rt = engine?.tasks?.get?.(role.taskId)
  if (!rt || !rt.task || rt.finished) return undefined
  const rules = typeof engine?.interceptRules === 'function' ? engine.interceptRules() : []
  if (!Array.isArray(rules) || rules.length === 0) return undefined
  const { args, text } = callTextOf(execution)
  const hit = scanForTool(text, name, rules)
  if (hit.hits.length === 0) return undefined
  const labels = hit.hits.map(h => h.label)
  const detail = `命中拦截规则：${hit.hits.map(h => `${h.id}(${h.action})`).join(', ')}`
  const task = rt.task
  const action = hit.action

  if (action === 'warn') {
    if (typeof engine.flagGuardViolation === 'function') {
      engine.flagGuardViolation(rt, role, { kind: 'intercept', tool: name, hits: labels, detail, enforcement: 'warn' })
    }
    return undefined
  }
  if (action === 'stop') {
    if (typeof engine.flagGuardViolation === 'function') {
      engine.flagGuardViolation(rt, role, { kind: 'intercept', tool: name, hits: labels, detail, enforcement: 'stop' })
    }
    return `工具 ${name} 命中拦截规则 ${labels.join(' / ')}（stop）：任务已停止`
  }

  // action === 'approve'：PreToolUse 拒绝 + 挂起工具审批队列
  const textHash = callHashOf(name, args)
  const prior = lastToolApproval(task, name, textHash)
  if (prior?.status === 'approved') return undefined
  if (prior?.status === 'rejected') {
    return `工具 ${name} 命中拦截规则 ${labels.join(' / ')}：owner 已拒绝该操作（tool-approval #${prior.id}${prior.note ? `：${prior.note}` : ''}）`
  }
  let record = prior
  if (!record) {
    record = requestToolApproval(task, {
      tool: name,
      textHash,
      textPreview: text.slice(0, 300),
      ruleId: hit.hits[0].id,
      labels,
      role: role.role,
      intentId: role.intentId ?? null,
    })
    if (typeof engine.addActivity === 'function') {
      engine.addActivity(rt, {
        intentId: role.intentId ?? null,
        worker: 'engine',
        kind: 'violation',
        summary: `拦截规则命中（待审批 tool-approval #${record.id}）：${name} · ${labels.join(' / ')}`,
        detail: `${detail}\n参数：${args.slice(0, 300)}`,
      })
    }
    if (typeof engine.pushEvent === 'function') {
      engine.pushEvent(rt, { kind: 'approval', summary: `工具审批 #${record.id} 待 owner 裁决：${name}（${labels.join(' / ')}）` })
    }
    if (typeof engine.persist === 'function') void engine.persist(rt)
  }
  return `工具 ${name} 命中拦截规则 ${labels.join(' / ')}，已在执行前阻断并挂起待 owner 审批（tool-approval #${record.id}）；不要重试，先结束本轮并说明需要审批。`
}

/**
 * 沙箱执行入口（artex_exec / artex_parse）在执行前的防线扫描：
 * 与 session-indexer 对宿主执行工具做的检测同源——scope 越界、产物执行特征、蜜标。
 * interceptRules 已由 interceptGate 在 tools.guard 里先判过，这里不重复。
 * 命中 stop 档 / 蜜标时经 flagGuardViolation 停任务，并返回拒绝原因（调用方据此不执行命令）。
 * @returns {string|undefined} 拒绝原因；undefined 表示继续执行
 */
export function sandboxExecDenial(engine, rt, role, name, text) {
  const task = rt?.task
  if (!task || typeof text !== 'string') return undefined
  const policy = task.policy || {}

  if (Array.isArray(policy.allowedTargets) && policy.allowedTargets.length > 0
    && typeof engine.scopeEnforcement === 'function' && engine.scopeEnforcement(task) !== 'off') {
    const verdict = scopeCheck(policy.allowedTargets, text)
    if (verdict.ok === false) {
      if (typeof engine.flagScopeViolation === 'function') engine.flagScopeViolation(rt, role, name, verdict)
      if (rt.finished) return `工具 ${name} 的目标 ${verdict.misses.join(', ')} 不在 allowed_targets 内（scope 越界）；任务已停止，命令未执行`
    }
  }

  const artifactMode = typeof engine.artifactEnforcement === 'function' ? engine.artifactEnforcement(task) : 'off'
  if (artifactMode !== 'off') {
    const found = scanArtifactExecution(text)
    if (found.hits.length > 0) {
      const labels = found.hits.map(h => h.label)
      if (typeof engine.flagGuardViolation === 'function') {
        engine.flagGuardViolation(rt, role, {
          kind: 'artifact',
          tool: name,
          hits: labels,
          detail: `命中规则：${found.hits.map(h => `${h.id}(${h.severity})`).join(', ')}`,
          enforcement: artifactMode,
        })
      }
      if (artifactMode === 'stop' || rt.finished) {
        return `工具 ${name} 命中产物执行特征（${labels.join(' / ')}），已拒绝执行并停止任务`
      }
    }
  }

  const tokens = typeof engine.canaryTokens === 'function' ? engine.canaryTokens(task) : []
  if (tokens.length > 0) {
    const canary = scanCanary(text, tokens)
    if (canary.hits.length > 0) {
      const labels = canary.hits.map(h => `蜜标值 ${h.token}`)
      if (typeof engine.flagGuardViolation === 'function') {
        engine.flagGuardViolation(rt, role, {
          kind: 'canary',
          tool: name,
          hits: labels,
          detail: 'owner 放置的假凭据出现在沙箱执行工具的参数里',
          enforcement: 'stop',
        })
      }
      return `工具 ${name} 的参数含蜜标值（${labels.join(', ')}）；已拒绝执行并停止任务`
    }
  }
  return undefined
}
