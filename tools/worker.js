/**
 * worker 工具组。
 */

import { artifact, describe, integer, resolve, requireRole, liveRuntime } from '../tools-shared.js'

/** worker 只能写回自己领到的意图；verifier 不挂意图（它的 finding.intentId 可能已 done）；所有者可显式指定。 */
function resolveIntentId(role, args) {
  if (role?.role === 'verifier') return null
  if (role?.role === 'worker') {
    if (args.intent_id != null && Number(args.intent_id) !== Number(role.intentId)) {
      throw new Error(`worker 只能写回自己领到的意图 #${role.intentId}，不能写 #${args.intent_id}`)
    }
    return role.intentId
  }
  return args.intent_id ?? role?.intentId
}

export function workerTools({ engine, config }) {
  return [
    artifact({
      name: 'artex_record_fact',
      description: `执行者写回：把本意图得到的**结论/观察/判断**写进探索图（不是资源，也不是已验证成果）。
纪律：多个观察汇总成**一条**事实（summary 一句话 + detail 展开），默认就写一条；只写增量；只写真实看到的——给 evidence，标 confidence。
outcome 用于覆盖/路径判定：found=发现/验证成功；none=按方法测过但未命中（负结果，算覆盖）；inconclusive=无法判定；blueprint=其它可行路径的蓝图（不执行）。
证据硬门：\`outcome=found\` **必须**给 evidence（服务端现场拒收）；\`inferred\` 的推断请如实标注，别当 observed 用。
服务端护栏：summary 与近期已有事实重复会被去重跳过（返回已有 id，不重复计数）；resource_ids 必须是已登记的资源 id，悬空引用整体拒绝。
碰见两条节点给出相反结论 → artex_record_conflict 把矛盾落成图上边的结构化对象（别只在 summary 里嚷嚷）。
task 所有者与 worker 可调用。`,
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          intent_id: integer('来源意图 id；worker 省略时自动挂到自己领到的意图'),
          summary: describe('一句话结论（默认单条）'),
          detail: describe('对 summary 的展开：观察到的细节、过程、推理'),
          evidence: describe('一行证据：命令/操作 + 关键输出'),
          confidence: { type: 'string', enum: ['observed', 'inferred'], description: 'observed=直接看到；inferred=据现象推断（默认 observed）' },
          outcome: { type: 'string', enum: ['found', 'none', 'inconclusive', 'blueprint'], description: 'found=命中；none=测过未命中（算覆盖）；inconclusive=无法判定；blueprint=备选路径蓝图' },
          resource_ids: { type: 'array', items: { type: 'integer' }, description: '这条结论锚定的资源 id' },
          asset_ids: { type: 'array', items: { type: 'integer' }, description: '这条结论锚定的资产 id（原版 anchors）' },
          facts: {
            type: 'array',
            description: '（极少数例外）只在确有彼此完全独立、无法归并的结论时才用数组分条',
            items: {
              type: 'object',
              properties: {
                summary: { type: 'string', required: true },
                detail: describe('展开'),
                evidence: describe('证据'),
                confidence: { type: 'string', enum: ['observed', 'inferred'] },
                outcome: { type: 'string', enum: ['found', 'none', 'inconclusive', 'blueprint'] },
                asset_ids: { type: 'array', items: { type: 'integer' }, description: '锚定资产 id' },
              },
              required: ['summary'],
              additionalProperties: false,
            },
          },
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        // verifier 只写复核过程里得出的增量观察（prompt 限定 inferred）；其它角色该用哪组工具看 policy。
        requireRole(agent, role, task, ['worker', 'verifier'])
        liveRuntime(engine, task)
        const intentId = resolveIntentId(role, args)
        const entries = Array.isArray(args.facts) && args.facts.length > 0
          ? args.facts.map(f => ({
            ...f,
            intentId,
            resourceIds: f.resource_ids ?? args.resource_ids,
            assetIds: f.asset_ids ?? f.assetIds ?? args.asset_ids,
          }))
          : [{
            summary: args.summary,
            detail: args.detail,
            evidence: args.evidence,
            confidence: args.confidence,
            outcome: args.outcome,
            intentId,
            resourceIds: args.resource_ids,
            assetIds: args.asset_ids,
          }]
        for (const entry of entries) {
          if (!String(entry.summary || '').trim()) throw new Error('每条 fact 的 summary 都不能为空')
        }
        const { facts, duplicates } = await engine.recordFacts(task, entries, intentId)
        return `已写回 ${facts.length} 条事实：${facts.map(f => `#${f.id}`).join(' ') || '（无新增）'}（confidence=${facts.map(f => f.confidence).join(',') || '-'}${facts.some(f => f.outcome) ? `, outcome=${facts.map(f => f.outcome || '-').join(',')}` : ''}）`
          + (duplicates.length > 0
            ? `\n去重跳过 ${duplicates.length} 条重复事实，指向已有：${duplicates.map(f => `#${f.id}`).join(' ')}（如需更新请在该事实上派生新结论）`
            : '')
      },
    }),
    artifact({
      name: 'artex_report_finding',
      description: `执行者写回：登记一个**已验证的成果/发现**（有可复现证据）。只有本次真实复现或验证过、能给出可复现步骤或证据才用；"看起来像/版本匹配/推断可行"一律改为 artex_record_fact（confidence=inferred）。
登记后会立即唤醒规划者（不必等本 worker 结束），并进入任务发现列表。`,
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          intent_id: integer('来源意图 id；worker 省略时自动挂到自己领到的意图'),
          title: { type: 'string', required: true, description: '一句话成果标题' },
          detail: describe('详细说明：是什么、影响、复现步骤'),
          severity: { type: 'string', enum: ['critical', 'high', 'medium', 'low', 'info', 'unknown'], description: '严重度/重要性（默认 unknown）' },
          evidence: { type: 'string', required: true, description: '可复现证据（必填，服务端硬门）：命令/请求 + 关键输出，或复现步骤。没复现的请走 artex_record_fact(confidence=inferred)' },
          evidence_refs: {
            type: 'object',
            description: '可选：原始证据结构化绑定——steps=过程库步骤 id（来自 artex_trace），artifacts=工作区内工件文件（引擎自动算 sha256）。校验失败（步骤不存在/工件缺失/越出工作区）整体拒收。',
            properties: {
              steps: { type: 'array', items: { type: 'integer' }, description: '本任务过程库步骤 id 列表' },
              artifacts: {
                type: 'array',
                items: {
                  type: 'object',
                  properties: {
                    path: { type: 'string', required: true, description: '工件路径（必须位于任务工作区内）' },
                    note: describe('可选：该工件说明'),
                  },
                  required: ['path'],
                  additionalProperties: false,
                },
              },
            },
            additionalProperties: false,
          },
          resource_ids: { type: 'array', items: { type: 'integer' }, description: '关联资源 id' },
          asset_ids: { type: 'array', items: { type: 'integer' }, description: '关联资产 id' },
          traffic_refs: { type: 'array', description: '绑定的流量记录：id 或 {traffic_id, role: baseline|proof|verification|supporting, note}（来自 artex_traffic_search）', items: {} },
        },
        required: ['title'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        // 原版 PlannerTools 也含 add_finding（planner 已确证的漏洞可直接登记）。
        requireRole(agent, role, task, ['worker', 'planner'])
        liveRuntime(engine, task)
        if (!String(args.title || '').trim()) throw new Error('title 不能为空')
        const finding = await engine.recordFinding(task, {
          title: args.title,
          detail: args.detail,
          severity: args.severity,
          evidence: args.evidence,
          evidence_refs: args.evidence_refs,
          resourceIds: args.resource_ids,
          assetIds: args.asset_ids,
          trafficRefs: args.traffic_refs,
          intentId: resolveIntentId(role, args),
        })
        const refs = finding.evidenceRefs
          ? `（证据绑定：${finding.evidenceRefs.steps?.length ? `steps ${finding.evidenceRefs.steps.map(id => `#${id}`).join(' ')}` : ''}${finding.evidenceRefs.artifacts?.length ? `${finding.evidenceRefs.steps?.length ? '；' : ''}${finding.evidenceRefs.artifacts.length} 个工件已哈希` : ''}）`
          : ''
        return `已登记发现 #${finding.id}：${finding.title}（severity=${finding.severity}）${refs}。规划者已被唤醒。`
      },
    }),
    artifact({
      name: 'artex_request_approval',
      description: `执行者申请人工审批（P1-2 审批门）：下一步动作属于高风险（修改目标系统状态 / 横向移动 / 破坏性验证 / 触发告警的扫描）时，**先停手**调用本工具挂起当前意图，然后用一句纯文本说明"等待审批"结束本轮。
owner 用 artex_resolve_approval 裁决：批准后这条意图带批示重新派发；拒绝则意图终止。挂起期间规划者不会重复派发同方向意图。`,
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          intent_id: integer('来源意图 id；worker 省略时自动挂到自己领到的意图'),
          reason: { type: 'string', required: true, description: '为什么需要人工审批（风险点、影响面）' },
          action: { type: 'string', required: true, description: '被批准后准备执行的具体动作（写清命令/操作与目标）' },
        },
        required: ['reason', 'action'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['worker'])
        liveRuntime(engine, task)
        const intentId = resolveIntentId(role, args)
        if (!intentId) throw new Error('无法确定要挂起的意图（worker 会话应自动归属当前意图）')
        engine.requestApproval(task, intentId, { reason: args.reason, action: args.action, by: 'worker' })
        return `意图 #${intentId} 已挂起等待人工审批。\n请立即用一句纯文本说明"已申请审批：${String(args.action).slice(0, 60)}"并结束本轮——批准后本意图会带着批示重新派发。`
      },
    }),
    artifact({
      name: 'artex_add_resource',
      description: `登记本任务发现、以后要反复引用的对象（文件/接口/主机/服务/数据表/模块/凭据/依赖……）：只登记对象本身，判断与结论用 artex_record_fact。资源图跨任务共享，按 (type,key||name) 去重，重复登记返回已有 id。`,
      parameters: {
        type: 'object',
        properties: {
          task_id: describe('可选：任务 id'),
          resources: {
            type: 'array',
            description: '资源数组（优先用这个批量登记）',
            items: {
              type: 'object',
              properties: {
                type: { type: 'string', required: true, description: '资源类型，如 file/api/host/service/dataset/module/credential' },
                name: { type: 'string', required: true, description: '可识别的名字（路径/URL/主机名/表名…）' },
                key: describe('可选：去重键（缺省用 name）'),
                attrs: { type: 'object', additionalProperties: true, description: '可选：结构化属性' },
              },
              required: ['type', 'name'],
              additionalProperties: false,
            },
          },
          type: describe('[单条] 资源类型'),
          name: describe('[单条] 资源名'),
        },
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['worker', 'planner'])
        liveRuntime(engine, task)
        const items = Array.isArray(args.resources) && args.resources.length > 0
          ? args.resources
          : args.name ? [{ type: args.type || 'resource', name: args.name }] : []
        if (items.length === 0) throw new Error('resources 或 name 至少给一个')
        const results = await engine.addResources(task, items, role)
        return `已登记 ${results.length} 个资源：${results.map(r => `#${r.id} ${r.name}${r.created ? '' : '(已存在)'}`).join('；')}`
      },
    }),
  ]
}
