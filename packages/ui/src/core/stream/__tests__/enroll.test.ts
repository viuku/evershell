import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createMockStream, MOCK_HOST_VERSION, MOCK_INSTALLER_PATH, MOCK_PACKAGE_INSTALL_MS, MOCK_RATE_LIMIT_SECS, mockEnrolledCredential, mockLegacyCredential } from '../../../mock/mock-stream';
import { MOCK_RDP_PASSWORD, MOCK_RDP_USER } from '../../../mock/mock-rdp';
import {
  STREAM_HOST_PORT,
  StreamEnrollError,
  StreamError,
  type SecretStore,
  type StreamConnectOptions,
  type StreamEnrollRequest,
  type StreamHandlers,
  type StreamPlatform,
} from '../../../types';
import { secretKeys } from '../../connect';
import { DEFAULT_ADVANCED, DEFAULT_RDP, DEFAULT_STREAM, hostsStore, type ServerRecord } from '../../hosts-store';
import type { SessionInfo } from '../../session-manager';
import { StreamController, type StreamRdpLink } from '../controller';
import { isEnrolledCredential, PACKAGE_POLL_MS, revokeAuthorization, StreamEnroll, type EnrollState } from '../enroll';

// 高性能模式的连接流程（enroll.ts）：每个分支、取消、和 controller 的衔接。假后端是 mock-stream.ts 的 hp- 主机

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-12-19T12:00:00'));
  hostsStore.set({ version: 1, folders: [], servers: [] });
});

afterEach(() => {
  vi.useRealTimers();
});

const flush = (ms: number) => vi.advanceTimersByTimeAsync(ms);
async function until(cond: () => boolean, max = 5000): Promise<void> {
  for (let waited = 0; !cond(); waited += 10) {
    if (waited >= max) throw new Error(`等了 ${max} 毫秒条件仍未成立`);
    await flush(10);
  }
}

/** 假后端里的等待用的是假时钟：一边推时钟一边等它结束 */
async function settle<T>(p: Promise<T>): Promise<T> {
  let done = false;
  void p.then(
    () => (done = true),
    () => (done = true),
  );
  await until(() => done);
  return p;
}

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

function server(id: string, host: string): ServerRecord {
  return {
    id,
    parentId: null,
    name: id,
    host,
    port: 3389,
    user: MOCK_RDP_USER,
    note: '',
    proto: 'rdp',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: { ...DEFAULT_ADVANCED },
    forwards: [],
    rdp: { ...DEFAULT_RDP, domain: '', stream: { ...DEFAULT_STREAM } },
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    lastConnectedAt: null,
  };
}

interface Calls {
  probes: { host: string; port: number; reachPort: number }[];
  enrolls: { request: StreamEnrollRequest; existing: string | null }[];
  connects: StreamConnectOptions[];
}

/** 包一层假后端：记下探测、登记、连接的参数 */
function spied(inner: StreamPlatform): { platform: StreamPlatform; calls: Calls } {
  const calls: Calls = { probes: [], enrolls: [], connects: [] };
  const platform: StreamPlatform = {
    ...inner,
    describeCredential: (c) => inner.describeCredential(c),
    probeHost: (host, port, reachPort, signal) => {
      calls.probes.push({ host, port, reachPort });
      return inner.probeHost!(host, port, reachPort, signal);
    },
    enroll: (request, existing, signal) => {
      calls.enrolls.push({ request: { ...request }, existing });
      return inner.enroll!(request, existing, signal);
    },
    connect: (opts: StreamConnectOptions, h: StreamHandlers) => {
      calls.connects.push(opts);
      return inner.connect(opts, h);
    },
  };
  return { platform, calls };
}

function setup(host: string, o: { password?: string | null; stepMs?: number; platform?: StreamPlatform } = {}) {
  const srv = server('srv_a', host);
  hostsStore.set({ version: 1, folders: [], servers: [srv] });
  const secrets = memorySecrets();
  const password = o.password === undefined ? MOCK_RDP_PASSWORD : o.password;
  if (password !== null) secrets.map.set(secretKeys.password(srv.id), password);
  const { platform, calls } = spied(o.platform ?? createMockStream({ stepMs: o.stepMs ?? 0, connectMs: 0 }));
  let ready = 0;
  const flow = new StreamEnroll({
    platform,
    secrets,
    serverId: srv.id,
    host: () => host,
    rdpPort: () => 3389,
    login: () => ({ user: hostsStore.get().servers[0]!.user, domain: '' }),
    onReady: () => {
      ready++;
    },
    now: () => Date.now(),
  });
  const kinds = () => flow.snapshot().history.map((h) => h.kind);
  return { flow, secrets, calls, srv, ready: () => ready, kinds, state: (): EnrollState => flow.state.get() };
}

describe('凭据', () => {
  it('读得出来的才算；旧做法留下的、坏的当作没有', () => {
    const p = createMockStream();
    expect(isEnrolledCredential(p, mockEnrolledCredential('u'))).toBe(true);
    expect(isEnrolledCredential(p, mockLegacyCredential())).toBe(false);
    expect(isEnrolledCredential(p, '垃圾')).toBe(false);
    expect(p.describeCredential(mockEnrolledCredential('PC\\u', 5))).toEqual({ account: 'PC\\u', enrolledAt: 5, hostVersion: MOCK_HOST_VERSION, port: STREAM_HOST_PORT });
  });
});

describe('单击「高性能」', () => {
  it('已装已登记：不探测，直接连', async () => {
    const s = setup('hp-enrolled.lan');
    s.secrets.map.set(secretKeys.stream(s.srv.id), mockEnrolledCredential(MOCK_RDP_USER));
    await settle(s.flow.start());
    expect(s.ready()).toBe(1);
    expect(s.calls.probes).toHaveLength(0);
    expect(s.state()).toEqual({ kind: 'idle' });
  });

  it('已装未登记：探测 → 用保存的用户名密码登记 → 存凭据 → 连', async () => {
    const s = setup('hp-fresh.lan');
    await settle(s.flow.start());
    expect(s.calls.probes).toEqual([{ host: 'hp-fresh.lan', port: STREAM_HOST_PORT, reachPort: 3389 }]);
    expect(s.calls.enrolls).toHaveLength(1);
    expect(s.calls.enrolls[0]!.request).toEqual({ host: 'hp-fresh.lan', port: STREAM_HOST_PORT, user: MOCK_RDP_USER, domain: '', password: MOCK_RDP_PASSWORD });
    expect(s.calls.enrolls[0]!.existing).toBeNull();
    const saved = s.secrets.map.get(secretKeys.stream(s.srv.id))!;
    expect(isEnrolledCredential(createMockStream(), saved)).toBe(true);
    expect(s.ready()).toBe(1);
    // 验证通过、正在切换（进度卡的第三步），控制器连上后调 settled 收起
    expect(s.state()).toEqual({ kind: 'switching' });
    expect(s.kinds()).toEqual(['probing', 'enrolling', 'switching']);
    s.flow.settled();
    expect(s.state()).toEqual({ kind: 'idle' });
    // 快照里没有密码
    expect(JSON.stringify(s.flow.snapshot())).not.toContain(MOCK_RDP_PASSWORD);
  });

  it('有旧做法留下的凭据也从探测走起；读不出来的不交给后端（后端生成新身份），新凭据覆盖它', async () => {
    const s = setup('hp-fresh.lan');
    s.secrets.map.set(secretKeys.stream(s.srv.id), mockLegacyCredential());
    await settle(s.flow.start());
    expect(s.calls.enrolls[0]!.existing).toBeNull();
    expect(isEnrolledCredential(createMockStream(), s.secrets.map.get(secretKeys.stream(s.srv.id))!)).toBe(true);
    expect(s.ready()).toBe(1);
  });

  it('连接里没有保存密码：先请使用者输入，不拿空密码去试', async () => {
    const s = setup('hp-fresh.lan', { password: null });
    await settle(s.flow.start());
    expect(s.state()).toEqual({ kind: 'password', reason: 'missing', user: MOCK_RDP_USER, canRemember: true });
    expect(s.calls.enrolls).toHaveLength(0);
    s.flow.submitPassword({ user: MOCK_RDP_USER, password: 'typed-Pass-1', remember: false });
    await until(() => s.ready() === 1);
    expect(s.calls.enrolls[0]!.request.password).toBe('typed-Pass-1');
    // 没勾记住：不存密码
    expect(s.secrets.map.has(secretKeys.password(s.srv.id))).toBe(false);
  });

  it('密码不正确：进入「重新输入密码」，输入后重试；勾了记住时存回连接（同标准模式）', async () => {
    const s = setup('hp-badpw.lan');
    await settle(s.flow.start());
    expect(s.state()).toEqual({ kind: 'password', reason: 'denied', user: MOCK_RDP_USER, canRemember: true });
    expect(s.ready()).toBe(0);
    expect(s.secrets.map.has(secretKeys.stream(s.srv.id))).toBe(false);
    // 空密码、空用户名不发
    s.flow.submitPassword({ user: MOCK_RDP_USER, password: '', remember: true });
    s.flow.submitPassword({ user: ' ', password: 'x', remember: true });
    expect(s.calls.enrolls).toHaveLength(1);
    s.flow.submitPassword({ user: 'Admin2', password: 'right-Pass-2', remember: true });
    await until(() => s.ready() === 1);
    expect(s.calls.enrolls[1]!.request).toMatchObject({ user: 'Admin2', password: 'right-Pass-2' });
    expect(s.secrets.map.get(secretKeys.password(s.srv.id))).toBe('right-Pass-2');
    expect(hostsStore.get().servers[0]!.user).toBe('Admin2');
  });

  it('账户不允许远程登录：换一个账户后成功', async () => {
    const s = setup('hp-notallowed.lan');
    await settle(s.flow.start());
    expect(s.state()).toEqual({ kind: 'notAllowed', user: MOCK_RDP_USER, canRemember: true });
    s.flow.submitPassword({ user: 'other', password: 'x-Pass-3', remember: false });
    await until(() => s.ready() === 1);
    // 没勾记住：连接里的用户名不变
    expect(hostsStore.get().servers[0]!.user).toBe(MOCK_RDP_USER);
  });

  it('被限速：每秒倒数，到 0 之前不重试，之后重试成功', async () => {
    const s = setup('hp-ratelimit.lan');
    await settle(s.flow.start());
    const st = s.state();
    expect(st).toMatchObject({ kind: 'rateLimited', remaining: MOCK_RATE_LIMIT_SECS });
    await flush(1000);
    expect(s.state()).toMatchObject({ kind: 'rateLimited', remaining: MOCK_RATE_LIMIT_SECS - 1 });
    s.flow.retry();
    expect(s.calls.enrolls).toHaveLength(1);
    await flush((MOCK_RATE_LIMIT_SECS - 1) * 1000);
    expect(s.state()).toMatchObject({ kind: 'rateLimited', remaining: 0 });
    s.flow.retry();
    await until(() => s.ready() === 1);
    expect(s.calls.enrolls).toHaveLength(2);
  });

  it('端口上不是我们的被控端：对方不支持，不登记', async () => {
    const s = setup('hp-nosupport.lan');
    await settle(s.flow.start());
    expect(s.state()).toEqual({ kind: 'notSupported' });
    expect(s.calls.enrolls).toHaveLength(0);
  });

  it('版本不一致：带双方版本，不存凭据', async () => {
    const s = setup('hp-mismatch.lan');
    await settle(s.flow.start());
    expect(s.state()).toEqual({ kind: 'mismatch', versions: { host: '0.0.9', ours: MOCK_HOST_VERSION } });
    expect(s.secrets.map.has(secretKeys.stream(s.srv.id))).toBe(false);
  });

  it('没装被控端：进入安装框；主机不可达', async () => {
    const s = setup('hp-absent.lan');
    await settle(s.flow.start());
    expect(s.state()).toEqual({ kind: 'install' });
    const g = setup('hp-gone.lan');
    await settle(g.flow.start());
    expect(g.state()).toEqual({ kind: 'unreachable' });
    expect(g.calls.enrolls).toHaveLength(0);
  });

  it('其余失败各有种类：超时、对方暂时无法完成、无法验证对方、无法连接、其他', async () => {
    const cases = [
      ['timeout', 'timeout'],
      ['unavailable', 'unavailable'],
      ['unverified', 'unverified'],
      ['unreachable', 'unreachable'],
      ['other', 'other'],
      ['cancelled', 'other'],
    ] as const;
    for (const [kind, reason] of cases) {
      const inner = createMockStream({ stepMs: 0 });
      const platform: StreamPlatform = { ...inner, enroll: async () => Promise.reject(new StreamEnrollError(kind)) };
      const s = setup('hp-fresh.lan', { platform });
      await settle(s.flow.start());
      expect(s.state(), kind).toEqual({ kind: 'failed', reason });
    }
    // 不是 StreamEnrollError 的报错、探测出错
    const inner = createMockStream({ stepMs: 0 });
    const a = setup('hp-fresh.lan', { platform: { ...inner, enroll: async () => Promise.reject(new Error('x')) } });
    await settle(a.flow.start());
    expect(a.state()).toEqual({ kind: 'failed', reason: 'other' });
    const b = setup('hp-fresh.lan', { platform: { ...inner, probeHost: async () => Promise.reject(new Error('x')) } });
    await settle(b.flow.start());
    expect(b.state()).toEqual({ kind: 'failed', reason: 'other' });
    // 「重试」从探测起再走一遍
    b.flow.retry();
    await flush(0);
    expect(b.state()).toEqual({ kind: 'failed', reason: 'other' });
    expect(b.kinds().filter((k) => k === 'probing')).toHaveLength(2);
  });

  it('保险箱存不进凭据：报失败，不连', async () => {
    const s = setup('hp-fresh.lan');
    s.secrets.set = async (id, v) => {
      if (id === secretKeys.stream(s.srv.id)) throw new Error('存不进去');
      s.secrets.map.set(id, v);
    };
    await settle(s.flow.start());
    expect(s.state()).toEqual({ kind: 'failed', reason: 'other' });
    expect(s.ready()).toBe(0);
  });

  it('探测中取消：立即回空闲，迟到的结果丢掉，不登记', async () => {
    const s = setup('hp-fresh.lan', { stepMs: 1000 });
    const started = s.flow.start();
    await flush(10);
    expect(s.state()).toEqual({ kind: 'probing' });
    expect(s.flow.locked).toBe(true);
    s.flow.cancel();
    expect(s.state()).toEqual({ kind: 'idle' });
    await flush(5000);
    await started;
    expect(s.calls.enrolls).toHaveLength(0);
    expect(s.state()).toEqual({ kind: 'idle' });
  });

  it('登记中取消：发出取消，回空闲，不存凭据、不连', async () => {
    const s = setup('hp-fresh.lan', { stepMs: 1000 });
    void s.flow.start();
    await until(() => s.state().kind === 'enrolling');
    expect(s.state()).toEqual({ kind: 'enrolling', account: MOCK_RDP_USER });
    s.flow.cancel();
    await flush(5000);
    expect(s.state()).toEqual({ kind: 'idle' });
    expect(s.secrets.map.has(secretKeys.stream(s.srv.id))).toBe(false);
    expect(s.ready()).toBe(0);
  });

  it('取消没赶上、登记已经成功：凭据照存，不连', async () => {
    const inner = createMockStream({ stepMs: 0 });
    let finish: (c: string) => void = () => {};
    // 后端不理取消（已经做完了）
    const platform: StreamPlatform = { ...inner, enroll: () => new Promise<string>((resolve) => (finish = resolve)) };
    const s = setup('hp-fresh.lan', { platform });
    void s.flow.start();
    await until(() => s.state().kind === 'enrolling');
    s.flow.cancel();
    finish(mockEnrolledCredential(MOCK_RDP_USER));
    await flush(10);
    expect(s.secrets.map.get(secretKeys.stream(s.srv.id))).toBe(mockEnrolledCredential(MOCK_RDP_USER));
    expect(s.ready()).toBe(0);
    expect(s.state()).toEqual({ kind: 'idle' });
  });

  it('被限速时取消：倒数停掉', async () => {
    const s = setup('hp-ratelimit.lan');
    await settle(s.flow.start());
    s.flow.cancel();
    await flush(5000);
    expect(s.state()).toEqual({ kind: 'idle' });
    expect(vi.getTimerCount()).toBe(0);
  });

  it('撤销本机这一侧：删掉凭据，下次重新登记', async () => {
    const s = setup('hp-fresh.lan');
    await settle(s.flow.start());
    expect(s.secrets.map.has(secretKeys.stream(s.srv.id))).toBe(true);
    await settle(s.flow.forget());
    expect(s.secrets.map.has(secretKeys.stream(s.srv.id))).toBe(false);
    await settle(s.flow.start());
    expect(s.calls.enrolls).toHaveLength(2);
  });
});

// ---------- 安装、更新、卸载、安装包（设计稿 8.2、8.3e、8.5） ----------

function jobSetup(host: string, o: { platform?: StreamPlatform; via?: boolean; stepMs?: number } = {}) {
  const srv = server('srv_j', host);
  hostsStore.set({ version: 1, folders: [], servers: [srv] });
  const secrets = memorySecrets();
  secrets.map.set(secretKeys.password(srv.id), MOCK_RDP_PASSWORD);
  const platform = o.platform ?? createMockStream({ stepMs: o.stepMs ?? 0, connectMs: 0 });
  const log: string[] = [];
  let via = o.via ?? true;
  const flow = new StreamEnroll({
    platform,
    secrets,
    serverId: srv.id,
    host: () => host,
    rdpPort: () => 3389,
    login: () => ({ user: MOCK_RDP_USER, domain: '' }),
    onReady: () => {
      log.push('ready');
    },
    now: () => Date.now(),
    rdpVia: () => (via ? { kind: 'rdp', ref: 'r1' } : null),
    needChannel: () => log.push('needChannel'),
    pauseInput: (on) => log.push(`pause:${on}`),
    setAuto: (auto) => log.push(`auto:${auto}`),
    reveal: async (path) => void log.push(`reveal:${path}`),
  });
  return { flow, secrets, srv, log, state: (): EnrollState => flow.state.get(), connect: () => (via = true) };
}

describe('安装、更新、卸载', () => {
  it('没装：「在远程桌面中安装」走启动安装程序、等确认、安装三步，装好后验证并切换；启动那几步暂停转发键盘鼠标', async () => {
    const j = jobSetup('hp-absent-x.lan', { stepMs: 100 });
    await settle(j.flow.start());
    expect(j.state()).toEqual({ kind: 'install' });
    const steps: (string | null)[] = [];
    j.flow.state.subscribe(() => {
      const st = j.state();
      if (st.kind === 'installing') steps.push(st.step);
    });
    j.flow.install();
    await until(() => j.log.includes('ready'));
    expect([...new Set(steps)]).toEqual([null, 'launch', 'confirm', 'install']);
    const pauses = j.log.filter((l) => l.startsWith('pause'));
    expect(pauses[0]).toBe('pause:true');
    expect(pauses.slice(1).every((l) => l === 'pause:false')).toBe(true);
    // 装完以后的探测、验证、切换都带着 after（进度卡接着显示安装的最后一步）
    expect(j.state()).toEqual({ kind: 'switching', after: 'install' });
    expect(isEnrolledCredential(createMockStream(), j.secrets.map.get(secretKeys.stream(j.srv.id))!)).toBe(true);
  });

  it('安装失败（在「用户账户控制」中拒绝）：报后端的原文，「重试」再装一次', async () => {
    const j = jobSetup('hp-absent-deny.lan');
    await settle(j.flow.start());
    j.flow.install();
    await until(() => j.state().kind === 'jobFailed');
    expect(j.state()).toEqual({ kind: 'jobFailed', task: 'install', message: '已在「用户账户控制」中取消，未做任何更改。' });
    j.flow.retry();
    await until(() => j.state().kind === 'jobFailed');
    expect(j.log.filter((l) => l === 'pause:false').length).toBeGreaterThanOrEqual(2);
  });

  it('安装中取消：放弃，恢复转发键盘鼠标', async () => {
    const j = jobSetup('hp-absent.lan', { stepMs: 1000 });
    await settle(j.flow.start());
    j.flow.install();
    await until(() => j.state().kind === 'installing' && (j.state() as { step: unknown }).step === 'launch');
    expect(j.flow.locked).toBe(true);
    j.flow.cancel();
    expect(j.state()).toEqual({ kind: 'idle' });
    expect(j.log.at(-1)).toBe('pause:false');
    await flush(10_000);
    expect(j.state()).toEqual({ kind: 'idle' });
  });

  it('后台没有这项功能：明确说「此功能尚未提供」，不假装成功', async () => {
    const inner = createMockStream({ stepMs: 0 });
    const { hostJob: _h, saveInstaller: _s, ...without } = inner;
    const j = jobSetup('hp-absent.lan', { platform: without as StreamPlatform });
    await settle(j.flow.start());
    j.flow.install();
    expect(j.state()).toEqual({ kind: 'notProvided', task: 'install' });
    j.flow.cancel();
    await settle(j.flow.start());
    await settle(j.flow.getPackage());
    expect(j.state()).toEqual({ kind: 'notProvided', task: 'package' });
    j.flow.update();
    expect(j.state()).toEqual({ kind: 'notProvided', task: 'update' });
    j.flow.maintain('uninstall');
    j.flow.confirmUninstall(true);
    await flush(0);
    expect(j.state()).toEqual({ kind: 'notProvided', task: 'uninstall' });
    expect(j.log).not.toContain('ready');
  });

  it('不在标准模式（没有连着的远程桌面）：先切回标准模式，连上后接着装；还没有就报失败', async () => {
    const j = jobSetup('hp-mismatch.lan', { via: false });
    await settle(j.flow.start());
    expect(j.state().kind).toBe('mismatch');
    j.flow.update();
    expect(j.state()).toEqual({ kind: 'waitingChannel', job: 'update' });
    expect(j.log).toContain('needChannel');
    j.connect();
    j.flow.channelReady();
    await until(() => j.log.includes('ready'));
    // 更新后重新验证（记下新版本），版本不再不一致
    expect(j.state()).toEqual({ kind: 'switching', after: 'update' });
    const k = jobSetup('hp-mismatch.lan', { via: false });
    k.flow.update();
    k.flow.channelReady();
    await flush(0);
    expect(k.state()).toEqual({ kind: 'jobFailed', task: 'update', message: '需要先以标准模式连接该计算机，请连接后重试。' });
  });

  it('卸载：先确认，卸完删掉凭据、「默认启用」改回 false', async () => {
    const j = jobSetup('hp-enrolled.lan');
    j.secrets.map.set(secretKeys.stream(j.srv.id), mockEnrolledCredential(MOCK_RDP_USER));
    j.flow.maintain('uninstall');
    expect(j.state()).toEqual({ kind: 'confirmUninstall' });
    j.flow.confirmUninstall(false);
    expect(j.state()).toEqual({ kind: 'idle' });
    j.flow.maintain('uninstall');
    j.flow.confirmUninstall(true);
    await until(() => j.state().kind === 'uninstalled');
    expect(j.secrets.map.has(secretKeys.stream(j.srv.id))).toBe(false);
    expect(j.log).toContain('auto:false');
  });

  it('获取安装包：存进「下载」，隔几秒探测一次，那台电脑装好了接着验证；可在访达中显示', async () => {
    const j = jobSetup('hp-absent.lan');
    await settle(j.flow.start());
    await settle(j.flow.getPackage());
    expect(j.state()).toEqual({ kind: 'package', path: MOCK_INSTALLER_PATH });
    await settle(j.flow.revealPackage());
    expect(j.log).toContain(`reveal:${MOCK_INSTALLER_PATH}`);
    // 还没装好：继续等
    await flush(PACKAGE_POLL_MS + 10);
    expect(j.state().kind).toBe('package');
    await until(() => j.log.includes('ready'), MOCK_PACKAGE_INSTALL_MS + 2 * PACKAGE_POLL_MS);
    expect(j.state()).toEqual({ kind: 'switching' });
  });

  it('获取安装包后取消：不再探测', async () => {
    const j = jobSetup('hp-absent.lan');
    await settle(j.flow.start());
    await settle(j.flow.getPackage());
    j.flow.cancel();
    expect(vi.getTimerCount()).toBe(0);
  });

  it('已授权的设备已达上限、暂时无法完成：各自的种类', async () => {
    const f = jobSetup('hp-full.lan');
    await settle(f.flow.start());
    expect(f.state()).toEqual({ kind: 'failed', reason: 'full' });
    const u = jobSetup('hp-unavail.lan');
    await settle(u.flow.start());
    expect(u.state()).toEqual({ kind: 'failed', reason: 'unavailable' });
  });
});

describe('撤销授权（连接设置，8.5d）', () => {
  it('先请那台电脑删掉本机的授权，再删本机的凭据；那台电脑删不了时照样删本机的', async () => {
    const secrets = memorySecrets();
    secrets.map.set(secretKeys.stream('s1'), mockEnrolledCredential(MOCK_RDP_USER));
    const p = createMockStream({ stepMs: 0 });
    expect(await settle(revokeAuthorization(p, secrets, 's1', 'hp-enrolled.lan'))).toBe('host');
    expect(secrets.map.has(secretKeys.stream('s1'))).toBe(false);
    secrets.map.set(secretKeys.stream('s1'), mockEnrolledCredential(MOCK_RDP_USER));
    const failing: StreamPlatform = { ...p, revokeSelf: async () => Promise.reject(new Error('连不上')) };
    expect(await settle(revokeAuthorization(failing, secrets, 's1', 'h'))).toBe('local');
    expect(secrets.map.has(secretKeys.stream('s1'))).toBe(false);
    const { revokeSelf: _r, ...without } = p;
    secrets.map.set(secretKeys.stream('s1'), mockEnrolledCredential(MOCK_RDP_USER));
    expect(await settle(revokeAuthorization(without as StreamPlatform, secrets, 's1', 'h'))).toBe('local');
    expect(secrets.map.has(secretKeys.stream('s1'))).toBe(false);
  });
});

// ---------- 和 controller 的衔接 ----------

function controllerSetup(host: string, o: { credential?: string } = {}) {
  const srv = server('srv_c', host);
  hostsStore.set({ version: 1, folders: [], servers: [srv] });
  const secrets = memorySecrets();
  secrets.map.set(secretKeys.password(srv.id), MOCK_RDP_PASSWORD);
  if (o.credential) secrets.map.set(secretKeys.stream(srv.id), o.credential);
  const { platform, calls } = spied(createMockStream({ stepMs: 0, connectMs: 0 }));
  const info = { id: 't1', serverId: srv.id, name: 'office-pc', host, port: 3389, user: MOCK_RDP_USER, status: 'connected' } as unknown as SessionInfo;
  const rdp: StreamRdpLink = {
    ref: () => null,
    beginHandOver: () => {},
    standby: () => {},
    resume: () => {},
    settings: () => ({ ...DEFAULT_RDP, domain: 'PC' }),
    pauseInput: () => {},
  };
  const ctl = new StreamController(srv.id, {
    platform,
    secrets,
    rdp,
    info: () => info,
    update: () => {},
    busy: () => null,
    now: () => Date.now(),
    mac: true,
  });
  return { ctl, secrets, calls, srv };
}

describe('controller', () => {
  it('有凭据：单击「高性能」直接连，凭据原样交给后端；连接前报「在等第一帧」', async () => {
    const cred = mockEnrolledCredential(MOCK_RDP_USER);
    const c = controllerSetup('hp-enrolled.lan', { credential: cred });
    const waits: (string | null)[] = [];
    c.ctl.state.subscribe(() => waits.push(c.ctl.state.get().waiting ?? null));
    await settle(c.ctl.switchTo('performance'));
    await until(() => c.ctl.state.get().phase === 'live');
    expect(c.calls.connects[0]!.credential).toBe(cred);
    expect(c.calls.probes).toHaveLength(0);
    expect(waits).toContain('firstFrame');
    expect(c.ctl.state.get().waiting).toBeNull();
    c.ctl.dispose();
  });

  it('授权已被撤销：失败说明写原因，登记流程进入「需要重新验证」；重新验证后连上', async () => {
    const c = controllerSetup('hp-revoked.lan', { credential: mockEnrolledCredential(MOCK_RDP_USER) });
    await settle(c.ctl.switchTo('performance'));
    await until(() => c.ctl.state.get().phase === 'failed');
    expect(c.ctl.state.get().failure).toMatchObject({ reason: 'revoked', title: '需要重新验证' });
    expect(c.ctl.state.get().failure!.message).toBe('「office-pc」不再信任本机：可能已在该计算机上撤销授权，或重新安装了高性能组件。');
    // 不弹说明框，写在画面中间的卡片上（设计稿 8.4c）
    expect(c.ctl.state.get().notice).toBeNull();
    expect(c.ctl.enroll.state.get()).toEqual({ kind: 'revoked' });
    // 不自动重新登记
    expect(c.calls.enrolls).toHaveLength(0);
    await settle(c.ctl.enroll.reverify());
    await until(() => c.ctl.state.get().phase === 'live');
    // 重新验证带着现有的凭据（沿用本机身份），域取远程桌面设置里的
    expect(c.calls.enrolls[0]!.existing).toBe(mockEnrolledCredential(MOCK_RDP_USER));
    expect(c.calls.enrolls[0]!.request.domain).toBe('PC');
    c.ctl.dispose();
  });

  it('连接时版本不一致、对方身份变了：交给登记流程', async () => {
    const c = controllerSetup('hp-enrolled.lan', { credential: mockEnrolledCredential(MOCK_RDP_USER) });
    const inner = createMockStream({ stepMs: 0, connectMs: 0 });
    const platforms = {
      mismatch: { ...inner, connect: async () => Promise.reject(new StreamError('mismatch', 'x', { host: '0.0.9', ours: '0.1.0' })) },
      hostChanged: { ...inner, connect: async () => Promise.reject(new StreamError('hostChanged', 'x')) },
    };
    for (const [reason, platform] of Object.entries(platforms)) {
      const d = controllerSetup('hp-enrolled.lan', { credential: mockEnrolledCredential(MOCK_RDP_USER) });
      // 换掉 connect（StreamController 拿的是同一个对象）
      Object.assign((d.ctl as unknown as { deps: { platform: StreamPlatform } }).deps.platform, { connect: platform.connect });
      await settle(d.ctl.switchTo('performance'));
      await until(() => d.ctl.state.get().phase === 'failed');
      expect(d.ctl.state.get().failure?.reason).toBe(reason);
      if (reason === 'mismatch') {
        expect(d.ctl.enroll.state.get()).toEqual({ kind: 'mismatch', versions: { host: '0.0.9', ours: '0.1.0' } });
        expect(d.ctl.state.get().failure!.message).toContain('高性能组件版本（0.0.9）与 EverShell 不一致（需要 0.1.0）');
      } else expect(d.ctl.enroll.state.get()).toEqual({ kind: 'hostChanged' });
      d.ctl.dispose();
    }
    c.ctl.dispose();
  });

  it('没有凭据：探测、登记，登记好了直接连', async () => {
    const c = controllerSetup('hp-fresh.lan');
    await settle(c.ctl.switchTo('performance'));
    await until(() => c.ctl.state.get().phase === 'live');
    expect(c.calls.probes).toHaveLength(1);
    expect(c.calls.enrolls[0]!.request).toMatchObject({ user: MOCK_RDP_USER, domain: 'PC', password: MOCK_RDP_PASSWORD });
    expect(c.ctl.state.get().mode).toBe('performance');
    // 连上以后进度卡收起
    expect(c.ctl.enroll.state.get()).toEqual({ kind: 'idle' });
    expect(c.ctl.enroll.snapshot().history.map((h) => h.kind)).toEqual(['probing', 'enrolling', 'switching', 'idle']);
    c.ctl.dispose();
  });

  it('能改那台电脑显示器的会话：连上后按设置把缩放改过去；「画面」菜单改缩放立即生效并记进设置', async () => {
    const c = controllerSetup('hp-enrolled.lan', { credential: mockEnrolledCredential(MOCK_RDP_USER) });
    hostsStore.set((d) => ({ ...d, servers: d.servers.map((x) => ({ ...x, rdp: { ...x.rdp!, stream: { ...x.rdp!.stream, scale: 150 } } })) }));
    await settle(c.ctl.switchTo('performance'));
    await until(() => c.ctl.state.get().remote?.scale === 150);
    expect(c.ctl.state.get().remoteControl).toBe(true);
    c.ctl.setScale(200);
    await until(() => c.ctl.state.get().remote?.scale === 200);
    expect(hostsStore.get().servers[0]!.rdp!.stream.scale).toBe(200);
    // 不认识的值不改
    c.ctl.setScale(130);
    expect(c.ctl.state.get().settings.scale).toBe(200);
    // 改成与远程显示器相同：那台显示器还原成原来的分辨率
    c.ctl.setResolution('display');
    await until(() => c.ctl.state.get().remote?.width === 2560);
    c.ctl.dispose();
  });

  it('不能改显示器的会话：缩放只记进设置，菜单置灰', async () => {
    const c = controllerSetup('hp-noscale.lan', { credential: mockEnrolledCredential(MOCK_RDP_USER) });
    await settle(c.ctl.switchTo('performance'));
    await until(() => c.ctl.state.get().phase === 'live');
    expect(c.ctl.state.get().remoteControl).toBe(false);
    c.ctl.setScale(125);
    expect(c.ctl.state.get().settings.scale).toBe(125);
    expect(c.ctl.state.get().remote).toBeNull();
    c.ctl.dispose();
  });

  it('连不上：写在画面中间的卡片上，不弹说明框（8.4b）', async () => {
    const c = controllerSetup('hp-down.lan', { credential: mockEnrolledCredential(MOCK_RDP_USER) });
    await settle(c.ctl.switchTo('performance'));
    await until(() => c.ctl.state.get().phase === 'failed');
    expect(c.ctl.state.get().failure).toMatchObject({
      reason: 'unreachable',
      title: '无法连接到「office-pc」',
      message: '未收到高性能组件的响应。该计算机可能已关机或未联网，也可能高性能组件未运行。',
    });
    expect(c.ctl.state.get().notice).toBeNull();
    c.ctl.dispose();
  });

  it('登记进行中：不切换模式', async () => {
    const c = controllerSetup('hp-fresh.lan');
    Object.assign((c.ctl as unknown as { deps: { platform: StreamPlatform } }).deps.platform, {
      probeHost: () => new Promise(() => {}),
    });
    void c.ctl.switchTo('performance');
    await until(() => c.ctl.enroll.state.get().kind === 'probing');
    await settle(c.ctl.switchTo('performance'));
    expect(c.ctl.state.get().mode).toBe('standard');
    c.ctl.dispose();
    expect(c.ctl.enroll.state.get()).toEqual({ kind: 'idle' });
  });
});
