-- D1 的第四个迁移：网页后台「恢复备份」用的暂存表，说明见 docs/specs/sync-admin.md「恢复备份」。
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
