# 连接的「高级」设置：心跳间隔、终端类型、字符编码

> 2026-11-24。所有者批准让这三项生效；跳板机、代理仍只保存、不生效。2026-12-16 起「高级」页最下面多了「允许旧加密算法」，做法见 [legacy-algorithms.md](legacy-algorithms.md)。

## 问题

新建 / 编辑连接的「高级」页写着「本页设置会保存，但暂未生效」：心跳写死 15 秒，终端类型写死 `xterm-256color`，编码只有 UTF-8。服务器用 GBK 时中文是乱码。

## 做法

字段早就存在连接清单里（`core/hosts-store.ts` 的 `AdvancedOptions`，默认心跳 15 秒、UTF-8、`xterm-256color`），**数据格式不变**。

### 从哪来

- `core/session-manager.ts` 每次连接（包括重连、问完密码后的重连）时按会话的 `serverId` 去连接清单里取这台服务器的最新设置，经 `core/connect.ts` 的 `connectSettings` 整理后放进 `ConnectOptions` 的 `keepAliveSecs`、`termType`、`encoding`。在连接管理器里改了设置，重连就按新设置连。
- 快速连接（没有 `serverId`）用 `DEFAULT_ADVANCED` 的默认值；进了回收站的服务器记录还在，照它存着的设置连。
- 连接编辑框的「测试连接」用表单里正在改的值。
- `connectSettings` 只认下拉框里有的值，别的（比如导入时带进来的 `GB18030`、`ISO-8859-1`）按默认值连，存着的原值不动；心跳不是整数或小于 0 的按默认值。

### 心跳间隔

- 内核 `ConnectConfig::set_keepalive_secs`：0 表示不发心跳；最大 3600 秒，更大的按 3600（浏览器定时器超过约 24.8 天会立刻触发，1 小时已经够用）。判断断线的次数照旧 3 次，断线提示的“约多久”按实际间隔算出来。
- 默认 15 秒，网络断了约 1 分钟判断断线，和这项生效以前写死的一样。默认值原来是 30 秒（那时不生效）；所有者 2026-11-24 定改成 15 秒，已保存、还是 30 秒的服务器在主窗口启动时一并改成 15 秒，每台设备只改一次（`core/hosts-store.ts` 的 `migrateKeepAliveDefault`，标记存在本机 `evershell.migrated.keepalive-15`，不同步）。没给这一项的调用方（内核测试、旧的调用）也是 15 秒。

### 终端类型

- 打开 shell 时作为 TERM 发给服务器。内核只接受 `ssh_core::TERM_TYPES` 里的 `xterm-256color`、`xterm`、`vt100`，别的报「不支持的终端类型」；界面先整理，正常不会走到这一步。
- 状态栏显示这次连接用的终端类型和编码（`SessionInfo.termType`、`encoding`）。
- 终端本身（xterm.js）不变：选 `vt100` 只是告诉服务器上的程序少用花哨的控制序列。

### 字符编码

- 支持 UTF-8（不转换，和以前完全一样）、GBK、Big5，代码在 `crates/ssh-core/src/charset.rs`，桌面端和网页端共用。
- **服务器 → 终端**：每个 shell 一个流式解码器，按字节流处理，一个汉字被拆在两块数据里也能拼对；解不出的字节显示成 �。转成 UTF-8 后再交给界面，回压按交给界面的字节数算（界面回执的就是这个数）。
- **键盘 → 服务器**：界面每次写入的是一段完整的 UTF-8 文字（按整段编码后发出），转成服务器的编码；该编码里没有的字符发 `?`。不是合法 UTF-8 的字节（xterm 的 `onBinary`，比如老式鼠标上报）原样发出。
- GBK 解码兼容 GB18030（WHATWG 编码标准的规定），编码只出 GBK 的双字节，不出 GB18030 的四字节序列。
- **这次不管的**：文件区的文件名、编辑器打开的文件内容、执行命令（监控采样、快速删除、打包）的输出仍按 UTF-8。监控命令本来就强制 `LC_ALL=C`。文件名编码要改 SFTP 的路径处理，以后单独做。

### 依赖

加了 `encoding_rs`（0.8.44，2026-10-30 发版，协议 `(Apache-2.0 OR MIT) AND BSD-3-Clause`，Firefox 在用，RustSec 没有公告），只用它的 GBK、Big5 编解码；它带进来的 `simdutf8`、`core_detect`、`multiversion_no_op` 都是 MIT / Apache-2.0。自己写码表一样大，浏览器的 `TextDecoder` 只能解不能编。代价是网页版的 WASM 包大一些：单独量过，它本身约 180 KB（gzip 后约 130 KB）；2026-11-24 加上它和同一批别的改动后，包从约 3.2 MB 变成约 3.4 MB（gzip 后从约 0.81 MB 变成约 0.96 MB）。

## 对其他平台

- 网页端：`WebSession.connect` 最后加了可选参数 `term`、`encoding`、`keepaliveSecs`，不给就是默认值，原来的调用不用改。
- Windows、手机：都走内核，没有平台差异。

## 测试

- 内核单元测试（`charset.rs`）：多字节字符被拆开、非法字节、转义序列原样通过、没有的字符发 `?`、非 UTF-8 的输入原样发出。
- 内核连测试服务器（`tests/shell.rs`）：TERM 按设置发出、GBK 的输出转成 UTF-8、输入转成 GBK、心跳间隔 0 时不发心跳。
- 界面（`core/__tests__/connect.test.ts`、`session-manager.test.ts`）：保存的设置带进连接参数、不认识的值按默认值、快速连接用默认值、改了设置后重连用新设置。
