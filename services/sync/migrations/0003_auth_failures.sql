-- D1 的第三个迁移：失败限流改成按“网络 + 对象”分开计数，说明见 docs/specs/sync.md「限流」。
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
