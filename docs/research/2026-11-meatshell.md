# 参考项目：meatshell

> 调研日期 2026-11-30，看的是提交 `9d2d564`（2026-11-29，版本 0.8.5）。浅克隆到会话临时目录后只读源码，没有编译、运行它的任何东西。
> 这是带日期的快照，不随代码改。它更新很快（每周发版），用的时候以现查为准；差得多了就另写一份新的。
> 怎么用这份调研、借代码的规矩见 [process.md](../handbook/process.md#参考项目)，署名见 [licensing.md](../handbook/licensing.md#借来的代码)。
> 下文的路径不带说明的都是相对 meatshell 仓库根；标「（ES）」的是本仓库的路径。

## 速览

| | meatshell | EverShell |
|---|---|---|
| 地址 | https://github.com/yituorou/meatshell | 本仓库 |
| 定位 | 照 FinalShell 做的 SSH / 终端客户端，主打低内存 | 照 FinalShell 做的 SSH 客户端，主打数据带得走、多平台 |
| 界面 | Slint（Rust 自绘），终端自己实现（vt100 库 + 自己画字） | Tauri 2 + React，终端用 xterm.js |
| SSH | russh 0.61 + russh-sftp 2 | russh 0.64（打过补丁）+ russh-sftp 3 |
| 平台 | Windows、Linux、macOS；没有网页版 | 现在只有 Mac；以后网页、Windows、手机 |
| 协议 | MIT OR Apache-2.0（写在 `Cargo.toml` 和说明里，仓库里没有单独的协议文件） | GPL-3.0-or-later |
| 规模 | 约 6.9 万行 Rust + 2.4 万行 Slint，约 950 个测试 | |
| 起始 | 2026-06；到 2026-11 收藏约 1700、分支约 230，多人提 PR | 2026-10 |
| 写法 | 也是 AI 写的（仓库里有 CLAUDE.md） | |

不换成 Slint 的理由：终端要自己写，中文宽度、彩色 emoji、缺字、改窗口大小崩溃这些它的更新日志里修过好几轮（#132、#269、#461、#490、#544）；网页版要把终端和输入法再做一遍。我们选 Tauri 主要是为了网页版共用界面（[requirements.md](../requirements.md) 第 7 节）。

## 1. 功能对照

「EverShell」一列是 2026-11-30 的状态，依据需求、更新日志、待办和源码。

| 功能 | meatshell 代码 | EverShell |
|---|---|---|
| **连接与认证** | | |
| 密码、私钥文件、粘贴私钥、私钥口令 | `src/ssh/impls/ssh.rs` | 已有（私钥库） |
| PuTTY 私钥（.ppk v2/v3） | `src/ssh/impls/ppk.rs` | 应该已经支持：russh 读私钥时认 PPK（ES `vendor/russh/src/keys/format/mod.rs` 的 `decode_secret_key`），但没测过 |
| 键盘交互、二次验证 | `ssh.rs`、`src/app/auth_dialogs.rs` | 已有 |
| SSH agent 登录（OpenSSH、Bitwarden、1Password，自动找 socket） | `src/ssh/impls/agent.rs` | 没有 |
| 认证管理：一套账号密码或私钥给多台共用 | `src/config/struct/credential.rs`、`src/app/credentials.rs` | 部分（只有私钥库） |
| 主机密钥首连确认、变了再确认 | `src/ssh/impls/known_hosts.rs` | 已有（我们还兼容 OpenSSH 的 known_hosts 格式，它不兼容） |
| 老设备算法（SHA-1 密钥交换、3DES） | `ssh.rs` 的 `COMPAT_KEX` / `COMPAT_CIPHER`，russh 开了 `des` | 没开，策略待定（[compatibility.md](../handbook/compatibility.md#ssh-算法)） |
| 连接各阶段分别限时，确认主机密钥时暂停计时 | `src/ssh/impls/connection.rs` | 部分（有超时，报错写明断在哪一步） |
| 登录触发器：出现指定文字自动应答 | `session.rs` 的 `triggers`、`src/app/session_trigger.rs` | 没有 |
| X11 转发 | `ssh.rs` 的 `setup_x11_forwarding` | 没有 |
| **终端** | | |
| 多标签；嵌套分屏，拖到标签栏合并 | `src/layout/impls/panes.rs`、`src/app/panes.rs` | 多标签已有；分屏未做（需求 3.1） |
| 多行粘贴确认、右键复制粘贴 | `src/app/key_input.rs` | 没有 |
| 配色方案：内置 iTerm2 方案，可导入 .itermcolors | `src/terminal/impls/scheme.rs`、`src/app/terminal_scheme.rs` | 部分（背景预设、前景背景色） |
| 字体族、行距、光标样式 | `ui/interface_panel.slint`、`src/app/fonts.rs` | 部分（只有字号） |
| JSON 输出自动格式化并着色 | `src/terminal/impls/json_output.rs` | 没有 |
| 命令栏、历史、发到所有会话 | `ui/terminal_view.slint`、`src/app/terminal_ui.rs` | 已有 |
| 键入同步：所有会话同时收键盘输入 | `key_input.rs` 的 `sync_input` | 没有（和 M4「批量执行」相近） |
| 命令补全（命令栏和终端提示符处，历史 + `$PATH`） | `src/app/completion.rs`、`prompt_hint.rs` | M5「智能补全」 |
| 终端出现密码提示时点选已存密码 | `src/app/auth_prompt.rs` | 没有 |
| 会话日志（按标签开关，带时间戳，不记按键） | `src/terminal/impls/session_log.rs` | M5 |
| ZMODEM（rz / sz） | `src/terminal/impls/zmodem.rs`、`zmodem_send.rs` | 没有 |
| 本地终端；一键启动 AI 编程工具；把本地敲的 ssh 存成连接 | `src/terminal/impls/local.rs`、`src/app/agents.rs`、`save_tab_session.rs` | 没有 |
| Telnet、串口 | `telnet.rs`、`serial.rs` | 不做（需求 3.6） |
| 输出关键字高亮 | `output_highlight.rs` | 不做（需求 3.6） |
| 自定义快捷键 | `src/app/shortcuts.rs` | 没有 |
| **文件（SFTP）** | | |
| 目录树 + 文件表、跟随终端目录、传输队列、打包下载、改权限、内置编辑器、从访达拖入 | `ui/sftp_panel.slint`、`src/sftp/impls/sftp.rs`、`src/ssh/impls/cwd.rs` | 已有 |
| 拖到访达下载 | `src/app/drag_out_mac.rs`（Windows 在 `drag_out.rs`） | 暂缓（所有者定，手势和连选冲突） |
| 用本机编辑器打开，保存后自动传回 | `sftp.rs` 的 `spawn_edit_watcher` | 没有 |
| 粘贴上传；本机 / 远端双栏对拖 | `src/app/sftp_callbacks.rs`、`sftp_local.rs` | 没有 |
| 远端路径书签、最近目录；路径栏 Tab 补全 | `src/app/sftp_places.rs`、`sftp_complete.rs` | 没有 |
| 文件复制到另一台已连接的服务器 | `sftp.rs` 的 `copy_to` | 没有 |
| 以 root 身份操作文件（`sudo sftp-server`） | `src/sftp/impls/elevation.rs` | 没有 |
| 文件移动到别的文件夹 | | 没有，已记待办（[todo.md](../todo.md)） |
| **监控** | | |
| CPU、内存、交换、网速、磁盘（不装 agent） | `ssh.rs` 的 `parse_monitor_block`、`ui/sidebar.slint` | 已有 |
| 显卡（nvidia-smi，失败 60 秒后重试） | `ssh.rs` 的 `parse_gpu_block` | 没有 |
| 本机资源 | `src/resource/impls/system.rs` | 没有 |
| 结束进程（需要时 sudo） | `ui/proc_window.slint`、`ssh.rs` 的 `kill_remote_process` | 部分（能看，不能结束） |
| **隧道、代理、跳板** | | |
| 端口转发 -L / -R / -D，存进会话、连接时自动启动 | `src/tunnel/impls/forward.rs`、`src/app/tunnel_callbacks.rs` | M4 |
| 多级跳板（可排序、查成环） | `src/config/jump_chain.rs`、`ssh.rs` 的 `connect_target_via_jump` | M4 |
| SOCKS5 / HTTP 代理 | `src/ssh/impls/proxy.rs` | M4 |
| **远程桌面** | | |
| RDP：交给 mstsc / FreeRDP，自己不实现协议 | `src/rdp.rs` | M4，计划内嵌 IronRDP，路线不同 |
| **连接管理、导入导出** | | |
| 分组、搜索、拖动排序、备注、复制连接、最近连接 | `ui/welcome.slint`、`ui/recents.slint` | 已有 |
| 导入 FinalShell（含端口转发） | `src/config/impls/finalshell.rs` | 已有，不含端口转发 |
| 导入 `~/.ssh/config` | `src/ssh/impls/ssh_config.rs`（展开 Include） | 已有，Include 只提醒不展开 |
| 文本批量导入（一行一台） | `session_models.rs` 的 `parse_batch_import` | 没有 |
| 导出带密码 | `config.rs` 的 `export_json` | 我们的导出不带密码（见第 5 节） |
| 便携模式（数据放在程序旁边） | `config.rs` 的 `data_dir` | 没有 |
| **同步** | | |
| WebDAV 手动上传 / 下载导出文件 | `src/app/webdav.rs` | 没有 WebDAV；我们有自建的端到端加密同步 |
| **AI、MCP、命令行** | | |
| 本机 MCP（列会话、执行命令、读文件、上传下载、导入） | `src/mcp/impls/`、`src/automation/impls/tools.rs` | 已有（AI 接入，做法不同，见第 5 节） |
| 远程 MCP（HTTP + OAuth） | `src/mcp/impls/http.rs`、`oauth.rs`、`docs/REMOTE_MCP.md` | 没有 |
| 命令行工具；不带界面单独构建 | `src/cli/impls/cli.rs`、`Cargo.toml` 的 `headless` | 没有 |
| **窗口与外观** | | |
| 三套皮肤、壁纸、毛玻璃、界面缩放 | `src/app/color_theme.rs`、`src/wallpaper/`、`ui/theme.slint` | 部分（深浅色、终端背景图） |
| 面板停靠四边、折叠成图标条 | `src/app/dock_stacks.rs` | 没有 |
| 多个主窗口、标签拖到另一个窗口 | `src/app/core.rs`、`tab_transfer.rs` | 没有 |
| 设置搜索；中英双语 | `src/app/settings_search.rs`、`lang/` | 没有 |
| **更新** | | |
| 应用内一键更新（校验 SHA-256），大陆下载镜像 | `src/update.rs`、`src/update/mirror.rs` | 计划（[release.md](../handbook/release.md)） |

## 2. 我们没想到的功能（候选）

需求、待办、更新日志里都没提过的。做不做、排在哪由所有者定，定了再进 [requirements.md](../requirements.md)。

- **终端出现密码提示时点选已存密码**：`sudo`、`su`、`git` 要密码时不用手打。只能点选，不会自动填（`src/app/auth_prompt.rs` 只认行尾冒号前带「password」字样的行）。
- **认证管理**：很多台服务器用同一个账号密码时只存一份，改一处全跟着变。
- **登录触发器**：自动回答登录后固定的提问，比如堡垒机菜单、二次 `su`。
- **以 root 身份操作文件**：服务器禁止 root 登录时，文件区仍能改只有 root 能改的文件。
- **文件复制到另一台服务器**：两台服务器之间搬文件，不用先下载再上传。
- **用本机编辑器改远端文件，保存自动传回**。
- **粘贴上传、本机 / 远端双栏、路径 Tab 补全、远端路径书签和最近目录**：少打长路径。
- **ZMODEM（rz / sz）**：跳板后面、没有 SFTP 的设备也能传文件。
- **X11 转发**：在本机显示服务器上的图形程序。
- **SSH agent 登录**：私钥放在 1Password、Bitwarden 里，不落盘。
- **显卡监控**、**在进程列表里结束进程**。
- **JSON 输出自动格式化**：`curl` 返回一长行 JSON 时也能看清。
- **本地终端标签、一键启动 AI 编程工具、把本地敲的 ssh 存成连接**。
- **设置搜索、自定义快捷键、窗口置顶、只留终端的专注模式**。
- **多个主窗口、标签拖到另一个窗口**。
- **命令行工具和远程 MCP**：脚本或云端的 AI 也能用已存的连接。
- **便携模式**：软件连同数据放 U 盘带走。
- **文本批量导入**：每行一台 `user@host:port`。
- **大陆下载镜像**：从 GitHub 下更新太慢时自动换镜像。

## 3. 界面布局

只记它怎么排的，借的时候放进设计稿当候选，由所有者挑。截图在它的 `docs/screenshots/`。

- **主窗口**：macOS 用系统标题栏，工具图标（更新、置顶、命令栏开关、会话同步、主题、传输、设置）放在标签栏右侧。资源面板、连接列表、快捷命令三个面板都能停在四条边，同一边可以叠几个，折叠后变成贴边的 36px 图标条；单边占比有上限，终端不会被挤没（`src/app/dock_stacks.rs`）。默认左上资源面板、左下快捷命令；中间是标签栏加分屏，下面依次是命令栏、文件区。文件区也能停到左、右、上。
- **资源面板**（`ui/sidebar.slint`）：从上到下是连接状态、CPU / 内存 / 交换三条横条、网速曲线（远端和本机）、磁盘表。「进程」按钮打开独立窗口。
- **欢迎页**（`ui/welcome.slint`、`ui/recents.slint`）：上面一排「最近连接」卡片；下面「快速连接」：新建按钮、搜索框、按分组折叠的列表（名称、地址、用户三列）。可以缩成侧栏常驻。
- **标签栏**（`ui/tabs.slint`）：标签宽度随标题变，状态圆点 + 标题 + 固定在右边的 ×；「+」旁边的「⌄」打开启动菜单（本地终端、AI 编程工具等）。右键菜单：复制连接、重命名、加入连接列表、开始 / 停止会话日志、分屏、关闭。
- **命令栏**（`ui/terminal_view.slint`）：快捷命令按钮、单行输入框（打字时下拉补全，图标区分历史和系统命令）、历史下拉（搜索框在下拉底部）、发送目标（当前 / 所有会话）、发送。
- **文件区**（`ui/sftp_panel.slint`）：顶行是「文件 / 隧道」切换、可编辑的路径栏（带补全）、收藏、最近、复制、粘贴、上级、刷新、上传、「双栏」开关。单栏是左目录树、右文件表，列可选。双栏左本机右远端，两边各有路径栏和筛选框。「隧道」页是端口转发列表。
- **设置**（`ui/interface_panel.slint`）：主窗口里的弹窗，左边导航顶部有「搜索设置…」，共 19 页；搜索结果标出在哪一页，点一条跳过去并高亮那一项。
- **连接编辑框**（`ui/session_dialog.slint`）：单列可滚动。顶部选连接类型；名称、分组、备注、主机端口、「已保存的凭据」；认证方式分段（密码 / 键盘交互 / 私钥 / agent）；折叠的「高级」里放编码、TERM、代理、跳板、端口转发、触发器、X11；底部左边「测试连接」。

## 4. 能借的代码

借之前要知道：

- 它的模块普遍连着它自己的多语言函数 `crate::i18n::t`、事件类型 `SessionEvent`，借来要剥掉。
- 它用 russh 0.61 + russh-sftp 2，我们是 0.64 + 3，接口有出入。
- 用到 `tokio::net`、`std::fs`、`std::process` 的只能放桌面端（`apps/desktop`）或包在 `cfg(not(target_arch = "wasm32"))` 里；内核要能编成 WASM（[architecture.md](../handbook/architecture.md#跨平台守则)）。
- 它的界面代码（`.slint`）搬不进 React，只借算法和思路。

| 模块 | 代码和大小 | 测试 | 借的时候注意 |
|---|---|---|---|
| 拖到访达下载 | `src/app/drag_out_mac.rs` 约 260 行；通用部分 `drag_out.rs` | `tests/app/drag_out/` | 用 objc2-app-kit 的 `NSFilePromiseProvider`，我们桌面端已经有这个库。它从 winit 的 NSView 启动拖动，我们换成 Tauri 窗口的 NSView，在主线程启动，只放 `apps/desktop`。手势冲突它帮不上（界面是自绘的） |
| 端口转发 | `src/tunnel/impls/forward.rs` 约 210 行；-R 在 `ssh.rs` 的 `start_remote_forward` | `tests/app/port_forwarding/`（界面层） | 监听本机端口只有桌面端能做；-D 的 SOCKS5 握手是手写的，可以抽成纯函数 |
| 多级跳板 | `src/config/jump_chain.rs` 约 310 行；`ssh.rs` 的 `connect_target_via_jump` | 11 个 | 纯 russh（在上一跳开通道），网页端也能用。阶段计时在 `connection.rs`，用的 tokio 计时器，我们换成在用的 futures-timer |
| 代理 | `src/ssh/impls/proxy.rs` 约 150 行 | 无 | 只适合桌面端，网页端走中转用不上 |
| ZMODEM | `zmodem.rs` + `zmodem_send.rs` 约 920 行 | 7 个 | 协议和读写文件混在一起；要在输出交给 xterm.js 之前在 Rust 里截获，读写文件改走平台接口 |
| 密码提示识别 | `src/app/auth_prompt.rs` 约 170 行；补全 `prompt_hint.rs`、`completion.rs` | 7 + 14 + 7 | 判断是纯字符串；我们的屏幕内容在 xterm.js 里，用 TS 重写，从缓冲区取光标所在行 |
| 以 root 身份操作文件 | `src/sftp/impls/elevation.rs` 约 340 行 | 4 个 | 开 exec 通道跑 `sudo -S sftp-server`，不碰网络库，可以放进 ssh-core |
| 显卡监控 | `ssh.rs` 的 `parse_gpu_block` | 有 | 借到 ES `crates/ssh-core/src/monitor.rs` |
| 会话日志 | `src/terminal/impls/session_log.rs` 约 480 行 | 12 个 | 去控制字符、处理回车退格、加时间戳是纯逻辑，M5 能用；写文件换成平台接口 |
| JSON 格式化 | `src/terminal/impls/json_output.rs` 约 240 行 | 3 个 | 纯逻辑，可以直接借 |
| 终端配色 | `scheme.rs`；`.itermcolors` 导入在 `src/app/terminal_scheme.rs` | 5 + 4 | 内置方案来自 iTerm2-Color-Schemes（MIT），转成 xterm.js 的主题格式 |
| ssh 命令行解析 | `src/ssh/impls/ssh_cli.rs` 约 420 行 | 11 个 | 解析 `ssh -p -J -i user@host`，纯逻辑 |
| 分屏和停靠布局 | `src/layout/impls/panes.rs`、`src/app/dock_stacks.rs` | 11 + 25 | 不依赖 Slint 的纯算法，可以照着用 TS 重写（分屏是需求 3.1） |
| SSH agent | `src/ssh/impls/agent.rs` 约 750 行 | 10 个 | russh 自带 agent 客户端，只借「去哪找 socket」的路径表（含 1Password、Bitwarden 各种装法）；浏览器里没有 agent |
| 目录跟随 | `src/ssh/impls/cwd.rs` + `cwd_tests.rs` | 33 个 | 我们已经有这个功能，拿它的用例对照补测试（`sudo` 之后靠窗口标题兜底这类） |
| 测试样本 | `tests/fixtures/` 下 4 个 .ppk | | 补我们 PuTTY 私钥的测试 |

不用借的：FinalShell 导入（我们有 TS 版，只有端口转发字段的映射值得看，`finalshell.rs` 的 `map_port_forwards`）、known_hosts（我们的更全）、字符编码（我们有）、它的密码加密（见下）。

## 5. 不能学的

- **密码的钥匙放在配置旁边**：密码用 ChaCha20-Poly1305 加密存在 `sessions.json`，但钥匙就是同一个文件夹里的 `secret.key`，不用系统钥匙串（`src/config/impls/config.rs` 的 `load_or_create_key`）。拿到这个文件夹的人（备份、同步盘、恶意软件）能解开全部密码。我们的钥匙在钥匙串里（[security.md](../handbook/security.md)）。
- **导出文件用写死的钥匙**：带密码的导出用源码里的常量 `EXPORT_KEY` 加密（`config.rs`），等于谁都能解；它的 WebDAV 同步上传的正是这份文件。我们的导出不带密码，同步是端到端加密。
- **AI 接入默认全开、不用确认**：MCP 的四个总开关默认都是开的，代码注释写的是「测试阶段默认值」（`src/config/struct/config_file.rs`）；每台服务器默认允许；每次调用不用确认；执行命令另开一条连接，用户看不到过程。我们是总开关默认关、每次打开软件后每台服务器第一次用要确认、在用户看得见的 AI 标签页里执行（[ai-channel.md](../specs/ai-channel.md)）。
- **WebDAV 可以选「信任自签名证书」**：打开后证书和主机名一律不查（`src/webdav/impls/certificate_verifier.rs`），默认关。
- **RDP 证书默认不校验**（`session.rs` 的证书策略默认 `ignore`）。
- **macOS 版没有签名公证**，说明里让用户自己去掉隔离属性。

做得对、可以对照的：密码类型释放时清零、调试输出打码（`src/config/struct/secret.rs`）；按键日志打码；会话日志不记按键；命令行和 MCP 遇到没确认过的主机密钥一律拒绝；更新包只认自家发布地址并校验 SHA-256。

## 6. 工程做法里值得学的

- **连接回归手册**（`tests/CONNECTION_REGRESSIONS.md`）：连接相关改动要跑哪些测试、认证组合覆盖什么、必须一直成立的规则（比如保存连接永远不要求测试连接成功）、测试证明不了什么。
- **端到端测试用本机假服务器**：Python 的 paramiko 起服务器，测多级跳板的认证组合，还会故意卡住某一步看超时（`tests/ssh_jump_chain_e2e.py`）；不连真机、不用真凭据。
- **「修复前复现」开关**：测试能切到修复前的行为，证明它真能抓住那个 bug。
- **界面测试无头渲染并导出截图**（`tests/ui_*.rs`）。
- **钉死版本的依赖上面写原因和 issue 号**（`Cargo.toml`），我们可以照做。
- **发版脚本先查版本号一致**（标签、`Cargo.toml`、`Cargo.lock`、程序自报的版本），`scripts/release.ps1`。
- 它的空档：发版不跑测试，CI 只在改到部分目录时跑测试，依赖安全检查要手动跑。

## 怎么更新这份调研

```bash
git clone --depth 50 https://github.com/yituorou/meatshell.git <会话临时目录>/meatshell
```

看它的 `CHANGELOG.md`（中英对照，每条带 issue 号）从 0.8.5 往后的新条目，和第 1、2 节对一遍。变化大就另写一份 `docs/research/<年月>-meatshell.md`，在 [process.md](../handbook/process.md#参考项目) 里把链接换成新的。
