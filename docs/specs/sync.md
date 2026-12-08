# 云同步

> 2026-10-28。所有者要“同步体验和 FinalShell 一样，可以同步快捷命令、服务器信息、最近连接、最近命令等”，定了：先部署 Cloudflare、只有一个同步密码、忘了只能重置（不做恢复码）、界面用设计稿的方案 A。产品层面的决定记在需求文档第 4 节，这里是实现方案。

## 问题

数据只在一台电脑上。FinalShell 登录后每 30 秒自动同步一次，同步连接、私钥、命令历史、快捷命令等，数据用同步密码在本机加密后上传；可它依赖官方服务器，停服数据就没了。EverShell 要做到同样的体验，同步服务放在用户自己的 Cloudflare 账号或 VPS 上。

## 界面（方案 A）

设计稿：https://claude.ai/artifact/NDmqP3LDsJnQrT4uELxsbh 。文案以设计稿为准（已按产品文案标准写好）。

- **入口**：左侧状态栏顶部「同步状态」那一行右边的状态文字是按钮；右上角菜单在「导出连接…」下面加「云同步…」。两处打开同一个窗口。
- **没开同步**：状态写「未开启」（空心灰圈），悬停提示「单击开启云同步」。窗口顶部分段「登录」「注册账号」：服务器地址、账号、同步密码；注册多「确认密码」「邀请码」（服务器 `GET /v1/info` 说不要邀请码时不显示）。下面一块灰底说明写同步哪些内容；注册时多一行橙色警告“同步密码无法找回…”；登录时有「忘记同步密码？」，点开一段说明。按钮「登录并开启同步」「注册并开启同步」。
- **开启中**：窗口换成步骤列表（登录：正在登录… / 正在下载云端数据… / 正在合并本机数据…；注册：正在注册… / 正在加密本机数据… / 正在上传本机数据…），完成后显示「云同步已开启」和一句结果（上传了多少、取回了多少、合并了几项重复的），按钮「完成」。
- **开了以后**：单击状态直接打开同步窗口：状态条（圆点、状态、明细、「立即同步」/「重试」）；账号、服务器、本机名称（可改）；同步内容的条数（7 格）；已登录的设备（本机标「本机」，别的设备能「移除」）；底部「修改同步密码…」「退出登录…」「完成」。
- **状态六种**：未开启、已同步、正在同步…、离线（实心灰点）、同步失败（橙点）、需重新登录（橙点）。悬停提示见设计稿。「需重新登录」单击弹出重新登录框（只填同步密码，账号固定；「退出同步」「取消」「登录」）。
- **修改同步密码**：只填新密码两遍，不要原密码（忘了密码也是在这里重设）。改完其他设备都要用新密码重新登录。
- **退出登录**：确认后本机数据保留，清掉同步状态和登录凭据，不再同步。
- **移除设备**：吊销那台设备的登录，它下次同步时变成「需重新登录」；它本机的数据删不掉，确认框照实写。
- **网页端**：M2 不支持同步（没有地方安全地放保险箱钥匙，M3 再定）。状态写「未开启」，单击弹出一句「网页版暂不支持云同步」。

## 同步什么

每样数据是一个“集合”，集合里每条是一条记录（`集合名 + 记录 id`）。

| 集合 | 记录 id | 内容（加密前） | 来自 | 删除 |
|---|---|---|---|---|
| `folder` | 文件夹 id | `FolderRecord` 全部字段（含回收站的 `deletedAt`） | `hostsStore` | 墓碑 |
| `server` | 服务器 id | `ServerRecord` 去掉 `lastConnectedAt`（每连一次就变，留在本机；应用远端记录时保留本机的值） | `hostsStore` | 墓碑 |
| `key` | 私钥 id | `KeyRecord` | `keysStore` | 墓碑 |
| `secret` | 保险箱条目 id（`<服务器 id>.password`、`<私钥 id>.privateKey` 等） | 机密原文，**只在 Rust 里加解密**，不经过前端 | 保险箱 | 墓碑 |
| `snippet` | 命令 id | `Snippet` | `snippetsStore` | 墓碑 |
| `known-host` | known_hosts 那一行的带钥匙哈希，32 个十六进制字符（见[“记录 id 不泄露内容”](#记录-id-不泄露内容)） | `{ "line": "..." }` | 保险箱条目 `known_hosts`（经 `KnownHostsStore`） | 墓碑 |
| `history` | 历史 id | `HistoryEntry` | `historyStore` | 不发墓碑，见下 |
| `recent` | 服务器 id | `{ "at": 毫秒 }` | `recentsStore` | 不发墓碑，见下 |
| `meta` | `snippet-groups` | 分类名数组（顺序即显示顺序） | `groupsStore` | 不删 |
| `meta` | `history-cleared`、`recents-cleared` | `{ "at": 毫秒 }`：这之前的都算清空了 | 「清空」按钮 | 不删 |

不同步：保险箱条目 `known_hosts`（走 `known-host` 集合）和 `sync.` 开头的条目（同步自己的登录凭据）；窗口布局、外观、排序方式这些本机偏好；私钥库清单里的 `migratedServerKeys`（本机迁移标记）。

- **历史和最近连接**：本机只留最新 300 条 / 20 条（AI 接入执行的历史另留 100 条，见 [ai-channel.md](ai-channel.md#命令栏历史里的-ai-命令2026-12-08)），挤出去的不算删除，不发墓碑。「清空」写一条 `meta` 水位线（`history-cleared` / `recents-cleared`），各设备丢掉早于它的。服务器替 `history` 只留最新 1000 条（按时间戳），老的直接删。
- **分类清单**整份是一条记录，后写的赢。两台设备同时各加一个分类时会丢一个，但命令里引用到的分类照样显示（`listGroups` 会补上），丢的只是空分类。

## 怎么判断谁新：账本 + 混合逻辑时钟

**不改现有数据的存储格式。** 快捷命令、历史等现在删除是真删，没有墓碑。不在每份数据里加字段，而是同步这边自己记一本账：

- **账本**存在 `evershell.sync.v1` 里（见“本机存储”），每条记录记 `[时间戳, 内容摘要]`，删掉的摘要为 `null`。
- **本机改动的发现**：每份数据变化时（`PersistentStore` 的订阅），把当前内容逐条算摘要（稳定排序的 JSON 再做 cyrb53 或同类 53 位哈希）和账本比：新出现或摘要变了的记一个新时间戳、标为待上传；账本里有、现在没有的（且不是历史、最近连接）记墓碑、标为待上传。保险箱条目由 Rust 给每条的摘要，同样比：`HMAC-SHA256(K, id ‖ 0x00 ‖ 原文)` 的前 32 个十六进制字符，K 由保险箱钥匙经 HKDF 派生（info `evershell/sync/v1/digest`）。对原文算，重新加密（换 nonce）摘要不变；带钥匙算，摘要存在本机存储里也没法拿来离线猜密码。换了保险箱钥匙（`adoptKey`）后所有摘要变一次，登录流程里重新取一遍再建账本。应用远端机密后也重新取摘要写进账本，不能当成本机改动发回去。另外每轮同步前都比一遍，防止漏掉通知。
- **时间戳**用混合逻辑时钟（HLC），字符串，能直接按字典序比大小：`<15 位十进制毫秒>-<4 位十六进制计数>-<16 位十六进制设备 id>`，例如 `001793125352000-0000-3f9a1c2b7d4e5f60`。本机时钟落后时，收到更大的时间戳要把自己的时钟拨上去（标准 HLC 规则）。相同毫秒、相同计数时按设备 id 决胜，所以不会有平手。
- **合并规则**：每条记录后写的赢（时间戳大的赢），整条替换，不按字段合并。两台设备离线时改了同一台服务器的不同字段，后改的那次整条胜出。
- **应用远端记录**：先更新账本，再写进对应的数据（这样写入触发的“本机改动发现”看到摘要一致，不会当成新改动）。远端的比账本里的旧就忽略（防服务器回滚）。中间要等解密、等保险箱，这期间本机可能改了同一条，所以**写之前再比一次**：前端数据再扫一遍；要写进 known_hosts、保险箱的那几条（这两样没有改动通知），本机新增或改过的先记新时间戳、标为待上传，本机删掉的这次不写远端的、留给下一轮扫描（那里先查保险箱是不是重建过）。然后按时间戳重比，远端的不比本机新就不写，本机的照常上传（2026-11-23 修，审查第 1 条）。
- **墓碑永久保留**（数量小）。历史、最近连接不发墓碑，所以不会越积越多。

放弃的方案：给每份数据加 `updatedAt`、`deletedAt` 字段——要迁移所有人的数据、改一堆界面代码，换来的东西账本也能给；通用的 CRDT——都是小记录，字段级合并收益不大（调研附录 C 5.3）。

## 第一次同步和合并

- **注册**（新账号）：本机全部记录发上去，没有合并。
- **登录**（账号里已有数据）：
  1. 用同步密码解开云端的保险箱钥匙。本机保险箱原来用的是另一把时，把本机所有条目用云端那把重新加密，钥匙串里换成云端那把（`adoptKey`）。
  2. 拉下全部记录，解密。
  3. **去重**（所有者定的“完全相同的重复项只留一份”），本机记录和云端记录完全相同就只留云端那条：
     - 文件夹：同名且父文件夹相同（父文件夹先去重，从根往下比）。
     - 服务器：除 id、创建 / 修改时间、`lastConnectedAt` 以外的同步字段全部相同（备注、认证方式、高级选项、端口转发都算；`parentId`、`keyId`、跳板机 `advanced.jumpServerId` 先按去重结果换算再比），有一项不同就两台都留。本机那台存了密码、云端那台没有时，用 `moveSecret` 把密码挪到云端那台名下。
     - 私钥：公钥指纹和名称都相同。服务器里指向本机那把的 `keyId` 改指云端那把。
     - 快捷命令：名称、命令、分类、回车方式都相同。
     - 本机被去掉的记录引用到它的地方（服务器的 `parentId`、`keyId`，最近连接的服务器 id）一起改，被去掉的记录不发墓碑。
  4. 同一个 id 两边都有（很少见）：本机记录用它的 `updatedAt`（历史、最近连接用 `at`）当毫秒、计数 0、本机设备 id 造一个时间戳，和云端的比；内容完全相同就直接用云端的时间戳。机密没有修改时间，云端的赢。分类清单两边取并集（云端的顺序在前）。
  5. 剩下的照常：远端赢的写进本机，本机的发上去。**读本机数据、算合并结果、写回本机三步之间不等任何异步操作**（登录令牌在这之前存好）：同步还没开，期间连接管理器窗口改了服务器、终端记了历史，整份写回会把它盖掉，之后也发现不了；写进去以后再改的，开启后的第一次扫描照常发现（2026-11-23 修）。写完再挪机密、改 known_hosts、写云端机密；写进本机以后哪一步失败，都把本机数据还原成合并前的样子，登录失败不留半截。
  6. 完成框里的数字来自这一步：上传了多少、取回了多少、合并了几项重复的。

## 加密和钥匙

照调研附录 C 1.3、5.4 的分层做法（Standard Notes 004 的思路）：

- **数据钥匙就是保险箱钥匙**（需求文档 3.5）：32 字节随机数，存系统钥匙串。同步记录不直接用它，而是用 HKDF-SHA256 派生一把记录钥匙（info `evershell/sync/v1/record`），和保险箱条目分开用途。
- **同步密码** → Argon2id（盐 16 字节随机；默认 64 MiB、3 轮、1 线程）→ 32 字节根钥匙 → HKDF-SHA256 拆成两把：
  - 包裹钥匙（info `evershell/sync/v1/kek`）：锁保险箱钥匙，**只在本机内存里**；
  - 登录凭据（info `evershell/sync/v1/auth`）：发给服务器登录用，服务器拿它解不开任何东西。
- **包裹**：XChaCha20-Poly1305，附加数据 `evershell/sync/v1/wrap` + `\0` + 账号名。
- **账号名**一律去掉首尾空白、转小写后再用（FinalShell 出过大小写不一致导致解不开的问题）。
- **每条记录**：XChaCha20-Poly1305，随机 24 字节 nonce，上传 `base64(nonce ‖ 密文 ‖ 标签)`。附加数据把这条记录的身份全部绑进去：`evershell/sync/v1/record\0<账号>\0<集合>\0<id>\0<时间戳>\0<1 或 0（是否墓碑）>`。墓碑也加密一个空内容，服务器伪造不了删除，也挪不了、改不了时间戳。
- **服务器给的 KDF 参数要在范围内**才用：内存 64 MiB～1 GiB、轮数 3～10、线程 1～4，算法只认 `argon2id`；不在范围内报错（前端 `prelogin` 先查一遍，Rust 的 `KdfParams::validate` 再查一遍）。上限免得被设成一个能把电脑内存吃光的数。**下限就是默认值**（2026-11-23 从 8 MiB、1 轮提上来）：参数是服务器在 `prelogin` 里给的，被攻破的服务器给最低参数，客户端就会用弱参数算出登录凭据发过去，服务器拿它离线猜同步密码，每猜一次只要默认参数约 1/24 的代价。现有账号都是客户端用默认参数注册的（注册、改密码都不传参数，Rust 用 `KdfParams::default()`），提下限不影响它们。以后要提高默认参数时，不能把下限直接跟着提（老账号会登录不上）：要么先让老账号改一次同步密码，要么在本机记住账号的参数、拒绝比它弱的。后一种这次不做，下限等于默认值时它挡不住更多。
- 机密原文、根钥匙、包裹钥匙都不离开 Rust：前端只拿到登录凭据（本来就是给服务器的）和密文。机密的墓碑也走 `sealSecret`（Rust 对空内容加密，条目在不在都行），普通的 `seal` / `open` 不收 `secret` 集合。
- **保险箱被重建时不发删除**：登录时记下 `keyCheck()`（由保险箱钥匙和保险箱编号一起派生的校验值；编号是新建保险箱时随机生成的，存成保险箱里的一条保留条目 `sync.vault-id`，所以“钥匙没变、保险箱换了”也看得出来。不放成 `vault.json` 的新字段：老版本存东西时会丢掉不认识的字段，却会原样保留条目）。取校验值出错只算这一轮失败、稍后重试，不当成重建，每轮同步前比一遍。对不上或变成没有（保险箱打不开被换掉了、钥匙串丢了），说明本机机密是“丢了”而不是“删了”：停止同步，状态改成「需重新登录」（「本机保险箱已重建，请重新登录同步」）。重新登录后忘掉账本里 `secret`、`known-host` 两个集合的记录、从头拉一遍，云端的补回本机；这一遍里本机已经有的不被云端的旧值或墓碑覆盖（那是重建以后才存的），拉完的那次扫描再把它们发上去。另有一道兜底：账本里有若干条机密（或指纹记录）、一次扫描突然一条都没有了，同样当成保险箱重建处理，不发墓碑。
- 依赖：`argon2`、`hkdf`、`sha2`（RustCrypto，纯 Rust，能编成 WASM，GPL 兼容），放进 `crates/vault`。

服务器能看到的元数据（威胁模型里写明）：账号名、设备名和平台、每条记录的集合名、id、时间戳（含设备 id 和修改时间）、密文大小、什么时候同步。记录 id 反查不出内容（见下一节）。服务器能做的坏事：扣下某些记录不给、整个删掉；做不到的：看内容、改内容、伪造删除、把旧版本冒充新版本（客户端账本拒收比已知旧的）、降低同步密码的派生参数（见上面的下限）。

### 记录 id 不泄露内容

> 2026-11-23 查到服务器指纹的 id 能反查出服务器 IP，当天改。

服务器上的记录 id 是明文（`records.id`），拿到数据库或备份的人都看得到。所以**记录 id 不能由内容直接算出来**：要么随机生成，要么用只有本账号设备才有的钥匙算。

- **服务器指纹**（`known-host`）要让同一行在各设备上 id 相同（天然去重），所以 id 由内容算，但带钥匙：`hex(HMAC-SHA256(K_kh, 那一行))` 的前 32 个十六进制字符，`K_kh = HKDF-SHA256(保险箱钥匙, "evershell/sync/v1/known-host-id")`。同一账号的设备共用保险箱钥匙，同一行在各设备上 id 照样相同；没有钥匙就算不出来，没法拿公开的全网 SSH 扫描数据（IP + 主机公钥）逐行比对。在 Rust 里算（`SyncPlatform.knownHostIds`），前端拿不到钥匙。取 32 个字符（128 位），和下面的老 id（16 个字符）一眼分得开。
- **老 id**：2026-11-23 以前的 id 是那一行**不带钥匙**的 SHA-256 前 16 个十六进制字符。拿到数据库的人用扫描数据逐行算哈希比对，就能查出这个账号连过哪些公网服务器（密码、私钥仍然拿不到）。
- **其他集合**查过：文件夹、服务器、私钥、快捷命令、历史的 id 都是 `newId` 生成的（`前缀_创建时间（36 进制毫秒）` 加 8 位随机十六进制），最近连接用服务器 id，机密用 `<服务器或私钥 id>.password` / `.privateKey` / `.passphrase`，`meta` 是固定的几个名字，都不由内容算，反查不出地址和命令。能看出来的只有创建时间，以及机密 id 的后缀（哪台服务器存了密码、哪把私钥带口令），算作元数据，不改。

#### 老 id 怎么迁移

- **不给老 id 发墓碑**：墓碑也是服务器上的一行，id 照样留着（墓碑永久保留），发了也挡不住反查；没升级的设备收到墓碑还会把这些指纹删掉，它又看不懂新 id（见下），等于白丢指纹。老 id 的行要在服务器上真删，见“清理服务器上的老 id”。
- **新版本不写老 id，读到时换算成新 id**：有内容的记录，核对“那一行的 SHA-256 前 16 位等于 id”，再用那一行算出新 id；墓碑没有内容，拿本机现有的每一行算老 id，对上的就是它删的那一行，对不上说明本机本来就没有，跳过。换算后时间戳不变，按新 id 走平常的“后写的赢”，并标为待上传，让服务器上也有新 id 的那份。第一次登录拉下来的老 id 记录也这样换算，同一个新 id 有好几条时留时间戳最大的。这样新老版本混用时，老版本做的增删也能同步过来；也不会因为换了 id 把别的设备早先删掉的指纹“复活”。
- **本机同步状态升到第 2 版**（`version: 2`）。读到第 1 版时：
  1. 原样备份到 `evershell.sync.v1.before-v2`（只备份一次）。
  2. 游标归零，下一轮从头拉一遍：还是旧版本时核对失败没收下的新 id 记录，这次收下。
  3. 记下 `knownHostsRekey: true`。下一轮先把账本里 `known-host` 的账目从老 id 挪到新 id：本机现有的每一行算出老 id 和新 id，老 id 的账目（时间戳、摘要）原样挪到新 id 名下，挪过来的标为待上传；本机已经没有那一行的账目（多是已经同步过的墓碑）丢掉。时间戳不变，所以别的设备在这之后的删除仍然比它新，不会因为升级被撤销。算新 id 要用保险箱钥匙，放在扫描里做（异步），做完清掉标记。
  旧版本读到第 2 版，会当作“较新版本写的”，不同步、不写回（[data.md](../handbook/data.md#格式版本和迁移) 的规则）：防止退回旧版后，旧版把新 id 的账目当成删除发出去。要退回旧版只能先退出登录同步。
- **新老版本混用期间**（有的设备升级了、有的还没）：
  - 没升级的设备核对不了新 id 的记录，状态显示「同步失败」（“部分数据无法解密”），收不到新 id 的指纹；它自己增删的指纹照常用老 id 上传，升级了的设备换算后收下。它升级后自动恢复（游标归零重拉）。
  - 升级了的设备一切照常。
  - 缺口：升级前最后一轮同步之后才删掉的指纹（指纹没有改动通知，每轮同步才比一次，约 30 秒），升级后找不到对应的那一行，这次删除不会同步出去。升级要先退出应用，影响可以忽略。

#### 清理服务器上的老 id

同步接口没有“真删”，老 id 的行要在服务器上直接删。**所有设备都升级以后**（不再有设备写老 id），执行一次（Workers 用 `npx wrangler d1 execute evershell-sync --remote --command "…"`，自建的用 `sqlite3 /data/sync.db`）：

```sql
DELETE FROM records WHERE collection = 'known-host' AND length(id) = 16 AND id NOT GLOB '*[^0-9a-f]*';
UPDATE accounts SET used_bytes = (SELECT COALESCE(SUM(size), 0) FROM records WHERE records.account_id = accounts.id);
```

删了不影响任何设备：升级了的设备早已把老 id 换算过，新 id 的那份都在。之后又有没升级的设备上传了老 id，等它升级后再执行一次。删掉以后，Cloudflare 自带的时间点恢复、以前导出的备份文件里仍有老 id，前者过了保留期就没了，后者要自己删。这一步碰所有者的真实数据，执行前问所有者。

## 同步服务

### 部署

一套 TypeScript + Hono 代码，两种跑法（需求文档第 7 节）：

- **Cloudflare**：Workers + D1（这次先部署这个）。不用 Durable Objects，也不用 KV（免费版每天只能写 1000 次）。
- **自建**：Node 22 以上自带的 `node:sqlite`，Docker 镜像，数据放挂载的 `/data/sync.db`。

代码在 `services/sync/`：`src/app.ts`（路由，不管存储）、`src/store.ts`（存储接口）、`src/store-d1.ts`、`src/store-sqlite.ts`、`src/worker.ts`、`src/node.ts`、`schema.sql`、`wrangler.jsonc`、`Dockerfile`、测试。部署和运维写在 [同步服务分册](../handbook/sync-service.md)。

配置（Workers 用 `wrangler secret put`，Docker 用环境变量）：`PEPPER`（必填，32 字节以上随机串）、`INVITE_CODE`（有就要邀请码，空串表示开放注册，不设表示关闭注册）、`QUOTA_MB`（每个账号的空间，默认 50）。2026-11-23 起 `INVITE_CODE`、`QUOTA_MB` 只是初始值，在管理后台改；另加了可选的 `ADMIN_PASSWORD`（[sync-admin.md](sync-admin.md#配置)）。

### 接口（v1）

全是 JSON，路径前缀 `/v1`。要登录的接口带 `Authorization: Bearer <令牌>`。出错返回 `{ "error": "<代码>", "message": "<给人看的中文>" }`，客户端按代码处理。所有响应带 CORS 头（`Access-Control-Allow-Origin: *`，允许 `authorization, content-type`，`OPTIONS` 直接回 204）。

| 接口 | 请求 | 返回 |
|---|---|---|
| `GET /info` | | `{ service: "evershell-sync", version: 1, registration: "invite" \| "open" \| "closed" }` |
| `POST /prelogin` | `{ account }` | `{ salt, kdf }`。账号不存在也返回：盐用 HMAC-SHA256(PEPPER, "salt:" + 账号) 前 16 字节，参数用默认值，免得被拿来试探哪些账号存在 |
| `POST /register` | `{ account, invite?, authKey, salt, kdf, wrappedKey, device: { id, name, platform } }` | 201 `{ token }`。错误：`account_exists` 409、`bad_invite` / `registration_closed` 403、`too_many_attempts` 429（邀请码错太多次，见下面「限流」）、`invalid` 400 |
| `POST /login` | `{ account, authKey, device }` | `{ token, wrappedKey }`。错误：`bad_credentials` 401、`too_many_attempts` 429（见下面「限流」） |
| `POST /logout` | | 204，吊销这个令牌 |
| `GET /account` | | `{ account, usage: { bytes, records }, quota: { bytes }, devices: [{ id, name, platform, lastSeenAt, current }] }` |
| `PATCH /device` | `{ name }` | 204，改本机名称 |
| `DELETE /devices/:id` | | 204，吊销那台设备的所有令牌；不能删自己（用 `/logout`） |
| `POST /password` | `{ authKey, salt, kdf, wrappedKey }` | 204；换掉登录凭据和包裹好的钥匙，吊销除当前令牌以外的所有令牌 |
| `POST /account/clear` | `{ authKey }` | 204；核对登录凭据后清空这个账号的全部记录和全部令牌（包括当前的），序号、用量归零。错误：`bad_credentials` 403（不用 401，免得客户端当成令牌失效）、`too_many_attempts` 429（和登录共用限流）。见 [sync-admin.md](sync-admin.md#v1-新接口清空云端数据) |
| `POST /records` | `{ records: [{ collection, id, hlc, deleted, data }] }` | `{ seq, results: [{ status: "ok" \| "stale", hlc? }] }`；`stale` 表示服务器上已有更新的，带上服务器的时间戳。错误：`quota_exceeded` 413、`clock_skew` 400（时间戳比服务器时间快 10 分钟以上） |
| `GET /records?since=<seq>&limit=<n>` | | `{ records: [{ collection, id, hlc, deleted, data, seq }], seq, more }`；`limit` 默认 500、最多 1000 |

`unauthorized`（401）表示令牌没了（退出、被移除、改了密码），客户端转成「需重新登录」。部署配置有误（没设 `PEPPER`、`PEPPER` 太短、`QUOTA_MB` 不对）时每个接口都返回 `misconfigured` 500，客户端提示「同步服务的部署配置有误，请对照部署文档检查 PEPPER 等设置」，不显示服务器给的 `message`。

**限制**：`collection` 是 `[a-z][a-z-]{0,31}`；`id` 1～200 个可见 ASCII 字符；`hlc` 符合上面的格式；`data` 是 base64，每条最多 64 KiB；每次最多 500 条；请求体最多 4 MiB；超过账号空间返回 `quota_exceeded`。设备名称（注册、登录的 `device.name`，`PATCH /device` 的 `name`）去掉首尾空白后 1～64 个字符（按 Unicode 字符数），不含控制字符；客户端改名前先查（输入框也限 64 个字符），系统给的电脑名称超长时截短再发。

### 限流

> 2026-11-23 所有者定。原来只按账号计数（同一账号 15 分钟失败 10 次就锁），知道账号名的人在任何地方输错 10 次，就能让所有者 15 分钟登不上，每 15 分钟再来 10 次就能一直锁着；注册时邀请码猜错不计数，可以一直猜。

**按什么计数**：

- **网络**：请求来自的 IP 地址；IPv6 按 /64 前缀算（一户宽带、一台 VPS 通常分到一整段 /64，按单个地址算等于不限）。拿法见下面“怎么拿到 IP”。
- **对象**：登录记账号名（去空白转小写后的）；注册的邀请码记成 `INVITE`；管理后台登录记成 `ADMIN`（[sync-admin.md](sync-admin.md)）。普通账号一律小写，和这两个撞不上。

**规则**：都看最近 15 分钟内的失败次数。

| 条件 | 上限 | 到了以后 |
|---|---|---|
| 同一网络、同一对象 | 10 次 | 这个网络暂时不能再试这个对象 |
| 同一网络、所有对象加起来 | 30 次 | 这个网络暂时不能登录、用邀请码注册、登录后台 |
| 同一对象、所有网络加起来 | 100 次 | 这个对象对所有人暂停：账号不能登录 / 不能用邀请码注册 / 后台不能登录 |

- 到了上限回 429 `too_many_attempts`，凭据或邀请码对了也一样，不然锁着的时候还能拿来验证猜没猜对。客户端已经把这个代码显示成「尝试次数过多，请 15 分钟后重试」，不用改。
- 算失败的：登录凭据不对或账号不存在、邀请码不对、后台密码不对、清空云端数据时同步密码不对（记在账号名下，和登录一起算）。被拒的（429）不再记，锁着的时候不写库。
- 登录成功只清掉“这个网络、这个账号”的失败记录，别的网络的留着：不然所有者一登录，攻击者的计数就清零了。
- **已经登录的设备不受影响**。限流只管拿密码换令牌的几个接口（登录、注册、后台登录、清空云端数据）；带令牌的同步、改密码、退出、改设备名照常。账号被锁着时，所有者已经登录的设备照常同步，只是新设备暂时登不上。
- 第三条（100 次）是兜底，只有很多个网络一起来猜才会碰到。NIST SP 800-63B 要求同一账号连续失败不能超过 100 次。
- 第二条（30 次）挡同一个网络换着账号名猜。开放注册时没有邀请码可猜，注册不受限流影响。
- 顺带的好处：一个网络一天最多失败 2880 次，连索引算上写入两万行左右，单个攻击者用不完 D1 免费版每天 10 万行的写入额度（原来换着账号名可以一直写）。

**怎么拿到 IP**：

- **Cloudflare**：`CF-Connecting-IP` 请求头，由 Cloudflare 的边缘节点填写。[官方文档](https://developers.cloudflare.com/fundamentals/reference/http-headers/)没有明说客户端自己带的这个头会不会被覆盖（2026-11-23 查过），本机的 `wrangler dev --local` 会原样透传。所以第一次部署后要实测一次，做法见 [同步服务分册](../handbook/sync-service.md#限流)；万一能伪造，按网络算的两条就挡不住，按对象算的 100 次照样管用。
- **自建（Node）**：连接的对端地址。对端是本机或内网地址（`127.0.0.0/8`、`10.0.0.0/8`、`172.16.0.0/12`、`192.168.0.0/16`、`::1`、`fc00::/7`、`fe80::/10`）时，说明前面有反向代理，改用 `X-Forwarded-For` 最右边那个地址（代理自己加的；客户端伪造的在它左边）。对端是公网地址时不看这个头。`::ffff:` 开头的 IPv4 映射地址按 IPv4 算。
- 所以自建时 8790 端口只给反向代理用（`-p 127.0.0.1:8790:8790`），不要直接暴露到公网：能直连的内网机器可以伪造 `X-Forwarded-For`，绕过按网络算的两条（按对象算的 100 次照样管用）。
- 拿不到时（测试里）记成空串，算同一个网络。

**存储**：新表 `auth_failures`（`scope` 对象、`network` 网络、`at` 时间），按 `(scope, at)`、`(network, at)` 建索引，一条查询数出三个次数；记失败时顺带删掉 15 分钟以前的。旧表 `login_failures` 删掉，里面只有 15 分钟内的失败记录，丢了无所谓。D1 走新迁移 `0003_auth_failures.sql`；Node 版每次启动执行 `schema.sql`，里面的 `DROP TABLE IF EXISTS login_failures` 重复执行也没事。部署时先执行迁移再立即部署：两步之间的几秒里，旧代码找不到旧表，登录和注册会报错，已经登录的设备照常同步。

**还挡不住的**：

- Cloudflare 免费版每天 10 万次请求，被拒的请求也算。有人一直刷，当天额度会被用完，所有设备显示「离线」，北京时间 8 点后恢复（本机数据不受影响）。要挡得用 Cloudflare 的 WAF 限速规则（要绑自己的域名），开放给别人用之前再定。
- 开放注册（`INVITE_CODE` 是空串）时注册本身不限次数。
- 限流只能让人猜得慢：邀请码按 100 次 / 15 分钟算，一天最多能猜 9600 次。邀请码要用随机的长串（比如 `openssl rand -base64 12`），别用单词、生日。

### 存储

```sql
CREATE TABLE accounts (id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, verifier TEXT NOT NULL,
  salt TEXT NOT NULL, kdf TEXT NOT NULL, wrapped_key TEXT NOT NULL, seq INTEGER NOT NULL DEFAULT 0,
  used_bytes INTEGER NOT NULL DEFAULT 0, created_at INTEGER NOT NULL);
CREATE TABLE sessions (token_hash TEXT PRIMARY KEY, account_id INTEGER NOT NULL, device_id TEXT NOT NULL,
  device_name TEXT NOT NULL, platform TEXT NOT NULL, created_at INTEGER NOT NULL, last_seen_at INTEGER NOT NULL);
CREATE TABLE records (account_id INTEGER NOT NULL, collection TEXT NOT NULL, id TEXT NOT NULL,
  hlc TEXT NOT NULL, deleted INTEGER NOT NULL, data TEXT NOT NULL, size INTEGER NOT NULL, seq INTEGER NOT NULL,
  PRIMARY KEY (account_id, collection, id));
CREATE INDEX records_seq ON records (account_id, seq);
CREATE TABLE auth_failures (scope TEXT NOT NULL, network TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX auth_failures_scope ON auth_failures (scope, at);
CREATE INDEX auth_failures_network ON auth_failures (network, at);
```

- **登录凭据不存原样**：存 HMAC-SHA256(PEPPER, 登录凭据)，比较用常数时间。不再做慢哈希：登录凭据本身是 Argon2id 派生出来的 256 位随机值，没法爆破；要爆破只能从同步密码下手，那和直接爆破包裹好的钥匙代价一样。Cloudflare 免费版每个请求只有 10 ms CPU，也做不了慢哈希。
- **令牌**：32 字节随机数（base64url）给客户端，库里只存 SHA-256。`last_seen_at` 超过 5 分钟才更新一次，省 D1 的写入额度。
- **写入**：一次推送在一个事务（D1 用 batch）里做：先把账号的 `seq` 加上条数，再逐条 `INSERT ... ON CONFLICT DO UPDATE ... WHERE excluded.hlc > records.hlc`，每条拿一个新 `seq`；没写进去的回 `stale`。同时更新 `used_bytes`。`history` 超过 1000 条时删掉最老的。
- **拉取**：`WHERE account_id = ? AND seq > ? ORDER BY seq LIMIT ?`，走索引，没变化时只读到 0 行。

### 额度（Cloudflare 免费版，2026-10-28 的数字，以官网为准）

每台设备每 30 秒拉一次，一天约 2880 次请求，加上推送也就三千多次；免费版每天 10 万次，所有者自己三五台设备够用。D1 每次拉取只读几行，写入只有改动和隔 5 分钟一次的“最后在线”。额度用完时当天剩下的请求报错，客户端当成「离线」处理（本机数据不受影响）。开放给别人用时再算账，那时可以换 Durable Objects 推送通知（[data.md](../handbook/data.md#同步多久一次) 有当时的分析）。

## 客户端

### 平台接口（`packages/ui/src/types.ts`）

加密要用保险箱钥匙，钥匙在 Rust 里，所以加解密都走平台接口。HTTP 直接用 `fetch`（桌面端、网页端、以后的手机端都一样），不走平台接口。

`SecretStore`（保险箱，不只同步用）另有可选的 `setIf(id, expected, secret)`：现在存的和 `expected` 一样（`null` 表示没有这一条）才写，返回写了没有，比较和写入不会被别的写入插进来。桌面端是 Rust 的 `Secrets::set_if`（在保险箱的锁里比较再写，命令 `secret_set_if`），预览用的假后端照样实现，网页端没有保险箱、不给。`KnownHostsStore` 有它就用，没有就退回普通的读改写。

```ts
export interface KdfParams { alg: 'argon2id'; mKib: number; t: number; p: number }
export interface RecordAad { account: string; collection: string; id: string; hlc: string; deleted: boolean }

/** 云同步要的平台能力，见 docs/specs/sync.md。网页端没有（M2 不支持同步） */
export interface SyncPlatform {
  /** 本机默认名称，如“MacBook Pro” */
  deviceName(): Promise<string>;
  /** 用同步密码派生登录凭据；不给盐时新生成盐、用默认参数（注册、改密码）。包裹钥匙留在平台内存里给下面两个方法用 */
  derive(password: string, account: string, salt?: string, kdf?: KdfParams): Promise<{ salt: string; kdf: KdfParams; authKey: string }>;
  /** 用刚派生的包裹钥匙锁本机的保险箱钥匙（没有就先生成） */
  wrapKey(): Promise<string>;
  /** 解开云端的保险箱钥匙并换成它；本机条目用新钥匙重新加密 */
  adoptKey(wrapped: string): Promise<void>;
  seal(items: { aad: RecordAad; plain: string }[]): Promise<string[]>;
  /** 认证失败的那条返回 null */
  open(items: { aad: RecordAad; data: string }[]): Promise<(string | null)[]>;
  /** 保险箱每条的摘要（不含 known_hosts 和 sync. 开头的） */
  secretDigests(): Promise<Record<string, string>>;
  /** 加密保险箱里的这条；不存在返回 null */
  sealSecret(id: string, aad: RecordAad): Promise<string | null>;
  /** 解密后写进保险箱（墓碑就删掉这条）；认证失败返回 false */
  openSecret(id: string, aad: RecordAad, data: string): Promise<boolean>;
  /** 第一次登录去重时把本机的一条机密挪到云端那条记录的 id 下：to 已有就只删 from */
  moveSecret(from: string, to: string): Promise<void>;
  /** 保险箱钥匙的校验值（由钥匙派生）；还没有钥匙时为 null */
  keyCheck(): Promise<string | null>;
  /** known_hosts 每一行的记录 id（带钥匙的哈希，见“记录 id 不泄露内容”），和输入一一对应；本机没有保险箱钥匙时报错 */
  knownHostIds(lines: string[]): Promise<string[]>;
  /** 有值时这个平台暂时不同步，值是给用户看的原因（桌面端调试版） */
  readonly disabledReason?: string;
  /** 预览用的假服务器；正式平台不给，用全局 fetch */
  fetch?: typeof fetch;
}
```

`SshBackend` 加 `readonly sync?: SyncPlatform`。桌面端在 `apps/desktop/src/tauri-backend.ts` 里接 Rust 命令；预览用的假后端（`packages/ui/src/mock`）给一个不加密的假实现（base64 包一层）和一个内存里的假同步服务器，`?mock` 里能把流程点一遍；网页端不给。

### 桌面端 Rust（`apps/desktop/src-tauri/src/sync.rs`）

命令和上面一一对应：`sync_device_name`、`sync_derive`、`sync_wrap_key`、`sync_adopt_key`、`sync_seal`、`sync_open`、`sync_secret_digests`、`sync_seal_secret`、`sync_open_secret`、`sync_move_secret`、`sync_key_check`、`sync_known_host_ids`，都是 `async fn`（架构分册的运行时约定），登记到 `lib.rs`。

- **调试版不同步**：`tauri dev` 和 `scripts/mac-preview.sh` 编的调试版和所有者的正式版共用本机数据（[pitfalls.md](../handbook/pitfalls.md#调试版和正式版共用所有者的真实数据)），两个同时同步会互相覆盖。前端看 `import.meta.env.DEV` 或 Tauri CLI 给的 `TAURI_ENV_DEBUG`，调试版的 `SyncPlatform.disabledReason` 有值，引擎不启动，点「同步状态」只弹原因。

- 派生出的包裹钥匙放在一个托管状态里（`Zeroizing`，只留最近一次），`sync_adopt_key` 用完就清掉，`sync_wrap_key` 用完不清（注册失败重试用）。没有就报“请重新输入同步密码”。
- `Secrets` 加几个方法：`digests()`（算法见上面“本机改动的发现”）、`seal_entry(id, aad)`、`open_entry(id, aad, data)`、`move_entry(from, to)`、`key_check()`、`known_host_ids(lines)`、`adopt_key(new_key)`。`adopt_key` 分两步提交，任何一步被打断都不丢数据：新钥匙加密的保险箱先写成同目录的 `vault-adopting.json` → 换钥匙串 → 改名盖过 `vault.json`；打开时钥匙串里的钥匙打不开 `vault.json`、却能打开 `vault-adopting.json`，就补上改名，其他情况下多余的 `vault-adopting.json` 直接删掉。
- 加密算法本身在 `crates/vault/src/sync.rs`（能编成 WASM，以后网页端用）：`KdfParams`（含范围检查）、`normalize_account`、`derive`、`wrap_key` / `unwrap_key`、`RecordKey::from_vault_key`、`seal_record` / `open_record`、`RecordAad`、`known_host_ids`。机密类型不派生 `Debug`。
- **CSP**：`tauri.conf.json` 的 `connect-src` 加 `https: http://127.0.0.1:* http://localhost:*`，同步服务器要 https（本机测试除外）。脚本仍然只许 `'self'`，所以放开连接地址不会让外来脚本跑起来。

### 同步引擎（`packages/ui/src/core/sync/`）

数据都在前端的存储里，合并逻辑放在前端的 `core/`，三个平台共用；加密在 Rust。这是跨平台守则第 2 条（协议和数据逻辑写进 Rust 内核）的例外，原因写进架构分册。

- `hlc.ts`：时钟。
- `digest.ts`：稳定 JSON 和摘要。
- `collections.ts`：每个集合一个适配器：读出 `Map<id, 内容>`、写入一条、删除一条；去重和改引用。
- `known-host-ids.ts`：认出服务器指纹的老 id、把老 id 的记录换算成新 id（见“老 id 怎么迁移”）。新 id 由平台算。
- `ledger.ts`：账本、本机改动的发现、待上传队列。
- `client.ts`：接口的封装（上面的表），错误代码转成 `SyncError`。
- `engine.ts`：一轮同步（先推后拉：推待上传的；拉 `since=游标` 直到 `more=false`；应用；更新游标），调度，状态。
- `account.ts`：注册、登录（含第一次合并）、退出、改密码、移除设备、重新登录。
- `status.ts`：给界面的状态 `Store`：`{ state: 'off' | 'syncing' | 'ok' | 'offline' | 'error' | 'relogin', lastSyncAt, message, counts }`。

**调度**：开着同步时，每 30 秒一轮；本机有改动 1.5 秒后推一次（防抖）；窗口回到前台、网络恢复（`online` 事件）时立刻一轮；`navigator.onLine` 为 false 时不跑。出错退避 30 秒、1 分钟、2 分钟、5 分钟封顶，成功后恢复 30 秒。同一时间只跑一轮。

**只在主窗口跑**：连接管理器、编辑窗口改的数据经 `store-sync` 事件到主窗口，主窗口的数据一变就会被发现；别的窗口不跑引擎。

**服务器恢复过备份**：拉取返回的 `seq`（服务器当前最大序号）比本机游标小，说明服务器倒回去了。游标归零、从 0 重新拉一遍；账本照常按时间戳判断，旧版本会被拒收。

**错误怎么归类**：`fetch` 抛错（断网、DNS、TLS）或额度用完（429、Cloudflare 的 1027 页面）→ 离线；401 → 需重新登录；其他 4xx / 5xx、解密失败 → 同步失败，`message` 写原因。解密失败的记录跳过、不应用，游标照常往前走，状态显示「同步失败」（原因写“部分数据无法解密”）。钥匙对的时候只有数据坏了、被篡改，或者是还没升级的设备读到了新格式的记录（比如“老 id 怎么迁移”里说的指纹）才会发生。

**解不开的记下来**（2026-11-24 所有者同意加，审查第 5 条）：以前只记在内存里，重启后显示「已同步」，那几条其实一直没同步；「重试」也不会再试它们。现在记进同步状态的 `undecryptable`（待上传键 → 时间戳和服务器序号），只要还有就一直显示“部分数据无法解密”，重启后也是。去掉的时机：收到这一条能解开、不比它旧的版本；本机的版本推上去被服务器收下（例如「以本机为准覆盖云端」）；本机账本里已有不比它旧、而且传上去了的版本。同步窗口的「立即同步」「重试」会把游标退到其中最小的序号前面重拉一遍再试，重拉完都没见到的条目已经从服务器上没了（比如历史被服务器挤掉），一起去掉；每 30 秒的后台同步不重拉。「以云端为准覆盖本机」读的是整个云端，照它重新记一遍。第一次登录时解不开的，开启时一起写进去。

**推送失败不耽误拉取**：推送被拒（`quota_exceeded`、`bad_request`、5xx 这类“同步失败”）时照样拉取，别的设备的修改照常拿下来，最后再报推送的错、按退避重试；断网、令牌失效时直接报。云端空间已满时再请求一次 `GET /account`，状态写「云端空间已满（已用 x / 上限），请在同步服务的管理后台提高空间上限」，问不到用量就只写「云端空间已满」（2026-11-23，审查第 4 条）。

**读不出来不等于没有**（2026-11-23，审查第 2、3 条）：钥匙串弹框被拒、超时这类读取失败，一律按“同步失败”退避重试，原因写「无法读取本机保险箱钥匙，稍后将自动重试」：

- 启动时读登录令牌出错，不转「需重新登录」，每一轮先重读令牌；这期间打开同步窗口，设备列表等报同样的原因，状态不改。令牌确实没有才转「需重新登录」。
- 读 known_hosts 出错（`KnownHostsStore.lines()` 抛错，不再当成空的），这一轮停下，不会把每条指纹都当成删了。
- 写 known_hosts 用 `SecretStore.setIf`（比较后写入，见“平台接口”）：主窗口和连接管理器窗口各有各的读改写队列，写之前那条被另一个窗口改过就按新内容重做，最多 10 次，后写的不会把先写的盖掉（不然下一轮会把丢掉的行当成删除推给所有设备）。

**过大的记录**：加密后超过 64 KiB 的不推，但留在待上传里：重启后照样知道它没传上去，状态一直显示「部分数据过大，无法上传」；内容没变就不再重复加密，改小或删掉以后下一批照常上传。不算进“还有待上传”的判断，不会每 1.5 秒空转一轮（2026-11-23，审查第 5 条）。

**改密码**：`derive`（新盐）→ `wrapKey` → `POST /password`。本机令牌还能用，其他设备收到 401 变成「需重新登录」。

**重新登录**：`prelogin` → `derive` → `login` → `adoptKey`（同一把钥匙时什么都不做）→ 接着同步。

### 界面用的接口

界面只用 `packages/ui/src/core/sync/index.ts` 导出的东西：状态 `syncStatus`、`startSync`（主窗口启动时调一次）、`serverInfo`、`register` / `login`（带进度回调，返回 `EnableResult`）、`relogin`、`logout`、`changePassword`、`syncNow`、`listDevices`、`removeDevice`、`renameDevice`、`validateEnableForm`、`describeEnableResult`、`syncSupported`，出错抛 `SyncError`（`message` 直接给用户看，照产品文案标准写）。签名以那个文件为准，引擎实现时不改签名。

### 本机存储

- `evershell.sync.v1`（新，经 `core/storage.ts`，只有主窗口写）：

```json
{
  "version": 2,
  "server": "https://sync.example.com",
  "account": "ops",
  "deviceId": "3f9a1c2b7d4e5f60",
  "deviceName": "MacBook Pro",
  "cursor": 1834,
  "clock": { "ms": 1793125352000, "c": 0 },
  "ledger": { "server": { "srv_m2x9k3ab12cd": ["001793125352000-0000-3f9a1c2b7d4e5f60", "1h2k3l4m5n6o"] } },
  "pending": ["server/srv_m2x9k3ab12cd"],
  "marks": { "history-cleared": 0, "recents-cleared": 0 },
  "lastSyncAt": 1793125360000
}
```

  `marks` 是「清空」水位线（见“同步什么”）。可选的 `undecryptable` 是解不开的远端记录，形如 `{ "server/srv_m2x9k3ab12cd": { "hlc": "…", "seq": 1830 } }`（见“解不开的记下来”）；2026-11-24 加的，没升版本：没有这一项当成空的，旧版本读到会忽略、写回时丢掉，等于回到只记在内存里的样子。没开同步时没有这个键。退出登录时删掉它。键名里的 `v1` 是当初起的名字，不跟着格式版本改；格式版本看里面的 `version`。第 1 版（2026-11-23 以前）升第 2 版时多一个 `knownHostsRekey`，原样备份在 `evershell.sync.v1.before-v2`，见“老 id 怎么迁移”。
- 「清空」怎么发现：`clearHistory` / `clearRecents` 没改，引擎看到历史或最近连接从有变成空（而且不是在应用远端记录）时写水位线；挤出去的不会把列表清空，不会误判。
- 默认的 3 条快捷命令：开着同步时如果还没写进本机存储，先写下来，免得每次启动 id 都变、被当成删了又新建。
- 保险箱条目 `sync.session`：登录令牌。退出登录时删掉。
- 保险箱条目 `sync.vault-id`：随机的保险箱编号，`keyCheck` 要用；没有的保险箱在第一次 `keyCheck` 时补上。前端读写不了它，也不同步。
- 时钟：同步状态里另存见过的远端最大时间戳。本机时钟要往回拨（启动时快了一分钟以上、服务器报时间太快）时，最多拨到“现在”和这个最大值中较大的那个，保证本机的新改动总比已经拉到的记录新。
- 格式规则照 [data.md](../handbook/data.md#格式版本和迁移)：读到更高的 `version` 时不同步、不写回，状态显示「同步失败」并提示升级。

## 对其他平台的影响

- **网页端**：M2 不支持。加密代码在 `crates/vault`，能编成 WASM；M3 定网页端怎么放保险箱钥匙（每次输同步密码，或不存）以后，给网页端实现 `SyncPlatform` 就行，引擎、界面、服务器都不用改。CORS 已经放开。
- **Windows**：钥匙串换成凭据管理器（`keyring` 已经支持），其余一样。
- **手机**：界面和引擎直接复用；切后台时停掉定时器，回前台补一轮。

## 怎么测

- `crates/vault`：派生用固定参数（小内存）和固定盐得到固定结果；包裹 / 解包；记录加解密；附加数据任何一项不同都解不开；KDF 参数越界报错（含低于默认值）；指纹 id 用固定钥匙得到固定结果（Node 独立算过），换钥匙就变、和摘要钥匙分开。
- 桌面端 Rust：`adopt_key` 后旧条目都能用新钥匙读出、钥匙串换了新钥匙；写文件失败时什么都不变；摘要不含 `known_hosts` 和 `sync.`；`seal_entry` / `open_entry` 往返。
- 同步服务（vitest，`node:sqlite` 内存库，直接调 Hono 的 `app.request`）：注册、登录、`prelogin` 对不存在的账号返回稳定的假盐；邀请码三种配置；限流的三条规则（登录、邀请码分别测；别的网络不受影响；锁着时凭据对了也不放行、已登录的设备照常同步；成功只清本网络的；过了 15 分钟恢复）和取 IP（`CF-Connecting-IP`、IPv6 按 /64、Node 只在对端是内网时信 `X-Forwarded-For`）；推送的“后写的赢”和 `stale`；拉取分页；令牌吊销（退出、移除设备、改密码）；空间限制；时钟太快被拒；CORS 预检；`history` 只留 1000 条。D1 那一套用 `wrangler dev --local` 手动跑一遍。
- 同步引擎（vitest）：HLC；发现新增、修改、删除；指纹 id 不是不带钥匙的哈希；第 1 版同步状态的迁移（账目挪到新 id、时间戳不变、游标归零、备份）；混用期间老版本上传的老 id 记录被换算收下（增、删都算），升级后别的设备早先的删除不被撤销；读到第 2 版的旧版本不同步；历史挤出去不发墓碑；水位线；第一次合并的去重和改引用；同 id 冲突；两个模拟客户端连同一个内存里的服务器（Hono 的 `app.request` 当 `fetch`）来回改、删、离线后再合并，最后两边一致；服务器回滚旧版本被拒收；401、断网、5xx 的状态；可靠性（`reliability.test.ts`）：拉取解密、首次合并期间本机改的不被盖掉，令牌、known_hosts 读不出来时退避重试而不是重新登录或删指纹，两个窗口同时写 known_hosts，推送失败照样拉取并给出用量，过大的、解不开的重启后仍报（解不开的：重试时重拉、收到新版本或覆盖云端后消失、服务器上没了也消失），`misconfigured` 和设备名称超长的提示。
- 桌面端 Rust 另测 `set_if`：没有这条、内容对不上时不写，对上了才写。
- 界面：`?mock` 深色、浅色各看一遍开启、面板、修改密码、退出、移除设备。
- 端到端：本机起 `services/sync` 的 Node 版，桌面端（同一时刻只能开一个）连上去开同步，第二台设备用测试代码模拟，两边来回改。最后所有者在自己的 Cloudflare 上部署，在 Mac 上开同步试用。
