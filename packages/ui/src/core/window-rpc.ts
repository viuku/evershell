// 窗口之间的调用（docs/specs/tab-windows.md）：主窗口的会话总表（core/session-registry.ts）和每个小窗的会话代理
// （core/session-agent.ts）各有一个 RpcPeer，经平台的窗口间消息（types.ts 的 WindowsPlatform.post / SessionWindowHost.post）收发。
//
// 线上格式：
//   { rpc: 'call', id, method, args }               调用。id 是随机串：结果按它对上，别人猜不到
//   { rpc: 'ack', id }                              收到调用马上回：调用方据此认出对方还活着（10 秒没回就算没响应）
//   { rpc: 'result', id, ok, value?, error?, code? } 结果；出错时 code 是错误种类（moved、ai、timeout 等），原样带给调用方
//   { rpc: 'cancel', id }                           调用方不等了（超时、取消、关闭）：被调用方中止这次处理，之后的结果调用方也不认
//   { rpc: 'event', event, data }                   单向通知
// 不认识的消息丢掉。消息里不放连接参数和文件内容。

export interface RpcPort {
  post(message: unknown): void;
  listen(handler: (message: unknown) => void): () => void;
}

/** 对方多久没回「收到」算没响应；也是一般调用的默认时限 */
export const RPC_TIMEOUT_MS = 10_000;

/** 调用失败。code：moved 会话已搬走；ai 交给 AI 的错误；timeout 对方没响应或超时；closed 连接已关；cancelled 调用方已取消 */
export class RpcError extends Error {
  constructor(
    message: string,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'RpcError';
  }
}

/** 处理一种调用。signal 在调用方取消（或本端关闭）时中止 */
export type RpcHandler = (args: unknown, signal: AbortSignal) => unknown;

export interface RpcClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

const realClock: RpcClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

const NO_ACK = '窗口未响应';
const TIMED_OUT = '操作超时';
const CANCELLED = '操作已取消';

/** 调用编号：随机 128 位，十六进制 */
export function newCallId(): string {
  const bytes = new Uint8Array(16);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

const CALL_ID = /^[0-9a-f]{16,64}$/;

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);

interface Pending {
  resolve(value: unknown): void;
  reject(err: RpcError): void;
  ackTimer: unknown;
  timer: unknown;
  unlisten: () => void;
}

export class RpcPeer {
  private readonly clock: RpcClock;
  /** 本端发出、还在等结果的 */
  private readonly pending = new Map<string, Pending>();
  /** 对方发来、正在处理的 */
  private readonly serving = new Map<string, AbortController>();
  private readonly events = new Map<string, Set<(data: unknown) => void>>();
  private unlisten: (() => void) | null = null;
  private closed: string | null = null;

  constructor(
    private readonly port: RpcPort,
    private readonly handlers: Readonly<Record<string, RpcHandler>>,
    opts: { clock?: RpcClock } = {},
  ) {
    this.clock = opts.clock ?? realClock;
  }

  /** 开始收消息，返回停止函数 */
  start(): () => void {
    if (!this.unlisten && this.closed === null) this.unlisten = this.port.listen((m) => this.receive(m));
    return () => {
      this.unlisten?.();
      this.unlisten = null;
    };
  }

  /**
   * 调用对方的 method。对方没有这个方法、处理时抛错、超时、取消、close 之后：以 RpcError 拒绝。
   * timeoutMs 是总时限，0 表示不设（等人回答的确认框、重连）；不管设不设，对方 10 秒内没回「收到」都算没响应
   */
  call<T>(method: string, args?: unknown, timeoutMs: number = RPC_TIMEOUT_MS, signal?: AbortSignal): Promise<T> {
    if (this.closed !== null) return Promise.reject(new RpcError(this.closed, 'closed'));
    if (signal?.aborted) return Promise.reject(new RpcError(CANCELLED, 'cancelled'));
    const id = newCallId();
    return new Promise<T>((resolve, reject) => {
      const p: Pending = { resolve: resolve as (v: unknown) => void, reject, ackTimer: null, timer: null, unlisten: () => {} };
      // 本端不等了：告诉对方停下，之后它的结果不认
      const giveUp = (err: RpcError) => {
        if (this.pending.get(id) !== p) return;
        this.settle(id, p);
        this.port.post({ rpc: 'cancel', id });
        reject(err);
      };
      p.ackTimer = this.clock.setTimeout(() => giveUp(new RpcError(NO_ACK, 'timeout')), RPC_TIMEOUT_MS);
      if (timeoutMs > 0) p.timer = this.clock.setTimeout(() => giveUp(new RpcError(TIMED_OUT, 'timeout')), timeoutMs);
      if (signal) {
        const onAbort = () => giveUp(new RpcError(CANCELLED, 'cancelled'));
        signal.addEventListener('abort', onAbort, { once: true });
        p.unlisten = () => signal.removeEventListener('abort', onAbort);
      }
      this.pending.set(id, p);
      this.port.post({ rpc: 'call', id, method, args });
    });
  }

  notify(event: string, data?: unknown): void {
    if (this.closed === null) this.port.post({ rpc: 'event', event, data });
  }

  on(event: string, handler: (data: unknown) => void): () => void {
    let set = this.events.get(event);
    if (!set) this.events.set(event, (set = new Set()));
    set.add(handler);
    return () => void set.delete(handler);
  }

  /** 不再收发：等着的调用以 code 为 closed 的错误结束，正在处理的对方调用中止 */
  close(reason: string): void {
    if (this.closed !== null) return;
    this.closed = reason;
    this.unlisten?.();
    this.unlisten = null;
    for (const [id, p] of [...this.pending]) {
      this.settle(id, p);
      p.reject(new RpcError(reason, 'closed'));
    }
    for (const ctl of this.serving.values()) ctl.abort();
    this.serving.clear();
  }

  private settle(id: string, p: Pending): void {
    this.pending.delete(id);
    this.clock.clearTimeout(p.ackTimer);
    this.clock.clearTimeout(p.timer);
    p.unlisten();
  }

  private receive(m: unknown): void {
    if (this.closed !== null || !isObj(m)) return;
    switch (m.rpc) {
      case 'call': {
        const { id, method } = m;
        if (typeof id !== 'string' || !CALL_ID.test(id) || typeof method !== 'string' || this.serving.has(id)) return;
        this.port.post({ rpc: 'ack', id });
        void this.serve(id, method, m.args);
        return;
      }
      case 'ack': {
        const p = typeof m.id === 'string' ? this.pending.get(m.id) : undefined;
        if (!p) return;
        this.clock.clearTimeout(p.ackTimer);
        p.ackTimer = null;
        return;
      }
      case 'result': {
        const id = m.id;
        const p = typeof id === 'string' ? this.pending.get(id) : undefined;
        if (!p || typeof m.ok !== 'boolean') return;
        this.settle(id as string, p);
        if (m.ok) p.resolve(m.value);
        else p.reject(new RpcError(typeof m.error === 'string' ? m.error : '操作失败', typeof m.code === 'string' ? m.code : undefined));
        return;
      }
      case 'cancel':
        if (typeof m.id === 'string') this.serving.get(m.id)?.abort();
        return;
      case 'event': {
        if (typeof m.event !== 'string') return;
        for (const h of [...(this.events.get(m.event) ?? [])]) h(m.data);
        return;
      }
      default:
        return;
    }
  }

  private async serve(id: string, method: string, args: unknown): Promise<void> {
    const ctl = new AbortController();
    this.serving.set(id, ctl);
    let reply: Obj;
    try {
      // 只认自己的方法，不认原型链上的（toString、constructor 之类）
      if (!Object.hasOwn(this.handlers, method)) throw new RpcError(`不支持的调用：${method.slice(0, 64)}`);
      const value = await this.handlers[method]!(args, ctl.signal);
      reply = { rpc: 'result', id, ok: true, value };
    } catch (err) {
      const code = isObj(err) && typeof err.code === 'string' ? err.code : undefined;
      reply = { rpc: 'result', id, ok: false, error: err instanceof Error ? err.message : String(err), ...(code ? { code } : {}) };
    } finally {
      this.serving.delete(id);
    }
    if (this.closed === null) this.port.post(reply);
  }
}
