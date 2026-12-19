# 商业远控软件为什么好用，有哪些现成的代码可以用

> 调研日期 2026-12-18，接着 [2026-12-high-performance-alternatives.md](2026-12-high-performance-alternatives.md)。起因：所有者说 UU、向日葵、ToDesk 都很好用，要查它们是怎么做的、有没有现成的代码和算法。
> 只读调研，结论都有出处；标「营销口径」的只有厂商自述，标「未查实」的没有可靠出处。这是带日期的快照，不随代码改，提到的项目更新都快，用的时候现查。

## 决定手感的技术点（按影响大小）

1. **指针在本机画。** 被控端只发指针的形状和热点，主控端用系统自己的指针显示，位置零延迟。Chrome 远程桌面（`remoting/host/mouse_shape_pump.h`、`remoting/proto/control.proto` 的 `CursorShapeInfo`）、Parsec（SDK 的 `ParsecCursor`）、远程桌面协议（MS-RDPBCGR 的指针更新）、RustDesk（`CursorData`）、网易的两件专利（[CN113941141A](https://patents.google.com/patent/CN113941141A/zh)、[CN114125013A](https://patents.google.com/patent/CN114125013A/zh)）都这样做；只有游戏锁定鼠标（相对移动）时才把指针画进画面。Sunshine 把指针画进视频（`display_vram.cpp`），协议里没有形状这一项，这是「两个指针叠在一起、Windows 的跟着走」的来源。
2. **视频走 UDP，丢包不等重传。** 靠前向纠错、参考帧失效或帧内刷新恢复，不设或几乎不设缓冲。Parsec 离开 TCP 的理由（[官方博客](https://parsec.app/blog/a-networking-protocol-built-for-the-lowest-latency-interactive-game-streaming-1fd5a03a6007)）、Moonlight 的做法（`RtpVideoQueue.c`、`VideoDepacketizer.c`）、[NVENC 编程指南](https://docs.nvidia.com/video-technologies/video-codec-sdk/13.0/nvenc-video-encoder-api-prog-guide/index.html)、腾讯 START 的论文（[NSDI '26](https://www.usenix.org/conference/nsdi26/presentation/wang-jing)）。
3. **编码器按低延迟配置。** 固定码率、约一帧大小的缓冲、不用 B 帧、无限 GOP、画面从采集到编码不离开显存（NVENC 推荐表、[Parsec 技术说明](https://parsec.app/blog/description-of-parsec-technology-b2738dcc3842)）。
4. **码率跟着网络走。** 一发现排队就降码率，不让延迟积起来（Parsec、[Pudica，NSDI '24](https://www.usenix.org/conference/nsdi24/presentation/wang-shibo)）。最后一跳的 Wi-Fi 是偶发大延迟的主要来源。
5. **采集源的刷新率决定帧率上限。** 高帧率靠高刷新率的显示器或虚拟显示器。只编变化的区域（向日葵专利 [CN112584152A](https://patents.google.com/patent/CN112584152A/zh)）主要省带宽、让文字清楚。
6. **系统服务加会话里的进程。** 决定锁屏、登录界面、「用户账户控制」能不能看、能不能操作（Chrome 远程桌面的 `remoting/docs/architecture.md`、Sunshine 的 `tools/sunshinesvc.cpp`）。2026 年 1 月起微软限制远程工具向凭据界面自动填写（[KB5080542](https://support.microsoft.com/topic/new-behavior-restricting-certain-applications-to-autofill-credentials-introduced-by-the-windows-january-2026-security-update-29c0bc94-2588-41f9-8534-f058aa5214d5)）。

**靠厂商自己的服务器才有的**：中转网络和专线、打洞用的撮合服务器。两台电脑直连或经 Tailscale 时用不上也不需要；Tailscale 退到 DERP 中转时底层是 TCP，UDP 方案的好处会被抵消。

UU、ToDesk、RayLink 的传输、采集、指针做法都没有公开的技术资料，只有营销口径。

对照现状：Sunshine 已经有第 2、3、5 点和第 6 点的大半，缺的是第 1 点和远程桌面的功能（剪贴板、缩放、锁定），第 6 点有「会话一变就重启」的毛病。

## 现成的代码

| 用途 | 首选 | 许可证 | 说明 |
|---|---|---|---|
| 设计的样板 | Chromium 的 `remoting/` | BSD-3 | 指针、分辨率、剪贴板、进程模型最完整；依赖 Chromium 的基础库，拆不出来，只能照着写 |
| 整套可用的起点 | airhand（见下） | MIT | Rust，功能和所有者要的几乎一一对应，很新 |
| 整套可用的起点 | Sunshine 及分支 | GPL-3.0 | 画面和延迟已验证；缺指针形状等，要自己加 |
| 传输 | quinn（QUIC 数据报、BBR）；str0m、webrtc-rs | MIT / Apache-2.0 | 后两者自带带宽估计、纠错、发送节奏 |
| 前向纠错 | nanors、reed-solomon-simd | MIT | |
| 采集 | windows-capture | MIT | 桌面复制和 WGC |
| 编码 | 各家 SDK 头文件、FFmpeg | MIT 式 / LGPL | 低延迟参数照 Sunshine 的 `src/nvenc/` |
| 虚拟显示器 | VirtualDrivers/Virtual-Display-Driver | MIT | 发行包已签名；基于微软 MS-PL 示例，和 GPL 代码一起分发的法律判断要所有者定 |
| 文件剪贴板 | FreeRDP 的 `server/shadow/Win/win_shadow_cliprdr*.c` | Apache-2.0 | |
| 声音 | wasapi-rs 加 Opus | MIT / BSD | |

不能用的（AGPL）：RustDesk、Kyber、Deskreen、Weylus、tenebra，只能参考思路。改 Windows 缩放没有现成的方案。

### airhand（github.com/sqlpxc/airhand）

2026-10-31 建库，调研当天是 v0.5.1（2026-12-17），MIT，Rust 为主，约 2600 星，几乎全部提交出自一人，README 标着「Work in progress」、不同版本之间不能混用。README 列出的功能：

- QUIC 加 BBR，每帧一个流，网络慢时跳到最新一帧，Windows 上支持参考帧失效；显卡编码（Windows 走 Media Foundation 的 NVENC、Quick Sync、AMF），AV1、HEVC、H.264，最高 120 帧。
- 指针形状传到本机、由本机画。
- Windows 系统服务：锁屏、登录界面、「用户账户控制」都能看能操作，开机未登录也能连。
- 显示器关着或没有时自动用虚拟屏。
- 双向剪贴板：文字、图片、文件和文件夹。
- 隐私屏、断开时可先锁屏、声音（含麦克风回传）、手柄。
- 端到端加密，首次连接要输入对方屏幕上的配对码。
- 两端经一台**自己部署**的中继服务器碰头，能直连时走直连；有 Windows 版的中继程序。
- 协议在 `crates/airhand-proto`、`crates/airhand-link`。

没查实的：实际延迟和画质、代码质量、安全性（它是以系统权限运行、对外开端口的服务）、中继能否和被控电脑放在同一台机器上从而不需要第三台机器、安装包是否签名。

## 在 Sunshine 源码上改出自己的版本：逐项评估

依据是上游 master `30662b32`（2026-12-17）。

| 项 | 结论 | 要点 |
|---|---|---|
| 本机画指针 | 可行 | 采集时本来就调 `GetFramePointerShape`，改成不混进画面、另发给客户端；服务端 400～800 行，本机可沿用标准模式的指针代码 |
| 双向剪贴板（文字） | 可行 | Apollo 已经这样做；图片要加大消息 |
| 改缩放 | 有坎 | 未公开的接口；没有已登录的用户时做不了；Vibepollo 有约 100 行可借 |
| 会话切换不重启 | 不可行 | 进程绑死在会话上；只能把重启做快：约 27 秒花在每次启动都重新探测编码器，结果存盘可省 |
| 不用再输密码 | 有坎 | 文档没写系统身份调用的行为；等于配对过就能不输密码进到已解锁的桌面，安全取舍要所有者定 |
| 断开时锁定 | 可行 | 服务崩溃时要兜底 |
| 虚拟显示器 | 有坎 | 现成驱动多为自签名，要往系统里装信任证书 |
| 构建发布 | 可行 | 上游的 CI 可以搬，一次约 25～35 分钟；没有代码签名时开着「智能应用控制」的 Windows 11 可能拦截 |

最大的三个风险：要一直跟上游的安全修复（2026 年已有 7 条高危或严重的公告，集中在要改的那几个文件；Apollo 的发布包至今缺这些修复）；代码签名（Azure 的签名服务不对中国的个人开放）；有些问题去不掉（切换时的重启）。直接以 Apollo 或 Vibepollo 为基础会带进 AGPL 的 libdisplaydevice，应以上游为基础、按需借它们的单个函数。
