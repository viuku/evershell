// 小窗（只放一个会话的独立窗口，docs/specs/tab-windows.md）这一头的逻辑：取包接上会话、替会话答复主窗口、放回主窗口、
// 关窗口前的确认、窗口标题。界面在 components/session-window/SessionWindowApp.tsx，只管显示。
//
// 小窗只做会话自己的事：不跑云同步、不建 AI 控制器、不跑迁移和回收站清理。AI 的确认框、编辑器的请求经 SessionAgent 和主窗口往来。

import type { SessionWindowHost } from '../types';
import { AI_MESSAGES, type AiConfirmPrompt } from './ai-channel';
import type { OpenResult } from './remote-edit';
import { SessionAgent } from './session-agent';
import type { OpenSessionOptions, SessionInfo, SessionManager, TabInfo } from './session-manager';
import { closeWindowConfirm, decodePack, encodePack, MOVE_BLOCK_TEXT, type SessionPack } from './session-move';
import { Store } from './store';
import { RpcPeer, type RpcClock } from './window-rpc';

/** 没拿到会话（包坏了、等太久）时窗口里显示的话 */
export const NO_SESSION_TEXT = '该窗口中没有会话';
/** 窗口亮出来（拖出的小窗是松手）以后等包最多多久，过了显示 NO_SESSION_TEXT（包之后再到照样接上） */
export const PACK_WAIT_MS = 10_000;
const PUT_BACK = '放回主窗口';
/** 主窗口收到了包却没接上（包对不上、建标签失败） */
const MAIN_DECLINED = '主窗口无法接收该会话';
/** 包的版本、结构不对（报给主窗口，它收回后弹「移到新窗口失败：…」） */
const PACK_CORRUPT = '会话数据已损坏';

/**
 * waiting 等包；ready 会话在本窗口；moving 正在放回主窗口；closing 已确定关闭、等窗口关掉；
 * empty 没拿到会话（显示 NO_SESSION_TEXT，包之后到了照样接上）
 */
export type SessionWindowPhase = 'waiting' | 'ready' | 'moving' | 'closing' | 'empty';

export interface SessionWindowState {
  phase: SessionWindowPhase;
  /** 第一次接上的会话在本窗口的编号，代理从它开始答复（之后放回失败、原位接回换了编号，代理自己跟上）；还没接上为 null */
  first: string | null;
}

/** 弹框的标题和正文 */
export interface Notice {
  title: string;
  message: string;
}

/** 小窗标题：「连接名（地址）」，全角括号 */
export function sessionWindowTitle(s: Pick<SessionInfo, 'name' | 'host'>): string {
  return `${s.name}（${s.host}）`;
}

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

const alwaysVisible = (fn: () => void): (() => void) => {
  fn();
  return () => {};
};

const realClock: RpcClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface SessionWindowDeps {
  clock?: RpcClock;
  /**
   * 可以开始计等包的时间时调 fn，返回取消函数。预先建好藏着的备用小窗要等亮出来，拖出中的小窗要等松手（见 whenShown）；
   * 不给时当作一直亮着（马上开始计）
   */
  whenVisible?: (fn: () => void) => () => void;
}

/** 窗口亮没亮、有没有焦点（SessionWindowApp 用 document 实现，单测用假的） */
export interface WindowPresence {
  visible(): boolean;
  focused(): boolean;
  /** 两样里有一样变了就调 handler。返回取消函数 */
  watch(handler: () => void): () => void;
}

/**
 * 窗口亮着、并且得到焦点时调 fn 一次，返回取消函数（当 SessionWindowDeps.whenVisible 用）。
 * 拖出中的小窗跟着指针走（docs/specs/tab-windows.md「拖动」）：亮着但没有焦点，包要等松手才交，这时不能开始计时，
 * 不然按住超过 PACK_WAIT_MS 就显示「该窗口中没有会话」。松手后平台先交包、再让它得到焦点；移到新窗口时亮出来就有焦点
 */
export function whenShown(page: WindowPresence, fn: () => void): () => void {
  let done = false;
  let off: (() => void) | null = null;
  const check = () => {
    if (done || !page.visible() || !page.focused()) return;
    done = true;
    off?.();
    off = null;
    fn();
  };
  check();
  if (done) return () => {};
  off = page.watch(check);
  return () => {
    done = true;
    off?.();
    off = null;
  };
}

export class SessionWindow {
  private readonly store = new Store<SessionWindowState>({ phase: 'waiting', first: null });
  private readonly clock: RpcClock;
  private started = false;
  private preview = false;
  /** 正在取包、接上（同一时刻只做一次） */
  private receiving = false;
  /** 正在取包时又来了提醒：这次没取到就再取一次 */
  private again = false;
  private agent: SessionAgent | null = null;
  /** 正在问要不要关（连按关闭时不再问一遍） */
  private asking = false;
  private title = '';

  constructor(
    private readonly manager: SessionManager,
    private readonly host: SessionWindowHost,
    private readonly deps: SessionWindowDeps = {},
  ) {
    this.clock = deps.clock ?? realClock;
  }

  readonly subscribe = this.store.subscribe;
  readonly getSnapshot = this.store.get;

  /** 本窗口的会话标签（不是信息页、新标签页）；没有为 null */
  tab(): TabInfo | null {
    return this.manager.getSnapshot().tabs.find((t) => !t.info && t.session) ?? null;
  }

  /**
   * 开始：取包、接上会话。重复调用不再做（React 严格模式下效果会跑两遍，包只能取一次）。
   * 包没到就等平台通知；从可以开始计时（deps.whenVisible）起 PACK_WAIT_MS 还没等到就显示没有会话，之后包到了照样接上。
   * preview：网页预览用，不取包，直接开这个会话
   */
  start(preview?: OpenSessionOptions): void {
    if (this.started) return;
    this.started = true;
    if (preview) {
      this.preview = true;
      const id = this.manager.openSession(preview);
      this.store.set({ phase: 'ready', first: id });
      return;
    }
    const offPack = this.host.onPack(() => void this.receive());
    let timer: unknown = null;
    const whenVisible = this.deps.whenVisible ?? alwaysVisible;
    const cancelVisible = whenVisible(() => {
      timer ??= this.clock.setTimeout(() => {
        if (this.store.get().phase !== 'waiting') return;
        this.setPhase('empty');
        // 提醒可能没收到（监听还没登记好时就发了）：再取一次，取到照样接上
        void this.receive();
      }, PACK_WAIT_MS);
    });
    // 接上以后不再等包
    const stopWaiting = this.store.subscribe(() => {
      const { phase } = this.store.get();
      if (phase === 'waiting' || phase === 'empty') return;
      stopWaiting();
      offPack();
      cancelVisible();
      if (timer !== null) this.clock.clearTimeout(timer);
    });
    void this.receive();
  }

  /**
   * 替会话答复主窗口（AI 的调用和确认框、编辑器、重连、刷新文件区），窗口标题跟着连接名和地址走。返回停止函数。
   * 会话接上以后调；confirm 在本窗口弹 AI 的确认框
   */
  serve(confirm: AiConfirmPrompt): () => void {
    const offTitle = this.manager.subscribe(() => this.syncTitle());
    this.syncTitle();
    const first = this.store.get().first;
    if (this.preview || first === null) return offTitle;
    const agent = new SessionAgent(this.manager, this.host, confirm, { clock: this.clock });
    this.agent = agent;
    const stop = agent.start(this.tab()?.session?.id ?? first);
    return () => {
      offTitle();
      stop();
      if (this.agent === agent) this.agent = null;
    };
  }

  /** 文件区要编辑文件：请主窗口的编辑器打开 */
  openInEditor(path: string): Promise<OpenResult> {
    if (!this.agent) return Promise.reject(new Error('会话窗口尚未就绪，请稍后重试'));
    return this.agent.openInEditor(path);
  }

  /** 停止 AI 使用：去掉 AI 标志，标签、连接都留着。主窗口的 AI 控制器看到它不再是 AI 标签页，作废这台服务器的确认、记「停止使用」 */
  stopAi(sessionId: string): void {
    this.manager.clearAi(sessionId, AI_MESSAGES.stopped);
  }

  /**
   * 放回主窗口：不能移就返回原因；打包后交给主窗口，主窗口接上了就关掉本窗口（返回 null），
   * 没接上用同一个包在原位接回、返回失败的原因。slot 是插入位置（DropZone.slots 的下标），null 放最后
   */
  async putBack(slot: number | null): Promise<Notice | null> {
    const tab = this.tab();
    if (this.store.get().phase !== 'ready' || !tab?.session) return null;
    const block = this.manager.moveBlock(tab.session.id);
    if (block) return { title: PUT_BACK, message: MOVE_BLOCK_TEXT[block] };
    this.setPhase('moving');
    let pack: SessionPack;
    try {
      pack = await this.manager.exportSession(tab.session.id);
    } catch (err) {
      // 打包失败时会话原样留在本窗口
      this.setPhase('ready');
      return { title: PUT_BACK, message: `放回主窗口失败：${errorText(err)}` };
    }
    let reason = MAIN_DECLINED;
    try {
      if (await this.host.putBack(encodePack(pack), slot, pack.ref)) {
        this.host.close();
        return null;
      }
    } catch (err) {
      reason = errorText(err);
    }
    try {
      await this.adopt(pack);
    } catch (err) {
      this.setPhase('empty');
      return { title: PUT_BACK, message: `放回主窗口失败：${errorText(err)}` };
    }
    return { title: PUT_BACK, message: `放回主窗口失败：${reason}` };
  }

  /**
   * 关窗口前问一句（红点、菜单、快捷键）：连着时说清连接将断开，编辑器里有该会话没保存的文件时一并提醒。
   * 确定后关掉会话，返回 true 放行关闭。正在放回主窗口时不关；没有会话时不问
   */
  async confirmClose(ask: (notice: Notice) => Promise<boolean>): Promise<boolean> {
    const { phase } = this.store.get();
    if (phase === 'moving' || this.asking) return false;
    if (phase === 'closing') return true;
    const s = this.tab()?.session;
    if (!s) return true;
    this.asking = true;
    try {
      const unsaved = this.agent ? await this.agent.unsaved() : [];
      if (!(await ask(closeWindowConfirm(s.name, s.status === 'connected', unsaved)))) return false;
      if (this.store.get().phase === 'moving') return false;
      this.setPhase('closing');
      const now = this.tab();
      if (now) this.manager.closeTab(now.id);
      return true;
    } finally {
      this.asking = false;
    }
  }

  // ---------- 内部 ----------

  /**
   * 取包并接上。包还没到（take 为 null）就接着等。正在取的时候来了提醒，这次没取到就再取一次：
   * Rust 可能先处理了这次取包（那时还没有）、后存的包，提醒在这次取包返回之前就到了
   */
  private async receive(): Promise<void> {
    if (this.receiving) {
      this.again = true;
      return;
    }
    this.receiving = true;
    try {
      for (;;) {
        const { phase } = this.store.get();
        if (phase !== 'waiting' && phase !== 'empty') return;
        this.again = false;
        let json: string | null;
        try {
          json = await this.host.take();
        } catch {
          json = null;
        }
        if (json !== null) return await this.land(json);
        if (!this.again) return;
      }
    } finally {
      this.receiving = false;
    }
  }

  /**
   * 用取到的包接上，结果告诉主窗口（它在等，docs/specs/tab-windows.md）：接上了发 landed；包坏了、建标签失败、
   * 连接接不上发 failed 带原因，主窗口收回、用自己留着的包在原位接回（本窗口随后被关掉）。包坏了显示没有会话
   */
  private async land(json: string): Promise<void> {
    const pack = decodePack(json);
    if (!pack) {
      this.setPhase('empty');
      this.report('failed', { reason: PACK_CORRUPT });
      return;
    }
    try {
      await this.adopt(pack);
    } catch (err) {
      this.setPhase('empty');
      this.report('failed', { reason: errorText(err) });
      return;
    }
    // SSH 连接接不上时标签照样建好，状态是出错（SessionManager.importSession）。远程桌面等画面挂上才接
    // （RdpController.start），建好标签就算接上；之后接不上在本窗口显示断开、可以手动重连
    const s = this.tab()?.session;
    if (pack.kind === 'ssh' && pack.ref !== null && s?.status === 'error') this.report('failed', { reason: s.error ?? '连接已断开' });
    else this.report('landed');
  }

  /** 给主窗口的单向通知（线上格式同 window-rpc.ts 的 event；代理还没起来，单独发） */
  private report(event: 'landed' | 'failed', data?: { reason: string }): void {
    new RpcPeer(this.host, {}, { clock: this.clock }).notify(event, data);
  }

  /** 用包建标签、接上连接。标签一建好就算接上（界面马上显示，连接随后接上） */
  private async adopt(pack: SessionPack): Promise<void> {
    await this.manager.importSession(pack, null, {
      onTab: (id) => this.store.set((s) => ({ phase: 'ready', first: s.first ?? id })),
    });
    // 放回失败、原位接回时：搬出那一下补进来的「新标签页」不要
    for (const t of this.manager.getSnapshot().tabs) if (!t.session) this.manager.closeTab(t.id);
  }

  private setPhase(phase: SessionWindowPhase): void {
    this.store.set((s) => (s.phase === phase ? s : { ...s, phase }));
  }

  private syncTitle(): void {
    const s = this.tab()?.session;
    if (!s) return;
    const title = sessionWindowTitle(s);
    if (title === this.title) return;
    this.title = title;
    this.host.setTitle(title);
  }
}
