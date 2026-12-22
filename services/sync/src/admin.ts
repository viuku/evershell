// 同步服务的网页管理后台（docs/specs/sync-admin.md「管理后台」）：页面在 /admin，接口在 /admin/api/*。
//
// 登录状态不存库：Cookie 里是“到期时间.签名”，签名的钥匙由 PEPPER 和管理密码的校验值一起派生，
// 换了管理密码（环境变量里的，或者在页面上改的）旧 Cookie 全部失效。防跨站：Cookie 是 SameSite=Strict，除 GET 以外还要求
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
  MSG_TOO_MANY_ATTEMPTS,
  MSG_UNAUTHORIZED,
  readJson,
  sameText,
  SERVICE_BUILD,
  toHex,
} from './common.ts';
import { checkFailures, FAIL_WINDOW, isLocked, networkOf, recordFailure, SCOPE_ADMIN, unlock } from './limit.ts';
import { LATEST_SCHEMA } from './migrations.ts';
import { parseBackupLines, RESTORE_MAX_LINES, RESTORE_MAX_RECORDS } from './restore.ts';
import {
  adminVerifier,
  INVITE_MAX,
  loadAdminVerifier,
  loadSettings,
  QUOTA_MB_MAX,
  saveAdminVerifier,
  saveSettings,
  type Registration,
} from './settings.ts';
import type { Store } from './store.ts';

export const ADMIN_COOKIE = '__Host-es_admin';
export const ADMIN_TTL = 12 * 60 * 60 * 1000;
export const ADMIN_PASSWORD_MIN = 8;
const ADMIN_PASSWORD_MAX = 256;

const MAX_BODY_KB = 64;
/** 恢复备份的接口要传备份文件的内容，单独放宽 */
const RESTORE_MAX_BODY_KB = 512;
const RESTORE_PATH = '/admin/api/restore/';
/** 登录锁定列表最多给这么多行 */
const FAILURES_MAX = 200;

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
  upgradeFirst: '请先在「服务」中升级数据库',
  badCurrent: '当前密码不正确',
  restoreReplaced: '恢复已被另一次操作取代，请重新开始',
  restoreTooLarge: '备份过大，无法在网页中恢复，请使用命令行恢复（见部署文档）',
  restoreOrphan: '备份内容不完整：存在不属于任何账号的数据',
  restoreDuplicate: '备份内容不正确：存在重复的数据',
};

/** verifier 是现在生效的管理密码的校验值（settings.ts 的 adminVerifier） */
export type AdminState = { ok: true; verifier: string } | { ok: false; reason: 'unset' | 'short' };

/**
 * 在页面上改过管理密码就只认库里的，ADMIN_PASSWORD 不再起作用；没改过用 ADMIN_PASSWORD，
 * 不设或不足 8 个字符时后台关闭
 */
export async function adminState(store: Store, config: Config): Promise<AdminState> {
  const saved = await loadAdminVerifier(store);
  if (saved !== null) return { ok: true, verifier: saved };
  const pw = config.adminPassword ?? '';
  if (pw === '') return { ok: false, reason: 'unset' };
  if ([...pw].length < ADMIN_PASSWORD_MIN) return { ok: false, reason: 'short' };
  return { ok: true, verifier: await adminVerifier(config.pepper, pw) };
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

async function signature(pepper: string, verifier: string, expires: number): Promise<string> {
  const key = await hmac(pepper, `evershell/sync/v1/admin\0${verifier}`);
  return toHex(await hmacWith(key, `admin\0${expires}`));
}

async function validCookie(c: Context<AppEnv>, verifier: string, now: number): Promise<boolean> {
  const value = readCookie(c.req.header('cookie'), ADMIN_COOKIE);
  const m = value === null ? null : /^(\d{1,15})\.([0-9a-f]{64})$/.exec(value);
  if (!m) return false;
  const expires = Number(m[1]);
  // 到期时间是签过名的，改不了；比现在晚 12 小时以上的只可能来自时钟被拨回去之前，也不认
  if (expires <= now || expires > now + ADMIN_TTL) return false;
  return sameText(await signature(c.var.deps.config.pepper, verifier, expires), m[2]);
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

async function sendCookie(c: Context<AppEnv>, verifier: string, now: number) {
  const expires = now + ADMIN_TTL;
  const sig = await signature(c.var.deps.config.pepper, verifier, expires);
  c.header('set-cookie', cookie(`${expires}.${sig}`, ADMIN_TTL / 1000));
}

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

function parseNewPassword(v: unknown): string {
  if (typeof v !== 'string' || v === '') return invalid('请输入新密码');
  const len = [...v].length;
  if (len < ADMIN_PASSWORD_MIN) invalid(MSG.tooShort);
  if (len > ADMIN_PASSWORD_MAX) invalid(`管理密码最多 ${ADMIN_PASSWORD_MAX} 个字符`);
  if (CONTROL.test(v)) invalid('管理密码不能包含控制字符');
  return v;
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

  const limitBody = (kb: number) =>
    bodyLimit({ maxSize: kb * 1024, onError: (c) => c.json({ error: 'invalid', message: `请求内容过大：单次最多 ${kb} KB` }, 413) });
  const normalBody = limitBody(MAX_BODY_KB);
  const restoreBody = limitBody(RESTORE_MAX_BODY_KB);
  app.use('/admin/api/*', (c, next) => (c.req.path.startsWith(RESTORE_PATH) ? restoreBody : normalBody)(c, next));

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
    const { store, config } = c.var.deps;
    const state = await adminState(store, config);
    if (!state.ok || !(await validCookie(c, state.verifier, now(c)))) fail(401, 'unauthorized', MSG_UNAUTHORIZED);
    await next();
  });

  app.post('/admin/api/login', async (c) => {
    const { store, config } = c.var.deps;
    const body = await readJson(c);
    if (typeof body.password !== 'string') invalid('请输入管理密码');
    const state = await adminState(store, config);
    if (!state.ok) return fail(403, 'admin_disabled', state.reason === 'short' ? MSG.tooShort : MSG.disabled);
    const t = now(c);
    // 和 /v1 的登录同一套限流（docs/specs/sync.md「限流」），对象记成 ADMIN
    const network = networkOf(c.var.deps.clientIp?.(c));
    await checkFailures(store, SCOPE_ADMIN, network, t, MSG_TOO_MANY_ATTEMPTS);
    if (!sameText(await adminVerifier(config.pepper, body.password as string), state.verifier)) {
      await recordFailure(store, SCOPE_ADMIN, network, t);
      return fail(401, 'bad_password', MSG.badPassword);
    }
    await store.clearFailures({ scope: SCOPE_ADMIN, network });
    await sendCookie(c, state.verifier, t);
    return c.body(null, 204);
  });

  // 改管理密码。当前密码不对回 403 不回 401：页面把 401 当成登录失效
  app.put('/admin/api/password', async (c) => {
    const { store, config } = c.var.deps;
    const body = await readJson(c);
    if (typeof body.current !== 'string') invalid('请输入当前密码');
    const t = now(c);
    const network = networkOf(c.var.deps.clientIp?.(c));
    await checkFailures(store, SCOPE_ADMIN, network, t, MSG_TOO_MANY_ATTEMPTS);
    const state = await adminState(store, config);
    if (!state.ok) return fail(401, 'unauthorized', MSG_UNAUTHORIZED);
    if (!sameText(await adminVerifier(config.pepper, body.current as string), state.verifier)) {
      await recordFailure(store, SCOPE_ADMIN, network, t);
      return fail(403, 'bad_password', MSG.badCurrent);
    }
    const verifier = await adminVerifier(config.pepper, parseNewPassword(body.next));
    if (!(await saveAdminVerifier(store, verifier))) fail(409, 'not_migrated', MSG.upgradeFirst);
    await store.clearFailures({ scope: SCOPE_ADMIN, network });
    // 旧 Cookie 都失效了，给当前浏览器换一个新的
    await sendCookie(c, verifier, t);
    return c.body(null, 204);
  });

  // 不存库，退出只是让浏览器删掉 Cookie
  app.post('/admin/api/logout', (c) => {
    c.header('set-cookie', cookie('', 0));
    return c.body(null, 204);
  });

  app.get('/admin/api/overview', async (c) => {
    const { store, config, runtime } = c.var.deps;
    const [settings, accounts, dbBytes, failures, current] = await Promise.all([
      loadSettings(store, config),
      store.adminAccounts(),
      store.dbBytes(),
      store.listFailures(now(c) - FAIL_WINDOW, FAILURES_MAX),
      store.schemaVersion(),
    ]);
    return c.json({
      runtime: runtime ?? 'node',
      dbBytes,
      settings: { registration: settings.registration, inviteCode: settings.inviteCode, quotaMb: settings.quotaMb },
      accounts: accounts.map((a) => ({
        ...a,
        lastSeenAt: a.devices.length ? Math.max(...a.devices.map((d) => d.lastSeenAt)) : null,
      })),
      failures: failures.map(({ scope, network, lastAt, counts }) => ({
        scope,
        network,
        count: counts.pair,
        lastAt,
        locked: isLocked(counts),
      })),
      service: { build: SERVICE_BUILD, schema: { current, latest: LATEST_SCHEMA } },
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

  // 和账号本人在 EverShell 里清空的结果一样，只是不要同步密码；账号不存在也回 204
  app.post('/admin/api/accounts/:id/clear', async (c) => {
    await c.var.deps.store.clearAccount(parseAccountId(c.req.param('id')));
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

  app.post('/admin/api/failures/clear', async (c) => {
    const { scope, network } = await readJson(c);
    // 网络可以是空串（拿不到地址时），见 limit.ts 的 networkOf
    if (typeof scope !== 'string' || scope === '' || typeof network !== 'string') return invalid('登录失败记录的格式不正确');
    await unlock(c.var.deps.store, { scope, network }, now(c));
    return c.body(null, 204);
  });

  app.post('/admin/api/migrate', async (c) => c.json({ current: await c.var.deps.store.migrate() }));

  // ---- 恢复备份：分块写进暂存表，commit 才换掉正式表的内容 ----

  app.post(`${RESTORE_PATH}begin`, async (c) => {
    const id = toHex(crypto.getRandomValues(new Uint8Array(16)));
    if ((await c.var.deps.store.restoreBegin(id, now(c))) !== 'ok') restoreFailed('not_migrated');
    return c.json({ id });
  });

  app.post(`${RESTORE_PATH}chunk`, async (c) => {
    const first = c.req.query('first') ?? '';
    if (!/^[1-9]\d{0,8}$/.test(first)) invalid('行号格式不正确');
    let text: string;
    try {
      // 不用 c.req.text()：它会把坏掉的字节悄悄换成 U+FFFD
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(await c.req.arrayBuffer());
    } catch {
      return invalid('请求内容不是有效的 UTF-8 文本');
    }
    const lines = text.split('\n');
    // 末尾带换行时最后多出一个空的，不算一行
    if (lines[lines.length - 1] === '') lines.pop();
    if (lines.length > RESTORE_MAX_LINES) invalid(`单次最多上传 ${RESTORE_MAX_LINES} 行`);
    const parsed = parseBackupLines(lines);
    if (!parsed.ok) return fail(400, 'bad_backup', `第 ${Number(first) + parsed.index} 行不是本服务生成的备份内容`);
    const { store, restoreMaxRecords } = c.var.deps;
    const result = await store.restoreAppend(c.req.query('id') ?? '', parsed.rows, restoreMaxRecords ?? RESTORE_MAX_RECORDS);
    if (result !== 'ok') restoreFailed(result);
    return c.body(null, 204);
  });

  app.post(`${RESTORE_PATH}commit`, async (c) => {
    const { id } = await readJson(c);
    const result = await c.var.deps.store.restoreCommit(typeof id === 'string' ? id : '');
    if (!result.ok) return restoreFailed(result.reason);
    return c.json({ accounts: result.accounts, records: result.records });
  });

  app.post(`${RESTORE_PATH}cancel`, async (c) => {
    if ((await c.var.deps.store.restoreCancel()) !== 'ok') restoreFailed('not_migrated');
    return c.body(null, 204);
  });
}

function restoreFailed(reason: 'not_migrated' | 'replaced' | 'too_large' | 'duplicate' | 'orphan'): never {
  switch (reason) {
    case 'not_migrated':
      return fail(409, 'not_migrated', MSG.upgradeFirst);
    case 'replaced':
      return fail(409, 'restore_replaced', MSG.restoreReplaced);
    case 'too_large':
      return fail(413, 'backup_too_large', MSG.restoreTooLarge);
    case 'orphan':
      return fail(400, 'bad_backup', MSG.restoreOrphan);
    case 'duplicate':
      return fail(400, 'bad_backup', MSG.restoreDuplicate);
  }
}
