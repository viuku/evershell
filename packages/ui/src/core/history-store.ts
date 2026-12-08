import { PersistentStore, newId } from './storage';

/** 命令栏和快捷命令发出的命令记录 */
export interface HistoryEntry {
  id: string;
  at: number;
  cmd: string;
  /** 发到了哪个会话（名称）；批量发送时是“全部会话” */
  target: string;
}

const MAX = 300;
/** 本机最多留几条；云同步合并远端历史时照这个数裁剪 */
export const HISTORY_MAX = MAX;

export const historyStore = new PersistentStore<HistoryEntry[]>('evershell.history.v1', [], (raw, fb) =>
  Array.isArray(raw) ? raw.filter((h) => h && typeof h.cmd === 'string' && typeof h.at === 'number') : fb,
);

export function pushHistory(cmd: string, target: string): void {
  historyStore.set((list) => [{ id: newId('his'), at: Date.now(), cmd, target }, ...list].slice(0, MAX));
}

export function clearHistory(): void {
  historyStore.set([]);
}

/** 历史菜单里每行显示的文字：多行命令用「; 」连成一行。只用于显示，选中后放回输入框的是 historyText */
export function historyLine(cmd: string): string {
  return cmd
    .split(/\r\n?|\n/)
    .filter((l) => l.trim())
    .join('; ');
}

/**
 * 选中一条历史后放回命令栏输入框的文字：原始全文，多行的保留换行。
 * 存进历史的多行命令经过 toTerminalInput（core/commands-panel.ts），行与行之间是回车（\r），这里换回换行
 */
export function historyText(cmd: string): string {
  return cmd.replace(/\r\n?/g, '\n');
}

/** 命令栏「历史 ▾」用：去重后的全部历史命令，最近的在前（本机最多存 HISTORY_MAX 条） */
export function recentCommands(list: HistoryEntry[]): string[] {
  return [...new Set(list.map((h) => h.cmd))];
}

/** 历史菜单的搜索：不区分大小写，按原始全文的子串匹配；搜索词只有空格时不筛 */
export function filterCommands(commands: string[], query: string): string[] {
  const q = query.trim().toLowerCase();
  if (!q) return commands;
  return commands.filter((c) => c.toLowerCase().includes(q));
}
