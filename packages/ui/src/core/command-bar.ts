// 终端下方命令栏的逻辑。界面在 components/terminal/CommandBar.tsx，历史菜单在 HistoryMenu.tsx。

import { toTerminalInput } from './commands-panel';

/**
 * 命令栏发给当前会话的文字；只有空格、空行时返回 ''。
 * 多行和底栏的命令编辑器一样走 toTerminalInput：换行统一成回车，末尾的回车由 SessionManager.sendCommand 补。
 * 另外去掉整段首尾的空格，单行命令和以前一样
 */
export function commandBarText(text: string): string {
  return toTerminalInput(text.trim());
}

/** 输入框长高时，终端区里至少给终端留这么高（像素，大约五六行） */
export const TERMINAL_KEEP = 100;

/**
 * 命令栏输入框最高多少像素：不超过主窗口高度的一半，而且终端区（终端加命令栏那一块）里至少给终端留 TERMINAL_KEEP。
 * barExtra 是命令栏里输入框以外占的高度（上下留白，窄窗口里按钮换到下一排时多出的一排）；最矮一行高（oneLine）。
 * 超过这个高度输入框不再长高，出现滚动条
 */
export function commandBoxMaxHeight(windowHeight: number, sectionHeight: number, barExtra: number, oneLine: number): number {
  return Math.max(oneLine, Math.min(Math.floor(windowHeight / 2), sectionHeight - TERMINAL_KEEP - barExtra));
}
