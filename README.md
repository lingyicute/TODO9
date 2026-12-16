# Sky 好友私服

给最多 8 位好友一起玩的 Sky: Children of the Light **0.35.6**（build 433304）私人服务器。

- 默认老号：跳过新手引导，默认家在遇境（CandleSpace），全部地图/传送门解锁。
- 全部服饰和先祖树物品默认解锁，蜡烛 9999、爱心 520、升华蜡烛 920、光翼 299。
- 一个 Node.js 进程，一个 JSON 数据文件，没有数据库。
- 自带网页控制台：建账号、改密码、管理好友。默认邀请制，只允许控制台创建的账号通过网页登录；客户端本地/游客登录和自助建号一律拒绝。
- 单个联机房间，UDP（ENet），最多 8 人。

> 非官方项目，与 thatgamecompany 无关，不含游戏数据文件。你需要自备安装包，并用 [`tools/client_patch`](tools/client_patch/README.md) 把它指向你的服务器。

## 快速开始

需要 Node.js 22+ 和 C++ 编译工具（用来编译 ENet 原生模块）。

```bash
npm install
SKY_UDP_PUBLIC_URI=你的IP:19133 SKY_ADMIN_PASSWORD=至少十位的管理密码 npm start
```

然后：

1. 打开 `http://服务器:29133/admin`，用户名随意，密码是 `SKY_ADMIN_PASSWORD`。
2. 在控制台创建玩家账号（密码 8–128 位），并把好友互相加上。游戏内不能注册。
3. 玩家在游戏里点唯一的网页登录入口，输入账号密码即可；客户端的本地/游客登录会被服务端拒绝。

需要放行的端口：**TCP 29133**（账号与控制台）和 **UDP 19133**（联机房间）。

`npm test` 会跑账号接口测试，以及用真实 ENet 客户端完成握手、花名册、选举和状态转发的联机测试。

## 配置

全部通过环境变量设置。

| 变量 | 默认值 | 说明 |
| --- | --- | --- |
| `SKY_PORT` | `29133` | 账号与控制台的 TCP 端口 |
| `SKY_UDP_PORT` | `19133` | 联机房间的 UDP 端口 |
| `SKY_UDP_PUBLIC_URI` | `127.0.0.1:19133` | 发给玩家的房间地址，必须是玩家能连上的 `地址:端口` |
| `SKY_ADMIN_PASSWORD` | 每次启动随机生成并打印 | 控制台密码，至少 10 位 |
| `SKY_DATA` | `./data/data.json` | 数据文件路径 |
| `SKY_SECRET` | 随机生成 | 首次创建数据文件时使用的签名密钥 |
| `SKY_TLS_CERT`、`SKY_TLS_KEY` | 无 | 证书和私钥路径；设置后直接提供 HTTPS |
| `SKY_TRUST_PROXY` | 关闭 | 设为 `1` 后，客户端 IP 取反向代理追加在 `X-Forwarded-For` 末尾的地址，用于登录限流和控制台锁定。只有服务只能经由代理访问时才能开启，否则该请求头可被伪造 |

健康检查：`GET /healthz`。

## 部署

- **必须用 HTTPS。** 客户端固定连接 443 端口，且只信任公共 CA 签发的证书。要么设置 `SKY_TLS_CERT` / `SKY_TLS_KEY`（并把 `SKY_PORT` 设为 443），要么放在反向代理后面，由代理转发到 29133。
- 不要在公网使用明文 HTTP，控制台和玩家密码都会泄露。
- 反向代理后，所有请求都来自代理的 IP：不设置 `SKY_TRUST_PROXY=1` 时，任何人输错 30 次密码就会让所有玩家锁定 15 分钟，输错 10 次控制台密码就会锁定控制台。代理必须把真实客户端地址追加到 `X-Forwarded-For`（nginx 用 `proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;`，Cloudflare 默认就会追加）。
- UDP 不加密，同一网络里的嗅探者可以看到入房令牌。
- 数据文件包含签名密钥和密码哈希。
- [`sky-server.yml`](.github/workflows/sky-server.yml) 是一个在 GitHub Actions 上临时运行服务器的示例：Cloudflare Tunnel 暴露 HTTP，Localtonet 暴露 UDP。

## 安全机制

- **账号准入**：邀请制，只能在控制台建号；`/account/auth/create` 和 `type=Local` 登录一律返回 403，客户端无法创建或恢复本地游客账号。
- **控制台**：HTTP Basic 认证。同一 IP 连续输错 10 次，锁定 15 分钟。
- **玩家登录**：同一「用户名 + IP」连续输错 5 次，锁定 15 分钟；同一 IP 累计输错 30 次也会锁定 15 分钟。
- **入房令牌**：UDP 端口是公开的，好友之间又能看到彼此的 uuid，所以入房还要出示账号专属的 32 字节令牌。重新登录或改密码后，旧令牌立即失效。10 秒内没完成入房的连接会被断开。
- **改密码或删除用户**会同时清除设备密钥和网页会话，作废入房令牌，并把仍在房间里的连接踢出。

## 好友

在控制台直接加好友，或在游戏里用「邀请」功能。互为好友即视为好友树全部解锁。

## 更新解锁列表

`unlocks.json` 是所有服饰和先祖树物品的名称。游戏更新后需要重新生成：从安装包解出 `assets/Data/Resources/`，在该目录执行：

```bash
node -e "const r=f=>require('./'+f);require('fs').writeFileSync('unlocks.json',JSON.stringify([...new Set([...r('OutfitDefs.json').map(o=>o.name),...r('Constellations.json').map(o=>o.item_name)])]))"
```

现有文件末尾还有 10 个客户端内置名称（从 `CharSkyKid_` 到 `CharSkyKid_Skeleton`），重新生成后需要追加回去。

## 文档

- [客户端改包工具](tools/client_patch/README.md)：修改安装包的连接地址和登录入口
- [调试代理](tools/debug_proxy/README.md)：代替服务器挂在 29133，记录所有请求并转发到官方服务器，用来抓包对照（`npm run proxy`）
- [协议笔记](docs/PROTOCOL.md)：客户端与服务器的通信格式
- [`tools/re`](tools/re)：逆向分析小工具

## 许可

[AGPL-3.0](LICENSE)。`udp/` 目录最初源自 XYSKY-UDP，详见 [NOTICE](NOTICE)。
