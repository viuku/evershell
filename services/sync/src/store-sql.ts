// D1 和 node:sqlite 共用的 SQL 实现。两边都是 SQLite，SQL 写一份，
// 各自只提供“执行一条”“在一个事务里执行一批”两个动作（store-d1.ts、store-sqlite.ts），
// 这样 vitest 用 node:sqlite 测到的就是 D1 上跑的同一套 SQL。

import { LATEST_SCHEMA, migrationNumber, MIGRATIONS, splitStatements } from './migrations.ts';
import type {
  AdminAccount,
  AdminDevice,
  DeviceRow,
  DumpRow,
  DumpTable,
  FailureRow,
  PulledRecord,
  PushRecord,
  PushResult,
  Store,
} from './store.ts';

export type SqlValue = string | number | null;
export type Row = Record<string, SqlValue>;
export interface Stmt {
  sql: string;
  params: SqlValue[];
}

export interface SqlDriver {
  all(stmt: Stmt): Promise<Row[]>;
  /** 在一个事务里依次执行，任何一条出错整批回滚；返回每条语句的结果行 */
  batch(stmts: Stmt[]): Promise<Row[][]>;
  /** 数据库文件的字节数：D1 用查询结果的 meta.size_after，node:sqlite 用 page_count * page_size；拿不到给 null */
  dbBytes(): Promise<number | null>;
  /** 表结构靠迁移升级、记在 d1_migrations 表里（D1）；自建版每次启动执行 schema.sql，不用记 */
  tracksMigrations: boolean;
}

/** 服务器替 history 集合只留最新的这么多条（按时间戳） */
export const HISTORY_KEEP = 1000;

// D1 每个绑定参数最大 2 MB，推送的记录按这个大小分块写入，留足余量
const CHUNK_CHARS = 1_000_000;

const q = (sql: string, ...params: SqlValue[]): Stmt => ({ sql, params });
const num = (v: SqlValue | undefined): number => Number(v ?? 0);

/** 还没跑 0002 迁移的库没有 settings 表（D1 报 “no such table: settings”，node:sqlite 一样） */
const noSettingsTable = (e: unknown) => e instanceof Error && /no such table:? *settings/i.test(e.message);
/** 还没跑 0004 迁移的库没有恢复用的暂存表 */
const noRestoreTable = (e: unknown) => e instanceof Error && /no such table:? *restore_/i.test(e.message);
/** 不是用 wrangler 的迁移建的 D1 库没有这张表 */
const noMigrationsTable = (e: unknown) => e instanceof Error && /no such table:? *d1_migrations/i.test(e.message);
const isDuplicate = (e: unknown) => e instanceof Error && /UNIQUE constraint failed/i.test(e.message);

/** 管理后台改过的管理密码在 settings 里的键：不进备份，恢复备份时也不动（settings.ts） */
export const ADMIN_VERIFIER_KEY = 'admin_verifier';

/**
 * 备份的表和列，顺序和表结构一致（测试会核对）。备份文件里的 INSERT 照这个顺序写，
 * 恢复时只认这些表名列名，SQL 里也只拼这里的常量
 */
export const DUMP_COLUMNS: Record<DumpTable, Record<string, 'int' | 'text'>> = {
  accounts: {
    id: 'int',
    name: 'text',
    verifier: 'text',
    salt: 'text',
    kdf: 'text',
    wrapped_key: 'text',
    seq: 'int',
    used_bytes: 'int',
    created_at: 'int',
  },
  sessions: {
    token_hash: 'text',
    account_id: 'int',
    device_id: 'text',
    device_name: 'text',
    platform: 'text',
    created_at: 'int',
    last_seen_at: 'int',
  },
  records: {
    account_id: 'int',
    collection: 'text',
    id: 'text',
    hlc: 'text',
    deleted: 'int',
    data: 'text',
    size: 'int',
    seq: 'int',
  },
  settings: { key: 'text', value: 'text' },
};
export const DUMP_TABLES = Object.keys(DUMP_COLUMNS) as DumpTable[];
export const columnList = (table: DumpTable) => Object.keys(DUMP_COLUMNS[table]).join(', ');

/** 按记录校正每个账号的序号和已用空间。备份文件末尾也写这一句，逐行认 */
export const RECOUNT_LINES = [
  'UPDATE accounts SET',
  '  used_bytes = (SELECT COALESCE(SUM(size), 0) FROM records WHERE records.account_id = accounts.id),',
  '  seq = MAX(seq, (SELECT COALESCE(MAX(seq), 0) FROM records WHERE records.account_id = accounts.id))',
];

// 推送的每条记录在 JSON 里的字段：c 集合、i id、h 时间戳、s 大小（以及写入时的 d 墓碑、x 数据）。
// 用一个 JSON 参数配 json_each 一次处理一整批，不受 D1 每条语句 100 个参数的限制。
const MATCH = `records AS r ON r.account_id = ?1
  AND r.collection = json_extract(j.value, '$.c') AND r.id = json_extract(j.value, '$.i')`;

// 这批推送里会写进去的记录（新出现的，或时间戳比库里新的）带来的空间变化
const DELTA = `(SELECT COALESCE(SUM(json_extract(j.value, '$.s') - COALESCE(r.size, 0)), 0)
  FROM json_each(?2) AS j LEFT JOIN ${MATCH}
  WHERE r.hlc IS NULL OR json_extract(j.value, '$.h') > r.hlc)`;

// 每条记录的 seq = 本批起点 + 它在整批里的位置；?2 是“整批条数 - 1 - 本块起始位置”。
// INSERT ... SELECT 带 ON CONFLICT 时 SQLite 要求 SELECT 有 WHERE，所以写了 WHERE true。
const UPSERT = `INSERT INTO records (account_id, collection, id, hlc, deleted, data, size, seq)
  SELECT ?1, json_extract(j.value, '$.c'), json_extract(j.value, '$.i'), json_extract(j.value, '$.h'),
    json_extract(j.value, '$.d'), json_extract(j.value, '$.x'), json_extract(j.value, '$.s'),
    (SELECT seq FROM accounts WHERE id = ?1) - ?2 + j.key
  FROM json_each(?3) AS j WHERE true
  ON CONFLICT (account_id, collection, id) DO UPDATE SET
    hlc = excluded.hlc, deleted = excluded.deleted, data = excluded.data, size = excluded.size, seq = excluded.seq
  WHERE excluded.hlc > records.hlc`;

const HISTORY_OLD = `FROM records WHERE account_id = ?1 AND collection = 'history' AND id NOT IN (
  SELECT id FROM records WHERE account_id = ?1 AND collection = 'history' ORDER BY hlc DESC, id DESC LIMIT ?2)`;

// 先按条数取一页，再按累计大小截断；只对 (seq, size) 开窗口，不把整页的数据都缓存一遍。
// 前两行总是带上：第一行保证一条很大的记录也能取到，第二行用来判断后面还有没有。
// 必须写 CROSS JOIN：SQLite 用它固定连接顺序（先 cut 后 records）。写成普通 JOIN 时 SQLite 选的顺序
// 是反过来的，先按序号遍历账号的全部记录、每条再把 cut 对一遍，读的行数是「记录数 × 这一页的条数」，
// 没有新内容时也要读「记录数 × 3」行，一台设备每 30 秒拉一次就能用掉 D1 免费版每天读取额度的大半
// （2026-12-23 线上实测，测试里核对查询计划）。代价是结果要另排一次序，排的是截断以后的这一页，在数据库里做。
export const PULL = `WITH page AS (
    SELECT seq, size FROM records WHERE account_id = ?1 AND seq > ?2 ORDER BY seq LIMIT ?3),
  cut AS (
    SELECT seq, size, SUM(size) OVER (ORDER BY seq ROWS UNBOUNDED PRECEDING) AS total,
      ROW_NUMBER() OVER (ORDER BY seq) AS rn FROM page)
  SELECT r.collection, r.id, r.hlc, r.deleted, r.data, r.seq, cut.total
  FROM cut CROSS JOIN records AS r ON r.account_id = ?1 AND r.seq = cut.seq
  WHERE cut.rn <= 2 OR cut.total - cut.size < ?4
  ORDER BY r.seq`;

export function sqlStore(db: SqlDriver): Store {
  return {
    async findAccount(name) {
      const [row] = await db.all(
        q('SELECT id, name, verifier, salt, kdf, wrapped_key FROM accounts WHERE name = ?1', name),
      );
      if (!row) return null;
      return {
        id: num(row.id),
        name: String(row.name),
        verifier: String(row.verifier),
        salt: String(row.salt),
        kdf: String(row.kdf),
        wrappedKey: String(row.wrapped_key),
      };
    },

    async createAccount(a) {
      const [row] = await db.all(
        q(
          `INSERT INTO accounts (name, verifier, salt, kdf, wrapped_key, created_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6) ON CONFLICT (name) DO NOTHING RETURNING id`,
          a.name,
          a.verifier,
          a.salt,
          a.kdf,
          a.wrappedKey,
          a.createdAt,
        ),
      );
      return row ? num(row.id) : null;
    },

    async createSession(accountId, tokenHash, device, now, succeeded) {
      await db.batch([
        q('DELETE FROM sessions WHERE account_id = ?1 AND device_id = ?2', accountId, device.id),
        q(
          `INSERT INTO sessions (token_hash, account_id, device_id, device_name, platform, created_at, last_seen_at)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?6)`,
          tokenHash,
          accountId,
          device.id,
          device.name,
          device.platform,
          now,
        ),
        q('DELETE FROM auth_failures WHERE scope = ?1 AND network = ?2', succeeded.scope, succeeded.network),
      ]);
    },

    async findSession(tokenHash) {
      const [row] = await db.all(
        q(
          `SELECT s.account_id, a.name, s.device_id, s.last_seen_at
           FROM sessions AS s JOIN accounts AS a ON a.id = s.account_id WHERE s.token_hash = ?1`,
          tokenHash,
        ),
      );
      if (!row) return null;
      return {
        tokenHash,
        accountId: num(row.account_id),
        account: String(row.name),
        deviceId: String(row.device_id),
        lastSeenAt: num(row.last_seen_at),
      };
    },

    async touchSession(tokenHash, now) {
      await db.all(q('UPDATE sessions SET last_seen_at = ?2 WHERE token_hash = ?1', tokenHash, now));
    },

    async deleteSession(tokenHash) {
      await db.all(q('DELETE FROM sessions WHERE token_hash = ?1', tokenHash));
    },

    async deleteDeviceSessions(accountId, deviceId) {
      await db.all(q('DELETE FROM sessions WHERE account_id = ?1 AND device_id = ?2', accountId, deviceId));
    },

    async renameDevice(accountId, deviceId, name) {
      await db.all(
        q('UPDATE sessions SET device_name = ?3 WHERE account_id = ?1 AND device_id = ?2', accountId, deviceId, name),
      );
    },

    async listDevices(accountId) {
      // 正常一台设备只有一个令牌；万一有多个，取最近在线的那个的名称
      const rows = await db.all(
        q(
          `SELECT device_id, device_name, platform, MAX(last_seen_at) AS last_seen_at
           FROM sessions WHERE account_id = ?1 GROUP BY device_id ORDER BY last_seen_at DESC`,
          accountId,
        ),
      );
      return rows.map(
        (r): DeviceRow => ({
          id: String(r.device_id),
          name: String(r.device_name),
          platform: String(r.platform),
          lastSeenAt: num(r.last_seen_at),
        }),
      );
    },

    async countFailures(scope, network, since) {
      // 一条查询数出三个次数；OR 的两边各走 (scope, at)、(network, at) 索引
      const [row] = await db.all(
        q(
          `SELECT COALESCE(SUM(scope = ?1 AND network = ?2), 0) AS pair_n,
             COALESCE(SUM(network = ?2), 0) AS network_n, COALESCE(SUM(scope = ?1), 0) AS scope_n
           FROM auth_failures WHERE (scope = ?1 AND at > ?3) OR (network = ?2 AND at > ?3)`,
          scope,
          network,
          since,
        ),
      );
      return { pair: num(row?.pair_n), network: num(row?.network_n), scope: num(row?.scope_n) };
    },

    async addFailure(scope, network, at, before) {
      await db.batch([
        q('DELETE FROM auth_failures WHERE at <= ?1', before),
        q('INSERT INTO auth_failures (scope, network, at) VALUES (?1, ?2, ?3)', scope, network, at),
      ]);
    },

    async clearFailures(key) {
      await db.all(q('DELETE FROM auth_failures WHERE scope = ?1 AND network = ?2', key.scope, key.network));
    },

    async clearFailuresOf(by, value) {
      const column = by === 'network' ? 'network' : 'scope';
      await db.all(q(`DELETE FROM auth_failures WHERE ${column} = ?1`, value));
    },

    async listFailures(since, limit) {
      // 合计用窗口函数在截断之前算，和 countFailures 数出来的一样
      const rows = await db.all(
        q(
          `WITH pairs AS (
             SELECT scope, network, COUNT(*) AS n, MAX(at) AS last_at
             FROM auth_failures WHERE at > ?1 GROUP BY scope, network)
           SELECT scope, network, n, last_at,
             SUM(n) OVER (PARTITION BY network) AS network_n, SUM(n) OVER (PARTITION BY scope) AS scope_n
           FROM pairs ORDER BY last_at DESC, scope, network LIMIT ?2`,
          since,
          limit,
        ),
      );
      return rows.map(
        (r): FailureRow => ({
          scope: String(r.scope),
          network: String(r.network),
          lastAt: num(r.last_at),
          counts: { pair: num(r.n), network: num(r.network_n), scope: num(r.scope_n) },
        }),
      );
    },

    async changePassword(accountId, s, keepTokenHash) {
      await db.batch([
        q(
          'UPDATE accounts SET verifier = ?2, salt = ?3, kdf = ?4, wrapped_key = ?5 WHERE id = ?1',
          accountId,
          s.verifier,
          s.salt,
          s.kdf,
          s.wrappedKey,
        ),
        q('DELETE FROM sessions WHERE account_id = ?1 AND token_hash <> ?2', accountId, keepTokenHash),
      ]);
    },

    async usage(accountId) {
      const [row] = await db.all(
        q(
          `SELECT used_bytes, (SELECT COUNT(*) FROM records WHERE account_id = ?1) AS n
           FROM accounts WHERE id = ?1`,
          accountId,
        ),
      );
      return { bytes: num(row?.used_bytes), records: num(row?.n) };
    },

    async pushRecords(accountId, records, quotaBytes) {
      const n = records.length;
      if (n === 0) {
        const [row] = await db.all(q('SELECT seq FROM accounts WHERE id = ?1', accountId));
        return { ok: true, seq: num(row?.seq), results: [] };
      }
      const keys = JSON.stringify(records.map((r) => ({ c: r.collection, i: r.id, h: r.hlc, s: r.data.length })));

      // 额度先查后写：D1 没有交互式事务，没法在 batch 中途按条件回滚。
      // 两台设备恰好同时推送时最多超出一次推送的量，额度本来就是软限制，可以接受。
      // 只拦会让空间变大的推送，超额以后仍然能改小、能删。
      const [pre] = await db.all(q(`SELECT used_bytes, ${DELTA} AS delta FROM accounts WHERE id = ?1`, accountId, keys));
      const delta = num(pre?.delta);
      if (delta > 0 && num(pre?.used_bytes) + delta > quotaBytes) return { ok: false, reason: 'quota_exceeded' };

      const stmts: Stmt[] = [
        q('UPDATE accounts SET seq = seq + ?2 WHERE id = ?1', accountId, n),
        // 必须在写入之前算：写入以后旧记录的大小就没了
        q(`UPDATE accounts SET used_bytes = used_bytes + ${DELTA} WHERE id = ?1`, accountId, keys),
      ];
      for (const chunk of chunks(records)) {
        stmts.push(q(UPSERT, accountId, n - 1 - chunk.offset, chunk.json));
      }
      if (records.some((r) => r.collection === 'history')) {
        stmts.push(
          q(
            `UPDATE accounts SET used_bytes = used_bytes - COALESCE((SELECT SUM(size) ${HISTORY_OLD}), 0) WHERE id = ?1`,
            accountId,
            HISTORY_KEEP,
          ),
          q(`DELETE ${HISTORY_OLD}`, accountId, HISTORY_KEEP),
        );
      }
      stmts.push(
        q(`SELECT j.key AS k, r.hlc, r.seq FROM json_each(?2) AS j JOIN ${MATCH}`, accountId, keys),
        q('SELECT seq FROM accounts WHERE id = ?1', accountId),
      );
      const out = await db.batch(stmts);
      const seq = num(out[out.length - 1][0]?.seq);
      const base = seq - n;

      // 写进去的记录 seq 正好是分给它的那个；不是的就是库里已有更新的。
      // 查不到的只可能是刚写进去又被 history 的 1000 条上限挤掉的，也算写入成功。
      const results: ({ status: 'ok' } | { status: 'stale'; hlc: string })[] = records.map(() => ({ status: 'ok' }));
      for (const row of out[out.length - 2]) {
        const k = num(row.k);
        if (num(row.seq) !== base + 1 + k) results[k] = { status: 'stale', hlc: String(row.hlc) };
      }
      return { ok: true, seq, results } satisfies PushResult;
    },

    async pullRecords(accountId, since, limit, maxBytes) {
      // 两条放在同一个事务里读，账号的 seq 和取到的记录对得上，不会漏掉中间插进来的推送
      const [rows, [acc]] = await db.batch([
        q(PULL, accountId, since, limit + 1, maxBytes),
        q('SELECT seq FROM accounts WHERE id = ?1', accountId),
      ]);
      const records: PulledRecord[] = [];
      for (const [i, r] of rows.entries()) {
        if (i > 0 && num(r.total) > maxBytes) break;
        records.push({
          collection: String(r.collection),
          id: String(r.id),
          hlc: String(r.hlc),
          deleted: num(r.deleted) !== 0,
          data: String(r.data),
          seq: num(r.seq),
        });
      }
      let more = records.length < rows.length;
      if (records.length > limit) {
        records.length = limit;
        more = true;
      }
      // 取完了就给账号当前的 seq：中间有被覆盖、被挤掉的记录留下的空号，客户端的游标也能一步跳到头
      const seq = more ? records[records.length - 1].seq : num(acc?.seq);
      return { records, seq, more };
    },

    async clearAccount(accountId) {
      await db.batch([
        q('DELETE FROM records WHERE account_id = ?1', accountId),
        q('DELETE FROM sessions WHERE account_id = ?1', accountId),
        q('UPDATE accounts SET seq = 0, used_bytes = 0 WHERE id = ?1', accountId),
      ]);
    },

    async getSettings() {
      let rows: Row[];
      try {
        rows = await db.all(q('SELECT key, value FROM settings'));
      } catch (e) {
        if (noSettingsTable(e)) return {};
        throw e;
      }
      const out: Record<string, string> = {};
      for (const r of rows) out[String(r.key)] = String(r.value);
      return out;
    },

    async saveSettings(values) {
      const stmts = Object.entries(values).map(([k, v]) =>
        q('INSERT INTO settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value', k, v),
      );
      try {
        await db.batch(stmts);
        return true;
      } catch (e) {
        if (noSettingsTable(e)) return false;
        throw e;
      }
    },

    dbBytes: () => db.dbBytes(),

    async adminAccounts() {
      // 两条放在同一个事务里读，设备和账号对得上；D1 上一整批只算一次查询
      const [accounts, devices] = await db.batch([
        q(`SELECT a.id, a.name, a.created_at, a.used_bytes,
             (SELECT COUNT(*) FROM records AS r WHERE r.account_id = a.id) AS n
           FROM accounts AS a ORDER BY a.created_at, a.id`),
        // 正常一台设备只有一个令牌；万一有多个，取最近在线的那个（SQLite 的 MAX 让其他列取同一行）
        q(`SELECT account_id, device_id, device_name, platform, created_at, MAX(last_seen_at) AS last_seen_at
           FROM sessions GROUP BY account_id, device_id ORDER BY last_seen_at DESC`),
      ]);
      const byAccount = new Map<number, AdminDevice[]>();
      for (const d of devices) {
        const id = num(d.account_id);
        let list = byAccount.get(id);
        if (!list) byAccount.set(id, (list = []));
        list.push({
          id: String(d.device_id),
          name: String(d.device_name),
          platform: String(d.platform),
          loginAt: num(d.created_at),
          lastSeenAt: num(d.last_seen_at),
        });
      }
      return accounts.map(
        (a): AdminAccount => ({
          id: num(a.id),
          name: String(a.name),
          createdAt: num(a.created_at),
          usedBytes: num(a.used_bytes),
          records: num(a.n),
          devices: byAccount.get(num(a.id)) ?? [],
        }),
      );
    },

    async deleteAccount(accountId) {
      await db.batch([
        q('DELETE FROM records WHERE account_id = ?1', accountId),
        q('DELETE FROM sessions WHERE account_id = ?1', accountId),
        q('DELETE FROM auth_failures WHERE scope = (SELECT name FROM accounts WHERE id = ?1)', accountId),
        q('DELETE FROM accounts WHERE id = ?1', accountId),
      ]);
    },

    async exportTables() {
      const [accounts, sessions] = await db.batch([
        q(`SELECT ${columnList('accounts')} FROM accounts ORDER BY id`),
        q(`SELECT ${columnList('sessions')} FROM sessions ORDER BY account_id, created_at, token_hash`),
      ]);
      let settings: DumpRow[];
      try {
        settings = await db.all(
          q(`SELECT ${columnList('settings')} FROM settings WHERE key <> ?1 ORDER BY key`, ADMIN_VERIFIER_KEY),
        );
      } catch (e) {
        if (!noSettingsTable(e)) throw e;
        settings = [];
      }
      return { accounts, sessions, settings };
    },

    async exportRecords(after, limit) {
      // 按主键的行值比较翻页，走主键索引（SQLite 文档「row values」的 scrolling window 写法）
      const columns = columnList('records');
      if (!after) return db.all(q(`SELECT ${columns} FROM records ORDER BY account_id, collection, id LIMIT ?1`, limit));
      return db.all(
        q(
          `SELECT ${columns} FROM records WHERE (account_id, collection, id) > (?1, ?2, ?3)
           ORDER BY account_id, collection, id LIMIT ?4`,
          after.accountId,
          after.collection,
          after.id,
          limit,
        ),
      );
    },

    async restoreBegin(id, now) {
      try {
        await db.batch([...clearStaging(), q('INSERT INTO restore_state (id, started_at) VALUES (?1, ?2)', id, now)]);
        return 'ok';
      } catch (e) {
        if (noRestoreTable(e)) return 'not_migrated';
        throw e;
      }
    },

    async restoreAppend(id, rows, maxRecords) {
      try {
        // 暂存表只会整表清空、一直往后加，最大的 rowid 就是行数；用 COUNT(*) 每一块都要把前面的全扫一遍，
        // 一次恢复就会用掉 D1 免费版每天读取行数的一大截
        const [state] = await db.all(
          q('SELECT (SELECT COALESCE(MAX(rowid), 0) FROM restore_records) AS n FROM restore_state WHERE id = ?1', id),
        );
        if (!state) return 'replaced';
        if (num(state.n) + rows.records.length > maxRecords) return 'too_large';

        const stmts: Stmt[] = [];
        for (const table of DUMP_TABLES) {
          if (rows[table].length === 0) continue;
          // 一张表一条语句：整块当一个 JSON 参数传，请求体不超过 512 KB，转义以后也不到 D1 单个参数 2 MB 的上限
          const values = Object.keys(DUMP_COLUMNS[table]).map((_, i) => `json_extract(j.value, '$[${i}]')`);
          stmts.push(
            q(
              `INSERT INTO restore_${table} (${columnList(table)}) SELECT ${values.join(', ')}
               FROM json_each(?1) AS j WHERE ${isCurrentRestore('?2')}`,
              JSON.stringify(rows[table]),
              id,
            ),
          );
        }
        // 上面查过以后、写入之前可能刚好有另一次恢复开始，所以写入也带着编号的条件，这里再确认一遍
        stmts.push(q('SELECT 1 AS ok FROM restore_state WHERE id = ?1', id));
        const out = await db.batch(stmts);
        return out[out.length - 1].length ? 'ok' : 'replaced';
      } catch (e) {
        if (noRestoreTable(e)) return 'not_migrated';
        if (isDuplicate(e)) return 'duplicate';
        throw e;
      }
    },

    async restoreCommit(id) {
      const failed = (reason: 'orphan' | 'duplicate' | 'not_migrated' | 'replaced') => ({ ok: false, reason }) as const;
      try {
        const [check] = await db.all(
          q(
            `SELECT EXISTS (SELECT 1 FROM restore_sessions WHERE account_id NOT IN (SELECT id FROM restore_accounts))
               OR EXISTS (SELECT 1 FROM restore_records WHERE account_id NOT IN (SELECT id FROM restore_accounts)) AS orphan
             FROM restore_state WHERE id = ?1`,
            id,
          ),
        );
        if (!check) return failed('replaced');
        if (num(check.orphan) !== 0) return failed('orphan');

        // 每一句都带着编号的条件：检查以后暂存表要是被另一次恢复清空了，这里一行都不能删
        const current = isCurrentRestore('?1');
        const [[counts]] = await db.batch([
          q(
            `SELECT (SELECT COUNT(*) FROM restore_accounts) AS accounts, (SELECT COUNT(*) FROM restore_records) AS records
             FROM restore_state WHERE id = ?1`,
            id,
          ),
          q(`DELETE FROM records WHERE ${current}`, id),
          q(`DELETE FROM sessions WHERE ${current}`, id),
          q(`DELETE FROM accounts WHERE ${current}`, id),
          q(`DELETE FROM settings WHERE key <> ?2 AND ${current}`, id, ADMIN_VERIFIER_KEY),
          ...DUMP_TABLES.map((table) =>
            q(`INSERT INTO ${table} (${columnList(table)}) SELECT ${columnList(table)} FROM restore_${table} WHERE ${current}`, id),
          ),
          q(`${RECOUNT_LINES.join('\n')} WHERE ${current}`, id),
          ...DUMP_TABLES.map((table) => q(`DELETE FROM restore_${table} WHERE ${current}`, id)),
          q('DELETE FROM restore_state WHERE id = ?1', id),
        ]);
        if (!counts) return failed('replaced');
        return { ok: true, accounts: num(counts.accounts), records: num(counts.records) };
      } catch (e) {
        if (noRestoreTable(e)) return failed('not_migrated');
        if (isDuplicate(e)) return failed('duplicate');
        throw e;
      }
    },

    async restoreCancel() {
      try {
        await db.batch(clearStaging());
        return 'ok';
      } catch (e) {
        if (noRestoreTable(e)) return 'not_migrated';
        throw e;
      }
    },

    async schemaVersion() {
      if (!db.tracksMigrations) return LATEST_SCHEMA;
      const names = await appliedMigrations(db);
      return names && Math.max(0, ...names.map(migrationNumber));
    },

    async migrate() {
      if (!db.tracksMigrations) return LATEST_SCHEMA;
      const applied = await appliedMigrations(db);
      // 没有记账表时不知道哪些执行过，不敢动
      if (!applied) return null;
      for (const m of MIGRATIONS) {
        if (applied.includes(m.name)) continue;
        try {
          await db.batch([
            // 先记账：两个页面同时升级时，晚的那个在这里就因为名字重复整批退回，不会把迁移再执行一遍
            q('INSERT INTO d1_migrations (name) VALUES (?1)', m.name),
            ...splitStatements(m.sql).map((sql) => q(sql)),
          ]);
        } catch (e) {
          if (!isDuplicate(e)) throw e;
        }
      }
      return this.schemaVersion();
    },
  };
}

/** SQL 条件：param 这个参数是当前这一次恢复的编号 */
const isCurrentRestore = (param: string) => `EXISTS (SELECT 1 FROM restore_state WHERE restore_state.id = ${param})`;

const clearStaging = (): Stmt[] => [
  ...DUMP_TABLES.map((table) => q(`DELETE FROM restore_${table}`)),
  q('DELETE FROM restore_state'),
];

/** wrangler 记账的已执行迁移；没有这张表时给 null */
async function appliedMigrations(db: SqlDriver): Promise<string[] | null> {
  try {
    return (await db.all(q('SELECT name FROM d1_migrations'))).map((r) => String(r.name));
  } catch (e) {
    if (noMigrationsTable(e)) return null;
    throw e;
  }
}

function chunks(records: PushRecord[]): { offset: number; json: string }[] {
  const out: { offset: number; json: string }[] = [];
  let items: string[] = [];
  let size = 0;
  let offset = 0;
  records.forEach((r, i) => {
    const item = JSON.stringify({
      c: r.collection,
      i: r.id,
      h: r.hlc,
      d: r.deleted ? 1 : 0,
      x: r.data,
      s: r.data.length,
    });
    if (items.length > 0 && size + item.length > CHUNK_CHARS) {
      out.push({ offset, json: `[${items.join(',')}]` });
      items = [];
      size = 0;
      offset = i;
    }
    items.push(item);
    size += item.length + 1;
  });
  out.push({ offset, json: `[${items.join(',')}]` });
  return out;
}
