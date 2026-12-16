#!/usr/bin/env node
// 调试代理：代替 server.js 挂在 TCP 29133，把收到的每个请求完整记录下来，
// 再转发到官方账号服务器（默认 https://live.radiance.thatgamecompany.com:443）。
// 无第三方依赖。用法见 tools/debug_proxy/README.md。
import http from 'node:http'
import https from 'node:https'
import tls from 'node:tls'
import net from 'node:net'
import zlib from 'node:zlib'
import { readFileSync, mkdirSync, createWriteStream } from 'node:fs'
import { dirname } from 'node:path'
import { pathToFileURL } from 'node:url'

const env = process.env

export function configFromEnv() {
  return {
    port: env.SKY_PORT === undefined ? 29133 : Number(env.SKY_PORT),
    bind: env.DEBUG_PROXY_BIND || '0.0.0.0',
    upstream: env.DEBUG_PROXY_UPSTREAM || 'https://live.radiance.thatgamecompany.com',
    logFile: env.DEBUG_PROXY_LOG === undefined ? 'logs/debug-proxy.jsonl' : (env.DEBUG_PROXY_LOG === 'off' ? '' : env.DEBUG_PROXY_LOG),
    bodyMax: Number(env.DEBUG_PROXY_BODY_MAX || 262144),
    verbose: env.DEBUG_PROXY_VERBOSE === '1',
    redact: env.DEBUG_PROXY_REDACT === '1',
    insecureUpstream: env.DEBUG_PROXY_INSECURE === '1',
    tls: env.SKY_TLS_CERT && env.SKY_TLS_KEY ? { cert: readFileSync(env.SKY_TLS_CERT), key: readFileSync(env.SKY_TLS_KEY) } : null,
  }
}

// ---------- 记录用的小工具 ----------

class Capture {
  constructor(max) { this.max = max; this.chunks = []; this.size = 0; this.total = 0 }
  push(c) {
    this.total += c.length
    if (this.size < this.max) {
      const s = c.subarray(0, this.max - this.size)
      this.chunks.push(s)
      this.size += s.length
    }
  }
  get buffer() { return Buffer.concat(this.chunks) }
  get truncated() { return this.total > this.size }
}

const SECRET = /pass|token|signature|secret|authorization|cookie|credential|session|(^|_|-)(sig|key)$/i
const mask = v => `<redacted len=${String(v).length}>`

function redactJson(v, k = '') {
  if (Array.isArray(v)) return v.map(x => redactJson(x, k))
  if (v && typeof v === 'object') return Object.fromEntries(Object.entries(v).map(([a, b]) => [a, redactJson(b, a)]))
  return k && SECRET.test(k) && v !== null && v !== '' ? mask(v) : v
}
function redactHeaders(h) {
  return Object.fromEntries(Object.entries(h).map(([k, v]) => [k, SECRET.test(k) ? mask(Array.isArray(v) ? v.join(',') : v) : v]))
}
function redactParams(qs) {
  const p = new URLSearchParams(qs)
  for (const k of [...p.keys()]) if (SECRET.test(k)) p.set(k, mask(p.get(k)))
  return p.toString()
}
function redactUrl(u) {
  const i = u.indexOf('?')
  return i < 0 ? u : u.slice(0, i + 1) + redactParams(u.slice(i + 1))
}
function redactText(text, headers) {
  const ct = String(headers['content-type'] || '')
  try {
    if (/json/i.test(ct) || /^\s*[{[]/.test(text)) return JSON.stringify(redactJson(JSON.parse(text)))
    if (/x-www-form-urlencoded/i.test(ct)) return redactParams(text)
  } catch { /* 不是合法 JSON，原样保留 */ }
  return text
}

// 把抓到的 body 变成可写进日志的对象：能解压就解压，是文本就存文本，否则存 base64。
function renderBody(cap, headers, redact) {
  let buf = cap.buffer
  const out = { size: cap.total }
  if (cap.truncated) out.truncated = true
  if (!buf.length) return out
  const enc = String(headers['content-encoding'] || '').toLowerCase()
  if (enc && enc !== 'identity') {
    try {
      if (enc === 'gzip' || enc === 'x-gzip') buf = zlib.gunzipSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
      else if (enc === 'deflate') buf = zlib.inflateSync(buf, { finishFlush: zlib.constants.Z_SYNC_FLUSH })
      else if (enc === 'br') buf = zlib.brotliDecompressSync(buf, { finishFlush: zlib.constants.BROTLI_OPERATION_FLUSH })
      out.decodedFrom = enc
    } catch { out.note = `content-encoding ${enc} 解压失败，以下是原始字节` }
  }
  return { ...out, ...renderBuf(buf, cap.truncated, redact, headers) }
}
function renderBuf(buf, truncated = false, redact = false, headers = {}) {
  const s = buf.toString('utf8')
  const probe = truncated ? s.slice(0, -3) : s
  if (!buf.includes(0) && !probe.includes('\uFFFD')) return { text: redact ? redactText(s, headers) : s }
  return redact ? { binary: true } : { base64: buf.toString('base64') }
}

function makeLogger(cfg) {
  let stream = null
  if (cfg.logFile) {
    mkdirSync(dirname(cfg.logFile), { recursive: true })
    stream = createWriteStream(cfg.logFile, { flags: 'a' })
  }
  return {
    write(rec) { stream?.write(JSON.stringify({ ts: new Date().toISOString(), ...rec }) + '\n') },
    close: () => new Promise(r => (stream ? stream.end(r) : r())),
  }
}

const clock = () => new Date().toISOString().slice(11, 23)
const kb = n => (n < 1024 ? `${n}B` : `${(n / 1024).toFixed(1)}KB`)
const preview = (b, n) => {
  const t = b.text ?? (b.base64 !== undefined ? `<二进制 ${b.size}B>` : b.binary ? `<二进制 ${b.size}B>` : '')
  return t.length > n ? t.slice(0, n) + '…' : t
}

// ---------- 头处理 ----------

const HOP = new Set(['connection', 'keep-alive', 'proxy-connection', 'proxy-authenticate', 'proxy-authorization', 'te', 'trailer', 'upgrade'])
// 隧道 / CDN 加的头不要带给官方（cdn-loop 等可能让官方的 CDN 拒绝请求，也会暴露你的服务器）
const EDGE = /^(cf-|x-forwarded-|x-real-ip$|forwarded$|cdn-loop$|true-client-ip$|x-envoy-|via$)/

function upstreamHeaders(h, upHost, isUpgrade) {
  const out = {}
  for (const [k, v] of Object.entries(h)) {
    if (EDGE.test(k)) continue
    if (!isUpgrade && HOP.has(k)) continue
    // 不让 WebSocket 协商压缩，日志里才是明文
    if (isUpgrade && k === 'sec-websocket-extensions') continue
    out[k] = v
  }
  out.host = upHost
  return out
}

// ---------- WebSocket 帧（只用于记录，不改动转发的字节）----------

const WS_OPS = { 0: 'continuation', 1: 'text', 2: 'binary', 8: 'close', 9: 'ping', 10: 'pong' }
class WsTap {
  constructor(emit) { this.buf = Buffer.alloc(0); this.emit = emit; this.dead = false }
  push(chunk) {
    if (this.dead) return
    this.buf = Buffer.concat([this.buf, chunk])
    for (;;) {
      const b = this.buf
      if (b.length < 2) return
      const fin = !!(b[0] & 0x80), rsv1 = !!(b[0] & 0x40), op = b[0] & 0xf, masked = !!(b[1] & 0x80)
      let len = b[1] & 0x7f, off = 2
      if (len === 126) { if (b.length < 4) return; len = b.readUInt16BE(2); off = 4 }
      else if (len === 127) { if (b.length < 10) return; len = Number(b.readBigUInt64BE(2)); off = 10 }
      if (len > 32 * 1024 * 1024) { this.dead = true; this.buf = Buffer.alloc(0); return }
      let key
      if (masked) { if (b.length < off + 4) return; key = b.subarray(off, off + 4); off += 4 }
      if (b.length < off + len) return
      const payload = Buffer.from(b.subarray(off, off + len))
      if (key) for (let i = 0; i < payload.length; i++) payload[i] ^= key[i & 3]
      this.buf = b.subarray(off + len)
      this.emit({ opcode: WS_OPS[op] ?? op, fin, rsv1, payload })
    }
  }
}

// ---------- 代理本体 ----------

export async function startProxy(overrides = {}) {
  const cfg = { ...configFromEnv(), ...overrides }
  const print = cfg.quiet ? () => {} : console.log
  const logger = makeLogger(cfg)
  const up = new URL(cfg.upstream)
  const upTls = up.protocol === 'https:'
  const upPort = Number(up.port || (upTls ? 443 : 80))
  const lib = upTls ? https : http
  const agent = new lib.Agent({ keepAlive: true, maxSockets: 64 })
  const verifyUpstream = !cfg.insecureUpstream
  const R = cfg.redact
  let reqSeq = 0, connSeq = 0

  const publicBase = req => {
    const proto = String(req.headers['x-forwarded-proto'] || '').split(',')[0].trim() || (cfg.tls ? 'https' : 'http')
    return `${proto}://${req.headers.host || 'localhost'}`
  }
  const hostRe = new RegExp(`https?://${up.host.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'ig')
  const domainRe = new RegExp(`(domain=)\\.?${up.hostname.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`, 'i')
  const rewriteResponseHeader = (name, value, req) => {
    const k = name.toLowerCase()
    if (k === 'location') return value.replace(hostRe, publicBase(req))
    if (k === 'set-cookie') {
      const h = String(req.headers.host || '').replace(/:\d+$/, '')
      return h ? value.replace(domainRe, `$1${h}`) : value
    }
    return value
  }

  const conns = new Set()
  const onConn = socket => {
    const c = { id: ++connSeq, remote: `${socket.remoteAddress}:${socket.remotePort}`, t0: Date.now(), requests: 0 }
    socket._dbg = c
    conns.add(socket)
    logger.write({ type: 'conn_open', conn: c.id, remote: c.remote })
    print(`${clock()} [c${c.id}] 连接 ${c.remote}`)
    socket.on('close', () => {
      conns.delete(socket)
      const ms = Date.now() - c.t0
      logger.write({ type: 'conn_close', conn: c.id, remote: c.remote, requests: c.requests, bytesRead: socket.bytesRead, bytesWritten: socket.bytesWritten, ms })
      print(`${clock()} [c${c.id}] 断开 ${c.remote} 请求 ${c.requests} 个  收 ${kb(socket.bytesRead)} 发 ${kb(socket.bytesWritten)}  ${ms}ms`)
    })
  }

  const handler = (req, res) => {
    const id = ++reqSeq, t0 = Date.now(), conn = req.socket._dbg ?? { id: 0, remote: '?' }
    conn.requests++
    const reqCap = new Capture(cfg.bodyMax), resCap = new Capture(cfg.bodyMax)
    let status = 0, statusMessage = '', resHeaders = {}, error, upRes0

    const upReq = lib.request({
      agent, host: up.hostname, port: upPort, method: req.method, path: req.url,
      headers: upstreamHeaders(req.headers, up.host, false),
      ...(upTls ? { servername: net.isIP(up.hostname) ? undefined : up.hostname, rejectUnauthorized: verifyUpstream } : {}),
    }, upRes => {
      upRes0 = upRes
      status = upRes.statusCode; statusMessage = upRes.statusMessage; resHeaders = upRes.headers
      const flat = []
      for (let i = 0; i < upRes.rawHeaders.length; i += 2) {
        const k = upRes.rawHeaders[i]
        if (HOP.has(k.toLowerCase())) continue
        flat.push(k, rewriteResponseHeader(k, upRes.rawHeaders[i + 1], req))
      }
      res.writeHead(status, statusMessage, flat)
      upRes.on('data', c => resCap.push(c))
      upRes.on('error', e => { error = `upstream response: ${e.message}`; res.destroy() })
      upRes.pipe(res)
    })
    upReq.setTimeout(60000, () => upReq.destroy(new Error('upstream timeout (60s)')))
    upReq.on('error', e => {
      error = `upstream: ${e.message}`
      if (!res.headersSent) { status = 502; res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' }); res.end(`debug proxy: 上游失败 - ${e.message}\n`) }
      else res.destroy()
    })
    req.on('data', c => reqCap.push(c))
    req.on('error', e => { error = `client request: ${e.message}`; upReq.destroy() })
    req.pipe(upReq)

    res.on('close', () => {
      const aborted = !res.writableFinished
      if (aborted) { error ??= '客户端在响应完成前断开'; upReq.destroy(); upRes0?.destroy() }
      const ms = Date.now() - t0
      const reqBody = renderBody(reqCap, req.headers, R), resBody = renderBody(resCap, resHeaders, R)
      logger.write({
        type: 'http', id, conn: conn.id, remote: conn.remote, xff: req.headers['x-forwarded-for'],
        method: req.method, url: R ? redactUrl(req.url) : req.url, httpVersion: req.httpVersion,
        reqHeaders: R ? redactHeaders(req.headers) : req.headers, req: reqBody,
        status, statusMessage, resHeaders: R ? redactHeaders(resHeaders) : resHeaders, res: resBody,
        ms, upstream: up.origin, ...(error ? { error } : {}),
      })
      print(`${clock()} [c${conn.id}] #${id} ${req.method} ${R ? redactUrl(req.url) : req.url} -> ${status || '---'}  ${ms}ms  请求 ${kb(reqBody.size)} 响应 ${kb(resBody.size)}${error ? `  !! ${error}` : ''}`)
      if (cfg.verbose) {
        const hdr = h => Object.entries(R ? redactHeaders(h) : h).map(([k, v]) => `      ${k}: ${v}`).join('\n')
        print(`    请求头:\n${hdr(req.headers)}`)
        if (reqBody.size) print(`    请求体: ${preview(reqBody, 4000)}`)
        print(`    响应头:\n${hdr(resHeaders)}`)
        if (resBody.size) print(`    响应体: ${preview(resBody, 4000)}`)
      } else {
        if (reqBody.size) print(`    请求体: ${preview(reqBody, 200)}`)
        if (resBody.size) print(`    响应体: ${preview(resBody, 200)}`)
      }
    })
  }

  const server = cfg.tls ? https.createServer(cfg.tls, handler) : http.createServer(handler)

  // WebSocket：转发升级请求，之后双向原样转发字节，同时解析帧写日志
  server.on('upgrade', (req, socket, head) => {
    const id = ++reqSeq, t0 = Date.now(), conn = socket._dbg ?? { id: 0, remote: '?' }
    conn.requests++
    const upSock = upTls
      ? tls.connect({ host: up.hostname, port: upPort, servername: net.isIP(up.hostname) ? undefined : up.hostname, rejectUnauthorized: verifyUpstream })
      : net.connect({ host: up.hostname, port: upPort })
    const frame = dir => new WsTap(f => {
      const body = renderBuf(f.payload.subarray(0, cfg.bodyMax), f.payload.length > cfg.bodyMax, R)
      logger.write({ type: 'ws_frame', id, conn: conn.id, dir, opcode: f.opcode, fin: f.fin, rsv1: f.rsv1, size: f.payload.length, ...(R && body.text === undefined ? {} : body) })
      print(`${clock()} [c${conn.id}] #${id} WS ${dir === 'c2s' ? '客户端→官方' : '官方→客户端'} ${f.opcode} ${kb(f.payload.length)}  ${preview({ ...body, size: f.payload.length }, cfg.verbose ? 4000 : 200)}`)
    })
    const c2s = frame('c2s'), s2c = frame('s2c')
    const log = e => { logger.write({ type: 'ws_error', id, conn: conn.id, error: e.message }); print(`${clock()} [c${conn.id}] #${id} WS 错误 ${e.message}`) }
    upSock.on('error', e => { log(e); socket.destroy() })
    socket.on('error', e => { log(e); upSock.destroy() })
    upSock.on('close', () => socket.destroy())
    socket.on('close', () => {
      upSock.destroy()
      logger.write({ type: 'ws_close', id, conn: conn.id, ms: Date.now() - t0 })
      print(`${clock()} [c${conn.id}] #${id} WS 关闭  ${Date.now() - t0}ms`)
    })
    upSock.once(upTls ? 'secureConnect' : 'connect', () => {
      const hs = upstreamHeaders(req.headers, up.host, true)
      let reqHead = `${req.method} ${req.url} HTTP/1.1\r\n`
      for (const [k, v] of Object.entries(hs)) for (const x of [].concat(v)) reqHead += `${k}: ${x}\r\n`
      upSock.write(reqHead + '\r\n')
      logger.write({ type: 'ws_open', id, conn: conn.id, remote: conn.remote, url: R ? redactUrl(req.url) : req.url, reqHeaders: R ? redactHeaders(req.headers) : req.headers })
      print(`${clock()} [c${conn.id}] #${id} WS 升级 ${R ? redactUrl(req.url) : req.url}`)
      if (head.length) { upSock.write(head); c2s.push(head) }
      socket.on('data', d => c2s.push(d))
      let headBuf = Buffer.alloc(0), headDone = false, isWs = false
      upSock.on('data', d => {
        if (headDone) { if (isWs) s2c.push(d); return }
        headBuf = Buffer.concat([headBuf, d])
        const end = headBuf.indexOf('\r\n\r\n')
        if (end < 0) return
        headDone = true
        const lines = headBuf.subarray(0, end).toString('latin1').split('\r\n')
        const statusLine = lines.shift()
        isWs = / 101 /.test(statusLine)
        const hdrs = {}
        for (const l of lines) { const i = l.indexOf(':'); if (i > 0) hdrs[l.slice(0, i).toLowerCase()] = l.slice(i + 1).trim() }
        logger.write({ type: 'ws_upgrade_response', id, conn: conn.id, statusLine, resHeaders: R ? redactHeaders(hdrs) : hdrs })
        print(`${clock()} [c${conn.id}] #${id} WS 官方响应 ${statusLine}`)
        if (isWs) s2c.push(headBuf.subarray(end + 4))
      })
      socket.pipe(upSock)
      upSock.pipe(socket)
    })
  })

  // 无法解析成 HTTP 的 TCP 数据（比如不是 HTTP 的协议、坏请求）：记录原始字节
  server.on('clientError', (err, socket) => {
    const raw = err.rawPacket ? Buffer.from(err.rawPacket) : Buffer.alloc(0)
    const c = socket._dbg
    logger.write({ type: 'tcp_unparsed', conn: c?.id, remote: c?.remote, error: err.code || err.message, bytes: raw.length, ...renderBuf(raw.subarray(0, 4096), raw.length > 4096) })
    print(`${clock()} [c${c?.id ?? '?'}] 无法解析为 HTTP: ${err.code || err.message}  ${raw.length}B  ${JSON.stringify(raw.subarray(0, 64).toString('latin1'))}`)
    if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n')
    else socket.destroy()
  })
  server.on('tlsClientError', (err, socket) => {
    logger.write({ type: 'tls_error', remote: `${socket.remoteAddress}:${socket.remotePort}`, error: err.code || err.message })
    print(`${clock()} TLS 握手失败 ${socket.remoteAddress}: ${err.code || err.message}`)
  })
  server.on(cfg.tls ? 'secureConnection' : 'connection', onConn)

  await new Promise((resolve, reject) => { server.once('error', reject); server.listen(cfg.port, cfg.bind, resolve) })
  const port = server.address().port
  return {
    server, port, config: cfg,
    async close() {
      server.close()
      server.closeAllConnections?.()
      for (const s of conns) s.destroy()
      agent.destroy()
      await logger.close()
    },
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const p = await startProxy().catch(e => {
    console.error(e.code === 'EADDRINUSE' ? `端口 ${configFromEnv().port} 已被占用：请先停掉 server.js（或改 SKY_PORT）` : e)
    process.exit(1)
  })
  const c = p.config
  console.log(`debug proxy 监听 ${c.tls ? 'https' : 'http'}://${c.bind}:${p.port}  →  ${c.upstream}`)
  console.log(`日志文件: ${c.logFile || '(关闭)'}  脱敏: ${c.redact ? '开' : '关'}  详细输出: ${c.verbose ? '开' : '关'}`)
  if (!c.redact) console.log('注意：日志里有明文账号密码和令牌，不要提交或分享（logs/ 已在 .gitignore 中）。')
  for (const sig of ['SIGINT', 'SIGTERM']) process.on(sig, () => p.close().then(() => process.exit(0)))
}
