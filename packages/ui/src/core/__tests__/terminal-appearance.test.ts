import { describe, expect, it } from 'vitest';
import { BG_IMAGE_MAX_SIDE, DEFAULT_FONT_STACK, fitImageSize, normalizeAppearance, normalizeFontFamily, shrinkToLimit, terminalFontStack } from '../terminal-appearance';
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

describe('终端字体（docs/specs/terminal-font.md）', () => {
  it('旧数据没有 fontFamily：读成系统默认，其余照旧', () => {
    const a = normalizeAppearance({ preset: 'navy', custom: { bg: '#112233', fg: '#AABBCC' }, fontSize: 14 });
    expect(a).toEqual({ preset: 'navy', custom: { bg: '#112233', fg: '#AABBCC' }, fontSize: 14, fontFamily: null });
  });

  it('非法的字体名都当成系统默认', () => {
    expect(normalizeFontFamily(undefined)).toBeNull();
    expect(normalizeFontFamily(42)).toBeNull();
    expect(normalizeFontFamily('   ')).toBeNull();
    expect(normalizeFontFamily('Menlo\u0001')).toBeNull();
    expect(normalizeFontFamily('Menlo\u007f')).toBeNull();
    expect(normalizeFontFamily('x'.repeat(101))).toBeNull();
    expect(normalizeFontFamily('x'.repeat(100))).toBe('x'.repeat(100));
    expect(normalizeFontFamily(' JetBrains Mono ')).toBe('JetBrains Mono');
    expect(normalizeAppearance({ preset: 'system', fontSize: 12.5, fontFamily: '等距更纱黑体 SC' }).fontFamily).toBe('等距更纱黑体 SC');
  });

  it('拼进终端字体设置：加引号、转义，后面接默认字体作退路', () => {
    expect(terminalFontStack(null)).toBe(DEFAULT_FONT_STACK);
    expect(terminalFontStack('JetBrains Mono')).toBe(`"JetBrains Mono", ${DEFAULT_FONT_STACK}`);
    expect(terminalFontStack('A"b\\c')).toBe(`"A\\"b\\\\c", ${DEFAULT_FONT_STACK}`);
    expect(DEFAULT_FONT_STACK).toBe('"SF Mono", Menlo, Monaco, Consolas, "Cascadia Mono", "Liberation Mono", monospace');
  });
});
