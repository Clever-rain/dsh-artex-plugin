# 版本发布说明

本项目变更记录参考 [Keep a Changelog](https://keepachangelog.com/zh-CN/1.1.0/) 风格；版本号见 `package.json` 与 git 标签。早期 0.x（`v0.4.0`–`v0.7.4`）记录在 git 提交历史中。

## [1.5.2] - 2026-12-28

### 新增

- **入站内容护栏**（`injection_guard`，默认 `warn`）：在 `tools/post-execute` waterfall 上扫描目标侧工具输出（bash/read/grep/web/browser/mcp/traffic；豁免 `artex_*` 写回与 `write`/`edit` 等）。规则 INJ-001…011 覆盖中英文「忽略先前指令」、行内角色标记、外带凭据、HTML 注释/隐藏元素、对话模板 token、伪造围栏，并解码零宽字符 / NFKC / HTML 数字实体 / 单层 Base64；用**每任务随机 nonce 的围栏**包住正文（正文中的同名标记先插零宽转义，防围栏逃逸）。只标注/围栏/告警，不改正文；`stop` 档仅对 high 置信命中 fail-closed。
- `session-indexer` 在 `tool/result` 上记 `violations(kind=injection, ruleIds, originalSha256, cleanSha256)`；写回边界（`recordFact.summary/detail/evidence`、`addHint`、`setBrief/setAnalysis`）剥掉围栏标记。
- **流量防御信号**（`defense.js`）：记录每条响应时分类 429 / `Retry-After`（秒数与 HTTP-date）、403/503 挑战页、验证码、WAF/CDN 头（仅在 403/429/503 或挑战文案下计入）与蜜罐字样；结果写 `row.defense`，同一 host 同类信号只提醒一次，`artex_traffic_search` 行里带出 `defense`。200 上的 CDN 头不算信号，200 上的验证码文案只算 `caution`。
- **目标分诊**：`filterTargetEntries` / `isPlaceholderTarget` 在启动时剔除 `allowed_targets` 中的占位符（`null`/`none`/`n/a`/`todo`/`tbd`/`unknown`/`<…>`/`{{…}}`/`${…}`）、含空白/无法规范化的条目与重复项（`task.policy.scopeDropped` 记活动）；`artex_add_company_scope`、`artex_add_assets` 同样过滤并回报剔除项。
- **违例契约**：`violations` 条目新增稳定 `ruleIds`（`INJ-*` / `AG-*` / `ACT-*` 等）与 `originalSha256` / `cleanSha256`。
- **产物执行规则补齐**：`curl … | bash`、下载后 `chmod +x` 执行、本地目录 `pip install .` / `npm install .`。

### 变更

- `engines.dsh` 从 `>=0.1.6-alpha.2` 调整为 `>=0.3.0-rc.5 <0.5.0`（已在 DSH 0.3.0-rc.5 与 0.4.0-rc.1 上验证加载）。
- **DSH 0.4 兼容**：`SubagentActivationSpec` 直接继承 `SubagentStartRequest`——`startActivation()` 的 `prompt` / `parent` / `cwd` / `signal` / `delivery` 都在顶层，不再有嵌套 `request`，也不再接受 `toolFilter`。角色工具边界与任务沙箱收掉的宿主工具改由 `tools.guard` 在调用入口拒绝；execute 内再按会话身份校验一次。
- 子会话禁用 `ask_user_question` / `present` / `send_message` / `subagent` 等交互与会话控制工具（子会话向用户提问会让本轮无意图可派）；工具仍会出现在子会话目录里可见，但调用会被拒，属能力降级不是安全漏洞。planner/analyst 只保留 `artex_*` 白名单 + 基础宿主工具（planner: read/glob/grep/bash/terminal*/write/edit/apply_patch；analyst: read/glob/grep）。
- DSH Web 路由默认要求认证：`/api/artex` 无 cookie 直连返回 401 属预期行为。
- 配置新增 `injectionGuard`（`off|warn|stop`，默认 `warn`），任务参数新增 `injection_guard`。

### 修复

- 目标分诊：大写方括号 IPv6（`[2001:DB8::1]`、带 `:port`、带 `/prefix`）不再被误判为占位符；`[bad]` 仍视为非法输入。
- `parseRetryAfter` 接受 `+/-` 符号前缀并把负值夹到 0。

### 测试

- 新增 `test/content-guard-smoke.mjs`、`test/defense-smoke.mjs`，补全 `test/parity-smoke.mjs` 等；共 14 项 smoke。

## [1.5.0] - 2026-12-15

### 新增

- **PreToolUse 拦截门与工具审批队列**：`interceptRules: [{ id, label, pattern, tools?, action: 'warn'|'stop'|'approve' }]` 挂 `ctx.tools.guard`；`approve` 阻断并挂起 `tool-approval #id`，owner 用 `artex_resolve_tool_approval` 裁决（批准后同 tool+参数 hash 放行，拒绝后继续拒绝）；规则正则的 `g`/`y` 标志自动剥离。写回类 `artex_*` 豁免拦截门，`artex_exec`/`artex_parse` 不豁免（并做 scope、产物执行特征与蜜标扫描）。
- **全局资产图与公司范围**：`<cwd>/.artex/assets.json`（company+type+key 去重、记录关联任务）+ `deriveHierarchy` 推导 `parent_id` 层级；`artex_add_assets`、`artex_list_assets`、`artex_list_untested_assets`、`artex_list_companies`、`artex_add_company_scope`；任务级 `task.taskScope` + anchors。`company` 只是分类维度，不是授权边界；多租户隔离按 workspace 或 DSH profile。
- **记录型流量与证据语义**：`TrafficRef{traffic_id, role: baseline|proof|verification|supporting, note}`（兼容 id 数组）；`artex_bind_finding_traffic` / `artex_get_finding_traffic`；hint 可带 `traffic_refs`；沙箱白名单代理审计导入 `traffic.jsonl`（`source:"sandbox"`, `protocol:"tunnel"`，仅连接元数据）；`trafficMaxLines` 轮转归档（保留最近 3 份）。
- **目标与收官**：`artex_goal_met` 全局收官、`artex_update_goal`、`artex_delete_goal`（禁止删最后一个目标）；`goalsAgent` 总是先跑 goals 子代理（显式 goals 作为参考输入）；`artex_report_finding` 对 planner 开放；`artex_list_facts` 游标分页、`artex_get_worker_output` 取 work 最终输出；`artex_steer_work` / `artex_kill_work`。
- **执行沙箱**：`sandbox.mode` = `off`/`parse`/`work`/`strict`；AppContainer（Windows）与 WSL/unshare（Linux）后端；`artex_exec` / `artex_parse`、白名单代理与配额、审计与资源限额；后端不可用时任务拒绝启动。
- 工具数量 41 → 51；测试 13 项全绿。

## [1.1.0] - 2026-11-06

### 新增与变更

- **上下文治理**：`artex_task_status` 默认只回有界摘要（≤4000 字符，典型约 1.3KB），完整快照尽力落 `<outDir>/status_latest.json`，`detail:"full"` 强制落盘（失败即报错），`sections` / `findings_limit` / `max_chars` 可调；`artex_graph_overview` 默认 `facts_limit` 10、支持 `sections` 过滤，超 `max_chars` 写出 `overview_latest.json` 并返回可解析包装。新增 `tools/status-format.js` 与 `test/status-output-smoke.mjs`。
- **会话级开关**：`/artex on | off | status` 命令、composer 开关 chip、会话行徽章与 `POST /api/artex` 本地接口。
- **Phantom 启发路线图 P0–P3**：范围守卫（`allowed_targets`、`scope_enforcement`）、交战绑定（`.artex/engagements/<id>.json`）、目标高风险词表审查、证据脱敏（`redactEvidence`）、`evidence_refs`（步骤 + 工件 sha256）、运行时审批门（`requires_approval` / `artex_request_approval`）、恢复与预算控制、`artex_plan`、verifier 复核、pause 真实覆盖、`.artex/` gitignore guard。

## [1.0.0] - 2026-10-21

### 新增

- 首个稳定版：双图（每任务探索图 + 跨任务资源图）、planner/worker 角色分离、会话事件索引过程库、`prove_goal` 证据闭合、报告渲染、会话级工具边界、CI 与 MIT 许可。
