// 开着的模态窗（components/common/Modal.tsx），后开的在最上面。
// 模态窗开着时，全局快捷键不作用于后面的标签（⌘W 改为关掉最上面的模态窗，相当于取消），
// 新显示的终端也不抢焦点，不然密码框里输入的字会打进终端。

interface Entry {
  close(): void;
}

const stack: Entry[] = [];
const closedListeners = new Set<() => void>();
const changeListeners = new Set<() => void>();
let notifyTimer: ReturnType<typeof setTimeout> | null = null;

/** 模态窗打开时登记，返回关闭时调用的注销函数。close 是 ⌘W 时调用的（和按 Esc 一样） */
export function pushModal(close: () => void): () => void {
  const entry: Entry = { close };
  stack.push(entry);
  notifyChange();
  return () => {
    const i = stack.indexOf(entry);
    if (i < 0) return;
    stack.splice(i, 1);
    notifyChange();
    if (stack.length === 0) scheduleClosedNotice();
  };
}

export function hasOpenModal(): boolean {
  return stack.length > 0;
}

/** 关掉最上面的模态窗；没有开着的返回 false */
export function closeTopModal(): boolean {
  const top = stack[stack.length - 1];
  if (!top) return false;
  top.close();
  return true;
}

/**
 * 模态窗全部关掉后通知一次，返回取消订阅。
 * 排队的对话框是“关一个、马上开下一个”，所以推迟到这一轮之后再看，到时又有开着的就不通知
 */
export function onModalsClosed(listener: () => void): () => void {
  closedListeners.add(listener);
  return () => {
    closedListeners.delete(listener);
  };
}

/**
 * 开一个、关一个都马上通知（同 useSyncExternalStore 的 subscribe，配 hasOpenModal 用）：主窗口有模态窗时
 * 不接受小窗拖回标签栏（docs/specs/tab-windows.md「拖动」）。返回取消订阅
 */
export function onModalsChange(listener: () => void): () => void {
  changeListeners.add(listener);
  return () => {
    changeListeners.delete(listener);
  };
}

function notifyChange(): void {
  for (const l of [...changeListeners]) l();
}

function scheduleClosedNotice(): void {
  if (notifyTimer !== null) return;
  notifyTimer = setTimeout(() => {
    notifyTimer = null;
    if (stack.length > 0) return;
    for (const l of [...closedListeners]) l();
  }, 0);
}
