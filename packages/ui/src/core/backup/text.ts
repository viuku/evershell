import { readText } from '../storage';
import { STATE_KEY } from '../sync/state';
import type { ExportCounts } from './collect';
import { MIN_PASSPHRASE_CHARS, type passphraseIssue } from './format';
import type { RestoreRow, RestoreSummary } from './merge';

// 「备份与恢复」窗口里的文案（docs/specs/backup.md「界面」）。组件只管显示，句子在这里拼。

export type RowKind = RestoreRow['kind'];

/** 预览表每一行的名称，顺序即显示顺序 */
export const ROW_ORDER: RowKind[] = ['servers', 'folders', 'keys', 'secrets', 'snippets', 'history', 'knownHosts', 'appearance'];

export const ROW_LABELS: Record<RowKind, string> = {
  servers: '连接',
  folders: '文件夹',
  keys: '私钥',
  secrets: '密码和私钥',
  snippets: '快捷命令',
  history: '历史命令',
  knownHosts: '服务器指纹',
  appearance: '外观设置',
};

/** 数量 + 量词 + 名称；外观设置没有数量 */
const UNITS: Record<RowKind, string> = {
  servers: '台连接',
  folders: '个文件夹',
  keys: '把私钥',
  secrets: '项密码和私钥',
  snippets: '条快捷命令',
  history: '条历史命令',
  knownHosts: '条服务器指纹',
  appearance: '外观设置',
};

function part(kind: RowKind, n: number): string {
  return kind === 'appearance' ? UNITS.appearance : `${n} ${UNITS[kind]}`;
}

/** 「a、b 和 c」：「和」紧挨数字时按排版规范留空格（「和 3 条」「和外观设置」） */
export function joinParts(parts: string[]): string {
  if (parts.length <= 1) return parts.join('');
  const last = parts[parts.length - 1]!;
  return `${parts.slice(0, -1).join('、')}和${/^\d/.test(last) ? ' ' : ''}${last}`;
}

/** 导出前的一行：将导出什么。passwords 是保险箱里已存的密码条数；什么都没有时返回 null */
export function exportSummary(c: ExportCounts, passwords: number): string | null {
  const parts: string[] = [];
  if (c.servers) parts.push(`${c.servers} 台连接`);
  if (c.folders) parts.push(`${c.folders} 个文件夹`);
  if (passwords) parts.push(`${passwords} 项密码`);
  if (c.keys) parts.push(`${c.keys} 把私钥`);
  if (c.snippets) parts.push(`${c.snippets} 条快捷命令`);
  if (c.history) parts.push(`${c.history} 条历史命令`);
  if (c.knownHosts) parts.push(`${c.knownHosts} 条服务器指纹`);
  if (c.appearance) parts.push('外观设置');
  return parts.length ? `将导出：${joinParts(parts)}。` : null;
}

export type HintTone = 'muted' | 'error' | 'ok';

/** 口令下面那一行，随输入变化 */
export function passphraseHint(issue: ReturnType<typeof passphraseIssue>): { text: string; tone: HintTone } {
  if (!issue) return { text: '两次输入一致', tone: 'ok' };
  switch (issue.kind) {
    case 'empty':
      return { text: `至少 ${MIN_PASSPHRASE_CHARS} 个字符，可使用一句便于记忆的话。`, tone: 'muted' };
    case 'short':
      return { text: `已输入 ${issue.count} 个字符，至少需要 ${MIN_PASSPHRASE_CHARS} 个`, tone: 'error' };
    case 'retype':
      return { text: '长度符合要求，请再输入一次', tone: 'ok' };
    case 'mismatch':
      return { text: '两次输入的口令不一致', tone: 'error' };
  }
}

/** 导回完成后的几句话 */
export function restoreSummary(s: RestoreSummary): string[] {
  const added = ROW_ORDER.filter((k) => s.added[k] > 0).map((k) => part(k, s.added[k]));
  const lines: string[] = [];
  // 只用顿号：其中一项叫「密码和私钥」，再用「和」连会读不通（设计稿也是这样写）
  lines.push(added.length ? `已导入：新增 ${added.join('、')}。` : '备份中的内容均已存在，未做改动。');
  if (added.length && s.existing > 0) lines.push(`已存在的 ${s.existing} 项未改动。`);
  if (s.conflicts > 0) {
    lines.push(
      s.choice === 'local'
        ? `与本机不同的 ${s.conflicts} 项保持本机内容。`
        : `与本机不同的 ${s.conflicts} 项已替换为备份中的内容。`,
    );
  }
  if (s.skippedSecrets > 0) lines.push(`已跳过 ${s.skippedSecrets} 项密码和私钥：网页版暂不保存密码，连接时需重新输入。`);
  if (s.skippedSections.length > 0) lines.push(`以下内容由更新版本的 EverShell 导出，已跳过：${s.skippedSections.join('、')}。`);
  return lines;
}

/** 本机开着云同步（同步状态只有开了才存在） */
export function isSyncEnabled(): boolean {
  return readText(STATE_KEY) !== null;
}

/** 平台和 Rust 的报错已经是整句，原样显示 */
export function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
