import { newId } from './storage';
import { Store } from './store';
import type { TransferProgress } from '../types';

export type TransferStatus = 'running' | 'done' | 'error';

export interface TransferItem {
  id: string;
  dir: 'up' | 'down';
  name: string;
  /** 形如 “本机 → /opt/app/releases” */
  route: string;
  done: number;
  total: number;
  status: TransferStatus;
  error: string | null;
  /** 最近一段时间的速率，字节/秒 */
  speed: number;
  /** 还不知道总大小时（服务器上正在打包、正在统计文件夹）显示的话 */
  waiting: string | null;
  /** 下载完实际存到了本机哪里（重名时会加序号）；网页端由浏览器保存，不知道位置，为 null */
  savedTo: string | null;
  startedAt: number;
  updatedAt: number;
}

export interface TrackOptions<T> {
  /** 一开始不知道总大小时（total 给 0）显示的话，如「正在服务器上打包…」 */
  waiting?: string | null;
  /** 传完后从结果里取出本机保存位置，取不到返回 null */
  savedTo?: (result: T) => string | null;
}

/** 上传下载队列。只在内存里，重启后清空 */
export const transfersStore = new Store<TransferItem[]>([]);

function patch(id: string, p: Partial<TransferItem>): void {
  transfersStore.set((list) => list.map((t) => (t.id === id ? { ...t, ...p } : t)));
}

/**
 * 包一层：登记队列项，把进度回调接到 store 上。
 * 一开始不知道总大小时 total 给 0，同时给 options.waiting
 */
export async function trackTransfer<T>(
  dir: 'up' | 'down',
  name: string,
  route: string,
  total: number,
  run: (onProgress: (p: TransferProgress) => void) => Promise<T>,
  options: TrackOptions<T> = {},
): Promise<T> {
  const id = newId('xfr');
  const now = Date.now();
  const waiting = options.waiting ?? null;
  transfersStore.set((list) => [
    { id, dir, name, route, done: 0, total, status: 'running', error: null, speed: 0, waiting, savedTo: null, startedAt: now, updatedAt: now },
    ...list,
  ]);
  let lastAt = now;
  let lastDone = 0;
  let speed = 0;
  try {
    const result = await run((p) => {
      const t = Date.now();
      const dt = t - lastAt;
      // 速率用 300ms 以上的窗口平滑一下，免得数字抖
      if (dt >= 300) {
        speed = ((p.done - lastDone) * 1000) / dt;
        lastAt = t;
        lastDone = p.done;
      }
      patch(id, { done: p.done, total: p.total || total, speed, updatedAt: t });
    });
    const savedTo = options.savedTo?.(result) ?? null;
    transfersStore.set((list) =>
      list.map((t) => (t.id === id ? { ...t, done: t.total, status: 'done', speed: 0, savedTo, updatedAt: Date.now() } : t)),
    );
    return result;
  } catch (err) {
    patch(id, { status: 'error', error: err instanceof Error ? err.message : String(err), updatedAt: Date.now() });
    throw err;
  }
}

/**
 * 会话断开后还没开始传的那些合成一条失败记录：逐个去试的话每个都会失败一次，
 * 传几千个文件的文件夹时列表里会刷出几千条
 */
export function recordUntransferred(dir: 'up' | 'down', count: number, route: string, total: number): void {
  const now = Date.now();
  const item: TransferItem = {
    id: newId('xfr'),
    dir,
    name: `其余 ${count} 项`,
    route,
    done: 0,
    total,
    status: 'error',
    error: '会话已断开，未传输',
    speed: 0,
    waiting: null,
    savedTo: null,
    startedAt: now,
    updatedAt: now,
  };
  transfersStore.set((list) => [item, ...list]);
}

/**
 * 后端返回的本机位置：桌面端是完整路径，网页端只是浏览器下载用的文件名（实际存在哪、改没改名都不知道）。
 * 不含路径分隔符的当作不知道位置；本机路径只用来显示，不拆不拼
 */
export function localLocation(result: string): string | null {
  return /[\\/]/.test(result) ? result : null;
}

export function clearFinishedTransfers(): void {
  transfersStore.set((list) => list.filter((t) => t.status === 'running'));
}
