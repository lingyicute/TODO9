# 客户端改包工具

游戏默认连接官方服务器。这些脚本修改你自己的 Sky **0.35.6**（build 433304）安装包，让它连到你的服务器，并整理登录入口。

脚本只修改已核对过的位置；修改前先检查，对不上就拒绝执行，不会把包改坏。工具不包含任何游戏文件，也不会替你签名。

已在 `SkyCotL-run3.apk`（0.35.6，sha256 `3db811f8…ca47f`）上完整跑通。

## 依赖

- Python 3
- 需要改登录入口时：baksmali / smali（Ubuntu 的 `apktool` 包自带 `/usr/share/java/baksmali.jar` 和 `smali.jar`，2.5.2 版实测可用）
- 需要替换登录图标时：[etc2comp](https://github.com/google/etc2comp) 的 `EtcTool`
- 最后用 `apksigner` 签名

## 工具一览

| 脚本 | 作用 |
| --- | --- |
| `patch_dex_host.py` | 修改 `classes3.dex` 里的账号主机名 |
| `patch_bootloader.py` | 修改 `libBootloader.so` 里写死的 4 个官方网址；`--verify-so` 可只做检查 |
| `hide_login_types.py` | 删除不需要的登录方式，并可修改登录弹窗标题 |
| `rename_login_entry.py` | 修改 `resources.arsc` 里的登录入口文字 |
| `make_badge_ktx.py` | 生成登录入口的图标 |
| `build_private_client.py` | 一次完成换条目和改地址，输出未签名的 APK |

## 改连接地址

客户端的地址分两处，**缺一不可**：

1. **账号主机**：`classes3.dex` 里的 `live.radiance.thatgamecompany.com`。REST、WebSocket 和网页登录地址都由它拼出。主机名必须是 `live.<域名>` 的形式，不超过 33 字节，不带端口（客户端固定使用 443）。
2. **4 个写死的网址**：`libBootloader.so` 里的 skynet、support，以及 StarWatch OTP 创建与撤销。字符串池排得很紧，工具只在每个字符串自己的位置里改写；OTP 那条最紧，主机名最长 30 字节。

地址太长放不下时，工具会拒绝并说明原因，请换一个短一点的域名。域名必须配有公共 CA 签发的证书。

```bash
# 只检查，不改动：确认这个安装包是预期的 0.35.6 版本
python3 patch_bootloader.py --verify-so libBootloader.so

# 改账号主机（dex）
python3 patch_dex_host.py --dex classes3.dex --out classes3.patched.dex --host live.example.com

# 改整包里的 libBootloader.so：复制一份原地替换，大小和其它内容不变
python3 patch_bootloader.py --apk SkyCotL-run3.apk --apk-out patched.apk \
  --host https://live.example.com --audit patched.audit.json
```

`patch_bootloader.py` 只改 `.so`，不改 dex。如果希望一步完成，请用下面的 `build_private_client.py`。

## 定制登录入口

只想改地址的话可以跳过这一节。

游戏里的登录按钮由原生层创建，但 Java 层没有注册的登录方式不会生成按钮。下面的做法保留 Steam 网页登录一项，并把它改造成你服务器的登录入口，其余全部隐藏。

```bash
# 1) 删除其它登录方式的注册，并修改弹窗标题
java -jar baksmali.jar disassemble classes3.dex -o smali-out
python3 hide_login_types.py smali-out/com/tgc/sky/SystemAccounts_android.smali \
  --hide Google,GooglePlayGames,Facebook,Apple,Nintendo,Huawei,Sony,Twitch \
  --dialog-title "你的服务器名称" --apply
java -jar smali.jar assemble smali-out -o new-classes3.dex

# 2) 修改列表里的登录入口文字（该条目在 15 种语言里各有一个值，放不下的会被跳过并报告）
python3 rename_login_entry.py --arsc resources.arsc --arsc-out new.arsc \
  --entry account_select_type_steam --text "你的服务器名称"

# 3) 替换登录入口图标（模板 UiAccountSteamBadge.ktx 取自安装包；EtcTool 的编译方法见 make_badge_ktx.py 开头）
python3 make_badge_ktx.py --template UiAccountSteamBadge.ktx \
  --png your-icon.png --etc2comp /path/to/EtcTool --out new-badge.ktx
```

## 组装并签名

```bash
python3 build_private_client.py --apk SkyCotL-run3.apk --out private.apk \
  --host https://live.example.com --dex new-classes3.dex --arsc new.arsc \
  --badge-ktx new-badge.ktx
```

`--dex`、`--arsc`、`--badge-ktx` 都可以省略，省略的部分保持原样。脚本会按固定顺序处理：先改 dex 里的主机名并换入各个条目，最后改 `.so` 里的网址。`--host` 必须带 `https://` 且不带端口；只想换条目、不改地址时加 `--no-bootloader-patch`。

输出的 APK **没有签名**。请用自己的证书执行 `zipalign` 和 `apksigner` 后再安装。

`.github/workflows/patch-client.yml` 把上面的流程做成了 GitHub Actions 工作流，包括下载、改包、对齐、签名和发布。

## 常见问题

- **baksmali / smali 不要用 apktool 2.7 的子命令处理裸 dex**：旧版会直接报用法错误。请直接调用 `baksmali.jar` / `smali.jar`：
  `java -jar /usr/share/java/baksmali.jar disassemble classes3.dex -o smali-out`
- **EtcTool 的输出以模板文件头为准**：EtcTool 输出的 `.pvr` 实际是 KTX，但它写的 `internalFormat` 可能与方块数据不一致。`make_badge_ktx.py` 只取像素数据，文件头沿用模板，并按 64×64 ETC2 的预期字节数校验，大小不对就拒绝。
- **`resources.arsc` 的字符串池编码不统一**：全局字符串池和键池是 UTF-8，类型名池是 UTF-16。只有全局池的条目可以原地改写（用空格补足长度，保持样式范围有效）。放不下新文字的槽位（比如日文只有 12 字节）会被跳过，不会强行截断。
- **改完请复验**：
  - `aapt2 dump resources private.apk | grep account_select_type_steam` 查看改名结果
  - 重新 baksmali 重组后的 dex，数一数构造函数里的 `Hashtable;->put`，应该只剩保留的登录方式
  - 对原始 `.so` 再跑一次 `patch_bootloader.py --verify-so`，确认没有拿错样本
