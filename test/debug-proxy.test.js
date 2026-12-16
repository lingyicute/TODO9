import test from 'node:test'
import assert from 'node:assert/strict'
import http from 'node:http'
import net from 'node:net'
import { mkdtempSync, readFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { WebSocketServer, WebSocket } from 'ws'
import { startProxy } from '../tools/debug_proxy/proxy.js'

// 本地假「官方服务器」
let seen
const upstream = http.createServer((req, res) => {
  let body = ''
  req.on('data', c => (body += c))
  req.on('end', () => {
    seen = { method: req.method, url: req.url, headers: req.headers, body }
    if (req.url === '/redir') { res.writeHead(302, { location: `http://${req.headers.host}/done`, 'set-cookie': `a=1; Domain=${req.headers.host.split(':')[0]}; Path=/` }); return res.end() }
    res.writeHead(200, { 'content-type': 'application/json' })
    res.end(JSON.stringify({ result: 'success', echo: body }))
  })
})
const wss = new WebSocketServer({ server: upstream })
wss.on('connection', ws => ws.on('message', (m, bin) => ws.send(m, { binary: bin })))
await new Promise(r => upstream.listen(0, '127.0.0.1', r))
const upstreamUrl = `http://127.0.0.1:${upstream.address().port}`

const dir = mkdtempSync(join(tmpdir(), 'dbgproxy-'))
const logFile = join(dir, 'proxy.jsonl')
const proxy = await startProxy({ port: 0, bind: '127.0.0.1', upstream: upstreamUrl, logFile, quiet: true, tls: null })
const base = `http://127.0.0.1:${proxy.port}`

test('转发普通请求、改写 Host、去掉 CDN 头', async () => {
  const r = await fetch(base + '/account/auth/login?x=1', {
    method: 'POST',
    headers: { 'content-type': 'application/json', 'cf-connecting-ip': '1.2.3.4', 'x-forwarded-for': '1.2.3.4', 'cdn-loop': 'cloudflare' },
    body: JSON.stringify({ type: 'Steam', user: 'u', key: 'secret-key' }),
  })
  assert.equal(r.status, 200)
  assert.equal((await r.json()).result, 'success')
  assert.equal(seen.method, 'POST')
  assert.equal(seen.url, '/account/auth/login?x=1')
  assert.equal(seen.headers.host, `127.0.0.1:${upstream.address().port}`)
  assert.equal(seen.headers['cf-connecting-ip'], undefined)
  assert.equal(seen.headers['x-forwarded-for'], undefined)
  assert.equal(seen.headers['cdn-loop'], undefined)
  assert.deepEqual(JSON.parse(seen.body), { type: 'Steam', user: 'u', key: 'secret-key' })
})

test('Location 与 Set-Cookie 的域名改回客户端看到的主机', async () => {
  // fetch 不允许改 Host，用原始 http 请求
  const res = await new Promise((resolve, reject) => {
    http.get({ host: '127.0.0.1', port: proxy.port, path: '/redir', headers: { host: 'live.example.com' } }, resolve).on('error', reject)
  })
  assert.equal(res.statusCode, 302)
  assert.equal(res.headers.location, 'http://live.example.com/done')
  assert.match(res.headers['set-cookie'][0], /Domain=live\.example\.com/)
  res.resume()
})

test('WebSocket 双向转发并逐帧记录', async () => {
  const ws = new WebSocket(`ws://127.0.0.1:${proxy.port}/ws`)
  const got = await new Promise((resolve, reject) => {
    ws.on('open', () => ws.send('hello'))
    ws.on('message', m => { resolve(m.toString()); ws.close() })
    ws.on('error', reject)
  })
  assert.equal(got, 'hello')
  await new Promise(r => ws.on('close', r))
  await new Promise(r => setTimeout(r, 100))
})

test('非 HTTP 的 TCP 数据：返回 400 并记录原始字节', async () => {
  const reply = await new Promise((resolve, reject) => {
    const s = net.connect(proxy.port, '127.0.0.1', () => s.write('\x16\x03\x01garbage not http\r\n\r\n'))
    let d = ''
    s.on('data', c => (d += c))
    s.on('close', () => resolve(d))
    s.on('error', reject)
  })
  assert.match(reply, /^HTTP\/1\.1 400/)
})

test('日志文件内容', async () => {
  await proxy.close()
  upstream.closeAllConnections?.()
  await new Promise(r => upstream.close(r))
  const recs = readFileSync(logFile, 'utf8').trim().split('\n').map(l => JSON.parse(l))
  const login = recs.find(r => r.type === 'http' && r.url.startsWith('/account/auth/login'))
  assert.ok(login)
  assert.equal(login.status, 200)
  assert.equal(JSON.parse(login.req.text).key, 'secret-key')
  assert.equal(JSON.parse(login.res.text).result, 'success')
  assert.ok(recs.some(r => r.type === 'conn_open') && recs.some(r => r.type === 'conn_close'))
  const frames = recs.filter(r => r.type === 'ws_frame')
  assert.ok(frames.some(f => f.dir === 'c2s' && f.opcode === 'text' && f.text === 'hello'))
  assert.ok(frames.some(f => f.dir === 's2c' && f.opcode === 'text' && f.text === 'hello'))
  assert.ok(recs.some(r => r.type === 'ws_upgrade_response' && /101/.test(r.statusLine)))
  const bad = recs.find(r => r.type === 'tcp_unparsed')
  assert.ok(bad && bad.bytes > 0)
})

test('脱敏模式', async () => {
  const p2 = await startProxy({ port: 0, bind: '127.0.0.1', upstream: upstreamUrl, logFile: join(dir, 'r.jsonl'), quiet: true, redact: true, tls: null })
  // 上游已关闭，会得到 502，但请求侧仍应被脱敏记录
  await fetch(`http://127.0.0.1:${p2.port}/x?token=abc123`, { method: 'POST', headers: { 'content-type': 'application/json', authorization: 'Basic zzz' }, body: JSON.stringify({ password: 'hunter2', n: 1 }) })
  await p2.close()
  const rec = JSON.parse(readFileSync(join(dir, 'r.jsonl'), 'utf8').trim().split('\n').find(l => l.includes('"http"')))
  assert.ok(!JSON.stringify(rec).includes('hunter2'))
  assert.ok(!JSON.stringify(rec).includes('abc123'))
  assert.ok(!JSON.stringify(rec).includes('zzz'))
  assert.equal(JSON.parse(rec.req.text).n, 1)
})
