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

## 2026-12-23 补充：全部在页面上管理

> 所有者 2026-12-23 要求“所有东西都能在页面上管理”，并从设计稿里选了方案 B（分页）。设计稿：https://claude.ai/artifact/MSK3CMHhJy9WWkH6d1LNk4 ，文案和布局以它为准。同一天所有者定：管理密码最短 8 个字符（原来 12）。上面各节和这里不一致的，以这里为准。

### 问题

后台上线后还有几件事只能敲命令：用备份恢复、解除“失败次数过多”的锁定、改管理密码、给数据库升级表结构；清空某个账号的云端数据只能由账号本人在 EverShell 里做。页面上的内容也越排越长。

做不到页面上的只有一件：更新服务程序本身（Workers 上的程序换不了自己，自建版要重新拉镜像）。

### 界面

- **分页**：顶栏和「概况」不变，下面一排三个页签「账号」「设置」「维护」，各页内容：
  - 账号：账号表、选中账号的设备表；
  - 设置：注册与空间、管理密码；
  - 维护：登录锁定、备份与恢复、服务。
- 页签用 `role="tablist"` / `tab` / `tabpanel`，左右方向键切换；当前页签记在地址的 `#accounts` / `#settings` / `#maint` 里，刷新后留在原处。
- **少写说明**（全局文案标准第 8 条）：照设计稿去掉「单击账号查看其设备」「修改邀请码不影响已注册的账号。」、空间上限后面的“当前用量最多的账号”和注册方式后面的说明；只留「开放注册」时那句橙色的「任何知道服务器地址的人均可注册账号。」（不说会出事）。登录页的小字不动（防止把同步密码填进来）。
- **设备表右上角**：「清空云端数据…」「删除账号…」。
- **登录锁定**：列「对象」「网络」「最近 15 分钟失败次数」「最近一次」。对象是账号名（加粗）、「邀请码」或「管理后台」。锁住的行右边红字「已锁定」和「解除锁定」。没有记录时写「暂无登录失败记录」。最多显示 200 行，按最近一次倒序。
- **备份与恢复**：原来的两句说明 + 「恢复备份…」「下载备份」。Cloudflare 上那句“另外自动保留最近 30 天的恢复点”照旧只在 Cloudflare 上显示。
  - 「恢复备份…」打开选文件的框（`.sql`）。选完先在浏览器里检查（见“恢复备份”），通过后弹确认框：标题「确定要恢复该备份吗？」；正文三行：文件名（等宽）、「生成于 年-月-日 时:分，含 N 个账号、N 条数据。」、「现有的全部账号、设备和同步数据将被该备份替换，该操作无法撤销。」；输入框「请输入「恢复」以确认」；按钮「取消」「恢复备份」（红）。
  - 执行时按钮写「正在恢复… 37%」并转圈，页面其他操作不可用；完成后顶栏绿字「已恢复备份：N 个账号，N 条数据」并重新读取概况。失败时红字「无法恢复备份：原因」，线上数据不变。
- **显示密码**（所有者 2026-12-23 反馈登录框右边浏览器自带的眼睛旁多出一个白框）：登录框和下面三个密码框右边都放一个自己画的眼睛按钮（`aria-label`「显示密码」/「隐藏密码」），用 `::-ms-reveal` 关掉 Edge 自带的那个；登录成功、清空密码框时恢复成隐藏。
- **管理密码**：「当前密码」「新密码」（占位「至少 8 个字符」）「确认新密码」「修改密码」。三栏填全、两次新密码一致、新密码够长时按钮才可用；两次不一致时在确认栏下写「两次输入的新密码不一致」。成功后清空三栏，顶栏绿字「管理密码已修改」。
- **服务**：三行「版本」「运行环境」（Cloudflare Workers / 自建）「数据库结构」。数据库结构写「第 N 版」；落后时后面橙字「可升级到第 M 版」和「升级数据库…」，确认框：「确定要升级数据库吗？」「数据库结构将从第 N 版升级到第 M 版。该操作无法撤销，如需留存，请先下载备份。」「取消」「升级数据库」。完成后绿字「数据库已升级到第 M 版」。查不到版本时写「—」。
- **清空云端数据的确认框**：标题「确定要清空「账号」的云端数据吗？」；正文「该账号在云端的 N 条数据将被删除，账号保留，N 台设备需重新登录。各设备本机的数据保留。该操作无法撤销，如需留存，请先下载备份。」；输入框「请输入账号名「账号」以确认」；按钮「取消」「清空云端数据」（红）。完成后绿字「已清空「账号」的云端数据」。

### 管理密码

- **最短 8 个字符**，`ADMIN_PASSWORD` 和页面上改的都是这个下限；最长 256 个字符，不含控制字符。提示文字相应改成「管理密码过短：至少需要 8 个字符」。
- **存哪**：页面上改过以后，存在 `settings` 表的 `admin_verifier`：`hex(HMAC-SHA256(K, 新密码))`，K = HMAC-SHA256(PEPPER, `evershell/sync/v1/admin-password`)。只拿到数据库猜不了密码（要 PEPPER）；PEPPER 也泄露时和现在一样（`ADMIN_PASSWORD` 本来就以原文放在同一处）。
- **谁生效**：库里有 `admin_verifier` 就只认它，`ADMIN_PASSWORD` 不再起作用；没有时照旧用 `ADMIN_PASSWORD`。两个都没有（或 `ADMIN_PASSWORD` 不足 8 个字符且库里没有）后台关闭。
- **登录 Cookie 的钥匙**跟着变：K₂ = HMAC-SHA256(PEPPER, `evershell/sync/v1/admin\0` + 凭据)，凭据 = 库里的 `admin_verifier`，没有时现算 `hex(HMAC-SHA256(K, ADMIN_PASSWORD))`。改密码后所有旧 Cookie 失效，接口在回应里给当前浏览器发一个新的。升级到这个版本时已登录的后台要重新登录一次。
- **接口** `PUT /admin/api/password`，`{ current, next }` → 204 + 新 Cookie。先按登录的规则限流（对象 `ADMIN`），`current` 不对回 403 `bad_password`「当前密码不正确」并记一次失败（用 403：页面把 401 当成登录失效）；`next` 不合格回 400。没有 `settings` 表回 409 `not_migrated`。
- **忘了密码**：页面帮不上。删掉那一行就退回 `ADMIN_PASSWORD`：Cloudflare `npx wrangler d1 execute evershell-sync --remote --command "DELETE FROM settings WHERE key = 'admin_verifier'"`，自建 `sqlite3 /data/sync.db "DELETE FROM settings WHERE key = 'admin_verifier'"`。
- **备份不带它**：导出 `settings` 时跳过 `admin_verifier`，恢复时也不动库里现有的那一行。不然恢复一份旧备份会把管理密码悄悄换回旧的。
- 后台的每个接口因此要多读一次 `settings`（一次查询）；`/v1` 的接口不受影响。

### 登录锁定

- `GET /admin/api/overview` 多一项 `failures`：最近 15 分钟的失败记录按“对象 + 网络”合并，`[{ scope, network, count, lastAt, locked }]`，最多 200 行。`locked` 由服务器按 `limit.ts` 的三条上限算（这一对 ≥ 10、这个网络合计 ≥ 30、这个对象合计 ≥ 100，任一条到了就是锁住）。
- `POST /admin/api/failures/clear`，`{ scope, network }` → 204：删掉这一对的记录；删完如果还被“网络合计”或“对象合计”锁着，再删掉这个网络、这个对象的全部记录，保证解除以后这一行不再锁着。
- 管理员自己被 `ADMIN` 锁在外面时进不了页面，只能等 15 分钟、换网络，或者照 [sync-service.md](../handbook/sync-service.md#限流) 用命令清。

### 清空某个账号的云端数据

`POST /admin/api/accounts/:id/clear` → 204，直接调现成的 `store.clearAccount`：删掉这个账号的全部记录和会话，序号、已用空间归零，账号保留。和账号本人在 EverShell 里清空的结果一样，只是不要同步密码（管理员本来就能删整个账号）。账号不存在也回 204。

### 恢复备份

只接受本服务网页下载的备份；`wrangler d1 export`、`sqlite3 .backup` 导出的格式不一样，仍用命令行恢复。

**不执行上传的 SQL。** 服务器把备份文件当数据解析，再用绑定参数写库：

- 逐行解析，只认 `buildBackup` 写出来的那几种行：空行；`--` 开头的注释；`INSERT INTO <表> (<列>) VALUES (<值>);`，表只能是 `accounts`、`sessions`、`records`、`settings`，列必须和这张表现在的列完全一样（顺序也一样），值只能是 `NULL`、十进制数、单引号字符串（`''` 转义）、`CAST(X'十六进制' AS TEXT)`；文件末尾那段校正序号的 `UPDATE accounts SET …`（固定的四行）认出来跳过，校正由服务器自己做。
- 其他任何内容回 400 `bad_backup`「第 N 行不是本服务生成的备份内容」。`settings` 里的 `admin_verifier` 行跳过。

**先放进暂存表，最后一次换上。** D1 没有跨请求的事务，免费版每个请求只有 10 ms CPU，所以分块上传；分块写进暂存表，线上数据在最后一步之前一直不变：

| 接口 | 说明 |
|---|---|
| `POST /admin/api/restore/begin` | 清空暂存表，生成一个恢复编号（16 字节随机数的十六进制）记进 `restore_state`，返回 `{ id }` |
| `POST /admin/api/restore/chunk?id=…&first=行号` | 请求体是备份文件里的若干整行（`text/plain`，最多 512 KB、1000 行）。编号和 `restore_state` 里的不一样回 409 `restore_replaced`「恢复已被另一次操作取代，请重新开始」。解析后一个 `batch` 写进暂存表，返回 204。`first` 是这一块第一行在文件里的行号，只用来把出错的行号报准 |
| `POST /admin/api/restore/commit` | `{ id }`。先查暂存表：`sessions`、`records` 里的 `account_id` 都要在暂存的 `accounts` 里，否则回 400 `bad_backup`「备份内容不完整：存在不属于任何账号的数据」。然后**一个 `batch`（一个事务）**：清空四张正式表（`settings` 留下 `admin_verifier`）→ 从暂存表整表插入 → 按记录校正各账号的 `used_bytes` 和 `seq`（和备份文件末尾那句一样）→ 清空暂存表和 `restore_state`。返回 `{ accounts, records }` |
| `POST /admin/api/restore/cancel` | 清空暂存表和 `restore_state`，204 |

- 这四个接口的请求体上限单独放宽到 512 KB，其余后台接口还是 64 KB。
- 暂存的记录超过 50000 条时 `chunk` 回 413 `backup_too_large`「备份过大，无法在网页中恢复，请使用命令行恢复（见部署文档）」。
- 没有暂存表（没升级到第 4 版）时四个接口都回 409 `not_migrated`「请先在「服务」中升级数据库」。
- **页面这边**：`file.text()` 读出来；超过 64 MB 直接提示过大。先在浏览器里看第一行是不是 `-- EverShell 同步服务备份`、从注释里取生成时间、数 `INSERT INTO accounts` 和 `INSERT INTO records` 的行数，给确认框用；不是就提示「该文件不是本服务生成的备份」。确认后 `begin` → 按整行切块（每块不超过 400 KB、800 行）依次 `chunk` → `commit`；任何一步失败就 `cancel` 并显示原因。进度 = 已传的行数 / 总行数。
- **施工时加的几条**（2026-12-23）：
  - 页面要求文件最后一行是校正序号那句，否则提示「备份文件不完整，请重新下载或选择其他备份」：下载到一半的文件前面每一行都合法，不拦就会恢复出一份缺数据的库。
  - `begin` 就失败、或者报 `restore_replaced` 时页面不调 `cancel`：后一种情况暂存表里是另一次恢复的数据。`cancel` 不带编号，会清掉任何一次进行中的恢复。
  - `commit` 时断线，浏览器可能自动重发，第二次会得到 409；这两种情况页面都提示「无法确认恢复结果，请刷新页面后查看概况」，不说失败。
  - 解析比上面写的更严：四张表的列都不允许空值，`NULL`、小数、类型和列不符的值一律按坏行拒绝；主键重复或账号重名回 400 `bad_backup`「备份内容不正确：存在重复的数据」。
  - 256 个字符的上限和控制字符检查只用于页面上改的密码；`ADMIN_PASSWORD` 只查最短 8 个，免得现有部署突然登不进去。
- 恢复以后：备份之后才登录的设备变成「需重新登录」；客户端发现序号倒退会自动从头拉一遍再补传（sync.md「服务器恢复过备份」）。登录失败记录不动。

### 数据库结构版本和升级

- **新迁移 `0004_restore.sql`**（`schema.sql` 同步加上）：四张暂存表 `restore_accounts`、`restore_sessions`、`restore_records`、`restore_settings`（列和正式表一样，不建索引、不设主键以外的约束），和 `restore_state (id TEXT PRIMARY KEY, started_at INTEGER NOT NULL)`。只加表，不动已有数据。`backup.ts` 的 `SCHEMA_VERSION` 改成 `0004`。
- **迁移的内容编进程序**：`src/migrations.ts` 导出 `[{ name: '0001_init.sql', sql }, …]`，内容和 `migrations/` 里的文件逐字一样（测试核对，改了一边忘了另一边会挂）。
- **现在是第几版**：
  - Cloudflare：读 `d1_migrations` 表里的名字（wrangler 记账用的表，`id` 自增、`name` 唯一、`applied_at` 默认当前时间），已执行的最大编号就是当前版本。没有这张表时版本未知，页面写「—」，不提供升级。
  - 自建：每次启动都执行 `schema.sql`，永远是最新版，页面不会出现升级按钮。
- `GET /admin/api/overview` 多一项 `service: { build, schema: { current, latest } }`，`current` 可能是 `null`。`build` 是 `common.ts` 里的 `SERVICE_BUILD`（发布日期，`2026-12-23` 这样），**每次改了同步服务并部署前改它**（写进 sync-service.md 的部署步骤）。
- `POST /admin/api/migrate` → `{ current }`：按顺序执行还没执行的迁移，每个迁移一个 `batch`：它的语句 + `INSERT INTO d1_migrations (name) VALUES (?)`。和 wrangler 记在同一张表里，所以页面上升级过以后再跑 `wrangler d1 migrations apply` 不会重复执行，反过来也一样。自建版调它什么都不做，返回当前版本。
- **以后的规矩**（写进 sync-service.md）：新版程序要能在上一版的表结构上跑起来（用到新表的功能提示先升级），这样“先部署、再在页面上升级”和“先 `migrations apply`、再部署”两种顺序都行。破坏性的迁移（删表、改列）仍然要在规格里单独写清顺序。

### 安全

- 被攻破的后台多了几件能做的事：用一份旧备份或自己拼的备份替换全部数据（拼得出账号和密文，但没有钥匙，伪造不出能解开的同步内容；能让所有人的云端数据回到旧样子或消失，各设备本机数据不受影响，设备会把本机的重新传上去）；清空任一账号的云端数据；改掉管理密码把所有者关在外面（用上面“忘了密码”的命令恢复）；解除锁定。
- 上传的备份是不可信输入：只当数据解析、绑定参数写库、列名和表名都对着白名单，不拼进 SQL。
- 页面脚本照旧不用 `innerHTML`，备份文件名、账号名、网络地址一律 `textContent`。
- 最短密码从 12 降到 8 是所有者的决定；挡猜密码的仍是限流（同一网络 15 分钟 10 次，所有网络合计 100 次）。

### 怎么测

- `scripts/check.sh sync`：新接口的单元测试（Node 的内存库）：改密码（对、错、限流、旧 Cookie 失效、新 Cookie 可用、回退到环境变量、备份不带 `admin_verifier`）；锁定列表和解除（三种锁法）；管理员清空账号；恢复（下载的备份原样恢复后各表逐行相等；分块边界；坏行、错表、错列、孤儿数据都被拒且线上数据不变；编号被取代；`admin_verifier` 保留）；迁移内容和文件一致、`migrate` 在缺第 4 版的库上补齐并记账、重复调用无害。
- `npm run dev:worker` 模拟 D1 再走一遍：升级按钮、恢复、改密码。
- 页面在本机 `npm run dev` 里深色、浅色各看一遍，三个页签逐个点过。
