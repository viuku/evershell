import { newId } from './storage';
import { Store } from './store';
import type { LocalRename, TransferProgress } from '../types';

/** queued：排队中，还没开始；cancelled：用户取消了 */
export type TransferStatus = 'queued' | 'running' | 'done' | 'error' | 'cancelled';

/**
 * 传输的方向：up 本机到服务器，down 服务器到本机，copy 两台服务器之间直接复制（不经本机磁盘，
 * docs/specs/tab-windows.md「在两台服务器之间复制文件」）
 */
export type TransferDir = 'up' | 'down' | 'copy';

export interface TransferItem {
  id: string;
  dir: TransferDir;
  name: string;
  /** 形如 “本机 → /opt/app/releases”；服务器之间复制是 “web-01:/var/log → db-02:/backup”（core/file-drag.ts 的 copyRoute） */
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
  /** 在访达中显示时选中哪个本机路径；打包传输解压出好几项时是第一项。不知道位置时为 null */
  revealPath: string | null;
  /** 下载文件夹时因本机重名自动编号的项 */
  renamed: readonly LocalRename[];
  /** 能不能取消（文件区发起的传输能；编辑器打开、保存时的不能） */
  cancellable: boolean;
  /** 已经单击了取消，后端还在收尾（删临时文件） */
  cancelling: boolean;
  startedAt: number;
  updatedAt: number;
}

export interface TrackOptions<T> {
  /** 一开始不知道总大小时（total 给 0）显示的话，如「正在服务器上打包…」 */
  waiting?: string | null;
  /** 传完后从结果里取出本机保存位置，取不到返回 null */
  savedTo?: (result: T) => string | null;
  /** 传完后从结果里取出在访达中显示时要选中的路径；不给时用 savedTo 的结果 */
  revealPath?: (result: T) => string | null;
  /** 传完后从结果里取出因重名自动编号的项（下载文件夹） */
  renamed?: (result: T) => readonly LocalRename[];
}

/** 一次传输：把进度回调接到列表上；signal 在用户取消时中止，要交给后端 */
export type TransferRun<T> = (onProgress: (p: TransferProgress) => void, signal: AbortSignal) => Promise<T>;

/** 上传、下载、服务器之间复制的队列。只在内存里，重启后清空。新的一批排在最上面，一批里按传输的先后排 */
export const transfersStore = new Store<TransferItem[]>([]);

/** 还能取消的传输各自的中止开关；结束了就拿掉 */
const controllers = new Map<string, AbortController>();

/** 用户取消了这次传输。run 以它结束，调用方认出来后不当作失败 */
export class TransferCancelled extends Error {
  constructor() {
    super('已取消');
    this.name = 'TransferCancelled';
  }
}

export function isTransferCancelled(err: unknown): boolean {
  return err instanceof TransferCancelled;
}

function patch(id: string, p: Partial<TransferItem>): void {
  transfersStore.set((list) => list.map((t) => (t.id === id ? { ...t, ...p } : t)));
}

function find(id: string): TransferItem | undefined {
  return transfersStore.get().find((t) => t.id === id);
}

/** 排在队列里的一项：登记时就出现在列表里（排队中），轮到它时 run */
export class QueuedTransfer {
  private readonly controller = new AbortController();

  constructor(readonly id: string) {
    controllers.set(id, this.controller);
  }

  /** 排队时就被取消了 */
  get cancelled(): boolean {
    return this.controller.signal.aborted;
  }

  /**
   * 开始传。排队时已被取消的不跑，直接以 TransferCancelled 结束；
   * 传的途中被取消、后端随之失败的，同样以 TransferCancelled 结束，列表里写「已取消」。
   * 取消晚了一步、其实已经传完的，照实写「已完成」
   */
  async run<T>(fn: TransferRun<T>, options: TrackOptions<T> = {}): Promise<T> {
    const { signal } = this.controller;
    if (signal.aborted) {
      this.forget();
      throw new TransferCancelled();
    }
    const now = Date.now();
    const total = find(this.id)?.total ?? 0;
    patch(this.id, { status: 'running', startedAt: now, updatedAt: now });
    let lastAt = now;
    let lastDone = 0;
    let speed = 0;
    try {
      const result = await fn((p) => {
        const t = Date.now();
        const dt = t - lastAt;
        // 速率用 300ms 以上的窗口平滑一下，免得数字抖
        if (dt >= 300) {
          speed = ((p.done - lastDone) * 1000) / dt;
          lastAt = t;
          lastDone = p.done;
        }
        patch(this.id, { done: p.done, total: p.total || total, speed, updatedAt: t });
      }, signal);
      const savedTo = options.savedTo?.(result) ?? null;
      const revealPath = options.revealPath ? options.revealPath(result) : savedTo;
      const renamed = options.renamed?.(result) ?? [];
      transfersStore.set((list) =>
        list.map((t) =>
          t.id === this.id
            ? { ...t, done: t.total, status: 'done', speed: 0, savedTo, revealPath, renamed, cancelling: false, updatedAt: Date.now() }
            : t,
        ),
      );
      return result;
    } catch (err) {
      if (signal.aborted) {
        patch(this.id, { status: 'cancelled', cancelling: false, speed: 0, updatedAt: Date.now() });
        throw new TransferCancelled();
      }
      patch(this.id, { status: 'error', error: err instanceof Error ? err.message : String(err), speed: 0, updatedAt: Date.now() });
      throw err;
    } finally {
      this.forget();
    }
  }

  /** 不传了、也不留记录（会话断开，剩下的合成一条「其余 N 项」） */
  drop(): void {
    this.forget();
    transfersStore.set((list) => list.filter((t) => t.id !== this.id));
  }

  private forget(): void {
    controllers.delete(this.id);
  }
}

export interface QueueEntry {
  name: string;
  route: string;
  /** 不知道时给 0 */
  total: number;
  waiting?: string | null;
}

/**
 * 一批传输先全部登记成排队中（可以在开始前取消），返回的顺序和 entries 一样。
 * cancellable 为 false 的不显示取消按钮，「全部取消」也不管它（后端不认 signal 的）
 */
export function queueTransfers(dir: TransferDir, entries: readonly QueueEntry[], cancellable = true): QueuedTransfer[] {
  const now = Date.now();
  const items: TransferItem[] = entries.map((e) => ({
    id: newId('xfr'),
    dir,
    name: e.name,
    route: e.route,
    done: 0,
    total: e.total,
    status: 'queued',
    error: null,
    speed: 0,
    waiting: e.waiting ?? null,
    savedTo: null,
    revealPath: null,
    renamed: [],
    cancellable,
    cancelling: false,
    startedAt: now,
    updatedAt: now,
  }));
  transfersStore.set((list) => [...items, ...list]);
  return items.map((t) => new QueuedTransfer(t.id));
}

/**
 * 包一层：登记一项、马上开始，把进度回调接到列表上。
 * 一开始不知道总大小时 total 给 0，同时给 options.waiting。
 * 不认 signal 的调用方（编辑器）给 cancellable: false，列表里就没有取消按钮
 */
export async function trackTransfer<T>(
  dir: TransferDir,
  name: string,
  route: string,
  total: number,
  run: TransferRun<T>,
  options: TrackOptions<T> & { cancellable?: boolean } = {},
): Promise<T> {
  const [job] = queueTransfers(dir, [{ name, route, total, waiting: options.waiting }], options.cancellable ?? false);
  return job!.run(run, options);
}

/** 取消一项：排队中的直接不传；正在传的通知后端停下，后端收完尾这一行变成「已取消」 */
export function cancelTransfer(id: string): void {
  const t = find(id);
  const controller = controllers.get(id);
  if (!t || !t.cancellable || !controller) return;
  if (t.status === 'queued') {
    patch(id, { status: 'cancelled', updatedAt: Date.now() });
    // 轮到它时 run 看到已中止就不跑，用不着再留着
    controllers.delete(id);
  } else if (t.status === 'running' && !t.cancelling) {
    patch(id, { cancelling: true, updatedAt: Date.now() });
  } else {
    return;
  }
  controller.abort();
}

/** 能单击取消的项：排队中、正在传且还没在取消的 */
export function canCancel(t: TransferItem): boolean {
  return t.cancellable && (t.status === 'queued' || (t.status === 'running' && !t.cancelling));
}

export function cancelAllTransfers(): void {
  for (const t of transfersStore.get()) if (canCancel(t)) cancelTransfer(t.id);
}

/**
 * 会话断开后还没开始传的那些合成一条失败记录：逐个去试的话每个都会失败一次，
 * 传几千个文件的文件夹时列表里会刷出几千条
 */
export function recordUntransferred(dir: TransferDir, count: number, route: string, total: number): void {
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
    revealPath: null,
    renamed: [],
    cancellable: false,
    cancelling: false,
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

/** 已经结束的（完成、失败、取消）从列表里拿掉，排队中、正在传的留着 */
export function clearFinishedTransfers(): void {
  transfersStore.set((list) => list.filter((t) => t.status === 'running' || t.status === 'queued'));
}

/** 还在排队或正在传 */
export function isActive(t: TransferItem): boolean {
  return t.status === 'running' || t.status === 'queued';
}

/** 重名提示的悬停说明最多列几条 */
export const RENAMED_TIP_MAX = 20;

/** 下载文件夹完成后那一行的补充说明：「其中 N 项因重名已自动编号」 */
export function renamedNote(renamed: readonly LocalRename[]): string | null {
  return renamed.length > 0 ? `其中 ${renamed.length} 项因重名已自动编号` : null;
}

/** 将指针悬停在保存位置上时的说明：位置，再逐行列出改名前后的名称，最多 RENAMED_TIP_MAX 条 */
export function savedTip(savedTo: string, renamed: readonly LocalRename[]): string {
  const head = `已保存至 ${savedTo}`;
  if (renamed.length === 0) return head;
  const lines = renamed.slice(0, RENAMED_TIP_MAX).map((r) => `${r.remote} → ${r.local}`);
  const more = renamed.length > RENAMED_TIP_MAX ? [`另有 ${renamed.length - RENAMED_TIP_MAX} 项未列出`] : [];
  return [head, `${renamedNote(renamed)}：`, ...lines, ...more].join('\n');
}

/**
 * 传输按钮上的字：还没传完的（正在传、排队中）数量和总进度；都传完了只写「传输」，有失败的带上。
 * 动词看还没传完的都是哪一种：全是上传写「上传」，全是下载写「下载」，全是服务器之间复制写「复制」，混着写「传输」
 * （远程桌面设计稿第 8 块，复制也算进数量）
 */
export function transferSummary(list: readonly TransferItem[]): { label: string; pct: number | null; failed: number } {
  const active = list.filter(isActive);
  const failed = list.filter((t) => t.status === 'error').length;
  if (active.length === 0) return { label: failed > 0 ? `传输 · ${failed} 个失败` : '传输', pct: null, failed };
  const done = active.reduce((n, t) => n + t.done, 0);
  const total = active.reduce((n, t) => n + t.total, 0);
  const pct = total > 0 ? Math.floor((done / total) * 100) : 0;
  const dirs = new Set(active.map((t) => t.dir));
  const only = dirs.size === 1 ? [...dirs][0] : null;
  const verb = only === 'up' ? '上传' : only === 'down' ? '下载' : only === 'copy' ? '复制' : '传输';
  return { label: `${verb} ${active.length} 个 · ${pct}%`, pct, failed };
}

/**
 * 服务器之间复制的路线拆成两行：「web-01:/var/log」和「→ db-02:/backup」（远程桌面设计稿第 8 块路线 A）。
 * 拆不开（老记录、别的写法）时整行放在第一行
 */
export function copyRouteLines(route: string): [string, string | null] {
  const at = route.indexOf(' → ');
  return at < 0 ? [route, null] : [route.slice(0, at), `→ ${route.slice(at + 3)}`];
}
