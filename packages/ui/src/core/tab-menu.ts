import { duplicateSessionLabel, fullscreenLabel, isMac, shortcutLabel } from './platform';
import type { TabInfo } from './session-manager';
import { tabsToClose } from './tab-list';

// 标签上单击右键弹出的菜单有哪几项（components/TabBar.tsx 按 action 接上各自的操作）。
// 终端标签：复制会话、重新连接（AI 标签页再加「停止 AI 使用」）；远程桌面标签：重新连接、Ctrl+Alt+Del、
// 以键盘方式输入剪贴板文字、全屏、编辑连接，没有「复制会话」（同一个 Windows 账号再开一个连接会把前一个挤下线）。
// 平台有独立窗口时，这两种标签再加一组「移到新窗口」（docs/specs/tab-windows.md）。
// 后面都是关闭的三项；信息页、新标签页只有这三项

export type TabMenuAction =
  | 'duplicate'
  | 'reconnect'
  | 'stopAi'
  | 'ctrlAltDel'
  | 'typeClipboard'
  | 'fullscreen'
  | 'editConnection'
  | 'moveOut'
  | 'close'
  | 'closeOthers'
  | 'closeRight';

export type TabMenuEntry = { type: 'separator' } | { type?: 'item'; action: TabMenuAction; label: string; hint?: string; disabled?: boolean };

export interface TabMenuOptions {
  /** 平台支持 AI 接入，AI 标签页上显示「停止 AI 使用」 */
  stopAi: boolean;
  /** 窗口现在是否全屏；平台不支持全屏时为 null，不显示这一项 */
  fullscreen: boolean | null;
  /** 远程桌面标签的连接还在连接管理器里（没删除），可以编辑 */
  editable: boolean;
  /** 平台有独立窗口（SshBackend.windows）：终端和远程桌面标签显示「移到新窗口」。不给当作没有 */
  moveOut?: boolean;
  /** 给测试用 */
  mac?: boolean;
}

const SEP: TabMenuEntry = { type: 'separator' };

export function tabMenu(tab: TabInfo, tabs: readonly TabInfo[], opts: TabMenuOptions): TabMenuEntry[] {
  const mac = opts.mac ?? isMac;
  const close: TabMenuEntry[] = [
    { action: 'close', label: '关闭标签', hint: shortcutLabel('w', mac) },
    { action: 'closeOthers', label: '关闭其他标签', disabled: tabsToClose(tabs, tab.id, 'others').length === 0 },
    { action: 'closeRight', label: '关闭右侧标签', disabled: tabsToClose(tabs, tab.id, 'right').length === 0 },
  ];
  const s = tab.session;
  if (!s || tab.info) return close;
  // 正在连接、有传输没完成时也能点：单击后弹框说明为什么不能移（core/session-move.ts 的 moveBlock）
  const moveOut: TabMenuEntry[] = opts.moveOut ? [{ action: 'moveOut', label: '移到新窗口' }, SEP] : [];
  if (s.kind === 'rdp') {
    const connected = s.status === 'connected';
    const fullscreen: TabMenuEntry[] =
      opts.fullscreen === null ? [] : [{ action: 'fullscreen', label: opts.fullscreen ? '退出全屏' : '全屏', hint: fullscreenLabel(mac) }];
    return [
      // 等着自动重连（倒计时）时也能点，等于立即重连
      { action: 'reconnect', label: '重新连接', disabled: s.status === 'connecting' && !s.rdp?.reconnect },
      { action: 'ctrlAltDel', label: '发送 Ctrl+Alt+Del', disabled: !connected },
      { action: 'typeClipboard', label: '以键盘方式输入剪贴板文字', disabled: !connected },
      ...fullscreen,
      { action: 'editConnection', label: '编辑连接…', disabled: !opts.editable },
      SEP,
      ...moveOut,
      ...close,
    ];
  }
  return [
    { action: 'duplicate', label: '复制会话', hint: duplicateSessionLabel(mac) },
    { action: 'reconnect', label: '重新连接', disabled: s.status === 'connecting' },
    SEP,
    ...moveOut,
    ...(s.ai && opts.stopAi ? [{ action: 'stopAi', label: '停止 AI 使用' } as TabMenuEntry, SEP] : []),
    ...close,
  ];
}
