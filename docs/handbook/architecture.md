# 架构与分层

> **管什么**：代码分几层、各层的边界（跨平台守则）、运行时的约定、加依赖的门槛、怎么在代码里找东西。
> **什么时候更新**：加了新的层或目录、定了新的运行时约定、加了新的守则；守则能机械判断的，同时加进 `scripts/check-guards.sh`。
> **上次复核**：2026-12-09

代码结构还在快速变，这里只写不太会变的分层和“怎么查”，不列文件清单。

## 分层

```
packages/ui  ── 界面和业务逻辑（React + TS），桌面端、网页端共用，以后手机版也用
   │  只通过 packages/ui/src/types.ts 的接口要平台能力（主入口 SshBackend）
   ├─ apps/desktop/src/tauri-backend.ts ──invoke──▶ apps/desktop/src-tauri（Tauri 命令，薄包装）──▶ crates/ssh-core、crates/rdp-core
   ├─ apps/web/src/wasm-backend.ts ──▶ crates/ssh-wasm（WASM 包装）──▶ crates/ssh-core ──WebSocket──▶ services/relay-*
   └─ packages/ui/src/mock ── 假后端，网页版 ?mock 预览用
```

| 目录 | 内容 | 语言 |
|---|---|---|
| `packages/ui/src/components` | 组件，按界面区域分子目录（`ls` 看） | TSX |
| `packages/ui/src/core` | 状态和逻辑，手机版要直接复用，不放界面代码 | TS |
| `packages/ui/src/core/sync` | 云同步引擎：账本、合并、调度、接口调用；界面只用 `index.ts` 导出的 | TS |
| `packages/ui/src/styles` | 样式，一个区域一个文件；颜色变量在 `base.css` | CSS |
| `packages/ui/src/mock` | 假后端：假终端、假文件系统、假监控、假同步服务 | TS |
| `apps/desktop/src` | 桌面端入口和 Tauri 后端实现 | TS |
| `apps/desktop/src-tauri` | Tauri 外壳：命令、会话管理、保险箱存取、窗口配置，以及传输、同步、AI 接入在本机的那部分（`ls src` 看） | Rust |
| `apps/web/src` | 网页端入口、WASM 后端、中转设置 | TS |
| `crates/ssh-core` | SSH 内核：连接、认证、终端、监控采集、SFTP | Rust |
| `crates/rdp-core` | 远程桌面（RDP）内核：包着 IronRDP，管连接流程、证书指纹、画面、键盘鼠标、剪贴板文字、声音；网络和 TLS 由宿主给（见下面「远程桌面」） | Rust |
| `crates/vault` | 保险箱和云同步的加密 | Rust |
| `crates/ssh-wasm` | 把内核包装成浏览器能调的类 | Rust |
| `services/relay-node`、`services/relay-worker` | 网页端的中转，只搬字节 | JS / TS |
| `services/sync` | 云同步服务（Hono，一套代码跑在 Workers + D1 或 Node + SQLite 上），只存密文；部署见 [sync-service.md](sync-service.md) | TS |
| `vendor/russh` | 打了补丁的 russh（见 [pitfalls.md](pitfalls.md#russh-的定时器在浏览器里-panicm0vendor-补丁)） | Rust |

### 远程桌面（RDP，2026-12-10）

规格见 [remote-desktop.md](../specs/remote-desktop.md)，这里只写各层管什么。

- **内核 `crates/rdp-core`**：RDP 协议用 Devolutions 开源的 IronRDP，从 crates.io 当依赖引入，不复制代码；只用它不碰网络的子包（连接状态机、连上后的收发、剪贴板、声音、调分辨率这些通道），用了哪些看 `crates/rdp-core/Cargo.toml`。IronRDP 只吃字节、吐字节，rdp-core 经 `ironrdp-async` 接到宿主给的任意字节流上，自己不开网络、不起后台任务、不计时，所以能编成 WASM（守跨平台守则第 2 条，`scripts/check.sh core` 有它的 WASM 编译检查）。TLS 也由宿主跑，rdp-core 只出一份 rustls 配置（`tls.rs`），加密后端只用 ring。连接流程在 `session.rs`：协商 → 宿主把流升级成 TLS → 比对证书指纹（`known.rs`）→ CredSSP（NLA，只用 NTLM）→ 能力交换，之后 `session::run` 收发。证书没通过时还没发出任何凭据，校验的做法和原因见 [security.md](security.md#已知缺口2026-10-18) 里远程桌面那几条。
- **桌面端 `apps/desktop/src-tauri/src/rdp.rs`**：开 TCP（复用 `ssh_core::connect_tcp`），用 tokio-rustls 做 TLS（配置来自 rdp-core），经 `ironrdp-tokio` 把流交给 rdp-core；每个会话一个任务。Tauri 命令只做薄包装（`grep -n "pub.*fn rdp_" apps/desktop/src-tauri/src/rdp.rs` 现查），画面和声音按原始字节经 Channel 推给界面。`clipboard.rs` 读写系统剪贴板（Mac 是 NSPasteboard），不走网页接口（[pitfalls.md](pitfalls.md#网页里读剪贴板系统先弹粘贴小按钮2026-12-09)）。
- **界面**：逻辑在 `packages/ui/src/core/rdp/`，入口是 `controller.ts`（一个标签一个控制器：取密码、连接、证书没通过时问用户、网络断开后自动重连、存一整幅画面供切回标签时补画），另有按键规则、剪贴板防来回、重连规则、工具栏横条位置；`components/rdp/` 只管显示（画布、工具栏、鼠标换算、播放声音的 AudioWorklet）。远程桌面标签和 SSH 标签一样由 `core/session-manager.ts` 管。
- **平台接口**（`packages/ui/src/types.ts`）：`SshBackend.rdp?`（`RdpPlatform`，只有 `connect`，返回 `RdpSession`）、`SshBackend.clipboard?`（`ClipboardPlatform`，读写本机剪贴板的文字；没有这项的平台用浏览器接口）、全屏的 `setFullscreen?` / `isFullscreen?` / `onFullscreenChange?`。都是可选的：现在桌面端和假后端（`packages/ui/src/mock/mock-rdp.ts`）有 `rdp`，网页端没有，界面就不显示远程桌面的入口。网页版 M3 做，打算 TLS 也在浏览器里跑、中转照旧只搬字节（[remote-desktop.md](../specs/remote-desktop.md#网页版以后怎么接m3)）。
- **以后 IronRDP 出新版怎么升级**：见下面[升级 IronRDP](#升级-ironrdp远程桌面)。

### 高性能模式（串流，2026-12-18）

规格见 [high-performance-v2.md](../specs/high-performance-v2.md)（文件名里的 v2 是历史原因，就是现行做法），这里只写各层管什么。那台电脑上装 EverShell 自己的高性能组件（下面的 Windows 被控端），Mac 端用 airhand 的协议连它。

- **桌面端 `apps/desktop/src-tauri/src/stream/`**：`session.rs` 是会话的公共部分（和界面对应的类型、画面声音的去向 `Core`、会话表里的一路 `Active`），显示（`Screen`）是接口，测试里换成假的；`airhand.rs` 是 airhand 协议的会话（画质映射、键鼠换算、指针缓存、收事件的 `Pump`、`AirSession`、`run`）；`host/` 是那台电脑上的高性能组件（凭据、探测、登记、按凭据连接、控制通道、经远程桌面安装，见下面「在 EverShell 这边」）；`manager.rs` 接上真的显示（`video.rs` 解码、`view.rs` 原生视图、`audio.rs` 声音），管会话表和 Tauri 命令。视频画在网页下面的原生图层上，界面只报位置。同一时间只有一路（原生视图、声音输出各只有一份）。
- **界面**：`packages/ui/src/core/stream/`（控制器 `controller.ts`、探测登记安装的状态机 `enroll.ts`、画质 `settings.ts`）、`components/stream/`；平台接口是 `SshBackend.stream?`（`StreamPlatform`），只有 Mac 桌面端的主窗口提供，没有这项就不显示「标准 | 高性能」。`components/stream/StreamView.tsx` 把远程指针设成本机指针（和远程桌面共用 `components/rdp/pointer-css.ts`），剪贴板同步和连着改画质（`StreamSession.applySettings`）在 `core/stream/controller.ts`。剪贴板的图片（2026-12-20，[规格](../specs/stream-clipboard.md)）不经网页：本机的由桌面端 `clipboard.rs` 读、转成 PNG、按变更计数缓存，界面只拿到描述和凭据（`ClipboardPlatform.read`），要不要发由 `core/stream/clipboard-image.ts` 判断，再经 `StreamSession.sendClipboardImage` 让后台发；远程来的由 `stream/airhand.rs` 的 `ImageSink` 直接写进本机剪贴板。
- **主控端 `crates/airhand-ctl`**（2026-12-18，[方案](../specs/high-performance-v2.md)）：把 `vendor/airhand` 里 airhand 的主控端服务包成连接、事件、命令三块，媒体包头、光标、对方报来的文字、剪贴板在这一层按我们的上限检查。剪贴板用 airhand 的 `Frontend::Desktop`，但 `clipboard.rs` 只当转接口、不碰系统剪贴板；图片的 PNG ↔ RGBA 和上限在 `clip_image.rs`（远程来的只用 Rust 的 `png` 库解、再由我们重新编码）；本机复制的文件由 `clip_files.rs` 公告、撤销，读文件用 airhand 的 `LocalFs`。只给桌面端用，不进 WASM（airhand-link 直接开 UDP 套接字）；不依赖 Tauri。试验程序 `examples/airhand_probe.rs` 留作开发工具（只连我们自己的被控端）。
- **登记 `crates/hp-enroll`**（2026-12-18 第三步 ②，[规格](../specs/high-performance-v2.md#第三步的施工图2026-12-18-摸底后定)）：第一次连接时用 Windows 账户交换双方的 airhand 公钥（不用 airhand 原来的配对码）。主控端（`client.rs`，sspi 的 NTLM）和被控端（`server.rs`，验证交给 `Authenticator`：Windows 上是 `windows.rs`，测试里是 `test_auth.rs`）共用；帧和消息在 `wire.rs`，钥匙和记录在 `crypto.rs`，限速 `limiter.rs`，谁能登记 `policy.rs`。和传输无关，不依赖 Tauri，不进 WASM。
- **内嵌中继 `crates/hp-relay`**（2026-12-18 第三步 ①，[规格](../specs/high-performance-v2.md#第三步的施工图2026-12-18-摸底后定)）：被控端程序自带的中继，同机被控端用固定控制码登记，主控端只填地址。中继本身是 `vendor/airhand/airhand-server`（airhand 的中转服务器，打了补丁当库用，见 [vendor/README.md](../../vendor/README.md#airhand-的中转服务器内嵌中继2026-12-18)）；hp-relay 只管启动和关停、固定凭据、只认本机那一个被控端的过滤（`host_message_allowed`）、限速（`Limits`）、同一端口按 ALPN 分流给别的协议（`Protocol`，给 hp-enroll 的登记通道留的）。集成测试 `tests/embedded.rs` 用 airhand-link 的被控端一侧做假被控端、`airhand-ctl` 当主控端。不依赖 Tauri，不进 WASM。
- **被控端的组装 `crates/hp-host`**（2026-12-18 第三步，[规格](../specs/high-performance-v2.md#整条链路2026-12-18)）：把内嵌中继和登记接成一条链路，和平台无关。`HostCore::start` 起 hp-relay，在登记的 ALPN 上挂 hp-enroll 的服务端；`paired.rs` 是已配对列表（`PairedStore`，内存和 JSON 文件两种实现），`gate.rs` 是只放行已配对公钥的 airhand 准入（`PairedGate`，含撤销）和身份密钥的保存接口（`HostKeyStore`）。Windows 验证、文件位置、DPAPI 都由调用方注入，Windows 的服务和会话进程以后在别处接。主控端那一侧的登记（`enroll.rs`）和「等被控端上线再连」（`Controller::connect_when_online`）在 `crates/airhand-ctl`。整条链路的集成测试在 `crates/hp-host/tests/chain.rs`。不依赖 Tauri，不进 WASM。
- **Windows 被控端（高性能组件）`apps/host`**（包名 `evershell-host`，2026-12-19 第三步 ③，[规格](../specs/high-performance-v2.md#被控端骨架施工结果2026-12-19)）：只在 Windows 上有内容，别的平台编成一个只打印「仅支持 Windows」的空程序。`src/main.rs` 用 `#[path]` 把 `vendor/airhand/airhand-host`（airhand 被控端的采集、编码、注入、声音、剪贴板、会话，原样，见 [vendor/README.md](../../vendor/README.md#airhand-的被控端windows2026-12-19)）按上游的模块路径引进来；`src/shim/` 是上游引用、我们不要或要换掉的模块的同名替身（配置、服务、准入 `gate.rs` 包 hp-host 的 `PairedGate`、远程终端、麦克风、摄像头、手柄、标注、远程应用、虚拟显示器）；`airhand-dock-stub/` 是键鼠注入引用的 USB 虚拟设备库的同名空库。入口在 `src/main.rs` 的 `cli`：`service.rs`（`--service`，系统服务：`HostCore`、看护会话进程、命令行的控制管道）、`agent.rs`（`--agent`，会话进程）、`run.rs`（`--run`，前台开发模式，状态在 `state.rs`）、`install.rs`（`install`、`uninstall`、`status`、`paired`、`revoke`、防火墙）；`common.rs` 是会话循环（撤销时结束会话），`ipc.rs` 是进程间的消息，`vault.rs`、`secure.rs` 是状态目录、ACL、DPAPI，`logging.rs`（轮转）、`stats.rs`（给 `status` 收集编码器和最近的错误），`wake.rs` 盯着显示器开关、会话开始时叫醒它。撤销用的「会话 → 公钥」在 `crates/hp-host/src/sessions.rs`；断开时锁屏的规则在 `crates/hp-host/src/ending.rs`，执行在 `src/lockscreen.rs`。图标程序是同一个包里的第二个程序 `evershell-host-tray`（`src/tray_main.rs`、`src/tray.rs`，和服务的通道在 `src/trayipc.rs`），图标在 `assets/`；服务启动时在已登录的会话里拉起它（`src/tray_launch.rs`）；它还替会话进程以登录用户的身份读写剪贴板里的文件（`src/clippipe/`，两个程序都编，所以图标程序里也引了 vendor 的 `clipboard`、`clipfiles`）。`arboard-shim/` 是剪贴板库的薄壳（写入时记日志）。临时改显示设置在 `src/display.rs`。
- **高性能组件的安装包 `apps/host-setup`**（包名 `evershell-host-setup`，程序 `EverShellHostSetup.exe`，2026-12-19）：只管解压、核对、拷自己、调被控端的 `install` / `uninstall`、提示框；安装、卸载、回滚、「应用」条目都在 `apps/host/src/install.rs`。嵌的数据由 `evershell-host pack`（`apps/host/src/pack.rs`）准备，没有时编出空壳。
- **控制通道 `crates/hp-control`**（2026-12-19）：已授权的主控端经被控端同一个端口查询状态、改显示设置、撤销自己。只有协议（鉴权握手、消息），和传输、平台无关，Mac 上测；被控端在 hp-host 的 `HostConfig::control` 接上，主控端在 `crates/airhand-ctl/src/control.rs`（`ControlClient`）。在 Windows 上编译和测试见 [environment.md](environment.md#在-windows-上编译和测试)。
- **在 EverShell 这边**（2026-12-19，[规格](../specs/high-performance-v2.md#evershell-这边2026-12-19)）：桌面端 `apps/desktop/src-tauri/src/stream/host/`：`credential.rs` 是凭据的格式和解析（格式在 [data.md](data.md#高性能模式的凭据2026-12-19)，旧做法留下的读成没有），`mod.rs` 是探测、登记两个命令（`stream_probe`、`stream_enroll` 和各自的取消）和按凭据连接（`HostHub`，`manager.rs` 的 `stream_connect` 交给它，连上后的会话是 `airhand.rs` 的 `run`），`remote.rs` 是控制通道（连着时查、改那台显示器的缩放和分辨率，撤销本机的授权），`installer.rs` 是随应用附带的安装包（资源 `resources/host/`）、「获取安装包」和经远程桌面安装、更新、卸载（启动器 `host-setup.ps1`），`drive.rs` 是虚拟盘和「运行」窗口（`DriveHost`），`handover.rs` 是从标准模式切过来时把远程桌面的会话交回那台电脑的屏幕（[规格](../specs/stream-handover.md)），`tests.rs` 在进程内起假被控端（hp-host、hp-enroll 的测试账户表，只作开发依赖）。探测的 QUIC 那一半在 `crates/airhand-ctl` 的 `probe`。界面那一份凭据解析在 `apps/desktop/src/stream-credential.ts`。界面核心是 `packages/ui/src/core/stream/enroll.ts`（`StreamEnroll` 状态机，控制器里的 `StreamController.enroll`），契约是 `types.ts` 的 `StreamPlatform.probeHost`、`enroll`、`StreamEnrollError`、`StreamHostProbe` 等，假后端在 `mock/mock-stream.ts`（`hp-` 开头的主机）。

## 跨平台守则

现在只做 Mac 版，但写 Mac 版时不能把网页、Windows、手机堵死。第 1、3、5 条和两条内核规矩已经写成自动检查（`scripts/check-guards.sh`，`scripts/check.sh ui` / `core` 会跑），违反会直接报错。

1. **平台差异只走接口。** 界面和业务逻辑放 `packages/ui`，SSH、文件传输、钥匙串、保存文件都通过 `packages/ui/src/types.ts` 里的接口注入：主入口是 `SshBackend`，钥匙串（`SecretStore`）、同步（`SyncPlatform`）、AI 接入、独立窗口都挂在它上面；独立窗口自己那一头另有 `*WindowHost` 接口。桌面端实现在 `apps/desktop/src/tauri-backend.ts`，网页端在 `apps/web/src/wasm-backend.ts`，预览用的假后端在 `packages/ui/src/mock`。`packages/ui` 里不要 import `@tauri-apps/*`。加新的平台能力时先在接口上加方法，三个实现都补上，暂时做不了的返回明确的“不支持”。（2026-12-09 复核：现有代码对某个平台根本没有的能力，多是把这项设成可选的、那个平台不提供，界面没有这项就不显示入口，比如网页端的一键导入、独立窗口、AI 接入。）
2. **协议和数据逻辑写进 Rust 内核，内核要能编成 WASM。** SSH、SFTP、监控采集、加密、同步放 `crates/ssh-core`（或新的内核 crate），Tauri 命令只做薄包装。只能在本机跑的东西（本地文件、系统钥匙串、子进程）放 `apps/desktop/src-tauri`，或用 `cfg` 隔开。改完内核跑 `scripts/check.sh core`，它包含 WASM 编译检查。新的内核 crate 要加进 `scripts/check.sh` 的 core 一档。**例外：云同步的合并和调度在 `packages/ui/src/core/sync`**，因为要合并的数据全在前端的存储里，放进 Rust 就得把每份数据来回搬；加解密仍在 Rust（`crates/vault/src/sync.rs`），机密原文不经过前端（[sync.md](../specs/sync.md#同步引擎packagesuisrccoresync)）。
3. **Mac 专属的东西单独放。** 窗口外观、菜单、打包格式写进 `apps/desktop/src-tauri/tauri.macos.conf.json` 或 `#[cfg(target_os = "macos")]`，不改各平台共用的配置。界面里不写死 ⌘，快捷键和按键文字走 `packages/ui/src/core/platform.ts`。
4. **逻辑放 `core/`，组件只管显示。** 手机版会换一套布局，`packages/ui/src/core` 里的状态和逻辑要能直接拿去用。重要操作要有能点的入口，不能只靠鼠标悬停或右键，手机上没有这两样。
5. **本地数据只经过 `core/storage.ts`。** 组件里不直接读写 localStorage，以后换存储、接同步只改一处。（`apps/web/src/relay-bar.tsx` 的中转设置是网页端自己的东西，直接用了 localStorage，不在检查范围内。）
6. **路径分清远程和本机。** 远程路径用 `packages/ui/src/core/paths.ts`（POSIX 规则）。本机路径交给后端处理（Rust 用 `PathBuf`，或用 Tauri 的路径 API），前端不要自己拼 `/`，Windows 的分隔符是 `\`。

## 运行时约定

踩过坑才定下来的，改相关代码前先看：

- **会用到 tokio 的 Tauri 命令必须是 `async fn`**，同步命令跑在主线程上，没有 tokio 运行时，一 spawn 整个应用闪退（[pitfalls.md](pitfalls.md#同步的-tauri-命令没有-tokio-运行时一-spawn-就整个应用闪退2026-10-18)）。
- **内核里起后台任务、计时用 `crate::spawn`、`crate::now`、`crate::sleep`**，它们按平台转给 tokio 或浏览器；直接用 tokio、`std::time::Instant` 到浏览器里会出错（已自动检查，原因见 [pitfalls.md](pitfalls.md#内核里起后台任务计时都要走内核自己的函数)）。`crates/rdp-core` 没有这几个函数：它根本不起任务、不计时，连接和会话循环都是交给宿主去跑的 future，自动检查同样查它。
- **远程桌面**（2026-12-10）：桌面端每个会话一个 tokio 任务跑 `rdp_core::run`，界面的指令经无界队列按到达顺序送进去，回执也走这条队列，内核等网络时照样收指令，不会互等。时限：TCP 照下面的 `connect_tcp`；协商、TLS、NLA、能力交换合起来 30 秒（`rdp.rs` 的 `HANDSHAKE_TIMEOUT`）；还在连接时关掉标签，前端 abort，桌面端用 `rdp_connect_cancel` 放弃。画面回压：内核已推、界面还没回执的画面超过 16 MiB 就先不推，只记下变了的区域，回执跟上后补发最新的那块（`crates/rdp-core/src/frames.rs`）。证书在发出任何凭据之前比对，没通过时界面由 `core/rdp/controller.ts` 弹框问，用户接受后重连；「仅本次接受」只在这次连接（含自动重连）里有效，同 SSH 的 `trustOnce`。
- **IPC 怎么传数据**：二进制（按键、上传、保存文件）作为请求体直接传，会话号、文件名放请求头；远端输出、监控、传输进度用 `Channel` 推回前端；JS 驼峰参数名对应 Rust 下划线（[pitfalls.md](pitfalls.md#invoke-的参数名和数据怎么传)）。
- **上传分块**（2026-11-24）：桌面端不先把整个文件读进内存。`sftp_upload_begin` 开一次上传，前端每次从 `Blob` 切 1 MB 用 `sftp_upload_chunk` 送（请求头 `x-upload` 带上传编号），Rust 边收边写到服务器，通道里最多排 4 块，满了前端就等；送完 `sftp_upload_finish`，中途失败或取消 `sftp_upload_abort`（服务器上的临时文件清掉，通道里排着的块不再写）。120 秒收不到下一块当作页面没了，放弃。代码在 `apps/desktop/src-tauri/src/transfer.rs`；网页端仍是整块交给 WASM。
- **取消传输**（2026-11-24）：`types.ts` 的上传、下载、下载文件夹、打包传输都收 `signal`（AbortSignal），界面按 `signal.aborted` 认出是取消，不看报错文字。桌面端的下载类命令带 `transferId` 时可以用 `sftp_transfer_cancel` 取消（取消比命令先到也会记下）：本机写入端（`CancelWriter`）报错让 SFTP 自己关掉文件句柄，最多等 2 秒，再删掉本机写了一半的文件或这次新建的文件夹；打包时取消的，服务器上的 tar 停不下来，后台等它打完删掉临时包。网页端由 WASM 每读写一块前问一下 `signal`。排队和取消的状态在 `packages/ui/src/core/transfers-store.ts`，规格见 [file-ops.md](../specs/file-ops.md#传输列表2026-11-23-补)。
- **连接的时限**（2026-11-24）：域名解析 10 秒；TCP 每个地址 10 秒，多个地址时 IPv6、IPv4 交替，前一个 250 毫秒还没连上就同时试下一个（`crates/ssh-core/src/net.rs` 的 `connect_tcp`）；SSH 握手 20 秒、认证 30 秒（`ConnectConfig` 的 `handshake_timeout`、`auth_timeout`；认证的 30 秒只算等服务器的时间，二次验证时等用户输入另有 `prompt_timeout` 2 分钟）；网页端连中转 15 秒。russh 在握手一开始就把会话放进后台任务，超时、出错或者连接的 future 被丢掉时，`net.rs` 的 `Abortable` 让那条流读写失败，后台任务跟着结束，不残留。桌面端 `ssh_connect` 带 `connectId` 时可以用 `ssh_connect_cancel` 中途取消；前端在连接参数（`types.ts` 的 `ConnectOptions`）里放 `signal`（AbortSignal）就会用上，`session-manager.ts` 关掉还在连接的标签时 abort 它。
- **连不上时报错写明断在哪一步**（2026-11-27）：网络这一步（`connect_tcp`）的报错以「无法建立网络连接：」开头；握手失败时看有没有从服务器收到过字节（`net.rs` 那层字节流记着读到多少）：一个字节都没收到是「服务器在发送 SSH 标识前关闭了连接」，收到过是「协商加密方式时连接被服务器关闭」，两种都写明「此时尚未进行认证，与密码或私钥无关」；认证过程中断开是「认证过程中连接被服务器关闭」。服务器断开时给了原因的，清理后接在后面。只换“连接断了、超时”这类笼统的错误（在 `Connection::connect` 和 `connect_tcp` 的出口），界面按文字认的那几句（「认证失败」开头的、要密码的、主机密钥的）不动；连上以后中途断线的原因走另一条路，也不动。各种情况的文字见 `crates/ssh-core/tests/shell.rs`。已知：服务器发完版本行再重置连接时，系统报的是写不进去，显示成「关闭」，分不出是重置。
- **执行命令**：`Connection::exec` 的命令由登录 shell 解析，只放写死的命令；要带服务器上的文件名时用 `run_script`：exec 只发 `sh -s`，脚本从标准输入交给 sh（原因见 [docs/specs/file-ops.md](../specs/file-ops.md#安全)）。`exec_timeout` 到时关掉 channel、报 `Error::Timeout`。
- **监控每秒一轮**（所有者 2026-12-01 定，原来两秒）：间隔从一轮开始算到下一轮开始，路上和采样花的时间算在里面（`monitor.rs` 的 `rest`）。服务器自己采样要花的时间（执行时间扣掉约 3 个来回的延迟）多长，两轮之间就至少歇多长，最多歇两个间隔，免得慢服务器一直在跑采样；`df` 最多 2 秒跑一次（`DF_EVERY`）。进程页、网络页开着时附加的 `ps`、`ss` 跟着一起每秒一次。
- **监控采样不被一条命令拖住**（2026-11-24）：采样命令 15 秒、延迟 10 秒没回来，这一轮跳过；磁盘（`df`）单独一条命令在后台跑，10 秒没回来标记 `disksStale`、给上次的结果，60 秒后再试、再超时 5 分钟后再试，三次都超时这条连接就不再采磁盘（卡住的 `df` 在服务器上杀不掉，还占一个会话名额）。
- **SFTP 会话断了会重开**：`Connection::sftp` 发现缓存的会话已断（sftp-server 被杀、服务器关了这个 channel）就重新打开一个，文件面板不用断开重连。
- **按键顺序靠两层队列**：前端把 invoke 串成一条链，Rust 每个会话一个写入队列。不要为了简化拿掉。
- **机密的流向**：现在三个平台都是前端通过 `SecretStore` 取出密码，放进连接参数交给后端。以后要收紧（前端只传连接编号，后端自己取），是 [security.md](security.md) 里的待办，改之前要三个后端一起改；方案见 [secrets-backend.md](../specs/secrets-backend.md)（2026-12-10 写的规格，还没施工）。
- **终端输出回压**：内核读 shell 输出的任务在“界面还没回执的字节 ≥ 256KB”（`OUTPUT_HIGH_WATER`）时停读；界面在 xterm 的 write 回调里确认画完，攒够 32KB（`OUTPUT_ACK_BATCH`）回执一次（`packages/ui/src/core/output-ack.ts`）。回执不能走按键队列，否则两边互相等：桌面端单独一个 `ssh_ack` 命令，网页端是 WASM 的 `ack()`。关会话前先 `OutputAck::release()`，不然暂停中的 russh 处理不了断开请求。暂停时整条连接都会慢，原因见 [pitfalls.md](pitfalls.md#终端输出暂停时整条-ssh-连接都会跟着慢2026-10-18)。
- **心跳和断线原因**：`ConnectConfig::new` 默认每 15 秒一次、3 次没回应判断断线（和 OpenSSH 一样，实际约 60 秒）。界面按连接“高级”页的心跳间隔连（默认 15 秒，约 1 分钟判断断线；0 不发心跳；默认值原来是 30 秒，所有者 2026-11-24 定改成 15 秒，旧的 30 秒由 `core/hosts-store.ts` 的 `migrateKeepAliveDefault` 改过来），经 `ConnectConfig::set_keepalive_secs` 设置（[advanced-options.md](../specs/advanced-options.md)）。断线原因由内核写进 `ShellEvent::Exit` 的 `reason`，一路传到界面（标签上的橙点、终端里一行原因、状态栏）；正常退出、自己关闭时 `reason` 为空。
- **主机密钥校验**：正式连接一律 `HostKeyCheck::KnownHosts`，`AcceptAny` 只给连本机测试服务器的测试用。没通过在认证之前就中止（`Error::HostKey`），界面收到 `HostKeyError` 后由 `session-manager.ts` 的 `resolveHostKey` 弹框，用户接受就记下再重连。记录是 OpenSSH known_hosts 格式的文本：桌面端存保险箱条目 `known_hosts`，网页端存浏览器本地存储 `evershell.knownHosts`，连接时整段传给内核（`crates/ssh-core/src/known_hosts.rs` 校验，不用 russh 自带的，原因见 [pitfalls.md](pitfalls.md#russh-自带的-known_hosts-不能用2026-10-18)）。用户选“只接受本次”时，这把密钥只在这次连接里有效（`trustOnce`），之后弹框要密码再重连也会带上，同一次连接不会问两遍主机密钥。
- **不需要密码的服务器**：没存密码时先不带密码连（SSH 的 none 认证），通过了就不发密码；没通过就报「认证失败：服务器要求输入密码」，界面按这句认出来（`core/connect.ts` 的 `needsPassword`），由 `session-manager.ts` 弹框要密码再重连（带上上面的 `trustOnce`）；一轮连接只问一次，输了密码还失败就报错停下，重连时再问。不发空密码，免得服务器的防暴力破解（比如 fail2ban）记一次失败。规格见 [docs/specs/none-auth.md](../specs/none-auth.md)。
- **认证报错**（2026-11-24）：密码、私钥、验证码不对是 `Error::AuthFailed`，文字以「认证失败」开头；服务器不接受这种方式、或者通过一种后还要求我们给不了的（多重认证）是 `Error::AuthUnsupported`，文字不以「认证失败」开头。服务器在 none 那一步列出的可用方式里没有我们要用的，就直接报后一类，不白发一次密码。界面只在「认证失败：服务器要求输入密码」（不带密码试过）和 `Error::KeyNeedsPassword`「私钥已通过验证，服务器还要求输入密码」时弹密码框，验证码答错不弹。认证代码在 `crates/ssh-core/src/auth.rs`，各种情况的文字见 `crates/ssh-core/tests/shell.rs` 里认证、键盘交互那两组测试。
- **二次验证（键盘交互认证）**（2026-11-24）：服务器不接受密码认证、只接受键盘交互时，或者通过一步后还要键盘交互时走它。像登录密码的提示（只有一个、不回显、含 password 或「密码」、不是一次性密码）用保存的密码自动回答一次，其余经 `ConnectConfig.prompter`（一条通道）交给界面问：桌面端在 `ssh_connect` 的 Channel 上推 `{ kbd: { id, request } }`，界面用 `ssh_auth_answer` 回答；网页端是 `WebSession.connect` 最后一个参数（JS 函数，返回 Promise）。服务器给的提示先清理再显示，回答不保存、不进日志、用完清零。流程和取舍见 [keyboard-interactive.md](../specs/keyboard-interactive.md)。
- **终端类型、字符编码**（2026-11-24）：按连接“高级”页的设置，`session-manager.ts` 每次连接时从连接清单里现取（`core/connect.ts` 的 `connectSettings` 只认下拉框里的值）。编码转换在内核 `crates/ssh-core/src/charset.rs`（`Connection::open_shell_with`），界面那头永远是 UTF-8；文件名、执行命令的输出不转换（[advanced-options.md](../specs/advanced-options.md)）。
- **SFTP 上传不毁原文件**：照 WinSCP 的做法，先写同目录的 `<文件名>.evershell-part`，写完 fsync，再用 `posix-rename` 盖过目标；服务器不支持 `posix-rename` 时先删目标再改名（中间有一小段时间目标不存在）。目标是符号链接、临时文件建不出来、或者保不住原文件的所有者时，退回直接覆盖。代码在 `crates/ssh-core/src/sftp.rs` 的 `upload`。
- **AI 接入**（2026-11-27）：同一个可执行文件带 `mcp` 参数时是转接模式，不启动界面、不碰钥匙串，只在标准输入输出（MCP）和本机套接字之间转报文；应用这头收到请求发事件 `ai-request` 给主窗口，前端用 `ai_reply` 交还答复，Rust 不做判断；AI 那头不等了（取消、退出、超时）再发 `ai-cancel`，前端在写进终端之前拦下。AI 和所有者共用一个真实的终端标签（`SessionInfo.ai`）；命令跑没跑完靠 shell 发的 OSC 7797 标记（bash、zsh 装提示符钩子，其他 shell 在命令后面加一句，再不行按输出安静判断），输出文字从 xterm 的缓冲区取。调试版不监听，开发时用环境变量 `EVERSHELL_AI_SOCKET` 指到别的路径。全文见 [ai-channel.md](../specs/ai-channel.md)。
- **会话换窗口：出口、标记、回执**（2026-12-10，[tab-windows.md](../specs/tab-windows.md)）：标签移到小窗或放回主窗口时连接留在 Rust 里不动，只换推送的 Channel。每条 SSH、远程桌面会话的推送都经一个出口（`apps/desktop/src-tauri/src/outlet.rs`），出口记着会话现在归哪个窗口。`session_detach` 在出口的锁里先经旧 Channel 发一条 `{"detached":true}` 标记，之后的推送排着；源窗口等到这条标记才打包（invoke 的回复和 Channel 的消息谁先到没有保证），打包前把 xterm 写完、把攒着不到一批的回执强制发掉（`core/output-ack.ts` 的 `flushNow`，漏了每搬一次少算最多 32 KB，搬几次终端就卡死）。`session_attach` 在锁里按序补发排着的，再换成新 Channel。关闭、停监控、写入、改大小、远程桌面输入都核对「调用的窗口 = 出口现在的归属」，旧窗口晚到的不理；回执不核对。窗口销毁时只关归它的会话；暂停超过 30 秒（`DETACH_TIMEOUT`）没人接就关掉。暂停期间 SSH 靠现有回压限住内存，远程桌面丢掉画面和声音、只留最多 64 条小消息，接上后补一整幅。界面状态打成的包（`core/session-move.ts`）里有连接参数，只经 invoke 的请求和回复在窗口间转交（`session_windows.rs`），Rust 里用 `Zeroizing` 存、取走即删，不进事件、日志、磁盘。
- **会话总表和窗口间消息**（2026-12-10）：AI 接入的控制器、编辑器只在主窗口，它们不直接找标签，而是找主窗口的会话总表（`packages/ui/src/core/session-registry.ts`）：会话搬去小窗、再放回来，总表里的编号不变。会话在小窗里时，总表把调用经窗口间消息（`core/window-rpc.ts`，10 秒没答复算失败）转给小窗，小窗那头由 `core/session-agent.ts` 执行。消息不走 Tauri 事件（谁都能发，发送方可以伪造），走 Rust 的收件箱（`apps/desktop/src-tauri/src/window_msg.rs`）：每个窗口把一个 Channel 登记成收件箱，`window_msg_send` 由 Rust 填上调用窗口的真实标签名，只许主窗口和小窗互发；「小窗没了」「放回请求」、拖动的提示这些只有 Rust 发得出。小窗只认主窗口转来的调用。AI 执行一条命令分「发出」和「等结果」两步（`core/ai-shell.ts` 的 `runStart`、`runWait`），搬家时按同一个执行编号到新窗口接着等。
- **服务器间复制**（2026-12-10）：两台服务器之间复制文件在内核里做（`crates/ssh-core/src/relay.rs`）：源服务器的 SFTP 下载流经一条 1 MiB 的内存管道接到目标服务器的 SFTP 上传流，不落本机磁盘、不把整个文件读进内存；一头出错另一头马上停；写入沿用上传的临时文件做法，取消、失败都不留半个文件。桌面端命令 `sftp_copy_between`，取消走 `sftp_transfer_cancel`。界面由目标文件区负责（`core/file-browser.ts` 的 `copyFromSession`：查同名、排进传输列表、完成后刷新）。跨窗口拖文件时，指针出了源窗口由 Rust 接手（`apps/desktop/src-tauri/src/file_drag.rs`），拖的内容只经 invoke 交给松手时指针下面的那个窗口、只能取一次。
- **CSP**：在 `apps/desktop/src-tauri/tauri.conf.json` 的 `app.security`，为什么放行内联样式见 [pitfalls.md](pitfalls.md#开了-csp-以后-xtermjs-的样式会被拦2026-10-18)。改 CSP 只在打包出来的应用里生效，验法也在那一条里。

## 加依赖的门槛

加任何新依赖（crate 或 npm 包）前过一遍，新的“种类”（新框架、新语言、新的外部服务）先问所有者：

1. **内核 crate 的依赖要能编成 WASM**，不能把 aws-lc-rs 拉进来（已自动检查，查的是实际编译的依赖图，不是 `Cargo.lock`，原因见 [pitfalls.md](pitfalls.md#加密后端只能用-ring不能用-aws-lc-rsm0)）。`cargo tree -p ssh-wasm --target wasm32-unknown-unknown -i <包名>`（远程桌面换成 `-p rdp-core`）看它是怎么进来的。
2. **协议要和 GPL-3.0-or-later 兼容**，允许和禁止的清单见 [licensing.md](licensing.md#依赖的协议)。
3. **维护得怎么样**：最近一年有没有发版、有没有没修的安全公告。
4. **体积**：网页版的 WASM 包和 JS 包会变大，大依赖先问一句值不值。
5. 能用已有依赖或标准库做的，不加新依赖。

### 升级 IronRDP（远程桌面）

所有者问过以后 IronRDP 出新版，我们升级方不方便。答案是方便：用到 IronRDP 的代码只在 `crates/rdp-core` 和桌面端的 `apps/desktop/src-tauri/src/rdp.rs`（外加测试 `apps/desktop/src-tauri/tests/rdp.rs`），存下来的数据里没有 IronRDP 的东西，升级不涉及数据迁移。要注意的是 IronRDP 全是 0.x，每批发布常有不兼容的改动（2026-12-09 调研时约一年 6 批），各子包得成批一起升。

**什么时候升**：IronRDP、`sspi`、`picky` 出了安全修复，尽快升（跟进办法见 [security.md](security.md#依赖和-russh)）；要用新功能时升；平时不追新。升级当成一次单独的改动，不和别的功能混在一起。

**规矩**：所有 `ironrdp-*` 都用 `=x.y.z` 钉死，Cargo 不会自己升；而且必须是同一批发布的版本。它们互相依赖，`ironrdp-connector` 和 `sspi` 还把 `picky` 钉在一个预发布版本上（`=7.0.0-rc.…`），两批的子包混用时 Cargo 解不出来（[pitfalls.md](pitfalls.md#远程桌面测试不能用-ironrdp-server2026-12-09) 就是这样撞上的）；钉死的预发布版还可能和 russh 要的正式版冲突（[pitfalls.md](pitfalls.md#ironrdp-012-和-russh-066-解不出来2026-12-12)）。`sspi`、`picky` 不在我们的 `Cargo.toml` 里，跟着 `ironrdp-connector` 走，不要自己单独指定。Dependabot 要是单独提了某个 `ironrdp-*` 的升级，多半解不出来或编不过，不要单独合，照下面的步骤一起升。

**步骤**：

1. **列出现在用的子包和版本**：`grep -n "ironrdp-" crates/rdp-core/Cargo.toml apps/desktop/src-tauri/Cargo.toml`。rdp-core 里十来个；桌面端还有 `ironrdp-tokio`，以及测试服务器用的 `ironrdp-acceptor`、`ironrdp-connector`、`ironrdp-pdu`（在 `[dev-dependencies]` 里）。
2. **看更新说明**：IronRDP 仓库（GitHub 上的 Devolutions/IronRDP）每个子包目录下有 `CHANGELOG.md`。重点看：安全修复；不兼容的改动；`ironrdp-connector` 的 `Config`、`Credentials` 有没有加字段；`sspi`、`picky`、`rsa` 换没换版本；默认特性有没有新加会拉进 aws-lc-rs 或要联网的东西（比如 `sspi` 的 `network_client`）。
3. **定一批版本**：先定 `ironrdp-session`、`ironrdp-connector` 的新版本，用 `cargo info ironrdp-session@<版本>`（要联网）看它要求的 `ironrdp-connector`、`ironrdp-pdu`、`ironrdp-graphics` 等是哪个版本，其余子包照着依次对上；`ironrdp-acceptor`、`ironrdp-tokio`、`ironrdp-async` 也要和 `ironrdp-connector` 同一批。
4. **改版本号**：两个 `Cargo.toml` 里的 `ironrdp-*` 一起改（`crates/rdp-core/Cargo.toml` 开头那句「下面这批是…一起发的」顺手改日期），然后 `cargo check -p rdp-core`，Cargo 会按新的要求更新 `Cargo.lock`。报 `failed to select a version` 多半是混了两批，回第 3 步。
5. **看预发布的那几个**：`cargo tree -i picky`、`cargo tree -i sspi`、`cargo tree -i rsa --target all` 看现在是哪个版本、谁拉进来的。`picky` 是预发布版本。0.13 这一代（2026-12-16 升）起 `sspi` 0.24、`picky` 7.0.0-rc.31 用的是 `rsa`、`pkcs1` 的正式版，和 russh 一致；新一批要是又把它们钉回预发布版，会和 russh 解不出来（[pitfalls.md](pitfalls.md#ironrdp-012-和-russh-066-解不出来2026-12-12)），cargo-deny 也会重新报 RUSTSEC-2023-0071。
6. **修编译错误**：会动到的地方集中在 `crates/rdp-core/src/session.rs`（连接配置 `connector_config` 把每个字段都写明了，IronRDP 加了字段这里就编不过，逐个想清楚取值，和证书、凭据、加密有关的尤其要想清楚）、`clipboard.rs`、`audio.rs`、`input.rs`，桌面端的 `rdp.rs` 和测试 `tests/rdp.rs`。
7. **验**：`scripts/check.sh core desktop`。core 一档跑 rdp-core 的单元测试、clippy、WASM 编译检查和守则检查（会查实际编译的依赖里有没有 aws-lc）；desktop 一档跑 `tests/rdp.rs`：本机起一个用 `ironrdp-acceptor` 搭的假 RDP 服务器，走真实连接路径，其中两条是安全测试，「证书没通过时一个字节的凭据都没发出去」和「拿着记录过的证书、没有私钥的冒充者在 TLS 这一步就失败」，这两条挂了不能交付。这两档不用 test-sshd。再跑 `scripts/check.sh deny`（安全公告、协议）。
8. **复查和 IronRDP 有关的坑**：[pitfalls.md](pitfalls.md) 里搜「IronRDP」「ironrdp」「sspi」：不用 `ironrdp-tls` 的原因（它修好了也别换回去，换的话先重跑上面的冒充测试）、`Config` 和 `Credentials` 一打印就是明文密码、`ironrdp-server` 能不能用了、macOS 上 sspi 带进来的包。坑没了就删掉那一条，有新坑当次写进去。
9. **真机连一次**：连所有者家里那台 Windows 之前先问他；看画面、点鼠标、打字、⌘C 和 ⌘V、调窗口大小、声音、断网重连、证书确认（Windows 密码由所有者自己输入）。
10. **交付**：用户看不出变化的，在汇报里说清楚升了什么就行；修了用户能碰到的问题或加了功能的，照常在 `CHANGELOG.md` 记一行。

## 在代码里找东西

### 一个功能从界面到 Rust

以“开始监控”为例，换成别的功能照做：

1. **接口**：`packages/ui/src/types.ts` 里找方法（`watchMonitor`）。
2. **三个实现**：`grep -n "watchMonitor" apps/desktop/src/tauri-backend.ts apps/web/src/wasm-backend.ts packages/ui/src/mock/mock-backend.ts`
3. **桌面端命令名**：tauri-backend.ts 里调的是 `call('ssh_monitor_start', …)` 或 `invoke('…')`。
4. **Rust 命令**：`grep -rn "fn ssh_monitor_start" apps/desktop/src-tauri/src`，在 `commands.rs`；新命令还要登记到 `lib.rs` 的 `generate_handler!`。
5. **会话层和内核**：命令调 `session.rs` 的 `SessionManager`，再进 `crates/ssh-core`（监控在 `monitor.rs`，SFTP 在 `sftp.rs`，连接、终端、执行命令在 `lib.rs`；认证、网络、编码、报错文字等各有单独的文件，`ls crates/ssh-core/src` 看）。
6. **网页端那条线**：wasm-backend.ts 调 `crates/ssh-wasm/src/lib.rs` 导出的方法，再进同一个 ssh-core。

反过来从 Rust 找界面：命令名在前端是同一个字符串，`grep -rn --exclude-dir={node_modules,dist,target} "ssh_monitor_start" apps packages`。搜索时一定排除这三个目录，不然会扫进打包产物，输出几十 KB。

### 改某样东西去哪找

| 想改 | 先看 | 怎么搜 |
|---|---|---|
| 某块界面 | 界面上的中文文字是最好的线索 | `grep -rn "快速连接" packages/ui/src/components` |
| 颜色 | `packages/ui/src/styles/base.css` 的变量，含义见下表；**改一个颜色常常要改好几处**（[pitfalls.md](pitfalls.md#颜色要一起改的几处)） | `grep -rn "var(--muted)" packages/ui/src/styles` 看谁在用 |
| 终端分屏（两个标签并排） | 并排状态在 `packages/ui/src/core/session-manager.ts`（`pair`、`unpair`……），并排列表等纯函数在 `core/split-view.ts`，界面 `components/SplitView.tsx`；两块之间拖文件在 `components/panels/use-move-drag.ts` 和 `core/file-drag.ts` | 规格 `docs/specs/split-view.md` |
| 终端配色、背景预设、字体 | `packages/ui/src/core/terminal-appearance.ts`；字体列表在 `core/fonts.ts`，桌面端列本机字体在 `apps/desktop/src-tauri/src/fonts.rs` | |
| `clear` 保留之前的内容、清空终端内容、终端右键菜单 | `packages/ui/src/core/terminal-clear.ts`；右键菜单在 `components/terminal/TerminalView.tsx`，快捷键和按键文字在 `core/platform.ts`；说明见 [compatibility.md](compatibility.md#终端显示) | |
| 某个区域的样式 | `packages/ui/src/styles/` 下同名文件（`ls packages/ui/src/styles` 看） | 组件里的 `className` 搜到 CSS |
| 快捷键、按键文字、拖动区域 | `packages/ui/src/core/platform.ts`；文件区的快捷键是其中的 `fileKeyAction` | |
| 列表多选（连接管理器、文件区） | `packages/ui/src/core/selection.ts`；文件区按住拖动连选是 `components/panels/use-drag-select.ts` | |
| 文件区上传（选文件、拖进来、同名判断） | `packages/ui/src/core/upload-items.ts` + `core/file-browser.ts` 的 `upload` | |
| 文件区剪切、复制、粘贴、移动 | 剪贴板、副本起名、能不能放、同名提示在 `packages/ui/src/core/file-clipboard.ts`；执行在 `core/file-browser.ts` 的 `moveMany`、`copyMany`；拖到文件夹上是 `components/panels/use-move-drag.ts`，「移动到…」是 `MoveDialog.tsx`；服务器上的复制脚本在 `crates/ssh-core/src/remote_cmd.rs`；规格 [file-ops.md](../specs/file-ops.md#移动和复制2026-12-08) | |
| 本地保存的设置和数据 | `packages/ui/src/core/storage.ts` 的 `PersistentStore`；全部清单见 [data.md](data.md) | `grep -rn "new PersistentStore" packages/ui/src` |
| 连接列表、最近连接、快捷命令、历史 | `packages/ui/src/core/*-store.ts` | `ls packages/ui/src/core` |
| 云同步 | 引擎 `packages/ui/src/core/sync/`，界面 `components/sync/`，加密 `crates/vault/src/sync.rs`，桌面端命令 `apps/desktop/src-tauri/src/sync.rs`，服务 `services/sync/`；规格 [docs/specs/sync.md](../specs/sync.md) | 新加一种要同步的数据：在引擎里加集合适配器 |
| 会话、标签、监控数据怎么流动 | `packages/ui/src/core/session-manager.ts` | |
| 主机密钥校验 | 校验在 `crates/ssh-core/src/known_hosts.rs`；记录存取在 `packages/ui/src/core/known-hosts.ts`；确认框是 `components/common/Dialogs.tsx` 的 `HostKeyDialog` | `grep -rn --exclude-dir={node_modules,dist,target} "HostKeyProblem" crates apps packages` |
| 心跳、断线原因 | `crates/ssh-core/src/lib.rs` 的 `ConnectConfig` 和 `Client::disconnected` | |
| 终端回压 | `crates/ssh-core/src/flow.rs` + `packages/ui/src/core/output-ack.ts` | |
| 连接参数（超时、心跳、算法） | 内核 `crates/ssh-core/src/lib.rs` 的 `ConnectConfig`（心跳默认 15 秒 × 3，握手、认证的时限）和 `Connection::connect`；TCP 和每个地址的时限在 `crates/ssh-core/src/net.rs`；网页端在 `crates/ssh-wasm` 里开 WebSocket。界面“高级”页的心跳、终端类型、编码经 `core/connect.ts` 的 `connectSettings` 进连接参数；跳板机、代理只保存、不生效 | `grep -rnE "ConnectConfig|timeout|keepalive" crates/ssh-core/src` |
| 旧加密算法（按服务器允许） | 追加哪些、认出“开了就能连”、用到了哪些在内核 `crates/ssh-core/src/legacy.rs`（`ConnectConfig::legacy_algorithms`）；弹框在 `components/common/Dialogs.tsx`，状态栏标签在 `components/StatusBar.tsx`（[legacy-algorithms.md](../specs/legacy-algorithms.md)） | `grep -rn "legacyAlgorithms" packages/ui/src apps` |
| 报错文字（中文说明） | 连接、SSH 协议、本机读写的错误翻译在 `crates/ssh-core/src/text.rs`；认证的在 `auth.rs`；服务器给的文字先过 `text::untrusted`（日志、报错）或 `text::untrusted_multiline`（二次验证的提示） | `grep -rn "fn describe_" crates/ssh-core/src` |
| 二次验证（键盘交互认证） | 内核 `crates/ssh-core/src/auth.rs`；桌面端转交提问在 `apps/desktop/src-tauri/src/session.rs` 的 `forward_questions`；界面的弹框是 `Dialogs.tsx` 的 `VerifyDialog`，接线在 `session-manager.ts` 的 `setKeyboardInteractivePrompt`；假后端的主机名含 `otp` 能触发 | `grep -rln --exclude-dir={node_modules,dist,target} "KeyboardInteractive" crates apps packages` |
| 终端的字符编码 | `crates/ssh-core/src/charset.rs`（`encoding_rs`） | |
| 导入导出 | `packages/ui/src/core/importers/<来源>.ts`，样例在 `__fixtures__`，测试在 `__tests__`；快捷命令的导入在 `importers/commands/`（规格 [command-import.md](../specs/command-import.md)）；一键导入查的默认位置在 `apps/desktop/src-tauri/src/local_import.rs` | 新来源照现有的抄一份，补样例和测试；有固定配置位置的，在位置表里加一行 |
| 窗口大小、标题栏、红绿灯 | `apps/desktop/src-tauri/tauri.macos.conf.json`（Mac 专属）、`tauri.conf.json`（共用）；编辑器、连接管理器、「AI 接入」这几个独立窗口是 Rust 建的，在 `apps/desktop/src-tauri/src/windows.rs`；前端按窗口标签决定显示哪个界面（`apps/desktop/src/main.tsx`） | |
| 菜单栏（Mac 的中文菜单栏，以后 Windows 的「≡」菜单） | 有哪些项、各项在当前窗口和标签下能不能用、快捷键和网页按键谁来做（`MENU_KEY_ROUTING`）在 `packages/ui/src/core/app-menu.ts`；Rust 建菜单、套用各窗口报上来的状态、把单击发给在前面的窗口在 `apps/desktop/src-tauri/src/menu.rs`；系统自带项要显示中文靠 `apps/desktop/src-tauri/Info.plist`（[pitfalls.md](pitfalls.md#系统自动加的菜单项关于面板是英文2026-12-10)） | `grep -rn --exclude-dir={node_modules,dist,target} "menu_state" apps packages` |
| 标签移到小窗、放回、拖出拖回、跨窗口拖文件 | 规格 [tab-windows.md](../specs/tab-windows.md)。界面：打包和恢复 `packages/ui/src/core/session-move.ts`，小窗界面 `components/session-window/SessionWindowApp.tsx`（等包、关窗口的逻辑在 `core/session-window.ts`），标签拖出 `core/tab-drag.ts` 和 `components/TabBar.tsx`，接别的窗口拖来的文件 `components/panels/FileDragReceiver.tsx`；会话总表、窗口间消息见上面「运行时约定」。Rust：建小窗、转交包、备用小窗 `apps/desktop/src-tauri/src/session_windows.rs`，出口 `outlet.rs`，收件箱 `window_msg.rs`，拖出拖回 `tearoff.rs`，跨窗口拖文件 `file_drag.rs`，读指针和屏幕坐标换算 `pointer.rs`（只写了 Mac 的） | `grep -rn --exclude-dir={node_modules,dist,target} "session_window_" apps packages` |
| 窗口权限（拖动等） | `apps/desktop/src-tauri/capabilities/` 下一个窗口一份：`default.json` 是主窗口，`editor.json` 是编辑窗口，`manager.json` 是连接管理器，`ai.json` 是「AI 接入」窗口，`session.json` 是会话小窗（只列它用到的核心权限，不用 `core:default`；有单元测试核对） | |
| 几个窗口之间同步本地数据 | `packages/ui/src/core/storage.ts` 的 `connectStorageSync`，桌面端在 `apps/desktop/src/main.tsx` 接上（Tauri 事件 `store-sync`），规格 [docs/specs/manager-window.md](../specs/manager-window.md) | |
| 双击远程文件编辑 | 主窗口这头 `packages/ui/src/core/remote-edit.ts`，编辑窗口这头 `core/editor-docs.ts`，界面 `components/editor/`（CodeMirror 的配置在 `setup.ts`），规格 [docs/specs/remote-edit.md](../specs/remote-edit.md) | |
| 编辑器的语法颜色、按文件名猜语法 | `packages/ui/src/styles/editor.css` 的 `--ed-*`、`packages/ui/src/core/edit-language.ts` | |
| AI 接入（外部 AI 通过 EverShell 使用服务器） | 规格 [docs/specs/ai-channel.md](../specs/ai-channel.md)。转接模式（`EverShell mcp`）在 `apps/desktop/src-tauri/src/mcp.rs`，本机套接字在 `ai_channel.rs`（只转交），文件工具在服务器那一头的读写在 `ai_files.rs`；闸门、确认、操作记录在 `packages/ui/src/core/ai-channel.ts`，哪些服务器允许 AI 用在 `core/ai-allow.ts`，设置和记录的存储在 `core/ai-store.ts`，判断命令跑完的标记和输出截取在 `core/ai-shell.ts`，AI 标签页接在 `session-manager.ts` 上；「接入方法」里的命令怎么拼在 `core/ai-setup.ts`；界面在 `components/ai/`（桌面端是独立窗口 `AiAccessApp`，和主窗口之间的消息在 `core/ai-link.ts`；网页端是弹窗），确认弹框在 `Dialogs.tsx` 的 `aiConfirm`；每台服务器上次连接的结果在 `core/connect-status.ts` | `grep -rn --exclude-dir={node_modules,dist,target} "aiChannel\|7797" apps packages` |
| 远程桌面（RDP） | 规格 [docs/specs/remote-desktop.md](../specs/remote-desktop.md)，分层见上面[远程桌面](#远程桌面rdp2026-12-10)。内核 `crates/rdp-core/src`：连接和收发 `session.rs`、TLS 配置 `tls.rs`、证书 `cert.rs` 和 `known.rs`、按键鼠标 `keymap.rs` 和 `input.rs`、剪贴板 `clipboard.rs`、声音 `audio.rs`、断开原因 `exit.rs`；桌面端 `apps/desktop/src-tauri/src/rdp.rs`、本机剪贴板 `clipboard.rs`；界面逻辑 `packages/ui/src/core/rdp/`（入口 `controller.ts`），显示在 `components/rdp/`，连接弹窗 `components/manager/RdpConnectionDialog.tsx`；连接设置的默认值和检查在 `core/hosts-store.ts` 的 `normalizeRdp`，证书那种 known_hosts 行在 `core/known-hosts.ts` 的 `rdpCertLine`；快捷键（全屏）在 `core/platform.ts`；假后端 `packages/ui/src/mock/mock-rdp.ts` | `grep -rln --exclude-dir={node_modules,dist,target} "rdp_connect" apps packages` |
| 密码和私钥存哪 | `apps/desktop/src-tauri/src/secrets.rs` + `crates/vault`，规则见需求文档 3.5；私钥库（导入一次、多台服务器共用）的清单在 `packages/ui/src/core/key-library.ts`，规格 [key-library.md](../specs/key-library.md) | |
| 打包、签名 | `scripts/build-mac.sh`、`tauri.macos.conf.json` 的 `signingIdentity` | |

### 颜色变量

在 `packages/ui/src/styles/base.css`，浅色一组、深色两组（见上面的坑）。界面还在改，变量会增减，**以 base.css 为准**，用 `grep -n "^ *--" packages/ui/src/styles/base.css` 看全部。主要的几个：

| 变量 | 用途 |
|---|---|
| `--text` / `--muted` | 主文字 / 次要文字（说明、占位符、表头） |
| `--strip` | 标签栏底色（改它要同步 `terminal-appearance.ts` 的 `STRIP_COLORS`） |
| `--bar`、`--side`、`--content`、`--sheet` | 背景层级：表头和工具栏、侧栏、主内容区、弹出的面板 |
| `--line` / `--line2` | 分隔线：明显的 / 浅的 |
| `--accent` | 强调色（选中、主按钮） |
| `--ok`、`--warn`、`--danger` | 状态色：正常、警告、危险 |

改了设计稿里有的颜色值，在 [docs/design/README.md](../design/README.md) 的“正式界面和设计稿的差异”里记一条。

## 约定

- 弹窗、确认框用 `packages/ui/src/components/common/Dialogs.tsx`，菜单用 `Menu.tsx`，分段控件用 `Segmented.tsx`，开关用 `Switch.tsx`，图标在 `Icons.tsx`。新做之前先看这里有没有（`ls packages/ui/src/components/common`）。
- 模态窗都用 `Modal.tsx`，它打开时登记在 `core/modal-stack.ts`：有模态窗开着时，关闭标签的快捷键改为关掉最上面的模态窗（同 Esc），新建标签、搜索、连接管理器、切标签、复制会话、清空终端内容的快捷键不作用于后面的标签；新显示的终端不抢焦点（不然密码框里输的字会进终端），模态窗全部关掉后焦点没处去时还给当前终端。不经过 `Modal.tsx` 做的模态窗没有这些保护。
- 按钮的悬停说明写在 `data-tip` 上（`Tooltip.tsx` 负责显示），不要用 `title`，原因见 [pitfalls.md](pitfalls.md#系统的-title-悬停提示在-mac-桌面端靠不住2026-10-23)。
- 注释和界面文字用中文；注释只写“为什么”，不复述代码在做什么。
- 生成的文件不手改：`crates/ssh-wasm/pkg/` 下除了 `package.json` 都是 `scripts/build-wasm.sh` 生成的。
