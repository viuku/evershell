# 开源与合规

> **管什么**：EverShell 的开源协议带来的义务、加依赖时的协议门槛、vendor 里第三方代码的声明、以后上 App Store 和接受外部贡献要提前定的事。
> **什么时候更新**：加了新协议的依赖或 vendor 代码、所有者定了附加许可或贡献规则、开始对外发布。
> **上次复核**：2026-12-09

EverShell 以 GPL-3.0-or-later 发布（[LICENSE](../../LICENSE)，2026-10-17 定），`vendor/russh` 保留 Apache-2.0。依据见调研 [附录 C 第 6 节](../research/2026-10-appendix-c-ssh-client-concerns.md) 和 [附录 B](../research/2026-10-appendix-b-lifecycle.md) 第 9.3、11 节。这里不是法律意见，对外发布、上架之前所有者可以找懂开源协议的律师确认。

## 现在就要守的

1. **加依赖先看协议**（见下面“依赖的协议”），不兼容的不加。
2. **vendor 里改过的第三方文件要标“已修改”**：Apache-2.0 要求改过的文件带上修改声明。`vendor/russh` 的改动记在 [vendor/README.md](../../vendor/README.md)，改过的源文件开头也要有一行说明。改过哪些文件看 `vendor/russh-wasm-timers.patch` 里的 `+++` 行；2026-12-09 查，只有新增的 `src/rt_time.rs` 标了，改过的 `src/client/mod.rs`、`src/client/encrypted.rs`、`src/lib.rs`、`src/lib_inner.rs`、`Cargo.toml` 还没标，下次动 vendor 时补上。
3. **不抄协议不明或不兼容的代码**进仓库，哪怕只是一段。参考别的项目的做法可以，照抄要先看协议，抄了照下面的[借来的代码](#借来的代码)注明。
4. **提交里带 AI 署名**：代码由 AI 写，署名是如实说明（[ai-collaboration.md](ai-collaboration.md#分支和提交)）。

## 依赖的协议

可以用（和 GPL-3.0-or-later 兼容）：MIT、Apache-2.0、BSD-2-Clause、BSD-3-Clause、ISC、Zlib、Unicode-3.0、CC0-1.0、MPL-2.0（按文件生效）、LGPL、GPL-3.0。

不能用：GPL-2.0-only（只认第 2 版）、AGPL、SSPL、旧版 OpenSSL 协议、没写协议的代码。拿不准的先问。

查一个依赖的协议：Rust 看 crates.io 页面或 `cargo metadata`；npm 看 `node_modules/<包名>/package.json` 的 `license`。整体过一遍：`cargo metadata --format-version 1 --locked --offline` 输出里每个包的 `license`；npm 看根目录和 `services/*/` 下几份 `package-lock.json`，每个包都带 `license`，`dev: true` 的是开发工具。Rust 依赖由 CI 每次用 cargo-deny 自动查（本机 `scripts/check.sh deny`，报错怎么处理见 [quality.md](quality.md#cargo-deny-报了问题)）。它认的允许清单写在根目录 `deny.toml`，改上面的表时同步改它（2026-12-09）。npm 依赖没有自动查协议，加之前照上面手动看。

**现状**（2026-12-09 查，Rust 约 600 个包，npm 几份 lock 合计约 420 个）：都在上面可以用的范围内。

- Rust 绝大多数是 MIT / Apache-2.0（多数是二选一），另有 BSD-3-Clause、ISC、Zlib、Unicode-3.0、MPL-2.0（Tauri 带进来的 cssparser 等）。写着多个协议任选的，都有列表里的选项；只有 `target-lexicon` 一个包没有，它是 `Apache-2.0 WITH LLVM-exception`：Apache-2.0 加一条只放宽义务的例外，可以用；它只在 Linux 上编译时用到（GTK 的编译脚本）。
- 远程桌面（2026-12-10）带进来约 100 个 Rust 包（`Cargo.lock` 里合计约 700 个），没有新加 npm 包，`scripts/check.sh deny` 通过。IronRDP 各子包（`ironrdp-*`）和同一家的 `sspi`、`picky` 都是 MIT OR Apache-2.0；rustls 是 Apache-2.0 OR ISC OR MIT，`tokio-rustls` 是 MIT OR Apache-2.0。顺带进来的多数也是 MIT / Apache-2.0，另有只写 Apache-2.0 的 `cryptoki`（sspi 的智能卡支持）、BSD-3-Clause 的 `x25519-dalek`、ISC 的 `rustls-webpki` 等，都在可以用的范围内。2026-12-16 升到 IronRDP 0.13 这一代时多了 `rustls-native-certs`（Apache-2.0 OR ISC OR MIT），以及只在 Linux、Windows 上编译的 `openssl-probe`（MIT OR Apache-2.0）、`schannel`（MIT），都在范围内。`Cargo.lock` 里还有 `aws-lc-rs`、`aws-lc-sys`，它们实际不编译、不进安装包（[pitfalls.md](pitfalls.md#加密后端只能用-ring不能用-aws-lc-rsm0)）。查法：`cargo metadata` 的输出里按包名找 `license`，或看 crates.io 页面。
- npm 里进应用的（React、xterm.js、CodeMirror、`@tauri-apps/api`，同步服务的 hono，Node 中转的 ws）都是 MIT 或 Apache-2.0。MPL-2.0（lightningcss）、LGPL-3.0（wrangler 带的 sharp / libvips）、0BSD（tslib）只在开发、构建和部署工具里，不进发布包。

## 借来的代码

从别的开源项目照抄或改写代码（不是装成依赖），要做三件事：

1. **先看协议**，能用的范围和上面的「依赖的协议」一样。双协议的（比如「MIT 或 Apache-2.0」）选 MIT，义务最少。
2. **借来的文件开头写一行来源**：项目、原文件路径、提交号、协议、版权人。
3. **在下表记一行**。这些代码不是依赖，自动生成的第三方声明里不会有，对外发二进制时要手动把它们的协议全文和版权行加进去（和下面的「发二进制时的义务」一起做）。

| 来源 | 协议 | 版权人 | 用在哪 | 日期 |
|---|---|---|---|---|
| IronRDP（`ironrdp-viewer/src/keymap.rs`、网页端 `scancodes.ts` 的按键对应关系；对应发布版 ironrdp-input 0.9.0 的提交 `0bd400f9`） | MIT（MIT OR Apache-2.0 任选） | Devolutions Inc. | `crates/rdp-core/src/keymap.rs` | 2026-12-10 |

**meatshell**（[参考项目](process.md#参考项目)）：`Cargo.toml` 和说明里写的是 MIT OR Apache-2.0，版权人写的是「meatshell contributors」，仓库里没有单独的协议文件（2026-11-30 查）。每次借之前再看一眼协议改了没有。

**RustDesk**：AGPL-3.0，在上面「不能用」的范围里。做远程桌面时（2026-12-09）所有者让看了它的源码，只借了思路（断网自动重连、以键盘方式输入剪贴板文字、工具栏横条能左右拖、状态栏显示已加密，以及剪贴板防来回、松开 Alt 这类细节，规格里标了「借鉴 RustDesk」），没有抄代码。以后再参考它也只看做法，不复制代码。

**IronRDP**：当依赖用，不是借来的代码。只有远程桌面的按键表（`crates/rdp-core/src/keymap.rs`）对照了 IronRDP `ironrdp-viewer` 的 `keymap.rs` 和网页端 `scancodes.ts` 的对应关系，表里是浏览器按键名到 PC/AT 扫描码的对应，扫描码是公开的标准值。扫描码虽是公开标准值，稳妥起见按借来的代码处理（2026-12-10）：文件开头写了来源，上表记了一行。对照时没记提交号，记的是我们钉的发布版对应的提交。

## 发二进制时的义务（对外发布前做）

- 附上获取源码的方式：GitHub Release 页写明源码就是对应的 tag。
- 附上许可证和第三方声明：`.app` 里放 LICENSE 和自动生成的第三方声明（cargo-about、npm 侧的同类工具），应用的“关于”里能打开。
- 网页版的 JS 和 WASM 发到用户浏览器里执行，也算分发，页面上要给源码链接【待核实】。中转如果只作为服务运行，不涉及分发义务；Docker 镜像发布就是分发，镜像里每个组件都要满足各自的协议。

## 要所有者在“第一个外部贡献”之前定的

这两件现在没有外部贡献者，不急，但**合并第一个外人的代码之前必须定**，晚了要逐个追溯贡献者同意：

1. **以后要不要上苹果的 App Store（iOS 版、TestFlight）。** 纯 GPL 和 App Store 的条款冲突（FSF 的立场，VLC 被下架过）。冲突只有版权持有人能主张，所以所有者可以在 LICENSE 里加一条“允许经 App Store 分发”的附加许可，Signal、KDE Connect 这么做过，同样是 GPL 的 SSH 终端 Blink 也在 App Store 上。全部由 AI 写的代码版权状态可能偏弱【待核实】。
2. **贡献者签什么。** 只想纯开源、不上 App Store：用 DCO（贡献者在提交里声明自己有权贡献，社区最容易接受）。以后要上 App Store、换协议或做商业版：用 CLA，或者在贡献条款里写明“贡献同时按 GPL-3.0-or-later 加 App Store 附加许可授权”。DCO 拿不到改协议的权利。

## 以后再写

- 源文件头部加 SPDX 协议标识：调研建议现在就加，但会动到所有源文件，要所有者同意后作为单独的改动做。
- 贡献指南（CONTRIBUTING）、议题和 PR 模板：开放给别人用、或者第一个外部贡献之前写（见总纲的分册索引）。
