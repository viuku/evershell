// 路由共用的小工具：出错格式、读请求体、Web Crypto。/v1（app.ts）和管理后台（admin.ts）都用。
// 哈希、HMAC、加密、随机数都用 Web Crypto，Workers 和 Node 都有，不需要额外的依赖。

import type { Context } from 'hono';

/** GET /v1/info 返回的服务版本，备份文件头里也写它 */
export const SERVICE_VERSION = 1;

// 登录失败限流：同一账号 15 分钟内失败 10 次。/v1 的登录、清空云端数据和后台登录（账号记作 ADMIN）共用
export const LOGIN_WINDOW = 15 * 60_000;
export const LOGIN_MAX_FAILURES = 10;

export const MSG_UNAUTHORIZED = '登录已失效，请重新登录';
export const MSG_TOO_MANY_ATTEMPTS = '登录失败次数过多，请 15 分钟后重试';

export type Status = 400 | 401 | 403 | 404 | 409 | 413 | 429 | 500;

export class ApiError extends Error {
  readonly status: Status;
  readonly code: string;
  constructor(status: Status, code: string, message: string) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

export const fail = (status: Status, code: string, message: string): never => {
  throw new ApiError(status, code, message);
};
export const invalid = (message: string): never => fail(400, 'invalid', message);

// ---- 输入校验：请求里的一切都当不可信输入 ----

export const CONTROL = /\p{Cc}/u;
export const DEVICE_ID = /^[0-9a-f]{16}$/;

export type Json = Record<string, unknown>;

export const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v);

export async function readJson(c: Context): Promise<Json> {
  let body: unknown;
  try {
    body = await c.req.json();
  } catch {
    // 解析错误的原文里带着请求体片段，不往外传、也不记日志
    return invalid('请求内容不是有效的 JSON');
  }
  return isObject(body) ? body : invalid('请求内容格式不正确');
}

export const isBase64 = (s: string) => s.length % 4 === 0 && /^[A-Za-z0-9+/]*={0,2}$/.test(s);

// ---- Web Crypto 小工具 ----

export const enc = new TextEncoder();
const hmacKeys = new Map<string, Promise<CryptoKey>>();

/** HMAC-SHA256(pepper, text)。按 pepper 缓存导入好的钥匙 */
export async function hmac(pepper: string, text: string): Promise<Uint8Array> {
  let key = hmacKeys.get(pepper);
  if (!key) {
    key = crypto.subtle.importKey('raw', enc.encode(pepper), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
    hmacKeys.set(pepper, key);
  }
  return new Uint8Array(await crypto.subtle.sign('HMAC', await key, enc.encode(text)));
}

/** 用一把原始字节的钥匙做 HMAC-SHA256 */
export async function hmacWith(rawKey: Uint8Array, text: string): Promise<Uint8Array> {
  const key = await crypto.subtle.importKey('raw', rawKey, { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']);
  return new Uint8Array(await crypto.subtle.sign('HMAC', key, enc.encode(text)));
}

export async function sha256Hex(text: string): Promise<string> {
  return toHex(new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(text))));
}

/** 常数时间比较。crypto.subtle.timingSafeEqual 只有 Workers 有，Node 没有，所以自己写 */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a[i] ^ b[i];
  return diff === 0;
}

export const sameText = (a: string, b: string) => sameBytes(enc.encode(a), enc.encode(b));

/** 邀请码、管理密码长度不定，先各自哈希成等长再比，长度不同也不会提前返回 */
export async function sameSecret(given: string, expected: string): Promise<boolean> {
  const [a, b] = await Promise.all([given, expected].map((s) => crypto.subtle.digest('SHA-256', enc.encode(s))));
  return sameBytes(new Uint8Array(a), new Uint8Array(b));
}

export function newToken(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(32));
  return toBase64(bytes).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}

export function toBase64(bytes: Uint8Array): string {
  let s = '';
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s);
}

/** 不是合法 base64 时抛错 */
export function fromBase64(text: string): Uint8Array {
  if (!isBase64(text)) throw new Error('不是有效的 base64');
  const s = atob(text);
  const out = new Uint8Array(s.length);
  for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
  return out;
}

export const toHex = (bytes: Uint8Array) => Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
