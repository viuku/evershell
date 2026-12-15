// 小窗里的会话代理（docs/specs/tab-windows.md）：替本窗口的会话答复主窗口的会话总表（core/session-registry.ts）转来的调用——
// AI 的执行和读取、AI 的确认框、重连、刷新文件区；会话的状态一变就上报。
//
// AI 的许可不在这里：白名单、确认、排队、操作记录都在主窗口的控制器（core/ai-channel.ts）里走。小窗只执行主窗口转来的调用、
// 把确认框显示出来并把答案交回去，不调任何 ai_* 平台命令。调用只经 SessionWindowHost 的消息口来，平台保证它只收主窗口发的。

import type { AiConfirmPrompt, AiConfirmRequest } from './ai-channel';
import { AI_MESSAGES } from './ai-channel';
import { AiError, AiMoved, type AiShell, type AiShellMode } from './ai-shell';
import type { OpenResult } from './remote-edit';
import type { SessionInfo, SessionManager } from './session-manager';
import { RPC_TIMEOUT_MS, RpcError, RpcPeer, type RpcClock, type RpcPort } from './window-rpc';

/** 会话已不在本窗口（被搬走、或正在搬）时的答复，和 AiMoved 的文字一样 */
export const MOVED_TEXT = '会话已移到其他窗口';

/** 上报给主窗口的会话状态。epoch：本窗口第几次接手这个会话（放回失败、在本窗口原位接回后加一） */
export interface SessionState {
  epoch: number;
  info: SessionInfo;
  /** 后端会话号（SshSession.ref）；没连着为 null */
  ref: string | null;
  /** 是 AI 标签页（有状态机） */
  ai: boolean;
  aiMode: AiShellMode | null;
}

/** AI 调用的结果：值，加上执行后的模式（控制器在 list_commands 之后读 mode） */
export interface AiCallResult<T> {
  v: T;
  mode: AiShellMode | null;
}

type Obj = Record<string, unknown>;
const isObj = (x: unknown): x is Obj => typeof x === 'object' && x !== null && !Array.isArray(x);
const isStr = (x: unknown): x is string => typeof x === 'string';
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isBool = (x: unknown): x is boolean => typeof x === 'boolean';
const CANCELLED = '操作已取消';
/** 和 ai-channel.ts 的上限一致：命令 16000 字，输入 4000 字；按 UTF-16 算宽一些 */
const COMMAND_CHARS = 64_000;
const PATH_CHARS = 8192;
const REASON_CHARS = 500;

function bad(): never {
  throw new RpcError('参数不正确');
}

/** 主窗口转来的确认框请求：只取要显示的几项 */
function confirmRequest(x: unknown): AiConfirmRequest | null {
  if (!isObj(x) || !isStr(x.client) || !isObj(x.server)) return null;
  const s = x.server;
  if (!isStr(s.id) || !isStr(s.name) || !isStr(s.host) || !isNum(s.port) || !isStr(s.user)) return null;
  return { client: x.client, server: { id: s.id, name: s.name, host: s.host, port: s.port, user: s.user } };
}

/** AI 状态机的错误换成带种类的：搬走了的是 moved（主窗口到新位置重来），其余交给 AI 的是 ai */
function aiError(err: unknown): unknown {
  if (err instanceof RpcError) return err;
  if (err instanceof AiMoved) return new RpcError(err.message, 'moved');
  if (err instanceof AiError) return new RpcError(err.message, 'ai');
  return err;
}

interface OpenConfirm {
  abort: AbortController;
  moved: boolean;
}

export class SessionAgent {
  private readonly peer: RpcPeer;
  /** 正在替它答复的会话（本窗口的标签编号）；会话被搬走后为 null */
  private sid: string | null = null;
  private epoch = 0;
  /** 上次上报的状态（JSON），没变就不报 */
  private reported = '';
  private readonly confirms = new Set<OpenConfirm>();

  constructor(
    private readonly manager: SessionManager,
    port: RpcPort,
    /** 在本窗口弹 AI 的确认框（界面给的 dialogs.aiConfirm）；signal 中止时关掉弹框 */
    private readonly confirm: AiConfirmPrompt,
    opts: { clock?: RpcClock } = {},
  ) {
    this.peer = new RpcPeer(port, this.handlers(), opts);
  }

  /**
   * 开始替这个会话答复主窗口，返回停止函数（窗口关掉时调）。会话被搬走时弹着的确认框关掉、正在处理的调用以「已搬走」结束；
   * 之后本窗口里又出现会话标签（放回失败、原位接回），自动接着替它答复
   */
  start(sessionId: string): () => void {
    this.peer.start();
    const off = this.manager.subscribe(() => this.sync());
    this.bind(sessionId);
    return () => {
      off();
      for (const c of this.confirms) c.abort.abort();
      this.confirms.clear();
      this.peer.close('会话窗口已关闭');
    };
  }

  /** 小窗的文件区要编辑文件：请主窗口的编辑器打开（文件读写都在主窗口） */
  openInEditor(path: string): Promise<OpenResult> {
    return this.peer.call<OpenResult>('edit.open', { path }, 0);
  }

  /** 编辑器里这个会话没保存的文件名（关小窗前问）；问不到时当作没有 */
  async unsaved(): Promise<string[]> {
    try {
      const names = await this.peer.call<unknown>('edit.unsaved', undefined, RPC_TIMEOUT_MS);
      return Array.isArray(names) ? names.filter(isStr) : [];
    } catch {
      return [];
    }
  }

  // ---------- 跟着本窗口的会话走 ----------

  private present(id: string): boolean {
    return this.manager.getSnapshot().tabs.some((t) => !t.info && t.session?.id === id);
  }

  private sync(): void {
    if (this.sid !== null && this.present(this.sid)) {
      this.report();
      return;
    }
    if (this.sid !== null) this.leave();
    const next = this.manager.getSnapshot().tabs.find((t) => !t.info && t.session)?.session?.id;
    if (next) this.bind(next);
  }

  private bind(id: string): void {
    this.sid = id;
    this.epoch++;
    this.reported = '';
    this.report();
  }

  /** 会话不在本窗口了：弹着的确认框关掉（以「已搬走」结束，不算拒绝），告诉主窗口 */
  private leave(): void {
    this.sid = null;
    this.reported = '';
    for (const c of this.confirms) {
      c.moved = true;
      c.abort.abort();
    }
    this.peer.notify('leaving', { epoch: this.epoch });
  }

  /** 状态变了就报。在 manager 的通知里同步发出，所以总排在随后的调用结果前面 */
  private report(): void {
    const sid = this.sid;
    if (sid === null) return;
    const info = this.manager.getSnapshot().tabs.find((t) => !t.info && t.session?.id === sid)?.session;
    if (!info) return;
    const shell = this.manager.aiShell(sid);
    const state: SessionState = { epoch: this.epoch, info, ref: this.manager.aiSessionRef(sid), ai: shell !== null, aiMode: shell?.mode ?? null };
    const json = JSON.stringify(state);
    if (json === this.reported) return;
    this.reported = json;
    this.peer.notify('state', state);
  }

  // ---------- 主窗口转来的调用 ----------

  /** 现在替它答复的会话；不在本窗口时以「已搬走」结束 */
  private session(): string {
    const sid = this.sid;
    if (sid === null || !this.present(sid)) throw new RpcError(MOVED_TEXT, 'moved');
    return sid;
  }

  private shell(): AiShell {
    const shell = this.manager.aiShell(this.session());
    if (!shell) throw new RpcError(AI_MESSAGES.stopped, 'ai');
    return shell;
  }

  private handlers(): Record<string, (args: unknown, signal: AbortSignal) => unknown> {
    /** AI 调用：参数先查，结果带上执行后的模式，错误带上种类 */
    const ai =
      <A>(check: (x: Obj) => boolean, run: (shell: AiShell, args: A, signal: AbortSignal) => Promise<unknown>) =>
      async (raw: unknown, signal: AbortSignal): Promise<AiCallResult<unknown>> => {
        if (!isObj(raw) || !check(raw)) bad();
        try {
          const shell = this.shell();
          const v = await run(shell, raw as A, signal);
          return { v, mode: shell.mode };
        } catch (err) {
          throw aiError(err);
        }
      };
    /** 发命令、送输入之前：主窗口那头已经不等了（超时、取消），就不发 */
    const live = async (shell: AiShell, signal: AbortSignal) => {
      await shell.whenReady();
      if (signal.aborted) throw new RpcError(CANCELLED, 'cancelled');
    };

    return {
      'ai.runStart': ai<{ command: string; call: string }>(
        (a) => isStr(a.command) && a.command.length <= COMMAND_CHARS && isStr(a.call) && a.call.length <= 64,
        async (shell, { command, call }, signal) => {
          await live(shell, signal);
          // 真正写进终端的那一刻告诉主窗口：控制器在这时记操作记录。主窗口取消了（调用作废）就不写
          return shell.runStart(command, () => this.peer.notify('ai.sent', { call }), signal);
        },
      ),
      'ai.runWait': ai<{ run: number; timeoutMs: number }>(
        (a) => isNum(a.run) && isNum(a.timeoutMs),
        (shell, { run, timeoutMs }) => shell.runWait(run, timeoutMs),
      ),
      'ai.read': ai<{ lines: number; waitMs: number }>(
        (a) => isNum(a.lines) && isNum(a.waitMs),
        (shell, { lines, waitMs }) => shell.read(lines, waitMs),
      ),
      'ai.readText': ai<{ since: boolean; waitMs: number; markSeen: boolean }>(
        (a) => isBool(a.since) && isNum(a.waitMs) && isBool(a.markSeen),
        (shell, { since, waitMs, markSeen }) => shell.readText({ since, waitMs, markSeen }),
      ),
      'ai.input': ai<{ bytes: string }>(
        (a) => isStr(a.bytes) && a.bytes.length <= COMMAND_CHARS,
        async (shell, { bytes }, signal) => {
          await live(shell, signal);
          await shell.input(bytes, signal);
          return null;
        },
      ),
      'ai.listCommands': ai<Obj>(
        () => true,
        (shell) => shell.listCommands(),
      ),
      'ai.commandOutput': ai<{ id: number }>(
        (a) => isNum(a.id),
        (shell, { id }) => shell.commandOutput(id),
      ),
      'ai.clear': (raw) => {
        if (!isObj(raw) || !isStr(raw.reason) || raw.reason.length > REASON_CHARS) bad();
        this.manager.clearAi(this.session(), raw.reason);
        return null;
      },
      'ai.end': (raw) => {
        if (!isObj(raw) || !isStr(raw.reason) || raw.reason.length > REASON_CHARS) bad();
        this.manager.endAiSession(this.session(), raw.reason);
        return null;
      },
      'ai.confirm': (raw, signal) => this.ask(raw, signal),
      reconnect: async () => {
        await this.manager.requestReconnect(this.session());
        return null;
      },
      'files.refresh': (raw) => {
        if (!isObj(raw) || !isStr(raw.dir) || raw.dir.length > PATH_CHARS) bad();
        this.manager.getFiles(this.session())?.refreshIfShowing(raw.dir);
        return null;
      },
    };
  }

  /**
   * 在本窗口弹确认框，答案连同主窗口给的随机口令一起交回（主窗口核对口令和来源窗口）。
   * 主窗口取消（总开关关掉、请求已结束）时关掉弹框；会话被搬走时关掉弹框并以「已搬走」结束，由主窗口在新位置重弹
   */
  private async ask(raw: unknown, signal: AbortSignal): Promise<{ nonce: string; allow: boolean }> {
    const request = isObj(raw) ? confirmRequest(raw.request) : null;
    const nonce = isObj(raw) && isStr(raw.nonce) && raw.nonce.length <= 64 ? raw.nonce : null;
    if (!request || nonce === null) bad();
    this.session();
    const open: OpenConfirm = { abort: new AbortController(), moved: false };
    const onCancel = () => open.abort.abort();
    signal.addEventListener('abort', onCancel, { once: true });
    this.confirms.add(open);
    try {
      const closed = new Promise<false>((resolve) => open.abort.signal.addEventListener('abort', () => resolve(false), { once: true }));
      const allow = await Promise.race([this.confirm(request, open.abort.signal).catch(() => false), closed]);
      if (open.moved) throw new RpcError(MOVED_TEXT, 'moved');
      if (open.abort.signal.aborted) throw new RpcError(CANCELLED, 'cancelled');
      return { nonce, allow: allow === true };
    } finally {
      signal.removeEventListener('abort', onCancel);
      this.confirms.delete(open);
    }
  }
}
