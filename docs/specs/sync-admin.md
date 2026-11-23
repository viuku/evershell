# 同步服务管理

> 2026-11-23。所有者要“给部署到 Cloudflare 的同步服务做一个管理页面”，选了两样：同步服务的网页后台、EverShell 里查看云端数据；又要求后台能查看和修改邀请码，云端数据窗口加上「以本机为准覆盖云端」。同步本身的方案在 [sync.md](sync.md)，这里只写新增的部分。

## 问题

同步服务部署好以后没有任何管理界面：删账号要手敲 SQL，改邀请码、空间上限要 `wrangler secret put`，备份要敲命令；在 EverShell 里也看不到云端到底存了什么、和本机一不一样，出了问题只能等它自己同步好。

## 界面

设计稿：https://claude.ai/artifact/TpCyRRjK53d97Ux69bxGTy 。文案以设计稿为准（已按产品文案标准写好），下面几处和设计稿不同，以这里为准：

- **云端数据是主窗口里的大弹窗**，不是单独的窗口：同步引擎只在主窗口跑（sync.md「只在主窗口跑」），单独窗口还得来回传消息。用现成的弹窗（`Modal`），标题栏和其他弹窗一样带红绿灯，红点关闭。
- 后台设备表的「首次登录」改成「登录时间」：服务器只记得这台设备最近一次登录的时间（同一台设备再登录会顶掉旧令牌）。
- 后台「备份」的说明去掉“或迁移到自建服务器”，改成「备份文件包含全部账号的数据，可用于恢复本服务。数据保持加密状态，服务器无法读取内容。」原因见下面“备份”。
- 后台「Cloudflare 另外自动保留最近 30 天的恢复点……」这句只在 Cloudflare 上显示，自建时不显示。

### 网页后台（`/admin`）

- **登录页**：「管理密码」一栏 + 「登录」。没设管理密码时，登录按钮照常显示，点了提示「未启用管理后台：请先设置管理密码，方法见部署文档」。
- **顶栏**：「EverShell 同步服务」「管理后台」、本服务的地址（`location.host`）、操作结果（绿字，几秒后消失）、「退出登录」。
- **概况**：6 格：账号数、已登录的设备数、已用空间（全部账号之和）、每个账号的空间上限、注册方式、数据库大小 / 免费额度（自建时只写数据库大小）。
- **注册与空间**：注册方式三选一（需要邀请码 / 开放注册 / 关闭注册），选了以后右边一句说明；选「需要邀请码」时多一行邀请码输入框 +「复制」「生成新邀请码」；每个账号的空间上限（MB）；「保存」（没改动时是灰的）。生成的邀请码是 `XXXX-XXXX-XXXX`，字符取 `ABCDEFGHJKLMNPQRSTUVWXYZ23456789`，用 `crypto.getRandomValues`。
- **账号**：斑马纹表格，列：账号、注册时间、已用空间（`1.2 MB / 50 MB`）、数据条数（含删除记录）、设备、最后在线。单击一行选中，下面显示「「账号」的设备」。没有账号时写「暂无账号」。
- **设备**：列：设备、平台、登录时间、最后在线、「移除」。右上角「删除账号…」。没有设备时写「该账号暂无已登录的设备」。
- **备份**：说明三行 + 「下载备份」（点下去变成「正在生成备份…」并转圈），下载完右下写「已下载 文件名（大小）」。
- **确认框**：删除账号要输入账号名才能点「删除账号」；移除设备照设计稿。

### EverShell 的云端数据

- 同步窗口「同步内容」的 7 格变成按钮，单击打开云端数据并选中那一类；空着的第 8 格放「查看云端数据…」，打开后选中「服务器」。
- 打开就开始读取：转圈 +「正在读取云端数据…」+「已读取 N 条」。读完显示表格；读取失败显示「无法读取云端数据：原因」和「重试」。
- 顶部一行：账号、已用空间、「读取于 时:分:秒」、「只显示与本机不同的」勾选框、「刷新」。
- 左边类别：服务器、文件夹、私钥、密码和私钥内容、快捷命令、历史命令、最近连接、服务器指纹，后面是条数；底下「另有 N 条删除记录」（N 为 0 时不显示）。
- 右边表格各类别的列见下面“显示什么”。“本机”一列：一致（灰）、仅本机 / 本机较新（橙，悬停提示「本机修改尚未上传」）、仅云端 / 云端较新（蓝，悬停提示「云端修改尚未同步到本机」）。勾了「只显示与本机不同的」以后没有行时写「该类别中的数据与本机一致」。
- 底部：「以云端为准覆盖本机…」「以本机为准覆盖云端…」「清空云端数据…」（红字）、状态文字、「关闭」。执行时三个按钮变灰，状态写「正在覆盖本机…」「正在覆盖云端…」「正在清空云端数据…」；完成后写「本机已与云端一致：更新 N 项，新增 N 项，删除 N 项」或「云端已与本机一致：……」。没有差异时点覆盖，弹「本机已与云端一致」「无需覆盖。」「确定」。
- 清空完成后关掉云端数据和同步窗口，弹「云端数据已清空」那一框，左上角状态变成「未开启」。
- 网页端不支持同步（sync.md），同步窗口都打不开，也就没有云端数据。

## 服务端

### 配置

新加一个可选的机密，其他不变：

| 名字 | 必填 | 含义 |
|---|---|---|
| `ADMIN_PASSWORD` | 否 | 管理后台的登录密码，至少 12 个字符。不设：后台关闭（页面能打开，登录时提示未启用）；短于 12 个字符：同样当作未启用，提示「管理密码过短：至少需要 12 个字符」。换了它，已登录的后台全部失效 |

`INVITE_CODE`、`QUOTA_MB` 变成**初始值**：后台第一次保存“注册与空间”之前用它们，保存以后以数据库里的为准，这两个机密可以删掉。

### 存储

新表（`migrations/0002_settings.sql`，`schema.sql` 同步加上）：

```sql
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
```

| key | value |
|---|---|
| `registration` | `invite` / `open` / `closed` |
| `invite_code` | 邀请码的密文：`base64(12 字节 IV ‖ AES-256-GCM 密文和标签)`，钥匙 = HMAC-SHA256(PEPPER, `evershell/sync/v1/invite`)，附加数据 `evershell/sync/v1/invite` |
| `quota_mb` | 十进制整数 |

- 三项一起写（一个事务）。读的时候缺哪项用环境变量补：没有 `registration` 时照原来的规则从 `INVITE_CODE` 推出来。
- 邀请码加密是为了“只拿到数据库或备份，看不到邀请码”。PEPPER 在 Cloudflare 的机密里，不在库里。
- 要用到设置的接口才读：`/v1/info`、`/v1/register`、`POST /v1/records`（空间上限）、`/v1/account`（返回空间上限）、后台。拉取不读，不增加每 30 秒一次的开销。
- 老版本服务读不到这张表也不出错（它不知道有这张表），所以先迁移再部署、或者先部署再迁移都行；只是迁移之前后台保存会失败。

### 管理后台

**路由**（都不带 CORS 头；原来的 CORS 中间件改成只管 `/v1/*`）：

| 路径 | 说明 |
|---|---|
| `GET /admin` | 页面（HTML） |
| `GET /admin/admin.css`、`GET /admin/admin.js` | 页面的样式和脚本 |
| `POST /admin/api/login` | `{ password }` → 204 + 登录 Cookie。错误：`admin_disabled` 403、`bad_password` 401、`too_many_attempts` 429 |
| `POST /admin/api/logout` | 204，清掉 Cookie |
| `GET /admin/api/overview` | 概况、设置、全部账号和设备（见下） |
| `PUT /admin/api/settings` | `{ registration, inviteCode, quotaMb }` → 204 |
| `DELETE /admin/api/accounts/:id` | 删账号：它的记录、会话、登录失败记录、账号本身，一个事务 |
| `DELETE /admin/api/accounts/:id/devices/:deviceId` | 删这台设备的会话 |
| `GET /admin/api/backup` | 备份文件（`text/plain; charset=utf-8`，SQL 文本） |

`/admin/api/*` 除了 `login` 都要登录 Cookie，没有或失效回 401 `unauthorized`（页面回到登录页，提示「登录已失效，请重新登录」）。出错格式和 `/v1` 一样：`{ error, message }`。

`GET /admin/api/overview` 返回：

```json
{
  "runtime": "cloudflare",
  "dbBytes": 2203648,
  "settings": { "registration": "invite", "inviteCode": "K7QM-2XPA-94RD", "quotaMb": 50 },
  "accounts": [
    {
      "id": 1, "name": "ops", "createdAt": 1793125352000, "usedBytes": 1300000, "records": 476, "lastSeenAt": 1793125360000,
      "devices": [{ "id": "3f9a1c2b7d4e5f60", "name": "MacBook Pro", "platform": "macos", "loginAt": 1793125352000, "lastSeenAt": 1793125360000 }]
    }
  ]
}
```

- `runtime`：`cloudflare` 或 `node`，入口文件传进来。`dbBytes`：D1 用查询结果的 `meta.size_after`，node:sqlite 用 `page_count * page_size`；拿不到给 `null`，页面写「—」。
- `lastSeenAt`：账号下各设备最后在线的最大值，没有设备为 `null`（页面写「—」）。
- 页面把平台 `macos` / `windows` / `linux` / `web` 显示成 macOS / Windows / Linux / 网页版，不认识的原样显示。

**设置的校验**：`registration` 三选一；`invite` 时 `inviteCode` 去掉首尾空白后 1～64 个字符、不含控制字符（「请输入邀请码」「邀请码最多 64 个字符」）；其他两种不看 `inviteCode`、库里的邀请码保留（切回来还在）；`quotaMb` 是 1～10240 的整数（「空间上限必须是 1 到 10240 之间的整数」）。

**登录和会话**：

- 管理密码比对用常数时间（两边先 SHA-256 再比，同 `sameSecret`）。
- 失败限流和 `/v1` 的登录是同一套（[sync.md「限流」](sync.md#限流)，2026-11-23 起按网络分开计数），对象记作 `ADMIN`（大写；普通账号一律转小写，撞不上）。
- 登录 Cookie：`__Host-es_admin=<到期毫秒>.<签名>; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200`（12 小时）。签名 = HMAC-SHA256(K, `admin\0<到期毫秒>`) 的十六进制，K = HMAC-SHA256(PEPPER, `evershell/sync/v1/admin\0` + ADMIN_PASSWORD)。不存库，所以没有写入开销；换了管理密码 K 跟着变，旧 Cookie 全部失效。退出只是清掉 Cookie（12 小时内被偷走的 Cookie 仍能用，这是不存库的代价，后台能做的事见“安全”）。
- **防跨站请求**：Cookie 是 `SameSite=Strict`；除了 `GET` 以外的后台接口还要求请求头 `x-evershell-admin: 1`，没有就回 403 `forbidden`。别的网站带不上自定义头（要预检，而后台不回 CORS 头）。
- **页面的安全头**：`Content-Security-Policy: default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'`，`X-Content-Type-Options: nosniff`，`Referrer-Policy: no-referrer`；接口和页面都 `Cache-Control: no-store`。
- **页面脚本不用 `innerHTML` 拼数据**：账号名、设备名是用户填的，一律 `textContent` / `createElement`，防止被注入脚本（守则自动检查：`scripts/check-guards.sh` 里查 `services/sync/src/admin/` 不出现 `innerHTML`）。

**页面文件**：`services/sync/src/admin/page.ts` 导出 HTML、CSS、JS 三段字符串（Workers 和 Node 都能直接 import，不用打包规则、不用读文件）。JS 里不用反引号和 `${`，免得和外面的模板字符串打架；纯原生脚本，不引第三方库。样子照设计稿：系统字体、13px、斑马纹表格、小圆角、跟随系统深浅色（`prefers-color-scheme`）。

### 备份

- 内容：`accounts`、`sessions`、`records`、`settings` 四张表的全部行，写成 `INSERT INTO … VALUES (…);`，开头几行注释写生成时间、服务版本、表结构版本（迁移文件编号）和恢复方法。失败限流的记录（`auth_failures`）不备份。
- `records` 按主键分页读，每页 200 行；一次最多 40 页（D1 免费版每个请求最多 50 次查询），超过回 413 `backup_too_large`「数据过多，无法在网页中生成备份，请使用命令行导出（见部署文档）」。所有者现在几百条，远远够用。
- 文件名由页面按本机时间起：`evershell-sync-20261123-1432.sql`（页面用 `fetch` 拿到内容后自己存）。
- **恢复**（写进同步服务分册）：同一个部署（PEPPER 没变）上，先清空四张表，再 `wrangler d1 execute evershell-sync --remote --file=backup.sql`；自建用 `sqlite3 sync.db < backup.sql`。之后客户端发现序号倒退，会自动从头拉一遍再补传（sync.md）。
- **为什么不能拿来迁移**：账号的登录凭据和邀请码都是和 PEPPER 一起算的，PEPPER 当初是从 `openssl rand` 直接管道进 Cloudflare 的，谁也没见过、也读不出来。换一台服务器时不需要备份：在新服务器上重新注册，每台电脑会把本机的数据传上去（sync-service.md「备份和恢复」最后一条）。

### `/v1` 新接口：清空云端数据

`POST /v1/account/clear`，带令牌，请求 `{ authKey }`：

- 先按登录的规则限流（[sync.md「限流」](sync.md#限流)，失败记在账号名下、和登录一起算），再核对登录凭据，不对回 403 `bad_credentials`「同步密码不正确」并记一次失败。用 403 而不是 401：客户端把 401 当成“令牌失效、需重新登录”。
- 对了：一个事务里删掉这个账号的全部 `records`、全部 `sessions`（包括当前这个），`accounts` 的 `seq`、`used_bytes` 归零。返回 204。
- 序号归零是故意的：其他设备重新登录后发现服务器序号比自己的游标小，会当成“服务器恢复过备份”，把本机账本里的全部重新上传（sync.md「服务器恢复过备份」）。

### 其他

- `/v1/info` 的 `registration`、注册时的邀请码、推送时的空间上限、`/v1/account` 的 `quota` 都改用“生效的设置”。
- 后台没有接口版本号：页面和接口在同一个服务里一起部署，不会出现新页面配旧接口。

## 客户端

### 界面用的接口（`packages/ui/src/core/sync/index.ts` 新增）

```ts
export type CloudCompare = 'same' | 'localOnly' | 'cloudOnly' | 'localNewer' | 'cloudNewer';
export type CloudCategoryKey = 'server' | 'folder' | 'key' | 'secret' | 'snippet' | 'history' | 'recent' | 'known-host';

export interface CloudItem {
  /** 显示的各列，和 CloudCategory.columns 一一对应（不含修改时间、修改设备、本机三列） */
  fields: string[];
  /** 毫秒；从时间戳里取；仅本机的取本机账本的时间戳 */
  modifiedAt: number;
  /** 设备名；本机写本机名称，找不到的写「已移除的设备」 */
  modifiedBy: string;
  /** 历史命令、最近连接为 null（不比较） */
  compare: CloudCompare | null;
}

export interface CloudCategory {
  key: CloudCategoryKey;
  label: string;
  columns: string[];
  /** 云端现有的条数（不含删除记录、回收站里的） */
  count: number;
  /** 云端现有的 + 仅本机的；已排好序 */
  items: CloudItem[];
  /** 这一类只是列出来、内容不显示（密码和私钥内容）时的说明 */
  note?: string;
}

export interface OverwriteCounts { updated: number; added: number; removed: number }

export interface CloudData {
  account: string;
  usedBytes: number;
  quotaBytes: number;
  readAt: number;
  categories: CloudCategory[];
  /** 删除记录的条数 */
  tombstones: number;
  /** 照现在的差异算出来的，给确认框用；真正执行时重新读一遍云端，以执行结果为准 */
  pullPlan: OverwriteCounts;
  pushPlan: OverwriteCounts;
}

/** 读云端全部记录、解密、和本机比；onProgress 报已读取的条数 */
export function loadCloudData(onProgress?: (read: number) => void): Promise<CloudData>;
export function overwriteLocal(): Promise<OverwriteCounts>;
export function overwriteCloud(): Promise<OverwriteCounts>;
/** 核对同步密码后清空云端，本机随之退出同步（和「退出登录」一样） */
export function clearCloud(password: string): Promise<void>;
export function describeOverwrite(direction: 'local' | 'cloud', counts: OverwriteCounts): string;
```

出错抛 `SyncError`，`message` 直接给用户看。

### 读取和比较

- 读：`GET /v1/account`（空间、设备名单）+ `GET /v1/records?since=0` 分页拉完。拉到的不写进本机、不动游标，只在内存里用。
- 普通记录用引擎现成的解密函数解开；**机密不解密**（前端拿不到原文，sync.md），只用 id、时间戳和是否墓碑。
- 服务器指纹的老 id（2026-11-23 以前上传的、不带钥匙的那种，sync.md「老 id 怎么迁移」）先换算成新 id 再比较；云端同一行已有不比它旧的新 id 记录时以新 id 的为准。覆盖本机时，从老 id 换算来的写进本机但不记账，下一轮扫描按新 id 传上去；覆盖云端只写新 id。
- **比较**：每条（集合 + id）看云端那条和本机账本、本机现有内容：
  - 云端有、本机没有 → 仅云端；本机有、云端没有（或云端是墓碑、本机账本比它新）→ 仅本机；
  - 两边都有：云端时间戳 = 账本时间戳且不在待上传里 → 一致；账本更新（待上传）→ 本机较新；云端更新 → 云端较新。
  - 云端是墓碑、本机也没有 → 不显示，计入“删除记录”。
- 回收站里的（`deletedAt` 有值）不显示、不计数，覆盖时照常处理。
- **修改设备**：时间戳最后 16 位是设备 id，对照 `/v1/account` 的设备名单；是本机就写本机名称；对不上写「已移除的设备」。

### 显示什么

| 类别 | 列 | 排序 |
|---|---|---|
| 服务器 | 名称、地址（`用户@主机:端口`）、文件夹（名称，根目录写「—」） | 名称 |
| 文件夹 | 名称、上级文件夹 | 名称 |
| 私钥 | 名称、类型（`ED25519`、`RSA 4096`，认不出为「—」）、指纹 | 名称 |
| 密码和私钥内容 | 条目（`<id>.password` →「「服务器名」的登录密码」，`.privateKey` →「「名称」的私钥内容」，`.passphrase` →「「名称」的私钥密码」，名称先找服务器再找私钥，都找不到用 id）、内容（一律「已加密，不显示」） | 条目 |
| 快捷命令 | 名称、命令、分类 | 分类、名称 |
| 历史命令 | 命令、会话、时间 | 时间倒序 |
| 最近连接 | 服务器（名称，找不到写「已删除的服务器」）、连接时间 | 时间倒序 |
| 服务器指纹 | 主机、密钥类型、指纹（`SHA256:` + 公钥的 SHA-256 base64 去掉补齐） | 主机 |

修改时间、修改设备、本机三列由界面统一加（历史命令、最近连接没有「本机」列，时间就是那一列的时间，不再加修改时间）。“密码和私钥内容”的说明：「密码和私钥内容只在各设备本机解密，此处不显示。」

### 三个操作

都在引擎里做（`SyncEngine` 新方法），做之前等正在进行的那一轮同步结束，做的过程中不开始新的一轮；做完照常同步。**历史命令、最近连接不参与**（它们只增不改，各设备合并即可）；分类清单、清空水位线（`meta`）参与。

- **以云端为准覆盖本机**：重新拉一遍云端全部记录；每个集合（普通数据、known_hosts、机密）把本机改成和云端完全一样：云端有的写进本机（机密用 `openSecret`），本机有、云端没有或是墓碑的从本机删掉；账本记成云端的时间戳和摘要（云端没有这条的，账本里也删掉，不发墓碑）；这些集合的待上传清空；游标设成服务器当前序号。计数：更新 = 两边都有且不一致，新增 = 仅云端，删除 = 仅本机。
- **以本机为准覆盖云端**：先 `scanAll()` 让账本跟上本机，重新拉一遍云端（只要 id、时间戳、是否墓碑）；本机现有的每一条都取新时间戳、标为待上传，云端现有而本机没有的取新时间戳记成墓碑、标为待上传；然后照常推送。全部重新盖时间戳是为了让本机这一版赢过其他设备还没上传的修改（它们推上来会是旧的，被拒收后拉到本机这一版）；其他设备离线时新建的、云端从没见过的记录不受影响，所以确认框写“可能被覆盖”。计数：更新 = 两边都有且不一致，新增 = 仅本机，删除 = 仅云端。
- **清空云端数据**：`prelogin` → `derive` → `POST /v1/account/clear` → 成功后和「退出登录」一样 `deactivate()`。同步密码不对时提示「同步密码不正确」，确认框不关。

`describeOverwrite('local', c)` →「本机已与云端一致：更新 N 项，新增 N 项，删除 N 项」；`'cloud'` →「云端已与本机一致：……」。

### 预览用的假服务器

`packages/ui/src/mock/mock-sync.ts` 加上 `POST /v1/account/clear`；`?mock` 里能把读取、两种覆盖、清空都点一遍（假数据里放几条不一致的，好看出差异）。

## 安全

- 后台被攻破（管理密码泄露、Cookie 被偷）能做的：看账号名、设备名、用量和时间，删账号、移除设备，改注册方式和邀请码（能自己注册新账号，但看不到别人的数据），下载备份（等于拿到数据库）。看不到任何同步内容：服务器本来就没有钥匙。各设备本机的数据不受影响。
- 后台不新增服务器能看到的东西，只是把数据库里已有的显示出来；邀请码在库里是加密的。
- 清空云端数据要同步密码，只拿到令牌（比如偷到一台已登录的电脑上的令牌）清不了。
- 威胁模型（[security.md](../handbook/security.md#防谁)）加一行“被攻破的管理后台”。

## 对其他平台的影响

- 自建（Node / Docker）同样有后台，备份说明里不显示 Cloudflare 那句。
- 网页端 M2 不支持同步，没有云端数据窗口；以后支持时界面照用。
- Windows、手机：都在 `packages/ui` 和同步服务里，没有平台相关的东西。

## 怎么测

- `services/sync/test/admin.test.ts`：登录（未设、过短、错误、限流、成功后 Cookie 的属性）、Cookie 过期和换密码后失效、缺 `x-evershell-admin` 头被拒、概况、改设置后注册和推送按新设置走（含从 `INVITE_CODE` 迁到数据库）、删账号、移除设备、备份内容能导回一个空库并且数据一致、超过页数上限报错、页面的安全头、`/admin` 不带 CORS 头。
- `app.test.ts` 加 `POST /v1/account/clear`：密码错、限流、成功后记录和会话都没了、序号归零、其他设备的令牌失效。
- `packages/ui/src/core/sync/__tests__/`：比较规则的五种状态、显示字段、两种覆盖（用两个模拟客户端 + 假服务器：A 覆盖后 B 同步，结果和 A 一致；历史命令不受影响）、清空后另一台设备变成「需重新登录」、重新登录后数据重新上传。
- `?mock` 里深浅色各看一遍云端数据窗口；后台页面用 `npm run dev`（Node 版）在浏览器里看。
