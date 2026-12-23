# 远程桌面（RDP，连 Windows 桌面）

> 2026-12-09 起草。界面五处都已定（放在标签页、工具栏方案 C、新建入口按钮带下拉、证书照 SSH、声音第一版就做）；数据格式和新依赖所有者已批准。2026-12-10 施工完成，在分支 `worktree-remote-desktop` 上交给所有者试用，等真机实测。
> 标签拖成独立窗口是同时做的另一件事，规格在 [tab-windows.md](tab-windows.md)。

## 问题

所有者要在 EverShell 里直接连 Windows 桌面（[todo](../todo.md) 2026-11-28 提出，2026-12-09 说现在做，原本排在 M4，[requirements.md](../requirements.md) 第 3.2 节）。现在连接清单里已经有 `proto: 'rdp'` 这个值（FinalShell、导出文件里带过来的），但界面建不了、也连不了。

第一版要做到：在正式版里连上一台 Windows 桌面，看画面、点鼠标、打字、和 Mac 之间复制粘贴文字。

第一版也把远程电脑的声音放到本机（所有者 2026-12-09 定）。

**不做**（以后有需要再加，每条都不堵死）：VNC、RD 网关、文件和磁盘映射、打印机、多显示器、麦克风、智能卡、USB 转发、RemoteApp。H.264 起初也不做，2026-12-17 加上了（见「画面」的编码）。

## 方案

### 用 IronRDP，当依赖用

RDP 协议用 Devolutions 开源的 IronRDP（Rust，MIT 或 Apache-2.0 双协议），从 crates.io 当依赖引入，不复制代码进仓库（[licensing.md](../handbook/licensing.md#依赖的协议)）。NLA（CredSSP）用同一家的 `sspi`。

放弃的方案：

- **调起系统的远程桌面程序**（meatshell 以前的做法）：Mac 上没有自带的，要另装微软的 Windows App；画面不在 EverShell 里，网页版也做不了。
- **FreeRDP**：C 写的，功能最全，但要跟着应用打包、签名一串 C 动态库，编不成 WASM，网页版用不了。
- **IronRDP 自带的网页端（`ironrdp-web`）和参考客户端（`ironrdp-client`）**：网页端只支持 RDCleanPath 代理（见「网页版以后怎么接」）；参考客户端的 rustls 组合写死了 aws-lc-rs。只用底层的子包。
- **自己写 RDP 协议**：量太大。

参考项目 meatshell 2026-12-04 起也改成内嵌 IronRDP、画在标签页里，要点收在下面各节的「借鉴」。它的证书一律放行，我们不照做（见「证书」）。

所有者还让看了 RustDesk（2026-12-09，源码 3f009d1）：它走自己的协议、要在对方电脑上装它，不能代替 RDP；协议是 AGPL-3.0，[licensing.md](../handbook/licensing.md#依赖的协议) 不允许，只借思路、不抄代码。借来的做法在下面各节标「借鉴 RustDesk」。

### 分层

```
packages/ui（界面 + core 逻辑，三个平台共用）
   │  只通过 types.ts 的 RdpPlatform 要平台能力
   ├─ 桌面端 apps/desktop/src-tauri/src/rdp.rs ── TCP + TLS ──▶ crates/rdp-core
   ├─ 网页端（M3）crates/rdp-wasm ── WebSocket 中转 + 浏览器里的 TLS ──▶ crates/rdp-core
   └─ 假后端 packages/ui/src/mock：画一张假桌面，?mock 预览用
```

- **内核 `crates/rdp-core`（新）**：连接流程、证书指纹、画面解码、键盘鼠标、剪贴板文字。IronRDP 的连接和会话部分本身不碰网络（只吃字节、吐字节），内核只要一条字节流和一次「把这条流升级成 TLS」，所以能编成 WASM，守跨平台守则第 2 条；加进 `scripts/check.sh` 的 core 一档。
- **桌面端 `apps/desktop/src-tauri/src/rdp.rs`**：开 TCP（复用 `ssh-core` 的 `connect_tcp`）、做 TLS（rustls，加密后端用 ring，[pitfalls.md](../handbook/pitfalls.md#加密后端只能用-ring不能用-aws-lc-rsm0)），Tauri 命令只做薄包装。
- **界面**：`types.ts` 加可选的 `SshBackend.rdp`（`RdpPlatform`）；状态和按键换算放 `core/`，画面和工具栏放 `components/rdp/`。

### 网页版以后怎么接（M3）

需求第 5 节原来写的是「IronRDP 网页端对中转有特殊要求（RDCleanPath）」：RDCleanPath 是让代理替浏览器和 Windows 做 TLS，代理因此能看到登录以后的全部画面和按键（密码在 CredSSP 里另有一层加密，代理拿不到原文），和「中转不可信」的原则冲突。

改为：TLS 也在浏览器里做（rustls + ring，ring 已经能编成 WASM），中转照旧只搬字节，用现有的 `services/relay-*`，不用改，也看不到画面和密码。这样 `rdp-core` 里不能假设 TLS 由别人做，桌面端和网页端走同一个「升级成 TLS」的口子。上游没有现成的这种网页胶水，M3 时自己写；开工时实测 WASM 包的体积和速度，不行再讨论退回 RDCleanPath。

### Windows 版以后怎么接（M6）

桌面端同一套代码。要注意的只有键盘：Windows 上没有 ⌘，「⌘ 当作 Ctrl」这项在 Windows 上不显示（按键文字照旧走 `core/platform.ts`）；Windows 自己会拦下 Win 键、Alt+Tab 这类组合，到时再看要不要像 mstsc 那样在全屏时抢过来。

## 新依赖（要所有者批准）

按 [architecture.md](../handbook/architecture.md#加依赖的门槛) 的门槛逐条查过（2026-12-09；在会话的临时目录里建了一个只引这些包的空项目，实际编过一遍）：

| 放在哪 | 包 | 版本 |
|---|---|---|
| `crates/rdp-core`（要能编成 WASM） | `ironrdp-connector`、`ironrdp-session`、`ironrdp-graphics`、`ironrdp-pdu`、`ironrdp-cliprdr`、`ironrdp-rdpsnd`、`ironrdp-displaycontrol`、`ironrdp-svc`、`ironrdp-dvc`、`ironrdp-input`、`ironrdp-async` | 0.12 / 0.13 / 0.11 / 0.11 / 0.9 / 0.11 / 0.10 / 0.10 / 0.10 / 0.9 / 0.12 |
| 桌面端 | `ironrdp-tokio` | 0.12 |
| `crates/rdp-core` 的 TLS | `rustls`（关掉默认特性，只开 `ring`、`std`、`tls12`） | 0.23 |

它们会带进 `sspi`（NLA，2026-12-16 起 0.24）、`picky`（证书解析）、RustCrypto 家族（`rsa`、`sha2`、`md4` 等）。

**不用 `ironrdp-tls`**（2026-12-09 施工时查出）：它的「接受任何证书」模式连握手签名也不校验（`NoCertificateVerification` 的 `verify_tls12_signature`、`verify_tls13_signature` 直接放行），中间人拿着真服务器公开的证书就能冒充，指纹比对形同虚设；它还会按环境变量 `SSLKEYLOGFILE` 把 TLS 密钥写进文件。所以 TLS 自己做：`rdp-core` 里写一个证书校验器，证书链一律放行（改由指纹 TOFU 把关），握手签名照常用 ring 校验；不设 key_log；关掉会话恢复；加密后端显式指定 ring，不靠进程默认值。

1. **WASM**：`rdp-core` 那一组按 `wasm32-unknown-unknown` 编译通过（要给 `getrandom` 0.2/0.3/0.4 都打开浏览器随机数特性，0.4 是新出现的）。
2. **不拉 aws-lc-rs**：实际编译的依赖图里没有 aws-lc-rs，只有 ring。但 `Cargo.lock` 里**会出现** `aws-lc-rs` 这一项：`sspi` 默认打开 `rustls?/aws-lc-rs` 这种「弱依赖特性」，Cargo 生成锁文件时会把它算进去，实际并不编译（Cargo 的已知行为）。`scripts/check-guards.sh` 现在是直接在 `Cargo.lock` 里找 `aws-lc`，会误报，要改成看实际编译的依赖图（`cargo tree -e normal,build --target all`），WASM 编译检查照旧兜底。
3. **协议**：ironrdp-*、sspi、picky 都是 MIT OR Apache-2.0；ring 是 Apache-2.0 AND ISC；和 GPL-3.0-or-later 兼容。
4. **维护**：仓库很活跃（2026 年每月几十到几百个提交，Devolutions 和 Teleport 在维护），没有安全公告。但全是 0.x，一年约 6 批破坏性改动：**版本钉死**（`=x.y.z`），只在有安全修复或要用新功能时升级，升级当成一次单独的改动来做。用到 IronRDP 的代码都收在 `crates/rdp-core` 和桌面端的 `rdp.rs` 里，升级只动这两处：改版本号、修编译错误、跑测试、真机连一次；不涉及数据迁移。
5. **安全隐患**（2026-12-16 已解决：IronRDP 0.13 这一代的 `sspi` 0.24 改用 `rsa` 0.10.0 正式版）：`sspi` 0.23 锁死了 `rsa 0.10.0-rc.18`，这个版本在 RUSTSEC-2023-0071（Marvin，用私钥解密时的时序泄露）的影响范围内。客户端不持有 RSA 私钥，NTLM 也不用它解密，判断不受影响【推】；记进 [security.md](../handbook/security.md) 的已知缺口，`sspi` 换到 `rsa` 正式版后跟进。
6. **顺带进来、用不到的**：`sspi` 带的智能卡支持（`winscard`、`cryptoki`，只在用到时才去加载系统库）、Mac 上的 `async-dnssd`（找域控用，链接系统自带的 dns_sd）。编译通过，体积上可以接受，不另外处理。
7. **体积**：参考：功能全得多的 `ironrdp-agent`（含声音）Mac 安装包约 6 MB。2026-12-10 实测：正式版 `EverShell.app` 从约 21 MB 涨到约 29 MB，多出的约 8 MB 几乎都在 Rust 程序本身（IronRDP、sspi、picky 和它们带的加密库）；同一次还合进了主线的小改动，可忽略。
8. **要求的 Rust 版本**：1.94、edition 2024，现在用的 1.99.1，满足。

**不用的**：`ironrdp-client`（aws-lc）、`ironrdp-cliprdr-native`（已发布的版本没有 Mac 后端，Mac 后端还没发布、也没实测过，自己经界面接剪贴板）、`ironrdp-rdpsnd-native`（声音的播放用 cpal，Opus 还要编 C 库；我们改在界面里用 WebAudio 播放）、`ironrdp-egfx` 自带的 OpenH264 解码（要 C 库，有专利问题；2026-12-17 起改用系统自带的解码器，所有者批准加 `objc2-video-toolbox`、`objc2-core-media`、`objc2-core-video` 三个绑定）、`ironrdp-mstsgu`（网关）、`ironrdp-rdcleanpath`、`sspi` 的 `network_client`（会拉进 aws-lc-rs；Kerberos 先不做，用不到）。

界面这边不加新的 npm 包（画面用浏览器自带的 `<canvas>`，声音用浏览器自带的 WebAudio）。

## 数据格式（要所有者批准）

### 连接

远程桌面连接和 SSH 连接存在同一份连接清单里（`evershell.hosts.v1`），`proto: 'rdp'`，`port` 默认 3389，`user` 是 Windows 用户名，`auth` 固定为 `password`，`keyId`、`advanced`、`forwards` 不用（照旧存默认值）。远程桌面独有的设置放在一个新的可选字段 `rdp` 里：

```ts
interface RdpOptions {
  /** 域，选填；空字符串表示不填 */
  domain: string;
  /** 分辨率：跟随窗口大小，或固定 */
  size: 'window' | 'fixed';
  /** 固定分辨率时的宽高 */
  width: number;
  height: number;
  /** 和本机共享文字剪贴板，默认开 */
  clipboard: boolean;
  /** 声音：在本机播放（默认）/ 不播放 */
  audio: 'local' | 'off';
  /** ⌘ 当作 Ctrl，默认开（只在 Mac 上有意义） */
  cmdAsCtrl: boolean;
  /** Windows 的缩放（百分比），默认 100（2026-12-17 加） */
  scale: number;
  /** 画质，默认 smooth（2026-12-17 加） */
  quality: 'smooth' | 'quality';
}
```

- **不升格式版本。** 只多一个可选字段，老版本读到时原样保留（`normalizeHosts` 和同步的 `parseServer` 都是先展开原记录再补字段），也不会把整份连接清单变成只读。没有 `rdp` 字段的远程桌面连接按默认值补齐。
- **老版本的已知问题**：老版本会把远程桌面连接当成 SSH 去连 3389 端口，报握手失败，不会损坏数据。所有者的几台电脑都升级后就没有这个问题。
- **云同步**：照旧按条同步（`server` 集合），不用改。
- **导出文件**（`evershell-connections` v1）：导出时带上 `rdp`；导入时只认上面这几个字段，逐个检查类型和范围（[data.md](../handbook/data.md#导入导出)）。
- **从 FinalShell 导入**：现在跳过它的远程桌面连接，改成一并导入。FinalShell 的 `conection_type` 是 100 时为 SSH、101 时为远程桌面（多个开源导入工具的代码注释一致，2026-12-09 查）；`host`、`port`、`user_name`、`password`（解密后进保险箱）、`description`、`parent_id` 和 SSH 记录同名。101 以外的其他类型照旧跳过并说明。其他来源（MobaXterm、Xshell 等）的远程桌面连接这次不导入。

### 密码

Windows 密码和 SSH 密码一样，只存在保险箱里，条目名照旧是 `<服务器 id>.password`（[security.md](../handbook/security.md#红线) 第 1 条）。不进连接清单、日志、报错、导出文件。没存密码时弹和 SSH 一样的密码框。

### 证书记录

见下一节。存在保险箱现有的 `known_hosts` 条目里，和 SSH 的主机密钥放一起，云同步跟着现有的 `known-host` 集合走，不用加新集合。

## 证书（安全的关键）

### 为什么要校验

Windows 开远程桌面时默认用自己签发的证书，浏览器那套「证书机构」验不了。不校验的话，网络中间人可以冒充那台电脑：

- 服务器开了 NLA（Windows 默认开）：CredSSP 会把服务器的公钥绑进去，转发型的中间人拿不到明文密码；但要是中间人自己就是一台 RDP 服务器（不转发、直接冒充），用户会把密码交给它。
- 服务器没开 NLA（老系统、xrdp）：密码在 TLS 里发，TLS 的另一头是谁全靠证书，不校验就等于把密码交给中间人。

所以照 SSH 的主机密钥来（所有者 2026-12-09 定）：**第一次问、记住、变了拦下**，并且**在发送密码之前**完成。

### 做法

- TLS 握手时证书链不校验、握手签名照常校验（见「新依赖」里不用 `ironrdp-tls` 的原因），握手后取服务器证书。内核在 CredSSP 开始之前算证书的 SHA-256 指纹，交给界面校验；没通过就中止，报「证书未记录」或「证书已改变」，界面弹框问用户（设计稿第 4 块），用户接受后重连。
- **记录格式**：在 `known_hosts` 里加一种自己的行，`[主机]:端口 x-rdp-cert-sha256 <指纹的 base64> <证书到期日>`。主机名写法和 SSH 一样（`[host]:port`），最后一段是注释。SSH 的校验遇到不认识的类型会跳过这一行（`crates/ssh-core/src/known_hosts.rs` 解析公钥失败就 `continue`），互不影响；导出给 OpenSSH 用时，OpenSSH 也会跳过不认识的类型。
- **弹框**：没记录过 → 「取消 / 接受并保存 / 仅本次接受」；记录过但变了 → 「取消 / 已核实，更新证书」，没有「继续」（[security.md](../handbook/security.md#红线) 第 7 条）。弹框显示指纹和证书上的名字（服务器给的文字，先清掉控制字符）。
- **Windows 会定期自己换证书**：它的自签证书过期后会自动重新生成（连密钥一起换），所以每隔一段时间会出现一次「证书已改变」。记录里存了原证书的到期日，原证书已经过期时，弹框里加一句「原证书已于某日过期，可能是 Windows 自动更换了证书」，按钮不变，仍要用户确认。实测所有者那台 Windows 11 的证书有效期正好半年（2026-12-08 至 2027-06-09），也就是大约每半年弹一次。
- **只接受本次**：和 SSH 的 `trustOnce` 一样，这一行只在这次连接（含重连）里有效。
- 证书名字对不上一律不管，只认指纹：Windows 的自签证书本来就对不上名字，管了只会让用户习惯性点「继续」。

### NLA

- 默认要求 NLA（Windows 默认开），这样连接还没建好就能知道密码对不对，不用先显示 Windows 的登录界面。
- 服务器不支持 NLA 时照样能连（证书已经校验过），不另外问。
- Kerberos 先不做（要连域控、要自己实现 sspi 的网络客户端），NLA 用 NTLM；加了域的电脑用 NTLM 也能登录。
- 借鉴 meatshell：CredSSP 不支持 TLS 会话恢复，TLS 连接器要关掉会话恢复。

## 画面

- **缩放以适应窗口**（默认，所有者 2026-12-17 改，分辨率要少动）：没设固定分辨率时，按连接那一刻的画面区域定分辨率，正好一比一；之后改窗口大小只缩放画面，分辨率不动。「原始大小」同样不动。
- **跟随窗口大小**（在「画面」菜单里选，只管这次会话；2026-12-17 以前是默认）：远程分辨率跟着标签大小变，用 `ironrdp-displaycontrol` 发调整请求，窗口拖动停下约 250 毫秒后再发（借鉴 meatshell，避免拖动时连发）。服务器没开这条通道时退回「缩放以适应窗口」，不重连。连接时要的分辨率服务器不一定照办，连上后对不上就再按画面区域调一次（只调一次，不反复要）。
- **缩放**（所有者 2026-12-17 定）：分辨率按物理像素要（Mac 的 Retina 屏是窗口大小的 2 倍），Windows 的缩放由用户在「画面」菜单里选 100% / 125% / 150% / 175% / 200%，默认 100%，按连接记住，连着时改马上生效。以前是自动报 `devicePixelRatio` × 100%（Retina 上 200%），所有者觉得内容太大：他的 Windows 本机就是 100%。连接时填进 `desktop_scale_factor` / `device_scale_factor`，调分辨率时随 displaycontrol 一起发。`device_scale_factor` 只能是 100 / 140 / 180：比例低于 120 报 100，120～159 报 140，160 及以上报 180。
- **画质两档**（所有者 2026-12-17 定：切换画质不能改分辨率）：「流畅优先」（默认）允许 Windows 用 H.264；「画质优先」不报 H.264，Windows 用 RemoteFX 渐进编码和 ClearCodec，字和颜色最准。用不用 H.264 是连接时谈定的，连着时切换会自动重新连一次。按连接记住。当天早些时候做过三档，「流畅优先」把分辨率降到四分之三，所有者试过后去掉。
- **性能信息**（所有者 2026-12-17 定）：状态栏右边一直显示帧率、下载速度、延迟（试过画面右上角的小面板，所有者当天去掉，只留状态栏）。后端只给累计数（`rdp_stats`），界面每秒取一次算速率（`packages/ui/src/core/rdp/stats.ts`），标签不在前面时不取。延迟问系统要 TCP 的往返时间（macOS 的 `TCP_CONNECTION_INFO`）；画面静止时 Windows 不发画面，帧率就是 0。
- **画面怎么送到界面**：内核把画面解码到一整幅 RGBA 图（`DecodedImage`，`PixelFormat::RgbA32`，字节顺序正好是 canvas 要的），每批更新只把变了的矩形按原始字节经 Tauri 的 Channel 推给界面（同终端输出），界面 `putImageData` 画到 `<canvas>` 上。一批更新全部读完再推（借鉴 meatshell，避免撕裂）。
- **回压**：界面画完一批回执一次，没回执的超过一定量就先合并后面的脏矩形、不再推（同终端输出回压的思路），免得网慢时内存涨。
- **编码**：走图形通道（EGFX，`ironrdp-egfx`），没有 H.264 时 Windows 用 RemoteFX 渐进编码和 ClearCodec 发；H.264 用系统自带的解码器（Mac 是 VideoToolbox，`apps/desktop/src-tauri/src/h264.rs`，2026-12-17），宿主把解码器交给 rdp-core，没有解码器的平台不报支持；没有这条通道的服务器（xrdp 的一些版本）退回位图。2026-12-17 以前连接时没有报支持图形通道，Windows 一律退回位图，真机上整屏一格一格刷（[pitfalls.md](../handbook/pitfalls.md#远程桌面不报支持图形通道windows-就一小块一小块地刷2026-12-17)）。菜单动画、拖动窗口时显示内容都打开。借鉴 meatshell：对 xrdp 关掉批量压缩，它的压缩数据 IronRDP 解不对。
- **鼠标指针**：开服务器指针，远程发来的指针图形转成本机的 CSS 光标（不然指针会慢半拍）。
- **原始大小**：按屏幕的物理像素一比一显示，关掉平滑插值，字最清楚；缩放时才平滑（借鉴 RustDesk）。
- **改分辨率后的黑边**：借鉴 meatshell，xrdp 改完分辨率后发来的画面可能比请求的小，按实际大小重建画布。

## 键盘和鼠标

- 键盘发扫描码（按键的物理位置），用浏览器 `KeyboardEvent.code` 换算（对照 `ironrdp-viewer` 的 `keymap.rs` 做一张表），不管 Mac 上用的是什么输入法、键盘布局；中文由 Windows 那边的输入法处理。
- 「⌘ 当作 Ctrl」：开着时左右 ⌘ 都发 Ctrl，⌘C、⌘V、⌘A 就是 Windows 里的复制、粘贴、全选；关着时 ⌘ 发 Windows 键。⌥ 发 Alt，Ctrl 发 Ctrl。
- 应用自己的快捷键（关标签、切标签这类，`core/platform.ts`）在远程桌面有焦点时照旧生效，其余按键都交给 Windows。全屏时 Esc 交给 Windows，不退出全屏。
- 失去焦点（切到别的应用、别的标签）时把按着的键全部松开，不然 Windows 那边会以为 Ctrl 一直按着；松开时 Alt 补按一次再松开，免得 Windows 把单独松开的 Alt 当成激活菜单（借鉴 RustDesk）。
- 得到焦点时发一次同步事件，把本机大小写锁定、数字锁定的状态告诉 Windows（借鉴 RustDesk）。
- 鼠标：移动、左中右键、滚轮。借鉴 meatshell 的坑：移动时不带按键状态（xrdp 会当成松开，拖动一下就断）；按着键拖出画布时补发一次松开；双击时防止连两次。
- 「Ctrl+Alt+Del」按钮和标签右键菜单里的同名项发这组键；直接按 ⌃⌥fn⌫ 也行。

## 剪贴板

- 只做文字，双向。自己写 `ironrdp-cliprdr` 的后端，经界面读写本机剪贴板：界面走 `SshBackend.clipboard`，桌面端由 Rust 直接读写系统剪贴板（Mac 是 NSPasteboard，不弹网页的「粘贴」按钮，见 [pitfalls.md](../handbook/pitfalls.md#网页里读剪贴板系统先弹粘贴小按钮2026-12-09)）；网页端没有这项，用浏览器接口。Windows 复制 → 服务器通知「剪贴板变了」→ 取文字写进本机剪贴板。本机复制 → 界面去看本机剪贴板，变了就通知服务器。看的时机（2026-12-20 改，标准、高性能两种模式共用，`core/rdp/clipboard-watch.ts`）：画面挂上、得到焦点、窗口回到前台、在画面上按下鼠标或按键时，窗口在前台期间每秒再看一次；只靠「得到焦点」一个时机不可靠（[pitfalls.md](../handbook/pitfalls.md#本机复制的文字没有同步到远程只在画面得到焦点时读剪贴板不可靠2026-12-20)）。用浏览器接口读剪贴板的平台只在挂上和得到焦点时读。
- 防止来回打架（借鉴 RustDesk）：连接时记下本机剪贴板当时的内容作为基准，不把连接前就有的旧内容推过去；从 Windows 写进本机剪贴板的文字记一下，读本机剪贴板时发现还是它就不再传回去。
- 关掉「与本机共享剪贴板」时不开剪贴板通道。
- 服务器给的文字长度设上限（8 MB），超了不要。

## 声音

所有者定第一版就做。

- 连接时按 `rdp.audio` 决定开不开声音通道（`audio: 'off'` 时不开，Windows 那边照常处理）。
- 内核用 `ironrdp-rdpsnd` 收声音：向服务器只报 PCM（44.1 kHz、16 位、双声道）和 IMA ADPCM 两种格式，ADPCM 在内核里解成 PCM；不报 Opus、AAC（要 C 库或系统编解码器）。
- PCM 经同一条 Channel 推给界面，界面用 WebAudio 的 AudioWorklet 播放（回调里不分配内存），断档和丢弃积压处做约 5 毫秒的淡入淡出，免得咔哒声（借鉴 RustDesk）：攒约 100～200 毫秒再开始，网络抖动时宁可补静音也不让声音越拖越慢，积压超过约 1 秒就丢掉旧的追上来。服务器带来的时间戳按协议回执，Windows 靠它调节发送节奏。
- 网页版照做（WebAudio 在浏览器里一样能用）。浏览器要求先有用户操作才能出声：第一次点进远程桌面画面时再启动播放。
- 工具栏不加静音按钮，要静音在连接设置里选「不播放」（下次连接生效），或在 Windows 里调。【施工时看是否需要随时静音】

## 借鉴 RustDesk 加的四样（所有者 2026-12-09 选定）

- **断网自动重连**：只对网络类的断开（连接被重置、超时、读写出错）自动重连；密码不对、证书变了、被别人挤下线、Windows 那边注销这类不重连。间隔 1、2、4、8 秒，之后每 8 秒一次，最多 5 分钟。等待时画面停在最后一帧并变灰，中间显示「连接已断开，将在 N 秒后重新连接」和「立即重连」「取消」。重连时证书照常校验，变了就停下来问。只给远程桌面加，SSH 照旧。
- **以键盘方式输入剪贴板文字**：工具栏和标签右键菜单加一项，把本机剪贴板里的文字用 RDP 的 Unicode 键盘事件逐字打进 Windows，锁屏界面这类不能粘贴的地方也能用。最多 1000 个字符，换行按 Enter、制表符按 Tab 发送，超了提示不发。
- **工具栏横条能左右拖**：画面顶端的小横条可以沿顶边左右拖动，挡住远程画面上的东西时挪开；位置按连接记在本机（界面状态，不同步、不导出），工具栏在横条下方滑出。
- **状态栏显示已加密**：状态栏加一个锁的图标，单击或将指针悬停在上面时显示「连接已加密」、TLS 版本、是否用了网络级别身份验证、证书指纹，带「复制指纹」，方便和 Windows 那边核对。

## 界面

设计稿：<https://claude.ai/artifact/MLLPc2QAURk39rVZhVbKN5>（所有者私有）。已定：

- **放在标签页**，和 SSH 会话一样切换；切到远程桌面时左侧状态栏自动收起。
- **工具栏方案 C**：平时藏起来，画面顶端正中留一道小横条；指针停在那里约 0.3 秒滑出，离开约 1 秒后收回，路过不弹；全屏时跟在 macOS 菜单栏下面出来。内容：电脑名称、「画面 ▾」（画质、缩放、显示方式，2026-12-17 改；以前只有显示方式三项）、Ctrl+Alt+Del、全屏、断开 / 重新连接、编辑连接、图钉（钉住后一直显示）。
- **标签右键菜单**：重新连接、发送 Ctrl+Alt+Del、全屏、编辑连接、移到新窗口、关闭三项。没有「复制会话」（同一个 Windows 账号开第二个连接会把第一个挤掉）。
- **新建入口**：连接管理器的「新建连接」按钮带下拉（SSH 连接 / 远程桌面连接）；弹窗两页「常规」「显示与设备」。新标签页本来就没有「新建连接」按钮（只有快速连接和最近连接），远程桌面连接在最近连接里用显示器图标区分。
- 连接列表里远程桌面用显示器图标；双击在最近用过的那个窗口里新开标签。
- **用户名或密码不对时重新填写**（所有者 2026-12-17 选方案 A）：弹框「登录 <名称>」，带着刚才的用户名，可以改，焦点在密码上；输错再弹，取消停在失败。用新填的登录成功后，勾了「登录成功后记住」才把用户名写回连接记录、密码存进保险箱，输错的不存；快速连接没有这个勾选项。自动重连途中密码不对也弹。手动重连照常先试一次保存的密码。
- 证书弹框、密码框、连接中、断开：设计稿第 4 块；借鉴 RustDesk 的四样：设计稿第 6 块。
- 标签可以拖成单会话小窗，再拖回主窗口的标签栏合并（[tab-windows.md](tab-windows.md)）。

## 接口（草稿，施工时定）

- `types.ts`：`RdpPlatform { connect(opts, handlers): Promise<RdpSession> }`；`RdpSession` 有 `input(events)`、`resize(w, h)`、`clipboard(text)`、`ack(bytes)`、`close()`；`handlers` 收画面更新、指针、剪贴板、证书校验、断开原因。
- 桌面端命令：`rdp_connect`（Channel 推画面和事件）、`rdp_input`（二进制请求体）、`rdp_resize`、`rdp_clipboard`、`rdp_ack`、`rdp_close`、`rdp_connect_cancel`。
- 连接的时限照 SSH：域名解析 10 秒、TCP 每个地址 10 秒（复用 `connect_tcp`）、TLS 和 NLA 30 秒。
- 拖到别的窗口时要换推送的 Channel，并重推一整幅画面（[tab-windows.md](tab-windows.md)）。

## 怎么测

- 内核单元测试：证书指纹和 `known_hosts` 行的读写、按键换算表、画面矩形拆分、剪贴板文字转换和上限、ADPCM 解码。
- 假后端 + 网页版 `?mock`：界面的各种状态（连接中、证书弹框、断开、工具栏、全屏）深浅色各看一遍。
- 本机自动跑的 RDP 服务器：原打算用 xrdp 的 Docker 镜像，施工时改成测试程序里自带的假服务器（`apps/desktop/src-tauri/tests/rdp.rs`，基于 `ironrdp-acceptor`，只监听 127.0.0.1），不用装 Docker、不用另起服务，`scripts/check.sh desktop` 直接跑。桌面端测试走真实连接路径：TLS、发凭据前先认证书、冒充者拿着记过的证书也过不了 TLS 握手、密码错、画面和输入、服务器断开、连接中取消。假服务器也做 NLA 和图形通道（发未压缩的画面）；Windows 实际用的压缩编码只能在真机测。
- 真机：所有者家里那台 Windows 电脑（连之前先问所有者，并确认它开了远程桌面；Windows 家庭版不能被远程桌面连）。2026-12-09 查过：Windows 11 专业版，所有者已自己打开远程桌面，要求 NLA，从 Mac 经 Tailscale 能连到 3389 端口。登录用的是微软账号，并且开着「仅允许 Windows Hello 登录」，远程桌面要用微软账号的邮箱和密码（不是 PIN）；如果提示密码不对，可能要先在那台电脑上用密码登录一次【待实测】。测：看、点、打字、⌘C/⌘V、调窗口大小、声音、断网重连、证书首次和变更。Windows 密码由所有者自己输入。
