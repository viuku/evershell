import type { FileDragPayload } from '../types';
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
