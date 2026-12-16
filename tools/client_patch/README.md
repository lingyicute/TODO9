# 客户端改包工具

游戏默认连接官方服务器。这些脚本可以修改你自己的 Sky **0.35.6**（build 433304）安装包，让它连到你的服务器，并整理登录入口。

脚本只修改已核对过的位置；修改前先检查，对不上就拒绝执行，不会把包改坏。

## 依赖

- Python 3
- 需要改登录入口时：baksmali / smali（Ubuntu 的 `apktool` 包自带 `/usr/share/java/baksmali.jar` 和 `smali.jar`，2.5.2 版实测可用）
- 需要替换登录图标或引擎 UILogo 时：[etc2comp](https://github.com/google/etc2comp) 的 `EtcTool`，以及 `pip install pillow`
- 最后用 `apksigner` 签名

## 工具一览

| 脚本 | 作用 |
| --- | --- |
| `patch_dex_host.py` | 修改 `classes3.dex` 里的账号主机名 |
| `patch_bootloader.py` | 修改 `libBootloader.so` 里写死的 4 个官方网址，`--shop-url` 改写内嵌商店链接；`--verify-so` 可只做检查 |
| `hide_login_types.py` | 隐藏不需要的登录方式（上报为 `NotAvailable`），并可修改登录弹窗标题和 Local 入口文字 |
| `rename_login_entry.py` | 修改 `resources.arsc` 里的登录入口文字 |
| `make_texture_ktx.py` | 用模板 KTX 头部把 PNG 编码成 ETC2 RGBA 纹理（Steam/Local 登录图标、引擎 UILogo） |
| `make_badge_ktx.py` | 兼容入口，等同于 `make_texture_ktx.py` |
| `build_private_client.py` | 一次完成换条目（含 Steam/Local 登录图标、UILogo KTX）和改地址，输出未签名的 APK |

## 改连接地址

客户端的地址分两处，**缺一不可**：

1. **账号主机**：`classes3.dex` 里的 `live.radiance.thatgamecompany.com`。REST、WebSocket 和网页登录地址都由它拼出。主机名必须是 `live.<域名>` 的形式，不超过 33 字节，不带端口（客户端固定使用 443）。
2. **4 个写死的网址**：`libBootloader.so` 里的 skynet、support，以及 StarWatch OTP 创建与撤销。字符串池排得很紧，工具只在每个字符串自己的位置里改写；OTP 那条最紧，主机名最长 30 字节。
3. **内嵌商店链接**（可选）：`libBootloader.so` 偏移 `0x5212a7` 的 78 字节槽位 `https://www.thatskyshop.com/%s?utm_source=game&utm_campaign=game&utm_medium=%s`。给 `patch_bootloader.py --so` 加 `--shop-url https://你的商店域名` 可原地改写（用 NUL 补齐）；工作流固定改为 `https://best.92li.uk`。

地址太长放不下时，工具会拒绝并说明原因，请换一个短一点的域名。域名必须配有公共 CA 签发的证书。

```bash
# 只检查，不改动：确认这个安装包是预期的 0.35.6 版本
python3 patch_bootloader.py --verify-so libBootloader.so

# 改账号主机（dex）
python3 patch_dex_host.py --dex classes3.dex --out classes3.patched.dex --host live.example.com

# 改整包里的 libBootloader.so：复制一份原地替换，大小和其它内容不变
python3 patch_bootloader.py --apk SkyCotL-run3.apk --apk-out patched.apk \
  --host https://live.example.com --audit patched.audit.json

# 只从已解包的 .so 生成改好商店链接的版本（可再与 --host 同时使用）
python3 patch_bootloader.py --so libBootloader.so --so-out libBootloader-shop.so \
  --shop-url https://best.92li.uk
```

`patch_bootloader.py` 只改 `.so`，不改 dex。如果希望一步完成，请用下面的 `build_private_client.py`。

## 定制登录入口

只想改地址的话可以跳过这一节。

登录按钮由原生层按 9 个固定账号槽位创建，只有原生状态为 `NotAvailable` 或 `RegionNotAvailable` 的槽位会被跳过。仅仅删除 Java 层 `Hashtable` 注册还不够：原生槽位仍然存在，初态是 `Initializing`，按钮照样生成。`hide_login_types.py` 会删除 Java 注册，并修改 `InitializeCredentials`，让原生层在初始化时收到 `NotAvailable`，从而不显示对应按钮。原生层的 Local 游客入口总是被追加，删不掉，必须由服务端拒绝（本私服已拒绝 `type=Local` 和 `auth/create`）。

下面的做法保留 Steam 网页登录一项，并把它改造成你服务器的登录入口，其余全部隐藏；原生层无条件追加的 Local 入口也一并改成你服务器的名称和图标。

```bash
# 1) 删除其它登录方式的注册，让原生层跳过它们，修改弹窗标题，并把 Local 入口文字改成自定义名称
java -jar baksmali.jar disassemble classes3.dex -o smali-out
python3 hide_login_types.py smali-out/com/tgc/sky/SystemAccounts_android.smali \
  --hide Google,GooglePlayGames,Facebook,Apple,Nintendo,Huawei,Sony,Twitch \
  --dialog-title "你的服务器名称" --local-login-text "登录 你的服务器（调试模式）" --apply
java -jar smali.jar assemble smali-out -o new-classes3.dex

# 2) 修改 Steam 入口文字（该条目在 15 种语言里各有一个值，放不下的会被跳过并报告）
python3 rename_login_entry.py --arsc resources.arsc --arsc-out new.arsc \
  --entry account_select_type_steam --text "你的服务器名称"

# 3) 替换登录入口图标：Steam 模板 UiAccountSteamBadge.ktx 是 64×64，Local 模板
#    UiAccountLocalBadge.ktx 是 256×257，两者同为 0x9279 sRGB；都从安装包取模板
python3 make_texture_ktx.py --template UiAccountSteamBadge.ktx \
  --png ../../assets/logo.png --etc2comp /path/to/EtcTool \
  --size 512x512 --out new-badge.ktx
python3 make_texture_ktx.py --template UiAccountLocalBadge.ktx \
  --png ../../assets/logo.png --etc2comp /path/to/EtcTool \
  --size 512x512 --out new-local-badge.ktx
```

Local 入口的文字不能走 `rename_login_entry.py`：`account_select_type_local` 的 zh-CN 槽位只有 31 字节，装不下「登录 梨のSky（调试模式）」（34 字节）。`hide_login_types.py --local-login-text` 会在 Java `LocalizationManager.LocalizeString` 开头加一个键判断，命中 `account_select_type_local` 时直接返回新文字，因此不需要重建 `resources.arsc` 的字符串池。

## 替换引擎 UILogo

引擎内 `UILogo` 位于 `assets/Data/Images/Bin/ETC2/UILogo.ktx`。它是 512×512、单 mip 的 KTX1，`glInternalFormat=0x9278`（`GL_COMPRESSED_RGBA8_ETC2_EAC`，非 sRGB），带 152 字节 Kram 元数据；**不要**套用登录图标的模板头（`UiAccountSteamBadge.ktx` 是 64×64、`0x9279` sRGB）。

```bash
unzip -o -j SkyCotL-run3.apk assets/Data/Images/Bin/ETC2/UILogo.ktx -d extract
python3 make_texture_ktx.py --template extract/UILogo.ktx \
  --png ../../assets/sky.png --etc2comp /path/to/EtcTool \
  --size 2048x2048 --out new-uilogo.ktx
```

`assets/sky.png` 是 512×281 RGBA（透明背景）。`make_texture_ktx.py` 保留模板的格式字段与 KV 元数据，重写 KTX 头的宽高和 `imageSize` 并替换压缩数据；不加 `--size` 时沿用模板尺寸（`UILogo.ktx` 为 512×512、262364 字节），加了则按目标尺寸编码（上限 4096×4096，客户端运行时宽高为 16 位字段，官方包最大纹理为 2048×2048）。源图保持宽高比缩放到目标尺寸并居中放在透明画布上（不拉伸），以 RGBA8 编码保留 alpha。工作流默认输出 512×512 登录图标（Steam 与 Local 各一份）和 2048×2048 UILogo。注意 `assets/sky.png` 原生只有 512×281，放大不会凭空增加细节，但能减少 ETC2 压缩块在放大显示时的模糊。

## 组装并签名

```bash
python3 build_private_client.py --apk SkyCotL-run3.apk --out private.apk \
  --host https://live.example.com --dex new-classes3.dex --arsc new.arsc \
  --badge-ktx new-badge.ktx --local-badge-ktx new-local-badge.ktx --logo-ktx new-uilogo.ktx
```

`--dex`、`--arsc`、`--badge-ktx`、`--local-badge-ktx`、`--logo-ktx`、`--bootloader-so` 都可以省略，省略的部分保持原样。`--bootloader-so` 可传入先用 `patch_bootloader.py --shop-url` 改过的 `libBootloader.so`，脚本仍会在其上应用 `--host` 的 4 处改址。脚本会按固定顺序处理：先改 dex 里的主机名并换入各个条目，最后改 `.so` 里的网址。`--host` 必须带 `https://` 且不带端口；只想换条目、不改地址时加 `--no-bootloader-patch`。

输出的 APK **没有签名**。请用自己的证书执行 `zipalign` 和 `apksigner` 后再安装。

`.github/workflows/patch-client.yml` 把上面的流程做成了 GitHub Actions 工作流，包括下载、改包、对齐、签名和发布。工作流会用 `patch_bootloader.py --so ... --shop-url https://best.92li.uk` 改掉内嵌商店链接，再通过 `--bootloader-so` 交给组装步骤。其中 `replace_badge`（默认开）用 `assets/logo.png` 生成并替换 `UiAccountSteamBadge.ktx` 与 `UiAccountLocalBadge.ktx`，`local_login_text`（默认「登录 梨のSky（调试模式）」）改 Local 入口文字，`replace_ui_logo`（默认开）用 `assets/sky.png` 生成并替换 `UILogo.ktx`，它们共用同一个 etc2comp 缓存与编译步骤。

## 常见问题

- **baksmali / smali 不要用 apktool 2.7 的子命令处理裸 dex**：旧版会直接报用法错误。请直接调用 `baksmali.jar` / `smali.jar`：
  `java -jar /usr/share/java/baksmali.jar disassemble classes3.dex -o smali-out`
- **EtcTool 的输出以模板文件头为准**：EtcTool 输出的 `.pvr` 实际是 KTX，但它写的 `internalFormat`/元数据可能与目标不一致。`make_texture_ktx.py` 只取像素数据，格式字段与 KV 元数据沿用模板，宽高和 `imageSize` 按模板或 `--size` 重写；模板必须是单个 mip、单面的 RGBA KTX：`glInternalFormat` 为 `0x9278`（`GL_COMPRESSED_RGBA8_ETC2_EAC`，非 sRGB，`glBaseInternalFormat` 为 `0x1908`/`GL_RGBA`）或 `0x9279`（`GL_COMPRESSED_SRGB8_ALPHA8_ETC2_EAC`，sRGB，`glBaseInternalFormat` 为 `0x8c42`/`GL_SRGB_ALPHA`），并按 `ceil(w/4)*ceil(h/4)*16` 校验字节数，大小不对就拒绝。旧版 `make_badge_ktx.py` 只接受 0x9279 且把常量名误写成 RGBA、`convert("RGB")` 会丢 alpha；现在统一走 RGBA，保留透明通道，且支持非方形模板/PNG（等比居中补透明边）。（注意 0x9279 的正确名称是 sRGB8 Alpha8，0x9278 才是 RGBA8。）
- **`resources.arsc` 的字符串池编码不统一**：全局字符串池和键池是 UTF-8，类型名池是 UTF-16。全局池没有 style span（`styleCount=0`，`<b>` 是普通文本），只有它里面的条目可以原地改写；`rename_login_entry.py` 用空格把字节长度补到原值，不改字符串池偏移。放不下新文字的槽位（比如日文只有 12 字节）会被跳过，不会强行截断。
- **改完请复验**：
  - `aapt2 dump resources private.apk | grep account_select_type_steam` 查看 Steam 改名结果
  - 重新 baksmali 重组后的 dex，数一数构造函数里的 `Hashtable;->put`，应该只剩保留的登录方式；同时确认 `InitializeCredentials` 在账号为空时会构造 `state = kSystemAccountClientState_NotAvailable` 的 `SystemAccountClientInfo` 并调用 `UpdateClientInfo`；确认 `LocalizationManager.LocalizeString` 开头有 `account_select_type_local` 的判断并返回 `local_login_text`
  - 解包确认 `assets/Data/Images/Bin/ETC2/UiAccountLocalBadge.ktx` 的宽高是 512×512、`imageSize=262144`、`glInternalFormat=0x9279`
  - 确认 `libBootloader.so` 里原有的 `https://www.thatskyshop.com/...` 已替换为 `https://best.92li.uk`，且 4 个官方网址也已是新主机名
  - 对原始 `.so` 再跑一次 `patch_bootloader.py --verify-so`，确认没有拿错样本
