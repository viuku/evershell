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

### 远程桌面不报支持图形通道，Windows 就一小块一小块地刷（2026-12-17）

- **症状**：连真机（Windows 11，2574 × 1544）时画面从上往下一格一格出来，没有动画。延迟几十毫秒、带宽约 5 MB/s，网络不算差。
- **原因**：`support_dyn_vc_gfx_protocol: false`，而且 `bitmap: None`（也就没报 RemoteFX）。Windows 把我们当成老客户端，退回一小块一小块的无损位图，流量大，也没有“一帧”的概念，收到多少画多少。
- **怎么看出来的**：Windows 的事件日志 `Microsoft-Windows-RemoteDesktopServices-RdpCoreTS/Operational`，连接后的 163 号事件写着“客户端支持 RDP 7.1 或更低版本的协议”。
- **处理**：报上这一项，并在动态通道里注册 `ironrdp-egfx` 的 `GraphicsPipelineClient`（两样缺一不可：只报不注册会黑屏）。解码、合成由 ironrdp-session 做。走图形通道时有两点和位图不同：换桌面大小不停用会话，只是整幅图变了大小，要自己比对后报给界面；`GraphicsUpdate` 一帧只给一个外接矩形，改用 `take_damage_regions()` 拿准确的块。
- **速度**（2026-12-17 在所有者的 Mac 上量，数据是合成的，画面约 2574 × 1544）：RemoteFX 渐进编码整屏解码加合成约 50 毫秒，800 × 600 的窗口约 6 毫秒；H.264 整屏解码约 1.5 毫秒，转成 RGBA 约 6 毫秒。把整屏 RGBA 送进网页并画出来，每秒能到 150 帧以上，界面这头不是瓶颈。
- **H.264 的范围标记**：MS-RDPEGFX 规定全范围，但码流里不一定写。VideoToolbox 的输出格式要跟着码流声明的选（`420f` / `420v`），选错了系统会自己换算一遍，黑白都偏。`h264.rs` 的测试守着这一点。

### 远程桌面刚连上就被抢回本机屏幕（2026-12-18）

在一台装着 UU 远程的 Windows 11 上，远程桌面连上不到半秒就断开，报「该会话已在其他连接中登录」。Windows 的事件日志（TerminalServices-LocalSessionManager）里，同一个会话先接到远程桌面，0.2～0.3 秒后又「重新连接成功」，来源写「本地」：有程序把会话切回了本机屏幕。当时 UU 远程正连着；断开它以后再连两次，都一直连着没被抢走。碰到这个提示先查有没有别的远程控制软件连着，不是密码错，也不是 EverShell 断的。

### 一口气输入超过 50 个字符，前面的字会被后面的盖掉（2026-12-18）

Windows 的键盘缓冲区放得下 100 个按键事件，一个字符是按下、松开两个。「以键盘方式输入」原来把整段文字一次发出去，第 51 个字符起就从头覆盖：真机上 82 个字符的命令，第 7～32 个变成了第 57～82 个，两次结果一样。现在每批 10 个字符、停 50 毫秒（`rdp_core::input::type_batches` 和桌面端的 `type_paced`）。假服务器照单全收，测不出这个问题。

### 直接加在元素上的类名会被重新渲染冲掉（2026-12-18）

高性能模式要让视频占位往上的每一层都透明，类名是用 `classList.add` 加的。祖先里有一层的 `className` 跟着全屏状态变，React 重新渲染时整个覆盖，透明的类名没了，底色盖住下面的原生画面：进全屏后一片白，退出也不恢复。现在用 MutationObserver 盯着这些祖先，被冲掉就补回去（`components/stream/stream-layout.ts` 的 `seeThrough`）。网页版 `?mock` 里切一下全屏就能看出来。

### 经远程桌面在 Windows 上跑的脚本：先自己在真 Windows 上跑，再请所有者试（2026-12-18）

2026-12-18 旧做法的安装脚本，所有者陪着试了五轮，每轮只暴露一个问题，其中三个不需要远程桌面就能发现。以后改经远程桌面跑的脚本（现在是高性能组件的启动器 `apps/desktop/src-tauri/src/stream/host/host-setup.ps1`）和它的调度代码，先做这几件，都经 SSH、不用人点：

- 语法：把脚本传到 Windows，用 `[Management.Automation.Language.Parser]::ParseInput` 解析，看错误数。
- 流程：把脚本和它要的文件放进一个本地目录、把脚本里的虚拟盘路径指过去，以管理员 SSH 会话运行，跑一遍每种动作，最后核对服务、目录、防火墙规则、注册表有没有残留（SSH 会话里请求提升会直接以管理员令牌运行，不出确认框）。

只有「运行」窗口、「用户账户控制」、提升后能不能读虚拟盘这几样必须有人在远程桌面里配合。

- **PowerShell 里函数名别用单个字母。** `r`、`h` 是自带的别名（`Invoke-History`、`Get-History`），别名比函数优先。旧做法的引导程序里叫 `R`、`H` 的两个函数实际没被调用，提升后的那一半一启动就退出。
- **经 SSH 给 PowerShell 传数据，要从 `$input` 取，不能自己读 `[Console]::In`**（2026-12-18 真机）。PowerShell 带着命令启动、标准输入又被接管时，宿主自己有一个线程在读标准输入；内容比它晚到一点，自己读的那一方就永远等不到，脚本一行都不输出。马上传大约十次卡一两次，晚 2 秒传必卡（网络慢时就是这样），系统自带的 ssh 客户端也一样，`-InputFormat None` 不管用。改成 `$l=@($input)`（要等标准输入关掉才给齐，所以写完必须发 EOF）后，各种延迟 73 次全成。卡住的进程不会自己退出，试验后要清掉。
- **Windows 的 sshd 在连接断开后不结束子进程**（2026-12-18 真机），脚本往标准输出写也不报错，所以「断开 SSH」取消不了任何事。要能取消，得在同一条连接上另跑一条命令去通知它（例如置位一个只有管理员能打开的信号）。
- **从 SSH 里查不到显示器当前的分辨率**（2026-12-18）：`Win32_VideoController` 在 SSH 的会话里一直报原来的值。

### 虚拟盘：Windows 开着文件时别作废它的文件号，重新公布要换设备号（2026-12-18）

2026-12-18 真机上经远程桌面跑安装脚本时碰到的两件事，假服务器都测不出来：

- 脚本刚往进度文件里写了第一行，EverShell 就换文件（撤掉其中一个文件）并把所有打开着的文件号作废了。Windows 接着拿那个文件号来问，得到「无效」之后就再没有任何请求，脚本卡死，界面等 60 秒后报「没有回应」。现在已经公布着时换文件是就地更新，文件号不动（`MemDrive::set_files`）。真机上已验证。
- **撤掉设备以后别在同一次连接里再公布。** 用同一个设备号，Windows 不回复；换一个新号，Windows 回「成功」，但 `\\tsclient\EverShell` 仍然指着撤掉的那个，访问它的 PowerShell 卡在系统调用里，连 `Stop-Process` 都结束不了，要等远程桌面断开才退出。所以公布过就留到连接断开，一件事做完只清空内容（`DriveChannel::park`），下一件事就地放文件。
- Windows 11 默认用「终端」开命令行窗口，`-WindowStyle Minimized` 对它无效，画面中间会开一个大黑窗口。「运行」里的命令前面加 `conhost`，用老的控制台窗口（`stream/host/installer.rs` 的 `RUN_COMMAND`）。【待实测】

排查办法：启动 EverShell 时设 `RUST_LOG=info,rdp_core=debug,ironrdp_rdpdr=debug`，日志里有通道上收到的每条请求（不含我们发出去的内容）。

### 远程桌面的虚拟盘：设备重定向通道（RDPDR）的几处规矩（2026-12-18）

经远程桌面安装高性能组件要在远程桌面会话里把启动器和安装包交给 Windows，用的是 `crates/rdp-core/src/drive.rs` 的内存虚拟盘（`\\tsclient\EverShell`）。查协议和 ironrdp-rdpdr 0.9.1 源码时碰到的：

- **必须同时报静态声音通道 RDPSND**，不然 Windows 在 RDPDR 上一句话都不说（MS-RDPEFS 附录 A 的 <1>）。没开声音时挂一个 `NoopRdpsndBackend`，声音去向仍报“不放”。
- **会话中途公布可以**：客户端“在新的文件系统出现时随时可以”发 Client Device List Announce（MS-RDPEFS 3.2.5.2.1，只能带之前没公布过的设备，规则在 3.2.5.1.9）；撤掉发 Client Drive Device List Remove（3.2.5.2.2），只能在收到服务器对该设备的回复之后发。ironrdp-rdpdr 的 `add_dynamic_drive`、`remove_drive` 已按这个时序处理（登录前先记着，登录后再公布；回复没到就等回复再撤）。但“支持驱动器”这项能力**只能在连接时报**，中途补不上，所以通道要一开始就挂着（`with_drives(None)`：报能力、不带设备）。
- **IronRDP 的静态通道一报错，整个会话就以协议错误结束**（ironrdp-session 把通道的错误原样往上抛）。虚拟盘的通道包了一层，错误吞掉、那条消息不回复，远程桌面照常。
- **静态通道默认不限消息大小**：ironrdp-svc 按服务器声明的总长度一片片攒，不设上限。包的那层用 `max_message_size` 设了 4 MB，超了在拼包前拒绝（这时会话会断，所以取得宽松）。
- **写请求的偏移全是 1 表示追加**（MS-RDPEFS 2.2.1.4.4，客户端报的版本是 13 时）。
- **目录变化通知不回复**：和 FreeRDP 一样，让 Windows 一直挂着，盘撤掉时作废。
- **盘名**：Windows 11、Server 2022 起把公布里的盘名按 8 位字符读，ironrdp-rdpdr 已经按 UTF-8 写；我们的盘名是纯 ASCII，不受影响。
- **还没在真 Windows 上验证的**【待实测】：通道挂着但不公布设备时，资源管理器的“此电脑”里是否完全看不出来；组策略或远程桌面设置里关掉“驱动器重定向”时，是公布被拒绝（预期报 `DriveEvent::Rejected`）还是连通道都不开（预期没有任何回音，界面要设超时）；Windows 在 `\\tsclient\EverShell` 上实际发哪些请求（我们没实现的信息类型回“不支持”，PowerShell 读脚本、写进度会不会因此失败）。
- **换盘上的文件不清进度**（2026-12-18）：取消、超时时要撤掉安装包、放取消标记，都是再发一次 `DriveShare`。第一次公布才清空进度文件，已经公布着的只换文件、进度留着。每次新的一件事开始先 `DrivePark`（清空文件和进度，设备留着）再 `DriveShare`（`stream/host/drive.rs` 的 `RdpDrive::begin`）；已经接受过的设备再放文件时马上再报一次「已接受」。上一次超时后还在跑的启动器可能接着往进度文件里写，靠每行的编号筛掉。

### 「运行」窗口出没出现，看画面左下角（2026-12-18）

按 Win+R 不一定打开「运行」窗口（锁屏、全屏程序挡着时），这时键入的命令会进当时在最前面的程序。`RdpManager::type_run_command` 按下前后各取一次左下角的摘要（`rdp_core::probe`：每 2 × 2 像素一格取平均色），变了 8% 以上、再隔 0.3 秒看没再变，才输入；按下前左下角就在变（视频、动画）时报错、不按。区域在 100% 缩放时是 520 × 320，按缩放比例放大。阈值来自 2026-12-18 一台 Windows 11 上的两次实测（打开时变 18%～37%，没打开几乎不变），换了主题、缩放比例、壁纸后是否还准【待实测】。

### Windows PowerShell 5.1 写脚本的几个坑（2026-12-18）

经远程桌面在 Windows 上跑的脚本（现在是 `apps/desktop/src-tauri/src/stream/host/host-setup.ps1`）要在没装新版 PowerShell 的 Windows 上跑，2026-12-18 写旧做法的安装脚本时碰到的：

- **脚本块不是闭包**：记下来、出错时再执行的撤销步骤，执行时看不到当初函数里的变量。要用的值经参数传进去（`Push-Undo { … $args[0] … } $值`）。`.GetNewClosure()` 能捕获变量，但闭包里看不到脚本自己定义的函数。
- **`ConvertTo-Json` 默认只序列化两层**，再深的变成类型名字符串，要 `-Depth 20`。它也不转义中文；写回给 EverShell 的进度最好只有 ASCII（现在的启动器只写编号、十六进制、数字和自己起的种类名），不用管编码。
- **`Add-Type` 会把编译出的 DLL 写进用户的临时目录再加载**，提升权限后加载它有被换掉的风险；调系统函数改用 Reflection.Emit 在内存里声明。
- **用 `-File` 从 `\\tsclient` 运行的脚本要带 UTF-8 BOM**，不然按系统代码页读，中文注释会乱，严重时吞掉换行（`installer.rs` 的 `launcher` 加了 BOM）。
- **`Start-Process -Verb RunAs` 被拒绝**时抛的是包着 `Win32Exception` 的异常，错误码 1223；文字随系统语言变，只认错误码。

### IronRDP 的 Config、Credentials 一打印就是明文密码（2026-12-09）

ironrdp-connector 0.12 的 `Config` 和 `Credentials` 都 `#[derive(Debug)]`，`{:?}` 打印出来带明文密码（智能卡的 PIN 也是）。`crates/rdp-core` 里只在建连接时用一下，不要拿它们去 `log::debug!("{config:?}")`、拼进报错，也别放进会被打印的结构体。我们自己的连接参数（rdp-core 的 `Options`、桌面端的 `RdpConnectOpts`）不实现 Debug。

### 登记：sspi 的 NTLM 服务端和 Windows 令牌的几处规矩（2026-12-18）

高性能模式的登记（`crates/hp-enroll`）碰到的：

- **sspi 的 NTLM 服务端，第二步 `accept_security_context` 返回 `CompleteNeeded` 时还没核对密码**，核对在之后的 `complete_auth_token` 里。只看第二步的返回值就当验证通过，等于谁都放行。要按名字查账户表时，第二步不给凭据，`query_context_names` 读出对方报的用户名，`custom_set_auth_identities` 交出候选密码，再 `complete_auth_token`（照 sspi 自己的 CredSSP 服务端）。`src/test_auth.rs` 是这样写的，有错密码的测试守着。
- **sspi 的 NTLM 客户端要求了签名和加密（`INTEGRITY | CONFIDENTIALITY`）才协商 KEY_EXCH**，会话密钥才是新取的随机数；不要求时会话密钥由应答推出。`client.rs` 要求了，有测试核对 AUTHENTICATE 里的标志。
- **网络登录的本地管理员，令牌里的管理员组是「仅用于拒绝」**（「用户账户控制」的远程限制，`LocalAccountTokenFilterPolicy` 默认 0）。用 `CheckTokenMembership` 会判成不是成员；要自己读 `TokenGroups`，「已启用」或「仅用于拒绝」都算（`src/policy.rs`）。【待真机验证】
- **Windows 开着来宾账户时，不存在的用户名可能被当成来宾登录成功**（NTLM 的来宾回退）。所以验证通过后还要查令牌：来宾账户（RID 501）、来宾组、域来宾组一律拒绝。【待真机验证】

### 浏览器的 WebSocket 不能跨线程（M0）

russh 要求字节流能跨线程（`Send`），浏览器的 WebSocket 不行。`crates/ssh-wasm` 中间放了一个内存管道，两头各一个任务搬数据。别想着把 WebSocket 直接塞给 russh。

## 桌面端（Tauri）

### 新开的窗口先白一下（2026-10-23）

- **症状**：深色模式下打开连接管理器、编辑器这类独立窗口，窗口先是白的，过一会儿才变成界面。
- **原因**：网页还没画出来时，WKWebView 自己铺一层白底。wry 只有在建窗口时设了 `background_color` 才关掉这层白底（私有属性 `drawsBackground`），露出窗口的底色。
- **处理**：`apps/desktop/src-tauri/src/windows.rs` 建窗口时把界面当前的底色（前端读 `--content` 传过来）设成 `background_color`。没用“先藏起来、画好再显示”：窗口藏着时 WebKit 可能暂停绘制和定时器，反而更慢。

### 容器上拦掉鼠标按下，里面的下拉框和滑块就不能用了（2026-12-18）

远程桌面工具栏为了「按按钮时不抢画面的焦点」，在整条工具栏上对 `mousedown` 调了 `preventDefault`。菜单是工具栏的子组件，事件会冒上来（经传送门渲染的也一样），结果菜单里的原生下拉框展不开、滑块拖不动。用脚本改值（`form_input`、直接设 value）测不出来，要用真实的鼠标点。现在拦之前先看目标是不是 `select`、`input`、`textarea`。

### 网页这一层设成透明以后改不回去（2026-12-18，高性能模式）

- **现象**：高性能模式把视频画在 WKWebView 下面，要把网页这一层设成透明（Tauri 的 `Webview::set_background_color`）。想在断开后还原，发现没有办法。
- **原因**：wry 0.58 在 Mac 上设底色时总是先把 WKWebView 的私有属性 `drawsBackground` 设成 false，再设 `underPageBackgroundColor`；传 `None` 也只是把后者设成白色，`drawsBackground` 不会改回 true。
- **处理**：不还原。界面的 `.app` 自己铺满 `--content` 的底色，网页透明与否平时看不出来；只在显示视频时给视频占位往上的祖先加 `stream-see-through`。另外 `StreamView::attach` 每次都给窗口挂一个销毁监听（Tauri 没有移除接口），所以每个窗口的视图只挂一次、反复开关高性能模式时复用（`apps/desktop/src-tauri/src/stream/manager.rs`）。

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

### 本机复制的文字没有同步到远程：只在「画面得到焦点」时读剪贴板不可靠（2026-12-20）

- **症状**：远程桌面里 Windows 复制的能在 Mac 上粘贴，Mac 上复制的在 Windows 里粘贴不出来。所有者在高性能模式下实测：在 Mac 上复制、单击远程画面、在 Windows 里粘贴，运行记录里那段时间一次读本机剪贴板的都没有。
- **查到哪一步**：界面当时只在画面元素得到焦点时读本机剪贴板。画面本来就有焦点时，再单击它不会再来一次焦点事件；窗口从后台回到前台时 WebKit 会给有焦点的元素补发焦点事件（查过 WebKit 源码 `FocusController.cpp` 的 `dispatchEventsOnWindowAndFocusedElement`），所以照理应当读得到。实际为什么没来，没能查实（原生窗口没法自己操作复现）。
- **处理**：不再只靠这一个时机。`packages/ui/src/core/rdp/clipboard-watch.ts`：挂上、得到焦点、窗口回到前台、在画面上按下鼠标或按键时都去看，窗口在前台期间每秒再看一次。桌面端「看」很便宜，Rust 比对变更计数，没变不读内容。
- **排查办法**：桌面端的运行记录（`~/Library/Logs/EverShell.log`，用 `scripts/mac-reopen.sh` 打开的才有）里每一环都有一条不含内容的记录：「本机剪贴板变了（某时机发现）」「本机复制的文字已交给……发往远程」「收到远程复制的文字，交给界面」「远程复制的文字已写进本机剪贴板」。读到了却没有「发往远程」，是界面判定不用送（和远程刚传来的一样，或是连接时的基准，见 `clipboard-sync.ts`）。Windows 组件写进剪贴板失败只记在 debug 级别，正式安装的服务看不到。
- **教训**：只在模拟界面里验证过的输入、焦点类逻辑，在真窗口里可能根本没触发；这类功能交付前请所有者实际试一次，并且先留好能看出「触发了没有」的记录。

### 高性能模式公告了剪贴板图片后，键鼠最多被扣住 1 秒（2026-12-20）

- **现象（推断，未实测）**：在 Mac 上复制图片后回到远程画面，最初不到 1 秒的键盘鼠标可能稍晚生效。
- **原因**：airhand-link 的主控端在本机公告了剪贴板文件或图片、被控端还没回「放好了」时，把之后的**所有**输入最多扣住 1 秒（`vendor/airhand/airhand-link/src/controller/mod.rs` 的 `HOLD_INPUT`、`input`），免得粘贴键赶在公告前面。主控端用 `Frontend::Browser` 时从不公告，2026-12-20 改成 `Frontend::Desktop` 同步图片以后才有。另外库每 300 毫秒才取一次要公告的图片（`CLIPBOARD_POLL`），按键那一刻才发现剪贴板变了的话，这次按键会先于公告发出。
- **处理**：没改 vendor，接受这个行为；记在 [stream-clipboard.md](../specs/stream-clipboard.md#第-1-步施工结果2026-12-20)。真机上明显影响操作时，再考虑只在画面得到焦点、窗口回到前台时交图片。

### airhand 的剪贴板文件公告撤不掉，要自己包一层（2026-12-23）

- **现象（读代码得出，撤销后的行为有测试）**：airhand-link 的 `Files::withdraw`（发文字、`Command::ClipboardCleared` 时调）听起来是撤回公告，其实只是不再等对方放好。最近两个公告（`KEEP_OFFERS`，图片也算）在整个连接期间都能来取。
- **处理**：`ClipboardSync::poll` 返回 `Clip::Files` 的那条路由库自己建 `LocalFs`，插不进手；改用 `ControllerService::offer_files` 交一个能撤销的 `Provider`（`crates/airhand-ctl/src/clip_files.rs`）。这条路不查库的同步开关，要自己查。
- **还要留意**：剪贴板里的 `public.file-url` 可能是引用形式（`file:///.file/id=…`，据了解访达给的就是这种，没在真的剪贴板上核对过），直接当路径用时文件名会变成 `id=…`，要先用 `NSURL.filePathURL` 换。库报的 `SessionEvent::FileError` 里的文件名可能是对方请求里写的，按不可信文字处理。

### 剪贴板的缓存只按变更计数认，换一种读法时会拿到旧结论（2026-12-23）

- **现象（写测试时查到）**：`clipboard_read` 认不认文件要看对方能不能，同一次复制会先后按两种读法读，变更计数不变。原来认成文件时顺手把这个计数记成「没有图片」，之后不认文件、或者文件都用不了时，图片就读不出来。
- **处理**：一种读法只写自己的缓存；认成文件时只清掉更早的图片（`forget_older_image`）。以后给读取加条件时，先看它会不会让同一个计数有两种结果。
- **测试剪贴板不用碰通用剪贴板**：`NSPasteboard::pasteboardWithUniqueName()` 新建一个只有自己知道名字的，读写都和真的一样，用完 `releaseGlobally`（objc2 的绑定里没有，用 `msg_send!`）。

### 关掉主窗口就退出时，窗口销毁那里开始的收尾可能来不及做完（2026-12-23）

- **原因（读代码得出）**：窗口销毁的处理另起任务断开高性能会话，会话先从表里拿掉；`RunEvent::Exit` 紧接着来，表里已经没有它，进程直接退出，锁屏的话还没说出去。
- **处理**：`StreamManager::shutdown` 最后等一下 `stopping` 锁，最多 1 秒。另外，`RunEvent::Exit` 里要等异步的结果时另起线程 `block_on`（`block_aside`）：在 tokio 的线程里直接 `block_on` 会崩溃。

### 远程桌面工具栏滑出后不收回：指针离开的事件没来（2026-12-20）

- **症状**：工具栏有时一直留在画面上方不收回（所有者报，「有概率」）。
- **原因**：收回靠工具栏的 `pointerleave` 计时。在工具栏里展开系统的下拉列表（「画面」菜单里的分辨率）、或者工具栏在指针底下发生变化之后，指针已经在别处，页面却收不到离开事件，计时一直不开始。在模拟界面里人为只发进入、不发离开，能稳定复现。
- **处理**：滑出期间在整个页面上盯着指针，只要它在工具栏和横条之外动了或按下了，就开始收回的计时（`ToolbarReveal.away`，`RdpToolbar.tsx`）。以后做「悬停显示、离开收回」的东西，不要只靠离开事件。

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

### 原生图层的画面上屏忽快忽慢：等上屏的帧排着队消不掉（2026-12-18）

- **症状**：高性能模式的试验里，CAMetalLayer 解完就画，解完到上屏 25～50 毫秒，每次运行不一样；换 display link 按屏幕刷新取最新一帧也要 28 毫秒；换 macOS 14 的 CAMetalDisplayLink 更慢，45 毫秒，`preferredFrameLatency` 设 1 还是 2 都一样（系统给的目标时刻排在 5 帧以后）。
- **原因**：帧率和屏幕刷新率相同时，交给系统、排着等上屏的帧一旦多出一两帧，就一直多着（来一帧走一帧），每多一帧慢一个刷新周期，多几帧看刚开始时的相位。窗口模式下「交给系统 → 上屏」本身约 20 毫秒（120 Hz 下 2.4 个周期，单独喂稀疏的帧量的），这一段省不掉。
- **处理**：`apps/desktop/src-tauri/src/stream/view.rs` 解完就画，但「交出去、还没收到上屏通知」的帧最多 2～3 帧（上屏耗时 ÷ 刷新周期取整），多来的新帧顶掉还没画的旧帧。帧率高于屏幕时改成不等垂直同步（`displaySyncEnabled = NO`），合成器只取最新的。实测数字见那个文件开头和 [high-performance-v2.md](../specs/high-performance-v2.md#显示解码和-120-帧上屏2026-12-18-实测)。窗口被挡住、最小化时系统可能迟迟不通知上屏，超过 250 毫秒的不再算在途，免得一直不画。
- **量的时候**：屏幕锁着时系统照样调上屏回调，但 `presentedTime` 全是 0（等于一帧都没显示），数据作废；截窗口（`screencapture -l`）锁着也能截到，只能看位置，不能证明上了屏。

### 原生视图摆在网页的哪儿：网页左上角不一定是 `contentLayoutRect` 的上边（2026-12-18）

- **症状**：hfr-lab 试验（有系统标题栏的窗口）直接按网页视图的坐标摆原生视图，整体偏了 32 点；改用 `contentLayoutRect` 的上边当网页原点才对。但 EverShell 的主窗口和小窗隐藏了系统标题栏（透明标题栏），网页从外框顶边开始，照搬 `contentLayoutRect` 反而会偏一个标题栏的高度。
- **处理**：`stream/view.rs` 的 `page_offset`：界面报过网页左上角（`pointer::Origins`，见上面「网页左上角在屏幕上的位置」）就用它；没报过时，标题栏透明的窗口按外框顶边，不透明的按 `contentLayoutRect` 的上边。网页透明用 Tauri 公开的 `Webview::set_background_color`（只改网页那层，窗口底色不动），不需要打开 `macOSPrivateApi`。

### airhand 主控端的几件事（2026-12-18）

高性能模式第一步（`crates/airhand-ctl`，对着所有者 Windows 上的 airhand v0.5.1 试用版）碰到的：

- **静止画面时第一帧要等好几秒**：屏幕不动时，连上以后 2.7～6.9 秒才来第一帧（几次不一样）；一连上就要关键帧也没用，因为被控端只在采到过画面之后才会重编（它的 `pipeline.rs` 里「重新编码上一帧」要求已经有上一帧）。画面一动（包括晃一下鼠标）0.2～0.4 秒就来。界面不能把这几秒当成连接失败；第三步自己的被控端在会话开始时补一帧。
  - 2026-12-18 第二步再测：隔了十几分钟没连过、第一次连时约 1 秒（两次）；上一次断开后一分钟内再连时 5～19 秒，固定分辨率（短边上限 1080）时有两次 15 秒内没来（猜测和被控端的采集在会话之间没有重新开始有关，没查实）；中间被控端会报好几次「编码器建好了」却没有画面。上面说的「晃一下鼠标就来」只在请对方把指针画进画面时成立：指针不画进画面时，连上 1.5 秒后把对方的指针挪 1 个单位再挪回来，第一帧照样要等 9～19 秒（三次）。应用里等第一帧放宽到 30 秒（`stream/airhand.rs` 的 `FIRST_FRAME_WAIT`）。
  - 同日又试了「连接时请对方把指针画进画面、连上后反复挪 1 个单位」，断开后马上再连 6 次的第一帧和不挪时一样（6～21 秒对 6～25 秒）。对方每秒的统计显示这段时间帧率、码率都是 0，8～10 秒后才建编码器，紧接着第一帧就到：卡在被控端开始采集之前，不是「画面没变所以不编」，Mac 这边没法催。这个办法已撤掉。
- **airhand 的日志里有控制码和电脑名**：它连上被控端时在 info 级别记「session established」，带着控制码、对方电脑名和安全码，warn 里有中转断开的原因。它用 `tracing`，经 `log` 进我们的日志。应用的默认日志级别把 `airhand_link`、`airhand_proto` 压到只记 error（`lib.rs` 的 `LOG_FILTER`），自己的日志只写问题的种类（`airhand.rs` 的 `problem_kind`），不写它的原文（原文里可能有中转地址）。
- **从 SSH 读不到那台电脑桌面上的剪贴板**：Windows 的 SSH 会话不在用户的桌面会话里，`Get-Clipboard` 读到的是空的。验证剪贴板同步只能在带界面的应用里，或者在那台电脑前看。
- **只动鼠标，帧率很低是正常的**：指针单独传、本机画，指针动画面不变，被控端不编新帧，只晃鼠标时 5～11 帧/秒。量帧率要请对方把指针画进画面（`Options::draw_cursor`，试验程序的 `--draw-cursor`），平时不要开。
- **包头长度不是 24**：真机上除关键帧以外的每一帧都带「参考帧」扩展，头长 30 字节。负载必须从第 3 个字节写的长度处开始（`airhand-ctl/src/packet.rs`），写死 24 会把 6 个字节当成码流。
- **v0.5.1 的 `331311d` 是标签对象，不是提交**：GitHub 按标签打包下载的目录名用的是标签对象的编号，`git rev-parse 'v0.5.1^{commit}'` 才是提交（`204c906`）。核对文件要用提交号（[vendor/README.md](../../vendor/README.md#airhand-的协议库高性能模式2026-12-18)）。
- **`connect` 返回之前包就开始来了**：airhand 先起会话任务再返回 `SessionInfo`，第一批画面可能比 `connect` 返回还早。接收的队列要在调用 `connect` 之前建好，不能等拿到会话编号再建。
- **airhand-link 的 `curve25519-dalek` 4.1.3 有一条 RustSec 公告**（RUSTSEC-2026-0620，AVX-512 后端算错）：只在 nightly 编译器加 AVX-512 处理器上才会用到那个后端，我们用稳定版编译、Mac 是 Apple 芯片，实际不受影响；但它要求 `^4`，升不到修好的 5.x。 所有者 2026-12-19 同意登记为暂时忽略（`deny.toml`，到期日 2027-03-19，到期重新看能否升级）。Windows 被控端也用稳定版编译器编，同样不受影响；以后换编译方式（比如 CI）时要保证不是 nightly。

- **第一帧慢，可能是被控电脑的屏幕在休眠**（2026-12-18 的猜测，2026-12-19 查实不是，见下面一条）：实测断开后再连，对方要 8～10 秒才报「编码器建好」，第一帧随后才到，最长等过 25 秒。那台电脑设的是 5 分钟不动就关屏幕，而这些测试都是在没人碰那台电脑的时候跑的；所有者自己用它的官方程序时没有碰到。猜测是连上后要先把显示器叫醒，桌面复制才开始出画面。第三步做自己的被控端时用它的日志查实，并在等待时显示「正在唤醒远程计算机的屏幕…」之类的说明，而不是一片黑。
  - **2026-12-19 查实，不是屏幕休眠**（[规格](../specs/high-performance-v2.md#唤醒屏幕和第一帧2026-12-19)）：airhand 的采集线程在 `AcquireNextFrame` 里等新画面，等的整段时间都占着 D3D 设备的锁，硬件编码器和它共用这个设备，画面静止时一直拿不到锁，建一个编码器要 5～9 秒。我们的被控端打了补丁（`vendor/airhand-host.patch`），静止桌面上第一帧 0.1～0.6 秒。那几次测试时屏幕其实一直亮着：那台电脑上 Edge 拿着「不关屏幕」的电源请求。见下面「Windows 被控端的几件事」。

### airhand 中转当内嵌中继的几件事（2026-12-18）

第三步第 ① 块（`crates/hp-relay`，airhand 的中转服务器打补丁当库用，见 [vendor/README.md](../../vendor/README.md#airhand-的中转服务器内嵌中继2026-12-18)）碰到的：

- **同一个控制码，换一份「也是我签的」密钥来登记，中继会另给一个控制码**：上游 `issue_secret` 每次用新的随机数，签出的密钥都不一样。被控端在线、或者掉线后 10 分钟的保留期里，中继只认它当时那一份；拿另一份来时不报错，而是悄悄分配一个新的控制码，主控端按固定控制码就找不到它了。所以内嵌中继的凭据用固定随机数签（`issue_secret_with_nonce`），并且只放行这一份。
- **「断开所有控制端」「更换控制码」在内嵌中继上不能用**：前者让中继换密钥，后者作废控制码，固定凭据就对不上了。hp-relay 的过滤一律拒绝这两种信令并断开被控端，被控端那边要踢人改用撤销配对。
- **猜控制码的限速会把自己锁住**：被控端重启的那几秒，主控端不带重连凭证的每次重试都算「猜错」（还要晚 400 毫秒回答），10 分钟 20 次就被锁 10 分钟。控制码是公开的常量，内嵌中继把这一项关了（400 毫秒的延迟还在）。
- **紧挨着重连会撞上「会话数已满」**：主控端断开后，中继要等控制通道结束才归还槽位（本机测约 20 毫秒）。连续断开再连时前几个还没收尾，上游默认每台被控端 4 个会偶尔满。内嵌中继给 8 个。
- **warn 日志里可能有登记密钥**：被控端发了中继不认的消息时，中继在 warn 级别把整条消息原样写出（`invalid message from host: …`），重复的注册就带着控制码和密钥。info 级别还有控制码、对方报的电脑名、来源地址。宿主进程把 `airhand_server`、`airhand_link`、`airhand_proto` 设成 `error`（`hp_relay::QUIET_LOG_TARGETS`）。
- **上游的测试不开 `sqlite` 有 6 个失败**：那 6 个要数据库，补丁后数据库在 `sqlite` 特性里，默认关着。跑上游测试用 `--features standalone`（做法见 vendor/README.md）。
- **测试环境连不通本机的局域网地址**：2026-12-18 在 Claude 的沙箱里，本机发往自己局域网地址的 UDP 包收不到（Python 直接收发也一样），所以「外面来的登记被拒」那一段集成测试会跳过并打一行说明。所有者的 Mac 上直接跑应当能走到。
- **被控端从回环地址连中继，中继看到的被控端地址是 127.0.0.1**：这个地址会作为直连候选交给主控端，没用但无害；被控端自己枚举的网卡地址照常交换。直连在真机上建不建得起来还没测。

### 登记接上中继的几件事（2026-12-18，`crates/hp-host`）

把登记（hp-enroll）挂到内嵌中继的同一个端口、接成整条链路时碰到的：

- **第一次连接不校验证书，但一定要校验 TLS 1.3 的握手签名**：登记把「主控端看到的对端证书指纹」当通道绑定。证书是公开的，如果只记指纹、不核对对方是否持有这张证书的私钥，中间人把被控端的真证书原样出示就能让两边的绑定一样，绑定就白做了。`airhand-ctl/src/enroll.rs` 的 `RecordingVerifier` 任何证书都接受，但照常调 `rustls::crypto::verify_tls13_signature`。
- **被撤销的会话，主控端看到的结束原因不一定是「被踢」**：被控端发了 Bye 就收尾，Bye 有时赶不上流先被关掉。本机测 6 次有 2 次收到的是「连接出错（sending stopped by peer）、可以重连」，其余是「被踢、不重连」。界面因此可能自动重连一次，那一次会被端到端握手拒绝（`PairingRequired`）。接界面时：已经登记过的连接收到 `PairingRequired`，要说成「该计算机已撤销对本机的授权，请重新登记」，不要提配对码。
- **中继只在「带重连凭证去连、对方不在线」（`HostOffline`）之后才发上线通知**：不带重连凭证时对方不在线报的是 `CodeNotFound`，中继不记谁在等，也就不会通知。`Controller::connect_when_online` 等通知的同时每秒重试一次兜底。
- **登记服务回完最后一条消息要先 `finish` 再等对方关连接**（最多 5 秒）：直接关连接的话，按 QUIC 的语义还没送出去的数据会被丢掉，主控端收不到结果。主控端读完就关，被控端那边很快就收尾。
- **默认端口 33895 在 Linux 的默认临时端口段（32768～60999）里**：Windows 的动态端口段是 49152～65535，不受影响；以后被控端要跑在 Linux 上时要么换端口、要么接受偶尔被系统临时占用。

### Windows 被控端的几件事（2026-12-19，`apps/host`）

第三步第 ③ 块在所有者的 Windows 上编译、实测时碰到的：

- **画面静止时第一帧要等 5～19 秒：桌面复制等新画面时占着 D3D 设备的锁**（2026-12-19 查实）：airhand 的采集线程循环调用 `IDXGIOutputDuplication::AcquireNextFrame(100 毫秒)`，设备开了多线程保护，等待的整段时间都占着设备的锁；编码器（Media Foundation 的 NVIDIA H.264 MFT）和采集共用这个设备。画面在动时每次很快返回，锁常常空出来；画面静止时一轮接一轮地等满 100 毫秒，编码器几乎拿不到锁，它的「测试编码」每次等 1.5 秒超时（日志 `test encode failed: the hardware encoder didn't respond in time`、`GPU zero-copy unavailable`），建一个编码器要 5～9 秒。区分的实验（每种 5 次）：会话开始时注入一次 0 位移的鼠标移动没用（6.6～26 秒）；把等待缩到 5 毫秒降到约 2 秒（锁仍然几乎一直被占着）；改成不等待地查、查不到在锁外睡一会儿，降到 0.1 秒。所以不是屏幕休眠、不是显卡省电、也不是这类编码器要多喂一帧（有输入时只喂一帧也 10 毫秒就出结果）。补丁：上一次没等到新画面时才改成「查、睡 2 毫秒」，画面在动时照原样等（`vendor/airhand-host.patch`）。自己写采集代码时同样要避开：别在共用的设备上长时间阻塞地等。
- **想测「屏幕已经关了」先看有没有程序拿着不关屏幕的请求**：`powercfg /requests`（只读）。2026-12-19 那台电脑上 Edge 的网页拿着 `DISPLAY: Blink Wake Lock`，屏幕永远不会按 5 分钟的设置自然关掉，用户 9 小时没碰电脑屏幕也是亮的。不要为了测试去关所有者的屏幕或改电源设置。
- **`#[path]` 指到单个文件时，它里面的子模块找错目录**：`#[path = "…/clipboard.rs"] mod clipboard;` 之后，`clipboard.rs` 里的 `mod image;` 去找同一目录下的 `image.rs`，不是 `clipboard/image.rs`（被 `#[path]` 引进来的文件按 `mod.rs` 对待）。办法是把 `#[path]` 放在一个内联模块上、指到上游的 `src` 目录，里面照常写 `pub mod clipboard;`（`apps/host/src/main.rs`）。
- **`.cargo/config.toml` 只认工作目录往上的那份**：airhand 把 crt-static 和 CMake 工具链写在 `client/src-tauri/.cargo/config.toml`，包自己目录下的这份在工作区里不生效。我们写在仓库根目录的 `.cargo/config.toml`，只对 Windows 目标生效。
- **从 SSH 起的程序在会话 0，采集不到桌面**：要在登录用户的桌面上运行，用一次性计划任务（`schtasks /create … /it`，再 `/run`）。`/st 00:00` 会提示「开始时间早于现在，可能不会运行」，不用管，`/run` 照样立即运行。
- **计划任务在桌面上启动控制台程序会弹黑窗口**：`evershell-host` 用 `windows_subsystem = "windows"` 不开控制台，再 `AttachConsole(ATTACH_PARENT_PROCESS)`，从命令行运行时输出照样能看到。
- **系统身份的程序不要拿命名的互斥体、事件当启动条件**（2026-12-23 改正，原来这条写反了）：普通用户**能**在 `Global\` 下建互斥体和事件，要特权的只有文件映射和符号链接（微软文档「Kernel object namespaces」）。会话进程原来用 `Global\EverShellHost.Agent` 保证只有一个，任何用户占住这个名字它就起不来。现在靠服务只起一个、管道是继承来的。只给一个用户用的仍用 `Local\`（`--run` 用 `Local\EverShell.Host.Run`），同一个会话里的程序照样能占住它。管理员程序之间要保证只有一个，用**私有命名空间**（`CreatePrivateNamespace`，边界写管理员组，`apps/host-setup/src/single.rs`）：令牌里没有启用管理员组的进程建不了也打不开，2026-12-23 用受限令牌对照过，同一个身份在 `Global\` 下建得成。
- **日志是 UTF-8，Windows PowerShell 5 的 `Get-Content` 默认按本机代码页读**，中文全是乱码：加 `-Encoding UTF8`，或者拷回 Mac 看。
- **`cargo build` 时传 `RUSTFLAGS` 会顶掉 `.cargo/config.toml` 里的 crt-static**，构建脚本也会被加上同样的链接参数（例如 `/MAP` 会让构建脚本链接失败）。要给被控端加链接参数时一起写上 `-C target-feature=+crt-static`，并加 `--target x86_64-pc-windows-msvc`（这样 `RUSTFLAGS` 不作用于构建脚本），产物在 `target/x86_64-pc-windows-msvc/` 下。
- **体积**：`host-release` 7.2 MB，其中 Rust 标准库、传输加密、libopus 占了一大半；`tracing-subscriber` 的 `env-filter` 带进来约 0.2 MB 正则。要再小可以换掉 `env-filter`、去掉 OpenH264（软件编码的退路）。

### Windows 被控端服务的几件事（2026-12-19，第 ④ 块）

- **窗口程序在 PowerShell 里不等它结束**：`windows_subsystem = "windows"` 的程序从 PowerShell 运行时，PowerShell 不等它退出、也看不到它的输出（`$LASTEXITCODE` 是空的），`install` 这种命令就没法用。所以 `evershell-host` 是控制台程序；服务没有控制台，会话进程用 `CREATE_NO_WINDOW` 启动，都不弹窗。开发用的 `--run` 从计划任务启动时用 `C:\Windows\System32\conhost.exe --headless <程序> --run …` 包一层，就不会在所有者的桌面上弹黑窗口。
- **会话进程的标准输出是给服务的管道**：上游代码里只要有一处 `println!` 就会把帧搅乱。会话进程一开始把标准输出的句柄拿走、再 `SetStdHandle(STD_OUTPUT_HANDLE, NULL)`；Rust 的标准输出句柄为空时什么也不写、也不报错。
- **`CreateProcessAsUser` 继承句柄要限定**：`bInheritHandles = TRUE` 会把服务所有可继承的句柄都给子进程。用 `STARTUPINFOEX` + `PROC_THREAD_ATTRIBUTE_HANDLE_LIST` 只给那两条管道，留在服务里的那一端设成不可继承。
- **tokio 的命名管道要用 `create_with_security_attributes_raw` 设 ACL**：拿安全描述符的那个结构里有裸指针，不是 `Send`，放进 `tokio::spawn` 的任务里要自己 `unsafe impl Send`（它拥有那块内存，可以跨线程）。
- **服务启动时别先做慢的事**：第一版先用 PowerShell 自检防火墙规则（约 5 秒）再起会话进程，重启服务后 5 秒内连不上（主控端看到「被控端不在线」）。改成先起会话进程、自检放到后台。
- **测服务的帧率要看那台电脑当时忙不忙**：2026-12-19 晚上服务和前台 `--run` 都只有 34～49 帧/秒、周期性掉帧，同一台电脑白天是 59 帧/秒；那时有人在用（显卡在 P2、Edge 的网页进程占着 CPU）。比较前后版本要交替跑、同一时间段比。
- **`SendSAS` 默认用不了**：系统服务代发 Ctrl+Alt+Del 要组策略 `SoftwareSASGeneration` 允许服务（1 或 3），默认没设置 = 不允许。读策略是只读的；改它是改系统安全策略，要所有者同意。

### 改缩放、图标程序的几件事（2026-12-19）

- **改缩放没有公开接口**：用的是 `DisplayConfigGetDeviceInfo`（类型 -3，回最小、当前、最大三个相对推荐档位的偏移）和 `DisplayConfigSetDeviceInfo`（类型 -4，给一个偏移），档位表 100、125、150、175、200、225、250、300、350、400、450、500，推荐档位的下标 = -最小偏移。微软没有文档，结构和类型号是社区反推的，以后的 Windows 可能改；失败时如实回报，不要猜。按显卡编号（LUID）和源编号找显示器，不要按序号（插拔会变）。
- **系统身份的进程改缩放，落在控制台会话的登录用户那里**：会话进程是 SYSTEM，但设置写进了登录用户的 `HKEY_USERS\<SID>\Control Panel\Desktop\PerMonitorSettings\<显示器>\DpiValue`，SYSTEM 自己的配置里没有多出条目。所以不用模拟用户。停在登录界面（没有登录用户）时读不到缩放。
- **改分辨率要和当前刷新率一起给**：`ChangeDisplaySettingsEx` 只给宽高时可能换到别的刷新率；我们只接受「当前刷新率下支持的模式」，并把刷新率一起写进去。不带 `CDS_UPDATEREGISTRY` 才是临时的。
- **会话刚建立就发改动会被拒**：控制通道连得比主控端确认握手快，那一刻会话进程里还没有这把公钥的会话，回 `no-session`。主控端等第一帧之后再发。
- **PowerShell 里用 `schtasks /tr` 带空格的路径很难写对**（报「系统找不到指定的文件」）：改用 `New-ScheduledTaskAction -Execute <路径>` 加 `New-ScheduledTaskPrincipal -UserId <控制台用户> -LogonType Interactive`，就能在登录用户的桌面上跑（图标程序、`tray-call` 都这样测）。
- **从 SSH 测不了图标程序的通道**：服务只回答控制台会话里的进程，SSH 是会话 0。用上面的计划任务在控制台会话里跑 `evershell-host tray-call status|disconnect|revoke <编号>|stop`，输出重定向到文件再读。
- **主控端的 `EnrollFailure` 是被桌面端穷举匹配的**：给它加变体会让桌面端编不过。新增的登记错误种类要和桌面端一起改。

### 安装包的几件事（2026-12-19）

- **子进程会继承管道，等输出的一方就跟着等**：安装包用 `Command::output()` 等被控端的输出读完；被控端卸载时起的后台命令行（删程序目录用）继承了被控端的标准输出管道，安装包就一直等到那个命令行结束（30 秒），而它在等的正是安装包退出——目录删不掉，卸载还多花 30 秒。Rust 起子进程总是继承「可继承」的句柄，只把子进程的标准输入输出设成空的不够，要先把本进程的三个标准句柄改成不可继承（`SetHandleInformation`）。
- **从网络位置启动的程序**：链接时加 `/SWAPRUN:NET`（和 `/SWAPRUN:CD`），Windows 启动时就把整个映像读进本机，共享断了也不会在中途缺页崩溃；但程序要读的别的文件（包括「拷一份自己」）仍然要读网络位置，所以放在最前面做。实测启动 0.8 秒后把共享上的源文件改名，安装照常完成；先解压、后拷自己的那一版在同样的测试里失败。
- **PowerShell 等不等窗口程序**：`Start-Process … -Wait -PassThru` 会等、能拿到退出码；直接在 PowerShell 里敲窗口程序的路径不等。`cmd` 里要 `start "" /wait`。
- **版本资源要 `rc.exe`**：Windows SDK 的，不在默认 PATH 上，vcvars64 之后才有。build.rs 找不到时只给警告。
- **`-Filter "*.exe.*"` 会连 `*.exe` 一起匹配上**（PowerShell 的文件系统筛选按旧的 8.3 规则）：查 `.bak`、`.new` 残留要用 `Where-Object` 比全名。

### 目录能不能被普通用户换掉的几件事（2026-12-23）

都在 Windows 11 上实测过，做法见 [security.md](security.md#状态目录和安装包的临时文件2026-12-23)。

- **「所有者是管理员组」不能说明目录是我们建的**：提升后的程序在用户的 `%TEMP%` 里建的目录，所有者就是管理员组，用户经继承有完全控制；系统服务在用户配置文件夹里建的，所有者是系统。用户能把它们挪到别处，还能改 ACL。要认来历，得在只有管理员能写的地方另存一份凭据。
- **`%ProgramData%` 下任何用户都能建子目录**，建的人是所有者。要用就两级都自己建、自己核对。
- **目录自己的 ACL 再严也挡不住上一级的主人**：对上一级有「删除子项」权限就能把它改名挪走。**拿 `rename` 试会误以为挪不走**：普通的改名还要 `SYNCHRONIZE` 权限，会报「拒绝访问」；用 `NtOpenFile` 只要 `DELETE` 就成了（`apps/host/src/testuser.rs` 的 `rename_like_an_attacker`，测这类问题用它）。
- **想靠开着句柄拦住改名，要带上读内容的权限**：只要 `READ_CONTROL`、`FILE_READ_ATTRIBUTES` 的打开方式不参与共享检查，不写 `FILE_SHARE_DELETE` 也拦不住；加上 `FILE_LIST_DIRECTORY` 才行，这时各级上级也挪不走。
- **DPAPI 的本机范围不能证明来历**：任何用户都能加密出服务解得开的内容。
- **提升后的程序带着没提升的用户的环境**：PowerShell 自动加载模块先找用户的「文档」文件夹，连 `Test-Path` 这样的命令都能被换掉；环境变量、当前目录、程序所在文件夹里的动态库同理。以管理员身份起命令一律走 `apps/host/src/ps.rs`。
- **进程的 `current_exe` 是启动时的路径，不跟着改名走**：文件改名以后那个路径上可能是别的文件。`GetMappedFileNameW` 给的是映像文件现在的名字。

### 剪贴板文件经图标程序的几件事（2026-12-20）

- **给管道的 ACL 写 `GW` 等于允许对方再建实例**（2026-12-20 查实）：对管道来说 `FILE_APPEND_DATA`（0x4）就是 `FILE_CREATE_PIPE_INSTANCE`，`GW` 在建管道时按文件的规则展开成 `FILE_GENERIC_WRITE`，里面就有这一位。图标程序的通道原来给交互式用户写的是 `GRGW`，装好的服务上读回来是 `0x12019f`（含 0x4），本机普通用户的程序因此能在服务的管道名下再开一个实例冒充服务。只想让对方读写数据时写具体的数 `0x12019b`（`pipesec::USER_PIPE_SDDL`）。测试 `pipesec::tests::restricted_token_cannot_create_a_second_instance` 用去掉管理员组和本用户的受限令牌在真管道上对照过：写 `GRGW` 能再建实例，写 `0x12019b` 被拒绝访问。
- **打开管道时多要的权限不会被拒，建实例的权限只在建实例时检查**（2026-12-20 实测，同一个测试里试过，测完删了这两项断言）：上面那个受限令牌只有 `0x12019b`，打开管道时要 `GENERIC_WRITE`、甚至直接要 `FILE_APPEND_DATA` 都能打开。所以挡住冒充靠的是建管道一方的 ACL，打开的一方只要用得到的 `FILE_GENERIC_READ | FILE_WRITE_DATA`（`pipesec::open`）是为了少要权限，不是非这样不可。这里以前写的是「要 `GENERIC_WRITE` 会被拒绝访问」，与实测不符，已改正；用真正的交互式登录令牌没有单独测过。
- **tokio 的命名管道 `disconnect()` 以后不要接着等下一个客户端**（2026-12-23 测试发现）：客户端一连上，tokio（mio）就替服务端读了一块放在自己手里，断开时不清掉，下一个客户端的第一次读会读到上一个人发的内容；按「谁连的」核对过身份的话就张冠李戴了。要断开一个客户端、又不想空出名字时，旧实例只留着占名字，等新实例建好再换（`pipesec::accept`）。
- **服务端没读请求就写回答、关掉管道，客户端先写后读仍读得到那句回答**（2026-12-23 实测）：这时客户端的写会失败，别急着返回，接着读（`trayipc::ask`）。用 `DisconnectNamedPipe` 断开则读不到。
- **占住管道名字的是服务端的句柄，客户端句柄占不住**（2026-12-23 实测，Windows 11）：服务端的句柄全部关掉（包括进程被结束）以后，哪怕还有客户端句柄没关，带 `FILE_FLAG_FIRST_PIPE_INSTANCE` 也建得成，所有者、访问控制、实例上限都是新的，不沿用旧管道的（`pipesec::tests::a_client_handle_cannot_hold_the_name`）。这时用客户端的方式去打开，得到的是 231（管道正忙），看起来像名字还占着，别据此下结论。同一个进程里刚丢掉一个连上过客户端的 tokio 服务端，十几毫秒内再建可能是「拒绝访问」（5），应当是 tokio 还没收完尾；测试里要重试，不能断言一次就成。
- **vendor 的 `clipboard`、`clipfiles` 编进图标程序时，crate 根上要有 `winsvc`**：它们按 `crate::winsvc::is_agent()`、`crate::winsvc::clip::…` 找。图标程序的 `tray_main.rs` 用 `#[path = "shim/winsvc.rs"]` 引同一份替身，`is_agent()` 在那里永远是 false。
- **同一个文件编进两个程序，clippy 按程序分别报「没用到」**：`clippipe` 两边都编，各自只用一半，所以在 `main.rs`、`tray_main.rs` 引它的地方加了 `#[allow(dead_code)]`；`shim/winsvc.rs` 里转出去的 `provider` 只有被控端程序用，图标程序里报「未使用的导入」，单独允许。
- **想在 Windows 上跑 `apps/host` 的测试，放进图标程序也编的模块里**：被控端程序整包 `cargo test` 编不过（quality.md F 节），图标程序可以：`cargo test -p evershell-host --bin evershell-host-tray`。窗口程序的 `windows_subsystem = "windows"` 在测试时关掉（`cfg_attr(all(windows, not(test)), …)`），免得测试输出看不到。
- **`scripts/win-build.sh host-package` 会覆盖 `apps/desktop/src-tauri/resources/host/`**：只想量安装包大小、不想换掉桌面端要用的那份时，照脚本里的命令手动跑「编 host-release → `evershell-host pack` → 带 `EVERSHELL_SETUP_PAYLOAD` 编 `evershell-host-setup`」三步，在 Windows 上看大小，不取回。和别人同时用那台 Windows 时，换一个 `EVERSHELL_WIN_DIR`（里面放一份改了目录的 `cargo.cmd`），免得 `sync` 删掉别人的源码、两边抢同一个编译目录。

### 断开时锁屏的几件事（2026-12-23，`crates/hp-host/src/ending.rs`、`apps/host/src/lockscreen.rs`）

- **`LockWorkStation` 锁的是调用进程所在的会话，在服务里调没有用**：微软文档写明只有交互桌面上的进程能调、要有人登录、还没锁着；它是异步的，返回成功只说明发起了。会话 0 的服务不在交互桌面上，所以由会话进程调（系统身份、控制台会话、`winsta0\default`，上游 airhand 的服务版也是在这样的进程里调）。没有查到微软关于系统身份的专门说明，真机上还没试过。
- **airhand 的会话返回 `Ok` 不等于主控端主动断开**：quinn 的 `SendStream` 被丢掉时自动 `finish`，中继照样转过去，主控端出错、放弃会话时被控端也读到正常结束。要知道是不是主动断开，得让主控端另外说一声。
- **旧版被控端收到不认识的控制请求会断开控制通道**（读帧出错就退出循环），主控端看到的是「中断」，和断网分不开。加新请求要先看 `Status` 的 `features`。
- **会话的任务可能被整个中止**（会话进程和内嵌中继的连接断了，airhand-link 丢掉所有会话任务），`session_loop` 里 `select!` 后面的代码不会执行；会话结束要做的事放进 `Drop`。
- **远程桌面接走控制台的会话以后别再锁它**：同一个用户用远程桌面连进来，原来的会话从屏幕上移到远程桌面里，旧的会话进程还会在里面活零点几秒，这时锁屏锁的是正在用远程桌面的人。锁之前核对本会话还是不是控制台会话。

### 把远程桌面会话接到屏幕上的几件事（2026-12-23）

代码在 `apps/host/src/handover.rs`。

- **`\\tsclient\…` 不保证来自远程桌面连接**：普通的 UNC 路径由系统（MUP）挨个问各个网络组件，顺序是远程桌面、文件共享、WebDAV，谁先认就归谁（微软文档「Support for UNC Naming and MUP」）。远程桌面那一个不认时，按文档的顺序会轮到文件共享去网络上找叫 `tsclient` 的电脑（这一步是按文档推断的，没有实测）。拿它当「来自这条连接」的证明时，要直接写重定向器的设备名 `\\?\GLOBALROOT\Device\RdpDr\tsclient\…`：发给重定向器设备名的打开请求直接交给它，不经过挨个问的那一步（微软文档「[MUP Changes in Microsoft Windows Vista](https://learn.microsoft.com/en-us/windows-hardware/drivers/ifs/mup-changes-in-microsoft-windows-vista)」，举的例子是 `\Device\LanmanRedirector\server\share`；2026-12-23 核对过，不在前面那一篇里）。对 `RdpDr` 也成立是推断：前提是它按 Vista 以后的方式登记，没有实测。`GLOBALROOT` 本身是一个 DOS 设备名，同一个用户的程序能在自己的登录会话里定义同名的遮住它，但能这么做的人本来就控制着那个桌面。
- **这种写法在真机上试到哪一步**：同样的写法换成文件共享的重定向器（`LanmanRedirector`）能读到本机文件；`RdpDr` 在会话 0、没有远程桌面连接时回「拒绝访问」（错误码 5）。**有远程桌面连接时读不读得到虚拟盘，还没有试过。**
- **会话的锁定标志在 Windows 7、Server 2008 R2 上是反的**（微软文档 `WTSINFOEX_LEVEL1_W`）；之后的系统 0 是锁定、1 是未锁定、0xFFFFFFFF 是不知道。
- **停在登录界面的控制台会话**：状态是「已连接」（1）不是「活动」，用户名是空的（2026-12-23 实测）。用户名和令牌不是同时出现的，两样都没有才当作没有人登录。
- **会话号和账户都没变，不等于还是同一条远程桌面连接**：别的电脑用同一个账户连上来会接走原来的会话。要认是不是同一条，看 `WTSINFOEX` 的 `ConnectTime`（文档写的是最近一次有客户端连上的时刻；活动的远程桌面会话上有没有值还没实测，是 0 就拒绝）。
- **`WTSConnectSessionW` 等它做完才返回，可能要几十秒**（有人反映约 30 秒，没有实测），中间没有办法取消。凡是「多久没看到结果就当没接成」的判断，都从它返回以后算起；服务停止也要等它。
- **锁屏只有会话里的进程能做，服务做不了**：`LockWorkStation` 锁的是调用者所在的会话。服务自己能做的是 `WTSDisconnectSession`：屏幕回到登录界面，会话和程序都保留（微软文档写明不关闭会话）。只能断屏幕上的那个，不在屏幕上的可能正被人用远程桌面连着。
- **等用户身份的子进程时别读到管道结束为止**：同一个用户的程序能把写端复制走，读的一方会一直等。先等进程退出，再用 `PeekNamedPipe` 取现成的。

### 交接期间「正在连接」的标签后面还连着远程桌面（2026-12-23）

- **现象（写代码时查到）**：连接阶段在「画面」菜单里改画质，控制器会放弃这次连接、马上重连（`StreamController.restartIfLive` → `retry`）。交接期间标签也处在「正在连接」，照搬就会打断交接，白占一次被控端的限速次数。
- **处理**：`retry()` 在交接中什么都不做，改的设置等交接完真正连接时现取。以后给「正在连接」加动作时，先想到这一段里高性能还没开始连、远程桌面还没断。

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

### D1 的读取额度按扫过的行算：连接顺序选反，一条查询就用掉大半（2026-12-23）

**症状**：Cloudflare 发邮件说 D1 免费版每天 500 万行的读取额度用了 76%，而所有者只有一台设备，云端 462 条记录。**原因**：同步服务的拉取查询里，“这一页”和 `records` 表用普通 `JOIN` 连，SQLite 选的顺序是反的：先遍历账号的全部记录，每条再把这一页对一遍。线上实测，没有新内容的一次拉取读 1386 行（记录数 × 3），每 30 秒一次，一天约 399 万行；多返回一条记录再多读 924 行（记录数 × 2）。结果是对的，只是读得多，内存库的测试看不出来。**处理**：改成 `CROSS JOIN`（SQLite 不重排它两边的顺序），`services/sync/test/app.test.ts` 用 `EXPLAIN QUERY PLAN` 核对。**以后**：每轮同步都会跑的查询，带连接或子查询的，写完先看 `EXPLAIN QUERY PLAN`；上线后量实际读了多少行的办法见 [sync-service.md](sync-service.md#额度)。

### wrangler dev 每次断开打印 “Network connection lost”（M0）

确认过不是我们代码里的异常，是本地开发代理打的日志，不用管。部署到真实 Cloudflare 后再看一次。

## 界面

### 颜色要一起改的几处

- `packages/ui/src/styles/base.css` 里深色变量出现两次：`.ap-dark`（应用里手动选深色）和 `@media (prefers-color-scheme: dark)` 里的 `.ap-auto`（跟随系统）。改深色要两处一起改；浅色只有 `.ap-light, .ap-auto` 一处。
- **选中标签的文字颜色写死在 `packages/ui/src/components/use-session-host.ts`**：`--tab-on-fg`、`--tab-on-dim` 直接写了 `--text`、`--muted` 的颜色值，`app.css` 用它们画选中标签。只改 base.css，选中标签上的字不会变。而且它们是**按终端底色的深浅**取值，不是按界面深浅，所以“只改深色”也会改到“浅色界面 + 深色终端预设”时选中标签上的字。
- **选中标签上「AI」徽标的颜色也写死在 `packages/ui/src/components/use-session-host.ts`**（2026-11-27）：`--tab-on-ai`、`--tab-on-ai-fg` 直接写了 base.css 里 `--group-0`、`--group-0-fg` 浅色、深色两组的值，同样按终端底色的深浅取。改 `--group-0` 时这里一起改。
- **标签栏底色 `--strip`** 要和 `packages/ui/src/core/terminal-appearance.ts` 的 `STRIP_COLORS` 同步（base.css 开头的注释写了原因）。
- 终端本身的颜色不在 base.css，在 `terminal-appearance.ts`（预设、配色；浅色终端底色 `#EEF0F3` 和选中标签同色）。
- **远程桌面画面以外的黑色写在三处**（2026-12-19，所有者定：深色浅色界面都用黑色）：`styles/rdp.css` 的 `.rdp-section`、`styles/stream.css` 的 `.stream-hole`（底色和周围的阴影）、`styles/app.css` 的 `.tab--on.tab--rdp`（选中的远程桌面标签跟着下面的页面用黑色，文字用深色底的那组）。直接写在这层黑底上的提示（`RdpOverlay` 里没有卡片的那种）加了 `ap-dark`，浅色界面里才看得清；以后在画面区域里直接放文字，也要这样处理。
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
