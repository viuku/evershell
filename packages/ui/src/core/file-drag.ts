import type { FileDrag, FileDragPayload, FileDragPlatform, FileEntry } from '../types';
import type { FileBrowser } from './file-browser';
import type { AskClash } from './file-clipboard';
import { normalizePath } from './paths';
import { Store } from './store';

// 在两台服务器之间复制文件（docs/specs/tab-windows.md「在两台服务器之间复制文件」）用到的文字和标识，纯函数。
// 复制本身由目标文件区负责（core/file-browser.ts 的 copyFromSession），数据在内核里从源服务器直接流到目标服务器。

/** 拖动时指针旁的文字，和文件区内拖动移动的一样：一项写名字，多项写「名称 等 N 项」 */
export { dragLabel } from './file-clipboard';

/** 源会话已断开时复制报的原因（桌面端 sftp_copy_between、假后端都报这一句）；文件区据此不再逐项去试 */
export const SOURCE_GONE = '源服务器的连接已断开';

/**
 * 判断两条会话是不是连着同一台服务器用的标识（FileDragPayload.hostKey、FileBrowserOptions.self.hostKey）：
 * host:port:user，主机名不分大小写
 */
export function serverKey(host: string, port: number, user: string): string {
  return `${host.toLowerCase()}:${port}:${user}`;
}

/** 传输列表里这一行的路线：「{源连接名}:{源目录} → {目标连接名}:{目标目录}」 */
export function copyRoute(payload: FileDragPayload, self: { server: string }, dest: string): string {
  return `${payload.server}:${normalizePath(payload.dir)} → ${self.server}:${normalizePath(dest)}`;
}

// ---------- 同一个窗口里两块文件区之间拖（终端分屏，docs/specs/split-view.md）----------
// 拖动由按下的那块文件区管（components/panels/use-move-drag.ts）；指针移到另一块文件区上时，那一块要画高亮、
// 松手时由它负责复制（查同名、排进传输列表、完成后刷新），所以每块文件区按会话 id 登记自己，拖到哪里放进 copyDrop。

/** 一块文件区：它的文件浏览器和弹「存在同名项目」的办法 */
export interface CopyZone {
  files: FileBrowser;
  ask: AskClash;
}

const zones = new Map<string, CopyZone>();

/** 文件区连上后登记，返回注销的函数。同一个会话重复登记时以后来的为准 */
export function registerCopyZone(sessionId: string, zone: CopyZone): () => void {
  zones.set(sessionId, zone);
  return () => {
    if (zones.get(sessionId) === zone) zones.delete(sessionId);
  };
}

export function copyZone(sessionId: string): CopyZone | null {
  return zones.get(sessionId) ?? null;
}

/** 拖到了另一块文件区的哪里：to 是那一块的会话 id；where 是整个文件表（当前目录）、某个文件夹行、目录树上；ok 是能不能放 */
export interface CopyDrop {
  to: string;
  path: string;
  where: 'table' | 'row' | 'tree';
  ok: boolean;
}

/** 正在拖到哪一块；不在别的文件区上时为 null */
export const copyDrop = new Store<CopyDrop | null>(null);

/** 目标文件区底下那条提示的前半句，后面接目录（远程桌面设计稿第 7 块） */
export const COPY_DROP_TIP = '松开即可复制到';

// ---------- 跨窗口拖（docs/specs/tab-windows.md「在两台服务器之间复制文件」）----------
// 按住鼠标时别的窗口收不到指针事件，所以指针一离开本窗口，就交给平台（FileDragPlatform）：它跟踪指针、认出下面是哪个窗口，
// 通知那个窗口画高亮；松手时通知那个窗口来取内容，它再按同一窗口里拖到另一块的办法复制（copyDrop、copyFromSession）。

/** 网页坐标 (x, y) 在不在视口外面（指针出了本窗口） */
export function isOutsideView(x: number, y: number, view: { width: number; height: number }): boolean {
  return x < 0 || y < 0 || x >= view.width || y >= view.height;
}

const ENTRY_KINDS: readonly FileEntry['kind'][] = ['dir', 'file', 'link'];

function parseEntry(v: unknown): FileEntry | null {
  if (typeof v !== 'object' || v === null) return null;
  const e = v as Record<string, unknown>;
  const { name, kind, size, mtime, perm, owner, group } = e;
  if (typeof name !== 'string' || name === '' || name === '.' || name === '..' || name.includes('/') || name.includes('\0')) return null;
  if (!ENTRY_KINDS.includes(kind as FileEntry['kind'])) return null;
  if (typeof size !== 'number' || typeof mtime !== 'number') return null;
  if (typeof perm !== 'string' || typeof owner !== 'string' || typeof group !== 'string') return null;
  return { name, kind: kind as FileEntry['kind'], size, mtime, perm, owner, group };
}

/**
 * 别的窗口拖来的内容（平台原样转交，自己不解析）：结构对才认，多出来的字段丢掉。
 * 条目名不能是空的、「.」「..」或带「/」，免得拼出来源目录以外的路径
 */
export function parseFileDragPayload(v: unknown): FileDragPayload | null {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) return null;
  const p = v as Record<string, unknown>;
  const { ref, server, hostKey, dir, entries } = p;
  if (typeof ref !== 'string' || typeof server !== 'string' || typeof hostKey !== 'string' || typeof dir !== 'string') return null;
  if (!Array.isArray(entries) || entries.length === 0) return null;
  const list: FileEntry[] = [];
  for (const raw of entries) {
    const entry = parseEntry(raw);
    if (!entry) return null;
    list.push(entry);
  }
  return { ref, server, hostKey, dir, entries: list };
}

/**
 * 本窗口发起的一次文件拖动出了窗口以后的那一段。finish 是本窗口这头的收尾（收起拖动的标签、拆掉监听），只调一次：
 * 平台报结束、本窗口先收到松手、按 Esc，谁先到算谁。指针按着回到本窗口就取消平台那头，恢复成窗口内拖动；
 * 被取消的那一次晚到的结束不算。平台没接手这次拖动（比如选中的项目过多）时 finish 带上原因，由来源文件区显示
 */
export class FileDragOut {
  private handle: FileDrag | null = null;
  private done = false;

  constructor(
    private readonly platform: FileDragPlatform,
    private readonly payload: FileDragPayload,
    private readonly label: string,
    private readonly finish: (error?: string) => void,
  ) {}

  /** 现在由平台跟踪着（指针在本窗口外） */
  get out(): boolean {
    return this.handle !== null;
  }

  /** 指针离开本窗口 */
  leave(): void {
    if (this.done || this.handle) return;
    const handle: FileDrag = this.platform.begin(this.payload, this.label, (_dropped, error) => {
      if (this.handle === handle) this.end(error);
    });
    this.handle = handle;
  }

  /** 指针按着回到本窗口 */
  enter(): void {
    const handle = this.handle;
    if (!handle) return;
    this.handle = null;
    handle.cancel();
  }

  /** 本窗口先收到了松手（指针在窗口外）：只收尾，平台那头照常把内容交给指针下面的窗口 */
  release(): void {
    this.end();
  }

  /** Esc、窗口失去焦点：不放了 */
  cancel(): void {
    this.enter();
    this.end();
  }

  private end(error?: string): void {
    if (this.done) return;
    this.done = true;
    this.finish(error);
  }
}
