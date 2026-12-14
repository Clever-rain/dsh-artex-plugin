/**
 * 资产图与任务范围（对齐原版 ARTEX 的 assets / task_scope / anchors / 覆盖度）。
 *
 * 原版在 Postgres 里维护全局资产图（root_domain/subdomain/ip/service/app/endpoint）；
 * DSH 插件没有数据库，这里做"每任务资产表"：
 *   - task.assets: [{ id, type, key, name, attrs, createdAt }]，按 (type, key) 去重；
 *   - task.taskScope: [{ id, raw, entry|keyword, createdAt }]，scope 语法与 guard.js 一致
 *     （精确主机 / *.后缀 / IPv4 / CIDR），无法解析为 scope 的按关键字匹配 name/key；
 *   - anchors: intent.assetIds / fact.assetIds / finding.assetIds 指向资产 id（原版 exploration_anchors）；
 *   - 覆盖：范围内资产是否被 done 意图/事实/发现锚定过 → tested / untested。
 * 跨任务共享仍由 resources.json 负责，这里只服务本任务规划与覆盖判定。
 */

import { normalizeScopeEntry, matchScopeEntry } from './guard.js'
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { join } from 'node:path'

export const ASSET_TYPES = ['root_domain', 'subdomain', 'ip', 'service', 'app', 'endpoint', 'other']

function nextId(task, field) {
  const seqKey = field === 'taskScope' ? 'scopeSeq' : 'assetSeq'
  task[seqKey] = (Number(task[seqKey]) || 0) + 1
  return task[seqKey]
}

function normalizeIds(list) {
  return [...new Set((Array.isArray(list) ? list : []).map(Number).filter(n => Number.isInteger(n) && n > 0))]
}

export function assetKeyOf(type, key, name) {
  return String(key ?? name ?? '').trim().toLowerCase()
}

/** 登记资产（去重键 type+key）；返回 [{ id, created, asset }]。 */
export function addAssets(task, items = []) {
  if (!Array.isArray(task.assets)) task.assets = []
  if (!task.stats) task.stats = {}
  const out = []
  for (const raw of items) {
    const type = ASSET_TYPES.includes(raw?.type) ? raw.type : 'other'
    const name = String(raw?.name ?? raw?.key ?? '').trim()
    const key = assetKeyOf(type, raw?.key, name)
    if (!key) continue
    const existing = task.assets.find(a => a.type === type && a.key === key)
    if (existing) {
      out.push({ id: existing.id, created: false, asset: existing })
      continue
    }
    const asset = {
      id: nextId(task, 'assets'),
      type,
      key,
      name: name || key,
      attrs: raw?.attrs && typeof raw.attrs === 'object' ? raw.attrs : undefined,
      createdAt: Date.now(),
    }
    task.assets.push(asset)
    task.stats.assets = (task.stats.assets || 0) + 1
    out.push({ id: asset.id, created: true, asset })
  }
  return out
}

export function listAssets(task, query = {}) {
  const q = String(query.q ?? '').trim().toLowerCase()
  const type = query.type ? String(query.type) : undefined
  return (Array.isArray(task.assets) ? task.assets : []).filter(a => {
    if (type && a.type !== type) return false
    if (!q) return true
    return `${a.name}\n${a.key}\n${JSON.stringify(a.attrs || {})}`.toLowerCase().includes(q)
  })
}

/** 登记任务范围条目；scope 语法解析失败时退化为关键字（匹配资产 name/key）。 */
export function addTaskScope(task, patterns = []) {
  if (!Array.isArray(task.taskScope)) task.taskScope = []
  const out = []
  for (const raw of patterns) {
    const text = String(raw ?? '').trim()
    if (!text) continue
    const dup = task.taskScope.find(s => s.raw.toLowerCase() === text.toLowerCase())
    if (dup) { out.push({ id: dup.id, created: false, scope: dup }); continue }
    const entry = normalizeScopeEntry(text)
    const scope = entry
      ? { id: nextId(task, 'taskScope'), raw: text, kind: 'scope', entry, createdAt: Date.now() }
      : { id: nextId(task, 'taskScope'), raw: text, kind: 'keyword', keyword: text.toLowerCase(), createdAt: Date.now() }
    task.taskScope.push(scope)
    out.push({ id: scope.id, created: true, scope })
  }
  return out
}

export function scopeMatchesAsset(scope, asset) {
  if (!scope || !asset) return false
  if (scope.kind === 'keyword') {
    return `${asset.name}\n${asset.key}`.toLowerCase().includes(scope.keyword)
  }
  return matchScopeEntry([scope.entry], asset.key) || matchScopeEntry([scope.entry], asset.name)
}

/** 资产是否已被锚定过：有 done 意图 / 事实 / 发现引用它（anchors）。 */
export function assetTestedIds(task) {
  const tested = new Set()
  for (const i of task.intents || []) {
    if (i.state === 'done' || i.state === 'failed' || i.state === 'exhausted') {
      for (const id of i.assetIds || []) tested.add(Number(id))
    }
  }
  for (const f of task.facts || []) for (const id of f.assetIds || []) tested.add(Number(id))
  for (const f of task.findings || []) for (const id of f.assetIds || []) tested.add(Number(id))
  return tested
}

/** 范围内资产（taskScope 为空时视为"未声明范围"，返回全部资产并标注 in_scope=false 语义）。 */
export function inScopeAssets(task) {
  const assets = Array.isArray(task.assets) ? task.assets : []
  const scope = Array.isArray(task.taskScope) ? task.taskScope : []
  if (scope.length === 0) return assets.map(a => ({ asset: a, inScope: false }))
  return assets
    .filter(a => scope.some(s => scopeMatchesAsset(s, a)))
    .map(a => ({ asset: a, inScope: true }))
}

export function untestedAssets(task) {
  const tested = assetTestedIds(task)
  const scope = Array.isArray(task.taskScope) ? task.taskScope : []
  if (scope.length === 0) return []
  return inScopeAssets(task)
    .filter(({ asset }) => !tested.has(asset.id))
    .map(({ asset }) => ({
      id: asset.id,
      type: asset.type,
      key: asset.key,
      name: asset.name,
    }))
}

/** 资产覆盖度：范围内资产 / 已测 / 未测。 */
export function assetCoverage(task) {
  const scope = Array.isArray(task.taskScope) ? task.taskScope : []
  const total = Array.isArray(task.assets) ? task.assets.length : 0
  if (scope.length === 0) {
    return { scope_declared: false, total_assets: total, in_scope: 0, tested: 0, untested: 0, pct: undefined }
  }
  const testedIds = assetTestedIds(task)
  const scoped = inScopeAssets(task)
  const tested = scoped.filter(({ asset }) => testedIds.has(asset.id)).length
  const untested = scoped.length - tested
  return {
    scope_declared: true,
    total_assets: total,
    in_scope: scoped.length,
    tested,
    untested,
    pct: scoped.length > 0 ? Math.round((tested / scoped.length) * 100) : 100,
  }
}

/** 把 asset_ids 归一化并校验存在性；不存在返回 errors。 */
export function validateAssetIds(task, ids) {
  const wanted = normalizeIds(ids)
  const known = new Set((task.assets || []).map(a => a.id))
  const missing = wanted.filter(id => !known.has(id))
  return { ids: wanted.filter(id => known.has(id)), missing }
}

export function normalizeAssetIdList(ids) {
  return normalizeIds(ids)
}

/* ------------------------------------------- 全局资产图（原版资产图 + 公司维度） */

/** 跨任务资产库：<cwd>/.artex/assets.json（{ counter, assets, companies }）。 */
export class AssetStore {
  constructor(rootDir) {
    this.dir = join(rootDir, '.artex')
    this.path = join(this.dir, 'assets.json')
    this.counter = 0
    this.assets = []
    this.companies = []
    this.loaded = false
    this.loadPromise = undefined
    this.saving = Promise.resolve()
    this.lastError = undefined
  }

  async load() {
    if (!this.loadPromise) {
      this.loadPromise = (async () => {
        try {
          const raw = JSON.parse(await readFile(this.path, 'utf8'))
          this.counter = Number(raw.counter) || 0
          this.assets = Array.isArray(raw.assets) ? raw.assets : []
          this.companies = Array.isArray(raw.companies) ? raw.companies : []
        } catch (error) {
          if (error?.code !== 'ENOENT') this.lastError = error
        } finally {
          this.loaded = true
        }
      })()
    }
    return this.loadPromise
  }

  save() {
    this.saving = this.saving.then(async () => {
      try {
        await mkdir(this.dir, { recursive: true })
        const tmp = `${this.path}.tmp-${process.pid}-${Date.now()}`
        await writeFile(tmp, JSON.stringify({ counter: this.counter, assets: this.assets, companies: this.companies }, null, 2), 'utf8')
        await rename(tmp, this.path)
      } catch (error) {
        this.lastError = error
      }
    })
    return this.saving
  }

  /** 登记/更新全局资产；按 (company,type,key) 去重。 */
  async upsert(items = [], taskId) {
    await this.load()
    const out = []
    for (const raw of items) {
      const type = String(raw?.type || 'other').toLowerCase()
      const company = String(raw?.company || 'default').trim() || 'default'
      const name = String(raw?.name ?? raw?.key ?? '').trim()
      const key = String(raw?.key ?? name).trim().toLowerCase()
      if (!key) continue
      const existing = this.assets.find(a => a.company === company && a.type === type && a.key === key)
      if (existing) {
        if (raw?.attrs && typeof raw.attrs === 'object') existing.attrs = { ...(existing.attrs || {}), ...raw.attrs }
        if (name && existing.name !== name) existing.name = name
        existing.updatedAt = Date.now()
        if (taskId && !existing.tasks.includes(taskId)) existing.tasks.push(taskId)
        out.push({ id: existing.id, created: false, asset: existing })
        continue
      }
      this.counter += 1
      const asset = {
        id: this.counter,
        company,
        type,
        key,
        name: name || key,
        attrs: raw?.attrs && typeof raw.attrs === 'object' ? raw.attrs : undefined,
        tasks: taskId ? [taskId] : [],
        createdAt: Date.now(),
        updatedAt: Date.now(),
      }
      this.assets.push(asset)
      out.push({ id: asset.id, created: true, asset })
    }
    if (out.length > 0) await this.save()
    return out
  }

  async addCompanyScope(company, patterns = []) {
    await this.load()
    const name = String(company || '').trim() || 'default'
    let record = this.companies.find(c => c.name === name)
    if (!record) {
      record = { name, scope: [], createdAt: Date.now() }
      this.companies.push(record)
    }
    const added = []
    for (const raw of patterns) {
      const text = String(raw ?? '').trim()
      if (!text) continue
      if (record.scope.some(x => x.toLowerCase() === text.toLowerCase())) continue
      record.scope.push(text)
      added.push(text)
    }
    record.updatedAt = Date.now()
    await this.save()
    return { company: record, added }
  }

  async listCompanies(q) {
    await this.load()
    const query = String(q ?? '').trim().toLowerCase()
    const rows = []
    for (const c of this.companies) {
      if (query && !c.name.toLowerCase().includes(query)) continue
      rows.push({ name: c.name, scope: c.scope, assets: this.assets.filter(a => a.company === c.name).length })
    }
    // 没有显式 company 的资产归到 default
    if (!rows.some(r => r.name === 'default') && this.assets.some(a => a.company === 'default')) {
      rows.push({ name: 'default', scope: [], assets: this.assets.filter(a => a.company === 'default').length })
    }
    return rows
  }

  list(filter = {}) {
    const q = filter.q ? String(filter.q).toLowerCase() : ''
    const type = filter.type ? String(filter.type) : undefined
    const company = filter.company ? String(filter.company) : undefined
    return this.assets.filter(a => {
      if (type && a.type !== type) return false
      if (company && a.company !== company) return false
      if (!q) return true
      return `${a.name}\n${a.key}\n${JSON.stringify(a.attrs || {})}`.toLowerCase().includes(q)
    })
  }
}

/** 按原版层级规则推导资产父子关系（root_domain → subdomain → ip/service → app → endpoint）。 */
export function deriveHierarchy(assets = []) {
  const list = Array.isArray(assets) ? assets : []
  const keyOf = (a) => String(a.key || a.name || '').toLowerCase()
  const domains = list.filter(a => a.type === 'root_domain')
  const hosts = list.filter(a => a.type === 'subdomain' || a.type === 'root_domain')
  const ips = list.filter(a => a.type === 'ip')
  const out = []
  for (const a of list) {
    const key = keyOf(a)
    let parentId
    const attrs = a.attrs || {}
    const hostHint = String(attrs.host || attrs.domain || '').toLowerCase()
    if (a.type === 'subdomain') {
      // 最长后缀 root_domain
      let best
      for (const d of domains) {
        const dk = keyOf(d)
        if (key === dk || key.endsWith(`.${dk}`)) { if (!best || keyOf(best).length < dk.length) best = d }
      }
      parentId = best?.id
    } else if (a.type === 'service' || a.type === 'app' || a.type === 'endpoint') {
      const hostPart = hostHint || key.replace(/^https?:\/\//, '').split('/')[0].split(':')[0]
      const matchHost = hosts.filter(h => keyOf(h) === hostPart).sort((x, y) => keyOf(y).length - keyOf(x).length)[0]
      const matchIp = ips.find(ip => keyOf(ip) === hostPart)
      parentId = matchHost?.id ?? matchIp?.id
      if (a.type === 'endpoint' && attrs.service_id) parentId = Number(attrs.service_id) || parentId
    }
    out.push({ id: a.id, company: a.company, type: a.type, key: a.key, name: a.name, parent_id: parentId })
  }
  return out
}
