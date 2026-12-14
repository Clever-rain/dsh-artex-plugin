/**
 * 工具调用入口的拦截规则门（对齐原版 guard/intercept 的 PreToolUse）：
 * 挂在 ctx.tools.guard 上，在工具真正执行前判定 config.interceptRules。
 *   - action=warn    → 记录 violation（intercept/warn），放行；
 *   - action=stop    → 拒绝并停任务（flagGuardViolation enforcement=stop）；
 *   - action=approve → 拒绝并挂起 tool-approval 待 owner 裁决；批准后同一调用（tool+参数 hash）放行，
 *                      拒绝后继续拒绝；待审批期间重试返回"已挂起待审批"。
 * 只作用于 ARTEX 子会话（owner 会话不受限），artex_* 工具豁免（写回不是外联/执行动作）。
 */

import crypto from 'node:crypto'
import { scanInterceptRules } from './guard.js'
import { requestToolApproval, lastToolApproval } from './model.js'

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
  if (name.startsWith('artex_')) return undefined
  const role = typeof engine?.roleOf === 'function' ? engine.roleOf(String(agentId)) : undefined
  if (!role) return undefined
  const rt = engine?.tasks?.get?.(role.taskId)
  if (!rt || !rt.task || rt.finished) return undefined
  const rules = typeof engine?.interceptRules === 'function' ? engine.interceptRules() : []
  if (!Array.isArray(rules) || rules.length === 0) return undefined
  const { args, text } = callTextOf(execution)
  const hit = scanInterceptRules(text, name, rules)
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
