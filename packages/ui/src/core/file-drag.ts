import type { FileDragPayload } from '../types';
import { normalizePath } from './paths';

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
