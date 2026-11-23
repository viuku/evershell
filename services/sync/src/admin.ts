// 同步服务的网页管理后台（docs/specs/sync-admin.md「管理后台」）：页面在 /admin，接口在 /admin/api/*。
//
// 登录状态不存库：Cookie 里是“到期时间.签名”，签名的钥匙由 PEPPER 和 ADMIN_PASSWORD 一起派生，
// 换了管理密码旧 Cookie 全部失效。防跨站：Cookie 是 SameSite=Strict，除 GET 以外还要求
// x-evershell-admin 请求头（别的网站带不上，要预检，而后台不回 CORS 头）。
// 后台能看到的只有数据库里本来就有的元数据，看不到任何同步内容：服务器没有钥匙。

import type { Context, Hono, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { ADMIN_CSS, ADMIN_HTML, ADMIN_JS } from './admin/page.ts';
import type { AppEnv, Config } from './app.ts';
import { buildBackup } from './backup.ts';
import {
  CONTROL,
  DEVICE_ID,
  fail,
  hmac,
  hmacWith,
  invalid,
  LOGIN_MAX_FAILURES,
  LOGIN_WINDOW,
  MSG_TOO_MANY_ATTEMPTS,
  MSG_UNAUTHORIZED,
  readJson,
  sameSecret,
  sameText,
  toHex,
} from './common.ts';
import { INVITE_MAX, loadSettings, QUOTA_MB_MAX, saveSettings, type Registration } from './settings.ts';

export const ADMIN_COOKIE = '__Host-es_admin';
export const ADMIN_TTL = 12 * 60 * 60 * 1000;
export const ADMIN_PASSWORD_MIN = 12;
/** login_failures 里后台登录的账号名。普通账号一律转小写，撞不上 */
export const ADMIN_ACCOUNT = 'ADMIN';

const MAX_BODY = 64 * 1024;

export const ADMIN_CSP =
  "default-src 'none'; script-src 'self'; style-src 'self'; connect-src 'self'; img-src 'self'; " +
  "form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const MSG = {
  disabled: '未启用管理后台：请先设置管理密码，方法见部署文档',
  tooShort: `管理密码过短：至少需要 ${ADMIN_PASSWORD_MIN} 个字符`,
  badPassword: '管理密码不正确',
  forbidden: '请求被拒绝：缺少管理后台的请求头',
  backupTooLarge: '数据过多，无法在网页中生成备份，请使用命令行导出（见部署文档）',
  notMigrated: '无法保存设置：数据库缺少 settings 表，请先按部署文档执行数据库迁移',
};

export type AdminState = { ok: true; password: string } | { ok: false; reason: 'unset' | 'short' };

/** 管理密码不设、或不足 12 个字符时后台关闭 */
export function adminState(config: Config): AdminState {
  const pw = config.adminPassword ?? '';
  if (pw === '') return { ok: false, reason: 'unset' };
  if ([...pw].length < ADMIN_PASSWORD_MIN) return { ok: false, reason: 'short' };
  return { ok: true, password: pw };
}

/** 页面和接口都加的头。CSP 对 JSON、CSS、JS 也无害，一起加上省得漏 */
export const adminHeaders: MiddlewareHandler<AppEnv> = async (c, next) => {
  await next();
  c.header('cache-control', 'no-store');
  c.header('x-content-type-options', 'nosniff');
  c.header('referrer-policy', 'no-referrer');
  c.header('content-security-policy', ADMIN_CSP);
};

// ---- 登录 Cookie ----

async function signature(pepper: string, password: string, expires: number): Promise<string> {
  const key = await hmac(pepper, `evershell/sync/v1/admin\0${password}`);
  return toHex(await hmacWith(key, `admin\0${expires}`));
}

async function validCookie(c: Context<AppEnv>, password: string, now: number): Promise<boolean> {
  const value = readCookie(c.req.header('cookie'), ADMIN_COOKIE);
  const m = value === null ? null : /^(\d{1,15})\.([0-9a-f]{64})$/.exec(value);
  if (!m) return false;
  const expires = Number(m[1]);
  // 到期时间是签过名的，改不了；比现在晚 12 小时以上的只可能来自时钟被拨回去之前，也不认
  if (expires <= now || expires > now + ADMIN_TTL) return false;
  return sameText(await signature(c.var.deps.config.pepper, password, expires), m[2]);
}

function readCookie(header: string | undefined, name: string): string | null {
  if (!header) return null;
  for (const part of header.split(';')) {
    const i = part.indexOf('=');
    if (i > 0 && part.slice(0, i).trim() === name) return part.slice(i + 1).trim();
  }
  return null;
}

const cookie = (value: string, maxAge: number) =>
  `${ADMIN_COOKIE}=${value}; Path=/; Secure; HttpOnly; SameSite=Strict; Max-Age=${maxAge}`;

// ---- 设置的校验 ----

function parseSettings(body: Record<string, unknown>): { registration: Registration; inviteCode: string; quotaMb: number } {
  const { registration, inviteCode, quotaMb } = body;
  if (registration !== 'invite' && registration !== 'open' && registration !== 'closed') return invalid('注册方式不正确');
  let code = '';
  if (registration === 'invite') {
    code = typeof inviteCode === 'string' ? inviteCode.trim() : '';
    if (code === '') invalid('请输入邀请码');
    if ([...code].length > INVITE_MAX) invalid(`邀请码最多 ${INVITE_MAX} 个字符`);
    if (CONTROL.test(code)) invalid('邀请码不能包含控制字符');
  }
  if (typeof quotaMb !== 'number' || !Number.isInteger(quotaMb) || quotaMb < 1 || quotaMb > QUOTA_MB_MAX) {
    invalid(`空间上限必须是 1 到 ${QUOTA_MB_MAX} 之间的整数`);
  }
  return { registration, inviteCode: code, quotaMb: quotaMb as number };
}

function parseAccountId(raw: string): number {
  return /^[1-9]\d{0,14}$/.test(raw) ? Number(raw) : invalid('账号标识格式不正确');
}

// ---- 路由 ----

export function registerAdmin(app: Hono<AppEnv>, now: (c: Context<AppEnv>) => number) {
  const page = (body: string, type: string) => (c: Context<AppEnv>) =>
    c.body(body, 200, { 'content-type': `${type}; charset=utf-8` });
  app.get('/admin', page(ADMIN_HTML, 'text/html'));
  app.get('/admin/', page(ADMIN_HTML, 'text/html'));
  app.get('/admin/admin.css', page(ADMIN_CSS, 'text/css'));
  app.get('/admin/admin.js', page(ADMIN_JS, 'text/javascript'));

  app.use('/admin/api/*', bodyLimit({ maxSize: MAX_BODY, onError: (c) => c.json({ error: 'invalid', message: '请求内容过大：单次最多 64 KB' }, 413) }));

  // 防跨站请求：除了 GET 都要带这个头
  app.use('/admin/api/*', async (c, next) => {
    if (c.req.method !== 'GET' && c.req.method !== 'HEAD' && c.req.header('x-evershell-admin') !== '1') {
      fail(403, 'forbidden', MSG.forbidden);
    }
    await next();
  });

  // 除了登录都要登录 Cookie；后台关着时谁的 Cookie 都不认
  app.use('/admin/api/*', async (c, next) => {
    if (c.req.path === '/admin/api/login') return next();
    const state = adminState(c.var.deps.config);
    if (!state.ok || !(await validCookie(c, state.password, now(c)))) fail(401, 'unauthorized', MSG_UNAUTHORIZED);
    await next();
  });

  app.post('/admin/api/login', async (c) => {
    const { store, config } = c.var.deps;
    const body = await readJson(c);
    if (typeof body.password !== 'string') invalid('请输入管理密码');
    const state = adminState(config);
    if (!state.ok) return fail(403, 'admin_disabled', state.reason === 'short' ? MSG.tooShort : MSG.disabled);
    const t = now(c);
    if ((await store.countLoginFailures(ADMIN_ACCOUNT, t - LOGIN_WINDOW)) >= LOGIN_MAX_FAILURES) {
      fail(429, 'too_many_attempts', MSG_TOO_MANY_ATTEMPTS);
    }
    if (!(await sameSecret(body.password as string, state.password))) {
      await store.addLoginFailure(ADMIN_ACCOUNT, t, t - LOGIN_WINDOW);
      return fail(401, 'bad_password', MSG.badPassword);
    }
    await store.clearLoginFailures(ADMIN_ACCOUNT);
    const expires = t + ADMIN_TTL;
    const sig = await signature(config.pepper, state.password, expires);
    c.header('set-cookie', cookie(`${expires}.${sig}`, ADMIN_TTL / 1000));
    return c.body(null, 204);
  });

  // 不存库，退出只是让浏览器删掉 Cookie
  app.post('/admin/api/logout', (c) => {
    c.header('set-cookie', cookie('', 0));
    return c.body(null, 204);
  });

  app.get('/admin/api/overview', async (c) => {
    const { store, config, runtime } = c.var.deps;
    const [settings, accounts, dbBytes] = await Promise.all([loadSettings(store, config), store.adminAccounts(), store.dbBytes()]);
    return c.json({
      runtime: runtime ?? 'node',
      dbBytes,
      settings: { registration: settings.registration, inviteCode: settings.inviteCode, quotaMb: settings.quotaMb },
      accounts: accounts.map((a) => ({
        ...a,
        lastSeenAt: a.devices.length ? Math.max(...a.devices.map((d) => d.lastSeenAt)) : null,
      })),
    });
  });

  app.put('/admin/api/settings', async (c) => {
    const { store, config } = c.var.deps;
    const next = parseSettings(await readJson(c));
    if (!(await saveSettings(store, config, next))) fail(500, 'not_migrated', MSG.notMigrated);
    return c.body(null, 204);
  });

  app.delete('/admin/api/accounts/:id', async (c) => {
    // 账号不存在也回 204：结果一样
    await c.var.deps.store.deleteAccount(parseAccountId(c.req.param('id')));
    return c.body(null, 204);
  });

  app.delete('/admin/api/accounts/:id/devices/:deviceId', async (c) => {
    const id = parseAccountId(c.req.param('id'));
    const deviceId = c.req.param('deviceId');
    if (!DEVICE_ID.test(deviceId)) invalid('设备标识格式不正确');
    await c.var.deps.store.deleteDeviceSessions(id, deviceId);
    return c.body(null, 204);
  });

  app.get('/admin/api/backup', async (c) => {
    const { store, backupMaxPages, backupMaxBytes } = c.var.deps;
    const result = await buildBackup(store, { now: now(c), maxPages: backupMaxPages, maxBytes: backupMaxBytes });
    if (!result.ok) return fail(413, 'backup_too_large', MSG.backupTooLarge);
    return c.body(result.text, 200, { 'content-type': 'text/plain; charset=utf-8' });
  });
}
