import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretStore, SessionWindowHost, ShellHandlers, SshBackend, SshSession } from '../../types';
import { SessionManager } from '../session-manager';
import { decodePack, encodePack, MOVE_BLOCK_TEXT } from '../session-move';
import { NO_SESSION_TEXT, PACK_WAIT_MS, SessionWindow, sessionWindowTitle, whenShown, type Notice, type WindowPresence } from '../session-window';
import { RpcPeer, type RpcPort } from '../window-rpc';

// 小窗这一头（docs/specs/tab-windows.md）：取包接上、等包、放回主窗口、关窗口前的确认、标题。
// 一个 SessionManager 当主窗口打包，另一个当小窗；假后端里的连接两边共用（detach 之后由另一边 adopt）

beforeAll(() => {
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ className: '', isConnected: false, clientWidth: 0, clientHeight: 0, remove() {} }),
  };
});

function fakeStorage() {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
}
beforeEach(() => {
  vi.stubGlobal('localStorage', fakeStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('等待超时');
    await sleep(5);
  }
}

function memorySecrets(): SecretStore {
  return { available: false, get: async () => null, set: async () => {}, remove: async () => {} };
}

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

interface Link {
  ref: string;
  handlers: ShellHandlers | null;
  closed: boolean;
  detaches: number;
}

/** 两个窗口共用的假后端：connect 建连接，detach 暂停，adopt 由另一个窗口接上 */
function fakeBackend() {
  const links: Link[] = [];
  const adopts: string[] = [];
  const state = { hold: false };
  const sessionFor = (link: Link): SshSession =>
    ({
      hostKeyFingerprint: 'SHA256:test',
      ref: link.ref,
      write() {},
      ack() {},
      resize() {},
      close: () => void (link.closed = true),
      watchMonitor: () => () => {},
      setMonitorDetail() {},
      systemInfo: () => new Promise(() => {}),
      homeDir: async () => '/root',
      listDir: async () => [],
      async detach() {
        link.detaches++;
        link.handlers = null;
      },
    }) as unknown as SshSession;
  const backend = {
    secrets: memorySecrets(),
    async connect(_opts: unknown, handlers: ShellHandlers): Promise<SshSession> {
      // 设了 hold 就一直连不上：看「正在连接时不能移」
      if (state.hold) await new Promise(() => {});
      const link: Link = { ref: `b${links.length + 1}`, handlers, closed: false, detaches: 0 };
      links.push(link);
      return sessionFor(link);
    },
    async adopt(ref: string, _facts: unknown, handlers: ShellHandlers): Promise<SshSession> {
      adopts.push(ref);
      const link = links.find((l) => l.ref === ref);
      if (!link || link.handlers) throw new Error('会话不在移动中');
      link.handlers = handlers;
      return sessionFor(link);
    },
  } as unknown as SshBackend;
  const manager = () => new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false });
  return { links, adopts, state, backend, manager };
}

/** 主窗口开一个会话、连上，再打成包（返回包的 JSON） */
async function packFromMain(t: ReturnType<typeof fakeBackend>): Promise<string> {
  const main = t.manager();
  const id = main.openSession({ serverId: null, name: 'web-01', host: '10.0.0.11', port: 22, user: 'root', auth: { type: 'password', password: 'pw' } });
  // 没有 DOM，终端不挂上就不会自己连，直接开始连
  const internals = main as unknown as { connect(entry: unknown): Promise<void>; entries: Map<string, unknown> };
  void internals.connect(internals.entries.get(id));
  await until(() => main.getSnapshot().tabs[0]?.session?.status === 'connected');
  return encodePack(await main.exportSession(id));
}

/** 一对内存里的消息口：小窗这一头接进 host，另一头给「主窗口」 */
function portPair(): [RpcPort, RpcPort] {
  const listeners: [Set<(m: unknown) => void>, Set<(m: unknown) => void>] = [new Set(), new Set()];
  const port = (me: 0 | 1): RpcPort => ({
    post: (m) => queueMicrotask(() => listeners[me === 0 ? 1 : 0].forEach((h) => h(m))),
    listen: (h) => {
      listeners[me].add(h);
      return () => void listeners[me].delete(h);
    },
  });
  return [port(0), port(1)];
}

/** 假的小窗平台：包可以先给、也可以之后给 */
function fakeHost(port: RpcPort = { post() {}, listen: () => () => {} }) {
  const packListeners = new Set<() => void>();
  let pending: string | null = null;
  const h = {
    takes: 0,
    closed: 0,
    titles: [] as string[],
    putBacks: [] as { pack: string; slot: number | null }[],
    answer: (async () => true) as () => Promise<boolean>,
    give(json: string) {
      pending = json;
      for (const l of [...packListeners]) l();
    },
  };
  const host: SessionWindowHost = {
    take: async () => {
      h.takes++;
      const p = pending;
      pending = null;
      return p;
    },
    onPack: (handler) => {
      packListeners.add(handler);
      return () => void packListeners.delete(handler);
    },
    putBack: async (pack, slot) => {
      h.putBacks.push({ pack, slot });
      return h.answer();
    },
    onDrop: () => () => {},
    onCloseRequested: () => () => {},
    close: () => void h.closed++,
    setTitle: (title) => void h.titles.push(title),
    post: port.post,
    listen: port.listen,
  };
  return { h, host };
}

const sessionTabs = (m: SessionManager) => m.getSnapshot().tabs.filter((t) => !t.info && t.session);

describe('小窗：取包接上', () => {
  it('包已经在：接上同一条连接（不重连），标签只有这一个，标题是「连接名（地址）」', async () => {
    const t = fakeBackend();
    const json = await packFromMain(t);
    const { h, host } = fakeHost();
    h.give(json);
    const m = t.manager();
    const win = new SessionWindow(m, host);
    win.start();
    await until(() => win.getSnapshot().phase === 'ready');
    await until(() => t.adopts.length === 1);
    expect(t.adopts).toEqual(['b1']);
    expect(m.getSnapshot().tabs).toHaveLength(1);
    expect(win.tab()?.session).toMatchObject({ name: 'web-01', host: '10.0.0.11' });
    expect(win.getSnapshot().first).toBe(win.tab()!.id);
    const stop = win.serve(async () => false);
    expect(h.titles).toEqual(['web-01（10.0.0.11）']);
    stop();
  });

  it('start 调两遍（React 严格模式）只取一次包', async () => {
    const t = fakeBackend();
    const { h, host } = fakeHost();
    h.give(await packFromMain(t));
    const win = new SessionWindow(t.manager(), host);
    win.start();
    win.start();
    await until(() => win.getSnapshot().phase === 'ready');
    expect(h.takes).toBe(1);
  });

  it('包后到（拖出时窗口先建）：收到通知再取', async () => {
    const t = fakeBackend();
    const json = await packFromMain(t);
    const { h, host } = fakeHost();
    const win = new SessionWindow(t.manager(), host);
    win.start();
    await sleep(10);
    expect(win.getSnapshot().phase).toBe('waiting');
    h.give(json);
    await until(() => win.getSnapshot().phase === 'ready');
  });

  it('亮出来 10 秒还没等到包：显示没有会话；之后包到了照样接上', async () => {
    const t = fakeBackend();
    const json = await packFromMain(t);
    const clock = manualClock();
    const { h, host } = fakeHost();
    const win = new SessionWindow(t.manager(), host, { clock });
    win.start();
    clock.advance(PACK_WAIT_MS - 1);
    await sleep(0);
    expect(win.getSnapshot().phase).toBe('waiting');
    clock.advance(1);
    expect(win.getSnapshot().phase).toBe('empty');
    expect(NO_SESSION_TEXT).toBe('该窗口中没有会话');
    h.give(json);
    await until(() => win.getSnapshot().phase === 'ready');
  });

  it('藏着的备用小窗：等亮出来才开始计时', async () => {
    const t = fakeBackend();
    const clock = manualClock();
    const { host } = fakeHost();
    let show: (() => void) | null = null;
    const win = new SessionWindow(t.manager(), host, { clock, whenVisible: (fn) => ((show = fn), () => {}) });
    win.start();
    clock.advance(PACK_WAIT_MS * 6);
    expect(win.getSnapshot().phase).toBe('waiting');
    show!();
    clock.advance(PACK_WAIT_MS);
    expect(win.getSnapshot().phase).toBe('empty');
  });

  it('拖出中的小窗（亮着、没有焦点）按住超过 10 秒也不显示没有会话；松手后交包、得到焦点，照常接上', async () => {
    const t = fakeBackend();
    const json = await packFromMain(t);
    const clock = manualClock();
    const { h, host } = fakeHost();
    const page = fakePresence(true, false);
    const win = new SessionWindow(t.manager(), host, { clock, whenVisible: (fn) => whenShown(page.presence, fn) });
    win.start();
    clock.advance(PACK_WAIT_MS * 3);
    await sleep(0);
    expect(win.getSnapshot().phase).toBe('waiting');
    h.give(json);
    page.set(true, true);
    await until(() => win.getSnapshot().phase === 'ready');
  });

  it('包坏了：显示没有会话', async () => {
    const t = fakeBackend();
    const { h, host } = fakeHost();
    h.give('{"v":99}');
    const win = new SessionWindow(t.manager(), host);
    win.start();
    await until(() => win.getSnapshot().phase === 'empty');
  });

  it('pack_notice_during_inflight_take_is_not_lost：正在取包（还没取到）时来了提醒，这次取完再取一次', async () => {
    const t = fakeBackend();
    const json = await packFromMain(t);
    const { h, host } = fakeHost();
    const take = host.take;
    let release: (() => void) | null = null;
    host.take = async () => {
      if (h.takes > 0) return take();
      h.takes++;
      // 第一次：Rust 先处理了取包（那时还没有），提醒在它返回之前到
      await new Promise<void>((r) => (release = r));
      return null;
    };
    const win = new SessionWindow(t.manager(), host);
    win.start();
    await until(() => release !== null);
    h.give(json);
    release!();
    await until(() => win.getSnapshot().phase === 'ready');
    expect(h.takes).toBe(2);
    expect(t.adopts).toEqual(['b1']);
  });

  it('pack_wait_timeout_takes_once_more：提醒没收到（监听还没登记好），显示没有会话的同时再取一次，取到照样接上', async () => {
    const t = fakeBackend();
    const json = await packFromMain(t);
    const clock = manualClock();
    const { h, host } = fakeHost();
    host.onPack = () => () => {};
    const win = new SessionWindow(t.manager(), host, { clock });
    win.start();
    await until(() => h.takes === 1);
    await sleep(0);
    h.give(json);
    clock.advance(PACK_WAIT_MS);
    await until(() => win.getSnapshot().phase === 'ready');
    expect(h.takes).toBe(2);
  });

  it('网页预览：不取包，直接开会话', async () => {
    const t = fakeBackend();
    const { h, host } = fakeHost();
    const m = t.manager();
    const win = new SessionWindow(m, host);
    win.start({ serverId: null, name: 'web-01', host: '10.0.0.11', port: 22, user: 'root', auth: { type: 'password', password: 'pw' } });
    expect(win.getSnapshot().phase).toBe('ready');
    expect(h.takes).toBe(0);
    expect(sessionTabs(m)).toHaveLength(1);
  });

  it('sessionWindowTitle 用全角括号', () => {
    expect(sessionWindowTitle({ name: 'win-test', host: '10.1.0.50' })).toBe('win-test（10.1.0.50）');
  });
});

describe('小窗：接上没有都告诉主窗口（评审第 1 条）', () => {
  /** 主窗口那头收到的通知 */
  function mainEnd() {
    const [mine, theirs] = portPair();
    const got: { event: unknown; data: unknown }[] = [];
    theirs.listen((m) => {
      const msg = m as { rpc?: unknown; event?: unknown; data?: unknown };
      if (msg.rpc === 'event' && (msg.event === 'landed' || msg.event === 'failed')) got.push({ event: msg.event, data: msg.data });
    });
    return { mine, got };
  }

  it('reports_landed_after_adopt：建好标签、接上连接后发 landed，只发一次', async () => {
    const t = fakeBackend();
    const { mine, got } = mainEnd();
    const { h, host } = fakeHost(mine);
    h.give(await packFromMain(t));
    const win = new SessionWindow(t.manager(), host);
    win.start();
    await until(() => got.length > 0);
    expect(t.adopts).toEqual(['b1']);
    await sleep(10);
    expect(got.map((g) => g.event)).toEqual(['landed']);
  });

  it('reports_failed_for_bad_pack：包坏了发 failed，原因是「会话数据已损坏」', async () => {
    const t = fakeBackend();
    const { mine, got } = mainEnd();
    const { h, host } = fakeHost(mine);
    h.give('{"v":99}');
    const win = new SessionWindow(t.manager(), host);
    win.start();
    await until(() => got.length > 0);
    expect(got).toEqual([{ event: 'failed', data: { reason: '会话数据已损坏' } }]);
    expect(win.getSnapshot().phase).toBe('empty');
  });

  it('reports_failed_when_attach_fails：标签建好了但连接接不上，发 failed 带上原因，主窗口据此收回', async () => {
    const t = fakeBackend();
    const json = await packFromMain(t);
    // 连接已经被别处接走：adopt 报错
    t.links[0]!.handlers = {} as ShellHandlers;
    const { mine, got } = mainEnd();
    const { h, host } = fakeHost(mine);
    h.give(json);
    const win = new SessionWindow(t.manager(), host);
    win.start();
    await until(() => got.length > 0);
    expect(got).toEqual([{ event: 'failed', data: { reason: '会话不在移动中' } }]);
  });
});

/** 接上一个会话的小窗 */
async function readyWindow(port?: RpcPort) {
  const t = fakeBackend();
  const { h, host } = fakeHost(port);
  h.give(await packFromMain(t));
  const m = t.manager();
  const win = new SessionWindow(m, host);
  win.start();
  await until(() => win.getSnapshot().phase === 'ready');
  await until(() => win.tab()?.session?.status === 'connected');
  return { t, h, m, win };
}

describe('小窗：放回主窗口', () => {
  it('主窗口接上了：交出去的包是这条连接，插入位置原样带过去，小窗关掉', async () => {
    const { t, h, m, win } = await readyWindow();
    expect(await win.putBack(2)).toBeNull();
    expect(h.putBacks).toHaveLength(1);
    expect(h.putBacks[0]!.slot).toBe(2);
    expect(decodePack(h.putBacks[0]!.pack)).toMatchObject({ kind: 'ssh', ref: 'b1', info: { name: 'web-01' } });
    expect(h.closed).toBe(1);
    expect(sessionTabs(m)).toHaveLength(0);
    expect(t.links[0]!.closed).toBe(false);
  });

  it('主窗口没接上：同一条连接在原位接回，弹「放回主窗口失败」，不留多出来的新标签页', async () => {
    const { t, h, m, win } = await readyWindow();
    h.answer = async () => false;
    const notice = await win.putBack(null);
    expect(notice).toEqual({ title: '放回主窗口', message: '放回主窗口失败：主窗口无法接收该会话' });
    expect(h.closed).toBe(0);
    expect(t.adopts).toEqual(['b1', 'b1']);
    expect(m.getSnapshot().tabs).toHaveLength(1);
    expect(win.getSnapshot().phase).toBe('ready');
    // 第一次接上的编号不变（代理从它开始，之后自己跟上新编号）
    expect(win.getSnapshot().first).not.toBe(win.tab()!.id);
  });

  it('平台报错（主窗口未响应）：原因照写，会话原位接回', async () => {
    const { h, win } = await readyWindow();
    h.answer = async () => {
      throw new Error('主窗口未响应');
    };
    expect(await win.putBack(null)).toEqual({ title: '放回主窗口', message: '放回主窗口失败：主窗口未响应' });
    expect(win.tab()?.session?.status).toBe('connected');
  });

  it('不能移（正在连接）：说明原因，不打包', async () => {
    const { t, h, m, win } = await readyWindow();
    m.disconnect(win.tab()!.session!.id);
    t.state.hold = true;
    m.reconnect(win.tab()!.session!.id);
    expect(win.tab()?.session?.status).toBe('connecting');
    expect(await win.putBack(null)).toEqual({ title: '放回主窗口', message: MOVE_BLOCK_TEXT.connecting });
    expect(h.putBacks).toHaveLength(0);
  });
});

describe('小窗：关窗口前的确认', () => {
  it('连着：问「与 … 的连接将断开」；取消就不关，确定后关掉会话', async () => {
    const { t, m, win } = await readyWindow();
    const asked: Notice[] = [];
    expect(await win.confirmClose(async (n) => (asked.push(n), false))).toBe(false);
    expect(asked).toEqual([{ title: '关闭窗口', message: '确定要关闭该窗口吗？与 web-01 的连接将断开。' }]);
    expect(sessionTabs(m)).toHaveLength(1);
    expect(await win.confirmClose(async () => true)).toBe(true);
    expect(sessionTabs(m)).toHaveLength(0);
    expect(t.links[0]!.closed).toBe(true);
    expect(win.getSnapshot().phase).toBe('closing');
  });

  it('没连着只问一句；确认框还开着时再点关闭不再问', async () => {
    const { m, win } = await readyWindow();
    m.disconnect(win.tab()!.session!.id);
    let answer: (v: boolean) => void = () => {};
    const asked: Notice[] = [];
    const first = win.confirmClose((n) => {
      asked.push(n);
      return new Promise((r) => (answer = r));
    });
    await sleep(0);
    expect(await win.confirmClose(async () => true)).toBe(false);
    answer(true);
    expect(await first).toBe(true);
    expect(asked).toEqual([{ title: '关闭窗口', message: '确定要关闭该窗口吗？' }]);
  });

  it('还没拿到会话：不问直接关', async () => {
    const t = fakeBackend();
    const { host } = fakeHost();
    const win = new SessionWindow(t.manager(), host);
    win.start();
    let asked = false;
    expect(await win.confirmClose(async () => (asked = true))).toBe(true);
    expect(asked).toBe(false);
  });

  it('编辑器里有该会话没保存的文件：经主窗口问到，写法同关标签', async () => {
    const [small, main] = portPair();
    const peer = new RpcPeer(main, { 'edit.unsaved': () => ['nginx.conf'] });
    peer.start();
    const { win } = await readyWindow(small);
    const stop = win.serve(async () => false);
    const asked: Notice[] = [];
    await win.confirmClose(async (n) => (asked.push(n), false));
    expect(asked[0]!.message).toBe('确定要关闭该窗口吗？与 web-01 的连接将断开。「nginx.conf」尚未保存。关闭会话后，需重新连接该服务器才能保存。');
    stop();
    peer.close('测试结束');
  });
});

/** 假的「窗口亮没亮、有没有焦点」：set 改了就通知 */
function fakePresence(visible: boolean, focused: boolean) {
  const handlers = new Set<() => void>();
  const now = { visible, focused };
  const presence: WindowPresence = {
    visible: () => now.visible,
    focused: () => now.focused,
    watch: (handler) => {
      handlers.add(handler);
      return () => void handlers.delete(handler);
    },
  };
  return {
    presence,
    watchers: () => handlers.size,
    set(v: boolean, f: boolean) {
      now.visible = v;
      now.focused = f;
      for (const h of [...handlers]) h();
    },
  };
}

describe('什么时候开始计等包的时间（whenShown）', () => {
  it('亮着并且得到焦点才算：拖出中的小窗亮着但没有焦点，不算；只算一次', () => {
    const page = fakePresence(false, false);
    let n = 0;
    whenShown(page.presence, () => n++);
    page.set(true, false);
    expect(n).toBe(0);
    page.set(false, true);
    expect(n).toBe(0);
    page.set(true, true);
    expect(n).toBe(1);
    page.set(true, true);
    expect(n).toBe(1);
    expect(page.watchers()).toBe(0);
  });

  it('一开始就亮着、有焦点（移到新窗口、现建的小窗）：马上算', () => {
    const page = fakePresence(true, true);
    let n = 0;
    whenShown(page.presence, () => n++);
    expect(n).toBe(1);
    expect(page.watchers()).toBe(0);
  });

  it('取消后不再算', () => {
    const page = fakePresence(true, false);
    let n = 0;
    const off = whenShown(page.presence, () => n++);
    off();
    page.set(true, true);
    expect(n).toBe(0);
    expect(page.watchers()).toBe(0);
  });
});
