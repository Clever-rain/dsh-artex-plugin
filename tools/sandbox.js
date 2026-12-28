/**
 * 沙箱工具组：artex_exec / artex_parse。
 *
 * 这两个工具是沙箱启用后 worker 唯一的执行入口。宿主 shell 已被 tools.guard 拒绝，
 * 所以"能跑什么"由这里决定：工作命令进 unshare/AppContainer，解析只进无网沙箱。
 */

import { isAbsolute, join, relative, resolve as resolvePath, sep } from 'node:path'
import { mkdirSync, realpathSync } from 'node:fs'

import { artifact, describe, integer, requireRole, resolve, liveRuntime } from '../tools-shared.js'
import { sandboxExecDenial } from '../intercept-gate.js'

/** 把沙箱执行结果整理成模型可读文本（输出已在沙箱层截断）。 */
function formatRun({ backend, code, out, err, ms, timeout, proxy }) {
  const lines = [`[sandbox backend=${backend} exit=${code} ${ms}ms${timeout ? ' 超时' : ''}]`]
  if (proxy) lines.push(`egress: allowed=${proxy.allowed} denied=${proxy.denied}`)
  lines.push('stdout:')
  lines.push(out?.trim() ? out.trimEnd() : '（空）')
  if (err?.trim()) {
    lines.push('stderr:')
    lines.push(err.trimEnd())
  }
  return lines.join('\n')
}

/**
 * 解析 artifact 路径并限制在任务允许的根内（v1.4 修复 N45）。
 * 允许根：任务 cwd、任务 outDir、outDir/sandbox-work。用 realpath 防符号链接跳出；
 * 越界直接拒绝——沙箱不能成为"指定任意宿主文件让解析命令读回"的入口。
 */
function resolveArtifactPath(task, raw) {
  const roots = [task.cwd, task.outDir, join(task.outDir, 'sandbox-work')]
    .filter(Boolean)
    .map((root) => {
      const abs = resolvePath(root)
      try { return realpathSync(abs) } catch { return abs }
    })
  const candidate = isAbsolute(raw) ? raw : resolvePath(task.cwd, raw)
  let resolved = candidate
  try { resolved = realpathSync(candidate) } catch { /* 不存在时按字面路径判 */ }
  const inside = roots.some((root) => {
    const rel = relative(root, resolved)
    return rel === '' || (!rel.startsWith('..' + sep) && rel !== '..' && !isAbsolute(rel))
  })
  if (!inside) {
    throw new Error(`artifact 必须位于任务工作区或任务目录内（允许根：${roots.join(' / ')}）：${raw}`)
  }
  return resolved
}

/** 任务的工作目录：沙箱里 bind 成可写工作区。 */
function workDirOf(task) {
  const dir = join(task.outDir, 'sandbox-work')
  mkdirSync(dir, { recursive: true })
  return dir
}

export function sandboxTools({ engine }) {
  return [
    artifact({
      name: 'artex_exec',
      description: `沙箱执行：在任务沙箱里跑一条命令（宿主 shell 已被收掉，这是唯一的执行入口）。

- \`network:"target"\`：只能访问任务 allowed_targets 里的主机，其余连接被白名单代理拒掉并记日志；
- \`network:"none"\`：完全无网（默认）。
- 工作目录是任务目录下的 sandbox-work，命令的 stdout/stderr 截断后返回。
- 沙箱未启用（sandbox.mode=off/parse）或后端不可用时直接报错，不会回退到宿主执行。
适用：目标探测、服务交互、写 PoC 脚本。解析不可信产物请用 artex_parse，不要在这里 import/pickle。`,
      parameters: {
        type: 'object',
        properties: {
          command: describe('要执行的命令（在沙箱里跑，不是宿主 shell）'),
          network: { type: 'string', enum: ['target', 'none'], description: 'target=允许目标资产（白名单代理）；none=完全无网（默认）' },
          timeout_ms: integer('可选：单条命令超时（毫秒），默认取插件配置'),
          task_id: describe('可选：任务 id；worker/verifier 省略时用自己领到的任务'),
        },
        required: ['command'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['worker', 'verifier'])
        const rt = liveRuntime(engine, task)
        const mode = engine.sandboxMode ? engine.sandboxMode(task) : engine.sandbox?.mode
        if (!engine.sandbox || mode === 'off' || mode === 'parse') {
          throw new Error('本任务未启用工作沙箱（sandbox.mode 需要 work 或 strict）；宿主执行工具已被收掉，不能退回宿主执行')
        }
        // 沙箱执行入口的防线扫描：scope / 产物执行特征 / 蜜标（interceptRules 由 tools.guard 先判）。
        const denial = sandboxExecDenial(engine, rt, role, 'artex_exec', `artex_exec ${JSON.stringify(args)}`)
        if (denial) throw new Error(denial)
        const work = workDirOf(task)
        const auditPath = join(task.outDir, 'sandbox-audit.jsonl')
        const allow = Array.isArray(task.policy?.allowedTargets) ? task.policy.allowedTargets : []
        const result = await engine.sandbox.exec({
          command: String(args.command),
          work,
          network: args.network === 'target' ? 'target' : 'none',
          allow,
          timeoutMs: Number(args.timeout_ms) || undefined,
          taskId: task.id,
          mode,
          auditPath,
        })
        engine.recordSandboxUsage?.(task, result.usage, auditPath)
        // 沙箱内出网走白名单代理（无 MITM）：把审计记录里的连接元数据导入 traffic.jsonl，让流量证据也覆盖沙箱路径。
        if (engine.config?.trafficRecord !== false && args.network === 'target') {
          try {
            const { importSandboxAudit, maybeArchiveTraffic } = await import('../traffic.js')
            importSandboxAudit(task, auditPath)
            maybeArchiveTraffic(task, engine.config?.trafficMaxLines || 5000)
          } catch (error) { engine.logger?.warn?.(`[artex] sandbox traffic import failed: ${error?.message || error}`) }
        }
        engine.addActivity(rt, {
          intentId: role?.intentId,
          worker: 'worker',
          kind: 'step',
          tool: 'artex_exec',
          summary: `沙箱执行：${String(args.command).slice(0, 120)}`,
          detail: formatRun(result),
          isError: result.code !== 0,
        })
        return formatRun(result)
      },
    }),

    artifact({
      name: 'artex_parse',
      description: `一次性解析不可信产物：在无网、无凭据的沙箱里跑一条解析命令，只回文本。

- Windows 用 AppContainer（无 internetClient、读不到用户目录），产物会先复制进隔离目录；
  容器里 dir / vol 读不到卷信息会报 Access is denied，列目录用 for %%i in (*) do @echo %%~nxi；
- Linux/WSL 用 \`unshare\` 命名空间，产物只读 bind 进 /tmp/artex/in/artifact。
- \`/tmp/artex/in/artifact\`（Windows 下是复制后的路径）就是待解析文件；解析结果只回 stdout/stderr，
  写出的其它文件不回传，也不挂回工作区。
- 默认命令只列文件信息；要读 pickle opcode / pyc 头 / zip 目录，自己在 command 里写，但**不要 import 它**。`,
      parameters: {
        type: 'object',
        properties: {
          artifact: describe('待解析文件路径（绝对路径，或相对任务 cwd）'),
          command: describe('解析命令；Linux 默认 ls -l + file，Windows 默认 dir /b'),
          timeout_ms: integer('可选：解析超时（毫秒）'),
          task_id: describe('可选：任务 id'),
        },
        required: ['artifact'],
        additionalProperties: false,
      },
      async execute(args, exec) {
        const { agent, role, task } = await resolve(engine, exec, args.task_id)
        requireRole(agent, role, task, ['worker', 'verifier'])
        const rt = liveRuntime(engine, task)
        const mode = engine.sandboxMode ? engine.sandboxMode(task) : engine.sandbox?.mode
        if (!engine.sandbox || mode === 'off') {
          throw new Error('本任务未启用沙箱（sandbox.mode=off）；请让 owner 以 parse/work/strict 模式启动任务')
        }
        const raw = String(args.artifact || '').trim()
        if (!raw) throw new Error('artifact 不能为空')
        const parseDenial = sandboxExecDenial(engine, rt, role, 'artex_parse', `artex_parse ${JSON.stringify(args)}`)
        if (parseDenial) throw new Error(parseDenial)
        const path = resolveArtifactPath(task, raw)
        const result = await engine.sandbox.parse({
          artifact: path,
          command: args.command ? String(args.command) : undefined,
          timeoutMs: Number(args.timeout_ms) || undefined,
          mode,
        })
        engine.addActivity(rt, {
          intentId: role?.intentId,
          worker: 'worker',
          kind: 'step',
          tool: 'artex_parse',
          summary: `沙箱解析：${raw.slice(0, 120)}`,
          detail: formatRun(result),
          isError: result.code !== 0,
        })
        return formatRun(result)
      },
    }),
  ]
}
