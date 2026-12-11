import type { Terminal } from '@xterm/xterm';
import { beforeAll, describe, expect, it } from 'vitest';
import type { ConnectOptions, MonitorSnapshot, SecretStore, ShellHandlers, SshBackend, SshSession, SystemInfo } from '../../types';
import { parseOsc7, parseTitle, resolveTitlePath, sameHost, SessionManager, type OpenSessionOptions } from '../session-manager';
import { DEFAULT_ADVANCED, hostsStore, updateServer, type ServerRecord } from '../hosts-store';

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
