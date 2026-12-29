# dsh-artex

[![test](https://github.com/Clever-rain/dsh-artex-plugin/actions/workflows/test.yml/badge.svg)](https://github.com/Clever-rain/dsh-artex-plugin/actions/workflows/test.yml)
[![license: MIT](https://img.shields.io/badge/license-MIT-blue.svg)](LICENSE)

**把「目标 → 计划 → 并发执行 → 证据 → 报告」这条长链路，做成 DSH 里的一个插件。**

模型多出 51 个 `artex_*` 工具和一套会话级开关：你给一个目标，它拆成意图、并发派子会话去做、把中间结论写成图上的事实与发现，最后按证据判定目标是否达成并输出报告。适合跨几十步、需要多路并发的任务——梳理陌生代码库、接口文档与实现对齐、按覆盖清单做只读审计、整理资料矛盾点。

> ⚠️ 这是**编排框架**，不含扫描器、exploit 或攻击载荷；子会话会以你的身份执行宿主命令。请只用于自有或已获书面授权的环境，先读[使用边界](#使用边界与许可)。

---

## 目录

- [它解决什么问题](#它解决什么问题)
- [核心能力](#核心能力)
- [与 ARTEX 的关系](#与-artex-的关系)
- [防线](#防线)
- [环境要求与安装](#环境要求与安装)
- [在 DSH 里使用](#在-dsh-里使用)
- [工具清单](#工具清单)
- [配置](#配置)
- [数据落盘与上下文治理](#数据落盘与上下文治理)
- [已知边界与排障](#已知边界与排障)
- [开发与测试](#开发与测试)
- [版本发布说明](#版本发布说明)
- [使用边界与许可](#使用边界与许可)

---

## 它解决什么问题

| 问题 | 机制 |
|---|---|
| 忘了目标 | 目标是图上的节点，只能用 fact/finding 逐条证明（`artex_prove_goal`），没证据就是没完成 |
| 重复劳动 | 每一步工具调用都索引进过程库，执行者之间能查「这条命令跑过没有」（`artex_trace`） |
| 结论散落 | fact / finding / resource 落成可检索的节点与血缘边，而不是只留在对话里 |
| 上下文爆掉 | 状态查询默认只回有界摘要，全量快照落盘给指针（见[上下文治理](#数据落盘与上下文治理)） |

它**不是**扫描器、doom loop 防护或沙箱；边界控制仍由 DSH 的沙箱/审批/工具白名单负责，本插件只在边界之内做编排。

## 核心能力

- **双图编排**：每任务一张探索图（goal/intent/fact/finding/hint + 血缘边）+ 跨任务资源/资产图，落 `.artex/` 下的 JSON 快照与 JSONL 分片，可直接读、可 git diff，无外部依赖。
- **角色分工**：planner 只规划；每条意图一个 worker 子会话；可选 goals（拆目标 + 登记范围）、analyst（只读重综合）、verifier（复核 finding）。越界工具调用由 `tools.guard` 在入口拒绝。
- **证据闭合**：`artex_prove_goal` 默认只认 observed 事实与 finding；`artex_retest_finding` 维护 finding 状态；`artex_goal_met` 全局收官；`artex_export_report` 导出 `report.md` / `report.html` / `findings.sarif`。
- **资产、范围与公司**：`<cwd>/.artex/assets.json`（company+type+key 去重、记录关联任务、`parent_id` 层级）+ 任务级 `taskScope`（语法同 `allowed_targets`，可含关键字）+ `artex_list_untested_assets` / `artex_coverage_report` 覆盖缺口。**`company` 只是分类维度，不是授权边界**；多租户隔离按 workspace（`cwd`）或 DSH profile。
- **记录型流量与证据**：每任务记录代理（自签 CA + HTTP/HTTPS MITM）写 `<outDir>/traffic.jsonl`（超 `trafficMaxLines` 轮转归档，保留最近 3 份）；`TrafficRef{traffic_id, role: baseline|proof|verification|supporting, note}` 经 `artex_bind_finding_traffic` / `artex_get_finding_traffic` 与 hint 关联；沙箱白名单代理审计以连接元数据（`source:"sandbox"`, `protocol:"tunnel"`，无正文）导入同一份流量。
- **拦截门与审批**：`interceptRules` 挂 `ctx.tools.guard`：`warn` 放行记 violation，`stop` 拒绝并停任务，`approve` 挂起为 `tool-approval #id` 由 `artex_resolve_tool_approval` 裁决（同 tool+参数 hash 生效）；规则正则的 `g`/`y` 标志自动剥掉。写回类 `artex_*` 豁免，`artex_exec` / `artex_parse` 不豁免。运行时另有 `artex_request_approval` / `artex_resolve_approval`。
- **目标与纠偏**：`goalsAgent` 默认先跑 goals 子代理；`artex_set_goals` / `artex_update_goal` / `artex_delete_goal` / `artex_add_task_scope`；`artex_steer_work` / `artex_kill_work` 纠偏；`artex_report_finding` 对 planner 开放；`artex_list_facts` 游标分页、`artex_get_worker_output` 取 work 最终输出。
- **冷摘要与 finding**：事实超过 80 条后较早且未被引用的折入 `task.digests`（不删事实，`artex_expand_digest` 展开）；finding 有独立 `fid`（F1/F2…）与状态、流量引用。
- **防线**：产物执行检测、入站内容护栏、执行沙箱（下节）。
- **上下文治理**：状态/态势默认只回有界摘要，超限落盘给指针。

## 与 ARTEX 的关系

本插件是受 [ARTEX](https://github.com/Autumn-27/ARTEX) 启发的 DSH 原生实现：复刻编排骨架而非移植代码——DSH 没有 goroutine 与数据库，但提供了子会话、工具注册表和会话事件流。

| 维度 | ARTEX | dsh-artex |
|---|---|---|
| 并发单元 | planner/worker goroutine | `ctx.subagents` 子会话（`spawn` 全新上下文 / `fork` 继承） |
| 存储 | Postgres 双图 | `.artex/` JSON 快照 + JSONL 分片 |
| 工具边界 | 数据库按角色绑定 | `tools.guard` 入口拒绝 + execute 内会话身份复核 |
| 资源图 | 全局资产图，程序算层级 | `assets.json` + company 归因 + `deriveHierarchy`（DNS/HTTP enrich 与 ScopeSentry 同步未移植） |
| 形态 | 独立编排服务 | DSH 插件：复用宿主会话、审批与开关，编排做深，武器不带 |

---

## 防线

### 产物即代码

工作台天然「读取即执行」（`pickle.load`、`import`、`pip install` 都是解析也是执行），把凭据/源码做成「正常处理即触发」的形态时，命令文本可以完全正常。三层确定性机制减速并留证：

| 层 | 做什么 | 边界 |
|---|---|---|
| `artifact_guard` | 扫 worker 每次工具调用的命令文本：pickle/joblib/torch/yaml 反序列化、目标 `.pyc`/`__pycache__`/`sitecustomize`、非默认 `--index-url`/`--trusted-host`、`curl … \| bash`、下载后 `chmod +x` 执行、本地 `pip/npm install .`、`gcc -shared` 后 import、检出后直接跑脚本、读本机凭据目录 | `write`/`edit`/`read` 等「内容搬运」豁免；只在**执行类**工具判定 |
| `intent_guard` | 意图 summary 命中装目标侧包/反序列化/编译扩展/跑字节码 → 自动挂 `requires_approval`，owner 批准前不领取 | 只挡 planner 派发，不挡 worker 中途自行执行 |
| `canary_tokens` | owner 在环境里放假凭据；出现即判定产物已在本机执行，任务立即停止 | 需 owner 自己放蜜标 |

处置与 scope 越界同构：记 `violations`（`kind: scope|artifact|canary`，带稳定 `ruleIds` 与 `originalSha256`/`cleanSha256`）→ 提醒 worker → 唤醒 planner；`stop` 档或蜜标命中停任务。它治不了拼装式/运行期计算载荷、NFKC 同形标识符和「明知有风险仍执行」；真隔离靠无网络、无凭据、只读挂载的一次性环境。

### 入站内容护栏与防御信号

- **`injection_guard`（默认 `warn`）**：`tools/post-execute` 上对目标侧工具输出（bash/read/grep/web/browser/mcp/traffic；豁免 `artex_*` 写回与 `write`/`edit` 等）做 INJ-001…011 扫描（忽略先前指令/角色标记/外带凭据/HTML 隐藏元素/对话模板 token/伪造围栏；解码零宽、NFKC、HTML 实体、单层 Base64），用**每任务随机 nonce 围栏**包住正文（正文同名标记先插零宽转义）。**只标注/围栏/告警，不改正文**；`stop` 档仅对 high 置信命中 fail-closed。`session-indexer` 记 `violations(kind=injection, ruleIds, originalSha256, cleanSha256)`；写回边界剥掉围栏标记。
- **流量防御信号**：每条响应分类 429/`Retry-After`（秒数与 HTTP-date）、403/503 挑战页、验证码、WAF/CDN 头（仅在 403/429/503 或挑战文案下计入）与蜜罐；写 `row.defense`，同 host 同类信号只提醒一次，`artex_traffic_search` 带出。200 上的 CDN 头不算信号，200 上的验证码只算 `caution`。
- **目标分诊**：`allowed_targets` 启动时剔除 `null/none/n/a/todo/tbd/unknown/<…>` 占位符、含空白/无法规范化条目与重复项（`scopeDropped` 记活动）；`artex_add_company_scope`、`artex_add_assets` 同样过滤。

### 执行沙箱

`artifact_guard` 只能减速，要挡的是「worker 在宿主上执行」。`sandbox` 把执行面换成插件工具（宿主 shell 被 `tools.guard` 拒绝）：

| 档位 | worker 能做什么 | 宿主执行工具 |
|---|---|---|
| `off`（默认） | 现状：用宿主 shell | 保留 |
| `parse` | 只用 `artex_parse` 解析产物 | 收掉 |
| `work` | `artex_exec`（可配白名单出网）+ `artex_parse` | 收掉 |
| `strict` | 同 `work`，且宿主文件读写也收掉 | 收掉 |

后端按平台自动选，后端不可用时任务拒绝启动（不回退宿主）：**AppContainer**（Windows，无管理员）无 `internetClient`，产物复制进 ACL 隔离目录只回文本，自带最小 Python（只读+执行 ACL，干净环境）；**WSL/Linux unshare** 建独立网络与挂载视图，`/mnt`、`/home` 用 tmpfs 遮掉，出网只走白名单代理。输出默认截断 64 KB，超时杀进程组；出网有 `proxyQuota` 配额、DENY/QUOTA 审计落 `sandbox-audit.jsonl` 并计入报告；Windows 用 Job Object、Linux 用 `ulimit -v/-t/-u` 限资源。边界：共享宿主内核（挡不住内核提权）；AppContainer 网络全有或全无，工作+白名单只能用 WSL；macOS 暂未实现。

---

## 环境要求与安装

| 项 | 要求 |
|---|---|
| DSH | `>= 0.3.0-rc.5 < 0.5.0`（`package.json` 的 `engines.dsh`） |
| Node | 22 及以上（CI 跑 Node 22） |
| 外部服务 | 无（不依赖 Postgres/Redis/网络端口） |

本仓库就是插件包根目录（`package.json` 的 `dsh.bundle.patch` 指向 `cordis.patch.yml`）。clone 到本机后任选一种安装：

- **在会话里让插件管理器装（推荐）**：调 `plugin_manager`，`action: install_bundle`，`target: <你 clone 的绝对路径>/dsh-artex-plugin`。
- **命令行**：`dsh plugin --profile <profile> add <你 clone 的绝对路径>\dsh-artex-plugin`。

装完重启 DSH（或让插件层重载），新会话即可看到 `artex_*` 工具。升级只需 `git pull` 后重装同一条命令，profile patch 层的配置不会被覆盖；插件页可随时启停。

---

## 在 DSH 里使用

### 1. 跑一个任务

```
用 artex_run_task 做这件事：把 docs/ 下所有接口文档和实现对齐，找出不一致。
goals: ["列出所有不一致项", "给出每项的修复建议"]
constraints: ["只读，不修改代码"]
max_workers: 3
```

常用入参（`artex_run_task` / `artex_start_task` 共用；其余参数见工具 schema）：

| 参数 | 默认 | 说明 |
|---|---|---|
| `goal` / `goals` | 必填其一 | 单个目标或可核验目标清单（`goalsAgent` 开启时子代理会先细化） |
| `constraints` | — | 最高优先级约束，注入 planner 与每个 worker（允许的主机/网段、禁止操作、只读要求） |
| `mode` | `objective` | `objective` 首个充分突破即收官；`audit` 覆盖最大化，正负结果都写回 |
| `max_workers` / `max_rounds` | 3 / 0 | 并发 worker 数 / 规划轮次上限（0=不限）；`max_workers: 0` 只出一轮规划 |
| `budget_ms` / `max_tokens` | 0 / 0 | 任务墙钟 / token 预算（0=不限），超限先收尾再硬停 |
| `read_only` / `allowed_tools` / `allowed_paths` | false / — / — | 子会话收掉写执行类工具 / 基础工具白名单 / 路径白名单 |
| `allowed_targets` | — | 目标白名单（精确主机/后缀/IPv4/CIDR），越界按 `scope_enforcement` 处置 |
| `artifact_guard` / `injection_guard` | `warn` | 产物执行检测 / 入站内容护栏档位：`warn`/`stop`/`off` |
| `intent_guard` / `canary_tokens` | true / — | 意图审批门 / 蜜标（≥8 字符，命中即停任务） |
| `sandbox_mode` | `off` | `off`/`parse`/`work`/`strict` |
| `engagement` | — | 绑定交战 `.artex/engagements/<id>.json`（授权说明与时间窗） |
| `skill_packs` | — | 内置/自定义打法包（`recon`/`web-audit`/`report` 或 `.artex/skills/<name>.json`） |
| `depth` / `max_tokens_per_intent` | 1 / 0 | worker 深挖档（1–3）/ 单意图 token 上限 |
| `breakthrough_grace_ms` / `confirm` / `campaign` | 30000 / — / — | 突破后兄弟收尾宽限 / 高风险 goal 确认原文 / 战役 id |

**成本量级**：一轮规划 = 一个 planner 子会话，一条意图 = 一个 worker 子会话；3 轮 × 2 条意图约 8 次模型调用，`enableVerifier` 开启后每落一条 finding 多一次。

### 2. 两种模式怎么选

| mode | 目标函数 | 意图类型 | 完成判据 |
|---|---|---|---|
| `objective`（默认） | 首个充分突破 | `pursue`：追一条路径，成功即停；失败写 `outcome=none` 再回溯 | 目标有证据支撑 |
| `audit` | 覆盖最大化 | `enumerate`：逐项验证，命中了也不停，正负结果都写回 | 每个覆盖维度都有证据 |

`objective` 的路径是一棵树：pursue 可带 `path_parent`，路径判死后规划者沿祖先找未尝试 blueprint 并 `artex_promote_intent`；任意 pursue 证明目标后冻结派发、通知兄弟收尾并在 `breakthrough_grace_ms` 后硬停，其事实与发现保留。

### 3. 长任务怎么盯

后台跑（`artex_start_task`）后**不要反复拉全量状态**：

| 想知道 | 用什么 |
|---|---|
| 现在到哪了 | `artex_task_status(task_id)`：有界摘要（默认 ≤4000 字符）+ 全量快照落盘路径 |
| 要更细 / 某节点 | `artex_graph_overview(task_id, facts_limit=30)`；`artex_node_detail(task_id, node_id)`；或直接读落盘文件 |
| 某一步干了什么 | `artex_trace(task_id, query=...)` / `artex_trace(task_id, intent_id, step_ids=[...])` |
| 覆盖缺口 | `artex_coverage_report(task_id)`（audit 收口前必看） |
| 在环纠偏 / 停下来 | `artex_add_hint(task_id, hint)` 立刻唤醒 planner；`artex_stop_task(task_id, mode="stop")`，`mode="pause"` 保留现场后用 `artex_resume_task(task_id, budget_ms)` 续跑 |

### 4. 审批、开关与结果

- **人工审批**：planner 派意图带 `requires_approval: true` 或 worker 调 `artex_request_approval(reason, action)` 挂起本轮，owner 用 `artex_resolve_approval(intent_id, approve|reject, note)` 裁决，批示注入重新派发的 worker 提示词；`pending_approvals` 在状态、态势与报告里可见。拦截门 `approve` 挂起的工具审批用 `artex_resolve_tool_approval`。
- **会话级开关**：`/artex on | off | status` 或点输入框左侧 **🧭 ARTEX chip**。off 后本会话的 `artex_*` 调用被 `tools.guard` 拦下；已在跑的任务不受影响。状态存 `~/.dsh/artex-session-flags.json`，默认开。同一状态经 `POST /api/artex` 暴露给本地消费方（只收回环来源、Host 须为 `localhost`/`127.0.0.1`/`[::1]` 且 Origin 同源，挡 DNS rebinding 与跨站写请求）。
- **结果**：`artex_run_task` 直接返回报告；后台任务由 `artex_task_status` 看摘要与结束原因，收官报告含目标与证据、发现分组（verified/open/rejected/needs_retest）、被中止或判死的路径、覆盖矩阵、成本分解；落盘在 `.artex/tasks/<id>/`。

---

## 工具清单

共 51 个，按「谁能调」分档；越界调用由身份校验拒绝，而不只是提示词劝阻。

| 工具 | 作用 | 可调用角色 |
|---|---|---|
| `artex_run_task` | 前台跑完整编排，返回报告（阻塞） | 所有者 |
| `artex_start_task` | 后台启动，立即返回 task_id | 所有者 |
| `artex_task_status` | 有界状态摘要 + 快照落盘指针；`detail:"full"`、`sections`、`findings_limit`、`max_chars` 可调 | 所有者 / 任务子会话 |
| `artex_stop_task` | `mode=stop` 终止；`mode=pause` 暂停保留现场 | 所有者 |
| `artex_resume_task` | 重挂 paused/stopped 任务续跑（必须重给 `budget_ms`） | 所有者 |
| `artex_add_hint` | 注入战略提示，立刻唤醒 planner | 所有者 |
| `artex_graph_overview` | 态势投影（默认 facts 10；`sections` 过滤；超 `max_chars` 落盘 `overview_latest.json`） | 所有者 / 任务子会话 |
| `artex_node_detail` | 某节点完整内容与证据 | 读权限 |
| `artex_trace` | 列出 work / 关键字检索过程 / 取某几步原文 | 读权限 |
| `artex_list_facts` | 事实游标分页检索（`q`/`before`/`limit`） | 读权限 |
| `artex_get_worker_output` | 取某意图 worker 最终输出 | 读权限 |
| `artex_coverage_report` | 确定性覆盖矩阵（audit 收口前查缺口） | 读权限 |
| `artex_expand_digest` | 展开冷摘要成员事实 | 读权限 |
| `artex_add_intent` | 派意图（≤4；`kind`=pursue/enumerate，`state`=open/blueprint，支持 `depends_on`） | planner |
| `artex_plan` | 一轮结构化计划：`{decision, todos, intents≤12, proofs}` 一次提交 | planner |
| `artex_promote_intent` | 把 blueprint 提升为 open | planner |
| `artex_set_brief` | 整体替换跨轮全局认知 brief | planner |
| `artex_set_todos` | 整体替换跨轮规划待办 | planner |
| `artex_prove_goal` | 用 fact/finding 证明目标（`allow_inferred`/`allow_negative` 需显式放行） | planner |
| `artex_goal_met` | 全局收官（全部目标真正达成时由 planner 调用） | planner |
| `artex_update_goal` | 修改目标文本（重置 open） | owner / planner |
| `artex_delete_goal` | 删除目标（禁止删最后一个目标） | 所有者 |
| `artex_retract_fact` | 撤回事实（留档、不可再作证明，引用它的目标回退 open） | planner |
| `artex_record_fact` | 写回结论（`outcome=found` 必给 evidence） | worker |
| `artex_report_finding` | 登记已验证成果（evidence 硬门；`evidence_refs` 可绑步骤与工件 sha256） | worker / planner |
| `artex_add_resource` | 登记跨任务复用的资源/实体 | worker / planner |
| `artex_record_conflict` | 两条相反结论落成结构化冲突 | worker / analyst / planner |
| `artex_request_approval` | 高风险动作申请人工审批（挂起意图） | worker |
| `artex_resolve_approval` | 裁决待审批意图（approve/reject） | 所有者 |
| `artex_resolve_tool_approval` | 裁决拦截门 `approve` 挂起的工具审批（同 tool+参数 hash 生效） | 所有者 |
| `artex_set_analysis` | 提交独立分析（只读输入，不改 brief） | analyst |
| `artex_retest_finding` | finding 复测闭环（open → verified/rejected/needs_retest） | verifier / planner |
| `artex_exec` | 在任务沙箱里执行命令（`network:target` 受 `allowed_targets` 白名单代理约束） | worker / verifier |
| `artex_parse` | 无网沙箱解析不可信产物，只回文本（Windows AppContainer，Linux/WSL unshare） | worker / verifier |
| `artex_add_assets` | 登记资产（type/key 去重） | worker / planner / verifier / goals |
| `artex_list_assets` | 列本任务资产 + 范围覆盖摘要 | 读权限 |
| `artex_add_task_scope` | 登记任务测试范围（scope 语法同 `allowed_targets`，可含关键字） | owner / planner / goals |
| `artex_list_untested_assets` | 列出范围内尚未被锚定/测过的资产 | 读权限 |
| `artex_list_companies` | 列出公司及范围（分类维度，非授权边界） | 读权限 |
| `artex_add_company_scope` | 新增公司范围规则（域名/IP/CIDR/ICP/关键词）并归因资产 | 所有者 |
| `artex_set_goals` | 追加验收目标 | owner / planner / goals |
| `artex_set_constraints` | 替换任务操作约束 | 所有者 |
| `artex_steer_work` | 给在跑意图注入纠偏指令 | owner / planner |
| `artex_kill_work` | 终止在跑意图 worker（意图记 stopped） | owner / planner |
| `artex_traffic_search` | 在 traffic.jsonl 按关键字/方法/主机/状态码检索 | 读权限 |
| `artex_traffic_get` | 取某条流量完整请求/响应 | 读权限 |
| `artex_get_finding_traffic` | 读取漏洞绑定的流量证据（清单 / 按 binding_id+side+offset 分段读正文） | 读权限 |
| `artex_bind_finding_traffic` | 把核实过的流量引用绑定到漏洞（baseline/proof/verification/supporting） | worker / verifier / 所有者 |
| `artex_list_findings` | 列发现（独立 fid、状态、流量引用） | 读权限 |
| `artex_update_finding_report` | 更新发现正文/等级/证据或绑定流量 | worker / verifier / 所有者 |
| `artex_export_report` | 导出 report.md / report.html / findings.sarif | 所有者 |

五个子会话角色：**goals**（拆目标 + 登记范围，仅任务启动且未显式给 goals 时）、**planner**（每轮新子会话，读态势→判目标→派意图）、**worker**（每条意图一个，边发现边写回）、**analyst**（可选，只读重综合 + `artex_set_analysis`）、**verifier**（`enable_verifier: true`，只读 + 复测/绑流量）。所有者会话可调全部 51 个。

---

## 配置

写在 profile 的 `cordis.patch.yml`（或插件行 config），改完对新会话生效。完整默认值与校验见 `config.js`；下表为常用键。

| 键 | 默认 | 含义 |
|---|---|---|
| `provider` | `spawn` | 子会话 provider：`spawn` 全新上下文 / `fork` 继承 |
| `maxWorkers` / `maxRounds` | 3 / 0 | 并发 worker / 规划轮次上限 |
| `mode` / `viewMode` | `objective` / `hybrid` | 默认任务模式 / 全局视野（`planner` 最省，`analyst` 每轮都跑最贵） |
| `enableVerifier` / `enableHybrid` | false / true | 每条 finding 派复核 / hybrid 总开关 |
| `workerTimeoutMs` / `plannerTimeoutMs` / `budgetMs` | 1200000 / 900000 / 0 | 单 worker / 单轮 planner / 任务总预算（0=不限） |
| `debounceMs` / `heartbeatMs` | 800 / 600000 | 边沿合并窗口 / 巡检间隔 |
| `maxStalls` / `plannerRetries` / `settleGraceMs` / `breakthroughGraceMs` | 2 / 2 / 90000 / 30000 | 空转提醒阈值 / planner 重试 / 收尾宽限 / 突破兄弟宽限 |
| `analystEveryRounds` / `analystFactThreshold` / `analystMaxRuns` / `analystCooldownMs` / `analystTimeoutMs` | 3 / 8 / 4 / 30000 / 180000 | analyst 触发与预算 |
| `isolateWorkdir` / `allowCrossTaskRead` / `saveDebounceMs` | false / false / 500 | 独立工作目录 / 跨角色读取 / 快照合并写 |
| `scopeEnforcement` | `warn` | 目标越界处置：`warn`/`stop`/`off` |
| `artifactGuard` / `injectionGuard` / `intentGuard` | `warn` / `warn` / true | 产物执行检测 / 入站内容护栏 / 意图审批门 |
| `canaryTokens` | `[]` | 蜜标值（≥8 字符），命中即停任务 |
| `redactEvidence` / `gitIgnoreGuard` | true / true | 证据写回脱敏 / 自动补 `.artex/` 到 `.gitignore` |
| `maxTokens` / `maxTokensPerIntent` | 0 / 0 | 任务级 / 意图级 token 预算（0=不限） |
| `requireEngagement` / `goalsAgent` | false / true | 强制绑定交战 / 总是先起 goals 子代理 |
| `trafficRecord` / `trafficBodyLimit` / `trafficMaxLines` | true / 65536 / 5000 | 记录型流量开关 / 正文截断 / 轮转阈值（保留最近 3 份） |
| `interceptRules` | `[]` | PreToolUse 拦截规则：`[{ id, label, pattern, tools?, action: 'warn'\|'stop'\|'approve' }]` |
| `sandbox.mode` / `parseBackend` / `workBackend` / `wslDistro` | `off` / `auto` / `auto` / `Ubuntu-24.04` | 执行沙箱档位与后端 |
| `sandbox.timeoutMs` / `outputBytes` / `pythonPath` | 120000 / 65536 / `''` | 单命令超时 / 输出上限 / AppContainer Python 路径（空=自动探测） |
| `sandbox.memoryLimitMb` / `cpuLimitSeconds` / `processLimit` / `proxyQuota` | 0 / 0 / 0 / 0 | 工作沙箱资源上限与白名单出网配额（0=不限） |

---

## 数据落盘与上下文治理

```
<workspace>/.artex/
  resources.json  assets.json           # 跨任务资源图 / 资产图（含 company、层级 parent_id）
  engagements/<id>.json  skills/<name>.json
  tasks/<taskId>/
    task.json                           # 元数据 + 图状态（goals/intents/hints/todos/stats）
    facts.jsonl  findings.jsonl         # 结论与发现（追加写，超上限压实）
    activity.jsonl                      # 全量过程日志（单卷 64MB 轮转）
    traffic.jsonl  traffic-<ts>.jsonl   # 记录型流量（超 trafficMaxLines 轮转）
    status_latest.json  overview_latest.json   # 最近一次完整快照 / 超限态势投影
```

profile 级另有 `~/.dsh/artex-index.json`（`taskId → cwd` + owner，最多 500 条）与 `~/.dsh/artex-session-flags.json`。

**上下文治理：会话只放指针。** `artex_task_status` 默认有界摘要（≤4000 字符，典型 1–2KB），完整快照尽力写 `status_latest.json`（`detail:"full"` 强制落盘并返回路径+字节数；`sections`/`findings_limit`/`max_chars` 可调）；`artex_graph_overview` 默认 `facts_limit` 10、`max_chars` 6000，超限把完整投影原子写到 `overview_latest.json` 并返回 `{truncated, bytes, file, preview}`。永不裁剪：状态、轮次、goals 达成数、发现数量+标题+severity、`pending_approvals`、结束原因、brief 版本与落盘路径。

长任务还建议调紧 DSH 自身压缩阈值（属 preset/profile 层，写在插件 config 无效）：`compaction-basic` 用 `thresholdRatio: 0.5`、`retainRatio: 0.16`；`tool-result-pruner` 用 `thresholdChars: 4096`、`headChars: 2048`、`tailChars: 512`；模型行按真实窗口显式给 `contextWindow`/`maxTokens`。

---

## 已知边界与排障

- **防线是减速带不是边界**：`allowed_targets` 与 `artifactGuard`/`interceptRules` 都是检测+提醒+可停任务（后者仅扫调用文本，拼装式/编码后载荷可绕过），真正的边界靠 `read_only`/`allowed_tools` 与 DSH 沙箱；`sandbox.mode` 默认 `off`，面向不可信目标请显式设 `work` 或 `strict`。
- audit 的覆盖闭合靠目标证据（约束级而非引擎强制）：看覆盖矩阵与未覆盖项，别只看 `completed`。
- 插件重载清空进程内任务状态（历史快照仍在 `.artex/tasks/<id>/`）；跨会话读取默认关闭。
- `.artex/` 可能含证据原文（主机名、端口、命令输出），不要提交公开仓库——`gitIgnoreGuard` 只是尽力。
- scope 比较先规范化：IDN → punycode、尾点剥掉、`userinfo@` 取真实 host、`[::ffff:8.8.8.8]` 归一 IPv4、IPv6 支持 `/prefix`；`isPrivateTarget` 把 `::1`、`fc00::/7`、`fe80::/10`、`ff00::/8` 与映射回环当内网。`evidence_refs` 工件按 realpath 校验并核对 ino/dev，符号链接/junction 指向工作区外直接拒收；`artex_parse` 暂存复制前后复核源文件身份。
- 子会话工具边界由 `tools.guard` 入口执行：planner/analyst 保留 `artex_*` 白名单 + 基础宿主工具（planner: read/glob/grep/bash/terminal*/write/edit/apply_patch；analyst: read/glob/grep）；**所有子会话禁用 `ask_user_question`/`present`/`send_message`/`subagent` 等交互与会话控制工具**（工具仍出现在目录里可见，但调用被拒，是能力降级不是漏洞）。

| 现象 | 先查 |
|---|---|
| 看不到 `artex_*` 工具 | 插件是否安装并启用；profile 是否重启过；会话是否被 `/artex off` 关掉 |
| 任务起了但不动 | `artex_task_status` 看 `pending_approvals` 与结束原因；`artex_trace` 看子会话是否报错 |
| 子会话什么都没干 | 检查 `allowed_tools` / `read_only` 是否把需要的工具收掉了 |
| 反复跑同一条命令 | 让 planner 先 `artex_trace(query=...)`；或收紧 `constraints` |
| 越跑越贵 | 设 `budget_ms` / `max_tokens` / `maxTokensPerIntent`；`view_mode:"planner"` 省掉 analyst |
| 状态输出被截断 | 预期行为；读 `status_latest.json` 全文 |

---

## 开发与测试

```
index.js / engine.js       插件入口、任务生命周期、注册表与存储
scheduler.js / runner.js   主循环、规划轮、派发 worker、子会话 spawn/等待/中断
model.js / store.js / views.js / reporting.js / report.js   领域模型、快照存储、角色视图、状态与报告
graph-ops.js / graph.js    图操作与双图门面
policy.js / config.js      TOOL_NAMES + 角色白名单；默认值与 normalizeConfig
guard.js / defense.js / intercept-gate.js   防线规则与拦截门判定
assets.js / traffic.js / evidence.js       资产图、记录型流量、证据引用校验
tools/*.js                 工具实现（control / read / planner / worker / analysis / parity）
tools/status-format.js     上下文治理：摘要渲染、原子写、输出硬上限
sandbox/                   AppContainer / WSL 后端、白名单代理与失败即停
prompts.js / session-indexer.js / usage.js / view-api.js / command.js / client.js / flags.js
```

```bash
# 14 项 smoke（npm test 串起全部；无需真实模型，子会话是脚本化假实现）
node test/graph-smoke.mjs  engine-smoke.mjs  modes-smoke.mjs  persistence-smoke.mjs
node test/security-smoke.mjs  audit-regressions-smoke.mjs  status-output-smoke.mjs
node test/view-api-smoke.mjs  roadmap-smoke.mjs  hardening-smoke.mjs
node test/parity-smoke.mjs  content-guard-smoke.mjs  defense-smoke.mjs  sandbox-smoke.mjs
node test/prompt-size.mjs                               # 提示词体积基准（npm run bench）
ARTEX_SANDBOX_IT=1 node test/sandbox-integration.mjs    # 真起 AppContainer/WSL（本机专用）
```

CI 在 push 与 PR 上跑 Node 22。各测试文件覆盖：图内核/视图/schema；完整闭环与 stop 守卫；objective/audit 与证明轮；分片与回填；读 ACL 与配置归一化；审计回归；上下文治理；只读 service；防线/审计/能力/运营回归；产物检测/蜜标/意图审批；拦截门/资产图/流量证据回归；入站内容护栏；防御信号/目标分诊/违例契约；沙箱配置与 fail-closed。

---

## 版本发布说明

各版本的变更、兼容性调整与修复记录见 [CHANGELOG.md](CHANGELOG.md)。

---

## 使用边界与许可

本项目是**编排框架**：不含扫描器、exploit 或攻击载荷；真正干活的是宿主提供的工具，**模型生成的每条命令都以你的身份、在你的权限下执行**。

可以用于：自有或已获书面授权的系统与代码仓库；自建靶场、CTF、隔离虚拟机；对自己项目的只读审计与一致性核对。

不得用于：未授权对第三方系统做探测/枚举/利用/取数；绕过访问控制或规避审计；违反法律法规、云服务商条款或组织安全策略的行为。

责任划分：使用后果由使用者承担；软件按 MIT「按原样」提供，不附带担保。**模型会出错**——它可能把「看起来像」当成「已验证」，也可能生成不可逆命令；执行前请复核，尽量在只读或一次性环境里跑。实践建议：用 `constraints` 写死允许的网段/主机与禁止操作；用 `budget_ms`、`max_rounds`、`max_workers` 控规模；生产环境先 dry-run；需要可核对结论时用 `mode:"audit"` 并读覆盖矩阵。

---

MIT © 见 [LICENSE](LICENSE)。上游项目：[ARTEX](https://github.com/Autumn-27/ARTEX)；宿主：[DeepSeek Harness](https://github.com/deepseek-ai/deepseek-harness)。
