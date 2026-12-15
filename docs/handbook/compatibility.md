# 兼容性

> **管什么**：要兼容哪些 SSH 服务器和算法、监控在哪些系统上能用、终端显示要过哪些手测。
> **什么时候更新**：加了算法或监控的支持、实测了新环境、用户报了兼容问题。
> **上次复核**：2026-12-09

**2026-12-09 用 Docker 跑过一遍实测矩阵**：OpenSSH 7.4 到 10.6（CentOS 7、Ubuntu 20.04 / 22.04 / 24.04、Debian 13、Alpine 3.25）、两代 Dropbear、只开旧算法的 OpenSSH、走 PAM 的键盘交互，监控在 mawk、gawk、BusyBox awk 上的表现。结果填在下面各表的“现状”一列，格子里写了测到哪一层。当时只开旧算法的服务器连不上，2026-12-16 起勾了「允许旧加密算法」都能连（见下）；除此之外没发现连不上或用不了的功能；几处体验上的问题记在[服务器矩阵](#服务器矩阵)下面的清单里。同一天升级到 russh 0.66.1、改完清单里的几处后又重跑了一遍，全部通过。重跑的办法见[实测矩阵怎么跑](#实测矩阵怎么跑)。依据见调研 [附录 C 第 2 节](../research/2026-10-appendix-c-ssh-client-concerns.md)。

## SSH 算法

**现状**：russh 0.66 的默认算法，已经包含后量子密钥交换和防 Terrapin 的 strict kex。0.66 起每类算法是单独的特性开关，没开的算法根本编不进去；根 `Cargo.toml` 开了默认列表用到的（加上带口令的私钥），2026-12-16 起加上旧算法五类，只在连接设置勾了「允许旧加密算法」的服务器上追加在默认列表后面（见下面的“策略”）。默认列表在 `vendor/russh/src/negotiation.rs` 的 `Preferred::DEFAULT`（2026-12-09 升到 0.66.1 时核对，和 0.64 一样）：

- 密钥交换：mlkem768x25519-sha256、curve25519-sha256、diffie-hellman-group-exchange-sha256、diffie-hellman-group14-sha256 到 group18-sha512。**带 SHA-1 的一个都没有**（group1-sha1、group14-sha1、group-exchange-sha1）
- 加密：chacha20-poly1305、aes256-gcm、aes128 / 192 / 256-ctr。没有 CBC、3DES
- 消息校验：hmac-sha2-256 / 512（含 etm）。没有 hmac-sha1
- 主机密钥：ssh-ed25519、ecdsa-sha2-nistp256 / 384 / 521、rsa-sha2-512 / 256、ssh-rsa（SHA-1 签名也接受）。没有 ssh-dss

**旧算法实测**（Ubuntu 20.04 的 OpenSSH 8.2，每次只开一类旧算法，用密码登录；2026-12-09 测了没有开关时，2026-12-16 测了开关前后）：

| 服务器只开 | 没勾「允许旧加密算法」时的报错 | 勾了以后 |
|---|---|---|
| 密钥交换 diffie-hellman-group14-sha1 | 「无法与服务器协商密钥交换算法：服务器仅支持旧加密算法（diffie-hellman-group14-sha1）」，界面据此弹框问 | 通过，状态栏标 group14-sha1 |
| 密钥交换 diffie-hellman-group1-sha1 | 同上，括号里是 group1-sha1 | 通过 |
| 密钥交换 diffie-hellman-group-exchange-sha1 | 同上，括号里是 group-exchange-sha1 | 通过，连接加认证 7.2 秒：测试程序是调试版，服务器给的 DH 大素数在调试版里算得慢；正式版应快得多，没实测 |
| 加密 aes128 / 192 / 256-cbc | 「无法与服务器协商加密算法：服务器仅支持旧加密算法（aes128-cbc、aes192-cbc、aes256-cbc）」 | 通过，用的是 aes256-cbc |
| 加密只有 3des-cbc | 同上，括号里是 3des-cbc | 通过 |
| 消息校验 hmac-sha1（加密是 aes-ctr） | 「无法与服务器协商消息校验（MAC）算法：服务器仅支持旧加密算法（hmac-sha1）」 | 通过 |
| 主机密钥 ssh-rsa（SHA-1 签名） | 不用开关就能连 | 通过，不标（ssh-rsa 在默认列表里） |
| 主机密钥是 1024 位 RSA | 不用开关就能连（meatshell 的用户在这里连不上过，见下面的策略） | 通过 |
| 主机密钥 ssh-dss（DSA） | 「无法与服务器协商主机密钥算法：服务器仅支持旧加密算法（ssh-dss）」 | 通过，主机密钥照常走“尚未记录”的确认，`known_hosts` 里记成 `ssh-dss` |
| 老交换机的典型配置（group14-sha1 + aes-cbc + hmac-sha1 + ssh-rsa） | 卡在第一步密钥交换，报错同第一行 | 通过，标 group14-sha1、aes256-cbc、hmac-sha1 |

russh 本身不支持的（`hmac-md5`、`arcfour`、`blowfish-cbc` 等）勾了也连不上，报原来的「双方没有共同支持的算法」，不弹框。只开 ECDH 密钥交换的服务器要勾开关才能连（russh 的默认列表没有 ECDH），但 ECDH 不算弱算法，连上后不标（内核测试 `ecdh_needs_the_switch_but_is_not_marked`；矩阵里没有这样的服务器）。

**OpenSSH 一路在收紧**（逐版本表见附录 C 2.1）：8.8 默认禁用 `ssh-rsa`（SHA-1 签名）；9.0 默认后量子混合密钥交换；10.0 删除 DSA、服务端默认关掉有限域 DH。新服务器一般没问题，难连的是老服务器和网络设备，它们只有旧算法。

**策略（所有者 2026-12-09 定方向，2026-12-16 批准规格 [legacy-algorithms.md](../specs/legacy-algorithms.md)，已做）**：默认用 russh 的默认算法；旧算法按服务器单独打开（连接设置「高级」页的「允许旧加密算法」，或连不上时弹框里的「允许并保存」「仅本次允许」），追加在默认列表后面；实际用到旧算法时状态栏标黄。russh 的旧算法特性五类全开（SHA-1 密钥交换和 hmac-sha1、CBC、3DES、DSA、ECDH），网页版 WASM 包 gzip 后多约 25 KB（2026-12-09 量的）。OpenSSH 自己的做法是按主机“追加”旧算法，对方支持更强的时仍然选强的（附录 C 2.2）。参考项目 meatshell 的做法：为老服务器和网络设备开了 russh 的 `des`（没开 `dsa`），并因为有用户连不上 1024 位 RSA 主机密钥的老服务器，升级了 russh 和 ssh-key（见它 `Cargo.toml` 里的注释和 issue #172、#564，[调研](../research/2026-11-meatshell.md)）。

## 认证方式

| 方式 | 支持 | 说明 |
|---|---|---|
| 密码 | 是 | 2026-12-09 在旧算法那组 OpenSSH 8.2 上用过 |
| 私钥（Ed25519、ECDSA、RSA，可带口令） | 是 | 2026-12-09 三种私钥在矩阵里每台服务器上都登录过（口令没测）。服务器不认私钥类型时按它的 SSH 标识判断版本，说清是类型问题（`crates/ssh-core/src/server_id.rs`）：Dropbear 2019.78 不认 Ed25519（2020.79 才支持），报「认证失败：服务器（Dropbear 2019.78）不支持 Ed25519 私钥，请改用 RSA 或 ECDSA 私钥」；认不出版本时报「认证失败：服务器不接受该私钥，或用户名不正确。部分旧服务器不支持 Ed25519 私钥，如确认私钥已添加到服务器，请改用 RSA 或 ECDSA 私钥」。只有 RSA 私钥要问服务器用哪种签名（russh 的 `best_supported_rsa_hash`）：服务器不发 `server-sig-algs` 时它最多干等 1 秒，Dropbear 2019.78 就不发，RSA 私钥的连接加认证约 1.06 秒，之后用 ssh-rsa（SHA-1）签名，能登录；ECDSA 私钥 10 毫秒（2026-12-09 改之前也要等 1 秒） |
| 不需要密码（SSH 的 none 认证） | 是（2026-10-18） | 没存密码时先试它；空密码只靠它，不发空密码，免得服务器的防暴力破解记一次失败（[architecture.md](architecture.md#运行时约定)） |
| 键盘交互（keyboard-interactive，二次验证常用） | 是（2026-11-24） | 服务器不接受密码认证、只接受键盘交互时用它；问登录密码的提示用保存的密码自动回答，其余（验证码等）弹「二次验证」框问用户（[keyboard-interactive.md](../specs/keyboard-interactive.md)）。2026-12-09 在真 OpenSSH 走 PAM 的密码上测过（Ubuntu 24.04 的 9.6p1、CentOS 7 的 7.4p1，服务器只开键盘交互）：保存的密码自动回答 PAM 的密码提示，能登录；密码错报「认证失败：用户名或密码不正确」。Google Authenticator、Duo 这类验证码未测 |
| 多重认证（`AuthenticationMethods publickey,password`、`publickey,keyboard-interactive`、`password,keyboard-interactive`） | 是（2026-11-24） | 私钥通过后服务器还要密码时，没存密码就弹密码框问一次（能记住）；还要键盘交互时接着走二次验证。别的组合（比如两把私钥）报「……EverShell 暂不支持这种多重认证」。2026-12-09 在 Ubuntu 24.04 + PAM 上测过 `publickey,keyboard-interactive`：存了密码直接登录；没存密码报「私钥已通过验证，服务器还要求输入密码」（界面据此弹密码框）。另外两种组合没在真服务器上测 |
| 服务器不接受所选的方式 | 说明原因（2026-11-24） | 按服务器在 none 那一步列出的方式判断，报「服务器不接受密码登录，仅允许：公钥」这类，不白发密码 |

## 主机密钥记录

格式和 OpenSSH 的 known_hosts 一样，能直接导入：支持哈希过的主机名、通配符、`!` 排除、`[主机]:端口`、`@revoked`（吊销）。**不支持 `@cert-authority`**（证书机构），这种行会跳过（[security.md](security.md#已知缺口2026-10-18)）。

2026-12-09 在矩阵里每台服务器上测过：没记过的服务器在认证之前停下、带回指纹；按记录连接能通过；记录里同类型的钥匙对不上时报「主机密钥已改变，已取消连接」。主机密钥类型覆盖了 Ed25519、ECDSA、ssh-rsa。“对不上”用的假钥匙是 Ed25519，所以只在主机密钥是 Ed25519 的服务器上测了；Dropbear 2019.78（主机密钥是 ECDSA）和只有 ssh-rsa 的那两台没测这一步。

## 服务器矩阵

“现状”里写的测试层（2026-12-09 起，做法见[实测矩阵怎么跑](#实测矩阵怎么跑)）：

- **登录**：首次连接带回指纹、钥匙对不上时拦下，Ed25519、ECDSA、RSA 三种私钥各登录一次
- **SFTP 全套**：在服务器本机跑 `crates/ssh-core/tests/real_server.rs` 的全部测试，包括执行命令、监控两次采样、进程页、网络页、系统信息，以及 SFTP 的上传下载、改名、改权限、打包、复制、sftp-server 被杀后重开
- **终端**：从 Mac 经网络跑会话管理层的测试（`apps/desktop/src-tauri/tests/session.rs`），包括开终端、高级设置传到服务器、界面不确认输出时暂停、Ctrl-C 停住 `yes`

| 服务器 | 代表系统 | 现状 |
|---|---|---|
| OpenSSH 最新版 | macOS 自带（test-sshd，2026-12-09 是 10.5p1） | 通过（`scripts/check.sh` 每次都测） |
| OpenSSH 10.x | Debian 13（10.0p2）、Alpine 3.25（10.6p2）；无 DSA、服务端默认无有限域 DH | 2026-12-09 通过（登录、SFTP 全套、终端）。Alpine 默认用 `internal-sftp`，“被杀后重开”那项杀的是 sshd 为 SFTP 起的子进程。Alpine 自带的 `yes` 一行写一次，Ctrl-C 后要 1–1.5 秒才停（见下面的问题清单） |
| OpenSSH 9.x | Ubuntu 24.04（9.6p1） | 2026-12-09 通过（登录、SFTP 全套、终端）。走 PAM 的键盘交互、私钥加键盘交互也在这台上测（见[认证方式](#认证方式)） |
| 所有者的服务器 | 系统和版本未记录 | 2026-10-18 连上过；SFTP 报过错（见下面“监控采集”的登录脚本一行） |
| OpenSSH 8.x | Ubuntu 22.04（8.9p1）、Ubuntu 20.04（8.2p1）、CentOS 8 | 2026-12-09 两台 Ubuntu 通过（登录、SFTP 全套、终端）；CentOS 8 没测 |
| OpenSSH 7.4 | CentOS 7（7.4p1） | 2026-12-09 通过（登录、SFTP 全套、终端），走 PAM 的键盘交互也通过。自带的 `yes` 一行写一次，Ctrl-C 后要 1.3–1.8 秒才停；默认 `UseDNS yes`，DNS 慢时每次连接多等几秒（都见下面的问题清单） |
| Dropbear | 路由器、嵌入式 | 2026-12-09 测了两代，都通过（登录、SFTP 全套、终端）：2019.78（Ubuntu 20.04 的软件包）和 2026.94（Alpine）。2019.78 不认 Ed25519 私钥，RSA 私钥登录要多等 1 秒（见[认证方式](#认证方式)）；两代都限制同一来源同时未登录完的连接数 |
| 只有旧算法的设备 | 老交换机（group14-sha1、aes-cbc、ssh-rsa） | 用 OpenSSH 8.2 只开旧算法来模拟：2026-12-16 起勾了「允许旧加密算法」都能连（登录、执行命令），没勾时报「…服务器仅支持旧加密算法（…）」、界面弹框问；只有 ssh-rsa 或 1024 位 RSA 主机密钥的不用勾也能连（逐项结果见 [SSH 算法](#ssh-算法)）。真的交换机、路由器没测 |

**2026-12-09 实测发现的问题**：

- **Dropbear 2019.78 不认 Ed25519 私钥**（2020.79 才支持）：原来报「认证失败：服务器不接受该私钥，或用户名不正确」，看不出是私钥类型的问题。2026-12-09 改成按服务器标识说明是类型问题、建议换哪种私钥（见[认证方式](#认证方式)）。
- **私钥登录前干等 1 秒**：服务器不发 `server-sig-algs` 时，原来不管什么私钥都要等。2026-12-09 改成只有 RSA 私钥才问，Ed25519、ECDSA 不再等。RSA 私钥连这种服务器仍多等约 1 秒；能按服务器标识认出不支持 rsa-sha2 的老版本（OpenSSH 7.2、Dropbear 2020.79 以前）直接用 SHA-1 签名、省掉这 1 秒，没做。
- **Dropbear 限制同一来源同时未登录完的连接**：2019.78 和 2026.94 都实测过，同时开到第 6 个连接，服务器不发标识就直接断开。EverShell 报「服务器在发送 SSH 标识前重置了连接。此时尚未进行认证，与密码或私钥无关；可能是服务器限制了连接来源或连接数，或该端口不是 SSH 服务」，说得对。测试并行连接时碰到过，所以脚本对 Dropbear 只并行 2 个测试。
- **CentOS 7 的 `UseDNS yes`**：sshd 登录时反查客户端地址，DNS 慢时（这次的 Docker 环境里就慢）每次连接多等约 3 秒，开一个会话多等 5–6 秒。症状是连接慢、监控的第一次采样没有磁盘、测试超时。服务器端的问题，改 `UseDNS no` 即可；脚本里给 CentOS 7 关掉了，上面的结果是关掉后的。
- **Ctrl-C 后输出停下的时间**：Debian、Ubuntu、Ubuntu 20.04 上的 Dropbear 0.2–0.4 秒，CentOS 7、Alpine（OpenSSH 和 Dropbear）1–1.8 秒。不是测试链路造成的：在服务器容器里直接跑（不经转发）一样慢，CentOS 7 1.7 秒、Alpine 1.0–1.2 秒。原因是这两个系统自带的 `yes`（CentOS 7 的 coreutils 8.22、BusyBox）一行写一次，sshd 跟得上，每行就是一个 SSH 数据包，平均每包 5–8 字节；按 Ctrl-C 时路上还有十几万个小包，而整条链路每秒大约只过十万个包（刷屏时和 Ctrl-C 后量到的都是这个数）。换成整块写的 `yes | cat`，同样的服务器 0.2–0.8 秒。真实程序很少这样刷屏，影响不大；要改得从收包效率或按包数控制窗口入手，没做。实测数字在 `target/compat/logs/test-ctrlc.log`（矩阵第 5 步），各台在容器里和经转发的差别不到 0.5 秒。
- **测试自己的问题**（不是兼容问题，2026-12-09 已改）：`real_openssh_through_session_manager` 断言服务器内核是 Darwin，改成和服务器上 `uname -s` 比；它最后一步用“写入报会话不存在”判断会话已移除，可写入在操作队列关掉时就报错、比移除早一点，CentOS 7 上碰到过，改成等会话表里没了这一项。`sftp_reopens_after_sftp_server_is_killed` 只认单独的 sftp-server 进程，补上 `internal-sftp` 的情况。

## 监控采集

监控靠一条 shell 命令读 `/proc`（`crates/ssh-core/src/monitor.rs`），不同环境差别很大。进程列表不用 `ps`（它的 CPU 是进程启动以来的平均值，几乎不动），改成读每个进程的 `/proc/<pid>/stat`，用 awk 截出要的几项，CPU 用前后两次采样的差值算（2026-10-23）：

| 环境 | 要注意的 | 现状 |
|---|---|---|
| 所有者的服务器 | 发行版未记录，下次连上后看 `/etc/os-release` | 连上过，监控显示是否正常没有确认 |
| Debian / Ubuntu | 最常见的环境 | 2026-12-09 通过：Debian 13、Ubuntu 20.04 / 22.04 / 24.04，两次采样、进程页、网络页（有 `ss`）、系统信息都对 |
| CentOS 7 | 老内核没有 MemAvailable | 2026-12-09 通过（gawk 4.0.2）。但容器共用宿主机的新内核，`/proc/meminfo` 里有 MemAvailable，老内核的退路仍没实测，要真的 CentOS 7 虚拟机或服务器 |
| Alpine / BusyBox | 进程列表靠 awk；BusyBox 的 awk 应该支持用到的写法；`getconf` 可能没有，取不到页大小时按 4K 算 | 2026-12-09 通过（Alpine 3.25，BusyBox 1.38）：进程页取到了用户和命令行（BusyBox 的 `ps` 不认 `-eww`，走了退路）；没有 `ss`，网络页显示提示；这个镜像里有 `getconf`，没 `getconf` 的情况没测 |
| 各种 awk | 用到 `getline` 读进变量、`match`、`split`、`substr`，不碰 `$0` 和字符串常量 | 2026-10-23 在 macOS 自带 awk 上，经 sh / bash / zsh / tcsh / csh 跑过。2026-12-09 同一份 `/proc` 快照分别交给 mawk 1.3.4、gawk 5.2.1、BusyBox 1.37 的 awk，输出一字不差（含名字带括号和空格的进程 `x) y (z`）；在服务器上实跑过 mawk（Debian 13、Ubuntu 20.04 / 24.04）、gawk 5.1.0（Ubuntu 22.04）、gawk 4.0.2（CentOS 7）、BusyBox 1.38 的 awk（Alpine） |
| Docker 容器里 | `/proc` 显示的是宿主机的内存，用户会误以为内存很多；磁盘里容器的根目录是 overlay，`/etc/hosts` 这类文件是从宿主机绑定挂载进来的 | 2026-12-10 处理：内存读 cgroup 的限制和用量，磁盘列出容器的根目录、不列绑定挂载进来的单个文件，算法见规格 [monitor-tabs.md](../specs/monitor-tabs.md#解析规则)的“容器里的磁盘”“容器里的内存”。同日在 Docker Desktop（cgroup v2）上经 SSH 实测，数字按界面的显示写：限 1 GB 的 Debian 13、Alpine 3.25 容器，内存总量由整个 Docker 虚拟机的 15.7G（16.9 GB）变为 1.0G；限 512 MB 的 CentOS 7 容器变为 512M；不限内存的 Debian 13、Alpine 容器仍为 15.7G。磁盘由 `/etc/hosts`（Alpine 为 `/etc/hostname`）变为 `/`，挂了卷的 Debian 容器为 `/` 和卷 `/data`。没处理的：交换分区、CPU 占用在容器里仍是宿主机的；cgroup v1 和 `memory.stat` 扣缓存的算法只有单元测试，宿主机是 cgroup v2，没有真机实测；`--cgroupns=host` 起的容器、限制只设在上层 cgroup 的照旧显示宿主机内存 |
| 非英文语言环境 | 命令输出会变 | 命令里已经强制 `LC_ALL=C` |
| 登录脚本会打印文字 | 污染命令输出和 SFTP 数据 | SFTP 有已知问题（[pitfalls.md](pitfalls.md#sftp-报-packet-length-limit-exceeded2026-10-18)） |
| 挂死的网络文件系统（NFS） | `df` 卡住不返回，杀也杀不掉 | 2026-11-24 起磁盘单独一条命令，超时只影响磁盘（快照里 `disksStale` 为 true），三次超时后这条连接不再采磁盘（[architecture.md](architecture.md#运行时约定)）；超时逻辑用假服务器测过（`monitor.rs` 的 `hung_df`），没在真 NFS 上试 |
| macOS / BSD 服务器 | 没有 `/proc` | 应该显示“不支持”而不是报错；test-sshd 上是 `supported=false` |
| 进程页、网络页开着时 | 同一条命令末尾多跑 `ps`、`ls -l /proc/*/exe`、`ss`（规格 [monitor-tabs.md](../specs/monitor-tabs.md)）。BusyBox 的 `ps` 不认 `user:32`（`-e` 它会忽略），报错后退回 `ps -o pid,user,args`；没有 `ss`（最小化的容器、很老的系统）网络页显示提示；不是 root 登录看不到别的用户的进程：网络页那几行 PID 和名称为「-」，进程页的位置为空 | 2026-12-09 在上面几种 Linux 上以普通用户实测：进程页每台都取到了用户和命令行；有 `ss` 的几台，网络页里测试自己那条 SSH 连接归到了 sshd 的监听端口上（CentOS 7 的 `ss` 是 iproute2-ss170501，已经认 `-H`，不带 `-H` 的退路没测到）；Alpine 没有 `ss`，显示提示 |

## 终端显示

**现状**：xterm.js 6，装了自适应大小和搜索两个插件（`@xterm/addon-fit`、`@xterm/addon-search`，2026-12-09 核对）；TERM 按连接“高级”页的设置（`xterm-256color`、`xterm`、`vt100`，默认第一种）；服务器的编码可选 UTF-8、GBK、Big5，GBK、Big5 的输出在内核里转成 UTF-8（2026-11-24，[advanced-options.md](../specs/advanced-options.md)；GBK 在 test-sshd 上用 `printf` 和 `od` 测过，真 GBK 服务器未测）；滚动缓冲 5000 行。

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
- 大量输出（`yes`、`cat` 大文件）：Ctrl-C 能及时停（自动测试 `real_openssh_yes_then_ctrl_c`、经会话管理层的 `yes_then_ctrl_c_through_session_manager` 管着，门槛 1 秒；服务器上的 `yes` 一行写一次时要 1–2 秒，见[服务器矩阵](#服务器矩阵)的问题清单。手测看界面有没有卡）
- 断网（关 Wi-Fi 或拔网线）：约 1 分钟内标签显示断线和原因，能一键重连

## 客户端系统

- **macOS**：所有者用的是 macOS 27。最低支持哪个版本还没定，第一次给别人用之前定（[release.md](release.md)）。macOS 27 上 Tauri 的标题栏问题见 [pitfalls.md](pitfalls.md#macos-27-上-tauri-窗口的标题栏不跟深色2026-10-18)。
- 网页版、Windows、手机：到各自的分册再写（见 [CLAUDE.md](../../CLAUDE.md) 的分册索引）。

## 实测矩阵怎么跑

脚本是 `scripts/compat-matrix.sh`（2026-12-09 加，开头的注释写了用法）。它用 Docker 起各版本的服务器容器，跑[服务器矩阵](#服务器矩阵)里说的三层测试，再加上监控 awk 的对比、Ctrl-C 后多久停下。

- **Docker 在哪**：本机不用开 Docker。2026-12-09 用的是所有者家里那台 Windows 电脑上的 Docker Desktop。本机只装 Docker 命令行，设 `DOCKER_HOST=ssh://用户@地址`，经 SSH 指挥那边的 Docker；登录用的私钥交给 ssh-agent。那台电脑的地址和账号不写进公开仓库。
- **步骤**：`scripts/compat-matrix.sh up` 起容器，并在一个 `rust:alpine` 容器里把测试编成 Linux 静态程序；镜像都拉好时约 7 分钟，第一次还要拉镜像。然后 `test` 约 5 分钟（本机那层用的桌面端测试程序要先编好，第一次多几分钟）。最后 `down` 删容器和卷，加 `--images` 连基础镜像一起删。`all` 把三步连着跑。某台没起来时（多半是下载软件包时网络出错），`up 名字…` 只重做那几台。开跑前先 `docker ps -a` 看那台机器上有没有 `evershell-compat-` 开头的容器：有就是别的会话的矩阵还开着，`up` 会删掉同名的容器重建、`down` 会全删，端口也会冲突，要先问清楚（2026-12-10 遇到过，那次另起了别的名字的容器、不发布端口，只在容器里跑测试）。
- **容器**：每台服务器一个容器，名字以 `evershell-compat-` 开头，装好 OpenSSH（有的还有 Dropbear），加一个测试用户 `tester`。sshd 用发行版的默认配置，只在前面加几行（sshd 取第一次出现的值）：调大 `MaxStartups`、打开详细日志、关掉 `PerSourcePenalties`（原因见 [pitfalls.md](pitfalls.md#新版-openssh-会拒绝连上却不登录的来源连着跑检查时测试偶发失败2026-11-27)），CentOS 7 再加 `UseDNS no`。端口 22110–22179，只绑 Docker 那台机器的 127.0.0.1。Debian 13 限 1 GB 内存、Alpine 限 512 MB（脚本里的 `mem_limit`，2026-12-10 起 Alpine 也限），汇总里每台记一行监控采到的内存总量和磁盘列表，限了内存的应显示限制的大小。
- **测试怎么连**：“SFTP 全套”要在服务器本机看文件，所以编好的 `real_server` 放进容器里，以 `tester` 身份连 127.0.0.1；探针（`compat_probe`，脚本运行时生成，不在仓库里）也在容器里跑；旧算法那组每台跑两次，没开和开了「允许旧加密算法」（`PROBE_LEGACY=1`）各一次，开了的那次还列出用到的旧算法。“终端”那层由脚本经同一个 SSH 把端口转发到本机的同号端口（测试会核对端口号），再设 `SSH_E2E_ADDR`、`SSH_E2E_USER`、`SSH_E2E_KEY` 跑 `cargo test`。
- **凭据**：测试用的私钥（Ed25519、ECDSA、RSA 各一把）、一把冒充“钥匙变了”的主机密钥、测试用户的密码，都是 `up` 时临时生成，放在 `target/compat/`，`down` 时删掉。
- **Ctrl-C 那两项**：第 5 步把 `real_openssh_yes_then_ctrl_c` 在容器里（不经转发）和本机（经转发）各跑一次，输出命令用 `yes` 和 `yes | cat` 各一次，只记数字、不算失败，结果在 `test-ctrlc.log`。第 4 步的桌面端 Ctrl-C 测试管的是 EverShell 自己的流量控制，在 CentOS 7、Alpine 上用 `yes | cat`（设 `EVERSHELL_YES_CMD`），原因见问题清单。
- **结果**：汇总在 `target/compat/logs/summary.txt`，每台每层的完整输出在同一目录（`test-in-端口.log`、`test-probe.log`、`test-net-core-端口.log`、`test-ctrlc.log` 等）。
- **网络**：容器里下载软件包要走代理时设 `COMPAT_PROXY=http://地址:端口`（2026-12-09 没设）。Debian、Ubuntu 的软件源和 Docker Hub 偶尔报 502 或连接中断，脚本里下载软件包、拉镜像失败都会重试几次。
