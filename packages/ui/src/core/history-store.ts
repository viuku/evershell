import { PersistentStore, newId } from './storage';

/** 命令栏和快捷命令发出的命令记录 */
export interface HistoryEntry {
  id: string;
  at: number;
  cmd: string;
  /** 发到了哪个会话（名称）；批量发送时是“全部会话” */
  target: string;
  /**
   * 'ai'：AI 接入用 run_command 执行的（2026-12-08 起）。没有这个字段的是用户自己从命令栏、快捷命令发的。
   * 加字段不升格式版本：旧版本读取和云同步合并时整条原样保留（core/sync/collections.ts 的 parseHistory），只是不显示徽标
   */
  by?: 'ai';
}

/** 用户自己的历史本机最多留几条 */
export const HISTORY_MAX = 300;
/** AI 执行的另算，最多留几条，满了只挤掉 AI 自己更早的（所有者 2026-12-08 定） */
export const HISTORY_AI_MAX = 100;

export function isAiHistory(h: HistoryEntry): boolean {
  return h.by === 'ai';
}

/**
 * 裁到上限：用户自己的最多 HISTORY_MAX 条，AI 执行的最多 HISTORY_AI_MAX 条，各留最新的。
 * list 要已按时间从新到旧排好；本机新增和云同步合并都走这里
 */
export function capHistory(list: HistoryEntry[]): HistoryEntry[] {
  let own = 0;
  let ai = 0;
  return list.filter((h) => (isAiHistory(h) ? ++ai <= HISTORY_AI_MAX : ++own <= HISTORY_MAX));
}

export const historyStore = new PersistentStore<HistoryEntry[]>('evershell.history.v1', [], (raw, fb) =>
  Array.isArray(raw) ? raw.filter((h) => h && typeof h.cmd === 'string' && typeof h.at === 'number') : fb,
);

/** 记一条历史；by 为 'ai' 表示 AI 接入执行的 */
export function pushHistory(cmd: string, target: string, by?: 'ai'): void {
  const entry: HistoryEntry = { id: newId('his'), at: Date.now(), cmd, target, ...(by ? { by } : {}) };
  historyStore.set((list) => capHistory([entry, ...list]));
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

/** 历史菜单里的一行 */
export interface HistoryItem {
  id: string;
  cmd: string;
  /** AI 接入执行的，行首显示「AI」徽标 */
  ai: boolean;
}

/**
 * 命令栏「历史 ▾」用：按执行顺序列出全部历史，最近的在前。同一条命令执行几次就列几行，不合并
 * （所有者 2026-12-08 定）。同一个 id 只列一次
 */
export function historyItems(list: HistoryEntry[]): HistoryItem[] {
  const seen = new Set<string>();
  const out: HistoryItem[] = [];
  for (const h of list) {
    if (seen.has(h.id)) continue;
    seen.add(h.id);
    out.push({ id: h.id, cmd: h.cmd, ai: isAiHistory(h) });
  }
  return out;
}

/** 历史菜单的搜索：不区分大小写，按原始全文的子串匹配；搜索词只有空格时不筛 */
export function filterCommands<T extends { cmd: string }>(items: T[], query: string): T[] {
  const q = query.trim().toLowerCase();
  if (!q) return items;
  return items.filter((h) => h.cmd.toLowerCase().includes(q));
}
