import type { FileDragPayload, FileEntry } from '../types';
import { basename, isSameOrInside, joinPath, normalizePath } from './paths';
import { Store } from './store';

// 文件区的剪切、复制、粘贴、移动（docs/specs/file-ops.md「移动和复制」）。
// 剪贴板每个窗口只有一份：记下是哪个文件区（core/file-browser.ts 的 FileBrowser，每次连接新建一个）剪切、复制的，
// 连接断开时清空（FileBrowser.dispose）。「剪切」的只能在同一个连接里粘贴；「复制」的在平台支持服务器之间复制
// （SshSession.copyFrom）时，也能粘贴到同一个窗口里别的连接的文件区（docs/specs/tab-windows.md「在两台服务器之间复制文件」）。

export type ClipMode = 'cut' | 'copy';

export interface FileClip {
  mode: ClipMode;
  /** 剪切 / 复制它的文件区，只拿来比较是不是同一个 */
  owner: object;
  /** 项目所在的文件夹 */
  dir: string;
  entries: readonly FileEntry[];
  /** 复制的来源会话（粘贴到别的连接时用，FileBrowser.dragPayload 的结果）；剪切时、平台不支持时为 null */
  source: FileDragPayload | null;
}

export const fileClipboard = new Store<FileClip | null>(null);

/** 同名冲突时用户的选择，和上传的「存在同名项目」一样 */
export type ClashChoice = 'overwrite' | 'skip' | 'cancel';

/** 问用户同名的怎么办：弹「存在同名项目」，message 由这里拼好 */
export type AskClash = (message: string) => Promise<ClashChoice>;

/** 名字太多时只列前三个 */
function listNames(names: readonly string[]): string {
  return `${names.slice(0, 3).join('、')}${names.length > 3 ? ' 等' : ''}`;
}

/** 复制后缀「副本」「副本 2」…，复制一个副本时去掉它原来的后缀再编号（访达也这样：a 副本 → a 副本 2） */
const COPY_SUFFIX = / 副本(?: \d+)?$/;

/**
 * 复制到同一个文件夹时的新名字，照访达：「名称 副本」「名称 副本 2」……；
 * 文件有扩展名的放在扩展名前（nginx 副本.conf，archive.tar 副本.gz）。文件夹、以点开头又没有别的点的（.bashrc）不分扩展名。
 * taken 是那个文件夹里已有的名字
 */
export function copyName(name: string, kind: FileEntry['kind'], taken: ReadonlySet<string>): string {
  const dot = kind === 'dir' ? -1 : name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  const base = `${stem.replace(COPY_SUFFIX, '')} 副本`;
  for (let n = 1; ; n++) {
    const next = `${n === 1 ? base : `${base} ${n}`}${ext}`;
    if (!taken.has(next)) return next;
  }
}

/** 一批项目复制到它们所在的文件夹时各自的新名字，和已有的、彼此之间都不重名 */
export function copyNames(list: readonly FileEntry[], existing: readonly FileEntry[]): string[] {
  const taken = new Set(existing.map((e) => e.name));
  for (const e of list) taken.add(e.name);
  return list.map((e) => {
    const next = copyName(e.name, e.kind, taken);
    taken.add(next);
    return next;
  });
}

/**
 * 把 dir 里的 list 移动（cut）或复制（copy）到 dest 行不行：不行时返回给用户看的原因。
 * 文件夹不能移动 / 复制到它自己或它里面；移动到原来所在的文件夹什么也不会发生，也算不行
 */
export function blockedReason(mode: ClipMode, dir: string, list: readonly FileEntry[], dest: string): string | null {
  const target = normalizePath(dest);
  if (mode === 'cut' && target === normalizePath(dir)) return `无法移动：项目已位于「${basename(target)}」中`;
  if (list.some((e) => isSameOrInside(target, joinPath(dir, e.name)))) {
    return mode === 'cut' ? '无法移动：目标文件夹位于要移动的文件夹之内' : '无法复制：目标文件夹位于要复制的文件夹之内';
  }
  return null;
}

/** dest 里和 list 重名的项目（dest 里的那一项），按 list 的顺序 */
export function nameClashes(list: readonly FileEntry[], existing: readonly FileEntry[]): FileEntry[] {
  const there = new Map(existing.map((e) => [e.name, e]));
  return list.flatMap((e) => {
    const old = there.get(e.name);
    return old ? [old] : [];
  });
}

/**
 * 覆盖会把要移动 / 复制的项目自己删掉：dest 里同名的那一项就是源所在的文件夹或它的上层
 * （/a/conf.d/x 里的 conf.d 移到 /a，覆盖 /a/conf.d 就把它自己删了）。返回这样的第一项的名字
 */
export function selfOverwrite(dir: string, dest: string, clashes: readonly FileEntry[]): string | null {
  return clashes.find((c) => isSameOrInside(dir, joinPath(dest, c.name)))?.name ?? null;
}

/** 「存在同名项目」的正文：照设计稿写「「conf.d」中已有 nginx.conf。」，再写覆盖的后果和跳过后还剩几项 */
export function clashMessage(mode: ClipMode, dest: string, clashes: readonly FileEntry[], total: number): string {
  const where = basename(dest);
  const names = clashes.map((c) => c.name);
  const head = names.length === 1 ? `「${where}」中已有 ${names[0]}。` : `「${where}」中已有 ${names.length} 个同名项目：${listNames(names)}。`;
  const rest = total - clashes.length;
  const skip = rest > 0 ? `选择「跳过」将只${mode === 'cut' ? '移动' : '复制'}其余 ${rest} 项。` : '';
  return `${head}覆盖后，原有的同名项目将被替换且无法恢复。${skip}`;
}

/**
 * 从另一台服务器复制过来时「存在同名项目」的正文（远程桌面设计稿第 9 块方案 A，所有者 2026-12-16「按推荐」）：
 * 写明从哪台复制到哪台、目标目录的完整路径，覆盖会替换哪台上的文件才看得清。同名的里有文件夹时写明文件夹是合并
 */
export function copyClashMessage(from: string, to: string, dest: string, clashes: readonly FileEntry[], total: number): string {
  const names = clashes.map((c) => c.name);
  const where = `从 ${from} 复制到 ${to} 的「${normalizePath(dest)}」时，目标中`;
  const head = names.length === 1 ? `${where}已有 ${names[0]}。` : `${where}已存在 ${names.length} 个同名项目：${listNames(names)}。`;
  const effect = clashes.some((c) => c.kind === 'dir')
    ? '覆盖时同名文件夹将合并，其中的同名文件将被替换且无法恢复。'
    : '覆盖后，目标中原有的同名项目将被替换且无法恢复。';
  const rest = total - clashes.length;
  const skip = rest > 0 ? `选择「跳过」将只复制其余 ${rest} 项。` : '';
  return `${head}${effect}${skip}`;
}

/**
 * 「移动到…」输入框里的路径 → 绝对路径：以 / 开头的照写；~ 是家目录；其余从项目所在的文件夹算起。
 * 空的返回 null
 */
export function resolveTarget(input: string, dir: string, home: string | null): string | null {
  const text = input.trim();
  if (!text) return null;
  if (text.startsWith('/')) return normalizePath(text);
  if (home && (text === '~' || text.startsWith('~/'))) return joinPath(home, text.slice(1));
  return joinPath(dir, text);
}

/** 拖动时指针旁的文字：一项写名字，多项写「名称 等 N 项」 */
export function dragLabel(list: readonly FileEntry[]): string {
  const first = list[0]?.name ?? '';
  return list.length > 1 ? `${first} 等 ${list.length} 项` : first;
}

/**
 * 移动的确认、对话框标题里说的是哪些：一项写「名称」，多项写「 N 个项目」。
 * 多项时前面带一个空格，直接接在中文后面（「移动 2 个项目」「确定要将 2 个项目移动到…」）
 */
export function itemsText(list: readonly FileEntry[]): string {
  const one = list.length === 1 ? list[0] : undefined;
  return one ? `「${one.name}」` : ` ${list.length} 个项目`;
}
