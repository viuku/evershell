// 完整备份的文件格式常量和口令检查（docs/specs/backup.md）。
// 文件外层、口令派生、加解密都在 Rust（crates/vault/src/backup.rs），这里只放界面和 core/backup 共用的那几样。

export const BACKUP_FORMAT = 'evershell-backup';
export const BACKUP_EXT = '.evershell-backup';
/** 口令至少几个字符（按 Unicode 码点数，NFC 规范化之后；Rust 的 seal 再查一遍） */
export const MIN_PASSPHRASE_CHARS = 12;
/** 备份文件上限，超过直接拒绝、不读进来 */
export const MAX_BACKUP_BYTES = 64 * 1024 * 1024;

/**
 * 解密出来的 data：各项就是本机存储的格式（docs/handbook/data.md「本机存了什么」），没有的项不写。
 * 导回时每项都当不可信输入重新解析，所以这里全是 unknown
 */
export interface BackupData {
  hosts?: unknown;
  keys?: unknown;
  snippets?: unknown;
  snippetGroups?: unknown;
  history?: unknown;
  recents?: unknown;
  knownHosts?: unknown;
  terminalAppearance?: unknown;
  terminalBackground?: unknown;
  appearanceMode?: unknown;
}

/** evershell-backup-YYYYMMDD-HHMM.evershell-backup，本地时间 */
export function backupFileName(now: Date): string {
  const pad = (n: number) => String(n).padStart(2, '0');
  const date = `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}`;
  return `evershell-backup-${date}-${pad(now.getHours())}${pad(now.getMinutes())}${BACKUP_EXT}`;
}

/** 交给平台之前做 NFC 规范化：同一句中文在不同输入法、不同系统下字节一致。不去空格 */
export function normalizePassphrase(p: string): string {
  return p.normalize('NFC');
}

/** 字符数按码点算：汉字、emoji 都是一个 */
export function charCount(p: string): number {
  let n = 0;
  for (const _ of p) n++;
  return n;
}

export type PassphraseIssue = { kind: 'empty' } | { kind: 'short'; count: number } | { kind: 'retype' } | { kind: 'mismatch' };

/**
 * 导出时两遍口令的检查，没问题返回 null。按规范化以后的字符数算。
 * retype：第一遍已经够长、第二遍还空着
 */
export function passphraseIssue(p1: string, p2: string): null | PassphraseIssue {
  const first = normalizePassphrase(p1);
  if (first === '') return { kind: 'empty' };
  const count = charCount(first);
  if (count < MIN_PASSPHRASE_CHARS) return { kind: 'short', count };
  if (p2 === '') return { kind: 'retype' };
  if (normalizePassphrase(p2) !== first) return { kind: 'mismatch' };
  return null;
}
