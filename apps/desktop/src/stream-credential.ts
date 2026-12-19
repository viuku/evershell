import type { StreamCredentialInfo } from '@evershell/ui';

/**
 * 高性能模式凭据的界面那一份解析（`StreamPlatform.describeCredential`，同步调用，所以在 TS 里读）。格式和校验以 Rust 的
 * `src-tauri/src/stream/host/credential.rs`（`Credential::parse`）为准，两边一起改：Rust 那边的 `ts_reader_matches_this_format`
 * 测试核对这里用到的字段名、版本号和几个上限。Rust 读不出来的（版本不认识、字段超长或不合规矩），这里也返回 null，界面当作没有凭据。
 * 2026-12-19 以前的旧做法存的凭据（`"v": 1`）同样返回 null：下次单击「高性能」重新验证，新凭据覆盖它。
 */

/** 版本号、种类标记、整条长度上限、账户和版本号的长度上限（同 host/credential.rs） */
const CREDENTIAL_VERSION = 2;
const ENGINE = 'airhand';
const TEXT_MAX = 4096;
const ACCOUNT_MAX = 520;
const VERSION_TEXT_MAX = 64;
/** 登记时间（毫秒）不超过 JavaScript 能精确表示的最大整数 */
const TIME_MAX = 2 ** 53 - 1;

const utf8Length = (s: string): number => new TextEncoder().encode(s).length;

const hex64 = (v: unknown): boolean => typeof v === 'string' && /^[0-9a-fA-F]{64}$/.test(v);
/** 1～64 字节的可打印 ASCII（不含空格） */
const versionText = (v: unknown): v is string => typeof v === 'string' && v.length >= 1 && v.length <= VERSION_TEXT_MAX && /^[\x21-\x7e]+$/.test(v);

/** 读凭据（同 host/credential.rs 的 Credential::valid）；读不出来返回 null（当作没有凭据） */
export function describeCredential(credential: string): StreamCredentialInfo | null {
  if (utf8Length(credential) > TEXT_MAX) return null;
  let v: unknown;
  try {
    v = JSON.parse(credential);
  } catch {
    return null;
  }
  if (!v || typeof v !== 'object' || Array.isArray(v)) return null;
  const c = v as Record<string, unknown>;
  if (c.v !== CREDENTIAL_VERSION || c['engine'] !== ENGINE) return null;
  if (!hex64(c['identity']) || !hex64(c['hostKey']) || !hex64(c['relayFingerprint'])) return null;
  const port = c['port'];
  if (typeof port !== 'number' || !Number.isInteger(port) || port < 1 || port > 65535) return null;
  const code = c['code'];
  if (typeof code !== 'string' || !/^[0-9]{6}$/.test(code)) return null;
  const account = c['account'];
  if (typeof account !== 'string' || account.trim() === '' || utf8Length(account) > ACCOUNT_MAX || /[\u0000-\u001f\u007f-\u009f]/.test(account)) return null;
  const at = c['enrolledAt'];
  if (typeof at !== 'number' || !Number.isInteger(at) || at < 0 || at > TIME_MAX) return null;
  const hostVersion = c['hostVersion'];
  if (!versionText(hostVersion) || !versionText(c['airhandVersion'])) return null;
  return { account, enrolledAt: at, hostVersion, port };
}
