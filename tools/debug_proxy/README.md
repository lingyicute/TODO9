# 调试代理

挂在 TCP 29133，**代替 `server.js`**：把收到的每个请求完整记录下来，再转发给官方账号服务器
（默认 `https://live.radiance.thatgamecompany.com:443`），并把官方的响应原样还给客户端。
用来抓取官方登录流程的真实请求和响应，与 `server.js` 的实现逐字段对照。

```
手机（改包客户端）──443──▶ HTTPS 入口（反向代理 / Cloudflare Tunnel）──▶ 本代理 :29133 ──TLS 443──▶ 官方服务器
                                                                                │
                                                                                └─▶ logs/debug-proxy.jsonl + 控制台
```

没有第三方依赖，只要 Node.js 22+。

## 用法

```bash
# 1. 停掉 server.js（两者用同一个端口 29133）
# 2. 启动代理
npm run proxy
#    等价于: node tools/debug_proxy/proxy.js

# 3. 手机照常登录（入口、域名、反向代理都不用改）。看控制台，或：
tail -f logs/debug-proxy.jsonl | jq -c .
```

控制台示例：

```
04:59:35.631 [c1] 连接 203.0.113.5:41550
04:59:35.708 [c1] #1 POST /account/auth/login -> 200  74ms  请求 312B 响应 1.2KB
    请求体: {"type":"Steam","external_credentials":{...
    响应体: {"result":"success","authinfo":{...
04:59:35.709 [c1] 断开 203.0.113.5:41550 请求 1 个  收 166B 发 220B  78ms
```

调试完把 `npm run proxy` 停掉，再 `npm start` 换回自己的服务器。

## 记录什么

每行一条 JSON（`logs/debug-proxy.jsonl`，已在 `.gitignore` 中），`type` 字段区分：

| type | 内容 |
| --- | --- |
| `conn_open` / `conn_close` | TCP 连接建立 / 断开：来源地址、请求数、收发字节、时长 |
| `http` | 一次完整的 HTTP 请求和响应：方法、URL、请求头、请求体、状态码、响应头、响应体、耗时、`xff`（反向代理带来的真实 IP）、`error` |
| `ws_open` / `ws_upgrade_response` / `ws_frame` / `ws_close` | WebSocket：升级请求、官方的 101 响应、每一帧（方向 `c2s` 客户端→官方 / `s2c` 官方→客户端，opcode，内容）、关闭 |
| `tcp_unparsed` | 无法解析成 HTTP 的 TCP 数据：错误码、原始字节（文本或 base64） |
| `tls_error` | 只在代理自己提供 HTTPS 时出现：TLS 握手失败 |

body 规则：自动解压 gzip / deflate / br；文本直接存 `text`，二进制存 `base64`；每个 body 最多记录 `DEBUG_PROXY_BODY_MAX` 字节，超出时 `truncated: true`，`size` 仍是真实大小。

常用查询：

```bash
# 所有请求一览
jq -r 'select(.type=="http") | "\(.id)\t\(.method)\t\(.url)\t\(.status)\t\(.ms)ms"' logs/debug-proxy.jsonl

# 官方的登录响应（拿来对照 server.js 的 /account/auth/login）
jq 'select(.type=="http" and (.url|startswith("/account/auth/login"))) | {req: (.req.text|fromjson?), res: (.res.text|fromjson?)}' logs/debug-proxy.jsonl

# 官方返回了哪些响应头
jq 'select(.type=="http") | {url, status, resHeaders}' logs/debug-proxy.jsonl

# 只看出错的
jq -c 'select(.error or (.type=="tcp_unparsed"))' logs/debug-proxy.jsonl
```

## 环境变量

沿用 `server.js` 的 `SKY_PORT`、`SKY_TLS_CERT`、`SKY_TLS_KEY`，其余是新增的：

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SKY_PORT` | 29133 | 监听端口 |
| `SKY_TLS_CERT`、`SKY_TLS_KEY` | 无 | 设置后代理自己提供 HTTPS（和 `server.js` 一致） |
| `DEBUG_PROXY_BIND` | 0.0.0.0 | 监听地址；只在本机用可设 `127.0.0.1` |
| `DEBUG_PROXY_UPSTREAM` | https://live.radiance.thatgamecompany.com | 转发目标，`https://主机[:端口]` 或 `http://…` |
| `DEBUG_PROXY_LOG` | logs/debug-proxy.jsonl | 日志文件；设为 `off` 只在控制台输出 |
| `DEBUG_PROXY_BODY_MAX` | 262144 | 每个 body 最多记录的字节数 |
| `DEBUG_PROXY_VERBOSE` | 关 | 设为 1，控制台打印完整请求头、响应头和 body（默认只打印前 200 字符） |
| `DEBUG_PROXY_REDACT` | 关 | 设为 1，日志里的密码、令牌、签名、Cookie、Authorization 等替换成 `<redacted len=N>`（保留长度，方便对照格式） |
| `DEBUG_PROXY_INSECURE` | 关 | 设为 1，不校验上游证书（只在 `DEBUG_PROXY_UPSTREAM` 指向自签名测试服务时用） |

## 转发时做了什么

- `Host` 改成上游主机（官方服务器靠它路由），SNI 同样指向上游。
- 去掉隧道 / CDN 加的头：`X-Forwarded-*`、`CF-*`、`CDN-Loop`、`Via`、`X-Real-IP`、`Forwarded`、`True-Client-IP`。它们会暴露你的服务器，`CDN-Loop` 还可能让官方的 CDN 拒绝请求。
- 响应里的 `Location` 和 `Set-Cookie` 的 `Domain` 如果指向官方主机，会改成客户端访问的主机，避免客户端被重定向到官方域名。**响应 body 不改写。**
- WebSocket：去掉 `Sec-WebSocket-Extensions`，不协商 permessage-deflate，帧才是明文；升级后双向原样转发字节，记录只是旁路解析。
- 其余请求头、请求体、响应头、响应体都不动。

## 注意

- **日志含明文账号密码、会话令牌和设备密钥**，默认不脱敏，要就开 `DEBUG_PROXY_REDACT=1`。
- 代理没有认证，会把任何到达 29133 的请求转发到官方。只在调试时开，用完就停；不需要远程访问时设 `DEBUG_PROXY_BIND=127.0.0.1`。
- 这是 **HTTP 层**代理（含 WebSocket），不是纯 TCP 管道：必须解析请求才能改写 `Host`。非 HTTP 数据会被记录下来并回 400，不会转发。
- 只代理 TCP 29133。联机房间的 **UDP 19133** 不经过它。
- 官方的其他主机（`skynet`、`support`、StarWatch 等，见 `docs/PROTOCOL.md` 第 1 节）都会被当成 `live` 转发到同一个上游。如需抓别的主机，另起一个实例并设置 `DEBUG_PROXY_UPSTREAM`。
- 官方服务器是否接受请求取决于它自己：不合法的凭据只会得到官方的错误响应，这些也会被如实记录。

## 测试

`npm test` 已包含 `test/debug-proxy.test.js`：用本地假上游检查转发、`Host` 改写、CDN 头剔除、`Location` 改写、WebSocket 帧记录、非 HTTP 数据和脱敏。
