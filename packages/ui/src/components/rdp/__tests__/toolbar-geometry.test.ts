import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  dragPos,
  handleLeft,
  HANDLE_HIT_WIDTH,
  HIDE_DELAY_MS,
  REVEAL_DELAY_MS,
  TOOLBAR_MARGIN,
  toolbarLeft,
  ToolbarReveal,
} from '../toolbar-geometry';

describe('横条和工具栏的位置', () => {
  it('横条中心在画面宽度的 pos 处，整块不出画面', () => {
    expect(handleLeft(0.5, 1000)).toBe(500 - HANDLE_HIT_WIDTH / 2);
    expect(handleLeft(0, 1000)).toBe(0);
    expect(handleLeft(1, 1000)).toBe(1000 - HANDLE_HIT_WIDTH);
    expect(handleLeft(0.5, 20)).toBe(0);
  });

  it('工具栏中心对着横条，两边各留 8 像素', () => {
    expect(toolbarLeft(0.5, 1000, 400)).toBe(300);
    expect(toolbarLeft(0, 1000, 400)).toBe(TOOLBAR_MARGIN);
    expect(toolbarLeft(1, 1000, 400)).toBe(1000 - 400 - TOOLBAR_MARGIN);
  });

  it('画面比工具栏还窄：居中', () => {
    expect(toolbarLeft(0.1, 300, 400)).toBe(-50);
  });

  it('拖动：按挪过的距离占画面宽度的比例，限在 0～1', () => {
    expect(dragPos(0.5, 100, 1000)).toBeCloseTo(0.6);
    expect(dragPos(0.5, -900, 1000)).toBe(0);
    expect(dragPos(0.9, 500, 1000)).toBe(1);
    expect(dragPos(0.3, 50, 0)).toBe(0.3);
  });
});

describe('ToolbarReveal：什么时候滑出、收回', () => {
  let changes: boolean[];
  let r: ToolbarReveal;
  beforeEach(() => {
    vi.useFakeTimers();
    changes = [];
    r = new ToolbarReveal((shown) => changes.push(shown));
  });
  afterEach(() => {
    r.dispose();
    vi.useRealTimers();
  });

  it('指针在横条上停 0.3 秒滑出，离开 1 秒后收回', () => {
    r.enter();
    vi.advanceTimersByTime(REVEAL_DELAY_MS - 1);
    expect(r.shown).toBe(false);
    vi.advanceTimersByTime(1);
    expect(r.shown).toBe(true);
    r.leave();
    vi.advanceTimersByTime(HIDE_DELAY_MS - 1);
    expect(r.shown).toBe(true);
    vi.advanceTimersByTime(1);
    expect(changes).toEqual([true, false]);
  });

  it('离开事件没来：指针在外面动了就开始收回，继续动不重新计时', () => {
    r.showNow();
    r.away();
    vi.advanceTimersByTime(HIDE_DELAY_MS - 100);
    r.away();
    r.away();
    vi.advanceTimersByTime(99);
    expect(r.shown).toBe(true);
    vi.advanceTimersByTime(1);
    expect(changes).toEqual([true, false]);
  });

  it('在外面动过之后又回到工具栏上：不收回', () => {
    r.showNow();
    r.away();
    vi.advanceTimersByTime(HIDE_DELAY_MS - 1);
    r.enter();
    vi.advanceTimersByTime(5000);
    expect(r.shown).toBe(true);
  });

  it('还没滑出时指针在外面动：不滑出、不计时', () => {
    r.away();
    vi.advanceTimersByTime(5000);
    expect(changes).toEqual([]);
    r.enter();
    r.away();
    vi.advanceTimersByTime(REVEAL_DELAY_MS);
    expect(r.shown).toBe(true);
  });

  it('路过横条（不到 0.3 秒就离开）不滑出', () => {
    r.enter();
    vi.advanceTimersByTime(100);
    r.leave();
    vi.advanceTimersByTime(5000);
    expect(changes).toEqual([]);
  });

  it('离开后 1 秒内回到工具栏上：不收回', () => {
    r.showNow();
    r.leave();
    vi.advanceTimersByTime(500);
    r.enter();
    vi.advanceTimersByTime(5000);
    expect(changes).toEqual([true]);
  });

  it('单击横条马上滑出；开始拖动时收起', () => {
    r.showNow();
    expect(r.shown).toBe(true);
    r.showNow();
    r.hideNow();
    expect(changes).toEqual([true, false]);
  });

  it('dispose 后不再回调', () => {
    r.enter();
    r.dispose();
    vi.advanceTimersByTime(5000);
    expect(changes).toEqual([]);
  });
});
