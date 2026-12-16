# 逆向发现（Sky 0.35.6 / build 433304，样本 `SkyCotL-run3.apk`，sha256 `3db811f8…ca47f`）

分级：**【已证实】** = 直接在样本里读到代码/字符串/数据；**【推断】** = 静态分析推出、无真机抓包；**【未验证】** = 来自上游代码，没在样本里核对。
工具：jadx 1.5.1（反编 `classes3.dex`）、`tools/re/xref.py`（arm64 字符串交叉引用 + capstone 反汇编）。地址均为 `lib/arm64-v8a/libBootloader.so` 的虚拟地址。

## 连接与登录（Java 层，已证实）
- 账号主机写死在 `BuildConfig.SKY_SERVER_HOSTNAME = "live.radiance.thatgamecompany.com"`（classes3.dex），REST/WS/网页登录都由它拼，固定 https:443。
- `OAuth.StartFlow`：WebView 打开 `https://<host>/account/auth/oauth_signin?type=<Type>&token=<推送token>`；之后每次导航若以 `https://<host>/account/auth/oauth_redirect` 开头，客户端**自己用 HttpURLConnection 再 GET 一次该 URL**，把响应当 JSON 读 `id` / `alias` / `token`（缺任一则登录失败），WebView 不显示这个响应。
- 类型字符串来自 `systemAccountTypeToString`：`Steam`、`Apple`、`Nintendo`、`Huawei`、`Sony`、`Twitch`、`Facebook`、`Google`…（本服务只留 `Steam` 一行）。
- 原生层还写死 4 个官方地址（`skynet.…`、`support`、StarWatch OTP create/revoke，后两个形如 `https://%s.radiance.thatgamecompany.com/starwatch/auth/api/v1/otp/*`）。`patch_bootloader.py --verify-so` 与 `patch_dex_host.py` 已在真样本上重跑通过（so sha256 `80f506c2…ee50`，dex 里主机名夹在 `live` 与 `liveAppstore` 之间）。

## `/account/auth/login`（原生层，已证实）
- 请求字段（函数 0xf4cdc0 / 0xf4dc08 附近字面量）：`type`、`external_credentials{id, signature}`、`user`、`device`、`key`。网页登录：`type=Steam` + `signature`=oauth_redirect 的 `token`；回头设备：`user`+`device`+`key`。
- 响应读 `result`（等于 `invalid` 则失败；本服务回 `success`），`authinfo{user,device,key,recovery_token}`，另外认 `social_feed_id`/`n_friends`/`n_public`（可缺省）；会话令牌走 `x-session-token` 头（0x4fb707 字符串，两处引用）。
- 原生层共约 150 个 `/account/*` 端点字符串（`strings libBootloader.so | grep '^/account/'`）；服务端没实现的 `get_*` 回空列表、其余回 success。

## 入房：`move_to_game` → UDP（原生层，已证实）
- `move_to_game` 解析函数 0x17e7798 读：`target_id`、`players[]`、`public_ip`（**必须是 IP 字面量**）、`port`、`client_version`、`level`、`level_hash`、`client_changelist`、`event_id`、`sig`、`move_ts`、`platform_filter`。
- **`sig` 的处理**（0x17e7ab4 起）：取字符串 → `strcpy` → 0x1acef28 用 `sscanf(s, "%2hhx"×32, …)` 解成 **32 字节**。目标缓冲区只清了前 16 字节：所以 `sig` 若只给 32 个十六进制字符，后 16 字节是栈上残留值（不确定）。原服务端正是这么给的（`slice(0,32)`）。**必须给 64 个十六进制字符**。
- 这 32 字节存进 move 结构体偏移 +0x98（0x1acb88c 构造），序列化函数 0x1acba78 **第一个写出的就是这 32 字节**，随后依次是 move（地址/nonce/split/玩家列表）、u32、u8、u32 —— 与 `JoinGamePacket` 的 `sessionToken[32] → move → joinToken u32 → joinState u8 → joinFlags u32` 完全同序。因此 `sig` = UDP 入房包里的 `sessionToken`。【推断：函数是经虚表调用，没有直接 `bl` 调用者可追；字段顺序与大小吻合，但未真机抓包】
- 服务端据此：`sig = HMAC(secret, "udp:"+userId)`（64 hex），UDP 入房要求「账号 uuid 存在 且 sessionToken == 该值」。UDP 上 uuid 对好友可见（好友列表、EnterGame 花名册），只靠 uuid 的话好友可以顶号/踢人。
- 重连：同 uuid 带正确 token 再入房会顶掉旧连接并保留玩家 id（上游行为）。
- 原生库含 ENet（`enet`、`g_EnetHeap` 字符串），与 `sky-enet` 一致。校验和/channelLimit=1 沿用上游设置【未验证】。

## 数据
- `unlocks.json` 可由样本 `assets/Data/Resources/` 复现：`OutfitDefs.json[].name` ∪ `Constellations.json[].item_name` = 2112 项，文件里多出的 10 项是客户端内置名（`CharSkyKid_`、`CharSkyKid_Prop_`、`CharSkyKid_Mask_Simple_Att`…），缺 0 项。【已证实】
- 解锁条目解析函数 0x1ab8db0：读 `name`（字符串）→ 调 0x1aba850 得 32 位 id，再读 `ack`（bool，缺省 false）；0x1aba850 的常量是 0x811c9dc5 / 0x01000193、逐字节先异或后乘 = **FNV-1a 32 位**。所以条目 `{name, ack:true}`、id=FNV-1a(name) 均【已证实】。`get_unlocks` 外层键 `unlocks` / `unlocks_version` / `unlocks_total_count`（解析函数 0xf1761c）【已证实】；0xf1761c 里还处理 `upgrades`、`dyeCount`、`delete_unlocks`（本服务不用）。
- 数据侧交叉验证：`Constellations.json` 449 项的 `unlockid` 全部等于 FNV-1a(`item_name`)（449/449）。OutfitDefs 的 `name` 同样按该哈希解锁属推断（同一函数、同一哈希）。【已证实+推断】
- 礼物 RPC 类哈希 `0x20d9b9b3` = FNV-1a("OfferCandleRpc")（在 libBootloader 字符串表里穷举 FNV-1a/CRC32/djb2 命中唯一一条）。NetRpc 记录头 `[classHash u32]` 因此就是「类名的 FNV-1a」；常量本身不在二进制里（运行期算）。【已证实】
- 好友记录解析（0x1ab7e54）读的键：`friend_id player_badge_type level given recvd given_wax recvd_wax nickname favorite buffed wax mute warp_blocked local_warp_blocked blocked local_blocked they_blocked soft_deleted local_soft_deleted reported when_created unlinked_star_sku outfit rank{social,is_shepherd,is_beginner}`，列表另有 `friends`、`constellation_node_index`；服务端 `friendOf` 已覆盖全部（除后者，可缺省）。【已证实】
- 货币解析（0x15cae28）认的键：`candles vip heart wax rainbow_candle rainbow_heart day_temple storm_key dawn_heart … season_candle season_wax prestige prestige_wax season_pass_token heart_wax season_heart event_candle event_candle_days_of_*`。本服务只给 `candles`，其余缺省。【已证实】
- 邀请相关键 `invite_token_id token_id invite_result invite_friend_id invite_accepted invite_nickname update_friends set_friend_count invites online_friends` 均在客户端字符串表里出现；`wing_count` 只作为 `challenge_limit_wing_count` 的后缀出现（链接器尾部合并，字符串表里没有独立副本，不代表不存在）。【已证实：存在；取值语义推断】
- 客户端还有未实现的社交端点：`set_friend_name / set_friend_block / set_friend_favorite / set_friend_mute / set_friend_warp_blocked / set_joinable`、`/service/relationship/api/v1/*`（follow、free_gifts、soft_delete…）。本服务一律回 success，不保存（8 人局够用）。

## 证书（对私服能不能用）
- Java 层：反编译 `classes3.dex` 里只有 okhttp3 库自带的 `CertificatePinner`（默认空），没有自写 TrustManager/HostnameVerifier；清单里无 `networkSecurityConfig` / `usesCleartextTraffic`。
- 原生层：字符串表里没有 `sha256/` 形式的公钥指纹、没有内嵌 PEM（`BEGIN CERTIFICATE` 0 处）；`X509_verify_cert` 等只是静态链入的 OpenSSL。结论：没有发现证书固定，用公共 CA 签的证书即可。真机握手未验证。【推断】

## 复现
```bash
python3 tools/re/xref.py /path/libBootloader.so move_ts sig   # 列出字符串地址与引用点
python3 tools/re/disasm.py /path/libBootloader.so 0x1ab8db0 90   # 反汇编（带字符串注释）；pip install capstone pyelftools numpy
```

---

# 2026-12 复审：以 `libBootloader.so` 为准的协议纠正

本节覆盖上文与本文件旧版本里被样本推翻的说法。样本仍是 `SkyCotL-run3.apk` / `lib/arm64-v8a/libBootloader.so`。地址均为 SO 虚拟地址。

## 1. 外层 NetMsg

- S→C 帧（0x1aca8cc / 0x1abf2cc / 0x1acc604）：`[id u8][payload_len u16 LE][payload]`，一个 ENet packet 可含多帧。接收缓冲上限 `0x2100`，ENet packet 上限 `0x2121`。
- C→S 帧（发送函数 0x1abf150）：`[token u32 LE][id u8][sequence u8][payload]`。`token` 在连接对象 `+0x21a4`，`sequence` 在 `+0x1`。
- 名字表在 0x5df8d8：0 Connect、1 Disconnect、2 Kick、3 JoinGame、4 LevelUpdate、5 EnterGame(?)、6 PlayerJoined、7 PlayerLeft、8 PlayerChangedLevel、9 MoveGame、10 MoveResult、11 CancelMove、12 NetTimePing、13 NetTimePong、14 Game、17 PlayerSync/EnterGame、31 一字节回调；其余见上表。
- **连接必须由服务端先发 S→C id 0（空 payload）**。Pending 分发器 0x1acab38 的 id0 处理器 0x1aca1ac 只有在连接状态 `[conn+0x30]==2` 时工作：调用 `1adb50c`/`1ad0914`，用 `1ad05ac(conn+0x18,"connect")`，再通过 0x1ac9700 组装并发送 C→S id3 JoinGame，最后把状态置 3。旧服务端从不发 id0，所以真客户端永远不 JoinGame——这是最致命的启动缺陷。
- Pending 分发器只处理 0/1/2/17；Active 分发器 0x1acae34 处理 1/2/7/8/9/11/17/31，0 和 5 走 “Active server Unknown message”。因此 **id17 有两个不同处理器**：pending 的 0x1ac6994 是 EnterGame（进房），active 的 0x1ac9a6c 是花名册同步。两者 wire 格式相同，语义不同，不能合并成“只发一次”。

## 2. JoinGame（C→S id3）

0x1acb524 序列化、0x1ac9700 组装，字段顺序：

`[16B UUID1][16B UUID2][32B token][Move][u32 +0xd8][u8 +0xdc][u32 +0xe0][16B +0xe8][u16 +0xf8][u16 +0xfa][u32 +0xfc][NetVersion 6×u16 +0x100][u8 +0x10c][u32 +0x110][64B +0x120][u32 +0x160][u32 +0x164][u32 blobLen + blob(max 0x2000)][bool moving][bool hasTransferAddress][bounded u8 0..0xff mergeState][typed NetAddress][u32 moveResult]`

- `Move`（0x1ace178）：`[u32 IPv4][u16 port][u64][u8 splitType][u32 playerCount(max 7)][16B UUID × count]`。
- `NetVersion`（0x1aeba48）：6 个 LE u16。
- typed NetAddress：2-bit 类型 0..3；type1 一个 LE u32；type2 四个 LE u32；随后 bool 有端口 + 可选 u16。JoinGame 的 transferAddress 用 typed，Move 的地址用 raw IPv4+port。
- 现有 `JoinGamePacket.js` 的字段顺序与长度与上述一致，保留。

## 3. EnterGame / 花名册（S→C id17，pending 0x1ac6994；active 0x1ac9a6c）

Roster codec 0x1acd638：

`[u8 count][每条：u8 netId][16B UUID1][16B UUID2][u32 levelId]`

- 没有压缩 count，没有填充；native 结构体 stride 0x28 只是内存对齐，wire 是 37 字节/条。
- `0x2ae43e4` 只是交换 reader/dest 参数读 16 字节，不改变布局。
- UUID1 是玩家 UUID（player+5），UUID2 是附加 player/session UUID（player+0x15），两者都写。
- 旧 `EnterGamePacket.js` 用 `writeCompressed` 且 `pad(16)`，**错误**，会把花名册整体错位。
- 收到 EnterGame 后客户端会：清 `[conn+0x1f8]`、调 `1ad05ac/1ad0a24("enter_the_game")`、发 C→S id10 `MoveResult`（1 字节 0）、发 C→S id4 LevelUpdate、解码花名册、移除缺席玩家、创建/更新玩家、按记录写 levelId，最后走回调。服务端发完花名册后不需要再发“开始”消息。
- Active id17 收到同一份花名册后只做增删/改 id/levelId，不发包。服务端在花名册变化时给已进房玩家发 id17 即可。

## 4. 其他外层消息

- `LevelUpdate`（C→S id4，0x1ace088）：`[u8 levelChangeCount][NetVersion 6×u16][u8 levelStatus][u32 levelId][64B summary][bool]`。现有编码一致。
- `PlayerChangedLevel`（S→C id8，0x1aca690）：`[u8 playerId][u32 levelId]`。
- `PlayerLeft`（S→C id7，0x1ac95bc）：两个字节，第一个是玩家 net id，第二个被读出但不使用（旧代码写 reason=0 可保留）。
- `MoveResult`（C→S id10）：恰好 1 字节；EnterGame 后发 0，部分 split move 发 2。服务端只消费/忽略。
- NetTimePing（C→S id12）：`u16 requestId`；NetTimePong（S→C id13，0x1ae631c）：`u16 + f64 + f64`，客户端把第一个 f64 存 channel+0x10、和存 +0x18。
- S→C id0 的 payload 为空；不要附带任何字段。

## 5. GameMsg（外层 id14）与内层类型

- 外层 payload 固定 3 字节信封：`[type u8][key u8][0 u8][inner payload]`。
- 发送 0x1ae79f8：`key` 取 `[x0]`（NetGameClient 第一个字段，owner 指针）的低字节；接收 0x1ae76f8→0x1ae797c 用 `0x1acf030` 读三字节，**key 必须等于接收方自己的低字节**，否则丢弃。因此服务端必须按“每个收件人”重写信封，不能原样广播；每个客户端的 key 要从它自己发来的第一条 GameMsg 学习。旧 `GameMsgPacket` 把第二字节当 levelChangeCount、第三字节当 sourcePlayer，并给 NetRpc 加 playerId，全部错误。
- 内层类型（0x5df960 / 0x1acc878）：2 NetRpc、3 PlayerStateDelta、4 CritterUpdate、7 PlayerAffinity、8 LevelData_Elect、9 RevokeReq、10 Revoke、11 LevelData_Update、12 Heartbeat、14 DeltaAck、15 MusicSync、16 Metrics、17 Nominee、25 LookingForGroup；5/6/13/18–24 未定义。
- 接收 switch 0x1ae6a14 实际处理 2/3/4/8/9/11/14/15/17；type 10 不在内层接收 switch 里。
- **客户端只对自己状态有权威**：type3 解出的记录是 `[playerId u8][u32 length][state bytes]`，服务端只需缓存/重发，不必解 946 行的 PlayerState 布局。服务端应只接受 `playerId == 发送者 netId` 的记录，防止好友伪造他人状态。
- type8 Elect 的 body 是**独立 keyframe**：接收端每次新建一个栈上 SnapshotReader（0x1ad72c8 / 0x2ab0ae0），不碰持久 level 窗口。type11 Update 用持久窗口 `conn+0x69544`。
- type14 DeltaAck body 恰好两字节 `[playerAckSeq][levelAckSeq]`，分别 ack 服务端发出的 player 窗口（`conn+0x48`）和 level 窗口（`conn+0x46398`）。服务端也应给客户端发 type14，ack 它发来的帧，避免客户端 16 格窗口不释放。
- NetRpc 记录头 0x1abc56c：`[classHash u32][flags u8][bounded u16 0..0x1000，13 bits]`。`0x29eaa2c` 是 bounded integer/range，不是 blob；现有 `giftRpc.js` 的 `[u32][u8][u16 raw length][body]` 假设错误。13-bit 字段之后的 body 长度/消费方式仍未完全定位，故服务端只做**原样转发**，不猜字段、不 patch 接收者。
- type9 的 `[playerId u8][u16 reason]`、type17 的 `[u32 levelId][u16 reason]` 已定位；服务端当前不实现 revoke/heartbeat，断线/换图时直接重选 authority。

## 6. Snapshot 帧（类型 3/8/11 的共同外层）

接收 0x2ab12e0、解码 0x2ab1c18、ack 0x2ab1d8c、初始化 0x2ab0ae0：

`[seq u8][base u8][checksum u8][payload]`

- `base==0`：payload 是原始完整状态，直接拷贝。
- `base!=0`：payload 先 RLE 解压，再与窗口里 seq==base 的状态逐字节 XOR；超出 base 长度的尾部直接追加。
- RLE：`0x00 N` 表示 N 个 0（N≥1）；N==0 或截断则失败。
- checksum 是 **FNV-1a 32 位**（basis `0x811c9dc5`，prime `0x1000193`）对**wire payload**（压缩/原始 body）取低 8 位；空 payload 为 `0xc5`。旧 `fnv1a.js` 的 197/147 算法错误。
- `seq!=0` 的帧存入 16 格窗口（entry stride 0x2108，seq 在 +0x2118，len 在 +0x211c，data 在 +0x2120）；`seq==0` 只应用不存；`seq==0 && base==0` 无效并触发 resync；base 找不到会打 “Snapshot could not be read, no keyframe with sequence”。
- ack：0x2ab1d8c 在窗口里找到该 seq 并淘汰到它为止。
- 服务端策略：所有 S→C 的 type3/type11 都发**完整 raw keyframe**（base=0、每收件人独立递增非零 seq），这样不需要维护 XOR base，也不会和客户端自己的序列空间冲突；type8 用独立 seq=1 keyframe。入站仍按上述规则解码，以兼容客户端的 delta 流。

## 7. NetLevelData

0x1accdf8 序列化，0x1ad3150 处理 mergeState：

`[u8 electedPlayer][u32 levelId][u16 authorityVersion][bool hasInitialData][u16][u8][u32 levelHash][u8 mergeState][u16][u16][u16 dataLen][data]`

固定头 22 字节（bool 后对齐到字节）。现有 `NetLevelDataMsg.js` 的字段顺序一致；服务端缓存整段字节，重发前只改 electedPlayer 和 authorityVersion，保留 authority 的 level data。

## 8. HTTP 响应（与本服务启动路径直接相关）

- `/account/auth/login` 响应：0xf56198 直接读 `deletion_requested_at` 与 `access_token`；外层登录路径还消费 `result`（值为 `invalid` 时失败）、`authinfo{user,device,key,recovery_token}`、`session`、`server_ts`、`resource_list` 等。旧响应缺 `access_token`，已补；没有在样本里找到这条路径要求 `devicekey` 的证据，故未加。
- `/account/find_previous_or_empty` 响应回调 0x1ad65c4 用 JSON 指针读**顶层** `/uri`、`/move_ts`、`/sig`、`/platform_filter`；`uri` 由 0x2ad92bc 解析 `host:port`（IPv6 `[..]:port`），`sig` 由 0x1acef28 按 `%2hhx`×32 解成 32 字节。旧服务端只给 `{result,move_to_game,move_to_prev_game}`，这条路径拿不到地址。
- 其他 join 路由（join_random_game / join_previous_game / join_friend_game / …）的回调按 `move_to_game` 或 `move_to_prev_game` 键取 Move（0x17e7798：`target_id,players,public_ip,port,client_version,level,level_hash,client_changelist,event_id,sig,move_ts,platform_filter`）。现在响应同时带顶层 `uri/move_ts/sig/platform_filter` 和两种 Move 包装，兼容所有入口。
- `sig` 必须 64 个十六进制字符；32 个字符会让 sscanf 只写前 16 字节，后 16 字节是栈残留（旧 bug 已在上文记录）。
- 网页 OAuth：`oauth_signin` 页面 → `sky_signin` POST → 302 到 `oauth_redirect?type=...&code=...`；客户端自己 GET 该 URL，读 `id/alias/token`，再把 `token` 作为 `external_credentials.signature` 登录。该链路与本服务一致。
- `type` 在原生请求里可能是字符串 `Steam`，也可能是枚举值 12；服务端两者都接受。

## 9. 仍未验证

- NetRpc 13-bit 字段之后的 body 消费方式未定位；服务端只原样转发，不修改 RPC 内的玩家/接收者字段。礼物/拥抱等 RPC 若依赖接收者重写，可能表现异常。
- Active id31 只读 1 字节并触发通用回调，具体用途未知；当前忽略。
- `PlayerLeft` 第二字节语义未知，写 0。
- `EnterGame` 末尾回调字段、`MoveGame` trailer 字段未完全定位；本服务不主动发 MoveGame。
- Level revoke/heartbeat（内层 9/10/12）未实现；authority 断线/换图时由服务端直接重选并发 type8，不发送 revoke。对 8 人局够用，但不是完整上游行为。
- 社交/好友 HTTP 端点只按客户端字符串表与旧上游实现覆盖，未逐个反汇编响应键；`get_unlocks`、好友记录、货币字段已在上文单独证实。
- 未做真机抓包；以上 wire 结论均来自静态反汇编，测试用 `sky-enet` 客户端按同一布局收发，能验证服务端自身的一致性，但不能替代真机。
