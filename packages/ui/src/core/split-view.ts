import { pairableTab, type TabInfo, type TabPair } from './session-manager';

// 终端分屏：两个标签左右并排（docs/specs/split-view.md）。并排的状态在 SessionManager 里（pair、unpair……），
// 这里是界面要的纯函数：「并排显示」列表里有哪几项、拖分隔线时左边那块能占多少。

/** 并排列表里一项单击后做什么 */
export type SplitAction =
  /** 把这个标签放到右边 */
  | { kind: 'with'; tabId: string }
  /** 复制当前会话，放到右边 */
  | { kind: 'duplicate' }
  /** 打开连接管理器，连上的服务器放到右边 */
  | { kind: 'connect' }
  | { kind: 'swap' }
  | { kind: 'off' };

export type SplitEntry =
  | { type: 'separator' }
  | { type: 'label'; label: string }
  | { type?: 'item'; label: string; hint?: string; disabled?: boolean; tip?: string; action: SplitAction | null };

/** 远程桌面标签在列表里灰着，旁边写的原因 */
export const RDP_NO_SPLIT = '远程桌面无法并排';

/**
 * 标签 tabId 的「并排显示」列表（命令栏按钮、标签右键「并排显示…」、菜单栏共用）。
 * 已经并排：交换左右位置、取消并排。没有并排：先列能放到右边的标签（没在并排里的 SSH 会话标签，远程桌面列出来但灰着），
 * 再是复制当前会话并排、连接其他服务器…。tabId 本身不能并排（远程桌面、信息页、新标签页）时为空
 */
export function splitMenu(tabs: readonly TabInfo[], pairs: readonly TabPair[], tabId: string): SplitEntry[] {
  const self = tabs.find((t) => t.id === tabId);
  if (!pairableTab(self)) return [];
  const inPair = (id: string) => pairs.some((p) => p.left === id || p.right === id);
  if (inPair(tabId)) {
    return [
      { label: '交换左右位置', action: { kind: 'swap' } },
      { label: '取消并排', action: { kind: 'off' } },
    ];
  }
  const others = tabs.filter((t) => t.id !== tabId && t.session && !t.info && !inPair(t.id));
  const choices: SplitEntry[] = others.map((t) =>
    pairableTab(t)
      ? { label: t.session.name, hint: t.session.host, action: { kind: 'with', tabId: t.id } }
      : { label: t.session!.name, hint: RDP_NO_SPLIT, disabled: true, tip: '远程桌面标签无法并排显示', action: null },
  );
  return [
    { type: 'label', label: '在右侧并排显示' },
    ...(choices.length > 0 ? choices : [{ label: '暂无可并排的标签', disabled: true, action: null } as SplitEntry]),
    { type: 'separator' },
    { label: '复制当前会话并排', action: { kind: 'duplicate' } },
    { label: '连接其他服务器…', action: { kind: 'connect' } },
  ];
}

/** 每块最少这么宽（像素），拖分隔线拖到这里就停住 */
export const MIN_PANE = 300;

/**
 * 左边那块的比例按窗口宽度收紧：两块都不窄于 MIN_PANE。整个区域放不下两块最小宽度时平分。
 * width 是两块加分隔线的总宽
 */
export function clampPaneRatio(width: number, ratio: number, min = MIN_PANE): number {
  if (!(width > 0) || width < min * 2) return 0.5;
  const lo = min / width;
  return Math.min(1 - lo, Math.max(lo, ratio));
}
