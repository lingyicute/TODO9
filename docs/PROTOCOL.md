# 协议笔记

Sky 0.35.6（build 433304）客户端与本服务器之间的通信格式。分析样本：`SkyCotL-run3.apk`（sha256 `3db811f8…ca47f`）。

**可信度标记**

- **【抓包已证实】** 0.35.6 客户端经调试代理连接官方服务器的 HTTP 抓包中直接观察到（257 条请求、77 个端点；没有 UDP 抓包）
- **【已证实】** 直接在样本的代码、字符串或数据中读到
- **【推断】** 静态分析得出
- **【未验证】** 来自上游实现，未在样本或抓包中核对

**约定**：地址均为 `lib/arm64-v8a/libBootloader.so` 的虚拟地址。工具：jadx 1.5.1（反编译 `classes3.dex`）、[`tools/re`](../tools/re)（字符串交叉引用与 arm64 反汇编）。HTTP 接口的字段形状以抓包为准；抓包中请求体普遍带 `user`、`user_id`、`session`，私服从 `x-session-token` 头、`session` 头或请求体的 `session` 取会话。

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
15. [客户端文案存储与批量替换](#15-客户端文案存储与批量替换)

## 1. 账号与登录

**Java 层【已证实】**

- 账号主机写死在 `BuildConfig.SKY_SERVER_HOSTNAME = "live.radiance.thatgamecompany.com"`（`classes3.dex`），REST、WebSocket、网页登录都由它拼出，固定 `https://…:443`。
- `OAuth.StartFlow` 用 WebView 打开 `https://<host>/account/auth/oauth_signin?type=<Type>&token=<推送token>`。之后每次导航，只要网址以 `https://<host>/account/auth/oauth_redirect` 开头，客户端就**自己用 HttpURLConnection 再 GET 一次**，把响应当 JSON 读取 `id`、`alias`、`token`（缺任何一个都算登录失败）。WebView 不显示这个响应。
- 类型字符串来自 `systemAccountTypeToString`：`Steam`、`Apple`、`Nintendo`、`Huawei`、`Sony`、`Twitch`、`Facebook`、`Google` 等。私服只保留 Steam 网页登录；原生请求里 `type` 可能是字符串 `Steam`，也可能是枚举值 12，服务端两者都接受。
- 原生层还写死了 4 个官方地址：`skynet`、`support`，以及 StarWatch 的 OTP 创建与撤销（形如 `https://%s.radiance.thatgamecompany.com/starwatch/auth/api/v1/otp/*`）。
- `libBootloader.so` 还内嵌一条官方商店链接：`0x5212a7` 处 78 字节 NUL 结尾模板 `https://www.thatskyshop.com/%s?utm_source=game&utm_campaign=game&utm_medium=%s`，代码引用在 `0x25ce7f0`、`0x25ce948`、`0x25cf44c`，经 `0x2ae3de0` 格式化后打开；相关字符串有 `OpenThatSkyShopBST`（`0x4b01d3`，引用 `0x25ceedc`）、`system_thatskyshop_00`（`0x49ba17`，引用 `0x25cebcc`，确认弹窗）和 `UiMenuThatSkyShop`（`0x59d2d5`，引用 `0x1888e2c`）。`patch_bootloader.py --so --shop-url` 在原槽位内改写并用 NUL 补齐；工作流固定改为 `https://best.92li.uk`。

**登录按钮列表的原生实现【已证实】**

- `libBootloader.so` 的 `SystemAccounts` 单例由 `0xd2ce4c` 构造，全局指针在 `0x30f9868`，虚表 `0x2ce96d0`。对象内嵌 9 个 Android 账号槽位，槽位开头是 `[+0] 类型 ordinal`、`[+4] 状态（SystemAccountClientState ordinal）`，构造时状态先被写成 0（`Initializing`）。槽位偏移：Google `+0x28`、GooglePlayGames `+0xb10`、Facebook `+0x15f8`、Apple `+0x20e0`、Nintendo `+0x2bc8`、Huawei `+0x36b0`、Sony `+0x4198`、Steam `+0x4c80`、Twitch `+0x5768`。
- 虚表 `+0x38`（`0xd2c608`）按类型 ordinal 返回槽位指针；只支持上述 9 种（ordinal 3/4/6/7/9/10/11/12/13），0 Local、1/2 AppleGameCenter/VN、5 GooglePlayGamesVN、8 AppleVN 返回 0。虚表 `+0x30`（`0xd168dc`）只判断槽位是否存在。
- 原生构造器设好全局单例后，会通过 JNI 对上述 9 个 ordinal 各调用一次 Java `SystemAccounts_android.InitializeCredentials(i)`（调用封装在 `0xd2d588`）。Java 侧在账号已注册时调用 `GetClientInfo()` → `UpdateClientInfo()` → native `OnSystemAccount`（JNI 入口 `0xd2c878`）：它读取 `accountType.ordinal()` 找到槽位，把 `state.ordinal()` 写入槽位 `[+4]`，并同步账号字符串字段。`SystemAccountClientState` 的 ordinal 顺序为：0 Initializing、1 SigningOut、2 SignedOut、3 NeedsToShowUI、4 SigningIn、5 SignedIn、6 NotAvailable、7 RegionNotAvailable、8 Error。
- 账号选择 UI（约 `0xe38f6c`）循环 ordinal 0..13：通过虚表 `+0x38` 取槽位，空则跳过；若 `(state & ~1) == 6`（即 state 为 6 `NotAvailable` 或 7 `RegionNotAvailable`）则跳过；否则按类型用 `account_select_type_*` 文案和 `UiAccount*Badge` 图标生成按钮。循环结束后无条件通过虚表 `+0x28`（`0xd16ed0` 固定返回 14）追加 `account_select_type_local` 的 Local 按钮。Local 分支在 `0xe39454`–`0xe394bc`：虚表 `+0x28` 返回 14 后构造 `"Local"` 字符串和 `account_select_type_local` 键，从全局指针 `0x2e8d3c8` 取 `UiAccountLocalBadge` 纹理描述（Steam 分支在 `0xe3906c` 从 `0x2e8d380` 取 `UiAccountSteamBadge`），以 `Aspect=1.0` 调用登录行构造器 `0x2741960`。纹理注册在 `0x1873430` 起，`UiAccountLocalBadge` 引用在 `0x187b38c`、`UiAccountSteamBadge` 在 `0x187b47c`。
- 因此仅在 Java 层删除注册不能隐藏按钮：删掉 `SystemAccounts_android.<init>` 里的注册只会让 `GetSystemAccount()` 返回 null，`InitializeCredentials` 不向原生层上报状态，原生槽位仍保留初始状态 0，UI 仍会生成按钮。正确做法是在 `InitializeCredentials` 检测到账号为空时构造 `SystemAccountClientInfo{accountType=该类型, state=kSystemAccountClientState_NotAvailable}` 并调用 `UpdateClientInfo`，让原生层把槽位状态置为 6；`tools/client_patch/hide_login_types.py` 已按此修改。
- Local 按钮不经过这 9 个槽位，也没有对应的 Java 状态上报入口，因此不能通过该脚本隐藏，只能由服务端拒绝 `type=Local` 和 `/account/auth/create`；但它的文案和图标可以改：文案键 `account_select_type_local` 由 Java `LocalizationManager.LocalizeString(String)` 解析（`GetStringIdentifier` 用 `Resources.getIdentifier(name, "string", package)` 查 `resources.arsc`，再按 locale 取字符串）。`account_select_type_local` 在 arsc 中有 15 个配置，zh-CN 为 `<b>使用本地帐户登录</b>`（31 字节 / 15 UTF-16 单元）；全局字符串池 `styleCount=0`，`<b>` 是普通文本而不是 style span。`rename_login_entry.py` 只能原地改写不超过原槽位字节数的文字，34 字节的 `登录 梨のSky（调试模式）` 放不进 zh-CN 的 31 字节槽位；`hide_login_types.py --local-login-text` 在 `LocalizationManager.LocalizeString` 开头加键判断，命中 `account_select_type_local` 时直接返回新文字，避免重建字符串池。

**官方客户端实际登录路径【抓包已证实】**

- 抓包中的新账号由原生层直接调用 `POST /account/auth/create`（`type:"Local"`，带 `device_name/device_token/device_key/sig/sig_ts/hashes/integrity` 等）创建，之后 3 次 `POST /account/auth/login` **全部是 `type:"Local"`**，请求带 `user`、`device`、`key`（以及同样的设备字段）。抓包里**没有** `sky_signin` 或 `oauth_redirect` 请求。
- 抓包中唯一的网页入口是 `GET /account/auth/oauth_signin?type=Steam&token=…`，官方直接返回 HTML `<meta http-equiv="Refresh" …>`，跳转到 Steam OpenID 登录页。
- 因此网页表单 `oauth_signin → sky_signin → oauth_redirect → auth/login(Steam)` 是**私服自定义流程**，不属于官方抓包路径；但抓包证实了 `auth/login` 的请求/响应形状。
- 官方 Local 游客由原生层创建/续登，`hide_login_types.py` 删不掉这个入口。私服必须显式拒绝：`/account/auth/create` 对所有类型返回 403 `{"result":"invalid"}`，`/account/auth/login` 只接受 Steam 网页登录签发的 `external_credentials.signature`；`type:"Local"`（或其他类型）一律拒绝。

**Logo 与加载画面【已证实】**

- 启动/加载画面有两套本地 logo：Java 启动画面的 `res/layout/tgc_logo.xml` 使用 `res/drawable-nodpi-v4/logo.png`（1014×1014 RGBA）与 `logotext.png`；引擎内的 `UILogo` 打包在 `assets/Data/Images/Bin/ETC2/UILogo.ktx`。抓包 257 条 HTTP 里没有任何图片/logo 请求（唯一非 JSON 是 `/favicon.ico` 404），客户端 dex 与 `libBootloader.so` 也不含 `sky_logo`。
- `UILogo.ktx` 是 KTX1（magic `\xabKTX 11\xbb\r\n\x1a\n`、小端 `0x04030201`），字段为 `glType=0, glTypeSize=1, glFormat=0, glInternalFormat=0x9278 (GL_COMPRESSED_RGBA8_ETC2_EAC，非 sRGB), glBaseInternalFormat=0x1908 (GL_RGBA), 512×512, depth=0, array=0, faces=1, mipLevels=1, kvBytes=152`，随后 `imageSize=262144`，总计 262364 字节（220 字节头 + 数据）。KV 元数据为 `KramVulkanFormat=151`、`KramMetalFormat=178`、`KramChannels="Alb.ra,Alb.ga,Alb.ba,Alb.a"`、`KramAddress="Rep,Rep,X"`、`KramFilter="Lin,Lin,X"`。同目录登录图标 `UiAccountSteamBadge.ktx` 是 64×64、`glInternalFormat=0x9279 (GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC，sRGB)`、`glBaseInternalFormat=0x8c42 (GL_SRGB_ALPHA)`、`imageSize=4096`；`UiAccountLocalBadge.ktx` 是 256×257、同为 `0x9279`/`0x8c42`、`imageSize=66560`（`64*65*16`），总大小 66780 字节，KV 元数据与 Steam 徽标相同（`KramVulkanFormat=152`、`KramMetalFormat=179`）。`UILogo` 与登录徽标不能混用模板头（0x9278 配 0x1908，0x9279 配 0x8c42）。
- ETC2/EAC 数据每 4×4 块占 16 字节，`imageSize = ceil(width/4) * ceil(height/4) * 16`（与 `TGCLogoFlat.ktx` 等样本一致）。官方包内 717 个 KTX 中存在 `1014×1014`、`256×257`、`320×163` 等 NPOT / 非 4 倍数尺寸（15 个非 4 倍数、22 个非 2 次幂），最大为 2048×2048（`Noise01`、`UiMapAtlas*`、`ScreenRainMask` 等），说明加载器不要求 2 次幂或 4 的倍数。APK 里没有独立的 `UILogo.png`，只有 `UILogo.ktx`（Java 启动画面另用 `res/drawable-nodpi-v4/logo.png` 与 `logotext.png`）。用 `texture2ddecoder.decode_etc2a8` 核对颜色时其输出为 BGRA（R/B 对调），这是解码工具行为，不是 KTX 通道错误。
- 原生层 KTX1 解析函数在 `0x2a30390`（校验 KTX 标识、字节序和 `glInternalFormat` 等字段）；纹理路径拼接函数 `0x2a2fd64` 使用模板 `Data/Images/Bin/%s/%s` 加 `.ktx` / `.gnf` 后缀，含 `ETC2` / `SKIP` 分支。资源注册函数（`0x1873430` 起）注册了纹理名 `UILogo`（字符串地址 `0x4cc7e7`）。`UILogo` 在 `assets/Data/Levels/{Credits,Dawn,DayEnd,Event_Arr_Warrior}/Objects.level.bin` 中作为 `BstNode_*` 对象引用。`0x1834fc0` 的初始化函数同时注册两套组件：`ShowHUDTimed` 注册 `textureName`（偏移 +0x28）、`ignoreAspectRatio`、`useRealInches`、`scaleMultX/Y`、`screenPercentX/Y`、`rotation`、`layer`、`fadeInTime`/`duration`/`fadeOutTime`、`alphaMult`、`speed`、`onlyInRegion`、`onFadedIn` 等属性；`ShowHUDInWorld` 注册 `transform`（偏移 +0x50）、`textureName`（偏移 +0x28）、`isCreditLogo`。登录图标由账号选择 UI（`0xe38f6c`）经资源辅助函数 `0x1455600` 取纹理描述后传给登录行构造器 `0x2741960`；构造器给图像节点设置 `Aspect` 属性为 1.0（`0x2741e84`–`0x2741ea0` 调用 `0x2458ec4`），不按模板纹理尺寸（Steam 64×64、Local 256×257）裁剪，方形纹理换更大尺寸不改变布局【推断】。
- 替换 `UILogo.ktx` / `UiAccountSteamBadge.ktx` / `UiAccountLocalBadge.ktx` 时须沿用各自官方模板的格式与元数据（内部格式、base format、单 mip 及 152 字节 Kram 元数据），三者不能混用模板头；但宽高不必固定为模板的 512×512 / 64×64 / 256×257。解析函数 `0x2a30390` 读取 KTX 头 +0x24/+0x28 的宽高并 `strh` 存入纹理对象 +0x158/+0x15a（16 位；height 为 0 时按 1 处理，深度存 +0x15c），上传路径 `0x2a31fdc` 用 `ldrh` 读回宽高/深度并按 mip 右移；没有发现 2 次幂、4 倍数或 2048 上限检查，实际仅受 16 位字段限制（Kram 格式枚举只描述像素格式，不含尺寸）。`tools/client_patch/make_texture_ktx.py` 保留模板格式/Kram 元数据，默认沿用模板尺寸，`--size WIDTHxHEIGHT` 可重写 KTX 头宽高与 `imageSize` 并按目标尺寸编码；RGBA PNG 等比居中到目标画布（保留 alpha、不拉伸），再用 EtcTool RGBA8 编码。工作流默认登录图标输出 512×512（Steam 与 Local 各一份）、UILogo 输出 2048×2048；`assets/sky.png` 原生 512×281，放大不会补出细节，只能减轻 ETC2 压缩块放大后的模糊。
- 私服 `/account/auth/sky_logo.png` 只被 `pages.js` 的 WebView 登录页引用，打开登录页时加载；它是私服自建的静态路由，不属于官方客户端接口，也不是进图加载动画去服务器取的图。
- `/service/auth/api/v1/token` 的 host/prefix/token 是 ResourceSync 下载未随包资源用的；抓包中登录后虽调用它，但没有任何后续 CDN 下载，启动 logo 已内置。

**`/account/auth/login`【抓包已证实】**

- 请求字段：`type`、`external_credentials{id, signature}`；Local 续登另有 `user`、`device`、`key`。网页登录为 `type=Steam`，`signature` 是 `oauth_redirect` 返回的 `token`。
- 抓包响应严格为：

```json
{
  "when_created": 1700000000,
  "previous_anniversary": 0,
  "next_anniversary": 1731536000,
  "authinfo": {"user": "<uuid>", "device": "<uuid>", "key": "<64 hex>"},
  "session": "<32 hex>",
  "resource_list": ["device_capabilities", "…共 47 项…"],
  "external_links": [],
  "player_badge_type": -1
}
```

- 没有 `result`、`access_token`、`server_ts`，响应头也没有 `x-session-token`；会话令牌就在响应体 `session` 里。新账号 `previous_anniversary = 0`，`next_anniversary = when_created + 31536000`。此前文档中关于 `result`、`access_token` 和 `x-session-token` 响应头的说法已按抓包更正。
- `resource_list` 的确切顺序（47 项）：

```text
device_capabilities, userdata, set_friends, set_friend_statues, online_friends,
set_rank, currency, forge_rates, motd, outfit_defs, achievements,
achievement_stats, relationship_defs, questionnaires, event_schedule,
set_world_quests, iap_list, invite_list, unlocks, get_shop, spirit_shops,
collectibles, wing_buffs, gift_messages, set_app_badge_number,
get_consumable_defs, get_consumables, get_buff_defs, get_buffs, get_lootboxes,
checkpoints, generic_shop_defs, external_account_friends, serendipity_matches,
get_star_tag_defs, status_unlocks, free_gifts, get_map_defs, achievement_defs,
achievement_stats_tracking, event_currency_defs, infractions, get_user_profile,
emote_sequences, video_defs, radiance_spawn_defs, messages
```

**`/account/auth/create`【抓包已证实】**

- 官方 Local 新账号响应：`authinfo{user, device, key:"no_bcrypt", recovery_token}`、`session`、`resource_list`（同上 47 项）、`external_links:[]`、`player_badge_type:-1`。私服不开放建号，始终返回 403 `{"result":"invalid"}`。

**私服网页 OAuth 流程**

`oauth_signin` 页面 → POST `sky_signin`（校验控制台创建的账号密码）→ 302 到 `oauth_redirect?type=Steam&code=…` → 客户端自行 GET 并读取 `id` / `alias` / `token` → 用 `token` 作为 `external_credentials.signature` 调用 `auth/login`（`type=Steam` 或 12）→ 私服签发 `authinfo`/`session`。

## 2. HTTP 响应

**`/account/find_previous_or_empty`**：回调 0x1ad65c4 用 JSON 指针读取**顶层**的 `/uri`、`/move_ts`、`/sig`、`/platform_filter`。`uri` 由 0x2ad92bc 解析为 `host:port`（IPv6 写作 `[..]:port`）。抓包响应还包含 `signature`（64 hex）和 `ps_only:false`：

```json
{"uri":"1.2.3.4:5766","move_ts":1797484244,"signature":"<64 hex>","sig":"<64 hex>","ps_only":false,"platform_filter":0}
```

**其他入房路由**（`join_random_game`、`join_previous_game`、`join_friend_game` 等）：回调按 `move_to_game` 或 `move_to_prev_game` 取 Move。解析函数 0x17e7798 读取：

`target_id`、`players[]`、`public_ip`（**必须是 IP 字面量**）、`port`、`client_version`、`level`、`level_hash`、`client_changelist`、`event_id`、`sig`、`move_ts`、`platform_filter`

因此服务端的入房响应同时包含顶层 `uri` / `move_ts` / `signature` / `sig` / `ps_only` / `platform_filter` 和两种 Move 包装，以兼容所有入口。

**`/account/userdata`【抓包已证实 + 反汇编已证实】**

- 请求/响应格式：请求 `{time, version, data}`，`data` 是 JSON 的 base64，请求尾部带 `\0`（解码后类似 `…}\0`）；请求序列化 `0xf1ca20` 把 `time`/`version` 按 `%u` 写成 JSON 数字（取自 `[resource+0x178]`、`[resource+0xbd80]`），`data` 写成 JSON 字符串。响应 `{userdata:{time, version, data}}` 的 `data` 不带 NUL，且**从顶层到嵌套对象都按键名字典序排序**，数组保持原顺序。
- 抓包：第一次请求 `time=0, version=3`，响应携带新账号默认数据（`misc.preferredHomeLevel=0` 等）；随后客户端以 `time=<unix 秒>, version=3` 提交并更新数据，相同 `time` 再次提交也会被接受（抓包中相同 `time` 下更新了 `elder_item_ids`/`elder_item_hps` 顺序），响应为服务器规范化排序后的 base64。
- **客户端时间比较（已证实，更正旧记载）**：`/account/userdata` 资源类 vtable 为 `0x2d162a0`（slot 0 路径 getter `0xf1c318`、slot 8 请求序列化 `0xf1ca20`、slot 0x38 响应处理 `0xf1b8f4`）。`0xf1b8f4` 先要求名称为 `"userdata"`，从响应 JSON 读取 `time`/`version`/`data`（缺一返回失败），`time`/`version` 用 `atoi`（PLT `0x2ce2bf0`）解析，然后比较资源本地时间 `[resource+0x178]`（初始 0）与服务器 `time`：
  - 若 `local_time >= server_time`：打印 `"Userdata is latest"`，**不读取/不解码 `data`**。此时若本地时间为 0 且有回调对象，客户端用 `0x2addb3c` 把本地时间设为当前 unix 秒，并把当前本地缓冲（初始长度为 0）经 `0xea4f0c` 落盘；之后客户端会以当前时间上传该缓冲，覆盖服务端数据。旧记载“`time`/`version` 回显请求值”只描述了抓包响应形状；**首次 `time=0` 若响应也回显 0，客户端会丢弃响应中的预置数据**（预置的 `preferredHomeLevel=1` 因此失效）。
  - 若 `server_time > local_time`：打印 `"Recovered userdata from server"`，保存 `[resource+0x178]=server_time`、`[resource+0xbd80]=version`，用 `0x29e754c`/`0x29e72f4` base64 解码 `data` 到 `[resource+0x17c]`（长度写入 `[resource+0xbd7c]` 并补 `\0`，解码长度上限约 120KB：`w0>>10 < 0x2f`），触发回调（参数含 `"account recover"`）并经 `0xea4f0c` 落盘，计算 FNV-1a 存入 `[resource+0xbdc8]`，清零变更标志 `[resource+0xbdb8]`。
  - 家关卡选择依赖解析后的 userdata：初始化函数 `0x11c4444` 先把 `preferredHomeLevel`（`[playerdata+0x80]+0x5c`）清 0，只有 userdata 缓冲长度非 0 才解析 JSON 并读回字段。所以服务端要让客户端采纳预置数据，响应中的 `time` 必须大于客户端本地 `time`（首次请求即 `time > 0`）。
- 私服：首次 `time=0` 返回预置的**老号默认数据**（`misc.preferredHomeLevel=1`，即 CandleSpace / 遇境；其余基础字段取自抓包初始数据），响应 `time` 为服务端保存的非 0 时间（新账号取 `when_created`），`version`/`data` 同样返回服务端保存值；`time>0` 时校验并持久化客户端提交的 `time`/`version`/`data`；后续 `time=0` 读取返回已保存的 `time`/`version`/`data`。

**`/account/get_rank` / `get_currency` / `get_forge_rates` / `ack_forge_rate_reset`【抓包已证实】**

- `get_rank` 新号 `{"set_rank":{"social":0.0,"is_shepherd":false,"is_beginner":true}}`；私服默认老号返回 `is_beginner:false`。
- `get_currency` 抓包新号 `{"currency":{"candles":3}}`；私服固定返回 `{"currency":{"candles":9999,"heart":520,"prestige":920}}`（忽略 `add_currency`）。`prestige` 即升华蜡烛，`prestige_wax` 是它的熔蜡进度（见下）；光翼 299 不再依赖服饰字段，改由 `/account/wing_buffs/get` 返回 299 个 `collected:true` 的 wing_buff 条目提供（见 §11 光翼与 wing_buff）；服饰响应的 `wing_count:299` 仅为兼容保留，客户端不读取它计算光翼。
- `get_forge_rates` 返回 9 项数组（`wax` + 8 种颜色 wax），每项含 `source_type,current_tier,current_level,tier_completion,level_completion,level_tier_index,level_tier_count,reset_acknowledged,enabled`。`ack_forge_rate_reset` 请求 `{currency:"wax"}`，响应 `{result:"ok",update_forge_rates:[…对应的一项 reset_acknowledged:true…]}`，需按用户持久化。

**`/account/get_outfit` / `set_outfit`【抓包已证实】**

- `get_outfit` 未设置时首次返回 `{"result":"should_sync"}`；设置过返回 `{"result":"ok","set_outfit":{…}}`。
- `set_outfit` 请求字段是 `outfit`，每件含 `{id,tex,pat,mask,dye}`，另带 `toolbelt`、`toolbeltSlot`、`height`、`scale`、`voice`、`attitude`、`seed`、`refreshversion`（私服仍兼容旧的 `set_outfit` 字段作 fallback）。
- 响应把装备槽扁平化为 `{id}`：`wing,voice,seed,scale,refreshVersion,prop,neck,misc,mask,legs,horn,height,hat,hair,feet,face,body,attitude:"0",arms`；缺失槽为 `{"id":0}`。私服保留既有 `wing_count:299` 字段（仅兼容字段，不影响光翼数）。

**好友与社交【抓包已证实】**

- `get_friends` 空列表返回 `{"set_friends":null}`，非空时 `set_friends` 是好友记录数组；顶层键不是 `friends`。
- `get_friend_statues` 返回 `{"set_friend_statues":[],"constellation_friend_pages":[]}`；`get_online_friends` 返回 `{"online_friends":[]}`；`get_blocked_friends` 返回 `{"set_blocked_friends":{}}`。
- `get_invites` 返回 `{"invites":[]}`；`get_external_friends` 返回 `{"external_account_friends":[]}`；`serendipity/get` 返回 `{"serendipity_matches":[]}`；`get_reward_rotation_defs` 返回 `{"get_reward_rotation_defs":[]}`。
- `service/relationship/api/v1/get_all_friend_gist` 返回 `{"result":"success","friends":[]}`；`get_follower_count` 返回 `{"count":0}`；`free_gifts/get_pending` 返回 `{"set_sent_free_gifts":[],"set_recvd_free_gifts":[]}`。`create_invite`/`accept_invite` 等非抓包端点的字段来自客户端字符串和旧实现（推断）。

**解锁【抓包已证实】**

- `/account/get_unlocks` 抓包返回 `{"unlocks":[],"unlocks_total_count":0}`，**没有 `unlocks_version`**。客户端解析函数 0xf1761c 支持可选的 `unlocks_version`/`upgrades`/`dyeCount`/`delete_unlocks`；私服一次返回全部 2112+10 项 `{name,ack:true}`，也不带 `unlocks_version`。
- `/service/status/api/v1/get_unlocks` 返回 `{"status_unlocks":[{name,type:"level",ack,unlocked_at}],"status_unlocks_total_count":N}`，也没有 version 字段。私服按用户持久化；默认老号预置下表 18 项。
- `/service/status/api/v1/add_unlock` 请求 `{name,ack}`，响应 `{"result":"ok","update_status_unlocks":[{name,type:"level",ack,unlocked_at:0}]}`；后续 `get_unlocks` 返回服务器写入的当前 unix 时间戳 `unlocked_at`。重复 `name` 只更新 `ack`，不重复添加。

**成就统计【抓包已证实】**

- `get_achievement_stats` 初始 `{"achievement_stats":[]}`；`set_achievement_stats` 请求 `{achievement_stats:[{type,value}]}`，响应全量 `{achievement_stats:[{type,value,update:<unix>}]}`。已有项按 `type` 更新值和 `update`，新项追加，需持久化。

**消息与任务服务【抓包已证实】**

- `/service/message/api/v2/get_all` 返回 `{status:"OK",messages:[{payload:{headers:{id,type,from,to,sent_at,expires_at,…},subject,properties:{HasCurrencies,HasLinks,HasUnlocks,HasRewards}}}]}`（抓包中有官方公告）；`/service/message/api/v1/get` 请求消息 id 列表，返回 `{status:"OK",update_messages:[…含 body…]}`；`mark_received` 返回 `{status:"OK",messages:[{payload:{headers:{id,received_at}}}]}`；`mark_seen` 返回 `{…seen_at}`。私服均返回空列表或仅回显时间戳。
- `/service/quest/api/v1/get_quest_schedule` 返回 `{quest_schedule:[{epoch,quest_id}…]}`（私服用抓包默认 8 项）；`get_player_quests` 返回 `{active:[],canceled:[],collected:[],failed:[],inactive:[],succeeded:[],suspended:[]}`；`check_for_previous_completion` 请求 `quest_names:[…]`，返回 `{results:[{quest_name,previously_completed:false,completed_today:false}]}`；`get_player_quests_by_name` 返回 `{results:{}}`。
- `/service/trust/api/v1/get` 请求 `npcs:[…]`，返回 `{npcs:[{target_npc,xp:0,tier:1,created_at,updated_at}],players:[]}`；`/service/status/api/v1/get_player_profile` 返回 `{personality_type:0}`；`/service/infraction/api/v1/get_infractions_status_decorated` 返回 `{status:"OK",access_status:null}`。

**设备、配置与资源端点【抓包已证实】**

- `get_latest_build_version`：`latest_build_version:433304,min_gpu_rating:540,maintenance_mode:false,maintenance_msg:"",app_store_uri,tos{version:4,tos_url,pp_url},cs_enabled:false,cs_db_enabled:false,country_code:"SG"`；私服使用抓包默认值 `assets/defaults.json`。
- `get_vars`：`{vars:{…196 项…}}`（抓包 5928 字节，私服内嵌）；`get_motd`：`motd,motd_title,motd_timestamp,motd_version,motd_buttons:[{url,img}…],motd_season_end`（私服使用抓包文案并刷新时间戳）。
- `device_capabilities/lookup` 返回 `{"device_capabilities":null}`；`support/has_reply` 返回 `{"result":"ok","has_reply":false}`；`set_device_token` 返回 `{}`；`remote_config/upload` 返回 `{"result":"ok"}`；`set_joinable` 返回 `{"joinable":<bool>}`。
- `/service/auth/api/v1/token` 返回 `{host:"live.sky.resources.cdn.thatgamecompany.com",prefix:"",status:"OK",token:"…"}`（官方 token 是 JWT；私服放会话令牌，仅占位）。
- `/starwatch/auth/api/v1/auth` 返回 `mqtt{clientId,username,password,brokerUrl}`、`settings`、`acls`、`ownerId`、`isJwt`、`expiresSeconds`、`starwatchSessionId`、`serverTime`；私服返回同形状的占位值。
- `get_collectibles` 默认 6 项 `flame,home,normal,presence,sit,skykid`，每项 `{id,used:true,candle_space:true,carrying:false,level:1,permanent_level:0}`；`wing_buffs/get` 官方新号抓包为 `{"result":"ok","wing_buffs":[]}`，私服返回 299 个 `{name,collected:true,deposited:false,last_conversion:0,deposit_id:0}` 条目以提供 299 光翼（见 §11 光翼与 wing_buff）；`get_app_badge_number` 返回 `{"set_app_badge_number":0}`；`get_checkpoints` 返回 `{"checkpoints":[]}`；`get_account_world_quests` 返回 `{"set_world_quests":[]}`；`get_pending_messages` 返回 `{"set_sent_messages":[],"set_recvd_messages":[]}`。
- `get_level_pickups` 请求 `level`，返回 `{level,pickups:[],global_pickups:[],pickup_emitters:[…]}`（私服返回空数组；官方按关卡和活动下发采集器配置）。
- `get_surveys` 返回 `{"surveys":[{id:"season_32_end",…}]}`（私服使用抓包默认项）。

**静态目录端点**

抓包证实它们的顶层键和必要标量结构；私服对大型官方目录返回空数组/最小字段，避免内嵌游戏数据，但**不能**落到通用 `{last:[]}`：

| 端点 | 抓包顶层键 / 结构 | 私服 |
| --- | --- | --- |
| `get_relationship_abilities` | `relationship_defs:[…]`（84 项） | `[]` |
| `get_event_schedule` | `event_schedule:{server_time,valid_until,base_time:1587366000,events:[…]}` | 动态时间 + `events:[]` |
| `iaplist` | `iap_list,purchased_non_consumables,unfulfilled_purchases,commerce_gift_count` | 空数组 + `0` |
| `get_spirit_shops` | `spirit_shops,spirit_shops_version:433153,spirit_shops_total_count` | `[]` + `0` |
| `buff/get_buff_defs` | `get_buff_defs:[…]` | `[]` |
| `buff/get_buffs1` | `get_buffs:[],get_buffs_sign:"<64 hex>"` | 抓包签名 |
| `consumable/get_consumable_defs` | `get_consumable_defs:[…]` | `[]` |
| `consumable/get_consumables1` | `get_consumables:[]` | `[]` |
| `lootboxes/get` | `get_lootboxes:[]` | `[]` |
| `get_generic_shops` | `generic_shop_defs:[…]` | `[]` |
| `star/get` | `get_star_tag_defs:[…],star_tag_links:[]` | `[]` |
| `get_map_defs` | `get_map_defs:[…]`（270 项，类型仅 `wing_buff`/`collectible`，每项 `{type,name,level,landmark,id}`） | `[]`（只影响地图定义/完成度统计，不影响光翼数） |
| `get_video_defs` | `video_defs:[…],video_schedule:[…]` | `[]` |
| `get_radiance_spawn_defs` | `radiance_spawn_defs:[…]` | `[]` |
| `get_event_currency_defs` | `event_currency_defs:[…]` | `[]` |
| `quest/get_quest_defs` | `get_quest_defs:[…]` | `[]` |
| `trust/get_trust_group_defs` | `get_trust_group_defs:[…]`（9 项） | 抓包 9 项 |
| `trust/get_trust_activity_defs` | `get_trust_activity_defs:[…]` | `[]` |
| `trust/get_trust_tier_defs` | `get_trust_tier_defs:[…]` | `[]` |
| `get_shop` | `get_shop:[[{name,unlockid,unlock_cost,currency_type,listed,unlock_dep,visual_dep,x,y}…]…]` | `[[]]`（空内层数组，外层不能为 `[]`，见下） |

**客户端解析约束（`get_shop`）【已证实】**

- `get_shop` 的解析函数是 `0x1ea33c8`（vtable 地址点 `0x2dede08` + `0xc8`，槽位 `0x2deded0`；名称注册函数 `0x1ea32c4` 位于 `0x2dede28`）。它先要求 JSON 值类型为 1（数组），并检查同步动作字符串为 `"get_shop"`（`0x1ea34d4`、`0x1ea34e0..0x1ea3540`），然后直接把 `[value+8]` 当作数组负载 `ArrayData*` 并解引用首元素：`0x1ea3544 ldr x8,[x20,#8]`、`0x1ea3548 ldr x8,[x8]`、`0x1ea354c ldr w9,[x8]`。它**没有检查外层数组 count（`ArrayData+8`）**；当响应为 `get_shop: []` 时，`ArrayData+0` 元素数据指针为 NULL，`0x1ea354c` 读空指针，对应 tombstone 的 `pc 0x1ea354c`、`x8=0`。
- 外层首元素的类型必须为 1（数组），其 `+8` 负载是内层 `ArrayData*`（`0x1ea3550`、`0x1ea3558`）；解析只使用外层第一个内层数组，后续外层元素被忽略。内层 count 为 0 时，`0x1ea355c ldr w8,[x25,#8]` 后在 `0x1ea3560 cbz w8,#0x1ea3748` 跳到 `0x1ea3748 mov w0,#1` 直接返回成功。因此 `get_shop: [[]]` 是让客户端解析成功且不闪退的最小安全响应，也符合抓包确认的 `get_shop:[[…]…]` 嵌套数组结构。
- 其他静态目录的空数组未发现同类问题。例如 `spirit_shops: []` 的解析函数 `0x20a109c` 经 `0xf148f8` 把 `spirit_shops` 数组传给 `0x20a42a0`，后者在 `0x20a42c4 ldr w8,[x1,#8]`、`0x20a42d4 cbz w8,#0x20a4674` 已先检查 count。对全部 41 个资源类解析函数的静态扫描中，只有 `get_shop` 的 `0x1ea33c8` 命中“未检查外层 count 就取首元素”的模式。

**`/account/get_player_info` / 未实现端点**：`get_player_info` 返回 `{result:"success",user,id,alias}`。原生层约有 150 个 `/account/*` 端点字符串；未在抓包/私服实现的 `get_*` 返回对应的空列表键，其余返回 success。`/account/auth/delete` 由控制台管理，客户端调用只返回 success。

## 3. 入房：move_to_game 与 UDP 令牌

**`sig` 的处理【已证实】**（0x17e7ab4 起）：取字符串后 `strcpy`，再由 0x1acef28 用 `sscanf(s, "%2hhx"×32, …)` 解析成 **32 字节**。目标缓冲区只清零了前 16 字节，所以 `sig` 必须给满 **64 个十六进制字符**；只给 32 个字符时，后 16 字节是栈上的残留值。

**`sig` 就是 UDP 入房令牌【推断】**：这 32 字节存入 Move 结构体偏移 +0x98（0x1acb88c 构造）。序列化函数 0x1acba78 **最先写出的就是这 32 字节**，随后依次是 Move（地址 / nonce / split / 玩家列表）、u32、u8、u32，与 `JoinGamePacket` 的 `sessionToken[32] → move → joinToken u32 → joinState u8 → joinFlags u32` 顺序完全一致。该函数经虚表调用，没有直接的 `bl` 调用者可追，字段顺序与大小吻合，但没有 UDP 抓包。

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
- `get_unlocks` 解析函数 0xf1761c 支持 `unlocks` / `unlocks_version` / `unlocks_total_count`（以及 `upgrades`、`dyeCount`、`delete_unlocks`）【已证实】；**抓包确认官方响应没有 `unlocks_version`**，私服也不返回。
- **交叉验证**：`Constellations.json` 的 449 项 `unlockid` 全部等于 `FNV-1a(item_name)`（449/449）。`OutfitDefs` 的 `name` 同样按该哈希解锁，属推断（同一函数、同一哈希）。
- **RPC 类哈希**：礼物 RPC 的类哈希 `0x20d9b9b3` 等于 `FNV-1a("OfferCandleRpc")`（在 libBootloader 字符串表里对 FNV-1a / CRC32 / djb2 穷举，只命中这一条）。NetRpc 记录头的 `[classHash u32]` 因此是「类名的 FNV-1a」，常量在运行期计算，不在二进制里。【已证实】
- **状态解锁（status unlock）**【已证实】：检查函数 `0xe47708` 在两张按名字查找的表里查询；`0x1ba2ba0` 的解锁/关卡表引用了全部六个 `XXDepositingQueued*` 名称以及 `MainStreet`、`LearnedResume`、`DayStatueForm` 等。抓包中官方 `add_unlock` 依次写入 `first_loaded_CandleSpace`、`OnboardedInMainstreet`、`first_loaded_MainStreetFlyingIntro`、`first_loaded_MainStreet`、`PlayedFlyingIntro`、`FinishedIntro`、`help_howtoplay_basics_v2`，`get_unlocks` 返回的 `unlocked_at` 是写入时的 unix 时间戳。
- **Realm portal progression**（`0x14d49c4`）【已证实】：按状态解锁名从高到低判定，满足任一同组名称即取对应 progression：
  - `StormStatueForm` 或 `XXDepositingQueuednight` → 10（Orbit）
  - `NightStatueForm` 或 `XXDepositingQueueddusk` → 8（Night）
  - `DuskStatueForm` 或 `XXDepositingQueuedsunset` → 7（Dusk）
  - `SunsetStatueForm` 或 `XXDepositingQueuedrain` → 6（Sunset）
  - `RainStatueForm` 或 `XXDepositingQueuedprairie` → 5（Rain；字符串拼写就是 `prairie`）
  - `DayStatueForm` 或 `XXDepositingQueueddawn` → 4（Day）
  - 都不满足 → 2（Dawn）
  - 当前关卡 progression 为 `0xb` 时跳过检查；否则当前关卡 progression 高于玩家 portal progression 时打印 “Current level (...) is beyond player portal progression (...), will not save the checkpoint.”
- **preferredHomeLevel 取值与家关卡选择**【已证实】：客户端 Lua API 文档字符串写明 “Outputs the player's preferred home level, which is stored as an int. 0 = default, 1 = CandleSpace, 2 = MainStreet, 3 = MainStreet_Apartment”；另一条字符串说明未设置时（0）若已完成 MainStreet 引导则默认 MainStreet，否则默认 CandleSpace。反汇编 `0x11c7290` 的映射表（`0x2fdf790`）为 0 `none`、1 `CandleSpace`、2 `MainStreet`、3 `MainStreet_Apartment`、4 `AustinPlayground`、5 `Nest_Shell`、6 `Nest_Night_ValleyHouse`、7 `Nest_Night_GO_Town`（1..7 有效，其余映射 `none`）。`0x14d8204`（被 `0x1b86058` 等调用）：先经脚本 VM 调 Lua `GetHomeLevel()`（默认 `CandleSpace`），若 `onboarding_mainstreet_00` 未激活且 `preferredHomeLevel >= 1`，直接用 `0x11c7290` 映射返回；若 `< 1` 且已解锁 `OnboardedInMainstreet` 则输出 `MainStreet`，否则保留 Lua 返回值。`0x14db3ac` 同样先调 Lua，`preferredHomeLevel >= 1` 时映射结果只要不是 `CandleSpace` 就改成 `MainStreet`；`< 1` 且已解锁 `OnboardedInMainstreet` 时也输出 `MainStreet`。私服预置了 `OnboardedInMainstreet`，所以 `preferredHomeLevel=0` 会落到 `MainStreet`，必须为 `1` 才能得到 `CandleSpace`。
- **Onboarding / 默认家分支**【已证实】：`0x14d4288` 在 `0x14df23c` 为真时切到 `MainStreet_StorySpace`，否则若 `FinishedIntro` 已解锁则结束 onboarding，否则切到 `MainStreetFlyingIntro`；`0x14df23c` 检查 `DayStatueForm` 与 `OnboardedInStorySpace`。`0x14d8204` / `0x14db3ac` 检查 `onboarding_mainstreet_00`、`OnboardedInMainstreet` 并在 `CandleSpace` / `MainStreet` 间选择。抓包实际使用 `first_loaded_MainStreet`，未见独立 `MainStreet` 状态解锁名。
- **私服默认老号**：新账号即预置 `misc.preferredHomeLevel=1`（CandleSpace / 遇境），并预置 18 个 `ack:true` 的状态解锁：`OnboardedInMainstreet`、`OnboardedInStorySpace`、`MainstreetFinishedOnboarding`、`FinishedIntro`、`PlayedFlyingIntro`、`LearnedResume`、六个 `*StatueForm` 和六个 `XXDepositingQueued*`；`get_rank.is_beginner=false`。因此跳过新手引导、默认家在遇境、六个领域传送门全部打开；全部服饰/先祖物品仍由 `/account/get_unlocks` 解锁。
- **默认老号 userdata**【抓包已证实】：基础 JSON 取自抓包首次 `userdata` 响应并改为老号预设——`misc{submitTutorialEvents:true,preferredHomeLevel:1,sharedMemoryRecordMode:255}`、`tutorial{lastTeleportHomeTime:2187878272,lastJoinRandomGameTime:2187878272,forge:0,menu:0,shout:0,shop:0,buddyReq:0,dive:0,breath:0,diveMove:0,ff:false,editmode:0,webRemote:0,memorySpellsViewed:0,memoryShrinesViewed:0,spaceSpellsViewed:0,spaceShrinesViewed:0}`、`menu.emote_groups`（Favorites 8 槽，槽 1/3/5 分别为表情 id `2253933824`/`3325034847`/`3536372366`，level 1、type 1，其余槽 id0/level0/type0，`userEdited:false`）、`menu.friendConstellationPreferred:false`、`menu.nestWelcomeLevel:0`、`achievements.daily_quests_activated/reward_given:[false,false,false,false]`、`revealedQuestTimes:[0,0,0,0]`、`last_project:0`。编写时按字典序递归排序并 base64，不带 NUL；后续抓包出现的 `elder_item_ids`/`elder_item_hps` 由客户端提交后持久化。
- **好友记录**（解析函数 0x1ab7e54）【已证实】读取这些键：`friend_id`、`player_badge_type`、`level`、`given`、`recvd`、`given_wax`、`recvd_wax`、`nickname`、`favorite`、`buffed`、`wax`、`mute`、`warp_blocked`、`local_warp_blocked`、`blocked`、`local_blocked`、`they_blocked`、`soft_deleted`、`local_soft_deleted`、`reported`、`when_created`、`unlinked_star_sku`、`outfit`、`rank{social, is_shepherd, is_beginner}`。抓包确认 `get_friends` 响应顶层键是 `set_friends`（空列表为 `null`），旧文档写成顶层 `friends` 已更正；`constellation_node_index` 可省略，服务端未提供。
- **货币**（序列化 0x15cae28 / 反序列化 0x15cbd20 / 0x15ccde0）【已证实】字符串到枚举表（0x3003108）共 0x4c 项，按枚举值排列：`1=candles`、`2=vip`、`3=heart`、`4=wax`、…、`17=season_wax`、`18=prestige`、`19=prestige_wax`、`20=season_pass_token`、`21=heart_wax`、`22=season_heart`、`23=event_candle`、…、`75=event_candle_days_of_pastrycafe_wax`。反序列化按枚举写入钱包结构偏移：`candles` +0x00、`heart` +0x14、`prestige` +0x5c、`prestige_wax` +0x60。`prestige` 对应 kCurrencyType_Prestige，UI 字符串 `UiMenuPrestigeCandle` / `CandleCountPrestige` / `currency_type_name_prestige` 证明它就是升华蜡烛；`prestige_wax`（kCurrencyType_PrestigeWax）是熔蜡进度，类似 `wax`/`heart_wax`/`season_wax`。抓包新号 `get_currency` 为 `{"currency":{"candles":3}}`；私服固定 `candles:9999`、`heart:520`、`prestige:920`，光翼 299 由 `/account/wing_buffs/get` 的 299 个 collected 条目提供（outfit 的 `wing_count` 仅兼容保留）。
- **邀请**：抓包只出现空列表 `{"invites":[]}`；`invite_token_id`、`token_id`、`invite_result`、`invite_friend_id`、`invite_accepted`、`invite_nickname`、`update_friends`、`set_friend_count`、`invites`、`online_friends` 都出现在客户端字符串表中。`wing_count` 只作为 `challenge_limit_wing_count` 的后缀出现在字符串表里（链接器会合并字符串尾部，字符串表里没有独立副本），且服饰解析/玩家同步链路不使用它计算光翼；光翼数来自 `/account/wing_buffs/get`（见 §11 光翼与 wing_buff）。
- **光翼与 wing_buff（结论）**【已证实】：客户端玩家光翼数不来自 outfit 的 `wing_count`，而来自 `/account/wing_buffs/get` 中 `collected=true` 的 wing_buff 条目数。官方新账号抓包该端点为 `{"result":"ok","wing_buffs":[]}`，旧私服照抄空列表导致客户端收集计数为 0、玩家光翼字段被写成 0。`get_map_defs` 只用于地图完成度/显示，不参与光翼数计算，私服保持 `[]` 不影响光翼显示。
- **wing_buff 响应与元素**【已证实】：`/account/wing_buffs/get`（getter 字符串引用 `0xf18f04`）响应顶层为 `{result:"ok",wing_buffs:[…]}`；响应处理入口 `0xf18104` 支持 `wing_buffs`（先清空列表与计数再解析）和 `update_wing_buffs`（增量合并），数组最多处理 `0x200`（512）项。`wing_buffs` 为对象数组，元素大小 `0x30`，解析函数 `0x1ab79a8`：`name`（string@+0x00，元素内字符串对象占 0x20 字节）、`collected`（bool@+0x20，缺省 false）、`deposited`（bool@+0x21，缺省 false）、`last_conversion`（u32@+0x24，缺省 0）、`deposit_id`（u64@+0x28，缺省 0）。每项经 `0xf166b4` 按 `name` 排序插入，同名更新而非新增；数组满时同名可覆盖、不同名丢弃。
- **AccountWingBuffsResource**【已证实】：对象大小 `0x6188`，位于 `account+0x790`，构造/初始化 `0xe4a234`，最终 vtable `0x2d16020`。列表基址 `obj+0x178`（512 项 × 0x30），计数：`+0x6178` 总数、`+0x617c` 名称以 `"s_"` 开头的条目数（debug 对应 birthbuffs count）、`+0x6180` 状态 1（`collected=true, deposited=false`）条目数、`+0x6184` 状态 2（`deposited=true`）条目数；解析后重算这些计数。查询函数 `0xf18f1c` 按 `name` 查找，未找到返回 0，找到后 `deposited=true` 返回 2，否则返回 `collected`（0/1）。资源有效性 `0xf14178` 先看 `[obj+0x16c]!=0`，否则取 vtable `+0xd0` 结果 `&1`；WingBuffs 的 `0xd0=0xe59de8` 恒返回 0，须靠同步响应处理 `0xf1427c`：解析成功后调用 vtable `+0xe0`（WingBuffs 为 `0xe56008`，恒返回 1），`[obj+0x16c] += 1`，并把 `0x2addb64` 返回的时间戳写入 `+0x170`。
- **玩家光翼字段同步**【已证实】：玩家对象区域基址 `player+0x16d70`，相关字段：`+0x16da0` 其它计数、`+0x16da2` WingBuffs 总数、`+0x16da4` collected 数、`+0x16da6` `s_` 前缀条目数、`+0x16da8` birthbuff fake count、`+0x16daa` fake/birthbuff 模式标志（字节）；`0x11c4e30` 调试输出分别称 `wingbuffs total/count`、`birthbuffs real/fake count`，另有 `acc wingbuffs/birthbuffs count` 等。同步函数 `0x11c6424` 要求 `account+0x790`（WingBuffs 资源）有效、`account+0x6a0`（`/account/get_achievement_stats` 资源，vtable `0x2d05d30`，endpoint getter `0xe68cfc`，`+0xd0=0xe59de8` 同样恒返回 0，靠 `+0x16c` 判定有效）有效，且 `world/player+0x2b0` 所指对象 `+0x13c0` 字节非零；满足后读取 `+0x6178` 写 `+0x16da2`、`+0x6180` 写 `+0x16da4`、`+0x617c` 写 `+0x16da6`（均 u16 截断写入），再用阈值表 `0x5c9100`（15 个 u32：`[1,2,5,10,20,35,55,75,100,120,150,200,250,300,400]`）把光翼数换算为等级/进度，写入 `player+0x16d70+0x638` 等字段并调用 `0xf14484` 等。读取函数 `0x11c38f0`：`+0x16daa!=0` 时返回 `min(+0x16da8,+0x16da6)`，否则返回 `+0x16da4`；调用点 24 处，含 presence 更新 `0x1cbff60` 与 `0x121b824`。自动写入函数 `0x11c4b14` 写 `+0x16da4=w1`，若 `+0x16daa!=0` 则写 `+0x16da8=min(+0x16da6,w1)`。`+0x16daa` 的静态直接写仅见初始化函数 `0x204920c` 在 `0x20498c0` 清零，直接读位于 `0x11c38fc`、`0x11c4b20`、`0x11c6e00`，正常运行时为 0，`+0x16da4` 直接决定光翼数。
- **get_map_defs 与光翼的关系**【已证实】：解析入口 `0xf06d98`，最多 512 项，存储于 `account+0x1a0`；元素大小 `0x68`：`id`(u32@+0x00)、`name`(string@+0x08)、`type`(string@+0x20)、`level`(string@+0x38)、`landmark`(string@+0x50)。仅 `type=="wing_buff"` 项经 `0x2ae3de0` 的 `l_%s_%u` 生成 `l_<level>_<id>` 键存入 `account+0x178` 查找表；`0xf071c8` 按 `(level,value)` 查 map def，`0xf072c0` 按索引取。`0x26f4994` 遍历 map defs 按 `landmark`/`level` 统计，查询 wing_buff 状态使用 `0xf18f1c`（状态 1 才计入，Dawn 的两个特殊 id 跳过）；只用于地图完成度/显示统计，不参与 `0x11c6424` 的玩家光翼数同步。
- **TODO9 实现**【已证实】：不内嵌游戏数据，`server.js` 合成 299 个唯一名称 `w0..w298` 的条目（`collected:true, deposited:false, last_conversion:0, deposit_id:0`），名称不以 `s_` 开头，使 `+0x617c`/`+0x16da6` 为 0；`/account/wing_buffs/get` 返回 `{result:"ok",wing_buffs:WING_BUFFS}`。outfit 的 `wing_count:299` 仅兼容保留，不参与客户端光翼计算。`test/server.test.js` 校验返回 299 项、名称唯一、无 `s_` 前缀及字段集合/取值符合 schema。
- **社交端点**：抓包已证实 `get_all_friend_gist`、`get_follower_count`、`free_gifts/get_pending` 等的响应形状（见 §2）。`set_friend_name`、`set_friend_block`、`set_friend_favorite`、`set_friend_mute`、`set_friend_warp_blocked` 等仍未逐个核对，本服务返回 success 且不保存；8 人的小房间用不到。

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
- HTTP 协议已有官方 0.35.6 客户端抓包（257 条请求、77 个端点），但**没有 UDP / NetRpc 抓包**；§3–§10 的线格式仍来自静态反汇编和本地 `sky-enet` 测试，不能替代真机联机验证。
- 官方的大型静态目录（`get_spirit_shops`、`get_generic_shops`、`get_quest_defs`、`get_buff_defs`、`get_map_defs`、`get_radiance_spawn_defs` 等）结构与顶层键已由抓包确认，但私服有意返回空数组/最小字段，避免内嵌游戏数据；若客户端某些界面需要这些内容，可从客户端资源或官方响应再补。其中 `get_shop` 必须返回 `[[]]` 而非 `[]`（原因见 §2 的客户端解析约束），否则启动同步时在 `0x1ea354c` 空指针闪退；`spirit_shops: []` 已核对为空数组合法。部分抓包响应超过代理记录上限 256 KiB 被截断，不能直接作为完整数据源。
- 客户端本地/游客（Local）登录入口由原生层无条件追加，删不掉，只能由服务端拒绝（见 §1）；其他 Android 登录方式通过把 `InitializeCredentials` 中的缺失账号上报为 `NotAvailable` 来隐藏；网页登录使用私服自定义 `sky_signin`/`oauth_redirect`，与官方抓包路径不同。

## 14. 复现

```bash
pip install capstone pyelftools numpy

# 列出字符串地址与引用点
python3 tools/re/xref.py /path/libBootloader.so move_ts sig

# 反汇编（带字符串注释）：起始地址 + 指令条数
python3 tools/re/disasm.py /path/libBootloader.so 0x1ab8db0 90
```

## 15. 客户端文案存储与批量替换

以下均在官方 0.35.6 样本（`SkyCotL-run3.apk`）上核对。【已证实】除特别注明外，结论来自 `resources.arsc`、`classes3.dex` 反汇编、`libBootloader.so` 字符串表和 `assets/` 静态扫描。

**存储位置总览**

- **`resources.arsc` 是正常游戏文案的唯一主库。** 所有界面文本（账号登录、商城、任务、活动、系统提示等）都以资源键存放在 `resources.arsc` 的全局字符串池中，由 `LocalizationManager` 按当前 locale 取用。
- **DEX 硬编码只有少量系统级文字。** `classes3.dex` 的 `com/tgc/sky`（385 个类）中可见的只有：
  - `TGCBootActivity.onCreate` 设备不满足条件时的整屏英文提示（`"Sky is unfortunately not supported on your device. Check the list below for more information.\n\n"`、`"Android 8.0 Oreo or higher"`、`"ARM 64bit with Neon"`、`"At least 1.5GB of RAM"`、`"OpenGLES 3.1 Extension Pack"`、`"Vulkan Version 1.0.3 or higher"`、`"Vulkan Level 0 or higher"`，及 `☑ `/`☐ ` 标记）；
  - `SystemUI_android.createNotificationChannel` 的 `"Channel name"`、`"Channel description"`；
  - `services/TgcMessagingService` 的通知渠道 id `"sky_cotl"` 与名称 `"Sky"`（推送标题/正文来自远端 FCM）；
  - `accounts/OAuth` 的弹窗标题格式 `"%s Sign In"`；
  - `SystemUI_android` 的 `SetResult("Another request is already pending", …)` 回调文本（是否显示取决于调用界面）；
  - `QRCodeReaderTextureView` 构造时的 `RuntimeException("Error: Camera not found")`（异常，不是 Toast）。
  - 其余 TGC dex 字面量基本为 Log、异常、内部状态、事件名或设备/平台名。`classes1.dex`/`classes2.dex` 无 `com/tgc/sky` 类。
- **编译 XML 基本没有硬编码文案。** 扫描全部 652 个 `res/*.xml` 与 `AndroidManifest.xml`，唯一直接写字面量的可见文本是库对话框 `res/layout/custom_dialog.xml` 的 `android:text=" Ok "`；`AndroidManifest.xml` 的 `android:label` 等均引用 `@string`（`app_name` = `7f120713`）。
- **Native 与 assets 不存翻译文本。** `libBootloader.so` 中有 1,941 个 string 资源键以独立 NUL 结尾的 C 字符串存在（如 `account_select_type_google\0account_select_type_local\0`），并通过 JNI 调用 `LocalizationManager.SetLocalizedText` / `GetLocalizedTextFromTextId` / `HasLocalizedString`，即 native 只保存键名，实际文本仍回 Java 从 arsc 取；其余 native 字符串为日志、属性名、平台/GPU 名、调试/作弊项（如 `"Enter Debug Mode"`）。Assets 中 `DynamicMenuIODefs.json`(143)、`NpcDefs.json`(129)、`SocialFeedPrompts.json`(84)、`MapDefs.json`(69)、`Constellations.json`(53)、`LevelSelect.lua/luac`(各 10)、`QuestConfig.json`(1) 共 499 处引用字符串键，103/177 个 `.level.bin` 共 4,690 处引用字符串键，均只存键；没有独立本地化文案库。

**`resources.arsc` 结构统计**

- 单包 `com.tgc.sky.android`（id `0x7f`），21 个资源类型，顶层字符串池为 UTF-8（`flags=0x100`、`styleCount=0`、无 style 数据），共 130,825 条字符串，池 chunk 8,761,892 字节。
- `string` 类型：11,423 个键（default 全量），16 个配置共 149,435 个值，总 8,605,949 字节；单值中位 45 字节、最长 1,833 字节（`Inbox_mischiefgoal_success2_26_body` 的 `th` 配置）。
- 各配置值数：default 11,423、`zh-CN` 10,310、`vi` 10,114、`ja` 10,102、`zh-TW` 9,887、`fr`/`ko` 9,812、`es`/`ru` 9,802、`it` 9,801、`de` 9,798、`in` 9,762、`pt` 9,729、`id` 9,643、`th` 9,633、`zh` 仅 5（全部是 `__arcore_*`）。`zh-CN` 缺 1,113 个键（最多的是 `credit_*` 395 个），运行时按 Android 资源回退取 default；`in` 与 `id` 是两套并存的印尼语配置，需同时修改。
- 其他引用字符串的类型：`plurals` 仅 `mtrl_badge_content_description`（13 个配置、28 个 bag 引用）；`array` 为 3 个 Firebase crashlytics 数组（96 个 bag 引用）；`raw` 6 个文件路径（资源 84266–84271）；`style` 103 个池引用（字体族名）。全表池引用共 151,497 个（simple 151,270 + bag 227），其中 drawable/color/layout/anim/animator/interpolator/font/xml/mipmap 文件路径、raw 路径、style 字体名和 bag 引用都直接指向同一个全局池。
- 按前缀粗分，约 230 个键明显属于 AndroidX/Material/Facebook/Firebase/ARCore 等库文案，其余约 11,193 个为游戏、账号、商城、活动等业务文案；游戏前缀 Top 为 `ap*`（如 `ap14_*` 140、`ap31_*` 219）、`commerce_*` 612、`daily_*` 529、`mischief_*` 507、`credit_*` 488、`aurora_*` 372 等。
- 池槽位共享很普遍：`string` 的 149,435 条引用只落在 128,917 个池槽位上；15,125 个槽位被多条引用共享（5,153 个跨不同键，9,972 个为同键多语言），共享引用共 35,643 条；default 有 1,926 条、`zh-CN` 有 1,763 条值落在共享槽位。例：`1888` 被 48 条引用共享、`Facebook` 44、`{{1}}` 41、`AURORA` 38、`Sky` 25。**按池槽位直接改字符串会连带改掉所有共享它的键和语言。**
- 文本标记与占位符（按全部配置统计）：<b> 开/闭标签各约 3.3 万次，另有数字富文本标签 `<1>…</1>` 至 `<8>…</8>`、自闭合图标标签（`<hinticon/>` 4,419、`<candle/>` 1,565、`<heart/>` 1,330、`<warning>` 914、`<apcolor>` 795、`<button type="…"/>` 等）以及 `<small>`/`<h3>`；这些是普通文本标记，不是 Android style span。`%` 格式化占位符中 `%s` 355、`%1$s` 308、`%1$d` 43、`%2$s` 30、`%2$d` 27；还有大量 `{{1}}` 形式的本地化占位符（如 `{{Events::prev}}`）和少量换行（约 6,809 条含 `\n`）。批量替换必须原样保留占位符编号/顺序、标签配对和换行；破坏 `%` 格式可能导致格式化异常或显示错位。

**运行时分发链路**（`com/tgc/sky/ui/text/LocalizationManager.smali`）

- `GetStringIdentifier(String)` 调用 `Resources.getIdentifier(name, "string", pkg)` 得资源 ID，缓存于 `m_stringIdCache`，`SetActiveLocalization` 时清空。
- `LocalizeString(String)` 处理 `dev:` 前缀、`tutorial_` 的 gamepad/pro 后缀选择后调用 `activity.getString(id)`；`dev:` 剥离分支因 `"gold".equalsIgnoreCase("gold")` 恒真而被禁用，找不到键时直接返回原字符串。
- `GetStringForLocale(Locale,id)` 通过 `createConfigurationContext(config).getString(id)` 取指定语言文本。
- `SetLocalizedTextWithArgsImpl` 在压缩文本为空且无传入 localizedString 时调用 `LocalizeString(baseText)`，`Number` 参数经 `FormatFloat` 转字符串；`GetLocalizedTextFromTextIdRecursive` 使用 `localizedString` 或 `compounded` 文本，再经 `ApplyTextArgs` 替换 `{{1}}` 等占位符。`SystemUI_android` 的 `SetLocalizedText*`、`LocalizeString`、`HasLocalizedString` 及 `TextLabelManager` 都走该管理器。
