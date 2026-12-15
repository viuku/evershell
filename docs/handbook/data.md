# 数据与迁移

> **管什么**：EverShell 在用户电脑上存了哪些数据、存在哪、什么格式；格式改了怎么迁移；导入导出；以后的同步冲突和同步频率。
> **什么时候更新**：加了新的存储项、改了任何存储格式、改了导出格式、改了同步的合并规则或频率。
> **上次复核**：2026-12-09

“数据永远带得走”是产品的核心承诺（[product.md](product.md#产品原则)），所以存储格式是对用户的承诺，不能随手改。依据见调研 [附录 C 第 5 节](../research/2026-10-appendix-c-ssh-client-concerns.md)。

## 本机存了什么

桌面端和网页端的界面数据都经 `packages/ui/src/core/storage.ts` 存在 WebView 的本地存储里（守则 5；唯一的例外是网页端的中转设置，见 [architecture.md](architecture.md#跨平台守则)）。WebKit 一个页面的本地存储一共约 5 MB，所有键共用；写不进去时 `writeText` / `writeJson` 返回 false 并通知 `onStorageWriteFailure`，主窗口弹一次「无法保存设置」（同一种原因只弹一次），因为没写进去的修改重启后就没了。全部清单用 `grep -rn "'evershell\." packages/ui/src apps/web/src` 现查，下表是 2026-12-09 的样子：

| 数据 | 存储键或位置 | 格式版本 | 云同步（集合名见 [sync.md](../specs/sync.md#同步什么)） |
|---|---|---|---|
| 连接和文件夹 | `evershell.hosts.v1`；服务器的 `keyId` 指向私钥库里的私钥。搬私钥进私钥库之前的原样备份在 `evershell.hosts.v1.before-key-library`。远程桌面连接也在这里，`proto: 'rdp'`，独有设置在可选字段 `rdp`（2026-12-10，见下面[远程桌面连接](#远程桌面连接2026-12-10)） | 数据里 `version: 1`（加 `rdp` 时没升） | 按条同步（`folder`、`server`）；`deletedAt` 是回收站（保留 30 天，见下面「记录的字段约定」），照常同步；`lastConnectedAt` 留在本机 |
| 私钥库清单 | `evershell.keys.v1`：名称、类型、长度、公钥指纹，不含机密（`packages/ui/src/core/key-library.ts`，规格 [key-library.md](../specs/key-library.md)） | 数据里 `version: 1` | 按条同步（`key`），`migratedServerKeys` 不同步 |
| 快捷命令 | `evershell.snippets.v1`（`group` 是分类名；不自动回车的带 `noEnter: true`，没有这项就是自动回车，规格 [command-import.md](../specs/command-import.md)） | 键名里的 v1 | 按条同步（`snippet`），删除由同步账本记墓碑 |
| 快捷命令的分类 | `evershell.snippet-groups.v1`：分类名的数组，顺序即显示顺序（规格 [command-groups.md](../specs/command-groups.md)） | 键名里的 v1 | 整份一条（`meta` / `snippet-groups`），后写的赢 |
| 历史命令 | `evershell.history.v1`；AI 接入执行的带 `by: 'ai'`（2026-12-08 起，旧版本原样保留、不显示徽标） | 键名里的 v1 | 按条同步（`history`）；用户自己的留 300 条、AI 执行的另留 100 条，挤出去的不算删除，「清空」写水位线 |
| 最近连接 | `evershell.recents.v1` | 键名里的 v1 | 按服务器 id 同步（`recent`），清空同上 |
| 终端外观 | `evershell.terminal-appearance.v1`（终端字体 `fontFamily` 是字体族名，没有这项或为 `null` 是系统默认，2026-12-11 加、没升版本，见规格 [terminal-font.md](../specs/terminal-font.md#数据格式)）、背景图 `evershell.terminal-bg-image`（data URL；2026-11-23 起选图后先在本机缩到长边 2560、压成 JPEG，不超过约 1 MB，之前存的原图不动） | 键名里的 v1 | 本机偏好，不同步 |
| 界面状态 | `evershell.appearance-mode`、`evershell.sidebar-open`、`evershell.bottom-height`、`evershell.bottom-open`、`evershell.files.follow`、文件区「预加载子文件夹」`evershell.files.preload`、`evershell.manager.*`；「AI 接入」里收起的文件夹 `evershell.ai-access.collapsed`；表格选过的排法：左边状态栏进程表 `evershell.sidebar.proc-sort`（`core/procs.ts`）、进程页和网络页 `evershell.procs-tab.sort` / `evershell.net-tab.sort`（`core/monitor-tables.ts`）；命令页的编辑器宽度 `evershell.cmd-editor-width`、两个“发送到” `evershell.cmd-send-target` / `evershell.cmd-editor-target`、“发送后清空” `evershell.cmd-editor-clear`（`packages/ui/src/core/commands-panel.ts`；命令编辑器里的文字只在内存里） | 无 | 本机偏好，不同步 |
| 主机密钥记录 | 桌面端：保险箱条目 `known_hosts`；网页端：`evershell.knownHosts`（`packages/ui/src/core/known-hosts.ts`）。远程桌面的证书指纹也记在这里，用自己的一种行（2026-12-10，见下面[远程桌面连接](#远程桌面连接2026-12-10)） | OpenSSH known_hosts 文本格式，另加 `x-rdp-cert-sha256` 这种行 | 按行同步（`known-host`），远程桌面证书的行一样 |
| 远程桌面工具栏横条的位置（2026-12-10） | `evershell.rdp-toolbar.v1`：`{ 服务器 id: 横条中心在画面宽度上的比例 0～1 }`，拖完松手时记；最多记 200 台，多了丢最早记的；临时连接不记（`packages/ui/src/core/rdp/toolbar-pos.ts`） | 键名里的 v1 | 本机界面状态，不同步、不导出 |
| 一次性改动的标记 | `evershell.migrated.keepalive-15`：已把还是旧默认 30 秒的心跳改成 15 秒（2026-11-24 所有者定，`core/hosts-store.ts` 的 `migrateKeepAliveDefault`） | 无 | 不同步，每台设备各跑一次 |
| AI 接入的设置（2026-11-27） | `evershell.ai.v1`：总开关 `enabled`、不允许 AI 使用的服务器编号 `denied`、整个不允许的文件夹编号 `deniedFolders`（可选，没有当作空；`packages/ui/src/core/ai-store.ts`，规格 [ai-channel.md](../specs/ai-channel.md#本机数据)）。每台服务器“本次运行已确认”只在内存里，不落盘 | 数据里 `version: 1` | 本机设置，不同步 |
| AI 操作记录（2026-11-27） | `evershell.ai-log.v1`：时间、服务器、种类、文字（命令原文；文件操作只记是哪种操作和远程路径，不记内容和本机路径；发送的输入只记字符数，不记内容；不记输出），最多 300 条，每条截到 2000 个字符，全部加起来超过 20 万个字符时从最旧的丢起；「AI 接入」窗口里能清空。命令里可能带密码 | 数据里 `version: 1` | 不同步 |
| 每台服务器上次连接的结果（2026-11-27） | `evershell.connect-status.v1`：上次成功的时间、上次失败的时间和原因、连续失败次数，最多留 500 台（`packages/ui/src/core/connect-status.ts`）。给「AI 接入」的服务器列表用（[ai-channel.md](../specs/ai-channel.md#上次连接的结果2026-11-27-试用后补)）；连接记录上的 `lastConnectedAt` 是点了连接的时间，不管成没成功 | 数据里 `version: 1` | 不同步 |
| 网页端的中转设置 | `evershell.relay`（`apps/web/src/relay-bar.tsx`） | 无 | 不同步 |
| 网页版 `?mock` 的假保险箱 | `evershell.mock-secrets` | 无 | 只用于预览 |
| 保险箱（桌面端） | 条目：服务器密码 `<服务器 id>.password`（远程桌面的 Windows 密码也是这一条）；私钥库的私钥 `<私钥 id>.privateKey`、口令 `<私钥 id>.passphrase`；`known_hosts`；同步的登录令牌 `sync.session`、保险箱编号 `sync.vault-id`。文件在应用数据目录下的 `vault.json`（Mac 上是 `~/Library/Application Support/dev.evershell.desktop/`）；`sync.vault-id` 是随机的保险箱编号（2026-10-28 加，同步用来认出保险箱被重建过；放成条目而不是新字段，因为老版本会丢掉不认识的字段）；打不开时旧文件改名为 `vault-unreadable-<时间>.json`；同步换钥匙时中途的文件是 `vault-adopting.json` | 文件头 `version: 1` | 按条同步（`secret`，只在 Rust 里加解密）；`known_hosts` 走上面那行，`sync.` 开头的不同步 |
| 保险箱钥匙 | 系统钥匙串：服务名 `dev.evershell.desktop`，账户 `vault-key` | | 它就是同步的数据钥匙；用同步密码另锁一份存在同步服务器上 |
| 云同步的状态 | `evershell.sync.v1`：服务器、账号、设备 id 和名称、游标、时钟、账本、待上传、「清空」水位线、解不开的远端记录（`packages/ui/src/core/sync/state.ts`），只有主窗口写；没开同步时没有这个键 | 数据里 `version: 2`（2026-11-23 从 1 升上来，第 1 版备份在 `evershell.sync.v1.before-v2`，见[规格](../specs/sync.md#老-id-怎么迁移)；2026-11-24 加可选的 `undecryptable`，没升版本，旧版本读到会忽略，见[规格](../specs/sync.md#本机存储)） | 本机状态，不同步 |

桌面端的主窗口、编辑窗口、连接管理器、「AI 接入」窗口各有一份内存里的数据，共用上面这些存储：一个窗口写了，`core/storage.ts` 会通知其他窗口换成新内容（Tauri 事件 `store-sync`；浏览器多开页签靠自带的 storage 事件），不然另一个窗口下次写会拿旧数据盖掉。两个窗口几乎同时改同一个键时后写的赢（[docs/specs/manager-window.md](../specs/manager-window.md)）。

调试版和正式版的应用标识相同，所以上面这些两边共用（[pitfalls.md](pitfalls.md#调试版和正式版共用所有者的真实数据)）。

### 远程桌面连接（2026-12-10）

规格见 [remote-desktop.md](../specs/remote-desktop.md#数据格式要所有者批准)。加远程桌面时**没有升任何格式版本，也没有加迁移**。

远程桌面连接和 SSH 连接存在同一份 `evershell.hosts.v1` 里：`proto: 'rdp'`；`port` 缺省 3389；`user` 是 Windows 用户名；`auth` 固定为 `password`；`keyId`、`advanced`、`forwards` 用不到，照旧存默认值。独有的设置放在可选字段 `rdp` 里（类型 `RdpOptions`，默认值 `DEFAULT_RDP`，都在 `packages/ui/src/core/hosts-store.ts`，以代码为准）：

| 字段 | 含义 | 默认值 |
|---|---|---|
| `domain` | 域，空字符串表示不填；读入时去掉控制字符，最长 255 个字符 | `''` |
| `size` | 分辨率：`'window'` 跟随窗口大小，`'fixed'` 固定 | `'window'` |
| `width`、`height` | 固定分辨率时的宽高，取整后限在 200～8192 | 1920、1080 |
| `clipboard` | 和本机共享文字剪贴板 | `true` |
| `audio` | 声音：`'local'` 在本机播放，`'off'` 不播放 | `'local'` |
| `cmdAsCtrl` | ⌘ 键当作 Ctrl 键（只在 Mac 上有意义） | `true` |

- **读入时**（`normalizeHosts`）：`proto` 为 `rdp` 的记录，`rdp` 逐项检查（`normalizeRdp`：类型不对的用默认值，没有这个字段时整份用默认值）；这 7 个以外的字段原样留着，以后版本加的字段写回时不会丢。SSH 记录上带着的 `rdp` 原样保留、不检查。
- **为什么不升版本**：只多一个可选字段。老版本读连接清单时先展开原记录再补字段（`normalizeHosts`、同步的 `parseServer` 都是），`rdp` 原样保留，也不会把整份连接清单变成只读。已知问题：老版本会把远程桌面连接当成 SSH 去连 3389 端口，报握手失败，不损坏数据；所有者的几台电脑都升级后就没有了。
- **密码**：Windows 密码和 SSH 密码一样只在保险箱条目 `<服务器 id>.password` 里，不进连接清单和导出文件。
- **云同步**：照旧整条按 `server` 集合同步，`rdp` 跟着走，不用改。
- **导出、导入**（`evershell-connections` 仍是版本 1）：导出时，远程桌面连接和带着 `rdp` 的记录写上 `rdp`，只写上面 7 个字段（`packages/ui/src/core/importers/export.ts`）；导入时也只认这 7 个，逐个检查（`importers/evershell.ts`）。导入时覆盖已有的连接：导入文件里有 `rdp` 用导入的，没有就沿用原来的，再没有用默认值（`importers/merge.ts`）。
- **从 FinalShell 导入**（`importers/finalshell.ts`）：`conection_type` 为 100 的是 SSH，101 的是远程桌面（以前跳过，现在按 `proto: 'rdp'` 导入）。远程桌面取 `host`、`port`（缺省 3389）、`user_name`、`password`（解密后进保险箱）、`description`、`parent_id`，设置用默认值；其他类型照旧跳过并说明。其他来源的远程桌面连接不导入。

**证书记录**：远程桌面的证书和 SSH 的主机密钥记在同一份 known_hosts 文本里（桌面端是保险箱条目 `known_hosts`），每台一行：

```
[主机]:端口 x-rdp-cert-sha256 <指纹的 base64> <证书到期日>
```

主机一律写成 `[host]:port`（端口是 3389 也带方括号），只把英文字母转小写。指纹是整张证书（DER）的 SHA-256，base64 不带 `=` 填充，也不带界面上显示的 `SHA256:` 前缀。最后一段是证书的到期日 `YYYY-MM-DD`（UTC），解析不了时省掉；它只用来在证书变了时提示「可能是 Windows 自动更换了证书」，不参与判断。界面写这一行的是 `packages/ui/src/core/known-hosts.ts` 的 `rdpCertLine`，校验在 Rust 的 `crates/rdp-core/src/known.rs`，两边要一字不差（两边的测试里有同一个固定值，改格式两边一起改）。同一主机端口有多行时，任一行对上就算可信；「接受并保存」「已核实，更新证书」先删掉这台主机这个端口原有的证书行再加新的，SSH 的行不动；「仅本次接受」不保存。SSH 的校验（`crates/ssh-core/src/known_hosts.rs`）和 OpenSSH 遇到不认识的类型都跳过这种行，互不影响。

## 格式版本和迁移

所有持久化的格式都要有版本号，改格式时守三条规则：

1. **读到比自己新的版本：只读或拒绝，绝不覆盖写回。** 防止老版本软件把新数据毁掉。保险箱已经这样做（读到更高版本直接拒绝）；同步状态 `evershell.sync.v1` 读到更高版本不同步、不写回；数据里带 `version` 的几个键（连接清单、私钥库清单、AI 接入的设置和操作记录、上次连接的结果）用 `packages/ui/src/core/versioned-store.ts` 的 `VersionedStore`（`grep -rn "new VersionedStore" packages/ui/src` 现查）：照常显示，但改动只留在内存里、不写回；连接、私钥库、AI 接入设置的修改入口提示「由更新版本的 EverShell 保存，当前为只读」，连接清单、私钥库只读时也不搬私钥、不清理回收站。
2. **读到旧版本：按迁移链一级一级升上来，升级前先备份原数据。**
3. **每个版本留一份样例做测试**，迁移代码有单元测试（[quality.md](quality.md#什么必须有测试)）。

改格式属于“AI 必须先问”的事（[process.md](process.md#谁拍板)），并且要先写规格。

## 记录的字段约定

云同步的“谁新谁旧”和“删了什么”记在同步自己的账本里（`evershell.sync.v1`，[规格](../specs/sync.md#怎么判断谁新账本--混合逻辑时钟)），所以数据本身不需要墓碑和修改时间字段，删除照旧可以真删。只有一条硬要求：

- **每条要同步的记录有稳定的 `id`**，用 `core/storage.ts` 的 `newId`。id 一旦发出去就不能改，改了在别的设备上就是“删了一条、多了一条”。

连接和文件夹的 `deletedAt` 是回收站（界面上能恢复），不是同步用的墓碑。规则在 `packages/ui/src/core/hosts-store.ts`（2026-11-23 所有者定 30 天）：

- 删文件夹时，里面还没删的子文件夹和连接用同一个 `deletedAt` 一起进回收站，之前单独删的保持原来的时间；恢复文件夹只恢复 `deletedAt` 和它相同的那些。恢复连接或子文件夹时，还在回收站里的上级文件夹一并恢复（只恢复文件夹本身），不然列表里找不到它。已经是那个状态的记录不改，`updatedAt` 不动，同步不会当成新改动。
- 进回收站满 30 天的不再列出、不能恢复；`purgeExpiredTrash` 删掉这台服务器在保险箱里的密码、私钥、口令（`<id>.password` 等三条），记录本身留着，`deletedAt` 照常同步给其他设备。主窗口启动时、连接管理器打开时各跑一次，窗口开着时每小时再跑。

新加一种要同步的数据时，在 `packages/ui/src/core/sync/` 里加一个集合适配器，并在 [sync.md](../specs/sync.md#同步什么) 的表里加一行。

## 导入导出

- **导入**：来源和规则见需求文档 3.4，代码在 `packages/ui/src/core/importers/`；快捷命令的导入在其下的 `commands/`（规格 [command-import.md](../specs/command-import.md)）。只导入白名单字段，导入的“会执行的东西”要用户确认（[security.md](security.md#红线)）。
- **一键导入**：桌面端去各软件默认存配置的位置读文件（连接和快捷命令各一张位置表），位置表在 `apps/desktop/src-tauri/src/local_import.rs`，前端不能传路径；读到的文件交给同一套解析器。规格见 [docs/specs/one-click-import.md](../specs/one-click-import.md)。
- **导出**：格式名 `evershell-connections`，版本 1，不含密码和私钥（`packages/ui/src/core/importers/export.ts`）；远程桌面连接带上 `rdp` 设置（见上面[远程桌面连接](#远程桌面连接2026-12-10)）。读到更高版本时提示并忽略不认识的字段。
- **要做**：把导出格式写成一份公开的说明文档（字段含义、版本、以后的加密方式），这是“不跑路”承诺的一部分。写在 `docs/` 下，和导出格式一起改。
- **完整备份**（2026-12-09）：格式名 `evershell-backup`，外层版本 1，扩展名 `.evershell-backup`，含密码和私钥，用口令加密（[security.md](security.md#加密选型)）。文件格式、备份范围、导回的合并规则（只加不删）、版本规则全文在规格 [backup.md](../specs/backup.md)，这份规格就是公开的格式说明。备份里 `data` 的各项和上面「本机存了什么」的存储格式一样，所以**改任何一项存储格式时，同时确认旧备份还能导回**（导回时按该项的迁移链升上来，比本机新的整项跳过）。加密在 `crates/vault/src/backup.rs`（每个外层版本留一份样例文件做测试），收集和合并在 `packages/ui/src/core/backup/`。

## 同步冲突

2026-10-28 定，全文在 [sync.md](../specs/sync.md#怎么判断谁新账本--混合逻辑时钟)：

- 每条记录整条“后写的赢”，时间戳用混合逻辑时钟（HLC），相同时按设备 id 决胜；不按字段合并，不上通用 CRDT。
- 墓碑永久保留；历史命令、最近连接挤出去的不算删除，「清空」用水位线。
- 服务器只存“账号、集合、记录 id、时间戳、密文”，按服务器给的递增序号增量拉取。
- 两台单机用过的设备，后开同步的那台自动合并，完全相同的重复项只留一份（所有者定，没有冲突预览）。

## 同步多久一次

2026-10-28 定（照 FinalShell 的每 30 秒）：本机一改 1.5 秒后推一次；每 30 秒拉一次；窗口回到前台、网络恢复时立刻一轮。不用 Durable Objects 推送，部署只要 Workers + D1。

额度怎么算、超额怎么办写在 [同步服务分册](sync-service.md#额度)。2026-10-23 算过的“每 3 秒拉一次不够用、改成 WebSocket 通知”的分析：每 30 秒一次时一台设备一天约 2880 次请求，所有者自己几台设备用免费版足够；开放给别人用、请求量上来以后，再考虑换成 Durable Objects 的 WebSocket 通知（空闲不计时长，服务器发出的消息不计费），协议上加一个“有新数据”的通知就行，增量拉取不用改。
