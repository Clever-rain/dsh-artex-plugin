/**
 * finding ↔ 原始证据绑定：工件哈希与步骤校验。
 *
 * 目的：finding 的 evidence 不再只是自由文本——可以锚定
 * 过程库步骤（activity id）与磁盘工件（含 sha256），
 * prove_goal / retest / 报告时可下钻到"哪一步、哪个文件"得出该结论。
 */

import { createHash } from 'node:crypto'
import { open, realpath, stat } from 'node:fs/promises'
import { isAbsolute, relative, resolve, sep } from 'node:path'

/** 单工件哈希读取上限：更大的文件只给大小不给哈希（避免为算哈希读爆内存）。 */
const MAX_HASH_BYTES = 64 * 1024 * 1024

/** candidate 是否在 root 之内（按路径分段比较，避免 root 前缀误判）。 */
function isInside(root, candidate) {
  const rel = relative(root, candidate)
  return rel === '' || (!rel.startsWith(`..${sep}`) && rel !== '..' && !isAbsolute(rel))
}

/**
 * 打开并校验工件：先打开拿 fd，再解析真实路径并核对 ino/dev 一致。
 * 顺序刻意是 open → realpath → stat：这样"路径在检查之后被换成指向外面的符号链接/junction"
 * 会表现为真实路径越界，或打开的文件与真实路径文件 ino/dev 不一致，两种都拒收。
 * （旧实现先 stat 再 open，且完全是词法前缀检查，静态 junction 就能把外部文件读出来。）
 */
async function openVerifiedArtifact(root, rawPath) {
  const abs = resolve(root, rawPath)
  if (!isInside(root, abs)) throw new Error(`evidence_refs 工件必须位于任务工作区内：${rawPath}`)
  let handle
  try {
    handle = await open(abs, 'r')
  } catch (error) {
    if (error?.code === 'ENOENT') throw new Error(`evidence_refs 工件不存在或不是文件：${rawPath}`)
    throw error
  }
  let real
  try {
    const opened = await handle.stat({ bigint: true })
    if (!opened.isFile()) throw new Error(`evidence_refs 工件不存在或不是文件：${rawPath}`)
    real = await realpath(abs)
    if (!isInside(root, real)) throw new Error(`evidence_refs 工件必须位于任务工作区内：${rawPath}（真实路径指向工作区外）`)
    const info = await stat(real, { bigint: true })
    if (!info.isFile() || info.dev !== opened.dev || info.ino !== opened.ino) {
      throw new Error(`evidence_refs 工件在校验期间发生变化，已拒收：${rawPath}`)
    }
    return { handle, opened }
  } catch (error) {
    await handle.close().catch(() => undefined)
    throw error
  }
}

/**
 * 校验并固化工件引用。
 * @param {string} cwd 任务工作区（工件必须落在 cwd 之内，防任意路径读取）
 * @param {Array<{path:string, note?:string}>} artifacts
 * @returns {Promise<Array<{path:string, note:string, sha256?:string, bytes:number}>>}
 */
export async function bindArtifacts(cwd, artifacts) {
  const out = []
  const lexicalRoot = resolve(cwd)
  const root = await realpath(lexicalRoot).catch(() => lexicalRoot)
  for (const item of Array.isArray(artifacts) ? artifacts : []) {
    const rawPath = String(item?.path ?? '').trim()
    if (!rawPath) throw new Error('evidence_refs.artifacts[].path 不能为空')
    const { handle, opened } = await openVerifiedArtifact(root, rawPath)
    const size = Number(opened.size)
    const entry = {
      path: rawPath,
      note: item?.note ? String(item.note).slice(0, 200) : '',
      bytes: size,
    }
    try {
      if (size <= MAX_HASH_BYTES) {
        const hash = createHash('sha256')
        const buffer = Buffer.alloc(size)
        let total = 0
        while (total < size) {
          const { bytesRead } = await handle.read(buffer, total, size - total, total)
          if (bytesRead <= 0) break
          total += bytesRead
        }
        if (total > 0) hash.update(buffer.subarray(0, total))
        entry.bytes = total
        entry.sha256 = hash.digest('hex')
      } else {
        entry.sha256 = undefined
        entry.note = `${entry.note}${entry.note ? ' ' : ''}(超过 64MB，未计算哈希)`
      }
    } finally {
      await handle.close().catch(() => undefined)
    }
    out.push(entry)
  }
  return out
}

/**
 * 校验步骤引用：activity id 必须真实存在于本任务过程库。
 * @returns {number[]} 归一化后的步骤 id
 */
export function bindSteps(task, steps) {
  const ids = [...new Set((Array.isArray(steps) ? steps : []).map(Number).filter(n => Number.isFinite(n) && n > 0))]
  if (ids.length === 0) return []
  const existing = new Set((Array.isArray(task.activities) ? task.activities : []).map(a => Number(a.id)))
  const missing = ids.filter(id => !existing.has(id))
  if (missing.length > 0) {
    throw new Error(`evidence_refs.steps 引用了不存在的过程步骤：${missing.map(id => `#${id}`).join(' ')}（用 artex_trace 查本任务的 step_id）`)
  }
  return ids
}
