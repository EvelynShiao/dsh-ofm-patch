/**
 * dsh-ofm-patch v2 — OFM 白名单同步器（零包装架构）。
 *
 * v1 教训（2026-11-17）：属性写回式包装 adapter.listModels 与上游 2.8.5 的
 * withDeadModelPruning Proxy（vendor/channel-pack）结构性冲突——Proxy get 缓存
 * 看不到写穿到底层的 WRAP 标记，幂等失效 + 调用环 → 无限递归爆栈，picker 全灭。
 *
 * v2 原理：上游 2.8.5 原生支持 hiddenModelIds 黑名单（computeMembership 构建
 * membership 时过滤，listModels 只吐 membership 内模型）。本插件只做一件事：
 * 维护「白名单语义」——周期对比当前可见模型与白名单，把白名单外的新模型写进
 * hiddenModelIds（走 OFM 自己的 POST /api/our-free-model/settings，sanitize +
 * 落盘 + emitTopology 即时生效），全程零包装、零 adapter 触碰。
 *
 * 语义（fork 2026-10-23 定案延续）：
 * - visibleModels 是数组 → picker 只显示白名单内模型（新模型默认隐藏）。
 * - 白名单文件缺失/损坏/字段非数组 → 什么都不动（fail-open，picker 维持现状）。
 * - 白名单内 id 无条件从 hiddenModelIds 移除（用户加回白名单即时可见，无死锁）。
 * - resolveModel 不过滤：旧会话已选中的隐藏模型照常能跑（上游原生语义）。
 *
 * 数据源：
 * - 白名单：$DSH_HOME/our-free-model-patch/settings.json 的 visibleModels
 * - 可见集：ctx.llm.listModels('our-free-model' | 'our-free-model-region')
 *   （新模型在未被 hidden 前必然出现在 membership——正是要拦截的窗口）
 * - region 车道是动态的：上游 computeMembership 只在存在 regionBlocked 模型时
 *   才把该 key 放进 membership，'loader/volatile-update' 触发 registration.replace
 *   后 adapter 注销——NO_ADAPTER 是常态（本 egress 无 region 限制模型），
 *   不是故障；只在进入/离开该状态时各记一条日志，不每轮刷屏。
 * - 写入：POST /api/our-free-model/settings { hiddenModelIds }（自签 dsh-auth
 *   cookie，与宿主同机信任域；端口可经本插件 settings.json 的 hostPort 覆盖）
 *
 * @module index.js
 */

import { readFileSync, writeFileSync, appendFileSync, existsSync } from 'node:fs'
import { join } from 'node:path'
import { createHash, createHmac } from 'node:crypto'

export const name = 'our-free-model-patch'
export const inject = ['llm', 'webServer']

const ROUTES = ['our-free-model', 'our-free-model-region']
const GATEWAY_PREFIX = '/api/ofm-patch/zen-gateway'
const HIDDEN_CAP = 1000 // 上游 store.js 校验上限，超限整包 400
const SYNC_INTERVAL_MS = 60_000
const DEBOUNCE_MS = 2_000
// 车道动态注册的降噪状态：true = 已记过「未注册」且尚未恢复（静默中）
const laneSilent = new Map()

/** DSH 主目录：与宿主/其他插件同一套推导（DSH_HOME 优先）。 */
function dshHomeDir(env = process.env) {
  const fromEnv = env?.DSH_HOME
  if (typeof fromEnv === 'string' && fromEnv.length > 0) return fromEnv
  const home = env?.USERPROFILE ?? env?.HOME
  return home ? `${String(home).replace(/[\\/]+$/u, '')}/.dsh` : '.dsh'
}

function log(line, home = dshHomeDir()) {
  try {
    appendFileSync(join(home, 'dsh-ofm-patch.log'), `${new Date().toISOString()} ${line}\n`)
  } catch { /* 日志失败绝不外抛 */ }
}

/** 读白名单。返回数组 = 启用白名单；null = 透传（不写任何 hidden）。 */
function readWhitelist(home = dshHomeDir()) {
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'our-free-model-patch', 'settings.json'), 'utf8'))
    return Array.isArray(parsed?.visibleModels)
      ? parsed.visibleModels.filter(id => typeof id === 'string' && id.length > 0)
      : null
  } catch {
    return null
  }
}

/** 读本插件可选配置（hostPort）。 */
function readPatchConfig(home = dshHomeDir()) {
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'our-free-model-patch', 'settings.json'), 'utf8'))
    const port = Number(parsed?.hostPort)
    return Number.isInteger(port) && port > 0 && port <= 65535 ? { port } : {}
  } catch {
    return {}
  }
}

/** 宿主 webServer 的 authority（`127.0.0.1:<port>`）。
 *
 *  端口**每次启动随机**（2026-11-27 实测 3080→52201→60662→58107），任何写死的
 *  端口都会在下次启动后指向一个没人监听的地址。取值按可靠性排序：
 *  ① 宿主注入的 DSH_WEB_URL（插件环境里不保证存在，见下方 learned 机制）
 *  ② 已学到的端口（learnedHostPort：网关 handler 从 req.socket.localPort 学到）
 *  ③ 本插件 settings.json 的 hostPort（人工指定）
 *  ④ 3080 兜底 */
let learnedHostPort = 0

/** 网关 handler 收到请求时调用：从 socket 学到宿主真实端口（零成本、100% 准确）。 */
function learnHostPort(req) {
  const port = Number(req?.socket?.localPort)
  if (!Number.isInteger(port) || port <= 0 || port > 65535) return 0
  if (port !== learnedHostPort) {
    learnedHostPort = port
    log(`hostPort: learned ${port} from incoming gateway request`)
  }
  return port
}

function hostAuthority(env = process.env, home = dshHomeDir()) {
  const fromEnv = typeof env?.DSH_WEB_URL === 'string' ? env.DSH_WEB_URL.trim() : ''
  if (fromEnv !== '') {
    try {
      const port = new URL(fromEnv).port
      if (port !== '') return `127.0.0.1:${port}`
    } catch { /* 非法 URL 落到下一档 */ }
  }
  if (learnedHostPort > 0) return `127.0.0.1:${learnedHostPort}`
  const configured = readPatchConfig(home).port
  return `127.0.0.1:${configured ?? 3080}`
}

/** 宿主端口（数字形态），供 fetch 拼 URL 用。 */
function hostPort(env = process.env, home = dshHomeDir()) {
  const port = Number(hostAuthority(env, home).split(':')[1])
  return Number.isInteger(port) && port > 0 ? port : 3080
}

/** 本进程自己监听的回环端口（插件与宿主同进程，所以这就是宿主 webServer）。
 *
 *  为什么需要它：DSH_WEB_URL 只在宿主 shell 里可见，**插件进程的 process.env
 *  里没有**（2026-11-27 实测：日志持续报 `OFM unreachable: fetch failed`，
 *  即 hostAuthority 一路回落到 3080）。而宿主端口每次启动随机，写死必错。
 *
 *  netstat 按 PID 过滤是这里唯一不依赖宿主内部 API 的办法：只认
 *  LISTENING + 本 PID + 回环地址。失败返回空数组（调用方回落）。 */
async function discoverSelfPorts() {
  if (process.platform !== 'win32') return []
  try {
    const { execFile } = await import('node:child_process')
    const stdout = await new Promise((resolve, reject) => {
      execFile('netstat', ['-ano', '-p', 'tcp'], { timeout: 8000, windowsHide: true },
        (error, out) => (error !== null ? reject(error) : resolve(String(out ?? ''))))
    })
    const ports = new Set()
    for (const line of stdout.split(/\r?\n/u)) {
      // Proto  Local Address        Foreign Address      State        PID
      const cols = line.trim().split(/\s+/u)
      if (cols.length < 5) continue
      if (cols[3] !== 'LISTENING') continue
      if (Number(cols[4]) !== process.pid) continue
      const local = cols[1]
      if (!/^(127\.0\.0\.1|\[::1\]|0\.0\.0\.0|\[::\]):/u.test(local)) continue
      const port = Number(local.slice(local.lastIndexOf(':') + 1))
      if (Number.isInteger(port) && port > 0) ports.add(port)
    }
    return [...ports].sort((a, b) => a - b)
  } catch (error) {
    log(`hostPort: netstat discovery failed (non-fatal) ${String(error?.message ?? error)}`)
    return []
  }
}

/** 读 OFM 当前 hiddenModelIds（读文件只为幂等比对，写入永远走 API）。 */
function readCurrentHidden(home = dshHomeDir()) {
  try {
    const parsed = JSON.parse(readFileSync(join(home, 'our-free-model', 'settings.json'), 'utf8'))
    return Array.isArray(parsed?.hiddenModelIds) ? parsed.hiddenModelIds.filter(id => typeof id === 'string') : []
  } catch {
    return []
  }
}

/** dsh-auth cookie（与宿主 webserver 校验同一算法，authority 必须与 Host 一致）。 */
function authCookie(host) {
  const cred = readFileSync(join(dshHomeDir(), '.credentials.yaml'), 'utf8')
  const secret = Buffer.from(cred.match(/secret:\s*(\S+)/)[1], 'base64url')
  const b64url = b => Buffer.from(b).toString('base64url')
  const now = Date.now()
  const p64 = b64url(JSON.stringify({ version: 1, authority: host, issuedAt: now, expiresAt: now + 3600_000 }))
  return 'dsh-auth-' + b64url(createHash('sha256').update(host).digest()) + '=v1.' + p64 + '.' + createHmac('sha256', secret).update(p64).digest('base64url')
}

/** hidden 集合运算：(已hidden ∪ 当前可见) - 白名单，clamp 到上限。 */
function computeHidden(currentHidden, visibleNow, whitelist) {
  const allow = new Set(whitelist)
  const merged = new Set(currentHidden)
  for (const id of visibleNow) merged.add(id)
  const result = [...merged].filter(id => !allow.has(id))
  if (result.length > HIDDEN_CAP) {
    log(`computeHidden: ${result.length} exceeds cap ${HIDDEN_CAP}, clamping (whitelist semantics degraded this round)`)
    return result.slice(0, HIDDEN_CAP)
  }
  return result
}

/** POST /api/our-free-model/settings { hiddenModelIds } —— sanitize+落盘+emitTopology。 */
async function postHidden(ids, port) {
  const host = `127.0.0.1:${port}`
  const res = await fetch(`http://${host}/api/our-free-model/settings`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', cookie: authCookie(host) },
    body: JSON.stringify({ hiddenModelIds: ids }),
    signal: AbortSignal.timeout(10_000),
  })
  if (!res.ok) throw new Error(`settings POST ${res.status}: ${(await res.text()).slice(0, 120)}`)
  return res.json()
}

/** 一轮同步：可见集 → 集合运算 → 幂等写入。 */
async function syncOnce(llm, port) {
  const whitelist = readWhitelist()
  if (!Array.isArray(whitelist)) return 'whitelist absent, pass-through (no write)'

  const visibleNow = new Set()
  for (const route of ROUTES) {
    try {
      const rows = await llm.listModels(route)
      if (Array.isArray(rows)) {
        for (const row of rows) if (typeof row?.id === 'string') visibleNow.add(row.id)
        if (laneSilent.get(route)) {
          laneSilent.delete(route)
          log(`sync: ${route} lane back (${rows.length} rows visible)`)
        }
      }
    } catch (error) {
      const err = error ?? {}
      const msg = String(err.message ?? error)
      // 车道未注册 = 上游动态语义（无 region-blocked 模型时 membership 无此车道，
      // volatile-update replace 后注销），只在进入该状态时记一条，之后静默。
      if (err.code === 'NO_ADAPTER' || /no adapter registered for provider/u.test(msg)) {
        if (!laneSilent.get(route)) {
          laneSilent.set(route, true)
          log(`sync: ${route} lane not registered (dynamic lane absent) — skipping until it returns`)
        }
      } else {
        laneSilent.delete(route)
        log(`sync: listModels(${route}) failed (fail-open) ${msg}`)
      }
    }
  }

  const currentHidden = readCurrentHidden()
  const target = computeHidden(currentHidden, visibleNow, whitelist)

  const same = currentHidden.length === target.length
    && [...currentHidden].sort().join('\u0000') === [...target].sort().join('\u0000')
  if (same) return `in sync (whitelist ${whitelist.length}, hidden ${target.length}, visible ${visibleNow.size})`

  await postHidden(target, port)
  const added = target.filter(id => !currentHidden.includes(id))
  const removed = currentHidden.filter(id => !target.includes(id))
  log(`sync: hiddenModelIds updated ${currentHidden.length} -> ${target.length}` +
    (added.length ? ` (+[${added.join(',')}])` : '') +
    (removed.length ? ` (-[${removed.join(',')}])` : ''))
  return `updated (${target.length} hidden)`
}

export async function apply(ctx, config) {
  const llm = ctx?.llm
  if (!llm || typeof llm.listModels !== 'function') {
    log('apply: ctx.llm unavailable, synchronizer dormant')
    return
  }

  let syncing = false
  let rerun = false
  const run = async tag => {
    if (syncing) { rerun = true; return }
    syncing = true
    try {
      /* 先校准 zen 网关 baseUrl：宿主端口每次启动随机，写死的旧端口会让
         OFM 直连一个没人监听的地址（用户侧 = ECONNREFUSED 127.0.0.1:3080）。 */
      const baseUrl = await ensureGatewayBaseUrl()
        .catch(error => `baseUrl check FAILED (fail-open) ${String(error?.message ?? error)}`)
      const outcome = await syncOnce(llm, await resolveHostPort())
      log(`${tag}: ${outcome} | ${baseUrl}`)
    } catch (error) {
      log(`${tag}: FAILED (fail-open) ${String(error?.message ?? error)}`)
    } finally {
      syncing = false
      if (rerun) { rerun = false; queueMicrotask(() => { void run('rerun') }) }
    }
  }

  // 1) 启动同步（OFM adapter 注册可能晚于本插件，延迟首跑 + 重试兜底）
  setTimeout(() => { void run('boot') }, 3_000).unref?.()
  setTimeout(() => { void run('boot-retry') }, 20_000).unref?.()

  // 2) 周期同步（拦截上游 catalog sync 新暴露的模型）
  const timer = setInterval(() => { void run('interval') }, SYNC_INTERVAL_MS)
  timer.unref?.()

  // 3) 白名单文件热改 → 立即重算（防抖）
  let debounce = null
  let watcher = null
  let shimDispose = null
  try {
    const fs = await import('node:fs')
    const whitelistPath = join(dshHomeDir(), 'our-free-model-patch', 'settings.json')
    watcher = fs.watch(whitelistPath, () => {
      clearTimeout(debounce)
      debounce = setTimeout(() => { void run('whitelist-changed') }, DEBOUNCE_MS)
    })
  } catch (error) {
    log(`apply: whitelist watcher unavailable (interval still covers) ${String(error?.message ?? error)}`)
  }

  ctx.effect?.(() => () => {
    clearInterval(timer)
    clearTimeout(debounce)
    try { watcher?.close?.() } catch { /* already closed */ }
  }, 'ofm-patch: synchronizer lifecycle')

  log('apply: dsh-ofm-patch v2 active (whitelist->hiddenModelIds synchronizer, zero-wrap)')

  /* v4 · zen 账号车道：路由保留（用户可见开关），但 healZenLane 已废——
     2026-11-21 实测它会把 v5 的网关配置（11 模型+环回地址）冲回旧形状
     （26 模型+opencode.ai/inference）。v5 起配置由 zen-gateway 自维护，
     heal 只保留「读状态」语义，不再写 settings。 */
  installZenLaneRoutes(ctx)
  startZenTokenSync()
  installAutoCleanupRoutes(ctx)
  /* 自动清理节奏：启动后 5 分钟一次，此后每 60 分钟一次（开关关着则空转跳过）。 */
  setTimeout(() => { void runAutoCleanupTick('boot') }, 5 * 60_000).unref?.()
  const autoCleanupTimer = setInterval(() => { void runAutoCleanupTick('interval') }, 60 * 60_000)
  autoCleanupTimer.unref?.()
  ctx.effect?.(() => () => { clearInterval(autoCleanupTimer) }, 'ofm-patch: auto-cleanup timer')
  // healZenLane() 不再自动调用（v4 遗物，会覆盖 v5 配置）

  /* v5 · zen 桥接网关（2026-11-22：DSH 插件沙箱阻止 listen，改挂宿主 webServer prefix 路由）。
     聚合渠道 opencode_zen 的 baseUrl 指到本网关（宿主 webServer 前缀路由），
     网关把请求翻译成本地 opencode 真 CLI 桥接（用户 Personal 账号额度）。
     本体零改动；详见 src/zen-gateway.js 头注。 */
  try {
    const { pathToFileURL } = await import('node:url')
    const pluginDir = join(dshHomeDir(), 'plugin-src', 'dsh-ofm-patch')
    const gwUrl = pathToFileURL(join(pluginDir, 'src', 'zen-gateway.js')).href
    const bridgeUrl = pathToFileURL(join(pluginDir, 'src', 'opencode-bridge.js')).href
    const { createZenGatewayHandler } = await import(gwUrl)
    const { configureBridge } = await import(bridgeUrl)
    try {
      const main = JSON.parse(readFileSync(join(dshHomeDir(), 'our-free-model', 'settings.json'), 'utf8'))
      if (main?.bridge && typeof main.bridge === 'object') configureBridge(main.bridge)
    } catch { /* 主设置读不到 = 桥接模块默认值（autostart:true, idle 60s） */ }
    const web = ctx?.get?.('webServer') ?? ctx?.webServer
    if (!web || typeof web.register !== 'function') {
      log('zen-gateway: webServer unavailable (gateway dormant until reload)')
    } else {
      const gateway = createZenGatewayHandler({ log })
      /* 包一层：任何进到网关的请求都带着宿主真实端口（socket.localPort）。
         学到端口后立刻回头校准 baseUrl —— 万一启动时 netstat 探测没成功，
         第一个请求就是自愈点，不会永久卡在错误端口上。 */
      const handler = (req, res) => {
        const before = learnedHostPort
        const port = learnHostPort(req)
        if (port > 0 && before !== port) {
          ensureGatewayBaseUrl()
            .then(note => log(`zen-gateway: post-learn baseUrl reconcile — ${note}`))
            .catch(error => log(`zen-gateway: post-learn reconcile FAILED ${String(error?.message ?? error)}`))
        }
        return gateway(req, res)
      }
      /* web.register 返回 disposer：热重载（插件停用/启用）时必须注销，
         否则下一次 apply 撞 duplicate prefix route，网关被静默留在旧实例上。 */
      const disposeRoute = web.register({ kind: 'prefix', path: GATEWAY_PREFIX, handler })
      if (typeof disposeRoute === 'function') {
        ctx.effect?.(() => () => { try { disposeRoute() } catch { /* 已注销 */ } }, 'ofm-patch: zen-gateway route')
      }
      log('zen-gateway: registered on webServer prefix /api/ofm-patch/zen-gateway')
    }
  } catch (error) {
    log(`zen-gateway: bootstrap FAILED (fail-open) ${String(error?.message ?? error)} stack=${String(error?.stack ?? '').slice(0, 400)}`)
  }

  /* v6 · 环回鉴权垫片（2026-11-26）：宿主 webServer 的 cookie 闸门会把 OFM 从
     进程内部发往本网关的请求挡成 401。包一层 globalThis.fetch，只对
     「回环地址 + /api/ofm-patch/zen-gateway」补 dsh-auth cookie；OFM 本体零改动
     （用户明令：不要改 OFM）。任何异常 fail-open。 */
  try {
    const { pathToFileURL } = await import('node:url')
    const shimUrl = pathToFileURL(join(dshHomeDir(), 'plugin-src', 'dsh-ofm-patch', 'src', 'loopback-auth.js')).href
    const { installLoopbackAuth } = await import(shimUrl)
    const dispose = installLoopbackAuth({ log })
    shimDispose = dispose
    ctx.effect?.(() => () => { try { dispose() } catch { /* 已卸载 */ } }, 'ofm-patch: loopback auth shim')
  } catch (error) {
    log(`loopback-auth: bootstrap FAILED (fail-open) ${String(error?.message ?? error)}`)
  }

  /* v7 · EAC 免费档改道（2026-11-30）：EAC 车道里的 `opencode/*-free` 背后是
     同一个 OpenCode 免费公共池，GitHub 授权只决定能不能进协付网关、不给池加
     额度，所以「已授权仍 429」是上游政策。实测同名的免费模型走本机 CLI 桥接
     （Personal 账号配额）能正常出字——这里把这类请求改投 zen-gateway，其余协付
     模型原样走本体的 node:https 签名直连。只读取并设置 OFM `src/eac.js` 导出的
     测试 seam `lane.fetch`，不修改本体任何文件。任何失败 fail-open。 */
  try {
    const { pathToFileURL } = await import('node:url')
    const divertUrl = pathToFileURL(join(dshHomeDir(), 'plugin-src', 'dsh-ofm-patch', 'src', 'eac-divert.js')).href
    const { installEacDivert } = await import(divertUrl)
    const disposeDivert = await installEacDivert({
      log,
      resolveHostPort,
      authCookie,
    })
    if (typeof disposeDivert === 'function') {
      ctx.effect?.(() => () => { try { disposeDivert() } catch { /* 已卸载 */ } }, 'ofm-patch: eac-divert')
    }
  } catch (error) {
    log(`eac-divert: bootstrap FAILED (fail-open) ${String(error?.message ?? error)}`)
  }
}

/* ═══ v4 · zen 账号车道开关（2026-11-19 用户拍板「放补丁插件+OFM里加可见开关」）═══
 * 原理：OFM 2.8.5 的聚合渠道（aggregate）原生支持自定义 provider——借 OpenCode
 * CLI 登录账号的 OAuth access token（opencode.db credential 表）打现行端点
 * /inference/openai/v1，绕开写死 Bearer public 的匿名公共池（已被全网烧穿）。
 * 本插件代管 opencode_zen 渠道的完整生命周期：开=save+discover+白名单合并，
 * 关=remove；每 30 分钟自检 CLI 侧 token 轮换（CLI 自动续期后自动重写凭据）；
 * 开机自愈（healZenLane）：状态开着但 OFM 侧渠道被上游更新/重置冲掉时重建。
 * 上游更新冲不掉本功能：全部逻辑在补丁插件，OFM 侧只落 settings.aggregate 段。 */

const ZEN_PROVIDER = 'opencode_zen'
const ZEN_BASE_URL = 'https://opencode.ai/inference/openai/v1'
const ZEN_TOKEN_SYNC_MS = 30 * 60_000
/* 内置兜底清单（2026-11-19 models.dev opencode provider 的 -free 全集）；
   开启时先 save 这份，再 discover 上游实盘清单落盘 discovered。 */
const ZEN_FALLBACK_MODELS = [
  'tidepool-alpha-free', 'glm-5.3-flash-free', 'muse-spark-1.3-contributor-free',
  'kimi-k2.5-free', 'ling-2.6-flash-free', 'iceman-free', 'cat-jam-free',
  'deepseek-v4.1-flash-free', 'glm-4.7-free', 'trinity-large-preview-free',
  'minimax-m2.5-free', 'fledge-alpha-free', 'minimax-m3-free', 'mimo-v2-omni-free',
  'exo-free', 'mimo-v2-flash-free', 'hy3-free', 'll-alpha-free',
  'nemotron-3-super-free', 'north-mini-code-free', 'nemotron-3.5-super-vl-free',
  'hy3-preview-free', 'nemotron-3.5-lightning-free', 'qwen3.6-plus-free',
  'ling-3.0-flash-free', 'muse-spark-1.2-contributor-free', 'laguna-s-2.1-free',
  'mimo-v2.6-flash-free', 'inkling-2-small-free', 'ring-2.6-1t-free',
  'jev-1.13-free', 'space-bunny-free', 'longcat-2.5-preview-free',
  'crouton-alpha-free', 'ling-3.0-flash-fin-free', 'flint-40b-free',
  'hy4-flash-free', 'longcat-2.0-free', 'step-5-preview-free', 'mimo-v2-pro-free',
  'longcat-2.5-free', 'minimax-m3.1-flash-free', 'ling-3.1-flash-free',
  'glm-5-free', 'nemotron-3-ultra-free', 'pulse-alpha-free', 'beam-free',
  'minimax-m2.1-free', 'deepseek-v4-flash-free', 'ling-3.0-tiny-free',
  'mimo-v2.5-free', 'x-preview-f-free',
]

const zenStatePath = () => join(dshHomeDir(), 'our-free-model-patch', 'zen-lane.json')

function readZenState() {
  try {
    const parsed = JSON.parse(readFileSync(zenStatePath(), 'utf8'))
    return { enabled: false, lastTokenHash: '', lastSyncAt: 0, lastError: '', modelCount: 0, tokenExpires: 0, email: '', ...parsed }
  } catch {
    return { enabled: false, lastTokenHash: '', lastSyncAt: 0, lastError: '', modelCount: 0, tokenExpires: 0, email: '' }
  }
}

function writeZenState(state) {
  try {
    writeFileSync(zenStatePath(), JSON.stringify(state, null, 2) + '\n')
  } catch { /* 状态落盘失败不外抛，路由读内存兜底 */ }
}

/** 读 OpenCode CLI 的 opencode.ai OAuth 凭据（opencode.db credential 表，只读）。 */
async function readCliCredential() {
  const candidates = [
    process.env.XDG_DATA_HOME ? join(process.env.XDG_DATA_HOME, 'opencode', 'opencode.db') : null,
    join(process.env.USERPROFILE ?? process.env.HOME ?? '', '.local', 'share', 'opencode', 'opencode.db'),
    join(process.env.LOCALAPPDATA ?? '', 'opencode', 'opencode.db'),
  ].filter(Boolean)
  let dbPath = null
  for (const c of candidates) { try { if (existsSync(c)) { dbPath = c; break } } catch { /* next */ } }
  if (!dbPath) return { error: 'opencode.db not found (run: opencode auth login)' }
  let DatabaseSync
  try { ({ DatabaseSync } = await import('node:sqlite')) } catch (e) { return { error: `node:sqlite unavailable: ${String(e?.message ?? e)}` } }
  let db
  try { db = new DatabaseSync(dbPath, { readOnly: true }) } catch (e) { return { error: `db open failed: ${String(e?.message ?? e)}` } }
  try {
    const rows = db.prepare("SELECT value FROM credential WHERE integration_id='opencode'").all()
    for (const row of rows) {
      try {
        const parsed = JSON.parse(row.value)
        if (parsed?.access && (!parsed.expires || parsed.expires > Date.now())) {
          return { token: parsed.access, expires: parsed.expires ?? 0, email: parsed.metadata?.email ?? '' }
        }
      } catch { /* skip malformed row */ }
    }
    return { error: 'no active opencode credential (run: opencode auth login)' }
  } finally { try { db.close() } catch { /* already closed */ }
  }
}

/** 调 OFM 自身 API（自签 dsh-auth cookie，与白名单同步器同一信任域）。 */
async function ofmApi(method, path, body) {
  const port = await resolveHostPort()
  const host = `127.0.0.1:${port}`
  const res = await fetch(`http://${host}/api/our-free-model${path}`, {
    method,
    headers: { 'content-type': 'application/json', cookie: authCookie(host) },
    body: body === undefined ? undefined : JSON.stringify(body),
    signal: AbortSignal.timeout(20_000),
  })
  const text = await res.text()
  let json = null
  try { json = JSON.parse(text) } catch { /* non-JSON body */ }
  return { ok: res.ok, status: res.status, json, text: text.slice(0, 300) }
}

/** 探测哪个候选端口真是宿主 webServer（自签 cookie 打 OFM providers 路由，
 *  必须返回 200 **且**回包是 OFM 的 registry 形状——只看状态码会被同进程的
 *  其它监听端口（IPC/调试端口）骗过去）。 */
async function probeHostPort(candidates) {
  for (const port of candidates) {
    const host = `127.0.0.1:${port}`
    try {
      const res = await fetch(`http://${host}/api/our-free-model/providers`, {
        headers: { cookie: authCookie(host) },
        signal: AbortSignal.timeout(4000),
      })
      if (!res.ok) continue
      const json = await res.json().catch(() => null)
      if (json !== null && (Array.isArray(json.registry) || json.configured !== undefined)) return port
    } catch { /* 下一个候选 */ }
  }
  return 0
}

/** 解析宿主端口：env → 已学到 → netstat 自发现 → 配置 → 兜底。 */
async function resolveHostPort() {
  const fromEnv = typeof process.env?.DSH_WEB_URL === 'string' ? process.env.DSH_WEB_URL.trim() : ''
  if (fromEnv !== '') {
    try {
      const port = Number(new URL(fromEnv).port)
      if (Number.isInteger(port) && port > 0) return port
    } catch { /* 落到下一档 */ }
  }
  if (learnedHostPort > 0) return learnedHostPort
  const selfPorts = await discoverSelfPorts()
  if (selfPorts.length > 0) {
    /* netstat 给的可能是别的监听端口（本机还可能连 opencode 等），逐个试探确认。 */
    const confirmed = await probeHostPort(selfPorts)
    if (confirmed > 0) {
      learnedHostPort = confirmed
      log(`hostPort: discovered ${confirmed} via netstat probe (candidates ${selfPorts.join(',')})`)
      return confirmed
    }
    log(`hostPort: netstat candidates ${selfPorts.join(',')} all rejected — falling back to config`)
  }
  const configured = readPatchConfig().port
  if (configured !== undefined) return configured
  return 3080
}

/** OFM 聚合车道 `opencode_zen` 的 baseUrl 自校准。
 *
 *  该 baseUrl 必须等于「本机当前宿主端口 + 本插件前缀」。它有两个会漂移的因子：
 *  ①端口每次启动随机（2026-11-27 实测 52201 → 60662）；
 *  ②前缀在 2026-11-22 由 /api/our-free-model-patch 改为 /api/ofm-patch。
 *  任何一处过期，OFM 都会把请求打到没人监听的地址（用户侧表现 =
 *  「fetch failed — connect ECONNREFUSED 127.0.0.1:3080」）。
 *  只改 baseUrl，apiKey/models/discovered 原样保留；渠道不存在则跳过（不擅自建渠道）。 */
async function ensureGatewayBaseUrl() {
  const port = await resolveHostPort()
  const want = `http://127.0.0.1:${port}${GATEWAY_PREFIX}`
  let configured = null
  try {
    const r = await ofmApi('GET', `/providers?id=${ZEN_PROVIDER}`)
    configured = r.json?.configured ?? null
  } catch (error) {
    return `baseUrl check skipped (OFM unreachable on ${port}: ${String(error?.message ?? error)})`
  }
  if (configured === null) return 'baseUrl check skipped (opencode_zen channel absent)'
  const current = typeof configured.baseUrl === 'string' ? configured.baseUrl.replace(/\/+$/u, '') : ''
  if (current === want) return 'baseUrl in sync'
  const saved = await ofmApi('POST', '/providers', { providerId: ZEN_PROVIDER, baseUrl: want })
  if (!saved.ok) return `baseUrl rewrite FAILED ${saved.status}: ${saved.text}`
  log(`zen-gateway: baseUrl ${current === '' ? '(empty)' : current} -> ${want}`)
  return 'baseUrl rewritten'
}

/** 开启时把 opencode_zen/<id> 复合 id 合入白名单（防白名单同步器误藏渠道模型）。 */
function mergeZenWhitelist(upstreamIds) {
  try {
    const wlPath = join(dshHomeDir(), 'our-free-model-patch', 'settings.json')
    let parsed = {}
    try { parsed = JSON.parse(readFileSync(wlPath, 'utf8')) } catch { /* fresh file */ }
    const existing = Array.isArray(parsed.visibleModels) ? parsed.visibleModels : []
    const composite = (upstreamIds.length ? upstreamIds : ZEN_FALLBACK_MODELS).map(id => `${ZEN_PROVIDER}/${id}`)
    const merged = [...new Set([...existing, ...composite])]
    if (merged.length === existing.length) return
    writeFileSync(wlPath, JSON.stringify({ ...parsed, visibleModels: merged }, null, 2) + '\n')
    log(`zen-lane: whitelist ${existing.length} -> ${merged.length}`)
  } catch (e) { log(`zen-lane: whitelist merge failed (non-fatal) ${String(e?.message ?? e)}`) }
}

/** 开关主流程（2026-12-01 语义重绑到网关车道）：true=确保 opencode_zen 渠道存在且
 *  baseUrl 指向补丁网关（缺渠道按网关 URL 建档+discover；绝不走 legacy token/52 旧
 *  清单——那是 11-22 网关架构前的死路，写进去会覆盖掉工作正常的网关车道）；
 *  false=remove 渠道。state.enabled 保持 legacy 位不动（false），legacy token 循环
 *  由它门控、永久休眠。 */
async function applyZenLane(enabled) {
  const state = readZenState()
  state.lastError = ''
  try {
    if (enabled !== true) {
      const rm = await ofmApi('POST', '/providers/remove', { providerId: ZEN_PROVIDER })
      if (!rm.ok && rm.status !== 404) throw new Error(`remove ${rm.status}: ${rm.text}`)
      state.lastSyncAt = Date.now()
      writeZenState(state)
      log('zen-lane: disabled (opencode_zen removed from aggregate)')
      return state
    }
    const port = await resolveHostPort()
    const gatewayUrl = `http://127.0.0.1:${port}${GATEWAY_PREFIX}`
    const cur = await ofmApi('GET', `/providers?id=${ZEN_PROVIDER}`)
    if (cur.json?.configured == null) {
      /* 建档带上网关实盘模型清单（网关 /models 动态拉本机 CLI，服务没起时落到
         上次缓存清单），避免空 models 被 OFM 校验拒收。 */
      let models = []
      try {
        const mr = await fetch(`${gatewayUrl}/models`, { signal: AbortSignal.timeout(8000) })
        const mj = await mr.json()
        models = (Array.isArray(mj?.data) ? mj.data : []).map(m => String(m?.id ?? '')).filter(Boolean)
      } catch { /* 拉不到就靠 discover 兜底 */ }
      const save = await ofmApi('POST', '/providers', { providerId: ZEN_PROVIDER, enabled: true, baseUrl: gatewayUrl, ...(models.length ? { models } : {}) })
      if (!save.ok) throw new Error(`save ${save.status}: ${save.text}`)
      log(`zen-lane: channel created (gateway baseUrl, keyless, models ${models.length})`)
    }
    const note = await ensureGatewayBaseUrl()
    let discovered = 0
    try {
      const disc = await ofmApi('POST', '/providers/discover', { providerId: ZEN_PROVIDER })
      if (disc.ok && Array.isArray(disc.json?.models)) {
        discovered = disc.json.models.length
        mergeZenWhitelist(disc.json.models)
      }
    } catch { /* discover 失败不阻断（baseUrl 已对、模型清单由网关动态给） */ }
    state.lastSyncAt = Date.now()
    if (discovered > 0) state.modelCount = discovered
    writeZenState(state)
    log(`zen-lane: enabled via gateway (${note}, models ${discovered || state.modelCount})`)
    return state
  } catch (error) {
    state.lastError = String(error?.message ?? error)
    writeZenState(state)
    log(`zen-lane: FAILED ${state.lastError}`)
    return state
  }
}

/** token 自愈循环：CLI 自动续期后（db 里 token 变化）自动重写渠道凭据。 */
async function syncZenToken() {
  const state = readZenState()
  if (state.enabled !== true) return
  try {
    const cred = await readCliCredential()
    if (cred.error) throw new Error(cred.error)
    const hash = createHash('sha256').update(cred.token).digest('hex').slice(0, 16)
    if (hash === state.lastTokenHash) return
    const save = await ofmApi('POST', '/providers', { providerId: ZEN_PROVIDER, enabled: true, apiKey: cred.token })
    if (!save.ok) throw new Error(`save ${save.status}: ${save.text}`)
    state.lastTokenHash = hash
    state.tokenExpires = cred.expires ?? state.tokenExpires
    state.email = cred.email ?? state.email
    state.lastSyncAt = Date.now()
    state.lastError = ''
    writeZenState(state)
    log('zen-lane: token rotated (CLI renewed) → aggregate credential updated')
  } catch (error) {
    const cur = readZenState()
    cur.lastError = `token-sync: ${String(error?.message ?? error)}`
    writeZenState(cur)
    log(`zen-lane: token sync FAILED ${cur.lastError}`)
  }
}

function startZenTokenSync() {
  const timer = setInterval(() => { void syncZenToken() }, ZEN_TOKEN_SYNC_MS)
  timer.unref?.()
}

/** 开机自愈：状态开着但 OFM 侧渠道丢失（上游更新/设置页重置）→ 重建。 */
async function healZenLane() {
  const state = readZenState()
  if (state.enabled !== true) return
  try {
    const r = await ofmApi('GET', `/providers?id=${ZEN_PROVIDER}`)
    const live = r.json?.configured
    if (live?.enabled === true && (live.apiKey || live.token)) return
    log('zen-lane: heal — state on but aggregate lane missing, rebuilding')
    await applyZenLane(true)
  } catch (e) { log(`zen-lane: heal check failed (non-fatal) ${String(e?.message ?? e)}`) }
}

/** 开关操作校验：dsh-auth cookie 验签（与宿主同机信任域，防跨源误触）。 */
function verifyZenAuth(req) {
  try {
    /* 请求已经到宿主了，socket 上的 localPort 就是权威端口——比任何推断都准。 */
    const port = learnHostPort(req) || hostPort()
    const authority = `127.0.0.1:${port}`
    /* 设置窗口是 dsh-app://app/ 独立 origin，没有 127.0.0.1 的 dsh-auth cookie——
       同源 app 请求凭「loopback socket + 应用自身 Origin（或无 Origin）」放行；
       浏览器跨站 POST 必带外站 Origin，仍然被拒（CSRF 防线不丢）。 */
    const origin = String(req.headers?.origin ?? '')
    const appOrigin = origin === '' || origin === 'dsh-app://app' || origin === 'dsh-app://app/' || origin === `http://127.0.0.1:${port}` || origin === `http://127.0.0.1:${port}/`
    const ra = String(req.socket?.remoteAddress ?? '')
    const loopback = ra === '127.0.0.1' || ra === '::1' || ra === '::ffff:127.0.0.1'
    if (appOrigin && loopback) return true
    const raw = String(req.headers?.cookie ?? '')
    const name = 'dsh-auth-' + Buffer.from(createHash('sha256').update(authority).digest()).toString('base64url')
    const pair = raw.split(/;\s*/u).find(c => c.startsWith(`${name}=v1.`))
    if (!pair) return false
    const [p64, sig] = pair.slice(name.length + 4).split('.')
    const secret = Buffer.from(readFileSync(join(dshHomeDir(), '.credentials.yaml'), 'utf8').match(/secret:\s*(\S+)/)[1], 'base64url')
    if (createHmac('sha256', secret).update(p64).digest('base64url') !== sig) return false
    const payload = JSON.parse(Buffer.from(p64, 'base64url').toString('utf8'))
    return payload?.authority === authority && Number(payload?.expiresAt) > Date.now()
  } catch { return false }
}

/** 路由：GET 状态 / POST {enabled}。挂在宿主 webServer（同 adapter-compat 模式）。 */
/** OFM 侧 opencode_zen 渠道实况（聚合渠道=当前网关车道的权威状态）。 */
async function readLiveLane() {
  try {
    const r = await ofmApi('GET', `/providers?id=${ZEN_PROVIDER}`)
    const c = r.json?.configured
    return c
      ? { enabled: c.enabled === true, hasKey: Boolean(c.apiKey), models: c.models?.length ?? 0, discovered: c.discovered?.length ?? 0, lastTest: c.lastTest ?? null }
      : null
  } catch { /* OFM 未起/端口变化：live 留空 */ }
  return null
}

function installZenLaneRoutes(ctx) {
  try {
    const web = ctx?.get?.('webServer') ?? ctx?.webServer
    if (!web || typeof web.register !== 'function') {
      log('zen-lane: webServer unavailable (routes dormant until reload)')
      return
    }
    const reply = (res, status, obj) => {
      try { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-transform' }); res.end(JSON.stringify(obj)) } catch { /* ignore */ }
    }
    web.register({
      kind: 'exact',
      path: '/api/ofm-patch/zen-lane',
      handler: async (req, res) => {
        if (req.method === 'GET') {
          const state = readZenState()
          const live = await readLiveLane()
          return reply(res, 200, { ok: true, state, live })
        }
        if (req.method === 'POST') {
          if (!verifyZenAuth(req)) return reply(res, 401, { ok: false, error: 'bad dsh-auth cookie' })
          let body = ''
          try { for await (const chunk of req) { body += chunk; if (body.length > 16384) throw new Error('body too large') } } catch { /* clamp */ }
          let parsed = {}
          try { parsed = JSON.parse(body || '{}') } catch { /* empty body */ }
          const state = await applyZenLane(parsed.enabled === true)
          const live = await readLiveLane()
          return reply(res, 200, { ok: !state.lastError, state, live, error: state.lastError || undefined })
        }
        return reply(res, 405, { ok: false, error: 'method-not-allowed' })
      },
    })
    log('zen-lane: routes registered (/api/ofm-patch/zen-lane)')
  } catch (e) { log(`zen-lane: route install FAILED ${String(e?.message ?? e)}`) }
}

/* ── 自动清理 OpenCode 桥接会话（2026-12-02）─────────────────────────────
 * 背景：zen 网关每段对话在 opencode 侧建会话，只有「换新即自清」和手动清理，
 * 聊完不再打开的会话永久积压（用户实测 34/35）。策略见 src/auto-cleanup.js 头注：
 * 只动桥接会话、最新 N 个永远保留、超过保留天数且超过最小空闲才删、服务没跑
 * 就跳过、删完剪绑定条目。开关与参数落 $DSH_HOME/our-free-model-patch/auto-cleanup.json。 */
async function loadAutoCleanupModule() {
  const { pathToFileURL } = await import('node:url')
  return import(pathToFileURL(join(dshHomeDir(), 'plugin-src', 'dsh-ofm-patch', 'src', 'auto-cleanup.js')).href)
}

let autoCleanupRunning = false
async function runAutoCleanupTick(reason) {
  if (autoCleanupRunning) return
  autoCleanupRunning = true
  try {
    const ac = await loadAutoCleanupModule()
    const config = ac.readAutoCleanupConfig()
    if (config.enabled !== true) return
    const result = await ac.runAutoCleanup({ config, log })
    ac.writeAutoCleanupConfig({ last: { at: Date.now(), reason, ...result } })
    log(`auto-cleanup[${reason}]: matched=${result.matched ?? '-'} candidates=${result.candidates ?? '-'} deleted=${result.deleted ?? 0} pruned=${result.pruned ?? 0}${result.skipped ? ` skipped=${result.skipped}` : ''}`)
  } catch (error) {
    log(`auto-cleanup[${reason}]: FAILED (fail-open) ${String(error?.message ?? error)}`)
  } finally {
    autoCleanupRunning = false
  }
}

function installAutoCleanupRoutes(ctx) {
  try {
    const web = ctx?.get?.('webServer') ?? ctx?.webServer
    if (!web || typeof web.register !== 'function') return
    const reply = (res, status, obj) => {
      try { res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-transform' }); res.end(JSON.stringify(obj)) } catch { /* ignore */ }
    }
    web.register({
      kind: 'exact',
      path: '/api/ofm-patch/auto-cleanup',
      handler: async (req, res) => {
        try {
          const ac = await loadAutoCleanupModule()
          if (req.method === 'GET') return reply(res, 200, { ok: true, config: ac.readAutoCleanupConfig() })
          if (req.method === 'POST') {
            if (!verifyZenAuth(req)) return reply(res, 401, { ok: false, error: 'bad dsh-auth cookie' })
            let body = ''
            try { for await (const chunk of req) { body += chunk; if (body.length > 16384) throw new Error('body too large') } } catch { /* clamp */ }
            let parsed = {}
            try { parsed = JSON.parse(body || '{}') } catch { /* empty body */ }
            let config = ac.writeAutoCleanupConfig(parsed)
            let result = null
            if (parsed.runNow === true) {
              result = await ac.runAutoCleanup({ config })
              config = ac.writeAutoCleanupConfig({ last: { at: Date.now(), reason: 'manual-preview', ...result } })
            }
            return reply(res, 200, { ok: true, config, result })
          }
          return reply(res, 405, { ok: false, error: 'method-not-allowed' })
        } catch (error) {
          return reply(res, 502, { ok: false, error: String(error?.message ?? error) })
        }
      },
    })
    log('auto-cleanup: route registered (/api/ofm-patch/auto-cleanup)')
  } catch (e) { log(`auto-cleanup: route install FAILED ${String(e?.message ?? e)}`) }
}
