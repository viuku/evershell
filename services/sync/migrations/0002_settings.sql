-- D1 的第二个迁移：管理后台保存的设置（注册方式、加密后的邀请码、空间上限），
-- 说明见 docs/specs/sync-admin.md「存储」。没跑这个迁移时服务照常工作（用环境变量），只是后台保存会失败。

CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
