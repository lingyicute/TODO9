# Sky 0.35.6 好友私服（8 人以内）

一个进程三件事：账号 HTTP/WS 接口、网页控制台、联机房间（UDP/ENet，单房，上限 8 人；客户端 NetPlayerBarn 硬上限 8）。

```bash
npm install                      # 需要 Node ≥ 22 和 C++ 工具链（sky-enet 原生模块）
SKY_UDP_PUBLIC_URI=IP:19133 SKY_ADMIN_PASSWORD={Password with more than ten digits} npm start
npm test                         # 账号接口 + 真 ENet 客户端联机（握手/花名册/选举/状态转发）测试
```

- 控制台：`http://服务器:8080/admin`（浏览器弹出 Basic 登录框，任意用户名 + `SKY_ADMIN_PASSWORD`（≥10 位）；不设则每次启动随机生成并打印；连错 10 次按 IP 锁 15 分钟）。
  在这里建用户、改密码、删用户、增删好友关系。**游戏里不能注册。**
- 玩家登录：游戏里唯一保留的网页登录入口 → 账号密码（控制台建的，≥8 位；同一「用户名+来源 IP」连错 5 次锁 15 分钟；反代后所有人共用代理 IP，等于按用户名锁）。
- 改密码 / 删用户会同时：清掉该账号的设备 key 和网页会话、使其 UDP 令牌作废、并把在房间里的连接踢掉。密码 8-128 位。
- 登录防爆破：同「用户名+IP」连错 5 次锁 15 分钟；同一 IP 累计连错 30 次也锁 15 分钟（scrypt 是同步计算，不设上限会被拿来拖垮整个进程，包括游戏房间）。
- 联机房间：UDP 端口是公开的，而 uuid 对好友可见，所以入房要同时出示该账号专属的 32 字节令牌（`move_to_game.sig` → 入房包 `sessionToken`，见 `docs/REVERSE.md`）；没有令牌的连接进不去、也踢不掉别人。令牌绑定账号密码哈希和最近一次登录：重新登录或改密码后旧令牌作废。10 秒内没完成入房的连接会被断开。UDP 本身不加密：同一网络里的嗅探者能看到令牌。
- 好友：控制台直接加；或游戏内「邀请」（create_invite / accept_invite）。两人是好友 = 好友树全部解锁（服务器给好友满级）。
- 蜡烛永远 520、光翼永远 299，服务端不保存它们的变化。
- 控制台和网页登录走明文 HTTP 会泄露密码：务必配 TLS（`SKY_TLS_*` 或反代）；客户端本来就只连 443。
- 数据：一个 JSON 文件 `data/data.json`（含签名密钥，注意权限）。

环境变量（全部）：`SKY_PORT`(8080) `SKY_UDP_PORT`(19133) `SKY_UDP_PUBLIC_URI`(127.0.0.1:19133，必须是玩家能连到的地址) `SKY_ADMIN_PASSWORD`
`SKY_DATA`(./data/data.json) `SKY_SECRET`(可选) `SKY_TLS_CERT` `SKY_TLS_KEY`（真机需公共 CA 证书，或前面挂反代）。

全部服饰解锁：`unlocks.json` 是名字列表（OutfitDefs 全部服饰 + 先祖树物品 + 客户端内置的 `CharSkyKid_*`），服务端按客户端格式 `{name, ack:true}` 发给所有人；
客户端用 FNV-1a(name) 当解锁 ID。游戏更新后重新生成（apk 解出 `assets/Data/Resources/`，在其目录执行）：
`node -e "const r=f=>require('./'+f);require('fs').writeFileSync('unlocks.json',JSON.stringify([...new Set([...r('OutfitDefs.json').map(o=>o.name),...r('Constellations.json').map(o=>o.item_name)])]))"`
客户端改包工具见 `tools/client_patch/README.md`。

逆向账本：`docs/REVERSE.md`；复现工具：`tools/re/xref.py`。
