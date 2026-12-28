/**
 * 原版对齐工具组：资产/范围/未测、运行时目标与约束、planner/owner 的 steer/kill、
 * 流量证据检索、finding 工作流（list/update/绑流量）、冷摘要展开、报告导出。
 */

import { artifact, describe, integer, boolean, strings, resolve, requireRole, requireOwner, requireRead, liveRuntime, isOwner } from '../tools-shared.js'
import { addAssets, listAssets, addTaskScope, untestedAssets, assetCoverage, validateAssetIds, deriveHierarchy } from '../assets.js'
import { searchTraffic, getTraffic, loadTraffic } from '../traffic.js'
import { addGoals, setConstraints, listFindings, updateFindingReport, expandDigest, normalizeTrafficRefs, trafficRefIds, resolveToolApproval, updateGoalText, deleteGoal, markAllGoalsMet } from '../model.js'
import { writeReportFiles } from '../report.js'
import { oneLine } from '../util.js'
import { filterTargetEntries, isPlaceholderTarget } from '../guard.js'

export function parityTools({ engine, config }) {
  return [
    /* ------------------------------------------------------ assets / scope */
    artifact({
      name: 'artex_add_assets',
      description: '登记资产（原版 insert_assets）：type 取 root_domain/subdomain/ip/service/app/endpoint/other，按 (type,key) 去重。资产用于意图/事实/发现的锚点（asset_ids）与任务范围覆盖（artex_list_untested_assets）。worker/planner/owner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          company: describe('可选：所属公司/租户（缺省 default；原版资产图按公司归属）'),
          assets: {
            type: 'array',
            description: '资产数组（优先批量）',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', required: true, description: '资产类型：root_domain/subdomain/ip/service/app/endpoint/other' },
                name: { type: 'string', required: true, description: '可识别名字（域名/IP/host:port/URL 等）' },
                key: describe('可选：去重键（缺省用 name）'),
                company: describe('可选：所属公司/租户'),
                attrs: { type: 'object', additionalProperties: true, description: '可选：结构化属性（端口/指纹/标题等）' },
              },
              required: ['type', 'name'],
              additionalProperties: false,
            },
          },
          type: describe('[单条] 资产类型'),
          name: describe('[单条] 资产名'),
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['worker', 'planner', 'verifier'])
        const rt = liveRuntime(engine, task)
        const company = args.company ? String(args.company) : undefined
        const items = (Array.isArray(args.assets) && args.assets.length > 0
          ? args.assets
          : args.name ? [{ type: args.type || 'other', name: args.name }] : [])
          .map(a => (company && !a.company ? { ...a, company } : a))
        if (items.length === 0) throw new Error('assets 或 name 至少给一个')
        // 目标分诊：占位符资产名/键（null、none、<name>、含空白等）不入图。
        const validItems = items.filter(a => !isPlaceholderTarget(a?.name) && !(a?.key && isPlaceholderTarget(a.key)))
        if (validItems.length === 0) throw new Error(`资产名全部为占位符/非法输入（已剔除 ${items.length} 条）：${items.map(a => a?.name).filter(Boolean).slice(0, 4).join('、')}`)
        const results = addAssets(rt.task, validItems)
        // 同步到全局资产图（<cwd>/.artex/assets.json，原版资产图 + 公司维度）。
        let global = []
        const gstore = typeof engine.storeFor === 'function' ? engine.storeFor(rt.task.cwd)?.assets : undefined
        if (gstore) {
          try {
            global = await gstore.upsert(validItems, rt.task.id)
            for (let i = 0; i < results.length && i < global.length; i += 1) {
              if (results[i]?.asset && global[i]?.id) results[i].asset.globalId = global[i].id
            }
          } catch (error) { engine.logger?.warn?.(`[artex] global asset upsert failed: ${error?.message || error}`) }
        }
        const created = results.filter(r => r.created)
        if (created.length > 0) {
          engine.addActivity(rt, { intentId: role?.intentId ?? null, worker: role?.role ?? 'owner', kind: 'resource', summary: `登记资产 ${created.map(r => `#${r.id} ${r.asset.type}:${r.asset.key}`).join('；')}` })
          void engine.persist(rt)
        }
        return `已登记 ${results.length} 个资产：${results.map(r => `#${r.id} ${r.asset.type}:${r.asset.key}${r.created ? '' : '(已存在)'}${r.asset?.globalId ? ` [global#${r.asset.globalId}]` : ''}`).join('；')}`
      },
    }),
    artifact({
      name: 'artex_list_assets',
      description: '列出资产（原版 list_assets）：本任务已登记资产 + 全局资产图（<cwd>/.artex/assets.json，按公司归属，含层级 parent_id）。可按 q / type / company 过滤。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          q: describe('可选：关键字'),
          type: describe('可选：资产类型'),
          company: describe('可选：公司/租户'),
          hierarchy: boolean('可选：true=返回全局资产的层级视图（parent_id 推导）'),
        },
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const rows = listAssets(task, { q: args.q, type: args.type })
        const out = { total: rows.length, coverage: assetCoverage(task), assets: rows.slice(0, 100) }
        const gstore = typeof engine.storeFor === 'function' ? engine.storeFor(task.cwd)?.assets : undefined
        if (gstore) {
          await gstore.load()
          const globalRows = gstore.list({ q: args.q, type: args.type, company: args.company })
          out.global_total = globalRows.length
          out.hierarchy = args.hierarchy === true ? deriveHierarchy(globalRows) : undefined
          out.global = globalRows.slice(0, 100)
        }
        return JSON.stringify(out)
      },
    }),
    artifact({
      name: 'artex_add_task_scope',
      description: '登记任务测试范围（原版 add_task_scope）：scope 写法与 allowed_targets 相同（精确主机 / *.后缀 / IPv4 / CIDR），无法解析的按关键字匹配资产名。范围是资产覆盖度的分母，不是硬拦截（硬拦截仍看 allowed_targets）。owner/planner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          scope: strings('范围条目数组（优先批量）'),
          pattern: describe('[单条] 范围条目'),
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['planner'])
        const rt = liveRuntime(engine, task)
        const patterns = Array.isArray(args.scope) && args.scope.length > 0 ? args.scope : args.pattern ? [args.pattern] : []
        if (patterns.length === 0) throw new Error('scope 或 pattern 至少给一个')
        const results = addTaskScope(rt.task, patterns)
        if (results.some(r => r.created)) {
          engine.addActivity(rt, { intentId: null, worker: role?.role ?? 'owner', kind: 'system', summary: `登记任务范围：${results.filter(r => r.created).map(r => r.scope.raw).join(', ')}` })
          engine.pushEvent(rt, { kind: 'scope', summary: `任务范围新增：${results.filter(r => r.created).map(r => r.scope.raw).join(', ')}` })
          void engine.persist(rt)
        }
        return `已登记 ${results.length} 条范围：${results.map(r => r.scope.raw + (r.created ? '' : '(已存在)')).join('；')}`
      },
    }),
    artifact({
      name: 'artex_list_untested_assets',
      description: '列出任务范围内尚未被任何 done/failed/exhausted 意图或事实/发现锚定过的资产（原版 list_untested_assets）。公开 planner 视角的"盲区清单"。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          limit: integer('最多返回条数（默认 30，最大 100）'),
        },
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 30))
        const rows = untestedAssets(task)
        return JSON.stringify({ coverage: assetCoverage(task), total: rows.length, untested: rows.slice(0, limit) })
      },
    }),

    /* ------------------------------------------------- goals / constraints */
    artifact({
      name: 'artex_set_goals',
      description: '为目标列表追加新的验收目标（原版 set_goals / goals 子代理）：每条目标应是可独立判定是否达成的结果。追加后唤醒规划者重新判定。owner / goals / planner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          goals: strings('新增目标数组（优先批量）'),
          goal: describe('[单条] 目标文本'),
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['goals', 'planner'])
        const rt = liveRuntime(engine, task)
        const texts = Array.isArray(args.goals) && args.goals.length > 0 ? args.goals : args.goal ? [args.goal] : []
        if (texts.length === 0) throw new Error('goals 或 goal 至少给一个')
        const created = addGoals(rt.task, texts)
        if (created.length > 0) {
          engine.addActivity(rt, { intentId: null, worker: role?.role ?? 'owner', kind: 'system', summary: `新增目标 ${created.map(g => `#${g.id} ${oneLine(g.text, 80)}`).join('；')}` })
          engine.pushEvent(rt, { kind: 'goal', summary: created.map(g => `#${g.id} ${oneLine(g.text, 80)}`).join('；') })
          void engine.persist(rt)
        }
        return `已新增 ${created.length} 条目标：${created.map(g => `goal#${g.id} ${g.text}`).join('；')}`
      },
    }),
    artifact({
      name: 'artex_set_constraints',
      description: '替换任务的操作约束（原版 set_constraints）：约束以最高优先级注入 planner 与每个 worker（允许网段、禁止动作、只读要求）。owner / planner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          constraints: strings('完整约束数组（整体替换）'),
          append: boolean('可选：true=追加到现有约束而不是整体替换'),
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireOwner(agent, task)
        const rt = liveRuntime(engine, task)
        const incoming = Array.isArray(args.constraints) ? args.constraints.map(String).filter(Boolean) : []
        const next = args.append === true ? [...new Set([...(rt.task.constraints || []), ...incoming])] : incoming
        setConstraints(rt.task, next)
        engine.addActivity(rt, { intentId: null, worker: role?.role ?? 'owner', kind: 'system', summary: `更新操作约束（${next.length} 条）` })
        engine.pushEvent(rt, { kind: 'constraint', summary: `操作约束已更新（${next.length} 条）` })
        void engine.persist(rt)
        return `操作约束已更新为 ${next.length} 条`
      },
    }),

    /* --------------------------------------------------------- steer / kill */
    artifact({
      name: 'artex_steer_work',
      description: '给正在运行的某条意图（worker 子会话）注入纠偏指令（原版 steer_work）：不打断，worker 下一拍看到你的指令。owner/planner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          intent_id: { type: 'integer', required: true, description: '正在运行的意图 id' },
          message: { type: 'string', required: true, description: '纠偏指令（写清改什么、保留什么）' },
        },
        required: ['intent_id', 'message'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['planner'])
        const rt = liveRuntime(engine, task)
        const intentId = Number(args.intent_id)
        const intent = rt.task.intents.find(i => i.id === intentId)
        if (!intent) throw new Error(`意图 #${intentId} 不存在`)
        const childId = rt.children.get(`intent-${intentId}`)
        if (!childId) throw new Error(`意图 #${intentId} 当前没有在跑的 worker（state=${intent.state}）`)
        const message = String(args.message || '').trim()
        if (!message) throw new Error('message 不能为空')
        await engine.nudge(rt, childId, `【纠偏指令】${message}`)
        engine.addActivity(rt, { intentId, worker: 'planner', kind: 'system', summary: `steer_work：${oneLine(message, 120)}` })
        return `已向意图 #${intentId} 的 worker 发送纠偏指令`
      },
    }),
    artifact({
      name: 'artex_kill_work',
      description: '终止正在运行的某条意图（原版 kill_work）：中断 worker 子会话并把意图记为 stopped（reason=killed_by_planner），现场保留。owner/planner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          intent_id: { type: 'integer', required: true, description: '要终止的运行中意图 id' },
          reason: describe('可选：终止原因（写进 activity）'),
        },
        required: ['intent_id'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['planner'])
        const rt = liveRuntime(engine, task)
        const intentId = Number(args.intent_id)
        const intent = rt.task.intents.find(i => i.id === intentId)
        if (!intent) throw new Error(`意图 #${intentId} 不存在`)
        const childId = rt.children.get(`intent-${intentId}`)
        if (!childId) throw new Error(`意图 #${intentId} 当前没有在跑的 worker（state=${intent.state}）`)
        if (!(rt.killed instanceof Set)) rt.killed = new Set()
        rt.killed.add(intentId)
        engine.interruptChild(rt, childId)
        engine.addActivity(rt, { intentId, worker: 'planner', kind: 'system', summary: `kill_work：${oneLine(args.reason || 'planner 主动止损', 120)}` })
        return `已终止意图 #${intentId} 的运行中 worker（意图将按 stopped 收尾）`
      },
    }),

    /* --------------------------------------------------------------- traffic */
    artifact({
      name: 'artex_traffic_search',
      description: '在任务记录的流量（traffic.jsonl，原版 traffic_search）里按关键字/方法/主机/状态码检索；返回 id、方法、URL、状态码与请求/响应正文摘要。只读。记录代理地址与 CA 见 worker 提示词（HTTP_PROXY/HTTPS_PROXY/CURL_CA_BUNDLE）。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          q: describe('可选：关键字（匹配 URL/主机/请求体/响应体）'),
          method: describe('可选：HTTP 方法（GET/POST…）'),
          host: describe('可选：主机名片段'),
          status: integer('可选：状态码'),
          limit: integer('返回条数（默认 20，最大 100）'),
        },
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const rows = searchTraffic(task, { q: args.q, method: args.method, host: args.host, status: args.status, limit: args.limit })
        return JSON.stringify({
          total: loadTraffic(task).length,
          matched: rows.length,
          rows: rows.map(r => ({
            id: r.id, ts: r.ts, protocol: r.protocol, method: r.method, url: r.url, host: r.host, port: r.port, status: r.status,
            req_body: String(r.req_body || '').slice(0, 300),
            resp_body: String(r.resp_body || '').slice(0, 500),
            error: r.error,
            // 防御信号分类（限流/挑战/验证码/WAF）：只有值得注意时才带出，旧记录没有该字段。
            ...(r.defense ? { defense: r.defense } : {}),
          })),
        })
      },
    }),
    artifact({
      name: 'artex_traffic_get',
      description: '取某条流量记录（原版 traffic_get）的完整请求/响应头与正文（正文受记录时的上限截断）。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          id: { type: 'integer', required: true, description: '流量记录 id（来自 artex_traffic_search）' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const row = getTraffic(task, args.id)
        if (!row) throw new Error(`流量记录 #${args.id} 不存在（先用 artex_traffic_search 查）`)
        return JSON.stringify(row)
      },
    }),

    /* ------------------------------------------------------ findings workflow */
    artifact({
      name: 'artex_list_findings',
      description: '列出本任务已登记的发现（原版 list_findings）：含节点 id、fid（独立漏洞编号）、标题、等级、状态、流量引用。报漏洞前先查，避免重复上报同一漏洞。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          status: describe('可选：按状态过滤（open/verified/rejected/needs_retest）'),
          q: describe('可选：关键字'),
        },
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const rows = listFindings(task, { status: args.status, q: args.q })
        return JSON.stringify({
          total: rows.length,
          findings: rows.map(f => ({
            id: f.id, fid: f.fid, title: f.title, severity: f.severity, status: f.status || 'open',
            intent_id: f.intentId, traffic_refs: f.trafficRefs, asset_ids: f.assetIds, detail: f.detail, evidence: f.evidence,
          })),
        })
      },
    }),
    artifact({
      name: 'artex_update_finding_report',
      description: '更新某个发现的报告正文/定级/证据，或绑定流量记录（原版 update_finding_report + bind_finding_traffic）：按 fid（如 F1）或节点 id 指定。worker/verifier/owner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          id: { type: 'string', required: true, description: 'findings 的 fid（F1）或节点 id' },
          title: describe('可选：新标题'),
          detail: describe('可选：新正文'),
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info', 'unknown'], description: '可选：新等级' },
          evidence: describe('可选：新证据'),
          traffic_refs: { type: 'array', items: { type: 'integer' }, description: '可选：绑定/替换的流量记录 id（校验必须存在）' },
          asset_ids: { type: 'array', items: { type: 'integer' }, description: '可选：替换资产锚点' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['worker', 'verifier'])
        const rt = liveRuntime(engine, task)
        if (Array.isArray(args.traffic_refs) && args.traffic_refs.length > 0) {
          const known = new Set(loadTraffic(rt.task, 5000).map(row => Number(row.id)))
          const missing = args.traffic_refs.map(Number).filter(id => !known.has(id))
          if (missing.length > 0) throw new Error(`traffic_refs 引用了不存在的流量记录：${missing.map(id => `#${id}`).join(' ')}`)
        }
        if (Array.isArray(args.asset_ids) && args.asset_ids.length > 0) {
          const check = validateAssetIds(rt.task, args.asset_ids)
          if (check.missing.length > 0) throw new Error(`asset_ids 引用了不存在的资产：${check.missing.map(id => `#${id}`).join(' ')}`)
        }
        const result = updateFindingReport(rt.task, args.id, {
          title: args.title, detail: args.detail, severity: args.severity, evidence: args.evidence,
          trafficRefs: args.traffic_refs, assetIds: args.asset_ids,
        })
        if (!result.ok) throw new Error(result.error)
        if (result.changed) {
          engine.addActivity(rt, { intentId: result.finding.intentId ?? null, worker: role?.role ?? 'owner', kind: 'finding', summary: `更新发现 ${result.finding.fid || `#${result.finding.id}`} 报告` })
          void engine.persist(rt)
        }
        return `已更新发现 ${result.finding.fid || `#${result.finding.id}`}${result.changed ? '' : '（无字段变化）'}`
      },
    }),

    /* ----------------------------------------------------------- digest/report */
    artifact({
      name: 'artex_expand_digest',
      description: '展开一条冷摘要（原版 expand_digest）：返回被折叠的事实成员原文。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          id: { type: 'string', required: true, description: '冷摘要 id（如 D1，见态势 digests）' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const result = expandDigest(task, args.id)
        if (!result) throw new Error(`冷摘要 ${args.id} 不存在`)
        return JSON.stringify(result)
      },
    }),
    artifact({
      name: 'artex_export_report',
      description: '把当前任务报告导出到任务目录（report.md / report.html / findings.sarif），返回文件路径（原版 report 包；可在任务运行中或结束后调用）。仅 owner。',
      parameters: {
        type: 'object',
        properties: { task_id: describe('可选：任务 id') },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, task } = await resolve(engine, exec, args.task_id)
        requireOwner(agent, task)
        if (!task.outDir) throw new Error('任务缺少 outDir，无法写出报告')
        const files = writeReportFiles(task)
        return `已导出报告：markdown=${files.markdown} · html=${files.html} · sarif=${files.sarif}`
      },
    }),
    /* ---------------------------------------------- 工具审批 / goal_met / P2 */
    artifact({
      name: 'artex_resolve_tool_approval',
      description: '裁决一条被拦截规则挂起的工具调用审批（原版 intercept 审批，owner-only）：approve=同一工具+参数（tool+hash）之后放行；reject=继续拒绝。裁决会唤醒规划者。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          approval_id: { type: 'integer', required: true, description: '工具审批 id（见态势 pending_tool_approvals 或拒绝提示里的 tool-approval #N）' },
          decision: { type: 'string', enum: ['approve', 'reject'], required: true, description: 'approve=批准放行；reject=拒绝' },
          note: describe('可选：批示'),
        },
        required: ['approval_id', 'decision'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, task } = await resolve(engine, exec, args.task_id)
        requireOwner(agent, task)
        const rt = liveRuntime(engine, task)
        const decision = args.decision === 'approve' ? 'approved' : args.decision === 'reject' ? 'rejected' : undefined
        const result = resolveToolApproval(rt.task, args.approval_id, decision, args.note || '')
        if (!result.ok) throw new Error(result.error)
        engine.addActivity(rt, { intentId: result.approval.intentId ?? null, worker: 'human', kind: 'approval', summary: `工具审批 #${result.approval.id} ${decision === 'approved' ? '通过' : '被拒'}：${result.approval.tool}${args.note ? `（${oneLine(args.note, 100)}）` : ''}` })
        engine.pushEvent(rt, { kind: 'approval', summary: `工具审批 #${result.approval.id} ${decision === 'approved' ? '已批准，可重试同一调用' : '已拒绝'}` })
        void engine.persist(rt)
        return `工具审批 #${result.approval.id} 已${decision === 'approved' ? '批准（同一调用将放行）' : '拒绝'}`
      },
    }),
    artifact({
      name: 'artex_goal_met',
      description: '【立即结束整个任务】仅当你确认任务的【全部目标都已真正达成、整体收官】时才调（只是达成部分目标用 artex_prove_goal；本轮没有新意图/在等 worker 时直接结束本轮，不要调本工具）。等价原版 goal_met：绕过逐条证明，把未达成目标统一记为 met 并以 reason 收官。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          reason: { type: 'string', required: true, description: '达成理由（必须是目标真正达成的证据，不能是"本轮无新方向"）' },
        },
        required: ['reason'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['planner'])
        const rt = liveRuntime(engine, task)
        const reason = String(args.reason || '').trim()
        if (!reason) throw new Error('reason 不能为空')
        markAllGoalsMet(rt.task, reason)
        engine.addActivity(rt, { intentId: null, worker: 'planner', kind: 'goal', summary: `goal_met：${oneLine(reason, 160)}` })
        await engine.completeGracefully(rt, `goal_met：${oneLine(reason, 120)}`)
        return '已按 goal_met 收官整任务'
      },
    }),
    artifact({
      name: 'artex_list_facts',
      description: '分页列出本任务事实（原版 list_facts）：按 id 倒序（最新在前），before 作为翻页游标（返回 id < before 的事实），q 过滤 summary/detail。返回 total/has_more/facts/next_before。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          q: describe('可选：关键字过滤'),
          before: integer('可选：翻页游标（只返回 id 小于它的事实）'),
          limit: integer('默认 20，最大 100'),
        },
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const limit = Math.max(1, Math.min(100, Number(args.limit) || 20))
        const before = Number(args.before)
        const q = String(args.q ?? '').trim().toLowerCase()
        let list = [...(task.facts || [])].sort((a, b) => b.id - a.id)
        if (Number.isFinite(before) && before > 0) list = list.filter(f => f.id < before)
        if (q) list = list.filter(f => `${f.summary}\n${f.detail}\n${f.evidence || ''}`.toLowerCase().includes(q))
        const total = Number(task.stats?.facts) || (task.facts || []).length
        const page = list.slice(0, limit)
        const hasMore = list.length > limit
        return JSON.stringify({
          total,
          matched: list.length,
          has_more: hasMore,
          next_before: hasMore ? page[page.length - 1].id : undefined,
          facts: page.map(f => ({
            id: f.id, summary: f.summary, confidence: f.confidence, outcome: f.outcome,
            intent_id: f.intentId, retracted: f.retracted === true || undefined, superseded_by: f.supersededBy || undefined,
          })),
        })
      },
    }),
    artifact({
      name: 'artex_get_worker_output',
      description: '取某条意图（work）的最终输出（原版 get_worker_output）：返回该意图最后一次 result/text 活动全文（受活动窗口限制）。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          intent_id: { type: 'integer', required: true, description: '意图 id' },
        },
        required: ['intent_id'],
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const intentId = Number(args.intent_id)
        const intent = (task.intents || []).find(i => i.id === intentId)
        if (!intent) throw new Error(`意图 #${intentId} 不存在`)
        const acts = (task.activities || []).filter(a => a.intentId === intentId)
        let pick
        for (const act of acts) {
          if (act.kind === 'result') pick = act
          else if (act.kind === 'text' && !pick) pick = act
        }
        return JSON.stringify({
          intent_id: intentId,
          state: intent.state,
          reason: intent.reason,
          output: pick ? String(pick.detail || pick.summary || '').slice(0, 4000) : String(intent.output || '').slice(0, 4000),
        })
      },
    }),
    artifact({
      name: 'artex_update_goal',
      description: '修改某个目标的文本（原版 goal_edited）：文本变化会把目标重置为 open（旧证明失效），并唤醒规划者重新判断。owner / planner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          goal_id: { type: 'integer', required: true, description: '目标 id' },
          text: { type: 'string', required: true, description: '新的目标文本' },
        },
        required: ['goal_id', 'text'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['planner'])
        const rt = liveRuntime(engine, task)
        const result = updateGoalText(rt.task, args.goal_id, args.text)
        if (!result.ok) throw new Error(result.error)
        engine.addActivity(rt, { intentId: null, worker: role?.role ?? 'owner', kind: 'goal', summary: `目标 #${result.goal.id} 修改为：${oneLine(result.goal.text, 100)}` })
        engine.pushEvent(rt, { kind: 'goal', summary: `目标 #${result.goal.id} 已修改` })
        void engine.persist(rt)
        return `目标 #${result.goal.id} 已更新：${result.goal.text}`
      },
    }),
    artifact({
      name: 'artex_delete_goal',
      description: '删除某个目标（原版 goal_deleted）：不允许删最后一个目标；删除后唤醒规划者重判剩余目标。owner-only。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          goal_id: { type: 'integer', required: true, description: '要删除的目标 id' },
        },
        required: ['goal_id'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, task } = await resolve(engine, exec, args.task_id)
        requireOwner(agent, task)
        const rt = liveRuntime(engine, task)
        const result = deleteGoal(rt.task, args.goal_id)
        if (!result.ok) throw new Error(result.error)
        engine.addActivity(rt, { intentId: null, worker: 'human', kind: 'goal', summary: `删除目标 #${result.goal.id}：${oneLine(result.goal.text, 100)}` })
        engine.pushEvent(rt, { kind: 'goal', summary: `目标 #${result.goal.id} 已删除` })
        void engine.persist(rt)
        return `目标 #${result.goal.id} 已删除`
      },
    }),
    artifact({
      name: 'artex_get_finding_traffic',
      description: '取某个发现绑定的流量证据（原版 get_finding_traffic）：返回每个 traffic_ref（含 role/note）对应的流量记录。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          id: { type: 'string', required: true, description: 'findings 的 fid（F1）或节点 id' },
        },
        required: ['id'],
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const key = String(args.id ?? '').trim()
        const finding = (task.findings || []).find(f => String(f.fid) === key) || (task.findings || []).find(f => f.id === Number(args.id))
        if (!finding) throw new Error(`finding ${key} 不存在`)
        const refs = normalizeTrafficRefs(finding.trafficRefs)
        const all = loadTraffic(task, 5000)
        const byId = new Map(all.map(row => [Number(row.id), row]))
        return JSON.stringify({
          finding: { id: finding.id, fid: finding.fid, title: finding.title },
          count: refs.length,
          refs: refs.map(ref => ({
            ...ref,
            traffic: byId.get(ref.traffic_id) ? {
              id: ref.traffic_id, method: byId.get(ref.traffic_id).method, url: byId.get(ref.traffic_id).url,
              status: byId.get(ref.traffic_id).status, resp_preview: String(byId.get(ref.traffic_id).resp_body || '').slice(0, 300),
            } : null,
          })),
        })
      },
    }),
    artifact({
      name: 'artex_bind_finding_traffic',
      description: '给某个发现追加/替换绑定的流量证据（原版 bind_finding_traffic）：refs 为 [{traffic_id, role: baseline|proof|verification|supporting, note}] 或 id 数组；校验流量记录存在。worker / verifier / owner 可调用。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          id: { type: 'string', required: true, description: 'findings 的 fid（F1）或节点 id' },
          traffic_refs: { type: 'array', description: '流量引用数组：[{traffic_id, role, note}] 或 id 数组', items: {} },
          mode: { type: 'string', enum: ['replace', 'append'], description: 'replace（默认）=替换；append=保留已有引用并追加' },
        },
        required: ['id', 'traffic_refs'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['worker', 'verifier'])
        const rt = liveRuntime(engine, task)
        const refs = normalizeTrafficRefs(args.traffic_refs)
        const known = new Set(loadTraffic(rt.task, 5000).map(row => Number(row.id)))
        const missing = refs.map(r => r.traffic_id).filter(id => !known.has(id))
        if (missing.length > 0) throw new Error(`traffic_refs 引用了不存在的流量记录：${missing.map(id => `#${id}`).join(' ')}`)
        const key = String(args.id ?? '').trim()
        const finding = (rt.task.findings || []).find(f => String(f.fid) === key) || (rt.task.findings || []).find(f => f.id === Number(args.id))
        if (!finding) throw new Error(`finding ${key} 不存在`)
        const next = args.mode === 'append' ? normalizeTrafficRefs([...(finding.trafficRefs || []), ...refs]) : refs
        if (next.length === 0) throw new Error('traffic_refs 不能为空')
        finding.trafficRefs = next
        rt.task.updatedAt = Date.now()
        engine.addActivity(rt, { intentId: finding.intentId ?? null, worker: role?.role ?? 'owner', kind: 'finding', summary: `绑定流量到发现 ${finding.fid || `#${finding.id}`}：${next.map(r => `#${r.traffic_id}${r.role ? `(${r.role})` : ''}`).join(' ')}` })
        void engine.persist(rt)
        return `已${args.mode === 'append' ? '追加' : '替换'}发现 ${finding.fid || `#${finding.id}`} 的流量引用：${next.length} 条`
      },
    }),
    artifact({
      name: 'artex_list_companies',
      description: '列出全局资产图里的公司/租户及其范围与资产数（原版 list_companies）。只读。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          q: describe('可选：公司名过滤'),
        },
        additionalProperties: false,
      },
      concurrent: true,
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRead(agent, role, task, config)
        const gstore = typeof engine.storeFor === 'function' ? engine.storeFor(task.cwd)?.assets : undefined
        if (!gstore) return JSON.stringify({ companies: [] })
        const companies = await gstore.listCompanies(args.q)
        return JSON.stringify({ companies })
      },
    }),
    artifact({
      name: 'artex_add_company_scope',
      description: '给公司/租户追加资产范围条目（原版 add_company_scope）：scope 语法同 allowed_targets（精确主机 / *.后缀 / IPv4 / CIDR）。owner-only。',
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          company: { type: 'string', required: true, description: '公司/租户名' },
          scope: strings('范围条目数组'),
          pattern: describe('[单条] 范围条目'),
        },
        required: ['company'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, task } = await resolve(engine, exec, args.task_id)
        requireOwner(agent, task)
        const gstore = typeof engine.storeFor === 'function' ? engine.storeFor(task.cwd)?.assets : undefined
        if (!gstore) throw new Error('当前引擎没有全局资产存储（storeFor.assets 不可用）')
        let patterns = Array.isArray(args.scope) && args.scope.length > 0 ? args.scope : args.pattern ? [args.pattern] : []
        if (patterns.length === 0) throw new Error('scope 或 pattern 至少给一个')
        // 目标分诊：占位符/非法/重复条目剔除后再入公司范围。
        const triage = filterTargetEntries(patterns)
        if (triage.kept.length === 0) {
          throw new Error(`scope 条目全部无效：${triage.dropped.map(d => `${d.raw}（${d.reason}）`).join('；') || '空输入'}`)
        }
        patterns = triage.kept
        const { company, added } = await gstore.addCompanyScope(args.company, patterns)
        return `公司 ${company.name} 范围已更新：新增 ${added.length} 条（共 ${company.scope.length} 条）${triage.dropped.length > 0 ? `；已剔除无效项 ${triage.dropped.length} 条` : ''}`
      },
    }),
  ]
}
