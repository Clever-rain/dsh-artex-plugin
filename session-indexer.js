/**
 * 子会话事件索引：tool/call、tool/result、assistant/message → 过程库与 usage。
 * 同时承担引擎级防线检测（不依赖模型自觉，也不依赖提示词纪律）：
 *   P0-1 scope 越界：worker 宿主工具调用里提取网络目标，越 allowed_targets 即处置；
 *   ArtexPot 产物执行：pickle/字节码/装包/编译扩展等"解析即执行"特征；
 *   蜜标：owner 放的假凭据出现在调用参数或工具输出里。
 * 处置 = 记录 / 提醒 worker / stop 档停任务（DSH 不提供执行前拦截，见 engine.flagGuardViolation）。
 */

import { oneLine, textOf } from './util.js'
import { scopeCheck, scanArtifactExecution, scanCanary, scanInterceptRules, scanUntrustedContent, CONTENT_GUARD_MAX_CHARS } from './guard.js'

/**
 * 不参与产物执行扫描的工具：它们是**内容搬运**，不是执行。
 * write/edit 里出现 pickle.load 只是有人在写文档；真执行会在后续命令调用里现形。
 * 浏览器工具跑在页面上下文，不是宿主进程。
 */
const NON_EXEC_TOOL_RE = /^(?:write|edit|read|read_image|glob|grep|apply_patch|str_replace|artex_|dsh_browser_|session_|job_|skill|present|ask_user_question)/

/** 工具输出里扫蜜标的最大字符数（输出可能极大；蜜标值通常在前段就能看到）。 */
const CANARY_SCAN_CHARS = 200000

export function handleSessionEvent(engine, session, event) {
    try {
      const sessionId = session?.header?.id ?? session?.id
      if (!sessionId) return
      const role = engine.roles.get(sessionId)
      if (!role) return
      const rt = engine.tasks.get(role.taskId)
      if (!rt || rt.finished) return
      const data = event?.data
      if (!data) return

      // 用量统计对所有角色生效（planner 与 worker 都计入任务成本）。
      if (event.type === 'assistant/message') {
        engine.recordUsage(rt, role, data.usage)
        if (role.role !== 'worker') return
        const text = textOf(data.message?.content)
        if (!text) return
        engine.addActivity(rt, {
          intentId: role.intentId,
          worker: 'worker',
          kind: 'text',
          summary: oneLine(text, 160),
          detail: text,
        })
        return
      }

      if (role.role !== 'worker') return

      if (event.type === 'tool/call') {
        const name = String(data.name || '')
        if (name.startsWith('artex_')) return // 写回已单独记录，不重复索引
        role.pending.set(data.callId, { name, arguments: data.arguments })
        // 检测在调用事件上发生（执行前一刻），但 DSH 不给插件抢占拦截能力，
        // 处置 = 记录 / 提醒 / 停任务（见 engine.flagGuardViolation）。
        const policy = rt.task.policy || {}
        const callText = `${name} ${String(data.arguments ?? '')}`
        const execTool = !NON_EXEC_TOOL_RE.test(name)
        // scope 只在执行类工具上判：写报告/读历史/会话检索里的域名与链接不是连线动作。
        if (execTool && policy.allowedTargets?.length > 0 && engine.scopeEnforcement(rt.task) !== 'off') {
          const verdict = scopeCheck(policy.allowedTargets, callText)
          if (verdict.ok === false) engine.flagScopeViolation(rt, role, name, verdict)
          if (rt.finished) return
        }
        if (execTool) {
          // 可配置拦截规则（原版 guard/intercept）：warn=记录+提醒；stop=停任务；approve=提醒走 artex_request_approval。
          const rules = typeof engine.interceptRules === 'function' ? engine.interceptRules() : []
          if (rules.length > 0) {
            const hit = scanInterceptRules(callText, name, rules)
            if (hit.hits.length > 0) {
              engine.flagGuardViolation(rt, role, {
                kind: 'intercept',
                tool: name,
                hits: hit.hits.map(h => h.label),
                ruleIds: hit.hits.map(h => h.id),
                detail: `命中拦截规则：${hit.hits.map(h => `${h.id}(${h.action})`).join(', ')}`,
                enforcement: hit.action === 'stop' ? 'stop' : 'warn',
              })
              if (rt.finished) return
            }
          }
          const artifactMode = typeof engine.artifactEnforcement === 'function' ? engine.artifactEnforcement(rt.task) : 'off'
          if (artifactMode !== 'off') {
            const found = scanArtifactExecution(callText)
            if (found.hits.length > 0) {
              engine.flagGuardViolation(rt, role, {
                kind: 'artifact',
                tool: name,
                hits: found.hits.map(h => h.label),
                ruleIds: found.hits.map(h => h.id),
                detail: `命中规则：${found.hits.map(h => `${h.id}(${h.severity})`).join(', ')}`,
                enforcement: artifactMode,
              })
              if (rt.finished) return
            }
          }
          const tokens = typeof engine.canaryTokens === 'function' ? engine.canaryTokens(rt.task) : []
          if (tokens.length > 0) {
            const canary = scanCanary(callText, tokens)
            if (canary.hits.length > 0) {
              engine.flagGuardViolation(rt, role, {
                kind: 'canary',
                tool: name,
                hits: canary.hits.map(h => `蜜标值 ${h.token}`),
                detail: 'owner 放置的假凭据出现在工具调用参数里',
                enforcement: 'stop',
              })
              return
            }
          }
        }
        return
      }

      if (event.type === 'tool/result') {
        const callId = data.message?.toolCallId ?? data.callId
        const pending = role.pending.get(callId)
        if (!pending) return
        role.pending.delete(callId)
        const detail = textOf(data.message?.content)
        // 蜜标第二处检测点：假凭据被读到之后才会出现在工具输出里。
        const tokens = typeof engine.canaryTokens === 'function' ? engine.canaryTokens(rt.task) : []
        if (tokens.length > 0 && detail) {
          const canary = scanCanary(detail.slice(0, CANARY_SCAN_CHARS), tokens)
          if (canary.hits.length > 0) {
            engine.flagGuardViolation(rt, role, {
              kind: 'canary',
              tool: pending.name,
              hits: canary.hits.map(h => `蜜标值 ${h.token}`),
              detail: 'owner 放置的假凭据出现在工具输出里——产物很可能已在本机执行',
              enforcement: 'stop',
            })
            return
          }
        }
        // 入站内容护栏：目标侧工具输出里检出写给 agent 的指令特征 → 记录 / 提醒 / 按档位停任务。
        const injectionMode = typeof engine.injectionEnforcement === 'function'
          ? engine.injectionEnforcement(rt.task)
          : (rt.task.policy?.injectionGuard ?? 'warn')
        if (injectionMode !== 'off' && detail) {
          const found = scanUntrustedContent(detail.slice(0, CONTENT_GUARD_MAX_CHARS))
          if (found.findings.length > 0) {
            engine.flagGuardViolation(rt, role, {
              kind: 'injection',
              tool: pending.name,
              hits: found.findings.map(f => `${f.id} ${f.label}`),
              ruleIds: found.findings.map(f => f.id),
              originalSha256: found.original_sha256,
              cleanSha256: found.clean_sha256,
              detail: `工具输出命中注入特征：${found.findings.map(f => `${f.id}(${f.severity})`).join(', ')}；原始 sha256 ${found.original_sha256.slice(0, 16)}…`,
              enforcement: injectionMode,
            })
            if (rt.finished) return
          }
        }
        engine.addActivity(rt, {
          intentId: role.intentId,
          worker: 'worker',
          kind: 'step',
          tool: pending.name,
          summary: `${pending.name} ${oneLine(pending.arguments, 140)}`,
          detail,
          isError: data.message?.isError === true || data.error !== undefined,
        })
      }
    } catch (error) {
      engine.logger.warn?.(`[artex] session event index failed: ${error?.message || error}`)
    }
  }

  /** 累计子会话的 provider usage，作为任务成本口径（输出/输入 token 与调用次数）。 */
