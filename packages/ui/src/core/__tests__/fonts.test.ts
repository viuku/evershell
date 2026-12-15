import { describe, expect, it } from 'vitest';
import { detectMonospaceFonts, fontChoices, installedFonts, loadInstalledFonts, type MeasureText } from '../fonts';

/**
 * 假的量宽度。font 形如 `40px "Fira Code", serif` 或 `40px monospace`：
 * 装了的字体按它自己的字宽量，没装的（或没指定字体的）按最后那个通用字体量
 */
function fakeMeasure(installed: Record<string, 'mono' | 'prop'>): MeasureText {
  const width = (kind: string, ch: string) => {
    if (kind === 'mono') return 10;
    if (kind === 'monospace') return 9;
    const narrow = kind === 'prop' ? 4 : kind === 'serif' ? 3 : 3.5;
    const wide = kind === 'prop' ? 13 : kind === 'serif' ? 12 : 11;
    return ch === 'i' || ch === 'l' ? narrow : ch === 'W' || ch === 'm' ? wide : 7;
  };
  return (font, text) => {
    const name = /"([^"]+)"/.exec(font)?.[1];
    const generic = font.replace(/^40px /, '').split(',').at(-1)!.trim();
    const kind = (name && installed[name]) || generic;
    return [...text].reduce((sum, ch) => sum + width(kind, ch), 0);
  };
}

describe('检测本机装的等宽字体（网页端）', () => {
  it('列出装了且等宽的，跳过没装的和不等宽的，按名字排序', () => {
    const measure = fakeMeasure({ 'Fira Code': 'mono', Menlo: 'mono', 'Helvetica Mono': 'prop' });
    expect(detectMonospaceFonts(measure, ['Menlo', 'Consolas', 'Helvetica Mono', 'Fira Code'])).toEqual(['Fira Code', 'Menlo']);
  });

  it('什么都没装时是空的', () => {
    expect(detectMonospaceFonts(fakeMeasure({}), ['Menlo', 'Consolas'])).toEqual([]);
  });
});

describe('字体下拉的选项', () => {
  it('系统默认在最前，其余按名字排序', () => {
    expect(fontChoices(['Menlo', 'Andale Mono'], null)).toEqual([
      { family: null, label: '系统默认', missing: false },
      { family: 'Andale Mono', label: 'Andale Mono', missing: false },
      { family: 'Menlo', label: 'Menlo', missing: false },
    ]);
  });

  it('选过但没装的字体放在最后，标「（未安装）」', () => {
    expect(fontChoices(['Menlo'], 'Zed Mono').at(-1)).toEqual({ family: 'Zed Mono', label: 'Zed Mono（未安装）', missing: true });
  });

  it('列表还没读出来时，选过的字体照常列出，不标未安装', () => {
    expect(fontChoices(null, 'Zed Mono')).toEqual([
      { family: null, label: '系统默认', missing: false },
      { family: 'Zed Mono', label: 'Zed Mono', missing: false },
    ]);
  });
});

describe('读字体列表', () => {
  const measure = fakeMeasure({ Menlo: 'mono', 'Andale Mono': 'mono', Osaka: 'prop' });

  it('平台列得出时用平台的，去重并排序', async () => {
    await loadInstalledFonts(async () => ['Menlo', 'Andale Mono', 'Menlo'], measure);
    expect(installedFonts.get()).toEqual(['Andale Mono', 'Menlo']);
  });

  it('平台报成等宽、但按族名实际选中的字面不等宽或网页里用不了的，去掉', async () => {
    // Osaka：族名选中的是不等宽的 Regular；Ghost Mono：网页里用不了，退回 serif
    await loadInstalledFonts(async () => ['Menlo', 'Osaka', 'Ghost Mono'], measure);
    expect(installedFonts.get()).toEqual(['Andale Mono', 'Menlo']);
  });

  it('不合规的名字去掉，免得选了重启后变回系统默认', async () => {
    await loadInstalledFonts(async () => ['Menlo', 'x'.repeat(101), 'Bad\nName', '  '], null);
    expect(installedFonts.get()).toEqual(['Menlo']);
  });

  it('平台漏报的等宽字体由候选名单的检测补上', async () => {
    await loadInstalledFonts(async () => ['Menlo'], measure);
    expect(installedFonts.get()).toEqual(['Andale Mono', 'Menlo']);
  });

  it('平台列不出（null）、出错或返回空列表时，退回检测名单', async () => {
    const only = fakeMeasure({ Menlo: 'mono' });
    await loadInstalledFonts(async () => null, only);
    expect(installedFonts.get()).toEqual(['Menlo']);
    installedFonts.set(null);
    await loadInstalledFonts(() => Promise.reject(new Error('boom')), only);
    expect(installedFonts.get()).toEqual(['Menlo']);
    installedFonts.set(null);
    await loadInstalledFonts(async () => [], only);
    expect(installedFonts.get()).toEqual(['Menlo']);
  });

  it('没有平台方法时直接检测；连画布也没有时是空列表，下拉里仍有系统默认', async () => {
    await loadInstalledFonts(undefined, fakeMeasure({ Menlo: 'mono' }));
    expect(installedFonts.get()).toEqual(['Menlo']);
    await loadInstalledFonts(undefined, null);
    expect(installedFonts.get()).toEqual([]);
    expect(fontChoices(installedFonts.get(), null)).toHaveLength(1);
  });
});
