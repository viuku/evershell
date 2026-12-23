# 同步服务

> **管什么**：云同步服务端 `services/sync` 怎么部署（Cloudflare、自建 Docker）、怎么配置、管理后台怎么用、怎么备份恢复、接口版本怎么演进、额度够不够。客户端的合并规则和加密方案在 [docs/specs/sync.md](../specs/sync.md)，管理后台的设计在 [docs/specs/sync-admin.md](../specs/sync-admin.md)。
> **什么时候更新**：改了部署步骤、配置项、表结构、接口版本，或者 Cloudflare 的额度变了。
> **上次复核**：2026-12-09

## 是什么

一套 TypeScript + Hono 代码，两种跑法，接口完全一样：

| 跑法 | 入口 | 数据存哪 | 适合 |
|---|---|---|---|
| Cloudflare Workers | `services/sync/src/worker.ts` | D1（SQLite） | 不想维护服务器；所有者现在用这个 |
| 自建（Node 或 Docker） | `services/sync/src/node.ts` | `node:sqlite`，默认 `/data/sync.db` | 有自己的 VPS，不想受额度限制 |

服务器只存密文和少量元数据（[security.md](security.md#防谁)），所以备份文件丢了不会泄露服务器密码，但要当成敏感数据保管：里面有账号名、设备名和同步时间。

## 配置项

Workers 用 `wrangler secret put <名字>` 设；Node / Docker 用环境变量。

| 名字 | 必填 | 含义 |
|---|---|---|
| `PEPPER` | 是 | 至少 32 字节的随机串（`openssl rand -base64 32`）。没设或太短：Node / Docker 版拒绝启动；Workers 版没法拒绝启动，每个请求都回 500 并写明原因（部署后 `curl …/v1/info` 能看出来）。登录凭据要和它一起算 HMAC 才存进库里。**设了就不能换**：换了所有账号都登不进去 |
| `ADMIN_PASSWORD` | 否 | [管理后台](#管理后台)的登录密码，至少 8 个字符（所有者 2026-12-23 定，原来 12）。不设或不够长：后台关闭（页面能打开，登录时提示未启用）。换了它，已登录的后台全部失效。**在后台页面上改过管理密码以后它不再起作用**，以数据库里的为准（见[管理后台](#管理后台)） |
| `INVITE_CODE` | 否 | 注册方式的**初始值**：不设关闭注册；设成空串开放注册；设成别的，注册时要填这个邀请码。Workers 上 `wrangler secret put` 可能存不进空串，要开放注册就在 `wrangler.jsonc` 里写 `"vars": { "INVITE_CODE": "" }` |
| `QUOTA_MB` | 否 | 每个账号空间上限的**初始值**，默认 50。必须是正整数，填错了和 `PEPPER` 不合格一样算配置错误 |
| `PORT`、`DB_PATH` | 否 | 只有 Node 版用：端口（默认 8790）、数据库文件（默认 `/data/sync.db`） |

`INVITE_CODE`、`QUOTA_MB` 只在管理后台第一次保存“注册与空间”之前起作用；保存以后以数据库里的设置为准，这两个可以删掉。所有者自己用时：注册完自己的账号，在后台把注册方式改成「关闭注册」。

## 部署到 Cloudflare

要所有者的 Cloudflare 账号，`wrangler login` 会打开浏览器让所有者登录授权。**部署前先问所有者**（对外公开的东西）。

**这台电脑上已经登录着别的 Cloudflare 账号、又不能退出时**（所有者 2026-10-28 就是这样：别的项目要用原来的账号），用 wrangler 的登录档案（实验功能），只给 EverShell 这个文件夹换账号：

```sh
npx wrangler auth create evershell --scopes account:read user:read workers:write workers_scripts:write workers_tail:read d1:write
npx wrangler auth activate evershell ~/Developer/Evershell   # 绑在仓库根目录，worktree 和主文件夹都继承
npx wrangler whoami                                           # 在仓库里看到 Active profile: evershell 才对
```

- 登录会过期（2026-10-28 授权的，2026-12-23 再用时 `npx wrangler whoami` 报 `Not logged in`、令牌无法刷新）：重新执行上面第一条 `auth create evershell …` 就行，绑定还在，不用再 `activate`。请所有者在「终端」里执行，它要打开浏览器。
- 授权链接只有 2 分钟有效。让所有者**先**在浏览器里登录要用的那个账号，再执行上面第一条；授权中途去登录或切换账号，Cloudflare 会报 `request_forbidden`（No CSRF value），要重来。
- `--scopes` 只要部署同步服务用到的几项，别用默认的一大串。
- 这台电脑上别的文件夹照常用原来的登录（`default` 档案），`npx wrangler auth list` 能看到谁绑在哪。

然后在 `services/sync` 里：

```sh
npm ci
npx wrangler login                             # 用了上面的登录档案就跳过这一步
npx wrangler d1 create evershell-sync          # 把打印出来的 database_id 填进 wrangler.jsonc
npx wrangler d1 migrations apply evershell-sync --remote   # 按顺序执行 migrations/ 里还没跑过的迁移
openssl rand -base64 32 | npx wrangler secret put PEPPER
npx wrangler secret put INVITE_CODE            # 输入邀请码（初始值，以后在后台改）
npx wrangler secret put ADMIN_PASSWORD         # 输入管理后台的密码，至少 8 个字符
npm run deploy                                 # 打印出 https://evershell-sync.<子域>.workers.dev
```

- 仓库里 `wrangler.jsonc` 的 `database_id` 已经是所有者账号上那个库（2026-10-28 建的），所有者重新部署时跳过 `d1 create`；别人自己部署一份时换成自己 `d1 create` 打印出来的 id。
- 命令行里没法交互，`wrangler secret put` 的值从管道或文件读：`npx wrangler secret put INVITE_CODE < 文件`。PEPPER 直接从 `openssl rand` 管道进去，谁都不用看到它。
- **管理密码请所有者自己在「终端」里输入**（`npx wrangler secret put ADMIN_PASSWORD` 会提示输入），AI 不经手；忘了就再执行一遍换一个新的。
- 部署完用一个临时账号把注册、推送、拉取、退出走一遍，再到管理后台把临时账号删掉（见下面“删除账号”）。

**升级到按网络限流的版本**（2026-11-23，迁移 `0003`）：在 `services/sync` 里执行 `npx wrangler d1 migrations apply evershell-sync --remote`，**紧接着** `npm run deploy`。这次必须先迁移再部署，中间别停：迁移把旧表 `login_failures` 换成 `auth_failures`，迁移完到部署完的几秒里，旧代码找不到旧表，登录和注册会报错（已经登录的设备照常同步）。还没装管理后台的部署，同一条命令会把 `0002`、`0003` 一起执行。部署完按下面“限流”一节实测一次 IP。

**已经部署过、升级到带管理后台的版本**（2026-11 以前部署的）：在 `services/sync` 里执行 `npx wrangler d1 migrations apply evershell-sync --remote`（建 `settings` 表）、`npx wrangler secret put ADMIN_PASSWORD`，再 `npm run deploy`。迁移和部署谁先谁后都行：没迁移时服务照常按环境变量工作，只是后台保存“注册与空间”会提示先迁移。

每个账号的空间上限、注册方式、邀请码都在管理后台改。`wrangler.jsonc` 里关掉了 Cloudflare 的调用日志：它会记下请求头，可能带上登录令牌；代码自己的日志不记令牌、凭据和记录内容。

部署完用 `curl https://…/v1/info` 看一眼，再在 EverShell 里用这个地址注册。改了代码：先把 `services/sync/src/common.ts` 的 `SERVICE_BUILD` 改成当天日期（后台「服务」里显示的版本），再 `npm run deploy`。

**改表结构**（2026-12-23 起）：加一个新的迁移文件（`migrations/000N_….sql`），同时把它的内容照样加进 `services/sync/src/migrations.ts`（测试会核对两边一致）、`schema.sql` 和 `backup.ts` 的 `SCHEMA_VERSION`。升级线上的库有两条路，记在同一张 `d1_migrations` 表里，不会重复执行：

- 命令行：`npx wrangler d1 migrations apply evershell-sync --remote`；
- 页面：部署后在管理后台「维护 › 服务」里单击「升级数据库…」（不会用命令行的人自己部署时走这条）。

**迁移文件的写法有限制**：页面升级时按分号把文件拆成一条条语句执行，所以注释要独占一行，语句里的文本不能含分号，不能用触发器（`src/migrations.ts` 开头也写着）。

所以新版程序要能在上一版的表结构上跑起来（用到新表的功能提示先升级），两种顺序都行。破坏性的迁移（删表、改列）做不到这一点时，在规格里单独写清顺序，像上面 `0003` 那样。

## 自建（Docker）

```sh
docker build -t evershell-sync services/sync
docker run -d --name evershell-sync -p 127.0.0.1:8790:8790 -v evershell-sync:/data \
  -e PEPPER=<随机串> -e INVITE_CODE=<邀请码> -e ADMIN_PASSWORD=<管理密码> evershell-sync
```

客户端要求 https（本机 `127.0.0.1` / `localhost` 除外），所以前面要放一个反向代理加证书，比如 Caddy 一行 `sync.example.com { reverse_proxy 127.0.0.1:8790 }`。代理要把 `Authorization` 头、CORS 头、`Cookie` / `Set-Cookie` 和 `x-evershell-admin` 头原样传过去。管理后台同样要 https：登录 Cookie 带 `Secure`，用 http 打开（本机除外）会登录后马上提示“无法保持登录状态”。表结构由服务每次启动时自己补齐，自建不用手动迁移。

端口只绑在 `127.0.0.1` 上，只让本机的反向代理访问：服务看到对端是本机或内网地址时，会改用代理加的 `X-Forwarded-For` 来分网络限流（见下面“限流”）；端口直接暴露到公网，限流照样按真实地址算，但同一内网里能直连的机器可以伪造这个头。

## 本机开发和测试

- 单元测试：`scripts/check.sh sync`（内存数据库，不联网）。
- 本机跑 Node 版：`cd services/sync && npm run dev`，地址 `http://127.0.0.1:8790`，桌面端能直接连；管理后台在 `http://127.0.0.1:8790/admin`。本机用的 PEPPER、开放注册、管理密码、数据库位置（`.data/sync.db`，不提交）都在 `services/sync/dev.env` 里，同名的环境变量优先（比如 `INVITE_CODE=abc npm run dev` 试邀请码；端口被占用就 `PORT=8795 npm run dev`）。注意后台保存过“注册与空间”以后，`INVITE_CODE` 就不再起作用了。
- 本机跑 Workers 版（模拟 D1）：`npm run dev:worker`，地址 `http://127.0.0.1:8791`，先在模拟的 D1 上建表，再读同一份 `dev.env`。请求不带 `CF-Connecting-IP` 头时记成 `127.0.0.1`，带了就原样用，可以拿它模拟不同的网络（[pitfalls.md](pitfalls.md#wrangler-dev-原样透传客户端带的-cf-connecting-ip2026-11-23)）。

## 管理后台

同步服务自带一个网页后台：浏览器打开 `https://<同步服务地址>/admin`（Cloudflare 上就是 `https://evershell-sync.<子域>.workers.dev/admin`），输入 `ADMIN_PASSWORD` 登录。能做的：

- 看概况：账号数、已登录的设备数、已用空间、数据库大小（Cloudflare 上和免费额度对比）；
- 「账号」页：看每个账号的设备，移除设备，清空某个账号的云端数据（账号保留），删除账号；
- 「设置」页：改注册方式（需要邀请码 / 开放注册 / 关闭注册）、邀请码、每个账号的空间上限；改管理密码；
- 「维护」页：看最近 15 分钟的登录失败记录、解除锁定；下载备份、用备份恢复（见下面“备份和恢复”）；看版本、给数据库升级表结构。

做不到页面上的只有更新服务程序本身（重新部署）。后三样是 2026-12-23 加的，设计见 [sync-admin.md](../specs/sync-admin.md#2026-12-23-补充全部在页面上管理)。

看不到任何同步内容：服务器本来就没有钥匙。邀请码在库里是加密的（钥匙由 PEPPER 派生），只拿到数据库或备份文件看不到它。

- 没设 `ADMIN_PASSWORD`、或不足 8 个字符时后台关闭，登录时会提示（页面上改过密码的除外）。
- **在页面上改管理密码**以后，密码（和 PEPPER 一起算过的，不是原文）存在数据库的 `settings` 表里，`ADMIN_PASSWORD` 不再起作用；备份不带它，恢复备份也不改它。**忘了密码**时删掉那一行就退回 `ADMIN_PASSWORD`：Cloudflare 用 `npx wrangler d1 execute evershell-sync --remote --command "DELETE FROM settings WHERE key = 'admin_verifier'"`，自建用 `sqlite3 /data/sync.db "DELETE FROM settings WHERE key = 'admin_verifier'"`。
- 登录 12 小时有效，不存库。换了 `ADMIN_PASSWORD`，所有已登录的后台立刻失效；单击「退出登录」只清掉本机浏览器里的登录状态。
- 密码输错次数过多会暂时不能登录，规则和同步登录一样（见下面“限流”），记在 `auth_failures` 表里，对象写 `ADMIN`。
- 后台能做的事和被攻破时的后果见 [docs/specs/sync-admin.md](../specs/sync-admin.md#安全)。

## 限流

登录、注册的邀请码、清空云端数据、管理后台登录，输错的次数按“网络 + 对象”分开记：同一网络对同一账号（或邀请码、后台）15 分钟 10 次、同一网络合计 30 次、同一对象所有网络合计 100 次，到了就回 429，提示「登录失败次数过多，请 15 分钟后重试」（注册时的邀请码是「尝试次数过多，请 15 分钟后重试」）。已经登录的设备不受影响。规则和理由见 [sync.md「限流」](../specs/sync.md#限流)。

- **被锁住了**：别人的账号、邀请码被锁，在管理后台「维护 › 登录锁定」里单击「解除锁定」。管理后台自己被锁（进不去页面）：等 15 分钟，或者换个网络（手机热点）。急用时手动清掉那个对象的记录（账号名、`INVITE` 或 `ADMIN`）：Cloudflare 用 `npx wrangler d1 execute evershell-sync --remote --command "DELETE FROM auth_failures WHERE scope = 'ADMIN'"`，自建用 `sqlite3 /data/sync.db "DELETE FROM auth_failures WHERE scope = 'ADMIN'"`。
- **第一次部署后实测一次 IP**：Cloudflare 的文档没有明说客户端自己带的 `CF-Connecting-IP` 会不会被覆盖。用一个不存在的账号、带一个假的头输错一次：

  ```sh
  curl -s https://evershell-sync.<子域>.workers.dev/v1/login -H 'content-type: application/json' -H 'cf-connecting-ip: 192.0.2.1' \
    -d '{"account":"ip-check","authKey":"AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=","device":{"id":"0000000000000000","name":"ip-check","platform":"curl"}}'
  npx wrangler d1 execute evershell-sync --remote --command "SELECT network FROM auth_failures WHERE scope = 'ip-check'"
  npx wrangler d1 execute evershell-sync --remote --command "DELETE FROM auth_failures WHERE scope = 'ip-check'"
  ```

  查出来是自己真实的公网地址就对了；是 `192.0.2.1` 说明能伪造，按网络算的两条挡不住，要告诉所有者再定办法。

  2026-12-23 在所有者的部署上测过：带着自己填的 `CF-Connecting-IP` 头的请求，Cloudflare 直接回 403（页面写 `error code: 1000`），到不了同步服务，库里也没有记录；不带这个头时记下的是真实的出口地址。也就是伪造不了。

## 备份和恢复

- **网页下载**：管理后台「维护 › 备份与恢复」里单击「下载备份」，得到 `evershell-sync-年月日-时分.sql`。内容是 `accounts`、`sessions`、`records`、`settings` 四张表全部行的 `INSERT` 语句，开头几行注释写着生成时间、表结构版本和恢复方法；登录失败记录不备份。同步数据保持加密状态，但文件里有账号名、设备名和同步时间，要当成敏感数据保管。
- **网页备份有上限**：同步记录最多 8000 条（D1 免费版每个请求最多 50 次查询，每次读 200 条、最多 40 次）、记录数据最多 16 MB（整个备份要在 Workers 128 MB 的内存里拼出来）。超过时提示“数据过多”，改用命令行导出：
  - Cloudflare：`npx wrangler d1 export evershell-sync --remote --no-schema --table accounts --table sessions --table records --table settings --output=backup.sql`，得到的也是只有 `INSERT` 的文件，恢复方法一样；
  - 自建：`sqlite3 /data/sync.db ".backup backup.db"`，或者停服务后直接拷文件。
- **Cloudflare 自带恢复点**：D1 自带 30 天内任意时间点恢复（`npx wrangler d1 time-travel restore evershell-sync --timestamp=<时间>`），不用备份文件。
- **在网页上恢复**（2026-12-23 起）：管理后台「维护 › 备份与恢复」里单击「恢复备份…」，选网页下载的那种备份文件，输入「恢复」确认。服务器把文件当数据解析（不执行里面的 SQL），先写进暂存表，最后一步在一个事务里换上，中途失败线上数据不变。只接受网页下载的备份，最多 5 万条记录（2026-12-23 只在本机和模拟的 D1 上试过 3000 条；真实的免费版上每块的 CPU 用时、几万条时会不会碰到每天的写入额度，都还没验证，恢复时每条记录要写两遍）；命令行导出的文件、更大的备份照下面的办法恢复。管理密码不会被恢复成旧的。
- **用命令行恢复**（只能恢复到同一个部署，PEPPER 没换过）：先清空这四张表，再导入。
  - Cloudflare：

    ```sh
    npx wrangler d1 execute evershell-sync --remote --command "DELETE FROM records; DELETE FROM sessions; DELETE FROM accounts; DELETE FROM settings WHERE key <> 'admin_verifier';"
    npx wrangler d1 execute evershell-sync --remote --file=evershell-sync-20261123-1432.sql
    ```

  - 自建：先停服务（`docker stop evershell-sync`），在数据卷上执行 `sqlite3 sync.db "DELETE FROM records; DELETE FROM sessions; DELETE FROM accounts; DELETE FROM settings WHERE key <> 'admin_verifier';"`，再 `sqlite3 sync.db < evershell-sync-20261123-1432.sql`，然后启动服务。
  - 清空 `settings` 时留下 `admin_verifier`（页面上改过的管理密码），不然管理密码会退回 `ADMIN_PASSWORD`。
  - 这些操作会覆盖线上数据，**执行前先问所有者**。
- **恢复以后**：服务器的序号会倒退，客户端发现后会自动从头拉一遍，再把本机比备份新的改动传上去，不用手动处理（[sync.md](../specs/sync.md#同步引擎packagesuisrccoresync)）。备份文件末尾有一句按记录校正各账号序号和已用空间的语句，生成备份期间正好有设备在推送也能恢复得一致。
- **备份不能拿来迁移到别的服务器**：账号的登录凭据和邀请码都是和 PEPPER 一起算的，而 PEPPER 当初是从 `openssl rand` 直接管道进 Cloudflare 的，谁都没见过、也读不出来，换了 PEPPER 备份里的账号就登不进去。换服务器也用不着备份：见下一条。
- 就算同步服务整个没了，每台设备本机都有完整数据，换一个服务器重新注册就能接着用，每台电脑会把本机的数据传上去。这就是“不跑路”。

## 接口版本

- 路径带版本 `/v1`。只加字段、加接口算兼容，客户端忽略不认识的字段。
- 不兼容的改动开 `/v2`，`/v1` 保留到所有客户端都升级（所有者自用时一个版本周期就够；开放给别人用以后至少保留半年）。
- `GET /v1/info` 返回服务名、服务版本（`services/sync/src/common.ts` 的 `SERVICE_VERSION`，2026-12-09 是 1）和注册方式，不用登录。客户端在同步窗口里填完服务器地址时调它（`packages/ui/src/core/sync/client.ts` 的 `info()`）：服务名不对或版本不是 1 就当作问不到，照常显示邀请码一栏；问到了按注册方式决定显不显示。也就是说服务版本号一改，现有的客户端就问不到注册方式。以后可以据此提示“请升级 EverShell”或“请升级同步服务”。
- 管理后台（`/admin`、`/admin/api/*`）没有版本号：页面和接口在同一个服务里一起部署，不会出现新页面配旧接口。它不回 CORS 头，只给同源的后台页面用。
- 记录内容的格式（加密前的 JSON）由客户端决定，服务器不看；改它按 [data.md](data.md#格式版本和迁移) 的规则来，老客户端读到不认识的字段要原样保留。

## 额度

Cloudflare 免费版（2026-10-28 的数字，部署前去 [Workers 限制](https://developers.cloudflare.com/workers/platform/limits/)、[D1 价格](https://developers.cloudflare.com/d1/platform/pricing/)、[D1 限制](https://developers.cloudflare.com/d1/platform/limits/) 再查一遍）：Workers 每天大约 10 万次请求（UTC 0 点，即北京时间 8 点清零）、每个请求 10 ms CPU；D1 单个数据库最大 500 MB、整个账号合计 5 GB（2026-11-23 核对），每天读 500 万行、写 10 万行；每个请求最多 50 次查询，单次查询结果最多 50 MB，单条 SQL 最长 100 KB（网页备份每行一条 `INSERT`，单行最多 64 KB 数据，不会超）。

EverShell 的用量：每台设备每 30 秒拉一次，一天约 2880 次请求；本机有改动时多推几次。没变化时一轮读 6 行左右（认令牌 2 行、拉取 3 行、取序号 1 行），一台设备一天不到 2 万行；从头拉全部记录，每条约读 5 行（462 条读 2311 行）。这几个数是 2026-12-23 在线上库量的。写入只有改动和每 5 分钟一次的“最后在线”。所有者自己三五台设备，一天一万多次请求，离额度很远。

**量一条查询实际读了多少行**：`npx wrangler d1 execute evershell-sync --remote --json --command "…"`，结果里的 `meta.rows_read` 就是；它跑在线上的库上，只用来跑只读的查询。哪条查询读得最多：`npx wrangler d1 insights evershell-sync --timePeriod 1d --sort-type sum --sort-by reads`，这个统计有延迟（2026-12-23 时十分钟前跑的查询还没记入），次数只能当参考。读取量突然变大先查这两处，例子见 [pitfalls.md](pitfalls.md#d1-的读取额度按扫过的行算连接顺序选反一条查询就用掉大半2026-12-23)。

超额时当天剩下的请求都报错，客户端显示「离线」，本机数据不受影响，北京时间 8 点后自动恢复。开放给别人用以后再算账，那时考虑换成 Durable Objects 的 WebSocket 通知（[data.md](data.md#同步多久一次)），或者用付费版。

别用 KV 存同步记录：免费版每天只能写 1000 次。

## 删除账号

在管理后台的账号表里单击那个账号，再单击「删除账号…」，输入账号名确认。服务器在一个事务里删掉它的同步记录、已登录的设备、登录失败记录和账号本身；各设备本机的数据不受影响，那些设备会变成「需重新登录」。删除无法撤销，要留底先下载备份。

只想清掉某个账号的云端数据、保留账号时，在 EverShell 的「云端数据」里用「清空云端数据…」（要同步密码，接口是 `POST /v1/account/clear`，见 [sync-admin.md](../specs/sync-admin.md#v1-新接口清空云端数据)）。
