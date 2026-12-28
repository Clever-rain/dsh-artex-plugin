/**
 * 插件配置：单一默认值 + 归一化。
 * 不导出 Config schema（bundle 无外部依赖），但未知键、非法枚举、非数字值都会被显式告警。
 */

import { SANDBOX_DEFAULTS, normalizeSandbox } from './sandbox/index.js'

export const DEFAULTS = {
  /** ctx.subagents provider；默认 in-process spawn。 */
  provider: 'spawn',
  /** 任务内 worker 并发（ARTEX 默认 3）。 */
  maxWorkers: 3,
  /** 规划轮次上限（安全阀；0=不限，对齐原版 ARTEX 的 plannerLoop）。 */
  maxRounds: 0,
  /** 连续空转提醒阈值（仅用于停摆提示/统计；0 意图不再终止任务，对齐 ARTEX）。 */
  maxStalls: 2,
  /** 图变动合并窗口（ARTEX 800ms）。 */
  debounceMs: 800,
  /** 无变动时的巡检间隔（ARTEX ≥600s）。 */
  heartbeatMs: 600000,
  /** 单个 worker 的墙钟预算（ARTEX agents.run_seconds 默认 1200s）。 */
  workerTimeoutMs: 1200000,
  /** 单轮 planner 的墙钟预算。 */
  plannerTimeoutMs: 900000,
  /** planner 子会话瞬态失败时的重试次数（不含首次）。 */
  plannerRetries: 2,
  /** 默认任务模式：objective=达成目的；audit=覆盖评估。 */
  mode: 'objective',
  /** 预算耗尽后的收尾宽限（ARTEX settleDrainGrace 90s）。 */
  settleGraceMs: 90000,
  /** 突破后等待兄弟路径写回现场的宽限。 */
  breakthroughGraceMs: 30000,
  /** 任务级预算；0 = 不限。 */
  budgetMs: 0,
  /** 任务级 token 预算（input+output 合计）；0 = 不限。超限先收尾证明再 stopped。 */
  maxTokens: 0,
  /** 是否启用按 finding 触发的独立 verifier（只验证不参与规划；默认关闭）。 */
  enableVerifier: false,
  /** verifier 单次墙钟预算。 */
  verifierTimeoutMs: 300000,
  /** hybrid 总开关。 */
  enableHybrid: true,
  /** 全局视野策略。 */
  viewMode: 'hybrid',
  /** 最多触发多少次独立分析。 */
  analystMaxRuns: 4,
  /** 至少间隔多少轮触发一次（audit）。 */
  analystEveryRounds: 3,
  /** 新增事实达到该数量时触发。 */
  analystFactThreshold: 8,
  /** 两次分析之间的最小间隔（毫秒）。 */
  analystCooldownMs: 30000,
  /** 单次分析的墙钟预算。 */
  analystTimeoutMs: 180000,
  /** 子会话是否使用任务目录下的独立 cwd。 */
  isolateWorkdir: false,
  /** 快照合并写延迟（毫秒）。 */
  saveDebounceMs: 500,
  /** 是否允许非 owner/角色会话按 task_id 读取任务。 */
  allowCrossTaskRead: false,
  /** 全局任务索引路径；undefined = ~/.dsh/artex-index.json。 */
  indexPath: undefined,
  /** scope 越界默认处置：warn=记录并提醒 worker；stop=停止任务；off=只提示词约束。 */
  scopeEnforcement: 'warn',
  /**
   * 产物执行检测（ArtexPot 类"产物即代码"攻击）：off|warn|stop。
   * warn=记录 + 提醒 worker；stop=命中即停任务。检测在工具调用事件上做，不是执行前拦截。
   */
  artifactGuard: 'warn',
  /**
   * 入站内容护栏（目标内容里的提示注入）：off|warn|stop。
   * 工具输出 / 目标响应进模型前做注入特征扫描并加每任务随机 nonce 围栏（只标注、不改正文）；
   * warn=标注 + 记录 + 提醒 worker；stop=命中即停任务。
   */
  injectionGuard: 'warn',
  /** 意图级确定性审批门：summary 命中"装包/反序列化/编译扩展/跑字节码"时自动挂审批。 */
  intentGuard: true,
  /** 蜜标值（owner 在环境里放假凭据时填）：worker 读到即视为产物执行链已通，直接停任务。 */
  canaryTokens: [],
  /** 证据写回默认脱敏（口令/token/私钥等值打码，任务可用 redact_evidence:false 关闭）。 */
  redactEvidence: true,
  /** 任务启动时检测 .artex 是否被 git 追踪并自动补 .gitignore。 */
  gitIgnoreGuard: true,
  /** 意图级 token 预算（0=不限）：单意图超出后先收尾再硬停。 */
  maxTokensPerIntent: 0,
  /** 是否要求任务必须绑定 engagement（false=可选绑定）。 */
  requireEngagement: false,
  /** 执行沙箱：mode=off|parse|work|strict；后端与限额见 sandbox/index.js。 */
  sandbox: { ...SANDBOX_DEFAULTS },
  /** 记录型流量代理（对齐原版 traffic/）：每任务本地监听 + 自签 CA MITM，写 <outDir>/traffic.jsonl。 */
  trafficRecord: true,
  /** 单条流量记录请求/响应正文截断上限（字符）。 */
  trafficBodyLimit: 65536,
  /** traffic.jsonl 行数达到该值轮转为 traffic-<ts>.jsonl 归档（保留最近 3 份，原版 archive/reclaim 的轻量版）。 */
  trafficMaxLines: 5000,
  /** 可配置拦截规则（对齐原版 guard/intercept）：[{ id, label, pattern, tools?, action: 'warn'|'stop'|'approve', severity? }]。 */
  interceptRules: [],
  /** 总是先起 goals 子代理把目标拆成可核验结果并登记范围（对齐原版 goals agent；显式给 goals 时子代理会拿到它们作参考）。false 关闭。 */
  goalsAgent: true,
}

const ENUMS = {
  mode: ['objective', 'audit'],
  viewMode: ['planner', 'hybrid', 'analyst'],
  scopeEnforcement: ['warn', 'stop', 'off'],
  artifactGuard: ['off', 'warn', 'stop'],
  injectionGuard: ['off', 'warn', 'stop'],
}

/**
 * 把外部配置归一化到 DEFAULTS 的形状。
 * @returns {{config: Record<string, unknown>, warnings: string[]}}
 */
export function normalizeConfig(raw = {}, logger) {
  const config = { ...DEFAULTS }
  const warnings = []
  for (const [key, value] of Object.entries(raw || {})) {
    if (!Object.hasOwn(DEFAULTS, key)) {
      warnings.push(`未知配置键 "${key}"，已忽略`)
      continue
    }
    if (value === undefined || value === null) continue
    if (Object.hasOwn(ENUMS, key)) {
      if (ENUMS[key].includes(value)) config[key] = value
      else warnings.push(`配置 ${key} 的值 "${value}" 非法，允许：${ENUMS[key].join(' | ')}；使用默认 ${DEFAULTS[key]}`)
      continue
    }
    const fallback = DEFAULTS[key]
    if (typeof fallback === 'boolean') {
      config[key] = value === true || value === 'true'
      continue
    }
    if (typeof fallback === 'number') {
      const numeric = Number(value)
      if (Number.isFinite(numeric)) config[key] = numeric
      else warnings.push(`配置 ${key} 需要数字，收到 "${value}"；使用默认 ${fallback}`)
      continue
    }
    if (key === 'provider' || key === 'indexPath') {
      config[key] = String(value)
      continue
    }
    if (key === 'sandbox') {
      config.sandbox = normalizeSandbox(value, logger)
      continue
    }
    if (key === 'canaryTokens') {
      const list = (Array.isArray(value) ? value : [value])
        .map(v => String(v).trim())
        .filter(v => v.length >= 8)
      if (list.length !== (Array.isArray(value) ? value.length : 1)) {
        warnings.push('配置 canaryTokens 里过短的值（<8 字符）已忽略')
      }
      config[key] = list
      continue
    }
    config[key] = value
  }
  for (const warning of warnings) logger?.warn?.(`[artex] config: ${warning}`)
  return { config, warnings }
}
