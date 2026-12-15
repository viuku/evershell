import { Store } from './store';
import { normalizeFontFamily, quoteFontFamily } from './terminal-appearance';

// 终端字体选择要的字体列表（docs/specs/terminal-font.md）。
// 桌面端由平台列出本机全部等宽字体（SshBackend.listFonts）；网页端浏览器不让网页列字体，
// 只能对一份常见等宽字体的名单逐个检测装没装

/** 量一段文字在某个 CSS 字体设置下有多宽（像素）。网页里用画布量，测试里换成假的 */
export type MeasureText = (font: string, text: string) => number;

/** 网页端检测用的候选名单：常见的编程字体、各系统自带的等宽字体，加几款常用的中文等宽字体 */
export const MONO_CANDIDATES: readonly string[] = [
  'Andale Mono', 'Anonymous Pro', 'Azeret Mono', 'Cascadia Code', 'Cascadia Mono', 'Comic Mono', 'Consolas', 'Courier',
  'Courier New', 'DejaVu Sans Mono', 'Fira Code', 'Fira Mono', 'FiraCode Nerd Font', 'Geist Mono', 'Hack', 'Hack Nerd Font',
  'IBM Plex Mono', 'Inconsolata', 'Input Mono', 'Iosevka', 'JetBrains Mono', 'JetBrainsMono Nerd Font', 'Liberation Mono',
  'Lucida Console', 'LXGW WenKai Mono', 'Maple Mono', 'Maple Mono NF CN', 'Menlo', 'Meslo LG M', 'MesloLGS NF', 'Monaco',
  'Monaspace Neon', 'Noto Sans Mono', 'Noto Sans Mono CJK SC', 'Operator Mono', 'Overpass Mono', 'PT Mono', 'Red Hat Mono',
  'Roboto Mono', 'Sarasa Mono SC', 'Sarasa Term SC', 'SF Mono', 'Source Code Pro', 'Space Mono', 'Ubuntu Mono',
  'Victor Mono', '等距更纱黑体 SC', '霞鹜文楷等宽',
];

/** 宽窄字符混在一起，换一种字体宽度几乎一定会变 */
const SAMPLE = 'mmmmmmmmmmlli1WW@#0Oo';
const GENERICS = ['monospace', 'serif', 'sans-serif'] as const;
const SIZE = '40px';

/** 去重，按名字排序（中文名按拼音） */
function sortFontNames(names: Iterable<string>): string[] {
  return [...new Set(names)].sort((a, b) => a.localeCompare(b, 'zh'));
}

/**
 * 按这个族名实际选中的字面量，iiiiiiii 和 WWWWWWWW 一样宽才算等宽。后面垫的 serif 不等宽，
 * 所以网页里用不了的名字也通不过
 */
export function isMonospace(measure: MeasureText, name: string): boolean {
  const font = `${SIZE} ${quoteFontFamily(name)}, serif`;
  return Math.abs(measure(font, 'iiiiiiii') - measure(font, 'WWWWWWWW')) < 1;
}

/**
 * 候选名单里装了的等宽字体。装没装：指定该字体时，和三种通用字体中任一种量出来的宽度不一样
 * （没装的会退回后面的通用字体，宽度不变）
 */
export function detectMonospaceFonts(measure: MeasureText, candidates: readonly string[] = MONO_CANDIDATES): string[] {
  const base = Object.fromEntries(GENERICS.map((g) => [g, measure(`${SIZE} ${g}`, SAMPLE)]));
  const found: string[] = [];
  for (const name of candidates) {
    const quoted = quoteFontFamily(name);
    const installed = GENERICS.some((g) => Math.abs(measure(`${SIZE} ${quoted}, ${g}`, SAMPLE) - base[g]!) > 0.2);
    if (installed && isMonospace(measure, name)) found.push(name);
  }
  return sortFontNames(found);
}

/** 用画布量宽度；没有画布（不在浏览器里）时为 null */
export function canvasMeasure(): MeasureText | null {
  if (typeof document === 'undefined') return null;
  const ctx = document.createElement('canvas').getContext('2d');
  if (!ctx) return null;
  return (font, text) => {
    ctx.font = font;
    return ctx.measureText(text).width;
  };
}

/** 本机装的等宽字体；还没读过时为 null。打开「外观」面板时读一次，之后先显示上次的结果 */
export const installedFonts = new Store<string[] | null>(null);

/**
 * 读本机的等宽字体存进 installedFonts。list 是平台的 listFonts，measure 不给就用画布量。
 *
 * 平台给的名单要再筛一遍：不合规的名字去掉（选了重启后会被当成系统默认）；能量宽度时，按族名实际选中的字面
 * 不等宽的也去掉。macOS 会把「族里只有一个字面等宽」的族（Osaka）和拉丁字母并不等宽的中文字体（兰亭黑）
 * 也报成等宽，2026-12-11 实测。平台漏报的（macOS 不报 Courier）由候选名单的检测补上。
 * 平台返回 null、出错、没有这项或筛完一个不剩时，只用候选名单的检测结果
 */
export async function loadInstalledFonts(list?: () => Promise<string[] | null>, measure?: MeasureText | null): Promise<void> {
  const m = measure === undefined ? canvasMeasure() : measure;
  const raw = list ? await list().catch(() => null) : null;
  const fromPlatform = (raw ?? [])
    .map(normalizeFontFamily)
    .filter((name): name is string => name !== null && (!m || isMonospace(m, name)));
  const detected = m ? detectMonospaceFonts(m) : [];
  installedFonts.set(sortFontNames([...fromPlatform, ...detected]));
}

export interface FontChoice {
  /** null 是系统默认 */
  family: string | null;
  label: string;
  /** 选过、但本机没装 */
  missing: boolean;
}

/** 字体下拉的选项：系统默认在最前，装了的按名字排序；选过但没装的放最后，标「（未安装）」 */
export function fontChoices(installed: readonly string[] | null, current: string | null): FontChoice[] {
  const choices: FontChoice[] = [{ family: null, label: '系统默认', missing: false }];
  for (const name of sortFontNames(installed ?? [])) choices.push({ family: name, label: name, missing: false });
  if (current && !installed?.includes(current)) {
    // 列表还没读出来时不知道装没装，先照常列出
    const missing = installed !== null;
    choices.push({ family: current, label: missing ? `${current}（未安装）` : current, missing });
  }
  return choices;
}
