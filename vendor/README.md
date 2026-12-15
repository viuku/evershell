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
