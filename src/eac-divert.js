/**
 * EAC 免费档改道（dsh-ofm-patch，2026-11-30）。
 *
 * # 为什么存在
 *
 * 上游 2.8.9 的 EAC 协付车道里，`opencode/*-free` 这几个模型**背后不是协付
 * 网关的独立额度，而是同一个 OpenCode 免费公共池**——实测
 * `opencode/deepseek-v4.1-flash-free` 走 EAC 直连仍返回
 * `Free usage limit reached … subscribe to OpenCode Go`（HTTP 429），
 * 与匿名车道撞的是同一堵墙。GitHub 授权（star + 登录）只决定「能不能进协付
 * 网关」，不给 OpenCode 池加额度，所以「已授权却动不了」是上游政策，不是配置错。
 *
 * 唯一真正能出字的路径：把请求交给**本机已登录的 opencode CLI**（Personal
 * 账号配额），也就是本插件 zen-gateway 一直在跑的桥接。2026-11-30 实测该桥接
 * 对 `deepseek-v4.1-flash-free` / `seaglass-alpha-free` 都返回正常正文。
 *
 * # 接法（零本体改动的关键）
 *
 * OFM 的 EAC 车道全部出网都过 `src/eac.js` 的模块私有 `laneFetch`，它刻意用
 * `node:https` 而非全局 fetch（issue #50：别的插件重写 fetch 会破坏 HMAC 签名）。
 * 同一个模块导出了一个测试 seam：
 *
 *     export const lane = { fetch: null, proxy: undefined }
 *
 * 本插件只**读取并设置这个导出对象上的 `fetch` 字段**，不修改本体任何文件、
 * 不重写 globalThis.fetch。命中规则的请求改投本地 zen-gateway；其余请求原样
 * 交回本体自己的 `directFetch`（原生 node:https 签名直连），因此 MiniMax /
 * Kimi / Mistral / NVIDIA 等真正的协付模型行为零变化。
 *
 * # 命中规则（宁可漏，不可错）
 *
 * 只接管「POST + 路径以 /chat/completions 结尾 + 模型 id 去掉 `opencode/`
 * 前缀后以 `-free` 结尾」。付费档、非 OpenCode 模型、GET listing 一律放行。
 *
 * @module src/eac-divert.js
 */

const INSTALLED = Symbol.for('dsh-ofm-patch.eac-divert')
const GATEWAY_PATH = '/api/ofm-patch/zen-gateway/chat/completions'
const HOP_HEADERS = new Set([
  'host', 'connection', 'content-length', 'accept-encoding', 'transfer-encoding',
  'x-ofm-timestamp', 'x-ofm-signature', 'x-ofm-user', 'authorization',
])

/** 本体模块句柄，按需动态 import（绝对路径 file:// URL，Windows 必需）。 */
async function loadEacModule(dshHome) {
  const { pathToFileURL } = await import('node:url')
  const { join } = await import('node:path')
  const url = pathToFileURL(join(dshHome, 'plugin-src', 'dsh-our-free-model', 'src', 'eac.js')).href
  return import(url)
}

/**
 * 这条请求该不该改道。
 * @returns {string} 改写后的模型 id（未剥前缀前的原值不参与），'' 表示不改道
 */
export function divertedModelFor({ method, url, body }) {
  if (method !== 'POST') return ''
  let pathname = ''
  try { pathname = new URL(url).pathname } catch { return '' }
  if (!pathname.endsWith('/chat/completions')) return ''
  let model = ''
  try { model = String(JSON.parse(body)?.model ?? '') } catch { return '' }
  const bare = model.replace(/^opencode\//u, '').trim()
  if (!/-free$/u.test(bare)) return ''
  // `a/b-free` 这类带别的前缀（如 poolside/x-free）不在本通道白名单语义内，
  // 交给网关自己判（它会按 -free 受理），但只有 opencode/ 与裸 id 是真免费档。
  return bare
}

/**
 * 安装改道。幂等；返回卸载函数。
 *
 * @param {{log?: (msg: string) => void, resolveHostPort?: () => Promise<number>, authCookie?: (host: string) => string}} options
 */
export async function installEacDivert(options = {}) {
  const log = options.log ?? (() => {})
  const resolveHostPort = options.resolveHostPort
  const authCookie = options.authCookie
  if (typeof resolveHostPort !== 'function' || typeof authCookie !== 'function') {
    log('eac-divert: missing resolveHostPort/authCookie — not installed')
    return () => {}
  }
  if (globalThis[INSTALLED] === true) return () => {}

  const dshHome = process.env.DSH_HOME ?? ''
  if (dshHome === '') {
    log('eac-divert: DSH_HOME unknown — not installed')
    return () => {}
  }

  let eac
  try {
    eac = typeof options.loadEac === 'function' ? await options.loadEac() : await loadEacModule(dshHome)
  } catch (error) {
    log(`eac-divert: cannot load OFM eac module (${String(error?.message ?? error)}) — not installed`)
    return () => {}
  }
  const lane = eac?.lane
  const directFetch = eac?.directFetch
  if (lane === null || typeof lane !== 'object' || typeof directFetch !== 'function') {
    log('eac-divert: OFM eac module exposes no lane seam — not installed')
    return () => {}
  }
  // 已有别的改道者：不抢，只报告。
  if (typeof lane.fetch === 'function') {
    log('eac-divert: lane.fetch already set by another owner — leaving it alone')
    return () => {}
  }

  const previous = lane.fetch ?? null
  /** 放行分支要调原生 laneFetch，而它见到 lane.fetch 是函数就会递归——必须串行化地临时摘掉。 */
  let passthroughChain = Promise.resolve()
  const nativePass = (url, init) => {
    const run = passthroughChain.then(async () => {
      lane.fetch = previous
      try { return await directFetch(url, init) } finally { lane.fetch = divert }
    })
    // 链尾吞掉异常，避免一次失败让后续放行永久挂起。
    passthroughChain = run.then(() => undefined, () => undefined)
    return run
  }

  const divert = async (url, init = {}) => {
    const { method = 'GET', headers = {}, body, signal } = init
    const bare = divertedModelFor({ method, url, body })
    if (bare === '') return nativePass(url, init)

    let payload
    try { payload = JSON.parse(body) } catch { return nativePass(url, init) }
    payload.model = bare

    let port = 0
    try { port = await resolveHostPort() } catch { /* 落到下面的失败分支 */ }
    if (!Number.isInteger(port) || port <= 0) {
      throw new Error('EAC 免费档改道失败：找不到宿主端口，无法连接本地代发网关')
    }
    const host = `127.0.0.1:${port}`
    let cookie = ''
    try { cookie = authCookie(host) } catch { cookie = '' }
    if (cookie === '') {
      throw new Error('EAC 免费档改道失败：无法为本地代发网关签发会话凭据')
    }

    const forwarded = { 'content-type': 'application/json', accept: 'text/event-stream', 'user-agent': 'dsh-ofm-patch' }
    for (const [name, value] of Object.entries(headers ?? {})) {
      const key = String(name).toLowerCase()
      if (HOP_HEADERS.has(key)) continue
      forwarded[key] = value
    }
    forwarded.cookie = cookie

    log(`eac-divert: ${payload.model} → local bridge`)
    const response = await globalThis.fetch(`http://${host}${GATEWAY_PATH}`, {
      method: 'POST',
      headers: forwarded,
      body: JSON.stringify(payload),
      signal,
    })
    // 网关的错误信封原样交回，由本体按同一套 vocabulary 分类——不改写成成功。
    return response
  }

  lane.fetch = divert
  globalThis[INSTALLED] = true
  log('eac-divert: installed (opencode/*-free → local opencode bridge)')

  return () => {
    try {
      if (lane.fetch === divert) lane.fetch = previous
      globalThis[INSTALLED] = false
    } catch { /* 卸载失败无害：改道本身 fail-open */ }
  }
}
