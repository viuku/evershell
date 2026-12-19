import type { PasswordResult, KeyResult } from '../components/common/Dialogs';
import type { AuthConfig, ConnectOptions, SecretStore } from '../types';
import { DEFAULT_ADVANCED, updateServer, type AdvancedOptions, type ServerRecord } from './hosts-store';
import { KeyLibrary } from './key-library';

// 连接一台服务器前先把认证信息凑齐：保存过就直接用。没存密码就先不带密码连，
// 服务器要密码时再用 askServerPassword 弹框问（和 FinalShell 一样）；
// 公钥认证用私钥库里选的那把（core/key-library.ts），没选就弹窗让用户选，勾“记住”放进私钥库。

export const secretKeys = {
  password: (id: string) => `${id}.password`,
  privateKey: (id: string) => `${id}.privateKey`,
  passphrase: (id: string) => `${id}.passphrase`,
  /** 高性能模式的凭据：本机身份私钥、那台电脑上高性能组件的公钥和证书指纹。格式由平台后端定 */
  stream: (id: string) => `${id}.stream`,
};

export interface AuthPrompts {
  askPassword(opts: { title: string; message: string; canRemember: boolean }): Promise<PasswordResult | null>;
  askPrivateKey(opts: { title: string; message: string; canRemember: boolean }): Promise<KeyResult | null>;
}

/** 要连的是哪台服务器；serverId 为 null 表示临时连接，没处保存密码 */
export interface ConnectTarget {
  serverId: string | null;
  name: string;
  host: string;
  port: number;
  user: string;
}

/** 用户名@主机（端口不是 22 时带上端口） */
export function describeTarget(t: { user: string; host: string; port: number }): string {
  return `${t.user}@${t.host}${t.port === 22 ? '' : `:${t.port}`}`;
}
const describe = describeTarget;

/** 连接“高级”页能选的终端类型、字符编码，和内核（crates/ssh-core 的 TERM_TYPES、Charset）一致 */
export const TERM_TYPES = ['xterm-256color', 'xterm', 'vt100'] as const;
export const ENCODINGS = ['UTF-8', 'GBK', 'Big5'] as const;

export type ConnectSettings = Required<Pick<ConnectOptions, 'keepAliveSecs' | 'termType' | 'encoding' | 'legacyAlgorithms'>>;

/**
 * “高级”页里生效的几项整理成连接参数（docs/specs/advanced-options.md）。不给（快速连接）用默认值；
 * 下拉框里没有的值（导入时带进来的 GB18030 之类）按默认值连，存着的原值不动。
 * 旧加密算法只认 true（docs/specs/legacy-algorithms.md）
 */
export function connectSettings(advanced?: Partial<AdvancedOptions> | null): ConnectSettings {
  const a = advanced ?? {};
  const secs = a.keepAliveSecs;
  const encoding = ENCODINGS.find((e) => e.toLowerCase() === a.encoding?.trim().toLowerCase());
  return {
    keepAliveSecs: typeof secs === 'number' && Number.isInteger(secs) && secs >= 0 ? secs : DEFAULT_ADVANCED.keepAliveSecs,
    termType: TERM_TYPES.find((t) => t === a.termType) ?? DEFAULT_ADVANCED.termType,
    encoding: encoding ?? DEFAULT_ADVANCED.encoding,
    legacyAlgorithms: a.legacyAlgorithms === true,
  };
}

/** 返回 null 表示用户取消。library 不给时当作没有私钥库（网页端） */
export async function resolveAuth(
  server: ServerRecord,
  secrets: SecretStore,
  prompts: AuthPrompts,
  library: KeyLibrary = new KeyLibrary(secrets),
): Promise<AuthConfig | null> {
  if (server.auth === 'password') {
    if (secrets.available) {
      const saved = await secrets.get(secretKeys.password(server.id)).catch(() => null);
      if (saved !== null) return { type: 'password', password: saved };
    }
    // 空密码就是“不带密码”：服务器不要密码直接进去，要的话 SessionManager 会再弹框问
    return { type: 'password', password: '' };
  }

  // 私钥之后服务器还要密码（多重认证）时，记住过的密码存在这台服务器的密码条目里
  const withPassword = async (auth: Extract<AuthConfig, { type: 'key' }>): Promise<AuthConfig> => {
    const password = secrets.available ? await secrets.get(secretKeys.password(server.id)).catch(() => null) : null;
    return password ? { ...auth, password } : auth;
  };
  if (library.available && server.keyId) {
    const saved = await library.load(server.keyId).catch(() => null);
    if (saved) return withPassword({ type: 'key', ...saved });
  }
  // 还没搬进私钥库的旧数据（搬家没成功时），照旧按服务器取
  if (secrets.available) {
    const key = await secrets.get(secretKeys.privateKey(server.id)).catch(() => null);
    if (key) {
      const passphrase = await secrets.get(secretKeys.passphrase(server.id)).catch(() => null);
      return withPassword({ type: 'key', privateKey: key, passphrase: passphrase || undefined });
    }
  }
  const hint = server.keyLabel ? `（原私钥为 ${server.keyLabel}）` : '';
  const r = await prompts.askPrivateKey({
    title: `连接 ${server.name}`,
    message: `${describe(server)} 使用公钥认证，请选择私钥文件${hint}`,
    canRemember: library.available,
  });
  if (!r) return null;
  if (r.remember && library.available) {
    // 放进私钥库，库里已经有同一把就用那条；认不出来也不耽误这次连接
    try {
      const { key } = await library.add({ privateKey: r.privateKey, passphrase: r.passphrase, name: r.fileName ?? server.keyLabel ?? server.name });
      updateServer(server.id, { keyId: key.id });
    } catch {}
  }
  return { type: 'key', privateKey: r.privateKey, passphrase: r.passphrase || undefined };
}

/** 服务器要密码时弹框问，勾了“记住密码”就存起来。返回 null 表示用户取消 */
export async function askServerPassword(target: ConnectTarget, secrets: SecretStore, prompts: AuthPrompts): Promise<string | null> {
  const r = await prompts.askPassword({ title: `连接 ${target.name}`, message: `${describe(target)} 需要密码`, canRemember: secrets.available });
  if (!r) return null;
  if (r.remember && secrets.available && target.serverId) {
    await secrets.set(secretKeys.password(target.serverId), r.password).catch(() => {});
  }
  return r.password;
}

/** 不带密码（空密码） */
export function isBlankPassword(auth: AuthConfig): boolean {
  return auth.type === 'password' && auth.password === '';
}

interface AuthTarget {
  host: string;
  port: number;
  user: string;
  auth: AuthConfig;
}

/**
 * 重连用哪份认证。按连接管理器里的最新设置；那边没存密码、连的还是同一台同一个用户时，
 * 沿用这次会话里输过的密码，免得每次重连都再问一遍
 */
export function authForReconnect(fresh: AuthTarget, previous: AuthTarget): AuthConfig {
  const sameTarget = fresh.host === previous.host && fresh.port === previous.port && fresh.user === previous.user;
  if (isBlankPassword(fresh.auth) && sameTarget && previous.auth.type === 'password') return previous.auth;
  // 私钥之后要的密码（多重认证）也一样
  if (fresh.auth.type === 'key' && !fresh.auth.password && sameTarget && previous.auth.type === 'key' && previous.auth.password) {
    return { ...fresh.auth, password: previous.auth.password };
  }
  return fresh.auth;
}

/**
 * 是不是认证没通过。内核的报错以「认证失败」开头（crates/ssh-core 的 Error::AuthFailed），
 * 桌面端经 Tauri 只传得过来字符串，所以按文字认；内核改文案时这里要一起改
 */
export function isAuthFailure(message: string): boolean {
  return message.startsWith('认证失败');
}

/** 不带密码试过了，服务器要密码（内核的 AuthFailure::PasswordRequired）：这时才弹框要密码，验证码答错不算 */
export function needsPassword(message: string): boolean {
  return message.startsWith('认证失败：服务器要求输入密码');
}

/** 去掉认证信息里的密码：输错的密码不留着，重连时（没存密码的）重新问 */
export function withoutPassword(auth: AuthConfig): AuthConfig {
  if (auth.type === 'password') return { type: 'password', password: '' };
  const { password: _, ...key } = auth;
  return key;
}

/** 私钥通过了，服务器还要密码，连接没带（内核的 Error::KeyNeedsPassword）：问一次密码，带着私钥和密码重连 */
export function needsKeyPassword(message: string): boolean {
  return message.startsWith('私钥已通过验证，服务器还要求输入密码');
}
