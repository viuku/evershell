import { describe, expect, it } from 'vitest';
import { BG_IMAGE_MAX_SIDE, fitImageSize, shrinkToLimit } from '../terminal-appearance';
import { spaceLatin } from '../monitor-tables';

describe('背景图片缩小', () => {
  it('长边超过上限时按比例缩，没超过的原样', () => {
    expect(fitImageSize(6000, 4000, BG_IMAGE_MAX_SIDE)).toEqual({ width: 2560, height: 1707 });
    expect(fitImageSize(3000, 5000, 1920)).toEqual({ width: 1152, height: 1920 });
    expect(fitImageSize(800, 600, BG_IMAGE_MAX_SIDE)).toEqual({ width: 800, height: 600 });
  });

  /** 假的编码器：字符数和像素数、质量成正比，记下每次试的参数 */
  function fakeEncoder(charsPerPixel: number) {
    const tried: string[] = [];
    const encode = (w: number, h: number, q: number) => {
      tried.push(`${w}x${h}@${q}`);
      return 'x'.repeat(Math.round(w * h * q * charsPerPixel));
    };
    return { tried, encode };
  }

  it('先降质量，再降尺寸，取第一份够小的', () => {
    const e = fakeEncoder(0.5);
    // 2560×1707 在 0.45 质量下约 98 万字符，刚好放得下
    const url = shrinkToLimit(6000, 4000, e.encode, 1_000_000);
    expect(url).not.toBeNull();
    expect(url!.length).toBeLessThanOrEqual(1_000_000);
    expect(e.tried[0]).toBe('2560x1707@0.85');
    expect(e.tried.at(-1)).toBe('2560x1707@0.45');
  });

  it('大尺寸都压不下时换小一档的尺寸', () => {
    const e = fakeEncoder(2);
    const url = shrinkToLimit(6000, 4000, e.encode, 1_000_000);
    expect(url).not.toBeNull();
    expect(e.tried.some((t) => t.startsWith('1920x1280'))).toBe(true);
  });

  it('原图很小时不重复试同一个尺寸；怎么都压不下返回 null', () => {
    const e = fakeEncoder(1000);
    expect(shrinkToLimit(800, 600, e.encode, 1000)).toBeNull();
    expect(e.tried.every((t) => t.startsWith('800x600@'))).toBe(true);
    expect(e.tried).toHaveLength(5);
  });
});

describe('列名嵌进中文句子', () => {
  it('英文、数字的一边留空格', () => {
    expect(`按${spaceLatin('CPU')}排序`).toBe('按 CPU 排序');
    expect(`按${spaceLatin('IP 数')}排序`).toBe('按 IP 数排序');
    expect(`按${spaceLatin('内存')}排序`).toBe('按内存排序');
  });
});
