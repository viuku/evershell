import { describe, expect, it } from 'vitest';
import type { ClipboardReadReason } from '../../../types';
import { CLIPBOARD_MIN_GAP_MS, ClipboardWatch } from '../clipboard-watch';

/** 手动放行的读取：记下每次的时机，resolve 由测试决定 */
function harness() {
  const reads: ClipboardReadReason[] = [];
  const pending: (() => void)[] = [];
  let now = 1000;
  const watch = new ClipboardWatch(
    (reason) => {
      reads.push(reason);
      return new Promise<void>((resolve) => pending.push(resolve));
    },
    () => now,
  );
  return {
    watch,
    reads,
    advance: (ms: number) => (now += ms),
    /** 让最早那次读取读完，并等它的收尾跑完 */
    finish: async () => {
      pending.shift()?.();
      await Promise.resolve();
      await Promise.resolve();
    },
  };
}

describe('ClipboardWatch：什么时候去看本机剪贴板', () => {
  it('在画面上按键、按鼠标时去看，连续操作时两次之间至少隔一段时间', async () => {
    const h = harness();
    h.watch.kick('input');
    expect(h.reads).toEqual(['input']);
    await h.finish();
    h.advance(CLIPBOARD_MIN_GAP_MS - 1);
    h.watch.kick('input');
    h.watch.kick('poll');
    expect(h.reads).toEqual(['input']);
    h.advance(1);
    h.watch.kick('input');
    expect(h.reads).toEqual(['input', 'input']);
  });

  it('挂上、得到焦点、窗口回到前台不限间隔', async () => {
    const h = harness();
    h.watch.kick('mount');
    await h.finish();
    h.watch.kick('focus');
    await h.finish();
    h.watch.kick('window');
    expect(h.reads).toEqual(['mount', 'focus', 'window']);
  });

  it('上一次还没读完时不重复读；期间来了窗口回到前台这类时机，读完再读一次', async () => {
    const h = harness();
    h.watch.kick('input');
    h.watch.kick('input');
    h.watch.kick('poll');
    expect(h.reads).toEqual(['input']);
    h.watch.kick('window');
    expect(h.reads).toEqual(['input']);
    await h.finish();
    expect(h.reads).toEqual(['input', 'window']);
    await h.finish();
    expect(h.reads).toEqual(['input', 'window']);
  });

  it('读取失败不卡住后面的读取', async () => {
    const reads: ClipboardReadReason[] = [];
    const watch = new ClipboardWatch((reason) => {
      reads.push(reason);
      return Promise.reject(new Error('读不到'));
    });
    watch.kick('focus');
    await Promise.resolve();
    await Promise.resolve();
    watch.kick('focus');
    expect(reads).toEqual(['focus', 'focus']);
  });

  it('读取直接抛错也不卡住', () => {
    let n = 0;
    const watch = new ClipboardWatch(() => {
      n += 1;
      throw new Error('坏了');
    });
    watch.kick('focus');
    watch.kick('focus');
    expect(n).toBe(2);
  });

  it('摘下之后不再读', async () => {
    const h = harness();
    h.watch.kick('focus');
    h.watch.kick('window');
    h.watch.stop();
    await h.finish();
    h.watch.kick('focus');
    expect(h.reads).toEqual(['focus']);
  });
});
