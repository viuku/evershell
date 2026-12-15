import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AiChannelPlatform, AiReply, AiRequest } from '../../types';
import {
  AI_MESSAGES,
  AI_WAIT_MS,
  AiChannel,
  clockTime,
  earlierNotice,
  formatBusy,
  formatCommandList,
  formatCommandOutput,
  formatDuration,
  formatGrep,
  formatRunning,
  grepLines,
  formatRunResult,
  formatServerList,
  truncateOutput,
  type AiConfirmRequest,
  type AiSessionHost,
} from '../ai-channel';
import { AiCancelled, AiError, type AiShellMode, type CommandInfo, type CommandOutput, type RunOutcome } from '../ai-shell';
import { normalizeAiLog, normalizeAiSettings, type AiLogData, type AiSettings } from '../ai-store';
import { EMPTY_CONNECT_STATUS, recordConnectFail, recordConnectOk, type ConnectStatusData } from '../connect-status';
import { DEFAULT_ADVANCED, type FolderRecord, type HostsData, type ServerRecord } from '../hosts-store';
import type { OpenSessionOptions, SessionInfo, TabInfo, WorkspaceSnapshot } from '../session-manager';
import { Store } from '../store';
import { VersionedStore } from '../versioned-store';

// ---------- 文字格式 ----------

describe('交给 AI 的文字', () => {
  it('命令记录：最旧的在前；第 2、3 档写明分不出用户的命令；超过 limit 只列最近的', () => {
    const at = new Date(2026, 11, 8, 14, 3, 5).getTime();
    const list: CommandInfo[] = [
      { id: 1, by: 'owner', command: 'ls\n-la', startedAt: at, endedAt: at + 1234, exitCode: 0, state: 'done' },
      { id: 2, by: 'ai', command: 'sleep 100', startedAt: at, endedAt: null, exitCode: null, state: 'running' },
      { id: 3, by: 'owner', command: '', startedAt: at, endedAt: at + 125_000, exitCode: null, state: 'lost' },
    ];
    expect(formatCommandList(list, 'hook', 20)).toBe(
      [
        'id\t执行者\t开始\t耗时\t退出码\t命令',
        '1\t用户\t14:03:05\t1.2 秒\t0\tls -la',
        '2\tAI\t14:03:05\t-\t运行中\tsleep 100',
        '3\t用户\t14:03:05\t2 分 5 秒\t连接断开\t-',
      ].join('\n'),
    );
    expect(formatCommandList(list, 'marker', 1).split('\n').slice(0, 3)).toEqual([
      '[该终端的 shell 未装上提示符钩子：只列出 AI 执行的命令，用户手动执行的命令无法区分，可用 read_terminal 查看]',
      '[共 3 条，只列出最近 1 条]',
      'id\t执行者\t开始\t耗时\t退出码\t命令',
    ]);
    expect(formatCommandList([], 'quiet', 20)).toBe(
      '[该终端无法识别命令的开始和结束：只列出 AI 执行的命令，结束时间按输出停止推测，退出码未知]\n[暂无命令记录]',
    );
    expect(clockTime(at)).toBe('14:03:05');
    expect(formatDuration(59_960)).toBe('60 秒');
    expect(formatDuration(3_725_000)).toBe('1 小时 2 分');
  });

  it('一条命令的输出：写明哪条、结束了没有；输出不在缓冲区里了如实说', () => {
    const info: CommandInfo = { id: 7, by: 'ai', command: 'make', startedAt: 0, endedAt: null, exitCode: null, state: 'running' };
    expect(formatCommandOutput({ info, output: ['cc a.c'], scrolledOut: true, gone: false })).toBe(
      '[#7 AI · 仍在运行] make\n[更早的输出已滚出缓冲区]\ncc a.c',
    );
    expect(formatCommandOutput({ info: { ...info, state: 'done', exitCode: 2 }, output: [], scrolledOut: false, gone: true })).toBe(
      '[#7 AI · exit 2] make\n[该命令的输出已不在终端缓冲区中（已滚出或被清空）]',
    );
  });

  it('提醒期间用户执行过的命令：最多列 5 条', () => {
    const c = (id: number): CommandInfo => ({ id, by: 'owner', command: `cmd${id}`, startedAt: 0, endedAt: 0, exitCode: 0, state: 'done' });
    expect(earlierNotice([1, 2, 3, 4, 5, 6].map(c))).toBe(
      '[自上次操作以来，用户在该终端执行了 6 条命令：#2 cmd2（exit 0）、#3 cmd3（exit 0）、#4 cmd4（exit 0）、#5 cmd5（exit 0）、#6 cmd6（exit 0）等 6 条。可用 read_command_output 查看输出]',
    );
  });

  it('按关键字查找：不分大小写，带前后几行，相连的合成一段，不相连的用 -- 隔开', () => {
    const lines = ['a', 'ERR one', 'b', 'c', 'd', 'e', 'err two', 'err three', 'f'];
    expect(grepLines(lines, 'err', 1)).toEqual({
      out: ['1-a', '2:ERR one', '3-b', '--', '6-e', '7:err two', '8:err three', '9-f'],
      matches: 3,
    });
    expect(grepLines(lines, 'err', 2).out).toEqual(['1-a', '2:ERR one', '3-b', '4-c', '5-d', '6-e', '7:err two', '8:err three', '9-f']);
    expect(grepLines(lines, '.*', 0).matches).toBe(0);
    expect(formatGrep(lines, 'zzz', 2, false)).toBe('[未找到「zzz」]');
    expect(formatGrep(['x err'], 'err', 2, true)).toBe('[更早的输出已滚出缓冲区]\n[共 1 行匹配]\n1:x err');
  });

  it('服务器列表：id、名称、文件夹、上次连接、AI 标签页，不带地址；没有可用的说一句', () => {
    expect(
      formatServerList([
        { id: 'srv_1', name: 'web', folder: '生产 / 北京', lastConnect: '成功（刚刚）', aiOpen: true },
        { id: 'srv_2', name: 'a\tb', folder: '-', lastConnect: '失败（1 天前）：a\tb', aiOpen: false },
      ]),
    ).toBe('id\t名称\t文件夹\t上次连接\tAI 标签页\nsrv_1\tweb\t生产 / 北京\t成功（刚刚）\t已打开\nsrv_2\ta b\t-\t失败（1 天前）：a b\t-');
    expect(formatServerList([])).toBe('没有允许 AI 使用的服务器');
  });

  it('命令结果：第一行退出码，没有输出就只有这一行', () => {
    expect(formatRunResult(0, [])).toBe('[exit 0]');
    expect(formatRunResult(null, ['a', 'b'])).toBe('[exit ?]\na\nb');
    expect(formatRunResult(2, ['x'], true)).toBe('[exit 2]\n[更早的输出已滚出缓冲区]\nx');
    expect(formatRunning(30, ['half'])).toBe('[仍在运行，已等待 30 秒。可用 read_terminal 查看后续输出，用 send_input 发送按键]\nhalf');
    expect(formatBusy('终端中有尚未发送的输入', ['$ vi'])).toBe('终端正忙：终端中有尚未发送的输入。最近的终端内容：\n$ vi');
  });

  it('截断：超过 200 行留头 50 尾 150', () => {
    const lines = Array.from({ length: 1000 }, (_, i) => `l${i}`);
    const out = truncateOutput(lines);
    expect(out).toHaveLength(201);
    expect(out[49]).toBe('l49');
    expect(out[50]).toBe('[已省略 800 行]');
    expect(out[51]).toBe('l850');
    expect(out.at(-1)).toBe('l999');
    expect(truncateOutput(lines.slice(0, 200))).toHaveLength(200);
  });

  it('截断：单行超过 2000 个字符加「…」；超过 16 KB 时头尾再按比例减，保证不超', () => {
    const [long] = truncateOutput(['汉'.repeat(3000)]);
    expect(Array.from(long!)).toHaveLength(2001);
    expect(long!.endsWith('…')).toBe(true);

    const wide = Array.from({ length: 150 }, (_, i) => `${i}:${'x'.repeat(300)}`);
    const out = truncateOutput(wide);
    const body = out.filter((l) => !l.startsWith('[已省略'));
    expect(new TextEncoder().encode(body.join('\n')).length).toBeLessThanOrEqual(16 * 1024);
    expect(out[0]).toBe(wide[0]);
    expect(out.at(-1)).toBe(wide.at(-1));
    expect(out.some((l) => /^\[已省略 \d+ 行\]$/.test(l))).toBe(true);

    // 每行都很长：头尾都得减
    const huge = truncateOutput(Array.from({ length: 300 }, () => '汉'.repeat(2000)));
    const hugeBody = huge.filter((l) => !l.startsWith('[已省略'));
    expect(new TextEncoder().encode(hugeBody.join('\n')).length).toBeLessThanOrEqual(16 * 1024);
  });
});

// ---------- 闸门和流程 ----------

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

const settle = () => new Promise((r) => setTimeout(r, 0));
const flushAll = async () => {
  for (let i = 0; i < 10; i++) await settle();
};

function server(id: string, patch: Partial<ServerRecord> = {}): ServerRecord {
  return {
    id,
    parentId: null,
    name: id,
    host: `${id}.example`,
    port: 22,
    user: 'root',
    note: '密码 hunter2',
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
    ...patch,
  };
}

function folder(id: string, name: string, patch: Partial<FolderRecord> = {}): FolderRecord {
  return { id, name, parentId: null, createdAt: 0, updatedAt: 0, deletedAt: null, ...patch };
}

interface FakeShell {
  run(cmd: string, ms: number, onSent?: () => void, signal?: AbortSignal): Promise<RunOutcome>;
  read(lines: number, ms: number): Promise<string[]>;
  readText(opts: { since: boolean; waitMs: number; markSeen: boolean }): Promise<{ lines: string[]; scrolledOut: boolean }>;
  listCommands(): Promise<CommandInfo[]>;
  commandOutput(id: number): Promise<CommandOutput | null>;
  input(bytes: string, signal?: AbortSignal): Promise<void>;
  mode: AiShellMode | null;
  inputs: string[];
  /** 真正“写进终端”的命令（和真的状态机一样：作废了的不写） */
  ran: string[];
  /** 测试设定：readText 返回什么、记了哪些 readText 调用 */
  text: { lines: string[]; scrolledOut: boolean };
  reads: { since: boolean; waitMs: number; markSeen: boolean }[];
  commands: CommandInfo[];
  /** 下一次 run 附带的 earlier */
  earlier: CommandInfo[] | undefined;
  dispose(reason: string): void;
}

function fakeShell(): FakeShell {
  const waiting: ((e: Error) => void)[] = [];
  const shell: FakeShell = {
    inputs: [],
    ran: [],
    mode: 'hook',
    text: { lines: [], scrolledOut: false },
    reads: [],
    commands: [],
    earlier: undefined,
    async run(cmd, _ms, onSent, signal) {
      if (signal?.aborted) throw new AiCancelled();
      if (cmd === 'hang') return new Promise((_, rej) => waiting.push(rej));
      shell.ran.push(cmd);
      onSent?.();
      const earlier = shell.earlier;
      shell.earlier = undefined;
      return { kind: 'done', exitCode: 0, output: [`ran ${cmd}`], scrolledOut: false, ...(earlier ? { earlier } : {}) };
    },
    async read(lines) {
      return [`last ${lines}`];
    },
    async readText(opts) {
      shell.reads.push(opts);
      return shell.text;
    },
    async listCommands() {
      return shell.commands;
    },
    async commandOutput(id) {
      const info = shell.commands.find((c) => c.id === id);
      return info ? { info, output: [`output of ${id}`], scrolledOut: false, gone: false } : null;
    },
    async input(bytes, signal) {
      if (signal?.aborted) throw new AiCancelled();
      shell.inputs.push(bytes);
    },
    dispose(reason) {
      for (const rej of waiting.splice(0)) rej(new AiError(reason));
    },
  };
  return shell;
}

/** 会话层替身：openSession 开出来的标签先是「连接中」，由测试决定连上、失败还是取消 */
class FakeManager implements AiSessionHost {
  snapshot: WorkspaceSnapshot = { tabs: [{ id: 't1', session: null, info: null }], activeId: 't1', groups: {} };
  readonly shells = new Map<string, FakeShell>();
  readonly opened: { options: OpenSessionOptions; replace: string | null | undefined }[] = [];
  reconnects = 0;
  /** 平台不提供会话编号（如网页端） */
  noRef = false;
  /** 每次变成「已连接」换一个平台编号，和真的重连后是新的后端会话一样 */
  private readonly refs = new Map<string, string>();
  private refSeq = 0;
  /** 连接时自动变成什么状态；null 表示一直连着 */
  autoConnect: Partial<SessionInfo> | null = { status: 'connected' };
  /** 改状态之前调（真的 SessionManager 在这时记连接结果） */
  beforePatch: ((info: SessionInfo, p: Partial<SessionInfo>) => void) | null = null;
  private readonly listeners = new Set<() => void>();
  private seq = 0;

  subscribe = (l: () => void) => {
    this.listeners.add(l);
    return () => void this.listeners.delete(l);
  };
  getSnapshot = () => this.snapshot;

  openSession(options: OpenSessionOptions, replace?: string | null, ai?: { client: string } | null): string {
    const id = `s${++this.seq}`;
    this.opened.push({ options, replace });
    const info: SessionInfo = {
      id,
      serverId: options.serverId,
      name: options.name,
      host: options.host,
      port: options.port,
      user: options.user,
      status: 'connecting',
      fingerprint: null,
      error: null,
      exitCode: null,
      cols: 80,
      rows: 24,
      cwd: null,
      cancelled: false,
      termType: 'xterm-256color',
      encoding: 'UTF-8',
      ai: ai ?? null,
      altScreen: false,
      kind: 'ssh',
      rdp: null,
      legacy: [],
    };
    const tab: TabInfo = { id, session: info, info: null };
    const tabs = replace ? this.snapshot.tabs.map((t) => (t.id === replace ? tab : t)) : [...this.snapshot.tabs, tab];
    this.snapshot = { ...this.snapshot, tabs, activeId: id };
    this.shells.set(id, fakeShell());
    this.emit();
    if (this.autoConnect) {
      const patch = this.autoConnect;
      queueMicrotask(() => this.patch(id, patch));
    }
    return id;
  }

  patch(id: string, p: Partial<SessionInfo>): void {
    const current = this.info(id);
    if (current && this.beforePatch) this.beforePatch(current, p);
    if (p.status === 'connected' && current?.status !== 'connected') this.refs.set(id, `ref-${++this.refSeq}`);
    this.snapshot = {
      ...this.snapshot,
      tabs: this.snapshot.tabs.map((t) => (t.session?.id === id ? { ...t, session: { ...t.session, ...p } } : t)),
    };
    this.emit();
  }

  info(id: string): SessionInfo | undefined {
    return this.snapshot.tabs.find((t) => t.session?.id === id)?.session ?? undefined;
  }

  closeTab(id: string): void {
    this.shells.get(id)?.dispose(AI_MESSAGES.tabClosed);
    this.shells.delete(id);
    this.snapshot = { ...this.snapshot, tabs: this.snapshot.tabs.filter((t) => t.session?.id !== id) };
    this.emit();
  }

  aiSessionFor(serverId: string): SessionInfo | null {
    return this.snapshot.tabs.find((t) => t.session?.ai && t.session.serverId === serverId)?.session ?? null;
  }
  aiShell(id: string) {
    return this.info(id)?.ai ? (this.shells.get(id) ?? null) : null;
  }
  clearAi(id: string, reason: string): void {
    this.shells.get(id)?.dispose(reason);
    this.patch(id, { ai: null });
  }
  endAiSession(id: string, reason: string): void {
    this.shells.get(id)?.dispose(reason);
    this.patch(id, { ai: null, status: 'closed' });
  }
  aiSessionRef(id: string): string | null {
    return !this.noRef && this.info(id)?.status === 'connected' ? (this.refs.get(id) ?? null) : null;
  }
  async requestReconnect(id: string): Promise<void> {
    this.reconnects++;
    this.patch(id, { status: 'connecting' });
    queueMicrotask(() => this.patch(id, { status: 'connected' }));
  }

  private emit(): void {
    for (const l of this.listeners) l();
  }
}

function fakeStorage() {
  const map = new Map<string, string>();
  return { getItem: (k: string) => map.get(k) ?? null, setItem: (k: string, v: string) => void map.set(k, v), removeItem: (k: string) => void map.delete(k) };
}

let keySeq = 0;

function setup(opts: { servers?: ServerRecord[]; folders?: FolderRecord[]; enabled?: boolean; denied?: string[]; deniedFolders?: string[] } = {}) {
  const clock = manualClock();
  const hosts = new Store<HostsData>({ version: 1, folders: opts.folders ?? [], servers: opts.servers ?? [server('srv_a'), server('srv_b')] });
  const n = ++keySeq;
  const settings = new VersionedStore<AiSettings>(`test.ai.${n}`, { version: 1, enabled: opts.enabled ?? true, denied: opts.denied ?? [], deniedFolders: opts.deniedFolders ?? [] }, normalizeAiSettings, 1);
  const log = new VersionedStore<AiLogData>(`test.ai-log.${n}`, { version: 1, entries: [] }, normalizeAiLog, 1);
  const connectStatus = new Store<ConnectStatusData>(EMPTY_CONNECT_STATUS);
  const time = { now: 10 * 24 * 3600_000 };
  let handler: ((r: AiRequest, signal: AbortSignal) => Promise<AiReply>) | null = null;
  const platformCalls: boolean[] = [];
  let failEnable: string | null = null;
  let focused = 0;
  const platform: AiChannelPlatform = {
    async setEnabled(on) {
      platformCalls.push(on);
      if (failEnable) throw new Error(failEnable);
    },
    onRequest(h) {
      handler = h;
      return () => {
        handler = null;
      };
    },
    helperPath: async () => '/Applications/EverShell.app/Contents/MacOS/EverShell',
    focusMain: () => void focused++,
  };
  const manager = new FakeManager();
  let authCancelled = false;
  /** 记进命令栏「历史 ▾」的：[命令, 会话名] */
  const history: [string, string][] = [];
  const channel = new AiChannel({
    platform,
    manager,
    authFor: async () => (authCancelled ? null : { type: 'password', password: '' }),
    hosts,
    settings,
    log,
    connectStatus,
    clock,
    now: () => time.now,
    addHistory: (command, target) => history.push([command, target]),
  });
  const asked: AiConfirmRequest[] = [];
  const answers: ((ok: boolean) => void)[] = [];
  const signals: AbortSignal[] = [];
  channel.setConfirmPrompt((req, signal) => {
    asked.push(req);
    signals.push(signal);
    return new Promise((r) => answers.push(r));
  });
  const stop = channel.start();
  /** signal：平台转来的“这次调用作废”（AI 取消了调用、超时或退出了） */
  const call = (tool: string, args: unknown = {}, client = 'Claude Code', signal: AbortSignal = new AbortController().signal) => {
    if (!handler) throw new Error('没挂请求处理');
    return handler({ client, tool, args }, signal);
  };
  /** 回答最早那个还没回答的确认框 */
  const answer = async (ok: boolean) => {
    await flushAll();
    const a = answers.shift();
    if (!a) throw new Error('没有等着回答的确认框');
    a(ok);
    await flushAll();
  };
  return {
    clock,
    hosts,
    settings,
    log,
    connectStatus,
    time,
    manager,
    channel,
    asked,
    signals,
    answer,
    call,
    stop,
    platformCalls,
    failEnable: (m: string | null) => (failEnable = m),
    cancelAuth: () => (authCancelled = true),
    focused: () => focused,
    entries: () => log.get().entries.map((e) => [e.kind, e.serverName, e.text]),
    history,
  };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', fakeStorage());
});
afterEach(() => {
  vi.unstubAllGlobals();
});

const ok = (text: string): AiReply => ({ ok: true, text });
const err = (error: string): AiReply => ({ ok: false, error });

describe('闸门', () => {
  it('list_servers：只列没删除、允许、SSH 的；不给地址、备注', async () => {
    const t = setup({
      folders: [folder('f1', '生产'), folder('f2', '北京', { parentId: 'f1' }), folder('f3', '旧', { deletedAt: 1 })],
      servers: [
        server('srv_a', { name: 'web', parentId: 'f2' }),
        server('srv_b', { name: 'db' }),
        server('srv_c', { deletedAt: 5 }),
        server('srv_d', { proto: 'rdp' }),
        server('srv_e'),
        server('srv_f', { parentId: 'f3' }),
      ],
      denied: ['srv_e'],
    });
    const r = await t.call('list_servers');
    expect(r).toEqual(ok('id\t名称\t文件夹\t上次连接\tAI 标签页\nsrv_a\tweb\t生产 / 北京\t-\t-\nsrv_b\tdb\t-\t-\t-'));
    expect(JSON.stringify(r)).not.toContain('example');
    expect(JSON.stringify(r)).not.toContain('hunter2');
  });

  it('没勾选、已删除、不存在、不是 SSH：同一句话，不透露它存在', async () => {
    const t = setup({ servers: [server('srv_a'), server('srv_del', { deletedAt: 1 }), server('srv_rdp', { proto: 'rdp' })], denied: ['srv_a'] });
    for (const ref of ['srv_a', 'srv_del', 'srv_rdp', 'nope']) {
      expect(await t.call('run_command', { server: ref, command: 'ls' })).toEqual(err(AI_MESSAGES.notFound));
      expect(await t.call('read_terminal', { server: ref })).toEqual(err(AI_MESSAGES.notFound));
    }
    expect(t.asked).toEqual([]);
  });

  it('在整个取消勾选的文件夹（任一级）里的服务器：和逐台取消勾选的一样，列表里没有，点名使用回同一句话', async () => {
    const t = setup({
      folders: [folder('f1', '生产'), folder('f2', '北京', { parentId: 'f1' }), folder('f3', '测试')],
      servers: [
        server('srv_a', { name: 'web', parentId: 'f2' }),
        server('srv_b', { name: 'db', parentId: 'f1' }),
        server('srv_c', { name: 'ci', parentId: 'f3' }),
        server('srv_d', { name: 'web', parentId: 'f3' }),
      ],
      deniedFolders: ['f1'],
    });
    expect(await t.call('list_servers')).toEqual(ok('id\t名称\t文件夹\t上次连接\tAI 标签页\nsrv_c\tci\t测试\t-\t-\nsrv_d\tweb\t测试\t-\t-'));
    for (const ref of ['srv_a', 'srv_b', 'db']) {
      expect(await t.call('run_command', { server: ref, command: 'ls' })).toEqual(err(AI_MESSAGES.notFound));
      expect(await t.call('read_terminal', { server: ref })).toEqual(err(AI_MESSAGES.notFound));
      expect(await t.call('send_input', { server: ref, key: 'enter' })).toEqual(err(AI_MESSAGES.notFound));
      expect(await t.call('close_session', { server: ref })).toEqual(err(AI_MESSAGES.notFound));
    }
    // 重名的 web 只剩测试里那台，按名称能直接找到，不提示重名
    expect(await t.call('read_terminal', { server: 'web' })).toEqual(err(AI_MESSAGES.noTab));
    expect(t.asked).toEqual([]);
    // 以后新加进被关掉的文件夹的也不允许
    t.hosts.set((d) => ({ ...d, servers: [...d.servers, server('srv_new', { parentId: 'f2' })] }));
    expect(await t.call('run_command', { server: 'srv_new', command: 'ls' })).toEqual(err(AI_MESSAGES.notFound));
  });

  it('按名称找（去首尾空格）；重名时列出各项让 AI 改用 id', async () => {
    const t = setup({
      folders: [folder('f1', '测试')],
      servers: [server('srv_a', { name: ' web ' }), server('srv_b', { name: 'web', parentId: 'f1' }), server('srv_c', { name: 'db' })],
    });
    expect(await t.call('read_terminal', { server: 'web' })).toEqual(
      err('有 2 台服务器名为「web」，请改用 id：\n web （-）· srv_a\nweb（测试）· srv_b'),
    );
    expect(await t.call('read_terminal', { server: '  db ' })).toEqual(err(AI_MESSAGES.noTab));
  });

  it('总开关关着：一律拒绝', async () => {
    const t = setup({ enabled: false });
    expect(await t.call('list_servers')).toEqual(err(AI_MESSAGES.disabled));
  });

  it('参数逐项检查', async () => {
    const t = setup();
    expect(await t.call('run_command', 'ls')).toEqual(err('参数格式不正确：应为对象'));
    expect(await t.call('run_command', { server: 'srv_a' })).toEqual(err('缺少参数 command'));
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls', timeout_seconds: 601 })).toEqual(
      err('参数 timeout_seconds 应为 1 到 600 之间的数字'),
    );
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls\x03' })).toEqual(
      err('参数 command 不能包含控制字符，如需发送按键，请使用 send_input'),
    );
    expect(await t.call('run_command', { server: 7, command: 'ls' })).toEqual(err('参数 server 应为字符串'));
    expect(await t.call('read_terminal', { server: 'srv_a', lines: 501 })).toEqual(err('参数 lines 应为 1 到 500 之间的整数'));
    expect(await t.call('send_input', { server: 'srv_a', key: 'f1' })).toMatchObject({ ok: false, error: expect.stringContaining('参数 key 只能是') });
    expect(await t.call('send_input', { server: 'srv_a', enter: true })).toEqual(err('参数 text 和 key 至少要提供一项'));
    expect(await t.call('send_input', { server: 'srv_a', text: 'x'.repeat(4001) })).toEqual(err('参数 text 过长，最多 4000 个字符'));
    expect(await t.call('rm_rf')).toEqual(err('不支持的工具：rm_rf'));
  });
});

describe('首次确认', () => {
  it('同意后本次运行不再问；带上客户端名和服务器信息，把主窗口带到前面', async () => {
    const t = setup();
    const first = t.call('run_command', { server: 'srv_a', command: 'uptime' }, 'Claude\x1b[31m Code');
    await t.answer(true);
    expect(await first).toEqual(ok('[exit 0]\nran uptime'));
    expect(t.asked).toEqual([{ client: 'Claude[31m Code', server: { id: 'srv_a', name: 'srv_a', host: 'srv_a.example', port: 22, user: 'root' } }]);
    expect(t.focused()).toBe(1);
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls' })).toEqual(ok('[exit 0]\nran ls'));
    expect(t.asked).toHaveLength(1);
    // 复用同一个 AI 标签页；新标签页替换了原来那个空的「新标签页」
    expect(t.manager.opened).toHaveLength(1);
    expect(t.manager.opened[0]?.replace).toBe('t1');
  });

  it('拒绝：回「用户已拒绝」，不记住，下次再问', async () => {
    const t = setup();
    const r = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await t.answer(false);
    expect(await r).toEqual(err(AI_MESSAGES.rejected));
    const again = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    expect(t.asked).toHaveLength(2);
    await t.answer(true);
    expect((await again).ok).toBe(true);
  });

  it('同一台并发只弹一个框；不同服务器排队，一次一个', async () => {
    const t = setup();
    const a1 = t.call('run_command', { server: 'srv_a', command: 'one' });
    const a2 = t.call('run_command', { server: 'srv_a', command: 'two' });
    const b = t.call('run_command', { server: 'srv_b', command: 'three' });
    await flushAll();
    expect(t.asked.map((q) => q.server.id)).toEqual(['srv_a']);
    expect(t.channel.state.get()).toMatchObject({ confirming: { server: { id: 'srv_a' } }, queuedConfirms: 1 });
    await t.answer(true);
    expect(t.asked.map((q) => q.server.id)).toEqual(['srv_a', 'srv_b']);
    await t.answer(true);
    expect((await a1).ok && (await a2).ok && (await b).ok).toBe(true);
    expect(t.channel.state.get()).toMatchObject({ confirming: null, queuedConfirms: 0 });
  });

  it('等确认超过 2 分钟：先回「请稍后重试」，框留着，之后的请求接上同一个', async () => {
    const t = setup();
    const r1 = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    t.clock.advance(AI_WAIT_MS);
    expect(await r1).toEqual(err(AI_MESSAGES.confirmPending));
    const r2 = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    expect(t.asked).toHaveLength(1);
    await t.answer(true);
    expect(await r2).toEqual(ok('[exit 0]\nran ls'));
  });

  it('停止 AI 使用后再用要重新确认；关掉 AI 标签同样作废', async () => {
    const t = setup();
    const r = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await t.answer(true);
    await r;
    const tab = t.manager.aiSessionFor('srv_a')!;
    t.channel.stopAi(tab.id);
    expect(t.manager.info(tab.id)?.ai).toBeNull();
    const again = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    expect(t.asked).toHaveLength(2);
    await t.answer(true);
    await again;

    const tab2 = t.manager.aiSessionFor('srv_a')!;
    expect(tab2.id).not.toBe(tab.id);
    t.manager.closeTab(tab2.id);
    void t.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    expect(t.asked).toHaveLength(3);
  });

  it('关掉总开关：等着的请求和确认都作废', async () => {
    const t = setup();
    const r = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    expect(await t.channel.setEnabled(false)).toBe(true);
    expect(await r).toEqual(err(AI_MESSAGES.turnedOff));
    expect(t.signals[0]?.aborted).toBe(true);
    expect(t.settings.get().enabled).toBe(false);
    expect(t.platformCalls).toEqual([true, false]);
  });

  it('关掉总开关：开着的 AI 标签页都停止 AI 使用；再打开后每台都要重新确认', async () => {
    const t = setup();
    for (const id of ['srv_a', 'srv_b']) {
      const r = t.call('run_command', { server: id, command: 'ls' });
      await t.answer(true);
      expect((await r).ok).toBe(true);
    }
    const tabA = t.manager.aiSessionFor('srv_a')!;
    const tabB = t.manager.aiSessionFor('srv_b')!;
    expect(await t.channel.setEnabled(false)).toBe(true);
    expect(t.manager.info(tabA.id)?.ai).toBeNull();
    expect(t.manager.info(tabB.id)?.ai).toBeNull();
    expect(t.entries().filter(([kind]) => kind === 'stop')).toEqual([
      ['stop', 'srv_b', '停止使用'],
      ['stop', 'srv_a', '停止使用'],
    ]);

    expect(await t.channel.setEnabled(true)).toBe(true);
    void t.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    expect(t.asked).toHaveLength(3);
  });
});

describe('AI 标签页', () => {
  async function approved(t: ReturnType<typeof setup>, serverId = 'srv_a') {
    const r = t.call('run_command', { server: serverId, command: 'true' });
    await t.answer(true);
    return r;
  }

  it('read_terminal、send_input、close_session 不会新开标签', async () => {
    const t = setup();
    expect(await t.call('read_terminal', { server: 'srv_a' })).toEqual(err(AI_MESSAGES.noTab));
    expect(await t.call('send_input', { server: 'srv_a', key: 'ctrl-c' })).toEqual(err(AI_MESSAGES.noTab));
    expect(await t.call('close_session', { server: 'srv_a' })).toEqual(err(AI_MESSAGES.noTab));
    expect(t.manager.opened).toEqual([]);
  });

  it('send_input：文字里的换行换成回车，再按回车、按键；记录里不记内容', async () => {
    const t = setup();
    await approved(t);
    expect(await t.call('send_input', { server: 'srv_a', text: 'y\nsecret', enter: true, key: 'ctrl-c' })).toEqual(ok('已发送'));
    const tab = t.manager.aiSessionFor('srv_a')!;
    expect(t.manager.shells.get(tab.id)?.inputs).toEqual(['y\rsecret\r\x03']);
    expect(JSON.stringify(t.log.get())).not.toContain('secret');
    expect(t.entries()[0]).toEqual(['input', 'srv_a', '发送输入（8 个字符），回车，Ctrl+C']);
  });

  it('列表里标出开着的 AI 标签页；read_terminal 取最后几行', async () => {
    const t = setup();
    await approved(t);
    expect((await t.call('list_servers')).ok && (await t.call('list_servers'))).toEqual(
      ok('id\t名称\t文件夹\t上次连接\tAI 标签页\nsrv_a\tsrv_a\t-\t-\t已打开\nsrv_b\tsrv_b\t-\t-\t-'),
    );
    expect(await t.call('read_terminal', { server: 'srv_a', lines: 7 })).toEqual(ok('last 7'));
  });

  it('read_terminal：since 只取新内容，grep 按关键字查找（不挪“上次读到哪里”），参数不对报错', async () => {
    const t = setup();
    await approved(t);
    const shell = t.manager.shells.get(t.manager.aiSessionFor('srv_a')!.id)!;
    expect(await t.call('read_terminal', { server: 'srv_a', since: 'last' })).toEqual(ok(AI_MESSAGES.nothingNew));
    shell.text = { lines: ['ls', 'a.txt', '$'], scrolledOut: false };
    expect(await t.call('read_terminal', { server: 'srv_a', since: 'last', wait_seconds: 2 })).toEqual(ok('ls\na.txt\n$'));
    shell.text = { lines: ['x'], scrolledOut: true };
    expect(await t.call('read_terminal', { server: 'srv_a', since: 'last' })).toEqual(ok('[更早的输出已滚出缓冲区]\nx'));
    shell.text = { lines: ['ok', 'Error: disk full', 'ok'], scrolledOut: false };
    expect(await t.call('read_terminal', { server: 'srv_a', grep: 'error', context: 0 })).toEqual(ok('[共 1 行匹配]\n2:Error: disk full'));
    expect(shell.reads).toEqual([
      { since: true, waitMs: 0, markSeen: true },
      { since: true, waitMs: 2000, markSeen: true },
      { since: true, waitMs: 0, markSeen: true },
      { since: false, waitMs: 0, markSeen: false },
    ]);
    expect(await t.call('read_terminal', { server: 'srv_a', since: 'first' })).toEqual(err('参数 since 只能是 last'));
    expect(await t.call('read_terminal', { server: 'srv_a', grep: '  ' })).toEqual(err('参数 grep 不能为空'));
    expect(await t.call('read_terminal', { server: 'srv_a', grep: 'a', context: 11 })).toEqual(err('参数 context 应为 0 到 10 之间的整数'));
  });

  it('list_commands、read_command_output；run_command 末尾提醒期间用户执行过的命令', async () => {
    const t = setup();
    expect(await t.call('list_commands', { server: 'srv_a' })).toEqual(err(AI_MESSAGES.noTab));
    await approved(t);
    const shell = t.manager.shells.get(t.manager.aiSessionFor('srv_a')!.id)!;
    expect(await t.call('list_commands', { server: 'srv_a' })).toEqual(ok('[暂无命令记录]'));
    const uptime: CommandInfo = { id: 1, by: 'owner', command: 'uptime', startedAt: 0, endedAt: 1500, exitCode: 0, state: 'done' };
    shell.commands = [uptime];
    expect((await t.call('list_commands', { server: 'srv_a' })).ok).toBe(true);
    expect(await t.call('read_command_output', { server: 'srv_a', id: 1 })).toEqual(ok('[#1 用户 · exit 0] uptime\noutput of 1'));
    expect(await t.call('read_command_output', { server: 'srv_a', id: 2 })).toEqual(
      err('未找到编号为 2 的命令。只保留最近 100 条，可调用 list_commands 查看'),
    );
    expect(await t.call('read_command_output', { server: 'srv_a' })).toEqual(err('参数 id 应为 list_commands 列出的编号（正整数）'));
    shell.earlier = [uptime];
    expect(await t.call('run_command', { server: 'srv_a', command: 'df -h' })).toEqual(
      ok('[exit 0]\nran df -h\n[自上次操作以来，用户在该终端执行了 1 条命令：#1 uptime（exit 0）。可用 read_command_output 查看输出]'),
    );
  });

  it('close_session：断开、去掉 AI 标志，保留确认；之后 run_command 新开一个不用再问', async () => {
    const t = setup();
    await approved(t);
    const tab = t.manager.aiSessionFor('srv_a')!;
    expect(await t.call('close_session', { server: 'srv_a' })).toEqual(ok(AI_MESSAGES.closed));
    expect(t.manager.info(tab.id)).toMatchObject({ ai: null, status: 'closed' });
    expect((await t.call('run_command', { server: 'srv_a', command: 'ls' })).ok).toBe(true);
    expect(t.asked).toHaveLength(1);
    expect(t.manager.opened).toHaveLength(2);
  });

  it('AI 标签页断开了：走重连流程后接着用', async () => {
    const t = setup();
    await approved(t);
    const tab = t.manager.aiSessionFor('srv_a')!;
    t.manager.patch(tab.id, { status: 'closed', error: '网络中断' });
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls' })).toEqual(ok('[exit 0]\nran ls'));
    expect(t.manager.reconnects).toBe(1);
    expect(t.manager.opened).toHaveLength(1);
  });

  it('连接结果：取消、失败、一直在等人处理弹框、标签被关掉', async () => {
    const t = setup();
    t.manager.autoConnect = { status: 'closed', cancelled: true, error: '连接已取消' };
    const r = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await t.answer(true);
    expect(await r).toEqual(err(AI_MESSAGES.cancelled));

    const u = setup();
    u.manager.autoConnect = { status: 'error', error: '连接超时' };
    const r2 = u.call('run_command', { server: 'srv_a', command: 'ls' });
    await u.answer(true);
    expect(await r2).toEqual(err('连接失败：连接超时'));

    const v = setup();
    v.manager.autoConnect = null;
    const r3 = v.call('run_command', { server: 'srv_a', command: 'ls' });
    await v.answer(true);
    v.clock.advance(AI_WAIT_MS);
    expect(await r3).toEqual(err(AI_MESSAGES.connectPending));
    const r4 = v.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    v.manager.closeTab(v.manager.aiSessionFor('srv_a')!.id);
    expect(await r4).toEqual(err(AI_MESSAGES.tabClosed));

    const w = setup();
    w.cancelAuth();
    const r5 = w.call('run_command', { server: 'srv_a', command: 'ls' });
    await w.answer(true);
    expect(await r5).toEqual(err(AI_MESSAGES.cancelled));
  });

  it('命令跑着时停止 AI 使用、关掉标签：马上得到答复', async () => {
    const t = setup();
    await approved(t);
    const r = t.call('run_command', { server: 'srv_a', command: 'hang' });
    await flushAll();
    t.channel.stopAi(t.manager.aiSessionFor('srv_a')!.id);
    expect(await r).toEqual(err(AI_MESSAGES.stopped));
  });

  it('操作记录：开始、命令、停止', async () => {
    const t = setup();
    await approved(t);
    await t.call('run_command', { server: 'srv_a', command: 'ls -l' });
    t.channel.stopAi(t.manager.aiSessionFor('srv_a')!.id);
    expect(t.entries().reverse()).toEqual([
      ['start', 'srv_a', '开始使用（Claude Code）'],
      ['command', 'srv_a', 'true'],
      ['command', 'srv_a', 'ls -l'],
      ['stop', 'srv_a', '停止使用'],
    ]);
  });

  it('命令栏历史：真正执行的命令各记一条（重复的也记），参数不对、没发出去的不记', async () => {
    const t = setup();
    await approved(t);
    await t.call('run_command', { server: 'srv_a', command: 'ls -l' });
    await t.call('run_command', { server: 'srv_a', command: 'ls -l' });
    await t.call('run_command', { server: 'srv_a', command: 'cd /opt\r\ngit pull' });
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls\x03' })).toMatchObject({ ok: false });
    expect(t.history).toEqual([
      ['true', 'srv_a'],
      ['ls -l', 'srv_a'],
      ['ls -l', 'srv_a'],
      ['cd /opt\ngit pull', 'srv_a'],
    ]);
  });

  it('取消勾选一台服务器：它开着的 AI 标签页停止 AI 使用', async () => {
    const t = setup();
    await approved(t);
    const tab = t.manager.aiSessionFor('srv_a')!;
    t.channel.setServerAllowed('srv_a', false);
    expect(t.manager.info(tab.id)?.ai).toBeNull();
    expect(t.settings.get().denied).toEqual(['srv_a']);
  });

  it('取消勾选整个文件夹：里面各级服务器开着的 AI 标签页都停止 AI 使用，外面的不受影响；之后点名使用回同一句话', async () => {
    const t = setup({
      folders: [folder('f1', '生产'), folder('f2', '北京', { parentId: 'f1' })],
      servers: [server('srv_a', { parentId: 'f2' }), server('srv_b', { parentId: 'f1' }), server('srv_c')],
    });
    await approved(t, 'srv_a');
    await approved(t, 'srv_b');
    await approved(t, 'srv_c');
    const [a, b, c] = ['srv_a', 'srv_b', 'srv_c'].map((id) => t.manager.aiSessionFor(id)!);
    t.channel.setFolderAllowed('f1', false);
    expect(t.manager.info(a!.id)?.ai).toBeNull();
    expect(t.manager.info(b!.id)?.ai).toBeNull();
    expect(t.manager.info(c!.id)?.ai).not.toBeNull();
    expect(t.settings.get().deniedFolders).toEqual(['f1']);
    expect(t.entries().reverse().filter((e) => e[0] === 'stop')).toEqual([
      ['stop', 'srv_a', '停止使用'],
      ['stop', 'srv_b', '停止使用'],
    ]);
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls' })).toEqual(err(AI_MESSAGES.notFound));

    // 只把北京这一支重新打开：生产直接下面的那台仍然不允许，也不用重新停止
    t.channel.setFolderAllowed('f2', true);
    expect(t.settings.get()).toMatchObject({ denied: ['srv_b'], deniedFolders: [] });
    expect(await t.call('list_servers')).toEqual(ok('id\t名称\t文件夹\t上次连接\tAI 标签页\nsrv_a\tsrv_a\t生产 / 北京\t-\t-\nsrv_c\tsrv_c\t-\t-\t已打开'));
  });

  it('勾选也会统一扫一遍：拆开上级时没被允许的那几台若开着 AI 标签页，照样停止', async () => {
    const t = setup({ folders: [folder('f1', '生产')], servers: [server('srv_a', { parentId: 'f1' }), server('srv_b', { parentId: 'f1' })] });
    await approved(t, 'srv_b');
    const b = t.manager.aiSessionFor('srv_b')!;
    // 设置被别处改成整夹关掉（标签页还开着），再单独允许 srv_a
    t.settings.set((s) => ({ ...s, deniedFolders: ['f1'] }));
    t.channel.setServerAllowed('srv_a', true);
    expect(t.settings.get()).toMatchObject({ denied: ['srv_b'], deniedFolders: [] });
    expect(t.manager.info(b.id)?.ai).toBeNull();
  });
});

describe('总开关', () => {
  it('开不了：错误留给界面显示，设置不变', async () => {
    const t = setup({ enabled: false });
    t.failEnable('无法创建本机套接字');
    expect(await t.channel.setEnabled(true)).toBe(false);
    expect(t.channel.state.get().enableError).toBe('无法创建本机套接字');
    expect(t.settings.get().enabled).toBe(false);
    t.failEnable(null);
    expect(await t.channel.setEnabled(true)).toBe(true);
    expect(t.channel.state.get().enableError).toBeNull();
    expect(t.settings.get().enabled).toBe(true);
  });

  it('启动时设置开着就开始监听，失败不抛', async () => {
    const t = setup({ enabled: true });
    expect(t.platformCalls).toEqual([true]);
    t.stop();
    const u = setup({ enabled: false });
    expect(u.platformCalls).toEqual([]);
  });
});

describe('上次连接', () => {
  const MIN = 60_000;

  it('list_servers 的「上次连接」：没有记录、成功、失败、连续失败；原因里的换行换成空格', async () => {
    const t = setup({ servers: [server('srv_a', { name: 'web' }), server('srv_b', { name: 'db' }), server('srv_c', { name: 'ci' }), server('srv_d', { name: 'old' })] });
    const now = t.time.now;
    recordConnectOk('srv_a', now - 3 * 60 * MIN, t.connectStatus);
    recordConnectOk('srv_b', now - 2 * 24 * 60 * MIN, t.connectStatus);
    recordConnectFail('srv_b', '连接超时', now - 5 * MIN, t.connectStatus);
    recordConnectFail('srv_c', '认证失败：用户名或密码不正确', now - 2 * MIN, t.connectStatus);
    recordConnectFail('srv_c', '认证失败：\n用户名或密码不正确', now - 30_000, t.connectStatus);
    expect(await t.call('list_servers')).toEqual(
      ok(
        [
          'id\t名称\t文件夹\t上次连接\tAI 标签页',
          'srv_a\tweb\t-\t成功（3 小时前）\t-',
          'srv_b\tdb\t-\t失败（5 分钟前）：连接超时\t-',
          'srv_c\tci\t-\t失败（刚刚，已连续失败 2 次）：认证失败： 用户名或密码不正确\t-',
          'srv_d\told\t-\t-\t-',
        ].join('\n'),
      ),
    );
  });

  /** 照真的 SessionManager：状态变成 connected / error 之前记一次结果 */
  function recordLikeManager(t: ReturnType<typeof setup>) {
    t.manager.beforePatch = (info, p) => {
      if (!info.serverId) return;
      if (p.status === 'connected') recordConnectOk(info.serverId, t.time.now, t.connectStatus);
      if (p.status === 'error') recordConnectFail(info.serverId, p.error ?? '', t.time.now, t.connectStatus);
    };
  }

  it('run_command 连接失败：第 1 次只回原因，第 2 次起另起一行提醒别反复重试', async () => {
    const t = setup();
    recordLikeManager(t);
    t.manager.autoConnect = { status: 'error', error: '连接超时' };
    const r1 = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await t.answer(true);
    expect(await r1).toEqual(err('连接失败：连接超时'));

    // 之后同一个标签走重连，又失败
    const tab = t.manager.aiSessionFor('srv_a')!;
    t.manager.requestReconnect = async (id: string) => {
      t.manager.reconnects++;
      t.manager.patch(id, { status: 'connecting' });
      // 真的重连要先读指纹记录，失败比 requestReconnect 返回晚
      setTimeout(() => t.manager.patch(id, { status: 'error', error: '连接超时' }), 0);
    };
    t.time.now += MIN;
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls' })).toEqual(
      err('连接失败：连接超时\n该服务器已连续 2 次连接失败。请勿反复重试，以免被服务器的防暴力破解规则封禁；请将情况告知用户。'),
    );
    t.time.now += MIN;
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls' })).toEqual(
      err('连接失败：连接超时\n该服务器已连续 3 次连接失败。请勿反复重试，以免被服务器的防暴力破解规则封禁；请将情况告知用户。'),
    );
    expect(t.manager.info(tab.id)?.status).toBe('error');
    expect(await t.call('list_servers')).toEqual(
      ok('id\t名称\t文件夹\t上次连接\tAI 标签页\nsrv_a\tsrv_a\t-\t失败（刚刚，已连续失败 3 次）：连接超时\t已打开\nsrv_b\tsrv_b\t-\t-\t-'),
    );
  });

  it('这一轮没记失败的 error（主机密钥被拒之类）：不拿以前的次数提醒；取消、等待超时也不提醒', async () => {
    const t = setup();
    recordConnectFail('srv_a', '连接超时', t.time.now - 10 * MIN, t.connectStatus);
    recordConnectFail('srv_a', '连接超时', t.time.now - 5 * MIN, t.connectStatus);
    t.manager.autoConnect = { status: 'error', error: '主机密钥已改变，已取消连接' };
    const r1 = t.call('run_command', { server: 'srv_a', command: 'ls' });
    await t.answer(true);
    expect(await r1).toEqual(err('连接失败：主机密钥已改变，已取消连接'));

    const u = setup();
    recordConnectFail('srv_a', '连接超时', u.time.now - MIN, u.connectStatus);
    recordConnectFail('srv_a', '连接超时', u.time.now, u.connectStatus);
    u.manager.autoConnect = { status: 'closed', cancelled: true, error: '连接已取消' };
    const r2 = u.call('run_command', { server: 'srv_a', command: 'ls' });
    await u.answer(true);
    expect(await r2).toEqual(err(AI_MESSAGES.cancelled));

    const v = setup();
    recordConnectFail('srv_a', '连接超时', v.time.now, v.connectStatus);
    recordConnectFail('srv_a', '连接超时', v.time.now, v.connectStatus);
    v.manager.autoConnect = null;
    const r3 = v.call('run_command', { server: 'srv_a', command: 'ls' });
    await v.answer(true);
    v.clock.advance(AI_WAIT_MS);
    expect(await r3).toEqual(err(AI_MESSAGES.connectPending));
  });
});

describe('文件工具', () => {
  const grant = (session: string): AiReply => ({ ok: true, grant: { session } });
  const FILE_CALLS: [string, Record<string, unknown>, string][] = [
    ['read_file', { path: '/etc/hosts', offset: 10, length: 20 }, '读取文件 /etc/hosts'],
    ['write_file', { path: '~/a b.txt', content: 'secret-content' }, '写入文件 ~/a b.txt'],
    ['upload_file', { remote_path: '/tmp/x.tar.gz' }, '上传文件到 /tmp/x.tar.gz'],
    ['download_file', { remote_path: '~/logs/app.log' }, '下载文件 ~/logs/app.log'],
  ];
  const pathArg = (tool: string) => (tool === 'read_file' || tool === 'write_file' ? 'path' : 'remote_path');

  it('四个工具：第一次用走确认、开 AI 标签页，之后都回带会话编号的 grant；记录 kind 为 file，内容不记', async () => {
    const t = setup();
    const first = t.call('read_file', { server: 'srv_a', path: '/etc/hosts' });
    await t.answer(true);
    expect(await first).toEqual(grant('ref-1'));
    for (const [tool, args] of FILE_CALLS) {
      expect(await t.call(tool, { server: 'srv_a', ...args })).toEqual(grant('ref-1'));
    }
    expect(t.asked).toHaveLength(1);
    expect(t.manager.opened).toHaveLength(1);
    expect(t.entries().reverse()).toEqual([
      ['start', 'srv_a', '开始使用（Claude Code）'],
      ['file', 'srv_a', '读取文件 /etc/hosts'],
      ...FILE_CALLS.map(([, , text]) => ['file', 'srv_a', text]),
    ]);
    expect(JSON.stringify(t.log.get())).not.toContain('secret-content');
  });

  it('远程路径不合格：回统一的错误，不弹确认框、不开标签', async () => {
    const t = setup();
    const bad: unknown[] = ['etc/hosts', '', '~', '~user/x', '/a\0b', `/${'x'.repeat(4096)}`, 7, null, undefined, ['/etc']];
    for (const [tool] of FILE_CALLS) {
      for (const v of bad) {
        expect(await t.call(tool, { server: 'srv_a', [pathArg(tool)]: v })).toEqual(err(AI_MESSAGES.badRemotePath));
      }
    }
    // 用错了字段名也一样（上传 / 下载要 remote_path）
    expect(await t.call('upload_file', { server: 'srv_a', path: '/tmp/x' })).toEqual(err(AI_MESSAGES.badRemotePath));
    expect(await t.call('read_file', { server: 7, path: '/etc/hosts' })).toEqual(err('参数 server 应为字符串'));
    expect(t.asked).toEqual([]);
    expect(t.manager.opened).toEqual([]);
    expect(t.entries()).toEqual([]);
    // 正好 4096 个字符可以
    const r = t.call('read_file', { server: 'srv_a', path: `/${'x'.repeat(4095)}` });
    await t.answer(true);
    expect(await r).toEqual(grant('ref-1'));
  });

  it('服务器不允许、不存在：回统一那句，不弹确认框', async () => {
    const t = setup({ servers: [server('srv_a'), server('srv_del', { deletedAt: 1 })], denied: ['srv_a'] });
    for (const [tool, args] of FILE_CALLS) {
      for (const ref of ['srv_a', 'srv_del', 'nope']) {
        expect(await t.call(tool, { server: ref, ...args })).toEqual(err(AI_MESSAGES.notFound));
      }
    }
    expect(t.asked).toEqual([]);
    expect(t.manager.opened).toEqual([]);
  });

  it('首次确认被拒绝：回「用户已拒绝」，不开标签、不记录', async () => {
    const t = setup();
    const r = t.call('download_file', { server: 'srv_a', remote_path: '/var/log/syslog' });
    await t.answer(false);
    expect(await r).toEqual(err(AI_MESSAGES.rejected));
    expect(t.asked).toHaveLength(1);
    expect(t.manager.opened).toEqual([]);
    expect(t.entries()).toEqual([]);
  });

  it('连接失败、用户取消：答复和 run_command 一样', async () => {
    const t = setup();
    t.manager.autoConnect = { status: 'error', error: '连接超时' };
    const r = t.call('read_file', { server: 'srv_a', path: '/etc/hosts' });
    await t.answer(true);
    expect(await r).toEqual(err('连接失败：连接超时'));

    const u = setup();
    u.cancelAuth();
    const r2 = u.call('write_file', { server: 'srv_a', path: '/tmp/a' });
    await u.answer(true);
    expect(await r2).toEqual(err(AI_MESSAGES.cancelled));
  });

  it('平台不提供会话编号：回「当前平台不支持文件操作」，不记录', async () => {
    const t = setup();
    t.manager.noRef = true;
    const r = t.call('read_file', { server: 'srv_a', path: '/etc/hosts' });
    await t.answer(true);
    expect(await r).toEqual(err(AI_MESSAGES.noFileSupport));
    expect(AI_MESSAGES.noFileSupport).toBe('当前平台不支持文件操作');
    expect(t.entries().filter(([kind]) => kind === 'file')).toEqual([]);
  });

  it('AI 命令正在跑时：文件工具照样放行（不要求终端空闲）', async () => {
    const t = setup();
    const first = t.call('run_command', { server: 'srv_a', command: 'true' });
    await t.answer(true);
    await first;
    const running = t.call('run_command', { server: 'srv_a', command: 'hang' });
    await flushAll();
    expect(await t.call('upload_file', { server: 'srv_a', remote_path: '/tmp/x' })).toEqual(grant('ref-1'));
    t.channel.stopAi(t.manager.aiSessionFor('srv_a')!.id);
    expect(await running).toEqual(err(AI_MESSAGES.stopped));
  });

  it('关掉总开关：等着确认的文件请求作废', async () => {
    const t = setup();
    const r = t.call('write_file', { server: 'srv_a', path: '/tmp/a' });
    await flushAll();
    expect(await t.channel.setEnabled(false)).toBe(true);
    expect(await r).toEqual(err(AI_MESSAGES.turnedOff));
    expect(t.signals[0]?.aborted).toBe(true);
    expect(t.entries()).toEqual([]);
  });

  it('AI 标签页断开后：走重连，拿到的是新的会话编号', async () => {
    const t = setup();
    const r = t.call('read_file', { server: 'srv_a', path: '/etc/hosts' });
    await t.answer(true);
    expect(await r).toEqual(grant('ref-1'));
    const tab = t.manager.aiSessionFor('srv_a')!;
    t.manager.patch(tab.id, { status: 'closed', error: '网络中断' });
    expect(await t.call('read_file', { server: 'srv_a', path: '/etc/hosts' })).toEqual(grant('ref-2'));
    expect(t.manager.reconnects).toBe(1);
    expect(t.manager.opened).toHaveLength(1);
  });
});

// ---------- 2026-12-16 评审第 1 条：AI 取消调用、超时或退出后，命令不能再执行 ----------

describe('调用作废', () => {
  const CANCELLED = err(new AiCancelled().message);
  /** 所有开过的 AI 标签页里真正写进终端的命令 */
  const ranAll = (t: ReturnType<typeof setup>) => [...t.manager.shells.values()].flatMap((s) => s.ran);

  it('确认框开着时作废：框关掉；所有者之后再点「允许」也不执行、不开标签、不记录，下次还要确认', async () => {
    const t = setup();
    const ctl = new AbortController();
    const r = t.call('run_command', { server: 'srv_a', command: 'rm -rf /tmp/x' }, 'Claude Code', ctl.signal);
    await flushAll();
    expect(t.asked).toHaveLength(1);
    expect(t.channel.state.get().confirming).not.toBeNull();
    ctl.abort();
    expect(await r).toEqual(CANCELLED);
    await flushAll();
    expect(t.signals[0]?.aborted).toBe(true);
    expect(t.channel.state.get().confirming).toBeNull();
    // 框关掉以后晚到的「允许」不算数
    await t.answer(true);
    expect(ranAll(t)).toEqual([]);
    expect(t.manager.opened).toEqual([]);
    expect(t.history).toEqual([]);
    expect(t.entries()).toEqual([]);
    void t.call('run_command', { server: 'srv_a', command: 'ls' });
    await flushAll();
    expect(t.asked).toHaveLength(2);
  });

  it('同一个框还有别的请求在等：框不关，作废的那个不执行，另一个照常执行', async () => {
    const t = setup();
    const ctl = new AbortController();
    const gone = t.call('run_command', { server: 'srv_a', command: 'one' }, 'Claude Code', ctl.signal);
    const kept = t.call('run_command', { server: 'srv_a', command: 'two' });
    await flushAll();
    ctl.abort();
    expect(await gone).toEqual(CANCELLED);
    expect(t.signals[0]?.aborted).toBe(false);
    await t.answer(true);
    expect(await kept).toEqual(ok('[exit 0]\nran two'));
    expect(ranAll(t)).toEqual(['two']);
    expect(t.history).toEqual([['two', 'srv_a']]);
  });

  it('排着队还没弹出来的框：作废后轮到它时不再弹', async () => {
    const t = setup();
    const a = t.call('run_command', { server: 'srv_a', command: 'one' });
    const ctl = new AbortController();
    const b = t.call('run_command', { server: 'srv_b', command: 'two' }, 'Claude Code', ctl.signal);
    await flushAll();
    expect(t.channel.state.get().queuedConfirms).toBe(1);
    ctl.abort();
    expect(await b).toEqual(CANCELLED);
    await t.answer(true);
    expect((await a).ok).toBe(true);
    await flushAll();
    expect(t.asked.map((q) => q.server.id)).toEqual(['srv_a']);
    expect(t.channel.state.get()).toMatchObject({ confirming: null, queuedConfirms: 0 });
    expect(ranAll(t)).toEqual(['one']);
  });

  it('连接中（等所有者处理主机密钥、密码框）作废：连上以后不执行', async () => {
    const t = setup();
    t.manager.autoConnect = null;
    const ctl = new AbortController();
    const r = t.call('run_command', { server: 'srv_a', command: 'reboot' }, 'Claude Code', ctl.signal);
    await t.answer(true);
    const tab = t.manager.aiSessionFor('srv_a')!;
    expect(tab.status).toBe('connecting');
    ctl.abort();
    expect(await r).toEqual(CANCELLED);
    t.manager.patch(tab.id, { status: 'connected' });
    await flushAll();
    expect(ranAll(t)).toEqual([]);
    expect(t.history).toEqual([]);
    expect(t.entries().filter(([kind]) => kind === 'command')).toEqual([]);
  });

  it('作废信号一路交给终端状态机（写进终端前最后一道检查在那里）；send_input 同样', async () => {
    const t = setup();
    const r = t.call('run_command', { server: 'srv_a', command: 'true' });
    await t.answer(true);
    await r;
    const shell = t.manager.shells.get(t.manager.aiSessionFor('srv_a')!.id)!;
    const ctl = new AbortController();
    const seen: (AbortSignal | undefined)[] = [];
    const run = shell.run.bind(shell);
    shell.run = (cmd, ms, onSent, signal) => {
      seen.push(signal);
      return run(cmd, ms, onSent, signal);
    };
    expect(await t.call('run_command', { server: 'srv_a', command: 'ls' }, 'Claude Code', ctl.signal)).toEqual(ok('[exit 0]\nran ls'));
    expect(seen).toEqual([ctl.signal]);
    ctl.abort();
    expect(await t.call('send_input', { server: 'srv_a', key: 'enter' }, 'Claude Code', ctl.signal)).toEqual(CANCELLED);
    expect(shell.inputs).toEqual([]);
    expect(t.entries().filter(([kind]) => kind === 'input')).toEqual([]);
  });

  it('文件工具：确认框开着时作废，不放行、不记录', async () => {
    const t = setup();
    const ctl = new AbortController();
    const r = t.call('write_file', { server: 'srv_a', path: '/etc/x', content: 'y' }, 'Claude Code', ctl.signal);
    await flushAll();
    ctl.abort();
    expect(await r).toEqual(CANCELLED);
    await t.answer(true);
    expect(t.manager.opened).toEqual([]);
    expect(t.entries()).toEqual([]);
  });
});
