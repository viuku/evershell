import type { RdpInputEvent } from '../../types';
import { isAppShortcut as isAppKey, isFullscreenKey, isMac as platformIsMac, tabKeyAction } from '../platform';

// 远程桌面的键盘（docs/specs/remote-desktop.md「键盘和鼠标」）：发按键的物理位置（KeyboardEvent.code），
// 扫描码由内核换算（crates/rdp-core 的 keymap），不管本机用的是什么输入法、键盘布局。

/** 视图交过来的一次按键 */
export interface KeyLike {
  code: string;
  type: 'keydown' | 'keyup';
  repeat: boolean;
}

type Mods = { key: string; code?: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean };

/** 旧浏览器把 ⌘ / Windows 键叫 OSLeft、OSRight */
function normalizeCode(code: string): string {
  if (code === 'OSLeft') return 'MetaLeft';
  if (code === 'OSRight') return 'MetaRight';
  return code;
}

/**
 * 一次按键换成发给 Windows 的事件；认不出的键返回 null。
 * 按住不放时的重复按下照样发（Windows 靠重复的按下连续出字）。
 * Mac 上开着「⌘ 键当作 Ctrl 键」时左右 ⌘ 发左右 Ctrl，⌘C、⌘V 就是 Windows 里的复制、粘贴；关着时 ⌘ 发 Windows 键
 */
export function translateKey(e: KeyLike, cmdAsCtrl: boolean, isMac: boolean): RdpInputEvent | null {
  let code = normalizeCode(e.code);
  if (!code || code === 'Unidentified') return null;
  if (isMac && cmdAsCtrl) {
    if (code === 'MetaLeft') code = 'ControlLeft';
    else if (code === 'MetaRight') code = 'ControlRight';
  }
  return { t: 'key', code, down: e.type === 'keydown' };
}

/**
 * 远程桌面有焦点时，这个键是不是留给应用自己的（不发给 Windows）：连接管理器、新标签页、关闭标签、切标签、全屏，
 * 按键见 core/platform.ts（全屏是 isFullscreenKey）。搜索、清空终端内容、复制会话是终端标签才有的，远程桌面里这几个键交给 Windows。
 * Esc 交给 Windows，全屏时也不拿来退出全屏。mac 参数给测试用
 */
export function isAppShortcut(e: Mods, mac: boolean = platformIsMac): boolean {
  if (isAppKey(e, 'o', mac) || isAppKey(e, 't', mac) || isAppKey(e, 'w', mac)) return true;
  const tab = tabKeyAction(e, mac);
  if (tab && tab.kind !== 'duplicate') return true;
  return isFullscreenKey(e, mac);
}

const MODIFIERS = new Set([
  'ShiftLeft',
  'ShiftRight',
  'ControlLeft',
  'ControlRight',
  'AltLeft',
  'AltRight',
  'MetaLeft',
  'MetaRight',
  'CapsLock',
  'Fn',
]);

/**
 * 一个远程桌面标签的键盘状态，补上 Mac 的两处毛病：
 * - 按着 ⌘ 时按下的键，系统不给松开事件（⌘C 的 C 一直按着）：⌘ 全部松开时替它们补发松开；
 * - 大写锁定键打开时只有按下、关掉时只有松开：每次都发一整次按下松开，Windows 那边才会跟着切换
 */
export class RdpKeyboard {
  /** 正按着的 ⌘（物理键） */
  private readonly metas = new Set<string>();
  /** 按着 ⌘ 时按下、还没收到松开的键（已换算） */
  private readonly withMeta = new Set<string>();

  constructor(
    private cmdAsCtrl: boolean,
    private readonly mac: boolean,
  ) {}

  setCmdAsCtrl(on: boolean): void {
    this.cmdAsCtrl = on;
  }

  /** 一次按键要发的事件，可能为空 */
  handle(e: KeyLike): RdpInputEvent[] {
    const ev = translateKey(e, this.cmdAsCtrl, this.mac);
    if (!ev || ev.t !== 'key') return [];
    if (!this.mac) return [ev];
    const physical = normalizeCode(e.code);
    if (physical === 'CapsLock') return [{ ...ev, down: true }, { ...ev, down: false }];
    const isMeta = physical === 'MetaLeft' || physical === 'MetaRight';
    if (ev.down) {
      if (isMeta) this.metas.add(physical);
      else if (this.metas.size > 0 && !MODIFIERS.has(ev.code)) this.withMeta.add(ev.code);
      return [ev];
    }
    this.withMeta.delete(ev.code);
    if (!isMeta) return [ev];
    this.metas.delete(physical);
    if (this.metas.size > 0) return [ev];
    const stuck: RdpInputEvent[] = [...this.withMeta].map((code) => ({ t: 'key', code, down: false }));
    this.withMeta.clear();
    return [...stuck, ev];
  }

  /** 松开所有键（失去焦点、切标签时）：内核记着哪些键按着，发一次 releaseAll 就行 */
  releaseAll(): RdpInputEvent[] {
    this.metas.clear();
    this.withMeta.clear();
    return [{ t: 'releaseAll' }];
  }
}
