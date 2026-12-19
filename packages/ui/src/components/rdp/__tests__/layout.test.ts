import { describe, expect, it } from 'vitest';
import { canvasLayout, cursorBox, CURSOR_MAX, deviceSize, toRemotePoint } from '../layout';

describe('canvasLayout：画面怎么摆', () => {
  it('缩放以适应窗口、分辨率正好等于区域的物理像素（按窗口大小、跟随窗口大小）：一比一，不插值', () => {
    // 区域 800 × 450 CSS 像素，Retina 屏（2 倍），远程正好 1600 × 900
    const l = canvasLayout('fit', { width: 1600, height: 900 }, { width: 800, height: 450 }, 2);
    expect(l).toEqual({ width: 800, height: 450, left: 0, top: 0, scale: 1, scroll: false, pixelated: true });
  });

  it('缩放以适应窗口：控制器把宽取成偶数，差一两个物理像素仍算一比一，靠左上对齐到物理像素', () => {
    const l = canvasLayout('fit', { width: 1600, height: 900 }, { width: 800.5, height: 450 }, 2);
    expect(l.scale).toBe(1);
    expect(l.pixelated).toBe(true);
    expect(l.width).toBe(800);
    // (800.5 - 800) / 2 = 0.25，对齐到 0.5 的倍数
    expect(l.left * 2).toBe(Math.round(l.left * 2));
  });

  it('缩放以适应窗口、分辨率和区域不一样（固定，或改分辨率还没生效）：按比例缩放放下整幅画面，平滑', () => {
    const l = canvasLayout('fit', { width: 1600, height: 900 }, { width: 1000, height: 1000 }, 1);
    expect(l.scale).toBeCloseTo(0.625);
    expect(l.width).toBeCloseTo(1000);
    expect(l.height).toBeCloseTo(562.5);
    expect(l.top).toBe(219);
    expect(l.pixelated).toBe(false);
    expect(l.scroll).toBe(false);
  });

  it('缩放以适应窗口：比区域小也放大，居中', () => {
    const l = canvasLayout('fit', { width: 800, height: 600 }, { width: 1600, height: 900 }, 1);
    expect(l.scale).toBeCloseTo(1.5);
    expect(l.width).toBeCloseTo(1200);
    expect(l.height).toBeCloseTo(900);
    expect(l.left).toBe(200);
    expect(l.top).toBe(0);
  });

  it('原始大小、比区域小：一比一居中，在 Retina 屏上按物理像素算', () => {
    const l = canvasLayout('original', { width: 1000, height: 600 }, { width: 800, height: 450 }, 2);
    expect(l).toMatchObject({ width: 500, height: 300, left: 150, top: 75, scale: 1, scroll: false, pixelated: true });
  });

  it('原始大小、比区域大：从左上角开始，可以滚动', () => {
    const l = canvasLayout('original', { width: 1920, height: 1080 }, { width: 800, height: 450 }, 1);
    expect(l).toMatchObject({ width: 1920, height: 1080, left: 0, top: 0, scale: 1, scroll: true });
  });

  it('还没有画面、区域为 0、缩放比例无效：大小为 0，不出 NaN', () => {
    expect(canvasLayout('fit', { width: 0, height: 0 }, { width: 800, height: 450 }, 2)).toMatchObject({ width: 0, height: 0 });
    expect(canvasLayout('fit', { width: 1600, height: 900 }, { width: 0, height: 0 }, 2)).toMatchObject({ width: 0, height: 0 });
    const l = canvasLayout('fit', { width: 1600, height: 900 }, { width: 800, height: 450 }, Number.NaN);
    expect(Number.isFinite(l.width) && Number.isFinite(l.left)).toBe(true);
  });
});

describe('deviceSize：请求远程分辨率用的物理像素', () => {
  it('CSS 像素乘缩放比例，四舍五入', () => {
    expect(deviceSize({ width: 800, height: 450.3 }, 2)).toEqual({ width: 1600, height: 901 });
    expect(deviceSize({ width: 1001, height: 601 }, 1.25)).toEqual({ width: 1251, height: 751 });
    expect(deviceSize({ width: 800, height: 450 }, 0)).toEqual({ width: 800, height: 450 });
  });
});

describe('toRemotePoint：指针位置换成远程像素', () => {
  const rect = { left: 100, top: 50, width: 800, height: 450 };
  const remote = { width: 1600, height: 900 };

  it('按画面缩放换算，向下取整', () => {
    expect(toRemotePoint(100, 50, rect, remote)).toEqual({ x: 0, y: 0 });
    expect(toRemotePoint(500.7, 275.2, rect, remote)).toEqual({ x: 801, y: 450 });
  });

  it('画面外的限在边上（拖出画面时补发松开用）', () => {
    expect(toRemotePoint(0, 0, rect, remote)).toEqual({ x: 0, y: 0 });
    expect(toRemotePoint(5000, 5000, rect, remote)).toEqual({ x: 1599, y: 899 });
  });

  it('画面还没有大小时给 0，不出 NaN', () => {
    expect(toRemotePoint(10, 10, { left: 0, top: 0, width: 0, height: 0 }, remote)).toEqual({ x: 0, y: 0 });
    expect(toRemotePoint(10, 10, rect, { width: 0, height: 0 })).toEqual({ x: 0, y: 0 });
  });
});

describe('cursorBox：远程光标跟着画面缩放', () => {
  it('一比一显示时（Retina 屏上一个远程像素占半个 CSS 像素）光标和 Windows 里一样大，热点一起缩', () => {
    expect(cursorBox({ w: 32, h: 32, hotX: 10, hotY: 16 }, 0.5)).toEqual({ w: 16, h: 16, hotX: 5, hotY: 8 });
  });

  it('热点限在光标范围内', () => {
    expect(cursorBox({ w: 32, h: 32, hotX: 40, hotY: -3 }, 1)).toEqual({ w: 32, h: 32, hotX: 31, hotY: 0 });
  });

  it('缩放后超过浏览器上限、或大小无效时退回本机箭头', () => {
    expect(cursorBox({ w: 96, h: 96, hotX: 0, hotY: 0 }, 2)).toBeNull();
    expect(cursorBox({ w: CURSOR_MAX, h: CURSOR_MAX, hotX: 0, hotY: 0 }, 1)).not.toBeNull();
    expect(cursorBox({ w: 0, h: 32, hotX: 0, hotY: 0 }, 1)).toBeNull();
  });
});
