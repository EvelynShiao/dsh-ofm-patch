/**
 * auto-cleanup —— OpenCode 桥接会话的自动回收（2026-12-02）。
 *
 * # 为什么需要
 *
 * zen 网关每段 DSH 对话在 opencode 侧建一个会话（agent=mute2/mute3/pipe3）。
 * 现有清理只有两处：①同一 DSH 对话重建会话时的「换新即自清」；②面板上手动
 * 点「清理 N 个会话」。都不覆盖「对话聊完就没人再打开」的场景——这些会话永久
 * 留在 opencode 侧（用户实测 34/35 长期积压）。
 *
 * # 策略（保守、可解释、可关）
 *
 * - 只动桥接会话（agent 名单过滤），绝不碰用户自己在 OpenCode 里建的会话；
 * - 最新 keepRecent 个永远保留（默认 20）——防止「清了但马上又用」的抖动；
 * - 剩余会话只有「最后活动时间」早于 max(保留天数, 最小空闲) 才删；
 * - 最后活动时间取 max(opencode 会话 time.updated, 绑定表 updatedAt)，
 *   任一发生过更新都算「活过」；
 * - 删完顺手剪掉指向已不存在会话的绑定条目（绑定文件只增不减同样会积压）；
 * - 服务没在跑就跳过本轮（autoCleanup 绝不为了清理去拉起 opencode 服务）。
 *
 * @module src/auto-cleanup.js
 */

import { readFileSync, writeFileSync, mkdirSync, renameSync } from 'node:fs'
import { join } from 'node:path'
import { deleteBridgeSession, ensureService, readBridgeJson } from './opencode-bridge.js'
import { isBridgeSessionRow, pruneZenBindings, zenBindingIndex } from './zen-gateway.js'

function dshHomeDir(env = process.env) {
  const fromEnv = env?.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  const home = env?.USERPROFILE ?? env?.HOME
  return home ? `${String(home).replace(/[\\/]+$/u, '')}/.dsh` : '.dsh'
}

export const AUTO_CLEANUP_PATH = () => join(dshHomeDir(), 'our-free-model-patch', 'auto-cleanup.json')

export const DEFAULT_AUTO_CLEANUP = Object.freeze({
  enabled: false,
  retentionDays: 3,
  keepRecent: 20,
  minIdleMinutes: 30,
  intervalHours: 6,
})

const clampInt = (value, min, max, fallback) => {
  const n = Number(value)
  if (!Number.isFinite(n)) return fallback
  return Math.min(max, Math.max(min, Math.round(n)))
}

export function readAutoCleanupConfig() {
  let saved = {}
  try { saved = JSON.parse(readFileSync(AUTO_CLEANUP_PATH(), 'utf8')) ?? {} } catch { /* 首次运行 */ }
  return {
    enabled: saved.enabled === true,
    retentionDays: clampInt(saved.retentionDays, 1, 90, DEFAULT_AUTO_CLEANUP.retentionDays),
    keepRecent: clampInt(saved.keepRecent, 1, 500, DEFAULT_AUTO_CLEANUP.keepRecent),
    minIdleMinutes: clampInt(saved.minIdleMinutes, 5, 1440, DEFAULT_AUTO_CLEANUP.minIdleMinutes),
    intervalHours: clampInt(saved.intervalHours, 1, 168, DEFAULT_AUTO_CLEANUP.intervalHours),
    last: saved.last && typeof saved.last === 'object' ? saved.last : null,
  }
}

export function writeAutoCleanupConfig(patch = {}) {
  const cur = readAutoCleanupConfig()
  const next = {
    ...cur,
    ...(patch.enabled === undefined ? {} : { enabled: patch.enabled === true }),
    ...(patch.retentionDays === undefined ? {} : { retentionDays: clampInt(patch.retentionDays, 1, 90, cur.retentionDays) }),
    ...(patch.keepRecent === undefined ? {} : { keepRecent: clampInt(patch.keepRecent, 1, 500, cur.keepRecent) }),
    ...(patch.minIdleMinutes === undefined ? {} : { minIdleMinutes: clampInt(patch.minIdleMinutes, 5, 1440, cur.minIdleMinutes) }),
    ...(patch.intervalHours === undefined ? {} : { intervalHours: clampInt(patch.intervalHours, 1, 168, cur.intervalHours) }),
    ...(patch.last === undefined ? {} : { last: patch.last }),
  }
  const path = AUTO_CLEANUP_PATH()
  mkdirSync(join(path, '..'), { recursive: true })
  const tmp = `${path}.tmp`
  writeFileSync(tmp, JSON.stringify(next, null, 2) + '\n')
  renameSync(tmp, path)
  return next
}

/** opencode 会话行的最后活动毫秒（time.updated 优先，退 time.created）。 */
function lastActiveOf(row) {
  const t = row?.time ?? {}
  const at = Number(t.updated ?? t.created ?? 0)
  return Number.isFinite(at) && at > 0 ? at : 0
}

/**
 * 跑一轮自动清理。
 * @param {object} [opts]
 * @param {object} [opts.config] 已解析配置（缺省读盘）
 * @param {boolean} [opts.dryRun] 只算不删
 * @param {number} [opts.now] 时间注入（测试用）
 * @param {(msg: string) => void} [opts.log]
 */
export async function runAutoCleanup({ config = readAutoCleanupConfig(), dryRun = false, now = Date.now(), log = () => {} } = {}) {
  /* 服务没跑就跳过：自动清理不该成为「半夜把 opencode 拉起来」的原因。 */
  const svc = await ensureService({ autostart: false }).catch(() => null)
  if (svc === null) return { ok: false, skipped: 'opencode-service-down' }
  const listed = await readBridgeJson('/api/session', { timeoutMs: 15000 })
  if (listed.status !== 200) return { ok: false, skipped: `list-status-${listed.status}` }
  const rows = (Array.isArray(listed.data) ? listed.data : listed.data?.data) ?? []
  const bridges = rows.filter(isBridgeSessionRow)
  if (bridges.length === 0) {
    const pruned = pruneZenBindings(new Set())
    return { ok: true, dryRun, matched: 0, total: rows.length, candidates: 0, deleted: 0, failed: 0, pruned }
  }
  const bindings = zenBindingIndex()
  const newest = [...bridges].sort((a, b) => lastActiveOf(b) - lastActiveOf(a))
  const keep = new Set(newest.slice(0, config.keepRecent).map(row => row.id))
  const idleFloor = Math.max(config.minIdleMinutes * 60_000, config.retentionDays * 86_400_000)
  const victims = newest.filter(row => {
    if (keep.has(row.id)) return false
    const lastActive = Math.max(lastActiveOf(row), bindings.get(row.id) ?? 0)
    return now - lastActive > idleFloor
  })
  log(`auto-cleanup: matched ${bridges.length}/${rows.length} bridges, candidates ${victims.length} (keep ${config.keepRecent}, idle>${Math.round(idleFloor / 60_000)}min, dryRun=${dryRun})`)
  if (dryRun || victims.length === 0) {
    return { ok: true, dryRun, matched: bridges.length, total: rows.length, candidates: victims.length, deleted: 0, failed: 0, pruned: 0 }
  }
  let deleted = 0
  const failed = []
  const gone = new Set()
  const queue = [...victims]
  await Promise.all(Array.from({ length: 4 }, async () => {
    for (;;) {
      const row = queue.shift()
      if (!row) return
      const r = await deleteBridgeSession(row.id).catch(() => ({ ok: false }))
      if (r?.ok) { deleted += 1; gone.add(row.id) }
      else { failed.push({ id: row.id, status: r?.status }); if (failed.length > 20) queue.length = 0 }
    }
  }))
  const alive = new Set(bridges.filter(row => !gone.has(row.id)).map(row => row.id))
  const pruned = pruneZenBindings(alive)
  log(`auto-cleanup: deleted ${deleted}, failed ${failed.length}, pruned bindings ${pruned}`)
  return { ok: failed.length === 0, dryRun, matched: bridges.length, total: rows.length, candidates: victims.length, deleted, failed: failed.slice(0, 20), pruned }
}