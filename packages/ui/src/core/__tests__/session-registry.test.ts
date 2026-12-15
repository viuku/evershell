import type { Terminal } from '@xterm/xterm';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  LegacyAlgorithmsError,
  type AiChannelPlatform,
  type AiReply,
  type AiRequest,
  type ConnectOptions,
  type FileEntry,
  type SecretStore,
  type ShellHandlers,
  type SshBackend,
  type SshSession,
  type TransferProgress,
  type WindowsPlatform,
} from '../../types';
import { AI_MESSAGES, AiChannel, type AiConfirmPrompt, type AiConfirmRequest } from '../ai-channel';
import { AI_TIMING, AiCancelled, tailLines } from '../ai-shell';
import { normalizeAiLog, normalizeAiSettings, type AiLogData, type AiSettings } from '../ai-store';
import { EMPTY_CONNECT_STATUS, type ConnectStatusData } from '../connect-status';
import { DEFAULT_ADVANCED, type HostsData, type ServerRecord } from '../hosts-store';
import { basename, parentPath } from '../paths';
import { localChannelPair, RemoteEdit, type ToEditor } from '../remote-edit';
import { SessionAgent } from '../session-agent';
import { SessionManager, type OpenSessionOptions } from '../session-manager';
import { decodePack, encodePack, type SessionPack } from '../session-move';
import { LAND_TIMEOUT_MS, SessionRegistry, WINDOW_UNRESPONSIVE } from '../session-registry';
import { Store } from '../store';
import { VersionedStore } from '../versioned-store';
import { RPC_TIMEOUT_MS, type RpcPort } from '../window-rpc';

// 会话总表（主窗口）和会话代理（小窗）接在一起测：两个以上的 SessionManager 当窗口，一对对内存里的消息口当窗口间消息，
// 假后端里的连接两个窗口共用（detach 之后的输出排着，adopt 时补发，同桌面端的出口），shell 照 bash 回答 AI 的钩子

beforeAll(() => {
  (globalThis as { document?: unknown }).document = {
    createElement: () => ({ className: '', isConnected: false, clientWidth: 0, clientHeight: 0, remove() {} }),
  };
});

const timing = { ...AI_TIMING };
beforeAll(() => Object.assign(AI_TIMING, { settleQuiet: 20, settleMax: 300, markerWait: 300, quietDone: 100 }));
afterAll(() => Object.assign(AI_TIMING, timing));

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

const enc = new TextEncoder();
const dec = new TextDecoder();
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const flush = async () => {
  for (let i = 0; i < 20; i++) await sleep(0);
};

async function until(cond: () => boolean, ms = 3000): Promise<void> {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('等待超时');
    await sleep(5);
  }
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

function memorySecrets(): SecretStore {
  return { available: false, get: async () => null, set: async () => {}, remove: async () => {} };
}

const HOSTS: Record<string, string> = { srv_a: 'a.example', srv_b: 'b.example' };

function server(id: string): ServerRecord {
  return {
    id,
    parentId: null,
    name: id,
    host: HOSTS[id] ?? `${id}.example`,
    port: 22,
    user: 'root',
    note: '',
    proto: 'ssh',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: { ...DEFAULT_ADVANCED },
    forwards: [],
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    lastConnectedAt: null,
  };
}

const optionsFor = (serverId: string): OpenSessionOptions => ({
  serverId,
  name: serverId,
  host: HOSTS[serverId] ?? `${serverId}.example`,
  port: 22,
  user: 'root',
  auth: { type: 'password', password: 'pw' },
});

/** 后端里的一条连接 */
interface Conn {
  ref: string;
  host: string;
  handlers: ShellHandlers | null;
  queue: ({ data: Uint8Array } | { exit: [number | null, string | null] })[];
  written: string[];
  token: string | null;
  closed: boolean;
}

/** 弹出来的确认框 */
interface Prompt {
  request: AiConfirmRequest;
  signal: AbortSignal;
  answer(v: boolean): void;
  closed: boolean;
  answered: boolean;
}

function prompter(list: Prompt[]): AiConfirmPrompt {
  return (request, signal) =>
    new Promise<boolean>((resolve) => {
      const p: Prompt = {
        request,
        signal,
        closed: false,
        answered: false,
        answer: (v) => {
          p.answered = true;
          resolve(v);
        },
      };
      signal.addEventListener(
        'abort',
        () => {
          p.closed = true;
          resolve(false);
        },
        { once: true },
      );
      list.push(p);
    });
}

/** 等 list 里出现一个开着的确认框，点允许 */
async function approveIn(list: Prompt[]): Promise<void> {
  await until(() => list.some((p) => !p.closed && !p.answered));
  list.find((p) => !p.closed && !p.answered)!.answer(true);
}

/** 小窗：一个 SessionManager 加它的代理 */
interface Small {
  label: string;
  manager: SessionManager;
  agent: SessionAgent;
  prompts: Prompt[];
  stop(): void;
  /** 小窗里那个会话现在的标签编号（原位接回后会变） */
  id(): string;
}

function internals(m: SessionManager) {
  return m as unknown as { connect(entry: unknown): Promise<void>; entries: Map<string, { term: Terminal; started: boolean }> };
}

function screen(m: SessionManager, id: string): string {
  const term = internals(m).entries.get(id)!.term;
  return tailLines(term.buffer.active, 200).join('\n');
}

/** 默认的命令：echo、seq、false，longjob 先不结束 */
function defaultReply(line: string): { out: string; code: number } | null {
  if (line === 'longjob') return null;
  if (line === 'false') return { out: '', code: 1 };
  if (line.startsWith('echo ')) return { out: `${line.slice(5)}\r\n`, code: 0 };
  const seq = /^seq (\d+)$/.exec(line);
  if (seq) return { out: Array.from({ length: Number(seq[1]) }, (_, i) => `${i + 1}\r\n`).join(''), code: 0 };
  return { out: 'ok\r\n', code: 0 };
}

function world(opts: { clock?: ReturnType<typeof manualClock> } = {}) {
  const conns: Conn[] = [];
  const held: { conn: Conn; line: string }[] = [];
  const fs = new Map<string, Map<string, { data: Uint8Array; mtime: number }>>();
  const fileAccessCalls: string[] = [];
  let mtime = 100;
  const connectStatus = new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS);

  const emit = (conn: Conn, text: string) => {
    const data = enc.encode(text);
    if (conn.handlers) conn.handlers.onData(data);
    else conn.queue.push({ data });
  };
  const prompt = (conn: Conn, code: number) => `\x1b]7797;${conn.token};P;${code}\x07$ `;

  const shellWrite = (conn: Conn, s: string) => {
    conn.written.push(s);
    const probe = /7797;([0-9a-f]{16});S;/.exec(s);
    if (probe) {
      conn.token = probe[1]!;
      emit(conn, `${s}\n\x1b]7797;${conn.token};S;/bin/bash\x07$ `);
      return;
    }
    if (s.includes('__es_p()')) {
      emit(conn, `…\r\n${prompt(conn, 0)}`);
      return;
    }
    if (!conn.token || !s.endsWith('\r')) {
      emit(conn, s);
      return;
    }
    const line = s.slice(0, -1);
    emit(conn, `${line}\r\n`);
    const r = defaultReply(line);
    if (r === null) held.push({ conn, line });
    else emit(conn, `${r.out}${prompt(conn, r.code)}`);
  };

  const fsOf = (host: string) => {
    let m = fs.get(host);
    if (!m) fs.set(host, (m = new Map()));
    return m;
  };
  const fileOps = (conn: Conn) => ({
    homeDir: async () => '/root',
    listDir: async (): Promise<FileEntry[]> => [],
    async stat(path: string): Promise<FileEntry> {
      const f = fsOf(conn.host).get(path);
      if (!f) throw new Error('文件不存在');
      return { name: basename(path), kind: 'file', size: f.data.length, mtime: f.mtime, perm: '-rw-r--r--', owner: 'root', group: 'root' } as FileEntry;
    },
    async readFile(path: string, _max: number, onProgress?: (p: TransferProgress) => void): Promise<Uint8Array> {
      const f = fsOf(conn.host).get(path);
      if (!f) throw new Error('文件不存在');
      onProgress?.({ done: f.data.length, total: f.data.length });
      return f.data;
    },
    async upload(path: string, blob: Blob, onProgress?: (p: TransferProgress) => void): Promise<void> {
      const data = new Uint8Array(await blob.arrayBuffer());
      fsOf(conn.host).set(path, { data, mtime: ++mtime });
      onProgress?.({ done: data.length, total: data.length });
    },
  });

  const sessionFor = (conn: Conn): SshSession =>
    ({
      hostKeyFingerprint: 'SHA256:test',
      ref: conn.ref,
      write: (d: Uint8Array) => shellWrite(conn, dec.decode(d)),
      ack() {},
      resize() {},
      close: () => {
        conn.closed = true;
        conn.handlers = null;
      },
      watchMonitor: () => () => {},
      setMonitorDetail() {},
      systemInfo: () => new Promise(() => {}),
      ...fileOps(conn),
      async detach() {
        conn.handlers = null;
      },
    }) as unknown as SshSession;

  /** 这些主机只支持旧加密算法：没允许就报 LegacyAlgorithmsError（docs/specs/legacy-algorithms.md） */
  const legacyOnly = new Set<string>();
  const backend = {
    secrets: memorySecrets(),
    async connect(o: ConnectOptions, handlers: ShellHandlers): Promise<SshSession> {
      if (legacyOnly.has(o.host) && !o.legacyAlgorithms) {
        throw new LegacyAlgorithmsError('无法与服务器协商密钥交换算法：服务器仅支持旧加密算法', 'kex', ['diffie-hellman-group14-sha1']);
      }
      const conn: Conn = { ref: `b${conns.length + 1}`, host: o.host, handlers, queue: [], written: [], token: null, closed: false };
      conns.push(conn);
      setTimeout(() => emit(conn, 'Welcome\r\n$ '), 1);
      return sessionFor(conn);
    },
    async adopt(ref: string, _facts: unknown, handlers: ShellHandlers): Promise<SshSession> {
      const conn = conns.find((c) => c.ref === ref);
      if (!conn || conn.handlers || conn.closed) throw new Error('会话不在移动中');
      conn.handlers = handlers;
      for (const item of conn.queue.splice(0)) {
        if ('data' in item) handlers.onData(item.data);
        else handlers.onExit(...item.exit);
      }
      return sessionFor(conn);
    },
    fileAccess(ref: string): SshSession {
      fileAccessCalls.push(ref);
      const conn = conns.find((c) => c.ref === ref)!;
      return { ref, ...fileOps(conn) } as unknown as SshSession;
    },
  } as unknown as SshBackend;

  // ---- 窗口间消息 ----
  const mainHandlers = new Set<(label: string, m: unknown) => void>();
  const smallHandlers = new Map<string, Set<(m: unknown) => void>>();
  const focused: string[] = [];
  /** 这些小窗不再响应：发给它们的消息丢掉 */
  const unresponsive = new Set<string>();
  /** 主窗口发给各小窗的消息 */
  const sentTo: { label: string; message: unknown }[] = [];
  /** 冒充某个小窗给主窗口发一条消息 */
  const fromSmall = (label: string, message: unknown) =>
    queueMicrotask(() => {
      for (const h of mainHandlers) h(label, message);
    });
  /** 主窗口收回小窗的请求；answer 是平台的答复（true：小窗没接上，平台关掉它；false：小窗已经接上了） */
  const reclaims: { label: string; ref: string | null }[] = [];
  const reclaimState = { answer: true };
  const platform = {
    async reclaim(label: string, ref: string | null) {
      reclaims.push({ label, ref });
      if (!reclaimState.answer) return false;
      // 桌面端由 Rust 销毁小窗，主窗口随后收到 gone
      smallHandlers.delete(label);
      queueMicrotask(() => {
        for (const h of mainHandlers) h(label, { type: 'gone' });
      });
      return true;
    },
    post(label: string, message: unknown) {
      sentTo.push({ label, message });
      if (unresponsive.has(label)) return;
      queueMicrotask(() => {
        for (const h of smallHandlers.get(label) ?? []) h(message);
      });
    },
    listen(handler: (label: string, m: unknown) => void) {
      mainHandlers.add(handler);
      return () => void mainHandlers.delete(handler);
    },
    focus: (label: string) => void focused.push(label),
  } as unknown as WindowsPlatform;
  const portFor = (label: string): RpcPort => {
    const set = new Set<(m: unknown) => void>();
    smallHandlers.set(label, set);
    return {
      post: (message) => {
        if (unresponsive.has(label)) return;
        queueMicrotask(() => {
          for (const h of mainHandlers) h(label, message);
        });
      },
      listen: (h) => {
        set.add(h);
        return () => void set.delete(h);
      },
    };
  };

  const look = { theme: {}, fontSize: 12, fontFamily: 'monospace', isLight: false };
  /** 一个窗口：新开的会话马上连（真界面里是终端第一次显示时连） */
  const newManager = () => {
    const m = new SessionManager(backend, look, { connectStatus });
    m.subscribe(() => {
      for (const e of internals(m).entries.values()) {
        if (e.started) continue;
        e.started = true;
        void internals(m).connect(e);
      }
    });
    return m;
  };

  const main = newManager();
  let edit: RemoteEdit | null = null;
  let mainFocus = 0;
  const registry = new SessionRegistry(main, {
    windows: platform,
    fileAccess: (ref) => backend.fileAccess!(ref),
    remoteEdit: () => edit,
    focusMain: () => void mainFocus++,
    ...(opts.clock ? { clock: opts.clock } : {}),
  });
  registry.start();

  let seq = 0;
  async function openSmall(pack: SessionPack, label: string): Promise<Small> {
    const manager = newManager();
    const prompts: Prompt[] = [];
    const port = portFor(label);
    const agent = new SessionAgent(manager, port, prompter(prompts));
    const id = await manager.importSession(decodePack(encodePack(pack))!);
    // 同 SessionWindow.land：接上了告诉主窗口
    port.post({ rpc: 'event', event: 'landed' });
    const stop = agent.start(id);
    return {
      label,
      manager,
      agent,
      prompts,
      stop,
      id: () => manager.getSnapshot().tabs.find((t) => t.session && !t.info)!.session!.id,
    };
  }

  /** 主窗口的标签移到一个新小窗；during 在包交给小窗之前调 */
  async function moveOut(localId: string, during?: () => void): Promise<Small> {
    let win!: Small;
    await registry.moveOut(localId, async (pack) => {
      during?.();
      const label = `session-${++seq}`;
      win = await openSmall(pack, label);
      return label;
    });
    await flush();
    return win;
  }

  /** 小窗放回主窗口（放回最后），小窗关掉 */
  async function putBack(win: Small): Promise<string> {
    const pack = await win.manager.exportSession(win.id());
    const id = await registry.takeBack(win.label, decodePack(encodePack(pack))!, null);
    closeSmall(win);
    await flush();
    return id;
  }

  /** 小窗没了（平台发 gone） */
  function closeSmall(win: Small): void {
    win.stop();
    smallHandlers.delete(win.label);
    queueMicrotask(() => {
      for (const h of mainHandlers) h(win.label, { type: 'gone' });
    });
  }

  /** 在主窗口直接开一个 AI 标签页（不经控制器），等钩子装好 */
  async function openAi(serverId: string): Promise<string> {
    const id = main.openSession(optionsFor(serverId), null, { client: 'Claude Code' });
    await until(() => main.aiShell(id)?.phase === 'ready');
    return id;
  }

  async function openSsh(serverId: string): Promise<string> {
    const id = main.openSession(optionsFor(serverId));
    await until(() => main.connected(id) !== null);
    await flush();
    return id;
  }

  /** 挂着的命令输出一段 */
  const emitHeld = (text: string) => emit(held[0]!.conn, text);
  /** 挂着的命令结束 */
  const finish = (line: string, out: string, code = 0) => {
    const i = held.findIndex((h) => h.line === line);
    const [h] = held.splice(i, 1);
    emit(h!.conn, `${out}${prompt(h!.conn, code)}`);
  };

  return {
    conns,
    held,
    legacyOnly,
    fsOf,
    fileAccessCalls,
    connectStatus,
    main,
    registry,
    focused,
    unresponsive,
    sentTo,
    fromSmall,
    reclaims,
    reclaimState,
    mainFocus: () => mainFocus,
    setEdit: (e: RemoteEdit) => (edit = e),
    openSmall,
    moveOut,
    putBack,
    closeSmall,
    openAi,
    openSsh,
    emitHeld,
    finish,
  };
}

type World = ReturnType<typeof world>;

let storeSeq = 0;

/** 真的 AI 控制器接在总表上 */
function controller(w: World) {
  const n = ++storeSeq;
  const hosts = new Store<HostsData>({ version: 1, folders: [], servers: [server('srv_a'), server('srv_b')] });
  const settings = new VersionedStore<AiSettings>(`test.reg.ai.${n}`, { version: 1, enabled: true, denied: [], deniedFolders: [] }, normalizeAiSettings, 1);
  const log = new VersionedStore<AiLogData>(`test.reg.log.${n}`, { version: 1, entries: [] }, normalizeAiLog, 1);
  let handler: ((r: AiRequest, signal: AbortSignal) => Promise<AiReply>) | null = null;
  const platform: AiChannelPlatform = {
    setEnabled: async () => {},
    onRequest(h) {
      handler = h;
      return () => {
        handler = null;
      };
    },
    helperPath: async () => '/Applications/EverShell.app/Contents/MacOS/EverShell',
    focusMain: () => {
      throw new Error('有 focusFor 时不该再切主窗口');
    },
  };
  const channel = new AiChannel({
    platform,
    manager: w.registry,
    authFor: async () => ({ type: 'password', password: 'pw' }),
    hosts,
    settings,
    log,
    connectStatus: w.connectStatus,
    addHistory: () => {},
    focusFor: (serverId) => w.registry.focusFor(serverId),
  });
  const mainPrompts: Prompt[] = [];
  let asked = 0;
  channel.setConfirmPrompt((request, signal) => {
    asked++;
    return w.registry.confirm(request, signal, prompter(mainPrompts));
  });
  channel.start();
  /** signal：平台转来的“这次调用作废” */
  const call = (tool: string, args: unknown = {}, signal: AbortSignal = new AbortController().signal) => {
    if (!handler) throw new Error('没挂请求处理');
    return handler({ client: 'Claude Code', tool, args }, signal);
  };
  /** 第一次用 srv_a：在主窗口确认，开 AI 标签页，跑一条 echo */
  const first = async () => {
    const reply = call('run_command', { server: 'srv_a', command: 'echo hi' });
    await approveIn(mainPrompts);
    expect(await reply).toEqual(ok('[exit 0]\nhi'));
    return w.registry.aiSessionFor('srv_a')!.id;
  };
  return {
    channel,
    call,
    first,
    mainPrompts,
    asked: () => asked,
    /** 操作记录，最旧的在前（存的时候最新的在前） */
    entries: () => log.get().entries.map((e) => [e.kind, e.text]).reverse(),
  };
}

const ok = (text: string): AiReply => ({ ok: true, text });
const err = (error: string): AiReply => ({ ok: false, error });
const textOf = (r: AiReply) => (r.ok ? ('text' in r ? r.text : JSON.stringify(r)) : `错误：${r.error}`);
/** 命令记录里的时刻和耗时每次跑都不同 */
const normalize = (s: string) => s.replace(/\d\d:\d\d:\d\d/g, 'HH:MM:SS').replace(/\t[\d.]+ 秒\t/g, '\t耗时\t');

// ---------- 编号 ----------

describe('会话总表：编号', () => {
  it('ids_stay_stable_across_move_out_and_back：搬出、放回、再搬出，对外的编号和句柄始终不变，期间控制器一直看得到它、只看到一个', async () => {
    const w = world();
    const id = await w.openAi('srv_a');
    const handle = w.registry.aiShell(id);
    expect(handle).not.toBeNull();
    const seen: string[] = [];
    w.registry.subscribe(() => {
      const snap = w.registry.getSnapshot();
      const ai = snap.tabs.filter((t) => !t.info && t.session?.ai && t.session.serverId === 'srv_a');
      seen.push(ai.map((t) => t.session!.id).join(',') || '无');
    });

    const win = await w.moveOut(id);
    expect(w.main.getSnapshot().tabs.some((t) => t.session?.id === id)).toBe(false);
    expect(w.registry.aiSessionFor('srv_a')?.id).toBe(id);
    expect(w.registry.aiShell(id)).toBe(handle);

    const back = await w.putBack(win);
    expect(back).not.toBe(id);
    expect(w.registry.stableId(back)).toBe(id);
    expect(w.registry.aiSessionFor('srv_a')?.id).toBe(id);
    expect(w.registry.aiShell(id)).toBe(handle);

    const again = await w.moveOut(back);
    expect(w.registry.aiSessionFor('srv_a')?.id).toBe(id);
    const back2 = await w.putBack(again);
    expect(w.registry.stableId(back2)).toBe(id);
    expect(w.registry.aiShell(id)).toBe(handle);

    expect(seen.length).toBeGreaterThan(0);
    expect(new Set(seen)).toEqual(new Set([id]));
  });

  it('搬出时小窗没开出来：在主窗口原位接回，编号不变，AI 照常能用', async () => {
    const w = world();
    const id = await w.openAi('srv_a');
    const other = w.main.openNewTab();
    w.main.activate(id);
    await expect(
      w.registry.moveOut(id, async () => {
        throw new Error('无法打开会话窗口：测试');
      }),
    ).rejects.toThrow('无法打开会话窗口：测试');
    const tabs = w.main.getSnapshot().tabs;
    const local = tabs.find((t) => t.session && w.registry.stableId(t.session.id) === id)!;
    // 回到原来的位置：在后面那个标签前面
    expect(tabs.map((t) => t.id).indexOf(local.id)).toBe(tabs.map((t) => t.id).indexOf(other) - 1);
    expect(w.registry.aiSessionFor('srv_a')?.id).toBe(id);
    expect(await w.registry.aiShell(id)!.run('echo back', 2000)).toMatchObject({ kind: 'done', output: ['back'] });
  });
});

// ---------- 移出后等小窗接上（评审第 1 条） ----------

describe('会话总表：移出后等小窗接上', () => {
  /** 主窗口里稳定编号是 id 的会话标签 */
  const mainTab = (w: World, id: string) => w.main.getSnapshot().tabs.find((t) => t.session && !t.info && w.registry.stableId(t.session.id) === id);

  it('move_out_rolls_back_when_window_never_lands：小窗一直不报接上，到时收回，在原位用同一个包接回，终端内容、连接都在', async () => {
    const clock = manualClock();
    const w = world({ clock });
    const id = await w.openSsh('srv_a');
    const conn = w.conns[0]!;
    w.main.sendCommand(id, 'echo before');
    await flush();
    const other = w.main.openNewTab();
    w.main.activate(id);
    let delivered = false;
    const result = w.registry
      .moveOut(id, async () => {
        delivered = true;
        return 'session-7';
      })
      .then(
        () => 'ok',
        (e: Error) => e.message,
      );
    await until(() => delivered);
    await flush();
    expect(mainTab(w, id)).toBeUndefined();
    // 等的时候控制器、编辑器照样看得到它
    expect(w.registry.getSnapshot().tabs.filter((t) => !t.info && t.session?.id === id)).toHaveLength(1);
    clock.advance(LAND_TIMEOUT_MS);
    expect(await result).toBe('新窗口未响应');
    expect(LAND_TIMEOUT_MS).toBeLessThan(RPC_TIMEOUT_MS);
    expect(w.reclaims).toEqual([{ label: 'session-7', ref: conn.ref }]);
    const back = mainTab(w, id)!;
    const ids = w.main.getSnapshot().tabs.map((t) => t.id);
    expect(ids.indexOf(back.id)).toBe(ids.indexOf(other) - 1);
    expect(screen(w.main, back.session!.id)).toContain('echo before');
    // 同一条连接接回来了，不是重连
    expect(w.conns).toHaveLength(1);
    w.main.sendCommand(back.session!.id, 'echo after');
    await flush();
    expect(screen(w.main, back.session!.id)).toContain('echo after');
    // 平台随后发来的「小窗没了」不影响已经接回的会话
    await flush();
    expect(w.registry.getSnapshot().tabs.filter((t) => !t.info && t.session?.id === id)).toHaveLength(1);
  });

  it('move_out_rolls_back_when_window_reports_failed：小窗报没接上（可能先于窗口名到），马上收回，原因照小窗说的', async () => {
    const w = world();
    const id = await w.openSsh('srv_a');
    const moving = w.registry.moveOut(id, async () => {
      w.fromSmall('session-8', { rpc: 'event', event: 'failed', data: { reason: '会话数据已损坏' } });
      await flush();
      return 'session-8';
    });
    await expect(moving).rejects.toThrow('会话数据已损坏');
    expect(w.reclaims).toEqual([{ label: 'session-8', ref: w.conns[0]!.ref }]);
    expect(mainTab(w, id)?.session?.status).toBe('connected');
  });

  it('move_out_rolls_back_when_window_closes_before_landing：小窗没报接上就没了，收回、原位接回，AI 句柄不变、照常能用', async () => {
    const w = world();
    const id = await w.openAi('srv_a');
    const handle = w.registry.aiShell(id);
    const moving = w.registry.moveOut(id, async () => {
      w.fromSmall('session-9', { type: 'gone' });
      return 'session-9';
    });
    await expect(moving).rejects.toThrow('新窗口已关闭');
    expect(w.reclaims.map((r) => r.label)).toEqual(['session-9']);
    expect(mainTab(w, id)).toBeDefined();
    expect(w.registry.aiShell(id)).toBe(handle);
    expect(await handle!.run('echo back', 2000)).toMatchObject({ kind: 'done', output: ['back'] });
  });

  it('move_out_keeps_window_when_it_already_attached：收回时平台说小窗已经接上了，会话留在小窗，不在主窗口再接一份', async () => {
    const clock = manualClock();
    const w = world({ clock });
    const id = await w.openSsh('srv_a');
    w.reclaimState.answer = false;
    let delivered = false;
    const moving = w.registry.moveOut(id, async () => {
      delivered = true;
      return 'session-10';
    });
    await until(() => delivered);
    await flush();
    clock.advance(LAND_TIMEOUT_MS);
    expect(await moving).toBe('session-10');
    expect(w.reclaims).toEqual([{ label: 'session-10', ref: w.conns[0]!.ref }]);
    expect(mainTab(w, id)).toBeUndefined();
    expect(w.registry.getSnapshot().tabs.filter((t) => !t.info && t.session?.id === id)).toHaveLength(1);
  });

  it('move_out_landed_does_not_reclaim：小窗照常接上（state 或 landed 到了），不收回', async () => {
    const w = world();
    const id = await w.openSsh('srv_a');
    await w.moveOut(id);
    expect(w.reclaims).toEqual([]);
    expect(mainTab(w, id)).toBeUndefined();
  });
});

// ---------- AI 转发 ----------

describe('会话总表：AI 转发', () => {
  it('ai_run_is_forwarded_to_owning_window：会话在小窗时命令在小窗的终端里跑，结果和在主窗口时一样，onSent 调一次', async () => {
    const w = world();
    const id = await w.openAi('srv_a');
    const inMain = await w.registry.aiShell(id)!.run('echo hi', 2000);
    const win = await w.moveOut(id);
    let sent = 0;
    const r = await w.registry.aiShell(id)!.run('echo hi', 2000, () => sent++);
    expect(r).toEqual(inMain);
    expect(r).toEqual({ kind: 'done', exitCode: 0, output: ['hi'], scrolledOut: false });
    expect(sent).toBe(1);
    expect(screen(win.manager, win.id()).split('\n').filter((l) => l === '$ echo hi')).toHaveLength(2);
    expect(w.registry.aiShell(id)!.mode).toBe('hook');
  });

  it('run_result_is_identical_when_moved_mid_command：命令跑到一半搬出、放回、搬出马上放回，答复和不搬时逐字相同，只记一条操作记录', async () => {
    type Step = (w: World, id: string) => Promise<void>;
    let current: Small | null = null;
    const out: Step = async (w, id) => {
      current = await w.moveOut(id);
    };
    const back: Step = async (w) => {
      await w.putBack(current!);
      current = null;
    };
    const none: Step = async () => {};
    async function scenario(pre: Step, mid: Step[]) {
      const w = world();
      const c = controller(w);
      const id = await c.first();
      await pre(w, id);
      const reply = c.call('run_command', { server: 'srv_a', command: 'longjob', timeout_seconds: 10 });
      await until(() => w.held.length === 1);
      w.emitHeld('part1\r\n');
      await flush();
      for (const step of mid) {
        // 放回之后会话在主窗口有新的本地编号
        const local = w.main.getSnapshot().tabs.find((t) => t.session && w.registry.stableId(t.session.id) === id)?.session?.id ?? id;
        await step(w, local);
      }
      w.finish('longjob', 'part2\r\n', 0);
      return { reply: await reply, commands: c.entries().filter(([k]) => k === 'command'), asked: c.asked() };
    }
    const control = await scenario(none, []);
    expect(control.reply).toEqual(ok('[exit 0]\npart1\npart2'));
    for (const [pre, mid] of [
      [none, [out]],
      [out, [back]],
      [none, [out, back]],
    ] as [Step, Step[]][]) {
      current = null;
      const r = await scenario(pre, mid);
      expect(r.reply).toEqual(control.reply);
      expect(r.commands).toEqual([
        ['command', 'echo hi'],
        ['command', 'longjob'],
      ]);
      expect(r.asked).toBe(1);
    }
  });

  it('command_finishing_during_move_is_not_lost：完成标记在暂停期间到达，接上后照样拿到结果和退出码', async () => {
    const w = world();
    const c = controller(w);
    const id = await c.first();
    const reply = c.call('run_command', { server: 'srv_a', command: 'longjob' });
    await until(() => w.held.length === 1);
    await w.moveOut(id, () => {
      expect(w.conns[0]!.handlers).toBeNull();
      w.finish('longjob', 'bye\r\n', 3);
    });
    expect(await reply).toEqual(ok('[exit 3]\nbye'));
  });

  it('run_timeout_is_not_extended_by_move：时限按最初的截止时刻算，搬家不重新计时', async () => {
    const w = world();
    const id = await w.openAi('srv_a');
    const t0 = Date.now();
    const running = w.registry.aiShell(id)!.run('longjob', 1000);
    await sleep(500);
    await w.moveOut(id);
    const r = await running;
    const elapsed = Date.now() - t0;
    expect(r.kind).toBe('running');
    expect(elapsed).toBeGreaterThanOrEqual(950);
    expect(elapsed).toBeLessThan(1400);
  });

  it('read_terminal_with_wait_survives_move：带等待的读取搬家后在新位置接着等，等的总时长不变，拿到搬家后的输出', async () => {
    const w = world();
    const c = controller(w);
    const id = await c.first();
    await c.call('run_command', { server: 'srv_a', command: 'longjob', timeout_seconds: 1 });
    const t0 = Date.now();
    const reading = c.call('read_terminal', { server: 'srv_a', lines: 5, wait_seconds: 0.8 });
    await sleep(200);
    await w.moveOut(id);
    w.emitHeld('after move\r\n');
    const r = await reading;
    const elapsed = Date.now() - t0;
    expect(textOf(r)).toContain('after move');
    expect(elapsed).toBeGreaterThanOrEqual(750);
    expect(elapsed).toBeLessThan(1150);
  });

  it('ai_controller_end_to_end_after_move：六个工具在会话搬去小窗后答复和没搬时相同，确认只问一次', async () => {
    async function scenario(moved: boolean) {
      const w = world();
      const c = controller(w);
      const id = await c.first();
      const win = moved ? await w.moveOut(id) : null;
      const out: string[] = [];
      out.push(textOf(await c.call('run_command', { server: 'srv_a', command: 'seq 3' })));
      out.push(textOf(await c.call('read_terminal', { server: 'srv_a', lines: 4 })));
      out.push(textOf(await c.call('list_commands', { server: 'srv_a' })));
      out.push(textOf(await c.call('read_command_output', { server: 'srv_a', id: 2 })));
      out.push(textOf(await c.call('send_input', { server: 'srv_a', text: 'echo typed', enter: true })));
      await flush();
      out.push(textOf(await c.call('read_terminal', { server: 'srv_a', since: 'last' })));
      out.push(textOf(await c.call('list_commands', { server: 'srv_a' })));
      out.push(textOf(await c.call('close_session', { server: 'srv_a' })));
      await flush();
      return { out: out.map(normalize), asked: c.asked(), w, win, id };
    }
    const control = await scenario(false);
    const moved = await scenario(true);
    expect(moved.out).toEqual(control.out);
    expect(control.out[0]).toBe('[exit 0]\n1\n2\n3');
    expect(moved.asked).toBe(1);
    // close_session 在小窗里断开、去掉 AI 标志
    const info = moved.win!.manager.getSnapshot().tabs.find((t) => t.session && !t.info)!.session!;
    expect(info).toMatchObject({ status: 'closed', ai: null });
    expect(moved.w.registry.aiSessionFor('srv_a')).toBeNull();
    expect(moved.w.conns[0]!.closed).toBe(true);
  });

  it('file_grant_uses_remote_ref：文件工具给的会话号是小窗上报的；小窗里重连后给新的', async () => {
    const w = world();
    const c = controller(w);
    const id = await c.first();
    const win = await w.moveOut(id);
    expect(await c.call('read_file', { server: 'srv_a', path: '/etc/hosts' })).toEqual({ ok: true, grant: { session: w.conns[0]!.ref } });
    win.manager.disconnect(win.id());
    await until(() => w.registry.aiSessionFor('srv_a')?.status === 'closed');
    expect(await c.call('read_file', { server: 'srv_a', path: '/etc/hosts' })).toEqual({ ok: true, grant: { session: w.conns[1]!.ref } });
    expect(w.conns).toHaveLength(2);
    expect(w.registry.aiSessionRef(id)).toBe(w.conns[1]!.ref);
  });

  it('window_gone_looks_like_tab_closed：小窗没了等同标签被关，等着的命令马上得到答复', async () => {
    const w = world();
    const c = controller(w);
    const id = await c.first();
    const win = await w.moveOut(id);
    const reply = c.call('run_command', { server: 'srv_a', command: 'longjob' });
    await until(() => w.held.length === 1);
    w.closeSmall(win);
    expect(await reply).toEqual(err(AI_MESSAGES.tabClosed));
    expect(w.registry.aiSessionFor('srv_a')).toBeNull();
    expect(w.registry.aiShell(id)).toBeNull();
    expect(w.registry.getSnapshot().tabs.some((t) => t.session?.id === id)).toBe(false);
    expect(c.entries()).toContainEqual(['stop', '停止使用']);
  });

  it('unresponsive_window_fails_within_timeout：小窗不响应时 10 秒内明确失败，文字和文案表相同', async () => {
    expect(WINDOW_UNRESPONSIVE).toBe('会话所在的窗口未响应，请稍后重试');
    const clock = manualClock();
    const w = world({ clock });
    const c = controller(w);
    const id = await c.first();
    const win = await w.moveOut(id);
    w.unresponsive.add(win.label);
    for (const [tool, args] of [
      ['read_terminal', { server: 'srv_a' }],
      ['run_command', { server: 'srv_a', command: 'echo hi' }],
      ['list_commands', { server: 'srv_a' }],
    ] as const) {
      let reply: AiReply | null = null;
      void c.call(tool, args).then((r) => (reply = r));
      await flush();
      clock.advance(RPC_TIMEOUT_MS - 1);
      await flush();
      expect(reply).toBeNull();
      clock.advance(1);
      await flush();
      expect(reply).toEqual(err(WINDOW_UNRESPONSIVE));
    }
  });

  it('stop_ai_and_reconnect_are_forwarded：停止 AI 使用、重连都转给小窗执行', async () => {
    const w = world();
    const c = controller(w);
    const id = await c.first();
    const win = await w.moveOut(id);
    win.manager.disconnect(win.id());
    await until(() => w.registry.aiSessionFor('srv_a')?.status === 'closed');
    expect(await c.call('run_command', { server: 'srv_a', command: 'echo again' })).toEqual(ok('[exit 0]\nagain'));
    expect(w.conns).toHaveLength(2);
    expect(screen(win.manager, win.id())).toContain('$ echo again');

    c.channel.stopAi(id);
    await until(() => win.manager.aiShell(win.id()) === null);
    await flush();
    const info = win.manager.getSnapshot().tabs.find((t) => t.session && !t.info)!.session!;
    expect(info).toMatchObject({ ai: null, status: 'connected' });
    expect(w.registry.aiSessionFor('srv_a')).toBeNull();
    expect(w.registry.aiShell(id)).toBeNull();
    expect(c.entries().at(-1)).toEqual(['stop', '停止使用']);
  });
});

// ---------- 确认框 ----------

describe('会话总表：AI 的确认框', () => {
  it('confirm_is_shown_in_owning_window：会话在小窗时在小窗弹、切到小窗；会话没开的在主窗口弹', async () => {
    const w = world();
    const c = controller(w);
    const id = await w.openAi('srv_a');
    const win = await w.moveOut(id);
    const reply = c.call('run_command', { server: 'srv_a', command: 'echo hi' });
    await until(() => win.prompts.length === 1);
    expect(c.mainPrompts).toHaveLength(0);
    expect(w.focused).toEqual([win.label]);
    expect(w.mainFocus()).toBe(0);
    expect(win.prompts[0]!.request).toMatchObject({ client: 'Claude Code', server: { id: 'srv_a', name: 'srv_a' } });
    win.prompts[0]!.answer(true);
    expect(await reply).toEqual(ok('[exit 0]\nhi'));
    expect(c.asked()).toBe(1);

    const other = c.call('run_command', { server: 'srv_b', command: 'echo b' });
    await until(() => c.mainPrompts.length === 1);
    expect(win.prompts).toHaveLength(1);
    expect(w.mainFocus()).toBe(1);
    c.mainPrompts[0]!.answer(true);
    expect(await other).toEqual(ok('[exit 0]\nb'));
  });

  it('confirm_reprompts_after_move_and_answer_arrives：小窗弹着时放回主窗口，主窗口重新弹、答一次就放行；反方向同样', async () => {
    {
      const w = world();
      const c = controller(w);
      const id = await w.openAi('srv_a');
      const win = await w.moveOut(id);
      const reply = c.call('run_command', { server: 'srv_a', command: 'echo hi' });
      await until(() => win.prompts.length === 1);
      await w.putBack(win);
      await until(() => c.mainPrompts.length === 1);
      expect(win.prompts[0]!.closed).toBe(true);
      expect(c.mainPrompts[0]!.request).toEqual(win.prompts[0]!.request);
      expect(w.mainFocus()).toBe(1);
      c.mainPrompts[0]!.answer(true);
      expect(await reply).toEqual(ok('[exit 0]\nhi'));
      expect(c.asked()).toBe(1);
    }
    {
      const w = world();
      const c = controller(w);
      const id = await w.openAi('srv_a');
      const reply = c.call('run_command', { server: 'srv_a', command: 'echo hi' });
      await until(() => c.mainPrompts.length === 1);
      const win = await w.moveOut(id);
      await until(() => win.prompts.length === 1);
      expect(c.mainPrompts[0]!.closed).toBe(true);
      expect(w.focused).toEqual([win.label]);
      win.prompts[0]!.answer(true);
      expect(await reply).toEqual(ok('[exit 0]\nhi'));
      expect(c.asked()).toBe(1);
    }
  });

  it('confirm_moves_to_main_when_window_closes：弹着确认框的小窗没了，改到主窗口重新弹', async () => {
    const w = world();
    const c = controller(w);
    const id = await w.openAi('srv_a');
    const win = await w.moveOut(id);
    const reply = c.call('run_command', { server: 'srv_a', command: 'echo hi' });
    await until(() => win.prompts.length === 1);
    w.closeSmall(win);
    await until(() => c.mainPrompts.length === 1);
    c.mainPrompts[0]!.answer(true);
    // 原来的 AI 标签页跟着小窗没了：控制器在主窗口新开一个
    expect(await reply).toEqual(ok('[exit 0]\nhi'));
    expect(c.asked()).toBe(1);
  });

  it('confirm_cancel_closes_dialog_wherever_it_is：总开关关掉时，不管框在小窗还是主窗口都关掉', async () => {
    {
      const w = world();
      const c = controller(w);
      const id = await w.openAi('srv_a');
      const win = await w.moveOut(id);
      const reply = c.call('run_command', { server: 'srv_a', command: 'echo hi' });
      await until(() => win.prompts.length === 1);
      await c.channel.setEnabled(false);
      await until(() => win.prompts[0]!.closed);
      expect(await reply).toEqual(err(AI_MESSAGES.turnedOff));
    }
    {
      const w = world();
      const c = controller(w);
      const reply = c.call('run_command', { server: 'srv_b', command: 'echo hi' });
      await until(() => c.mainPrompts.length === 1);
      await c.channel.setEnabled(false);
      await until(() => c.mainPrompts[0]!.closed);
      expect(await reply).toEqual(err(AI_MESSAGES.turnedOff));
    }
  });
});

describe('会话总表：请求结束后的答案', () => {
  /** 主窗口发给小窗的一次调用 */
  const callOf = (m: unknown) => m as { rpc: string; id: string; method: string; args: { nonce: string } };
  const ran = (w: World, text: string) => w.conns.some((conn) => conn.written.some((s) => s.includes(text)));

  it('late_allow_after_request_ended_does_not_run_command：请求已结束后小窗才交回的「允许」作废，命令不执行，也不算同意过', async () => {
    const w = world();
    const c = controller(w);
    const id = await w.openAi('srv_a');
    const win = await w.moveOut(id);
    const reply = c.call('run_command', { server: 'srv_a', command: 'echo secret' });
    await until(() => win.prompts.length === 1);
    const ask = callOf(w.sentTo.find((m) => m.label === win.label && callOf(m.message).method === 'ai.confirm')!.message);
    expect(ask.id).toMatch(/^[0-9a-f]{32}$/);
    expect(ask.args.nonce).toMatch(/^[0-9a-f]{32}$/);

    // 主窗口这边的请求结束（总开关关掉）：通知小窗，框关掉
    await c.channel.setEnabled(false);
    expect(await reply).toEqual(err(AI_MESSAGES.turnedOff));
    await until(() => win.prompts[0]!.closed);
    expect(w.sentTo.some((m) => m.label === win.label && callOf(m.message).rpc === 'cancel' && callOf(m.message).id === ask.id)).toBe(true);

    // 小窗晚到的「允许」、猜的编号、别的窗口冒充的：主窗口一律不认
    w.fromSmall(win.label, { rpc: 'result', id: ask.id, ok: true, value: { nonce: ask.args.nonce, allow: true } });
    w.fromSmall(win.label, { rpc: 'result', id: '1', ok: true, value: { nonce: ask.args.nonce, allow: true } });
    w.fromSmall('session-99', { rpc: 'result', id: ask.id, ok: true, value: { nonce: ask.args.nonce, allow: true } });
    await flush();
    expect(ran(w, 'echo secret')).toBe(false);

    // 重新打开后仍要确认；拒绝后命令始终没执行
    await c.channel.setEnabled(true);
    const again = c.call('run_command', { server: 'srv_a', command: 'echo secret' });
    const open = () => [...c.mainPrompts, ...win.prompts].find((p) => !p.closed && !p.answered);
    await until(() => open() !== undefined);
    open()!.answer(false);
    expect(await again).toEqual(err(AI_MESSAGES.rejected));
    expect(ran(w, 'echo secret')).toBe(false);
  });

  it('小窗交回的答案口令不对：不认，改到主窗口问', async () => {
    const w = world();
    const c = controller(w);
    const id = await w.openAi('srv_a');
    const win = await w.moveOut(id);
    const reply = c.call('run_command', { server: 'srv_a', command: 'echo hi' });
    await until(() => win.prompts.length === 1);
    const ask = callOf(w.sentTo.find((m) => m.label === win.label && callOf(m.message).method === 'ai.confirm')!.message);
    // 抢在小窗前面交回一个口令不对的「允许」
    w.fromSmall(win.label, { rpc: 'result', id: ask.id, ok: true, value: { nonce: '0'.repeat(32), allow: true } });
    await until(() => c.mainPrompts.length === 1);
    expect(ran(w, 'echo hi')).toBe(false);
    c.mainPrompts[0]!.answer(true);
    expect(await reply).toEqual(ok('[exit 0]\nhi'));
  });
});

// ---------- 编辑器 ----------

describe('会话总表：编辑器', () => {
  /** 主窗口的 RemoteEdit 接在总表上，编辑窗口这头用消息口代替 */
  function editor(w: World) {
    const [mainPort, editorPort] = localChannelPair();
    const edit = new RemoteEdit(
      mainPort,
      (sid) => w.registry.files(sid),
      () => {},
      (sid, path) => w.registry.refreshFiles(sid, parentPath(path) ?? '/'),
      w.registry,
    );
    w.setEdit(edit);
    edit.start();
    const got: ToEditor[] = [];
    editorPort.listen((m) => void got.push(m as ToEditor));
    editorPort.post({ type: 'ready' });
    return { edit, got, post: (m: unknown) => editorPort.post(m) };
  }

  it('editor_saves_through_file_access_when_session_is_remote：会话搬出后已打开的文档照常保存，走 fileAccess，存完通知小窗刷新', async () => {
    const w = world();
    const id = await w.openSsh('srv_a');
    w.fsOf('a.example').set('/etc/motd', { data: enc.encode('hello'), mtime: 1 });
    const e = editor(w);
    await flush();
    expect(await e.edit.open(id, '/etc/motd')).toEqual({ kind: 'opened' });
    await flush();
    const opened = e.got.find((m) => m.type === 'open');
    if (opened?.type !== 'open') throw new Error('没打开');
    expect(opened.doc).toMatchObject({ sessionId: id, text: 'hello', host: 'root@srv_a' });

    const win = await w.moveOut(id);
    const refreshed: string[] = [];
    win.manager.getFiles(win.id())!.refreshIfShowing = (dir: string) => void refreshed.push(dir);
    e.post({ type: 'save', id: opened.doc.id, text: 'changed', force: false });
    await until(() => e.got.some((m) => m.type === 'saved' || m.type === 'failed'));
    expect(e.got.find((m) => m.type === 'failed')).toBeUndefined();
    expect(dec.decode(w.fsOf('a.example').get('/etc/motd')!.data)).toBe('changed');
    expect(w.fileAccessCalls).toContain(w.conns[0]!.ref);
    await until(() => refreshed.length > 0);
    expect(refreshed).toEqual(['/etc']);
  });

  it('editor_open_from_session_window：小窗请主窗口的编辑器打开文件，文档记在稳定编号名下', async () => {
    const w = world();
    const id = await w.openSsh('srv_a');
    w.fsOf('a.example').set('/etc/motd', { data: enc.encode('hello'), mtime: 1 });
    const e = editor(w);
    const win = await w.moveOut(id);
    expect(await win.agent.openInEditor('/etc/motd')).toEqual({ kind: 'opened' });
    await flush();
    const opened = e.got.find((m) => m.type === 'open');
    if (opened?.type !== 'open') throw new Error('没打开');
    expect(opened.doc).toMatchObject({ sessionId: id, path: '/etc/motd', text: 'hello' });
    await expect(win.agent.openInEditor('/etc/nope')).rejects.toThrow('文件不存在');
  });

  it('closing_session_window_releases_editor_docs：小窗没了，编辑器里该会话的文件和主窗口关标签一样改按服务器找连接，重新连上就能保存', async () => {
    const w = world();
    const id = await w.openSsh('srv_a');
    w.fsOf('a.example').set('/etc/motd', { data: enc.encode('hello'), mtime: 1 });
    const e = editor(w);
    await flush();
    expect(await e.edit.open(id, '/etc/motd')).toEqual({ kind: 'opened' });
    await flush();
    const opened = e.got.find((m) => m.type === 'open');
    if (opened?.type !== 'open') throw new Error('没打开');
    const release = vi.spyOn(e.edit, 'releaseSession');
    const win = await w.moveOut(id);
    w.closeSmall(win);
    await flush();
    expect(release).toHaveBeenCalledTimes(1);
    expect(release.mock.calls[0]![0]).toMatchObject({ id, host: 'a.example', port: 22, user: 'root' });
    expect(release.mock.calls[0]![1]).toBe(w.registry);
    // 同一台服务器在主窗口重新连上：照常保存
    await w.openSsh('srv_a');
    e.post({ type: 'save', id: opened.doc.id, text: 'changed', force: false });
    await until(() => e.got.some((m) => m.type === 'saved' || m.type === 'failed'));
    expect(e.got.find((m) => m.type === 'failed')).toBeUndefined();
    expect(dec.decode(w.fsOf('a.example').get('/etc/motd')!.data)).toBe('changed');
  });

  it('unsaved_names_reach_session_window：编辑器里该会话没保存的文件名，小窗关窗前问得到', async () => {
    const w = world();
    const id = await w.openSsh('srv_a');
    w.fsOf('a.example').set('/etc/motd', { data: enc.encode('hello'), mtime: 1 });
    const e = editor(w);
    const win = await w.moveOut(id);
    expect(await win.agent.unsaved()).toEqual([]);
    await win.agent.openInEditor('/etc/motd');
    await flush();
    const opened = e.got.find((m) => m.type === 'open');
    if (opened?.type !== 'open') throw new Error('没打开');
    e.post({ type: 'dirty', id: opened.doc.id, dirty: true });
    await flush();
    expect(await win.agent.unsaved()).toEqual(['motd']);
  });
});

// ---------- 2026-12-16 评审第 1 条：调用作废时，会话在小窗里同样拦得住 ----------

describe('会话总表：调用作废', () => {
  const ran = (w: World, text: string) => w.conns.some((conn) => conn.written.some((s) => s.includes(text)));

  it('cancelled_call_is_not_written_in_owning_window：转给小窗的命令、按键在写进终端之前作废，小窗不写', async () => {
    const w = world();
    const id = await w.openAi('srv_a');
    await w.moveOut(id);
    const shell = w.registry.aiShell(id)!;
    const ctl = new AbortController();
    const run = shell.run('echo secret', 2000, undefined, ctl.signal).catch((e: unknown) => e);
    const input = shell.input('rm -rf x\r', ctl.signal).catch((e: unknown) => e);
    ctl.abort();
    expect(await run).toBeInstanceOf(AiCancelled);
    expect(await input).toBeInstanceOf(AiCancelled);
    await flush();
    await sleep(50);
    expect(ran(w, 'echo secret')).toBe(false);
    expect(ran(w, 'rm -rf x')).toBe(false);
    // 不作废的照常转过去执行
    expect(await shell.run('echo hi', 2000)).toEqual({ kind: 'done', exitCode: 0, output: ['hi'], scrolledOut: false });
  });

  it('legacy_prompt_allowed_after_call_cancelled：连接时弹「服务器只支持旧算法」，AI 走了以后所有者点允许，照常连上但命令不执行', async () => {
    const w = world();
    const c = controller(w);
    w.legacyOnly.add(HOSTS.srv_a!);
    let decide: (d: 'once' | 'save' | 'cancel') => void = () => {};
    let asked = 0;
    w.main.setLegacyPrompt(
      () =>
        new Promise((r) => {
          asked++;
          decide = r;
        }),
    );
    const ctl = new AbortController();
    const reply = c.call('run_command', { server: 'srv_a', command: 'echo secret' }, ctl.signal);
    await approveIn(c.mainPrompts);
    await until(() => asked === 1);
    const tab = w.registry.aiSessionFor('srv_a')!;
    expect(tab.status).toBe('connecting');
    ctl.abort();
    expect(await reply).toEqual(err(new AiCancelled().message));
    // 所有者之后点「仅本次允许」：照常连上、装好钩子
    decide('once');
    await until(() => w.registry.aiSessionFor('srv_a')?.status === 'connected');
    await until(() => w.registry.aiShell(tab.id)?.mode === 'hook');
    await flush();
    expect(ran(w, 'echo secret')).toBe(false);
    expect(c.entries().filter(([kind]) => kind === 'command')).toEqual([]);
    // 下一次调用不用再确认，照常执行
    expect(await c.call('run_command', { server: 'srv_a', command: 'echo ok' })).toEqual(ok('[exit 0]\nok'));
    expect(ran(w, 'echo secret')).toBe(false);
  });

  it('confirm_in_window_closes_when_call_cancelled：确认框在小窗弹着时 AI 取消了调用，框关掉，晚到的「允许」不执行命令', async () => {
    const w = world();
    const c = controller(w);
    const id = await w.openAi('srv_a');
    const win = await w.moveOut(id);
    const ctl = new AbortController();
    const reply = c.call('run_command', { server: 'srv_a', command: 'echo secret' }, ctl.signal);
    await until(() => win.prompts.length === 1);
    ctl.abort();
    expect(await reply).toEqual(err(new AiCancelled().message));
    await until(() => win.prompts[0]!.closed);
    await flush();
    expect(ran(w, 'echo secret')).toBe(false);
    // 再来一次仍要确认
    const again = c.call('run_command', { server: 'srv_a', command: 'echo ok' });
    await until(() => win.prompts.length === 2);
    win.prompts[1]!.answer(true);
    expect(await again).toEqual(ok('[exit 0]\nok'));
    expect(ran(w, 'echo secret')).toBe(false);
  });
});
