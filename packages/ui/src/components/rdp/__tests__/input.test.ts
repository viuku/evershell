import { describe, expect, it } from 'vitest';
import { FocusState, lockSync, PointerButtons, rdpButton, splitWheel, WheelAccumulator, WHEEL_NOTCH } from '../input';

describe('PointerButtons：鼠标键', () => {
  it('移动不带按键状态，位置没变的不发', () => {
    const b = new PointerButtons();
    expect(b.move({ x: 1, y: 2 })).toEqual([{ t: 'move', x: 1, y: 2 }]);
    expect(b.move({ x: 1, y: 2 })).toEqual([]);
    b.down(0, { x: 1, y: 2 });
    expect(b.move({ x: 3, y: 2 })).toEqual([{ t: 'move', x: 3, y: 2 }]);
  });

  it('按下、松开成对；已按着的不重复按下，没按下过的不发松开', () => {
    const b = new PointerButtons();
    expect(b.down(0, { x: 5, y: 5 })).toEqual([{ t: 'button', button: 0, down: true, x: 5, y: 5 }]);
    expect(b.down(0, { x: 5, y: 5 })).toEqual([]);
    expect(b.pressed).toBe(true);
    expect(b.up(0, { x: 6, y: 5 })).toEqual([{ t: 'button', button: 0, down: false, x: 6, y: 5 }]);
    expect(b.up(0, { x: 6, y: 5 })).toEqual([]);
    // 在画面外按下、拖进来松开
    expect(b.up(2, { x: 6, y: 5 })).toEqual([]);
    expect(b.pressed).toBe(false);
  });

  it('双击就是两次按下松开，不另发', () => {
    const b = new PointerButtons();
    const p = { x: 9, y: 9 };
    const events = [...b.down(0, p), ...b.up(0, p), ...b.down(0, p), ...b.up(0, p)];
    expect(events.map((e) => (e.t === 'button' ? e.down : null))).toEqual([true, false, true, false]);
  });

  it('按着键拖出画面：在离开的位置补发松开，之后的松开不再发', () => {
    const b = new PointerButtons();
    b.down(0, { x: 1, y: 1 });
    b.down(2, { x: 1, y: 1 });
    const out = b.leave({ x: 1599, y: 400 });
    expect(out).toEqual([
      { t: 'button', button: 0, down: false, x: 1599, y: 400 },
      { t: 'button', button: 2, down: false, x: 1599, y: 400 },
    ]);
    expect(b.up(0, { x: 1599, y: 400 })).toEqual([]);
    expect(b.leave({ x: 0, y: 0 })).toEqual([]);
  });

  it('失去焦点时只清记录（松开由控制器的 releaseAll 发），之后的移动照发', () => {
    const b = new PointerButtons();
    b.move({ x: 1, y: 1 });
    b.down(1, { x: 1, y: 1 });
    b.reset();
    expect(b.pressed).toBe(false);
    expect(b.move({ x: 1, y: 1 })).toEqual([{ t: 'move', x: 1, y: 1 }]);
  });

  it('只认左中右和两个侧键', () => {
    expect([0, 1, 2, 3, 4].map(rdpButton)).toEqual([0, 1, 2, 3, 4]);
    expect(rdpButton(5)).toBeNull();
    expect(rdpButton(-1)).toBeNull();
  });
});

describe('WheelAccumulator：滚轮换成 RDP 刻度', () => {
  it('鼠标滚一格（约 100 像素）是一个刻度', () => {
    const w = new WheelAccumulator();
    expect(w.take({ deltaX: 0, deltaY: 100, deltaMode: 0 })).toEqual([{ dx: 0, dy: WHEEL_NOTCH }]);
    expect(w.take({ deltaX: 0, deltaY: -100, deltaMode: 0 })).toEqual([{ dx: 0, dy: -WHEEL_NOTCH }]);
  });

  it('触控板一次只滚几个像素：不满一个单位的零头留着，滚得慢也不丢', () => {
    const w = new WheelAccumulator();
    let total = 0;
    for (let i = 0; i < 10; i++) for (const s of w.take({ deltaX: 0, deltaY: 0.5, deltaMode: 0 })) total += s.dy;
    // 10 × 0.5 像素 = 5 像素 = 6 个单位
    expect(total).toBe(6);
  });

  it('按行、按页滚', () => {
    const w = new WheelAccumulator();
    expect(w.take({ deltaX: 0, deltaY: 3, deltaMode: 1 })).toEqual([{ dx: 0, dy: WHEEL_NOTCH }]);
    expect(w.take({ deltaX: 1, deltaY: 0, deltaMode: 2 }).reduce((n, s) => n + s.dx, 0)).toBe(WHEEL_NOTCH * 3);
  });

  it('一次滚得太多拆成几次，每次不超出协议范围；两个方向一起走', () => {
    const steps = splitWheel(600, -250);
    expect(steps).toEqual([
      { dx: 240, dy: -240 },
      { dx: 240, dy: -10 },
      { dx: 120, dy: 0 },
    ]);
    expect(splitWheel(0, 0)).toEqual([]);
  });

  it('无效的数值当作 0', () => {
    const w = new WheelAccumulator();
    expect(w.take({ deltaX: Number.NaN, deltaY: Number.POSITIVE_INFINITY, deltaMode: 0 })).toEqual([]);
  });
});

describe('lockSync：锁定键同步', () => {
  const state = (on: string[]) => ({ getModifierState: (k: string) => on.includes(k) });

  it('Windows、Linux：照本机三个锁定键', () => {
    expect(lockSync(state(['CapsLock', 'ScrollLock']), false)).toEqual({ t: 'sync', caps: true, num: false, scroll: true });
  });

  it('Mac 没有数字锁定：一律打开，小键盘照样打数字', () => {
    expect(lockSync(state([]), true)).toEqual({ t: 'sync', caps: false, num: true, scroll: false });
  });
});

describe('FocusState：焦点', () => {
  it('失去焦点的几个事件接连来时只松开一次', () => {
    const f = new FocusState();
    f.gain();
    expect(f.lose()).toBe(true);
    expect(f.lose()).toBe(false);
    expect(f.active).toBe(false);
  });

  it('得到焦点后只同步一次锁定键；重新连上后再同步一次', () => {
    const f = new FocusState();
    f.gain();
    expect(f.takeSync()).toBe(true);
    expect(f.takeSync()).toBe(false);
    f.syncAgain();
    expect(f.takeSync()).toBe(true);
    f.lose();
    f.gain();
    expect(f.takeSync()).toBe(true);
  });
});
