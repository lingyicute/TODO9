# 协议笔记

Sky 0.35.6（build 433304）客户端与本服务器之间的通信格式。分析样本：`SkyCotL-run3.apk`（sha256 `3db811f8…ca47f`）。

**可信度标记**

- **【已证实】** 直接在样本的代码、字符串或数据中读到
- **【推断】** 静态分析得出，没有真机抓包
- **【未验证】** 来自上游实现，未在样本中核对

**约定**：地址均为 `lib/arm64-v8a/libBootloader.so` 的虚拟地址。工具：jadx 1.5.1（反编译 `classes3.dex`）、[`tools/re`](../tools/re)（字符串交叉引用与 arm64 反汇编）。

## 目录

1. [账号与登录](#1-账号与登录)
2. [HTTP 响应](#2-http-响应)
3. [入房：move_to_game 与 UDP 令牌](#3-入房move_to_game-与-udp-令牌)
4. [UDP 外层消息](#4-udp-外层消息)
5. [JoinGame](#5-joingame)
6. [EnterGame 与花名册](#6-entergame-与花名册)
7. [其他外层消息](#7-其他外层消息)
8. [GameMsg](#8-gamemsg)
9. [Snapshot 帧](#9-snapshot-帧)
10. [NetLevelData](#10-netleveldata)
11. [数据与字段](#11-数据与字段)
12. [证书](#12-证书)
13. [尚未解决](#13-尚未解决)
14. [复现](#14-复现)

## 1. 账号与登录

**Java 层【已证实】**

- 账号主机写死在 `BuildConfig.SKY_SERVER_HOSTNAME = "live.radiance.thatgamecompany.com"`（`classes3.dex`），REST、WebSocket、网页登录都由它拼出，固定 `https://…:443`。
- `OAuth.StartFlow` 用 WebView 打开 `https://<host>/account/auth/oauth_signin?type=<Type>&token=<推送token>`。之后每次导航，只要网址以 `https://<host>/account/auth/oauth_redirect` 开头，客户端就**自己用 HttpURLConnection 再 GET 一次**，把响应当 JSON 读取 `id`、`alias`、`token`（缺任何一个都算登录失败）。WebView 不显示这个响应。
- 类型字符串来自 `systemAccountTypeToString`：`Steam`、`Apple`、`Nintendo`、`Huawei`、`Sony`、`Twitch`、`Facebook`、`Google` 等。本服务只保留 `Steam`；原生请求里 `type` 可能是字符串 `Steam`，也可能是枚举值 12，服务端两者都接受。
- 原生层还写死了 4 个官方地址：`skynet`、`support`，以及 StarWatch 的 OTP 创建与撤销（形如 `https://%s.radiance.thatgamecompany.com/starwatch/auth/api/v1/otp/*`）。

**`/account/auth/login`（原生层）【已证实】**

- 请求字段（函数 0xf4cdc0 / 0xf4dc08 附近的字面量）：`type`、`external_credentials{id, signature}`、`user`、`device`、`key`。网页登录为 `type=Steam`，`signature` 是 `oauth_redirect` 返回的 `token`；回头设备则带 `user` + `device` + `key`。
- 响应读取 `result`（等于 `invalid` 即失败）、`authinfo{user, device, key, recovery_token}`，另认 `social_feed_id`、`n_friends`、`n_public`（可省略）。会话令牌通过 `x-session-token` 响应头传递。
- 0xf56198 直接读取 `deletion_requested_at` 与 `access_token`，所以响应里要带 `access_token`。未发现这条路径需要 `devicekey`。
- 原生层约有 150 个 `/account/*` 端点字符串（`strings libBootloader.so | grep '^/account/'`）。服务端没有实现的端点：`get_*` 返回空列表，其余返回 success。

**网页 OAuth 流程**

`oauth_signin` 页面 → POST `sky_signin` → 302 到 `oauth_redirect?type=…&code=…` → 客户端自行 GET 并读取 `id` / `alias` / `token` → 用 `token` 作为 `external_credentials.signature` 调用 `auth/login`。

## 2. HTTP 响应

**`/account/find_previous_or_empty`**：回调 0x1ad65c4 用 JSON 指针读取**顶层**的 `/uri`、`/move_ts`、`/sig`、`/platform_filter`。`uri` 由 0x2ad92bc 解析为 `host:port`（IPv6 写作 `[..]:port`）。

**其他入房路由**（`join_random_game`、`join_previous_game`、`join_friend_game` 等）：回调按 `move_to_game` 或 `move_to_prev_game` 取 Move。解析函数 0x17e7798 读取：

`target_id`、`players[]`、`public_ip`（**必须是 IP 字面量**）、`port`、`client_version`、`level`、`level_hash`、`client_changelist`、`event_id`、`sig`、`move_ts`、`platform_filter`

因此服务端的入房响应同时包含顶层 `uri` / `move_ts` / `sig` / `platform_filter` 和两种 Move 包装，以兼容所有入口。

## 3. 入房：move_to_game 与 UDP 令牌

**`sig` 的处理【已证实】**（0x17e7ab4 起）：取字符串后 `strcpy`，再由 0x1acef28 用 `sscanf(s, "%2hhx"×32, …)` 解析成 **32 字节**。目标缓冲区只清零了前 16 字节，所以 `sig` 必须给满 **64 个十六进制字符**；只给 32 个字符时，后 16 字节是栈上的残留值。

**`sig` 就是 UDP 入房令牌【推断】**：这 32 字节存入 Move 结构体偏移 +0x98（0x1acb88c 构造）。序列化函数 0x1acba78 **最先写出的就是这 32 字节**，随后依次是 Move（地址 / nonce / split / 玩家列表）、u32、u8、u32，与 `JoinGamePacket` 的 `sessionToken[32] → move → joinToken u32 → joinState u8 → joinFlags u32` 顺序完全一致。该函数经虚表调用，没有直接的 `bl` 调用者可追，字段顺序与大小吻合，但没有真机抓包。

**服务端的做法**：`sig` 是服务端用密钥对账号信息做 HMAC 得到的 64 位十六进制串，只与账号、密码哈希和最近一次登录有关。UDP 入房要求「uuid 对应的账号存在，且 `sessionToken` 等于该值」。好友在好友列表和花名册里能看到彼此的 uuid，只凭 uuid 的话好友之间可以互相顶号、踢人。

**重连**：同一 uuid 带着正确令牌再次入房，会顶掉旧连接，并保留原来的玩家 id。

原生库内含 ENet（`enet`、`g_EnetHeap` 字符串），与 `sky-enet` 一致。校验和与 `channelLimit=1` 沿用上游设置【未验证】。

## 4. UDP 外层消息

**帧格式【已证实】**

- 服务端 → 客户端（0x1aca8cc / 0x1abf2cc / 0x1acc604）：`[id u8][payload_len u16 LE][payload]`，一个 ENet 包可以包含多帧。接收缓冲上限 `0x2100`，ENet 包上限 `0x2121`。
- 客户端 → 服务端（发送函数 0x1abf150）：`[token u32 LE][id u8][sequence u8][payload]`。`token` 在连接对象 `+0x21a4`，`sequence` 在 `+0x1`。

**消息 id**（名字表 0x5df8d8）：

| id | 名称 | id | 名称 |
| --- | --- | --- | --- |
| 0 | Connect | 8 | PlayerChangedLevel |
| 1 | Disconnect | 9 | MoveGame |
| 2 | Kick | 10 | MoveResult |
| 3 | JoinGame | 11 | CancelMove |
| 4 | LevelUpdate | 12 | NetTimePing |
| 5 | EnterGame（存疑） | 13 | NetTimePong |
| 6 | PlayerJoined | 14 | GameMsg |
| 7 | PlayerLeft | 17 | EnterGame / 花名册 |

id 31 是只带 1 字节的回调。

**连接必须由服务端先发 id 0（空 payload）。** 入房前的分发器（0x1acab38）里，id 0 的处理器 0x1aca1ac 只在连接状态 `[conn+0x30]==2` 时工作：它完成 `connect` 初始化，经 0x1ac9700 组装并发送客户端 → 服务端 id 3（JoinGame），然后把状态置为 3。服务端不发 id 0，客户端就永远不会发 JoinGame。

**两个分发器**

- 入房前（pending，0x1acab38）只处理 0 / 1 / 2 / 17。
- 入房后（active，0x1acae34）处理 1 / 2 / 7 / 8 / 9 / 11 / 17 / 31；0 和 5 会走 “Active server Unknown message”。

因此 **id 17 有两个不同的处理器**：入房前的 0x1ac6994 是 EnterGame（进入房间），入房后的 0x1ac9a6c 是花名册同步。两者格式相同、语义不同，不能合并成「只发一次」。

## 5. JoinGame

客户端 → 服务端 id 3。序列化 0x1acb524，组装 0x1ac9700。字段顺序：

```
[16B UUID1][16B UUID2][32B token][Move]
[u32 +0xd8][u8 +0xdc][u32 +0xe0][16B +0xe8][u16 +0xf8][u16 +0xfa][u32 +0xfc]
[NetVersion 6×u16 +0x100][u8 +0x10c][u32 +0x110][64B +0x120][u32 +0x160][u32 +0x164]
[u32 blobLen + blob（最大 0x2000）]
[bool moving][bool hasTransferAddress][bounded u8 0..0xff mergeState]
[typed NetAddress][u32 moveResult]
```

- **Move**（0x1ace178）：`[u32 IPv4][u16 port][u64][u8 splitType][u32 playerCount（最大 7）][16B UUID × count]`
- **NetVersion**（0x1aeba48）：6 个小端 u16。
- **typed NetAddress**：2 位类型 0..3；类型 1 带一个小端 u32；类型 2 带四个小端 u32；之后是 bool（是否有端口）和可选的 u16。JoinGame 的 `transferAddress` 用 typed 格式，Move 里的地址用裸 IPv4 + 端口。

## 6. EnterGame 与花名册

服务端 → 客户端 id 17。花名册编解码 0x1acd638：

```
[u8 count] 然后每条：[u8 netId][16B UUID1][16B UUID2][u32 levelId]
```

- 没有压缩的 count，也没有填充。原生结构体的步长 0x28 只是内存对齐，线上每条 37 字节。
- UUID1 是玩家 UUID（player+5），UUID2 是附加的 player/session UUID（player+0x15），两者都要写。
- 收到 EnterGame 后客户端会：清除 `[conn+0x1f8]`；发送客户端 → 服务端 id 10 `MoveResult`（1 字节 0）和 id 4 `LevelUpdate`；解码花名册，移除不在名单里的玩家，创建或更新其余玩家，并写入各自的 levelId。服务端发完花名册后不需要再发任何「开始」消息。
- 入房后收到同样的花名册（active 处理器）只做增删和修改 id / levelId，不回包。花名册变化时，服务端给已经入房的玩家各发一份 id 17 即可。

## 7. 其他外层消息

- **LevelUpdate**（客户端 → 服务端 id 4，0x1ace088）：`[u8 levelChangeCount][NetVersion 6×u16][u8 levelStatus][u32 levelId][64B summary][bool]`
- **PlayerChangedLevel**（服务端 → 客户端 id 8，0x1aca690）：`[u8 playerId][u32 levelId]`
- **PlayerLeft**（服务端 → 客户端 id 7，0x1ac95bc）：两个字节，第一个是玩家 net id，第二个会被读出但不使用（服务端写 0）。
- **MoveResult**（客户端 → 服务端 id 10）：恰好 1 字节。EnterGame 之后发 0，部分 split move 发 2。服务端直接忽略。
- **NetTimePing**（客户端 → 服务端 id 12）：`u16 requestId`。
- **NetTimePong**（服务端 → 客户端 id 13，0x1ae631c）：`u16 + f64 + f64`。客户端把第一个 f64 存入 channel+0x10，两个 f64 之和存入 +0x18。
- **Connect**（服务端 → 客户端 id 0）：payload 为空，不要带任何字段。

## 8. GameMsg

外层 id 14。

**信封**：固定 3 字节 `[type u8][key u8][0 u8]`，后面是内层 payload。

- 发送（0x1ae79f8）：`key` 取 NetGameClient 第一个字段（owner 指针）的低字节。
- 接收（0x1ae76f8 → 0x1ae797c）用 0x1acf030 读这 3 字节，**`key` 必须等于接收方自己的低字节**，否则整条丢弃。
- 所以服务端必须**为每个收件人重写信封**，不能原样广播；每个客户端的 `key` 要从它发来的第一条 GameMsg 中学到。

**内层类型**（0x5df960，由 0x1acc878 映射）：

| type | 名称 | type | 名称 |
| --- | --- | --- | --- |
| 2 | NetRpc | 12 | Heartbeat |
| 3 | PlayerStateDelta | 14 | DeltaAck |
| 4 | CritterUpdate | 15 | MusicSync |
| 7 | PlayerAffinity | 16 | Metrics |
| 8 | LevelData_Elect | 17 | Nominee |
| 9 | RevokeReq | 25 | LookingForGroup |
| 10 | Revoke | | |
| 11 | LevelData_Update | | |

5、6、13、18–24 未定义。接收 switch（0x1ae6a14）实际处理 2 / 3 / 4 / 8 / 9 / 11 / 14 / 15 / 17；type 10 不在内层接收 switch 中。

**各类型的要点**

- **type 3（玩家状态）**：客户端只对自己的状态有权威。解出的记录为 `[playerId u8][u32 length][state bytes]`，服务端只需缓存并重发，无需解析 946 行的 PlayerState 布局。服务端只接受 `playerId == 发送者 netId` 的记录，防止好友伪造他人状态。
- **type 8（Elect）**：body 是**独立的关键帧**。接收端每次新建一个栈上 SnapshotReader（0x1ad72c8 / 0x2ab0ae0），不碰持久的 level 窗口。
- **type 11（Update）**：使用持久窗口 `conn+0x69544`。
- **type 14（DeltaAck）**：body 恰好两字节 `[playerAckSeq][levelAckSeq]`，分别确认服务端发出的 player 窗口（`conn+0x48`）和 level 窗口（`conn+0x46398`）。服务端也要给客户端发 type 14，确认它发来的帧，否则客户端的 16 格窗口不会释放。
- **type 2（NetRpc）**：记录头 0x1abc56c 为 `[classHash u32][flags u8][bounded u16 0..0x1000，13 位]`。`0x29eaa2c` 是 bounded integer / range，不是 blob。13 位字段之后 body 的长度和消费方式尚未完全定位，所以服务端只**原样转发**，不猜测字段，也不改写接收者。
- **type 9 / 17**：type 9 的 `[playerId u8][u16 reason]` 与 type 17 的 `[u32 levelId][u16 reason]` 已定位。服务端目前不实现 revoke / heartbeat，断线或换图时直接重新选举。

## 9. Snapshot 帧

type 3 / 8 / 11 共用的外层格式。接收 0x2ab12e0、解码 0x2ab1c18、确认 0x2ab1d8c、初始化 0x2ab0ae0。

```
[seq u8][base u8][checksum u8][payload]
```

- `base == 0`：payload 是完整的原始状态，直接拷贝。
- `base != 0`：payload 先做 RLE 解压，再与窗口里 `seq == base` 的状态逐字节 XOR；超出 base 长度的尾部直接追加。
- RLE：`0x00 N` 表示 N 个 0（N ≥ 1）；N 为 0 或数据被截断则失败。
- `checksum` 是 **32 位 FNV-1a**（basis `0x811c9dc5`，prime `0x1000193`）对**线上 payload**（压缩后或原始 body）的低 8 位。空 payload 为 `0xc5`。
- `seq != 0` 的帧存入 16 格窗口（每格步长 0x2108，seq 在 +0x2118，len 在 +0x211c，data 在 +0x2120）；`seq == 0` 的帧只应用不存；`seq == 0 && base == 0` 无效并触发重同步；找不到 base 会打印 “Snapshot could not be read, no keyframe with sequence”。
- 确认：0x2ab1d8c 在窗口里找到该 seq，并淘汰到它为止。

**服务端策略**：所有服务端 → 客户端的 type 3 / 11 都发送**完整的 raw 关键帧**（`base=0`，每个收件人各自递增非零 seq），不必维护 XOR base，也不会和客户端自己的序列空间冲突；type 8 用独立的 `seq=1` 关键帧。收到的帧仍按上述规则完整解码，以兼容客户端的 delta 流。

## 10. NetLevelData

序列化 0x1accdf8，mergeState 由 0x1ad3150 处理。

```
[u8 electedPlayer][u32 levelId][u16 authorityVersion][bool hasInitialData]
[u16][u8][u32 levelHash][u8 mergeState][u16][u16][u16 dataLen][data]
```

固定头 22 字节（bool 之后对齐到字节）。服务端缓存整段字节，重发前只改 `electedPlayer` 和 `authorityVersion`，保留 authority 的 level data。

## 11. 数据与字段

- **解锁列表**【已证实】：`unlocks.json` 可由样本 `assets/Data/Resources/` 复现——`OutfitDefs.json[].name` ∪ `Constellations.json[].item_name` 共 2112 项，文件里另有 10 项客户端内置名（`CharSkyKid_`、`CharSkyKid_Prop_`、`CharSkyKid_Mask_Simple_Att` 等）。
- **解锁条目**【已证实】：解析函数 0x1ab8db0 读 `name`（字符串），调用 0x1aba850 得到 32 位 id，再读 `ack`（bool，缺省 false）。0x1aba850 的常量是 `0x811c9dc5` / `0x01000193`，逐字节先异或后乘，即 **32 位 FNV-1a**。所以条目 `{name, ack: true}`，id 为 `FNV-1a(name)`。
- `get_unlocks` 外层键 `unlocks` / `unlocks_version` / `unlocks_total_count`（解析函数 0xf1761c）【已证实】；0xf1761c 还处理 `upgrades`、`dyeCount`、`delete_unlocks`，本服务不使用。
- **交叉验证**：`Constellations.json` 的 449 项 `unlockid` 全部等于 `FNV-1a(item_name)`（449/449）。`OutfitDefs` 的 `name` 同样按该哈希解锁，属推断（同一函数、同一哈希）。
- **RPC 类哈希**：礼物 RPC 的类哈希 `0x20d9b9b3` 等于 `FNV-1a("OfferCandleRpc")`（在 libBootloader 字符串表里对 FNV-1a / CRC32 / djb2 穷举，只命中这一条）。NetRpc 记录头的 `[classHash u32]` 因此是「类名的 FNV-1a」，常量在运行期计算，不在二进制里。【已证实】
- **好友记录**（解析函数 0x1ab7e54）【已证实】读取这些键：`friend_id`、`player_badge_type`、`level`、`given`、`recvd`、`given_wax`、`recvd_wax`、`nickname`、`favorite`、`buffed`、`wax`、`mute`、`warp_blocked`、`local_warp_blocked`、`blocked`、`local_blocked`、`they_blocked`、`soft_deleted`、`local_soft_deleted`、`reported`、`when_created`、`unlinked_star_sku`、`outfit`、`rank{social, is_shepherd, is_beginner}`。列表另有 `friends` 和 `constellation_node_index`，后者可省略，服务端未提供。
- **货币**（解析函数 0x15cae28）【已证实】认识这些键：`candles`、`vip`、`heart`、`wax`、`rainbow_candle`、`rainbow_heart`、`day_temple`、`storm_key`、`dawn_heart`、`season_candle`、`season_wax`、`prestige`、`prestige_wax`、`season_pass_token`、`heart_wax`、`season_heart`、`event_candle`、`event_candle_days_of_*` 等。本服务只提供 `candles`。
- **邀请**：`invite_token_id`、`token_id`、`invite_result`、`invite_friend_id`、`invite_accepted`、`invite_nickname`、`update_friends`、`set_friend_count`、`invites`、`online_friends` 都出现在客户端字符串表中。`wing_count` 只作为 `challenge_limit_wing_count` 的后缀出现（链接器会合并字符串尾部，字符串表里没有独立副本，不代表它不存在）。键的存在已证实，取值语义是推断。
- **未实现的社交端点**：`set_friend_name`、`set_friend_block`、`set_friend_favorite`、`set_friend_mute`、`set_friend_warp_blocked`、`set_joinable`，以及 `/service/relationship/api/v1/*`（follow、free_gifts、soft_delete 等）。本服务一律返回 success 且不保存；8 人的小房间用不到。

## 12. 证书

- Java 层：反编译 `classes3.dex` 后只有 okhttp3 自带的 `CertificatePinner`（默认为空），没有自写的 TrustManager / HostnameVerifier；清单里没有 `networkSecurityConfig` 或 `usesCleartextTraffic`。
- 原生层：字符串表里没有 `sha256/` 形式的公钥指纹，也没有内嵌 PEM（`BEGIN CERTIFICATE` 出现 0 次）；`X509_verify_cert` 等只是静态链入的 OpenSSL。

结论：没有发现证书固定，使用公共 CA 签发的证书即可。真机握手未验证。【推断】

## 13. 尚未解决

- NetRpc 13 位字段之后的 body 如何消费尚未定位。服务端只原样转发，不修改 RPC 内的玩家 / 接收者字段，因此依赖接收者重写的 RPC（礼物、拥抱等）可能表现异常。
- active id 31 只读 1 字节并触发通用回调，用途未知，目前忽略。
- `PlayerLeft` 的第二个字节语义未知，写 0。
- `EnterGame` 末尾的回调字段与 `MoveGame` 的 trailer 字段没有完全定位；本服务不发送 MoveGame。
- Level revoke / heartbeat（内层 9 / 10 / 12）未实现：authority 断线或换图时，服务端直接重新选举并发送 type 8，不发 revoke。8 人房间够用，但与上游行为不完全相同。
- 社交与好友 HTTP 端点只按客户端字符串表和上游实现覆盖，没有逐个反汇编响应键；`get_unlocks`、好友记录和货币字段已单独证实。
- 以上结论均来自静态反汇编，没有真机抓包。测试用 `sky-enet` 客户端按同一布局收发，只能验证服务端自身一致，不能替代真机。

## 14. 复现

```bash
pip install capstone pyelftools numpy

# 列出字符串地址与引用点
python3 tools/re/xref.py /path/libBootloader.so move_ts sig

# 反汇编（带字符串注释）：起始地址 + 指令条数
python3 tools/re/disasm.py /path/libBootloader.so 0x1ab8db0 90
```
