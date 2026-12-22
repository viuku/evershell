// 管理后台（docs/specs/sync-admin.md）的接口测试：和 app.test.ts 一样用 node:sqlite 内存库 + app.request。

import { readdirSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ADMIN_CSP } from '../src/admin.ts';
import { ADMIN_CSS, ADMIN_HTML, ADMIN_JS } from '../src/admin/page.ts';
import { createApp, type Config, type Runtime } from '../src/app.ts';
import { SCHEMA_VERSION } from '../src/backup.ts';
import { SERVICE_BUILD } from '../src/common.ts';
import { cloudflareClientIp } from '../src/limit.ts';
import { openInvite } from '../src/settings.ts';
import { sqliteStore } from '../src/store-sqlite.ts';

const PEPPER = 'test-pepper-0123456789abcdef-0123456789';
const ADMIN_PW = 'correct horse battery';
const MIN = 60_000;
const HOUR = 60 * MIN;
const MIB = 1024 * 1024;
const START = Date.UTC(2026, 10, 23, 6, 32, 0);

type Body = Record<string, unknown> | string;

interface Opts {
  body?: Body;
  token?: string;
  headers?: Record<string, string>;
  /** 默认带上登录得到的 Cookie；传 null 不带 */
  cookie?: string | null;
  /** 默认带 x-evershell-admin: 1 */
  adminHeader?: boolean;
}

function setup(over: Partial<Config> & { runtime?: Runtime; backupMaxPages?: number; backupMaxBytes?: number } = {}) {
  let clock = START;
  const raw = new DatabaseSync(':memory:');
  const { store } = sqliteStore(raw);
  const { runtime, backupMaxPages, backupMaxBytes, ...rest } = over;
  const config: Config = { pepper: PEPPER, inviteCode: '', quotaBytes: 50 * MIB, adminPassword: ADMIN_PW, ...rest };
  const app = createApp(() => ({
    ok: true,
    deps: { store, config, runtime, now: () => clock, backupMaxPages, backupMaxBytes, clientIp: cloudflareClientIp },
  }));
  let cookie = '';

  async function call(method: string, path: string, opts: Opts = {}) {
    const headers: Record<string, string> = {};
    if (opts.adminHeader !== false && path.startsWith('/admin')) headers['x-evershell-admin'] = '1';
    const jar = opts.cookie === undefined ? cookie : opts.cookie;
    if (jar) headers.cookie = jar;
    if (opts.body !== undefined) headers['content-type'] = 'application/json';
    if (opts.token) headers.authorization = `Bearer ${opts.token}`;
    Object.assign(headers, opts.headers);
    const body = opts.body === undefined ? undefined : typeof opts.body === 'string' ? opts.body : JSON.stringify(opts.body);
    const res = await app.request(path, { method, headers, body });
    const text = await res.text();
    let json: any = null;
    try {
      json = text ? JSON.parse(text) : null;
    } catch {
      json = null;
    }
    return { status: res.status, headers: res.headers, text, json };
  }

  /** 登录后台，把 Cookie 记下来给后面的请求用；ip 走 CF-Connecting-IP */
  async function login(password = ADMIN_PW, ip?: string) {
    const headers = ip ? { 'cf-connecting-ip': ip } : undefined;
    const res = await call('POST', '/admin/api/login', { body: { password }, cookie: null, headers });
    const set = res.headers.get('set-cookie');
    if (res.status === 204 && set) cookie = set.split(';')[0];
    return res;
  }

  async function register(account: string, dev = 1, extra: Record<string, unknown> = {}) {
    const res = await call('POST', '/v1/register', { body: registration(account, dev, extra) });
    expect(res.status, JSON.stringify(res.json)).toBe(201);
    return res.json.token as string;
  }

  const userLogin = (account: string, dev: number) =>
    call('POST', '/v1/login', { body: { account, authKey: authKey(1), device: device(dev) } });
  const push = (token: string, records: unknown[]) => call('POST', '/v1/records', { token, body: { records } });

  return {
    app,
    raw,
    store,
    config,
    call,
    login,
    register,
    userLogin,
    push,
    get cookie() {
      return cookie;
    },
    setCookie: (v: string) => {
      cookie = v;
    },
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

// ---- 测试数据（和 app.test.ts 的一样） ----

function b64(bytes: number, seed = 1): string {
  let s = '';
  for (let i = 0; i < bytes; i++) s += String.fromCharCode((i * 31 + seed * 7) & 0xff);
  return btoa(s);
}
const authKey = (seed: number) => b64(32, seed);
const KDF = { alg: 'argon2id', mKib: 65536, t: 3, p: 1 };
const device = (n: number, name = `设备 ${n}`) => ({ id: n.toString(16).padStart(16, '0'), name, platform: 'macos' });
const registration = (account: string, dev = 1, extra: Record<string, unknown> = {}) => ({
  account,
  authKey: authKey(1),
  salt: b64(16, 1),
  kdf: KDF,
  wrappedKey: b64(72, 9),
  device: device(dev),
  ...extra,
});
const hlc = (ms: number) => `${String(ms).padStart(15, '0')}-0000-3f9a1c2b7d4e5f60`;
const rec = (id: string, ms: number, extra: Record<string, unknown> = {}) => ({
  collection: 'server',
  id,
  hlc: hlc(ms),
  deleted: false,
  data: 'AAAAAAAA',
  ...extra,
});

afterEach(() => {
  vi.restoreAllMocks();
});

// ---- 登录 ----

describe('后台登录', () => {
  it('没设管理密码：403 admin_disabled，提示去设置', async () => {
    const t = setup({ adminPassword: undefined });
    const res = await t.login('anything-at-all');
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: 'admin_disabled', message: '未启用管理后台：请先设置管理密码，方法见部署文档' });
    expect(res.headers.get('set-cookie')).toBeNull();
    // 页面照样能打开
    expect((await t.call('GET', '/admin')).status).toBe(200);
  });

  it('管理密码短于 8 个字符：同样当作未启用，按字符算', async () => {
    const t = setup({ adminPassword: '短短短短短短短' });
    const res = await t.login('短短短短短短短');
    expect(res.status).toBe(403);
    expect(res.json).toEqual({ error: 'admin_disabled', message: '管理密码过短：至少需要 8 个字符' });
    // 7 个汉字早就超过 8 个字节，但按字符数算不够；8 个够
    const ok = setup({ adminPassword: '长长长长长长长长' });
    expect((await ok.login('长长长长长长长长')).status).toBe(204);
  });

  it('密码错误：401 bad_password，失败记在 ADMIN 名下', async () => {
    const t = setup();
    for (const password of ['wrong password!', `${ADMIN_PW} `, ADMIN_PW.toUpperCase(), '']) {
      const res = await t.login(password);
      expect(res.status, password).toBe(401);
      expect(res.json).toEqual({ error: 'bad_password', message: '管理密码不正确' });
    }
    expect(t.raw.prepare('SELECT DISTINCT scope FROM auth_failures').all()).toEqual([{ scope: 'ADMIN' }]);
    const bad = await t.call('POST', '/admin/api/login', { body: { password: 42 }, cookie: null });
    expect(bad.status).toBe(400);
  });

  it('同一网络 15 分钟内失败 10 次后密码对了也回 429，别的网络照常，过了 15 分钟恢复；和叫 admin 的普通账号互不影响', async () => {
    const t = setup();
    await t.register('admin', 1);
    for (let i = 0; i < 10; i++) {
      expect((await t.login('nope nope nope', '203.0.113.9')).status).toBe(401);
      t.advance(1000);
    }
    const blocked = await t.login(ADMIN_PW, '203.0.113.9');
    expect(blocked.status).toBe(429);
    expect(blocked.json).toEqual({ error: 'too_many_attempts', message: '登录失败次数过多，请 15 分钟后重试' });
    // 所有者在自己的网络照常登录后台（规则见 docs/specs/sync.md「限流」，和 /v1 的登录一样）
    expect((await t.login(ADMIN_PW, '198.51.100.7')).status).toBe(204);
    // 普通账号 admin 照常登录（它的失败记录是小写的 admin）
    expect((await t.userLogin('admin', 2)).status).toBe(200);

    t.advance(15 * MIN - 10_000);
    expect((await t.login(ADMIN_PW, '203.0.113.9')).status).toBe(204);
    // 登录成功后清掉这个网络的记录
    expect(t.raw.prepare("SELECT COUNT(*) AS n FROM auth_failures WHERE scope = 'ADMIN'").get()).toEqual({ n: 0 });
  });

  it('所有网络合计失败 100 次后谁都不能登录后台，/v1 的登录照常', async () => {
    const t = setup();
    await t.register('ops', 1);
    for (let i = 0; i < 100; i++) expect((await t.login('nope nope nope', `203.0.113.${i % 20}`)).status).toBe(401);
    expect((await t.login(ADMIN_PW, '198.51.100.7')).status).toBe(429);
    expect((await t.userLogin('ops', 2)).status).toBe(200);
  });

  it('成功：204 + 12 小时的 __Host- Cookie，Secure、HttpOnly、SameSite=Strict', async () => {
    const t = setup();
    const res = await t.login();
    expect(res.status).toBe(204);
    const set = res.headers.get('set-cookie') ?? '';
    expect(set).toMatch(/^__Host-es_admin=\d+\.[0-9a-f]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/);
    expect(Number(/=(\d+)\./.exec(set)?.[1])).toBe(START + 12 * HOUR);
    // 不存库
    expect(t.raw.prepare('SELECT COUNT(*) AS n FROM sessions').get()).toEqual({ n: 0 });
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(200);
  });

  it('退出：清掉 Cookie', async () => {
    const t = setup();
    await t.login();
    const res = await t.call('POST', '/admin/api/logout');
    expect(res.status).toBe(204);
    expect(res.headers.get('set-cookie')).toBe('__Host-es_admin=; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=0');
  });
});

describe('登录 Cookie', () => {
  it('没有、乱写、改过到期时间的 Cookie 都回 401 unauthorized', async () => {
    const t = setup();
    await t.login();
    const [exp, sig] = t.cookie.split('=')[1].split('.');
    const cases: (string | null)[] = [
      null,
      '__Host-es_admin=',
      '__Host-es_admin=abc',
      `__Host-es_admin=${Number(exp) + 1}.${sig}`,
      `__Host-es_admin=${exp}.${'0'.repeat(64)}`,
      `es_admin=${exp}.${sig}`,
    ];
    for (const cookie of cases) {
      const res = await t.call('GET', '/admin/api/overview', { cookie });
      expect(res.status, String(cookie)).toBe(401);
      expect(res.json).toEqual({ error: 'unauthorized', message: '登录已失效，请重新登录' });
    }
    // 和别的 Cookie 放在一起也认得出来
    const mixed = await t.call('GET', '/admin/api/overview', { cookie: `theme=dark; ${t.cookie}; other=1` });
    expect(mixed.status).toBe(200);
  });

  it('12 小时后过期', async () => {
    const t = setup();
    await t.login();
    t.advance(12 * HOUR - 1);
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(200);
    t.advance(1);
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(401);
  });

  it('换了管理密码、换了 PEPPER、关掉后台以后旧 Cookie 全部失效', async () => {
    const t = setup();
    await t.login();
    t.config.adminPassword = 'another long password';
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(401);
    t.config.adminPassword = ADMIN_PW;
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(200);
    t.config.adminPassword = undefined;
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(401);
    t.config.adminPassword = ADMIN_PW;
    t.config.pepper = `${PEPPER}-other`;
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(401);
  });

  it('除了 GET 都要 x-evershell-admin: 1，没有就回 403 forbidden', async () => {
    const t = setup();
    await t.register('ops', 1);
    const noHeader = await t.call('POST', '/admin/api/login', { body: { password: ADMIN_PW }, cookie: null, adminHeader: false });
    expect(noHeader.status).toBe(403);
    expect(noHeader.json.error).toBe('forbidden');
    expect(noHeader.headers.get('set-cookie')).toBeNull();

    await t.login();
    const cases: [string, string, Body | undefined][] = [
      ['POST', '/admin/api/logout', undefined],
      ['PUT', '/admin/api/settings', { registration: 'closed', quotaMb: 1 }],
      ['DELETE', '/admin/api/accounts/1', undefined],
      ['DELETE', `/admin/api/accounts/1/devices/${device(1).id}`, undefined],
    ];
    for (const [method, path, body] of cases) {
      const res = await t.call(method, path, { body, adminHeader: false });
      expect(res.status, `${method} ${path}`).toBe(403);
      expect(res.json.error).toBe('forbidden');
      const wrong = await t.call(method, path, { body, adminHeader: false, headers: { 'x-evershell-admin': 'yes' } });
      expect(wrong.status).toBe(403);
    }
    // 什么都没被改
    expect(t.raw.prepare('SELECT COUNT(*) AS n FROM accounts').get()).toEqual({ n: 1 });
    expect(t.raw.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 });
    // GET 不要求
    expect((await t.call('GET', '/admin/api/overview', { adminHeader: false })).status).toBe(200);
  });

  it('没登录时所有接口都回 401', async () => {
    const t = setup();
    for (const [method, path] of [
      ['GET', '/admin/api/overview'],
      ['GET', '/admin/api/backup'],
      ['POST', '/admin/api/logout'],
      ['PUT', '/admin/api/settings'],
      ['DELETE', '/admin/api/accounts/1'],
      ['PUT', '/admin/api/password'],
      ['POST', '/admin/api/failures/clear'],
      ['POST', '/admin/api/accounts/1/clear'],
      ['POST', '/admin/api/migrate'],
      ['POST', '/admin/api/restore/begin'],
      ['POST', '/admin/api/restore/chunk?id=x&first=1'],
      ['POST', '/admin/api/restore/commit'],
      ['POST', '/admin/api/restore/cancel'],
    ]) {
      expect((await t.call(method, path, { body: method === 'PUT' ? {} : undefined })).status, path).toBe(401);
    }
  });
});

// ---- 管理密码 ----

describe('改管理密码', () => {
  const NEXT = '新密码 12345';
  const change = (t: ReturnType<typeof setup>, current: unknown, next: unknown, ip?: string) =>
    t.call('PUT', '/admin/api/password', { body: { current, next }, headers: ip ? { 'cf-connecting-ip': ip } : undefined });

  it('成功：204 + 新 Cookie，旧 Cookie 失效，只认新密码，库里没有原文', async () => {
    const t = setup();
    await t.login();
    const old = t.cookie;
    const res = await change(t, ADMIN_PW, NEXT);
    expect(res.status).toBe(204);
    const set = res.headers.get('set-cookie') ?? '';
    expect(set).toMatch(/^__Host-es_admin=\d+\.[0-9a-f]{64}; Path=\/; Secure; HttpOnly; SameSite=Strict; Max-Age=43200$/);
    expect((await t.call('GET', '/admin/api/overview', { cookie: old })).status).toBe(401);
    t.setCookie(set.split(';')[0]);
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(200);

    const { value } = t.raw.prepare("SELECT value FROM settings WHERE key = 'admin_verifier'").get() as { value: string };
    expect(value).toMatch(/^[0-9a-f]{64}$/);
    expect((await t.login(ADMIN_PW)).status).toBe(401);
    expect((await t.login(NEXT)).status).toBe(204);
    // 概况里不带出来
    expect((await t.call('GET', '/admin/api/overview')).text).not.toContain(value);
    // 再改一次也行
    expect((await change(t, NEXT, 'third password')).status).toBe(204);
    expect((await t.login('third password')).status).toBe(204);
  });

  it('改过以后 ADMIN_PASSWORD 删掉也没关系；删掉库里那一行就退回 ADMIN_PASSWORD', async () => {
    const t = setup();
    await t.login();
    await change(t, ADMIN_PW, NEXT);
    t.config.adminPassword = undefined;
    expect((await t.login(NEXT)).status).toBe(204);
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(200);
    t.raw.exec("DELETE FROM settings WHERE key = 'admin_verifier'");
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(401);
    expect((await t.login(NEXT)).json.error).toBe('admin_disabled');
    t.config.adminPassword = ADMIN_PW;
    expect((await t.login(NEXT)).status).toBe(401);
    expect((await t.login(ADMIN_PW)).status).toBe(204);
  });

  it('当前密码不对：403 bad_password 并计数，10 次后对的也回 429', async () => {
    const t = setup();
    await t.login();
    for (let i = 0; i < 10; i++) {
      const res = await change(t, 'nope nope nope', NEXT, '203.0.113.9');
      expect(res.status).toBe(403);
      expect(res.json).toEqual({ error: 'bad_password', message: '当前密码不正确' });
    }
    const blocked = await change(t, ADMIN_PW, NEXT, '203.0.113.9');
    expect(blocked.status).toBe(429);
    expect(blocked.json).toEqual({ error: 'too_many_attempts', message: '登录失败次数过多，请 15 分钟后重试' });
    // 和登录算在一起
    expect((await t.login(ADMIN_PW, '203.0.113.9')).status).toBe(429);
    expect(t.raw.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 });
    expect((await change(t, ADMIN_PW, NEXT, '198.51.100.7')).status).toBe(204);
  });

  it('新密码的校验', async () => {
    const t = setup();
    await t.login();
    for (const [next, message] of [
      ['1234567', '管理密码过短：至少需要 8 个字符'],
      ['x'.repeat(257), '管理密码最多 256 个字符'],
      ['1234\u00075678', '管理密码不能包含控制字符'],
      ['', '请输入新密码'],
      [12345678, '请输入新密码'],
    ] as const) {
      const res = await change(t, ADMIN_PW, next);
      expect(res.status, String(next)).toBe(400);
      expect(res.json).toEqual({ error: 'invalid', message });
    }
    expect((await change(t, 5, NEXT)).status).toBe(400);
    expect(t.raw.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 });
    expect((await change(t, ADMIN_PW, '12345678')).status).toBe(204);
  });

  it('没有 settings 表：409 not_migrated，密码不变', async () => {
    const t = setup();
    t.raw.exec('DROP TABLE settings');
    await t.login();
    const res = await change(t, ADMIN_PW, NEXT);
    expect(res.status).toBe(409);
    expect(res.json).toEqual({ error: 'not_migrated', message: '请先在「服务」中升级数据库' });
    expect((await t.login(ADMIN_PW)).status).toBe(204);
  });

  it('保存“注册与空间”不影响管理密码；备份不带它', async () => {
    const t = setup();
    await t.login();
    await change(t, ADMIN_PW, NEXT);
    await t.login(NEXT);
    expect((await t.call('PUT', '/admin/api/settings', { body: { registration: 'open', quotaMb: 5 } })).status).toBe(204);
    const backup = await t.call('GET', '/admin/api/backup');
    expect(backup.status).toBe(200);
    expect(backup.text).toContain("'quota_mb'");
    expect(backup.text).not.toContain('admin_verifier');
    expect((await t.login(NEXT)).status).toBe(204);
  });
});

// ---- 登录锁定 ----

describe('登录锁定', () => {
  const fail = (t: ReturnType<typeof setup>, scope: string, network: string, n: number, at = START) => {
    const stmt = t.raw.prepare('INSERT INTO auth_failures (scope, network, at) VALUES (?1, ?2, ?3)');
    for (let i = 0; i < n; i++) stmt.run(scope, network, at);
  };
  const list = async (t: ReturnType<typeof setup>) =>
    (await t.call('GET', '/admin/api/overview')).json.failures as {
      scope: string;
      network: string;
      count: number;
      lastAt: number;
      locked: boolean;
    }[];
  const unlock = (t: ReturnType<typeof setup>, body: Body) => t.call('POST', '/admin/api/failures/clear', { body });

  it('按“对象 + 网络”合并，最近的在前，只算最近 15 分钟；这一对满 10 次算锁定', async () => {
    const t = setup();
    await t.login();
    fail(t, 'ops', '203.0.113.9', 9, START - 2000);
    fail(t, 'ops', '203.0.113.9', 1, START - 1000);
    fail(t, 'INVITE', '', 9, START - 500);
    fail(t, 'old', '198.51.100.7', 50, START - 15 * MIN);
    expect(await list(t)).toEqual([
      { scope: 'INVITE', network: '', count: 9, lastAt: START - 500, locked: false },
      { scope: 'ops', network: '203.0.113.9', count: 10, lastAt: START - 1000, locked: true },
    ]);
    expect((await unlock(t, { scope: 'ops', network: '203.0.113.9' })).status).toBe(204);
    expect((await unlock(t, { scope: 'INVITE', network: '' })).status).toBe(204);
    expect(await list(t)).toEqual([]);
  });

  it('网络合计满 30 次：这个网络的每一行都锁着；删掉这一对就够时不多删，不够就清掉整个网络', async () => {
    const t = setup();
    await t.login();
    for (let i = 0; i < 6; i++) fail(t, `u${i}`, '203.0.113.9', 5);
    fail(t, 'u0', '198.51.100.7', 5);
    const rows = await list(t);
    expect(rows).toHaveLength(7);
    for (const f of rows) expect(f.locked, f.network).toBe(f.network === '203.0.113.9');
    // 30 - 5 = 25 次，够了
    await unlock(t, { scope: 'u1', network: '203.0.113.9' });
    expect(await list(t)).toHaveLength(6);
    // 25 + 18 - 5 = 38 次，还锁着
    fail(t, 'u8', '203.0.113.9', 9);
    fail(t, 'u9', '203.0.113.9', 9);
    await unlock(t, { scope: 'u4', network: '203.0.113.9' });
    expect(await list(t)).toEqual([{ scope: 'u0', network: '198.51.100.7', count: 5, lastAt: START, locked: false }]);
  });

  it('对象合计满 100 次：解除以后这个对象不再锁着，别的对象不受影响', async () => {
    const t = setup();
    await t.login();
    for (let i = 0; i < 25; i++) fail(t, 'ops', `203.0.113.${i}`, 5);
    fail(t, 'dev', '203.0.113.1', 1);
    expect((await list(t)).filter((f) => f.locked)).toHaveLength(25);
    await unlock(t, { scope: 'ops', network: '203.0.113.1' });
    expect(await list(t)).toEqual([{ scope: 'dev', network: '203.0.113.1', count: 1, lastAt: START, locked: false }]);
  });

  it('最多 200 行；参数不对回 400', async () => {
    const t = setup();
    await t.login();
    for (let i = 0; i < 205; i++) fail(t, `u${i}`, `10.0.0.${i}`, 1, START - i);
    const rows = await list(t);
    expect(rows).toHaveLength(200);
    expect(rows[0].scope).toBe('u0');
    for (const body of [{}, { scope: 'ops' }, { scope: '', network: 'x' }, { scope: 1, network: 'x' }]) {
      expect((await unlock(t, body)).status).toBe(400);
    }
  });
});

// ---- 概况 ----

describe('概况', () => {
  it('返回运行环境、库大小、生效设置、全部账号和设备', async () => {
    const t = setup({ runtime: 'cloudflare', inviteCode: 'K7QM-2XPA-94RD', quotaBytes: 20 * MIB });
    const a = await t.register('ops', 1, { invite: 'K7QM-2XPA-94RD' });
    t.advance(1000);
    await t.userLogin('ops', 2);
    await t.push(a, [rec('x', START, { data: 'A'.repeat(12) }), rec('y', START, { deleted: true, data: 'AAAA' })]);
    t.advance(1000);
    await t.register('test', 3, { invite: 'K7QM-2XPA-94RD' });
    t.advance(1000);
    await t.register('empty', 4, { invite: 'K7QM-2XPA-94RD' });
    t.raw.exec("DELETE FROM sessions WHERE device_id = '0000000000000004'");
    await t.login();

    const res = await t.call('GET', '/admin/api/overview');
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    expect(res.json.dbBytes).toBeGreaterThan(0);
    expect({ ...res.json, dbBytes: 0 }).toEqual({
      runtime: 'cloudflare',
      dbBytes: 0,
      settings: { registration: 'invite', inviteCode: 'K7QM-2XPA-94RD', quotaMb: 20 },
      accounts: [
        {
          id: 1,
          name: 'ops',
          createdAt: START,
          usedBytes: 16,
          records: 2,
          lastSeenAt: START + 1000,
          devices: [
            { id: device(2).id, name: '设备 2', platform: 'macos', loginAt: START + 1000, lastSeenAt: START + 1000 },
            { id: device(1).id, name: '设备 1', platform: 'macos', loginAt: START, lastSeenAt: START },
          ],
        },
        {
          id: 2,
          name: 'test',
          createdAt: START + 2000,
          usedBytes: 0,
          records: 0,
          lastSeenAt: START + 2000,
          devices: [{ id: device(3).id, name: '设备 3', platform: 'macos', loginAt: START + 2000, lastSeenAt: START + 2000 }],
        },
        { id: 3, name: 'empty', createdAt: START + 3000, usedBytes: 0, records: 0, lastSeenAt: null, devices: [] },
      ],
      failures: [],
      service: { build: SERVICE_BUILD, schema: { current: 4, latest: 4 } },
    });
  });

  it('不传 runtime 当成 node', async () => {
    const t = setup();
    await t.login();
    const res = await t.call('GET', '/admin/api/overview');
    expect(res.json.runtime).toBe('node');
    expect(res.json.accounts).toEqual([]);
    expect(res.json.settings).toEqual({ registration: 'open', inviteCode: '', quotaMb: 50 });
  });
});

// ---- 注册与空间 ----

describe('改设置', () => {
  it('从 INVITE_CODE 迁到数据库：保存后以库里的为准，邀请码在库里是密文', async () => {
    const t = setup({ inviteCode: 'env-code' });
    expect((await t.call('GET', '/v1/info')).json.registration).toBe('invite');
    await t.register('first', 1, { invite: 'env-code' });
    await t.login();

    const put = await t.call('PUT', '/admin/api/settings', { body: { registration: 'invite', inviteCode: '  NEW1-CODE-2345 ', quotaMb: 1 } });
    expect(put.status).toBe(204);
    const wrong = await t.call('POST', '/v1/register', { body: registration('second', 2, { invite: 'env-code' }) });
    expect(wrong.json.error).toBe('bad_invite');
    await t.register('second', 2, { invite: 'NEW1-CODE-2345' });

    const rows = t.raw.prepare('SELECT key, value FROM settings ORDER BY key').all() as { key: string; value: string }[];
    expect(rows.map((r) => r.key)).toEqual(['invite_code', 'quota_mb', 'registration']);
    const sealed = rows[0].value;
    expect(sealed).not.toContain('NEW1');
    expect(atob(sealed)).not.toContain('NEW1');
    // 12 字节 IV + 14 字节密文 + 16 字节标签
    expect(atob(sealed).length).toBe(12 + 14 + 16);
    expect(await openInvite(PEPPER, sealed)).toBe('NEW1-CODE-2345');
    expect(await openInvite(`${PEPPER}-other`, sealed)).toBeNull();

    // INVITE_CODE 删掉也没关系
    t.config.inviteCode = undefined;
    const ov = await t.call('GET', '/admin/api/overview');
    expect(ov.json.settings).toEqual({ registration: 'invite', inviteCode: 'NEW1-CODE-2345', quotaMb: 1 });
    expect((await t.call('GET', '/v1/info')).json.registration).toBe('invite');
  });

  it('空间上限：推送和 /v1/account 按新设置走', async () => {
    const t = setup();
    const a = await t.register('ops');
    await t.login();
    expect((await t.call('PUT', '/admin/api/settings', { body: { registration: 'open', quotaMb: 1 } })).status).toBe(204);
    expect((await t.call('GET', '/v1/account', { token: a })).json.quota).toEqual({ bytes: MIB });
    const big = Array.from({ length: 17 }, (_, i) => rec(`big${i}`, START, { data: 'A'.repeat(64 * 1024) }));
    const over = await t.push(a, big);
    expect(over.status).toBe(413);
    expect(over.json.error).toBe('quota_exceeded');
    expect((await t.push(a, big.slice(0, 16))).status).toBe(200);

    expect((await t.call('PUT', '/admin/api/settings', { body: { registration: 'open', quotaMb: 2 } })).status).toBe(204);
    expect((await t.push(a, big.slice(16))).status).toBe(200);
  });

  it('切到开放、关闭注册时邀请码保留（包括来自 INVITE_CODE 的），切回来还在', async () => {
    const t = setup({ inviteCode: 'env-code' });
    await t.login();
    expect((await t.call('PUT', '/admin/api/settings', { body: { registration: 'open', inviteCode: 'ignored', quotaMb: 50 } })).status).toBe(204);
    expect((await t.call('GET', '/v1/info')).json.registration).toBe('open');
    await t.register('anyone', 1);
    t.config.inviteCode = undefined;
    expect((await t.call('GET', '/admin/api/overview')).json.settings.inviteCode).toBe('env-code');

    expect((await t.call('PUT', '/admin/api/settings', { body: { registration: 'closed', quotaMb: 50 } })).status).toBe(204);
    expect((await t.call('GET', '/v1/info')).json.registration).toBe('closed');
    const closed = await t.call('POST', '/v1/register', { body: registration('late', 2) });
    expect(closed.json.error).toBe('registration_closed');
    expect((await t.call('GET', '/admin/api/overview')).json.settings).toEqual({
      registration: 'closed',
      inviteCode: 'env-code',
      quotaMb: 50,
    });
  });

  it('校验', async () => {
    const t = setup();
    await t.login();
    const cases: [Record<string, unknown>, string][] = [
      [{ registration: 'maybe', quotaMb: 50 }, '注册方式不正确'],
      [{ quotaMb: 50 }, '注册方式不正确'],
      [{ registration: 'invite', quotaMb: 50 }, '请输入邀请码'],
      [{ registration: 'invite', inviteCode: '   ', quotaMb: 50 }, '请输入邀请码'],
      [{ registration: 'invite', inviteCode: 7, quotaMb: 50 }, '请输入邀请码'],
      [{ registration: 'invite', inviteCode: 'x'.repeat(65), quotaMb: 50 }, '邀请码最多 64 个字符'],
      [{ registration: 'invite', inviteCode: 'a\u0007b', quotaMb: 50 }, '邀请码不能包含控制字符'],
      [{ registration: 'open', quotaMb: 0 }, '空间上限必须是 1 到 10240 之间的整数'],
      [{ registration: 'open', quotaMb: 10241 }, '空间上限必须是 1 到 10240 之间的整数'],
      [{ registration: 'open', quotaMb: 1.5 }, '空间上限必须是 1 到 10240 之间的整数'],
      [{ registration: 'open', quotaMb: '50' }, '空间上限必须是 1 到 10240 之间的整数'],
      [{ registration: 'open' }, '空间上限必须是 1 到 10240 之间的整数'],
    ];
    for (const [body, message] of cases) {
      const res = await t.call('PUT', '/admin/api/settings', { body });
      expect(res.status, JSON.stringify(body)).toBe(400);
      expect(res.json).toEqual({ error: 'invalid', message });
    }
    expect(t.raw.prepare('SELECT COUNT(*) AS n FROM settings').get()).toEqual({ n: 0 });
    // 边界上的合法值：64 个字符（按字符算）、1 和 10240
    const edge = { registration: 'invite', inviteCode: '码'.repeat(64), quotaMb: 10240 };
    expect((await t.call('PUT', '/admin/api/settings', { body: edge })).status).toBe(204);
    expect((await t.call('PUT', '/admin/api/settings', { body: { registration: 'open', quotaMb: 1 } })).status).toBe(204);
  });

  it('还没跑 0002 迁移的库：照常按环境变量工作，保存时报 not_migrated', async () => {
    const t = setup({ inviteCode: 'env-code' });
    t.raw.exec('DROP TABLE settings');
    expect((await t.call('GET', '/v1/info')).json.registration).toBe('invite');
    const a = await t.register('ops', 1, { invite: 'env-code' });
    expect((await t.push(a, [rec('x', START)])).status).toBe(200);
    await t.login();
    expect((await t.call('GET', '/admin/api/overview')).status).toBe(200);
    const res = await t.call('PUT', '/admin/api/settings', { body: { registration: 'open', quotaMb: 50 } });
    expect(res.status).toBe(500);
    expect(res.json).toEqual({ error: 'not_migrated', message: '无法保存设置：数据库缺少 settings 表，请先按部署文档执行数据库迁移' });
    expect((await t.call('GET', '/admin/api/backup')).status).toBe(200);
  });

  it('库里的邀请码解不开（换了 PEPPER）：需要邀请码时谁都注册不了', async () => {
    const spy = vi.spyOn(console, 'error').mockImplementation(() => {});
    const t = setup();
    await t.login();
    await t.call('PUT', '/admin/api/settings', { body: { registration: 'invite', inviteCode: 'secret', quotaMb: 50 } });
    t.raw.prepare("UPDATE settings SET value = ?1 WHERE key = 'invite_code'").run(btoa('x'.repeat(40)));
    for (const invite of ['secret', '', undefined]) {
      const res = await t.call('POST', '/v1/register', { body: registration('ops', 1, { invite }) });
      expect(res.json.error).toBe('bad_invite');
    }
    expect(JSON.stringify(spy.mock.calls)).toContain('无法解密数据库中的邀请码');
  });
});

// ---- 删账号、移除设备 ----

describe('删账号、移除设备', () => {
  it('删账号：记录、会话、登录失败记录、账号本身都删掉，别的账号不受影响', async () => {
    const t = setup();
    const a = await t.register('ops', 1);
    const b = await t.register('dev', 2);
    await t.push(a, [rec('x', START), rec('y', START)]);
    await t.push(b, [rec('z', START)]);
    await t.call('POST', '/v1/login', { body: { account: 'ops', authKey: authKey(9), device: device(3) } });
    await t.call('POST', '/v1/login', { body: { account: 'dev', authKey: authKey(9), device: device(3) } });
    await t.login();

    expect((await t.call('DELETE', '/admin/api/accounts/1')).status).toBe(204);
    expect((await t.call('GET', '/v1/account', { token: a })).status).toBe(401);
    const count = (sql: string) => (t.raw.prepare(sql).get() as { n: number }).n;
    expect(count('SELECT COUNT(*) AS n FROM records WHERE account_id = 1')).toBe(0);
    expect(count('SELECT COUNT(*) AS n FROM sessions WHERE account_id = 1')).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM auth_failures WHERE scope = 'ops'")).toBe(0);
    expect(count("SELECT COUNT(*) AS n FROM auth_failures WHERE scope = 'dev'")).toBe(1);
    expect(count('SELECT COUNT(*) AS n FROM accounts')).toBe(1);
    expect((await t.call('GET', '/v1/records', { token: b })).json.records).toHaveLength(1);
    // 删掉以后可以重新注册同名账号
    await t.register('ops', 1);

    // 不存在的账号也是 204；标识不对是 400
    expect((await t.call('DELETE', '/admin/api/accounts/999')).status).toBe(204);
    for (const id of ['0', 'abc', '1.5', '-1', '01']) {
      expect((await t.call('DELETE', `/admin/api/accounts/${id}`)).status, id).toBe(400);
    }
  });

  it('清空账号：记录、会话删掉，序号和空间归零，账号保留，别的账号不受影响', async () => {
    const t = setup();
    const a = await t.register('ops', 1);
    const b = await t.register('dev', 2);
    await t.push(a, [rec('x', START), rec('y', START)]);
    await t.push(b, [rec('z', START)]);
    await t.login();
    expect((await t.call('POST', '/admin/api/accounts/1/clear')).status).toBe(204);
    expect((await t.call('GET', '/v1/account', { token: a })).status).toBe(401);
    const { accounts } = (await t.call('GET', '/admin/api/overview')).json;
    expect(accounts[0]).toMatchObject({ name: 'ops', records: 0, usedBytes: 0, devices: [] });
    expect(accounts[1]).toMatchObject({ name: 'dev', records: 1 });
    expect(t.raw.prepare('SELECT seq FROM accounts WHERE id = 1').get()).toEqual({ seq: 0 });
    // 原来的同步密码照样能登录
    expect((await t.userLogin('ops', 1)).status).toBe(200);
    expect((await t.call('POST', '/admin/api/accounts/999/clear')).status).toBe(204);
    expect((await t.call('POST', '/admin/api/accounts/abc/clear')).status).toBe(400);
  });

  it('移除设备：只吊销那台设备在这个账号下的令牌', async () => {
    const t = setup();
    const a1 = await t.register('ops', 1);
    const a2 = (await t.userLogin('ops', 2)).json.token as string;
    const b2 = await t.register('dev', 2);
    await t.login();

    expect((await t.call('DELETE', `/admin/api/accounts/1/devices/${device(2).id}`)).status).toBe(204);
    expect((await t.call('GET', '/v1/account', { token: a2 })).status).toBe(401);
    expect((await t.call('GET', '/v1/account', { token: a1 })).status).toBe(200);
    // 另一个账号里同一个设备 id 的令牌不受影响
    expect((await t.call('GET', '/v1/account', { token: b2 })).status).toBe(200);
    const ov = await t.call('GET', '/admin/api/overview');
    expect(ov.json.accounts[0].devices.map((d: { id: string }) => d.id)).toEqual([device(1).id]);

    expect((await t.call('DELETE', '/admin/api/accounts/1/devices/XYZ')).status).toBe(400);
  });
});

// ---- 备份 ----

describe('备份', () => {
  async function fill(t: ReturnType<typeof setup>) {
    const a = await t.register("o'neil", 1);
    await t.call('PATCH', '/v1/device', { token: a, body: { name: "Bob's MacBook --; DROP TABLE accounts" } });
    t.advance(1000);
    await t.userLogin("o'neil", 2);
    const b = await t.register('运维', 3);
    await t.push(a, [rec('s1', START), rec('s2', START, { deleted: true, data: 'AAAA' }), { ...rec('k1', START), collection: 'known-host' }]);
    await t.push(b, [rec('s1', START, { data: 'BBBB' })]);
    await t.push(a, [rec('s1', START + 1)]);
    await t.login();
    await t.call('PUT', '/admin/api/settings', { body: { registration: 'invite', inviteCode: 'PLAIN-INVITE', quotaMb: 64 } });
    await t.call('POST', '/v1/login', { body: { account: '运维', authKey: authKey(9), device: device(4) } });
  }

  const dump = (db: DatabaseSync) =>
    Object.fromEntries(
      [
        ['accounts', 'id'],
        ['sessions', 'token_hash'],
        ['records', 'account_id, collection, id'],
        ['settings', 'key'],
      ].map(([table, order]) => [table, db.prepare(`SELECT * FROM ${table} ORDER BY ${order}`).all()]),
    );

  it('四张表的全部行写成 SQL，导回一个空库以后数据一致、还能登录和同步', async () => {
    const t = setup();
    await fill(t);
    const res = await t.call('GET', '/admin/api/backup');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('text/plain; charset=utf-8');
    expect(res.headers.get('cache-control')).toBe('no-store');

    const lines = res.text.split('\n');
    expect(lines[0]).toBe('-- EverShell 同步服务备份');
    // fill() 里拨过 1 秒
    expect(res.text).toContain('-- 生成时间：2026-11-23 06:32:01 UTC');
    expect(res.text).toContain(`-- 表结构版本：${SCHEMA_VERSION}`);
    expect(res.text).toContain('npx wrangler d1 execute evershell-sync --remote --file=');
    expect(res.text).not.toContain('PLAIN-INVITE');
    expect(res.text).not.toContain('auth_failures');
    expect(res.text).not.toContain('login_failures');

    const restored = new DatabaseSync(':memory:');
    sqliteStore(restored);
    restored.exec(res.text);
    expect(dump(restored)).toEqual(dump(t.raw));
    expect((dump(restored).records as unknown[]).length).toBe(4);

    // 换上恢复出来的库，账号、邀请码、令牌都照常能用
    const { store } = sqliteStore(restored);
    const app = createApp(() => ({ ok: true, deps: { store, config: t.config, now: () => START + 5000 } }));
    const loginRes = await app.request('/v1/login', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ account: "o'neil", authKey: authKey(1), device: device(1) }),
    });
    expect(loginRes.status).toBe(200);
    const token = ((await loginRes.json()) as { token: string }).token;
    const pulled = await app.request('/v1/records', { headers: { authorization: `Bearer ${token}` } });
    const body = (await pulled.json()) as { records: unknown[]; seq: number };
    expect(body.records).toHaveLength(3);
    expect(body.seq).toBe(4);
    const reg = await app.request('/v1/register', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(registration('new', 5, { invite: 'PLAIN-INVITE' })),
    });
    expect(reg.status).toBe(201);
  });

  it('文本里有控制字符时用十六进制写，导回来不变', async () => {
    const t = setup();
    await t.register('ops', 1);
    t.raw.exec("UPDATE sessions SET device_name = 'line1' || char(10) || 'line2' || char(0) || 'x'");
    await t.login();
    const res = await t.call('GET', '/admin/api/backup');
    expect(res.text).toContain("CAST(X'");
    const restored = new DatabaseSync(':memory:');
    sqliteStore(restored);
    restored.exec(res.text);
    expect(restored.prepare('SELECT device_name FROM sessions').all()).toEqual(t.raw.prepare('SELECT device_name FROM sessions').all());
  });

  it('生成备份期间账号的序号对不上时，导回后按记录校正', async () => {
    const t = setup();
    const a = await t.register('ops', 1);
    await t.push(a, [rec('x', START, { data: 'AAAAAAAA' })]);
    await t.login();
    // 模拟“先读了账号，之后又推上来一条”：把库里的 seq、used_bytes 改小，备份文件里的账号行就是旧的
    t.raw.exec("INSERT INTO records VALUES (1, 'server', 'late', '" + hlc(START + 9) + "', 0, 'AAAA', 4, 2)");
    const res = await t.call('GET', '/admin/api/backup');
    const restored = new DatabaseSync(':memory:');
    sqliteStore(restored);
    restored.exec(res.text);
    expect(restored.prepare('SELECT seq, used_bytes FROM accounts').get()).toEqual({ seq: 2, used_bytes: 12 });
  });

  it('records 超过 40 页（8000 条）回 413 backup_too_large，正好 8000 条可以', async () => {
    const t = setup();
    await t.register('ops', 1);
    await t.login();
    const insert = (from: number, to: number) =>
      t.raw.exec(`WITH RECURSIVE n(i) AS (SELECT ${from} UNION ALL SELECT i + 1 FROM n WHERE i < ${to})
        INSERT INTO records SELECT 1, 'server', printf('r%05d', i), '${hlc(START)}', 0, 'AAAA', 4, i FROM n`);
    insert(1, 8000);
    const ok = await t.call('GET', '/admin/api/backup');
    expect(ok.status).toBe(200);
    expect(ok.text.match(/^INSERT INTO records /gm)).toHaveLength(8000);
    insert(8001, 8001);
    const res = await t.call('GET', '/admin/api/backup');
    expect(res.status).toBe(413);
    expect(res.json).toEqual({
      error: 'backup_too_large',
      message: '数据过多，无法在网页中生成备份，请使用命令行导出（见部署文档）',
    });
  });

  it('页数、数据量的上限可以调小（测试用），超过同样回 413', async () => {
    const t = setup({ backupMaxPages: 1, backupMaxBytes: 100 });
    const a = await t.register('ops', 1);
    await t.login();
    await t.push(a, [rec('a', START, { data: 'A'.repeat(96) })]);
    expect((await t.call('GET', '/admin/api/backup')).status).toBe(200);
    await t.push(a, [rec('b', START, { data: 'A'.repeat(8) })]);
    expect((await t.call('GET', '/admin/api/backup')).status).toBe(413);
  });

  it('表结构版本和最新的迁移文件对得上', () => {
    const files = readdirSync(new URL('../migrations/', import.meta.url)).filter((f) => f.endsWith('.sql')).sort();
    expect(files[files.length - 1].slice(0, 4)).toBe(SCHEMA_VERSION);
  });
});

// ---- 页面 ----

describe('页面', () => {
  it('/admin、样式、脚本：类型对，带安全头，不带 CORS 头', async () => {
    const t = setup();
    for (const [path, type, body] of [
      ['/admin', 'text/html; charset=utf-8', ADMIN_HTML],
      ['/admin/', 'text/html; charset=utf-8', ADMIN_HTML],
      ['/admin/admin.css', 'text/css; charset=utf-8', ADMIN_CSS],
      ['/admin/admin.js', 'text/javascript; charset=utf-8', ADMIN_JS],
    ]) {
      const res = await t.call('GET', path, { headers: { origin: 'https://evil.example' }, cookie: null });
      expect(res.status, path).toBe(200);
      expect(res.headers.get('content-type')).toBe(type);
      expect(res.text).toBe(body);
      expect(res.headers.get('content-security-policy')).toBe(ADMIN_CSP);
      expect(res.headers.get('x-content-type-options')).toBe('nosniff');
      expect(res.headers.get('referrer-policy')).toBe('no-referrer');
      expect(res.headers.get('cache-control')).toBe('no-store');
      expect(res.headers.get('access-control-allow-origin')).toBeNull();
    }
    expect(ADMIN_CSP).toBe(
      "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'",
    );
  });

  it('后台接口不回 CORS 头，预检也不放行；/v1 照旧', async () => {
    const t = setup();
    const pre = await t.app.request('/admin/api/login', {
      method: 'OPTIONS',
      headers: { origin: 'https://evil.example', 'access-control-request-method': 'POST', 'access-control-request-headers': 'x-evershell-admin' },
    });
    expect(pre.headers.get('access-control-allow-origin')).toBeNull();
    expect(pre.headers.get('access-control-allow-headers')).toBeNull();
    const login = await t.call('POST', '/admin/api/login', { body: { password: ADMIN_PW }, headers: { origin: 'https://evil.example' } });
    expect(login.headers.get('access-control-allow-origin')).toBeNull();
    const unknown = await t.call('GET', '/admin/api/nothing', { headers: { origin: 'https://evil.example' } });
    expect(unknown.headers.get('access-control-allow-origin')).toBeNull();
    expect(unknown.headers.get('cache-control')).toBe('no-store');

    const v1 = await t.call('GET', '/v1/info', { headers: { origin: 'https://evil.example' } });
    expect(v1.headers.get('access-control-allow-origin')).toBe('*');
    expect(v1.headers.get('content-security-policy')).toBeNull();
  });

  it('页面没有内联脚本和样式（CSP 不放行），脚本能解析，不拼 HTML', () => {
    expect(ADMIN_HTML).not.toMatch(/<script>|<script(?![^>]*\ssrc=)[^>]*>|\sstyle=|\son[a-z]+=/i);
    expect(ADMIN_HTML).toContain('<script src="/admin/admin.js" defer></script>');
    expect(ADMIN_HTML).toContain('<link rel="stylesheet" href="/admin/admin.css">');
    expect(() => new Function(ADMIN_JS)).not.toThrow();
    expect(ADMIN_JS).not.toContain('inner' + 'HTML');
    expect(ADMIN_JS).not.toContain('outer' + 'HTML');
    expect(ADMIN_JS).not.toContain('insertAdjacentHTML');
    expect(ADMIN_JS).not.toContain('document.write');
    expect(ADMIN_JS).not.toContain('eval(');
    // 反斜杠原样保留（String.raw），正则没被吃掉
    expect(ADMIN_JS).toContain('/^\\d{1,5}$/');
  });

  it('文案照设计稿', () => {
    for (const text of [
      '管理密码在部署同步服务时设置，与各账号的同步密码无关。',
      '登录锁定',
      '备份与恢复',
      '管理密码',
      '恢复备份…',
      '升级数据库…',
      '至少 8 个字符',
      '备份文件包含全部账号的数据，可用于恢复本服务。数据保持加密状态，服务器无法读取内容。',
      'Cloudflare 另外自动保留最近 30 天的恢复点，可恢复到其中任一时间。恢复方法见部署文档。',
      '备份文件中有账号名、设备名和同步时间，请妥善保管。',
      '暂无账号',
      '该账号暂无已登录的设备',
    ]) {
      expect(ADMIN_HTML).toContain(text);
    }
    expect(ADMIN_HTML).not.toContain('迁移');
    // 2026-12-23 起少写说明
    expect(ADMIN_HTML).not.toContain('单击账号查看其设备');
    expect(ADMIN_HTML).not.toContain('修改邀请码不影响已注册的账号。');
    for (const text of [
      '任何知道服务器地址的人均可注册账号。',
      '该设备将退出云同步，重新登录后才能继续同步。该设备上已有的数据不会被删除。',
      '各设备本机的数据保留。该操作无法撤销，如需留存，请先下载备份。',
      '正在生成备份…',
    ]) {
      expect(ADMIN_JS).toContain(text);
    }
  });
});
