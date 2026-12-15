import type { Terminal } from '@xterm/xterm';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import type { ConnectOptions, FileEntry, MonitorSnapshot, SecretStore, ShellHandlers, SshBackend, SshSession, SystemInfo } from '../../types';
import { AI_TIMING, AiMoved } from '../ai-shell';
import { parseOsc7, parseTitle, resolveTitlePath, sameHost, SessionManager, type OpenSessionOptions } from '../session-manager';
import { DEFAULT_ADVANCED, hostsStore, updateServer, type ServerRecord } from '../hosts-store';
import { decodePack, encodePack, MOVE_BLOCK_TEXT, type SessionPack } from '../session-move';

// openSession 要建一个放 xterm 的 div；node 里没有 DOM，给一个够用的假的（不调 attach，xterm 不 open）
beforeAll(() => {
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ className: '', isConnected: false, clientWidth: 0, clientHeight: 0, remove() {} }),
  };
});

/** 内核在不带密码试过、服务器要密码时的报错（只有这一种会弹框要密码） */
const AUTH_FAILED = '认证失败：服务器要求输入密码';

function memorySecrets(): SecretStore {
  const data = new Map<string, string>();
  return {
    available: true,
    get: async (id) => data.get(id) ?? null,
    set: async (id, v) => void data.set(id, v),
    remove: async (id) => void data.delete(id),
  };
}

interface FakeSession extends SshSession {
  emit(s: MonitorSnapshot): void;
  exit(code: number | null, reason: string | null): void;
  sysInfo: Promise<SystemInfo>;
}

/** 假连接：只实现会话层用到的几样 */
function fakeSession(handlers: ShellHandlers): FakeSession {
  let onSnapshot: ((s: MonitorSnapshot) => void) | null = null;
  const session = {
    hostKeyFingerprint: 'SHA256:test',
    write() {},
    ack() {},
    resize() {},
    close() {},
    watchMonitor(cb: (s: MonitorSnapshot) => void) {
      onSnapshot = cb;
      return () => {
        onSnapshot = null;
      };
    },
    setMonitorDetail() {},
    sysInfo: new Promise<SystemInfo>(() => {}),
    systemInfo() {
      return session.sysInfo;
    },
    homeDir: () => Promise.reject(new Error('测试里不列目录')),
    emit: (s: MonitorSnapshot) => onSnapshot?.(s),
    exit: (code: number | null, reason: string | null) => handlers.onExit(code, reason),
  };
  return session as unknown as FakeSession;
}

/** connect 按 script 决定这一次连上（返回 'ok'）、报错（返回错误文字）还是一直等着（'hang'） */
function setup(script: (opts: ConnectOptions, n: number) => 'ok' | 'hang' | string) {
  const calls: ConnectOptions[] = [];
  const sessions: FakeSession[] = [];
  const backend = {
    secrets: memorySecrets(),
    async connect(opts: ConnectOptions, handlers: ShellHandlers): Promise<SshSession> {
      calls.push(opts);
      const r = script(opts, calls.length);
      if (r === 'hang') return new Promise(() => {});
      if (r !== 'ok') throw new Error(r);
      const s = fakeSession(handlers);
      sessions.push(s);
      return s;
    },
  } as unknown as SshBackend;
  const manager = new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false });
  const internals = manager as unknown as {
    connect(entry: unknown): Promise<void>;
    entries: Map<string, { term: Terminal }>;
  };
  const open = (opts: Partial<OpenSessionOptions> = {}) => {
    const id = manager.openSession({
      serverId: null,
      name: 'web',
      host: 'web.example',
      port: 22,
      user: 'deploy',
      auth: { type: 'password', password: '' },
      ...opts,
    });
    // 真界面里是终端第一次显示（attach）时开始连
    void internals.connect(internals.entries.get(id));
    return id;
  };
  const info = (id: string) => manager.getSnapshot().tabs.find((t) => t.id === id)!.session!;
  const term = (id: string) => internals.entries.get(id)!.term;
  return { manager, calls, sessions, open, info, term };
}

const settle = () => new Promise((r) => setTimeout(r, 5));
/** 往终端里写一段远端输出，等 xterm 解析完 */
const feed = (term: Terminal, data: string) => new Promise<void>((r) => term.write(data, r));

function snapshot(): MonitorSnapshot {
  return {
    supported: true,
    uptimeSecs: 1,
    load: [0, 0, 0],
    cpuPercent: 1,
    cpuCores: 1,
    memTotal: 1,
    memUsed: 1,
    swapTotal: 0,
    swapUsed: 0,
    net: [],
    procs: [],
    disks: [],
    latencyMs: 1,
  } as unknown as MonitorSnapshot;
}

describe('SessionManager 密码', () => {
  it('输过一次密码仍然认证失败：报错停下，不再接着问；重连时可以再问', async () => {
    const t = setup(() => AUTH_FAILED);
    let asked = 0;
    t.manager.setPasswordPrompt(async () => {
      asked++;
      return 'wrong';
    });
    const id = t.open();
    await settle();
    expect(asked).toBe(1);
    expect(t.calls.map((c) => c.auth)).toEqual([
      { type: 'password', password: '' },
      { type: 'password', password: 'wrong' },
    ]);
    expect(t.info(id).status).toBe('error');
    expect(t.info(id).error).toBe(AUTH_FAILED);

    // 重连不沿用输错的密码：先不带密码试，服务器要密码时再问
    t.manager.reconnect(id);
    await settle();
    expect(asked).toBe(2);
    expect(t.calls[2]?.auth).toEqual({ type: 'password', password: '' });
  });

  it('密码框里直接回车（空密码）也只问一次', async () => {
    const t = setup(() => AUTH_FAILED);
    let asked = 0;
    t.manager.setPasswordPrompt(async () => {
      asked++;
      return '';
    });
    const id = t.open();
    await settle();
    expect(asked).toBe(1);
    expect(t.info(id).status).toBe('error');
  });

  it('取消输入密码：记成“取消”，不是断开；再连时清掉', async () => {
    const t = setup((_, n) => (n === 1 ? AUTH_FAILED : 'hang'));
    t.manager.setPasswordPrompt(async () => null);
    const id = t.open();
    await settle();
    expect(t.info(id)).toMatchObject({ status: 'closed', cancelled: true, error: '连接已取消' });
    t.manager.reconnect(id);
    expect(t.info(id)).toMatchObject({ status: 'connecting', cancelled: false });
  });
});

describe('SessionManager 按回车键重连', () => {
  it('断开后按回车键要求重连；连按、其他键都不重复要', async () => {
    const t = setup(() => '连接超时：服务器无响应');
    let release: () => void = () => {};
    let requests = 0;
    t.manager.setReconnectRequest(() => {
      requests++;
      return new Promise<void>((r) => {
        release = r;
      });
    });
    const id = t.open();
    await settle();
    expect(t.info(id).status).toBe('error');
    t.term(id).input('a', true);
    expect(requests).toBe(0);
    t.term(id).input('\r', true);
    t.term(id).input('\r', true);
    await settle();
    expect(requests).toBe(1);
    // 上一次重连流程走完（比如取消了选私钥），再按回车可以再要
    release();
    await settle();
    t.term(id).input('\r', true);
    await settle();
    expect(requests).toBe(2);
  });

  it('连接中、已连接时回车照常发给服务器，不重连', async () => {
    const t = setup((_, n) => (n === 1 ? 'hang' : 'ok'));
    let requests = 0;
    t.manager.setReconnectRequest(() => void requests++);
    const connecting = t.open();
    await settle();
    t.term(connecting).input('\r', true);
    const connected = t.open();
    await settle();
    expect(t.info(connected).status).toBe('connected');
    t.term(connected).input('\r', true);
    await settle();
    expect(requests).toBe(0);
  });
});

describe('SessionManager 重连前后的数据', () => {
  it('重连失败时监控数据还在，重连成功后才清', async () => {
    const t = setup((_, n) => (n === 2 ? '连接超时：服务器无响应' : 'ok'));
    const id = t.open();
    await settle();
    t.sessions[0]!.emit(snapshot());
    const monitor = t.manager.getMonitor(id)!;
    expect(monitor.get().snapshot).not.toBeNull();
    t.manager.disconnect(id);
    t.manager.reconnect(id);
    await settle();
    expect(t.info(id).status).toBe('error');
    expect(monitor.get().snapshot).not.toBeNull();
    t.manager.reconnect(id);
    await settle();
    expect(t.info(id).status).toBe('connected');
    expect(monitor.get().snapshot).toBeNull();
  });

  it('系统信息正在读取时断开：不再一直显示“正在读取”', async () => {
    const t = setup(() => 'ok');
    const id = t.open();
    await settle();
    t.manager.loadSystemInfo(id);
    expect(t.manager.getSystemInfo(id)!.get().status).toBe('loading');
    t.manager.disconnect(id);
    expect(t.manager.getSystemInfo(id)!.get().status).toBe('idle');
  });

  it('命令栏草稿每个会话一份', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    t.manager.setDraft(a, 'ls -la');
    expect(t.manager.getDraft(b)).toBe('');
    expect(t.manager.getDraft(a)).toBe('ls -la');
  });
});

describe('SessionManager 取消连接', () => {
  it('关掉还在连接的标签：让后端放弃这次连接', async () => {
    const t = setup(() => 'hang');
    const id = t.open({ auth: { type: 'password', password: 'x' } });
    await settle();
    const signal = t.calls[0]!.signal!;
    expect(signal.aborted).toBe(false);
    t.manager.closeTab(id);
    expect(signal.aborted).toBe(true);
  });

  it('连上以后关标签不再 abort（连接交给会话自己关）', async () => {
    const t = setup(() => 'ok');
    const id = t.open({ auth: { type: 'password', password: 'x' } });
    await settle();
    const signal = t.calls[0]!.signal!;
    t.manager.closeTab(id);
    expect(signal.aborted).toBe(false);
  });
});

describe('SessionManager 跟随终端目录', () => {
  it('OSC 7 里的主机名和登录的那台对不上（终端里又 ssh 到了别处）就不跟', async () => {
    const t = setup(() => 'ok');
    const id = t.open({ host: '203.0.113.5' });
    await settle();
    const term = t.term(id);
    await feed(term, '\x1b]7;file://web-1/srv/app\x07');
    expect(t.info(id).cwd).toBe('/srv/app');
    await feed(term, '\x1b]7;file://db-2/etc\x07');
    expect(t.info(id).cwd).toBe('/srv/app');
    // 短名和全名算同一台
    await feed(term, '\x1b]7;file://web-1.example.com/tmp\x07');
    expect(t.info(id).cwd).toBe('/tmp');
  });

  it('标题里的 ~ 按标题里的用户解析：root 是 /root，别的用户不跟', async () => {
    const t = setup(() => 'ok');
    const id = t.open({ host: 'web-1' });
    await settle();
    const term = t.term(id);
    await feed(term, '\x1b]0;root@web-1: ~/conf\x07');
    expect(t.info(id).cwd).toBe('/root/conf');
    await feed(term, '\x1b]0;postgres@web-1: ~\x07');
    expect(t.info(id).cwd).toBe('/root/conf');
    await feed(term, '\x1b]0;deploy@other: /var/log\x07');
    expect(t.info(id).cwd).toBe('/root/conf');
    await feed(term, '\x1b]0;deploy@web-1: /var/log\x07');
    expect(t.info(id).cwd).toBe('/var/log');
  });
});

describe('从 OSC 7、标题里取目录', () => {
  it('OSC 7 拆出主机名和路径', () => {
    expect(parseOsc7('file://web-1/home/a%20b')).toEqual({ host: 'web-1', path: '/home/a b' });
    expect(parseOsc7('file:///tmp')).toEqual({ host: null, path: '/tmp' });
    expect(parseOsc7('http://x/y')).toBeNull();
  });

  it('标题拆出用户、主机和目录', () => {
    expect(parseTitle('root@web-1: ~')).toEqual({ user: 'root', host: 'web-1', path: '~' });
    expect(parseTitle('deploy@web-1:/var/log')).toEqual({ user: 'deploy', host: 'web-1', path: '/var/log' });
    expect(parseTitle('~/src')).toEqual({ user: null, host: null, path: '~/src' });
    expect(parseTitle('vim /etc/hosts')).toBeNull();
    expect(parseTitle('top')).toBeNull();
  });

  it('~ 按用户解析，拿不准的不猜', () => {
    expect(resolveTitlePath({ user: 'deploy', path: '~/a' }, 'deploy', '/home/deploy')).toBe('/home/deploy/a');
    expect(resolveTitlePath({ user: null, path: '~' }, 'deploy', '/home/deploy')).toBe('/home/deploy');
    expect(resolveTitlePath({ user: 'root', path: '~' }, 'deploy', '/home/deploy')).toBe('/root');
    expect(resolveTitlePath({ user: 'deploy', path: '~root/x' }, 'deploy', '/home/deploy')).toBe('/root/x');
    expect(resolveTitlePath({ user: 'postgres', path: '~' }, 'deploy', '/home/deploy')).toBeNull();
    expect(resolveTitlePath({ user: 'deploy', path: '~' }, 'deploy', null)).toBeNull();
    expect(resolveTitlePath({ user: 'postgres', path: '/var/lib' }, 'deploy', '/home/deploy')).toBe('/var/lib');
  });

  it('主机名比较：不分大小写，短名对全名算同一台，IP 要完全一样', () => {
    expect(sameHost('Web-1', 'web-1')).toBe(true);
    expect(sameHost('web-1', 'web-1.example.com')).toBe(true);
    expect(sameHost('web-1.example.com', 'web-1.other.net')).toBe(false);
    expect(sameHost('web-1', 'web-10')).toBe(false);
    expect(sameHost('10.0.0.5', '10.0.0.50')).toBe(false);
    expect(sameHost('10', '10.0.0.5')).toBe(false);
  });
});

describe('SessionManager 复制会话', () => {
  const options = (m: SessionManager, id: string) =>
    (m as unknown as { entries: Map<string, { options: OpenSessionOptions }> }).entries.get(id)?.options;

  it('新标签放在原会话的组右边，快速连接照原来的连接参数（含输过的密码）', async () => {
    const t = setup((opts) => (opts.auth.type === 'password' && opts.auth.password === '' ? AUTH_FAILED : 'ok'));
    t.manager.setPasswordPrompt(async () => 'typed');
    const a = t.open();
    const b = t.open({ name: 'db', host: 'db.example' });
    await settle();
    const info = t.manager.openInfo(a, 'procs')!;
    t.manager.activate(b);

    const dup = t.manager.duplicateSession(a)!;
    expect(t.manager.getSnapshot().tabs.map((x) => x.id)).toEqual([a, info, dup, b]);
    expect(t.manager.getSnapshot().activeId).toBe(dup);
    expect(t.info(dup)).toMatchObject({ name: 'web', host: 'web.example', status: 'connecting' });
    expect(options(t.manager, dup)?.auth).toEqual({ type: 'password', password: 'typed' });
    // 是另开的一个会话，不进原会话的组
    expect(t.manager.getSnapshot().groups[dup]).toBeUndefined();
  });

  it('给了连接管理器里的设置就照它连；原会话已经关掉时放在最后，没给设置就不开', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    const fresh: OpenSessionOptions = {
      serverId: 'srv',
      name: 'web2',
      host: 'web2.example',
      port: 2222,
      user: 'ops',
      auth: { type: 'password', password: '' },
    };
    const dup = t.manager.duplicateSession(a, fresh)!;
    expect(t.manager.getSnapshot().tabs.map((x) => x.id)).toEqual([a, dup, b]);
    expect(t.info(dup)).toMatchObject({ serverId: 'srv', name: 'web2', port: 2222, user: 'ops' });

    t.manager.closeTab(a);
    expect(t.manager.duplicateSession(a)).toBeNull();
    const late = t.manager.duplicateSession(a, fresh)!;
    expect(t.manager.getSnapshot().tabs.map((x) => x.id)).toEqual([dup, b, late]);
  });
});

describe('SessionManager 并排（docs/specs/split-view.md）', () => {
  const ids = (m: SessionManager) => m.getSnapshot().tabs.map((x) => x.id);

  it('右边那个挪到左边后面，它的信息页跟在左边会话后面；选中的不变，组展开', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open({ name: 'db' });
    const c = t.open({ name: 'api' });
    const ai = t.manager.openInfo(a, 'procs')!;
    const ci = t.manager.openInfo(c, 'net')!;
    t.manager.toggleGroup(c);
    t.manager.activate(b);
    expect(t.manager.pair(a, c)).toBe(true);
    expect(ids(t.manager)).toEqual([a, c, ai, ci, b]);
    expect(t.manager.getSnapshot().pairs).toEqual([{ left: a, right: c, ratio: 0.5 }]);
    expect(t.manager.getSnapshot().activeId).toBe(b);
    expect(t.manager.getSnapshot().groups[c]?.collapsed).toBe(false);
    expect(t.manager.pairOf(c)).toEqual({ left: a, right: c, ratio: 0.5 });
  });

  it('不能并排：同一个、信息页、新标签页、已经在别的并排里', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    const c = t.open();
    const info = t.manager.openInfo(a, 'procs')!;
    const blank = t.manager.openNewTab();
    expect(t.manager.pair(a, a)).toBe(false);
    expect(t.manager.pair(a, info)).toBe(false);
    expect(t.manager.pair(blank, a)).toBe(false);
    expect(t.manager.pair(a, b)).toBe(true);
    expect(t.manager.pair(c, b)).toBe(false);
    expect(t.manager.pair(a, c)).toBe(false);
    expect(t.manager.getSnapshot().pairs).toHaveLength(1);
  });

  it('关掉其中一个：并排作废，选中另一个', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    const c = t.open();
    t.manager.pair(a, b);
    t.manager.activate(a);
    t.manager.closeTab(a);
    expect(t.manager.getSnapshot().pairs).toEqual([]);
    expect(t.manager.getSnapshot().activeId).toBe(b);
    expect(ids(t.manager)).toEqual([b, c]);
  });

  it('左边会话新开信息页、复制会话：右边那个仍紧跟着左边', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    t.manager.pair(a, b);
    const info = t.manager.openInfo(a, 'sysinfo')!;
    expect(ids(t.manager)).toEqual([a, b, info]);
    t.manager.activate(a);
    const dup = t.manager.duplicateSession(a)!;
    expect(ids(t.manager)).toEqual([a, b, info, dup]);
    expect(t.manager.getSnapshot().pairs).toEqual([{ left: a, right: b, ratio: 0.5 }]);
  });

  it('交换左右、调宽度（限在 5%～95%）、取消并排', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    t.manager.pair(a, b, 0.3);
    t.manager.swapPair(a);
    expect(ids(t.manager)).toEqual([b, a]);
    expect(t.manager.getSnapshot().pairs).toEqual([{ left: b, right: a, ratio: 0.7 }]);
    t.manager.setPairRatio(a, 2);
    expect(t.manager.pairOf(a)?.ratio).toBe(0.95);
    t.manager.unpair(b);
    expect(t.manager.getSnapshot().pairs).toEqual([]);
    expect(ids(t.manager)).toEqual([b, a]);
  });

  it('关掉或移走当前那块（右边也一样）：另一块占满', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    const c = t.open();
    t.manager.openInfo(a, 'procs');
    t.manager.pair(a, b);
    t.manager.activate(b);
    t.manager.closeTab(b);
    expect(t.manager.getSnapshot().activeId).toBe(a);
    expect(ids(t.manager)).toContain(c);
  });

  it('取消并排：两个组各自连回一起；之后小窗放回也插不进组里', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    const ai = t.manager.openInfo(a, 'procs')!;
    const bi = t.manager.openInfo(b, 'net')!;
    t.manager.pair(a, b);
    expect(ids(t.manager)).toEqual([a, b, ai, bi]);
    t.manager.unpair(a);
    expect(ids(t.manager)).toEqual([a, ai, b, bi]);
  });

  it('复制并排中的会话：新标签放在这一对（连同两边的信息页）后面', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    const ai = t.manager.openInfo(a, 'procs')!;
    const bi = t.manager.openInfo(b, 'net')!;
    t.manager.pair(a, b);
    const dupA = t.manager.duplicateSession(a)!;
    expect(ids(t.manager)).toEqual([a, b, ai, bi, dupA]);
    t.manager.closeTab(dupA);
    t.manager.closeTab(bi);
    const dupB = t.manager.duplicateSession(b)!;
    expect(ids(t.manager)).toEqual([a, b, ai, dupB]);
  });

  it('收起当前左边会话的组：选中右边的终端，不是它的信息页', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    t.manager.openInfo(a, 'procs');
    t.manager.openInfo(b, 'net');
    t.manager.pair(a, b);
    t.manager.activate(a);
    t.manager.toggleGroup(a);
    expect(t.manager.getSnapshot().activeId).toBe(b);
  });

  it('收起并排中会话的标签组：先取消并排', () => {
    const t = setup(() => 'hang');
    const a = t.open();
    const b = t.open();
    t.manager.openInfo(b, 'procs');
    t.manager.pair(a, b);
    t.manager.toggleGroup(b);
    expect(t.manager.getSnapshot().pairs).toEqual([]);
    expect(t.manager.getSnapshot().groups[b]?.collapsed).toBe(true);
  });
});

describe('SessionManager 二次验证、私钥 + 密码、高级设置', () => {
  /** connect 交给 script：可以先经 opts.onKeyboardInteractive 问用户，再决定连上（'ok'）还是报错（返回错误文字） */
  function setupAsync(script: (opts: ConnectOptions, n: number) => Promise<string>) {
    const calls: ConnectOptions[] = [];
    const backend = {
      secrets: memorySecrets(),
      async connect(opts: ConnectOptions, handlers: ShellHandlers): Promise<SshSession> {
        calls.push(opts);
        const r = await script(opts, calls.length);
        if (r !== 'ok') throw new Error(r);
        return fakeSession(handlers);
      },
    } as unknown as SshBackend;
    const manager = new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false });
    const internals = manager as unknown as { connect(entry: unknown): Promise<void>; entries: Map<string, unknown> };
    const open = (opts: Partial<OpenSessionOptions> = {}) => {
      const id = manager.openSession({
        serverId: null,
        name: 'web',
        host: 'web.example',
        port: 22,
        user: 'deploy',
        auth: { type: 'password', password: 'pw' },
        ...opts,
      });
      void internals.connect(internals.entries.get(id));
      return id;
    };
    const info = (id: string) => manager.getSnapshot().tabs.find((t) => t.id === id)!.session!;
    return { manager, calls, open, info };
  }

  const CODE_REQUEST = { name: '\x1b[31mLogin', instructions: '', prompts: [{ prompt: 'Verification code: ', echo: false }] };

  /** 照内核：问一次验证码，123456 连上，取消报「已取消验证」，别的报验证信息不正确 */
  const askCode = async (opts: ConnectOptions) => {
    const answers = await opts.onKeyboardInteractive!(CODE_REQUEST);
    if (answers === null) return '已取消验证';
    return answers[0] === '123456' ? 'ok' : '认证失败：验证信息不正确';
  };

  it('问验证码时标签保持“正在连接”，弹框拿到的是清理过的提问；答对连上，弹框的 signal 随之中止', async () => {
    const t = setupAsync(askCode);
    let seen: { target: { host: string; user: string }; req: { name: string }; signal: AbortSignal } | null = null;
    let answer: (v: string[] | null) => void = () => {};
    t.manager.setKeyboardInteractivePrompt((target, req, signal) => {
      seen = { target, req, signal };
      return new Promise((r) => {
        answer = r;
      });
    });
    const id = t.open();
    await settle();
    expect(t.info(id).status).toBe('connecting');
    expect(seen!.target).toMatchObject({ host: 'web.example', user: 'deploy' });
    expect(seen!.req.name).toBe('[31mLogin');
    expect(seen!.signal.aborted).toBe(false);
    answer(['123456']);
    await settle();
    expect(t.info(id).status).toBe('connected');
    expect(seen!.signal.aborted).toBe(true);
  });

  it('点了取消：记成“取消”；验证码答错：报错，不当成要密码', async () => {
    const t = setupAsync(askCode);
    let asked = 0;
    t.manager.setPasswordPrompt(async () => {
      asked++;
      return 'pw';
    });
    t.manager.setKeyboardInteractivePrompt(async () => null);
    const cancelled = t.open({ auth: { type: 'password', password: '' } });
    await settle();
    expect(t.info(cancelled)).toMatchObject({ status: 'closed', cancelled: true, error: '连接已取消' });

    t.manager.setKeyboardInteractivePrompt(async () => ['000000']);
    const wrong = t.open({ auth: { type: 'password', password: '' } });
    await settle();
    expect(t.info(wrong)).toMatchObject({ status: 'error', error: '认证失败：验证信息不正确' });
    expect(asked).toBe(0);
  });

  it('连接先结束了（超时、标签关掉）：弹框的 signal 中止', async () => {
    const signals: AbortSignal[] = [];
    const t = setupAsync(async (opts, n) => {
      void opts.onKeyboardInteractive!(CODE_REQUEST);
      await Promise.resolve();
      return n === 1 ? '2 分钟内未输入验证信息，已取消连接' : new Promise<string>(() => {});
    });
    t.manager.setKeyboardInteractivePrompt((_, __, signal) => {
      signals.push(signal);
      return new Promise(() => {});
    });
    const timedOut = t.open();
    await settle();
    expect(signals[0]!.aborted).toBe(true);
    expect(t.info(timedOut)).toMatchObject({ status: 'error', cancelled: false });

    const closing = t.open();
    await settle();
    expect(signals[1]!.aborted).toBe(false);
    t.manager.closeTab(closing);
    expect(signals[1]!.aborted).toBe(true);
  });

  it('私钥过了、服务器还要密码：问一次密码，带着私钥和密码重连；密码不对报错停下，重连时再问', async () => {
    const t = setupAsync(async (opts) => {
      if (opts.auth.type !== 'key') return '应是私钥认证';
      if (!opts.auth.password) return '私钥已通过验证，服务器还要求输入密码';
      return opts.auth.password === 'second' ? 'ok' : '认证失败：用户名或密码不正确';
    });
    const typed = ['second', 'wrong', 'second'];
    let asked = 0;
    t.manager.setPasswordPrompt(async () => typed[asked++] ?? null);
    const ok = t.open({ auth: { type: 'key', privateKey: 'PEM' } });
    await settle();
    expect(t.info(ok).status).toBe('connected');
    expect(t.calls[1]!.auth).toEqual({ type: 'key', privateKey: 'PEM', password: 'second' });

    const bad = t.open({ auth: { type: 'key', privateKey: 'PEM' } });
    await settle();
    expect(asked).toBe(2);
    expect(t.info(bad)).toMatchObject({ status: 'error', error: '认证失败：用户名或密码不正确' });
    // 输错的密码不留着：重连先只带私钥，服务器要密码时再问
    t.manager.reconnect(bad);
    await settle();
    expect(t.calls[4]!.auth).toEqual({ type: 'key', privateKey: 'PEM' });
    expect(asked).toBe(3);
    expect(t.info(bad).status).toBe('connected');
  });

  it('“高级”页的设置按连接清单里的最新值带进连接参数；快速连接用默认值', async () => {
    const record: ServerRecord = {
      id: 'srvA',
      parentId: null,
      name: 'gbk-box',
      host: 'web.example',
      port: 22,
      user: 'deploy',
      note: '',
      proto: 'ssh',
      auth: 'password',
      keyId: null,
      keyLabel: null,
      advanced: { ...DEFAULT_ADVANCED, keepAliveSecs: 0, termType: 'vt100', encoding: 'GBK' },
      forwards: [],
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
      lastConnectedAt: null,
    };
    hostsStore.set({ version: 1, folders: [], servers: [record] });
    const t = setupAsync(async () => 'ok');
    const id = t.open({ serverId: 'srvA' });
    await settle();
    expect(t.calls[0]).toMatchObject({ keepAliveSecs: 0, termType: 'vt100', encoding: 'GBK' });
    expect(t.info(id)).toMatchObject({ termType: 'vt100', encoding: 'GBK' });

    // 在连接管理器里改了设置，重连就按新的连
    updateServer('srvA', { advanced: { ...DEFAULT_ADVANCED, termType: 'xterm' } });
    t.manager.disconnect(id);
    t.manager.reconnect(id);
    await settle();
    expect(t.calls[1]).toMatchObject({ keepAliveSecs: 15, termType: 'xterm', encoding: 'UTF-8' });
    expect(t.info(id)).toMatchObject({ termType: 'xterm', encoding: 'UTF-8' });

    const quick = t.open();
    await settle();
    expect(t.calls[2]).toMatchObject({ keepAliveSecs: 15, termType: 'xterm-256color', encoding: 'UTF-8' });
    expect(t.info(quick).termType).toBe('xterm-256color');
  });
});

describe('SessionManager 终端内容', () => {
  it('换字体、字号：已开的终端跟着换（docs/specs/terminal-font.md）', () => {
    const t = setup(() => 'hang');
    const id = t.open();
    expect(t.term(id).options.fontFamily).toBe('monospace');
    t.manager.applyLook({ theme: {}, fontSize: 14, fontFamily: '"Fira Code", monospace', isLight: false });
    expect(t.term(id).options.fontFamily).toBe('"Fira Code", monospace');
    expect(t.term(id).options.fontSize).toBe(14);
    // 之后新开的终端直接用新字体
    expect(t.term(t.open()).options.fontFamily).toBe('"Fira Code", monospace');
  });

  it('clear 之后之前的内容留在回滚区；全屏程序开着时标记出来，不能清空；清空终端内容只留光标那一行', async () => {
    const t = setup(() => 'ok');
    const id = t.open();
    await settle();
    const term = t.term(id);
    const all = () => {
      const buf = term.buffer.active;
      return Array.from({ length: buf.length }, (_, i) => buf.getLine(i)?.translateToString(true).trimEnd() ?? '').filter(Boolean);
    };
    await feed(term, '$ ls\r\nREADME\r\n$ clear\r\n\x1b[H\x1b[2J\x1b[3J$ ');
    expect(all()).toEqual(['$ ls', 'README', '$ clear', '$']);

    expect(t.info(id).altScreen).toBe(false);
    await feed(term, '\x1b[?1049hhtop');
    expect(t.info(id).altScreen).toBe(true);
    expect(t.manager.clearTerminal(id)).toBe(false);
    await feed(term, '\x1b[?1049l');
    expect(t.info(id).altScreen).toBe(false);

    expect(t.manager.clearTerminal(id)).toBe(true);
    expect(all()).toEqual(['$']);
  });

  it('终端还没显示出来时不粘贴', async () => {
    const t = setup(() => 'ok');
    const id = t.open();
    await settle();
    expect(t.manager.paste(id, 'ls')).toBe(false);
  });
});

// ---------- 标签移到别的窗口（docs/specs/tab-windows.md） ----------

const enc = new TextEncoder();
const dec = new TextDecoder();

/**
 * 后端里的一条连接，两个窗口（两个 SessionManager）共用。detach 之后的输出、结束通知排着，
 * adopt 时按序补发，同桌面端的出口（apps/desktop/src-tauri/src/outlet.rs）
 */
interface Link {
  ref: string;
  handlers: ShellHandlers | null;
  queue: ({ data: Uint8Array } | { exit: [number | null, string | null] })[];
  /** 收到的回执字节数 */
  acked: number;
  written: string[];
  closed: boolean;
  detaches: number;
  /** 设了就卡住 detach，等测试放行 */
  gate: Promise<void> | null;
  monitor: ((s: MonitorSnapshot) => void) | null;
  dirs: Map<string, FileEntry[]>;
  /** AI 标签页：照 bash 回答探测、安装时记下的口令 */
  token: string | null;
  /** 设了就先不回答探测，等测试调 heldProbe */
  holdProbe: boolean;
  heldProbe: (() => void) | null;
  /** 装好钩子以后敲进来的命令怎么答：输出和退出码；null 表示先不结束（测试自己发结束标记） */
  reply: ((line: string) => { out: string; code: number } | null) | null;
}

const dirEntry = (name: string): FileEntry => ({ name, kind: 'dir', size: 4096, mtime: 0, perm: 'drwxr-xr-x', owner: 'root', group: 'root' });

/** 两个窗口共用的假后端。connect 时 fail 不为 null 就报这个错 */
function movable() {
  const links: Link[] = [];
  const adopts: string[] = [];
  const connects: ConnectOptions[] = [];
  const state = { fail: null as string | null };

  const sessionFor = (link: Link): SshSession =>
    ({
      hostKeyFingerprint: 'SHA256:test',
      ref: link.ref,
      write: (d: Uint8Array) => {
        const text = dec.decode(d);
        link.written.push(text);
        answerAi(link, text);
      },
      ack: (n: number) => void (link.acked += n),
      resize() {},
      close: () => void (link.closed = true),
      watchMonitor(cb: (s: MonitorSnapshot) => void) {
        link.monitor = cb;
        return () => {
          if (link.monitor === cb) link.monitor = null;
        };
      },
      setMonitorDetail() {},
      systemInfo: () => new Promise(() => {}),
      homeDir: async () => '/home/me',
      listDir: async (path: string) => link.dirs.get(path) ?? [],
      // 上传一直传不完：看「有传输没完成时不能移」
      upload: () => new Promise(() => {}),
      async detach() {
        link.detaches++;
        await link.gate;
        link.handlers = null;
      },
    }) as unknown as SshSession;

  const backend = {
    secrets: memorySecrets(),
    async connect(opts: ConnectOptions, handlers: ShellHandlers): Promise<SshSession> {
      connects.push(opts);
      if (state.fail) throw new Error(state.fail);
      const link: Link = {
        ref: `b${links.length + 1}`,
        handlers,
        queue: [],
        acked: 0,
        written: [],
        closed: false,
        detaches: 0,
        gate: null,
        monitor: null,
        token: null,
        holdProbe: false,
        heldProbe: null,
        reply: null,
        dirs: new Map([
          ['/', [dirEntry('home'), dirEntry('srv')]],
          ['/home', [dirEntry('me')]],
          ['/home/me', []],
          ['/srv', [dirEntry('app'), dirEntry('logs')]],
          ['/srv/app', [dirEntry('conf')]],
        ]),
      };
      links.push(link);
      return sessionFor(link);
    },
    async adopt(ref: string, _facts: { hostKeyFingerprint: string | null }, handlers: ShellHandlers): Promise<SshSession> {
      adopts.push(ref);
      const link = links.find((l) => l.ref === ref);
      if (!link || link.handlers) throw new Error('会话不在移动中');
      link.handlers = handlers;
      // 排着的按序补发，在兑现之前（桌面端的 Channel 消息可能比 invoke 的回复先到）
      for (const item of link.queue.splice(0)) {
        if ('data' in item) handlers.onData(item.data);
        else handlers.onExit(...item.exit);
      }
      return sessionFor(link);
    },
  } as unknown as SshBackend;

  /** 服务器输出一段：连着窗口就送过去，暂停中就排着 */
  const emit = (link: Link, text: string) => {
    const data = enc.encode(text);
    if (link.handlers) link.handlers.onData(data);
    else link.queue.push({ data });
  };
  const exit = (link: Link, code: number | null, reason: string | null) => {
    if (link.handlers) link.handlers.onExit(code, reason);
    else link.queue.push({ exit: [code, reason] });
  };
  /** AI 标签页的 shell 替身：照 bash 回答探测、安装；装好以后的命令按 link.reply 回显、输出、发提示符标记 */
  function answerAi(link: Link, text: string): void {
    const probe = /7797;([0-9a-f]{16});S;/.exec(text);
    if (probe) {
      link.token = probe[1]!;
      const answer = () => emit(link, `${text}\n\x1b]7797;${link.token};S;/bin/bash\x07$ `);
      if (link.holdProbe) link.heldProbe = answer;
      else answer();
      return;
    }
    if (!link.token) return;
    if (text.includes('__es_p()')) {
      emit(link, `…\r\n${aiPrompt(link, 0)}`);
      return;
    }
    if (!link.reply || !text.endsWith('\r')) return;
    const line = text.slice(0, -1);
    emit(link, `${line}\r\n`);
    const r = link.reply(line);
    if (r) emit(link, `${r.out}${aiPrompt(link, r.code)}`);
  }
  const window = () => new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false });
  const internals = (m: SessionManager) =>
    m as unknown as { connect(entry: unknown): Promise<void>; entries: Map<string, { term: Terminal }> };
  const open = (m: SessionManager, opts: Partial<OpenSessionOptions> = {}, ai?: { client: string }) => {
    const id = m.openSession(
      {
        serverId: null,
        name: 'web',
        host: 'web.example',
        port: 22,
        user: 'deploy',
        auth: { type: 'password', password: 'pw' },
        ...opts,
      },
      null,
      ai ?? null,
    );
    void internals(m).connect(internals(m).entries.get(id));
    return id;
  };
  const term = (m: SessionManager, id: string) => internals(m).entries.get(id)!.term;
  const info = (m: SessionManager, id: string) => m.getSnapshot().tabs.find((t) => t.id === id)!.session!;
  const ids = (m: SessionManager) => m.getSnapshot().tabs.map((t) => t.id);
  return { links, adopts, connects, state, backend, emit, exit, window, open, term, info, ids };
}

/** 提示符标记（钩子模式下 shell 每次显示提示符前发的）加提示符 */
const aiPrompt = (link: Link, code: number) => `\x1b]7797;${link.token};P;${code}\x07$ `;

/** 等条件成立，最多等 ms 毫秒 */
async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('等待超时');
    await new Promise((r) => setTimeout(r, 5));
  }
}

/** 终端缓冲区里的文字，一行一个，去掉末尾的空行 */
function lines(term: Terminal): string[] {
  const buf = term.buffer.active;
  const out = Array.from({ length: buf.length }, (_, i) => buf.getLine(i)?.translateToString(true).trimEnd() ?? '');
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out;
}

describe('SessionManager 移到别的窗口', () => {
  it('export_then_import_keeps_terminal_text：缓冲区文字相同，暂停期间和之后的输出接在后面，不重不缺', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = t.open(a);
    await settle();
    const link = t.links[0]!;
    t.emit(link, 'line1\r\n\x1b[32mgreen\x1b[0m\r\n$ ');
    await settle();
    const before = lines(t.term(a, id));
    expect(before).toEqual(['line1', 'green', '$']);

    const pack = await a.exportSession(id);
    expect(pack).toMatchObject({ kind: 'ssh', ref: link.ref });
    // 搬家途中服务器又输出了一段：排在后端
    t.emit(link, 'ls\r\n');
    const moved = await b.importSession(decodePack(encodePack(pack))!);
    t.emit(link, 'README\r\n$ ');
    await settle();
    expect(lines(t.term(b, moved))).toEqual(['line1', 'green', '$ ls', 'README', '$']);
    expect(t.info(b, moved)).toMatchObject({ status: 'connected', name: 'web', fingerprint: 'SHA256:test' });
    // 接上不是重连
    expect(t.connects).toHaveLength(1);
    expect(t.adopts).toEqual([link.ref]);
    // 新窗口里敲的字发给同一条连接
    t.term(b, moved).input('x', true);
    expect(link.written).toEqual(['x']);
  });

  it('export_waits_for_detach_before_serializing：detach 兑现之前到的输出都在包里，标签那时还在', async () => {
    const t = movable();
    const a = t.window();
    const id = t.open(a);
    await settle();
    const link = t.links[0]!;
    let release!: () => void;
    link.gate = new Promise<void>((r) => (release = r));
    let done = false;
    const exporting = a.exportSession(id).then((p) => {
      done = true;
      return p;
    });
    await settle();
    expect(link.detaches).toBe(1);
    expect(done).toBe(false);
    expect(t.ids(a)).toEqual([id]);
    // 暂停标记之前服务器还在输出
    t.emit(link, 'late output\r\n');
    release();
    const pack = await exporting;
    if (pack.kind !== 'ssh') throw new Error('应是 SSH 的包');
    expect(pack.term.data).toContain('late output');
  });

  it('owner_input_during_detach_moves_with_pack：暂停期间敲的字不发给旧连接（真实后端会丢掉），随包带到新窗口、接上后再发', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = t.open(a);
    await settle();
    const link = t.links[0]!;
    let release!: () => void;
    link.gate = new Promise<void>((r) => (release = r));
    const exporting = a.exportSession(id);
    await until(() => link.detaches === 1);
    t.term(a, id).input('ls -l', true);
    expect(a.sendCommand(id, 'pwd')).toBe(true);
    await settle();
    expect(link.written).toEqual([]);
    release();
    const pack = await exporting;
    if (pack.kind !== 'ssh') throw new Error('应是 SSH 的包');
    expect(pack.input).toBe('ls -lpwd\r');
    expect(link.written).toEqual([]);
    await b.importSession(decodePack(encodePack(pack))!);
    expect(link.written.join('')).toBe('ls -lpwd\r');
  });

  it('owner_input_during_failed_export_is_replayed_in_place：暂停后打包失败，原位接回，暂停期间敲的字照样发出', async () => {
    const t = movable();
    const a = t.window();
    const id = t.open(a);
    await settle();
    const link = t.links[0]!;
    let release!: () => void;
    link.gate = new Promise<void>((r) => (release = r));
    a.getFiles(id)!.exportState = () => {
      throw new Error('打包失败');
    };
    const exporting = a.exportSession(id);
    await until(() => link.detaches === 1);
    t.term(a, id).input('uptime\r', true);
    await settle();
    expect(link.written).toEqual([]);
    release();
    await expect(exporting).rejects.toThrow('打包失败');
    expect(link.written.join('')).toBe('uptime\r');
    // 之后敲的照常发
    t.term(a, id).input('x', true);
    expect(link.written.join('')).toBe('uptime\rx');
  });

  it('export_flushes_pending_acks：搬出前收到 10 KB，搬出后回执总数等于 10 KB', async () => {
    const t = movable();
    const a = t.window();
    const id = t.open(a);
    await settle();
    const link = t.links[0]!;
    for (let i = 0; i < 10; i++) t.emit(link, `${'x'.repeat(1022)}\r\n`);
    await settle();
    // 不足一批，还没回执
    expect(link.acked).toBe(0);
    await a.exportSession(id);
    expect(link.acked).toBe(10 * 1024);
  });

  it('export_does_not_close_backend_session：连接不关，监控停下', async () => {
    const t = movable();
    const a = t.window();
    const id = t.open(a);
    await settle();
    const link = t.links[0]!;
    expect(link.monitor).not.toBeNull();
    await a.exportSession(id);
    expect(link.closed).toBe(false);
    expect(link.monitor).toBeNull();
    // 本窗口不再管它：输出、敲字都和它无关
    expect(a.connected(id)).toBeNull();
  });

  it('export_removes_tab_and_info_tabs：标签连同它的信息页、组一起拿掉', async () => {
    const t = movable();
    const a = t.window();
    const id = t.open(a);
    const other = t.open(a);
    await settle();
    a.openInfo(id, 'procs');
    a.openInfo(id, 'net');
    expect(a.getSnapshot().tabs).toHaveLength(4);
    a.activate(id);
    await a.exportSession(id);
    expect(t.ids(a)).toEqual([other]);
    expect(a.getSnapshot().groups[id]).toBeUndefined();
    expect(a.getSnapshot().activeId).toBe(other);
  });

  it('export_of_last_tab_leaves_new_tab_page：标签拿空了补一个新标签页', async () => {
    const t = movable();
    const a = t.window();
    const id = t.open(a);
    await settle();
    await a.exportSession(id);
    const { tabs, activeId } = a.getSnapshot();
    expect(tabs).toHaveLength(1);
    expect(tabs[0]!.session).toBeNull();
    expect(activeId).toBe(tabs[0]!.id);
  });

  it('import_restores_cwd_draft_monitor_history：文件区目录、展开的文件夹、草稿、监控图历史都跟过去，监控接着采', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = t.open(a);
    await settle();
    const link = t.links[0]!;
    a.setDraft(id, 'tail -f /var/log/syslog');
    for (let i = 0; i < 3; i++) link.monitor!(snapshot());
    const files = a.getFiles(id)!;
    await files.open('/srv/app');
    await settle();
    // 进家目录时 /home 展开过，收起；/srv/app 展开
    await files.toggleNode('/home');
    await files.toggleNode('/srv/app');
    const history = a.getMonitor(id)!.get();
    expect(history.ping).toHaveLength(3);

    const moved = await b.importSession(decodePack(encodePack(await a.exportSession(id)))!);
    await settle();
    expect(b.getDraft(moved)).toBe('tail -f /var/log/syslog');
    expect(b.getMonitor(moved)!.get()).toEqual(history);
    const restored = b.getFiles(moved)!.store.get();
    expect(restored.cwd).toBe('/srv/app');
    const expanded = (path: string) => {
      const walk = (n: typeof restored.root): boolean | undefined =>
        n.path === path ? n.expanded : n.children?.map(walk).find((x) => x !== undefined);
      return walk(restored.root);
    };
    expect(expanded('/home')).toBe(false);
    expect(expanded('/srv')).toBe(true);
    expect(expanded('/srv/app')).toBe(true);
    expect(expanded('/srv/app/conf')).toBe(false);
    // 监控在新窗口重新开始，新的采样接在历史后面
    link.monitor!(snapshot());
    expect(b.getMonitor(moved)!.get().ping).toHaveLength(4);
  });

  it('import_inserts_before_given_tab：插在给的标签前面，不给放最后；选中新标签', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    t.state.fail = '连接超时：服务器无响应';
    const id = t.open(a);
    await settle();
    const pack = await a.exportSession(id);
    const x = b.openNewTab();
    const y = b.openNewTab();
    const first = await b.importSession(pack, y);
    expect(t.ids(b)).toEqual([x, first, y]);
    expect(b.getSnapshot().activeId).toBe(first);
    const last = await b.importSession(pack, null);
    expect(t.ids(b)).toEqual([x, first, y, last]);
    const missing = await b.importSession(pack, 'nope');
    expect(t.ids(b)).toEqual([x, first, y, last, missing]);
  });

  it('import_disconnected_pack_does_not_adopt：没连着的只恢复界面，按回车照常重连', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    t.state.fail = '连接超时：服务器无响应';
    const id = t.open(a);
    await settle();
    expect(t.info(a, id).status).toBe('error');
    const pack = await a.exportSession(id);
    expect(pack.ref).toBeNull();
    const moved = await b.importSession(decodePack(encodePack(pack))!);
    expect(t.adopts).toEqual([]);
    expect(t.info(b, moved)).toMatchObject({ status: 'error', error: '连接超时：服务器无响应' });
    expect(lines(t.term(b, moved)).join('\n')).toContain('连接失败：连接超时：服务器无响应');
    t.state.fail = null;
    let asked = 0;
    b.setReconnectRequest((s) => {
      asked++;
      b.reconnect(s.id);
    });
    t.term(b, moved).input('\r', true);
    await settle();
    expect(asked).toBe(1);
    expect(t.connects).toHaveLength(2);
    expect(t.info(b, moved).status).toBe('connected');
  });

  it('暂停期间连接结束了：接上时补发结束通知，标签显示断开', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = t.open(a);
    await settle();
    const link = t.links[0]!;
    const pack = await a.exportSession(id);
    t.exit(link, null, '服务器断开了连接');
    const moved = await b.importSession(pack);
    await settle();
    expect(t.info(b, moved)).toMatchObject({ status: 'closed', error: '服务器断开了连接' });
    expect(b.connected(moved)).toBeNull();
    expect(link.monitor).toBeNull();
    expect(lines(t.term(b, moved)).join('\n')).toContain('[连接已断开：服务器断开了连接]');
  });

  it('接不上（adopt 报错）：标签留着，状态改成出错，终端里写原因和重连提示', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const id = t.open(a);
    await settle();
    const pack = await a.exportSession(id);
    const moved = await b.importSession({ ...pack, ref: 'gone' });
    expect(t.info(b, moved)).toMatchObject({ status: 'error', error: '会话不在移动中' });
    const text = lines(t.term(b, moved)).join('\n');
    expect(text).toContain('[连接已断开：会话不在移动中]');
    expect(text).toContain('[按回车键重新连接]');
  });

  it('failed_export_step_restores_session_in_place：detach 之后出错，原位接回去，编号不变，再把错抛出去', async () => {
    const t = movable();
    const a = t.window();
    const id = t.open(a);
    const other = t.open(a);
    await settle();
    const link = t.links[0]!;
    t.emit(link, 'hello\r\n$ ');
    await settle();
    a.activate(id);
    a.getFiles(id)!.exportState = () => {
      throw new Error('打包失败');
    };
    await expect(a.exportSession(id)).rejects.toThrow('打包失败');
    expect(t.ids(a)).toEqual([id, other]);
    expect(a.getSnapshot().activeId).toBe(id);
    expect(t.info(a, id).status).toBe('connected');
    expect(t.adopts).toEqual([link.ref]);
    expect(link.closed).toBe(false);
    expect(link.monitor).not.toBeNull();
    t.emit(link, 'world\r\n');
    await settle();
    expect(lines(t.term(a, id))).toEqual(['hello', '$ world']);
    t.term(a, id).input('y', true);
    expect(link.written).toEqual(['y']);
    expect(a.getFiles(id)).not.toBeNull();
  });

  it('export_rejected_when_blocked：正在连接、有传输没完成时不能移，原因照文案表，什么都不动', async () => {
    const t = movable();
    const a = t.window();
    const connecting = a.openSession({ serverId: null, name: 'web', host: 'web.example', port: 22, user: 'deploy', auth: { type: 'password', password: 'pw' } });
    expect(a.moveBlock(connecting)).toBe('connecting');
    await expect(a.exportSession(connecting)).rejects.toThrow(MOVE_BLOCK_TEXT.connecting);

    const id = t.open(a);
    await settle();
    expect(a.moveBlock(id)).toBeNull();
    void a.getFiles(id)!.upload('/home/me', [{ path: 'big.bin', file: new File(['x'], 'big.bin') }]);
    await settle();
    expect(a.moveBlock(id)).toBe('transfer');
    await expect(a.exportSession(id)).rejects.toThrow(MOVE_BLOCK_TEXT.transfer);
    expect(t.links[0]!.detaches).toBe(0);
    expect(t.ids(a)).toContain(id);
    expect(t.info(a, id).status).toBe('connected');
  });
});

describe('SessionManager 移动 AI 标签页', () => {
  // 装钩子要等登录后的输出安静下来；测试里把等待缩短
  const timing = { ...AI_TIMING };
  beforeAll(() => Object.assign(AI_TIMING, { settleQuiet: 20, settleMax: 200, markerWait: 200, quietDone: 100 }));
  afterAll(() => Object.assign(AI_TIMING, timing));

  const AI = { client: 'Claude Code' };
  const commands = (line: string) => (line === 'false' ? { out: '', code: 1 } : line === 'longjob' ? null : { out: `${line} out\r\n`, code: 0 });

  /** 开一个 AI 标签页，等钩子装好 */
  async function aiTab(t: ReturnType<typeof movable>, m: SessionManager) {
    const id = t.open(m, { serverId: 'srv_a' }, AI);
    await settle();
    const link = t.links.at(-1)!;
    link.reply = commands;
    t.emit(link, 'Welcome\r\n$ ');
    await until(() => m.aiShell(id)?.phase === 'ready');
    return { id, link };
  }

  it('ai_session_export_import_keeps_command_log：命令记录、每条的输出搬过去一样，不重新装钩子，下一条命令直接能跑', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const { id, link } = await aiTab(t, a);
    const shell = a.aiShell(id)!;
    expect(shell.mode).toBe('hook');
    for (const cmd of ['echo one', 'echo two', 'false']) expect((await shell.run(cmd, 2000)).kind).toBe('done');
    const before = await shell.listCommands();
    expect(before.map((c) => [c.command, c.exitCode])).toEqual([
      ['echo one', 0],
      ['echo two', 0],
      ['false', 1],
    ]);
    const outputs = await Promise.all(before.map((c) => shell.commandOutput(c.id)));
    const written = link.written.length;

    const pack = await a.exportSession(id);
    if (pack.kind !== 'ssh') throw new Error('应是 SSH 的包');
    expect(pack.ai).toMatchObject({ v: 1, token: shell.token, mode: 'hook', phase: 'ready' });
    const moved = await b.importSession(decodePack(encodePack(pack))!);
    await settle();
    const restored = b.aiShell(moved)!;
    expect(restored.phase).toBe('ready');
    expect(restored.mode).toBe('hook');
    expect(t.info(b, moved).ai).toEqual(AI);
    expect(await restored.listCommands()).toEqual(before);
    expect(await Promise.all(before.map((c) => restored.commandOutput(c.id)))).toEqual(outputs);
    // 钩子还在服务器的 shell 里：不探测、不装
    expect(link.written.slice(written).some((w) => w.includes('7797'))).toBe(false);
    expect(await restored.run('echo three', 2000)).toEqual({ kind: 'done', exitCode: 0, output: ['echo three out'], scrolledOut: false });
    // 原窗口不再有这个 AI 标签页
    expect(a.aiShell(id)).toBeNull();
    expect(a.aiSessionFor('srv_a')).toBeNull();
    expect(b.aiSessionFor('srv_a')?.id).toBe(moved);
  });

  it('ai_session_export_waits_for_hook_install：正在装钩子时先等装完再暂停推送', async () => {
    const t = movable();
    const a = t.window();
    const id = t.open(a, { serverId: 'srv_a' }, AI);
    await settle();
    const link = t.links[0]!;
    link.reply = commands;
    link.holdProbe = true;
    t.emit(link, 'Welcome\r\n$ ');
    await until(() => link.heldProbe !== null);
    expect(a.aiShell(id)!.phase).toBe('probing');
    let done = false;
    const exporting = a.exportSession(id).then((p) => {
      done = true;
      return p;
    });
    await settle();
    expect(done).toBe(false);
    expect(link.detaches).toBe(0);
    link.heldProbe!();
    const pack = await exporting;
    if (pack.kind !== 'ssh') throw new Error('应是 SSH 的包');
    expect(link.detaches).toBe(1);
    expect(pack.ai).toMatchObject({ phase: 'ready', mode: 'hook' });
  });

  it('ai_session_moves_while_command_running：包里带着正在执行的命令，原窗口等着的以「已搬走」结束，新窗口接着等到结果', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const { id, link } = await aiTab(t, a);
    const shell = a.aiShell(id)!;
    const start = await shell.runStart('longjob');
    if (start.kind !== 'started') throw new Error('应已发出');
    t.emit(link, 'part1\r\n');
    await settle();
    const oldWait = shell.runWait(start.run, 5000);
    const pack = await a.exportSession(id);
    await expect(oldWait).rejects.toBeInstanceOf(AiMoved);
    if (pack.kind !== 'ssh') throw new Error('应是 SSH 的包');
    expect(pack.ai?.running?.run).toBe(start.run);
    // 搬家途中又来一段，排在后端
    t.emit(link, 'part2\r\n');
    const moved = await b.importSession(decodePack(encodePack(pack))!);
    const waiting = b.aiShell(moved)!.runWait(start.run, 2000);
    t.emit(link, aiPrompt(link, 0));
    expect(await waiting).toEqual({ kind: 'done', exitCode: 0, output: ['part1', 'part2'], scrolledOut: false });
  });

  it('ai_command_during_detach_is_not_sent：暂停期间 AI 发的命令不写进旧连接、不记成已发出，以「已搬走」结束，到新窗口重发', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const { id, link } = await aiTab(t, a);
    const shell = a.aiShell(id)!;
    let release!: () => void;
    link.gate = new Promise<void>((r) => (release = r));
    const exporting = a.exportSession(id);
    await until(() => link.detaches === 1);
    const before = link.written.length;
    let sent = 0;
    const start = shell.runStart('touch /tmp/x', () => void sent++);
    const typed = shell.input('y');
    await settle();
    release();
    const pack = await exporting;
    await expect(start).rejects.toBeInstanceOf(AiMoved);
    await expect(typed).rejects.toBeInstanceOf(AiMoved);
    expect(sent).toBe(0);
    expect(link.written.slice(before)).toEqual([]);
    if (pack.kind !== 'ssh') throw new Error('应是 SSH 的包');
    expect(pack.ai?.running).toBeNull();
    // 新窗口里重发一遍（总表按 AiMoved 到新位置重试），命令只发这一次
    const moved = await b.importSession(decodePack(encodePack(pack))!);
    expect(await b.aiShell(moved)!.run('touch /tmp/x', 2000, () => void sent++)).toMatchObject({ kind: 'done', exitCode: 0 });
    expect(sent).toBe(1);
    expect(link.written.slice(before)).toEqual(['touch /tmp/x\r']);
  });

  it('ai_export_failure_thaws_waiting_command：暂停期间等着的 AI 命令，打包失败原位接回后在原处照常发出', async () => {
    const t = movable();
    const a = t.window();
    const { id, link } = await aiTab(t, a);
    const shell = a.aiShell(id)!;
    let release!: () => void;
    link.gate = new Promise<void>((r) => (release = r));
    a.getFiles(id)!.exportState = () => {
      throw new Error('打包失败');
    };
    const exporting = a.exportSession(id);
    await until(() => link.detaches === 1);
    const before = link.written.length;
    const start = shell.runStart('echo late');
    await settle();
    release();
    await expect(exporting).rejects.toThrow('打包失败');
    // 原位接回时状态机换成了恢复出来的：等着的以「已搬走」结束，总表到新位置（同一个标签）重试
    await expect(start).rejects.toBeInstanceOf(AiMoved);
    expect(link.written.slice(before)).toEqual([]);
    expect(await a.aiShell(id)!.run('echo late', 2000)).toMatchObject({ kind: 'done', output: ['echo late out'] });
  });

  it('ai_pack_without_state_reinstalls_hook：包里没有状态机而标签是 AI 标签页，接上后重新装钩子', async () => {
    const t = movable();
    const a = t.window();
    const b = t.window();
    const { id, link } = await aiTab(t, a);
    const pack = await a.exportSession(id);
    const written = link.written.length;
    const moved = await b.importSession({ ...pack, ai: null } as SessionPack);
    await until(() => link.written.slice(written).some((w) => /7797;[0-9a-f]{16};S;/.test(w)));
    await until(() => b.aiShell(moved)?.phase === 'ready');
    expect(b.aiShell(moved)!.mode).toBe('hook');
    expect(await b.aiShell(moved)!.run('echo again', 2000)).toMatchObject({ kind: 'done', output: ['echo again out'] });
  });

  it('AI 标签页搬出时打包失败：原位接回，状态机换成恢复出来的，命令记录还在、照常能跑', async () => {
    const t = movable();
    const a = t.window();
    const { id, link } = await aiTab(t, a);
    const shell = a.aiShell(id)!;
    await shell.run('echo one', 2000);
    const before = await shell.listCommands();
    a.getFiles(id)!.exportState = () => {
      throw new Error('打包失败');
    };
    await expect(a.exportSession(id)).rejects.toThrow('打包失败');
    expect(t.info(a, id)).toMatchObject({ status: 'connected', ai: AI });
    const again = a.aiShell(id)!;
    expect(await again.listCommands()).toEqual(before);
    const written = link.written.length;
    expect(await again.run('echo two', 2000)).toMatchObject({ kind: 'done', output: ['echo two out'] });
    expect(link.written.slice(written)).toEqual(['echo two\r']);
  });
});
