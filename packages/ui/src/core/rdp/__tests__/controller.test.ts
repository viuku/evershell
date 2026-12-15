import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockRdp } from '../../../mock/mock-rdp';
import {
  RdpAuthError,
  RdpCertError,
  type RdpConnectOptions,
  type RdpHandlers,
  type RdpInputEvent,
  type RdpPlatform,
  type RdpPointer,
  type RdpSession,
  type SecretStore,
  type SshBackend,
} from '../../../types';
import { EMPTY_CONNECT_STATUS, type ConnectStatusData } from '../../connect-status';
import { DEFAULT_ADVANCED, DEFAULT_RDP, hostsStore, type ServerRecord } from '../../hosts-store';
import { rdpCertLine } from '../../known-hosts';
import { SessionManager, type OpenSessionOptions, type SessionInfo } from '../../session-manager';
import { Store } from '../../store';
import { rdpCertText, rdpScale, TYPE_TEXT_ERRORS, type RdpCertDecision, type RdpCertQuestion, type RdpView } from '../controller';

// openSession 开 SSH 标签时要建一个放 xterm 的 div；node 里没有 DOM，给一个够用的假的
beforeAll(() => {
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ className: '', isConnected: false, clientWidth: 0, clientHeight: 0, remove() {} }),
  };
});

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-09T12:00:00'));
  hostsStore.set({ version: 1, folders: [], servers: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

function memorySecrets(): SecretStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    available: true,
    get: async (id) => data.get(id) ?? null,
    set: async (id, v) => void data.set(id, v),
    remove: async (id) => void data.delete(id),
  };
}

/** 记下界面对远程会话做的每件事 */
interface Recorded {
  opts: RdpConnectOptions;
  handlers: RdpHandlers;
  input: RdpInputEvent[][];
  typed: string[];
  /** 每次 resize 的宽、高、缩放比例 */
  resized: [number, number, number][];
  clipboard: string[];
  acks: number[];
  closed: number;
}

/** 包一层：记下每次 connect 的参数，以及连上后界面对会话的调用 */
function spy(inner: RdpPlatform) {
  const calls: Recorded[] = [];
  const platform: RdpPlatform = {
    async connect(opts, handlers) {
      const rec: Recorded = { opts, handlers, input: [], typed: [], resized: [], clipboard: [], acks: [], closed: 0 };
      calls.push(rec);
      const s = await inner.connect(opts, handlers);
      const wrapped: RdpSession = {
        fingerprint: s.fingerprint,
        subject: s.subject,
        notAfter: s.notAfter,
        tlsVersion: s.tlsVersion,
        nla: s.nla,
        width: s.width,
        height: s.height,
        input: (e) => {
          rec.input.push(e);
          s.input(e);
        },
        typeText: (t) => {
          rec.typed.push(t);
          s.typeText(t);
        },
        resize: (w, h, scale) => {
          rec.resized.push([w, h, scale]);
          s.resize(w, h, scale);
        },
        setClipboard: (t) => {
          rec.clipboard.push(t);
          s.setClipboard(t);
        },
        ack: (n) => {
          rec.acks.push(n);
          s.ack(n);
        },
        close: () => {
          rec.closed++;
          s.close();
        },
      };
      return wrapped;
    },
  };
  return { platform, calls };
}

/** 可控的假平台：每次 connect 按 script 决定连上、报错还是一直等；连上的会话什么也不推，测试自己调 handlers */
function scripted(script: (opts: RdpConnectOptions, n: number) => 'ok' | 'hang' | Error, size = { width: 1280, height: 720 }): RdpPlatform {
  let n = 0;
  return {
    connect(opts, handlers) {
      const r = script(opts, ++n);
      if (r === 'hang') {
        return new Promise((_, reject) => opts.signal?.addEventListener('abort', () => reject(new Error('连接已取消'))));
      }
      if (r instanceof Error) return Promise.reject(r);
      let closed = false;
      return Promise.resolve<RdpSession>({
        fingerprint: 'SHA256:fake',
        subject: 'WIN',
        notAfter: null,
        tlsVersion: 'TLS 1.2',
        nla: true,
        ...size,
        input() {},
        typeText() {},
        resize() {},
        setClipboard() {},
        ack() {},
        close() {
          if (closed) return;
          closed = true;
          setTimeout(() => handlers.onExit({ kind: 'closed', message: null }), 0);
        },
      });
    },
  };
}

/** dpr 是屏幕的 devicePixelRatio，测试里随时可以改（像拖到另一块屏幕上） */
function setup(inner: RdpPlatform | null = createMockRdp(), screen = { dpr: 1 }) {
  const secrets = memorySecrets();
  const wrapped = inner ? spy(inner) : null;
  const backend = {
    secrets,
    rdp: wrapped?.platform,
    connect: () => Promise.reject(new Error('测试里不连 SSH')),
  } as unknown as SshBackend;
  const manager = new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false }, {
    connectStatus: new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS),
    mac: true,
    devicePixelRatio: () => screen.dpr,
  });
  const questions: RdpCertQuestion[] = [];
  const answer = (decision: RdpCertDecision) =>
    manager.setRdpCertPrompt(async (q) => {
      questions.push(q);
      return decision;
    });
  const open = (o: Partial<OpenSessionOptions> & { password?: string } = {}, replaceTabId?: string) => {
    const { password = 'pw', ...rest } = o;
    return manager.openSession(
      {
        serverId: null,
        name: 'win',
        host: 'win-test',
        port: 3389,
        user: 'admin',
        auth: { type: 'password', password },
        proto: 'rdp',
        ...rest,
      },
      replaceTabId,
    );
  };
  const start = (id: string, size = { width: 1280, height: 720 }) => manager.rdp(id)!.start(size);
  const info = (id: string): SessionInfo => manager.getSnapshot().tabs.find((t) => t.id === id)!.session!;
  const calls = wrapped?.calls ?? [];
  return { manager, secrets, calls, questions, answer, open, start, info };
}

/** 让假计时器往前走，期间的异步回调都跑完 */
const flush = (ms: number) => vi.advanceTimersByTimeAsync(ms);
/** 假计时器每次走 10 毫秒，直到 cond 成立（假远程桌面连接要等的时间是随机的）；最多走 max 毫秒 */
async function until(cond: () => boolean, max = 5000): Promise<void> {
  for (let waited = 0; !cond(); waited += 10) {
    if (waited >= max) throw new Error(`等了 ${max} 毫秒条件仍未成立`);
    await flush(10);
  }
}
/** 假远程桌面连一次最多约 1 秒 */
const CONNECT_MS = 1100;

function recordingView() {
  const frames: { x: number; y: number; w: number; h: number; first: number }[] = [];
  const pointers: RdpPointer[] = [];
  const written: string[] = [];
  const typeErrors: string[] = [];
  const resized: [number, number][] = [];
  let writeFails = false;
  const view: RdpView = {
    frame: (x, y, w, h, rgba) => frames.push({ x, y, w, h, first: rgba[0] ?? -1 }),
    resized: (w, h) => resized.push([w, h]),
    pointer: (p) => pointers.push(p),
    writeClipboard: async (text) => {
      if (writeFails) throw new Error('没有权限');
      written.push(text);
    },
    typeTextError: (kind) => typeErrors.push(kind),
  };
  return {
    view,
    frames,
    pointers,
    written,
    typeErrors,
    resized,
    failWrites() {
      writeFails = true;
    },
  };
}

describe('远程桌面标签', () => {
  it('proto 为 rdp 的开成远程桌面标签：kind 为 rdp，带远程桌面状态；SSH 标签照旧', () => {
    const t = setup();
    const id = t.open();
    expect(t.info(id)).toMatchObject({ kind: 'rdp', status: 'connecting', host: 'win-test', port: 3389, user: 'admin' });
    expect(t.info(id).rdp).toEqual({
      width: 0,
      height: 0,
      fingerprint: null,
      tlsVersion: null,
      nla: false,
      reconnect: null,
      clipboardShared: false,
      display: 'follow',
    });
    expect(t.manager.rdp(id)).not.toBeNull();

    const ssh = t.manager.openSession({ serverId: null, name: 'web', host: 'web', port: 22, user: 'u', auth: { type: 'password', password: '' } });
    expect(t.info(ssh)).toMatchObject({ kind: 'ssh', rdp: null });
    expect(t.manager.rdp(ssh)).toBeNull();
  });

  it('没有复制会话、信息页；终端的那些操作对它不起作用', () => {
    const t = setup();
    const id = t.open();
    expect(t.manager.duplicateSession(id)).toBeNull();
    expect(t.manager.openInfo(id, 'sysinfo')).toBeNull();
    expect(t.manager.getMonitor(id)).toBeNull();
    expect(t.manager.getFiles(id)).toBeNull();
    expect(t.manager.connected(id)).toBeNull();
    expect(t.manager.sendCommand(id, 'ls')).toBe(false);
    expect(t.manager.clearTerminal(id)).toBe(false);
    // 用连接管理器里的远程桌面记录复制会话也不行
    const ssh = t.manager.openSession({ serverId: null, name: 'web', host: 'web', port: 22, user: 'u', auth: { type: 'password', password: '' } });
    const fresh = { serverId: null, name: 'win', host: 'win', port: 3389, user: 'a', auth: { type: 'password' as const, password: '' }, proto: 'rdp' as const };
    expect(t.manager.duplicateSession(ssh, fresh)).toBeNull();
    expect(t.manager.getSnapshot().tabs.filter((tab) => tab.session?.kind === 'rdp')).toHaveLength(1);
  });

  it('替换新标签页、关标签照常', () => {
    const t = setup();
    const blank = t.manager.openNewTab();
    const id = t.open({}, blank);
    expect(t.manager.getSnapshot().tabs.map((tab) => tab.id)).toEqual([id]);
    t.manager.closeTab(id);
    const { tabs } = t.manager.getSnapshot();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.session).toBeNull();
    expect(t.manager.rdp(id)).toBeNull();
  });

  it('平台不支持远程桌面时直接报错', async () => {
    const t = setup(null);
    const id = t.open();
    t.start(id);
    await flush(10);
    expect(t.info(id)).toMatchObject({ status: 'error', error: '无法连接远程桌面：当前平台不支持' });
  });
});

describe('远程桌面证书', () => {
  it('没记录过：问用户，选「接受并保存」后记进 known_hosts（SSH 的行不动）再连上', async () => {
    const t = setup();
    t.secrets.data.set('known_hosts', 'old.example ssh-ed25519 AAAAkey\n');
    t.answer('trust');
    const id = t.open();
    t.start(id);
    await flush(CONNECT_MS * 3);

    expect(t.questions).toHaveLength(1);
    const q = t.questions[0]!;
    expect(q).toMatchObject({ check: 'unknown', host: 'win-test', port: 3389, subject: 'WIN-TEST', notAfter: '2027-06-09', recordedExpired: false });
    expect(t.calls).toHaveLength(2);
    // 第一次连时还没有证书记录，问的时候密码没发出去（假后端先校验证书再认证）
    expect(t.calls[0]!.opts.knownHosts).toBe('old.example ssh-ed25519 AAAAkey\n');
    expect(t.calls[1]!.opts.trustOnce).toBeUndefined();
    expect(t.secrets.data.get('known_hosts')).toBe(`old.example ssh-ed25519 AAAAkey\n${rdpCertLine('win-test', 3389, q.fingerprint, '2027-06-09')}\n`);

    expect(t.info(id)).toMatchObject({ status: 'connected', error: null });
    // 假后端连上时固定给 1600 × 900，不照连接时要的分辨率；跟随窗口大小时连上后要再按画面区域（1280 × 720）调一次
    expect(t.info(id).rdp).toEqual({
      width: 1280,
      height: 720,
      fingerprint: q.fingerprint,
      tlsVersion: 'TLS 1.3',
      nla: true,
      reconnect: null,
      clipboardShared: true,
      display: 'follow',
    });
  });

  it('「仅本次接受」：不保存，带 trustOnce 连上；断网自动重连时沿用，不再问', async () => {
    const t = setup();
    t.answer('once');
    const id = t.open({ host: 'drop-pc' });
    t.start(id);
    await flush(CONNECT_MS * 3);
    const line = rdpCertLine('drop-pc', 3389, t.questions[0]!.fingerprint, '2027-06-09');
    expect(t.info(id).status).toBe('connected');
    expect(t.calls[1]!.opts.trustOnce).toBe(line);
    expect(t.secrets.data.get('known_hosts') ?? '').toBe('');

    // 假后端：主机含 drop 的连上 5 秒后像网络断了一样断开
    await until(() => t.info(id).rdp!.reconnect !== null, 6000);
    expect(t.info(id)).toMatchObject({ status: 'connecting', error: '连接已被重置' });
    const r = t.info(id).rdp!.reconnect!;
    expect(r.attempt).toBe(1);
    expect(r.at - Date.now()).toBeGreaterThan(980);
    expect(r.at - Date.now()).toBeLessThanOrEqual(1000);

    await until(() => t.calls.length === 3, 1100);
    // 重连途中不显示倒计时
    expect(t.info(id).rdp!.reconnect).toBeNull();
    await until(() => t.info(id).status === 'connected', CONNECT_MS);
    expect(t.calls).toHaveLength(3);
    expect(t.calls[2]!.opts.trustOnce).toBe(line);
    expect(t.questions).toHaveLength(1);
    expect(t.info(id)).toMatchObject({ status: 'connected', error: null });
    expect(t.info(id).rdp!.reconnect).toBeNull();
  });

  it('没记录过、选「取消」：未连接，不再连', async () => {
    const t = setup();
    t.answer('cancel');
    const id = t.open();
    t.start(id);
    await flush(CONNECT_MS * 2);
    expect(t.info(id)).toMatchObject({ status: 'closed', error: '连接已取消', cancelled: true });
    await flush(60_000);
    expect(t.calls).toHaveLength(1);
  });

  it('证书变了：原证书已过期时标出来；「已核实，更新证书」换掉旧行再连', async () => {
    const t = setup();
    t.secrets.data.set('known_hosts', '[changed-pc]:3389 x-rdp-cert-sha256 b2xkY2VydA 2026-06-08\nold.example ssh-ed25519 AAAAkey\n');
    t.answer('update');
    const id = t.open({ host: 'changed-pc' });
    t.start(id);
    await flush(CONNECT_MS * 3);
    const q = t.questions[0]!;
    expect(q).toMatchObject({ check: 'changed', recordedNotAfter: '2026-06-08', recordedExpired: true });
    expect(t.secrets.data.get('known_hosts')).toBe(
      `old.example ssh-ed25519 AAAAkey\n${rdpCertLine('changed-pc', 3389, q.fingerprint, q.notAfter)}\n`,
    );
    expect(t.info(id).status).toBe('connected');
  });

  it('证书变了、原证书没过期；只有「取消」和「更新」两种回答，答别的当作取消', async () => {
    const t = setup();
    t.secrets.data.set('known_hosts', '[changed-pc]:3389 x-rdp-cert-sha256 b2xkY2VydA 2027-01-01\n');
    t.answer('once');
    const id = t.open({ host: 'changed-pc' });
    t.start(id);
    await flush(CONNECT_MS * 2);
    expect(t.questions[0]).toMatchObject({ check: 'changed', recordedNotAfter: '2027-01-01', recordedExpired: false });
    expect(t.info(id)).toMatchObject({ status: 'error', error: '远程桌面证书已改变，已取消连接', cancelled: false });
    expect(t.calls).toHaveLength(1);
    expect(t.secrets.data.get('known_hosts')).toBe('[changed-pc]:3389 x-rdp-cert-sha256 b2xkY2VydA 2027-01-01\n');
  });

  it('问证书时标签关掉：不再记录、不再连', async () => {
    const t = setup();
    let answer: (d: RdpCertDecision) => void = () => {};
    t.manager.setRdpCertPrompt(() => new Promise((r) => (answer = r)));
    const id = t.open();
    t.start(id);
    await flush(CONNECT_MS);
    t.manager.closeTab(id);
    answer('trust');
    await flush(CONNECT_MS);
    expect(t.calls).toHaveLength(1);
    expect(t.secrets.data.get('known_hosts') ?? '').toBe('');
  });

  it('证书框的文字', () => {
    const base = { host: 'win-test', port: 3389, fingerprint: 'SHA256:x', subject: 'WIN', notAfter: null, recordedNotAfter: null };
    expect(rdpCertText({ ...base, check: 'unknown', recordedExpired: false })).toEqual({
      title: '安全警告',
      lines: ['远程桌面 win-test:3389 的证书尚未记录。', 'Windows 默认使用自签名证书，首次连接时出现此提示属于正常情况。', '是否接受该证书？'],
      choices: [
        { decision: 'cancel', label: '取消' },
        { decision: 'trust', label: '接受并保存' },
        { decision: 'once', label: '仅本次接受' },
      ],
    });
    const changed = rdpCertText({ ...base, host: 'fe80::1', check: 'changed', recordedNotAfter: '2026-06-08', recordedExpired: true });
    expect(changed.lines).toEqual([
      '远程桌面 [fe80::1]:3389 的证书已改变。',
      '可能是重装了系统或更换了证书，也可能有人冒充该计算机。请先向计算机管理员核实。',
      '原证书已于 2026-06-08 过期，可能是 Windows 自动更换了证书。',
    ]);
    expect(changed.choices).toEqual([
      { decision: 'cancel', label: '取消' },
      { decision: 'update', label: '已核实，更新证书' },
    ]);
    expect(rdpCertText({ ...base, check: 'changed', recordedNotAfter: '2027-01-01', recordedExpired: false }).lines).toHaveLength(2);
  });
});

describe('远程桌面的密码', () => {
  it('连接参数里没有密码时先看保险箱，有就不问', async () => {
    const t = setup();
    t.secrets.data.set('srv1.password', 'saved-pw');
    t.answer('once');
    let asked = 0;
    t.manager.setPasswordPrompt(async () => {
      asked++;
      return 'typed';
    });
    const id = t.open({ serverId: 'srv1', password: '' });
    t.start(id);
    await flush(CONNECT_MS * 3);
    expect(asked).toBe(0);
    expect(t.calls.map((c) => c.opts.password)).toEqual(['saved-pw', 'saved-pw']);
    expect(t.info(id).status).toBe('connected');
  });

  it('保险箱里也没有：连之前弹密码框（不拿空密码去试，免得 Windows 记一次失败登录）', async () => {
    const t = setup();
    t.answer('once');
    const targets: string[] = [];
    t.manager.setPasswordPrompt(async (target) => {
      targets.push(`${target.user}@${target.host}:${target.port}`);
      return 'typed';
    });
    const id = t.open({ password: '' });
    t.start(id);
    await flush(CONNECT_MS * 3);
    expect(targets).toEqual(['admin@win-test:3389']);
    expect(t.calls.map((c) => c.opts.password)).toEqual(['typed', 'typed']);
    expect(t.info(id).status).toBe('connected');
  });

  it('密码框点取消：未连接，没发起连接', async () => {
    const t = setup();
    t.manager.setPasswordPrompt(async () => null);
    const id = t.open({ password: '' });
    t.start(id);
    await flush(100);
    expect(t.info(id)).toMatchObject({ status: 'closed', error: '连接已取消', cancelled: true });
    expect(t.calls).toHaveLength(0);
  });

  it('密码不对：报错停下，不自动重连；手动重连时重新问密码', async () => {
    const t = setup();
    t.answer('once');
    let asked = 0;
    t.manager.setPasswordPrompt(async () => (++asked === 1 ? 'wrong' : 'right'));
    const id = t.open({ password: '' });
    t.start(id);
    await flush(CONNECT_MS * 3);
    expect(t.info(id)).toMatchObject({ status: 'error', error: '认证失败：用户名或密码不正确' });
    expect(t.info(id).rdp!.reconnect).toBeNull();
    await flush(60_000);
    expect(t.calls).toHaveLength(2);

    t.manager.reconnect(id);
    await flush(CONNECT_MS * 3);
    expect(asked).toBe(2);
    // 手动重连不沿用「仅本次接受」（同 SSH），证书再问一次
    expect(t.questions).toHaveLength(2);
    expect(t.calls.at(-1)!.opts.password).toBe('right');
    expect(t.info(id).status).toBe('connected');
  });
});

describe('断开和自动重连', () => {
  /** 连上一次；之后的连接按 later 决定 */
  async function connected(later: (n: number) => 'ok' | 'hang' | Error = () => 'ok') {
    const t = setup(scripted((_, n) => (n === 1 ? 'ok' : later(n))));
    const id = t.open();
    t.start(id);
    await flush(10);
    expect(t.info(id).status).toBe('connected');
    const first = t.calls[0]!;
    return { t, id, first };
  }

  it('网络中断：倒计时 1、2、4、8 秒依次重试，连上后恢复', async () => {
    const { t, id, first } = await connected((n) => (n < 4 ? new Error('无法建立网络连接：连接超时') : 'ok'));
    first.handlers.onExit({ kind: 'network', message: null });
    expect(t.info(id)).toMatchObject({ status: 'connecting', error: '网络中断' });
    expect(t.info(id).rdp!.reconnect).toEqual({ attempt: 1, at: Date.now() + 1000 });

    await flush(1000);
    expect(t.calls).toHaveLength(2);
    expect(t.info(id).rdp!.reconnect).toEqual({ attempt: 2, at: Date.now() + 2000 });
    expect(t.info(id).error).toBe('无法建立网络连接：连接超时');
    await flush(2000);
    expect(t.info(id).rdp!.reconnect).toEqual({ attempt: 3, at: Date.now() + 4000 });
    await flush(3999);
    expect(t.calls).toHaveLength(3);
    await flush(1);
    expect(t.calls).toHaveLength(4);
    expect(t.info(id)).toMatchObject({ status: 'connected', error: null });
    expect(t.info(id).rdp!.reconnect).toBeNull();
  });

  it('被挤下线、协议错误、密码失效都不重连，显示原因', async () => {
    for (const kind of ['server', 'protocol', 'auth'] as const) {
      const { t, id, first } = await connected();
      first.handlers.onExit({ kind, message: '已在别处登录' });
      expect(t.info(id)).toMatchObject({ status: 'closed', error: '已在别处登录' });
      expect(t.info(id).rdp).toMatchObject({ reconnect: null, clipboardShared: false });
      await flush(60_000);
      expect(t.calls).toHaveLength(1);
    }
  });

  it('没有原因时给默认的说明', async () => {
    const { t, id, first } = await connected();
    first.handlers.onExit({ kind: 'server', message: null });
    expect(t.info(id).error).toBe('远程计算机已断开连接');
  });

  it('重连时证书变了：停下来问，不接着倒计时', async () => {
    const certErr = new RdpCertError({
      check: 'changed',
      fingerprint: 'SHA256:new',
      subject: 'WIN',
      notAfter: null,
      recordedNotAfter: null,
    });
    const { t, id, first } = await connected(() => certErr);
    t.answer('cancel');
    first.handlers.onExit({ kind: 'network', message: '连接已被重置' });
    await flush(1000);
    expect(t.questions).toHaveLength(1);
    expect(t.info(id)).toMatchObject({ status: 'error', error: '远程桌面证书已改变，已取消连接' });
    expect(t.info(id).rdp!.reconnect).toBeNull();
    await flush(60_000);
    expect(t.calls).toHaveLength(2);
  });

  it('重连时密码不对：停下，不再重试', async () => {
    const { t, id, first } = await connected(() => new RdpAuthError());
    first.handlers.onExit({ kind: 'network', message: null });
    await flush(1000);
    expect(t.info(id)).toMatchObject({ status: 'error', error: '认证失败：用户名或密码不正确' });
    await flush(60_000);
    expect(t.calls).toHaveLength(2);
  });

  it('从断开算起 5 分钟还没连上：不再重试，报最后一次的原因', async () => {
    const { t, id, first } = await connected(() => new Error('无法建立网络连接：网络不可达'));
    first.handlers.onExit({ kind: 'network', message: '连接已被重置' });
    await flush(310_000);
    expect(t.info(id)).toMatchObject({ status: 'error', error: '无法建立网络连接：网络不可达' });
    expect(t.info(id).rdp!.reconnect).toBeNull();
    const n = t.calls.length;
    // 1 + 2 + 4 + 8 秒，之后每 8 秒一次，5 分钟内约 40 次
    expect(n).toBeGreaterThan(35);
    expect(n).toBeLessThan(45);
    await flush(60_000);
    expect(t.calls).toHaveLength(n);
  });

  it('倒计时时「立即重连」马上连；「取消」停下，显示断开原因', async () => {
    const { t, id, first } = await connected();
    first.handlers.onExit({ kind: 'network', message: '连接已被重置' });
    t.manager.rdp(id)!.reconnectNow();
    await flush(0);
    expect(t.calls).toHaveLength(2);
    expect(t.info(id).status).toBe('connected');

    t.calls[1]!.handlers.onExit({ kind: 'network', message: '连接已被重置' });
    t.manager.rdp(id)!.cancelReconnect();
    expect(t.info(id)).toMatchObject({ status: 'closed', error: '连接已被重置' });
    expect(t.info(id).rdp!.reconnect).toBeNull();
    await flush(60_000);
    expect(t.calls).toHaveLength(2);
  });

  it('倒计时时关标签：不再重连', async () => {
    const { t, id, first } = await connected();
    first.handlers.onExit({ kind: 'network', message: null });
    t.manager.closeTab(id);
    await flush(60_000);
    expect(t.calls).toHaveLength(1);
  });

  it('主动断开：关掉会话，不重连；之后可以手动重连', async () => {
    const { t, id, first } = await connected();
    t.manager.disconnect(id);
    expect(first.closed).toBe(1);
    expect(t.info(id)).toMatchObject({ status: 'closed', error: null });
    // 后端随后推来的 closed 不再改状态
    await flush(10);
    expect(t.info(id)).toMatchObject({ status: 'closed', error: null });
    expect(t.manager.connectedCount()).toBe(0);

    t.manager.reconnect(id);
    expect(t.info(id).status).toBe('connecting');
    await flush(10);
    expect(t.calls).toHaveLength(2);
    expect(t.info(id).status).toBe('connected');
    expect(t.manager.connectedCount()).toBe(1);
  });

  it('连接中关标签：放弃这次连接', async () => {
    const t = setup(scripted(() => 'hang'));
    const id = t.open();
    t.start(id);
    await flush(10);
    const signal = t.calls[0]!.opts.signal!;
    expect(signal.aborted).toBe(false);
    t.manager.closeTab(id);
    expect(signal.aborted).toBe(true);
  });

  it('关标签时关掉连着的会话', async () => {
    const { t, id, first } = await connected();
    t.manager.closeTab(id);
    expect(first.closed).toBe(1);
  });

  it('连上后记一次连接成功；最终没连上记失败（自动重连的中间几次不记）', async () => {
    const status = new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS);
    let n = 0;
    const inner = scripted(() => (++n === 1 ? 'ok' : new Error('无法建立网络连接：网络不可达')));
    let exit: RdpHandlers['onExit'] = () => {};
    const backend = {
      secrets: memorySecrets(),
      rdp: {
        connect: (o, h) => {
          exit = h.onExit;
          return inner.connect(o, h);
        },
      } satisfies RdpPlatform,
      connect: () => Promise.reject(new Error('测试里不连 SSH')),
    } as unknown as SshBackend;
    const manager = new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false }, { connectStatus: status, mac: true });
    const id = manager.openSession({ serverId: 'srv9', name: 'w', host: 'w', port: 3389, user: 'a', auth: { type: 'password', password: 'p' }, proto: 'rdp' });
    manager.rdp(id)!.start({ width: 800, height: 600 });
    await flush(10);
    expect(status.get().servers.srv9).toMatchObject({ fails: 0, failAt: null });
    exit({ kind: 'network', message: null });
    await flush(1000);
    expect(status.get().servers.srv9).toMatchObject({ fails: 0, failAt: null });
    await flush(310_000);
    expect(status.get().servers.srv9).toMatchObject({ fails: 1, failText: '无法建立网络连接：网络不可达' });
  });
});

describe('远程桌面的设置', () => {
  it('按连接清单里的最新设置连：域、剪贴板、声音、固定分辨率', async () => {
    const record: ServerRecord = {
      id: 'srvR',
      parentId: null,
      name: 'office',
      host: 'win-test',
      port: 3390,
      user: 'admin',
      note: '',
      proto: 'rdp',
      auth: 'password',
      keyId: null,
      keyLabel: null,
      advanced: DEFAULT_ADVANCED,
      forwards: [],
      rdp: { ...DEFAULT_RDP, domain: 'CORP', clipboard: false, audio: 'off', size: 'fixed', width: 1280, height: 800 },
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
      lastConnectedAt: null,
    };
    hostsStore.set({ version: 1, folders: [], servers: [record] });
    const t = setup(scripted(() => 'ok'));
    const id = t.open({ serverId: 'srvR', port: 3390 });
    expect(t.info(id).rdp!.display).toBe('fit');
    t.start(id, { width: 2000, height: 1000 });
    await flush(10);
    expect(t.calls[0]!.opts).toMatchObject({ domain: 'CORP', clipboard: false, audio: false, width: 1280, height: 800, port: 3390 });
    expect(t.info(id).rdp!.clipboardShared).toBe(false);
  });

  it('跟随窗口大小：按画面区域的大小连（宽取偶数，限 200～8192）', async () => {
    const t = setup(scripted(() => 'ok'));
    const id = t.open();
    t.start(id, { width: 1501.6, height: 90 });
    await flush(10);
    expect(t.calls[0]!.opts).toMatchObject({ width: 1500, height: 200, domain: '', clipboard: true, audio: true });
  });
});

describe('画面', () => {
  async function connected() {
    const t = setup(scripted(() => 'ok', { width: 4, height: 2 }));
    const id = t.open();
    t.start(id, { width: 4, height: 2 });
    await flush(10);
    const ctl = t.manager.rdp(id)!;
    return { t, id, ctl, rec: t.calls[0]! };
  }

  it('画面交给视图并回执；视图后挂上时先补一整幅，指针也补上', async () => {
    const { ctl, rec } = await connected();
    const a = recordingView();
    ctl.setView(a.view);
    rec.handlers.onFrame(1, 0, 2, 1, new Uint8ClampedArray(8).fill(7));
    expect(a.frames.at(-1)).toEqual({ x: 1, y: 0, w: 2, h: 1, first: 7 });
    expect(rec.acks).toEqual([8]);

    ctl.setView(null);
    // 没有视图时照样收下、回执
    rec.handlers.onFrame(0, 1, 1, 1, new Uint8ClampedArray(4).fill(9));
    rec.handlers.onPointer({ kind: 'hidden' });
    expect(rec.acks).toEqual([8, 4]);

    const b = recordingView();
    ctl.setView(b.view);
    expect(b.resized).toEqual([[4, 2]]);
    expect(b.frames).toEqual([{ x: 0, y: 0, w: 4, h: 2, first: 0 }]);
    expect(b.pointers).toEqual([{ kind: 'hidden' }]);
  });

  it('视图在连接之前挂上：连上时告诉它远程画面多大，补一整幅', async () => {
    const t = setup(scripted(() => 'ok', { width: 4, height: 2 }));
    const id = t.open();
    const ctl = t.manager.rdp(id)!;
    const v = recordingView();
    ctl.setView(v.view);
    expect(v.resized).toEqual([]);
    expect(v.frames).toEqual([]);
    t.start(id, { width: 4, height: 2 });
    await flush(10);
    expect(v.resized).toEqual([[4, 2]]);
    expect(v.frames).toEqual([{ x: 0, y: 0, w: 4, h: 2, first: 0 }]);
  });

  it('切回这个标签时再调 start：跟随窗口大小时按新的画面区域改分辨率，不重新连接', async () => {
    const { t, ctl, rec } = await connected();
    ctl.start({ width: 900, height: 600 });
    await flush(300);
    expect(rec.resized).toEqual([[900, 600, 100]]);
    expect(t.calls).toHaveLength(1);
  });

  it('远程分辨率变了：更新状态，告诉视图后补一整幅', async () => {
    const { t, id, ctl, rec } = await connected();
    const v = recordingView();
    ctl.setView(v.view);
    rec.handlers.onResized(6, 3);
    expect(t.info(id).rdp).toMatchObject({ width: 6, height: 3 });
    // 挂上时先告诉一次当时的大小
    expect(v.resized).toEqual([
      [4, 2],
      [6, 3],
    ]);
    expect(v.frames.at(-1)).toMatchObject({ x: 0, y: 0, w: 6, h: 3 });
  });

  it('跟随窗口大小：画面区域变了 250 毫秒后才请求改分辨率，只发最后一次；没变不发', async () => {
    const { ctl, rec } = await connected();
    ctl.resize(1000, 700);
    ctl.resize(1201, 801);
    await flush(249);
    expect(rec.resized).toEqual([]);
    await flush(1);
    expect(rec.resized).toEqual([[1200, 801, 100]]);
    rec.handlers.onResized(1200, 801);
    ctl.resize(1200, 801);
    await flush(300);
    expect(rec.resized).toHaveLength(1);
  });

  it('缩放以适应窗口、原始大小：不改远程分辨率；切回跟随窗口时按最后的画面区域改', async () => {
    const { t, id, ctl, rec } = await connected();
    ctl.setDisplay('fit');
    expect(t.info(id).rdp!.display).toBe('fit');
    ctl.resize(1000, 700);
    await flush(300);
    expect(rec.resized).toEqual([]);
    ctl.setDisplay('original');
    ctl.setDisplay('follow');
    await flush(300);
    expect(rec.resized).toEqual([[1000, 700, 100]]);
  });
});

/** 连接清单里的一条远程桌面记录 */
function rdpRecord(id: string, rdp: Partial<typeof DEFAULT_RDP>): ServerRecord {
  return {
    id,
    parentId: null,
    name: id,
    host: 'win-test',
    port: 3389,
    user: 'admin',
    note: '',
    proto: 'rdp',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: DEFAULT_ADVANCED,
    forwards: [],
    rdp: { ...DEFAULT_RDP, ...rdp },
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    lastConnectedAt: null,
  };
}

describe('屏幕缩放比例', () => {
  it('devicePixelRatio × 100 取整；量不到时按 100', () => {
    expect(rdpScale(1)).toBe(100);
    expect(rdpScale(2)).toBe(200);
    expect(rdpScale(1.25)).toBe(125);
    expect(rdpScale(1.3333)).toBe(133);
    expect(rdpScale(0.9)).toBe(90);
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY]) expect(rdpScale(bad)).toBe(100);
  });

  it('跟随窗口大小：连接时带上当前比例', async () => {
    const screen = { dpr: 2 };
    const t = setup(scripted(() => 'ok'), screen);
    const id = t.open();
    t.start(id, { width: 2560, height: 1600 });
    await flush(10);
    expect(t.calls[0]!.opts).toMatchObject({ width: 2560, height: 1600, scale: 200 });
  });

  it('固定分辨率连接时按 100%；切到跟随窗口大小后随调分辨率补上本机比例', async () => {
    hostsStore.set({ version: 1, folders: [], servers: [rdpRecord('srvF', { size: 'fixed', width: 1920, height: 1080 })] });
    const screen = { dpr: 2 };
    const t = setup(scripted(() => 'ok', { width: 1920, height: 1080 }), screen);
    const id = t.open({ serverId: 'srvF' });
    t.start(id, { width: 2560, height: 1600 });
    await flush(10);
    expect(t.calls[0]!.opts).toMatchObject({ width: 1920, height: 1080, scale: 100 });
    const ctl = t.manager.rdp(id)!;
    ctl.setDisplay('follow');
    await flush(300);
    expect(t.calls[0]!.resized).toEqual([[2560, 1600, 200]]);
  });

  it('调分辨率带上当时的比例；大小没变、比例变了（拖到另一块屏幕）也重新调，都没变不发', async () => {
    const screen = { dpr: 1 };
    const t = setup(scripted(() => 'ok', { width: 1280, height: 720 }), screen);
    const id = t.open();
    t.start(id, { width: 1280, height: 720 });
    await flush(10);
    const ctl = t.manager.rdp(id)!;
    const rec = t.calls[0]!;
    expect(rec.opts.scale).toBe(100);

    // 大小、比例都没变：不发
    ctl.resize(1280, 720);
    await flush(300);
    expect(rec.resized).toEqual([]);

    // 拖到 Retina 屏上：画面区域（物理像素）翻倍，比例 200
    screen.dpr = 2;
    ctl.resize(2560, 1440);
    await flush(300);
    expect(rec.resized).toEqual([[2560, 1440, 200]]);
    rec.handlers.onResized(2560, 1440);

    // 只改比例（比如系统缩放从 200% 改到 150%，视图量到的物理像素没变）：也要重新调
    screen.dpr = 1.5;
    ctl.resize(2560, 1440);
    await flush(300);
    expect(rec.resized).toEqual([
      [2560, 1440, 200],
      [2560, 1440, 150],
    ]);
    ctl.resize(2560, 1440);
    await flush(300);
    expect(rec.resized).toHaveLength(2);
  });

  it('重连时按重连那一刻的比例连', async () => {
    const screen = { dpr: 1 };
    const t = setup(scripted(() => 'ok'), screen);
    const id = t.open();
    t.start(id);
    await flush(10);
    expect(t.calls[0]!.opts.scale).toBe(100);
    screen.dpr = 2;
    t.calls[0]!.handlers.onExit({ kind: 'network', message: null });
    await until(() => t.calls.length === 2, 1100);
    expect(t.calls[1]!.opts.scale).toBe(200);
  });
});

describe('键盘', () => {
  async function connected() {
    const t = setup(scripted(() => 'ok'));
    const id = t.open();
    t.start(id);
    await flush(10);
    return { ctl: t.manager.rdp(id)!, rec: t.calls[0]! };
  }
  const ev = (code: string, key: string, type: 'keydown' | 'keyup', mods: Partial<{ meta: boolean; ctrl: boolean; shift: boolean; alt: boolean }> = {}) => ({
    code,
    key,
    type,
    repeat: false,
    metaKey: !!mods.meta,
    ctrlKey: !!mods.ctrl,
    altKey: !!mods.alt,
    shiftKey: !!mods.shift,
  });

  it('⌘ 当作 Ctrl 发；⌘W 留给应用，不发；收下的键返回 true 让视图拦下默认动作', async () => {
    const { ctl, rec } = await connected();
    expect(ctl.key(ev('MetaLeft', 'Meta', 'keydown', { meta: true }))).toBe(true);
    expect(ctl.key(ev('KeyW', 'w', 'keydown', { meta: true }))).toBe(false);
    expect(ctl.key(ev('KeyC', 'c', 'keydown', { meta: true }))).toBe(true);
    expect(ctl.key(ev('MetaLeft', 'Meta', 'keyup'))).toBe(true);
    expect(rec.input).toEqual([
      [{ t: 'key', code: 'ControlLeft', down: true }],
      [{ t: 'key', code: 'KeyC', down: true }],
      [
        { t: 'key', code: 'KeyC', down: false },
        { t: 'key', code: 'ControlLeft', down: false },
      ],
    ]);
  });

  it('视图摘下（切标签）或失去焦点时松开所有键', async () => {
    const { ctl, rec } = await connected();
    ctl.setView(recordingView().view);
    ctl.setView(null);
    ctl.releaseAll();
    expect(rec.input).toEqual([[{ t: 'releaseAll' }], [{ t: 'releaseAll' }]]);
  });

  it('Ctrl+Alt+Del 发一整组按下松开', async () => {
    const { ctl, rec } = await connected();
    ctl.sendCtrlAltDel();
    expect(rec.input).toEqual([
      [
        { t: 'key', code: 'ControlLeft', down: true },
        { t: 'key', code: 'AltLeft', down: true },
        { t: 'key', code: 'Delete', down: true },
        { t: 'key', code: 'Delete', down: false },
        { t: 'key', code: 'AltLeft', down: false },
        { t: 'key', code: 'ControlLeft', down: false },
      ],
    ]);
  });

  it('没连上时按键、鼠标都不发', async () => {
    const t = setup(scripted(() => 'hang'));
    const id = t.open();
    const ctl = t.manager.rdp(id)!;
    expect(ctl.key(ev('KeyA', 'a', 'keydown'))).toBe(false);
    ctl.input([{ t: 'move', x: 1, y: 1 }]);
    ctl.sendCtrlAltDel();
    t.start(id);
    await flush(10);
    expect(t.calls[0]!.input).toEqual([]);
  });
});

describe('以键盘方式输入剪贴板文字', () => {
  it('超过 1000 个字符、空的：不发，直接返回原因；其余交给后端', async () => {
    const t = setup(scripted(() => 'ok'));
    const id = t.open();
    t.start(id);
    await flush(10);
    const ctl = t.manager.rdp(id)!;
    expect(ctl.typeText('字'.repeat(1001))).toBe('tooLong');
    expect(ctl.typeText('')).toBe('empty');
    expect(ctl.typeText('字'.repeat(1000))).toBeNull();
    expect(t.calls[0]!.typed).toEqual(['字'.repeat(1000)]);
    expect(TYPE_TEXT_ERRORS).toEqual({ tooLong: '剪贴板文字超过 1000 个字符，未输入', empty: '剪贴板中没有文字' });
  });

  it('后端拒绝时告诉视图', async () => {
    const t = setup(scripted(() => 'ok'));
    const id = t.open();
    t.start(id);
    await flush(10);
    const v = recordingView();
    t.manager.rdp(id)!.setView(v.view);
    t.calls[0]!.handlers.onTypeTextError('tooLong');
    expect(v.typeErrors).toEqual(['tooLong']);
  });
});

describe('剪贴板', () => {
  async function connected(clipboard = true) {
    if (!clipboard) {
      const record: ServerRecord = {
        id: 'srvC',
        parentId: null,
        name: 'w',
        host: 'w',
        port: 3389,
        user: 'a',
        note: '',
        proto: 'rdp',
        auth: 'password',
        keyId: null,
        keyLabel: null,
        advanced: DEFAULT_ADVANCED,
        forwards: [],
        rdp: { ...DEFAULT_RDP, clipboard: false },
        createdAt: 0,
        updatedAt: 0,
        deletedAt: null,
        lastConnectedAt: null,
      };
      hostsStore.set({ version: 1, folders: [], servers: [record] });
    }
    const t = setup(scripted(() => 'ok'));
    const id = t.open(clipboard ? {} : { serverId: 'srvC' });
    const ctl = t.manager.rdp(id)!;
    const v = recordingView();
    ctl.setView(v.view);
    // 视图挂上时读到的本机剪贴板，当作连接时的内容
    ctl.localClipboard('连接前复制的');
    t.start(id);
    await flush(10);
    return { t, id, ctl, v, rec: t.calls[0]! };
  }

  it('连接前就有的内容不推；之后本机复制的推过去', async () => {
    const { ctl, rec } = await connected();
    ctl.localClipboard('连接前复制的');
    expect(rec.clipboard).toEqual([]);
    ctl.localClipboard('ipconfig');
    expect(rec.clipboard).toEqual(['ipconfig']);
  });

  it('Windows 复制的写进本机，再读到时不传回去；写失败时原来的内容也不传回去', async () => {
    const { ctl, v, rec } = await connected();
    rec.handlers.onClipboard('来自 Windows');
    await flush(0);
    expect(v.written).toEqual(['来自 Windows']);
    ctl.localClipboard('来自 Windows');
    expect(rec.clipboard).toEqual([]);

    v.failWrites();
    rec.handlers.onClipboard('第二段');
    await flush(0);
    ctl.localClipboard('来自 Windows');
    expect(rec.clipboard).toEqual([]);
  });

  it('关掉「与本机共享文字」时两个方向都不传', async () => {
    const { ctl, v, rec } = await connected(false);
    expect(rec.opts.clipboard).toBe(false);
    rec.handlers.onClipboard('来自 Windows');
    await flush(0);
    expect(v.written).toEqual([]);
    ctl.localClipboard('新复制的');
    expect(rec.clipboard).toEqual([]);
  });

  it('断开时读到的本机剪贴板不推也不记，重连后再读到时推', async () => {
    const { t, id, ctl } = await connected();
    t.manager.disconnect(id);
    ctl.localClipboard('断开时复制的');
    t.manager.reconnect(id);
    await flush(10);
    const rec = t.calls[1]!;
    ctl.localClipboard('断开时复制的');
    expect(rec.clipboard).toEqual(['断开时复制的']);
  });
});
