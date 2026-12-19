# 高性能模式：Sunshine 之外有没有更合适的路

> 调研日期 2026-12-18。起因：所有者用过高性能模式后认为 Sunshine 这条路不好（指针、剪贴板、缩放、切换都不如意），既然 Windows 上反正要装东西，应该有更好的选择，UU 远程就做得很好。
> 只读调研：看源码、官方文档、发布说明，没有改任何机器。标「未查实」的没有可靠出处，标「第三方」的只有评测或论坛说法。
> 这是带日期的快照，不随代码改；这几个项目更新都快，用的时候现查。现行做法见 [high-performance-mode.md](../specs/high-performance-mode.md)。

## 使用者不满意的六项

1. 鼠标指针：Sunshine 把 Windows 的指针画进视频，本机看到的有延迟；想要像远程桌面那样把形状传过来、由本机画。
2. 双向剪贴板。
3. 串流期间改 Windows 的显示缩放。
4. 切过来时停在锁屏、要再输一次密码；登录后 Sunshine 重启约 30 秒。
5. 断开时可靠地锁定。
6. 没有显示器的电脑要另装虚拟显示器。

## 各条路的事实

### UU 远程（网易）

闭源；官网和帮助中心没有开放平台、SDK、接口的入口（[官网](https://uuyc.163.com/)、[帮助中心](https://uuyc.163.com/help/)）。完整版要登录账号，连接要经它的服务器（[错误码页](https://uuyc.163.com/help/errorcode.html)、[少数派 2026-07-30](https://sspai.com/post/112405)），没找到纯局域网或自建的用法。第三方客户端接不进去，也不符合「不依赖官方服务器」。能借的只有功能清单：没有显示器时虚拟出一块屏（「超级屏」）、4:4:4 真彩、结束时锁屏、设备列表免密码、剪贴板同步。它的编码、传输、指针做法官方没有公开。

### Sunshine 上游（v2026.914.233613，master 30662b32）

| 需求 | 现状 | 依据 |
|---|---|---|
| 指针形状 | 协议里没有。只能用快捷键 Ctrl+Alt+Shift+N 让画面里不带指针：进程级的开关，只能翻转、读不到状态，Sunshine.exe 重启就恢复 | `src/input.cpp`、`src/globals.cpp`、`docs/getting_started.md` |
| 剪贴板 | 只有本机到 Windows 的模拟打字；双向剪贴板的议题 #1539、#5384 都以「不做」关闭 | 议题 |
| 缩放 | 没有 | 源码搜索 |
| 会话切换 | 服务程序发现控制台会话号变了就结束 Sunshine.exe、在新会话里重新拉起，设计如此 | `tools/sunshinesvc.cpp` |
| 断开时锁定 | 没有；撤销命令只在应用结束时执行，断开不算 | `src/process.cpp` |
| 虚拟显示器 | 路线图在做（LizardByte/roadmap#54），还没发布 | 路线图 |

启动前命令（prep-cmd）不能用来改缩放，原因见 [pitfalls.md](../handbook/pitfalls.md)。

### Apollo、Vibepollo（Sunshine 的分支，GPL-3.0，仍是 Moonlight 协议）

- **Apollo**：内置虚拟显示器（按客户端的分辨率和帧率建）；文字剪贴板，双向，经 HTTPS 接口由客户端拉取（`src/nvhttp.cpp`），不用改协议库；可以按客户端配置「断开时执行的命令」。指针形状、缩放、会话切换和 Sunshine 一样没有。master 最后一次提交在 2026-05-21，最近的正式版是 2025-07 的 v0.4.6，**发布包里没有 2026 年的安全修复**。它的客户端 Artemis 只有 Android 版。
- **Vibepollo**：2026-12 仍在每周发版；自带虚拟显示驱动，能给虚拟屏设 Windows 的缩放（`dd_virtual_display_scale`，开始串流时生效，中途不能改）；剪贴板沿用 Apollo。个人项目，README 写明代码主要由 AI 生成。
- 换成它们，本机这边不用换协议库，改动是几百行 Rust 加界面；能补上剪贴板（文字）、断开锁定、虚拟显示器，**补不上指针形状和会话切换时的重启**。

### RustDesk

AGPL-3.0（本仓库 [licensing.md](../handbook/licensing.md) 规定不能用）；指针形状、剪贴板、改分辨率、虚拟显示器协议里都有；帧率默认 30、上限 120（`src/server/video_qos.rs`），实际延迟没有可信测量。**按 IP 直连时不加密**（[#3714](https://github.com/rustdesk/rustdesk/issues/3714)，加密的合并请求 [#16503](https://github.com/rustdesk/rustdesk/pull/16503) 到调研当天没有合并）。

### Parsec、Steam 流式、WebRTC 方案

Parsec、Steam 闭源且要各自的账号。Selkies、neko、KasmVNC、Wolf 都只支持 Linux。

### 把远程桌面协议（RDP）本身提速

- 帧率：默认约 30；注册表 `DWMFRAMEINTERVAL=15` 加重启后上限 60（[微软说明](https://learn.microsoft.com/en-us/troubleshoot/windows-server/remote/frame-rate-limited-to-30-fps)）。120 帧没有任何可靠出处。
- 显卡编码：组策略「为所有远程桌面服务会话使用硬件图形适配器」「优先使用 H.264/AVC 444 图形模式」「配置 H.264/AVC 硬件编码」（[微软文档](https://learn.microsoft.com/en-us/azure/virtual-desktop/enable-gpu-acceleration)，以 Azure 虚拟桌面为背景写的；在 Windows 11 专业版本机上是否同样生效只有第三方说法）。验证看事件日志 RemoteDesktopServices-RdpCoreTs 的 170、162 号事件。
- 本仓库用的 IronRDP：egfx 0.5.1 已经能解 AVC444（现在只声明了 AVC420）；UDP 传输上游 2026 年新加（`ironrdp-rdpeudp` 0.1.1），只实现了可靠模式，自己写明没有对真实 Windows 主机测过。
- 游戏里的鼠标：协议有相对移动事件，Windows 11 主机是否接受未查实。
- 指针形状、剪贴板、缩放、不用二次登录、断开即锁屏，标准模式已经都有。
- 2026-12-17 在所有者的电脑上量过：没做任何调整时每秒 23～35 帧。

### 自己写 Windows 端程序

要做的部分：以系统服务运行的屏幕采集（登录界面和「用户账户控制」只有系统身份能采）、三家显卡的硬件编码、低延迟传输和丢包恢复（公认最难）、声音、输入、指针形状、剪贴板、虚拟显示驱动、会话和锁屏。没找到许可证兼容、又是 Rust 写的 Windows 串流服务端可以当起点；Sunshine（C++，GPL-3.0，核心加 Windows 部分约 5 万行）可以参考或改。量级粗估 6～10 人月（熟练工程师），不含多种显卡和 Windows 版本的兼容测试。本机这边的解码、120 帧显示、输入已经做好，可以沿用。

## 对比

| 路线 | 帧率和延迟 | 本机画指针 | 剪贴板 | 缩放 | 不用再输密码 | 依赖第三方服务器或账号 | 许可证 | 要做的量 |
|---|---|---|---|---|---|---|---|---|
| 提速 RDP | 上限 60 帧，延迟未实测 | 有 | 有 | 有 | 有 | 否 | 可以 | 小 |
| Sunshine（现状） | 120 帧，往返约 16 毫秒 | 无 | 无 | 无 | 无 | 否 | 可以 | 已做 |
| Sunshine 加自己的小程序 | 同上 | 部分 | 能 | 能 | 部分 | 否 | 可以 | 中 |
| 换 Apollo / Vibepollo | 同上 | 无 | 文字 | 开始时可设（Vibepollo） | 无 | 否 | 可以 | 小到中 |
| RustDesk | 上限 120，默认 30 | 有 | 有 | 改分辨率 | 有 | 直连可不用 | AGPL，本仓库不用 | 中 |
| UU 远程、Parsec、Steam | 高 | — | — | — | — | **是** | 闭源 | 接不进去 |
| 自己写 Windows 端 | 取决于实现 | 能 | 能 | 能 | 能 | 否 | 可以 | 大 |

## 需要真机验证的

- Windows 11 专业版开组策略和 `DWMFRAMEINTERVAL` 后，EverShell 的标准模式实际能到多少帧、延迟多少。
- Windows 主机是否接受相对鼠标事件。
- IronRDP 的 UDP 传输对 Windows 11 能否跑通。
