import type { TabGroup, TabInfo, TabPair } from './session-manager';

// 标签栏上的顺序：快捷键切标签、右键菜单一次关掉多个标签时用。
// 顺序就是 WorkspaceSnapshot.tabs 的顺序；收起的组只露出名字块，组里的标签看不见。

type Groups = Readonly<Record<string, TabGroup>>;

function collapsed(t: TabInfo, groups: Groups): boolean {
  return !!t.session && !!groups[t.session.id]?.collapsed;
}

/**
 * 标签栏上从左往右能切到的位置，每个位置给出切过去时选中哪个标签。
 * 看得见的标签各占一个；收起的组整组算一个位置（标签栏上只剩它的名字块），选中组里的会话标签，
 * activate 会把组展开。这样 ⌘1～⌘8 数的和眼睛看到的一样
 */
export function tabSlots(tabs: readonly TabInfo[], groups: Groups): string[] {
  const slots: string[] = [];
  for (const t of tabs) {
    // 会话标签总是组里的第一个，收起时就由它代表整组
    if (collapsed(t, groups) && t.info) continue;
    slots.push(t.id);
  }
  return slots;
}

/** ⌘1～⌘8 切到第 n 个位置，⌘9 切到最后一个（同 Chrome）；没有这个位置返回 null */
export function numberedTab(tabs: readonly TabInfo[], groups: Groups, n: number): string | null {
  const slots = tabSlots(tabs, groups);
  if (n >= 9) return slots[slots.length - 1] ?? null;
  return slots[n - 1] ?? null;
}

/**
 * 上一个 / 下一个标签，到头了绕回另一头。收起的组跳过去（同 Chrome）：
 * 收起是不想看到它，挨个切过去时不该把它又展开；要进去用 ⌘ 数字或单击名字块
 */
export function relativeTab(tabs: readonly TabInfo[], groups: Groups, activeId: string | null, dir: 1 | -1): string | null {
  const visible = tabs.filter((t) => !collapsed(t, groups));
  if (visible.length === 0) return null;
  const i = visible.findIndex((t) => t.id === activeId);
  if (i < 0) return visible[dir > 0 ? 0 : visible.length - 1]!.id;
  return visible[(i + dir + visible.length) % visible.length]!.id;
}

/**
 * 小窗拖回标签栏时能插进去的位置，从左到右，每个位置给出「插在哪个标签前面」，最后一个是 null（末尾）。
 * 只取组的边界：会话标签和它的信息页是一组，不插进组里面；并排的两个之间也不插（docs/specs/split-view.md）。
 * 和 types.ts 的 DropZone.slots 一一对应
 */
export function dropTargets(tabs: readonly TabInfo[], groups: Groups, pairs: readonly TabPair[] = []): (string | null)[] {
  const inGroup = (t: TabInfo) => !!t.info && !!t.session && !!groups[t.session.id];
  const rightOfPair = (t: TabInfo) => pairs.some((p) => p.right === t.id);
  return [...tabs.filter((t) => !inGroup(t) && !rightOfPair(t)).map((t) => t.id), null];
}

export type CloseScope = 'others' | 'right';

/**
 * 「关闭其他标签」「关闭右侧标签」要关掉哪些标签，按标签栏上的顺序，收起的组里的也算。
 * 信息页离不开它的会话（关会话标签会连它的信息页一起关），所以对信息页「关闭其他标签」时留下它的会话标签
 */
export function tabsToClose(tabs: readonly TabInfo[], id: string, scope: CloseScope): string[] {
  const i = tabs.findIndex((t) => t.id === id);
  const tab = tabs[i];
  if (!tab) return [];
  if (scope === 'right') return tabs.slice(i + 1).map((t) => t.id);
  const owner = tab.info ? tab.session?.id : undefined;
  return tabs.filter((t) => t.id !== id && !(owner && !t.info && t.session?.id === owner)).map((t) => t.id);
}

/** 只关一个会话、编辑器里有它没保存的文件时，接在文件名后面的那句（关小窗的确认也用，core/session-move.ts） */
export const UNSAVED_ONE = '关闭会话后，需重新连接该服务器才能保存。';

/** 「a.conf」尚未保存。/「a.conf」等 N 个文件尚未保存。没有文件时为 null */
export function unsavedWhat(files: readonly string[]): string | null {
  const first = files[0];
  if (first === undefined) return null;
  return files.length === 1 ? `「${first}」尚未保存。` : `「${first}」等 ${files.length} 个文件尚未保存。`;
}

/** 要关的会话：关掉以后会断开、编辑器里没保存的文件存不回去 */
export interface ClosingSession {
  name: string;
  connected: boolean;
  /** 编辑器里这个会话打开、还没保存的文件名（RemoteEdit.unsavedIn） */
  unsaved: readonly string[];
}

/**
 * 关标签前要不要先确认，要的话给出标题和正文；不用确认返回 null。
 * 一次关好几个也只问一次：有没保存的文件先说文件，否则说要断开几个会话
 */
export function closeConfirm(sessions: readonly ClosingSession[]): { title: string; message: string } | null {
  const files = sessions.flatMap((s) => s.unsaved);
  const connected = sessions.filter((s) => s.connected);
  const single = sessions.length === 1;
  const what = unsavedWhat(files);
  if (what !== null) {
    if (single) return { title: '关闭会话', message: `${what}${UNSAVED_ONE}确定要关闭吗？` };
    const drop = connected.length > 0 ? `将断开 ${connected.length} 个会话。` : '';
    return { title: '关闭标签', message: `${drop}${what}关闭会话后，需重新连接对应的服务器才能保存。确定要关闭吗？` };
  }
  const only = connected[0];
  if (!only) return null;
  if (connected.length === 1) return { title: single ? '关闭会话' : '关闭标签', message: `「${only.name}」仍处于连接状态，确定要关闭吗？` };
  return { title: '关闭标签', message: `将断开 ${connected.length} 个会话，确定要关闭吗？` };
}
