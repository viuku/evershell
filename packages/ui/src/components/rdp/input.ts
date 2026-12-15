import type { RdpInputEvent } from '../../types';

// 远程桌面画面上的鼠标、滚轮、焦点（docs/specs/remote-desktop.md「键盘和鼠标」）。按键的换算在 core/rdp/keys.ts，
// 这里只放视图要记的状态，都不碰 DOM，RdpView 把事件交进来、把返回的事件发给控制器。

type Point = { x: number; y: number };
type Button = 0 | 1 | 2 | 3 | 4;

/** MouseEvent.button 里能发给 Windows 的：左、中、右、后退、前进 */
export function rdpButton(button: number): Button | null {
  return button === 0 || button === 1 || button === 2 || button === 3 || button === 4 ? button : null;
}

/**
 * 鼠标键的状态。移动事件不带按键状态（xrdp 会把带按键状态的移动当成松开，借鉴 meatshell）；
 * 按着键拖出画布时补发松开，Windows 那边不会以为键一直按着；双击不另发，两次按下松开就是双击
 */
export class PointerButtons {
  private readonly held = new Set<Button>();
  private last: Point | null = null;

  get pressed(): boolean {
    return this.held.size > 0;
  }

  /** 位置没变的移动不发 */
  move(p: Point): RdpInputEvent[] {
    if (this.last && this.last.x === p.x && this.last.y === p.y) return [];
    this.last = p;
    return [{ t: 'move', x: p.x, y: p.y }];
  }

  down(button: number, p: Point): RdpInputEvent[] {
    const b = rdpButton(button);
    if (b === null || this.held.has(b)) return [];
    this.held.add(b);
    this.last = p;
    return [{ t: 'button', button: b, down: true, x: p.x, y: p.y }];
  }

  /** 没按下过的键（在画布外按下、拖进来松开）不发松开 */
  up(button: number, p: Point): RdpInputEvent[] {
    const b = rdpButton(button);
    if (b === null || !this.held.delete(b)) return [];
    this.last = p;
    return [{ t: 'button', button: b, down: false, x: p.x, y: p.y }];
  }

  /** 指针离开画布：按着的键在离开的位置（已限在画面边上）补发松开 */
  leave(p: Point): RdpInputEvent[] {
    const out: RdpInputEvent[] = [...this.held].map((b) => ({ t: 'button', button: b, down: false, x: p.x, y: p.y }));
    this.held.clear();
    return out;
  }

  /** 失去焦点、断开时只清掉记录：真正的松开由控制器的 releaseAll 连同键盘一起发 */
  reset(): void {
    this.held.clear();
    this.last = null;
  }
}

/** RDP 滚轮一格是 120 */
export const WHEEL_NOTCH = 120;
/** 一个滚轮事件最多发这么多（协议范围是 -256～255），多的拆成几次 */
const WHEEL_STEP_MAX = 240;
/** 像素换算：浏览器里滚轮一格约 100 像素 */
const UNITS_PER_PIXEL = WHEEL_NOTCH / 100;
/** 按行滚：一格 3 行 */
const UNITS_PER_LINE = WHEEL_NOTCH / 3;
/** 按页滚：一页按 3 格算 */
const UNITS_PER_PAGE = WHEEL_NOTCH * 3;

/**
 * 滚轮换成 RDP 的刻度。触控板一次只滚几个像素，不满一个刻度的零头留着下次加上，滚得慢也不丢。
 * 方向同 WheelEvent（正数向右、向下），内核再取反；一次滚得太多时拆成几个事件
 */
export class WheelAccumulator {
  private restX = 0;
  private restY = 0;

  take(e: { deltaX: number; deltaY: number; deltaMode: number }): { dx: number; dy: number }[] {
    const k = e.deltaMode === 1 ? UNITS_PER_LINE : e.deltaMode === 2 ? UNITS_PER_PAGE : UNITS_PER_PIXEL;
    // 小数累加有误差（0.6 加十次是 5.999…），离整数很近的当作整数
    const near = (v: number) => (Math.abs(v - Math.round(v)) < 1e-6 ? Math.round(v) : v);
    const x = near(this.restX + (Number.isFinite(e.deltaX) ? e.deltaX : 0) * k);
    const y = near(this.restY + (Number.isFinite(e.deltaY) ? e.deltaY : 0) * k);
    const dx = Math.trunc(x);
    const dy = Math.trunc(y);
    this.restX = x - dx;
    this.restY = y - dy;
    return splitWheel(dx, dy);
  }

  reset(): void {
    this.restX = 0;
    this.restY = 0;
  }
}

/** 拆成每个不超过 WHEEL_STEP_MAX 的几段，两个方向一起走 */
export function splitWheel(dx: number, dy: number): { dx: number; dy: number }[] {
  const out: { dx: number; dy: number }[] = [];
  let x = dx;
  let y = dy;
  while (x !== 0 || y !== 0) {
    const sx = Math.max(-WHEEL_STEP_MAX, Math.min(WHEEL_STEP_MAX, x));
    const sy = Math.max(-WHEEL_STEP_MAX, Math.min(WHEEL_STEP_MAX, y));
    out.push({ dx: sx, dy: sy });
    x -= sx;
    y -= sy;
  }
  return out;
}

/**
 * 得到焦点后的第一个键盘或鼠标事件带着本机锁定键的状态，发一次同步（借鉴 RustDesk）。
 * Mac 没有数字锁定：一律当作打开，小键盘在 Windows 里照样打数字
 */
export function lockSync(e: { getModifierState(key: string): boolean }, mac: boolean): RdpInputEvent {
  return {
    t: 'sync',
    caps: e.getModifierState('CapsLock'),
    num: mac ? true : e.getModifierState('NumLock'),
    scroll: e.getModifierState('ScrollLock'),
  };
}

/**
 * 画面有没有焦点。画面失焦、窗口失活、页面藏到后台会接连触发好几个事件，只在第一次松开所有键：
 * 多发一次松开没坏处，但内核松开时会补按一次 Alt，没必要重复
 */
export class FocusState {
  private focused = false;
  private syncDue = false;

  get active(): boolean {
    return this.focused;
  }

  /** 得到焦点：下一个输入事件之前先同步锁定键 */
  gain(): void {
    this.focused = true;
    this.syncDue = true;
  }

  /** 失去焦点：返回 true 表示刚才还有焦点，要松开所有键 */
  lose(): boolean {
    const was = this.focused;
    this.focused = false;
    return was;
  }

  /** 重新连上了：新的会话也要同步一次锁定键 */
  syncAgain(): void {
    this.syncDue = true;
  }

  /** 这次要不要先同步锁定键（只要一次） */
  takeSync(): boolean {
    const due = this.syncDue;
    this.syncDue = false;
    return due;
  }
}
