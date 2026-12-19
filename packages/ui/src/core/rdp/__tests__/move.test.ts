import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockRdp } from '../../../mock/mock-rdp';
import {
  RdpCertError,
  type RdpConnectOptions,
  type RdpFacts,
  type RdpHandlers,
  type RdpInputEvent,
  type RdpPlatform,
  type RdpPointer,
  type RdpSession,
  type SecretStore,
  type SshBackend,
} from '../../../types';
import { EMPTY_CONNECT_STATUS, type ConnectStatusData } from '../../connect-status';
import { hostsStore } from '../../hosts-store';
import { SessionManager, type OpenSessionOptions, type SessionInfo } from '../../session-manager';
import { decodePack, encodePack, MOVE_BLOCK_TEXT, type RdpPack } from '../../session-move';
import { Store } from '../../store';
import { parseRdpMoveState, type RdpMoveState, type RdpView } from '../controller';

// 远程桌面标签移到别的窗口（docs/specs/tab-windows.md）：两个 SessionManager 当两个窗口，共用一个假后端

// session-manager 引入 xterm；node 里没有 DOM，给一个够用的假的
beforeAll(() => {
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ className: '', isConnected: false, clientWidth: 0, clientHeight: 0, remove() {} }),
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-10T12:00:00'));
  hostsStore.set({ version: 1, folders: [], servers: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

function memorySecrets(): SecretStore {
  const data = new Map<string, string>();
  return {
    available: true,
    get: async (id) => data.get(id) ?? null,
    set: async (id, v) => void data.set(id, v),
    remove: async (id) => void data.delete(id),
  };
}

const flush = (ms: number) => vi.advanceTimersByTimeAsync(ms);
async function until(cond: () => boolean, max = 5000): Promise<void> {
  for (let waited = 0; !cond(); waited += 10) {
    if (waited >= max) throw new Error(`等了 ${max} 毫秒条件仍未成立`);
    await flush(10);
  }
}

/** 假服务器证书上的信息 */
const CERT = { fingerprint: 'SHA256:fake', subject: 'WIN', notAfter: '2027-06-09', tlsVersion: 'TLS 1.3', nla: true };
const SIZE = { width: 1280, height: 720 };

/**
 * 后端里的一条远程桌面连接，两个窗口共用。暂停（detach）之后画面丢掉、小消息排着，接上（adopt）时按序补发，
 * 同桌面端的出口（apps/desktop/src-tauri/src/outlet.rs）
 */
interface Link {
  ref: string;
  handlers: RdpHandlers | null;
  queue: ((h: RdpHandlers) => void)[];
  /** 界面对这条连接做的输入和暂停，按先后 */
  log: string[];
  resized: [number, number, number][];
  clipboard: string[];
  acked: number;
  closed: boolean;
  /** 设了就卡住 detach，等测试放行 */
  gate: Promise<void> | null;
  /** 设了 detach 就报这个错 */
  detachError: string | null;
}

function describeInput(e: RdpInputEvent): string {
  if (e.t === 'key') return `${e.code}${e.down ? '↓' : '↑'}`;
  return e.t;
}

function movable() {
  const links: Link[] = [];
  const connects: RdpConnectOptions[] = [];
  const adopts: { ref: string; facts: RdpFacts }[] = [];
  const state = {
    /** 连接时一直等着不回来 */
    hang: false,
    /** 证书没记录过：不带 trustOnce 就抛「未记录」 */
    cert: false,
    adoptError: null as string | null,
    /** adopt 兑现之前先补一块画面（桌面端 Channel 的消息可能比 invoke 的回复先到） */
    frameBeforeAdopt: false,
  };

  const sessionFor = (link: Link, facts: Omit<RdpFacts, 'width' | 'height'>, size: { width: number; height: number }): RdpSession => ({
    fingerprint: facts.fingerprint,
    subject: facts.subject,
    notAfter: facts.notAfter,
    tlsVersion: facts.tlsVersion,
    nla: facts.nla,
    width: size.width,
    height: size.height,
    ref: link.ref,
    input: (events) => void link.log.push(`input ${events.map(describeInput).join(',')}`),
    typeText() {},
    resize: (w, h, scale) => void link.resized.push([w, h, scale]),
    setClipboard: (text) => void link.clipboard.push(text),
    ack: (n) => void (link.acked += n),
    close: () => void (link.closed = true),
    async detach() {
      link.log.push('detach');
      await link.gate;
      if (link.detachError) throw new Error(link.detachError);
      link.handlers = null;
    },
  });

  const platform: RdpPlatform = {
    connect(opts, handlers) {
      connects.push(opts);
      if (state.hang) return new Promise((_, reject) => opts.signal?.addEventListener('abort', () => reject(new Error('连接已取消'))));
      if (state.cert && !opts.trustOnce) return Promise.reject(new RdpCertError({ check: 'unknown', ...CERT, recordedNotAfter: null }));
      const link: Link = {
        ref: `r${links.length + 1}`,
        handlers,
        queue: [],
        log: [],
        resized: [],
        clipboard: [],
        acked: 0,
        closed: false,
        gate: null,
        detachError: null,
      };
      links.push(link);
      return Promise.resolve(sessionFor(link, CERT, SIZE));
    },
    async adopt(ref, facts, handlers) {
      adopts.push({ ref, facts });
      if (state.adoptError) throw new Error(state.adoptError);
      const link = links.find((l) => l.ref === ref);
      if (!link || link.handlers || link.closed) throw new Error('会话不在移动中');
      link.handlers = handlers;
      for (const deliver of link.queue.splice(0)) deliver(handlers);
      if (state.frameBeforeAdopt) handlers.onFrame(0, 0, 1, 1, new Uint8ClampedArray(4).fill(5));
      return sessionFor(link, facts, facts);
    },
  };

  const backend = {
    secrets: memorySecrets(),
    rdp: platform,
    connect: () => Promise.reject(new Error('测试里不连 SSH')),
  } as unknown as SshBackend;

  const window = () =>
    new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false }, {
      connectStatus: new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS),
      mac: true,
    });
  const open = (m: SessionManager, o: Partial<OpenSessionOptions> & { password?: string } = {}) => {
    const { password = 'pw', ...rest } = o;
    return m.openSession({
      serverId: null,
      name: 'win',
      host: 'win-test',
      port: 3389,
      user: 'admin',
      auth: { type: 'password', password },
      proto: 'rdp',
      ...rest,
    });
  };
  /** 开一个远程桌面标签并连上 */
  const connected = async (m: SessionManager) => {
    const id = open(m);
    m.rdp(id)!.start(SIZE);
    await flush(10);
    expect(info(m, id).status).toBe('connected');
    return id;
  };
  const info = (m: SessionManager, id: string): SessionInfo => m.getSnapshot().tabs.find((t) => t.id === id)!.session!;
  /** 搬：源窗口导出，包经 JSON 转交（同桌面端经 Rust 的内存），目标窗口导入 */
  const move = async (from: SessionManager, id: string, to: SessionManager, before: string | null = null) => {
    const pack = await from.exportSession(id);
    const decoded = decodePack(encodePack(pack));
    expect(decoded).not.toBeNull();
    const nid = await to.importSession(decoded!, before);
    return { pack: pack as RdpPack, id: nid };
  };
  /** 服务器推一块画面：暂停中丢掉 */
  const frame = (link: Link, x: number, y: number, w: number, h: number, fill: number) =>
    link.handlers?.onFrame(x, y, w, h, new Uint8ClampedArray(w * h * 4).fill(fill));
  /** 服务器推一条小消息：连着窗口就送过去，暂停中就排着 */
  const send = (link: Link, deliver: (h: RdpHandlers) => void) => {
    if (link.handlers) deliver(link.handlers);
    else link.queue.push(deliver);
  };
  return { links, connects, adopts, state, window, open, connected, info, move, frame, send };
}

function recordingView() {
  const frames: { x: number; y: number; w: number; h: number; first: number }[] = [];
  const resized: [number, number][] = [];
  const pointers: RdpPointer[] = [];
  const view: RdpView = {
    frame: (x, y, w, h, rgba) => frames.push({ x, y, w, h, first: rgba[0] ?? -1 }),
    resized: (w, h) => resized.push([w, h]),
    pointer: (p) => pointers.push(p),
    writeClipboard: async () => {},
  };
  return { view, frames, resized, pointers };
}

const ev = (code: string, key: string, type: 'keydown' | 'keyup') => ({
  code,
  key,
  type,
  repeat: false,
  metaKey: false,
  ctrlKey: false,
  altKey: false,
  shiftKey: false,
});

describe('远程桌面移到别的窗口', () => {
  it('export_releases_keys_before_detach：先松开所有按键再暂停；暂停期间按的键、鼠标都不发', async () => {
    const t = movable();
    const a = t.window();
    const id = await t.connected(a);
    const link = t.links[0]!;
    const ctl = a.rdp(id)!;
    expect(ctl.key(ev('ShiftLeft', 'Shift', 'keydown'))).toBe(true);
    let release!: () => void;
    link.gate = new Promise((r) => (release = r));
    const exporting = a.exportSession(id);
    await flush(0);
    expect(link.log).toEqual(['input ShiftLeft↓', 'input releaseAll', 'detach']);
    expect(ctl.key(ev('KeyA', 'a', 'keydown'))).toBe(false);
    ctl.input([{ t: 'button', button: 0, down: true, x: 1, y: 1 }]);
    ctl.sendCtrlAltDel();
    release();
    await exporting;
    expect(link.log).toEqual(['input ShiftLeft↓', 'input releaseAll', 'detach']);
  });

  it('adopted_controller_does_not_connect：新窗口接上原来的连接，不重新连接；证书信息、分辨率、画面和回执照旧', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    const link = t.links[0]!;
    // 搬之前远程分辨率变过：按现在的带过去
    link.handlers!.onResized(1600, 900);
    const { pack, id: nid } = await t.move(a, id, b);
    expect(pack).toMatchObject({ kind: 'rdp', ref: 'r1' });
    expect(pack.options.auth).toEqual({ type: 'password', password: 'pw' });
    // 视图挂上（start）时才接
    expect(t.adopts).toEqual([]);
    expect(t.info(b, nid)).toMatchObject({ kind: 'rdp', status: 'connected', name: 'win', host: 'win-test', port: 3389, user: 'admin' });

    const ctl = b.rdp(nid)!;
    const v = recordingView();
    ctl.setView(v.view);
    ctl.start({ width: 1600, height: 900 });
    await flush(10);
    expect(t.connects).toHaveLength(1);
    expect(t.adopts).toEqual([{ ref: 'r1', facts: { ...CERT, width: 1600, height: 900 } }]);
    expect(t.info(b, nid).status).toBe('connected');
    expect(t.info(b, nid).rdp).toMatchObject({ width: 1600, height: 900, fingerprint: 'SHA256:fake', tlsVersion: 'TLS 1.3', nla: true });
    expect(v.resized).toEqual([[1600, 900]]);

    const before = link.acked;
    t.frame(link, 0, 0, 2, 1, 7);
    expect(v.frames.at(-1)).toEqual({ x: 0, y: 0, w: 2, h: 1, first: 7 });
    expect(link.acked).toBe(before + 8);
    expect(ctl.key(ev('KeyA', 'a', 'keydown'))).toBe(true);
    expect(link.log.at(-1)).toBe('input KeyA↓');
    await flush(1000);
    expect(link.resized).toEqual([]);
    expect(link.closed).toBe(false);
  });

  it('adopt_resizes_when_view_size_differs：分辨率跟随窗口大小时画面区域和原来的分辨率不同就照常改；相同、或不跟随时不改', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    a.rdp(id)!.setResolution('follow');
    expect(t.links[0]!.resized).toEqual([]);
    const link = t.links[0]!;
    const { id: nid } = await t.move(a, id, b);
    b.rdp(nid)!.start({ width: 1001, height: 700 });
    await flush(249);
    expect(link.resized).toEqual([]);
    await flush(1);
    expect(link.resized).toEqual([[1000, 700, 100]]);

    // 固定分辨率（临时连接的默认）：不改
    const id2 = await t.connected(a);
    const link2 = t.links[1]!;
    const { id: nid2 } = await t.move(a, id2, b);
    expect(t.info(b, nid2).rdp).toMatchObject({ display: 'fit', resolution: { size: 'fixed', width: 1920, height: 1080 } });
    b.rdp(nid2)!.start({ width: 1000, height: 700 });
    await flush(1000);
    expect(link2.resized).toEqual([]);
    // 改成跟随窗口大小时马上按画面区域改
    b.rdp(nid2)!.setResolution('follow');
    expect(link2.resized).toEqual([[1000, 700, 100]]);
  });

  it('以前的包：显示方式是「跟随窗口大小」、没有 resolution 时，换成分辨率跟随窗口大小、显示方式缩放以适应窗口，并写回连接设置', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    hostsStore.set({ version: 1, folders: [], servers: [] });
    const id = await t.connected(a);
    const link = t.links[0]!;
    const pack = (await a.exportSession(id)) as RdpPack;
    const { resolution: _drop, ...oldTab } = pack.rdp.tab;
    const old = { ...pack, rdp: { ...pack.rdp, tab: { ...oldTab, display: 'follow' } } };
    const decoded = decodePack(encodePack(old as unknown as RdpPack));
    expect(decoded).not.toBeNull();
    const nid = await b.importSession(decoded!, null);
    expect(t.info(b, nid).rdp).toMatchObject({ display: 'fit', resolution: { size: 'follow' } });
    expect(b.rdp(nid)!.rdpSettings.size).toBe('follow');
    b.rdp(nid)!.start({ width: 1001, height: 700 });
    await flush(300);
    expect(link.resized).toEqual([[1000, 700, 100]]);
  });

  it('adopt_does_not_push_existing_clipboard：接上那一刻本机剪贴板里的内容不推过去，之后新复制的才推', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const c = t.window();
    const id = await t.connected(a);
    const link = t.links[0]!;
    const ca = a.rdp(id)!;
    ca.localClipboard('连接时就有的');
    ca.localClipboard('在 A 里复制的');
    expect(link.clipboard).toEqual(['在 A 里复制的']);

    // 视图挂上时先读到一次（还没接上）：当作基准
    const { id: nb } = await t.move(a, id, b);
    const cb = b.rdp(nb)!;
    cb.setView(recordingView().view);
    cb.localClipboard('在 A 里复制的');
    cb.start(SIZE);
    await flush(10);
    cb.localClipboard('在 A 里复制的');
    expect(link.clipboard).toEqual(['在 A 里复制的']);
    cb.localClipboard('在 B 里复制的');
    expect(link.clipboard).toEqual(['在 A 里复制的', '在 B 里复制的']);

    // 接上之后才第一次读到：同样当作基准
    const { id: nc } = await t.move(b, nb, c);
    const cc = c.rdp(nc)!;
    cc.start(SIZE);
    await flush(10);
    cc.localClipboard('又复制了一段');
    expect(link.clipboard).toEqual(['在 A 里复制的', '在 B 里复制的']);
    cc.localClipboard('在 C 里复制的');
    expect(link.clipboard).toEqual(['在 A 里复制的', '在 B 里复制的', '在 C 里复制的']);
  });

  it('waiting_controller_blocks_move：正在连接、等自动重连时不能移，原因照文案表，标签和连接都不动', async () => {
    const t = movable();
    const a = t.window();
    // 视图还没挂上、正在连接
    t.state.hang = true;
    const pending = t.open(a);
    expect(a.rdp(pending)!.waiting).toBe(true);
    expect(a.moveBlock(pending)).toBe('connecting');
    a.rdp(pending)!.start(SIZE);
    await flush(10);
    expect(a.moveBlock(pending)).toBe('connecting');
    await expect(a.exportSession(pending)).rejects.toThrow(MOVE_BLOCK_TEXT.connecting);
    expect(a.rdp(pending)).not.toBeNull();

    // 网络断了，等自动重连
    t.state.hang = false;
    const id = await t.connected(a);
    const ctl = a.rdp(id)!;
    expect(ctl.waiting).toBe(false);
    expect(a.moveBlock(id)).toBeNull();
    t.links[0]!.handlers!.onExit({ kind: 'network', message: null });
    expect(t.info(a, id).rdp!.reconnect).not.toBeNull();
    expect(ctl.waiting).toBe(true);
    expect(a.moveBlock(id)).toBe('connecting');
    await expect(a.exportSession(id)).rejects.toThrow('连接建立后才能移动该会话');
    expect(a.rdp(id)).toBe(ctl);
    expect(t.links[0]!.log).toEqual([]);
    // 倒计时走完、连上了：能移
    await flush(1000);
    expect(t.info(a, id).status).toBe('connected');
    expect(ctl.waiting).toBe(false);
    expect(a.moveBlock(id)).toBeNull();
  });

  it('exit_after_adopt_follows_normal_reconnect_rules：接上后网络断了照常倒计时重连，用原来的密码和「仅本次接受」的证书，不再问；被挤下线不重连', async () => {
    const t = movable();
    t.state.cert = true;
    const a = t.window();
    a.setRdpCertPrompt(async () => 'once');
    a.setPasswordPrompt(async () => '输入的密码');
    const id = t.open(a, { password: '' });
    a.rdp(id)!.start(SIZE);
    await flush(10);
    expect(t.info(a, id).status).toBe('connected');
    expect(t.connects).toHaveLength(2);
    const trustOnce = t.connects[1]!.trustOnce;
    expect(trustOnce).toBeTruthy();

    const b = t.window();
    let asked = 0;
    b.setPasswordPrompt(async () => {
      asked++;
      return null;
    });
    b.setRdpCertPrompt(async () => {
      asked++;
      return 'cancel';
    });
    const { id: nid } = await t.move(a, id, b);
    b.rdp(nid)!.start(SIZE);
    await flush(10);
    expect(t.info(b, nid).status).toBe('connected');

    t.links[0]!.handlers!.onExit({ kind: 'network', message: null });
    expect(t.info(b, nid)).toMatchObject({ status: 'connecting', error: '网络中断' });
    expect(t.info(b, nid).rdp!.reconnect).toEqual({ attempt: 1, at: Date.now() + 1000 });
    await flush(1000);
    expect(t.connects).toHaveLength(3);
    expect(t.connects[2]).toMatchObject({ password: '输入的密码', trustOnce });
    expect(asked).toBe(0);
    expect(t.info(b, nid)).toMatchObject({ status: 'connected', error: null });

    t.links[1]!.handlers!.onExit({ kind: 'server', message: '已在别处登录' });
    expect(t.info(b, nid)).toMatchObject({ status: 'closed', error: '已在别处登录' });
    expect(t.info(b, nid).rdp!.reconnect).toBeNull();
    await flush(10_000);
    expect(t.connects).toHaveLength(3);
  });

  it('搬出：标签从本窗口拿掉，连接不关；拿空了补一个新标签页。搬进：插在给的标签前面并选中', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    const ctl = a.rdp(id)!;
    const t1 = b.openNewTab();
    const t2 = b.openNewTab();
    const { id: nid } = await t.move(a, id, b, t2);
    expect(a.rdp(id)).toBeNull();
    expect(a.getSnapshot().tabs).toHaveLength(1);
    expect(a.getSnapshot().tabs[0]!.session).toBeNull();
    expect(a.connectedCount()).toBe(0);
    expect(t.links[0]!.closed).toBe(false);
    expect(b.getSnapshot().tabs.map((x) => x.id)).toEqual([t1, nid, t2]);
    expect(b.getSnapshot().activeId).toBe(nid);
    expect(b.connectedCount()).toBe(1);
    // 交出去的控制器不再管这条连接：关掉、断开都不碰它
    ctl.dispose();
    ctl.disconnect();
    expect(t.links[0]!.closed).toBe(false);
    // 新窗口接上以后，关标签才关连接
    b.rdp(nid)!.start(SIZE);
    await flush(10);
    expect(t.links[0]!.closed).toBe(false);
    b.closeTab(nid);
    expect(t.links[0]!.closed).toBe(true);
  });

  it('没连着的远程桌面：包里 ref 为 null，新窗口只恢复界面，不接也不连；手动重连照常', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    a.disconnect(id);
    expect(t.info(a, id).status).toBe('closed');
    const { pack, id: nid } = await t.move(a, id, b);
    expect(pack.ref).toBeNull();
    expect((pack.rdp as RdpMoveState).facts).toBeNull();
    expect(t.links[0]!.log).toEqual([]);
    b.rdp(nid)!.start(SIZE);
    await flush(1000);
    expect(t.adopts).toEqual([]);
    expect(t.connects).toHaveLength(1);
    expect(t.info(b, nid)).toMatchObject({ status: 'closed', error: null });
    b.reconnect(nid);
    await flush(10);
    expect(t.connects).toHaveLength(2);
    expect(t.connects[1]!.password).toBe('pw');
    expect(t.info(b, nid).status).toBe('connected');
  });

  it('暂停没成功：标签、连接、控制器都照旧，按键照常发', async () => {
    const t = movable();
    const a = t.window();
    const id = await t.connected(a);
    const link = t.links[0]!;
    const ctl = a.rdp(id)!;
    link.detachError = '会话已移到其他窗口';
    await expect(a.exportSession(id)).rejects.toThrow('会话已移到其他窗口');
    expect(a.rdp(id)).toBe(ctl);
    expect(t.info(a, id).status).toBe('connected');
    expect(a.moveBlock(id)).toBeNull();
    expect(ctl.key(ev('KeyA', 'a', 'keydown'))).toBe(true);
    expect(link.log.at(-1)).toBe('input KeyA↓');
  });

  it('平台不支持暂停：直接报错，什么都不动', async () => {
    const t = movable();
    const a = t.window();
    const id = await t.connected(a);
    const ctl = a.rdp(id)! as unknown as { session: RdpSession };
    ctl.session = { ...ctl.session, detach: undefined };
    await expect(a.exportSession(id)).rejects.toThrow('当前平台不支持移动会话');
    expect(t.links[0]!.log).toEqual([]);
    expect(t.info(a, id).status).toBe('connected');
  });

  it('暂停期间网络断了、开始等自动重连：不搬，留在原处接着倒计时；服务器断开的照样搬走，包里 ref 为 null', async () => {
    const t = movable();
    const a = t.window();
    const id = await t.connected(a);
    const link = t.links[0]!;
    let release!: () => void;
    link.gate = new Promise((r) => (release = r));
    const exporting = a.exportSession(id);
    await flush(0);
    link.handlers!.onExit({ kind: 'network', message: null });
    release();
    await expect(exporting).rejects.toThrow(MOVE_BLOCK_TEXT.connecting);
    expect(a.rdp(id)).not.toBeNull();
    await flush(1000);
    expect(t.connects).toHaveLength(2);
    expect(t.info(a, id).status).toBe('connected');

    const link2 = t.links[1]!;
    link2.gate = new Promise((r) => (release = r));
    const second = a.exportSession(id);
    await flush(0);
    link2.handlers!.onExit({ kind: 'server', message: '远程计算机已断开连接' });
    release();
    const pack = await second;
    expect(pack.ref).toBeNull();
    expect(pack.info).toMatchObject({ status: 'closed', error: '远程计算机已断开连接' });
    expect(a.rdp(id)).toBeNull();
  });

  it('接不上（adopt 报错）：标签留着，显示连接已断开和原因；可以手动重连', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    const { id: nid } = await t.move(a, id, b);
    t.state.adoptError = '会话不在移动中';
    b.rdp(nid)!.start(SIZE);
    await flush(10);
    expect(t.info(b, nid)).toMatchObject({ status: 'closed', error: '会话不在移动中' });
    expect(b.moveBlock(nid)).toBeNull();
    b.reconnect(nid);
    await flush(10);
    expect(t.connects).toHaveLength(2);
    expect(t.info(b, nid)).toMatchObject({ status: 'connected', error: null });
  });

  it('接上之前就补来的画面：画进整幅画面并回执，接上后视图拿到整幅', async () => {
    const t = movable();
    t.state.frameBeforeAdopt = true;
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    const link = t.links[0]!;
    const acked = link.acked;
    const { id: nid } = await t.move(a, id, b);
    const v = recordingView();
    b.rdp(nid)!.setView(v.view);
    b.rdp(nid)!.start(SIZE);
    await flush(10);
    expect(link.acked).toBe(acked + 4);
    expect(v.resized).toEqual([[1280, 720]]);
    expect(v.frames).toEqual([{ x: 0, y: 0, w: 1280, h: 720, first: 5 }]);
  });

  it('暂停期间的小消息接上时补上，画面丢掉', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    const link = t.links[0]!;
    const { id: nid } = await t.move(a, id, b);
    t.frame(link, 0, 0, 1, 1, 9);
    t.send(link, (h) => h.onPointer({ kind: 'hidden' }));
    t.send(link, (h) => h.onResized(1024, 768));
    const v = recordingView();
    b.rdp(nid)!.setView(v.view);
    b.rdp(nid)!.start({ width: 1024, height: 768 });
    await flush(10);
    expect(v.pointers.at(-1)).toEqual({ kind: 'hidden' });
    expect(t.info(b, nid).rdp).toMatchObject({ width: 1024, height: 768 });
    expect(v.resized.at(-1)).toEqual([1024, 768]);
    expect(v.frames.every((f) => f.first !== 9)).toBe(true);
  });

  it('指针图形、工具栏状态、显示方式跟过去；包经 JSON 往返不变', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    const ctl = a.rdp(id)!;
    t.links[0]!.handlers!.onPointer({ kind: 'bitmap', w: 1, h: 1, hotX: 0, hotY: 0, rgba: Uint8ClampedArray.of(1, 2, 3, 4) });
    ctl.toolbar = { pinned: true };
    ctl.setDisplay('original');
    const { pack, id: nid } = await t.move(a, id, b);
    expect(parseRdpMoveState(JSON.parse(JSON.stringify(pack.rdp)))).toEqual(pack.rdp);
    const nctl = b.rdp(nid)!;
    expect(nctl.toolbar).toEqual({ pinned: true });
    expect(t.info(b, nid).rdp!.display).toBe('original');
    const v = recordingView();
    nctl.setView(v.view);
    const p = v.pointers[0]!;
    expect(p.kind).toBe('bitmap');
    if (p.kind === 'bitmap') {
      expect(p.rgba).toBeInstanceOf(Uint8ClampedArray);
      expect([...p.rgba]).toEqual([1, 2, 3, 4]);
    }
  });

  it('parseRdpMoveState：结构不对返回 null', async () => {
    const t = movable();
    const a = t.window();
    const id = await t.connected(a);
    const good = JSON.parse(JSON.stringify(((await a.exportSession(id)) as RdpPack).rdp)) as Record<string, unknown>;
    expect(parseRdpMoveState(good)).not.toBeNull();
    const bad: unknown[] = [
      null,
      [],
      { ...good, facts: { ...(good.facts as object), width: 'x' } },
      { ...good, tab: { ...(good.tab as object), display: 'stretch' } },
      { ...good, tab: { ...(good.tab as object), resolution: { size: 'huge', width: 1920, height: 1080 } } },
      { ...good, tab: { ...(good.tab as object), resolution: { size: 'fixed', width: 0, height: 1080 } } },
      { ...good, pointer: { kind: 'bitmap', w: 1, h: 1, hotX: 0, hotY: 0, rgba: 'x' } },
      { ...good, pointer: { kind: 'arrow' } },
      { ...good, trustOnce: 1 },
      { ...good, scale: Number.NaN },
    ];
    for (const x of bad) expect(parseRdpMoveState(x)).toBeNull();
    // 指针图形的数据和宽高对不上：按默认指针
    const odd = parseRdpMoveState({ ...good, pointer: { kind: 'bitmap', w: 2, h: 2, hotX: 0, hotY: 0, rgba: [1, 2, 3, 4] } });
    expect(odd).not.toBeNull();
  });

  it('搬进来以后视图还没挂上就再搬：原样交出去，不再暂停；之后照常接上', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const c = t.window();
    const id = await t.connected(a);
    const { pack, id: nb } = await t.move(a, id, b);
    const { pack: again, id: nc } = await t.move(b, nb, c);
    expect(again.ref).toBe('r1');
    expect(again.rdp).toEqual(pack.rdp);
    expect(t.links[0]!.log.filter((x) => x === 'detach')).toHaveLength(1);
    c.rdp(nc)!.start(SIZE);
    await flush(10);
    expect(t.adopts.map((x) => x.ref)).toEqual(['r1']);
    expect(t.info(c, nc).status).toBe('connected');
  });

  it('搬进来还没接上就关标签：接上后马上关掉连接', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    const { id: nid } = await t.move(a, id, b);
    b.rdp(nid)!.start(SIZE);
    b.closeTab(nid);
    await flush(10);
    expect(t.links[0]!.closed).toBe(true);
  });

  it('包坏了：不建标签，报错', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = await t.connected(a);
    const pack = (await a.exportSession(id)) as RdpPack;
    const tabs = b.getSnapshot().tabs.length;
    await expect(b.importSession({ ...pack, rdp: { nonsense: true } } as unknown as RdpPack)).rejects.toThrow('会话数据已损坏');
    await expect(b.importSession({ ...pack, rdp: { ...(pack.rdp as RdpMoveState), facts: null } } as RdpPack)).rejects.toThrow('会话数据已损坏');
    expect(b.getSnapshot().tabs.length).toBe(tabs);
  });

  it('假后端（?mock）：搬到另一个窗口后接着出画面、收输入；已经接上的不能再接一次', async () => {
    const backend = { secrets: memorySecrets(), rdp: createMockRdp(), connect: () => Promise.reject(new Error('不连 SSH')) } as unknown as SshBackend;
    const win = () =>
      new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false }, {
        connectStatus: new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS),
        mac: true,
      });
    const a = win();
    const b = win();
    a.setRdpCertPrompt(async () => 'once');
    const id = a.openSession({ serverId: null, name: 'w', host: 'win-test', port: 3389, user: 'admin', auth: { type: 'password', password: 'pw' }, proto: 'rdp' });
    a.rdp(id)!.start({ width: 1600, height: 900 });
    const status = (m: SessionManager, sid: string) => m.getSnapshot().tabs.find((x) => x.id === sid)?.session?.status;
    await until(() => status(a, id) === 'connected');
    const pack = (await a.exportSession(id)) as RdpPack;
    expect(pack.ref).toMatch(/^mock-rdp-/);
    const nid = await b.importSession(decodePack(encodePack(pack))!);
    const v = recordingView();
    const ctl = b.rdp(nid)!;
    ctl.setView(v.view);
    ctl.start({ width: 1600, height: 900 });
    await until(() => v.frames.length > 0);
    expect(status(b, nid)).toBe('connected');
    expect(v.frames[0]).toMatchObject({ x: 0, y: 0, w: 1600, h: 900 });
    // 单击处画一个小方块
    ctl.input([{ t: 'button', button: 0, down: true, x: 50, y: 50 }]);
    const n = v.frames.length;
    await until(() => v.frames.length > n);
    // 已经接上的不能再接一次
    const again = expect((backend.rdp as RdpPlatform).adopt!(pack.ref!, (pack.rdp as RdpMoveState).facts!, {} as RdpHandlers)).rejects.toThrow(
      '会话不在移动中',
    );
    await flush(50);
    await again;
  });
});
