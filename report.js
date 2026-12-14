/**
 * 最终报告渲染：把任务快照渲染成模型/人可读的 Markdown。
 */

import { mkdirSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
const trafficText = (refs) => (Array.isArray(refs) ? refs : []).map(r => typeof r === 'object' ? `#${r.traffic_id}${r.role ? `(${r.role})` : ''}` : `#${r}`).join(' ')

const fmtTokens = (n) => String(Number(n) || 0)

export function formatReport(task) {
  const elapsed = task.endedAt ? Math.round((task.endedAt - task.createdAt) / 1000) : 0
  const stateCount = {}
  for (const i of task.intents) stateCount[i.state] = (stateCount[i.state] || 0) + 1
  const usage = task.usage || { input_tokens: 0, output_tokens: 0, calls: 0 }
  const usageTotal = (usage.input_tokens || 0) + (usage.output_tokens || 0)
  const usageLine = usage.calls > 0
    ? `\n- 用量：输入 ${fmtTokens(usage.input_tokens)} / 输出 ${fmtTokens(usage.output_tokens)} tokens（合计 ${fmtTokens(usageTotal)}，${usage.calls} 次模型调用）`
    : ''
  // 成本分解：按角色 + 按意图 + 按工具调用计数（活动窗口代理）。
  const usageSections = []
  if (usage.calls > 0 && usage.by_role) {
    const rows = Object.entries(usage.by_role)
      .filter(([, slot]) => (slot.calls || 0) > 0)
      .map(([role, slot]) => `- ${role}: ${fmtTokens((slot.input_tokens || 0) + (slot.output_tokens || 0))}（${slot.calls} 次）`)
    if (rows.length > 0) usageSections.push(`### 按角色\n${rows.join('\n')}`)
  }
  if (usage.calls > 0 && usage.by_intent) {
    const rows = Object.entries(usage.by_intent)
      .map(([key, slot]) => ({ key, total: (slot.input_tokens || 0) + (slot.output_tokens || 0), calls: slot.calls || 0 }))
      .filter(x => x.total > 0)
      .sort((a, b) => b.total - a.total)
      .slice(0, 15)
      .map((x) => {
        const intent = x.key.startsWith('#') ? task.intents.find(i => `#${i.id}` === x.key) : undefined
        return `- ${x.key}: ${fmtTokens(x.total)}（${x.calls} 次${intent ? ` · ${String(intent.summary).slice(0, 60)}` : ''}）`
      })
    if (rows.length > 0) usageSections.push(`### 按意图（top 15）\n${rows.join('\n')}`)
  }
  const stepCounts = new Map()
  for (const act of Array.isArray(task.activities) ? task.activities : []) {
    if (act.kind !== 'step' || !act.tool) continue
    stepCounts.set(act.tool, (stepCounts.get(act.tool) || 0) + 1)
  }
  if (stepCounts.size > 0) {
    const top = [...stepCounts.entries()].sort((a, b) => b[1] - a[1]).slice(0, 10)
    usageSections.push(`### 按工具（活动窗口内调用计数）\n${top.map(([name, n]) => `- ${name}: ${n}`).join('\n')}`)
  }
  const usageBlock = usageSections.length > 0 ? `\n\n## 成本分解\n\n${usageSections.join('\n\n')}` : ''
  // 发现状态分组与证据冲突。
  const findingStatus = { open: 0, verified: 0, rejected: 0, needs_retest: 0 }
  for (const f of task.findings) findingStatus[f.status || 'open'] = (findingStatus[f.status || 'open'] || 0) + 1
  const findingStatusNote = task.stats.findings > 0
    ? `（verified ${findingStatus.verified} / open ${findingStatus.open} / rejected ${findingStatus.rejected} / needs_retest ${findingStatus.needs_retest}）`
    : ''
  const conflictsTotal = Array.isArray(task.conflicts) ? task.conflicts.length : 0
  const conflictLines = conflictsTotal > 0
    ? `\n\n## 证据冲突\n${task.conflicts.map(c => `- [conflict#${c.id}] #${c.a} ↔ #${c.b}（${c.kind}）${c.note ? `：${String(c.note).slice(0, 120)}` : ''}`).join('\n')}`
    : ''
  const cov = task.report?.coverage
  const assetCov = task.report?.coverage?.assets
  const assetCovLine = assetCov && assetCov.scope_declared
    ? `\n\n## 资产覆盖\n范围声明 ${task.taskScope?.length || 0} 条：范围内 ${assetCov.in_scope} 个资产，已测 ${assetCov.tested}（${assetCov.pct}%），未测 ${assetCov.untested}`
    : ''
  const coverageBlock = ((task.mode === 'audit' && cov)
    ? `\n\n## 覆盖矩阵\n覆盖 ${cov.covered}/${cov.total} 条目标${cov.gaps.length > 0 ? `；**仍有缺口 goal ${cov.gaps.map(id => `#${id}`).join(' ')}**（如刻意接受，请在会话说明）` : '；无缺口'}`
    : '') + assetCovLine
  const goalLines = task.goals
    .map(g => `- ${g.status === 'met' ? '✔' : '☐'} [goal#${g.id}] ${g.text}${g.evidence ? `（证据 #${g.evidence}${g.evidenceOutcome ? `/${g.evidenceOutcome}` : ''}）` : ''}${g.reason ? ` — ${g.reason}` : ''}`)
    .join('\n')
  const capped = (lines, limit) => lines.length > limit
    ? [...lines.slice(0, limit), `- …另 ${lines.length - limit} 条（见任务快照）`]
    : lines
  const refLine = (f) => {
    const refs = f.evidenceRefs
    if (!refs) return ''
    const parts = []
    if (refs.steps?.length > 0) parts.push(`steps ${refs.steps.map(id => `#${id}`).join(' ')}`)
    if (refs.artifacts?.length > 0) {
      parts.push(`artifacts ${refs.artifacts.map(a => `${a.path}${a.sha256 ? ` (sha256:${a.sha256.slice(0, 12)}…)` : ''}`).join(', ')}`)
    }
    return parts.length > 0 ? `\n  - 证据绑定：${parts.join('；')}` : ''
  }
  const findingLines = task.findings.length > 0
    ? capped(task.findings.map(f => `- [finding#${f.id}${f.fid ? `/${f.fid}` : ''}] ${f.title}（severity=${f.severity}, intent#${f.intentId ?? '-'}）${Array.isArray(f.trafficRefs) && f.trafficRefs.length > 0 ? ` · traffic ${trafficText(f.trafficRefs)}` : ''}${refLine(f)}`), 30).join('\n')
    : '- （无）'
  const intentLine = (i) => `- [intent#${i.id}] ${i.state}${i.kind ? `/${i.kind}` : ''}${i.reason ? `（${i.reason}）` : ''} · writes(facts=${i.writes.facts},findings=${i.writes.findings}) · ${i.summary}`
  const intentLines = task.intents.length > 0
    ? capped(task.intents.map(intentLine), 25).join('\n')
    : '- （无）'
  const stopped = task.intents.filter(i => i.state === 'stopped' || i.state === 'failed')
  const stoppedLines = stopped.length > 0
    ? capped(stopped.map(i => `- [intent#${i.id}] ${i.state}（${i.reason || '-'}）${i.output ? `：${String(i.output).slice(0, 300)}` : ''}`), 8).join('\n')
    : '- （无）'
  const blueprints = task.intents.filter(i => i.state === 'blueprint')
  const blueprintLines = blueprints.length > 0
    ? capped(blueprints.map(i => `- [blueprint#${i.id}] ${i.summary}`), 8).join('\n')
    : '- （无）'
  const brief = task.brief?.text?.trim()
  const analysis = task.analysis?.text?.trim()
  // 撤回/被取代的事实仍留档：报告里点名，免得"事实 N 条"看上去全是有效证据。
  const retractedCount = task.facts.filter(f => f.retracted === true).length
  const supersededCount = task.facts.filter(f => f.supersededBy).length
  const retractedNote = retractedCount > 0 ? `，其中已撤回 ${retractedCount}` : ''
  const supersededNote = supersededCount > 0 ? `、已被取代 ${supersededCount}` : ''
  // 防线留痕：交战绑定 / 目标审查确认 / scope 越界事件，报告里一眼可查。
  const engagementLine = task.engagement
    ? `\n- 交战绑定：${task.engagement.id}（授权：${task.engagement.authorization || '见交战文件'}${task.engagement.window?.not_after ? `；窗口至 ${task.engagement.window.not_after}` : ''}）`
    : ''
  const riskLine = task.riskConfirm
    ? `\n- 目标审查：命中 ${task.riskConfirm.hits.map(h => h.label).join('、')}，已于 ${new Date(task.riskConfirm.confirmedAt).toISOString()} 经 confirm 原文确认`
    : ''
  const campaignLine = task.campaign ? `\n- 战役：${task.campaign}` : ''
  const violations = Array.isArray(task.violations) ? task.violations : []
  const guardKinds = violations.reduce((acc, v) => {
    const kind = v?.kind === 'artifact' || v?.kind === 'canary' ? v.kind : 'scope'
    acc[kind] = (acc[kind] || 0) + 1
    return acc
  }, {})
  const guardLine = violations.length > 0
    ? `\n- 防线事件：共 ${violations.length}（越界 ${guardKinds.scope || 0} / 产物执行 ${guardKinds.artifact || 0} / 蜜标 ${guardKinds.canary || 0}；产物检测档位 ${task.policy?.artifactGuard || 'warn'}）`
    : ''
  const sandboxLine = (task.sandbox || task.sandboxUsage)
    ? `\n- 沙箱：${task.sandbox?.mode || '-'}（解析 ${task.sandbox?.parse_backend || '-'} / 工作 ${task.sandbox?.work_backend || '-'}）${task.sandboxUsage ? ` · 出网放行 ${task.sandboxUsage.allowed} / 拒绝 ${task.sandboxUsage.denied}` : ''}${task.sandboxUsage?.quota_exceeded ? ` / 配额超限 ${task.sandboxUsage.quota_exceeded}` : ''}${task.sandboxUsage?.audit ? ` · 审计 ${task.sandboxUsage.audit}` : ''}`
    : ''
  const scopeLine = (task.policy?.allowedTargets?.length > 0
    ? `\n- scope：${task.policy.allowedTargets.join(', ')}（处置档位 ${task.policy.scopeEnforcement || 'warn'}）`
    : '') + guardLine + sandboxLine
  const violationBlock = violations.length > 0
    ? `\n\n## 防线事件（${violations.length}）\n${capped(violations.map((v) => {
      const stamp = `[${new Date(v.at).toISOString()}] intent#${v.intentId ?? '-'} ${v.tool} → `
      if (v.kind === 'canary') return `- ${stamp}⚠蜜标命中 ${(v.hits || []).join(', ')}（处置 ${v.enforcement}）`
      if (v.kind === 'artifact') return `- ${stamp}产物执行特征 ${(v.hits || []).join(' / ')}（处置 ${v.enforcement}）`
      return `- ${stamp}越界 ${(v.misses || []).join(', ')}（处置 ${v.enforcement}）`
    }), 20).join('\n')}`
    : ''
  const approvals = task.intents.filter(i => i.approval)
  const approvalBlock = approvals.length > 0
    ? `\n\n## 人工审批记录\n${approvals.map((i) => {
      const a = i.approval
      const req = a.request ? `申请（${a.request.by}）：${a.request.action || a.request.reason || '-'}` : 'planner 标记'
      const dec = a.decision ? ` → ${a.decision.result === 'approved' ? '✔ 批准' : '✘ 拒绝'}${a.decision.note ? `（${a.decision.note}）` : ''}` : (a.pending ? ' → ⏳ 待裁决' : '')
      return `- [intent#${i.id}] ${i.summary.slice(0, 80)}：${req}${dec}`
    }).join('\n')}`
    : ''
  return `# ARTEX 任务 ${task.id} 结束：${task.status}（${task.mode || 'objective'} 模式）

- 目标：${task.goal}
- 描述：${task.description}
- 用时：${elapsed}s · 规划轮次：${task.round} · 意图状态：${JSON.stringify(stateCount)}${campaignLine}${engagementLine}${riskLine}${scopeLine}
- 事实 ${task.stats.facts} 条（内存保留 ${task.facts.length}${retractedNote}${supersededNote}） · 发现 ${task.stats.findings} 个${findingStatusNote} · 资源 ${task.stats.resources} 个 · 过程步骤 ${task.stats.activities} 条${usageLine}${usageBlock}${coverageBlock}${conflictLines}${violationBlock}${approvalBlock}

## 全局认知（planner brief）
${brief ? '```markdown\n' + brief + '\n```' : '（未建立）'}

${analysis ? `## 独立分析（analyst）\n\`\`\`markdown\n${analysis}\n\`\`\`\n` : ''}

## 目标
${goalLines}

## 发现
${findingLines}

## 路径 / 意图
${intentLines}

## 被中止或判死的路径（含现场）
${stoppedLines}

## 未派发的蓝图
${blueprintLines}

快照：${task.outDir || ''}`
}

/* ------------------------------------------------ HTML / SARIF 报告导出 */

const escapeHtml = (v) => String(v ?? '')
  .replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;').replaceAll('"', '&quot;')

/** 自包含 HTML 报告（对齐原版 report/ 的可交付报告；样式内联，无外部依赖）。 */
export function renderHtmlReport(task) {
  const rows = (list, fn) => list.map(fn).join('\n')
  const findingRows = task.findings.map(f => `
    <tr>
      <td>${escapeHtml(f.fid || `#${f.id}`)}</td>
      <td><strong>${escapeHtml(f.title)}</strong><div class="muted">${escapeHtml(f.detail || f.evidence || '')}</div></td>
      <td><span class="sev sev-${escapeHtml(String(f.severity).toLowerCase())}">${escapeHtml(f.severity)}</span></td>
      <td>${escapeHtml(f.status || 'open')}</td>
      <td>${Array.isArray(f.trafficRefs) && f.trafficRefs.length > 0 ? escapeHtml(trafficText(f.trafficRefs).replaceAll('#', 'traffic#')) : '—'}</td>
    </tr>`).join('\n')
  const goalRows = task.goals.map(g => `
    <li>${g.status === 'met' ? '✔' : '☐'} <strong>goal#${g.id}</strong> ${escapeHtml(g.text)}${g.evidence ? ` <span class="muted">（证据 #${g.evidence}${g.evidenceOutcome ? `/${escapeHtml(g.evidenceOutcome)}` : ''}）</span>` : ''}</li>`).join('\n')
  const intentRows = task.intents.slice(-60).map(i => `
    <li><span class="state state-${escapeHtml(i.state)}">${escapeHtml(i.state)}</span> <strong>#${i.id}</strong> ${escapeHtml(i.summary)}</li>`).join('\n')
  const assetCov = task.report?.coverage?.assets
  const assetsBlock = assetCov && assetCov.scope_declared
    ? `<p>范围内资产 ${assetCov.in_scope} · 已测 ${assetCov.tested}（${assetCov.pct}%）· 未测 ${assetCov.untested}</p>`
    : ''
  const usage = task.usage || { input_tokens: 0, output_tokens: 0, calls: 0 }
  return `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8"><title>ARTEX 报告 ${escapeHtml(task.id)}</title>
<style>
  body{font-family:system-ui,-apple-system,"Segoe UI",sans-serif;margin:2rem auto;max-width:1100px;padding:0 1rem;color:#1c2028;line-height:1.55}
  h1{font-size:1.5rem;margin-bottom:.25rem} h2{margin-top:2rem;border-bottom:1px solid #e3e6ec;padding-bottom:.3rem}
  table{border-collapse:collapse;width:100%;font-size:.92rem} th,td{border:1px solid #e3e6ec;padding:.45rem .6rem;text-align:left;vertical-align:top}
  th{background:#f5f7fa} .muted{color:#69707d;font-size:.85rem;white-space:pre-wrap}
  .sev{padding:.1rem .45rem;border-radius:4px;font-size:.8rem;background:#eef1f5} .sev-critical,.sev-high{background:#fde8e8;color:#b42318}
  .sev-medium{background:#fff4e5;color:#b54708} .sev-low,.sev-info{background:#e8f5ee;color:#067647}
  .state{margin-right:.35rem;padding:.05rem .35rem;border-radius:3px;background:#eef1f5;font-size:.8rem}
  ul{padding-left:1.2rem} pre{background:#f5f7fa;padding:.8rem;overflow:auto;white-space:pre-wrap}
</style></head><body>
<h1>ARTEX 任务报告 · ${escapeHtml(task.id)}</h1>
<p class="muted">${escapeHtml(task.description)} · 状态 ${escapeHtml(task.status)} · 模式 ${escapeHtml(task.mode || 'objective')} · 目标：${escapeHtml(task.goal)}</p>
<p class="muted">规划轮次 ${task.round} · 事实 ${task.stats.facts} · 发现 ${task.stats.findings} · 资源 ${task.stats.resources} · tokens ${usage.input_tokens + usage.output_tokens}（${usage.calls} 次调用）</p>
<h2>目标</h2><ul>${goalRows || '<li>（无）</li>'}</ul>
<h2>发现（${task.findings.length}）</h2>
${task.findings.length > 0 ? `<table><thead><tr><th>ID</th><th>漏洞</th><th>等级</th><th>状态</th><th>流量证据</th></tr></thead><tbody>${findingRows}</tbody></table>` : '<p>（无）</p>'}
<h2>资产与覆盖</h2>${assetsBlock || '<p class="muted">未声明任务范围或未登记资产</p>'}
<h2>全局认知（brief）</h2><pre>${escapeHtml(task.brief?.text || '（未建立）')}</pre>
<h2>路径与意图（最近 60 条）</h2><ul>${intentRows || '<li>（无）</li>'}</ul>
<p class="muted">生成时间：${new Date().toISOString()} · 快照目录：${escapeHtml(task.outDir || '')}</p>
</body></html>`
}

/** SARIF 2.1.0（findings → results），便于接入 CI/漏洞平台。 */
export function renderSarif(task) {
  const levelOf = (sev) => {
    const s = String(sev || '').toLowerCase()
    if (s === 'critical' || s === 'high') return 'error'
    if (s === 'medium') return 'warning'
    return 'note'
  }
  const results = task.findings.map(f => ({
    ruleId: f.fid || `finding-${f.id}`,
    level: levelOf(f.severity),
    message: { text: `${f.title}${f.detail ? `\n${f.detail}` : ''}` },
    properties: {
      severity: f.severity,
      status: f.status || 'open',
      nodeId: f.id,
      intentId: f.intentId ?? undefined,
      trafficRefs: Array.isArray(f.trafficRefs) && f.trafficRefs.length > 0 ? f.trafficRefs : undefined,
    },
  }))
  return JSON.stringify({
    $schema: 'https://json.schemastore.org/sarif-2.1.0.json',
    version: '2.1.0',
    runs: [{
      tool: { driver: { name: 'dsh-artex', informationUri: 'https://github.com/Autumn-27/ARTEX', rules: [] } },
      results,
      properties: { taskId: task.id, goal: task.goal, status: task.status },
    }],
  }, null, 2)
}

/** 一次性写出 Markdown / HTML / SARIF 三份报告到任务目录，返回路径。 */
export function writeReportFiles(task) {
  const dir = task.outDir
  mkdirSync(dir, { recursive: true })
  const files = {
    markdown: join(dir, 'report.md'),
    html: join(dir, 'report.html'),
    sarif: join(dir, 'findings.sarif'),
  }
  writeFileSync(files.markdown, formatReport(task), 'utf8')
  writeFileSync(files.html, renderHtmlReport(task), 'utf8')
  writeFileSync(files.sarif, renderSarif(task), 'utf8')
  return files
}
