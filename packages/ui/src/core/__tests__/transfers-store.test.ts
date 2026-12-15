import { beforeEach, describe, expect, it } from 'vitest';
import { revealLabel } from '../platform';
import {
  canCancel,
  cancelAllTransfers,
  cancelTransfer,
  clearFinishedTransfers,
  isTransferCancelled,
  queueTransfers,
  recordUntransferred,
  RENAMED_TIP_MAX,
  renamedNote,
  savedTip,
  trackTransfer,
  transfersStore,
  copyRouteLines,
  transferSummary,
  type TransferItem,
} from '../transfers-store';

const entries = (...names: string[]) => names.map((name) => ({ name, route: '本机 → /srv', total: 10 }));
const statusOf = () => transfersStore.get().map((t) => `${t.name}:${t.status}${t.cancelling ? '(取消中)' : ''}`);

/** 一次可以从外面放行的传输：记下收到的 signal */
function gate<T>(value: T) {
  let release!: () => void;
  let fail!: (err: Error) => void;
  const opened = new Promise<void>((res, rej) => {
    release = res;
    fail = rej;
  });
  const seen: { signal: AbortSignal | null } = { signal: null };
  const run = async (_onProgress: unknown, signal: AbortSignal) => {
    seen.signal = signal;
    signal.addEventListener('abort', () => fail(new Error('上传已取消')));
    await opened;
    return value;
  };
  return { run, release: () => release(), seen };
}

beforeEach(() => transfersStore.set([]));

describe('排队和取消', () => {
  it('一批先全部登记成排队中，按传输的先后排在之前那批的上面', () => {
    queueTransfers('up', entries('old'));
    queueTransfers('up', entries('a', 'b', 'c'));
    expect(statusOf()).toEqual(['a:queued', 'b:queued', 'c:queued', 'old:queued']);
  });

  it('排队中的取消后不再传，run 不调用后端、以 TransferCancelled 结束', async () => {
    const [a, b] = queueTransfers('up', entries('a', 'b'));
    cancelTransfer(b!.id);
    expect(statusOf()).toEqual(['a:queued', 'b:cancelled']);
    let called = false;
    const err = await b!
      .run(async () => {
        called = true;
      })
      .catch((e: unknown) => e);
    expect(isTransferCancelled(err)).toBe(true);
    expect(called).toBe(false);
    await a!.run(async () => undefined);
    expect(statusOf()).toEqual(['a:done', 'b:cancelled']);
  });

  it('正在传的取消：signal 中止，先写正在取消，后端收完尾写已取消', async () => {
    const [job] = queueTransfers('down', entries('a'));
    const g = gate('ok');
    const running = job!.run(g.run).catch((e: unknown) => e);
    await Promise.resolve();
    expect(statusOf()).toEqual(['a:running']);
    cancelTransfer(job!.id);
    expect(g.seen.signal?.aborted).toBe(true);
    expect(statusOf()).toEqual(['a:running(取消中)']);
    expect(canCancel(transfersStore.get()[0]!)).toBe(false);
    expect(isTransferCancelled(await running)).toBe(true);
    expect(statusOf()).toEqual(['a:cancelled']);
  });

  it('取消晚了一步、其实已经传完的，照实写已完成', async () => {
    const [job] = queueTransfers('down', entries('a'));
    const running = job!.run(async () => 'ok');
    cancelTransfer(job!.id);
    expect(await running).toBe('ok');
    expect(statusOf()).toEqual(['a:done']);
  });

  it('不认 signal 的（编辑器打开、保存）没有取消按钮，全部取消也不管它', async () => {
    const g = gate('ok');
    const editing = trackTransfer('down', 'notes.md', '/srv → 编辑器', 10, g.run);
    const [job] = queueTransfers('up', entries('a'));
    await Promise.resolve();
    expect(canCancel(transfersStore.get().find((t) => t.name === 'notes.md')!)).toBe(false);
    cancelAllTransfers();
    expect(g.seen.signal?.aborted).toBe(false);
    expect(statusOf()).toEqual(['a:cancelled', 'notes.md:running']);
    g.release();
    await editing;
    await job!.run(async () => undefined).catch(() => {});
  });

  it('全部取消：排队中的和正在传的都取消', async () => {
    const [a, b] = queueTransfers('up', entries('a', 'b'));
    const g = gate(undefined);
    const running = a!.run(g.run).catch(() => {});
    await Promise.resolve();
    cancelAllTransfers();
    expect(statusOf()).toEqual(['a:running(取消中)', 'b:cancelled']);
    await running;
    await b!.run(async () => undefined).catch(() => {});
    expect(statusOf()).toEqual(['a:cancelled', 'b:cancelled']);
  });

  it('失败照常记失败，不算取消', async () => {
    const [job] = queueTransfers('up', entries('a'));
    const err = await job!
      .run(async () => {
        throw new Error('磁盘已满');
      })
      .catch((e: unknown) => e);
    expect(isTransferCancelled(err)).toBe(false);
    expect(transfersStore.get()[0]).toMatchObject({ status: 'error', error: '磁盘已满' });
  });

  it('清除已完成：完成、失败、取消的拿掉，排队中、正在传的留着', async () => {
    const [done, failed, cancelled, , running] = queueTransfers('up', entries('done', 'failed', 'cancelled', 'queued', 'running'));
    await done!.run(async () => undefined);
    await failed!.run(async () => Promise.reject(new Error('x'))).catch(() => {});
    cancelTransfer(cancelled!.id);
    const g = gate(undefined);
    const pending = running!.run(g.run);
    await Promise.resolve();
    clearFinishedTransfers();
    expect(statusOf()).toEqual(['queued:queued', 'running:running']);
    g.release();
    await pending;
  });

  it('drop：会话断开后剩下的不留记录', () => {
    const [a, b] = queueTransfers('up', entries('a', 'b'));
    b!.drop();
    expect(statusOf()).toEqual(['a:queued']);
    void a;
  });
});

describe('下载完的位置', () => {
  it('在访达中显示默认选中保存位置，打包传输可以另给', async () => {
    const [a, b] = queueTransfers('down', entries('a', 'pack'));
    await a!.run(async () => '/Users/me/Downloads/a', { savedTo: (r) => r });
    await b!.run(async () => ['/Users/me/Downloads/x', '/Users/me/Downloads/y'], {
      savedTo: (r) => `${r[0]} 等 ${r.length} 项`,
      revealPath: (r) => r[0] ?? null,
    });
    expect(transfersStore.get().map((t) => [t.savedTo, t.revealPath])).toEqual([
      ['/Users/me/Downloads/a', '/Users/me/Downloads/a'],
      ['/Users/me/Downloads/x 等 2 项', '/Users/me/Downloads/x'],
    ]);
  });

  it('重名自动编号的说明和悬停提示，最多列 20 条', () => {
    expect(renamedNote([])).toBeNull();
    expect(savedTip('/d/nginx', [])).toBe('已保存至 /d/nginx');
    const two = [
      { remote: 'readme', local: 'readme (1)' },
      { remote: 'B', local: 'B (1)' },
    ];
    expect(renamedNote(two)).toBe('其中 2 项因重名已自动编号');
    expect(savedTip('/d/nginx', two)).toBe('已保存至 /d/nginx\n其中 2 项因重名已自动编号：\nreadme → readme (1)\nB → B (1)');
    const many = Array.from({ length: 25 }, (_, i) => ({ remote: `f${i}`, local: `f${i} (1)` }));
    const lines = savedTip('/d/x', many).split('\n');
    expect(lines).toHaveLength(2 + RENAMED_TIP_MAX + 1);
    expect(lines.at(-1)).toBe('另有 5 项未列出');
  });

  it('按钮文字随系统', () => {
    expect(revealLabel(true, false)).toBe('在访达中显示');
    expect(revealLabel(false, true)).toBe('在资源管理器中显示');
    expect(revealLabel(false, false)).toBe('在文件管理器中显示');
  });
});

describe('服务器之间复制（docs/specs/tab-windows.md）', () => {
  it('方向记成 copy：排队、跟踪、会话断开后合成的记录都一样', async () => {
    const route = 'web-01:/var/log → db-02:/backup';
    const [job] = queueTransfers('copy', [{ name: 'logs', route, total: 0, waiting: '正在统计文件夹…' }]);
    expect(transfersStore.get()[0]).toMatchObject({ dir: 'copy', route, status: 'queued', waiting: '正在统计文件夹…', cancellable: true });
    await job!.run(async (onProgress) => {
      onProgress({ done: 0, total: 0 });
      onProgress({ done: 5, total: 10 });
    });
    expect(transfersStore.get()[0]).toMatchObject({ dir: 'copy', status: 'done', done: 10, total: 10 });

    await trackTransfer('copy', 'a.txt', route, 3, async () => undefined);
    expect(transfersStore.get()[0]).toMatchObject({ dir: 'copy', name: 'a.txt', status: 'done' });

    recordUntransferred('copy', 4, route, 40);
    expect(transfersStore.get()[0]).toMatchObject({ dir: 'copy', name: '其余 4 项', route, status: 'error', error: '会话已断开，未传输' });
  });
});

describe('传输按钮上的字（远程桌面设计稿第 8 块）', () => {
  const item = (dir: TransferItem['dir'], status: TransferItem['status'], done = 0, total = 100): TransferItem =>
    ({ id: `${dir}${status}${done}`, name: 'x', route: 'r', dir, status, done, total, speed: 0, cancelling: false }) as TransferItem;

  it('只有复制时写「复制 N 个」，混着写「传输」；复制也算进数量', () => {
    expect(transferSummary([item('copy', 'running', 41), item('copy', 'queued')]).label).toBe('复制 2 个 · 20%');
    expect(transferSummary([item('copy', 'running', 50), item('up', 'running', 54)]).label).toBe('传输 2 个 · 52%');
    expect(transferSummary([item('up', 'running', 10)]).label).toBe('上传 1 个 · 10%');
    expect(transferSummary([item('down', 'queued')]).label).toBe('下载 1 个 · 0%');
  });

  it('都传完了只写「传输」，有失败的带上个数', () => {
    expect(transferSummary([item('copy', 'done', 100)])).toEqual({ label: '传输', pct: null, failed: 0 });
    expect(transferSummary([item('copy', 'error')]).label).toBe('传输 · 1 个失败');
  });

  it('复制的路线拆成来源一行、目标一行；拆不开时整行放第一行', () => {
    expect(copyRouteLines('web-01:/var/log → db-02:/backup')).toEqual(['web-01:/var/log', '→ db-02:/backup']);
    expect(copyRouteLines('本机 → /srv')).toEqual(['本机', '→ /srv']);
    expect(copyRouteLines('奇怪的路线')).toEqual(['奇怪的路线', null]);
  });
});
