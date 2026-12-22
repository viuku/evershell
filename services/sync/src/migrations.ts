// D1 的迁移，编进程序里，管理后台「升级数据库」用（docs/specs/sync-admin.md「数据库结构版本和升级」）：
// Workers 上读不到 migrations/ 里的文件。内容和文件逐字一致，测试会核对；加迁移时两边一起加。
//
// 迁移文件的写法有两条限制，因为升级时要拆成一条条语句放进一个 batch（splitStatements）：
// 注释独占一行；语句里的文本不含分号，也不用触发器。

export interface Migration {
  /** 文件名，也是 d1_migrations 表里记的名字（wrangler 用同一张表） */
  name: string;
  sql: string;
}

export const MIGRATIONS: Migration[] = [
  {
    name: '0001_init.sql',
    sql: `-- D1 的第一个迁移：建表。内容和 schema.sql 一致；以后改表结构加新的迁移文件，不改这个。

CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  verifier TEXT NOT NULL,
  salt TEXT NOT NULL,
  kdf TEXT NOT NULL,
  wrapped_key TEXT NOT NULL,
  seq INTEGER NOT NULL DEFAULT 0,
  used_bytes INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS sessions (
  token_hash TEXT PRIMARY KEY,
  account_id INTEGER NOT NULL,
  device_id TEXT NOT NULL,
  device_name TEXT NOT NULL,
  platform TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  last_seen_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS records (
  account_id INTEGER NOT NULL,
  collection TEXT NOT NULL,
  id TEXT NOT NULL,
  hlc TEXT NOT NULL,
  deleted INTEGER NOT NULL,
  data TEXT NOT NULL,
  size INTEGER NOT NULL,
  seq INTEGER NOT NULL,
  PRIMARY KEY (account_id, collection, id)
);

CREATE INDEX IF NOT EXISTS records_seq ON records (account_id, seq);

CREATE TABLE IF NOT EXISTS login_failures (
  account TEXT NOT NULL,
  at INTEGER NOT NULL
);
`,
  },
  {
    name: '0002_settings.sql',
    sql: `-- D1 的第二个迁移：管理后台保存的设置（注册方式、加密后的邀请码、空间上限），
-- 说明见 docs/specs/sync-admin.md「存储」。没跑这个迁移时服务照常工作（用环境变量），只是后台保存会失败。

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
`,
  },
  {
    name: '0003_auth_failures.sql',
    sql: `-- D1 的第三个迁移：失败限流改成按“网络 + 对象”分开计数，说明见 docs/specs/sync.md「限流」。
-- 旧表 login_failures 里只有最近 15 分钟的失败记录，直接删掉，不搬。
-- 执行完要立即部署新代码：两步之间旧代码找不到旧表，登录和注册会报错，已经登录的设备照常同步。

DROP TABLE IF EXISTS login_failures;

CREATE TABLE IF NOT EXISTS auth_failures (
  scope TEXT NOT NULL,
  network TEXT NOT NULL,
  at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS auth_failures_scope ON auth_failures (scope, at);
CREATE INDEX IF NOT EXISTS auth_failures_network ON auth_failures (network, at);
`,
  },
  {
    name: '0004_restore.sql',
    sql: `-- D1 的第四个迁移：网页后台「恢复备份」用的暂存表，说明见 docs/specs/sync-admin.md「恢复备份」。
-- 上传的备份先分块写进这几张表，最后一步才在一个事务里换掉正式表的内容。
-- 只加表，不动已有数据；没执行这个迁移时服务照常工作，只是不能在网页上恢复备份。

CREATE TABLE IF NOT EXISTS restore_accounts (
  id INTEGER PRIMARY KEY,
  name TEXT,
  verifier TEXT,
  salt TEXT,
  kdf TEXT,
  wrapped_key TEXT,
  seq INTEGER,
  used_bytes INTEGER,
  created_at INTEGER
);

CREATE TABLE IF NOT EXISTS restore_sessions (
  token_hash TEXT PRIMARY KEY,
  account_id INTEGER,
  device_id TEXT,
  device_name TEXT,
  platform TEXT,
  created_at INTEGER,
  last_seen_at INTEGER
);

CREATE TABLE IF NOT EXISTS restore_records (
  account_id INTEGER,
  collection TEXT,
  id TEXT,
  hlc TEXT,
  deleted INTEGER,
  data TEXT,
  size INTEGER,
  seq INTEGER,
  PRIMARY KEY (account_id, collection, id)
);

CREATE TABLE IF NOT EXISTS restore_settings (
  key TEXT PRIMARY KEY,
  value TEXT
);

CREATE TABLE IF NOT EXISTS restore_state (
  id TEXT PRIMARY KEY,
  started_at INTEGER NOT NULL
);
`,
  },
];

/** 迁移文件名开头的编号；不是四位数字开头的给 0 */
export const migrationNumber = (name: string): number => Number(/^(\d{4})_/.exec(name)?.[1] ?? 0);

/** 现在这份程序对应的表结构版本 */
export const LATEST_SCHEMA = migrationNumber(MIGRATIONS[MIGRATIONS.length - 1].name);

/** D1 的 prepare 一次只认一条语句，所以去掉注释行以后按分号拆开 */
export function splitStatements(sql: string): string[] {
  return sql
    .split('\n')
    .filter((line) => !line.trimStart().startsWith('--'))
    .join('\n')
    .split(';')
    .map((s) => s.trim())
    .filter(Boolean);
}
