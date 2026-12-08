import { describe, expect, it } from 'vitest';
import { BAR_WIDTH, barCount, cubicBezier, SLIDE_MS, slideFrom, slideLeft, snapToPixel, stripX } from '../slide';

describe('cubicBezier', () => {
  it('两头是 0 和 1，超出范围不越界', () => {
    const f = cubicBezier(0.25, 0.1, 0.25, 1);
    expect(f(-1)).toBe(0);
    expect(f(0)).toBe(0);
    expect(f(1)).toBe(1);
    expect(f(2)).toBe(1);
  });

  it('控制点在对角线上就是匀速', () => {
    const f = cubicBezier(1 / 3, 1 / 3, 2 / 3, 2 / 3);
    for (const t of [0.1, 0.25, 0.5, 0.9]) expect(f(t)).toBeCloseTo(t, 4);
  });

  it('和浏览器的 ease 一致', () => {
    const f = cubicBezier(0.25, 0.1, 0.25, 1);
    expect(f(0.25)).toBeCloseTo(0.4085, 3);
    expect(f(0.5)).toBeCloseTo(0.8024, 3);
    expect(f(0.75)).toBeCloseTo(0.9605, 3);
  });
});

describe('滑动', () => {
  it('来一次新数据从差一格开始，时间到了正好摆好', () => {
    const from = slideFrom(0, 1);
    expect(from).toBe(1);
    expect(slideLeft(from, 0)).toBe(1);
    expect(slideLeft(from, SLIDE_MS)).toBe(0);
    expect(slideLeft(from, SLIDE_MS * 10)).toBe(0);
  });

  it('一路往左，不回头', () => {
    let last = 1;
    for (let ms = 0; ms <= SLIDE_MS; ms += 10) {
      const now = slideLeft(1, ms);
      expect(now).toBeLessThanOrEqual(last);
      last = now;
    }
  });

  it('没有新数据不动；编号变小（换了会话）也不往反方向动', () => {
    expect(slideFrom(0, 0)).toBe(0);
    expect(slideFrom(0, -5)).toBe(0);
  });

  it('上次没滑完又来新的，接着滑；最多差一格，左边不露空白', () => {
    expect(slideFrom(0.3, 0)).toBeCloseTo(0.3);
    expect(slideFrom(0.3, 1)).toBe(1);
    expect(slideFrom(0, 7)).toBe(1);
  });
});

describe('柱子的位置', () => {
  it('图多宽就放几根，放不下的零头不算', () => {
    expect(barCount(173)).toBe(86);
    expect(barCount(0)).toBe(0);
  });

  it('最新的柱子贴着右边，前一根紧挨着它', () => {
    const x = (i: number, count: number) => stripX(173, count, 0) + i * BAR_WIDTH;
    expect(x(9, 10) + BAR_WIDTH).toBe(173);
    expect(x(9, 10) - x(8, 10)).toBe(BAR_WIDTH);
    // 来了第 11 根以后，第 10 根往左挪了一格
    expect(x(9, 10) - x(9, 11)).toBe(BAR_WIDTH);
  });

  it('还差一格没滑完时，新来的那根停在右边框外', () => {
    expect(stripX(173, 5, 1) + 4 * BAR_WIDTH).toBe(173);
    expect(stripX(173, 5, 0) + 4 * BAR_WIDTH + BAR_WIDTH).toBe(173);
  });

  it('图放得下的再多一根，最老的那根正好在左边框外', () => {
    const count = barCount(173) + 1;
    expect(stripX(173, count, 0) + BAR_WIDTH).toBeLessThanOrEqual(1);
  });
});

describe('对齐屏幕像素', () => {
  it('Retina 上停在半个像素点，普通屏停在整像素', () => {
    expect(snapToPixel(10.37, 2)).toBe(10.5);
    expect(snapToPixel(-10.75, 2)).toBe(-10.5);
    expect(snapToPixel(10.2, 1)).toBe(10);
    expect(snapToPixel(10.2, 0)).toBe(10);
  });

  it('摆好时的位置不受影响', () => {
    expect(snapToPixel(stripX(173, 50, 0), 2)).toBe(stripX(173, 50, 0));
  });
});
