import type { AiWindowHost, WindowLink } from '../types';
import type { AiChannel, AiChannelState } from './ai-channel';
import { Store } from './store';

// 「AI 接入」的界面和控制器之间（docs/specs/ai-channel.md「界面」）。
// 控制器 AiChannel 只在主窗口：总开关要让平台开 / 关监听（可能失败），取消勾选要停掉主窗口里的 AI 标签页。
// 界面（components/ai/AiAccessContent.tsx）只认 AiAccessActions：主窗口里的弹窗直接接控制器（AiChannelAccess），
// 桌面端的独立窗口发消息给主窗口（AiWindowClient → AiWindowLink → AiChannelAccess）。
// 设置、操作记录、连接清单各窗口自己读（core/storage.ts 负责同步）；「清空操作记录」没有副作用，窗口里直接清。

/** 「接入提示词」里的程序位置：正在读、读到了、读不到（reason 直接给用户看） */
export type AiHelperPath = { state: 'loading' } | { state: 'ok'; path: string } | { state: 'error'; reason: string };

/** 界面要用的那部分控制器状态 */
export interface AiAccessState {
  /** 正在开 / 关总开关 */
  switching: boolean;
  /** 最近一次开启失败的原因 */
  enableError: string | null;
  helper: AiHelperPath;
}

/** 界面能做的写操作，结果体现在设置存储和 state 里 */
export interface AiAccessActions {
  /** null：还不知道（独立窗口还没收到主窗口的第一条 state），开关不可用 */
  readonly state: Store<AiAccessState | null>;
  setEnabled(on: boolean): void;
  setServerAllowed(serverId: string, allowed: boolean): void;
  setFolderAllowed(folderId: string, allowed: boolean): void;
}

/** 「AI 接入」窗口发给主窗口；gone 是窗口没了（Rust 发） */
export type FromAiWindow =
  | { type: 'ready' }
  | { type: 'set-enabled'; on: boolean }
  | { type: 'set-server'; id: string; allowed: boolean }
  | { type: 'set-folder'; id: string; allowed: boolean }
  | { type: 'gone' };

/** 主窗口发给「AI 接入」窗口 */
export type ToAiWindow = { type: 'state'; state: AiAccessState };

/** 服务器、文件夹 id 的长度上限，正常的 id 远短于此 */
const ID_MAX = 200;
/** 别的窗口发来的文字限长，防止异常消息撑爆界面 */
const TEXT_MAX = 4000;

const isObj = (raw: unknown): raw is Record<string, unknown> => !!raw && typeof raw === 'object' && !Array.isArray(raw);
const isId = (v: unknown): v is string => typeof v === 'string' && v.length > 0 && v.length <= ID_MAX;
const isText = (v: unknown): v is string => typeof v === 'string' && v.length <= TEXT_MAX;

/** 主窗口这头收到的消息：别的窗口发来的也当不可信输入，逐项查类型，不认识的、格式不对的返回 null */
export function asFromAiWindow(raw: unknown): FromAiWindow | null {
  if (!isObj(raw)) return null;
  switch (raw.type) {
    case 'ready':
    case 'gone':
      return { type: raw.type };
    case 'set-enabled':
      return typeof raw.on === 'boolean' ? { type: 'set-enabled', on: raw.on } : null;
    case 'set-server':
    case 'set-folder':
      return isId(raw.id) && typeof raw.allowed === 'boolean' ? { type: raw.type, id: raw.id, allowed: raw.allowed } : null;
    default:
      return null;
  }
}

function asHelper(raw: unknown): AiHelperPath | null {
  if (!isObj(raw)) return null;
  if (raw.state === 'loading') return { state: 'loading' };
  if (raw.state === 'ok' && isText(raw.path)) return { state: 'ok', path: raw.path };
  if (raw.state === 'error' && isText(raw.reason)) return { state: 'error', reason: raw.reason };
  return null;
}

/** 「AI 接入」窗口这头收到的消息 */
export function asToAiWindow(raw: unknown): ToAiWindow | null {
  if (!isObj(raw) || raw.type !== 'state' || !isObj(raw.state)) return null;
  const { switching, enableError, helper } = raw.state;
  const h = asHelper(helper);
  if (typeof switching !== 'boolean' || !(enableError === null || isText(enableError)) || !h) return null;
  return { type: 'state', state: { switching, enableError, helper: h } };
}

const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** AiChannelAccess 要用的控制器能力，AiChannel 都有；测试里用替身 */
export type AiAccessController = Pick<AiChannel, 'helperPath' | 'setEnabled' | 'setServerAllowed' | 'setFolderAllowed'> & {
  readonly state: Pick<Store<Pick<AiChannelState, 'switching' | 'enableError'>>, 'get' | 'subscribe'>;
};

/** 主窗口这头：把控制器包成界面用的样子，顺带读一次程序位置 */
export class AiChannelAccess implements AiAccessActions {
  readonly state: Store<AiAccessState | null>;
  private helper: AiHelperPath = { state: 'loading' };
  private loadingHelper = false;

  constructor(private readonly ai: AiAccessController) {
    this.state = new Store<AiAccessState | null>(this.compute());
  }

  /** 跟着控制器的状态走，返回停止函数（放在 useEffect 里） */
  start(): () => void {
    this.refresh();
    return this.ai.state.subscribe(() => this.refresh());
  }

  /** 界面要显示提示词时调：还没读到就读一次，上次读失败就再读 */
  ensureHelper(): void {
    if (this.helper.state === 'ok' || this.loadingHelper) return;
    this.loadingHelper = true;
    if (this.helper.state === 'error') this.setHelper({ state: 'loading' });
    this.ai.helperPath().then(
      (path) => this.setHelper({ state: 'ok', path }),
      (e: unknown) => this.setHelper({ state: 'error', reason: errorText(e) }),
    );
  }

  setEnabled(on: boolean): void {
    void this.ai.setEnabled(on);
  }

  setServerAllowed(serverId: string, allowed: boolean): void {
    this.ai.setServerAllowed(serverId, allowed);
  }

  setFolderAllowed(folderId: string, allowed: boolean): void {
    this.ai.setFolderAllowed(folderId, allowed);
  }

  private setHelper(helper: AiHelperPath): void {
    if (helper.state !== 'loading') this.loadingHelper = false;
    this.helper = helper;
    this.refresh();
  }

  private compute(): AiAccessState {
    const { switching, enableError } = this.ai.state.get();
    return { switching, enableError, helper: this.helper };
  }

  /** 只在界面要用的几项变了时更新（控制器里确认框排队这类变化不用转给界面） */
  private refresh(): void {
    const next = this.compute();
    const prev = this.state.get();
    if (prev && prev.switching === next.switching && prev.enableError === next.enableError && prev.helper === next.helper) return;
    this.state.set(next);
  }
}

/**
 * 主窗口这头的消息往来：窗口说 ready 就回一条 state，之后状态一变就发；窗口发来的写操作交给控制器做。
 * 窗口没开时发 state 也无害（平台找不到窗口就丢掉）
 */
export class AiWindowLink {
  constructor(
    private readonly link: WindowLink,
    private readonly access: AiChannelAccess,
  ) {}

  /** 开始收消息，返回停止函数。放在 useEffect 里 */
  start(): () => void {
    const offMsg = this.link.listen((raw) => {
      const msg = asFromAiWindow(raw);
      if (msg) this.handle(msg);
    });
    const offState = this.access.state.subscribe(() => this.sendState());
    return () => {
      offMsg();
      offState();
    };
  }

  /** 打开（或切到）「AI 接入」窗口；background 见 WindowLink.open */
  open(background?: string): Promise<void> {
    return this.link.open(background);
  }

  private sendState(): void {
    const state = this.access.state.get();
    if (state) this.link.post({ type: 'state', state } satisfies ToAiWindow);
  }

  private handle(msg: FromAiWindow): void {
    switch (msg.type) {
      case 'ready':
        this.access.ensureHelper();
        this.sendState();
        return;
      case 'gone':
        return;
      case 'set-enabled':
        this.access.setEnabled(msg.on);
        return;
      case 'set-server':
        this.access.setServerAllowed(msg.id, msg.allowed);
        return;
      case 'set-folder':
        this.access.setFolderAllowed(msg.id, msg.allowed);
        return;
    }
  }
}

/** 「AI 接入」窗口这头：写操作发给主窗口，状态等主窗口发来 */
export class AiWindowClient implements AiAccessActions {
  readonly state = new Store<AiAccessState | null>(null);

  constructor(private readonly host: AiWindowHost) {}

  /** 开始收消息并告诉主窗口加载好了，返回停止函数 */
  start(): () => void {
    const off = this.host.listen((raw) => {
      const msg = asToAiWindow(raw);
      if (msg) this.state.set(msg.state);
    });
    this.host.post({ type: 'ready' } satisfies FromAiWindow);
    return off;
  }

  setEnabled(on: boolean): void {
    this.host.post({ type: 'set-enabled', on } satisfies FromAiWindow);
  }

  setServerAllowed(serverId: string, allowed: boolean): void {
    this.host.post({ type: 'set-server', id: serverId, allowed } satisfies FromAiWindow);
  }

  setFolderAllowed(folderId: string, allowed: boolean): void {
    this.host.post({ type: 'set-folder', id: folderId, allowed } satisfies FromAiWindow);
  }
}
