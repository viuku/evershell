// 各系统的快捷键差异集中在这里，界面里不要写死 ⌘ 或 Ctrl。
//
// 应用级快捷键（连接管理器、新标签页、关闭标签）：
// - Mac 用 ⌘+键。Ctrl+W / Ctrl+T / Ctrl+O 在终端里是删词等控制键，要留给 shell。
// - 其他系统（Windows、Linux）用 Ctrl+Shift+键，同样是为了不抢终端的 Ctrl+字母。
// 输入框里的“修饰键+回车”不会进终端，Mac 显示 ⌘⏎，其他系统显示 Ctrl+Enter。

export const isMac =
  typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/.test(navigator.platform || navigator.userAgent);

/** 按下的是不是应用级快捷键 key（小写字母）。mac 参数给测试用 */
export function isAppShortcut(e: Mods & { key: string }, key: string, mac: boolean = isMac): boolean {
  if (e.altKey || e.key.toLowerCase() !== key) return false;
  return mac ? e.metaKey && !e.ctrlKey && !e.shiftKey : e.ctrlKey && e.shiftKey && !e.metaKey;
}

/** 应用级快捷键在界面上的写法：⌘O / Ctrl+Shift+O。mac 参数给测试用 */
export function shortcutLabel(key: string, mac: boolean = isMac): string {
  return mac ? `⌘${key.toUpperCase()}` : `Ctrl+Shift+${key.toUpperCase()}`;
}

export const modEnterLabel = isMac ? '⌘⏎' : 'Ctrl+Enter';

/** Shift+回车的写法：⇧⏎ / Shift+Enter（命令栏里 Shift+回车换行）。mac 参数给测试用 */
export function shiftEnterLabel(mac: boolean = isMac): string {
  return mac ? '⇧⏎' : 'Shift+Enter';
}

/** 编辑器里的快捷键写法：⌘S / Ctrl+S（编辑器里没有终端，不用让着 Ctrl+字母） */
export function editorShortcutLabel(key: string): string {
  return isMac ? `⌘${key.toUpperCase()}` : `Ctrl+${key.toUpperCase()}`;
}

/** 编辑器里按的是不是“修饰键+key”：Mac ⌘，其他系统 Ctrl */
export function isEditorShortcut(e: Mods & { key: string }, key: string): boolean {
  if (e.altKey || e.shiftKey || e.key.toLowerCase() !== key) return false;
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

type Mods = { metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean };

/** 输入框里按的是不是“修饰键+回车”（文字见 modEnterLabel） */
export function isModEnter(e: Mods & { key: string }): boolean {
  if (e.key !== 'Enter' || e.altKey || e.shiftKey) return false;
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/**
 * 这次按键是不是给输入法的：正在选字，或者输入法刚用这个键把字上屏。
 * 用中文输入法打英文字母时，按回车是让字母上屏，不能当成「发送」「跳转」。
 * 只看 isComposing 不够：Safari / WKWebView 先结束选字、再发这个回车，那时 isComposing 已经是 false，
 * 但 keyCode 是 229（输入法处理过的按键）。按回车就触发动作的输入框都要先过这一关。
 * React 的事件传 e.nativeEvent。
 */
export function isImeKey(e: { isComposing: boolean; keyCode: number }): boolean {
  return e.isComposing || e.keyCode === 229;
}

// 列表多选的按键照各系统的文件管理器：Mac 同访达，其他系统同资源管理器。

/** 单击时按住的是不是“加选/取消这一项”的键：Mac ⌘，其他系统 Ctrl */
export function isToggleSelect(e: Mods): boolean {
  return isMac ? e.metaKey : e.ctrlKey;
}

/** 全选：Mac ⌘A，其他系统 Ctrl+A */
export function isSelectAllKey(e: Mods & { key: string }): boolean {
  if (e.altKey || e.shiftKey || e.key.toLowerCase() !== 'a') return false;
  return isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
}

/** 删除所选：Mac ⌘⌫（访达的“移到废纸篓”），其他系统 Delete */
export function isDeleteSelectedKey(e: Mods & { key: string }): boolean {
  if (e.altKey || e.shiftKey) return false;
  return isMac ? e.metaKey && e.key === 'Backspace' : !e.metaKey && !e.ctrlKey && e.key === 'Delete';
}

// 文件区的快捷键：只在文件列表有焦点时生效，不和终端抢键。Mac 照访达，其他系统照资源管理器；
// 列表见 docs/design/README.md。上下移动、全选、Esc、Home / End 这类各系统一样的键由列表自己处理

export type FileKeyAction =
  | 'open'
  | 'up'
  | 'rename'
  | 'delete'
  | 'newFolder'
  | 'refresh'
  | 'copyPath'
  | 'focusPath'
  | 'cut'
  | 'copy'
  | 'paste';

/** 文件列表里按下的是哪个快捷键；不是快捷键时返回 null */
export function fileKeyAction(e: Mods & { key: string; code?: string }): FileKeyAction | null {
  const mod = isMac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey;
  const bare = !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
  const k = e.key.length === 1 ? e.key.toLowerCase() : e.key;
  if (bare && k === 'Enter') return 'open';
  if (isMac && mod && !e.altKey && !e.shiftKey && k === 'ArrowDown') return 'open';
  if (bare && k === 'Backspace') return 'up';
  if (isMac ? mod && !e.altKey && !e.shiftKey && k === 'ArrowUp' : e.altKey && !e.ctrlKey && !e.metaKey && !e.shiftKey && k === 'ArrowUp') return 'up';
  if (bare && k === 'F2') return 'rename';
  // Mac 上单独的 Delete 是 fn+⌫（向后删除）
  if (isDeleteSelectedKey(e) || (bare && k === 'Delete')) return 'delete';
  if (mod && e.shiftKey && !e.altKey && k === 'n') return 'newFolder';
  if ((mod && !e.shiftKey && !e.altKey && k === 'r') || (!isMac && bare && k === 'F5')) return 'refresh';
  // ⌥⌘C 时 key 是 ç，按物理键位认
  if (isMac ? mod && e.altKey && !e.shiftKey && e.code === 'KeyC' : mod && e.shiftKey && !e.altKey && k === 'c') return 'copyPath';
  if (mod && !e.shiftKey && !e.altKey && k === 'l') return 'focusPath';
  // 剪切、复制、粘贴文件：Mac ⌘X / ⌘C / ⌘V，其他系统 Ctrl+X / C / V（只在文件列表里，终端照旧）。
  // 和复制路径（⌥⌘C / Ctrl+Shift+C）靠有没有按 ⌥、Shift 分开
  if (mod && !e.shiftKey && !e.altKey && k === 'x') return 'cut';
  if (mod && !e.shiftKey && !e.altKey && k === 'c') return 'copy';
  if (mod && !e.shiftKey && !e.altKey && k === 'v') return 'paste';
  return null;
}

/** 文件区快捷键在右键菜单上的写法 */
export const fileKeyLabels: Record<FileKeyAction, string> = isMac
  ? {
      open: '⏎',
      up: '⌘↑',
      rename: 'F2',
      delete: '⌘⌫',
      newFolder: '⇧⌘N',
      refresh: '⌘R',
      copyPath: '⌥⌘C',
      focusPath: '⌘L',
      cut: '⌘X',
      copy: '⌘C',
      paste: '⌘V',
    }
  : {
      open: 'Enter',
      up: 'Alt+↑',
      rename: 'F2',
      delete: 'Delete',
      newFolder: 'Ctrl+Shift+N',
      refresh: 'F5',
      copyPath: 'Ctrl+Shift+C',
      focusPath: 'Ctrl+L',
      cut: 'Ctrl+X',
      copy: 'Ctrl+C',
      paste: 'Ctrl+V',
    };

/**
 * 标记“按住能拖动窗口”的空白处。桌面端 Mac 隐藏了系统标题栏，窗口靠标签栏、状态栏顶部的空白拖动；
 * 只对元素本身生效，里面的按钮照常点击。网页端没有这回事，属性留着也无影响。
 */
export const dragRegion = { 'data-tauri-drag-region': '' } as const;

// 切标签、复制会话的快捷键（列表见 docs/design/README.md）。Mac 照 Chrome 和「终端」：⌘1～⌘9、⇧⌘[ / ⇧⌘]；
// 其他系统照 Chrome：Ctrl+1～9、Ctrl+Tab / Ctrl+Shift+Tab。Ctrl+2～8 在终端里本来是几个少用的控制字符
// （Ctrl+3 是 Esc 之类），所有者批准的设计稿里定为切标签。复制会话和别的应用级快捷键一样，其他系统用 Ctrl+Shift

export type TabKeyAction = { kind: 'nth'; n: number } | { kind: 'prev' } | { kind: 'next' } | { kind: 'duplicate' };

/** 按下的是哪个切标签 / 复制会话的快捷键，不是返回 null。n 是 1～9，9 表示最后一个。mac 参数给测试用 */
export function tabKeyAction(e: Mods & { key: string; code?: string }, mac: boolean = isMac): TabKeyAction | null {
  if (e.altKey || !(mac ? e.metaKey && !e.ctrlKey : e.ctrlKey && !e.metaKey)) return null;
  if (!mac && e.key === 'Tab') return { kind: e.shiftKey ? 'prev' : 'next' };
  // 数字按物理键位认：法文键盘上不按 Shift 时 key 是 & é 之类
  const digit = /^Digit([1-9])$/.exec(e.code ?? '')?.[1] ?? (/^[1-9]$/.test(e.key) ? e.key : undefined);
  if (!e.shiftKey) return digit ? { kind: 'nth', n: Number(digit) } : null;
  if (e.key.toLowerCase() === 'd') return { kind: 'duplicate' };
  if (!mac) return null;
  // 按着 Shift 时 key 可能是 { }
  if (e.key === '[' || e.key === '{' || e.code === 'BracketLeft') return { kind: 'prev' };
  if (e.key === ']' || e.key === '}' || e.code === 'BracketRight') return { kind: 'next' };
  return null;
}

/** 复制会话的快捷键写法：⇧⌘D / Ctrl+Shift+D */
export function duplicateSessionLabel(mac: boolean = isMac): string {
  return mac ? '⇧⌘D' : 'Ctrl+Shift+D';
}

// 终端的右键菜单和「清空终端内容」。Mac 照「终端」：⌘C、⌘V、⌘F、⌘K（⌘K 原先留给命令面板，所有者 2026-12-08 定为清空）。
// 其他系统的搜索、清空和别的应用级快捷键一样用 Ctrl+Shift；复制、粘贴照 Windows Terminal、GNOME 终端写成
// Ctrl+Shift+C / V，这两个键还没接上，做 Windows 版时一起做

/** 按下的是不是「清空终端内容」：Mac ⌘K，其他系统 Ctrl+Shift+K。mac 参数给测试用 */
export function isClearTerminalKey(e: Mods & { key: string }, mac: boolean = isMac): boolean {
  return isAppShortcut(e, 'k', mac);
}

/** 终端右键菜单上各项的快捷键写法 */
export function terminalMenuLabels(mac: boolean = isMac): { copy: string; paste: string; find: string; clear: string } {
  return mac
    ? { copy: '⌘C', paste: '⌘V', find: shortcutLabel('f', true), clear: shortcutLabel('k', true) }
    : { copy: 'Ctrl+Shift+C', paste: 'Ctrl+Shift+V', find: shortcutLabel('f', false), clear: shortcutLabel('k', false) };
}

// 全屏（远程桌面工具栏、标签右键菜单的「全屏」）：Mac 照系统的「进入全屏幕」用 ⌃⌘F，其他系统照浏览器用 F11。
// 全屏时 Esc 发给 Windows，不拿来退出全屏

/** 按下的是不是全屏的快捷键：Mac ⌃⌘F，其他系统 F11；多按了别的修饰键不算。mac 参数给测试用 */
export function isFullscreenKey(e: Mods & { key: string; code?: string }, mac: boolean = isMac): boolean {
  if (mac) {
    const f = e.code === 'KeyF' || e.key.toLowerCase() === 'f';
    return f && e.metaKey && e.ctrlKey && !e.altKey && !e.shiftKey;
  }
  return e.key === 'F11' && !e.metaKey && !e.ctrlKey && !e.altKey && !e.shiftKey;
}

/** 全屏快捷键的写法：⌃⌘F / F11。mac 参数给测试用 */
export function fullscreenLabel(mac: boolean = isMac): string {
  return mac ? '⌃⌘F' : 'F11';
}

/**
 * 远程桌面连接设置里「键盘」一项的文字。只有 Mac 有 ⌘ 键可以换成 Ctrl 键，其他系统的 Windows 键原样发送，
 * 没有这一项，返回 null。mac 参数给测试用
 */
export function rdpCmdKeyText(mac: boolean = isMac): { label: string; hint: string } | null {
  if (!mac) return null;
  return { label: '⌘ 键当作 Ctrl 键', hint: '勾选后 ⌘C、⌘V 对应 Windows 中的复制、粘贴；不勾选时 ⌘ 键用作 Windows 键' };
}

// 下载完成后在系统的文件管理器里选中这个文件（传输列表里的放大镜按钮）。各系统的文件管理器名字不同

const isWindows = typeof navigator !== 'undefined' && /Win/.test(navigator.platform || navigator.userAgent);

/** 「在访达中显示」按钮的文字：Mac 访达、Windows 资源管理器，其他系统统称文件管理器。mac、win 参数给测试用 */
export function revealLabel(mac: boolean = isMac, win: boolean = isWindows): string {
  if (mac) return '在访达中显示';
  return win ? '在资源管理器中显示' : '在文件管理器中显示';
}
