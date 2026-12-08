# 兼容性

> **管什么**：要兼容哪些 SSH 服务器和算法、监控在哪些系统上能用、终端显示要过哪些手测。
> **什么时候更新**：加了算法或监控的支持、实测了新环境、用户报了兼容问题。
> **上次复核**：2026-10-18

现在只有已知事实和清单。**实测矩阵在 M1 收尾时跑**（要用 Docker 起各版本的服务器，本机 Docker 现在没开），跑完把下面的“现状”一列填上。依据见调研 [附录 C 第 2 节](../research/2026-10-appendix-c-ssh-client-concerns.md)。

## SSH 算法

**现状**：russh 0.64 的默认算法，已经包含后量子密钥交换和防 Terrapin 的 strict kex。根 `Cargo.toml` 里 russh 只开了 `ring`、`rsa`、`flate2` 特性，没开 `des`（3des-cbc）和 `dsa`。

**OpenSSH 一路在收紧**（逐版本表见附录 C 2.1）：8.8 默认禁用 `ssh-rsa`（SHA-1 签名）；9.0 默认后量子混合密钥交换；10.0 删除 DSA、服务端默认关掉有限域 DH。新服务器一般没问题，难连的是老服务器和网络设备，它们只有旧算法。

**策略（待定，做到“旧设备连不上”的问题时定）**：默认用 russh 的默认算法；旧算法按主机单独打开，打开了在状态栏标黄提示；要不要开 russh 的 `des`、`dsa` 特性要明确决定，它们会让 WASM 包变大、攻击面变大。OpenSSH 自己的做法是按主机“追加”旧算法，对方支持更强的时仍然选强的（附录 C 2.2）。参考项目 meatshell 的做法：为老服务器和网络设备开了 russh 的 `des`（没开 `dsa`），并因为有用户连不上 1024 位 RSA 主机密钥的老服务器，升级了 russh 和 ssh-key（见它 `Cargo.toml` 里的注释和 issue #172、#564，[调研](../research/2026-11-meatshell.md)）。

## 认证方式

| 方式 | 支持 | 说明 |
|---|---|---|
| 密码 | 是 | |
| 私钥（Ed25519、RSA，可带口令） | 是 | |
| 不需要密码（SSH 的 none 认证） | 是（2026-10-18） | 没存密码时先试它；空密码只靠它，不发空密码，免得服务器的防暴力破解记一次失败（[architecture.md](architecture.md#运行时约定)） |
| 键盘交互（keyboard-interactive，二次验证常用） | 是（2026-11-24） | 服务器不接受密码认证、只接受键盘交互时用它；问登录密码的提示用保存的密码自动回答，其余（验证码等）弹「二次验证」框问用户（[keyboard-interactive.md](../specs/keyboard-interactive.md)）。只在 russh 自带的服务端上测过，真服务器（Google Authenticator、Duo、走 PAM 的密码）未测 |
| 多重认证（`AuthenticationMethods publickey,password`、`publickey,keyboard-interactive`、`password,keyboard-interactive`） | 是（2026-11-24） | 私钥通过后服务器还要密码时，没存密码就弹密码框问一次（能记住）；还要键盘交互时接着走二次验证。别的组合（比如两把私钥）报「……EverShell 暂不支持这种多重认证」 |
| 服务器不接受所选的方式 | 说明原因（2026-11-24） | 按服务器在 none 那一步列出的方式判断，报「服务器不接受密码登录，仅允许：公钥」这类，不白发密码 |

## 主机密钥记录

格式和 OpenSSH 的 known_hosts 一样，能直接导入：支持哈希过的主机名、通配符、`!` 排除、`[主机]:端口`、`@revoked`（吊销）。**不支持 `@cert-authority`**（证书机构），这种行会跳过（[security.md](security.md#已知缺口2026-10-18)）。

## 服务器矩阵

| 服务器 | 代表系统 | 现状 |
|---|---|---|
| OpenSSH 最新版 | macOS 自带（test-sshd） | 通过（`scripts/check.sh` 每次都测） |
| OpenSSH 10.0 | 无 DSA、服务端无有限域 DH | 未测 |
| OpenSSH 9.x | Ubuntu 22.04 / 24.04 | 未测 |
| 所有者的服务器 | 系统和版本未记录 | 2026-10-18 连上过；SFTP 报过错（见下面“监控采集”的登录脚本一行） |
| OpenSSH 8.x | Ubuntu 20.04、CentOS 8 | 未测 |
| OpenSSH 7.4 | CentOS 7 | 未测 |
| Dropbear | 路由器、嵌入式 | 未测 |
| 只有旧算法的设备 | 老交换机（group14-sha1、aes-cbc、ssh-rsa） | 未测，可以用 OpenSSH 配置旧算法模拟 |

## 监控采集

监控靠一条 shell 命令读 `/proc`（`crates/ssh-core/src/monitor.rs`），不同环境差别很大。进程列表不用 `ps`（它的 CPU 是进程启动以来的平均值，几乎不动），改成读每个进程的 `/proc/<pid>/stat`，用 awk 截出要的几项，CPU 用前后两次采样的差值算（2026-10-23）：

| 环境 | 要注意的 | 现状 |
|---|---|---|
| 所有者的服务器 | 发行版未记录，下次连上后看 `/etc/os-release` | 连上过，监控显示是否正常没有确认 |
| Debian / Ubuntu | 最常见的环境 | 未单独测 |
| CentOS 7 | 老内核没有 MemAvailable | 代码里已兼容，未实测 |
| Alpine / BusyBox | 进程列表靠 awk；BusyBox 的 awk 应该支持用到的写法；`getconf` 可能没有，取不到页大小时按 4K 算 | 未实测 |
| 各种 awk | 用到 `getline` 读进变量、`match`、`split`、`substr`，不碰 `$0` 和字符串常量 | 2026-10-23 在 macOS 自带 awk 上，经 sh / bash / zsh / tcsh / csh 跑过；gawk、mawk、BusyBox 未实测 |
| Docker 容器里 | `/proc` 显示的是宿主机的内存，用户会误以为内存很多；应读 cgroup 的限制 | 未处理 |
| 非英文语言环境 | 命令输出会变 | 命令里已经强制 `LC_ALL=C` |
| 登录脚本会打印文字 | 污染命令输出和 SFTP 数据 | SFTP 有已知问题（[pitfalls.md](pitfalls.md#sftp-报-packet-length-limit-exceeded2026-10-18)） |
| 挂死的网络文件系统（NFS） | `df` 卡住不返回，杀也杀不掉 | 2026-11-24 起磁盘单独一条命令，超时只影响磁盘（快照里 `disksStale` 为 true），三次超时后这条连接不再采磁盘（[architecture.md](architecture.md#运行时约定)）；超时逻辑用假服务器测过（`monitor.rs` 的 `hung_df`），没在真 NFS 上试 |
| macOS / BSD 服务器 | 没有 `/proc` | 应该显示“不支持”而不是报错；test-sshd 上是 `supported=false` |
| 进程页、网络页开着时 | 同一条命令末尾多跑 `ps`、`ls -l /proc/*/exe`、`ss`（规格 [monitor-tabs.md](../specs/monitor-tabs.md)）。BusyBox 的 `ps` 不认 `user:32`（`-e` 它会忽略），报错后退回 `ps -o pid,user,args`；没有 `ss`（最小化的容器、很老的系统）网络页显示提示；不是 root 登录看不到别的用户的进程：网络页那几行 PID 和名称为「-」，进程页的位置为空 | 2026-10-23 只在单元测试的样例和 test-sshd（macOS，监控不支持）上跑过，没上过真 Linux |

建议的改法（做的时候再定）：容器里读 cgroup v2 的 `memory.max` / `memory.current`（附录 C 2.6）。

## 终端显示

**现状**：xterm.js 6，只装了自适应大小的插件；TERM 按连接“高级”页的设置（`xterm-256color`、`xterm`、`vt100`，默认第一种）；服务器的编码可选 UTF-8、GBK、Big5，GBK、Big5 的输出在内核里转成 UTF-8（2026-11-24，[advanced-options.md](../specs/advanced-options.md)；GBK 在 test-sshd 上用 `printf` 和 `od` 测过，真 GBK 服务器未测）；滚动缓冲 5000 行。

**建议加的**（附录 C 2.5、2.6）：Unicode 11 插件（中文和 emoji 宽度才对）、WebGL 渲染器（失败时退回默认渲染）。

**`clear` 之后保留之前的内容**（所有者 2026-11-28 提，2026-12-08 选定方案）：照 Mac 自带的「终端」，敲 `clear` 后屏幕清空，往上滚还能看到之前的内容。代码在 `packages/ui/src/core/terminal-clear.ts`，新建终端时（`session-manager.ts` 的 `openSession`）接上。

- 清屏（`ESC[2J`）时先把屏幕上的内容推进回滚区：xterm.js 的 `scrollOnEraseInDisplay`（说明里写的是模仿 PuTTY 的清屏）。只在普通屏幕上开，vim、htop 这类在备用屏幕上的照旧原地清：xterm 推的时候只推滚动区域里的行，程序设了滚动区域再清屏，区域外的行会留着（单元测试里试过）。
- 清回滚区的 `ESC[3J` 用 `term.parser.registerCsiHandler` 拦下不做，只拦参数为 3 的，别的 `ESC[J` 照常。Linux 上较新的 `clear` 清屏后紧跟着发它；Mac 自带的 `clear`（ncurses 6.0）也发，但发在清屏之前（2026-12-08 用 `clear | od -c` 看过）。Mac「终端」收到它怎么处理没有核实。`reset` 发的 `ESC c` 仍会清掉回滚区。
- 在普通屏幕上反复清屏的脚本（循环里 `clear` 再打印），每清一次就推一屏进回滚区。
- **清空终端内容**：真正清掉屏幕和回滚区，只留光标所在的那一行（一般是提示符）。入口是终端右键菜单、右上角 ≡ 菜单，快捷键 Mac ⌘K、其他系统 Ctrl+Shift+K（有模态窗开着时不作用）。全屏程序（备用屏幕）开着时不能清：菜单项变灰，快捷键不作用，因为 xterm 的清空作用在当前屏幕上，会弄乱这些程序的界面。
- **终端右键菜单**：复制（有选中的文字时）、粘贴（连着时）、搜索…、清空终端内容。终端里的程序在接收鼠标点击（开了鼠标的 tmux、vim）时，右键交给程序，按住 Shift 再右键才弹菜单。「粘贴」用 `navigator.clipboard.readText()` 读剪贴板，Mac 桌面版（WKWebView）上可能先弹出系统的「粘贴」小按钮、单击后才粘贴，这一点没在桌面版上试过；读不到时提示改按 ⌘V。其他系统的复制、粘贴快捷键（菜单上写的 Ctrl+Shift+C / V）还没接上。
- AI 标签页从缓冲区取命令输出（[ai-channel.md](../specs/ai-channel.md)）：AI 执行 `clear`、命令里夹着 `clear` 时，取到的输出都对，`clear` 之前的那段也取得到（以前会被清掉）；AI 命令还在跑时所有者清空终端内容，从缓冲区最上面取，并注明更早的已不在。测试在 `core/__tests__/terminal-clear.test.ts`。

**手测清单**（改了终端相关的代码、升级 xterm.js 时过一遍；网页版 `?mock` 的假终端测不了这些，要连 test-sshd 或真服务器）：

- vim：打开、编辑、退出后屏幕恢复
- tmux：分屏、鼠标点选、真彩色
- htop：刷新正常、颜色对
- 中文和 emoji：宽度对齐、不重叠
- 中文输入法：候选框位置、回车上屏
- 粘贴多行文字：括号粘贴生效，不会一行一行直接执行。bash 5.1 以上、zsh 会把粘贴进来还没执行的文字反色显示，按回车或任意键后恢复，这是 shell 自己的功能，不是显示错误（2026-11-29 所有者报过一次「显示问题」，截图就是这个）
- `less` 里滚动鼠标
- `clear`：屏幕清空，往上滚能看到之前的内容；清空终端内容（⌘K、右键菜单、≡ 菜单）后回滚区清空，只留提示符那一行；vim、htop 里 ⌘K 不作用，退出后之前的内容还在
- 终端右键菜单：复制、粘贴（Mac 上看会不会先弹系统的「粘贴」小按钮）、搜索…；开了鼠标的 tmux 里右键交给 tmux，按住 Shift 再右键弹菜单
- 改变窗口大小：内容重新排版，`stty size` 跟着变
- 大量输出（`yes`、`cat` 大文件）：Ctrl-C 能及时停（自动测试 `real_openssh_yes_then_ctrl_c` 管着，手测看界面有没有卡）
- 断网（关 Wi-Fi 或拔网线）：约 1 分钟内标签显示断线和原因，能一键重连

## 客户端系统

- **macOS**：所有者用的是 macOS 27。最低支持哪个版本还没定，第一次给别人用之前定（[release.md](release.md)）。macOS 27 上 Tauri 的标题栏问题见 [pitfalls.md](pitfalls.md#macos-27-上-tauri-窗口的标题栏不跟深色2026-10-18)。
- 网页版、Windows、手机：到各自的分册再写（见 [CLAUDE.md](../../CLAUDE.md) 的分册索引）。
