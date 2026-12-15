import type { DownloadDirResult, FileDragPayload, FileEntry, PermScope, SshSession } from '../types';
import {
  blockedReason,
  clashMessage,
  copyClashMessage,
  copyNames,
  fileClipboard,
  nameClashes,
  selfOverwrite,
  type AskClash,
  type ClipMode,
} from './file-clipboard';
import { copyRoute, SOURCE_GONE } from './file-drag';
import { ancestors, basename, joinPath, normalizePath, parentPath } from './paths';
import { emptySelection, pruneSelection, type Selection } from './selection';
import type { FilesPack } from './session-move';
import { Store } from './store';
import {
  isActive,
  isTransferCancelled,
  localLocation,
  queueTransfers,
  recordUntransferred,
  transfersStore,
  type QueueEntry,
  type QueuedTransfer,
  type TransferDir,
} from './transfers-store';
import { foldersToCreate, type UploadItem } from './upload-items';

/** 左侧目录树的节点。children 为 null 表示还没加载过 */
export interface TreeNode {
  path: string;
  name: string;
  children: TreeNode[] | null;
  expanded: boolean;
  loading: boolean;
}

export interface FileBrowserState {
  home: string | null;
  cwd: string | null;
  entries: FileEntry[];
  /** 列表还没有可显示的：第一次进这个目录、或者上次列失败了，正在等服务器 */
  loading: boolean;
  /**
   * 正在向服务器核对显示着的列表：进了记住的目录（先显示上次的列表）、或者刷新当前目录。
   * 和 loading 不同，列表照常显示、照常能操作；界面上「刷新」按钮转圈（超过 0.25 秒才转）
   */
  refreshing: boolean;
  /** 列目录失败的原因 */
  error: string | null;
  /** 最近一次新建 / 删除 / 改名 / 传输失败的原因 */
  opError: string | null;
  /** 选中的文件名（core/selection.ts） */
  selection: Selection;
  /** 要等一会儿的操作（删除整个文件夹这类），文件表中间显示“正在删除…” */
  busy: string | null;
  root: TreeNode;
}

const ROOT: TreeNode = { path: '/', name: '/', children: null, expanded: true, loading: false };

// ---- 记住进过的目录、预读子文件夹（所有者 2026-12-08 定，docs/specs/file-ops.md「记住进过的目录」）----

/** 最多记住几个目录；超出时丢掉最久没用到的 */
export const CACHE_DIRS_MAX = 300;
/** 记住的目录里合计最多几项（一项几百字节，合计十几 MB 以内）；超出时丢掉最久没用到的 */
export const CACHE_ENTRIES_MAX = 50_000;
/** 一个目录超过这么多项就不记（几万个文件的目录），每次进都重新列 */
export const CACHE_DIR_ENTRIES_MAX = 20_000;
/** 进一个目录后最多预读几个子文件夹，一个一个读 */
export const PRELOAD_MAX = 20;
/** 预读一个子文件夹超过这么久算慢；慢了 PRELOAD_SLOW_LIMIT 次，这个连接就不再预读 */
export const PRELOAD_SLOW_MS = 1500;
const PRELOAD_SLOW_LIMIT = 2;
/** 这些目录和它们下面不预读：内核的虚拟文件系统，列起来慢，平时也不会逐个点开 */
const PRELOAD_SKIP = ['/proc', '/sys', '/dev'];

function underAny(path: string, roots: readonly string[]): boolean {
  return roots.some((r) => r === '/' || path === r || path.startsWith(`${r}/`));
}

export interface FileBrowserOptions {
  /** 要不要预读子文件夹：App 里是文件页的「预加载子文件夹」开关（core/settings.ts）。不给时不预读 */
  preload?: () => boolean;
  /** 列完当前目录后等多久再开始预读，连着往下进几层时不白读；默认 300 毫秒 */
  preloadDelayMs?: number;
  /** 现在的时间（毫秒），量预读快慢用 */
  now?: () => number;
  /**
   * 会话从别的窗口搬过来时（docs/specs/tab-windows.md）：init 进这个目录（不是家目录），
   * 再把原来展开着的文件夹逐个展开，已经不在了的跳过。由原窗口的 exportState 给
   */
  restore?: FilesPack;
  /**
   * 本会话的身份：在两台服务器之间复制（docs/specs/tab-windows.md）时拼路线文字、判断是不是同一台、是不是同一条会话。
   * server 是显示用的连接名；hostKey 是 core/file-drag.ts 的 serverKey；ref 是后端会话号（SshSession.ref），没有时为 null。
   * 不给时本文件区既拖不出、也接不了别的服务器的文件
   */
  self?: { server: string; hostKey: string; ref: () => string | null };
}

function sortEntries(entries: FileEntry[]): FileEntry[] {
  return [...entries].sort((a, b) => {
    const da = a.kind === 'dir' ? 0 : 1;
    const db = b.kind === 'dir' ? 0 : 1;
    if (da !== db) return da - db;
    return a.name.localeCompare(b.name, 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
  });
}

function updateNode(node: TreeNode, path: string, fn: (n: TreeNode) => TreeNode): TreeNode {
  if (node.path === path) return fn(node);
  if (!node.children || !path.startsWith(node.path === '/' ? '/' : `${node.path}/`)) return node;
  let changed = false;
  const children = node.children.map((c) => {
    const next = updateNode(c, path, fn);
    if (next !== c) changed = true;
    return next;
  });
  return changed ? { ...node, children } : node;
}

function findNode(node: TreeNode, path: string): TreeNode | null {
  if (node.path === path) return node;
  if (!node.children) return null;
  for (const c of node.children) {
    if (path === c.path || path.startsWith(`${c.path}/`)) return findNode(c, path);
  }
  return null;
}

function errorText(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  return String(err);
}

/** 改权限时真正要改的项：符号链接不改（SFTP 改链接的权限会改到它指向的文件上） */
export function chmodTargets(list: readonly FileEntry[]): FileEntry[] {
  return list.filter((e) => e.kind !== 'link');
}

/** 打包传输解压出来的几项 → 传输记录里显示的位置：一项写它的路径，多项写第一项再加「等 N 项」 */
export function packedLocation(paths: readonly string[]): string | null {
  const first = paths[0];
  const where = first === undefined ? null : localLocation(first);
  if (!where) return null;
  return paths.length === 1 ? where : `${where} 等 ${paths.length} 项`;
}

/** 快速删除要删的绝对路径 */
export function removeFastPaths(dir: string, list: readonly FileEntry[]): string[] {
  return list.map((e) => joinPath(dir, e.name));
}

/** 快速删除确认框里给人看的命令，和内核实际执行的一样逐个加单引号（crates/ssh-core/src/remote_cmd.rs） */
export function removeFastCommand(dir: string, list: readonly FileEntry[]): string {
  const quoted = removeFastPaths(dir, list).map((p) => `'${p.replace(/'/g, `'\\''`)}'`);
  return `rm -rf -- ${quoted.join(' ')}`;
}

/**
 * 重命名对话框里填的名字 → 要改成的名字。原样确定、或者去掉首尾空格后和原来一样时返回 null，什么也不做：
 * 原名首尾带空格的（「 a.txt 」）原样确定时不能被悄悄改成「a.txt」
 */
export function renameTarget(current: string, input: string): string | null {
  if (input === current) return null;
  const name = input.trim();
  return name === current ? null : name;
}

/**
 * 一个会话的 SFTP 浏览状态：当前目录、文件列表、目录树。
 * 由 SessionManager 持有，切换标签回来时状态还在。
 */
export class FileBrowser {
  readonly store = new Store<FileBrowserState>({
    home: null,
    cwd: null,
    entries: [],
    loading: true,
    refreshing: false,
    error: null,
    opError: null,
    selection: emptySelection,
    busy: null,
    root: ROOT,
  });

  /** 递增序号，丢弃过期的 listDir 结果 */
  private seq = 0;
  /**
   * 进过的目录：路径 → 排好序的列表。只在内存里，连接断开、关标签时整个文件区连同它一起扔掉。
   * Map 的顺序就是用到的先后：用到一次挪到最后，超上限时从头丢
   */
  private readonly cache = new Map<string, FileEntry[]>();
  private cachedEntries = 0;
  /** 预读的轮次：进目录、做了改动文件的操作时加一，进行中的那一轮看到就停 */
  private preloadRun = 0;
  private slowPreloads = 0;
  private disposed = false;
  private readonly preload: () => boolean;
  private readonly preloadDelayMs: number;
  private readonly now: () => number;
  private restore: FilesPack | null;
  /** 本文件区登记过的传输（transfersStore 里的编号），结束了的在 transferring 里拿掉 */
  private readonly jobs = new Set<string>();
  private readonly self: FileBrowserOptions['self'] | null;

  constructor(
    private readonly session: SshSession,
    options: FileBrowserOptions = {},
  ) {
    this.preload = options.preload ?? (() => false);
    this.preloadDelayMs = options.preloadDelayMs ?? 300;
    this.now = options.now ?? (() => Date.now());
    this.restore = options.restore ?? null;
    this.self = options.self ?? null;
  }

  private patch(p: Partial<FileBrowserState>): void {
    this.store.set((s) => ({ ...s, ...p }));
  }

  async init(): Promise<void> {
    const restore = this.restore;
    this.restore = null;
    try {
      const home = normalizePath(await this.session.homeDir());
      this.patch({ home });
      await this.open(restore?.cwd ?? home);
      if (restore) for (const path of restore.expanded) await this.expand(path);
    } catch (err) {
      this.patch({ loading: false, error: errorText(err) });
    }
  }

  /**
   * 搬去别的窗口时带走的状态：当前目录、目录树上展开着的文件夹。收起的文件夹里面即使展开过也看不见，不算；
   * 父文件夹排在前面，restore 时按顺序展开就行
   */
  exportState(): FilesPack {
    const { cwd, root } = this.store.get();
    const expanded: string[] = [];
    const walk = (node: TreeNode) => {
      for (const child of node.children ?? []) {
        if (!child.expanded) continue;
        expanded.push(child.path);
        walk(child);
      }
    };
    walk(root);
    return { cwd, expanded };
  }

  /** 本文件区发起的上传、下载、服务器之间复制还有排队中或正在传的（这时不能把会话移到别的窗口：进度回调在本窗口里） */
  transferring(): boolean {
    const active = new Set(transfersStore.get().filter(isActive).map((t) => t.id));
    for (const id of this.jobs) if (!active.has(id)) this.jobs.delete(id);
    return this.jobs.size > 0;
  }

  /** 登记一批传输，记下是本文件区的（transferring 用） */
  private queue(dir: TransferDir, entries: readonly QueueEntry[]): QueuedTransfer[] {
    const jobs = queueTransfers(dir, entries);
    for (const job of jobs) this.jobs.add(job.id);
    return jobs;
  }

  /** 恢复时展开一个文件夹：只展开、不收起；上面几层还没列过的先列出来。树上没有这个文件夹（已经不在了）就跳过 */
  private async expand(path: string): Promise<void> {
    for (const p of ancestors(path)) {
      if (this.disposed) return;
      const node = findNode(this.store.get().root, p);
      if (!node) return;
      if (p !== path) {
        if (node.children === null) await this.loadChildren(p);
        continue;
      }
      if (!node.expanded) this.patch({ root: updateNode(this.store.get().root, p, (n) => ({ ...n, expanded: true })) });
      if (node.children === null) await this.loadChildren(p);
    }
  }

  /**
   * 进目录。进的是当前目录（刷新）时保留选中（列完去掉已经没有的），也不清掉刚才操作失败的提示：
   * 删除、上传完都会刷新，提示要留着。刷新时列表照常显示，只把 refreshing 置上。
   * 换了目录时旧目录的选中和报错马上清掉。进过的目录先显示记住的列表，同时向服务器核对一遍，有变化再换上；
   * 没进过的先清空等新列表：旧行配上新目录会拼出不存在的路径。
   * 列完当前目录后，趁空闲预读它下面的子文件夹（startPreload）
   */
  async open(path: string): Promise<void> {
    const target = normalizePath(path);
    const seq = ++this.seq;
    this.stopPreload();
    const state = this.store.get();
    if (target === state.cwd) {
      // 还没列出来过、或者上次列失败了：和第一次进一样等
      this.patch(!state.loading && !state.error ? { refreshing: true } : { loading: true, refreshing: false });
    } else {
      const hit = this.recall(target);
      this.patch({
        cwd: target,
        entries: hit ?? [],
        loading: !hit,
        refreshing: !!hit,
        error: null,
        selection: emptySelection,
        opError: null,
      });
    }
    try {
      const entries = sortEntries(await this.session.listDir(target));
      if (seq !== this.seq) return;
      this.remember(target, entries);
      const names = entries.map((e) => e.name);
      this.patch({
        entries,
        loading: false,
        refreshing: false,
        error: null,
        selection: pruneSelection(this.store.get().selection, names),
      });
      this.setChildren(target, entries);
      this.startPreload(target, entries);
    } catch (err) {
      if (seq !== this.seq) return;
      // 记住的列表已经不对了（目录删了、没有权限了）：忘掉，换成失败原因
      this.forget(target);
      this.patch({ entries: [], loading: false, refreshing: false, error: errorText(err) });
    }
    void this.reveal(target);
  }

  up(): void {
    const { cwd } = this.store.get();
    const parent = cwd ? parentPath(cwd) : null;
    if (parent) void this.open(parent);
  }

  refresh(): void {
    const { cwd } = this.store.get();
    if (cwd) void this.open(cwd);
  }

  /** 别处改了 dir 里的文件（比如编辑器存了一个文件）：正开着就刷新，没开着就忘掉记住的列表 */
  refreshIfShowing(dir: string): void {
    this.changed([dir]);
  }

  /**
   * 改动了这些目录里的文件：正开着的刷新；其他的忘掉记住的列表，下次进去重新列，不先显示过时的。
   * 也停下正在进行的预读，不跟操作抢 SFTP
   */
  private changed(dirs: readonly string[]): void {
    this.stopPreload();
    const { cwd } = this.store.get();
    for (const dir of new Set(dirs.map(normalizePath))) {
      if (dir === cwd) void this.open(dir);
      else this.forget(dir);
    }
  }

  /** 记住的有没有 dir（测试用） */
  hasCached(dir: string): boolean {
    return this.cache.has(normalizePath(dir));
  }

  private remember(dir: string, entries: FileEntry[]): void {
    this.forget(dir);
    if (entries.length > CACHE_DIR_ENTRIES_MAX) return;
    this.cache.set(dir, entries);
    this.cachedEntries += entries.length;
    for (const [old, list] of this.cache) {
      if (old === dir || (this.cache.size <= CACHE_DIRS_MAX && this.cachedEntries <= CACHE_ENTRIES_MAX)) break;
      this.cache.delete(old);
      this.cachedEntries -= list.length;
    }
  }

  /** 取记住的列表，并挪到最近用到 */
  private recall(dir: string): FileEntry[] | undefined {
    const list = this.cache.get(dir);
    if (list) {
      this.cache.delete(dir);
      this.cache.set(dir, list);
    }
    return list;
  }

  private forget(dir: string): void {
    const list = this.cache.get(dir);
    if (!list) return;
    this.cache.delete(dir);
    this.cachedEntries -= list.length;
  }

  /** path 和它下面各层都忘掉：文件夹删了、移走了、改了名、连里面一起改了权限 */
  private forgetTree(path: string): void {
    const root = normalizePath(path);
    for (const dir of [...this.cache.keys()]) if (underAny(dir, [root])) this.forget(dir);
  }

  private stopPreload(): void {
    this.preloadRun++;
  }

  /** 进完 dir 后预读它下面的子文件夹：跳过隐藏的、记住了的、系统目录，最多 PRELOAD_MAX 个 */
  private startPreload(dir: string, entries: readonly FileEntry[]): void {
    if (this.disposed || !this.preload() || this.slowPreloads >= PRELOAD_SLOW_LIMIT) return;
    const todo = entries
      .filter((e) => e.kind === 'dir' && !e.name.startsWith('.'))
      .map((e) => joinPath(dir, e.name))
      .filter((p) => !underAny(p, PRELOAD_SKIP) && !this.cache.has(p))
      .slice(0, PRELOAD_MAX);
    if (todo.length === 0) return;
    void this.preloadEach(++this.preloadRun, todo);
  }

  private async preloadEach(run: number, todo: readonly string[]): Promise<void> {
    await new Promise((r) => setTimeout(r, this.preloadDelayMs));
    for (const path of todo) {
      if (run !== this.preloadRun || !this.idle()) return;
      if (this.cache.has(path)) continue;
      const started = this.now();
      let entries: FileEntry[];
      try {
        entries = sortEntries(await this.session.listDir(path));
      } catch {
        // 列不了的（没有权限）跳过，点进去时照常报原因
        continue;
      }
      if (run !== this.preloadRun || this.disposed) return;
      this.remember(path, entries);
      this.setChildren(path, entries);
      if (this.now() - started > PRELOAD_SLOW_MS && ++this.slowPreloads >= PRELOAD_SLOW_LIMIT) return;
    }
  }

  /** 能接着预读：开关开着、当前目录没在列、没有要等的操作、也没有上传下载 */
  private idle(): boolean {
    const s = this.store.get();
    return (
      !this.disposed && this.preload() && !s.loading && !s.refreshing && s.busy === null && !transfersStore.get().some(isActive)
    );
  }

  setSelection(selection: Selection): void {
    if (this.store.get().selection !== selection) this.patch({ selection });
  }

  /** 跟着符号链接看它指向什么；看不了返回 null */
  async statTarget(path: string): Promise<FileEntry | null> {
    return this.session.stat(path).catch(() => null);
  }

  /** dest 里现有的项目（查同名用）：是当前目录、而且列表已和服务器核对过的用列好的，否则去列一次（列不了当作空的） */
  async existing(dest: string): Promise<FileEntry[]> {
    const { cwd, entries, loading, refreshing } = this.store.get();
    return normalizePath(dest) === cwd && !loading && !refreshing ? entries : this.peek(dest);
  }

  /** 列一个目录但不进去（拖到某个文件夹上时查有没有同名的）；列不了当作空的 */
  async peek(dir: string): Promise<FileEntry[]> {
    return this.session.listDir(dir).catch(() => []);
  }

  /** 选中的项，按列表顺序 */
  selectedEntries(): FileEntry[] {
    const { entries, selection } = this.store.get();
    return entries.filter((e) => selection.ids.has(e.name));
  }

  /** 展开 / 折叠树节点；第一次展开时才加载子目录 */
  async toggleNode(path: string): Promise<void> {
    const node = findNode(this.store.get().root, path);
    if (!node) return;
    if (node.expanded) {
      this.patch({ root: updateNode(this.store.get().root, path, (n) => ({ ...n, expanded: false })) });
      return;
    }
    this.patch({ root: updateNode(this.store.get().root, path, (n) => ({ ...n, expanded: true })) });
    if (node.children === null) await this.loadChildren(path);
  }

  /** 树上展开一层：记住了的直接用，否则去列（列到的也记住，点进去时不用等） */
  private async loadChildren(path: string): Promise<void> {
    const hit = this.recall(path);
    if (hit) {
      this.setChildren(path, hit);
      return;
    }
    this.patch({ root: updateNode(this.store.get().root, path, (n) => ({ ...n, loading: true })) });
    try {
      const entries = sortEntries(await this.session.listDir(path));
      this.remember(path, entries);
      this.setChildren(path, entries);
    } catch {
      // 读不了就当空目录，树上不报错，文件表那边会显示原因
      this.setChildren(path, []);
    }
  }

  private setChildren(path: string, entries: FileEntry[]): void {
    const dirs = sortEntries(entries.filter((e) => e.kind === 'dir'));
    this.patch({
      root: updateNode(this.store.get().root, path, (n) => {
        const old = new Map((n.children ?? []).map((c) => [c.path, c]));
        return {
          ...n,
          loading: false,
          children: dirs.map((d) => {
            const p = joinPath(path, d.name);
            return old.get(p) ?? { path: p, name: d.name, children: null, expanded: false, loading: false };
          }),
        };
      }),
    });
  }

  /** 把 path 的每一级祖先展开并加载出来，让树上能看到当前目录 */
  private async reveal(path: string): Promise<void> {
    for (const p of ancestors(path)) {
      if (p === path) break;
      const node = findNode(this.store.get().root, p);
      if (!node) return;
      if (node.children === null) await this.loadChildren(p);
      if (!node.expanded) {
        this.patch({ root: updateNode(this.store.get().root, p, (n) => ({ ...n, expanded: true })) });
      }
    }
  }

  // 下面的文件操作都由调用方传入 dir：发起操作（打开菜单、按快捷键、弹确认框）时画面上的目录。
  // 不在执行时读当前目录：勾着「跟随终端目录」时它可能在确认框弹着时就换了，会删到新目录里的同名项

  private async op(dir: string, run: () => Promise<void>): Promise<boolean> {
    try {
      await run();
      this.patch({ opError: null });
      this.changed([dir]);
      return true;
    } catch (err) {
      this.patch({ opError: errorText(err) });
      return false;
    }
  }

  mkdir(dir: string, name: string): Promise<boolean> {
    return this.op(dir, () => this.session.mkdir(joinPath(dir, name)));
  }

  /** 新建空文件；已经有同名的就报错，不覆盖 */
  createFile(dir: string, name: string): Promise<boolean> {
    const path = joinPath(dir, name);
    return this.op(dir, async () => {
      if (await this.statTarget(path)) throw new Error(`已存在名为「${name}」的项目`);
      await this.session.upload(path, new Blob([]));
    });
  }

  /** 删除，文件夹连同里面的内容一起删。一项失败不影响其他项，最后报第一个失败的 */
  async removeMany(dir: string, list: readonly FileEntry[]): Promise<void> {
    if (list.length === 0) return;
    // 文件夹里东西多时要删一阵子，表中间提示一下，不然像没反应
    const slow = list.some((e) => e.kind === 'dir');
    if (slow) this.patch({ busy: '正在删除…' });
    let failed: string | null = null;
    for (const entry of list) {
      try {
        await this.session.remove(joinPath(dir, entry.name), entry.kind === 'dir');
      } catch (err) {
        failed ??= `删除「${entry.name}」失败：${errorText(err)}`;
      }
      this.forgetTree(joinPath(dir, entry.name));
    }
    this.patch({ busy: null, opError: failed });
    this.changed([dir]);
  }

  rename(dir: string, entry: FileEntry, newName: string): Promise<boolean> {
    if (newName === entry.name) return Promise.resolve(false);
    return this.op(dir, async () => {
      try {
        await this.session.rename(joinPath(dir, entry.name), joinPath(dir, newName));
      } catch (err) {
        throw new Error(`重命名失败：${errorText(err)}`);
      }
      this.forgetTree(joinPath(dir, entry.name));
      this.forgetTree(joinPath(dir, newName));
    });
  }

  // ---- 剪切、复制、粘贴、移动（docs/specs/file-ops.md「移动和复制」）----

  /**
   * 剪切 / 复制 dir 里的 list，记进剪贴板（core/file-clipboard.ts），换掉原来的。
   * 复制的同时记下来源会话（dragPayload），同一个窗口里别的服务器的文件区可以粘贴
   */
  clip(mode: ClipMode, dir: string, list: readonly FileEntry[]): void {
    if (list.length === 0) return;
    const source = mode === 'copy' ? this.dragPayload(dir, list) : null;
    fileClipboard.set({ mode, owner: this, dir, entries: [...list], source });
  }

  /** 取消剪切（Esc）：剪贴板里是这个文件区剪切的就清掉，返回清了没有 */
  cancelCut(): boolean {
    const clip = fileClipboard.get();
    if (clip?.owner !== this || clip.mode !== 'cut') return false;
    fileClipboard.set(null);
    return true;
  }

  /** 连接断开、标签关掉：停下预读、扔掉记住的目录；剪贴板里是这个文件区的就清掉（剪贴板只在同一个连接里有效） */
  dispose(): void {
    this.disposed = true;
    this.stopPreload();
    this.cache.clear();
    this.cachedEntries = 0;
    if (fileClipboard.get()?.owner === this) fileClipboard.set(null);
  }

  /**
   * 剪贴板里的能不能粘贴到 dest：是这个连接剪切 / 复制的，而且不是放进它自己里面、不是剪切到原来的文件夹；
   * 别的连接「复制」的，能从那台服务器复制过来（canCopyFrom）时也能粘贴。「剪切」的只认这个连接
   */
  canPaste(dest: string): boolean {
    const clip = fileClipboard.get();
    if (!clip) return false;
    if (clip.owner === this) return blockedReason(clip.mode, clip.dir, clip.entries, dest) === null;
    return clip.mode === 'copy' && clip.source !== null && this.canCopyFrom(clip.source, dest);
  }

  /**
   * 粘贴到 dest：剪切的移动过去（成功后清空剪贴板），复制的在服务器上复制一份；
   * 别的连接复制的从那台服务器直接复制过来（copyFromSession）
   */
  async paste(dest: string, ask: AskClash): Promise<void> {
    const clip = fileClipboard.get();
    if (!clip) return;
    if (clip.owner !== this) {
      if (clip.mode === 'copy' && clip.source && this.canCopyFrom(clip.source, dest)) {
        await this.copyFromSession(clip.source, dest, ask);
      }
      return;
    }
    if (clip.mode === 'copy') {
      await this.copyMany(clip.dir, clip.entries, dest, ask);
      return;
    }
    const done = await this.moveMany(clip.dir, clip.entries, dest, ask);
    if (done && fileClipboard.get() === clip) fileClipboard.set(null);
  }

  /**
   * 同名的问一次（和上传一样，全部覆盖或全部跳过）。返回要做的项和要先删掉的目标；取消、或者覆盖会删掉源自己时返回 null。
   * sameFs 为 false（源在另一台服务器上）时不查「覆盖会删掉源自己」：两边的路径不在同一个文件系统里
   */
  private async settleClashes(
    mode: ClipMode,
    dir: string,
    list: readonly FileEntry[],
    dest: string,
    ask: AskClash,
    sameFs = true,
    message?: (clashes: readonly FileEntry[]) => string,
  ): Promise<{ items: FileEntry[]; replace: Map<string, FileEntry> } | null> {
    const clashes = nameClashes(list, await this.existing(dest));
    if (clashes.length === 0) return { items: [...list], replace: new Map() };
    const choice = await ask(message ? message(clashes) : clashMessage(mode, dest, clashes, list.length));
    if (choice === 'cancel') return null;
    const names = new Set(clashes.map((c) => c.name));
    if (choice === 'skip') return { items: list.filter((e) => !names.has(e.name)), replace: new Map() };
    const self = sameFs ? selfOverwrite(dir, dest, clashes) : null;
    if (self !== null) {
      this.patch({ opError: `无法覆盖「${self}」：要${mode === 'cut' ? '移动' : '复制'}的项目位于其中` });
      return null;
    }
    return { items: [...list], replace: new Map(clashes.map((c) => [c.name, c])) };
  }

  /**
   * 覆盖前先把原有的同名项目改名挪到一边（同一文件夹里的隐藏名字，rename 一步完成），返回新路径。
   * 移动、复制成功后再删掉它；失败了改回原名，原有的不会因为这次失败而丢（不先删目标）
   */
  private async setAside(path: string): Promise<string> {
    const tag = `${Date.now().toString(36)}${Math.floor(Math.random() * 46656).toString(36)}`;
    const aside = joinPath(parentPath(path) ?? '/', `.${basename(path)}.evershell-old-${tag}`);
    await this.session.rename(path, aside);
    return aside;
  }

  /** 移动、复制失败后把挪开的原有项目改回原名，再报原来的错；改不回去时一并说明它现在叫什么 */
  private async restoreAside(aside: string, path: string, err: unknown): Promise<never> {
    try {
      await this.session.rename(aside, path);
    } catch {
      throw new Error(`${errorText(err)}。原有的同名项目未能恢复，现名为「${basename(aside)}」，请手动改回原名`);
    }
    throw err;
  }

  /** 覆盖完成后挪开的原有项目没删掉：报出来，免得留下看不见的隐藏文件 */
  private static leftoverText(asides: readonly string[]): string {
    return `覆盖已完成，但原有的同名项目未能删除，现名为${asides.map((a) => `「${basename(a)}」`).join('、')}，请手动删除`;
  }

  /**
   * 移动：SFTP rename 换到 dest 里，名字不变。不能移动到原来的文件夹、自己或自己里面（报在文件表上方）；
   * 同名的问 ask，覆盖时原有的先挪开（setAside），移好了再删，移失败了改回去。一项失败不影响其他项，最后报第一个失败的。
   * 返回是否动手做了（取消、不允许时为 false）
   */
  async moveMany(dir: string, list: readonly FileEntry[], dest: string, ask: AskClash): Promise<boolean> {
    if (list.length === 0) return false;
    const blocked = blockedReason('cut', dir, list, dest);
    if (blocked) {
      this.patch({ opError: blocked });
      return false;
    }
    const plan = await this.settleClashes('cut', dir, list, dest, ask);
    if (!plan) return false;
    // 覆盖文件夹最后要删掉整个原有的文件夹，可能要一阵子
    const slow = [...plan.replace.values()].some((e) => e.kind === 'dir');
    if (slow) this.patch({ busy: '正在移动…' });
    let failed: string | null = null;
    const leftovers: string[] = [];
    for (const entry of plan.items) {
      const from = joinPath(dir, entry.name);
      const to = joinPath(dest, entry.name);
      this.forgetTree(from);
      this.forgetTree(to);
      try {
        const old = plan.replace.get(entry.name);
        if (!old) {
          await this.session.rename(from, to);
          continue;
        }
        const aside = await this.setAside(to);
        await this.session.rename(from, to).catch((err: unknown) => this.restoreAside(aside, to, err));
        await this.session.remove(aside, old.kind === 'dir').catch(() => leftovers.push(aside));
      } catch (err) {
        failed ??= `移动「${entry.name}」失败：${errorText(err)}`;
      }
    }
    if (!failed && leftovers.length > 0) failed = FileBrowser.leftoverText(leftovers);
    this.patch({ busy: null, opError: failed });
    this.refreshAfter([dir, dest]);
    return true;
  }

  /**
   * 复制：服务器上 cp -R -P -p（SshSession.copy，路径交给内核，不拼命令）。复制到原来的文件夹时自动起名
   * 「名称 副本」，不问；复制到别处时同名的问 ask。不同名的一次复制完；要覆盖的一项一项来：原有的先挪开（setAside），
   * 复制好了再删（removeFast），复制失败了删掉复制到一半的、把原有的改回去。返回是否动手做了
   */
  async copyMany(dir: string, list: readonly FileEntry[], dest: string, ask: AskClash): Promise<boolean> {
    if (list.length === 0) return false;
    const blocked = blockedReason('copy', dir, list, dest);
    if (blocked) {
      this.patch({ opError: blocked });
      return false;
    }
    let items: { from: string; to: string }[];
    let replace = new Set<string>();
    if (normalizePath(dest) === normalizePath(dir)) {
      const names = copyNames(list, await this.existing(dest));
      items = list.map((e, i) => ({ from: joinPath(dir, e.name), to: joinPath(dest, names[i]!) }));
    } else {
      const plan = await this.settleClashes('copy', dir, list, dest, ask);
      if (!plan) return false;
      items = plan.items.map((e) => ({ from: joinPath(dir, e.name), to: joinPath(dest, e.name) }));
      replace = new Set([...plan.replace.keys()].map((name) => joinPath(dest, name)));
    }
    if (items.length === 0) return true;
    for (const { to } of items) this.forgetTree(to);
    this.patch({ busy: '正在复制…' });
    let failed: string | null = null;
    const asides: string[] = [];
    try {
      const plain = items.filter((i) => !replace.has(i.to));
      if (plain.length > 0) await this.session.copy(plain);
      for (const item of items.filter((i) => replace.has(i.to))) {
        const aside = await this.setAside(item.to);
        try {
          await this.session.copy([item]);
        } catch (err) {
          await this.session.removeFast([item.to]).catch(() => undefined);
          await this.restoreAside(aside, item.to, err);
        }
        asides.push(aside);
      }
    } catch (err) {
      failed = errorText(err);
    }
    if (asides.length > 0) {
      const removed = await this.session.removeFast(asides).then(
        () => true,
        () => false,
      );
      if (!removed && !failed) failed = FileBrowser.leftoverText(asides);
    }
    this.patch({ busy: null, opError: failed });
    this.refreshAfter([dest]);
    return true;
  }

  /** 移动到 target 行不行（「移动到…」对话框按「移动」时查）：不行时返回原因 */
  async moveTargetError(dir: string, list: readonly FileEntry[], target: string): Promise<string | null> {
    const blocked = blockedReason('cut', dir, list, target);
    if (blocked) return blocked;
    const there = await this.statTarget(target);
    if (!there) return `无法移动：「${target}」不存在或无法访问`;
    if (there.kind !== 'dir') return `无法移动：「${target}」不是文件夹`;
    return null;
  }

  /** dir 里的文件夹，按名称排好（「移动到…」对话框里列出来选）；列不了当作没有 */
  async listFolders(dir: string): Promise<FileEntry[]> {
    return sortEntries((await this.peek(dir)).filter((e) => e.kind === 'dir'));
  }

  /**
   * 移动、复制完：涉及的目录正开着就刷新，没开着的忘掉记住的列表；
   * 左边树上已经展开过的那一层重新列，新来的、搬走的文件夹跟着变
   */
  private refreshAfter(dirs: readonly string[]): void {
    const { cwd, root } = this.store.get();
    this.changed(dirs);
    for (const dir of new Set(dirs.map(normalizePath))) {
      if (dir !== cwd && findNode(root, dir)?.children) void this.loadChildren(dir);
    }
  }

  /**
   * 上传到 dest：先按层建好文件夹（已经有的直接用），再一个个传文件。
   * 文件先全部登记成排队中，传之前、传的途中都能取消；取消的不算失败。
   * 同名的覆不覆盖由调用方先问好（core/upload-items.ts 的 findClashes）
   */
  async upload(dest: string, items: readonly UploadItem[]): Promise<void> {
    if (items.length === 0) return;
    const at = (rel: string) => joinPath(dest, rel);
    for (const rel of foldersToCreate(items)) {
      try {
        await this.ensureDir(at(rel));
      } catch (err) {
        // 文件夹建不了，里面的文件也传不了，整批停下
        this.patch({ opError: `无法创建文件夹「${rel}」：${errorText(err)}` });
        this.afterUpload(dest, items);
        return;
      }
    }
    const files = items.flatMap(({ path, file }) => (file ? [{ rel: path, file }] : []));
    const jobs = this.queue(
      'up',
      files.map(({ rel, file }) => ({ name: file.name, route: `本机 → ${parentPath(at(rel)) ?? dest}`, total: file.size })),
    );
    for (const [i, { rel, file }] of files.entries()) {
      try {
        await jobs[i]!.run((onProgress, signal) => this.session.upload(at(rel), file, onProgress, signal));
      } catch (err) {
        if (isTransferCancelled(err)) continue;
        this.patch({ opError: `上传「${rel}」失败：${errorText(err)}` });
        const rest = files.slice(i + 1).map((x, k) => ({ job: jobs[i + 1 + k]!, size: x.file.size }));
        if (await this.giveUpIfGone('up', `本机 → ${dest}`, rest)) return;
      }
    }
    this.afterUpload(dest, items);
    // 传进了别的目录（拖到左边树上）：树上那一层已经展开过的话，把新文件夹补上
    const node = findNode(this.store.get().root, dest);
    if (dest !== this.store.get().cwd && node?.children && foldersToCreate(items).length > 0) void this.loadChildren(dest);
  }

  /**
   * 上传结束（或中途停下）：传进去的各层目录忘掉记住的列表，正开着的刷新；
   * 传进的是当前目录下的文件夹（拖到某一行上）时，当前目录里那个文件夹的修改时间也变了，一并刷新
   */
  private afterUpload(dest: string, items: readonly UploadItem[]): void {
    const dirs = [dest, ...items.map(({ path }) => parentPath(joinPath(dest, path)) ?? dest)];
    const parent = parentPath(normalizePath(dest));
    if (parent && parent === this.store.get().cwd) dirs.push(parent);
    this.changed(dirs);
  }

  // ---- 在两台服务器之间复制（docs/specs/tab-windows.md「在两台服务器之间复制文件」）----
  // 只复制、不移动。目标文件区负责这次复制：查同名、问怎么办、排进传输列表、完成后刷新；
  // 数据由平台在两台服务器之间直接传（SshSession.copyFrom），不经本机磁盘

  /** 本会话现在的后端会话号；没有身份（self）、平台不支持服务器之间复制、已断开时为 null */
  private copyRef(): string | null {
    if (!this.self || this.disposed || !this.session.copyFrom) return null;
    return this.self.ref();
  }

  /**
   * 本文件区 dir 里的 list 打成跨服务器复制的来源：拖到别的服务器的文件区、「复制」后到别的连接「粘贴」时用。
   * 平台不支持（没有会话号、没有 copyFrom）、没连着、list 为空时为 null
   */
  dragPayload(dir: string, list: readonly FileEntry[]): FileDragPayload | null {
    const ref = this.copyRef();
    if (ref === null || !this.self || list.length === 0) return null;
    return { ref, server: this.self.server, hostKey: this.self.hostKey, dir: normalizePath(dir), entries: [...list] };
  }

  /**
   * 现在能不能从别的服务器复制进来（平台支持、本文件区连着），不看拖的是什么：别的窗口拖着文件经过时还拿不到内容，
   * 先按这个画能不能放；松手后拿到内容再用 canCopyFrom 细查（docs/specs/tab-windows.md「在两台服务器之间复制文件」）
   */
  acceptsCopies(): boolean {
    return this.copyRef() !== null;
  }

  /**
   * 现在能不能把 payload 放进 dest：平台支持服务器之间复制、本文件区连着、不是同一条会话（那走现有的复制、移动），
   * 同一台服务器上时目标不能在要复制的文件夹里面
   */
  canCopyFrom(payload: FileDragPayload, dest: string): boolean {
    const ref = this.copyRef();
    if (ref === null || payload.ref === ref || payload.entries.length === 0) return false;
    return this.copyBlocked(payload, dest) === null;
  }

  /** 同一台服务器上把文件夹复制进它自己里面：返回给用户看的原因（和同一个连接里复制时的文字一样）；不是同一台不查 */
  private copyBlocked(payload: FileDragPayload, dest: string): string | null {
    if (payload.hostKey !== this.self?.hostKey) return null;
    return blockedReason('copy', payload.dir, payload.entries, dest);
  }

  /**
   * 从另一台服务器（另一条会话）把 payload 复制进 dest。同名的先问一次（「存在同名项目」）：覆盖时文件直接盖、
   * 文件夹合并（和上传文件夹一样，后端先写临时文件再改名，失败、取消都不留半个文件），跳过的不传。
   * 然后一项一个传输任务，先全部登记成排队中再依次执行：文件夹先显示「正在统计文件夹…」；取消的跳过，不算失败；
   * 失败的报在文件表上方，源或本会话断开了的话剩下的不再逐个去试，合成一条记录。结束后刷新 dest。
   * 不能放（canCopyFrom 为 false）时什么也不做；同一台服务器上放进要复制的文件夹里面时报原因
   */
  async copyFromSession(payload: FileDragPayload, dest: string, ask: AskClash): Promise<void> {
    const copyFrom = this.session.copyFrom?.bind(this.session);
    const ref = this.copyRef();
    const self = this.self;
    if (!copyFrom || !self || ref === null || payload.ref === ref || payload.entries.length === 0) return;
    const target = normalizePath(dest);
    const blocked = this.copyBlocked(payload, target);
    if (blocked) {
      this.patch({ opError: blocked });
      return;
    }
    const sameFs = payload.hostKey === self.hostKey;
    // 同名提示写明从哪台复制到哪台（copyClashMessage）
    const plan = await this.settleClashes('copy', payload.dir, payload.entries, target, ask, sameFs, (clashes) =>
      copyClashMessage(payload.server, self.server, target, clashes, payload.entries.length),
    );
    // 等回答的时候断开了：不再开始
    if (!plan || plan.items.length === 0 || this.disposed) return;
    const { items } = plan;
    const route = copyRoute(payload, self, target);
    const jobs = this.queue(
      'copy',
      items.map((e) =>
        e.kind === 'dir' ? { name: e.name, route, total: 0, waiting: '正在统计文件夹…' } : { name: e.name, route, total: e.size },
      ),
    );
    for (const [i, entry] of items.entries()) {
      const from = joinPath(payload.dir, entry.name);
      const to = joinPath(target, entry.name);
      try {
        await jobs[i]!.run((onProgress, signal) => copyFrom(payload.ref, from, to, entry.kind === 'dir', onProgress, signal));
      } catch (err) {
        if (isTransferCancelled(err)) continue;
        const reason = errorText(err);
        this.patch({ opError: `复制「${entry.name}」失败：${reason}` });
        const rest = items.slice(i + 1).map((x, k) => ({ job: jobs[i + 1 + k]!, size: x.kind === 'dir' ? 0 : x.size }));
        // 源会话断开只能从报错认出来（本窗口里可能没有那条会话）；本会话断开照上传的做法去查
        if (await this.giveUpIfGone('copy', route, rest, reason === SOURCE_GONE)) break;
      }
    }
    if (this.disposed) return;
    // 复制进去的各项（文件夹合并时里面各层也变了）忘掉记住的列表；拖到当前目录里某个文件夹上的，那个文件夹的修改时间也变了
    for (const entry of items) this.forgetTree(joinPath(target, entry.name));
    const parent = parentPath(target);
    this.refreshAfter(parent !== null && parent === this.store.get().cwd ? [target, parent] : [target]);
  }

  /**
   * 一项失败后看会话还在不在：断开了的话，剩下还在排队的不再逐个去试（每个都会失败一次，
   * 传几千个文件的文件夹时会刷出几千条），从列表里拿掉，合成一条「其余 N 项」的记录。
   * gone 为 true 表示调用方已经知道断开了（服务器之间复制时源会话断开），不用再查。
   * 返回是否断开了；剩下的都已取消、或者没有剩下的时不去查，返回 false
   */
  private async giveUpIfGone(
    dir: TransferDir,
    route: string,
    rest: readonly { job: QueuedTransfer; size: number }[],
    gone = false,
  ): Promise<boolean> {
    if (!rest.some(({ job }) => !job.cancelled)) return false;
    if (!gone && !(await this.sessionGone())) return false;
    // 查的这一会儿里用户又取消了的，照常显示「已取消」
    const left = rest.filter(({ job }) => !job.cancelled);
    for (const { job } of left) job.drop();
    if (left.length > 0) recordUntransferred(dir, left.length, route, left.reduce((n, r) => n + r.size, 0));
    return true;
  }

  /** 建文件夹；已经有同名的文件夹时直接用 */
  private async ensureDir(path: string): Promise<void> {
    try {
      await this.session.mkdir(path);
    } catch (err) {
      const there = await this.statTarget(path);
      if (there?.kind !== 'dir') throw err;
    }
  }

  /**
   * 传输失败后看会话还在不在：连家目录都取不到就是断开了（每次连接都是新的会话对象，断了不会再好）。
   * 断了的话剩下的不再逐个去试
   */
  private async sessionGone(): Promise<boolean> {
    return this.session.homeDir().then(
      () => false,
      () => true,
    );
  }

  /** 这个平台能不能下载整个文件夹（网页端不能，浏览器存不了文件夹） */
  get canDownloadDirs(): boolean {
    return !!this.session.downloadDir;
  }

  /** 这个平台有没有打包传输（网页端没有） */
  get canPack(): boolean {
    return !!this.session.packDownload;
  }

  /** 下载一项登记到传输列表时的样子：下载文件夹先要统计，不知道总大小 */
  private downloadEntry(dir: string, entry: FileEntry): QueueEntry {
    const folder = entry.kind === 'dir' && !!this.session.downloadDir;
    return { name: entry.name, route: `${dir} → 本机`, total: folder ? 0 : entry.size, waiting: folder ? '正在统计文件…' : null };
  }

  /** 一个个下载，先全部登记成排队中；会话断开后剩下的不再逐个去试，合成一条记录 */
  async downloadMany(dir: string, list: readonly FileEntry[]): Promise<void> {
    const jobs = this.queue(
      'down',
      list.map((e) => this.downloadEntry(dir, e)),
    );
    for (const [i, entry] of list.entries()) {
      if ((await this.runDownload(dir, entry, jobs[i]!)) !== 'failed') continue;
      const rest = list.slice(i + 1).map((e, k) => ({ job: jobs[i + 1 + k]!, size: e.kind === 'dir' ? 0 : e.size }));
      if (await this.giveUpIfGone('down', `${dir} → 本机`, rest)) return;
    }
  }

  /** 下载到本机，传输记录里写上实际存到哪（重名时后端会加序号）。返回是否下载成功，取消了的算没成功 */
  async download(dir: string, entry: FileEntry): Promise<boolean> {
    const [job] = this.queue('down', [this.downloadEntry(dir, entry)]);
    return (await this.runDownload(dir, entry, job!)) === 'done';
  }

  private async runDownload(dir: string, entry: FileEntry, job: QueuedTransfer): Promise<'done' | 'cancelled' | 'failed'> {
    const path = joinPath(dir, entry.name);
    const downloadDir = entry.kind === 'dir' ? this.session.downloadDir?.bind(this.session) : undefined;
    try {
      if (downloadDir) {
        await job.run((onProgress, signal) => downloadDir(path, onProgress, signal), {
          savedTo: (r: DownloadDirResult) => localLocation(r.path),
          renamed: (r) => r.renamed,
        });
      } else {
        await job.run((onProgress, signal) => this.session.download(path, onProgress, signal), { savedTo: localLocation });
      }
      return 'done';
    } catch (err) {
      if (isTransferCancelled(err)) return 'cancelled';
      this.patch({ opError: `下载「${entry.name}」失败：${errorText(err)}` });
      return 'failed';
    }
  }

  /** 打包传输：服务器上打成一个压缩包，下载下来自动解压（docs/specs/file-ops.md） */
  async packDownload(dir: string, list: readonly FileEntry[]): Promise<void> {
    const pack = this.session.packDownload?.bind(this.session);
    const first = list[0];
    if (!pack || !first) return;
    const label = list.length === 1 ? `${first.name}（打包）` : `${first.name} 等 ${list.length} 项（打包）`;
    const names = list.map((e) => e.name);
    const [job] = this.queue('down', [{ name: label, route: `${dir} → 本机`, total: 0, waiting: '正在服务器上打包…' }]);
    try {
      await job!.run((onProgress, signal) => pack(dir, names, onProgress, signal), {
        savedTo: packedLocation,
        revealPath: (paths) => (paths[0] === undefined ? null : localLocation(paths[0])),
      });
    } catch (err) {
      if (!isTransferCancelled(err)) this.patch({ opError: `打包传输失败：${errorText(err)}` });
    }
  }

  /**
   * 改权限，scope 见 types.ts 的 PermScope。符号链接跳过：SFTP 改链接的权限会改到它指向的文件上
   * （docs/specs/file-ops.md）。一项失败不影响其他项，最后报第一个失败的
   */
  async chmodMany(dir: string, list: readonly FileEntry[], mode: number, scope: PermScope): Promise<void> {
    const targets = chmodTargets(list);
    if (targets.length === 0) return;
    const slow = scope !== 'self' && targets.some((e) => e.kind === 'dir');
    if (slow) this.patch({ busy: '正在修改权限…' });
    let failed: string | null = null;
    for (const entry of targets) {
      try {
        await this.session.chmod(joinPath(dir, entry.name), mode, scope);
      } catch (err) {
        failed ??= `修改「${entry.name}」的权限失败：${errorText(err)}`;
      }
      // 连里面一起改的：里面各层记住的权限都不对了
      if (scope !== 'self') this.forgetTree(joinPath(dir, entry.name));
    }
    this.patch({ busy: null, opError: failed });
    this.changed([dir]);
  }

  /** 快速删除：服务器上一条 rm -rf 删掉选中的全部 */
  async removeFast(dir: string, list: readonly FileEntry[]): Promise<void> {
    if (list.length === 0) return;
    this.patch({ busy: '正在删除…' });
    let failed: string | null = null;
    try {
      await this.session.removeFast(removeFastPaths(dir, list));
    } catch (err) {
      failed = errorText(err);
    }
    for (const path of removeFastPaths(dir, list)) this.forgetTree(path);
    this.patch({ busy: null, opError: failed });
    this.changed([dir]);
  }

  /** 界面上的操作失败了（比如复制到剪贴板），和文件操作失败一样显示在文件表上方 */
  showError(message: string): void {
    this.patch({ opError: message });
  }

  clearOpError(): void {
    if (this.store.get().opError) this.patch({ opError: null });
  }

  /** 当前目录的显示名，给面包屑 / 标题用 */
  cwdName(): string {
    const { cwd } = this.store.get();
    return cwd ? basename(cwd) : '';
  }
}
