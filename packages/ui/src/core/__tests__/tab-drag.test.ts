import { describe, expect, it } from 'vitest';
import type { TearOff } from '../../types';
import type { TabInfo, TabPair } from '../session-manager';
import type { MoveBlock } from '../session-move';
import { dropTargets } from '../tab-list';
import { TabTear, tabDropLayout, TEAR_CLICK_PX, TEAR_OUT_PX, type TabTearHost, type UnitBox } from '../tab-drag';

// 标签拖成小窗、小窗拖回标签栏（docs/specs/tab-windows.md「拖动」、docs/specs/split-view.md「以后做拖动标签时」）

const BAR = { left: 0, top: 0, right: 800, bottom: 38 };
const flush = () => new Promise((r) => setTimeout(r, 0));

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((a, b) => {
    resolve = a;
    reject = b;
  });
  return { promise, resolve, reject };
}

/** 假的宿主：记下每一步；begin 默认马上亮出小窗，drop 默认马上移完 */
function fakeHost(opts: { block?: MoveBlock; begin?: () => Promise<TearOff>; drop?: () => Promise<void> } = {}) {
  const log: string[] = [];
  const tear: TearOff = {
    label: 'session-1',
    drop: async () => {},
    cancel: () => log.push('cancel'),
  };
  const host: TabTearHost = {
    block: () => opts.block ?? null,
    begin: (id) => {
      log.push(`begin ${id}`);
      return opts.begin ? opts.begin() : Promise.resolve(tear);
    },
    drop: (id, t) => {
      log.push(`drop ${id} ${t.label}`);
      return opts.drop ? opts.drop() : Promise.resolve();
    },
    blocked: (b) => log.push(`blocked ${b}`),
    failed: (e) => log.push(`failed ${e instanceof Error ? e.message : String(e)}`),
  };
  return { host, log, tear };
}

/** 在标签栏里 (100, 20) 按下 */
const press = (host: TabTearHost) => new TabTear('s1', { x: 100, y: 20 }, host);
/** 标签栏下面刚好超过拖出的距离 */
const below = { x: 300, y: BAR.bottom + TEAR_OUT_PX + 1 };

describe('标签拖出（TabTear）', () => {
  it('移动不到 5 像素算单击：不拖出、不吞掉单击', () => {
    const { host, log } = fakeHost();
    const t = press(host);
    t.move({ x: 100 + TEAR_CLICK_PX - 1, y: 20 }, BAR);
    expect(t.phase).toBe('pressed');
    expect(t.moved).toBe(false);
    t.up({ x: 100 + TEAR_CLICK_PX - 1, y: 20 }, BAR);
    expect(t.phase).toBe('done');
    expect(log).toEqual([]);
  });

  it('在标签栏里左右拖、拖出窗口左右两边都不算拖出（不做栏内排序）', () => {
    const { host, log } = fakeHost();
    const t = press(host);
    t.move({ x: 100 + TEAR_CLICK_PX, y: 20 }, BAR);
    expect(t.phase).toBe('dragging');
    expect(t.moved).toBe(true);
    t.move({ x: -200, y: 30 }, BAR);
    t.move({ x: 2000, y: 10 }, BAR);
    expect(t.phase).toBe('dragging');
    t.up({ x: 2000, y: 10 }, BAR);
    expect(log).toEqual([]);
  });

  it('指针离开标签栏上下超过 20 像素算拖出，只亮出一次小窗', () => {
    for (const out of [
      { x: 300, y: BAR.bottom + TEAR_OUT_PX + 1 },
      { x: 300, y: BAR.top - TEAR_OUT_PX - 1 },
    ]) {
      const { host, log } = fakeHost();
      const t = press(host);
      // 刚好 20 像素还不算
      t.move({ x: 300, y: BAR.bottom + TEAR_OUT_PX }, BAR);
      t.move({ x: 300, y: BAR.top - TEAR_OUT_PX }, BAR);
      expect(t.phase).toBe('dragging');
      t.move(out, BAR);
      expect(t.phase).toBe('torn');
      t.move({ x: out.x + 50, y: out.y + 50 }, BAR);
      expect(log).toEqual(['begin s1']);
    }
  });

  it('在标签栏外松手：走移出流程，把小窗交给它', async () => {
    const { host, log } = fakeHost();
    const t = press(host);
    t.move(below, BAR);
    t.up({ x: 400, y: 300 }, BAR);
    await flush();
    expect(log).toEqual(['begin s1', 'drop s1 session-1']);
  });

  it('回到标签栏上松手等于没拖：小窗收起，标签回原位', async () => {
    const { host, log } = fakeHost();
    const t = press(host);
    t.move(below, BAR);
    t.up({ x: 120, y: 20 }, BAR);
    await flush();
    expect(log).toEqual(['begin s1', 'cancel']);
  });

  it('拖出后按 Esc：马上收起小窗，键被拖动用掉；之后松手什么都不做', async () => {
    const { host, log } = fakeHost();
    const t = press(host);
    t.move(below, BAR);
    expect(t.escape()).toBe(true);
    expect(t.phase).toBe('done');
    await flush();
    t.up({ x: 400, y: 300 }, BAR);
    await flush();
    expect(log).toEqual(['begin s1', 'cancel']);
  });

  it('还没拖动时的 Esc 不归拖动管（照常交给终端等）', () => {
    const { host } = fakeHost();
    const t = press(host);
    expect(t.escape()).toBe(false);
    expect(t.phase).toBe('pressed');
  });

  it('不能移（moveBlock）时不进入拖出，在标签栏外松手后弹原因；回到标签栏松手不弹', () => {
    const a = fakeHost({ block: 'transfer' });
    const t = press(a.host);
    t.move(below, BAR);
    expect(t.phase).toBe('blocked');
    t.up({ x: 400, y: 300 }, BAR);
    expect(a.log).toEqual(['blocked transfer']);

    const b = fakeHost({ block: 'connecting' });
    const u = press(b.host);
    u.move(below, BAR);
    u.up({ x: 120, y: 20 }, BAR);
    expect(b.log).toEqual([]);
  });

  it('小窗没亮出来：在标签栏外松手报失败，回到标签栏松手不报', async () => {
    const a = fakeHost({ begin: () => Promise.reject(new Error('无法打开会话窗口：x')) });
    const t = press(a.host);
    t.move(below, BAR);
    t.up({ x: 400, y: 300 }, BAR);
    await flush();
    expect(a.log).toEqual(['begin s1', 'failed 无法打开会话窗口：x']);

    const b = fakeHost({ begin: () => Promise.reject(new Error('x')) });
    const u = press(b.host);
    u.move(below, BAR);
    u.up({ x: 120, y: 20 }, BAR);
    await flush();
    expect(b.log).toEqual(['begin s1']);
  });

  it('松手比小窗亮出来还早：等亮出来再交；Esc 比亮出来早：亮出来就收起', async () => {
    const d = deferred<TearOff>();
    const a = fakeHost({ begin: () => d.promise });
    const t = press(a.host);
    t.move(below, BAR);
    t.up({ x: 400, y: 300 }, BAR);
    await flush();
    expect(a.log).toEqual(['begin s1']);
    d.resolve(a.tear);
    await flush();
    expect(a.log).toEqual(['begin s1', 'drop s1 session-1']);

    const e = deferred<TearOff>();
    const b = fakeHost({ begin: () => e.promise });
    const u = press(b.host);
    u.move(below, BAR);
    expect(u.escape()).toBe(true);
    await flush();
    expect(b.log).toEqual(['begin s1']);
    e.resolve(b.tear);
    await flush();
    expect(b.log).toEqual(['begin s1', 'cancel']);
  });

  it('状态变化时通知（标签栏据此画空位）', async () => {
    const { host } = fakeHost();
    const phases: string[] = [];
    const t = new TabTear('s1', { x: 100, y: 20 }, host, (p) => phases.push(p));
    t.move({ x: 110, y: 20 }, BAR);
    t.move(below, BAR);
    t.move({ x: 310, y: 90 }, BAR);
    t.up({ x: 310, y: 90 }, BAR);
    await flush();
    expect(phases).toEqual(['dragging', 'torn', 'handing', 'done']);
  });

  it('在标签栏外松手后空位一直留到移出结束（移成了，或没移成、会话原位接回），标签不先闪回原位', async () => {
    const d = deferred<void>();
    const a = fakeHost({ drop: () => d.promise });
    const t = press(a.host);
    t.move(below, BAR);
    t.up({ x: 400, y: 300 }, BAR);
    await flush();
    expect(a.log).toEqual(['begin s1', 'drop s1 session-1']);
    expect(t.phase).toBe('handing');
    // 松了手以后的 Esc 不归拖动管
    expect(t.escape()).toBe(false);
    expect(t.phase).toBe('handing');
    d.resolve();
    await flush();
    expect(t.phase).toBe('done');

    const e = deferred<void>();
    const b = fakeHost({ drop: () => e.promise });
    const u = press(b.host);
    u.move(below, BAR);
    u.up({ x: 400, y: 300 }, BAR);
    await flush();
    expect(u.phase).toBe('handing');
    e.reject(new Error('新窗口未响应'));
    await flush();
    expect(u.phase).toBe('done');

    // 小窗还没亮出来就松了手：亮出来、交完才撤空位
    const f = deferred<TearOff>();
    const c = fakeHost({ begin: () => f.promise });
    const v = press(c.host);
    v.move(below, BAR);
    v.up({ x: 400, y: 300 }, BAR);
    await flush();
    expect(v.phase).toBe('handing');
    f.resolve(c.tear);
    await flush();
    expect(c.log).toEqual(['begin s1', 'drop s1 session-1']);
    expect(v.phase).toBe('done');
  });

  it('回到标签栏松手马上结束；小窗没亮出来时报完失败就结束，都不留空位', async () => {
    const a = fakeHost();
    const t = press(a.host);
    t.move(below, BAR);
    t.up({ x: 120, y: 20 }, BAR);
    expect(t.phase).toBe('done');

    const b = fakeHost({ begin: () => Promise.reject(new Error('x')) });
    const u = press(b.host);
    u.move(below, BAR);
    u.up({ x: 400, y: 300 }, BAR);
    await flush();
    expect(u.phase).toBe('done');
    expect(b.log).toEqual(['begin s1', 'failed x']);
  });
});

// ---------- 拖回：标签栏能插入的位置 ----------

const tab = (id: string): TabInfo => ({
  id,
  session: {
    id,
    kind: 'ssh',
    name: id,
    host: `${id}.local`,
    port: 22,
    user: 'root',
    status: 'connected',
  } as TabInfo['session'],
  info: null,
});

/** 一行的标签：每个单位 [id, 左, 右]，行顶 top */
const row = (top: number, ...units: [string, number, number][]): UnitBox[] =>
  units.map(([id, left, right]) => ({ id, left, right, top, bottom: top + 33 }));

describe('拖回的插入位置（tabDropLayout）', () => {
  it('一行：每个单位左边一个位置，最后一个单位右边是末尾；范围是整条标签栏', () => {
    const tabs = [tab('a'), tab('b'), tab('c')];
    const layout = tabDropLayout(BAR, row(5, ['a', 40, 140], ['b', 140, 260], ['c', 260, 330]), dropTargets(tabs, {}))!;
    expect(layout.zone).toEqual({ x: 0, y: 0, width: 800, height: 38, slots: [40, 140, 260, 330] });
    expect(layout.befores).toEqual(['a', 'b', 'c', null]);
    expect(layout.marks).toEqual([
      { x: 40, top: 5 },
      { x: 140, top: 5 },
      { x: 260, top: 5 },
      { x: 330, top: 5 },
    ]);
  });

  it('插入位置不落在一对并排标签中间：整对当一个单位', () => {
    const tabs = [tab('a'), tab('l'), tab('r'), tab('c')];
    const pairs: TabPair[] = [{ left: 'l', right: 'r', ratio: 0.5 }];
    // 并排的一对是一块（标签栏上 140～400），右边那个不单独成单位
    const layout = tabDropLayout(BAR, row(5, ['a', 40, 140], ['l', 140, 400], ['c', 400, 480]), dropTargets(tabs, {}, pairs))!;
    expect(layout.befores).toEqual(['a', 'l', 'c', null]);
    expect(layout.zone.slots).toEqual([40, 140, 400, 480]);
    for (const x of layout.zone.slots) expect(x > 140 && x < 400).toBe(false);
  });

  it('单位由几块组成（组的名字块加标签）：位置在第一块左边，末尾在最后一块右边', () => {
    const units: UnitBox[] = [...row(5, ['a', 40, 90], ['a', 90, 180], ['b', 180, 260], ['b', 260, 300])];
    const layout = tabDropLayout(BAR, units, ['a', 'b', null])!;
    expect(layout.zone.slots).toEqual([40, 180, 300]);
  });

  it('标签换了行：只取最后一行的位置，标签栏任何地方都对到最后一行', () => {
    const bar = { left: 0, top: 0, right: 600, bottom: 71 };
    const units = [...row(5, ['a', 40, 300], ['b', 300, 560]), ...row(38, ['c', 40, 200], ['d', 200, 320])];
    const layout = tabDropLayout(bar, units, ['a', 'b', 'c', 'd', null])!;
    expect(layout.zone).toEqual({ x: 0, y: 0, width: 600, height: 71, slots: [40, 200, 320] });
    expect(layout.befores).toEqual(['c', 'd', null]);
    expect(layout.marks.map((m) => m.top)).toEqual([38, 38, 38]);
  });

  it('量不到的单位（还没画出来）跳过；一个单位都没有时没有位置', () => {
    const layout = tabDropLayout(BAR, row(5, ['a', 40, 140]), ['a', 'gone', null])!;
    expect(layout.befores).toEqual(['a', null]);
    expect(tabDropLayout(BAR, [], [null])!.zone.slots).toEqual([]);
  });

  it('不在标签上的单位（如组里的信息页）不是插入位置，但算进末尾', () => {
    const units = row(5, ['s', 40, 140], ['info', 140, 220]);
    const layout = tabDropLayout(BAR, units, ['s', null])!;
    expect(layout.zone.slots).toEqual([40, 220]);
  });
});
