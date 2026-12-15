// 旧加密算法（docs/specs/legacy-algorithms.md）界面这一侧：连接清单里的开关、导入导出、同步、会话管理的弹框流程、搬家

import type { Terminal } from '@xterm/xterm';
import { beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  LegacyAlgorithmsError,
  type ConnectOptions,
  type LegacyAlgorithm,
  type MonitorSnapshot,
  type SecretStore,
  type ShellHandlers,
  type SshBackend,
  type SshSession,
} from '../../types';
import { sshServerInput } from '../connection-form';
import { DEFAULT_ADVANCED, getServer, hostsStore, normalizeHosts, updateServer, type HostsData, type ServerRecord } from '../hosts-store';
import { parseEverShell } from '../importers/evershell';
import { buildExport } from '../importers/export';
import { mergeImport } from '../importers/merge';
import { legacyQuestionText, legacyRows, legacyWhere, type LegacyQuestion } from '../legacy-algorithms';
import { SessionManager, type LegacyDecision, type OpenSessionOptions } from '../session-manager';
import { decodePack, encodePack } from '../session-move';
import { parseServer } from '../sync/collections';
import { serverShape } from '../sync/merge';

// openSession 要建一个放 xterm 的 div；node 里没有 DOM，给一个够用的假的（同 session-manager.test.ts）
beforeAll(() => {
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ className: '', isConnected: false, clientWidth: 0, clientHeight: 0, remove() {} }),
  };
});

const T = 1_800_000_000_000;
const KEX = 'diffie-hellman-group14-sha1';
const MSG = `无法与服务器协商密钥交换算法：服务器仅支持旧加密算法（${KEX}）`;
const USED: LegacyAlgorithm[] = [
  { kind: 'kex', name: KEX },
  { kind: 'cipher', name: 'aes128-cbc' },
  { kind: 'mac', name: 'hmac-sha1' },
];

function record(id: string, p: Partial<ServerRecord> = {}): ServerRecord {
  return {
    id,
    parentId: null,
    name: id,
    host: '192.0.2.1',
    port: 22,
    user: 'admin',
    note: '',
    proto: 'ssh',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: { ...DEFAULT_ADVANCED },
    forwards: [],
    createdAt: T,
    updatedAt: T,
    deletedAt: null,
    lastConnectedAt: null,
    ...p,
  };
}

/** 去掉 legacyAlgorithms 的高级设置：模拟还不认识这一项的老版本写的数据 */
function oldAdvanced(): Record<string, unknown> {
  const { legacyAlgorithms: _l, ...rest } = DEFAULT_ADVANCED;
  return rest;
}

describe('弹框和说明框的文字', () => {
  it('地址端口不是 22 时带端口；类别名按协商失败的那一类', () => {
    expect(legacyWhere('192.168.1.1', 22)).toBe('192.168.1.1');
    expect(legacyWhere('sw.lan', 2222)).toBe('sw.lan:2222');
    expect(legacyQuestionText({ host: '192.168.1.1', port: 22, algorithmKind: 'kex' })).toEqual({
      intro: '服务器 192.168.1.1 仅支持旧加密算法，连接的安全性较低。此情况常见于交换机、路由器等旧设备。',
      ask: '是否使用旧算法连接？',
      offeredLabel: '服务器支持的密钥交换算法：',
    });
    expect(legacyQuestionText({ host: 'h', port: 22, algorithmKind: 'hostKey' }).offeredLabel).toBe('服务器支持的主机密钥算法：');
    expect(legacyQuestionText({ host: 'h', port: 22, algorithmKind: 'cipher' }).offeredLabel).toBe('服务器支持的加密算法：');
    expect(legacyQuestionText({ host: 'h', port: 22, algorithmKind: 'mac' }).offeredLabel).toBe('服务器支持的消息校验算法：');
  });

  it('状态栏说明框按密钥交换、主机密钥、加密、校验排，不认识的类别不列', () => {
    const list = [
      { kind: 'mac', name: 'hmac-sha1' },
      { kind: 'cipher', name: '3des-cbc' },
      { kind: 'weird', name: 'x' },
      { kind: 'hostKey', name: 'ssh-dss' },
      { kind: 'kex', name: KEX },
    ] as LegacyAlgorithm[];
    expect(legacyRows(list)).toEqual([
      { label: '密钥交换', name: KEX },
      { label: '主机密钥', name: 'ssh-dss' },
      { label: '加密', name: '3des-cbc' },
      { label: '校验', name: 'hmac-sha1' },
    ]);
  });
});

describe('连接清单里的开关', () => {
  it('旧数据没有这一项读成 false；只认 true，别的值一律 false', () => {
    const raw = {
      version: 1,
      folders: [],
      servers: [
        { ...record('a'), advanced: oldAdvanced() },
        { ...record('b'), advanced: { ...oldAdvanced(), legacyAlgorithms: true } },
        { ...record('c'), advanced: { ...oldAdvanced(), legacyAlgorithms: 'true' } },
        { ...record('d'), advanced: { ...oldAdvanced(), legacyAlgorithms: 1 } },
        { ...record('e'), advanced: undefined },
      ],
    };
    const data = normalizeHosts(raw, { version: 1, folders: [], servers: [] });
    expect(data.servers.map((s) => [s.id, s.advanced.legacyAlgorithms])).toEqual([
      ['a', false],
      ['b', true],
      ['c', false],
      ['d', false],
      ['e', false],
    ]);
  });

  it('带着不认识的字段读进来、在连接设置里编辑、保存后字段还在（老版本编辑新数据同理）', () => {
    // 更新版本写的：多了一项本版本不认识的 futureOption
    const raw = { version: 1, folders: [], servers: [{ ...record('srv_new'), advanced: { ...DEFAULT_ADVANCED, legacyAlgorithms: true, futureOption: 'x' } }] };
    hostsStore.set(normalizeHosts(raw, { version: 1, folders: [], servers: [] }));
    const s = getServer(hostsStore.get(), 'srv_new')!;
    expect(s.advanced).toMatchObject({ legacyAlgorithms: true, futureOption: 'x' });
    // 连接设置弹窗（EditConnectionDialog 的 formFor、save）：表单里的 advanced 整体展开，改了终端类型再保存
    const formAdvanced = { ...DEFAULT_ADVANCED, ...s.advanced, termType: 'vt100' };
    updateServer('srv_new', sshServerInput({ ...s, parentId: '', advanced: formAdvanced }));
    expect(getServer(hostsStore.get(), 'srv_new')!.advanced).toMatchObject({ termType: 'vt100', legacyAlgorithms: true, futureOption: 'x' });

    // 老版本（不认识 legacyAlgorithms）读、编辑、保存：它的 normalize 和弹窗都是整体展开 advanced，这一项原样留着
    const oldRead = { ...oldAdvanced(), ...getServer(hostsStore.get(), 'srv_new')!.advanced };
    const oldSaved = { ...oldRead, keepAliveSecs: 30 };
    expect(oldSaved).toMatchObject({ legacyAlgorithms: true, keepAliveSecs: 30 });
  });

  it('同步：解析云端记录、比较时 advanced 整体展开，这一项和不认识的字段都能原样过', () => {
    const cloud = { ...record('srv_c'), advanced: { ...DEFAULT_ADVANCED, legacyAlgorithms: true, futureOption: 1 } };
    const parsed = parseServer('srv_c', cloud)!;
    expect(parsed.advanced).toMatchObject({ legacyAlgorithms: true, futureOption: 1 });
    // 老版本的云端记录没有这一项：补成 false
    expect(parseServer('srv_o', { ...record('srv_o'), advanced: oldAdvanced() })!.advanced.legacyAlgorithms).toBe(false);
    // 开关不同的两台不算同一台（首次合并去重时不会合成一台）
    const on = serverShape(record('x', { advanced: { ...DEFAULT_ADVANCED, legacyAlgorithms: true } }), (id) => id);
    const off = serverShape(record('x'), (id) => id);
    expect(on).not.toEqual(off);
  });
});

describe('导出、导入 EverShell 文件', () => {
  const importText = (text: string, into: HostsData = { version: 1, folders: [], servers: [] }) => {
    const parsed = parseEverShell([{ path: 'export.json', bytes: new TextEncoder().encode(text) }]);
    const selected = new Set([...parsed.folders.map((f) => f.id), ...parsed.servers.map((s) => s.id)]);
    return { parsed, out: mergeImport(into, parsed, { selected, policy: 'overwrite', target: { kind: 'root' }, now: T }) };
  };

  it('导出带着这一项，导回原样；白名单只认 true / false', () => {
    const data: HostsData = {
      version: 1,
      folders: [],
      servers: [record('on', { name: 'on', advanced: { ...DEFAULT_ADVANCED, legacyAlgorithms: true } }), record('off', { name: 'off' })],
    };
    const file = buildExport(data, null, new Date(T));
    expect(file.servers.map((s) => s.advanced.legacyAlgorithms)).toEqual([true, false]);
    const { out } = importText(JSON.stringify(file));
    const byName = (n: string) => out.data.servers.find((s) => s.name === n)!;
    expect(byName('on').advanced.legacyAlgorithms).toBe(true);
    expect(byName('off').advanced.legacyAlgorithms).toBe(false);

    // 文件里被改成别的类型：不认，按默认（不允许）
    const tampered = JSON.parse(JSON.stringify(file)) as { servers: { advanced: Record<string, unknown> }[] };
    tampered.servers[0]!.advanced.legacyAlgorithms = 'yes';
    tampered.servers[1]!.advanced.legacyAlgorithms = 1;
    const { parsed, out: out2 } = importText(JSON.stringify(tampered));
    expect(parsed.servers.map((s) => s.advanced?.legacyAlgorithms)).toEqual([false, false]);
    expect(out2.data.servers.map((s) => s.advanced.legacyAlgorithms)).toEqual([false, false]);
  });
});

// ---------- 会话管理 ----------

function memorySecrets(): SecretStore {
  const data = new Map<string, string>();
  return {
    available: true,
    get: async (id) => data.get(id) ?? null,
    set: async (id, v) => void data.set(id, v),
    remove: async (id) => void data.delete(id),
  };
}

/** 假连接：只实现会话层用到的几样；能暂停（搬家）、按编号接回 */
function fakeSession(ref: string, legacy: LegacyAlgorithm[] | undefined): SshSession {
  return {
    hostKeyFingerprint: 'SHA256:test',
    ref,
    ...(legacy ? { legacyAlgorithms: legacy } : {}),
    write() {},
    ack() {},
    resize() {},
    close() {},
    watchMonitor: (_cb: (s: MonitorSnapshot) => void) => () => {},
    setMonitorDetail() {},
    systemInfo: () => new Promise(() => {}),
    homeDir: () => Promise.reject(new Error('测试里不列目录')),
    detach: async () => {},
  } as unknown as SshSession;
}

type Script = (opts: ConnectOptions, n: number) => 'ok' | 'hang' | Error;

/** 只支持旧算法的服务器：没允许就报 LegacyAlgorithmsError，允许了连上并带着用到的旧算法 */
const legacyOnly: Script = (opts) => (opts.legacyAlgorithms ? 'ok' : new LegacyAlgorithmsError(MSG, 'kex', [KEX]));

function setup(script: Script = legacyOnly) {
  const calls: ConnectOptions[] = [];
  const backend = {
    secrets: memorySecrets(),
    async connect(opts: ConnectOptions, _handlers: ShellHandlers): Promise<SshSession> {
      calls.push(opts);
      const r = script(opts, calls.length);
      if (r === 'hang') return new Promise(() => {});
      if (r instanceof Error) throw r;
      return fakeSession(`b${calls.length}`, opts.legacyAlgorithms ? USED.map((a) => ({ ...a })) : []);
    },
    async adopt(ref: string): Promise<SshSession> {
      return fakeSession(ref, undefined);
    },
  } as unknown as SshBackend;
  const window = () => new SessionManager(backend, { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false });
  const manager = window();
  type Internals = { connect(entry: unknown): Promise<void>; entries: Map<string, { term: Terminal; options: OpenSessionOptions }> };
  const internals = (m: SessionManager) => m as unknown as Internals;
  const open = (opts: Partial<OpenSessionOptions> = {}, m: SessionManager = manager, ai?: { client: string }) => {
    const id = m.openSession(
      { serverId: null, name: 'sw', host: '192.168.1.1', port: 22, user: 'admin', auth: { type: 'password', password: 'pw' }, ...opts },
      null,
      ai ?? null,
    );
    // 真界面里是终端第一次显示（attach）时开始连
    void internals(m).connect(internals(m).entries.get(id));
    return id;
  };
  const info = (id: string, m: SessionManager = manager) => m.getSnapshot().tabs.find((t) => t.id === id)!.session!;
  const options = (id: string, m: SessionManager = manager) => internals(m).entries.get(id)!.options;
  /** 弹框：记下问了什么，按 answer 回答（给的是 Promise 时等它） */
  const asked: LegacyQuestion[] = [];
  const answer = (decision: LegacyDecision | Promise<LegacyDecision>) =>
    manager.setLegacyPrompt(async (q) => {
      asked.push(q);
      return decision;
    });
  return { manager, window, calls, open, info, options, asked, answer };
}

const settle = () => new Promise((r) => setTimeout(r, 5));

function deferred<T>() {
  let resolve!: (v: T) => void;
  const promise = new Promise<T>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

describe('SessionManager 服务器只支持旧算法', () => {
  beforeEach(() => {
    hostsStore.set({ version: 1, folders: [], servers: [record('srv_sw', { name: '老交换机', host: '192.168.1.1' })] });
  });

  it('「允许并保存」：问的时候标签保持「正在连接…」；服务器设置里打开开关并保存，再连时允许旧算法', async () => {
    const t = setup();
    const wait = deferred<LegacyDecision>();
    t.answer(wait.promise);
    const id = t.open({ serverId: 'srv_sw' });
    await settle();
    expect(t.asked).toEqual([{ host: '192.168.1.1', port: 22, algorithmKind: 'kex', offered: [KEX], canSave: true }]);
    expect(t.info(id)).toMatchObject({ status: 'connecting', error: null });
    expect(t.calls.map((c) => c.legacyAlgorithms)).toEqual([false]);

    wait.resolve('save');
    await settle();
    expect(getServer(hostsStore.get(), 'srv_sw')!.advanced.legacyAlgorithms).toBe(true);
    expect(t.calls.map((c) => c.legacyAlgorithms)).toEqual([false, true]);
    expect(t.info(id)).toMatchObject({ status: 'connected', legacy: USED });
    // 存进了服务器设置，标签上不另记「仅本次允许」
    expect(t.options(id).legacyAlgorithms).toBeUndefined();
  });

  it('「仅本次允许」：服务器设置不变；同一标签重连（含按连接管理器里的最新设置重连）照样允许，不再问', async () => {
    const t = setup();
    t.answer('once');
    const id = t.open({ serverId: 'srv_sw' });
    await settle();
    expect(t.asked).toHaveLength(1);
    expect(getServer(hostsStore.get(), 'srv_sw')!.advanced.legacyAlgorithms).toBe(false);
    expect(t.calls.map((c) => c.legacyAlgorithms)).toEqual([false, true]);
    expect(t.info(id)).toMatchObject({ status: 'connected', legacy: USED });

    t.manager.disconnect(id);
    t.manager.reconnect(id);
    await settle();
    // 界面的重连流程（use-session-host.ts 的 useReconnect）按连接管理器里的最新设置换了连接参数
    t.manager.disconnect(id);
    t.manager.reconnect(id, { serverId: 'srv_sw', name: '老交换机', host: '192.168.1.1', port: 22, user: 'admin', auth: { type: 'password', password: 'pw' } });
    await settle();
    expect(t.calls.map((c) => c.legacyAlgorithms)).toEqual([false, true, true, true]);
    expect(t.asked).toHaveLength(1);
    expect(t.info(id).status).toBe('connected');
  });

  it('快速连接没有「允许并保存」；「取消」和主机密钥取消一样是「未连接」', async () => {
    const t = setup();
    t.answer('cancel');
    const id = t.open();
    await settle();
    expect(t.asked.map((q) => q.canSave)).toEqual([false]);
    expect(t.calls).toHaveLength(1);
    expect(t.info(id)).toMatchObject({ status: 'closed', cancelled: true, error: '连接已取消', legacy: [] });
  });

  it('界面没挂弹框时当作取消', async () => {
    const t = setup();
    const id = t.open();
    await settle();
    expect(t.info(id)).toMatchObject({ status: 'closed', cancelled: true });
  });

  it('开关已开却仍报这个错：不再弹框，按普通的连接失败', async () => {
    updateServer('srv_sw', { advanced: { ...DEFAULT_ADVANCED, legacyAlgorithms: true } });
    const t = setup(() => new LegacyAlgorithmsError(MSG, 'kex', [KEX]));
    t.answer('save');
    const id = t.open({ serverId: 'srv_sw' });
    await settle();
    expect(t.asked).toEqual([]);
    expect(t.calls.map((c) => c.legacyAlgorithms)).toEqual([true]);
    expect(t.info(id)).toMatchObject({ status: 'error', error: MSG, cancelled: false });
  });

  it('服务器设置里开着：直接带上，不问；用到的旧算法取自会话，没用到是空的', async () => {
    updateServer('srv_sw', { advanced: { ...DEFAULT_ADVANCED, legacyAlgorithms: true } });
    const t = setup(() => 'ok');
    t.answer('cancel');
    const a = t.open({ serverId: 'srv_sw' });
    const quick = t.open({ host: 'new.example' });
    await settle();
    expect(t.asked).toEqual([]);
    expect(t.calls.map((c) => c.legacyAlgorithms)).toEqual([true, false]);
    expect(t.info(a).legacy).toEqual(USED);
    expect(t.info(quick).legacy).toEqual([]);
  });

  it('后端不报用到哪些旧算法时当作没用到；重新连接一开始就清掉上次的', async () => {
    let mode: 'ok' | 'hang' = 'ok';
    const t = setup((opts) => (opts.legacyAlgorithms ? mode : new LegacyAlgorithmsError(MSG, 'kex', [KEX])));
    t.answer('once');
    const id = t.open();
    await settle();
    expect(t.info(id).legacy).toEqual(USED);
    t.manager.disconnect(id);
    mode = 'hang';
    t.manager.reconnect(id);
    await settle();
    expect(t.info(id)).toMatchObject({ status: 'connecting', legacy: [] });
  });

  it('复制会话沿用「仅本次允许」：快速连接照原参数，保存过的服务器换成连接管理器里的设置也沿用', async () => {
    // web.example 是支持新算法的服务器
    const t = setup((opts, n) => (opts.host === 'web.example' ? 'ok' : legacyOnly(opts, n)));
    t.answer('once');
    const quick = t.open();
    const saved = t.open({ serverId: 'srv_sw', name: '老交换机' });
    await settle();
    expect(t.asked).toHaveLength(2);

    const dupQuick = t.manager.duplicateSession(quick)!;
    const dupSaved = t.manager.duplicateSession(saved, {
      serverId: 'srv_sw',
      name: '老交换机',
      host: '192.168.1.1',
      port: 22,
      user: 'admin',
      auth: { type: 'password', password: 'pw' },
    })!;
    expect(t.options(dupQuick).legacyAlgorithms).toBe(true);
    expect(t.options(dupSaved).legacyAlgorithms).toBe(true);
    // 没「仅本次允许」过的不带
    const plain = t.open({ host: 'web.example' });
    await settle();
    expect(t.options(t.manager.duplicateSession(plain)!).legacyAlgorithms).toBeUndefined();
  });

  it('AI 接入开的标签同样弹框等人点', async () => {
    const t = setup();
    const wait = deferred<LegacyDecision>();
    t.answer(wait.promise);
    const id = t.open({ serverId: 'srv_sw' }, t.manager, { client: 'Claude' });
    await settle();
    expect(t.asked).toHaveLength(1);
    expect(t.info(id).status).toBe('connecting');
    wait.resolve('cancel');
    await settle();
    expect(t.info(id)).toMatchObject({ status: 'closed', cancelled: true });
  });

  it('移到别的窗口：用到的旧算法、「仅本次允许」都跟着走', async () => {
    const t = setup();
    t.answer('once');
    const a = t.manager;
    const b = t.window();
    const id = t.open();
    await settle();
    const pack = await a.exportSession(id);
    const decoded = decodePack(encodePack(pack))!;
    expect(decoded.info.legacy).toEqual(USED);
    expect(decoded.options.legacyAlgorithms).toBe(true);
    const moved = await b.importSession(decoded);
    expect(t.info(moved, b)).toMatchObject({ status: 'connected', legacy: USED });
    expect(t.options(moved, b).legacyAlgorithms).toBe(true);
  });
});
