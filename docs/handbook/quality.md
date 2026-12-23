# 质量关卡

> **管什么**：改完怎么验（按改动选一档）、每种验法的具体做法、什么必须有测试、守则的自动检查、CI 和依赖检查（cargo-deny、Dependabot）、哪些要所有者自己试。
> **什么时候更新**：加了新的验法或检查、某种改动反复漏验、验证步骤和实际对不上、改了 CI 的配置。
> **上次复核**：2026-12-09

## 验证分级

分级表在总纲 [CLAUDE.md](../../CLAUDE.md#改完怎么验)（每个会话都会读到，只在那里维护一份）。这里讲每种验法具体怎么做。

## A. 网页版 `?mock`：界面改动的主力

假后端（`packages/ui/src/mock`）模拟连接、终端、文件和监控，不用连服务器。桌面端和网页端用的是同一套界面代码，所以界面改动在这里验就够了。用 App 的**内置浏览器**（`mcp__Claude_Browser__*` 这组工具），不用 Chrome 扩展。

1. **打开预览**：先跑 `scripts/web-preview.sh`，它只推荐一个地址：本文件夹已经有在跑的网页版就直接 `navigate` 过去（改动会热更新）；没有的话告诉你 `preview_start` 哪一条。`preview_start` 只能打开到端口为止，打开后再 `navigate` 到带 `/?mock` 的地址。新 worktree 先 `scripts/setup.sh`，没有 WASM 包网页版打不开。共享文件夹里别的会话也在改界面时，热更新会把它没写完的改动一起显示出来，这种情况要在自己的 worktree 里验。
2. **窗口大小**设成桌面版默认的 1200×780：`resize_window {width: 1200, height: 780, colorScheme: "dark"}`。
3. **深色**：先确认应用里的“外观”是“跟随系统”——`javascript_tool` 跑 `localStorage.getItem('evershell.appearance-mode')`，结果是 `null`（从没改过）或者带引号的 `"system"`（存的是 JSON）才对。不对就点右上角菜单（≡）→ 外观 → 跟随系统。然后截图、看细节。
4. **改了深色的颜色变量时，再验一次手动深色**：菜单 → 外观 → 深色，核对一遍，**马上**切回“跟随系统”。深色变量写了两组，跟随系统只用到其中一组（见 [pitfalls.md](pitfalls.md#颜色要一起改的几处)）。这个设置存在浏览器里，同一个地址的其他预览也会跟着变，所以别忘了切回。
5. **浅色**：`resize_window {colorScheme: "light"}`，截图、核对。改了次要文字、主文字的颜色时，浅色界面下再换一个深色的终端背景预设，看选中标签上的字：选中标签的文字颜色跟着终端底色走，不跟界面深浅走。
6. **收尾**：`resize_window {preset: "desktop"}` 只恢复窗口大小，不动深浅色模拟，要另外把 colorScheme 设回所有者 App 的主题（拿不准就设 dark）。
7. **看连上服务器后的样子**：左上角文件夹图标打开连接管理器 →「新建连接」→ 主机随便填（如 `demo.local`）、填个用户名 → 保存 → 选中后连接。第一次连每台假服务器都会先弹主机密钥确认，和真的一样。约定的特殊输入（完整说明在 `packages/ui/src/mock/mock-backend.ts` 开头的注释）：
   - 主机含 `fail`：连接失败；含 `bsd`：监控不支持；密码填 `wrong`：认证失败。
   - 主机含 `rekey`：接受过一次主机密钥后再连，服务器会换一把，看“密钥已改变”的警告。
   - 主机含 `retype`：接受过一次主机密钥后再连，服务器改出示另一种类型的（ECDSA），看“此前记录的是另一种类型的密钥”的警告。
   - 主机含 `flaky`：连上 8 秒后像网络断了一样断开，看断线提示。
   - 主机含 `slow`：网络很慢，列目录、查文件信息多等 1.5 秒，传文件约 20KB/s，看“正在载入”和进度。和 `nopass` 一起用（如 `nopass-slow.local`）就不用填密码。
   - 主机含 `otp`：认证通过后弹「二次验证」框，验证码 `123456`，填别的报「验证信息不正确」；含 `otp2` 时一次问两项（账号随便填、验证码），看多个输入框的排法。如 `nopass-otp.local`。
   - 主机含 `keypass`、认证方式选「公钥」（私钥库里导入一段随便的 `-----BEGIN OPENSSH PRIVATE KEY-----` 文字，名称要填）：私钥之后弹密码框要密码，填 `wrong` 报密码不对，勾「记住密码」后重连不再问。和 `otp` 一起用（如 `keypass-otp.local`）看私钥 + 密码 + 验证码三步。
   - 密码留空时只有主机含 `nopass` 能直接连上（模拟不要密码的服务器）；其他主机先报认证失败，再弹框要密码。
   - 远程桌面（2026-12-10）：连接列表里预置了三台假的远程桌面（win-test、win-changed、win-drop，密码已存好），也可以在「新建连接」按钮的下拉里选「远程桌面连接」新建。第一次连照样先弹证书确认；主机含 `changed` 看「证书已改变」，含 `drop` 连上 5 秒后像断网一样断开，看自动重连；含 `fail` 连不上；密码填 `wrong` 认证失败，弹框重新填写用户名和密码。完整约定在 `packages/ui/src/mock/mock-rdp.ts` 开头的注释。
   - 高性能模式（设计稿第 8 节）：连接列表里预置了一组 `hp-` 开头的远程桌面（除 `hp-nopw` 外密码都已存好），按主机名里的词触发各种情况，可以组合，完整约定在 `packages/ui/src/mock/mock-stream.ts` 开头的注释。先连上远程桌面再单击工具栏上的「高性能」：`hp-fresh` 右下角进度卡三步（连接高性能组件、验证 Windows 账户、切换）后切过去；`hp-legacy` 存的是旧版留下的凭据，当作没有凭据，同样先验证再切；`hp-absent` 出安装框，「在远程桌面中安装」走四步进度（「启动安装程序」那一步本机的键盘鼠标不发给远程），「获取安装包…」约 8 秒后算作装好了、自动继续；`hp-deny` 安装时拒绝确认（「安装失败」）；`hp-badpw`、`hp-nopw` 重新输入密码；`hp-notallowed`（「更换账户…」）、`hp-ratelimit`（倒数 30 秒）、`hp-full`、`hp-unavail`、`hp-nosupport`、`hp-gone`、`hp-mismatch`（「更新」）各是一种说明框；`hp-enrolled` 已授权直接连（先交接远程桌面的会话，约 1 秒，界面上只有「正在连接」）；`hp-refuse` 交接被拒绝，照样切过去，假画面的方块上写「登录界面」；`hp-revoked`、`hp-rekey` 连上前报授权失效、身份变了，画面中间「重新验证」；`hp-relink` 连上 4 秒后断线，看「连接已中断，正在重新连接…」；`hp-kicked` 连上 4 秒后被对方断开、不自动重连。勾了默认启用、打开就直接进入的：`hp-slow`（约 3 秒「正在等待画面…」）、`hp-down`（连不上）、`hp-oldhost`（版本不一致，「更新」先切回标准模式再装）。同时开两个直接进入的，第二个按标准模式打开并说明是哪个标签占着。连上以后：指针由本机画（在白色方块上是手形、在任务栏上是文本光标、在左上角「游戏区」里藏起来；截图里看不到指针，用 `javascript_tool` 读画面占位 `.stream-hole` 的 `style.cursor`），在画面里按 ⌘C 假装远程复制了一段文字，本机复制的文字显示在假画面的任务栏上；「画面」菜单里改画质、帧率、分辨率不断开（假画面任务栏上的帧率、大小跟着变），改缩放后假画面里的方块、文字跟着变大，任务栏写当前缩放（主机名含 `noscale` 的会话缩放一组是灰的）。编辑连接的「高性能」页：有凭据的显示授权、版本、「撤销授权…」「更新」「卸载…」，没有凭据的显示「未授权」和「获取安装包…」。高性能模式下画面是一块会动的假画面，画在网页最底层，露出来说明透明那一套是通的；内置浏览器的窗格藏在后台时页面不跑动画，假画面画不出来（白一块），要看画面得把窗格显示出来。以前版本预置的演示连接（编号以 `mock-hp` 开头的）打开 `?mock` 时会换成现在这一组。
   - 旧加密算法（2026-12-16）：连接列表里预置了「老交换机」（192.168.1.1，密码已存好），主机含 `legacy` 的也算：只支持旧算法，先弹「仅支持旧加密算法」的安全警告，允许后连上，状态栏地址后面出现黄色「旧算法」标签，单击看说明框；快速连接填 `legacy-nopass.lan` 时弹框里没有「允许并保存」。在 `?mock` 里点过「允许并保存」后再连不弹框，要先到「高级」页取消勾选。小窗里看用 `?mock&view=session-window&kind=legacy`。完整约定在 `packages/ui/src/mock/mock-legacy.ts` 开头的注释。
   - 云同步（左上角「同步状态」）：假同步服务器只在内存里，刷新页面就没了（之后状态是「需重新登录」，点「退出同步」重来）。每个地址都预置了账号 `demo`、同步密码 `demo1234`，登录能看到合并结果；地址含 `invite` 时注册要邀请码 `evershell`，含 `closed` 时不开放注册，含 `offline` 时连不上。

   连接列表存在浏览器里，下次还在（5173 和 5174 各存各的）。
8. **核对细节**：
   - 放大看：`computer {action: "zoom"}`；
   - 文字：`get_page_text` / `find`；点元素先用 `find` 按文字拿 ref，比按坐标稳；
   - 颜色：读变量 `getComputedStyle(document.querySelector('.app')).getPropertyValue('--muted')`；文字颜色用 `getComputedStyle(元素).color`，背景用 `.backgroundColor`。注意 `.app-root` 是 `display: contents`，在它上面读不到。

**小的视觉改动**（调颜色、间距、字号）不用出设计稿，改前改后各截一张对比图给所有者挑（[process.md](process.md#2-设计稿)）。颜色要保证看得清：正文和背景的对比度至少 4.5:1（网页无障碍标准 WCAG AA 的要求）。

网页版看不到的：原生标题栏和红绿灯、窗口拖动、菜单栏、钥匙串、本机文件对话框。这些走 B。

## B. 原生窗口：只截图，不操作

用在：窗口外观（标题栏、红绿灯、透明、拖动区域）、`tauri*.conf.json`、`capabilities/`、`apps/desktop/src` 里只在桌面端生效的代码。

1. `scripts/mac-preview.sh`：编调试版 .app → 关掉它自己上次开的那个 → 打开 → 等窗口出现 → 截图。最后一行是截图路径，用 Read 看。调试版编好后会搬进 `target/mac-preview/app.noindex/`，聚焦搜索不收录。
2. 放大细节：`scripts/mac-window.sh shot --pid <进程号> --crop x,y,宽,高`，坐标用窗口里的点（和 CSS 像素一样），自动换算 Retina。
   - 看连接管理器窗口：`EVERSHELL_OPEN=manager scripts/mac-preview.sh`，调试版启动 4 秒后会把它亮出来（只有调试版认这个变量），再 `scripts/mac-window.sh shot --pid <进程号> --name 连接管理器`（`--name` 按窗口标题找）。编辑窗口要先连上服务器，开不出来，请所有者截图。
   - 看点主窗口关闭按钮后的“确定要关闭窗口吗”：`EVERSHELL_OPEN=close scripts/mac-preview.sh`，调试版启动 4 秒后会像点了关闭按钮一样，再截主窗口。
   - 看会话小窗（标签移出来的窗口）：`EVERSHELL_OPEN=session scripts/mac-preview.sh`，调试版启动 1 秒后像主窗口那样预先建好备用小窗，4 秒后像「移到新窗口」那样把它亮出来（标题「会话窗口」，不带会话，里面是「该窗口中没有会话」），再 `scripts/mac-window.sh shot --pid <进程号> --name 会话窗口`。看标题栏、红绿灯、底色；拖出、拖回、跨窗口拖文件只能请所有者试。
3. 看完 `scripts/mac-preview.sh --stop`。它只关自己开的调试版并删掉它，所有者在用的窗口不受影响。所有者要求电脑上只留 `build/` 这一份应用（2026-10-23）。
4. 截图报错或截出来全黑：所有者的屏幕锁着（[pitfalls.md](pitfalls.md#屏幕锁着时截不了原生窗口2026-10-18)），等他回来或请他看。

**为什么不能点、不能操作**：

- 不申请“控制电脑”。所有者不会点授权，以前两次都白等到超时。后台往 Tauri 窗口发按键还会丢键，模拟拖动也带不动窗口。
- 不改系统设置，包括系统深浅色。所以原生窗口只能看到系统当前的颜色（所有者平时用深色）。另一种颜色：界面部分在网页版看，标题栏这类原生部分请所有者切换后截图。
- 调试版和所有者的正式版共用数据，只看不动（[pitfalls.md](pitfalls.md#调试版和正式版共用所有者的真实数据)）。

## C. Rust 测试和本机测试服务器

- `scripts/test-sshd.sh start`：127.0.0.1:2222，密钥登录，带 SFTP。本文件夹已经在跑就直接复用。`scripts/check.sh` 发现它在跑会自动带上，结果里会注明“用 test-sshd”还是“会被跳过”。
- **在 worktree 里**，主文件夹的 test-sshd 对你是“没在运行”，2222 又被它占着，要换端口：`PORT=2232 scripts/test-sshd.sh start`。
- **没开的话，连真服务器的测试会打印“跳过”然后算通过**，“全部通过”不等于连服务器测过。
- 只跑一个测试：`eval "$(scripts/test-sshd.sh env)" && cargo test -p ssh-core --test real_server sftp_roundtrip`（按名字子串匹配，全名是 `sftp_roundtrip_in_tmpdir`）。
- `--noisy`：SFTP 启动前打印一行字，复现“登录脚本有输出”的服务器。
- **开工前就在跑的 test-sshd 不是你的，用完别 stop**；自己开的用完 `scripts/test-sshd.sh stop`，不停也行。
- 测试服务器是 macOS 自带的 sshd，测不了 Linux 专属的东西（见 E）。
- **远程桌面不用 test-sshd**（2026-12-10）：`apps/desktop/src-tauri/tests/rdp.rs` 自己在 127.0.0.1 的随机端口起一个假 RDP 服务器（用 `ironrdp-acceptor` 搭的，有 NLA，可以开图形通道），`check.sh desktop` 每次都跑，不会被跳过。它不测剪贴板、声音、远程指针、调分辨率（这些的数据处理由 `crates/rdp-core` 的单元测试管），真机上的表现见 E。只跑它：`cargo test -p evershell-desktop --test rdp`。

## D. 网页链路

`scripts/check.sh web`：重编 WASM 包、类型检查；test-sshd 开着时临时起一个 Node 中转，跑 `scripts/e2e-web-ssh.mjs`（主机密钥确认、终端、50 次按键顺序、2MB 输出、`yes` 后 Ctrl-C 多快停下、监控（含改进程 / 网络详情后马上重采）、系统信息、SFTP 上传下载）。

- 新 worktree 先 `npm install --prefix services/relay-node`，不然中转起不来，端到端测试报“超时（10s）”（[pitfalls.md](pitfalls.md#网页端到端测试报超时10s2026-10-18)）。

- 它会重写 `crates/ssh-wasm/pkg`，本文件夹开着的网页版会跟着刷新。
- Workers 中转的本地调试见 [m0-report.md](../m0-report.md) 的“怎么在本机复现”。
- 在浏览器里用真后端：网页版不带 `?mock`，菜单里“中转设置…”填中转地址和令牌。

## E. 要所有者自己试的

这些自动化验不了，写进回复请他试：

- 原生窗口里的交互：拖动窗口、菜单、快捷键、钥匙串弹框。
- 连他自己的 Linux 服务器：监控数据（读 `/proc`）、密码登录、二次验证、他服务器上的登录脚本。
- 连他家里那台 Windows 测远程桌面（连之前先问他）：画面、鼠标、打字、⌘C 和 ⌘V、调窗口大小、声音、断网重连、证书首次确认和变更。Windows 密码由他自己输入。
- 细微的视觉问题：请他截图，不要自己操作电脑去看。
- 改了终端显示相关的代码：照下面「性能预算」最后一条试刷屏和大文件。

## F. Windows 被控端

改了 `apps/host`、`vendor/airhand/airhand-host`，或者它用到的 `crates/hp-host`、`hp-relay`、`hp-enroll` 里 Windows 才编的部分（2026-12-19 起）。Mac 上 `scripts/check.sh core` 只保证它不拖垮工作区（Mac 上它是个空程序），真正的编译和测试在 Windows 上，怎么连、怎么准备见 [environment.md](environment.md#在-windows-上编译和测试)。

1. **编译和 clippy**：`scripts/win-build.sh sync-cargo clippy -p evershell-host -p evershell-host-setup -p evershell-host-arboard -- -D warnings`（vendor 里上游代码的警告不算，已经在模块上关掉；不要带 `--all-targets`）。改了 hp-* 再跑 `scripts/win-build.sh cargo test -p hp-enroll -p hp-relay -p hp-host -p hp-control -p evershell-host-setup`。`evershell-host` 在 Windows 上不跑整包 `cargo test`：vendor 里上游模块自带的测试用到真的 airhand-dock（我们换成了空库），编不过（2026-12-19）。**能跑的部分借图标程序跑**（2026-12-20）：图标程序只编进剪贴板相关的模块，`scripts/win-build.sh cargo test -p evershell-host --bin evershell-host-tray` 跑剪贴板文件管道（`clippipe`）、服务拉起图标程序的会话规则（`tray_launch`）、图标程序的通道和三种状态（`pipeserve`、`trayipc`、`tray`）、日志的清洗和限频（`logging`、`stats`、`throttle`）、状态目录的核对和运行系统工具（`statedir`、`dirs`、`ps`，要提升的身份，经 SSH 跑就是；只在自己建的临时目录里做）、交接里碰系统接口的那一层（`handover`，不会真的接管）和 vendor 里 `clipboard`、`clipfiles` 自带的测试；动真剪贴板的几条标了 `#[ignore]`，只在自己的电脑上、有桌面的会话里手动跑。`-p evershell-host-arboard` 是剪贴板写入记录那层薄壳的测试。新加的、能写成纯函数的判断放进这几个模块，就能在这里测。
2. **发行版和体积**：`scripts/win-build.sh cargo build --profile host-release -p evershell-host`，产物 `<目录>\target\host-release\evershell-host.exe`。2026-12-19 约 7.2 MB；明显变大要查是谁带进来的（做法见 [规格](../specs/high-performance-v2.md#被控端骨架施工结果2026-12-19)的体积一节）。
3. **真机**（只连所有者家里那台，先问他；连接信息放在本机临时文件里，不进仓库）：
   - 状态目录用 `D:\dev\run`，exe 拷到那里再运行（编译时会覆盖 `target` 里的那份，运行着的文件 Windows 不让覆盖）。
   - 防火墙只加名字以 `EverShellDev` 开头的规则：入站 UDP 33895、按程序放行、只限 Tailscale 网卡。
   - 被控端要在**有桌面的那个会话**里运行（SSH 进去是会话 0，采集不到桌面）：一次性计划任务 `schtasks /create /tn EverShellDevRun /tr "<exe> --run --state D:\dev\run --trust <试验程序的公钥>" /sc once /st 00:00 /it /f`，再 `schtasks /run /tn EverShellDevRun`。这样跑出来是登录用户的身份。
   - Mac 上：`cargo run -p airhand-ctl --example airhand_probe -- --state <目录> --print-identity` 拿公钥给上一步的 `--trust`；把被控端写的 `D:\dev\run\host-info.txt` 拷回来，`EVERSHELL_HOST=<主机> cargo run -p airhand-ctl --example airhand_probe -- --state <目录> --host-info <文件> --seconds 18 --wiggle --draw-cursor --repeat 5`。量帧率要 `--wiggle --draw-cursor`；量「静止画面的第一帧」两个都不加。
   - 不点击、不按键（试验程序只在画面中间小幅晃鼠标），不保存画面。
   - 测完：结束 `evershell-host` 进程、删计划任务和防火墙规则，再查一遍没有残留（进程、任务、规则、33895 端口）。同一台电脑上的 airhand 试用版（服务名 Airhand）不要动。
   - 日志在 `D:\dev\run\logs\evershell-host.log`，UTF-8；在 PowerShell 里看要 `Get-Content -Encoding UTF8`，不然中文是乱码。


**系统服务**（第 ④ 块起，2026-12-19）：正式运行是 `evershell-host install` 装上的服务，开发时也可以只用 `--run`。真机上测服务的做法：

1. 把编好的 `host-release` 拷到 `D:\dev\h4\`，在管理员 PowerShell（SSH 进去就是）里 `D:\dev\h4\evershell-host.exe install`；`status` 里应当是服务运行中、会话进程在会话 1、防火墙规则齐全。`Get-Process evershell-host -IncludeUserName` 应当有两个，都是 `NT AUTHORITY\SYSTEM`，一个在会话 0、一个在控制台会话。
2. 登记要一个本地账户（先问所有者；测完删掉）。Mac 上 `airhand_probe --state <新目录> --enroll <用户名>`，密码从标准输入给；它会在状态目录里存一份 `host-info.txt`，之后 `--host-info` 不带密码再连。
3. 结束会话进程（`Stop-Process` 控制台会话里的那个）时，Mac 上开着 `airhand_probe … --watch 30`，看自动重连和重连后的第一帧；`Restart-Service EverShellHost` 后不带密码再连；`revoke <前缀>` 时开着 `--watch`，会话应当马上断，再连被拒。
4. 再执行一次 `install` 是升级：`paired`、证书指纹不变。
5. 最后 `uninstall`，它自己会核对一遍；另外查 `Get-NetUDPEndpoint -LocalPort 33895`、`Get-Process evershell-host`、`C:\ProgramData\EverShell`。
7. **控制通道和显示设置**（会改那台电脑的分辨率和缩放：先 `quser` 看控制台会话空闲超过 5 分钟、先问所有者；测前测后都记下分辨率、刷新率和登录用户的 `PerMonitorSettings`，最后核对完全一致）：`airhand_probe … --ctl "displays;scale=125;sleep=4;restore"`，`mode=宽x高` 改分辨率；`--ctl-only` 不开会话（看没登记、没有会话时的回答）。
8. **图标程序**：`install` 后服务会在已登录的会话里以该用户的身份拉起它（2026-12-20 起；`service.log` 里有「已在该会话里以登录用户的身份启动图标程序」），没有的话在控制台会话里用计划任务起它（平时登录时由 Run 项起），`Get-Process evershell-host-tray -IncludeUserName` 应当是登录用户；菜单动作用 `evershell-host tray-call …` 在控制台会话里驱动（做法见 [pitfalls.md](pitfalls.md#改缩放图标程序的几件事2026-12-19)）。
6. 锁屏、登录界面、「用户账户控制」、切换用户、开机后登录前、Ctrl+Alt+Del 这些从 SSH 测不了，见[规格](../specs/high-performance-v2.md#请所有者试服务)的清单。

10. **剪贴板里的文件**（经图标程序，[规格](../specs/high-performance-v2.md#通知区域的图标程序)）：从 SSH 测不了（SSH 是会话 0，没有桌面、剪贴板也不是登录用户的），要所有者坐在电脑前或从主控端连上去试。只看 Windows 这一侧、不经主控端时：`agent.log` 里有「剪贴板文件的管道已建立」和「图标程序已连接」；在任务管理器里结束图标程序后有「图标程序已断开」，文字、图片照常同步；之后注销重新登录或重启服务（`Restart-Service EverShellHost`，服务启动时会拉起图标程序），又会连上。主控端发来的文字、图片写进剪贴板时 `agent.log` 里各有一条「剪贴板写入成功：文字 / 图片」或「剪贴板写入失败：…」。

9. **安装包**（改了 `apps/host-setup`、`install.rs`）：`scripts/win-build.sh host-package` 出包后拷到 `D:\dev\h6\`，用 `Start-Process <安装包> -ArgumentList "/quiet" -Wait -PassThru` 看退出码（表在[规格](../specs/high-performance-v2.md#安装包2026-12-19)）；回滚用 `EVERSHELL_INSTALL_FAIL_AT=<步骤>`；交互模式用计划任务以登录用户最高权限运行、加 `EVERSHELL_SETUP_DIALOG_SECONDS=5`；网络位置用 `\\localhost\D$\…`；最后按「应用」条目的 `QuietUninstallString` 卸载并核对无残留。

## 什么必须有测试

| 改动 | 测试 | 放哪 |
|---|---|---|
| 导入导出的解析 | 单元测试 + 编造的样例文件（不用任何人的真实配置） | `packages/ui/src/core/importers/__tests__`、`__fixtures__` |
| 加密、保险箱 | 单元测试，含打不开、钥匙不对、版本更高等异常情况 | `crates/vault`、`apps/desktop/src-tauri/src/secrets.rs` |
| 数据格式升级 | 每个旧版本留一份样例，测迁移（规则见 [data.md](data.md#格式版本和迁移)） | 和格式代码放一起 |
| SSH 协议行为 | 连 test-sshd 的测试（真的 OpenSSH） | `crates/ssh-core/tests/real_server.rs`、`apps/desktop/src-tauri/tests` |
| 异常服务器（不说话、超时、发怪数据） | 进程内的假服务器，想让它怎么坏就怎么坏 | `crates/ssh-core/tests/shell.rs` 的 `start_server` |
| 远程桌面的协议数据（证书指纹和记录行、按键表、画面矩形、剪贴板、声音解码） | 单元测试 | `crates/rdp-core/src` 各文件里 |
| 远程桌面的连接路径（证书在凭据之前、冒充者过不了 TLS、认证失败、取消） | 进程内的假 RDP 服务器 | `apps/desktop/src-tauri/tests/rdp.rs` |
| 网页链路 | `scripts/e2e-web-ssh.mjs` | |
| 桌面端命令交给界面的结构化返回、错误（新加或改字段时） | 单元测试把它序列化成 JSON，逐个核对界面读的字段名（serde 的 `rename_all` 写在带标签的枚举上只改变体名，不改变体里的字段名，要另加 `rename_all_fields`；2026-12-16 旧算法的错误漏了它，桌面端只报错、不弹询问框，`?mock` 和内核测试都看不出来）。照 `commands.rs` 的 `connect_error_fields_match_the_frontend` 写 | 和命令放一起，如 `apps/desktop/src-tauri/src/commands.rs` |
| 修 bug | 能写就先写一个会失败的测试 | 跟着被测代码 |

界面目前没有自动化测试，靠网页版 `?mock` 看。终端显示的手测清单在 [compatibility.md](compatibility.md#终端显示)。

`packages/ui` 的测试文件也做类型检查：`check.sh ui` 的「ui 类型检查」先用 `tsconfig.json` 查正式代码（排除了 `__tests__`，测试不进正式构建），再用 `tsconfig.test.json` 查测试文件。后者的 `exclude` 必须清空，否则会继承上一份的排除，测试文件一条都不查（2026-12-08 发现此前一直如此，补查出 12 条错误，都是测试里的假数据没跟上接口新加的字段）。产品接口加了必填字段，测试里手写的假数据要一起补上。

## 守则的自动检查

`scripts/check-guards.sh`（`check.sh ui`、`core` 和 `sync` 会跑）把能机械判断的规矩变成检查：`packages/ui` 不准 import Tauri、不准直接读写浏览器存储、组件里不准写死 ⌘、判断回车前要先用 `isImeKey` 判断输入法；`packages/ui/tsconfig.test.json` 必须清空 `exclude`；内核（`crates/ssh-core`、`crates/vault`、`crates/ssh-wasm`、`crates/rdp-core`）里不准直接起 tokio 或系统线程、不准直接用 `std::time::Instant` 或 `tokio::time`；同步服务管理后台的页面（`services/sync/src/admin/`）不准出现 `innerHTML`；同步服务只在 `limit.ts`、`node.ts` 里读取客户端 IP 的请求头；实际编译的依赖里不准出现 aws-lc（远程桌面那次起改用 `cargo tree` 看所有平台的编译依赖图，不再 grep `Cargo.lock`，原因见 [pitfalls.md](pitfalls.md#加密后端只能用-ring不能用-aws-lc-rsm0)；所以这个脚本也要用到 cargo，`cargo tree` 跑不起来时算违反）。

AI 最常犯的错是知道规矩、写的时候忘了，所以**新定的规矩能用 grep 判断的，都加进这个脚本**，照脚本里的样子写一条，违反时提示怎么改（调研附录 A 第 3.3 节，参照 Clash Verge Rev 的做法）。

## CI（GitHub Actions）

配置在 `.github/workflows/check.yml`，2026-12-09 建（所有者当天同意在公开仓库上开），依据是调研[附录 B](../research/2026-10-appendix-b-lifecycle.md) 第 12.3、13 节。CI 跑的就是本机验证用的那几个脚本，本机能复现。

**什么时候跑**：推送到 main、每个 PR（包括 Dependabot 开的）、每周一 UTC 1:23（代码没动也会有新的安全公告）、在 Actions 页面手动点 Run workflow。同一个分支有新推送时，还在跑的旧运行会被取消。

**跑什么**：两个任务同时跑。

| 任务 | 机器 | 做什么 | 大约多久（2026-12-09 估计，跑过几次后按实际改） |
|---|---|---|---|
| `check.sh all（macOS）` | `macos-26`（Apple 芯片） | 装 Rust stable（带 WASM 目标、llvm-tools、clippy）、和 `Cargo.lock` 同版本的 wasm-bindgen-cli、Node 26；`npm ci` 装根目录、`services/relay-node`、`services/sync` 的依赖；系统 clang 编不了 wasm32 时改用 Homebrew LLVM；`scripts/setup.sh`；`scripts/test-sshd.sh start`；`scripts/check.sh all` | 没缓存约 25 分钟，有缓存约 10 分钟；超过 60 分钟算失败 |
| `cargo-deny（安全公告、协议、来源）` | `ubuntu-latest` | `scripts/check-deny.sh`，分「安全公告」和「协议、来源、禁用的包」两步，前一步失败后一步照跑 | 1～2 分钟；第一次要先编 cargo-deny，多 5 分钟左右 |

**CI 上不跑的**，以及原因：

- **`--noisy` 版 test-sshd**：它是用来复现[还没解决的 SFTP 问题](pitfalls.md#sftp-报-packet-length-limit-exceeded2026-10-18)的，连它跑 SFTP 测试现在会全部失败（2026-12-09 试过，`real_server` 里 12 条挂），`check.sh` 也不用它。修好这个问题、补上对应的测试后，再在 CI 里起它、跑那条测试。
- **钥匙串测试** `system_keychain_roundtrip`：本来就标了 `#[ignore]`，只手动跑。
- **原生窗口**（[B](#b-原生窗口只截图不操作)）、**要所有者自己试的**（[E](#e-要所有者自己试的)）、**Linux 服务器上的监控**：CI 机器上测不了，和本机一样靠所有者试。
- **`services/relay-worker`**：`check.sh` 本来就不查它。它的依赖升级 PR 在 CI 上是“空过”的，合之前要在本机跑 `npm ci --prefix services/relay-worker && npm run typecheck --prefix services/relay-worker`。
- **npm 依赖的协议和漏洞**：cargo-deny 只管 Rust。npm 依赖的漏洞要靠 GitHub 的 Dependabot 安全提醒（见下面「GitHub 网页上的设置」），协议目前没有自动检查。

**和本机不一样的地方**：

- CI 用最新的 Rust stable，本机是所有者上次 `rustup update` 时的版本。Rust 新版本加的 clippy 警告会先在 CI 上报出来，照着改就行，本机 `rustup update` 后也能看到。
- CI 上 test-sshd 用默认端口 2222；没有所有者 Mac 上把编译中间文件放到移动硬盘的配置（[environment.md](environment.md#编译中间文件在移动硬盘上2026-12-05)），中间文件就在 `target/`。
- 关了增量编译、调试信息只留行号（`CARGO_INCREMENTAL=0`、`CARGO_PROFILE_DEV_DEBUG=line-tables-only`），只影响编译速度和缓存体积，不影响测试结果。

**缓存**：Rust 编译缓存（依赖源码包和 `target/`）只在 main 上保存，PR 只读 main 的，PR 里的东西进不了缓存。Rust 版本变了从头编，只有 `Cargo.lock` 变了就先用旧缓存再补编。wasm-bindgen-cli、cargo-deny 按版本各缓存一份，npm 的下载缓存由 setup-node 管。仓库缓存总共 10 GB，满了 GitHub 自动删最久没用的。怀疑缓存坏了：Actions 页面左侧 Caches 里删掉 `cargo-` 开头的，下次运行重建。

**改 workflow 时守住这几条**（调研附录 B 第 12.3 节）：

- action 一律按完整提交 SHA 固定，后面注释写版本号，例如 `actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1`。查 SHA：`gh api repos/actions/checkout/git/ref/tags/v7.0.1`，返回的 `object.type` 是 `commit` 就直接用；是 `tag`（带注解的标签）要再 `gh api repos/actions/checkout/git/tags/<上一步的 sha>` 取它指向的提交。
- 只用 GitHub 官方的 `actions/*`，工具用 `cargo install --locked` 装。要加第三方 action 先问所有者。
- 顶层 `permissions: contents: read`，不加写权限、不放密钥；不用 `pull_request_target`；PR 标题、分支名这类外部输入不直接写进 `run:`，要用就经 `env:` 传。
- 以后发布用的签名证书、公证密钥、更新私钥不放进这个 workflow，单独放进要所有者审批的 `release` 环境（调研附录 B 第 12.3 节）。
- 改完用 actionlint 查语法：`GOBIN=<临时目录> go install github.com/rhysd/actionlint/cmd/actionlint@latest`（所有者的 Mac 上有 Go），装了 shellcheck 时它顺带查 `run:` 里的脚本。workflow 真正跑起来要推上去以后才知道，推不推由所有者定。

### 在哪看结果、失败了怎么查

- **看结果**：仓库的 Actions 页（https://github.com/viuku/evershell/actions），提交和 PR 旁边的绿勾、红叉。命令行：`gh run list --workflow check.yml`，`gh run view <运行编号> --log-failed` 只看失败那步的输出。运行失败时 GitHub 默认发邮件给触发它的人：推送触发的是推送的人，每周定时的是最后改过定时设置的人。
- **`check.sh all` 那步失败**：日志里 `✗` 那一行下面就是出错的片段，和本机一样。完整日志在这次运行页面底部 Artifacts 的 `check-logs` 里（`target/check-logs/` 和 sshd 的日志，留 14 天）：`gh run download <运行编号> -n check-logs`。
- **先在本机复现**：跑同样的 `scripts/check.sh <范围>`。本机过、CI 不过，多半是环境不同（Rust 版本、macOS 版本、CI 机器慢导致超时），先搜 [pitfalls.md](pitfalls.md)，查清后写进去。
- **报 `The job was not acquired by Runner of type hosted even after multiple attempts`**：GitHub 的 Mac 机器不够用，排了约 15 分钟没排到就取消了，和代码无关，日志里一步都没跑。照下一条重跑即可，`cargo-deny` 那项不受影响。2026-12-09 头一回跑 CI 时，5 次里有 3 次是这样。
- **同步服务测试报 `Test timed out`**：GitHub 的 Mac 机器有时比本机慢 5 倍以上。写一千多条记录的那两条本机约 1 秒，2026-12-16 在 GitHub 上超过了默认的 5 秒，所以 `services/sync` 的测试限时放宽到 20 秒（写在 `package.json` 的 `test` 里）。再超时就先在本机量一下，确认不是真的变慢了。
- **偶发失败**（重跑就过）：Actions 页面点 Re-run failed jobs，或 `gh run rerun <运行编号> --failed`。同一条反复偶发就当 bug 修，不要一直重跑。

### cargo-deny 报了问题

本机复现：先装一次 `cargo install --locked cargo-deny`，然后 `scripts/check.sh deny`；只看一类用 `scripts/check-deny.sh advisories`（或 `licenses`、`sources`、`bans`）。配置在 `deny.toml`。

- **不要直接 `cargo deny check`**：`vendor/russh` 对 cargo 来说是本地路径上的包，cargo-deny 只拿 crates.io 来的包去对安全公告，会把它漏掉（2026-12-09 实测漏了 russh 的 RUSTSEC-2026-0495）。`scripts/check-deny.sh` 先把 `vendor/` 里的包标成 crates.io 上的同名同版本再查。
- **安全公告（`error[vulnerability]`）**：报告里写了 `Solution: Upgrade to >=…` 的，一般 `cargo update -p <包名>` 就能升到修复版本，再按[验证分级](../../CLAUDE.md#改完怎么验)跑受影响的检查。要改 `Cargo.toml` 里版本要求的、大版本升级的、要动 `vendor/russh` 的，先告诉所有者影响再动（[security.md](security.md#依赖和-russh)）。没有修复版本的写进汇报，问所有者怎么办。
- **忽略一条公告要所有者同意**：在 `deny.toml` 的 `[advisories] ignore` 加一条，写清为什么不影响我们、到哪天为止（`expiry`，到期会重新报）。不要为了让 CI 变绿随手加。
- **撤回的版本（`warning[yanked]`）**：只警告、不算失败，下次升依赖时顺手 `cargo update -p <包名>`。
- **协议不在允许表里（`error[rejected]`）**：先看它是不是写的「A OR B」、另一个能不能用；确实只能用表外的协议，问所有者，同意后 `deny.toml` 和 [licensing.md](licensing.md#依赖的协议) 一起加。
- **来源（`sources`）**：出现 git 依赖或 crates.io 以外的源，先问所有者。
- **cargo-deny 自己报错**（读不了公告库之类）：多半是版本旧了，跟不上公告库的格式。改 workflow 里的 `CARGO_DENY_VERSION`，本机也重装一次。

### Dependabot 的 PR

配置在 `.github/dependabot.yml`：每周一查 Rust（根目录工作区）、npm（根目录工作区和 `services/` 下三个）、GitHub Actions 有没有新版本。小版本和补丁版本合成一个 PR，大版本一个依赖一个 PR；新版本发布满 3 天（大版本 7 天）才提，防刚发布的带毒版本；每一类最多同时开 5 个。russh 不提，它在 `vendor/` 里打了补丁，按 [vendor/README.md](../../vendor/README.md) 手动升。

**合不合由所有者定**，AI 帮着看，按这个顺序：

1. CI 全绿是前提。`services/relay-worker` 的 PR 要在本机补跑它的类型检查（见上面“CI 上不跑的”）。
2. 看改了什么：大版本去看上游的更新说明有没有不兼容的改动。`Cargo.lock` 里 wasm-bindgen 的版本变了，合并后本机要按 `scripts/setup.sh` 的提示重装 wasm-bindgen-cli。
3. 涉及 russh、Tauri、加密库（ring、rsa、ed25519-dalek 这类）、xterm 的，在本机把[验证分级](../../CLAUDE.md#改完怎么验)里相关的检查都跑一遍，界面相关的再看一遍 `?mock`。
4. 给所有者一句话的建议（合、不合、再等等）和理由，由他在 GitHub 上点合并。合并后本机 `git pull`，各 worktree 再跑一次 `scripts/setup.sh`。

### GitHub 网页上的设置（所有者定，AI 不动）

这些在仓库的 Settings 里，2026-12-09 建 CI 时都没动，开不开由所有者定：

- **分支保护**：main 必须 CI 通过才能合并。现在 AI 在本机合并、所有者发话后推送，不走 PR，开了会挡住直接推送，要先定流程。
- **Dependabot 安全提醒和安全更新**：依赖出安全公告时提醒、自动开修复 PR，不受每周节奏和冷静期限制；npm 依赖的漏洞主要靠它。
- **密钥扫描和推送保护**：防止把密钥提交进公开仓库（调研附录 B 第 13.2 节把它列在 CI 一项里）。公开仓库可能已经默认开着，去 Settings 里确认一下。
- **Actions 只允许 GitHub 官方的 action**、**fork 来的 PR 运行 workflow 前要批准**：和上面的安全约定配套。

## 看设计稿

`docs/design/*.dc.html` 是设计工具的源文件。内置浏览器打开在线版要登录 claude.ai，不能替所有者登录，所以在本地看：

1. 用主会话的 Artifact 工具（子 agent 没有它）：`Artifact {action: "read", url: "<在线版地址>", path: "artifact-type/dc-runtime.js"}` 取设计稿类型的运行时文件，存成 `support.js`，和要看的 `.dc.html` 一起放进 scratchpad 的同一个目录。在线版地址在 [docs/design/README.md](../design/README.md)。
2. `.claude/launch.json` 临时加一条 `python3 -m http.server <端口> --bind 127.0.0.1 --directory <那个目录>`，`preview_start` 打开。
3. 深浅色用 `resize_window` 的 `colorScheme` 切。用完把 launch.json 里那条删掉。

## 性能预算（2026-12-09 定）

终端回压做完后定的标准（依据调研附录 C 第 4 节）。前两条有自动测试，`scripts/check.sh core desktop` 和 CI 都跑：

- **刷屏时按 Ctrl-C，1 秒内停下**：`yes` 跑着、界面按每秒 10 MB 的保守速度画字，按 Ctrl-C 后 1 秒内停住，积压的输出也画完。测试：`crates/ssh-core/tests/shell.rs` 的 `ctrl_c_stops_flood_quickly_with_slow_terminal`（假服务器）和 `real_openssh_yes_then_ctrl_c`（在 test-sshd 上跑真的 `yes` 10 秒），`apps/desktop/src-tauri/tests/session.rs` 的 `yes_then_ctrl_c_through_session_manager`（经会话管理层，和界面一样按批回执）。服务器上的 `yes` 一行写一次时（CentOS 7、Alpine 自带的）要 1–2 秒，这个门槛管不到，原因见 [compatibility.md](compatibility.md#服务器矩阵) 的问题清单。
- **输出再多，内存不一直涨**：界面还没回执的输出到 256 KB 就停读（`unacked_output_pauses_reading`，做法见 [architecture.md](architecture.md#运行时约定) 的「终端输出回压」）。
- **没有自动测的：界面那一层**（xterm.js 画字的速度、WebView 占的内存）。改了终端显示相关的代码后，写进回复请所有者在正式版里试：`yes` 跑 10 秒后按 Ctrl-C，约 1 秒内停；`cat` 一个几百 MB 的文件，「活动监视器」里 EverShell 的内存不一直往上涨。出了回归再加 vtebench 基准进 CI。
