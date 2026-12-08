import type { IDisposable, Terminal } from '@xterm/xterm';

// clear 之后之前的输出留在回滚区，往上滚还能看到，照 Mac 自带的「终端」；真要清掉用「清空终端内容」。
// 所有者 2026-12-08 选定，说明在 docs/handbook/compatibility.md 的「终端显示」。

/**
 * 新建终端时调用一次。
 * - 清屏（ESC[2J）时先把屏幕上的内容推进回滚区：xterm 的 scrollOnEraseInDisplay。只在普通屏幕上开：
 *   vim、htop 这类全屏程序在备用屏幕上，那里没有回滚区；而且 xterm 推的时候只推滚动区域里的行，
 *   程序设了滚动区域再清屏，区域外的行会清不掉。
 * - 清回滚区的 ESC[3J 拦下不做：Linux 上较新的 clear 清屏后紧跟着发它，Mac 自带的 clear 发在清屏前，
 *   不拦的话之前的内容照样没了。
 */
export function keepScrollbackOnClear(term: Terminal): IDisposable {
  const sync = () => {
    term.options.scrollOnEraseInDisplay = term.buffer.active.type === 'normal';
  };
  sync();
  const subs = [term.buffer.onBufferChange(sync), term.parser.registerCsiHandler({ final: 'J' }, erasesScrollback)];
  return { dispose: () => subs.forEach((s) => s.dispose()) };
}

/** 是不是 ESC[3J（清掉回滚区）。返回 true 表示拦下；其余的 ESC[J 照常交给 xterm */
export function erasesScrollback(params: readonly (number | number[])[]): boolean {
  return params[0] === 3;
}

/**
 * 「清空终端内容」：清掉屏幕和回滚区，只留光标所在的那一行（一般是提示符）。
 * 备用屏幕上（vim、htop 等）不做，返回 false：xterm 的 clear 作用在当前屏幕上，会把这些程序的界面弄乱
 */
export function clearTerminal(term: Terminal): boolean {
  if (term.buffer.active.type !== 'normal') return false;
  term.clear();
  return true;
}
