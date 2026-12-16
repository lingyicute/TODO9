# 让游戏连到我们服务器的改包工具

游戏默认连官方服务器。用这个工具改游戏包里的连接地址。工具只改已核对过的位置，改前会检查、
对不上就拒绝动手，不会改坏。

**改址分两处（缺一不可）**：

1. `classes3.dex` 里的 `live.radiance.thatgamecompany.com`（账号主机：REST、
   WebSocket、网页登录网址都由它拼出来）——`patch_dex_host.py`。
   主机名必须是 `live.<xxx>` 形式（DEX 字符串表要保持排序，真样本里它夹在
   `live` 与 `liveAppstore` 之间），且不超过 33 字节、不带端口（客户端固定 443）。
2. `libBootloader.so` 里 4 处写死的官方网址（skynet / support / StarWatch OTP
   创建与撤销）——`patch_bootloader.py`。字符串池是紧排的，没有空位，工具只在
   每个字符串自己的位置里改写；OTP 那条最紧，主机名最长 30 字节。

`build_private_client.py` 会自动做完这两处（见下），单独使用才需要分别跑：

```bash
python3 patch_dex_host.py --dex classes3.dex --out classes3.patched.dex --host live.92li.uk

# 只检查，不改：确认这个游戏包是不是预期的 0.35.6 版本
python3 patch_bootloader.py --verify-so libBootloader.so

# 改一个单独抽出来的程序文件（测试用）
python3 patch_bootloader.py --so libBootloader.so --so-out patched.so \
  --host https://live.92li.uk

# 改整包（推荐）：复制一份、原地替换，大小和其它内容不变
python3 patch_bootloader.py --apk SkyCotL-run3.apk --apk-out patched.apk \
  --host https://live.92li.uk --audit patched.audit.json
```

改完的整包**还需要重新签名**（单独用 `patch_bootloader.py --apk` 只改 .so，不含 dex 那一处）才能安装（工具故意不代签，避免用错证书）：
用自己的签名证书对 `patched.apk` 签名（apksigner）后再安装到手机。

注意：

- 地址太长放不进游戏预留的位置时，工具会拒绝并说明——换短域名。
- 正式使用要用带正规证书的域名（游戏只认正规证书）。

以上工具已在真样本 `SkyCotL-run3.apk`（0.35.6，sha256 3db811f8…ca47f）上实跑通过：
`patch_bootloader.py --verify-so`、`patch_dex_host.py`、`build_private_client.py` 均正常。

## 附：隐藏不用的登录方式按钮

按钮由原生层建，但安卓层
没注册的方式不会建按钮。用随附工具删注册（以藏掉七个网页登录方式为例）：

```bash
java -jar baksmali.jar disassemble classes3.dex -o smali-out
python3 hide_login_types.py smali-out/com/tgc/sky/SystemAccounts_android.smali \
  --hide Facebook,Apple,Nintendo,Huawei,Sony,Steam,Twitch --apply
java -jar smali.jar assemble smali-out -o classes3.dex
# 把新的 classes3.dex 换进整包（保持其它条目不变），然后再做上面的改址+签名
```

baksmali/smali 在 Ubuntu 的 `apktool` 包里（`/usr/share/java/`）。
顺序提醒：先换 dex，再跑改址，最后签名。效果需真机确认。

## 私服客户端一条命令组装（当前定版做法）

把 Steam 网页登录方式留下，改造之。
删掉所有 Google/GooglePlayGames 与其余网页方式：

```bash
# 1) 删注册 + 改弹窗标题（baksmali 出的 smali 目录里操作）
python3 hide_login_types.py smali-out/com/tgc/sky/SystemAccounts_android.smali \
  --hide Google,GooglePlayGames,Facebook,Apple,Nintendo,Huawei,Sony,Twitch \
  --dialog-title 梨のSky账号登录 --apply
java -jar smali.jar assemble smali-out -o new-classes3.dex

# 2) 改列表文字（resources.arsc 里该行 15 个语言值，槽位不够的会报告跳过）
python3 rename_login_entry.py --arsc resources.arsc --arsc-out new.arsc \
  --entry account_select_type_steam --text 梨のSky账号登录

# 3) 换行图标（需要先编译 etc2comp 的 EtcTool，见 make_badge_ktx.py 头注释）
python3 make_badge_ktx.py --template UiAccountSteamBadge.ktx \
  --png lingyicute.png --etc2comp /path/to/EtcTool --out new-badge.ktx

# 4) 组装整包（换条目 + 改连接地址），最后自己签名
python3 build_private_client.py --apk SkyCotL-run3.apk --out private.apk \
  --host https://live.92li.uk --dex new-classes3.dex --arsc new.arsc \
  --badge-ktx new-badge.ktx
```

## 经验备忘（踩过的坑）

- **baksmali/smali 别用 apktool 2.7 的解包子命令对付裸 dex**：旧版对裸
  `.dex` 文件会直接报用法错误。直接用 Ubuntu `apktool` 包附带的
  `/usr/share/java/baksmali.jar`、`smali.jar`（2.5.2 版实测能完整
  反编/重组本样本的 classes3.dex）：
  `java -jar /usr/share/java/baksmali.jar disassemble classes3.dex -o smali-out`。
- **EtcTool 的输出要以模板头为准**：etc2comp 的 EtcTool 输出文件虽然
  叫 `.pvr`，内容其实是 KTX；但它写出的 `internalFormat` 字段可能与
  实际方块数据不一致（RGBA8 数据配 RGB8 标记）。我们的
  `make_badge_ktx.py` 只取它的像素数据，文件头（含格式标记、元数据）
  全部沿用原文件，并按 64×64 ETC2 的期望字节数校验——大小对不上会拒绝。
- **`resources.arsc` 的池编码不统一**：全局字符串池与键池是 UTF-8，
  类型名池是 UTF-16，工具要两种都会读；只有全局池的条目可原地改写
  （空格垫尾保持长度与样式跨度有效）。太短的槽位（如日文只有
  12 字节）塞不下新名字，会被报告为跳过，不强行截断。
- **组装后三件套复验**：`aapt2 dump resources private.apk | grep account_select_type_steam`
  看改名结果；重组 dex 再 baksmali 一遍数构造函数里的 `Hashtable;->put`
  应只剩保留项；`patch_bootloader.py --verify-so` 对原文件跑一遍确认没拿错样本。
