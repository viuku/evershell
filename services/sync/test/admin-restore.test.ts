// 管理后台的「恢复备份」和「升级数据库」（docs/specs/sync-admin.md 2026-12-23 补充）。
// 恢复在两种存储上各跑一遍：自建版的 node:sqlite，和用 node:sqlite 冒充的 D1（走真正的 store-d1.ts）。

import { readdirSync, readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { describe, expect, it } from 'vitest';
import { createApp, type Config } from '../src/app.ts';
import { MIGRATIONS, splitStatements } from '../src/migrations.ts';
import { parseBackupLines } from '../src/restore.ts';
import type { Store } from '../src/store.ts';
import { d1Store } from '../src/store-d1.ts';
import { DUMP_COLUMNS, DUMP_TABLES } from '../src/store-sql.ts';
import { sqliteStore } from '../src/store-sqlite.ts';

const ADMIN_PW = 'correct horse battery';
const START = Date.UTC(2026, 11, 23, 6, 32, 0);
const hlc = (ms: number) => `${String(ms).padStart(15, '0')}-0000-3f9a1c2b7d4e5f60`;

type Param = string | number | null;

/** 够 store-d1.ts 用的 D1：prepare 只认一条语句，batch 在一个事务里 */
function fakeD1(raw: DatabaseSync): D1Database {
  const statement = (sql: string, params: Param[] = []) => ({
    bind: (...p: Param[]) => statement(sql, p),
    all: async () => ({ results: raw.prepare(sql).all(...params), meta: { size_after: 4096 } }),
    rows: () => raw.prepare(sql).all(...params),
  });
  return {
    prepare: (sql: string) => statement(sql),
    batch: async (list: { rows(): unknown[] }[]) => {
      raw.exec('BEGIN');
      try {
        const out = list.map((s) => ({ results: s.rows() }));
        raw.exec('COMMIT');
        return out;
      } catch (e) {
        raw.exec('ROLLBACK');
        // D1 的报错带前后缀
        throw new Error(`D1_ERROR: ${(e as Error).message}: SQLITE_ERROR`);
      }
    },
  } as unknown as D1Database;
}

/** 照 wrangler d1 migrations apply 的样子执行前 count 个迁移并记账 */
function wranglerMigrate(raw: DatabaseSync, count: number) {
  raw.exec(`CREATE TABLE IF NOT EXISTS d1_migrations(
    id INTEGER PRIMARY KEY AUTOINCREMENT, name TEXT UNIQUE, applied_at TIMESTAMP DEFAULT CURRENT_TIMESTAMP NOT NULL)`);
  for (const m of MIGRATIONS.slice(0, count)) {
    raw.exec(m.sql);
    raw.prepare('INSERT INTO d1_migrations (name) VALUES (?1)').run(m.name);
  }
}

function openStore(kind: 'node' | 'd1', raw: DatabaseSync, migrations = MIGRATIONS.length): Store {
  if (kind === 'node') return sqliteStore(raw).store;
  wranglerMigrate(raw, migrations);
  return d1Store(fakeD1(raw));
}

async function setup(kind: 'node' | 'd1' = 'node', opts: { restoreMaxRecords?: number; migrations?: number } = {}) {
  const raw = new DatabaseSync(':memory:');
  const store = openStore(kind, raw, opts.migrations);
  const config: Config = {
    pepper: 'test-pepper-0123456789abcdef-0123456789',
    inviteCode: '',
    quotaBytes: 50 * 1024 * 1024,
    adminPassword: ADMIN_PW,
  };
  const deps = { store, config, now: () => START, restoreMaxRecords: opts.restoreMaxRecords };
  const app = createApp(() => ({ ok: true, deps }));
  let cookie = '';
  async function call(method: string, path: string, body?: unknown) {
    const res = await app.request(`/admin/api/${path}`, {
      method,
      headers: { cookie, 'x-evershell-admin': '1' },
      body: body === undefined ? undefined : typeof body === 'string' || body instanceof Uint8Array ? body : JSON.stringify(body),
    });
    const text = await res.text();
    const set = res.headers.get('set-cookie');
    if (set) cookie = set.split(';')[0];
    let json: any = null;
    try {
      json = JSON.parse(text);
    } catch {
      // 204 或者备份文本
    }
    return { status: res.status, text, json };
  }
  expect((await call('POST', 'login', { password: ADMIN_PW })).status).toBe(204);
  const begin = async () => (await call('POST', 'restore/begin')).json.id as string;
  const chunk = (id: string, text: string | Uint8Array, first = 1) => call('POST', `restore/chunk?id=${id}&first=${first}`, text);
  /** 和页面一样：每 size 行一块依次上传，最后换上 */
  async function restore(text: string, size = 800) {
    const id = await begin();
    const lines = text.split('\n');
    for (let i = 0; i < lines.length; i += size) {
      const res = await chunk(id, lines.slice(i, i + size).join('\n'), i + 1);
      if (res.status !== 204) return res;
    }
    return call('POST', 'restore/commit', { id });
  }
  return { raw, store, call, begin, chunk, restore };
}
type T = Awaited<ReturnType<typeof setup>>;

function fill(raw: DatabaseSync) {
  const account = raw.prepare('INSERT INTO accounts VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)');
  account.run(1, "o'neil", 'ab'.repeat(32), 'c2FsdA==', '{"alg":"argon2id","mKib":65536,"t":3,"p":1}', 'd3JhcA==', 9, 20, START - 5);
  account.run(7, '运维 "a\\b" 😀', 'cd'.repeat(32), 'c2FsdA==', '{}', 'd3JhcA==', 3, 4, START - 4);
  const session = raw.prepare('INSERT INTO sessions VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)');
  session.run('t1', 1, '0000000000000001', "Bob's); DROP TABLE accounts; --", 'macos', START - 3, START - 2);
  session.run('t2', 7, '0000000000000002', 'line1\nline2\t\u0001\u0085\u2028x', 'windows', START - 3, START - 1);
  const record = raw.prepare('INSERT INTO records VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)');
  record.run(1, 'server', 's1', hlc(START), 0, 'AAAAAAAAAAAA', 12, 8);
  record.run(1, 'known-host', "it's", hlc(START + 1), 1, 'BBBBBBBB', 8, 9);
  record.run(7, 'server', 's1', hlc(START), 0, 'CCCC', 4, 3);
  const setting = raw.prepare('INSERT INTO settings VALUES (?1, ?2)');
  setting.run('registration', 'open');
  setting.run('quota_mb', '64');
}

/** 换成另一份数据，恢复以后应该一行都不剩 */
function scramble(raw: DatabaseSync) {
  raw.exec(`DELETE FROM records WHERE account_id = 1; DELETE FROM sessions; UPDATE accounts SET name = 'changed', seq = 99 WHERE id = 7;
    INSERT INTO accounts VALUES (8, 'extra', 'v', 's', 'k', 'w', 1, 4, 0);
    INSERT INTO records VALUES (8, 'server', 'new', '${hlc(START)}', 0, 'DDDD', 4, 1);
    UPDATE settings SET value = '1' WHERE key = 'quota_mb';
    INSERT INTO settings VALUES ('invite_code', 'x')`);
}

const ORDER = { accounts: 'id', sessions: 'token_hash', records: 'account_id, collection, id', settings: 'key' };
const dump = (raw: DatabaseSync, prefix = '') =>
  Object.fromEntries(DUMP_TABLES.map((t) => [t, raw.prepare(`SELECT * FROM ${prefix}${t} ORDER BY ${ORDER[t]}`).all()]));
const EMPTY = { accounts: [], sessions: [], records: [], settings: [] };
const backupOf = async (t: T) => (await t.call('GET', 'backup')).text;
const lineOf = (text: string, start: string) => text.split('\n').find((l) => l.startsWith(start)) ?? '';

describe.each(['node', 'd1'] as const)('恢复备份（%s）', (kind) => {
  it('下载的备份原样恢复后各表逐行相等，暂存表清空', async () => {
    const t = await setup(kind);
    fill(t.raw);
    const before = dump(t.raw);
    const text = await backupOf(t);
    scramble(t.raw);
    expect(dump(t.raw)).not.toEqual(before);
    const res = await t.restore(text);
    expect(res.status, res.text).toBe(200);
    expect(res.json).toEqual({ accounts: 2, records: 3 });
    expect(dump(t.raw)).toEqual(before);
    expect(dump(t.raw, 'restore_')).toEqual(EMPTY);
    expect(t.raw.prepare('SELECT COUNT(*) AS n FROM restore_state').get()).toEqual({ n: 0 });
    // 恢复出来的再备份一次，逐字一样（时间是固定的）
    expect(await backupOf(t)).toBe(text);
  });

  it('不管怎么切块结果都一样（每块 1 行、7 行）；文件末尾没有换行也行', async () => {
    const t = await setup(kind);
    fill(t.raw);
    const before = dump(t.raw);
    const text = (await backupOf(t)).trimEnd();
    expect(text).toMatch(/\n {2}seq = MAX\([^\n]+;$/);
    for (const size of [1, 7]) {
      scramble(t.raw);
      expect((await t.restore(text, size)).status).toBe(200);
      expect(dump(t.raw)).toEqual(before);
    }
  });

  it('换上之前线上数据一直不变；取消以后暂存表清空，编号作废', async () => {
    const t = await setup(kind);
    fill(t.raw);
    const text = await backupOf(t);
    scramble(t.raw);
    const live = dump(t.raw);
    const id = await t.begin();
    expect(id).toMatch(/^[0-9a-f]{32}$/);
    expect((await t.chunk(id, text)).status).toBe(204);
    expect(dump(t.raw)).toEqual(live);
    expect(dump(t.raw, 'restore_').records).toHaveLength(3);
    expect((await t.call('POST', 'restore/cancel')).status).toBe(204);
    expect(dump(t.raw, 'restore_')).toEqual(EMPTY);
    expect((await t.call('POST', 'restore/commit', { id })).status).toBe(409);
    expect(dump(t.raw)).toEqual(live);
  });

  it('开始了另一次恢复：旧编号的上传、换上都回 409，什么都不改', async () => {
    const t = await setup(kind);
    fill(t.raw);
    const text = await backupOf(t);
    const live = dump(t.raw);
    const old = await t.begin();
    await t.chunk(old, text);
    const id = await t.begin();
    expect(dump(t.raw, 'restore_')).toEqual(EMPTY);
    for (const res of [
      await t.chunk(old, text),
      await t.call('POST', 'restore/commit', { id: old }),
      await t.call('POST', 'restore/commit', {}),
    ]) {
      expect(res.status).toBe(409);
      expect(res.json).toEqual({ error: 'restore_replaced', message: '恢复已被另一次操作取代，请重新开始' });
    }
    expect(dump(t.raw)).toEqual(live);
    expect(dump(t.raw, 'restore_')).toEqual(EMPTY);
    expect((await t.chunk(id, text)).status).toBe(204);
    expect((await t.call('POST', 'restore/commit', { id })).status).toBe(200);
  });

  it('会话或记录不属于任何账号：400，线上数据不变', async () => {
    const t = await setup(kind);
    fill(t.raw);
    const lines = (await backupOf(t)).split('\n').filter((l) => !(l.startsWith('INSERT INTO accounts ') && l.includes('VALUES (7,')));
    const live = dump(t.raw);
    for (const other of ['sessions', 'records']) {
      const res = await t.restore(lines.filter((l) => !l.startsWith(`INSERT INTO ${other} `)).join('\n'));
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ error: 'bad_backup', message: '备份内容不完整：存在不属于任何账号的数据' });
      expect(dump(t.raw)).toEqual(live);
    }
  });

  it('重复的行、重名的账号：400，线上数据不变', async () => {
    const t = await setup(kind);
    fill(t.raw);
    const text = await backupOf(t);
    const live = dump(t.raw);
    const sameName = lineOf(text, 'INSERT INTO accounts').replace('VALUES (1,', 'VALUES (2,');
    for (const extra of [lineOf(text, 'INSERT INTO records'), sameName]) {
      const res = await t.restore(`${text}\n${extra}`);
      expect(res.status).toBe(400);
      expect(res.json).toEqual({ error: 'bad_backup', message: '备份内容不正确：存在重复的数据' });
    }
    expect(dump(t.raw)).toEqual(live);
  });

  it('管理密码留着现在的，备份里混进来的那一行跳过', async () => {
    const t = await setup(kind);
    fill(t.raw);
    const text = await backupOf(t);
    expect((await t.call('PUT', 'password', { current: ADMIN_PW, next: 'new password' })).status).toBe(204);
    const saved = t.raw.prepare("SELECT value FROM settings WHERE key = 'admin_verifier'").get();
    const res = await t.restore(`${text}\nINSERT INTO settings (key, value) VALUES ('admin_verifier', '${'0'.repeat(64)}');`);
    expect(res.status).toBe(200);
    expect(t.raw.prepare("SELECT value FROM settings WHERE key = 'admin_verifier'").get()).toEqual(saved);
    // 恢复以后当前的登录仍然有效
    expect((await t.call('GET', 'overview')).status).toBe(200);
    expect((await t.call('POST', 'login', { password: 'new password' })).status).toBe(204);
  });

  it('按记录校正序号和已用空间', async () => {
    const t = await setup(kind);
    fill(t.raw);
    t.raw.exec('UPDATE accounts SET seq = 1, used_bytes = 5000');
    expect((await t.restore(await backupOf(t))).status).toBe(200);
    expect(t.raw.prepare('SELECT id, seq, used_bytes FROM accounts ORDER BY id').all()).toEqual([
      { id: 1, seq: 9, used_bytes: 20 },
      { id: 7, seq: 3, used_bytes: 4 },
    ]);
  });

  it('记录超过上限：413 backup_too_large，这一块不写', async () => {
    const t = await setup(kind, { restoreMaxRecords: 3 });
    fill(t.raw);
    const text = await backupOf(t);
    const id = await t.begin();
    expect((await t.chunk(id, text)).status).toBe(204);
    const extra = lineOf(text, 'INSERT INTO records').replace('VALUES (1,', 'VALUES (2,');
    const res = await t.chunk(id, extra);
    expect(res.status).toBe(413);
    expect(res.json).toEqual({ error: 'backup_too_large', message: '备份过大，无法在网页中恢复，请使用命令行恢复（见部署文档）' });
    expect(dump(t.raw, 'restore_').records).toHaveLength(3);
    expect((await t.call('POST', 'restore/commit', { id })).status).toBe(200);
  });

  it('没有暂存表：四个接口都回 409 not_migrated', async () => {
    const t = await setup(kind);
    for (const table of [...DUMP_TABLES, 'state']) t.raw.exec(`DROP TABLE restore_${table}`);
    for (const res of [
      await t.call('POST', 'restore/begin'),
      await t.chunk('0'.repeat(32), '-- x'),
      await t.call('POST', 'restore/commit', { id: '0'.repeat(32) }),
      await t.call('POST', 'restore/cancel'),
    ]) {
      expect(res.status).toBe(409);
      expect(res.json).toEqual({ error: 'not_migrated', message: '请先在「服务」中升级数据库' });
    }
  });
});

describe('备份内容的解析', () => {
  it('认不出的行报出它在文件里的行号，暂存表和线上数据都不变', async () => {
    const t = await setup();
    fill(t.raw);
    const live = dump(t.raw);
    const id = await t.begin();
    const good = "INSERT INTO settings (key, value) VALUES ('a', 'b');";
    expect((await t.chunk(id, good)).status).toBe(204);
    const session = `INSERT INTO sessions (${Object.keys(DUMP_COLUMNS.sessions).join(', ')}) VALUES`;
    for (const bad of [
      'DROP TABLE accounts;',
      'DELETE FROM accounts;',
      'UPDATE accounts SET verifier = 1;',
      ' ',
      "INSERT INTO auth_failures (scope, network, at) VALUES ('a', 'b', 1);",
      "INSERT INTO sqlite_master (key, value) VALUES ('a', 'b');",
      "INSERT INTO settings (value, key) VALUES ('a', 'b');",
      "INSERT INTO settings (key) VALUES ('a');",
      "INSERT INTO settings (key, value) VALUES ('a');",
      "INSERT INTO settings (key, value) VALUES ('a', 'b', 'c');",
      "INSERT INTO settings (key, value) VALUES ('a', 'b'), ('c', 'd');",
      "INSERT INTO settings (key, value) VALUES ('a', 'b'); DROP TABLE accounts;",
      "INSERT INTO settings (key, value) VALUES ('a', 'b')",
      "INSERT INTO settings (key, value) VALUES ('a', 'b);",
      "INSERT INTO settings (key, value) VALUES ('a', 'b\u0001');",
      "INSERT INTO settings (key, value) VALUES ('a', 'b');\r",
      "INSERT INTO settings (key, value) VALUES ('a', NULL);",
      "INSERT INTO settings (key, value) VALUES ('a', 5);",
      "INSERT INTO settings (key, value) VALUES ('a', (SELECT verifier FROM accounts));",
      "INSERT INTO settings (key, value) VALUES ('a', CAST(X'abc' AS TEXT));",
      "INSERT INTO settings (key, value) VALUES ('a', CAST(X'ff' AS TEXT));",
      "insert into settings (key, value) values ('a', 'b');",
      `${session} ('t', '1', 'd', 'n', 'p', 1, 1);`,
      `${session} ('t', 1.5, 'd', 'n', 'p', 1, 1);`,
      `${session} ('t', 9999999999999999, 'd', 'n', 'p', 1, 1);`,
    ]) {
      const res = await t.chunk(id, `-- 注释\n\n${good.replace("'a'", "'z'")}\n${bad}\n`, 101);
      expect(res.status, bad).toBe(400);
      expect(res.json, bad).toEqual({ error: 'bad_backup', message: '第 104 行不是本服务生成的备份内容' });
    }
    expect(dump(t.raw, 'restore_').settings).toEqual([{ key: 'a', value: 'b' }]);
    expect(dump(t.raw)).toEqual(live);
  });

  it('文本的各种写法', () => {
    const parse = (v: string) => {
      const res = parseBackupLines([`INSERT INTO settings (key, value) VALUES ('k', ${v});`]);
      return res.ok ? res.rows.settings[0][1] : null;
    };
    expect(parse("''")).toBe('');
    expect(parse("''''")).toBe("'");
    expect(parse("'a'', ''b); --'")).toBe("a', 'b); --");
    expect(parse("CAST(X'610a62' AS TEXT)")).toBe('a\nb');
    expect(parse("CAST(X'' AS TEXT)")).toBe('');
    expect(parse(`'${"''".repeat(100_000)}'`)).toBe("'".repeat(100_000));
  });

  it('请求的限制：512 KB、1000 行、行号、UTF-8；其余后台接口仍是 64 KB', async () => {
    const t = await setup();
    const id = await t.begin();
    const line = `-- ${'x'.repeat(997)}`;
    expect((await t.chunk(id, Array(500).fill(line).join('\n'))).status).toBe(204);
    const large = await t.chunk(id, Array(530).fill(line).join('\n'));
    expect(large.status).toBe(413);
    expect(large.json).toEqual({ error: 'invalid', message: '请求内容过大：单次最多 512 KB' });
    expect((await t.chunk(id, '--\n'.repeat(1000))).status).toBe(204);
    expect((await t.chunk(id, '--\n'.repeat(1001))).status).toBe(400);
    for (const first of ['0', '-1', 'x', '']) {
      expect((await t.call('POST', `restore/chunk?id=${id}&first=${first}`, '--')).status, first).toBe(400);
    }
    expect((await t.chunk(id, new Uint8Array([0x2d, 0x2d, 0xff]))).status).toBe(400);
    const other = await t.call('PUT', 'settings', 'x'.repeat(65 * 1024));
    expect(other.status).toBe(413);
    expect(other.json.message).toBe('请求内容过大：单次最多 64 KB');
  });

  it('列和正式表、暂存表都对得上', () => {
    const raw = new DatabaseSync(':memory:');
    sqliteStore(raw);
    for (const table of DUMP_TABLES) {
      const expected = Object.entries(DUMP_COLUMNS[table]).map(([name, type]) => ({ name, type: type === 'int' ? 'INTEGER' : 'TEXT' }));
      for (const name of [table, `restore_${table}`]) {
        expect(raw.prepare(`SELECT name, type FROM pragma_table_info('${name}')`).all(), name).toEqual(expected);
      }
    }
  });
});

describe('数据库结构版本和升级', () => {
  const tables = (raw: DatabaseSync) =>
    raw
      .prepare("SELECT type, name, tbl_name FROM sqlite_master WHERE name NOT LIKE 'sqlite_%' AND name <> 'd1_migrations' ORDER BY name")
      .all();
  const applied = (raw: DatabaseSync) =>
    raw
      .prepare('SELECT name FROM d1_migrations ORDER BY id')
      .all()
      .map((r) => r.name);
  const schemaOf = async (t: T) => (await t.call('GET', 'overview')).json.service.schema;

  it('编进程序的迁移和 migrations/ 里的文件逐字一致', () => {
    const dir = new URL('../migrations/', import.meta.url);
    const files = readdirSync(dir).filter((f) => f.endsWith('.sql')).sort();
    expect(MIGRATIONS).toEqual(files.map((name) => ({ name, sql: readFileSync(new URL(name, dir), 'utf8') })));
  });

  it('拆开的语句条数对得上，每条都是完整的一条', () => {
    const START_OF = /^(CREATE|DROP|ALTER|INSERT|UPDATE|DELETE) /;
    for (const m of MIGRATIONS) {
      const list = splitStatements(m.sql);
      expect(list.length, m.name).toBe(m.sql.split('\n').filter((l) => START_OF.test(l)).length);
      for (const sql of list) expect(sql).toMatch(START_OF);
    }
  });

  it('D1 缺第 4 版：概况报出来，升级后补齐、记账，数据还在，恢复可用；再调一次无害', async () => {
    const t = await setup('d1', { migrations: 3 });
    fill(t.raw);
    const live = dump(t.raw);
    expect(await schemaOf(t)).toEqual({ current: 3, latest: 4 });
    expect((await t.call('POST', 'restore/begin')).json.error).toBe('not_migrated');
    for (let i = 0; i < 2; i++) {
      const res = await t.call('POST', 'migrate');
      expect(res.status).toBe(200);
      expect(res.json).toEqual({ current: 4 });
      expect(applied(t.raw)).toEqual(MIGRATIONS.map((m) => m.name));
    }
    expect(await schemaOf(t)).toEqual({ current: 4, latest: 4 });
    expect(dump(t.raw)).toEqual(live);
    expect((await t.restore(await backupOf(t))).status).toBe(200);
  });

  it('从第 0 版一路升上来，和自建版的 schema.sql 建出来的一样', async () => {
    const raw = new DatabaseSync(':memory:');
    wranglerMigrate(raw, 0);
    const store = d1Store(fakeD1(raw));
    expect(await store.schemaVersion()).toBe(0);
    expect(await store.migrate()).toBe(4);
    const node = new DatabaseSync(':memory:');
    sqliteStore(node);
    expect(tables(raw)).toEqual(tables(node));
  });

  it('两个页面同时升级：只执行一次', async () => {
    const t = await setup('d1', { migrations: 3 });
    const both = await Promise.all([t.call('POST', 'migrate'), t.call('POST', 'migrate')]);
    expect(both.map((r) => r.json)).toEqual([{ current: 4 }, { current: 4 }]);
    expect(applied(t.raw)).toHaveLength(4);
  });

  it('没有记账表：版本未知，升级什么都不做', async () => {
    const t = await setup('d1');
    t.raw.exec('DROP TABLE d1_migrations; DROP TABLE restore_state');
    expect(await schemaOf(t)).toEqual({ current: null, latest: 4 });
    expect((await t.call('POST', 'migrate')).json).toEqual({ current: null });
    expect((await t.call('POST', 'restore/begin')).status).toBe(409);
  });

  it('自建版永远是最新版，升级什么都不做', async () => {
    const t = await setup('node');
    expect(await schemaOf(t)).toEqual({ current: 4, latest: 4 });
    expect((await t.call('POST', 'migrate')).json).toEqual({ current: 4 });
    expect(t.raw.prepare("SELECT COUNT(*) AS n FROM sqlite_master WHERE name = 'd1_migrations'").get()).toEqual({ n: 0 });
  });
});
