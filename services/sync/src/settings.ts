// 注册方式、邀请码、空间上限的“生效设置”（docs/specs/sync-admin.md「存储」）：
// 管理后台保存过的以数据库的 settings 表为准，缺哪项用环境变量 INVITE_CODE、QUOTA_MB 补。
// 邀请码在库里是密文，只拿到数据库或备份看不到它；钥匙由 PEPPER 派生，PEPPER 不在库里。

import type { Config } from './app.ts';
import { enc, fromBase64, hmac, hmacWith, toBase64, toHex } from './common.ts';
import type { Store } from './store.ts';
import { ADMIN_VERIFIER_KEY } from './store-sql.ts';

export type Registration = 'invite' | 'open' | 'closed';

export interface Settings {
  registration: Registration;
  /** 明文邀请码；没有时为空串。registration 不是 invite 时也照样带着，切回来还在 */
  inviteCode: string;
  quotaMb: number;
  quotaBytes: number;
}

export const MIB = 1024 * 1024;
export const QUOTA_MB_MAX = 10240;
export const INVITE_MAX = 64;

const INVITE_INFO = 'evershell/sync/v1/invite';
const IV_BYTES = 12;
const TAG_BYTES = 16;

const ADMIN_PASSWORD_INFO = 'evershell/sync/v1/admin-password';

type Raw = Record<string, string>;

const isRegistration = (v: unknown): v is Registration => v === 'invite' || v === 'open' || v === 'closed';

/** 原来只看 INVITE_CODE：不设关闭注册，空串开放注册，其他要邀请码 */
export function registrationFromEnv(inviteCode: string | undefined): Registration {
  return inviteCode === undefined ? 'closed' : inviteCode === '' ? 'open' : 'invite';
}

function registrationOf(raw: Raw, config: Config): Registration {
  return isRegistration(raw.registration) ? raw.registration : registrationFromEnv(config.inviteCode);
}

function quotaOf(raw: Raw, config: Config): { quotaMb: number; quotaBytes: number } {
  const v = raw.quota_mb;
  if (v !== undefined && /^\d{1,5}$/.test(v)) {
    const mb = Number(v);
    if (mb >= 1 && mb <= QUOTA_MB_MAX) return { quotaMb: mb, quotaBytes: mb * MIB };
  }
  return { quotaMb: Math.max(1, Math.round(config.quotaBytes / MIB)), quotaBytes: config.quotaBytes };
}

async function inviteOf(raw: Raw, config: Config): Promise<string> {
  if (raw.invite_code === undefined) return config.inviteCode ?? '';
  const plain = await openInvite(config.pepper, raw.invite_code);
  if (plain === null) {
    // 只可能是换了 PEPPER 或者库被改过。当成没有邀请码：需要邀请码时谁都注册不了，宁可关着
    console.error('[sync] 无法解密数据库中的邀请码：PEPPER 可能已更换，请在管理后台重新设置邀请码');
    return '';
  }
  return plain;
}

/** 推送、查账号只要空间上限，不用解密邀请码 */
export async function loadQuotaBytes(store: Store, config: Config): Promise<number> {
  return quotaOf(await store.getSettings(), config).quotaBytes;
}

export async function loadRegistration(store: Store, config: Config): Promise<Registration> {
  return registrationOf(await store.getSettings(), config);
}

export async function loadSettings(store: Store, config: Config): Promise<Settings> {
  const raw = await store.getSettings();
  return { registration: registrationOf(raw, config), inviteCode: await inviteOf(raw, config), ...quotaOf(raw, config) };
}

/**
 * 三项一起写（一个事务）。不是 invite 时不看传进来的邀请码，把现在生效的那个（可能来自 INVITE_CODE）
 * 加密存进库里，以后删掉 INVITE_CODE、再切回“需要邀请码”时它还在。
 * 返回 false 表示库里还没有 settings 表（没跑 0002 迁移）。
 */
export async function saveSettings(
  store: Store,
  config: Config,
  next: { registration: Registration; inviteCode: string; quotaMb: number },
): Promise<boolean> {
  const values: Raw = { registration: next.registration, quota_mb: String(next.quotaMb) };
  const invite = next.registration === 'invite' ? next.inviteCode : (await loadSettings(store, config)).inviteCode;
  if (invite !== '') values.invite_code = await sealInvite(config.pepper, invite);
  return store.saveSettings(values);
}

// ---- 管理密码（docs/specs/sync-admin.md「管理密码」） ----

/** 管理密码存进库里的样子：hex(HMAC(HMAC(PEPPER, ADMIN_PASSWORD_INFO), 密码))，没有 PEPPER 猜不了 */
export async function adminVerifier(pepper: string, password: string): Promise<string> {
  return toHex(await hmacWith(await hmac(pepper, ADMIN_PASSWORD_INFO), password));
}

/** 在页面上改过的管理密码；没改过给 null */
export async function loadAdminVerifier(store: Store): Promise<string | null> {
  return (await store.getSettings())[ADMIN_VERIFIER_KEY] ?? null;
}

/** 返回 false 表示库里还没有 settings 表 */
export function saveAdminVerifier(store: Store, verifier: string): Promise<boolean> {
  return store.saveSettings({ [ADMIN_VERIFIER_KEY]: verifier });
}

// ---- 邀请码加密：AES-256-GCM，钥匙 = HMAC-SHA256(PEPPER, INVITE_INFO)，附加数据 INVITE_INFO ----

const aesKeys = new Map<string, Promise<CryptoKey>>();

function inviteKey(pepper: string): Promise<CryptoKey> {
  let key = aesKeys.get(pepper);
  if (!key) {
    key = hmac(pepper, INVITE_INFO).then((raw) =>
      crypto.subtle.importKey('raw', raw, { name: 'AES-GCM' }, false, ['encrypt', 'decrypt']),
    );
    aesKeys.set(pepper, key);
  }
  return key;
}

/** base64(12 字节 IV ‖ 密文和标签) */
export async function sealInvite(pepper: string, code: string): Promise<string> {
  const iv = crypto.getRandomValues(new Uint8Array(IV_BYTES));
  const sealed = await crypto.subtle.encrypt(
    { name: 'AES-GCM', iv, additionalData: enc.encode(INVITE_INFO) },
    await inviteKey(pepper),
    enc.encode(code),
  );
  const out = new Uint8Array(IV_BYTES + sealed.byteLength);
  out.set(iv);
  out.set(new Uint8Array(sealed), IV_BYTES);
  return toBase64(out);
}

/** 解不开（格式不对、钥匙不对、被改过）返回 null */
export async function openInvite(pepper: string, sealed: string): Promise<string | null> {
  try {
    const bytes = fromBase64(sealed);
    if (bytes.length < IV_BYTES + TAG_BYTES) return null;
    const plain = await crypto.subtle.decrypt(
      { name: 'AES-GCM', iv: bytes.slice(0, IV_BYTES), additionalData: enc.encode(INVITE_INFO) },
      await inviteKey(pepper),
      bytes.slice(IV_BYTES),
    );
    return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(plain);
  } catch {
    return null;
  }
}
