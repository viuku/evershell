// 会话总表（docs/specs/tab-windows.md），主窗口里一个：所有窗口里的会话。
//
// 编号是稳定的：会话在主窗口时就是它的标签编号；搬去小窗、再放回来（本窗口的标签编号变了），对外的编号不变。
// AI 控制器（core/ai-channel.ts）和编辑器（core/remote-edit.ts）拿它当会话层用，看不出会话搬过家；界面的标签栏仍然直接用 SessionManager。
//
// 会话在小窗里时，AI 的调用经窗口间消息（core/window-rpc.ts）转给小窗的会话代理（core/session-agent.ts）执行；
// 许可（白名单、确认、排队、记录）仍全在主窗口的控制器里，小窗只执行、只显示确认框并交回答案。
// 搬家途中会话一直留在快照里（信息用最后知道的），控制器不会误以为标签被关。

import type { SshSession, WindowsPlatform } from '../types';
import { AI_MESSAGES, type AiConfirmPrompt, type AiConfirmRequest, type AiSessionHost, type AiShellApi } from './ai-channel';
import {
  AI_TIMING,
  AiCancelled,
  AiError,
  AiMoved,
  type AiShell,
  type AiShellMode,
  type CommandInfo,
  type CommandOutput,
  type RunOutcome,
  type RunResult,
  type RunStart,
} from './ai-shell';
import type { EditTarget, RemoteEdit } from './remote-edit';
import type { AiCallResult, SessionState } from './session-agent';
import type { OpenSessionOptions, SessionInfo, SessionManager, WorkspaceSnapshot } from './session-manager';
import type { SessionPack } from './session-move';
import { newCallId, RPC_TIMEOUT_MS, RpcError, RpcPeer, type RpcClock, type RpcPort } from './window-rpc';

/** AI 请求转不过去（小窗没响应） */
export const WINDOW_UNRESPONSIVE = '会话所在的窗口未响应，请稍后重试';

/**
 * 移到新窗口后最多等小窗报接上多久，过了就收回、在原位接回。比 RPC_TIMEOUT_MS 短：搬家途中等着的 AI 调用
 * （locate）最多等 RPC_TIMEOUT_MS，收回接回要在那之前做完，它们才能在主窗口接着做
 */
export const LAND_TIMEOUT_MS = 8_000;
/** 移到新窗口失败的原因（App.tsx 弹「移到新窗口失败：…」） */
const LAND_TIMED_OUT = '新窗口未响应';
const LAND_GONE = '新窗口已关闭';
const LAND_DECLINED = '新窗口无法接收该会话';
const REASON_MAX = 200;

export interface SessionRegistryDeps {
  /** 小窗；网页端没有 */
  windows: WindowsPlatform | null;
  /** 只按后端会话号做文件操作的句柄（SshBackend.fileAccess）；会话在小窗里时编辑器用它读写 */
  fileAccess: ((ref: string) => SshSession) | null;
  /** 主窗口的编辑器；小窗请它打开文件 */
  remoteEdit: () => RemoteEdit | null;
  /** 把主窗口切到前面（AiChannelPlatform.focusMain） */
  focusMain?: () => void;
  clock?: RpcClock;
  now?: () => number;
}

/** 不在主窗口的会话在哪：搬家途中（from 是从哪个小窗搬出来的，从主窗口搬出时为 null），或在某个小窗里（epoch 为 null 表示还没上报过状态） */
type Where = { kind: 'moving'; from: string | null } | { kind: 'window'; label: string; epoch: number | null };

/** 不在主窗口的会话 */
interface Away {
  where: Where;
  /** 最后知道的状态，id 是稳定编号 */
  info: SessionInfo;
  ref: string | null;
  ai: boolean;
  aiMode: AiShellMode | null;
  /** 停止 AI 使用 / 结束使用要转给小窗，还没确认做完；sentTo 是已经转到的位置 */
  clearing: { reason: string; end: boolean; sentTo: string | null } | null;
}

/** AI 调用的位置。key 不同就是换了地方：主窗口用状态机对象本身，小窗用「窗口名#第几次接手」 */
type Loc = { key: AiShell; shell: AiShell } | { key: string; label: string; peer: RpcPeer; stable: string };

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const REMOTE_PATH_MAX = 4096;
/** 发命令、送输入要先等钩子装好：这么久还没回就算没响应 */
const START_TIMEOUT = () => RPC_TIMEOUT_MS + AI_TIMING.settleMax + 2 * AI_TIMING.markerWait;

const realClock: RpcClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

function parseState(x: unknown): SessionState | null {
  if (!isObj(x) || typeof x.epoch !== 'number' || !isObj(x.info) || typeof x.ai !== 'boolean') return null;
  const info = x.info;
  if (typeof info.id !== 'string' || typeof info.status !== 'string' || typeof info.name !== 'string') return null;
  if (x.ref !== null && typeof x.ref !== 'string') return null;
  const mode = x.aiMode;
  if (mode !== null && mode !== 'hook' && mode !== 'marker' && mode !== 'quiet') return null;
  return x as unknown as SessionState;
}

export class SessionRegistry implements AiSessionHost {
  private readonly windows: WindowsPlatform | null;
  private readonly access: ((ref: string) => SshSession) | null;
  private readonly remoteEdit: () => RemoteEdit | null;
  private readonly focusMain: () => void;
  private readonly clock: RpcClock;
  private readonly now: () => number;

  /** 不在主窗口的会话，按稳定编号 */
  private readonly away = new Map<string, Away>();
  /** 主窗口里编号和稳定编号不同的（放回来的）：本窗口编号 → 稳定编号 */
  private readonly aliases = new Map<string, string>();
  /** 小窗 → 里面会话的稳定编号 */
  private readonly labels = new Map<string, string>();
  /** 各小窗最近上报的状态（可能先于 moveOut 知道窗口名就到了） */
  private readonly states = new Map<string, SessionState>();
  /** 已经没了的小窗 */
  private readonly goneLabels = new Set<string>();
  /** 交给了它、还在等它报接上的小窗（moveOut 等着）：这时它没了也不删会话，由 moveOut 收回 */
  private readonly landing = new Set<string>();
  /** 小窗报的接上结果（可能先于 moveOut 知道窗口名就到了）：true 接上了；字符串是没接上的原因 */
  private readonly landings = new Map<string, true | string>();
  private readonly peers = new Map<string, RpcPeer>();
  private readonly ports = new Map<string, Set<(m: unknown) => void>>();
  /** AI 句柄：同一个会话始终是同一个 */
  private readonly handles = new Map<string, AiShellApi>();
  /** 小窗里发出命令的那一刻（ai.sent）要调的 onSent，按调用号 */
  private readonly sentHooks = new Map<string, () => void>();
  private readonly listeners = new Set<() => void>();
  /** 内部等位置变化的 */
  private readonly changes = new Set<() => void>();
  private version = 0;
  private cache: { base: WorkspaceSnapshot; version: number; snap: WorkspaceSnapshot } | null = null;

  constructor(
    private readonly manager: SessionManager,
    deps: SessionRegistryDeps,
  ) {
    this.windows = deps.windows;
    this.access = deps.fileAccess;
    this.remoteEdit = deps.remoteEdit;
    this.focusMain = deps.focusMain ?? (() => {});
    this.clock = deps.clock ?? realClock;
    this.now = deps.now ?? Date.now;
  }

  /** 开始跟着主窗口的标签、收小窗的消息。返回停止函数 */
  start(): () => void {
    const offMain = this.manager.subscribe(() => this.onMainChange());
    const offWindows = this.windows?.listen((label, message) => this.onWindowMessage(label, message)) ?? (() => {});
    return () => {
      offMain();
      offWindows();
      for (const peer of this.peers.values()) peer.close('主窗口已关闭');
      this.peers.clear();
      this.ports.clear();
    };
  }

  // ---------- 编号 ----------

  /** 本窗口的标签编号 → 稳定编号（没搬过的两者相同） */
  stableId(localId: string): string {
    return this.aliases.get(localId) ?? localId;
  }

  /** 稳定编号 → 本窗口的标签编号；会话不在主窗口为 null。并排的会话移出失败、原位接回后换成新编号再并排时也用（App.tsx） */
  localOf(id: string): string | null {
    for (const [local, stable] of this.aliases) if (stable === id) return this.inMain(local) ? local : null;
    if (this.aliases.has(id)) return null;
    return this.inMain(id) ? id : null;
  }

  private inMain(local: string): boolean {
    return this.manager.getSnapshot().tabs.some((t) => !t.info && t.session?.id === local);
  }

  // ---------- AiSessionHost ----------

  readonly subscribe = (listener: () => void): (() => void) => {
    const off = this.manager.subscribe(listener);
    this.listeners.add(listener);
    return () => {
      off();
      this.listeners.delete(listener);
    };
  };

  /**
   * 主窗口的标签（编号换成稳定编号）加上每个不在主窗口的会话一个标签（信息是小窗上报的最新状态）。
   * 只给 AI 控制器和编辑器用
   */
  readonly getSnapshot = (): WorkspaceSnapshot => {
    const base = this.manager.getSnapshot();
    if (this.cache && this.cache.base === base && this.cache.version === this.version) return this.cache.snap;
    const inMain = new Set<string>();
    const tabs = base.tabs.map((t) => {
      if (!t.session) return t;
      const stable = this.stableId(t.session.id);
      if (!t.info) inMain.add(stable);
      if (stable === t.session.id) return t;
      return { ...t, id: t.id === t.session.id ? stable : t.id, session: { ...t.session, id: stable } };
    });
    for (const [stable, rec] of this.away) if (!inMain.has(stable)) tabs.push({ id: stable, session: rec.info, info: null });
    const activeId = base.activeId === null ? null : (this.aliases.get(base.activeId) ?? base.activeId);
    // 并排（pairs）用的是本窗口的编号，AI 控制器和编辑器用不着，不带
    const snap: WorkspaceSnapshot = { ...base, tabs, activeId, pairs: [] };
    this.cache = { base, version: this.version, snap };
    return snap;
  };

  /** 一律开在主窗口 */
  openSession(options: OpenSessionOptions, replaceTabId?: string | null, ai?: { client: string } | null): string {
    const replace = replaceTabId ? (this.localOf(replaceTabId) ?? replaceTabId) : replaceTabId;
    return this.manager.openSession(options, replace, ai);
  }

  aiSessionFor(serverId: string): SessionInfo | null {
    for (const t of this.getSnapshot().tabs) {
      const s = t.info ? null : t.session;
      if (s?.ai && s.serverId === serverId && this.hasAi(s.id)) return s;
    }
    return null;
  }

  /** 不管会话在哪个窗口都返回总表自己的句柄（同一个会话始终是同一个）；不是 AI 标签页、已经没了为 null */
  aiShell(id: string): AiShellApi | null {
    const c = this.current(id);
    if (c === 'gone' || c === 'stopped') return null;
    let handle = this.handles.get(id);
    if (!handle) this.handles.set(id, (handle = this.makeHandle(id)));
    return handle;
  }

  clearAi(id: string, reason: string): void {
    const local = this.localOf(id);
    if (local !== null) return this.manager.clearAi(local, reason);
    const rec = this.away.get(id);
    if (!rec?.ai) return;
    this.startClearing(id, rec, reason, false);
  }

  endAiSession(id: string, reason: string): void {
    const local = this.localOf(id);
    if (local !== null) return this.manager.endAiSession(local, reason);
    const rec = this.away.get(id);
    if (!rec) return;
    this.startClearing(id, rec, reason, true);
  }

  async requestReconnect(id: string): Promise<void> {
    // 搬家途中先等它落地；落地的地方搬走了再找一次
    for (let attempt = 0; attempt < 3; attempt++) {
      const local = this.localOf(id);
      if (local !== null) return this.manager.requestReconnect(local);
      const rec = this.away.get(id);
      if (!rec) return;
      const w = rec.where;
      if (w.kind !== 'window' || w.epoch === null) {
        await this.waitFor(() => {
          const now = this.away.get(id)?.where;
          return !now || (now.kind === 'window' && now.epoch !== null);
        }, RPC_TIMEOUT_MS);
        continue;
      }
      try {
        // 重连要等人处理弹框（主机密钥、密码），不设总时限；小窗活着就会回「收到」
        await this.peerFor(w.label).call('reconnect', undefined, 0);
        return;
      } catch (err) {
        if (!(err instanceof RpcError && (err.code === 'moved' || err.code === 'closed'))) throw forwardError(err);
      }
    }
    throw new AiError(WINDOW_UNRESPONSIVE);
  }

  aiSessionRef(id: string): string | null {
    const local = this.localOf(id);
    if (local !== null) return this.manager.aiSessionRef(local);
    return this.away.get(id)?.ref ?? null;
  }

  // ---------- 编辑器（RemoteEdit 的 resolve、onSaved、directory） ----------

  /** 连着的会话；在小窗里的给 fileAccess(ref)，只能做文件操作 */
  connected(id: string): { session: SshSession; info: SessionInfo } | null {
    const local = this.localOf(id);
    if (local !== null) {
      const c = this.manager.connected(local);
      return c ? { session: c.session, info: { ...c.info, id } } : null;
    }
    const rec = this.away.get(id);
    if (!rec || rec.info.status !== 'connected' || !rec.ref || !this.access) return null;
    return { session: this.access(rec.ref), info: rec.info };
  }

  /** 文件读写用的会话：在主窗口的直接给；在小窗里的用 fileAccess(ref)；没连着为 null */
  files(id: string): EditTarget | null {
    const c = this.connected(id);
    return c ? { session: c.session, host: `${c.info.user}@${c.info.name}` } : null;
  }

  /** 保存文件后刷新那个会话的文件区（在小窗里的转给小窗） */
  refreshFiles(id: string, dir: string): void {
    const local = this.localOf(id);
    if (local !== null) {
      this.manager.getFiles(local)?.refreshIfShowing(dir);
      return;
    }
    const w = this.away.get(id)?.where;
    if (w?.kind === 'window' && w.epoch !== null) void this.peerFor(w.label).call('files.refresh', { dir }).catch(() => {});
  }

  // ---------- 搬家（任务 14 的入口调用） ----------

  /**
   * 把主窗口的一个会话标签移到小窗：先记下「搬家途中」（快照里一直有它）→ exportSession → deliver 把包交给小窗、返回窗口名
   * → 等小窗报接上（最多 LAND_TIMEOUT_MS）。
   * deliver 失败：在原位 importSession 接回（编号不变），再抛 deliver 的错。exportSession 失败：会话本来就还在原处，照样抛错。
   * 小窗报没接上、没报就没了、到时还没报：请平台收回（WindowsPlatform.reclaim），小窗没接上就用同一个包在原位接回，
   * 再抛原因；平台说小窗其实已经接上了，会话留在小窗
   */
  async moveOut(localId: string, deliver: (pack: SessionPack) => Promise<string>): Promise<string> {
    const tabs = this.manager.getSnapshot().tabs;
    const at = tabs.findIndex((t) => !t.info && t.session?.id === localId);
    const info = at < 0 ? null : tabs[at]!.session;
    if (!info) throw new Error('会话不存在或已关闭');
    // 原来的位置：它后面第一个不是它的信息页的标签
    const before = tabs.slice(at + 1).find((t) => !(t.info && t.session?.id === localId))?.id ?? null;
    const stable = this.stableId(localId);
    if (this.away.has(stable)) throw new Error('该会话正在移动');
    const shell = this.manager.aiShell(localId);
    const rec: Away = {
      where: { kind: 'moving', from: null },
      info: { ...info, id: stable },
      ref: this.manager.aiSessionRef(localId),
      ai: shell !== null,
      aiMode: shell?.mode ?? null,
      clearing: null,
    };
    // 标签还在主窗口时快照里只算一个（getSnapshot 去重）
    this.away.set(stable, rec);
    this.version++;
    let pack: SessionPack;
    try {
      pack = await this.manager.exportSession(localId);
    } catch (err) {
      if (this.away.get(stable) === rec) this.away.delete(stable);
      this.changed();
      throw err;
    }
    this.aliases.delete(localId);
    rec.info = { ...pack.info, id: stable };
    if (pack.kind === 'ssh') {
      rec.ref = pack.ref;
      rec.ai = rec.ai && pack.info.ai !== null;
      if (pack.ai) rec.aiMode = pack.ai.mode;
    }
    this.changed();
    let label: string;
    try {
      label = await deliver(pack);
    } catch (err) {
      if (this.away.get(stable) === rec) {
        try {
          await this.manager.importSession(pack, before, { onTab: (local) => this.landed(stable, local) });
        } catch {
          this.away.delete(stable);
          this.changed();
        }
      }
      throw err;
    }
    if (this.away.get(stable) !== rec) return label;
    this.labels.set(label, stable);
    rec.where = { kind: 'window', label, epoch: null };
    // 收回、接回做完之前都算在等：这期间小窗没了（平台收回时会关掉它）不删会话
    this.landing.add(label);
    /** 会话留在小窗（接上了，或平台说它已经接上） */
    let kept = false;
    try {
      const state = this.states.get(label);
      if (state) this.apply(stable, rec, label, state);
      else this.wake();
      const failure = await this.waitLanding(label, stable, rec);
      if (failure === null || this.away.get(stable) !== rec) {
        kept = true;
        return label;
      }
      // 没接上：请平台收回。它在后端的锁里定归属，小窗其实已经接上了（报得晚）就不收
      let reclaimed = true;
      try {
        if (this.windows) reclaimed = await this.windows.reclaim(label, pack.ref);
      } catch {
        reclaimed = true;
      }
      if (!reclaimed) {
        kept = true;
        return label;
      }
      if (this.away.get(stable) === rec) {
        try {
          await this.manager.importSession(pack, before, { onTab: (local) => this.landed(stable, local) });
        } catch {
          this.away.delete(stable);
          this.changed();
        }
      }
      throw new Error(failure);
    } finally {
      this.landing.delete(label);
      this.landings.delete(label);
      // 等的时候小窗没了、会话却留在它那里：按小窗没了处理
      if (kept && this.goneLabels.has(label)) this.onGone(label);
    }
  }

  /**
   * 等交给 label 的小窗报接上（SessionWindow 发的 landed / failed）：接上了为 null；报了没接上、没报就没了、
   * LAND_TIMEOUT_MS 到了还没报，返回原因
   */
  private async waitLanding(label: string, stable: string, rec: Away): Promise<string | null> {
    await this.waitFor(
      () => this.landings.has(label) || this.goneLabels.has(label) || this.away.get(stable) !== rec,
      LAND_TIMEOUT_MS,
    );
    const r = this.landings.get(label);
    if (r === true || this.away.get(stable) !== rec) return null;
    if (r !== undefined) return r;
    return this.goneLabels.has(label) ? LAND_GONE : LAND_TIMED_OUT;
  }

  /**
   * 小窗把会话放回来（WindowsPlatform.onReturn）：在主窗口 importSession，before 是主窗口的标签编号（null 放最后）。
   * 标签放进标签栏的同一刻把新编号记到原来的稳定编号名下。返回新标签的编号
   */
  takeBack(label: string, pack: SessionPack, before: string | null): Promise<string> {
    const stable = this.labels.get(label) ?? null;
    return this.manager.importSession(pack, before, {
      onTab: (local) => {
        if (stable !== null && this.away.has(stable)) this.landed(stable, local);
      },
    });
  }

  /** 会话落回主窗口（标签马上就放进标签栏，这里不通知，放进去时 manager 会通知） */
  private landed(stable: string, local: string): void {
    if (local !== stable) this.aliases.set(local, stable);
    const rec = this.away.get(stable);
    this.away.delete(stable);
    for (const [label, s] of this.labels) if (s === stable) this.labels.delete(label);
    this.version++;
    const clearing = rec?.clearing;
    if (clearing) {
      // 搬家途中要求过停止 AI 使用：落地后在主窗口做（等标签放进去）
      void Promise.resolve().then(() => {
        if (clearing.end) this.manager.endAiSession(local, clearing.reason);
        else this.manager.clearAi(local, clearing.reason);
      });
    }
  }

  // ---------- AI 的确认框 ----------

  /** 该把哪个窗口切到前面来问（控制器原来固定切主窗口） */
  focusFor(serverId: string): void {
    const p = this.aiPlace(serverId);
    if (p.kind === 'window') this.windows?.focus(p.label);
    else this.focusMain();
  }

  /**
   * AI 的确认框：这台服务器的 AI 会话在小窗里就在那个小窗弹，否则在主窗口弹（local）。
   * 弹着的时候会话搬了家：原处的框关掉，在新位置重新弹，对调用方仍是同一个等待；小窗没了改到主窗口弹。
   * signal 中止（控制器那头的请求已结束）时不管框在哪都关掉，之后交回的答案一律作废
   */
  async confirm(request: AiConfirmRequest, signal: AbortSignal, local: AiConfirmPrompt): Promise<boolean> {
    const serverId = request.server.id;
    // 第一次弹之前控制器已经按 focusFor 切过窗口；换地方重弹时自己切
    let refocus = false;
    for (;;) {
      if (signal.aborted) return false;
      const label = await this.confirmWindow(serverId, signal);
      if (signal.aborted) return false;
      if (label !== null) {
        if (refocus) this.windows?.focus(label);
        refocus = true;
        const r = await this.confirmIn(label, request, signal);
        if (r === 'again') continue;
        if (r !== 'fallback') return r;
        if (signal.aborted) return false;
      }
      if (refocus) this.focusMain();
      refocus = true;
      const r = await this.confirmHere(serverId, request, signal, local);
      if (r !== 'again') return r;
    }
  }

  /** 该在哪个小窗弹；在主窗口弹、或还没开 AI 会话为 null。搬家途中先等它落地（最多 RPC_TIMEOUT_MS） */
  private async confirmWindow(serverId: string, signal: AbortSignal): Promise<string | null> {
    if (this.aiPlace(serverId).kind === 'moving') await this.waitFor(() => this.aiPlace(serverId).kind !== 'moving', RPC_TIMEOUT_MS, signal);
    const p = this.aiPlace(serverId);
    return p.kind === 'window' ? p.label : null;
  }

  /** 在小窗弹。答案要带着这次的随机口令，从这个窗口来（每个小窗一个消息口）；对不上的不认，改到主窗口问 */
  private async confirmIn(label: string, request: AiConfirmRequest, signal: AbortSignal): Promise<boolean | 'again' | 'fallback'> {
    const nonce = newCallId();
    try {
      const r = await this.peerFor(label).call<unknown>('ai.confirm', { nonce, request }, 0, signal);
      if (signal.aborted) return false;
      if (!isObj(r) || r.nonce !== nonce || typeof r.allow !== 'boolean') return 'fallback';
      return r.allow;
    } catch (err) {
      if (signal.aborted) return false;
      // 会话搬走了、小窗没了：到新位置重弹
      if (err instanceof RpcError && (err.code === 'moved' || err.code === 'closed')) return 'again';
      return 'fallback';
    }
  }

  /** 在主窗口弹；弹着的时候会话落到了（另一个）小窗：关掉，返回 again */
  private async confirmHere(serverId: string, request: AiConfirmRequest, signal: AbortSignal, local: AiConfirmPrompt): Promise<boolean | 'again'> {
    const startKey = this.aiPlace(serverId).key;
    const ctl = new AbortController();
    const onAbort = () => ctl.abort();
    signal.addEventListener('abort', onAbort, { once: true });
    let watch: () => void = () => {};
    try {
      const moved = new Promise<'again'>((resolve) => {
        watch = () => {
          const p = this.aiPlace(serverId);
          if (p.kind === 'window' && p.key !== startKey) resolve('again');
        };
        this.changes.add(watch);
      });
      const closed = new Promise<false>((resolve) => ctl.signal.addEventListener('abort', () => resolve(false), { once: true }));
      const r = await Promise.race([local(request, ctl.signal).catch(() => false), moved, closed]);
      if (r === 'again') ctl.abort();
      return signal.aborted ? false : r;
    } finally {
      this.changes.delete(watch);
      signal.removeEventListener('abort', onAbort);
    }
  }

  /** 这台服务器的 AI 会话在哪 */
  private aiPlace(serverId: string): { kind: 'main' | 'none' | 'moving'; key: null } | { kind: 'window'; label: string; key: string } {
    const info = this.aiSessionFor(serverId);
    if (!info) return { kind: 'none', key: null };
    if (this.localOf(info.id) !== null) return { kind: 'main', key: null };
    const w = this.away.get(info.id)?.where;
    if (w?.kind === 'window' && w.epoch !== null) return { kind: 'window', label: w.label, key: `${w.label}#${w.epoch}` };
    return { kind: 'moving', key: null };
  }

  // ---------- AI 句柄 ----------

  private hasAi(id: string): boolean {
    const local = this.localOf(id);
    if (local !== null) return this.manager.aiShell(local) !== null;
    return this.away.get(id)?.ai ?? false;
  }

  /** 会话现在的位置。null：搬家途中；gone：哪儿都没有了；stopped：不是 AI 标签页了 */
  private current(id: string): Loc | 'gone' | 'stopped' | null {
    const local = this.localOf(id);
    if (local !== null) {
      const shell = this.manager.aiShell(local);
      return shell ? { key: shell, shell } : 'stopped';
    }
    const rec = this.away.get(id);
    if (!rec) return 'gone';
    if (!rec.ai || !rec.info.ai) return 'stopped';
    const w = rec.where;
    if (w.kind !== 'window' || w.epoch === null) return null;
    return { key: `${w.label}#${w.epoch}`, label: w.label, peer: this.peerFor(w.label), stable: id };
  }

  /** 等会话到一个就绪、且不是 prev 的位置，最多 RPC_TIMEOUT_MS */
  private locate(id: string, prev: unknown): Promise<Loc> {
    return new Promise<Loc>((resolve, reject) => {
      let timer: unknown = null;
      const check = (): boolean => {
        const c = this.current(id);
        if (c === null || (typeof c === 'object' && c.key === prev)) return false;
        this.changes.delete(check);
        this.clock.clearTimeout(timer);
        if (c === 'gone') reject(new AiError(AI_MESSAGES.tabClosed));
        else if (c === 'stopped') reject(new AiError(AI_MESSAGES.stopped));
        else resolve(c);
        return true;
      };
      if (check()) return;
      this.changes.add(check);
      timer = this.clock.setTimeout(() => {
        this.changes.delete(check);
        reject(new AiError(WINDOW_UNRESPONSIVE));
      }, RPC_TIMEOUT_MS);
    });
  }

  /**
   * 在会话现在的位置调用；以「已搬走」结束（本窗口的 AiMoved、小窗的 moved、小窗没了）就等新位置就绪，到那里重来。
   * retry 返回 false 时不重来（命令已经发出去了，不能发第二遍）。signal 中止（这次调用作废了）就不再重来，抛 AiCancelled
   */
  private async atLoc<T>(
    id: string,
    local: (shell: AiShell) => Promise<T>,
    remote: (loc: Extract<Loc, { label: string }>) => Promise<T>,
    retry: () => boolean = () => true,
    signal?: AbortSignal,
  ): Promise<T> {
    let prev: unknown = undefined;
    for (;;) {
      if (signal?.aborted) throw new AiCancelled();
      const loc = await this.locate(id, prev);
      if (signal?.aborted) throw new AiCancelled();
      try {
        return 'shell' in loc ? await local(loc.shell) : await remote(loc);
      } catch (err) {
        // 转给小窗的调用被我们自己取消了（RpcError cancelled）
        if (signal?.aborted) throw err instanceof AiCancelled ? err : new AiCancelled();
        const moved = err instanceof AiMoved || (err instanceof RpcError && (err.code === 'moved' || err.code === 'closed'));
        if (!moved) throw forwardError(err);
        if (!retry()) throw new AiError(WINDOW_UNRESPONSIVE);
        prev = loc.key;
      }
    }
  }

  /**
   * 小窗里的 AI 调用：结果带着执行后的模式，记下来（控制器读 mode）。
   * signal 中止时取消转过去的调用，小窗那头还没写进终端的不再写（core/session-agent.ts）
   */
  private async aiCall<T>(
    loc: Extract<Loc, { label: string }>,
    method: string,
    args: unknown,
    timeoutMs: number,
    signal?: AbortSignal,
  ): Promise<T> {
    const r = await loc.peer.call<AiCallResult<T>>(method, args, timeoutMs, signal);
    if (!isObj(r) || !('v' in r)) throw new AiError(WINDOW_UNRESPONSIVE);
    const rec = this.away.get(loc.stable);
    if (rec) rec.aiMode = r.mode;
    return r.v;
  }

  private makeHandle(id: string): AiShellApi {
    const left = (deadline: number) => Math.max(0, deadline - this.now());
    const modeOf = (): AiShellMode | null => {
      const local = this.localOf(id);
      if (local !== null) return this.manager.aiShell(local)?.mode ?? null;
      return this.away.get(id)?.aiMode ?? null;
    };
    return {
      get mode(): AiShellMode | null {
        return modeOf();
      },

      // 发命令（runStart）和等结果（runWait）分两步：等结果时搬了家，到新位置按同一个执行编号接着等，命令不重发。
      // 时限从命令发出那一刻算，搬家不重新计
      run: async (command: string, timeoutMs: number, onSent?: () => void, signal?: AbortSignal): Promise<RunOutcome> => {
        let sentAt: number | null = null;
        const sent = () => {
          if (sentAt !== null) return;
          sentAt = this.now();
          onSent?.();
        };
        const start = await this.atLoc<RunStart>(
          id,
          (shell) => shell.runStart(command, sent, signal),
          async (loc) => {
            const call = newCallId();
            this.sentHooks.set(call, sent);
            try {
              return await this.aiCall<RunStart>(loc, 'ai.runStart', { command, call }, START_TIMEOUT(), signal);
            } finally {
              this.sentHooks.delete(call);
            }
          },
          () => sentAt === null,
          signal,
        );
        if (start.kind === 'busy') return start;
        const deadline = (sentAt ?? this.now()) + timeoutMs;
        const result = await this.atLoc<RunResult>(
          id,
          (shell) => shell.runWait(start.run, left(deadline), signal),
          (loc) =>
            this.aiCall<RunResult>(loc, 'ai.runWait', { run: start.run, timeoutMs: left(deadline) }, left(deadline) + RPC_TIMEOUT_MS, signal),
          undefined,
          signal,
        );
        return start.earlier ? { ...result, earlier: start.earlier } : result;
      },

      read: (lines: number, waitMs: number): Promise<string[]> => {
        const deadline = this.now() + waitMs;
        return this.atLoc(
          id,
          (shell) => shell.read(lines, left(deadline)),
          (loc) => this.aiCall<string[]>(loc, 'ai.read', { lines, waitMs: left(deadline) }, left(deadline) + RPC_TIMEOUT_MS),
        );
      },

      readText: (opts: { since: boolean; waitMs: number; markSeen: boolean }): Promise<{ lines: string[]; scrolledOut: boolean }> => {
        const deadline = this.now() + opts.waitMs;
        return this.atLoc(
          id,
          (shell) => shell.readText({ ...opts, waitMs: left(deadline) }),
          (loc) => this.aiCall(loc, 'ai.readText', { since: opts.since, markSeen: opts.markSeen, waitMs: left(deadline) }, left(deadline) + RPC_TIMEOUT_MS),
        );
      },

      input: (bytes: string, signal?: AbortSignal): Promise<void> =>
        this.atLoc(
          id,
          (shell) => shell.input(bytes, signal),
          async (loc) => {
            await this.aiCall<null>(loc, 'ai.input', { bytes }, START_TIMEOUT(), signal);
          },
          undefined,
          signal,
        ),

      listCommands: (): Promise<CommandInfo[]> =>
        this.atLoc(
          id,
          (shell) => shell.listCommands(),
          (loc) => this.aiCall<CommandInfo[]>(loc, 'ai.listCommands', {}, RPC_TIMEOUT_MS),
        ),

      commandOutput: (cmd: number): Promise<CommandOutput | null> =>
        this.atLoc(
          id,
          (shell) => shell.commandOutput(cmd),
          (loc) => this.aiCall<CommandOutput | null>(loc, 'ai.commandOutput', { id: cmd }, RPC_TIMEOUT_MS),
        ),
    };
  }

  /** 停止 AI 使用 / 结束使用转给小窗：总表里马上去掉 AI 标志，小窗上报做完之前它报的「还是 AI 标签页」不认 */
  private startClearing(id: string, rec: Away, reason: string, end: boolean): void {
    rec.ai = false;
    rec.info = { ...rec.info, ai: null };
    rec.clearing = { reason, end, sentTo: null };
    this.sendClearing(rec);
    this.changed();
  }

  private sendClearing(rec: Away): void {
    const c = rec.clearing;
    const w = rec.where;
    if (!c || w.kind !== 'window' || w.epoch === null) return;
    const key = `${w.label}#${w.epoch}`;
    if (c.sentTo === key) return;
    c.sentTo = key;
    void this.peerFor(w.label)
      .call(c.end ? 'ai.end' : 'ai.clear', { reason: c.reason })
      .catch(() => {});
  }

  // ---------- 小窗的消息 ----------

  private onWindowMessage(label: string, message: unknown): void {
    if (isObj(message) && message.type === 'gone') {
      this.onGone(label);
      return;
    }
    if (this.goneLabels.has(label)) return;
    this.peerFor(label);
    for (const h of [...(this.ports.get(label) ?? [])]) h(message);
  }

  private peerFor(label: string): RpcPeer {
    let peer = this.peers.get(label);
    if (peer) return peer;
    const handlers = new Set<(m: unknown) => void>();
    this.ports.set(label, handlers);
    const port: RpcPort = {
      post: (m) => this.windows?.post(label, m),
      listen: (h) => {
        handlers.add(h);
        return () => void handlers.delete(h);
      },
    };
    peer = new RpcPeer(
      port,
      {
        'edit.open': async (args) => {
          const path = isObj(args) && typeof args.path === 'string' && args.path.length <= REMOTE_PATH_MAX ? args.path : null;
          if (path === null) throw new Error('参数不正确');
          const stable = this.labels.get(label);
          if (!stable) throw new Error('会话已移到其他窗口');
          const edit = this.remoteEdit();
          if (!edit) throw new Error('编辑器尚未就绪，请稍后重试');
          return edit.open(stable, path);
        },
        'edit.unsaved': () => {
          const stable = this.labels.get(label);
          return stable ? (this.remoteEdit()?.unsavedIn(stable) ?? []) : [];
        },
      },
      { clock: this.clock },
    );
    peer.on('state', (d) => this.onState(label, d));
    peer.on('leaving', () => this.onLeaving(label));
    // 移到新窗口后小窗报接上没有（core/session-window.ts 的 land）
    peer.on('landed', () => {
      this.landings.set(label, true);
      this.wake();
    });
    peer.on('failed', (d) => {
      const reason = isObj(d) && typeof d.reason === 'string' && d.reason !== '' ? d.reason.slice(0, REASON_MAX) : LAND_DECLINED;
      if (this.landings.get(label) !== true) this.landings.set(label, reason);
      this.wake();
    });
    peer.on('ai.sent', (d) => {
      const call = isObj(d) && typeof d.call === 'string' ? d.call : null;
      if (call === null) return;
      const hook = this.sentHooks.get(call);
      this.sentHooks.delete(call);
      hook?.();
    });
    peer.start();
    this.peers.set(label, peer);
    return peer;
  }

  private onState(label: string, data: unknown): void {
    const state = parseState(data);
    if (!state) return;
    this.states.set(label, state);
    const stable = this.labels.get(label);
    const rec = stable === undefined ? undefined : this.away.get(stable);
    if (!rec || stable === undefined) return;
    const w = rec.where;
    const mine = (w.kind === 'window' && w.label === label) || (w.kind === 'moving' && w.from === label);
    if (mine) this.apply(stable, rec, label, state);
  }

  private apply(stable: string, rec: Away, label: string, s: SessionState): void {
    rec.where = { kind: 'window', label, epoch: s.epoch };
    rec.info = { ...s.info, id: stable };
    rec.ref = s.ref;
    rec.ai = s.ai;
    rec.aiMode = s.aiMode;
    if (rec.clearing) {
      if (!s.ai) rec.clearing = null;
      else {
        rec.ai = false;
        rec.info = { ...rec.info, ai: null };
        this.sendClearing(rec);
      }
    }
    this.changed();
  }

  /** 小窗里的会话被搬走（放回主窗口途中，或放回失败、等它在小窗里原位接回） */
  private onLeaving(label: string): void {
    this.states.delete(label);
    const stable = this.labels.get(label);
    const rec = stable === undefined ? undefined : this.away.get(stable);
    if (rec?.where.kind === 'window' && rec.where.label === label) {
      rec.where = { kind: 'moving', from: label };
      this.version++;
      this.wake();
    }
  }

  /**
   * 小窗没了：里面的会话从总表里消失，等同标签被关（编辑器里它打开的文件同样改按服务器找连接）；转给它、还在等的调用都结束。
   * 还在等它报接上的（moveOut）不删会话：由 moveOut 收回、在原位接回
   */
  private onGone(label: string): void {
    this.goneLabels.add(label);
    this.states.delete(label);
    const peer = this.peers.get(label);
    this.peers.delete(label);
    this.ports.delete(label);
    if (this.landing.has(label)) {
      this.wake();
      peer?.close('会话所在的窗口已关闭');
      return;
    }
    this.landings.delete(label);
    const stable = this.labels.get(label);
    this.labels.delete(label);
    let removed: Away | null = null;
    if (stable !== undefined) {
      const rec = this.away.get(stable);
      const w = rec?.where;
      if (rec && w && ((w.kind === 'window' && w.label === label) || (w.kind === 'moving' && w.from === label))) {
        this.away.delete(stable);
        this.handles.delete(stable);
        removed = rec;
      }
    }
    if (removed) {
      this.changed();
      // 同主窗口关标签（App.tsx 的 closeTabs）：同一台服务器重新连上后这些文件照样能保存
      this.remoteEdit()?.releaseSession(removed.info, this);
    }
    peer?.close('会话所在的窗口已关闭');
  }

  // ---------- 内部 ----------

  private onMainChange(): void {
    for (const local of [...this.aliases.keys()]) if (!this.inMain(local)) this.aliases.delete(local);
    for (const id of [...this.handles.keys()]) if (this.localOf(id) === null && !this.away.has(id)) this.handles.delete(id);
    this.wake();
  }

  /** 总表自己的变化：通知订阅者（控制器）和内部等着的 */
  private changed(): void {
    this.version++;
    for (const l of [...this.listeners]) l();
    this.wake();
  }

  private wake(): void {
    for (const fn of [...this.changes]) fn();
  }

  /** 等 cond 成立，最多 ms 毫秒；signal 中止也不等了 */
  private waitFor(cond: () => boolean, ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve) => {
      let timer: unknown = null;
      const done = () => {
        this.changes.delete(check);
        this.clock.clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        resolve();
      };
      const check = () => {
        if (cond()) done();
      };
      if (cond() || signal?.aborted) return resolve();
      this.changes.add(check);
      signal?.addEventListener('abort', done, { once: true });
      timer = this.clock.setTimeout(done, ms);
    });
  }
}

/** 转发失败（不是搬家）：小窗没响应的统一成一句；交给 AI 的错误原样给 AI；其余照旧（控制器写成「执行失败：…」） */
function forwardError(err: unknown): unknown {
  if (!(err instanceof RpcError)) return err;
  if (err.code === 'ai') return new AiError(err.message);
  if (err.code === 'timeout' || err.code === 'cancelled') return new AiError(WINDOW_UNRESPONSIVE);
  return new Error(err.message);
}
