import { describe, expect, it } from 'vitest';
import { localChannelPair } from '../remote-edit';
import { RPC_TIMEOUT_MS, RpcError, RpcPeer, type RpcPort } from '../window-rpc';

// 窗口之间的调用（core/window-rpc.ts）：两头各一个 RpcPeer，用一对内存里的消息口代替平台的窗口间消息

function manualClock() {
  let now = 0;
  let seq = 0;
  const timers = new Map<number, { at: number; fn: () => void }>();
  return {
    setTimeout(fn: () => void, ms: number) {
      const id = ++seq;
      timers.set(id, { at: now + ms, fn });
      return id;
    },
    clearTimeout(h: unknown) {
      timers.delete(h as number);
    },
    advance(ms: number) {
      const target = now + ms;
      for (;;) {
        let next: [number, { at: number; fn: () => void }] | null = null;
        for (const t of timers) if (t[1].at <= target && (!next || t[1].at < next[1].at)) next = t;
        if (!next) break;
        timers.delete(next[0]);
        now = next[1].at;
        next[1].fn();
      }
      now = target;
    },
  };
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setTimeout(r, 0));
};

/** 不会回音的口：发出去的消息记下来，谁也收不到 */
function deadPort(): RpcPort & { sent: unknown[] } {
  const sent: unknown[] = [];
  return { sent, post: (m) => void sent.push(m), listen: () => () => {} };
}

describe('窗口间调用', () => {
  it('调用往返；对方抛错原样带回文字，带的 code 也带到调用方', async () => {
    const [a, b] = localChannelPair();
    const caller = new RpcPeer(a, {});
    const callee = new RpcPeer(b, {
      add: (args) => {
        const { x, y } = args as { x: number; y: number };
        return x + y;
      },
      later: async () => 'done',
      fail: () => {
        throw new Error('读不到文件');
      },
      moved: () => {
        throw new RpcError('会话已移到其他窗口', 'moved');
      },
    });
    caller.start();
    callee.start();
    expect(await caller.call('add', { x: 1, y: 2 })).toBe(3);
    expect(await caller.call('later')).toBe('done');
    await expect(caller.call('fail')).rejects.toThrow('读不到文件');
    const err = await caller.call('moved').catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RpcError);
    expect((err as RpcError).message).toBe('会话已移到其他窗口');
    expect((err as RpcError).code).toBe('moved');
    // 对方没有这个方法
    await expect(caller.call('nope')).rejects.toThrow('nope');
  });

  it('超时：对方 10 秒没回音，以 code 为 timeout 的错误失败；回了「收到」但做得太久，按调用自己的时限失败', async () => {
    const clock = manualClock();
    const port = deadPort();
    const caller = new RpcPeer(port, {}, { clock });
    caller.start();
    let failed: unknown = null;
    void caller.call('anything').catch((e: unknown) => (failed = e));
    clock.advance(RPC_TIMEOUT_MS - 1);
    await flush();
    expect(failed).toBeNull();
    clock.advance(1);
    await flush();
    expect(failed).toBeInstanceOf(RpcError);
    expect((failed as RpcError).code).toBe('timeout');

    const [a, b] = localChannelPair();
    const slow = new RpcPeer(a, {}, { clock });
    const busy = new RpcPeer(b, { wait: () => new Promise(() => {}) }, { clock });
    slow.start();
    busy.start();
    let late: unknown = null;
    void slow.call('wait', undefined, 30_000).catch((e: unknown) => (late = e));
    await flush();
    // 对方回过「收到」：10 秒不算没响应
    clock.advance(RPC_TIMEOUT_MS + 5_000);
    await flush();
    expect(late).toBeNull();
    clock.advance(15_000);
    await flush();
    expect((late as RpcError).code).toBe('timeout');
  });

  it('时限传 0：对方回过「收到」就一直等；close 之后等着的调用全部失败，之后的调用也立即失败', async () => {
    const clock = manualClock();
    const [a, b] = localChannelPair();
    const caller = new RpcPeer(a, {}, { clock });
    const callee = new RpcPeer(b, { ask: () => new Promise(() => {}) }, { clock });
    caller.start();
    callee.start();
    const results: unknown[] = [];
    void caller.call('ask', { q: 1 }, 0).catch((e: unknown) => results.push(e));
    void caller.call('ask', { q: 2 }, 0).catch((e: unknown) => results.push(e));
    await flush();
    clock.advance(60 * 60_000);
    await flush();
    expect(results).toEqual([]);
    caller.close('窗口已关闭');
    await flush();
    expect(results).toHaveLength(2);
    for (const e of results) {
      expect(e).toBeInstanceOf(RpcError);
      expect((e as RpcError).message).toBe('窗口已关闭');
      expect((e as RpcError).code).toBe('closed');
    }
    await expect(caller.call('ask')).rejects.toThrow('窗口已关闭');
  });

  it('事件收发；取消订阅后收不到', async () => {
    const [a, b] = localChannelPair();
    const one = new RpcPeer(a, {});
    const two = new RpcPeer(b, {});
    one.start();
    two.start();
    const got: unknown[] = [];
    const off = two.on('state', (d) => got.push(d));
    one.notify('state', { status: 'connected' });
    one.notify('other', 1);
    await flush();
    expect(got).toEqual([{ status: 'connected' }]);
    off();
    one.notify('state', { status: 'closed' });
    await flush();
    expect(got).toHaveLength(1);
  });

  it('不认识的消息丢掉，不报错、不回复', async () => {
    const [a, b] = localChannelPair();
    const peer = new RpcPeer(b, { ping: () => 'pong' });
    peer.start();
    const replies: unknown[] = [];
    a.listen((m) => replies.push(m));
    for (const junk of [null, 1, 'x', [], {}, { rpc: 'what' }, { rpc: 'call' }, { rpc: 'call', id: 'x', method: 'ping' }, { rpc: 'result', id: 99, ok: true }, { type: 'gone' }]) {
      a.post(junk);
    }
    await flush();
    expect(replies).toEqual([]);
    // 调用编号只认随机的十六进制串；数字、猜的短编号都不认
    a.post({ rpc: 'call', id: 1, method: 'ping' });
    a.post({ rpc: 'call', id: '0123456789abcdef', method: 'toString' });
    a.post({ rpc: 'call', id: '00112233445566778899aabbccddeeff', method: 'ping' });
    await flush();
    expect(replies).toHaveLength(4);
    for (const r of [
      { rpc: 'ack', id: '0123456789abcdef' },
      { rpc: 'ack', id: '00112233445566778899aabbccddeeff' },
      { rpc: 'result', id: '0123456789abcdef', ok: false, error: '不支持的调用：toString' },
      { rpc: 'result', id: '00112233445566778899aabbccddeeff', ok: true, value: 'pong' },
    ]) {
      expect(replies).toContainEqual(r);
    }
  });

  it('调用方取消、超时：通知对方停下（处理函数的 signal 中止），对方之后交回的结果不认', async () => {
    const clock = manualClock();
    const [a, b] = localChannelPair();
    const caller = new RpcPeer(a, {}, { clock });
    const signals: AbortSignal[] = [];
    const answers: ((v: unknown) => void)[] = [];
    const callee = new RpcPeer(
      b,
      {
        ask: (_args, signal) =>
          new Promise((resolve) => {
            signals.push(signal);
            answers.push(resolve);
          }),
      },
      { clock },
    );
    caller.start();
    callee.start();
    const ctl = new AbortController();
    let cancelled: unknown = null;
    void caller.call('ask', undefined, 0, ctl.signal).then(
      (v) => (cancelled = v),
      (e: unknown) => (cancelled = e),
    );
    await flush();
    expect(signals).toHaveLength(1);
    ctl.abort();
    await flush();
    expect((cancelled as RpcError).code).toBe('cancelled');
    expect(signals[0]!.aborted).toBe(true);
    // 对方晚到的「允许」：调用方已经不等了，不认
    answers[0]!(true);
    await flush();
    expect((cancelled as RpcError).code).toBe('cancelled');

    let late: unknown = null;
    void caller.call('ask', undefined, 5_000).then(
      (v) => (late = v),
      (e: unknown) => (late = e),
    );
    await flush();
    clock.advance(5_000);
    await flush();
    expect((late as RpcError).code).toBe('timeout');
    expect(signals[1]!.aborted).toBe(true);
    answers[1]!('done');
    await flush();
    expect((late as RpcError).code).toBe('timeout');
    // 已经中止的 signal 直接失败，不发出去
    await expect(caller.call('ask', undefined, 0, ctl.signal)).rejects.toMatchObject({ code: 'cancelled' });
    await flush();
    expect(signals).toHaveLength(2);
  });
});
