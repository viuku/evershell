# 环境速查

> **管什么**：工具链、全部脚本、端口、Claude 环境里的怪癖。
> **什么时候更新**：增删、改名脚本或端口，换了工具版本，又踩到一个环境上的坑。
> **上次复核**：2026-12-09

## 工具链

需要 Rust（装在 `~/.cargo/bin`，带 `wasm32-unknown-unknown` 目标和 `llvm-tools` 组件）、和 `Cargo.lock` 同版本的 wasm-bindgen-cli、Node.js 22 以上（同步服务 `services/sync` 直接运行 `.ts`，要 22.18 以上，见它 `package.json` 的 `engines`）、Xcode 命令行工具（它的 clang 要能编 wasm32，太旧时见 [pitfalls.md](pitfalls.md#apple-clang-太旧编不了-wasm322026-12-09)）。仓库没有固定 Rust 版本（没有 `rust-toolchain` 文件），用 rustup 的 stable。

**新 worktree、新克隆第一次开工先跑 `scripts/setup.sh`**：它逐项检查工具链，缺什么告诉你怎么装，再补装 node_modules、编网页端的 WASM 包（没有它网页版连 `?mock` 也打不开）、装中转服务 `services/relay-node` 的依赖（网页端到端测试要用）。已经装好的会跳过，重复跑没关系。新 worktree 第一次编 Rust 要几分钟，因为编译中间文件不共用（它们在移动硬盘上，见下一小节）。

### 编译中间文件在移动硬盘上（2026-12-05）

所有者的 Mac 内置硬盘只有 512G，Rust 的编译中间文件占得太多，所以在全局配置 `~/.cargo/config.toml` 里设了 `build.build-dir = "/Volumes/DATA/AppData/Rust/cargo-build/{workspace-path-hash}"`（所有者 2026-12-05 定，对这台 Mac 上所有 Rust 项目生效）。

- **`target/` 里只剩最终产物**（可执行文件、`bundle/`、WASM 包）和脚本的日志；`deps/`、`build/`、`incremental/` 这些中间文件在移动硬盘「DATA」上。主文件夹和每个 worktree 按路径各占一个子目录，互不共用。
- **硬盘没插时编不了**，报 ``failed to create directory `/Volumes/DATA/…` ``、`Permission denied`。先请所有者插上硬盘；确实要在没硬盘时编，命令前加 `CARGO_BUILD_BUILD_DIR=target`（中间文件回到内置硬盘，用完删掉）。
- **腾空间**：worktree 删掉后，它在移动硬盘上的那份不会跟着删。所有者要腾空间时，确认没有 `cargo` 在跑，整个删掉 `/Volumes/DATA/AppData/Rust/cargo-build` 即可，下次编译会重建。
- 只对这台 Mac 生效；别的机器、CI 不受影响，仓库里的脚本不用改。

### cargo: command not found

Claude App 起的 shell 读 `~/.zshrc` 不读 `~/.zprofile`，而 rustup 把 PATH 写在 `~/.zprofile`。处理：

- `.claude/settings.json` 里配了会话启动钩子（`scripts/claude-session-start.sh`），会话一开始就把 `scripts/dev-env.sh` 加进这个会话的环境，之后每条命令都找得到 cargo，cargo 输出也不带颜色码。所有者同意长期保留（2026-10-18）。
- 钩子管不到的地方：**子 agent**、钩子文件还没提交时的 worktree。这时命令前加 `. scripts/dev-env.sh &&`。
- 限定在 worktree 里的会话不让执行 `. 文件`（报 `can't be verified to stay inside the worktree`，2026-12-09 子 agent 遇到）：改成命令前加 `PATH="$HOME/.cargo/bin:$PATH"`；`scripts/` 下的脚本照常能跑。
- `scripts/` 下的脚本自己会加载它，不受影响。
- 不要改所有者的 `~/.zshrc`、`~/.zprofile`。

## 脚本

每个脚本开头的注释写着完整用法，不带参数或参数不对时会打印出来。`ls scripts/` 看最新的。

| 脚本 | 干什么 |
|---|---|
| `scripts/setup.sh` | 新文件夹初始化：查工具链、装依赖（含中转服务的）、编 WASM 包 |
| `scripts/check.sh ui\|core\|desktop\|web\|sync\|docs\|deny\|all` | 按改动范围跑检查，选哪档见 [quality.md](quality.md#验证分级)，每档跑哪几步见脚本开头的注释；`core` 含远程桌面内核 `crates/rdp-core` 的测试、clippy 和 WASM 编译检查，`desktop` 含远程桌面的测试（自己起假服务器，不用 test-sshd）；`deny` 要先装 cargo-deny、要联网，不在 `all` 里 |
| `scripts/check-guards.sh` | 守则的自动检查（check.sh 会调用）。查 aws-lc 那条要跑 `cargo tree`，所以 `check.sh ui`、`sync` 也会用到 cargo（脚本自己加载 `dev-env.sh`）；查了哪些见 [quality.md](quality.md#守则的自动检查) |
| `scripts/check-docs.sh` | 规范体系里写的路径、链接、锚点是否对得上（check.sh docs 会调用） |
| `scripts/check-deny.sh` | 用 cargo-deny 查 Rust 依赖的漏洞公告、协议和来源，`vendor/` 里打过补丁的包也查（check.sh deny 和 CI 会调用；先 `cargo install --locked cargo-deny`），见 [quality.md](quality.md#cargo-deny-报了问题) |
| `scripts/check-upstreams.sh` | 看用到的外部项目（清单在 `scripts/upstreams.tsv`）有没有新版本和安全公告，只读；`--stale 14` 给会话开始的钩子用，见 [security.md](security.md#外部项目清单) |
| `scripts/compat-matrix.sh up\|test\|down\|all` | 兼容性实测：用 Docker 起各版本的 SSH 服务器容器（Docker 可以在别的机器上，设 `DOCKER_HOST`），跑连接、认证、终端、SFTP、监控的测试；`down --images` 连基础镜像一起删。用法和注意事项见 [compatibility.md](compatibility.md#实测矩阵怎么跑) |
| `scripts/test-sshd.sh start\|stop\|env\|status [--noisy]` | 本机临时 sshd，给连真服务器的测试用 |
| `scripts/web-preview.sh` | 网页版预览该用哪个地址：复用本文件夹在跑的，或者告诉你开哪条 |
| `scripts/wait-for.sh` | 等端口、日志里某句话、EverShell 窗口出现，代替手写的 sleep 循环 |
| `scripts/mac-preview.sh` | 编调试版 .app、打开、截图，给 AI 自己看原生窗口 |
| `scripts/mac-window.sh list\|id\|shot` | 给正在运行的 EverShell 窗口截图，可以裁剪放大；用到的小工具源码是 `scripts/mac/window-tool.swift`，第一次用时编到 `target/dev-tools/` |
| `scripts/mac-reopen.sh` | 签名编译，放进主文件夹的 `build/EverShell.app`，退出旧版，打开新版给所有者用。这次运行的日志在 `~/Library/Logs/EverShell.log`（2026-12-18 起） |
| `scripts/build-mac.sh` | 只签名编译 `build/EverShell.app`（mac-reopen 会调用） |
| `scripts/build-wasm.sh` | 编网页端 WASM 包到 `crates/ssh-wasm/pkg` |
| `scripts/e2e-web-ssh.mjs` | 网页链路的无界面端到端测试（check.sh web 会调用） |
| `scripts/macos-dev-run` | cargo 的 runner：运行桌面端前先签名，见 [pitfalls.md](pitfalls.md#重新编译后钥匙串每次都弹框2026-10-18) |
| `scripts/llvm-ar` | 编 WASM 时给 ring 用的 ar |
| `scripts/dev-env.sh`、`scripts/claude-session-start.sh` | 环境变量；会话启动钩子 |
| `scripts/win-build.sh sync\|cargo\|sync-cargo\|ps` | 在一台 Windows 电脑上编译、测试（Windows 被控端 `apps/host`）：送源码、跑 cargo、跑一段 PowerShell。连接信息从环境变量读，见下面「在 Windows 上编译和测试」 |

脚本的产物和日志都在 `target/` 下（`check-logs/`、`test-sshd/`、`mac-preview/`、`screens/`、`dev-tools/`），不进 git。设了 `CARGO_TARGET_DIR` 时检查日志跟着去那里。

## 在 Windows 上编译和测试

高性能模式的被控端（高性能组件）`apps/host`（2026-12-19 起）只在 Windows 上有实际内容，要在一台装好 Rust 和微软编译工具（MSVC）的 Windows 电脑上编译和测。现在用的是所有者家里那台（地址、账户在 Claude 的记忆里，**不写进仓库**），只用来编译和测试；在那台电脑上能做什么、不能做什么，每次开工前先问所有者。验证的做法见 [quality.md](quality.md#f-windows-被控端)。

- **`scripts/win-build.sh`**：`sync` 把当前文件夹的源码打包送到 Windows 的 `<目录>\evershell`（先删掉旧的，不带 `target`、`.git`、`node_modules`）；`cargo <参数>` 在那里跑 cargo，产物在 `<目录>\target`；`sync-cargo` 两步一起；`ps <脚本.ps1>` 把一段 PowerShell 传过去运行（带 BOM、输出设成 UTF-8，否则中文是乱码），跑完删掉。
- **环境变量**：`EVERSHELL_WIN_SSH`（`用户@地址`，必填）、`EVERSHELL_WIN_KEY`（SSH 私钥文件，可选）、`EVERSHELL_WIN_DIR`（Windows 上的工作目录，默认 `D:\dev`）。
- **Windows 那边要先放一个 `<目录>\cargo.cmd`**，设好编译环境再调 cargo（路径按那台电脑实际装的改）：

  ```bat
  @echo off
  call "<VS 生成工具目录>\VC\Auxiliary\Build\vcvars64.bat" >nul
  set RUSTUP_HOME=<目录>\rust\rustup
  set CARGO_HOME=<目录>\rust\cargo
  set CARGO_TARGET_DIR=<目录>\target
  set CARGO_TERM_COLOR=never
  set PATH=<目录>\rust\cargo\bin;<VS 生成工具目录>\Common7\IDE\CommonExtensions\Microsoft\CMake\CMake\bin;%PATH%
  cd /d <目录>\evershell
  cargo %*
  ```

  CMake 要能找到（被控端的 libopus 用它编）；VS 生成工具自带一份，加进 PATH 就行。
- **登录后是 Windows PowerShell**；SSH 进去的会话是会话 0，看不到桌面。要在桌面上运行程序（被控端采集屏幕必须在那里）用一次性计划任务，见 [quality.md](quality.md#f-windows-被控端)。
- **编译要多久**（2026-12-19，Ryzen 9 7900X）：第一次 `check` 约 3 分钟；`host-release`（fat LTO）约 2 分 20 秒；改一处再 `clippy` 几秒。
- **出高性能组件的安装包**：`scripts/win-build.sh host-package`（同步源码 → `host-release` 编被控端和图标程序 → `evershell-host pack` 用 Windows 自带的 LZMS 压缩 → 带着 `EVERSHELL_SETUP_PAYLOAD` 编 `apps/host-setup` → 取回 `apps/desktop/src-tauri/resources/host/`，打印大小和 SHA-256）。程序的版本资源和图标要 Windows SDK 的 `rc.exe`，`cargo.cmd` 调过 vcvars64 就在 PATH 上；找不到时构建照常过，只是不带版本资源（有警告）。2026-12-19 约 5 分钟，安装包 3.5 MiB。
- **Windows 上不让覆盖正在运行的程序文件**：要测的 exe 先拷到别处（例如 `D:\dev\run`）再运行，不然下一次编译会失败。

## 端口

| 端口 | 谁在用 | 冲突时 |
|---|---|---|
| 5173 | 网页版开发服务器（`.claude/launch.json` 的 `web`），只听 IPv6 的 `::1` | 先跑 `scripts/web-preview.sh`：本文件夹已经在跑的直接复用，别的文件夹占着就用 5174 |
| 5174 | 网页版备用（`web-alt`） | 两个都被别的文件夹占着：launch.json 临时加一条 5175，用完删掉 |
| 1420 | `tauri dev` 的前端，写死不换 | 全机同一时刻只能有一个 `tauri dev`；自己看原生窗口用 `scripts/mac-preview.sh`，不用它 |
| 2222 / 2223 | test-sshd 普通版 / `--noisy` 版 | `PORT=xxxx scripts/test-sshd.sh start` |
| 8787 | Node 中转默认端口（`PORT` 可改） | `check.sh web` 自己用随机的 18xxx |
| 8788 | Workers 中转本地调试：`npx wrangler dev --local --port 8788`（[m0 报告](../m0-report.md)里的用法） | 它的 `npm run dev` 没写端口，用 wrangler 默认的 8787，会和 Node 中转撞，要手动带 `--port` |
| 8790 | 同步服务 Node 版本机调试（`PORT` 可改）；`.claude/launch.json` 的 `sync` 用它，`preview_start` 后打开 `/admin` 看管理后台 | 单元测试不占端口 |
| 8791 | 同步服务 Workers 版本机调试（`npm run dev:worker`） | |
| UDP 33895 | 高性能模式的被控端（Windows 上的 `evershell-host`，正式装上后是服务 `EverShellHost`，命令行经命名管道 `\\.\pipe\EverShellHost.Control`、图标程序经 `\\.\pipe\EverShellHost.Tray` 问它；同一端口上还有控制通道 `evershell-control/1`）：内嵌中继和登记共用（`hp_enroll::DEFAULT_PORT`），为什么选它见[规格](../specs/high-performance-v2.md#整条链路2026-12-18)；hp-relay、hp-host 的测试用随机端口 | `evershell-host --run --port` 可改 |

查谁占着、是不是本文件夹开的：`lsof -nP -iTCP:5173 -sTCP:LISTEN` 拿进程号，再 `lsof -a -p <进程号> -d cwd` 看它在哪个文件夹。

## Claude 环境里的怪癖

- **shell 是 zsh。** 通配符没匹配到会直接报错：`rm -f dir/foo*`、`grep --include=*.tsx` 都会 `no matches found`。通配符加引号（`--include='*.tsx'`），或者改用 `find`。`echo ====` 也会报错（`=` 开头会被当成找命令），分隔线用 `echo '----'`。
- **没有 GNU `timeout`。** 要限时等待用 `scripts/wait-for.sh --timeout`。
- **前台长时间 `sleep` 会被拦。** 等东西就绪用 `scripts/wait-for.sh`；一直跑的进程和长编译用 Bash 的 `run_in_background`。Bash 默认 2 分钟超时。
- **输出里的颜色码会让 grep 匹配不上。** `dev-env.sh` 已经设了 `CARGO_TERM_COLOR=never`，`wait-for.sh` 先去掉颜色码再匹配。以前有两次等 `tauri dev` 启动的循环因为这个白等满 5 分钟。
- **不要用终端面板（run_in_terminal）跑开发服务器。** 所有者的 shell 启动脚本慢，新标签 60 秒都进不到提示符。用 `preview_start` 或 Bash 后台。
- 浏览器预览的小毛病（只能打开到端口、复原窗口大小不复原深浅色）写在 [quality.md](quality.md#a-网页版-mock界面改动的主力) 的步骤里。
