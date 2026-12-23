import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockRdp } from '../../../mock/mock-rdp';
import { createMockStream, mockEnrolledCredential, mockLegacyCredential } from '../../../mock/mock-stream';
import {
  StreamError,
  type LocalClip,
  type RdpHandlers,
  type SecretStore,
  type SshBackend,
  type StreamConnectOptions,
  type StreamHandlers,
  type StreamInputEvent,
  type StreamPlatform,
  type StreamSession,
  type StreamSettings,
  type StreamViewRect,
} from '../../../types';
import { secretKeys } from '../../connect';
import { EMPTY_CONNECT_STATUS, type ConnectStatusData } from '../../connect-status';
import { DEFAULT_ADVANCED, DEFAULT_RDP, DEFAULT_STREAM, hostsStore, type ServerRecord, type StreamOptions } from '../../hosts-store';
import { MOVE_BLOCK_TEXT } from '../../session-move';
import { SessionManager, type SessionInfo } from '../../session-manager';
import { Store } from '../../store';
import { busyText, failureOf, STREAM_RECOVER_MS, STREAM_TEXT } from '../controller';

beforeAll(() => {
  (globalThis as { document?: unknown }).document = undefined;
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-18T12:00:00'));
  hostsStore.set({ version: 1, folders: [], servers: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

function memorySecrets(): SecretStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    map,
    available: true,
    get: async (id) => map.get(id) ?? null,
    set: async (id, v) => void map.set(id, v),
    remove: async (id) => void map.delete(id),
  };
}

function rdpServer(id: string, host: string, stream: Partial<StreamOptions> = {}): ServerRecord {
  return {
    id,
    parentId: null,
    name: id,
    host,
    port: 3389,
    user: 'admin',
    note: '',
    proto: 'rdp',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: { ...DEFAULT_ADVANCED },
    forwards: [],
    rdp: { ...DEFAULT_RDP, stream: { ...DEFAULT_STREAM, ...stream } },
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    lastConnectedAt: null,
  };
}

interface Spy {
  connects: StreamConnectOptions[];
  handlers: StreamHandlers[];
  views: StreamViewRect[];
  inputs: StreamInputEvent[][];
  closed: number;
  /** 本机推给远程的剪贴板文字 */
  clips: string[];
  /** 本机发给远程的图片凭据 */
  images: number[];
  /** 公告给远程的文件凭据，撤销记成 'clear' */
  files: (number | 'clear')[];
  /** 远程复制的图片收不收；关掉共享记成 'stop' */
  receiving: (boolean | 'stop')[];
  /** 连着改的画质 */
  applied: StreamSettings[];
  /** 设成 true 时连着改画质失败 */
  failApply: boolean;
}

/** 包一层：记下每次 connect 的参数和对会话的调用 */
function spyStream(inner: StreamPlatform): { platform: StreamPlatform; spy: Spy } {
  const spy: Spy = { connects: [], handlers: [], views: [], inputs: [], closed: 0, clips: [], images: [], files: [], receiving: [], applied: [], failApply: false };
  const platform: StreamPlatform = {
    ...inner,
    describeCredential: (c) => inner.describeCredential(c),
    async connect(opts, handlers) {
      spy.connects.push(opts);
      spy.handlers.push(handlers);
      const s = await inner.connect(opts, handlers);
      const setClipboard = s.setClipboard?.bind(s);
      const sendClipboardImage = s.sendClipboardImage?.bind(s);
      const sendClipboardFiles = s.sendClipboardFiles?.bind(s);
      const clearClipboardFiles = s.clearClipboardFiles?.bind(s);
      const receiveClipboardImages = s.receiveClipboardImages?.bind(s);
      const stopClipboard = s.stopClipboard?.bind(s);
      const wrapped: StreamSession = {
        width: s.width,
        height: s.height,
        bitrateKbps: s.bitrateKbps,
        applySettings: (a: StreamSettings) => {
          spy.applied.push(a);
          return spy.failApply ? Promise.reject(new Error('失败')) : s.applySettings(a);
        },
        ...(setClipboard
          ? {
              setClipboard: (t: string) => {
                spy.clips.push(t);
                setClipboard(t);
              },
            }
          : {}),
        ...(sendClipboardImage
          ? {
              sendClipboardImage: (token: number) => {
                spy.images.push(token);
                return sendClipboardImage(token);
              },
            }
          : {}),
        ...(sendClipboardFiles && clearClipboardFiles
          ? {
              sendClipboardFiles: (token: number) => {
                spy.files.push(token);
                return sendClipboardFiles(token);
              },
              clearClipboardFiles: () => {
                spy.files.push('clear');
                clearClipboardFiles();
              },
            }
          : {}),
        ...(receiveClipboardImages && stopClipboard
          ? {
              receiveClipboardImages: (on: boolean) => {
                spy.receiving.push(on);
                receiveClipboardImages(on);
              },
              stopClipboard: () => {
                spy.receiving.push('stop');
                stopClipboard();
              },
            }
          : {}),
        input: (e) => {
          spy.inputs.push(e);
          s.input(e);
        },
        typeText: (t) => s.typeText(t),
        setView: (r) => {
          spy.views.push(r);
          s.setView(r);
        },
        stats: () => s.stats(),
        close: () => {
          spy.closed++;
          s.close();
        },
      };
      return wrapped;
    },
  };
  return { platform, spy };
}

function setup(o: { stream?: StreamPlatform; windows?: boolean } = {}) {
  const secrets = memorySecrets();
  const rdp = createMockRdp();
  let rdpConnects = 0;
  /** 每次连远程桌面时给后端的回调，用来假装对方断开 */
  const rdpHandlers: RdpHandlers[] = [];
  const { platform, spy } = spyStream(o.stream ?? createMockStream({ stepMs: 0, connectMs: 0, display: { refreshRate: 120, width: 3024, height: 1964 } }));
  const backend = {
    secrets,
    rdp: {
      connect: (opts: Parameters<typeof rdp.connect>[0], h: Parameters<typeof rdp.connect>[1]) => {
        rdpConnects++;
        rdpHandlers.push(h);
        return rdp.connect(opts, h);
      },
    },
    stream: platform,
    connect: () => Promise.reject(new Error('测试里不连 SSH')),
  } as unknown as SshBackend;
  const manager = new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false }, {
    connectStatus: new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS),
    mac: true,
    stream: o.windows !== true,
  });
  manager.setRdpCertPrompt(async () => 'once');
  const open = (server: ServerRecord | null, host = 'win-test') =>
    manager.openSession({
      serverId: server?.id ?? null,
      name: server?.name ?? 'quick',
      host: server?.host ?? host,
      port: 3389,
      user: 'admin',
      auth: { type: 'password', password: 'pw' },
      proto: 'rdp',
    });
  const info = (id: string): SessionInfo => manager.getSnapshot().tabs.find((t) => t.id === id)!.session!;
  const enrolled = (id: string) => secrets.map.set(secretKeys.stream(id), mockEnrolledCredential('admin'));
  return { manager, secrets, spy, open, info, enrolled, rdpHandlers, rdpConnects: () => rdpConnects };
}

const flush = (ms: number) => vi.advanceTimersByTimeAsync(ms);
async function until(cond: () => boolean, max = 5000): Promise<void> {
  for (let waited = 0; !cond(); waited += 10) {
    if (waited >= max) throw new Error(`等了 ${max} 毫秒条件仍未成立`);
    await flush(10);
  }
}
/** 读到的本机剪贴板：每次都是新复制的（凭据不同） */
let clipSeq = 1000;
const textClip = (text: string, token = ++clipSeq): LocalClip => ({ kind: 'text', token, text });
const noneClip = (): LocalClip => ({ kind: 'none', token: ++clipSeq });
const filesClip = (token: number): LocalClip => ({ kind: 'files', files: { token, count: 1, fromRemote: false } });
const VIEW = { x: 0, y: 30, width: 1280, height: 720, visible: true };

describe('高性能模式：有没有', () => {
  it('平台有、是保存过的连接才有控制器；临时连接、小窗里没有', () => {
    const s = setup();
    hostsStore.set({ version: 1, folders: [], servers: [rdpServer('srv_a', 'hp-ready.lan')] });
    expect(s.manager.stream(s.open(hostsStore.get().servers[0]!))).not.toBeNull();
    expect(s.manager.stream(s.open(null))).toBeNull();
    expect(s.manager.streamSupported).toBe(true);
    const w = setup({ windows: true });
    expect(w.manager.stream(w.open(hostsStore.get().servers[0]!))).toBeNull();
    expect(w.manager.streamSupported).toBe(false);
  });
});

describe('默认启用：打开连接直接进入', () => {
  it('有凭据：不连远程桌面，直接连；分辨率默认固定 1920 × 1080，帧率按本机显示器，码率默认交 null（自动）', async () => {
    const s = setup();
    const srv = rdpServer('srv_a', 'hp-ready.lan', { auto: true, lockOnDisconnect: true });
    hostsStore.set({ version: 1, folders: [], servers: [srv] });
    s.enrolled(srv.id);
    const id = s.open(srv);
    const ctl = s.manager.stream(id)!;
    expect(ctl.state.get()).toMatchObject({ mode: 'performance', phase: 'connecting' });
    // 视图挂上（同 RdpView 第一次量到大小）也不会连远程桌面
    s.manager.rdp(id)!.start({ width: 1280, height: 720 });
    await until(() => s.info(id).status === 'connected');
    expect(s.rdpConnects()).toBe(0);
    expect(ctl.state.get()).toMatchObject({ mode: 'performance', phase: 'live', width: 1920, height: 1080, fps: 120, bitrateKbps: 30000 });
    expect(s.spy.connects[0]).toMatchObject({
      host: 'hp-ready.lan',
      width: 1920,
      height: 1080,
      fps: 120,
      bitrateKbps: null,
      audio: true,
      lockOnDisconnect: true,
      clipboard: true,
      credential: mockEnrolledCredential('admin'),
    });
    // 固定分辨率时不知道远程显示器多大
    expect(ctl.state.get().remoteDisplay).toBeNull();
  });

  it('没有凭据：按标准模式打开，连远程桌面，不提示', async () => {
    const s = setup();
    const srv = rdpServer('srv_a', 'hp-ready.lan', { auto: true });
    hostsStore.set({ version: 1, folders: [], servers: [srv] });
    const id = s.open(srv);
    s.manager.rdp(id)!.start({ width: 1280, height: 720 });
    await until(() => s.info(id).status === 'connected');
    expect(s.manager.stream(id)!.state.get()).toMatchObject({ mode: 'standard', notice: null });
    expect(s.manager.rdp(id)!.connected).toBe(true);
    expect(s.manager.stream(id)!.enroll.state.get().kind).toBe('idle');
  });

  it('保险箱里是旧做法留下的凭据：当作没有凭据，按标准模式打开', async () => {
    const s = setup();
    const srv = rdpServer('srv_a', 'hp-ready.lan', { auto: true });
    hostsStore.set({ version: 1, folders: [], servers: [srv] });
    s.secrets.map.set(secretKeys.stream(srv.id), mockLegacyCredential());
    const id = s.open(srv);
    s.manager.rdp(id)!.start({ width: 1280, height: 720 });
    await until(() => s.info(id).status === 'connected');
    expect(s.manager.stream(id)!.state.get().mode).toBe('standard');
    expect(s.spy.connects).toHaveLength(0);
  });

  it('进不去：停在失败，卡片写在画面中间（不弹说明框），给「重试」「使用标准模式」，不自动换', async () => {
    const s = setup();
    const srv = rdpServer('srv_a', 'hp-down.lan', { auto: true });
    hostsStore.set({ version: 1, folders: [], servers: [srv] });
    s.enrolled(srv.id);
    const id = s.open(srv);
    const ctl = s.manager.stream(id)!;
    await until(() => ctl.state.get().phase === 'failed');
    expect(ctl.state.get()).toMatchObject({
      mode: 'performance',
      notice: null,
      failure: {
        reason: 'unreachable',
        title: '无法连接到「srv_a」',
        message: '未收到高性能组件的响应。该计算机可能已关机或未联网，也可能高性能组件未运行。',
      },
    });
    expect(s.info(id)).toMatchObject({ status: 'error' });
    expect(s.rdpConnects()).toBe(0);
    ctl.retry();
    expect(ctl.state.get().phase).toBe('connecting');
    await until(() => ctl.state.get().phase === 'failed');
    expect(s.spy.connects).toHaveLength(2);
    // 使用标准模式：连远程桌面
    s.manager.rdp(id)!.start({ width: 1280, height: 720 });
    ctl.useStandard();
    await until(() => s.info(id).status === 'connected');
    expect(ctl.state.get().mode).toBe('standard');
    expect(s.manager.rdp(id)!.connected).toBe(true);
  });

  it('默认启用、别的标签占着：按标准模式打开，并说明是哪个标签占着（C6）', async () => {
    const s = setup();
    const a = rdpServer('srv_a', 'hp-ready.lan', { auto: true });
    const b = rdpServer('srv_b', 'hp-ready-b.lan', { auto: true });
    hostsStore.set({ version: 1, folders: [], servers: [a, b] });
    s.enrolled(a.id);
    s.enrolled(b.id);
    const first = s.open(a);
    await until(() => s.manager.stream(first)!.state.get().phase === 'live');
    const second = s.open(b);
    const ctl = s.manager.stream(second)!;
    await until(() => ctl.state.get().notice !== null);
    expect(ctl.state.get().mode).toBe('standard');
    expect(ctl.state.get().notice).toEqual({ title: STREAM_TEXT.busyTitle, message: busyText('srv_a') });
    ctl.dismissNotice();
    expect(ctl.state.get().notice).toBeNull();
  });
});

describe('工具栏上切换', () => {
  async function standardTab(host: string, credential: 'enrolled' | 'legacy' | null = 'enrolled') {
    const s = setup();
    const srv = rdpServer('srv_a', host);
    hostsStore.set({ version: 1, folders: [], servers: [srv] });
    if (credential === 'enrolled') s.enrolled(srv.id);
    if (credential === 'legacy') s.secrets.map.set(secretKeys.stream(srv.id), mockLegacyCredential());
    const id = s.open(srv);
    s.manager.rdp(id)!.start({ width: 1280, height: 720 });
    await until(() => s.info(id).status === 'connected');
    return { ...s, id, srv, ctl: s.manager.stream(id)! };
  }

  it('有凭据：断开远程桌面直接连；切回标准时关掉会话、重新连远程桌面。都只影响这一次', async () => {
    const t = await standardTab('hp-ready.lan');
    const rdpCtl = t.manager.rdp(t.id)!;
    void t.ctl.switchTo('performance');
    await until(() => t.ctl.state.get().phase === 'live');
    expect(rdpCtl.connected).toBe(false);
    expect(rdpCtl.standingBy).toBe(true);
    expect(t.info(t.id).status).toBe('connected');
    // 不探测、不验证
    expect(t.ctl.enroll.snapshot().history).toEqual([]);
    // 高性能模式下不能移到别的窗口
    expect(t.manager.moveBlock(t.id)).toBe('stream');
    expect(MOVE_BLOCK_TEXT.stream).toContain('高性能模式');
    // 断开、重新连接走高性能
    t.manager.disconnect(t.id);
    expect(t.ctl.state.get().phase).toBe('ended');
    expect(t.info(t.id).status).toBe('closed');
    t.manager.reconnect(t.id);
    await until(() => t.ctl.state.get().phase === 'live', 8000);
    expect(t.spy.connects).toHaveLength(2);
    void t.ctl.switchTo('standard');
    expect(t.spy.closed).toBeGreaterThan(0);
    await until(() => t.info(t.id).status === 'connected' && rdpCtl.connected);
    expect(t.ctl.state.get().mode).toBe('standard');
    expect(hostsStore.get().servers[0]!.rdp!.stream.auto).toBe(false);
  });

  it('没有凭据：探测、验证；没装高性能组件时出安装框（设计稿 8.2），留在标准模式', async () => {
    const t = await standardTab('win-new.lan', null);
    void t.ctl.switchTo('performance');
    await until(() => t.ctl.enroll.state.get().kind === 'install');
    expect(t.ctl.state.get().mode).toBe('standard');
    expect(t.manager.rdp(t.id)!.connected).toBe(true);
  });

  it('保险箱里是旧做法留下的凭据：重新验证，新凭据覆盖它，接着连上', async () => {
    const t = await standardTab('hp-legacy.lan', 'legacy');
    t.secrets.map.set(secretKeys.password(t.srv.id), 'pw');
    void t.ctl.switchTo('performance');
    await until(() => t.ctl.state.get().phase === 'live' && t.ctl.active);
    const saved = t.secrets.map.get(secretKeys.stream(t.srv.id))!;
    expect(saved).not.toBe(mockLegacyCredential());
    expect(JSON.parse(saved)).toMatchObject({ mock: 2, engine: 'airhand' });
    expect(t.spy.connects[0]!.credential).toBe(saved);
  });

  it('同一时间只能一路：第二个标签提示，不断开它的远程桌面', async () => {
    const s = setup();
    const a = rdpServer('srv_a', 'hp-ready.lan', { auto: true });
    const b = rdpServer('srv_b', 'hp-ready-b.lan');
    hostsStore.set({ version: 1, folders: [], servers: [a, b] });
    s.enrolled(a.id);
    s.enrolled(b.id);
    const first = s.open(a);
    await until(() => s.manager.stream(first)!.state.get().phase === 'live');
    const second = s.open(b);
    s.manager.rdp(second)!.start({ width: 1280, height: 720 });
    await until(() => s.info(second).status === 'connected');
    void s.manager.stream(second)!.switchTo('performance');
    await until(() => s.manager.stream(second)!.state.get().notice !== null);
    expect(s.manager.stream(second)!.state.get().notice).toEqual({
      title: '无法开启高性能模式',
      message: '「srv_a」正在使用高性能模式，同一时间仅支持一路。请先断开该会话。',
    });
    expect(s.manager.stream(second)!.state.get().mode).toBe('standard');
    expect(s.manager.rdp(second)!.connected).toBe(true);
  });
});

describe('从连着的远程桌面切过去：交接会话', () => {
  interface HandOverCall {
    host: string;
    ref: string;
    credential: string;
    signal: AbortSignal;
    done(ok: boolean): void;
    fail(e: Error): void;
  }

  /** 标准模式连着的标签；交接由测试决定什么时候、怎么结束 */
  async function tab(o: { credential?: boolean; host?: string } = {}) {
    const calls: HandOverCall[] = [];
    const inner = createMockStream({ stepMs: 0, connectMs: 0 });
    const s = setup({
      stream: {
        ...inner,
        handOver: (host, via, credential, signal) =>
          new Promise((done, fail) => calls.push({ host, ref: via.ref, credential, signal: signal!, done, fail })),
      },
    });
    const srv = rdpServer('srv_a', o.host ?? 'hp-ready.lan');
    hostsStore.set({ version: 1, folders: [], servers: [srv] });
    if (o.credential !== false) s.enrolled(srv.id);
    s.secrets.map.set(secretKeys.password(srv.id), 'pw');
    const id = s.open(srv);
    s.manager.rdp(id)!.start({ width: 1280, height: 720 });
    await until(() => s.info(id).status === 'connected');
    const seen: { status: string; error: string | null }[] = [];
    s.manager.subscribe(() => {
      const t = s.manager.getSnapshot().tabs.find((x) => x.id === id)?.session;
      if (t) seen.push({ status: t.status, error: t.error });
    });
    // 第一次连要问证书，算两次
    return { ...s, before: s.rdpConnects(), id, srv, calls, seen, ctl: s.manager.stream(id)!, rdpCtl: s.manager.rdp(id)! };
  }

  const taken = { kind: 'server', message: '该会话已在其他连接中登录' } as const;

  it('接成了：交接期间远程桌面留着、界面是「正在连接」；对方断开远程桌面不当成出错，之后直接连高性能', async () => {
    const t = await tab();
    const ref = t.rdpCtl.sessionRef;
    void t.ctl.switchTo('performance');
    await until(() => t.calls.length === 1);
    expect(t.calls[0]).toMatchObject({ host: 'hp-ready.lan', ref, credential: mockEnrolledCredential('admin') });
    expect(t.ctl.state.get()).toMatchObject({ mode: 'performance', phase: 'connecting', waiting: null, notice: null, failure: null });
    expect(t.ctl.holding).toBe(true);
    expect(t.rdpCtl.connected).toBe(true);
    expect(t.spy.connects).toHaveLength(0);
    // 远程桌面先断，「完成」后到
    t.rdpHandlers.at(-1)!.onExit(taken);
    await flush(20_000);
    expect(t.info(t.id)).toMatchObject({ status: 'connecting', error: null });
    expect(t.rdpConnects()).toBe(t.before);
    t.calls[0]!.done(true);
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.rdpCtl.standingBy).toBe(true);
    expect(t.calls).toHaveLength(1);
    expect(t.spy.connects).toHaveLength(1);
    expect(t.rdpConnects()).toBe(t.before);
    expect(t.seen.every((x) => x.error === null && (x.status === 'connecting' || x.status === 'connected'))).toBe(true);
    expect(t.ctl.state.get().notice).toBeNull();
  });

  it('没接成（对方拒绝、后端报错）：断开远程桌面、照旧连高性能，不提示，只试一次', async () => {
    for (const end of [(c: HandOverCall) => c.done(false), (c: HandOverCall) => c.fail(new Error('会话已移到其他窗口'))]) {
      const t = await tab();
      void t.ctl.switchTo('performance');
      await until(() => t.calls.length === 1);
      expect(t.rdpCtl.connected).toBe(true);
      end(t.calls[0]!);
      await until(() => t.ctl.state.get().phase === 'live');
      expect(t.rdpCtl.connected).toBe(false);
      expect(t.rdpCtl.standingBy).toBe(true);
      expect(t.ctl.state.get()).toMatchObject({ notice: null, failure: null });
      expect(t.calls).toHaveLength(1);
      expect(t.seen.every((x) => x.error === null)).toBe(true);
    }
  });

  it('交接期间网络断了：不倒计时重连远程桌面', async () => {
    const t = await tab();
    void t.ctl.switchTo('performance');
    await until(() => t.calls.length === 1);
    t.rdpHandlers.at(-1)!.onExit({ kind: 'network', message: '连接已被重置' });
    await flush(20_000);
    expect(t.info(t.id)).toMatchObject({ status: 'connecting', error: null });
    expect(t.info(t.id).rdp!.reconnect).toBeNull();
    expect(t.rdpConnects()).toBe(t.before);
    t.calls[0]!.done(false);
    await until(() => t.ctl.state.get().phase === 'live');
  });

  it('刚验证完 Windows 账户自动进入的也交接，用刚存下的凭据', async () => {
    const t = await tab({ credential: false });
    void t.ctl.switchTo('performance');
    await until(() => t.calls.length === 1);
    expect(t.calls[0]!.credential).toBe(t.secrets.map.get(secretKeys.stream(t.srv.id)));
    t.calls[0]!.done(true);
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.ctl.enroll.state.get().kind).toBe('idle');
  });

  it('交接中切回标准：中止交接，重新连远程桌面；晚到的结果不算', async () => {
    const t = await tab();
    void t.ctl.switchTo('performance');
    await until(() => t.calls.length === 1);
    void t.ctl.switchTo('standard');
    expect(t.calls[0]!.signal.aborted).toBe(true);
    expect(t.ctl.state.get().mode).toBe('standard');
    t.calls[0]!.done(true);
    await until(() => t.info(t.id).status === 'connected');
    expect(t.rdpCtl.connected).toBe(true);
    expect(t.rdpConnects()).toBeGreaterThan(t.before);
    await flush(5_000);
    expect(t.spy.connects).toHaveLength(0);
    expect(t.ctl.state.get().mode).toBe('standard');
    // 「交接中」没有留下来：之后断网照常自动重连
    t.rdpHandlers.at(-1)!.onExit({ kind: 'network', message: '连接已被重置' });
    expect(t.info(t.id).rdp!.reconnect).not.toBeNull();
    await until(() => t.info(t.id).status === 'connected');
    // 再切过去是新的一次
    void t.ctl.switchTo('performance');
    await until(() => t.calls.length === 2);
    t.calls[1]!.done(true);
    await until(() => t.ctl.state.get().phase === 'live');
  });

  it('交接中断开、关标签：中止交接，不再连高性能，远程桌面也断开', async () => {
    const t = await tab();
    void t.ctl.switchTo('performance');
    await until(() => t.calls.length === 1);
    t.manager.disconnect(t.id);
    expect(t.calls[0]!.signal.aborted).toBe(true);
    expect(t.rdpCtl.connected).toBe(false);
    t.calls[0]!.done(true);
    await flush(5_000);
    expect(t.ctl.state.get().phase).toBe('ended');
    expect(t.info(t.id).status).toBe('closed');
    expect(t.spy.connects).toHaveLength(0);
    // 重新连接：远程桌面已经没有连着，直接连
    t.manager.reconnect(t.id);
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.calls).toHaveLength(1);

    const c = await tab();
    void c.ctl.switchTo('performance');
    await until(() => c.calls.length === 1);
    c.manager.closeTab(c.id);
    expect(c.calls[0]!.signal.aborted).toBe(true);
    expect(c.rdpCtl.connected).toBe(false);
    c.calls[0]!.done(true);
    await flush(5_000);
    expect(c.spy.connects).toHaveLength(0);
    expect(c.rdpConnects()).toBe(c.before);
  });

  it('交接中改画质、再单击一次「高性能」：不打断、不重来，改的设置连上时生效', async () => {
    const t = await tab();
    void t.ctl.switchTo('performance');
    await until(() => t.calls.length === 1);
    t.ctl.setBitrate('custom', 12);
    t.ctl.retry();
    expect(t.ctl.enter()).toBe(true);
    await flush(1_000);
    expect(t.calls).toHaveLength(1);
    expect(t.calls[0]!.signal.aborted).toBe(false);
    expect(t.spy.connects).toHaveLength(0);
    t.calls[0]!.done(true);
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.spy.connects).toHaveLength(1);
    expect(t.spy.connects[0]!.bitrateKbps).toBe(12_000);
  });

  it('连上高性能以后断线自动重连、手动重新连接：不再交接', async () => {
    const t = await tab({ host: 'hp-relink.lan' });
    void t.ctl.switchTo('performance');
    await until(() => t.calls.length === 1);
    t.calls[0]!.done(true);
    await until(() => t.ctl.state.get().phase === 'recovering', 8000);
    await until(() => t.ctl.state.get().phase === 'live', 8000);
    t.manager.disconnect(t.id);
    t.manager.reconnect(t.id);
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.calls).toHaveLength(1);
  });

  it('平台不会交接、远程桌面没连着、默认启用直接进入：不尝试', async () => {
    const { handOver: _none, ...without } = createMockStream({ stepMs: 0, connectMs: 0 });
    const s = setup({ stream: without as StreamPlatform });
    const srv = rdpServer('srv_a', 'hp-ready.lan');
    hostsStore.set({ version: 1, folders: [], servers: [srv] });
    s.enrolled(srv.id);
    const id = s.open(srv);
    s.manager.rdp(id)!.start({ width: 1280, height: 720 });
    await until(() => s.info(id).status === 'connected');
    void s.manager.stream(id)!.switchTo('performance');
    await until(() => s.manager.stream(id)!.state.get().phase === 'live');
    expect(s.manager.rdp(id)!.standingBy).toBe(true);

    // 远程桌面断开着
    const t = await tab();
    t.manager.disconnect(t.id);
    void t.ctl.switchTo('performance');
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.calls).toHaveLength(0);

    // 默认启用
    const calls: string[] = [];
    const a = setup({ stream: { ...createMockStream({ stepMs: 0, connectMs: 0 }), handOver: async (host) => (calls.push(host), true) } });
    const auto = rdpServer('srv_b', 'hp-ready.lan', { auto: true });
    hostsStore.set({ version: 1, folders: [], servers: [auto] });
    a.enrolled(auto.id);
    const autoId = a.open(auto);
    await until(() => a.manager.stream(autoId)!.state.get().phase === 'live');
    expect(calls).toEqual([]);
  });
});

describe('使用中', () => {
  async function live(host: string, o: { clipboard?: boolean } = {}) {
    const s = setup();
    const srv = rdpServer('srv_a', host, { auto: true });
    if (o.clipboard === false) srv.rdp = { ...srv.rdp!, clipboard: false };
    hostsStore.set({ version: 1, folders: [], servers: [srv] });
    s.enrolled(srv.id);
    const id = s.open(srv);
    const ctl = s.manager.stream(id)!;
    await until(() => ctl.state.get().phase === 'live');
    return { ...s, id, ctl };
  }

  it('断线后自动重连；恢复的说明带上后端给的原因', async () => {
    const t = await live('hp-relink.lan');
    await until(() => t.ctl.state.get().phase === 'recovering');
    expect(t.ctl.state.get()).toMatchObject({ phase: 'recovering', recovering: 'network', recoverMessage: '远程计算机长时间无响应' });
    expect(t.info(t.id).status).toBe('connecting');
    // 每 5 秒试一次
    await until(() => t.ctl.state.get().phase === 'live', 8000);
    expect(t.spy.connects).toHaveLength(2);
    expect(t.info(t.id).status).toBe('connected');
  });

  it('恢复最多等 90 秒，之后停在失败', async () => {
    const t = await live('hp-ready.lan');
    const handlers = t.spy.handlers.at(-1)!;
    (t.manager as unknown as { backend: { stream: StreamPlatform } }).backend.stream.connect = async () => {
      throw new StreamError('unreachable', '无法连接远程计算机上的高性能组件');
    };
    handlers.onExit({ kind: 'network', message: null, retry: true });
    expect(t.ctl.state.get()).toMatchObject({ phase: 'recovering', recovering: 'network', recoverMessage: null });
    await flush(STREAM_RECOVER_MS + 1000);
    // 带上最后一次连接失败的原因
    expect(t.ctl.state.get()).toMatchObject({
      phase: 'failed',
      failure: { reason: 'timeout', message: '90 秒内未能重新连接。最后一次连接失败：无法连接远程计算机上的高性能组件。' },
    });
  });

  it('后端说不值得重连的不自动重连，原因照原样显示；没给原因时也不编', async () => {
    const t = await live('hp-kicked.lan');
    const n = t.spy.connects.length;
    await until(() => t.ctl.state.get().phase === 'failed');
    expect(t.ctl.state.get()).toMatchObject({ phase: 'failed', failure: { reason: 'ended', message: '远程计算机上的用户已断开所有连接' } });
    await flush(20_000);
    expect(t.spy.connects).toHaveLength(n);
    t.ctl.retry();
    await until(() => t.ctl.state.get().phase === 'live');
    t.spy.handlers.at(-1)!.onExit({ kind: 'network', message: null, retry: false });
    expect(t.ctl.state.get().failure).toMatchObject({ message: STREAM_TEXT.ended });
  });

  it('Mac 睡眠：醒来时 90 秒已过也至少再试一次（计时不按挂钟一次算完）', async () => {
    const t = await live('hp-ready.lan');
    const backend = (t.manager as unknown as { backend: { stream: StreamPlatform } }).backend.stream;
    const fresh = createMockStream({ stepMs: 0, connectMs: 0 });
    backend.connect = async () => {
      throw new StreamError('unreachable', '未收到响应');
    };
    t.spy.handlers.at(-1)!.onExit({ kind: 'network', message: null, retry: true });
    await flush(10_000);
    const tries = { n: 0 };
    backend.connect = async (o, h) => {
      tries.n++;
      return fresh.connect(o, h);
    };
    // 挂钟跳过 10 分钟（睡眠），计时器醒来
    vi.setSystemTime(Date.now() + 600_000);
    await flush(6_000);
    expect(tries.n).toBeGreaterThan(0);
    await until(() => t.ctl.state.get().phase === 'live');
  });

  it('改画质、帧率、分辨率在现有会话上生效，不断开重连；改不了时退回重连', async () => {
    const t = await live('hp-ready.lan');
    expect(t.ctl.state.get()).toMatchObject({ bitrateKbps: 30000, width: 1920, height: 1080 });
    t.ctl.setBitrate('smooth');
    await flush(0);
    t.ctl.setResolution('fixed', { width: 1280, height: 720 });
    await flush(0);
    t.ctl.setFps('custom', 30);
    await flush(0);
    expect(t.spy.connects).toHaveLength(1);
    expect(t.spy.closed).toBe(0);
    expect(t.spy.applied).toEqual([
      { width: 1920, height: 1080, fps: 120, bitrateKbps: 15000 },
      { width: 1280, height: 720, fps: 120, bitrateKbps: 15000 },
      { width: 1280, height: 720, fps: 30, bitrateKbps: 15000 },
    ]);
    expect(t.ctl.state.get()).toMatchObject({ phase: 'live', fps: 30, bitrateKbps: 15000, width: 1280, height: 720 });
    expect(hostsStore.get().servers[0]!.rdp!.stream).toMatchObject({ bitrate: 'smooth', fps: 'custom', customFps: 30, resolution: 'fixed', width: 1280, height: 720, auto: true });
    // 一样的不再发
    t.ctl.setFps('custom', 30);
    expect(t.spy.applied).toHaveLength(3);
    // 后端改不了：照旧重新开始
    t.spy.failApply = true;
    t.ctl.setBitrate('high');
    await until(() => t.spy.connects.length === 2);
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.spy.closed).toBe(1);
  });

  it('与远程显示器相同时不给宽高，记下远程显示器多大；固定时画面大小变了不当成远程显示器的大小', async () => {
    const t = await live('hp-ready.lan');
    t.ctl.setResolution('display');
    await flush(0);
    expect(t.spy.applied.at(-1)).toMatchObject({ width: null, height: null });
    expect(t.ctl.state.get()).toMatchObject({ width: 2560, height: 1440, remoteDisplay: { width: 2560, height: 1440 } });
    t.spy.handlers.at(-1)!.onResized(3840, 2160);
    expect(t.ctl.state.get()).toMatchObject({ width: 3840, height: 2160, remoteDisplay: { width: 3840, height: 2160 } });
    t.ctl.setResolution('fixed');
    await flush(0);
    expect(t.spy.applied.at(-1)).toMatchObject({ width: 1920, height: 1080 });
    t.spy.handlers.at(-1)!.onResized(1280, 720);
    expect(t.ctl.state.get().remoteDisplay).toEqual({ width: 3840, height: 2160 });
  });

  it('没连着时改分辨率：只记下，不连', async () => {
    const t = await live('hp-ready.lan');
    t.manager.disconnect(t.id);
    await flush(10);
    expect(t.ctl.state.get().phase).toBe('ended');
    t.ctl.setResolution('fixed', { width: 1280, height: 720 });
    await flush(1000);
    expect(t.spy.connects).toHaveLength(1);
    expect(t.spy.applied).toHaveLength(0);
    expect(hostsStore.get().servers[0]!.rdp!.stream).toMatchObject({ resolution: 'fixed', width: 1280, height: 720 });
    t.ctl.retry();
    await until(() => t.spy.connects.length === 2);
    expect(t.spy.connects[1]).toMatchObject({ width: 1280, height: 720 });
  });

  it('视图：位置照报给后端，看不见时停掉统计；键盘按远程桌面的规则换算', async () => {
    const t = await live('hp-ready.lan');
    t.ctl.setView(VIEW);
    expect(t.spy.views.at(-1)).toEqual(VIEW);
    await flush(2100);
    expect(t.ctl.rates.get()).toMatchObject({ fps: 120, latencyMs: 16 });
    t.ctl.setView({ ...VIEW, visible: false });
    expect(t.ctl.rates.get()).toBeNull();
    t.ctl.setView(null);
    expect(t.spy.views.at(-1)).toMatchObject({ visible: false });
    const sent = t.ctl.key({ code: 'KeyA', type: 'keydown', repeat: false, key: 'a', metaKey: false, ctrlKey: false, altKey: false, shiftKey: false });
    expect(sent).toBe(true);
    expect(t.spy.inputs.at(-1)).toEqual([{ t: 'key', code: 'KeyA', down: true }]);
    // 应用自己的快捷键不发
    expect(t.ctl.key({ code: 'KeyW', type: 'keydown', repeat: false, key: 'w', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false })).toBe(false);
  });

  it('远程指针交给视图画；重新连接时先清掉', async () => {
    const t = await live('hp-ready.lan');
    const h = t.spy.handlers[0]!;
    h.onPointer?.({ kind: 'hidden' }, 1);
    expect(t.ctl.pointer.get()).toEqual({ pointer: { kind: 'hidden' }, scale: 1 });
    h.onPointer?.({ kind: 'inFrame' }, Number.NaN);
    expect(t.ctl.pointer.get()).toEqual({ pointer: { kind: 'inFrame' }, scale: 1 });
    t.ctl.retry();
    expect(t.ctl.pointer.get()).toBeNull();
    // 上一次连接的回调不再算数
    h.onPointer?.({ kind: 'hidden' }, 1);
    expect(t.ctl.pointer.get()).toBeNull();
  });

  it('文字剪贴板同标准模式：连接时的内容不推；本机变了才推；远程的写进本机，写进去的不再推回去', async () => {
    const t = await live('hp-ready.lan');
    const written: string[] = [];
    t.ctl.setClipboardWriter(async (text) => void written.push(text));
    // 视图挂上时读到的当作基准
    t.ctl.localClipboard('连接前就有的');
    expect(t.spy.clips).toEqual([]);
    t.ctl.localClipboard('本机新复制的');
    expect(t.spy.clips).toEqual(['本机新复制的']);
    t.spy.handlers[0]!.onClipboard?.('远程复制的');
    expect(written).toEqual(['远程复制的']);
    t.ctl.localClipboard('远程复制的');
    expect(t.spy.clips).toEqual(['本机新复制的']);
  });

  it('连接时本机剪贴板是空的：空也算基准，之后复制的第一段文字照常发', async () => {
    const t = await live('hp-ready.lan');
    expect(t.ctl.localClip(noneClip())).toBeNull();
    expect(t.ctl.localClip(textClip('第一次复制的'))).toBeNull();
    expect(t.spy.clips).toEqual(['第一次复制的']);
    // 本机清空后又复制同样的文字：远程剪贴板里还是它，不用再发
    t.ctl.localClip(noneClip());
    t.ctl.localClip(textClip('第一次复制的'));
    expect(t.spy.clips).toEqual(['第一次复制的']);
  });

  it('图片剪贴板：连接时的图片不发；本机新复制的发一次；远程来的不发回去；过大的提示一次', async () => {
    const t = await live('hp-ready.lan');
    const image = (token: number, o: { fromRemote?: boolean; status?: 'ready' | 'tooLarge' | 'unreadable' } = {}) =>
      ({ kind: 'image', image: { token, width: 4, height: 3, fromRemote: o.fromRemote ?? false, status: o.status ?? 'ready' } }) as const;
    expect(t.ctl.localClip(image(1))).toBeNull();
    expect(t.spy.images).toEqual([]);
    expect(t.ctl.localClip(image(2))).toBeNull();
    expect(t.ctl.localClip(image(2))).toBeNull();
    expect(t.spy.images).toEqual([2]);
    expect(t.ctl.localClip(image(3, { fromRemote: true }))).toBeNull();
    expect(t.spy.images).toEqual([2]);
    expect(t.ctl.localClip(image(4, { status: 'tooLarge' }))).toBe('imageTooLarge');
    expect(t.ctl.localClip(image(4, { status: 'tooLarge' }))).toBeNull();
    expect(t.spy.images).toEqual([2]);
    // 读不到时什么都不做
    expect(t.ctl.localClip(null)).toBeNull();
  });

  it('图片和文字交替：换成图片后再复制原来的文字照推；远程的图片写进本机后，复制远程以前的文字也推', async () => {
    const t = await live('hp-ready.lan');
    const written: string[] = [];
    t.ctl.setClipboardWriter(async (text) => void written.push(text));
    t.ctl.localClip(textClip('基准'));
    t.ctl.localClip(textClip('A'));
    expect(t.spy.clips).toEqual(['A']);
    t.ctl.localClip({ kind: 'image', image: { token: 9, width: 1, height: 1, fromRemote: false, status: 'ready' } });
    expect(t.spy.images).toEqual([9]);
    await Promise.resolve();
    t.ctl.localClip(textClip('A'));
    expect(t.spy.clips).toEqual(['A', 'A']);
    // 远程复制了文字，接着又复制了图片（后端写进本机）
    t.spy.handlers[0]!.onClipboard?.('远程的');
    t.spy.handlers[0]!.onClipboardImage?.({ width: 640, height: 480 });
    t.ctl.localClip({ kind: 'image', image: { token: 10, width: 640, height: 480, fromRemote: true, status: 'ready' } });
    expect(t.spy.images).toEqual([9]);
    t.ctl.localClip(textClip('远程的'));
    expect(t.spy.clips).toEqual(['A', 'A', '远程的']);
  });

  it('文件剪贴板：在画面上操作时公告；换成文字、图片、清空时先撤销；之后的文字照推', async () => {
    const t = await live('hp-ready.lan');
    await until(() => t.ctl.acceptsFiles);
    const files = (token: number) => ({ kind: 'files', files: { token, count: 1, fromRemote: false } }) as const;
    t.ctl.localClip(textClip('A'), 'mount');
    t.ctl.localClip(files(1), 'poll');
    expect(t.spy.files).toEqual([]);
    t.ctl.localClip(files(1), 'input');
    t.ctl.localClip(files(1), 'input');
    expect(t.spy.files).toEqual([1]);
    await Promise.resolve();
    // 远程剪贴板现在是文件：再复制和以前一样的文字也要推
    t.ctl.localClip(textClip('A'), 'poll');
    expect(t.spy.files).toEqual([1, 'clear']);
    expect(t.spy.clips).toEqual(['A']);
    t.ctl.localClip(files(2), 'window');
    t.ctl.localClip({ kind: 'image', image: { token: 3, width: 1, height: 1, fromRemote: false, status: 'tooLarge' } }, 'poll');
    t.ctl.localClip(files(4), 'focus');
    t.ctl.localClip(noneClip(), 'poll');
    expect(t.spy.files).toEqual([1, 'clear', 2, 'clear', 4, 'clear']);
    expect(t.spy.images).toEqual([]);
  });

  it('旧版组件不能粘贴文件：不认文件，照旧同步文件名文字、图标图片；不公告也不撤销', async () => {
    const t = await live('hp-ready-nofiles.lan');
    await flush(100);
    expect(t.ctl.acceptsFiles).toBe(false);
    t.ctl.localClip(textClip('A'), 'mount');
    t.ctl.localClip(textClip('报告.docx'), 'input');
    t.ctl.localClip({ kind: 'image', image: { token: 3, width: 1, height: 1, fromRemote: false, status: 'ready' } }, 'input');
    t.ctl.localClip(textClip('B'), 'input');
    expect(t.spy.clips).toEqual(['报告.docx', 'B']);
    expect(t.spy.images).toEqual([3]);
    // 读到一半能力没了的结果不算数
    expect(t.ctl.localClip(filesClip(9), 'input')).toBeNull();
    expect(t.spy.files).toEqual([]);
  });

  it('晚一点才知道能粘贴文件：之前复制的重新按文件公告，连接时就有的不公告；重新连接后要重新确认', async () => {
    const t = await live('hp-relink.lan');
    const h = t.spy.handlers[0]!;
    h.onClipboardFiles?.(false);
    expect(t.ctl.acceptsFiles).toBe(false);
    // 连接时就有的文件（1）、连上以后复制的文件（2）都读成了文件名文字
    t.ctl.localClip(textClip('旧.txt', 1), 'mount');
    t.ctl.localClip(textClip('新.txt', 2), 'input');
    expect(t.spy.clips).toEqual(['新.txt']);
    h.onClipboardFiles?.(true);
    expect(t.ctl.acceptsFiles).toBe(true);
    t.ctl.localClip(filesClip(1), 'input');
    expect(t.spy.files).toEqual([]);
    t.ctl.localClip(filesClip(2), 'input');
    expect(t.spy.files).toEqual([2]);

    // 断线：马上不认；重新连上、还没确认时也不认，同一份文件读成的文字不会发过去盖掉远程的剪贴板
    await until(() => t.ctl.state.get().phase === 'recovering');
    expect(t.ctl.acceptsFiles).toBe(false);
    await until(() => t.spy.connects.length === 2 && t.ctl.state.get().phase === 'live');
    const again = t.spy.handlers[1]!;
    again.onClipboardFiles?.(false);
    t.ctl.localClip(textClip('新.txt', 2), 'input');
    expect(t.spy.clips).toEqual(['新.txt']);
    // 上一次连接晚到的消息不算
    h.onClipboardFiles?.(true);
    expect(t.ctl.acceptsFiles).toBe(false);
    again.onClipboardFiles?.(true);
    expect(t.ctl.acceptsFiles).toBe(true);
    // 同一批不重新公告，再复制的公告
    t.ctl.localClip(filesClip(2), 'input');
    t.ctl.localClip(filesClip(3), 'input');
    expect(t.spy.files).toEqual([2, 3]);
  });

  it('文件传不了时经视图提示一次；视图没挂着、关掉共享时不提示', async () => {
    const t = await live('hp-ready.lan');
    await until(() => t.ctl.acceptsFiles);
    const tips: string[] = [];
    t.ctl.setTip((text) => tips.push(text));
    t.ctl.localClip(noneClip(), 'mount');
    t.ctl.localClip({ kind: 'files', files: { token: 1, count: 3, fromRemote: false } }, 'input');
    // 假后端：远程按 Ctrl+Shift+V 假装粘贴失败
    const key = (code: string, down: boolean) => ({ t: 'key' as const, code, down });
    t.ctl.input([key('ControlLeft', true), key('ShiftLeft', true), key('KeyV', true), key('KeyV', false), key('KeyV', true)]);
    expect(tips).toEqual(['「会议纪要.docx」复制到远程计算机失败：文件在复制后已修改，请重新复制']);
    t.ctl.localClip({ kind: 'files', files: { token: 2, count: 3, fromRemote: false } }, 'input');
    t.ctl.setTip(null);
    t.ctl.input([key('KeyV', true)]);
    expect(tips).toHaveLength(1);

    const off = await live('hp-ready.lan', { clipboard: false });
    off.ctl.localClip(noneClip(), 'mount');
    expect(off.ctl.localClip({ kind: 'files', files: { token: 1, count: 1, fromRemote: false } }, 'input')).toBeNull();
    expect(off.spy.files).toEqual([]);
  });

  it('假后端：远程按 Ctrl+Shift+C 报图片已写进本机，Ctrl+C 仍是文字', async () => {
    const t = await live('hp-ready.lan');
    // 视图挂着（标签显示着）才收图片
    t.ctl.setClipboardWriter(async () => {});
    const h = t.spy.handlers[0]!;
    const images: { width: number; height: number }[] = [];
    const texts: string[] = [];
    const onImage = h.onClipboardImage!.bind(h);
    const onText = h.onClipboard!.bind(h);
    h.onClipboardImage = (size) => {
      images.push(size);
      onImage(size);
    };
    h.onClipboard = (text) => {
      texts.push(text);
      onText(text);
    };
    const key = (code: string, down: boolean) => ({ t: 'key' as const, code, down });
    t.ctl.input([key('ControlLeft', true), key('ShiftLeft', true), key('KeyC', true), key('KeyC', false), key('ShiftLeft', false), key('KeyC', true)]);
    expect(images).toEqual([{ width: 640, height: 480 }]);
    expect(texts).toEqual(['远程复制的文字 1']);
  });

  it('关掉「与本机共享剪贴板」时两个方向都不同步', async () => {
    const t = await live('hp-ready.lan', { clipboard: false });
    const written: string[] = [];
    t.ctl.setClipboardWriter(async (text) => void written.push(text));
    expect(t.spy.connects[0]).toMatchObject({ clipboard: false });
    t.ctl.localClipboard('a');
    t.ctl.localClipboard('b');
    t.spy.handlers[0]!.onClipboard?.('远程');
    expect(t.spy.clips).toEqual([]);
    expect(written).toEqual([]);
    // 图片也不发，也不提示过大
    expect(t.ctl.localClip({ kind: 'image', image: { token: 1, width: 1, height: 1, fromRemote: false, status: 'ready' } })).toBeNull();
    expect(t.ctl.localClip({ kind: 'image', image: { token: 2, width: 1, height: 1, fromRemote: false, status: 'tooLarge' } })).toBeNull();
    expect(t.spy.images).toEqual([]);
  });

  /** 在连接设置里改 */
  const save = (patch: Partial<NonNullable<ServerRecord['rdp']>>) =>
    hostsStore.set((d) => ({ ...d, servers: d.servers.map((s) => ({ ...s, rdp: { ...s.rdp!, ...patch } })) }));
  const command = { code: 'MetaLeft', type: 'keydown', repeat: false, key: 'Meta', metaKey: true, ctrlKey: false, altKey: false, shiftKey: false } as const;

  it('重新连接、自动重连都按现在保存的设置：剪贴板、声音、⌘ 当作 Ctrl', async () => {
    const t = await live('hp-relink.lan');
    expect(t.spy.connects[0]).toMatchObject({ clipboard: true, audio: true });
    save({ clipboard: false, audio: 'off', cmdAsCtrl: false });
    // 断线后自动重连
    await until(() => t.ctl.state.get().phase === 'recovering');
    await until(() => t.ctl.state.get().phase === 'live', 8000);
    expect(t.spy.connects[1]).toMatchObject({ clipboard: false, audio: false });
    t.ctl.key(command);
    expect(t.spy.inputs.at(-1)).toEqual([{ t: 'key', code: 'MetaLeft', down: true }]);

    save({ clipboard: true, audio: 'local', cmdAsCtrl: true });
    t.manager.reconnect(t.id);
    await until(() => t.spy.connects.length === 3 && t.ctl.state.get().phase === 'live');
    expect(t.spy.connects[2]).toMatchObject({ clipboard: true, audio: true });
    expect(t.ctl.clipboardShared).toBe(true);
    t.ctl.key(command);
    expect(t.spy.inputs.at(-1)).toEqual([{ t: 'key', code: 'ControlLeft', down: true }]);
  });

  it('连着时关掉共享马上生效：两个方向都停，后端撤销公告；再打开等下一次连接，关着时复制的不发', async () => {
    const t = await live('hp-ready.lan');
    await until(() => t.ctl.acceptsFiles);
    const written: string[] = [];
    const tips: string[] = [];
    t.ctl.setClipboardWriter(async (text) => void written.push(text));
    t.ctl.setTip((text) => tips.push(text));
    t.ctl.localClip(noneClip(), 'mount');
    t.ctl.localClip(filesClip(1), 'input');
    expect(t.spy.files).toEqual([1]);
    // 改别的设置不影响
    save({ audio: 'off' });
    expect(t.ctl.state.get().clipboardShared).toBe(true);

    save({ clipboard: false });
    expect(t.ctl.state.get().clipboardShared).toBe(false);
    expect(t.spy.receiving).toEqual([false, true, 'stop']);
    const silent = () => {
      t.ctl.localClip(textClip('密码'), 'input');
      t.ctl.localClip(filesClip(2), 'input');
      t.ctl.localClip({ kind: 'image', image: { token: 3, width: 1, height: 1, fromRemote: false, status: 'ready' } }, 'input');
      t.ctl.localClipboard('密码');
      t.spy.handlers[0]!.onClipboard?.('远程');
      t.spy.handlers[0]!.onClipboardFileError?.({ name: 'a', reason: 'expired' });
      expect([t.spy.clips, t.spy.images, t.spy.files, written, tips]).toEqual([[], [], [1], [], []]);
    };
    silent();
    // 再打开：这一次连接仍然不共享
    save({ clipboard: true });
    expect(t.ctl.clipboardShared).toBe(false);
    silent();

    t.manager.reconnect(t.id);
    await until(() => t.spy.connects.length === 2 && t.ctl.state.get().phase === 'live');
    expect(t.ctl.clipboardShared).toBe(true);
    // 关着的时候复制的是基准，不发；之后复制的照常
    t.ctl.localClip(textClip('密码'), 'mount');
    expect(t.spy.clips).toEqual([]);
    t.ctl.localClip(textClip('新的'), 'input');
    expect(t.spy.clips).toEqual(['新的']);
  });

  it('连接途中关掉共享：连上就停', async () => {
    const t = await live('hp-ready.lan');
    const backend = (t.manager as unknown as { backend: { stream: StreamPlatform } }).backend.stream;
    const connect = backend.connect.bind(backend);
    backend.connect = async (o, h) => {
      const s = await connect(o, h);
      // 后端连好了、界面还没拿到会话时关掉
      save({ clipboard: false });
      expect(t.ctl.state.get().phase).toBe('connecting');
      return s;
    };
    t.manager.reconnect(t.id);
    await until(() => t.spy.connects.length === 2);
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.spy.connects[1]).toMatchObject({ clipboard: true });
    expect(t.spy.receiving.at(-1)).toBe('stop');
    expect(t.ctl.clipboardShared).toBe(false);
  });

  it('远程复制的图片：视图挂着才收，切走不收，重新连接后重新说', async () => {
    const t = await live('hp-ready.lan');
    expect(t.spy.receiving).toEqual([false]);
    t.ctl.setClipboardWriter(async () => {});
    t.ctl.setClipboardWriter(null);
    expect(t.spy.receiving).toEqual([false, true, false]);
    t.ctl.setClipboardWriter(async () => {});
    t.ctl.retry();
    await until(() => t.ctl.state.get().phase === 'live');
    expect(t.spy.receiving).toEqual([false, true, false, true, true]);
  });

  it('关标签：断开会话', async () => {
    const t = await live('hp-ready.lan');
    t.manager.closeTab(t.id);
    expect(t.spy.closed).toBe(1);
  });
});

describe('进不去时的说明', () => {
  it('原因查实了才写成原因：后端给的原文照样显示', () => {
    expect(failureOf('unreachable', 'x', 'pc')).toEqual({
      reason: 'unreachable',
      title: '无法连接到「pc」',
      message: '未收到高性能组件的响应。该计算机可能已关机或未联网，也可能高性能组件未运行。',
    });
    expect(failureOf('revoked', 'x', 'pc')).toMatchObject({ title: '需要重新验证', message: '「pc」不再信任本机：可能已在该计算机上撤销授权，或重新安装了高性能组件。' });
    expect(failureOf('hostChanged', 'x', 'pc').title).toBe('需要重新验证');
    expect(failureOf('mismatch', 'x', 'pc', { host: '0.0.9', ours: '0.1.0' }).message).toBe(
      '「pc」上的高性能组件版本（0.0.9）与 EverShell 不一致（需要 0.1.0），请更新后再使用高性能模式。',
    );
    expect(failureOf('mismatch', 'x', 'pc').message).toBe('「pc」上的高性能组件版本与 EverShell 不一致，请更新后再使用高性能模式。');
    expect(failureOf('busy', 'x', 'pc')).toMatchObject({ message: STREAM_TEXT.busy });
    expect(failureOf('other', '后端给的原因', 'pc')).toEqual({ reason: 'other', title: '无法连接到「pc」', message: '后端给的原因' });
    expect(busyText('office')).toBe('「office」正在使用高性能模式，同一时间仅支持一路。请先断开该会话。');
    expect(busyText(null)).toBe(STREAM_TEXT.busy);
  });
});
