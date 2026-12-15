# 已知坑

> **管什么**：第三方库、平台里已经查清楚的问题，以及还没解决的已知问题。
> **什么时候更新**：新查清一个坑就加一条，写上日期；坑不存在了（上游修了、代码删了）就删掉那条。
> **上次复核**：2026-12-09

碰到奇怪现象先在这里搜症状（报错原文、关键词），别再去翻依赖源码。每条的格式：**症状** → **原因** → **现在的处理**（在哪）→ 什么时候能去掉。环境和 shell 的小毛病在 [environment.md](environment.md#claude-环境里的怪癖)，安全方面的已知缺口在 [security.md](security.md#已知缺口2026-10-18)，这里只放跟代码有关的。

## 还没解决的

### SFTP 报 packet length limit exceeded（2026-10-18）

- **症状**：连上所有者的服务器那一秒，桌面端日志出现 `WARN russh_sftp::client Bad message: packet length limit exceeded`，文件面板可能用不了。本机 test-sshd 上不出现。
- **推测的原因（没确认）**：服务器的登录脚本（`~/.bashrc` 之类）在非交互会话里往标准输出打印了文字，混进 SFTP 数据流，russh-sftp 把开头几个字节当成包长，长度超限。russh 的 `into_stream` 只读标准输出不读标准错误，所以是标准输出上的文字。
- **复现**：`scripts/test-sshd.sh start --noisy`（SFTP 启动前先打印一行字），然后 `eval "$(scripts/test-sshd.sh env --noisy)" && cargo test -p ssh-core --test real_server sftp_roundtrip`（按名字子串匹配，全名 `sftp_roundtrip_in_tmpdir`）。
- **打算的处理**：在 `crates/ssh-core/src/sftp.rs` 打开 SFTP 时识别这种情况，给出中文提示“服务器登录时输出了文字，干扰了文件传输”，并告诉用户怎么改登录脚本。
- **执行命令那边已经处理**（2026-11-24）：快速删除、打包的脚本输出带标记，登录脚本打印的文字不影响结果判断（[file-ops.md](../specs/file-ops.md#安全)）。

### 全屏时收起侧栏，标签栏左边空一段（2026-10-18）

标签栏在侧栏收起时给红绿灯让出 78px（见下面“标题栏”一条），但全屏时红绿灯是藏起来的，这段空白没必要。要监听全屏状态再决定让不让。

## Rust 内核和 WASM

### 加密后端只能用 ring，不能用 aws-lc-rs（M0）

- **症状**：编 wasm32 时 aws-lc-rs 编不过；或者 russh 报 `requires enabling either the ring or aws-lc-rs feature`。
- **处理**：根目录 `Cargo.toml` 的 `[workspace.dependencies]` 里 russh 关掉默认特性、只开 `ring`，桌面端也用 ring，两边一致。远程桌面的 rustls（`crates/rdp-core`）和 tokio-rustls（桌面端）同样关掉默认特性、只开 `ring`：tokio-rustls 的默认特性会开 `aws_lc_rs`。
- **加新依赖时**（rustls、reqwest、各种加密库）先确认它不会把 aws-lc-rs 拉进来：`cargo tree -e normal,build --target all -i aws-lc-rs`，报“找不到这个包”或 `nothing to print` 才是对的。`scripts/check-guards.sh` 每次都查这张图。
- **Cargo.lock 里有 aws-lc-rs，实际并不编译（2026-12-09）**：IronRDP 依赖的 sspi（0.23、0.24 都是）默认特性是 `aws-lc-rs = ["rustls?/aws-lc-rs", …]`，这是“弱依赖特性”（`?`）：只在 rustls 本来就被启用时才打开它的 aws-lc-rs。我们没开 sspi 用到 rustls 的特性，所以 aws-lc-rs 不会编译；但 Cargo 生成 Cargo.lock 时不区分这种情况，照样把 aws-lc-rs、aws-lc-sys 写进去。所以别再 grep Cargo.lock 判断，要看 `cargo tree` 的实际编译图。测试专用的依赖（`-e dev`）不算在内：它们不进正式包，也不编 WASM。sspi 0.24 的这个默认特性还顺带开了 `rustls-native-certs`（读系统根证书），它会编译进来，但只在 sspi 自己联网（Kerberos）时用，我们不走那条路（2026-12-16）。

### ring 编 WASM 要用 llvm-ar（M0）

- **症状**：编 wasm32 时 ring 的 C 代码链接缺符号。
- **原因**：macOS 自带的 `ar` 不认 WASM 目标文件。
- **处理**：`.cargo/config.toml` 的 `AR_wasm32_unknown_unknown` 指向 `scripts/llvm-ar`，它调 rustup 的 llvm-tools（`rustup component add llvm-tools`）。这个包装脚本是 sh 写的，以后 Windows 开发机要另配。

### Apple clang 太旧编不了 wasm32（2026-12-09）

- **症状**：编网页端 WASM 包时 ring 报 `No available targets are compatible with triple "wasm32-unknown-unknown"`。
- **原因**：ring 有 C 代码，cc-rs 默认用 `clang` 编成 wasm32，较旧的 Apple clang 不带这个目标。2026-12-09 GitHub 的 `macos-26` 机器默认的 Xcode 26.6 就编不了；所有者 Mac 上的 Xcode 27.2（Apple clang 21）可以。
- **处理**：装 Homebrew 的 LLVM，设 `CC_wasm32_unknown_unknown` 指向它的 clang。`scripts/setup.sh` 会先查这一项；CI 里有一步自动改用机器上装好的 Homebrew LLVM（`.github/workflows/check.yml`「编 WASM 用的 C 编译器」）。

### 随机数：getrandom 每个大版本都要打开浏览器后端（M0）

wasm32 下 getrandom 不开浏览器后端就编不过。2026-12-09 的情况：ring 用 0.2，要开 `js` 特性（`crates/ssh-core/Cargo.toml` 里用 `getrandom_02` 这个别名引入）；vault 和 ssh-core 自己写了 0.3，开 `wasm_js` 特性；russh 0.66 用 0.4，它自己的 `Cargo.toml` 已经开了 `wasm_js`，不用我们管。新 crate 在 wasm32 下要用随机数，先查它拉进来的是哪个大版本（`cargo tree -p ssh-wasm --target wasm32-unknown-unknown -i getrandom@0.4`，大版本号换着查；`Cargo.lock` 里能看到有哪几个版本），再照抄对应的那行。

**rustls 编 WASM 还要再开两个开关（2026-12-09）**：`crates/rdp-core` 用 rustls（ring 后端），IronRDP 和 rustls 间接用到 getrandom 0.2、0.3、0.4 三代，三代都要开上面那种浏览器开关；另外 ring 要开 `wasm32_unknown_unknown_js`（否则 rustls 签名、生成密钥时取不到系统随机数），rustls-pki-types 要开 `web`（rustls 有几处直接取当前时间，不开在浏览器里编不过）。这两个包本来就在依赖树里，只是在 `[target.'cfg(target_arch = "wasm32")'.dependencies]` 里给它们加特性，写法见 `crates/rdp-core/Cargo.toml`。

### russh 的定时器在浏览器里 panic（M0，vendor 补丁）

- **原因**：russh 直接调 `tokio::time`，它依赖 `std::time::Instant`，wasm32 上没有实现。
- **处理**：`vendor/russh` 是打了补丁的 russh（2026-12-09 是 0.66.1），根 `Cargo.toml` 的 `[patch.crates-io]` 指过去。同一个补丁还修了 CHANNEL_CLOSE（客户端先关的通道收不到退出事件）。改动和升级步骤见 [vendor/README.md](../../vendor/README.md)。
- **注意**：升级 russh 必须重新打补丁；上游修好后删掉 vendor 和 `[patch.crates-io]`。

### 内核里起后台任务、计时，都要走内核自己的函数

`crates/ssh-core/src/lib.rs` 里有三个按平台区分的函数：`spawn`（原生转给 `tokio::spawn`，WASM 转给 `spawn_local`）、`now`（原生 `std::time::Instant`，WASM 用 web-time）、`sleep`（原生 tokio，WASM 用浏览器定时器）。直接写 `tokio::spawn`、`std::thread`、`std::time::Instant`、`tokio::time`，原生平台照样能编能跑，到浏览器里才编不过或 panic，只有 `scripts/check.sh web` 才发现得了。`scripts/check-guards.sh` 会拦这几种写法。

### 终端输出暂停时，整条 SSH 连接都会跟着慢（2026-10-18）

- **症状**：终端在刷大量输出（`yes`、`cat` 大文件）时，同一条连接上的文件面板、监控也变慢，等终端画完才恢复。
- **原因**：russh 收到数据就给服务器补窗口，不管程序读没读；程序不读时，它的会话循环卡在往通道缓冲里塞数据那一步，整条连接的所有通道一起停。所以回压（`crates/ssh-core/src/flow.rs`）是靠堵住整个会话循环、再由 TCP 把服务器挡住实现的，不是按通道流控。
- **影响多大**：Ctrl-C 之后还要画完已经在路上的数据，上限约 2MB 窗口 + russh 每个通道 100 条消息 + 我们的 256KB 水位线。实测本机 OpenSSH 上 `yes` 10 秒、界面按 10MB/s 画，Ctrl-C 后 0.24 秒停下；网页版真 xterm.js 0.36 秒；不限速时要等 100 多秒（测试 `crates/ssh-core/tests/shell.rs` 的 `real_openssh_yes_then_ctrl_c`，设 `EVERSHELL_NO_FLOW=1` 可以看不限速的样子）。
- **真要按通道流控**：得改 vendor 里的 russh，让它在程序读走数据之后才补窗口。

### OpenSSH 文档说心跳 3 次约 45 秒判死，实际是 60 秒（2026-10-18）

`ServerAliveInterval 15` + `ServerAliveCountMax 3`，ssh_config 手册写“约 45 秒”，但 OpenSSH 源码是第 4 次到点、计数超过 3 才断开，约 60 秒。russh 的 `keepalive_max` 意思一样。EverShell 默认用同样的数（连接的「高级」里能改心跳间隔，判死的次数固定 3 次），断线提示写“约 1 分钟”，文案按实际设置算出来，改参数不用改文案。

### russh 自带的 known_hosts 不能用（2026-10-18）

`russh::keys::known_hosts` 直接读写 `~/.ssh/known_hosts` 文件，wasm32 下整个模块都没编进去，也不认 `@revoked`、通配和 `!`。所以主机密钥校验自己写在 `crates/ssh-core/src/known_hosts.rs`，记录由界面存（桌面端保险箱、网页端浏览器），连接时整段传进来。哈希主机名的算法用 macOS 自带 `ssh-keygen -H` 生成的行做了单元测试。

### exec 的命令由登录 shell 解析，`'\''` 只对 sh 系安全（2026-11-24）

- **症状**：快速删除、打包在 fish、csh、tcsh 用户的服务器上出错，或者被特殊文件名注入命令。
- **原因**：SSH 的 exec 请求由服务器用用户的登录 shell（`$SHELL -c`）解析。fish 在单引号里认 `\'` 和 `\\`，文件名 `x\'; reboot; #` 能跳出 `'\''` 写法的引号；tcsh 单引号里的 `!` 做历史展开，csh 单引号里不能有换行，多行脚本直接报 Unmatched '。
- **处理**：exec 只发 `sh -s`，脚本从标准输入交给 sh（`crates/ssh-core/src/remote_cmd.rs`，规则在 [file-ops.md](../specs/file-ops.md#安全)）。监控的采样命令另有一套（双引号里不放 `$`、反引号、`\`、`"`、`!`，有测试管着），不带服务器上的名字，不受影响。

### russh 握手卡住时，丢掉 connect 的 future 停不了后台任务（2026-11-24）

`client::connect_stream` 收完版本信息就把会话放进后台任务，任务里拿着 TCP 连接；密钥交换卡住时心跳还没开始（只在认证后才发），任务会一直等。所以 `Connection::connect` 把流包了一层（`crates/ssh-core/src/net.rs` 的 `Abortable`），超时、出错、被取消时让读写失败，任务自己退出。测试在 `crates/ssh-core/tests/shell.rs` 的 `stalled_key_exchange_leaves_nothing_behind`。

### russh-sftp 的会话断了没有接口能问（2026-11-24）

`RawSftpSession` 的后台任务退出后，请求只会报 “session closed”，没有公开的 `is_closed`。`Sftp::open` 给 channel 流包了一层（`sftp.rs` 的 `Watched`），读到结束、出错或者流被丢掉时记下，`Connection::sftp` 据此重新打开。

### 远程桌面不用 ironrdp-tls：“接受任何证书”连握手签名都不验，还会写出会话密钥（2026-12-09）

- **原因**：远程桌面服务器大多是自签名证书，只能用“记住指纹”的办法（和 SSH 的 known_hosts 一样），不能按证书机构验。ironrdp-tls 0.3 提供的“接受任何证书”模式（`NoCertificateVerification`）不光跳过证书链，`verify_tls12_signature` / `verify_tls13_signature` 也直接回“通过”：拿着服务器公开证书的冒充者不用私钥也能握手成功，事后比对指纹也发现不了。它建的 rustls 配置还设了 `KeyLogFile`，环境变量 `SSLKEYLOGFILE` 有值时会把会话密钥写进那个文件。
- **处理**：`crates/rdp-core/src/tls.rs` 自己出 rustls 配置：证书链不验（由 rdp-core 在发出密码之前比对指纹），握手签名照常用 ring 验，不设 key_log。桌面端（`apps/desktop/src-tauri/src/rdp.rs`）用 tokio-rustls 接这份配置。`apps/desktop/src-tauri/tests/rdp.rs` 的冒充测试（出示记录过的证书、用另一把私钥签名）守着这一点，TLS 1.2 和 1.3 都测。
- **以后**：换 TLS 库、升级 rustls 时重跑那条测试；别为了省事改回 ironrdp-tls。

### rustls 0.23.48 把 ring 后端标成弃用（2026-12-09）

- **症状**：编译时警告 `use of deprecated function rustls::crypto::ring::default_provider: no support for post-quantum algorithms`。
- **原因**：rustls 0.23.48 起 ring 后端标了 `#[deprecated]`，理由是它没有抗量子的密钥交换（只有 aws-lc-rs 后端有）。功能照常，只是提示。
- **处理**：我们只能用 ring（见上面「加密后端只能用 ring」），`crates/rdp-core/src/tls.rs` 和 `apps/desktop/src-tauri/tests/rdp.rs` 在用到的地方加 `#[allow(deprecated)]`。
- **以后**：rustls 真删掉 ring 后端，或者 ring 不再维护时，要重新选加密后端（得能编 WASM）。到时也看一眼 SSH 那边：russh 同样用 ring。

### macOS 上 sspi 会把 tokio 和 async-dnssd 带进 rdp-core（2026-12-09）

`crates/rdp-core` 自己不调 tokio（运行时无关，由宿主驱动），但 `cargo tree -p rdp-core --target aarch64-apple-darwin -i tokio` 能看到 tokio：IronRDP 依赖的 sspi 在 macOS、iOS 上无条件依赖 async-dnssd（苹果的 DNS 服务发现，Kerberos 找域控用）和 tokio。WASM、Windows、Linux 上没有。对桌面端没影响（本来就用 tokio）；手机版开工时要留意 iOS 上多出来的这两个包。`scripts/check-guards.sh` 查的是 rdp-core 自己的代码，不受它影响。

### IronRDP 的 Config、Credentials 一打印就是明文密码（2026-12-09）

ironrdp-connector 0.12 的 `Config` 和 `Credentials` 都 `#[derive(Debug)]`，`{:?}` 打印出来带明文密码（智能卡的 PIN 也是）。`crates/rdp-core` 里只在建连接时用一下，不要拿它们去 `log::debug!("{config:?}")`、拼进报错，也别放进会被打印的结构体。我们自己的连接参数（rdp-core 的 `Options`、桌面端的 `RdpConnectOpts`）不实现 Debug。

### 浏览器的 WebSocket 不能跨线程（M0）

russh 要求字节流能跨线程（`Send`），浏览器的 WebSocket 不行。`crates/ssh-wasm` 中间放了一个内存管道，两头各一个任务搬数据。别想着把 WebSocket 直接塞给 russh。

## 桌面端（Tauri）

### 新开的窗口先白一下（2026-10-23）

- **症状**：深色模式下打开连接管理器、编辑器这类独立窗口，窗口先是白的，过一会儿才变成界面。
- **原因**：网页还没画出来时，WKWebView 自己铺一层白底。wry 只有在建窗口时设了 `background_color` 才关掉这层白底（私有属性 `drawsBackground`），露出窗口的底色。
- **处理**：`apps/desktop/src-tauri/src/windows.rs` 建窗口时把界面当前的底色（前端读 `--content` 传过来）设成 `background_color`。没用“先藏起来、画好再显示”：窗口藏着时 WebKit 可能暂停绘制和定时器，反而更慢。

### 拖进窗口的文件，网页里收不到（2026-10-26）

- **症状**：从访达把文件拖进桌面端窗口，网页里的 `drop` 事件不来。
- **原因**：Tauri 默认开着自己的拖放处理（窗口配置 `dragDropEnabled`）。wry 在 macOS 上接管了 WKWebView 的拖放，Tauri 的处理函数总是回“已处理”（tauri-runtime-wry 2.12 的 `with_drag_drop_handler`），网页这一层就收不到。导入连接窗口里的「或将文件拖到此处」按代码推断也是同样原因，没在改之前的桌面端上实际试过。
- **处理**：主窗口在 `tauri.conf.json` 和 `tauri.macos.conf.json` 里都写 `"dragDropEnabled": false`（平台配置里的 `windows` 是整个数组替换，不是逐项合并，两处都要写）；代码里建的窗口（`apps/desktop/src-tauri/src/windows.rs`）调 `disable_drag_drop_handler()`。关掉以后网页拿到的是文件内容（`File`），拿不到本机路径。
- **关掉以后要注意**：文件拖到没人接的地方（终端、状态栏），网页内核会把整个窗口换成那个文件，界面就没了。每个窗口启动时调 `guardStrayFileDrops()`（`packages/ui/src/core/upload-items.ts`）拦住；以后新加接拖放的地方，要在 `dragover` 和 `drop` 里自己 `preventDefault`。

### 网页里选的云盘文件读不出来，选了没反应（2026-10-25）

- **症状**：所有者在编辑连接里点私钥的「选择…」，选了 OneDrive 里的私钥，界面上什么都没变。私钥文件没有隐藏。
- **原因（按 WebKit 的已知问题推断，没在所有者的文件上确认）**：`<input type="file">` 选中的文件由 WKWebView 的网页进程去读。OneDrive、iCloud 里“仅在线”的文件本机只有占位，网页进程读不出内容（WebKit bug 191069、226090 是同一类问题），`file.text()` 失败。原来的代码没接住这个失败，所以看起来没反应。
- **现在的处理**：桌面端选私钥改走 Rust：`apps/desktop/src-tauri/src/local_file.rs` 自己弹系统的选文件框（NSOpenPanel），再由应用进程读文件，系统会先把文件下载下来；前端接口是 `SshBackend.pickPrivateKeyFile`。导入完整备份同样走 Rust（2026-12-10，`BackupPlatform.pickFile`，`apps/desktop/src-tauri/src/backup.rs` 的 `backup_pick_file`），读文件共用 `local_file.rs` 的 `read_text_file`。网页端照旧用网页的选文件框，读失败时提示先把文件下载到本机。
- **还没处理的**：上传文件（选文件框和拖进文件区都是）、导入别的软件的配置、终端背景图还走网页读文件，云盘里“仅在线”的文件一样会读不出来，要改时照这个办法。另外 `local_file::pick_one` 在 Mac 以外的系统上直接报「当前系统暂不支持选择私钥文件…」，导入备份也会用到这句，做 Windows 版时要按用途分开写。拖进文件区上传的读不出来时，文件区会提示「无法读取…，已跳过」，不会没反应。

### 网页里读剪贴板，系统先弹「粘贴」小按钮（2026-12-09）

- **症状**：网页调 `navigator.clipboard.readText()`，WKWebView 先在指针旁弹一个「粘贴」小按钮，单击后才读得到；不是用户操作引起的读取可能直接被拒绝。终端右键「粘贴」能接受（本来就是单击引起的），远程桌面每次回到画面都要读一次本机剪贴板，每次都弹就没法用。
- **处理**：远程桌面的剪贴板走 `SshBackend.clipboard`，桌面端由 `apps/desktop/src-tauri/src/clipboard.rs` 在主线程上直接读写 NSPasteboard；前端在 `packages/ui/src/components/rdp/local-clipboard.ts`，没有这项的平台（网页端）才用浏览器接口。终端的复制粘贴还走网页接口。
- **还要留意**：新版 macOS 的剪贴板隐私，应用不经用户操作读通用剪贴板时，系统可能弹窗询问（苹果文档：「询问」状态下每次读都问，用户可以在系统设置中改成始终允许；见 `NSPasteboard.accessBehavior`）。`clipboard.rs` 按剪贴板的变更计数（changeCount）只在内容变了时才真的去读，自己写进去的文字也记下，读回来不再问。截至 2026-12-09 还没在所有者的 Mac 上实际看过会不会弹、弹几次。

### 同步的 Tauri 命令没有 tokio 运行时，一 spawn 就整个应用闪退（2026-10-18）

- **症状**：连上服务器后应用直接消失。日志：`there is no reactor running, must be called from the context of a Tokio 1.x runtime`，接着 `fatal runtime error: failed to initiate panic`。
- **原因**：不带 `async` 的 `#[tauri::command]` 跑在主线程上，那里没有 tokio 运行时。当时 `ssh_monitor_start` 是同步命令，一路调到内核的 `spawn` 就崩了。
- **规矩**：命令只要会直接或间接用到 tokio（spawn、网络、计时），就写成 `async fn`。现在是同步的那些都不碰 tokio，改它们时留意；有哪些现查：`grep -A1 '#\[tauri::command\]' apps/desktop/src-tauri/src/*.rs | grep 'pub fn '`。会不会间接用到 tokio 没法用 grep 判断，靠测试：`apps/desktop/src-tauri/tests/session.rs` 连 test-sshd 跑的就是真实的命令路径。

### 开了 CSP 以后 xterm.js 的样式会被拦（2026-10-18）

- **症状**：终端没颜色、光标不见。
- **原因**：xterm.js 的 DOM 渲染器在运行时往页面里插 `<style>`，CSP 的 `style-src` 不放行 `'unsafe-inline'` 就全被拦。而 Tauri 打包时会自动往 `style-src` 加 nonce，浏览器看到 nonce 就忽略 `'unsafe-inline'`。
- **处理**：`apps/desktop/src-tauri/tauri.conf.json` 的 `style-src` 带 `'unsafe-inline'`，同时 `dangerousDisableAssetCspModification: ["style-src"]` 不让 Tauri 给它加 nonce。`script-src` 照常由 Tauri 加 nonce，禁远程脚本和 eval。
- **桌面端没有 WASM**，所以 `script-src` 没加 `'wasm-unsafe-eval'`；以后桌面端要加载 WASM 时要加上。
- **只在打包出来的应用里生效**：`tauri dev` 直接加载 vite 的页面，Tauri 不给它加 CSP。改 CSP 后的验法：`npm run build -w @evershell/web`，用带同样 CSP 头的静态服务器托管 `apps/web/dist`，打开 `?mock` 连一个假会话，看控制台有没有 CSP 报错、终端有没有颜色。

### invoke 的参数名和数据怎么传

- JS 传驼峰，Rust 收下划线，Tauri 自动转：`isDir` ↔ `is_dir`。写错了不报编译错，运行时报缺参数。
- 二进制数据（按键、上传、保存文件）作为请求体直接传，会话号、文件名等放请求头（`x-session`、`x-name`）；Rust 端收 `tauri::ipc::Request`。远端输出、监控数据、传输进度用 `Channel` 推回前端。
- 每次 invoke 是一个独立请求，到达顺序没保证。按键顺序靠两层队列：`apps/desktop/src/tauri-backend.ts` 的 `enqueue` 串成一条链，Rust 端每个会话一个写入队列。别为了“简化”拿掉。

### 重新编译后，钥匙串每次都弹框（2026-10-18）

- **原因**：没签名的程序每编一次，钥匙串就当成新程序，“始终允许”只管到下一次编译。
- **处理**：`scripts/macos-dev-run` 设成 cargo 的 runner（`.cargo/config.toml`），运行桌面端前先用本机的 Developer ID / Apple Development 证书签名（环境变量 `EVERSHELL_SIGN_IDENTITY` 可以指定）。`cargo test` 的测试程序也会经过它，但只有 `evershell-desktop` 会被签名。
- **它没有执行权限时**，所有 `cargo run` / `cargo test` 都报 `could not execute process … macos-dev-run … Permission denied (os error 13)`，`chmod +x scripts/macos-dev-run`。
- 换签名证书后钥匙串会再问一次，请所有者点“始终允许”。钥匙串里只有保险箱钥匙这一条（`apps/desktop/src-tauri/src/secrets.rs` 的 `vault-key`），所以只问一次。

### macOS 27 上 Tauri 窗口的标题栏不跟深色（2026-10-18）

- **症状**：系统是深色模式，窗口顶部却是一条白色标题栏。
- **已经查清，别再去翻 tao / wry 源码**：同一台机器上普通 AppKit 窗口的标题栏是深色的，Tauri 窗口就算在代码里强制设成深色也还是浅色。Clash Verge Rev（也是 Tauri）同样中招。是 Tauri 在 macOS 27 上的毛病。
- **处理**：不用系统标题栏。`apps/desktop/src-tauri/tauri.macos.conf.json` 里 `titleBarStyle: Overlay`、`hiddenTitle`、`trafficLightPosition`，界面一直画到顶；可拖动的空白处用 `packages/ui/src/core/platform.ts` 的 `dragRegion` 标记（只对元素本身生效：铺满在上面的内层容器也要标，不然按下去点到的是内层，拖不动。2026-10-23 编辑窗口的文件标签栏就漏了这层），`capabilities/default.json` 加了 `core:window:allow-start-dragging`；侧栏收起时标签栏给红绿灯让出 78px（`apps/desktop/src/main.tsx` 只在 Mac 上传这个值）。
- 调红绿灯位置只改 `trafficLightPosition`，改完用 `scripts/mac-preview.sh` 截图、`scripts/mac-window.sh shot --crop` 放大看对齐。

### 系统自动加的菜单项、关于面板是英文（2026-12-10）

- **症状**：菜单栏里我们自己的项是中文，macOS 自动往菜单里加的项（「编辑」里的开始听写、表情与符号，「窗口」里的平铺）、关于面板、系统的打开和保存面板、网页里的右键菜单却是英文。
- **原因**：应用包的 Info.plist 没声明本地化，系统按开发语言显示自带的文字（Tauri 默认写的是 `English`）。
- **处理**：`apps/desktop/src-tauri/Info.plist` 声明 `CFBundleDevelopmentRegion` 为 `zh_CN`、`CFBundleLocalizations` 为 `zh_CN` 和 `en`，Tauri 打包时把它并进应用的 Info.plist。交付后核对编好的应用：`plutil -p build/EverShell.app/Contents/Info.plist | grep -A3 Localizations`。

### 拖着小窗走：要 Rust 自己读指针挪窗口，不能靠网页事件（2026-12-10）

标签拖成小窗之前在所有者的 Mac（单屏 Retina）上做的实验，结论和做法见 [tab-windows.md](../specs/tab-windows.md#拖动)。

- **网页驱动不跟手**：让网页每收到一次指针移动就请 Rust 挪窗口（实验里叫方式 J），指针出了窗口以后移动事件最长隔 36～50 毫秒才来一次；现建小窗那一下还卡了 232 毫秒。
- **Rust 跟随跟手**（方式 R）：Rust 起线程每 8 毫秒读一次指针位置和鼠标键（`NSEvent` 的 `mouseLocation`、`pressedMouseButtons`，哪个线程都能读），交给主线程挪窗口，上一次还没挪完就只更新目标。挪窗口最长间隔 14～17 毫秒，Rust 比网页早 8～17 毫秒知道松手。标签拖出用它（`apps/desktop/src-tauri/src/tearoff.rs`，读指针在 `pointer.rs`）；现建窗口的 0.2 秒靠预先建好的备用小窗躲开（`session_windows.rs`）。
- **拖回用系统的窗口拖动**：小窗标题栏是系统拖动区域，Rust 每 16 毫秒轮询指针。拖动期间通知最长 16 毫秒送到网页，半透明最长 4 毫秒生效，松手后 0～4 毫秒内知道。
- **轮询从 `WindowEvent::Moved` 里起**（左键按着时）。实验日志里系统拖动开始后第一条 `Moved` 要 0.1～0.3 秒才来，所以蓝线会晚这么一点出现；实验时是网页在拖动区域按下就起轮询，正式代码没用这个入口。
- 副屏、不同缩放比例下的坐标换算实验时没试。

### 认指针下面是哪个窗口：`windowNumberAtPoint`（2026-12-16）

- 跨窗口拖文件、拖回时看主窗口的标签栏有没有被挡住，都要知道指针下面最上层是哪个窗口。`NSWindow` 的 `windowNumberAtPoint_belowWindowWithWindowNumber` 实测可靠：每次平均 0.1～0.3 毫秒，多数在 4 毫秒以内，偶有一次 10 毫秒；指针在我们的窗口范围里、上面盖着别的应用的窗口时，认出的都是「不是我们的」（43 次全对）。
- 只能在主线程上调。`below` 传被拖窗口的窗口号可以跳过它自己，看它下面是谁。拿到窗口号再和各窗口的 `windowNumber` 比对，只比看得见的。代码在 `apps/desktop/src-tauri/src/pointer.rs` 的 `mac::window_under`、`mac::top_below`。

### 菜单快捷键：网页先收到按键，preventDefault 之后菜单就收不到（2026-12-16）

- **实测**：菜单项配了快捷键时，网页的 `keydown` 不调 `preventDefault`，菜单和网页都会收到，网页先到（早 2～53 毫秒）；调了以后只有网页收到，菜单不触发。
- **规矩**：`packages/ui/src/core/app-menu.ts` 的 `MENU_KEY_ROUTING` 是 `'page'`。网页自己处理了的快捷键一定要 `preventDefault`，不然菜单再做一遍；网页不处理的照常由菜单做。新加的按键处理（比如拖动时的 Esc）照这条。以后系统的表现变了，改 `MENU_KEY_ROUTING` 和同一文件里的 `menuOwnsKey`。

### 网页左上角在屏幕上的位置，`inner_position` 量不出（2026-12-16）

- **症状**：实验窗口按 `inner_position` 加网页坐标算出的标签栏范围，整体比实际高了一个标题栏（这台 Mac 上 32 点）。
- **原因**：有系统标题栏的窗口上，网页视图本身从外框顶边开始，系统再把网页内容往下让出标题栏。`inner_position`、网页视图的 frame 都量不出这一段（实验日志里 `inner_position` 的纵坐标就等于外框顶边）。
- **处理**：网页在指针移动时量 `screenX - clientX`、`screenY - clientY` 报给 Rust（命令 `window_origin`，网页这头在 `apps/desktop/src/tauri-backend.ts`），Rust 存成相对窗口外框左上角的偏移，之后一律用 `outer_position` 加偏移，窗口挪了也对；没报过按 0（主窗口、小窗隐藏了系统标题栏，网页本来就从外框顶边开始）。代码在 `apps/desktop/src-tauri/src/pointer.rs`。

### 拉窗口边框改大小，也会报 `Moved`（2026-12-16）

- **症状**：拉小窗的上边或左边改大小，会被当成在拖小窗。从主窗口错开放的小窗，顶边正好压在主窗口标签栏的范围里，拉一下顶边就可能被并回主窗口。
- **原因**：tao（0.38）在 `windowDidResize` 里先发 `Resized`，紧接着发 `Moved`（拉上边、左边时左上角变了），只看 `Moved` 分不出是拖动还是改大小。跟随线程自己挪窗口时也会来 `Moved`，这时左键同样按着。
- **处理**：`apps/desktop/src-tauri/src/tearoff.rs` 收到 `Resized` 记一笔，紧跟的那条 `Moved` 不算；拖回轮询途中改了大小也不算；拖出时先记下「正在跟随」再挪窗口。这条是读 tao 源码查清的，真机上拉边框还要所有者试。

### 调试版和正式版共用所有者的真实数据

应用标识都是 `dev.evershell.desktop`（发布后不能再改，钥匙串和数据目录都挂在它下面），所以 `tauri dev`、调试版 .app、`build/EverShell.app` 读写的是同一份连接列表（WebView 的本地存储）、同一个保险箱（应用数据目录下的 `vault.json`）和同一批钥匙串条目（全部清单见 [data.md](data.md#本机存了什么)）。

同类项目（GitButler、Yaak）给开发构建单独一个应用标识来避免这个问题（调研附录 A 3.3）。要做的话会改应用配置，并且开发版要重新存一遍测试用的连接，做之前问所有者。

- 自己开的调试版只看不动：不连接、不保存、不删除连接。
- 云同步在调试版里不启动（`SyncPlatform.disabledReason`，[sync.md](../specs/sync.md#桌面端-rustappsdesktopsrc-taurisrcsyncrs)），不然调试版和正式版会用同一份同步状态各自同步、互相覆盖。
- 「AI 接入」在调试版里默认不监听（套接字在同一个数据目录下，会抢正式版的）；要测就设 `EVERSHELL_AI_SOCKET` 指到别的路径（`apps/desktop/src-tauri/src/ai_channel.rs`）。
- 保险箱的异常情况（钥匙对不上、文件损坏）用 `apps/desktop/src-tauri/src/secrets.rs` 里的单元测试测，它们用临时目录和假钥匙串。别在真实数据上试，打不开的保险箱会被改名备份、换成新的，所有者要重新输密码。

### `tauri dev` 会自动重编重启

它监视 `apps/desktop/src-tauri` 和内核 crate，任何会话改了这些文件，开着的应用就会重编、重启，所有者已连的会话全断。前端的 vite 固定占 1420 端口。所以一个文件夹同时只开一个，给所有者试用不要用 `tauri dev`，用 `scripts/mac-reopen.sh`。

### 自动化工具操作不了原生窗口

往 Tauri 窗口后台发按键会丢键，模拟拖动也带不动窗口；“控制电脑”的授权所有者不会点。原生窗口只截图，交互放到网页版 `?mock` 里测，或者请所有者试（[quality.md](quality.md#b-原生窗口只截图不操作)）。

## 网页端和中转

### Workers 收到的二进制消息是 Blob（M0）

新兼容日期下 WebSocket 默认 `binaryType` 是 blob，`new Uint8Array(blob)` 得到空数组，数据全丢。中转里显式设 `binaryType = 'arraybuffer'`。

### wrangler dev 原样透传客户端带的 CF-Connecting-IP（2026-11-23）

**症状**：本机 `wrangler dev --local` 测同步服务的限流时，请求带一个别的 `CF-Connecting-IP` 头，就算成另一个网络，绕过了按网络的限制。**原因**：本地模拟的运行时不带这个头时填 `127.0.0.1`，带了就不改；线上 Cloudflare 会不会覆盖客户端带的这个头，官方文档没有明说。**处理**：本机测试正好拿它模拟不同的网络；线上部署后实测一次（[sync-service.md](sync-service.md#限流)）。线上确认会覆盖后，这条改成“本机和线上不一样”。

### wrangler dev 每次断开打印 “Network connection lost”（M0）

确认过不是我们代码里的异常，是本地开发代理打的日志，不用管。部署到真实 Cloudflare 后再看一次。

## 界面

### 颜色要一起改的几处

- `packages/ui/src/styles/base.css` 里深色变量出现两次：`.ap-dark`（应用里手动选深色）和 `@media (prefers-color-scheme: dark)` 里的 `.ap-auto`（跟随系统）。改深色要两处一起改；浅色只有 `.ap-light, .ap-auto` 一处。
- **选中标签的文字颜色写死在 `packages/ui/src/App.tsx`**：`--tab-on-fg`、`--tab-on-dim` 直接写了 `--text`、`--muted` 的颜色值，`app.css` 用它们画选中标签。只改 base.css，选中标签上的字不会变。而且它们是**按终端底色的深浅**取值，不是按界面深浅，所以“只改深色”也会改到“浅色界面 + 深色终端预设”时选中标签上的字。
- **选中标签上「AI」徽标的颜色也写死在 `packages/ui/src/App.tsx`**（2026-11-27）：`--tab-on-ai`、`--tab-on-ai-fg` 直接写了 base.css 里 `--group-0`、`--group-0-fg` 浅色、深色两组的值，同样按终端底色的深浅取。改 `--group-0` 时这里一起改。
- **标签栏底色 `--strip`** 要和 `packages/ui/src/core/terminal-appearance.ts` 的 `STRIP_COLORS` 同步（base.css 开头的注释写了原因）。
- 终端本身的颜色不在 base.css，在 `terminal-appearance.ts`（预设、配色；浅色终端底色 `#EEF0F3` 和选中标签同色）。
- 改之前先全局搜一遍颜色值，看有没有别的地方也写死了：`grep -rniI --exclude-dir={node_modules,dist,target} "a3a3aa" packages apps`（换成你要改的值）。
- 验证深色时两组都要看，做法见 [quality.md](quality.md#a-网页版-mock界面改动的主力) 第 4、5 步。

### 左边状态栏的柱状图让主页面的内存一直涨（2026-12-01）

- **症状**：活动监视器里 EverShell 的网页进程（`com.apple.WebKit.WebContent`）放着不动也一直涨。所有者的正式版开着 1 个连接，42 分钟到约 490 MB，67 分钟到约 780 MB，其中九成是 `WebKit Malloc`。
- **原因**：两处，都出在左边状态栏约 100 根柱子上（网速图、延迟图，当时每 2 秒刷新一次）。
  1. 每根柱子各用一个 CSS 的 `transform` 过渡滑一格，新来的那根用关键帧动画。macOS 27.2.1 的 WebKit 里，这些过渡占的内存不还回来，强制回收垃圾也只少 2%。这是大头。
  2. 柱子的位置用 `transform: translateX(calc(var(--age) * …))` 加 `width: calc(… 100% …)`，每次刷新每根都换一次 `--age`，WebKit 为每根重算一遍样式和 `calc()`，也不还内存。去掉过渡之后剩下的慢涨就是它（去掉这两个 `calc()` 能少掉大半）。
  WebKit 内部为什么不释放没查。柱子高度的过渡、CPU 和内存横条的宽度过渡没有这个问题，进程表、别的文字也没有（分别藏掉试过）。
- **现在的处理**（`components/sidebar/MonitorSidebar.tsx`、`core/slide.ts`）：柱子摆好后不再动，位置和宽度是按像素算的普通数（每根 2 像素，紧挨着没有缝）；来新数据只挪装着整排柱子的 `.sidebar__strip`，用 `requestAnimationFrame` 改它的 `transform`（像素），时长和曲线跟原来一样。每次刷新只新增、删除各一根柱子，不给别的柱子改样式。`scripts/check-guards.sh` 拦着：`styles/sidebar.css` 里不许再用 `transform` 的过渡或动画。别处如果也是定时刷新、一次动很多元素，同样别用这两种写法。
- **怎么量**：写一个只有一个 WKWebView 的 Swift 小程序，用自定义协议加载网页版的正式构建加 `?mock`，自动连上假服务器后不操作，用 `footprint -p <进程号>` 看 `WebKit Malloc`（网页进程号是 WKWebView 的 `_webProcessIdentifier`）；窗口要关掉遮挡检测（`_setWindowOcclusionDetectionEnabled:`），不然动画会停。看数之前用 WKProcessPool 的 `_garbageCollectJavaScriptObjectsForTesting` 强制回收一次，不回收的话，还没回收的垃圾会让数字忽高忽低。用内置浏览器（Chromium）量不出这个问题。
- **量到的**（网页内存 `WebKit Malloc`，1 个连接，模拟数据把刷新加快 4 倍以便看清，相当于真实使用约 1 小时 35 分）：全程一直涨的旧版从 66 涨到 207 MB；藏掉柱状图稳在 40～54 MB；现在的写法稳在 47～59 MB。改之前（每次刷新 2 秒、不加快）8 分钟主页面总占用 717 MB，强制回收后 702 MB。
- **什么时候能去掉**：WebKit 修好以后，用上面的办法确认再说。

### 半透明的柱子滑动时相邻边缘显出描边、一闪一闪（2026-12-01）

- **症状**：左边状态栏的网速图、延迟图滑动时，柱子之间出现一道道边，停下来又是连成一片。
- **原因**：柱子是半透明的，整排在半个屏幕像素的位置上时，每根的边缘会被模糊处理，相邻两根的边缘叠在一起变深。给那一层加 `will-change: transform` 没用（同一台机器上截图比过，图一样）。
- **现在的处理**：滑动时每一帧的位置对齐屏幕的实际像素（`core/slide.ts` 的 `snapToPixel`，Retina 上是半个 CSS 像素）。一格只有 2 像素，所以滑动是每次走半个像素，走四步。
- 同类的半透明相邻元素移动时，都要先对齐屏幕像素。

### xterm 搜索：当前这处靠“选中”标，选中色会盖掉高亮（2026-10-23）

- 搜索插件 `@xterm/addon-search` 把找到的地方用装饰（decoration）标黄，`registerDecoration` 在 xterm 6 里算试验接口，终端要开 `allowProposedApi: true`，否则一搜就抛错。
- 当前这一处是插件把它“选中”来标的。EverShell 用的是 xterm 默认的 DOM 渲染，画选中的格子时直接用不透明的选中色，盖掉装饰的橙色，当前这处看起来就是普通的选中蓝。所以 `core/session-manager.ts` 在搜索框开着时把 `selectionBackground` / `selectionInactiveBackground` 换成橙色，关掉再换回来（`themeFor`）。
- 高亮色只认 `#RRGGBB`，文字颜色不变，深色终端要用暗一些的黄和橙，字才看得清。

### 编辑器里光标所在行的底色会盖住选中的字（2026-10-23）

- **症状**：编辑器里拖着选中一段字，光标所在的那一行看不出哪几个字被选中了，整行一个颜色。
- **原因**：CodeMirror 的选中色画在文字底下的一层，光标所在行的底色（`.cm-activeLine`）画在它上面。底色是实心的，就把选中色盖住了。
- **处理**：`packages/ui/src/styles/editor.css` 的 `--ed-line` 用半透明颜色。以后改编辑器配色时，盖在选中层上面的底色（当前行、查找结果这类）都要半透明。

### 系统的 title 悬停提示在 Mac 桌面端靠不住（2026-10-23）

- **症状**：所有者反馈连接管理器顶上的图标按钮，鼠标停上去没有说明，按钮上明明写了 `title`。
- **原因**：一是 Mac 桌面端的网页视图（WKWebView）里，`title` 提示是系统画的，要停一两秒才出，窗口不在最前面时不出；没有逐一核实是哪种情况。二是灰掉的按钮（`disabled`）在 WebKit 里收不到鼠标事件，`title` 提示也就不出（[WebKit bug 237097](https://bugs.webkit.org/show_bug.cgi?id=237097)，Chrome 和 Firefox 会派发）。
- **现在的处理**：界面自己画提示。`packages/ui/src/components/common/Tooltip.tsx` 的 `TooltipLayer` 挂在 `App.tsx` 根上，鼠标停在带 `data-tip` 的元素上半秒就在下方显示。`app.css` 给 `[data-tip]:disabled` 设了不接收鼠标，鼠标落到外层，提示层再按坐标找回灰掉的按钮。
- 还在用 `title` 的地方（命令栏、文件区等）还没换，所有者提出来再换。

### 中文输入法用回车上屏，会被当成回车（2026-12-08）

- **症状**：用中文输入法打英文字母，按回车本想让字母上屏，命令栏却把命令直接发了出去（所有者 2026-11-30 反馈）。
- **原因**：按回车就触发动作的地方只看了 `e.key === 'Enter'`。选字时按的回车是给输入法的。Chrome、Firefox 里这时 `isComposing` 是 true；但据 WebKit 的已知行为，Safari / WKWebView 先结束选字、再发这个回车，那时 `isComposing` 已经是 false，只有 `keyCode` 是 229（输入法处理过的按键）。Mac 版用的 WKWebView 具体怎么发没在真输入法上量过。
- **处理**：`packages/ui/src/core/platform.ts` 的 `isImeKey` 两样都看，组件里判断回车前先调它（React 事件传 `e.nativeEvent`）。`scripts/check-guards.sh` 会查组件里判断回车的行，同一行或前两行没有 `isImeKey` 就报错。
- **表单不用管**：回车提交表单是浏览器在 keypress 里做的，输入法处理过的按键不发 keypress，选字时不会提交。这一点也是按浏览器的实现推断，没在 Mac 上用真输入法试过。

### 里面会自动换行的一块，`flex-basis: auto` 时按“全排一行”算宽度（2026-12-08）

- **症状**：底栏「命令」页的快捷命令一多，右边的命令编辑器就被挤到最窄，分隔条怎么拖宽度都不变（所有者 2026-12-08 反馈；示例数据里命令少，看不出来）。
- **原因**：左边 `.cmds__main` 写的是 `flex: 1 1 auto`。`auto` 按内容算初始宽度，里面的命令按钮是自动换行的（`flex-wrap: wrap`），按内容算就是所有按钮排成一行的宽度，40 条命令就有一万多像素。两块一起按初始宽度的比例收缩，编辑器分到的宽度远小于设定值，一直被压在 `min-width`；拖分隔条只改了它的设定值，实际宽度不变。
- **处理**：占剩余空间的那一块写 `flex: 1 1 0`，另一块的宽度写在 `flex-basis` 上。别处做左右可拖动的布局、里面有自动换行的内容时同样这样写。验证时要放足够多的内容，见 `styles/commands.css` 的注释。

### 应用里的“外观”设置会盖过系统

界面深浅色存在本地存储的 `evershell.appearance-mode`（跟随系统 / 浅色 / 深色，存的是 JSON 字符串）。用浏览器的深浅色模拟验证时要保证它是“跟随系统”，否则模拟不起作用；验证时手动改过就改回去。怎么查、怎么改见 [quality.md](quality.md#a-网页版-mock界面改动的主力) 第 3 步。

## 测试

### 连真服务器的测试没配环境会“通过”

`crates/ssh-core/tests/real_server.rs` 和 `apps/desktop/src-tauri/tests/session.rs` 没有 `SSH_E2E_*` 环境变量时打印“跳过”然后算通过。先开 test-sshd，见 [quality.md](quality.md#c-rust-测试和本机测试服务器)。

### 网页端到端测试报“超时（10s）”（2026-10-18）

`scripts/check.sh web` 的端到端测试要先起 `services/relay-node`。它不在 npm workspaces 里，依赖没装时中转起不来（`target/check-logs/relay.log` 里是 `Cannot find package 'ws'`），10 秒后报超时。2026-10-23 起 `scripts/setup.sh` 会装它的依赖；之前建的 worktree 再跑一次 `scripts/setup.sh` 就好。

### 屏幕锁着时截不了原生窗口（2026-10-18）

`scripts/mac-window.sh shot` 报 `could not create image from window`，`screencapture` 截全屏是黑的：所有者的屏幕锁着或者在休眠。这时只能用 `scripts/mac-window.sh list` 确认进程和窗口在，样子等所有者回来再截，或者请他看。

### 开着代理软件时，测试里造不出“域名解析失败”（2026-11-24）

所有者的 Mac 上开着 fake-ip 模式的代理，`nonexistent.invalid` 这种不存在的域名也能解析出地址、连得上。测连接报错的测试别依赖域名解析失败；“拒绝连接”用本机没人监听的 1 号端口造（刚放掉的随机端口可能被并行的测试拿去）。

### 新版 OpenSSH 会拒绝“连上却不登录”的来源，连着跑检查时测试偶发失败（2026-11-27）

- **症状**：`scripts/check.sh desktop` 偶尔挂一条，每次挂的不一样，报「探指纹时应得到首次连接，实际……协商加密方式时连接被服务器重置（或关闭）」。单独跑那条又是好的；短时间里连着跑几遍检查时最容易出现。
- **原因**：OpenSSH 9.8 起有 `PerSourcePenalties`：同一个来源地址“连上了却没尝试登录就断开”，每次记一笔，攒够了这个地址的新连接直接被拒。`apps/desktop/src-tauri/tests/session.rs` 每条测试都先探一次指纹（连上、拿到主机密钥就断开），正好是这种连接。sshd 的日志里能看到 `drop connection … penalty: connections without attempting authentication`（`grep -c "drop connection" target/test-sshd/sshd_plain.log`）。
- **处理**：`scripts/test-sshd.sh` 生成的配置里加了 `PerSourcePenalties no`（老版本不认这个选项，脚本先试一下，不认就不加），顺手把 `MaxStartups` 调到 200。改了配置要 `scripts/test-sshd.sh stop` 再 `start` 才生效。
- **对产品的提醒**：所有者的服务器如果是新版 OpenSSH，EverShell 连上后在主机密钥确认框里点「取消」、或者短时间里反复连接又不登录，同样会被记一笔。真被拒时报的就是「服务器在发送 SSH 标识前关闭了连接」或「协商加密方式时连接被服务器重置」，等一会儿（默认按次累加，上限几分钟到几小时）再连。

### Mac 的伪终端偶尔把一个换行发成 `\r\r\n`（2026-12-16）

- **症状**：电脑忙的时候，连本机测试服务器、逐字节比较大量输出的测试偶发失败，数据一个不少，只是某处多了一个 `\r`。负载 30 左右时，`detach_attach_keeps_output_in_order` 50 遍失败了 13 遍。
- **原因**：在 macOS，和我们、和 SSH 都无关：读的一方慢，伪终端的输出缓冲区满了以后会补发一次回车。不经过 SSH，直接在伪终端里跑 `seq 1 60000` 并读慢一点，10 遍里 10 遍都有，每遍多 80 多个。终端显示不受影响。
- **处理**：逐字节比较大量终端输出的测试，比之前先把 `\r\r\n` 换回 `\r\n`。

### 远程桌面测试不能用 ironrdp-server（2026-12-09）

- **症状**：在 dev-dependencies 里加 `ironrdp-server`，`cargo` 报 `failed to select a version for picky`。
- **原因**：ironrdp-server 最新的 0.13.0 还依赖旧一批的 IronRDP（ironrdp-acceptor 0.10 → ironrdp-connector 0.10），它钉死 `picky = "=7.0.0-rc.25"`；我们用的 ironrdp-connector 0.12 钉死 `=7.0.0-rc.26`。预发布版本钉死后 Cargo 不会挑一个两边都满足的，解不出来。
- **处理**：`apps/desktop/src-tauri/tests/rdp.rs` 用同一批的 ironrdp-acceptor 0.12（服务端的协商、CredSSP、能力交换状态机）自己搭测试服务器，连上之后发位图、收键盘、发断开原因这几样自己写。顺带的好处：TLS 也是测试自己做的，能数出证书没通过时服务器在 TLS 之后收到的字节数（必须是 0，即没有发出任何 CredSSP 数据）。
- **以后**：2026-12-14 发的 ironrdp-server 0.14.0 已经和 connector 0.13 同一批，可以考虑换回去，测试服务器能少写一些；2026-12-16 升级时没换，自己搭的测试服务器照旧能用。

### IronRDP 0.12 和 russh 0.66 解不出来（2026-12-12）

- **症状**：主线把 russh 升到 0.66.1 后，合进带远程桌面的分支，`cargo` 报 `failed to select a version for pkcs1`。
- **原因**：russh 0.66 和它用的 ssh-key 0.7.0-rc.13 要 `pkcs1`、`rsa` 的正式版（0.8.0、0.10.0）；IronRDP 0.12 那一批（connector 0.12 → picky 7.0.0-rc.26、sspi 0.23）把它们钉在预发布版（`=0.8.0-rc.4`、`=0.10.0-rc.18`）。Cargo 把 0.8.0-rc.4 和 0.8.0 算作同一档，同一档只能留一个版本；改 vendor 里的 russh 也绕不过 ssh-key。
- **处理**：等 IronRDP 0.13 这一代（2026-12-14 发布，picky 7.0.0-rc.31、sspi 0.24 都用正式版）整批升级后再合。
- **以后**：升 russh 或 IronRDP 之前，先用 `cargo info <包>@<版本>` 看两边对 `rsa`、`pkcs1`、`picky` 的要求能不能同时满足。

### 本机测试服务器是 macOS

Linux 专属的东西（监控读 `/proc`）、密码登录、二次验证在 test-sshd 上测不了，要所有者用自己的服务器试。密码、键盘交互（二次验证）、多重认证的协议流程用 russh 自带的服务端在 `crates/ssh-core/tests/shell.rs` 里测（`GateServer`）。
