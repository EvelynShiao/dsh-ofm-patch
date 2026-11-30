/**
 * eac-divert 离线套件：命中规则、改道路由、放行分支不递归、卸载还原。
 * 不出网：本地起一个假网关，注入假 eac 模块。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'

process.env.DSH_HOME = process.env.DSH_HOME ?? 'C:/tmp/ofm-divert-test'
const { installEacDivert, divertedModelFor } = await import('../src/eac-divert.js')

test('命中规则：只接管 opencode/*-free 与裸 -free 的 POST 轮次', () => {
  const url = 'https://relay.example/eac/v1/chat/completions'
  assert.equal(divertedModelFor({ method: 'POST', url, body: JSON.stringify({ model: 'opencode/deepseek-v4.1-flash-free' }) }), 'deepseek-v4.1-flash-free')
  assert.equal(divertedModelFor({ method: 'POST', url, body: JSON.stringify({ model: 'seaglass-alpha-free' }) }), 'seaglass-alpha-free')
  // 真正的协付模型与付费档一律放行
  assert.equal(divertedModelFor({ method: 'POST', url, body: JSON.stringify({ model: 'minimaxai/minimax-m3.1-flash' }) }), '')
  assert.equal(divertedModelFor({ method: 'POST', url, body: JSON.stringify({ model: 'mistralai/mistral-large-4-1t-a52b' }) }), '')
  assert.equal(divertedModelFor({ method: 'POST', url, body: JSON.stringify({ model: 'nvidia/nemotron-3.5-lightning-30b-a3b' }) }), '')
  // 非轮次请求（listing / 其他路径）不碰
  assert.equal(divertedModelFor({ method: 'GET', url: 'https://relay.example/eac/v1/models', body: '' }), '')
  assert.equal(divertedModelFor({ method: 'POST', url: 'https://relay.example/eac/v1/responses', body: JSON.stringify({ model: 'x-free' }) }), '')
  // 坏 body 不接管
  assert.equal(divertedModelFor({ method: 'POST', url, body: 'not json' }), '')
})

/** 假网关：记录收到的请求，回一段最小 SSE。 */
async function fakeGateway() {
  const calls = []
  const server = http.createServer((req, res) => {
    const chunks = []
    req.on('data', c => chunks.push(c))
    req.on('end', () => {
      calls.push({ url: req.url, headers: req.headers, body: JSON.parse(Buffer.concat(chunks).toString('utf8')) })
      res.writeHead(200, { 'content-type': 'text/event-stream' })
      res.end('data: {"choices":[{"index":0,"delta":{"content":"收到"},"finish_reason":"stop"}]}\n\ndata: [DONE]\n\n')
    })
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { port: server.address().port, calls, close: () => new Promise(r => server.close(r)) }
}

/** 假 OFM eac 模块：lane seam + 原生 directFetch 计数。 */
function fakeEac() {
  const native = []
  const lane = { fetch: null, proxy: undefined }
  const directFetch = async (url, init) => {
    native.push({ url, method: init?.method })
    return new Response('native', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  return { module: { lane, directFetch }, lane, native }
}

test('改道：opencode/*-free 转本地网关并剥掉前缀，其余交回原生直连', async () => {
  const gateway = await fakeGateway()
  const fake = fakeEac()
  const dispose = await installEacDivert({
    loadEac: async () => fake.module,
    resolveHostPort: async () => gateway.port,
    authCookie: () => 'dsh-auth-test=v1.x.y',
  })
  try {
    const diverted = await fake.lane.fetch('https://relay.example/eac/v1/chat/completions', {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-ofm-signature': 'sig', 'x-ofm-user': 'utok', 'x-trace': 'keep' },
      body: JSON.stringify({ model: 'opencode/deepseek-v4.1-flash-free', stream: true, messages: [{ role: 'user', content: 'hi' }] }),
    })
    assert.equal(diverted.status, 200)
    assert.equal(gateway.calls.length, 1)
    assert.equal(gateway.calls[0].body.model, 'deepseek-v4.1-flash-free', '前缀必须剥掉，CLI 认裸 id')
    assert.equal(gateway.calls[0].headers.cookie, 'dsh-auth-test=v1.x.y')
    assert.equal(gateway.calls[0].headers['x-trace'], 'keep', '非跳数头应透传')
    assert.equal(gateway.calls[0].headers['x-ofm-signature'], undefined, '签名头不能带到本地网关')

    // 协付模型：必须走原生 node:https 直连，不能被改道
    await fake.lane.fetch('https://relay.example/eac/v1/chat/completions', {
      method: 'POST',
      headers: {},
      body: JSON.stringify({ model: 'minimaxai/minimax-m3.1-flash', messages: [] }),
    })
    assert.equal(fake.native.length, 1, '协付模型走原生')
    assert.equal(gateway.calls.length, 1, '协付模型不得到网关')

    // GET listing 也走原生
    await fake.lane.fetch('https://relay.example/eac/v1/models', { method: 'GET' })
    assert.equal(fake.native.length, 2)

    // 放行后 lane.fetch 必须复原，否则下一次改道失效
    assert.equal(typeof fake.lane.fetch, 'function')
  } finally {
    dispose()
    await gateway.close()
  }
})

test('放行分支不递归：原生 directFetch 不会撞回改道函数', async () => {
  const gateway = await fakeGateway()
  const fake = fakeEac()
  // 原生实现若看到 lane.fetch 是函数就递归——模拟本体行为
  const realDirect = fake.module.directFetch
  fake.module.directFetch = async (url, init) => {
    if (typeof fake.lane.fetch === 'function') throw new Error('recursive laneFetch')
    return realDirect(url, init)
  }
  const dispose = await installEacDivert({
    loadEac: async () => fake.module,
    resolveHostPort: async () => gateway.port,
    authCookie: () => 'c',
  })
  try {
    const out = await fake.lane.fetch('https://relay.example/eac/v1/chat/completions', {
      method: 'POST',
      headers: {},
      body: JSON.stringify({ model: 'moonshotai/kimi-k3.1-pro' }),
    })
    assert.equal(await out.text(), 'native')
  } finally {
    dispose()
    await gateway.close()
  }
})

test('缺端口或签不出凭据时明确失败，不伪装成功', async () => {
  const fake = fakeEac()
  const dispose = await installEacDivert({
    loadEac: async () => fake.module,
    resolveHostPort: async () => 0,
    authCookie: () => 'c',
  })
  try {
    await assert.rejects(
      fake.lane.fetch('https://relay.example/eac/v1/chat/completions', {
        method: 'POST', headers: {}, body: JSON.stringify({ model: 'opencode/beam-free' }),
      }),
      /找不到宿主端口/,
    )
  } finally {
    dispose()
  }
})

test('卸载后还原 lane.fetch，不残留改道', async () => {
  const gateway = await fakeGateway()
  const fake = fakeEac()
  const dispose = await installEacDivert({
    loadEac: async () => fake.module,
    resolveHostPort: async () => gateway.port,
    authCookie: () => 'c',
  })
  assert.equal(typeof fake.lane.fetch, 'function')
  dispose()
  assert.equal(fake.lane.fetch, null)
  await gateway.close()
})
