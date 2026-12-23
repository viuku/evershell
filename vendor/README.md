# vendor

## russh 0.66.1（打了补丁）

来源：crates.io 上的 russh 0.66.1 原样拷贝，删掉了 benches/、examples/、Cargo.lock；`LICENSE` 是上游仓库的 Apache-2.0 全文（crates.io 的包里没带），`.cargo_vcs_info.json` 记着这个版本对应的上游提交。2026-12-09 从 0.64.1 升上来。

补丁目的：让 SSH 客户端能在浏览器（wasm32-unknown-unknown）里运行。
russh 客户端直接调用 `tokio::time::sleep/timeout`，它们依赖 `std::time::Instant`，在 wasm32 上会 panic。

改动：

- 新增 `src/rt_time.rs`：原生平台直接转发给 tokio，wasm32 用 futures-timer（浏览器 setTimeout）。
- `src/client/mod.rs`：6 处 `tokio::time::*` 改为 `crate::rt_time::*`（换密钥计时、心跳、空闲超时、等待扩展信息）。
- `src/lib_inner.rs`：声明 `mod rt_time;`。
- `src/lib.rs`：wasm32 下关闭 dead_code / unused_imports 警告（服务端代码在浏览器里用不到）。
- `Cargo.toml`：wasm32 下增加 futures-timer 依赖。

另一处补丁（与 wasm 无关）：`src/client/encrypted.rs` 处理 CHANNEL_CLOSE 时，
客户端自己先关掉的 channel 已不在协议状态表里，原代码直接忽略服务器回的 CHANNEL_CLOSE，
导致 `Channel::wait()` 永远不结束（shell 关掉后收不到退出事件）。改成仍把 Close 转给 Channel 并清理。
0.66.1 还没修（2026-12-09 核对）。

完整差异见 `russh-wasm-timers.patch`（含上面两处；在 russh 源码目录里 `patch -p2 < russh-wasm-timers.patch` 可重新应用）。

### 升级步骤

1. 现查 crates.io 上的最新版，下载源码包（`https://static.crates.io/crates/russh/russh-<版本>.crate`），核对它的 sha256 和 crates.io 接口里的 `checksum` 一致。
2. 换掉 `russh/` 的内容：解开源码包，不要 benches/、examples/、Cargo.lock；`LICENSE` 保留（上游换了协议才要更新）。
3. 在 `russh/` 里 `patch -p2 < ../russh-wasm-timers.patch`。打不上的段落对着新代码手改，再 `grep -rn "tokio::time" russh/src/client` 看有没有新增的计时调用（测试、Windows 专用的不用管）。改完删掉 `.orig`、`.rej`。
4. 用原版源码和打完补丁的目录重新生成 `russh-wasm-timers.patch`（`diff -ruN -x Cargo.toml.orig -x benches -x examples -x Cargo.lock -x .DS_Store -x LICENSE -x .cargo_vcs_info.json -x .cargo-ok a/russh b/russh`）。
5. 根 `Cargo.toml` 改版本号；对一遍新版的特性开关（0.66 起算法拆成了单独的特性，没开的算法根本编不进去），`cargo update -p russh`。
6. 照仓库 `CLAUDE.md` 的验证表跑内核那一档和 `scripts/check.sh deny`，再按 `docs/handbook/compatibility.md` 重跑兼容性矩阵。

上游修复后删掉本目录和根 Cargo.toml 里的 `[patch.crates-io]`。

## airhand 的协议库（高性能模式，2026-12-18）

高性能模式（[方案](../docs/specs/high-performance-v2.md)）的主控端用 airhand 的两个库，由 `crates/airhand-ctl` 包一层后使用，只进桌面端，不进 WASM。

| 目录 | 来源（上游仓库里的路径） | 协议 |
|---|---|---|
| `airhand/airhand-proto/` | https://github.com/sqlpxc/airhand 的 `crates/airhand-proto/` | MIT（`airhand/LICENSE`），sqlpxc |
| `airhand/airhand-link/` | 同上，`crates/airhand-link/` | 同上 |
| `airhand/LICENSE` | 同上，仓库根目录的 `LICENSE`（两个库自己的目录里没有协议文件） | |

**版本**：标签 `v0.5.1`。注意 `331311d668d22eb8e365b7fa2e5bda1800111ee6` 是这个**附注标签对象**的编号（GitHub 打包下载的目录名 `sqlpxc-airhand-331311d` 用的就是它），标签指向的**提交**是 `204c9062115f535e7d7d46c4a91c0de7c02cccda`；下面的核对都按提交号做。两个库的版本号都是 0.5.1。

**怎么取的**（下载的东西当不可信数据，放在单独的临时目录里）：`git init`，`git remote add origin https://github.com/sqlpxc/airhand.git`，`git ls-remote origin 'refs/tags/v0.5.1*'` 看到标签对象和它指向的提交（带 `^{}` 的那一行），`git fetch --depth 1 origin refs/tags/v0.5.1:refs/tags/v0.5.1`，核对 `git rev-parse 'v0.5.1^{commit}'` 是上面的提交号；再 `git archive 204c9062115f535e7d7d46c4a91c0de7c02cccda crates/airhand-proto crates/airhand-link LICENSE | tar -x`，把两个库的目录挪到 `vendor/airhand/` 下（去掉中间的 `crates/`，两个库之间的相对路径 `../airhand-proto` 不变）。

**原样放进来，一个文件都没改、没删**：两个库目录下的全部 68 个文件（含 `LICENSE`），包括用不到的 `airhand-link/src/host/`（被控端）、`src/console.rs`（它自己界面的协议，我们不开 `console` 特性），测试、测试样例 `tests/protocol.json` 和 `airhand-proto/fuzz/`。留着是为了升级时整目录比对、跑它们自己的测试。

**逐个文件校验**（在上面取好的临时仓库里跑，`V` 指向本目录）：

```sh
C=204c9062115f535e7d7d46c4a91c0de7c02cccda; V=<仓库>/vendor/airhand
for f in $(git ls-tree -r --name-only $C -- crates/airhand-proto crates/airhand-link LICENSE); do
  [ "$(git rev-parse $C:$f)" = "$(git hash-object "$V/${f#crates/}")" ] || echo "不一致 $f"
done
# 反过来查有没有多出来的文件：两边的文件数应当一样（2026-12-18 是 68 个）
git ls-tree -r --name-only $C -- crates/airhand-proto crates/airhand-link LICENSE | wc -l; find "$V/airhand-proto" "$V/airhand-link" "$V/LICENSE" -type f | wc -l
```

2026-12-18 放进来时核对过：68 个文件全部一致；当时拿到的 GitHub 打包（`331311d`）也和这个提交逐个一致。

**为什么放进来、不用 git 依赖**：两个库不在 crates.io 上；`deny.toml` 不允许 git 来源；放进来以后代码在我们手里，升级是一次能审查的改动（[方案](../docs/specs/high-performance-v2.md#代码怎么放怎么跟上游)）。

**怎么用**：`crates/airhand-ctl` 以路径依赖引用；`airhand-link` 关掉默认特性、只开 `client`（不开 `console`、`test-hooks`）。根 `Cargo.toml` 的 `exclude = ["vendor"]` 让它们不算工作区成员，我们的 clippy 不查它们（编译时 rustls 新版本会报两处「已弃用」的警告，不影响）。`scripts/check-deny.sh` 不把它们当 crates.io 的包去查公告（crates.io 上没有这两个名字），它们的安全修复靠 `scripts/check-upstreams.sh` 手动跟；它们带进来的 crates.io 依赖照常查。

### 升级步骤

**两端的协议版本必须完全一致**：airhand 的信令版本（`airhand-proto/src/lib.rs` 的 `SIGNAL_VERSION`）和会话版本（`SESSION_VERSION`）不协商，主控端和被控端、中转的版本对不上就连不上。所以升级这里时，被控端（现在是所有者电脑上的 airhand 试用版，第三步以后是我们自己编的被控端）和中转要一起换到同一个版本。

1. 用 `scripts/check-upstreams.sh` 看 airhand 有没有新版本、看更新说明，决定要不要升（有用的改进、安全修复才升）。
2. 照上面「怎么取的」取新标签，记下标签对象和提交号，换掉 `airhand-proto/`、`airhand-link/`、`LICENSE`（协议变了要先问所有者），照「逐个文件校验」核对。中转服务器 `airhand-server/` 同一版一起换，照下一节重打补丁。
3. 对比新旧两版：`SIGNAL_VERSION`、`SESSION_VERSION` 变了没有；`media.rs` 的包头格式（`crates/airhand-ctl/src/packet.rs` 是照它写的，单元测试拿 airhand 的编码函数造包对照，跑一遍就知道对不对得上）；`controller/` 的接口（`ControllerService`、`Command`、`SessionEvent`、`ConnectOptions`）；`Cargo.toml` 的依赖和特性。
4. 改本节的版本、两个提交号和日期，`scripts/upstreams.tsv` 里 airhand 那一行的版本和「核对到」。
5. `cargo update -p airhand-link -p airhand-proto` 之后跑 `scripts/check.sh core deny`；新带进来的依赖照 [licensing.md](../docs/handbook/licensing.md) 看协议。
6. 被控端换成同一版以后，连真机跑 `cargo run -p airhand-ctl --example airhand_probe -- --state <目录> --seconds 15 --wiggle --draw-cursor`（连接信息放环境变量，见该文件开头）。

### airhand 的中转服务器（内嵌中继，2026-12-18）

高性能模式不要独立的中继：被控端程序自带一个（`crates/hp-relay`，[方案](../docs/specs/high-performance-v2.md#第三步的施工图2026-12-18-摸底后定)）。中继就是 airhand 的中转服务器当库用，放在 `airhand/airhand-server/`，**打了补丁**。

**来源**：和上面两个库同一个提交（`204c9062115f535e7d7d46c4a91c0de7c02cccda`，标签 `v0.5.1`）的 `server/` 目录，13 个文件，挪到 `airhand/airhand-server/`（协议 MIT，同 `airhand/LICENSE`）。取法同上：`git archive 204c9062115f535e7d7d46c4a91c0de7c02cccda server | tar -x`。原版逐个文件核对（打补丁之前，或者对着重放出来的原版）：

```sh
for f in $(git ls-tree -r --name-only $C -- server); do
  [ "$(git rev-parse $C:$f)" = "$(git hash-object "<原版目录>/${f#server/}")" ] || echo "不一致 $f"
done
```

2026-12-18 放进来时 13 个文件全部一致，也和当时的 GitHub 打包（`331311d`）一致。`Dockerfile` 用不到，原样留着，升级时好比对。

**补丁**：`airhand-server-embed.patch`（8 个文件，+244/−100，其中约 85 行是从 `main.rs` 原样挪到新文件）。改法是尽量只加：上游原来的用法（`Broker::new`、独立的服务器程序）行为不变。

- `Cargo.toml`：上游从它的工作区继承版本、版次、协议，这里不在工作区里，写成上游工作区里的值；两个库的路径去掉 `crates/`；`rusqlite`、`tracing-subscriber` 改成可选，新特性 `sqlite`（绑定表落盘）和 `standalone`（独立的服务器程序，含 `sqlite`），默认都关；`[[bin]]` 要 `standalone` 才编。为什么：内嵌中继只用内存表，不把 SQLite 的 C 代码编进被控端。
- 新增 `src/lib.rs`：库入口，导出 `broker`、`tls`、`quic`；`format_size`（broker 的日志要用）从 `main.rs` 挪来。新增 `src/quic.rs`：`transport_config`、`server_config`、`bind_relay` 从 `main.rs` 原样挪来，另加 `server_config_with_alpn`（同一个端口声明多个 ALPN，`server_config` 改成调用它）。`main.rs` 相应删掉挪走的部分、改从库里引入，测试里补一行 `use std::net::Ipv4Addr`。
- `src/codes.rs`：用到 `rusqlite` 的几个函数只在 `sqlite` 特性下编；不开时换成同名的替身（`no_sqlite` 模块），打开数据库一律失败，`Bindings::open` 只能走内存模式；它的测试都要数据库，只在 `sqlite` 下编。
- `src/broker/mod.rs`：新增 `Embed`（服务器密钥由调用方给、猜控制码的次数上限、被控端信令的过滤函数）和 `Broker::with_embed`，`Broker::new` 用默认值调用它；`handle_incoming` 拆出 `handle_connection`（握手已经完成的连接：内嵌中继自己握手、按 ALPN 分流后交进来）。
- `src/broker/registry.rs`：被控端发来的每条信令先过过滤函数，不放行就断开；猜控制码的上限读 `Embed`。
- `src/broker/tokens.rs`：新增 `issue_secret_with_nonce`：随机数由调用方给，同一把服务器密钥、同一个控制码总是签出同一个登记密钥（内嵌中继的固定凭据）。

**重新生成补丁**：原版 `server/` 取出来改名放进 `a/airhand-server`，`vendor/airhand/airhand-server` 拷进 `b/airhand-server`，在它们的上一级 `diff -ruN a/airhand-server b/airhand-server > airhand-server-embed.patch`。**重放**：在原版目录里 `patch -p2 < airhand-server-embed.patch`，结果应当和 `vendor/airhand/airhand-server` 完全一样（`diff -r`）。

**跑上游自带的测试**：这个目录不在我们的工作区里，也不要在这里跑（会生成 `Cargo.lock` 和 `target`）。把 `vendor/airhand` 的三个目录和 `LICENSE` 拷到临时目录，根目录的 `Cargo.lock` 拷进 `airhand-server/`，在里面 `cargo test --features standalone`。2026-12-18：库 48 个通过、1 个忽略（性能测试），服务器程序 2 个通过。不开特性时有 6 个测试失败，它们要数据库，属于预期。

**怎么用**：`crates/hp-relay` 以路径依赖引用，默认特性关着。和两个库一样不算工作区成员，clippy 不查（编译时有一处 rustls「已弃用」的警告，不影响），`scripts/check-deny.sh` 不把它当 crates.io 的包。

#### 升级步骤

1. 和两个库一起升（协议版本必须一致，见上一节）。取新版的 `server/`，照上面核对。
2. 在新原版的拷贝里 `patch -p2 < airhand-server-embed.patch`。打不上的段落对着新代码手改；重点看三个挂钩还在不在原来的意思上：`Broker::new` 里服务器密钥从哪来、`host_loop` 读被控端信令的循环、`connect` 里猜控制码次数的判断；`main.rs` 里挪走的几个函数如果上游改过，挪过去的也要跟着改。
3. 换掉 `airhand/airhand-server/`，照上面重新生成补丁，跑上游自带的测试和 `cargo test -p hp-relay`（集成测试走真实的被控端、主控端链路）。
4. 改本节的提交号、日期和补丁的行数。

### airhand 的被控端（Windows，2026-12-19）

高性能模式我们自己的 Windows 被控端 `apps/host`（包名 `evershell-host`，[方案](../docs/specs/high-performance-v2.md#第三步的施工图2026-12-18-摸底后定)）用 airhand 被控端的采集、编码、键鼠注入、声音、剪贴板、指针和会话代码。这些源文件放在 `airhand/airhand-host/`，**只有一个文件打了补丁**（`airhand-host.patch`，见下面「补丁」）；接到我们的程序上靠 `apps/host/src/main.rs` 里的模块清单（`#[path]` 指过来）和 `apps/host/src/shim/` 里的同名替身。

**来源**：和上面几节同一个提交（`204c9062115f535e7d7d46c4a91c0de7c02cccda`，标签 `v0.5.1`）的 `client/src-tauri/` 下，保持上游的相对路径（`airhand-host/src/host/session.rs` 对应上游的 `client/src-tauri/src/host/session.rs`），协议 MIT（同 `airhand/LICENSE`）。38 个文件、约 1.7 万行：

- `src/host/` 下：`audio/`（`mod.rs`、`mute.rs`、`wasapi.rs`）、`capture/`（`mod.rs`、`dxgi.rs`、`dxgi/hdr.rs`、`dxgi/hdr.hlsl`、`dxgi/hybrid.rs`、`overlay.rs`、`window.rs`、`window/frame.rs`、`window/helper.rs`）、`encoder/`（`mod.rs`、`mf.rs`、`software.rs`）、`input/`（`mod.rs`、`thread.rs`、`keymap.rs`、`windows.rs`、`windows/usb.rs`、`windows/window.rs`）、`clock.rs`、`cursor.rs`、`desktop.rs`、`device_action.rs`、`dock.rs`、`ending.rs`、`pace.rs`、`pipeline.rs`、`power.rs`、`session.rs`、`user_process.rs`；
- `src/clipboard.rs`、`src/clipboard/image.rs`、`src/clipfiles/mod.rs`、`src/clipfiles/windows.rs`、`src/sysinfo.rs`；
- `cmake/msvc-static-crt.cmake`（libopus 用静态运行时，仓库根目录的 `.cargo/config.toml` 引用它）。

取法同上：`git archive 204c9062115f535e7d7d46c4a91c0de7c02cccda <上面的路径，前面加 client/src-tauri/> | tar -x`，把 `client/src-tauri/` 下的内容挪到 `airhand/airhand-host/`。逐个文件核对（`V` 指向 `vendor/airhand/airhand-host`）：

```sh
for f in $(cd "$V" && find . -type f | sed 's|^\./||'); do
  [ "$(git rev-parse $C:client/src-tauri/$f)" = "$(git hash-object "$V/$f")" ] || echo "不一致 $f"
done
```

2026-12-19 放进来时 38 个文件全部一致（打补丁之前；打了补丁以后对着重放出来的原版核对，或者先 `patch -R`）。

**没拷的**（上游 `client/src-tauri/src/` 里其余的）：

| 上游 | 为什么不要 | 我们这边 |
|---|---|---|
| `host/mod.rs`（`HostService`） | 和配置文件、托盘、控制码的保存缠在一起 | `apps/host/src/main.rs` 列模块，`shim/host_fns.rs` 照抄其中被调用的 `dpi_aware`、`clip_provider` 等几个函数，`src/run.rs` 是入口 |
| `host/gate.rs`（6 位配对码、存 config.toml） | 准入换成 hp-host 的 `PairedGate`（只认已配对的公钥，第一次连接用 Windows 账户登记） | `shim/gate.rs` |
| `host/terminal/`、`host/application.rs`、`host/annotation/` | 远程终端、远程应用、屏幕标注，第一版不做 | 同名替身，准入不放行这几种会话，主控端不显示标注 |
| `host/mic/`、`host/camera.rs`、`host/gamepad.rs` 和 airhand-dock（USB/IP） | 虚拟 USB 麦克风、摄像头、手柄、键鼠要装 usbip-win2 驱动，第一版不装 | 同名替身回答「不支持」；键鼠注入直接引用的 airhand-dock 换成同名的空库 `apps/host/airhand-dock-stub`，注入走 SendInput |
| `host/virtual_display/`（含驱动的安装和设置、防窥、扩展屏） | 第一版不装虚拟显示器 | `shim/virtual_display.rs`：不补屏、没有防窥和扩展屏，和上游「没有驱动」时一样 |
| `config.rs`、`config/` | 约 3000 行配置文件读写 | `shim/config.rs` 只给被控端代码读的三项（结束后锁屏：关；不自动睡眠：关；版本号） |
| `winsvc/`（服务、`--agent`、托盘的命名管道） | 第 ④ 块的服务自己写；上游这套还用 `tauri::async_runtime` | `shim/winsvc.rs`：`is_agent()` 只在会话进程里为真；其中 `winsvc/clip.rs`（剪贴板里的文件经托盘读写）改写进了 `apps/host/src/clippipe/`，见下面「借来改写的文件」（2026-12-20） |
| `host/device_action.rs`（拷了，但不用） | 已配对的主控端请求锁屏、重启、关机，上游一律照办 | `shim/device_action.rs` 按设置放行，默认只有锁屏（2026-12-19 第 ④ 块）；挂在 `main.rs` 的 `host` 模块里，好调用上游的 `ending::lock_now` |
| 托盘、界面、控制台、自动更新、卸载、登录项、`e2e.rs`、macOS 和 Linux 的被控端文件 | 被控端不要界面；只编 Windows | 不需要 |

接到我们的程序上不用改上游文件：要改的地方都换成了替身。原来以为要把 `tauri::async_runtime` 换成 tokio，实际只有没拷的 `host/mod.rs` 和 `winsvc/` 用它（`winsvc/clip.rs` 改写时换成了 tokio）。

`clipboard`、`clipfiles` 两个模块也编进图标程序 `evershell-host-tray`（`apps/host/src/tray_main.rs` 里同样用 `#[path]` 引）：剪贴板里的文件要以登录用户的身份放、读。它们自带的测试借图标程序在 Windows 上跑得了（`cargo test -p evershell-host --bin evershell-host-tray`），被控端程序整包跑不了。

剪贴板写入的记录：`apps/host` 引用的 `arboard` 是一层薄壳（`apps/host/arboard-shim`，包名 `evershell-host-arboard`，依赖名仍叫 `arboard`），vendor 里的 `arboard::…` 解析到它，写入时记一条不含内容的日志，不改 vendor（2026-12-20）。

#### 借来改写的文件

不是原样放进 vendor、而是改写后放进我们自己目录的上游代码（2026-12-20）。文件开头写了来源，[licensing.md](../docs/handbook/licensing.md#借来的代码) 的表里记了一行。

**`apps/host/src/clippipe/`** ← 上游 `client/src-tauri/src/winsvc/clip.rs`（同一提交 `204c9062…`，v0.5.1，MIT，sqlpxc；约 1060 行）。会话进程（SYSTEM）经命名管道请图标程序（登录用户）放、读剪贴板里的文件。相对上游的差异：

- 拆成四个文件：`mod.rs`（两边共用的消息、帧、连接）、`agent.rs`（上游的「被控端一侧」）、`tray.rs`（上游的「托盘一侧」）、`os.rs`（管道的建立、打开和核对）。两个程序都编整个目录，各用一半。
- 管道名 `\\.\pipe\airhand-clip-<会话>` 改成 `\\.\pipe\evershell-host-clip-<会话>`。
- 上游借 `super::ipc::{my_session, create, open_pipe}`（它的 `winsvc/ipc.rs`）建管道、打开、核对所有者；我们自己写在 `os.rs`，ACL、第一个实例、不许网络连接、只要读和写数据的权限、所有者必须是系统或管理员组都照上游。会话号核对、所有者核对改成纯函数（`accept_session`、`owner_trusted`），本进程的会话号取不到时一律拒绝（上游取不到时当作会话 0）。
- `tauri::async_runtime::spawn` 换成图标程序里自己起的一个线程加 tokio 运行时（`tray::start`）。
- 「同一时刻只认最近连上的那个」收紧：被顶掉的旧连接再来要主控端的文件时回「已失效」（上游照样替它取）；新图标程序连上时清掉旧的那些打开着的文件（文件编号是图标程序选的，两个图标程序的编号会重）；旧连接断开时不清当前连接的（上游会清）。
- 帧头的编码、解码拆成 `encode_head`、`parse_head`（写之前也查上限）；不是 Unicode 的路径的过滤拆成 `json_paths`。
- **消息上限按所等的内容分档**（2026-12-23）：平时的消息 128 KiB、不带数据，只有在等的回答才放宽（文件清单 8 MiB、目录 16 MiB、数据是请求的长度且最多 1 MiB），收到以后收回；上游对所有消息用同一个上限。
- **新连接接上时关掉旧连接**（2026-12-23）：上游只是不再认它，管道一直开着。另外给排队的消息、等回答的请求、同时做的事都加了上限，到了就断开。
- **错误只传种类、不传对方的文字**（2026-12-23）：上游把错误说明原样传过来写进日志，对方能借换行冒充别的日志记录；现在是固定的几种，不认识的连消息都解析不了。
- 日志改成中文；`warn` / `info` / `debug` 的级别照上游，`agent.rs` 里「图标程序已断开」从 debug 提到 info。
- 测试：上游三条（帧往返、经管道读本机文件、读剪贴板里复制了哪些文件〔动真剪贴板，`#[ignore]`〕）照搬；新加帧头上限、过长的帧、坏帧、消息的 JSON 形状、不是 Unicode 的路径、等回答、只认最近连上的、公告范围以外的路径读不到、会话号和所有者的判断、ACL 里交互式用户没有建实例的权限、真建一个管道看会话号。


**补丁**：`airhand-host.patch`（1 个文件，+27/−7，2026-12-19 第 ⑤ 块）。`src/host/capture/dxgi.rs` 的 `DxgiCapturer::next`：`AcquireNextFrame` 等新画面的整段时间都占着 D3D 设备的锁，编码器和采集共用这个设备，画面静止时采集线程一轮接一轮地等，硬件编码器建一个要 5～9 秒（第一帧就这么慢，查证过程见[规格](../docs/specs/high-performance-v2.md#唤醒屏幕和第一帧2026-12-19)）。改成上一次没等到新画面时不等待地查、查不到在锁外睡 2 毫秒，画面在动时照原样等。上游的行为没有别的变化。**重新生成**：原版的 `client/src-tauri/`（只要上面那 38 个文件）放进 `a/airhand-host`，`vendor/airhand/airhand-host` 拷进 `b/airhand-host`，在上一级 `diff -ruN a/airhand-host b/airhand-host > airhand-host.patch`。**重放**：在原版目录里 `patch -p2 < airhand-host.patch`，结果应当和 `vendor/airhand/airhand-host` 完全一样（`diff -r`）。

**怎么用**：`apps/host/src/main.rs` 的 `upstream` 模块用 `#[path]` 指到 `airhand/airhand-host/src`，在里面按上游的名字声明要用的模块，再把 `shim` 里的替身 `use` 进 `host`，上游代码里的 `crate::host::…`、`super::gamepad`、`crate::config` 都照原样解析。上游代码的警告不算我们的（`upstream` 模块上 `#[allow(warnings, clippy::all)]`）。依赖的版本照上游的 `client/src-tauri/Cargo.lock` 钉（`openh264` 0.9.9、`opusic-sys` 0.7.6、`fast_image_resize` 6.1.0，其余和上游锁的一样）；上游的 `build.rs` 里 Windows 那一段（Media Foundation 延迟加载）写在 `apps/host/build.rs`，`.cargo/config.toml` 的 crt-static 和 CMake 工具链写在仓库根目录的 `.cargo/config.toml`（cargo 只读工作目录往上的那份）。

**用 `#[path]` 的一个坑**：`#[path = "x.rs"] mod a;` 引进来的文件被当成 `mod.rs` 一样对待，它里面的 `mod b;` 会去找同一目录下的 `b.rs`，而不是 `a/b.rs`（上游的 `clipboard.rs` 里有 `mod image;`，文件在 `clipboard/image.rs`）。所以不能对单个文件用 `#[path]`，要把 `#[path]` 放在一个内联模块上、指到上游的 `src` 目录，里面再照常写 `pub mod clipboard;`。

#### 升级步骤

1. 和协议库、中转服务器一起升（协议版本必须一致）。取新版的同一批文件，照上面核对。
2. 对比新旧版本：
   - 上游 `host/mod.rs` 里新增或改名的子模块、被调用的函数（`grep -rn "crate::host::\|super::" airhand-host/src/host`）：新模块要么拷进来加到 `main.rs` 的清单，要么写替身；
   - 被替身的模块被调用的接口（`grep -rn "gamepad::\|mic::\|camera::\|virtual_display::\|terminal::\|annotation::\|application::\|config::\|winsvc::" airhand-host/src`）有没有变；
   - `crate::config::settings()` 读的字段（`grep -rn "config::settings()" airhand-host/src`）；
   - 上游 `client/src-tauri/Cargo.toml` 的依赖、`windows` 的特性、`build.rs`、`.cargo/config.toml`；
   - airhand-dock 被引用的类型（`grep -rn "airhand_dock" airhand-host/src`）。
3. 在新原版的拷贝里 `patch -p2 < airhand-host.patch`，打不上就对着新代码手改（看 `DxgiCapturer::next` 里 `AcquireNextFrame` 的调用还在不在、上游是不是已经自己修了这个锁的问题，修了就删掉补丁），照上面重新生成补丁。换掉 `airhand/airhand-host/`，`scripts/win-build.sh sync-cargo clippy -p evershell-host -- -D warnings` 编过，再照 [quality.md](../docs/handbook/quality.md#f-windows-被控端) 在真机上跑一遍。
4. 改本节的提交号、日期、文件数。
