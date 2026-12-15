import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { HostKeyError, type ConnectOptions, type HostKeyProblem, type SecretStore, type ShellHandlers, type SshBackend, type SshSession } from '../../types';
import { lastConnectLabel } from '../ai-channel';
import {
  CONNECT_FAIL_TEXT_MAX,
  CONNECT_STATUS_MAX_SERVERS,
  CONNECT_STATUS_VERSION,
  EMPTY_CONNECT_STATUS,
  connectStatusOf,
  normalizeConnectStatus,
  recordConnectFail,
  recordConnectOk,
  withConnectFail,
  withConnectOk,
  type ConnectStatusData,
} from '../connect-status';
import { formatAgo } from '../format';
import { SessionManager, type OpenSessionOptions } from '../session-manager';
import { Store } from '../store';
import { VersionedStore } from '../versioned-store';

function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;

describe('连接结果的存储', () => {
  it('成功、失败、连续失败计数、成功后归零；失败时保留上次成功的时间', () => {
    const store = new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS);
    expect(connectStatusOf(store.get(), 'srv_a')).toBeNull();
    recordConnectOk('srv_a', 100, store);
    expect(connectStatusOf(store.get(), 'srv_a')).toEqual({ okAt: 100, failAt: null, fails: 0, failText: '' });
    recordConnectFail('srv_a', '连接超时', 200, store);
    recordConnectFail('srv_a', '认证失败：用户名或密码不正确', 300, store);
    expect(connectStatusOf(store.get(), 'srv_a')).toEqual({ okAt: 100, failAt: 300, fails: 2, failText: '认证失败：用户名或密码不正确' });
    recordConnectOk('srv_a', 400, store);
    expect(connectStatusOf(store.get(), 'srv_a')).toEqual({ okAt: 400, failAt: null, fails: 0, failText: '' });
    // 没成功过的
    recordConnectFail('srv_b', 'x', 500, store);
    expect(connectStatusOf(store.get(), 'srv_b')).toEqual({ okAt: null, failAt: 500, fails: 1, failText: 'x' });
    // 原型上的名字不算记录
    expect(connectStatusOf(store.get(), 'constructor')).toBeNull();
  });

  it('失败原因截到 200 个字符', () => {
    const d = withConnectFail(EMPTY_CONNECT_STATUS, 'srv_a', '错'.repeat(300), 1);
    const text = connectStatusOf(d, 'srv_a')!.failText;
    expect(Array.from(text)).toHaveLength(CONNECT_FAIL_TEXT_MAX);
    expect(text.endsWith('…')).toBe(true);
  });

  it('最多留 500 台，丢掉最久没更新的', () => {
    let d = EMPTY_CONNECT_STATUS;
    for (let i = 0; i < CONNECT_STATUS_MAX_SERVERS; i++) d = withConnectOk(d, `srv_${i}`, 1000 + i);
    // srv_0 最旧，但它后来失败过一次，按 max(okAt, failAt) 算就是最新的
    d = withConnectFail(d, 'srv_0', '超时', 9999);
    d = withConnectOk(d, 'srv_new', 5000);
    const ids = Object.keys(d.servers);
    expect(ids).toHaveLength(CONNECT_STATUS_MAX_SERVERS);
    expect(ids).toContain('srv_0');
    expect(ids).toContain('srv_new');
    expect(ids).not.toContain('srv_1');
  });

  it('读进来的数据逐项检查，坏的条目丢掉', () => {
    const raw = {
      version: 1,
      servers: {
        ok: { okAt: 1, failAt: null, fails: 0, failText: '' },
        fail: { okAt: null, failAt: 2, fails: 3, failText: '超时' },
        badTime: { okAt: '1', failAt: null, fails: 0, failText: '' },
        badFails: { okAt: 1, failAt: 2, fails: 1.5, failText: '' },
        negative: { okAt: 1, failAt: 2, fails: -1, failText: '' },
        noText: { okAt: 1, failAt: 2, fails: 1 },
        empty: { okAt: null, failAt: null, fails: 0, failText: '' },
        missing: { okAt: 1 },
        notObject: 'x',
        // 失败之后成功过的不该有残留的次数和原因
        stale: { okAt: 5, failAt: null, fails: 4, failText: '旧原因' },
      },
    };
    expect(normalizeConnectStatus(raw, EMPTY_CONNECT_STATUS)).toEqual({
      version: 1,
      servers: {
        ok: { okAt: 1, failAt: null, fails: 0, failText: '' },
        fail: { okAt: null, failAt: 2, fails: 3, failText: '超时' },
        stale: { okAt: 5, failAt: null, fails: 0, failText: '' },
      },
    });
    expect(normalizeConnectStatus(null, EMPTY_CONNECT_STATUS)).toBe(EMPTY_CONNECT_STATUS);
    expect(normalizeConnectStatus({ version: 1, servers: [] }, EMPTY_CONNECT_STATUS)).toBe(EMPTY_CONNECT_STATUS);
  });

  it('读到更高版本写的数据：只读，不写回', () => {
    const newer = JSON.stringify({ version: 2, servers: { srv_a: { okAt: 1, failAt: null, fails: 0, failText: '' } }, extra: true });
    const storage = fakeStorage({ 'test.connect-status.future': newer });
    vi.stubGlobal('localStorage', storage);
    const store = new VersionedStore('test.connect-status.future', EMPTY_CONNECT_STATUS, normalizeConnectStatus, CONNECT_STATUS_VERSION);
    expect(store.readOnly).toBe(true);
    recordConnectFail('srv_a', '超时', 10, store);
    expect(connectStatusOf(store.get(), 'srv_a')?.fails).toBe(1);
    expect(storage.map.get('test.connect-status.future')).toBe(newer);
  });

  it('写进本地存储的就是规定的格式', () => {
    const storage = fakeStorage();
    vi.stubGlobal('localStorage', storage);
    const store = new VersionedStore('test.connect-status.write', EMPTY_CONNECT_STATUS, normalizeConnectStatus, CONNECT_STATUS_VERSION);
    recordConnectFail('srv_a', '超时', 10, store);
    expect(JSON.parse(storage.map.get('test.connect-status.write')!)).toEqual({
      version: 1,
      servers: { srv_a: { okAt: null, failAt: 10, fails: 1, failText: '超时' } },
    });
  });
});

describe('多久以前', () => {
  it('不到 1 分钟刚刚，再往上分钟、小时、天，向下取整', () => {
    const now = 100 * DAY;
    expect(formatAgo(now, now)).toBe('刚刚');
    expect(formatAgo(now - 59_999, now)).toBe('刚刚');
    expect(formatAgo(now - MIN, now)).toBe('1 分钟前');
    expect(formatAgo(now - 59 * MIN - 59_000, now)).toBe('59 分钟前');
    expect(formatAgo(now - HOUR, now)).toBe('1 小时前');
    expect(formatAgo(now - 23 * HOUR - 59 * MIN, now)).toBe('23 小时前');
    expect(formatAgo(now - DAY, now)).toBe('1 天前');
    expect(formatAgo(now - 45 * DAY - HOUR, now)).toBe('45 天前');
    // 时间在将来（改过系统时间）当作刚刚
    expect(formatAgo(now + HOUR, now)).toBe('刚刚');
  });
});

describe('「上次连接」一列', () => {
  const now = 10 * DAY;
  it('没有记录、成功、失败 1 次、连续失败', () => {
    expect(lastConnectLabel(null, now)).toBe('-');
    expect(lastConnectLabel({ okAt: now - 3 * HOUR, failAt: null, fails: 0, failText: '' }, now)).toBe('成功（3 小时前）');
    expect(lastConnectLabel({ okAt: now - DAY, failAt: now - 5 * MIN, fails: 1, failText: '连接超时' }, now)).toBe('失败（5 分钟前）：连接超时');
    expect(lastConnectLabel({ okAt: null, failAt: now - 10, fails: 3, failText: '认证失败：用户名或密码不正确' }, now)).toBe(
      '失败（刚刚，已连续失败 3 次）：认证失败：用户名或密码不正确',
    );
  });

  it('原因里的换行、制表符换成空格', () => {
    expect(lastConnectLabel({ okAt: null, failAt: now - 2 * DAY, fails: 1, failText: '第一行\r\n第二行\t末尾' }, now)).toBe('失败（2 天前）：第一行 第二行 末尾');
  });
});

// ---------- 接在真的 SessionManager 上：哪些分支记、哪些不记 ----------

beforeAll(() => {
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ className: '', isConnected: false, clientWidth: 0, clientHeight: 0, remove() {} }),
  };
});

const AUTH_NEEDS_PASSWORD = '认证失败：服务器要求输入密码';
const WRONG_PASSWORD = '认证失败：用户名或密码不正确';

function memorySecrets(): SecretStore {
  const data = new Map<string, string>();
  return {
    available: true,
    get: async (id) => data.get(id) ?? null,
    set: async (id, v) => void data.set(id, v),
    remove: async (id) => void data.delete(id),
  };
}

const problem = (kind: 'unknown' | 'changed' | 'revoked'): HostKeyProblem =>
  ({ kind, host: 'web.example', port: 22, key: { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:x', publicKey: 'AAAA' }, otherTypes: [], recorded: [] }) as unknown as HostKeyProblem;

type Step = 'ok' | 'hang' | string | HostKeyError | Promise<never>;

/** connect 按 script 决定这一次连上、报错、主机密钥没通过，还是一直等着 */
function setup(script: (opts: ConnectOptions, n: number) => Step) {
  let clock = 1000;
  const status = new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS);
  const calls: ConnectOptions[] = [];
  const exits: ShellHandlers[] = [];
  const backend = {
    secrets: memorySecrets(),
    async connect(opts: ConnectOptions, handlers: ShellHandlers): Promise<SshSession> {
      calls.push(opts);
      const r = script(opts, calls.length);
      if (r instanceof Promise) return r;
      if (r === 'hang') return new Promise(() => {});
      if (r instanceof HostKeyError) throw r;
      if (r !== 'ok') throw new Error(r);
      exits.push(handlers);
      return {
        hostKeyFingerprint: 'SHA256:test',
        write() {},
        ack() {},
        resize() {},
        close() {},
        watchMonitor: () => () => {},
        setMonitorDetail() {},
        systemInfo: () => new Promise(() => {}),
        homeDir: () => Promise.reject(new Error('测试里不列目录')),
      } as unknown as SshSession;
    },
  } as unknown as SshBackend;
  const manager = new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false }, { connectStatus: status, now: () => clock });
  const internals = manager as unknown as { connect(entry: unknown): Promise<void>; entries: Map<string, unknown> };
  const open = (opts: Partial<OpenSessionOptions> = {}) => {
    const id = manager.openSession({
      serverId: 'srv_a',
      name: 'web',
      host: 'web.example',
      port: 22,
      user: 'deploy',
      auth: { type: 'password', password: '' },
      ...opts,
    });
    void internals.connect(internals.entries.get(id));
    return id;
  };
  const info = (id: string) => manager.getSnapshot().tabs.find((t) => t.id === id)!.session!;
  return {
    manager,
    open,
    info,
    calls,
    of: () => connectStatusOf(status.get(), 'srv_a'),
    all: () => status.get().servers,
    tick: (ms: number) => (clock += ms),
    exit: (reason: string) => exits.at(-1)!.onExit(null, reason),
  };
}

const settle = () => new Promise((r) => setTimeout(r, 5));

describe('SessionManager 记连接结果', () => {
  it('连上记成功；最终失败记失败（原因是终端里那句），连续失败累计，状态变成 error 时已经记好', async () => {
    let fail = true;
    const t = setup(() => (fail ? '连接超时' : 'ok'));
    t.manager.setPasswordPrompt(async () => null);
    const seen: (number | undefined)[] = [];
    t.manager.subscribe(() => {
      const s = t.manager.getSnapshot().tabs.find((x) => x.session)?.session;
      if (s?.status === 'error') seen.push(t.of()?.fails);
    });
    const id = t.open();
    await settle();
    expect(t.info(id).status).toBe('error');
    expect(t.of()).toEqual({ okAt: null, failAt: 1000, fails: 1, failText: '连接超时' });
    t.tick(10);
    t.manager.reconnect(id);
    await settle();
    expect(t.of()).toMatchObject({ failAt: 1010, fails: 2 });
    // 订阅者看到 error 的那一刻，次数已经是记完这次之后的
    expect(seen).toEqual([1, 2]);
    fail = false;
    t.tick(10);
    t.manager.reconnect(id);
    await settle();
    expect(t.info(id).status).toBe('connected');
    expect(t.of()).toEqual({ okAt: 1020, failAt: null, fails: 0, failText: '' });
  });

  it('弹密码框的那一次不记；输了密码还是认证失败才记一次', async () => {
    const t = setup((opts) => (opts.auth.type === 'password' && opts.auth.password === '' ? AUTH_NEEDS_PASSWORD : WRONG_PASSWORD));
    let asked = 0;
    let resolve: (p: string | null) => void = () => {};
    t.manager.setPasswordPrompt(() => {
      asked++;
      return new Promise((r) => (resolve = r));
    });
    t.open();
    await settle();
    expect(asked).toBe(1);
    expect(t.of()).toBeNull();
    resolve('wrong');
    await settle();
    expect(t.of()).toMatchObject({ fails: 1, failText: WRONG_PASSWORD });
  });

  it('密码框、主机密钥框点了取消，二次验证取消：都不记', async () => {
    const a = setup(() => AUTH_NEEDS_PASSWORD);
    a.manager.setPasswordPrompt(async () => null);
    const ida = a.open();
    await settle();
    expect(a.info(ida).cancelled).toBe(true);
    expect(a.of()).toBeNull();

    const b = setup(() => new HostKeyError(problem('unknown')));
    b.manager.setHostKeyPrompt(async () => 'cancel');
    const idb = b.open();
    await settle();
    expect(b.info(idb).cancelled).toBe(true);
    expect(b.of()).toBeNull();

    // 密钥变了、取消：状态是 error，但这是所有者自己拒绝的，不算连接失败
    const c = setup(() => new HostKeyError(problem('changed')));
    c.manager.setHostKeyPrompt(async () => 'cancel');
    const idc = c.open();
    await settle();
    expect(c.info(idc).status).toBe('error');
    expect(c.of()).toBeNull();

  });

  it('二次验证弹框里取消：不记；验证码答错（最终失败）记一次', async () => {
    const verify = (answerToError: (answers: string[] | null) => string) => (opts: ConnectOptions) =>
      opts.onKeyboardInteractive!({ name: '', instructions: '', prompts: [{ prompt: 'Code: ', echo: false }] }).then((a) => {
        throw new Error(answerToError(a));
      });
    const t = setup(verify(() => '键盘交互认证已取消'));
    t.manager.setKeyboardInteractivePrompt(async () => null);
    const id = t.open({ auth: { type: 'password', password: 'x' } });
    await settle();
    expect(t.info(id).cancelled).toBe(true);
    expect(t.of()).toBeNull();

    const u = setup(verify(() => '认证失败：验证码不正确'));
    u.manager.setKeyboardInteractivePrompt(async () => ['000000']);
    const idu = u.open({ auth: { type: 'password', password: 'x' } });
    await settle();
    expect(u.info(idu).status).toBe('error');
    expect(u.of()).toMatchObject({ fails: 1, failText: '认证失败：验证码不正确' });
  });

  it('主机密钥确认后重连成功：只记一次成功', async () => {
    const t = setup((_, n) => (n === 1 ? new HostKeyError(problem('unknown')) : 'ok'));
    t.manager.setHostKeyPrompt(async () => 'once');
    const id = t.open({ auth: { type: 'password', password: 'x' } });
    await settle();
    expect(t.info(id).status).toBe('connected');
    expect(t.of()).toEqual({ okAt: 1000, failAt: null, fails: 0, failText: '' });
  });

  it('关掉还在连接的标签：不记', async () => {
    const t = setup(() => 'hang');
    const id = t.open();
    await settle();
    t.manager.closeTab(id);
    await settle();
    expect(t.all()).toEqual({});
  });

  it('连上以后中途断线：不记失败，之前的成功保留', async () => {
    const t = setup(() => 'ok');
    const id = t.open({ auth: { type: 'password', password: 'x' } });
    await settle();
    t.tick(5000);
    t.exit('心跳超时');
    expect(t.info(id)).toMatchObject({ status: 'closed', error: '心跳超时' });
    expect(t.of()).toEqual({ okAt: 1000, failAt: null, fails: 0, failText: '' });
  });

  it('快速连接的临时会话：成功、失败都不记', async () => {
    const t = setup((_, n) => (n === 1 ? 'ok' : '连接超时'));
    t.open({ serverId: null, auth: { type: 'password', password: 'x' } });
    t.open({ serverId: null, auth: { type: 'password', password: 'x' } });
    await settle();
    expect(t.all()).toEqual({});
  });
});
