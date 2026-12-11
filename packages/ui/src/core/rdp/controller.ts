import {
  RdpAuthError,
  RdpCertError,
  type AuthConfig,
  type RdpCertProblem,
  type RdpConnectOptions,
  type RdpExit,
  type RdpFacts,
  type RdpHandlers,
  type RdpInputEvent,
  type RdpPlatform,
  type RdpPointer,
  type RdpSession,
  type SecretStore,
} from '../../types';
import { authForReconnect, secretKeys, type ConnectTarget } from '../connect';
import { recordConnectFail, recordConnectOk, type ConnectStatusData } from '../connect-status';
import { DEFAULT_RDP, getServer, hostsStore, normalizeRdp, type RdpOptions } from '../hosts-store';
import { rdpCertLine, type KnownHostsStore } from '../known-hosts';
import type { OpenSessionOptions, SessionInfo } from '../session-manager';
import { MOVE_BLOCK_TEXT } from '../session-move';
import type { Store } from '../store';
import { ClipboardSync } from './clipboard-sync';
import { Framebuffer } from './framebuffer';
import { isAppShortcut, RdpKeyboard, type KeyLike } from './keys';
import { retryDelay, shouldRetry } from './reconnect';

// 一个远程桌面标签一个控制器（docs/specs/remote-desktop.md）。由 core/session-manager.ts 建，界面经 manager.rdp(id) 拿到。
// 管连接的全过程：取密码（连接参数 → 保险箱 → 密码框）→ 连接 → 证书没通过就问用户（照 SSH 的主机密钥）→ 连上；
// 网络类断开时倒计时自动重连。画面先画进自己的整幅画面（framebuffer.ts），再交给挂着的视图，
// 切到别的标签时视图摘下，回来时补一整幅。状态写进 SessionInfo.rdp，界面照常订阅 SessionManager 的快照。
// 标签移到别的窗口（docs/specs/tab-windows.md）：原窗口的控制器 exportState 交出状态，新窗口的控制器带着它建（deps.adopt），
// 视图挂上时接上同一条连接，不重新连。

/** 画面怎么显示：跟随窗口大小（改远程分辨率）、缩放以适应窗口、原始大小（一比一） */
export type RdpDisplayMode = 'follow' | 'fit' | 'original';

/** SessionInfo.rdp：远程桌面标签的状态 */
export interface RdpTabState {
  /** 远程分辨率；还没连上过时为 0 */
  width: number;
  height: number;
  /** 这次连接的服务器证书指纹（SHA256: 开头）、TLS 版本、是否用了网络级别身份验证；还没连上时为 null / false */
  fingerprint: string | null;
  tlsVersion: string | null;
  nla: boolean;
  /** 等待自动重连：第几次重试、什么时候重连（毫秒时间戳，倒计时用 reconnect.ts 的 secondsLeft）。没在等时为 null，正在重连时也是 null */
  reconnect: { attempt: number; at: number } | null;
  /** 连着、并且开着「与本机共享文字」 */
  clipboardShared: boolean;
  /** 工具栏「跟随窗口大小 ▾」选的是哪种。初始值按连接设置：跟随窗口大小为 follow，固定分辨率为 fit */
  display: RdpDisplayMode;
}

/** 指针在包里的样子：包经 JSON 转交，指针图形存成数组 */
export type RdpMovePointer =
  | Exclude<RdpPointer, { kind: 'bitmap' }>
  | { kind: 'bitmap'; w: number; h: number; hotX: number; hotY: number; rgba: number[] };

/** 远程桌面标签移到别的窗口时带过去的状态（core/session-move.ts 的 RdpPack.rdp） */
export interface RdpMoveState {
  /** 这条连接的证书信息和现在的远程分辨率，接上时交给 RdpPlatform.adopt；没连着为 null */
  facts: RdpFacts | null;
  tab: RdpTabState;
  pointer: RdpMovePointer;
  /** 工具栏的界面状态（是否固定等）：由 components/rdp/ 读写 RdpController.toolbar，控制器只保管、原样带过去 */
  toolbar: unknown;
  /** 「仅本次接受」的证书行：搬过去以后断网自动重连照样沿用 */
  trustOnce: string;
  /** 最近一次告诉 Windows 的缩放比例；接上后屏幕的比例不同时随调分辨率补上 */
  scale: number;
}

/** 证书框的回答：trust 接受并保存、once 仅本次接受、update 已核实，更新证书、cancel 取消 */
export type RdpCertDecision = 'trust' | 'once' | 'update' | 'cancel';

/** 证书没通过时要问用户的事。check 为 unknown 时可以答 cancel / trust / once，为 changed 时只能答 cancel / update，答别的当作 cancel */
export interface RdpCertQuestion extends RdpCertProblem {
  host: string;
  port: number;
  /** 证书已改变、并且记录里原证书的到期日早于今天（本机日期）：多半是 Windows 自动换了证书，弹框里加一句说明 */
  recordedExpired: boolean;
}

/** 由界面提供：弹证书框，返回用户的回答 */
export type RdpCertPrompt = (question: RdpCertQuestion) => Promise<RdpCertDecision>;

/**
 * 画远程桌面的视图（components/rdp/ 的组件）。挂上时控制器先补一次 resized 和整幅画面、当前的指针，之后有变化再调。
 * 都是同步调用；画面不用回执，控制器收下就回执了
 */
export interface RdpView {
  /** 画一块（RGBA，w × h，画到远程画面的 x、y 处）。rgba 只在这次调用里有效，要留着得自己拷 */
  frame(x: number, y: number, w: number, h: number, rgba: Uint8ClampedArray<ArrayBuffer>): void;
  /** 远程分辨率变了（或刚挂上），画布改成这个大小，紧接着会收到整幅画面 */
  resized(width: number, height: number): void;
  pointer(pointer: RdpPointer): void;
  /** 声音（交错存放的 16 位 PCM）；没有这项时丢掉 */
  audio?(pcm: Int16Array<ArrayBuffer>, rate: number, channels: number): void;
  /** 把 Windows 那边复制的文字写进本机剪贴板，失败时 reject。没有这项时不收 Windows 的剪贴板 */
  writeClipboard?(text: string): Promise<void>;
  /** 后端拒绝了「以键盘方式输入剪贴板文字」，文字见 TYPE_TEXT_ERRORS */
  typeTextError?(kind: 'tooLong' | 'empty'): void;
  /** 模态窗全部关掉后，焦点还给画面 */
  focus?(): void;
}

/** 视图交过来的按键：KeyboardEvent 本身就符合 */
export type RdpKeyEvent = KeyLike & { key: string; metaKey: boolean; ctrlKey: boolean; altKey: boolean; shiftKey: boolean };

/** 「以键盘方式输入剪贴板文字」一次最多这么多个字符，和内核一样 */
export const TYPE_TEXT_MAX = 1000;

export const TYPE_TEXT_ERRORS: Record<'tooLong' | 'empty', string> = {
  tooLong: '剪贴板文字超过 1000 个字符，未输入',
  empty: '剪贴板中没有文字',
};

/** 跟随窗口大小时，画面区域停止变化多久后才请求改分辨率（借鉴 meatshell，拖窗口时不连发） */
export const RDP_RESIZE_DEBOUNCE_MS = 250;

/** 远程分辨率的范围（Windows 的显示器布局要求），宽取偶数 */
const MIN_SIZE = 200;
const MAX_SIZE = 8192;

/** 断开时后端没给原因的默认说明 */
const EXIT_TEXT: Record<Exclude<RdpExit['kind'], 'closed'>, string> = {
  network: '网络中断',
  server: '远程计算机已断开连接',
  auth: '认证失败：用户名或密码不正确',
  protocol: '远程桌面协议错误',
};

export interface RdpControllerDeps {
  /** 平台没有远程桌面（网页端 M3 之前）时为 null */
  rdp: RdpPlatform | null;
  knownHosts: KnownHostsStore;
  secrets: SecretStore;
  /** 这个标签现在的 SessionInfo */
  info(): SessionInfo;
  update(patch: Partial<SessionInfo>): void;
  askPassword(target: ConnectTarget): Promise<string | null>;
  askCert(question: RdpCertQuestion): Promise<RdpCertDecision>;
  connectStatus: Store<ConnectStatusData>;
  now(): number;
  /** 按 Mac 的键盘处理（⌘ 当作 Ctrl、补发松开） */
  mac: boolean;
  /**
   * 当前屏幕的 devicePixelRatio（拖到另一块屏幕、改了系统缩放时会变），每次连接、调分辨率时现取。
   * 不给时读 globalThis.devicePixelRatio，没有时按 1；测试里注入
   */
  devicePixelRatio?(): number;
  /**
   * 从别的窗口搬来的（SessionManager.importSession）：视图第一次挂上时用 ref 接上同一条连接，不重新连；
   * ref 为 null（搬的时候没连着）时只恢复界面，等手动重连
   */
  adopt?: { ref: string | null; state: RdpMoveState };
}

/** 远程桌面设置：按连接清单里的最新值（连接管理器里改了，下次连接生效）；快速连接、记录没了时用打开时带的或默认值 */
export function rdpSettingsFor(serverId: string | null, fallback?: RdpOptions): RdpOptions {
  return normalizeRdp(getServer(hostsStore.get(), serverId)?.rdp ?? fallback ?? DEFAULT_RDP);
}

/**
 * 告诉 Windows 的屏幕缩放比例：devicePixelRatio × 100 取整（Mac 的 Retina 屏是 200）。量不到（非正数、非有限数）时按 100；
 * 100～500 的范围由后端把关（crates/rdp-core 的 desktop_scale），这里不重复
 */
export function rdpScale(devicePixelRatio: number): number {
  const scale = Math.round(devicePixelRatio * 100);
  return Number.isFinite(scale) && scale > 0 && scale <= 100_000 ? scale : 100;
}

/** 远程分辨率：取整、限在 200～8192，宽取偶数 */
export function clampRdpSize(size: { width: number; height: number }): { width: number; height: number } {
  const clamp = (v: number) => (Number.isFinite(v) ? Math.min(MAX_SIZE, Math.max(MIN_SIZE, Math.floor(v))) : MIN_SIZE);
  const width = clamp(size.width);
  return { width: width - (width % 2), height: clamp(size.height) };
}

function defaultDisplay(settings: RdpOptions): RdpDisplayMode {
  return settings.size === 'window' ? 'follow' : 'fit';
}

/** 还没连上时的状态 */
export function initialRdpState(settings: RdpOptions): RdpTabState {
  return {
    width: 0,
    height: 0,
    fingerprint: null,
    tlsVersion: null,
    nla: false,
    reconnect: null,
    clipboardShared: false,
    display: defaultDisplay(settings),
  };
}

export class RdpController {
  private options: OpenSessionOptions;
  /** 这次会话里用的密码；空表示还没有（连接时去保险箱取，没有就问） */
  private password: string;
  private settings: RdpOptions;
  private state: RdpTabState;
  private session: RdpSession | null = null;
  /** 第几次连接。主动断开、重连后，旧连接迟到的回调按这个认出来丢掉 */
  private attempt = 0;
  private connecting: AbortController | null = null;
  private started = false;
  private disposed = false;
  /** 「仅本次接受」的证书行：自动重连时沿用，手动重连时清掉（同 SSH） */
  private trustOnce = '';
  /** 画面区域换算出来的远程分辨率（跟随窗口大小用） */
  private wanted: { width: number; height: number } | null = null;
  /** 最近一次请求的远程分辨率（连接时或 resize），同样的不重复请求 */
  private requested: { width: number; height: number } | null = null;
  /** 最近一次告诉 Windows 的缩放比例（连接时或 resize）；比例变了（拖到另一块屏幕）也要重新调分辨率 */
  private sentScale = 100;
  private resizeTimer: ReturnType<typeof setTimeout> | null = null;
  /** 自动重连：第几次、从什么时候断开、最近一次的原因、倒计时的计时器（正在重连时为 null） */
  private retry: { attempt: number; since: number; message: string; timer: ReturnType<typeof setTimeout> | null } | null = null;
  private view: RdpView | null = null;
  private fb: Framebuffer | null = null;
  private pointer: RdpPointer = { kind: 'default' };
  private readonly clip = new ClipboardSync();
  private readonly keyboard: RdpKeyboard;
  /** 搬来的、视图还没挂上：start 时接上 */
  private adoptFrom: { ref: string | null; state: RdpMoveState } | null = null;
  /** 正在接上搬来的连接；兑现之前就补来的画面先记着回执多少，接上后一并回执 */
  private adopting: { acks: number } | null = null;
  /** 正在搬出（等后端暂停）：按键、鼠标等不再发 */
  private exporting = false;
  /** 工具栏的界面状态（是否固定等），由 components/rdp/ 读写；搬到别的窗口时原样带过去 */
  toolbar: unknown = null;

  constructor(
    options: OpenSessionOptions,
    private readonly deps: RdpControllerDeps,
  ) {
    this.options = options;
    this.password = passwordOf(options.auth);
    this.settings = rdpSettingsFor(options.serverId, options.rdp);
    this.keyboard = new RdpKeyboard(this.settings.cmdAsCtrl, deps.mac);
    const adopt = deps.adopt;
    if (!adopt) {
      this.state = initialRdpState(this.settings);
      return;
    }
    const { tab, pointer, toolbar, trustOnce, scale } = adopt.state;
    this.state = tab;
    this.pointer = pointerFromMove(pointer);
    this.toolbar = toolbar;
    this.trustOnce = trustOnce;
    this.sentScale = scale;
    this.adoptFrom = adopt;
  }

  /** 当前状态（建 SessionInfo 时用；之后以 SessionInfo.rdp 为准，两者一样） */
  get tabState(): RdpTabState {
    return this.state;
  }

  /** 这次连接的远程桌面设置（「⌘ 键当作 Ctrl 键」等）；每次连接时按连接清单重新取 */
  get rdpSettings(): RdpOptions {
    return this.settings;
  }

  get connected(): boolean {
    return this.session !== null;
  }

  /** 正在连接（含问密码、问证书）、等自动重连、正在接上搬来的连接：这时不能移到别的窗口 */
  get waiting(): boolean {
    if (this.disposed) return false;
    return this.deps.info().status === 'connecting' || this.retry !== null || this.connecting !== null || this.adopting !== null;
  }

  /** 发输入用的会话：没连上、正在搬出时为 null */
  private get live(): RdpSession | null {
    return this.exporting ? null : this.session;
  }

  // ---------- 连接 ----------

  /**
   * 视图挂上时调，size 是画面区域的大小（CSS 像素 × devicePixelRatio）。第一次调时开始连接，
   * 跟随窗口大小时按它请求远程分辨率；之后再调（切回这个标签）和 resize 一样
   */
  start(size: { width: number; height: number }): void {
    if (this.disposed) return;
    if (this.started) return this.resize(size.width, size.height);
    this.wanted = clampRdpSize(size);
    this.started = true;
    const adopt = this.adoptFrom;
    if (adopt) {
      this.adoptFrom = null;
      if (adopt.ref !== null) void this.adoptSession(adopt.ref, adopt.state.facts);
      return;
    }
    void this.connect();
  }

  /** 手动重连（断开或连接失败之后）。fresh 是连接管理器里的最新设置；「仅本次接受」的证书不沿用，要再问 */
  reconnect(fresh?: OpenSessionOptions): void {
    if (this.disposed) return;
    const { status } = this.deps.info();
    if (status === 'connecting' || status === 'connected') return;
    if (fresh) {
      const previous = { ...this.options, auth: { type: 'password', password: this.password } as AuthConfig };
      this.password = passwordOf(authForReconnect(fresh, previous));
      this.options = { ...fresh, proto: 'rdp', rdp: fresh.rdp ?? this.options.rdp };
      const { serverId, name, host, port, user } = fresh;
      this.deps.update({ serverId, name, host, port, user });
    }
    this.trustOnce = '';
    this.started = true;
    this.stopRetry();
    this.deps.update({ status: 'connecting', error: null, exitCode: null });
    void this.connect();
  }

  /** 主动断开（工具栏「断开」）：连着的关掉，正在连的放弃，等着重连的不等了。标签留着，可以再重连 */
  disconnect(): void {
    if (this.disposed) return;
    const { status } = this.deps.info();
    if (status !== 'connected' && status !== 'connecting') return;
    this.abandon();
    this.setState({ reconnect: null, clipboardShared: false }, { status: 'closed', error: null });
  }

  /** 倒计时时「立即重连」 */
  reconnectNow(): void {
    if (this.retry?.timer) this.retryNow();
  }

  /** 倒计时时「取消」：不再自动重连，显示断开的原因 */
  cancelReconnect(): void {
    const r = this.retry;
    if (!r || this.disposed) return;
    this.abandon();
    this.setState({ reconnect: null, clipboardShared: false }, { status: 'closed', error: r.message });
  }

  /**
   * 搬出（标签移到别的窗口）：松开所有按键 → 后端暂停推送 → 交出状态。之后本控制器等同关掉，但不关连接，
   * 由新窗口按 ref 接上。正在连接、等自动重连时不能搬；暂停没成功时一切照旧并抛错。
   * options 带着这次会话里用的密码（连接参数里的、保险箱里取的或密码框里输入的），新窗口自动重连时不用再问
   */
  async exportState(): Promise<{ ref: string | null; options: OpenSessionOptions; state: RdpMoveState }> {
    if (this.disposed) throw new Error('会话不存在或已关闭');
    if (this.waiting) throw new Error(MOVE_BLOCK_TEXT.connecting);
    if (this.exporting) throw new Error('该会话正在移动');
    let ref: string | null = null;
    let facts: RdpFacts | null = null;
    const pending = this.adoptFrom;
    const session = this.session;
    if (pending) {
      // 搬进来以后视图还没挂上、还没接过：原样交出去
      ref = pending.ref;
      facts = pending.state.facts;
    } else if (session) {
      if (!session.detach || session.ref === undefined) throw new Error('当前平台不支持移动会话');
      this.exporting = true;
      try {
        // 先松开所有按着的键和鼠标键：搬的途中松手，Windows 那边收不到
        session.input(this.keyboard.releaseAll());
        await session.detach();
      } finally {
        this.exporting = false;
      }
      if (this.disposed) throw new Error('会话不存在或已关闭');
      if (this.session === session) {
        ref = session.ref;
        const { fingerprint, subject, notAfter, tlsVersion, nla } = session;
        facts = { fingerprint, subject, notAfter, tlsVersion, nla, width: this.state.width, height: this.state.height };
      } else if (this.waiting) {
        // 暂停期间网络断了，已经在等自动重连：留在原处
        throw new Error(MOVE_BLOCK_TEXT.connecting);
      }
      // 暂停期间连接结束了（服务器断开等）：当作没连着的搬
    }
    const state: RdpMoveState = {
      facts,
      tab: this.state,
      pointer: pointerToMove(this.pointer),
      toolbar: this.toolbar,
      trustOnce: this.trustOnce,
      scale: this.sentScale,
    };
    const options: OpenSessionOptions = { ...this.options, auth: { type: 'password', password: this.password } };
    // 连接归新窗口：不关，只是不再管
    this.session = null;
    this.adoptFrom = null;
    this.dispose();
    return { ref, options, state };
  }

  /** 关标签 */
  dispose(): void {
    if (this.disposed) return;
    this.abandon();
    this.disposed = true;
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = null;
    this.view = null;
    this.fb = null;
  }

  // ---------- 视图 ----------

  /** 视图挂上 / 摘下（切标签时摘下）。挂上时补一整幅画面和指针；摘下时松开所有按着的键 */
  setView(view: RdpView | null): void {
    if (this.view === view) return;
    const had = this.view !== null;
    this.view = view;
    if (!view) {
      if (had) this.releaseAll();
      return;
    }
    const fb = this.fb;
    if (fb && fb.width > 0 && fb.height > 0) {
      view.resized(fb.width, fb.height);
      view.frame(0, 0, fb.width, fb.height, fb.data);
    }
    view.pointer(this.pointer);
  }

  /** 焦点还给画面（模态窗全部关掉后，core/session-manager.ts 的 focusActive） */
  focus(): void {
    this.view?.focus?.();
  }

  /** 工具栏「跟随窗口大小 ▾」。切回跟随窗口大小时按最后的画面区域请求改分辨率 */
  setDisplay(mode: RdpDisplayMode): void {
    if (mode === this.state.display) return;
    this.setState({ display: mode });
    if (mode === 'follow' && this.wanted) this.scheduleResize();
  }

  /**
   * 画面区域变了（CSS 像素 × devicePixelRatio）。跟随窗口大小时停止变化 250 毫秒后请求改远程分辨率，
   * 连同当时的屏幕缩放比例（大小没变、比例变了也算），视图不用自己防抖；其他显示方式只记下大小
   */
  resize(width: number, height: number): void {
    if (this.disposed) return;
    this.wanted = clampRdpSize({ width, height });
    if (this.state.display === 'follow') this.scheduleResize();
  }

  // ---------- 输入 ----------

  /**
   * 一次按键（keydown / keyup 都交过来）。返回 true 表示发给了 Windows，视图要 preventDefault；
   * false 表示是应用自己的快捷键（关标签、切标签、全屏等）或没连上，不拦
   */
  key(e: RdpKeyEvent): boolean {
    const session = this.live;
    if (!session || isAppShortcut(e, this.deps.mac)) return false;
    const events = this.keyboard.handle(e);
    if (events.length > 0) session.input(events);
    return true;
  }

  /** 鼠标、滚轮、锁定键同步等，坐标是远程画面上的像素。没连上时丢掉 */
  input(events: RdpInputEvent[]): void {
    const session = this.live;
    if (session && events.length > 0) session.input(events);
  }

  /** 松开所有按着的键和鼠标键：画面失去焦点、窗口失活时调（切标签摘下视图时控制器自己调） */
  releaseAll(): void {
    const events = this.keyboard.releaseAll();
    this.live?.input(events);
  }

  /** 工具栏、右键菜单的「Ctrl+Alt+Del」 */
  sendCtrlAltDel(): void {
    const keys = ['ControlLeft', 'AltLeft', 'Delete'];
    this.input([
      ...keys.map((code): RdpInputEvent => ({ t: 'key', code, down: true })),
      ...keys.reverse().map((code): RdpInputEvent => ({ t: 'key', code, down: false })),
    ]);
  }

  /**
   * 以键盘方式输入剪贴板文字。超过 1000 个字符或为空时不发，直接返回原因（文字见 TYPE_TEXT_ERRORS）；
   * 交给后端后它还可能经 RdpView.typeTextError 报同样的原因。没连上时什么也不做
   */
  typeText(text: string): 'tooLong' | 'empty' | null {
    let n = 0;
    for (const _ of text) if (++n > TYPE_TEXT_MAX) return 'tooLong';
    if (n === 0) return 'empty';
    this.live?.typeText(text);
    return null;
  }

  /**
   * 视图读到了本机剪贴板（挂上时读一次，之后窗口、画面得到焦点时读）；读不到传 null。
   * 第一次读到的当作连接时的内容，不推；之后变了才推给 Windows。没连上时读到的不算数
   */
  localClipboard(text: string | null): void {
    if (!this.settings.clipboard || text === null) return;
    const session = this.live;
    if (!session) {
      if (!this.clip.hasBaseline) this.clip.localChanged(text);
      return;
    }
    const push = this.clip.localChanged(text);
    if (push !== null) session.setClipboard(push);
  }

  // ---------- 内部 ----------

  private async connect(): Promise<void> {
    const attempt = ++this.attempt;
    const current = () => !this.disposed && this.attempt === attempt;
    this.connecting?.abort();
    const connecting = new AbortController();
    this.connecting = connecting;
    const rdp = this.deps.rdp;
    if (!rdp) {
      this.connecting = null;
      this.setState({ reconnect: null }, { status: 'error', error: '无法连接远程桌面：当前平台不支持' });
      return;
    }
    // 设置每次连接时现取：在连接管理器里改了，重连就按新的连
    const settings = rdpSettingsFor(this.options.serverId, this.options.rdp);
    if (settings.size !== this.settings.size) this.state = { ...this.state, display: defaultDisplay(settings) };
    this.settings = settings;
    this.keyboard.setCmdAsCtrl(settings.cmdAsCtrl);
    this.setState({ fingerprint: null, tlsVersion: null, nla: false, clipboardShared: false });

    // 密码：连接参数里有就用，没有先看保险箱，再没有就问。不拿空密码去试：Windows 会记一次失败登录，多了会锁账号
    let password = this.password;
    if (!password) password = await this.savedPassword();
    if (!current()) return;
    if (!password) {
      const typed = await this.deps.askPassword(this.deps.info()).catch(() => null);
      if (!current()) return;
      if (typed === null) {
        this.connecting = null;
        this.setState({ reconnect: null }, { status: 'closed', error: '连接已取消', cancelled: true });
        return;
      }
      password = typed;
    }
    this.password = password;
    const knownHosts = await this.deps.knownHosts.load();
    if (!current()) return;

    // 按画面区域要分辨率时是物理像素，同时告诉 Windows 本机的缩放比例，字才和本机一样大；
    // 固定分辨率是用户自己定的桌面大小，按 100% 画（之后切到跟随窗口大小时随调分辨率补上比例）
    const follow = this.state.display === 'follow' || settings.size === 'window';
    const size = follow ? (this.wanted ?? clampRdpSize(settings)) : clampRdpSize(settings);
    const scale = follow ? this.scale() : 100;
    const opts: RdpConnectOptions = {
      host: this.options.host,
      port: this.options.port,
      user: this.options.user,
      password,
      domain: settings.domain,
      width: size.width,
      height: size.height,
      scale,
      clipboard: settings.clipboard,
      audio: settings.audio === 'local',
      knownHosts,
      ...(this.trustOnce ? { trustOnce: this.trustOnce } : {}),
      signal: connecting.signal,
    };
    try {
      const session = await rdp.connect(opts, this.handlers(attempt));
      if (this.connecting === connecting) this.connecting = null;
      if (!current()) {
        session.close();
        return;
      }
      // 连接时要的分辨率服务器不一定照办（有的服务器固定分辨率）；不当成「已经要过」，连上后按画面区域再调一次。
      // 服务器还是不照办时 applyResize 会记下这次请求，不会反复要
      this.requested = null;
      this.sentScale = scale;
      this.onConnected(session);
    } catch (err) {
      if (this.connecting === connecting) this.connecting = null;
      if (!current()) return;
      this.onConnectError(err);
    }
  }

  private async savedPassword(): Promise<string> {
    const { serverId } = this.options;
    if (!serverId || !this.deps.secrets.available) return '';
    return (await this.deps.secrets.get(secretKeys.password(serverId)).catch(() => null)) ?? '';
  }

  /**
   * 接上从别的窗口搬来的连接（不重新连）。整幅画面先按搬之前的分辨率备好，后端补来的画面画进去；
   * 接不上时显示断开和原因，可以手动重连
   */
  private async adoptSession(ref: string, facts: RdpFacts | null): Promise<void> {
    const attempt = ++this.attempt;
    const current = () => !this.disposed && this.attempt === attempt;
    const adopting = { acks: 0 };
    this.adopting = adopting;
    try {
      const rdp = this.deps.rdp;
      if (!rdp?.adopt) throw new Error('当前平台不支持移动会话');
      if (!facts) throw new Error('会话数据已损坏');
      this.sizeFramebuffer(facts.width, facts.height);
      const session = await rdp.adopt(ref, facts, this.handlers(attempt));
      if (!current()) {
        // 接上之前标签已被关掉
        session.close();
        return;
      }
      this.adopting = null;
      this.onAdopted(session, adopting.acks);
    } catch (err) {
      if (!current()) return;
      this.adopting = null;
      this.setState({ reconnect: null, clipboardShared: false }, { status: 'closed', error: errorMessage(err) });
    } finally {
      if (this.adopting === adopting) this.adopting = null;
    }
  }

  private onAdopted(session: RdpSession, acks: number): void {
    this.session = session;
    if (acks > 0) session.ack(acks);
    this.setState({ reconnect: null, clipboardShared: this.settings.clipboard }, { status: 'connected', error: null });
    const fb = this.fb;
    if (this.view && fb) {
      this.view.resized(fb.width, fb.height);
      this.view.frame(0, 0, fb.width, fb.height, fb.data);
    }
    // 新窗口的画面区域和原来的分辨率不同（跟随窗口大小时），或屏幕的缩放比例不同：照常改分辨率
    this.requested = null;
    if (this.state.display === 'follow' && this.wanted) this.scheduleResize();
  }

  private onConnected(session: RdpSession): void {
    this.session = session;
    this.stopRetry();
    // 上一次连接按着的键 Windows 那边已经不算了
    this.keyboard.releaseAll();
    this.sizeFramebuffer(session.width, session.height);
    this.setState(
      {
        width: session.width,
        height: session.height,
        fingerprint: session.fingerprint,
        tlsVersion: session.tlsVersion,
        nla: session.nla,
        reconnect: null,
        clipboardShared: this.settings.clipboard,
      },
      { status: 'connected', error: null },
    );
    const { serverId } = this.options;
    if (serverId) recordConnectOk(serverId, this.deps.now(), this.deps.connectStatus);
    // 视图在连接之前就挂上了，这时才知道远程画面多大；重连时分辨率可能也变了
    const fb = this.fb;
    if (this.view && fb) {
      this.view.resized(fb.width, fb.height);
      this.view.frame(0, 0, fb.width, fb.height, fb.data);
    }
    // 连接期间画面区域变过
    if (this.state.display === 'follow' && this.wanted) this.scheduleResize();
  }

  private onConnectError(err: unknown): void {
    if (err instanceof RdpCertError) {
      this.stopRetry();
      void this.resolveCert(err);
      return;
    }
    const message = errorMessage(err);
    if (err instanceof RdpAuthError) {
      // 输错的密码不留着，手动重连时重新取、重新问
      this.password = '';
      this.stopRetry();
      this.fail(message);
      return;
    }
    // 自动重连途中连不上（多半网络还没好）：接着倒计时，直到 5 分钟
    if (this.retry) {
      this.retry.message = message;
      this.scheduleRetry();
      return;
    }
    this.fail(message);
  }

  /** 这一轮连接最终没连上：记一次失败，显示原因 */
  private fail(message: string): void {
    const { serverId } = this.options;
    if (serverId) recordConnectFail(serverId, message, this.deps.now(), this.deps.connectStatus);
    this.setState({ reconnect: null, clipboardShared: false }, { status: 'error', error: message });
  }

  /** 证书没通过：问用户，按回答记下证书后重连、只放行这一次，或者停在这里。问的时候标签保持「连接中」 */
  private async resolveCert(err: RdpCertError): Promise<void> {
    const attempt = this.attempt;
    const current = () => !this.disposed && this.attempt === attempt;
    const { host, port } = this.options;
    const question: RdpCertQuestion = {
      check: err.check,
      fingerprint: err.fingerprint,
      subject: err.subject,
      notAfter: err.notAfter,
      recordedNotAfter: err.recordedNotAfter,
      host,
      port,
      recordedExpired:
        err.check === 'changed' &&
        err.recordedNotAfter !== null &&
        /^\d{4}-\d{2}-\d{2}$/.test(err.recordedNotAfter) &&
        err.recordedNotAfter < localDate(this.deps.now()),
    };
    const decision = await this.deps.askCert(question).catch((): RdpCertDecision => 'cancel');
    if (!current()) return;
    const line = rdpCertLine(host, port, err.fingerprint, err.notAfter);
    if ((err.check === 'unknown' && decision === 'trust') || (err.check === 'changed' && decision === 'update')) {
      try {
        await this.deps.knownHosts.saveRdpCert(host, port, line);
      } catch (e) {
        if (current()) this.fail(`保存证书失败：${errorMessage(e)}`);
        return;
      }
      if (current()) void this.connect();
      return;
    }
    if (err.check === 'unknown' && decision === 'once') {
      this.trustOnce = line;
      void this.connect();
      return;
    }
    // 证书已改变没有「继续」：不更新就不连（docs/handbook/security.md 红线第 7 条）
    if (err.check === 'unknown') this.setState({ reconnect: null }, { status: 'closed', error: '连接已取消', cancelled: true });
    else this.setState({ reconnect: null }, { status: 'error', error: err.message });
  }

  private handlers(attempt: number): RdpHandlers {
    const current = () => !this.disposed && this.attempt === attempt;
    return {
      onFrame: (x, y, w, h, rgba) => {
        if (!current()) return;
        try {
          this.fb?.blit(x, y, w, h, rgba);
          // 正在接上搬来的连接：先只画进整幅画面，接上后一起交给视图
          if (!this.adopting) this.view?.frame(x, y, w, h, rgba);
        } finally {
          // 收下就回执：整幅画面在 fb 里，视图不在也不会丢。接上之前补来的，接上后一并回执
          if (this.session) this.session.ack(rgba.byteLength);
          else if (this.adopting) this.adopting.acks += rgba.byteLength;
        }
      },
      onResized: (width, height) => {
        if (!current()) return;
        this.sizeFramebuffer(width, height);
        this.setState({ width, height });
        const fb = this.fb;
        if (this.view && fb) {
          this.view.resized(fb.width, fb.height);
          this.view.frame(0, 0, fb.width, fb.height, fb.data);
        }
      },
      onPointer: (pointer) => {
        if (!current()) return;
        this.pointer = pointer;
        this.view?.pointer(pointer);
      },
      onClipboard: (text) => {
        if (current() && this.settings.clipboard) this.remoteClipboard(text);
      },
      onAudio: (pcm, rate, channels) => {
        if (current()) this.view?.audio?.(pcm, rate, channels);
      },
      onTypeTextError: (kind) => {
        if (current()) this.view?.typeTextError?.(kind);
      },
      onExit: (exit) => {
        if (current()) this.onExit(exit);
      },
    };
  }

  private onExit(exit: RdpExit): void {
    this.session = null;
    this.keyboard.releaseAll();
    if (shouldRetry(exit)) {
      this.retry = { attempt: 0, since: this.deps.now(), message: exit.message ?? EXIT_TEXT.network, timer: null };
      this.scheduleRetry();
      return;
    }
    const error = exit.kind === 'closed' ? null : (exit.message ?? EXIT_TEXT[exit.kind]);
    this.setState({ reconnect: null, clipboardShared: false }, { status: 'closed', error });
  }

  /** 排下一次自动重连；满 5 分钟就不排了，报最后一次的原因 */
  private scheduleRetry(): void {
    const r = this.retry;
    if (!r) return;
    const now = this.deps.now();
    const delay = retryDelay(r.attempt + 1, now - r.since);
    if (delay === null) {
      this.retry = null;
      this.fail(r.message);
      return;
    }
    r.attempt++;
    r.timer = setTimeout(() => this.retryNow(), delay);
    this.setState({ reconnect: { attempt: r.attempt, at: now + delay }, clipboardShared: false }, { status: 'connecting', error: r.message });
  }

  private retryNow(): void {
    const r = this.retry;
    if (!r || this.disposed) return;
    if (r.timer) clearTimeout(r.timer);
    r.timer = null;
    this.setState({ reconnect: null });
    void this.connect();
  }

  private stopRetry(): void {
    if (this.retry?.timer) clearTimeout(this.retry.timer);
    this.retry = null;
  }

  /** 不要这次连接了：作废回调、放弃正在进行的连接、关掉连着的会话、不再自动重连 */
  private abandon(): void {
    this.attempt++;
    this.stopRetry();
    this.connecting?.abort();
    this.connecting = null;
    const session = this.session;
    this.session = null;
    session?.close();
  }

  private scheduleResize(): void {
    if (this.resizeTimer) clearTimeout(this.resizeTimer);
    this.resizeTimer = setTimeout(() => {
      this.resizeTimer = null;
      this.applyResize();
    }, RDP_RESIZE_DEBOUNCE_MS);
  }

  private applyResize(): void {
    const session = this.live;
    const want = this.wanted;
    if (!session || !want || this.state.display !== 'follow') return;
    const scale = this.scale();
    const same = (s: { width: number; height: number } | null) => !!s && s.width === want.width && s.height === want.height;
    if ((same(this.requested) || same({ width: this.state.width, height: this.state.height })) && scale === this.sentScale) return;
    this.requested = want;
    this.sentScale = scale;
    session.resize(want.width, want.height, scale);
  }

  /** 当前屏幕的缩放比例（百分比） */
  private scale(): number {
    const dpr = this.deps.devicePixelRatio ? this.deps.devicePixelRatio() : ((globalThis as { devicePixelRatio?: number }).devicePixelRatio ?? 1);
    return rdpScale(dpr);
  }

  private sizeFramebuffer(width: number, height: number): void {
    if (this.fb) this.fb.resize(width, height);
    else this.fb = new Framebuffer(width, height);
  }

  /** Windows 那边复制了文字：写进本机剪贴板。先记下再写，写失败时退回（见 clipboard-sync.ts） */
  private remoteClipboard(text: string): void {
    const view = this.view;
    if (!view?.writeClipboard) return;
    this.clip.fromRemote(text);
    let writing: Promise<void>;
    try {
      writing = view.writeClipboard(text);
    } catch {
      writing = Promise.reject(new Error('写入剪贴板失败'));
    }
    writing.catch(() => this.clip.remoteWriteFailed(text));
  }

  private setState(patch: Partial<RdpTabState>, info: Partial<SessionInfo> = {}): void {
    this.state = { ...this.state, ...patch };
    this.deps.update({ ...info, rdp: this.state });
  }
}

/** 证书框的文字（文案见施工计划「文案」表），指纹和证书上的名字由弹框另外显示 */
export function rdpCertText(q: RdpCertQuestion): {
  title: string;
  lines: string[];
  choices: { decision: RdpCertDecision; label: string }[];
} {
  const where = q.host.includes(':') ? `[${q.host}]:${q.port}` : `${q.host}:${q.port}`;
  if (q.check === 'unknown') {
    return {
      title: '安全警告',
      lines: [`远程桌面 ${where} 的证书尚未记录。`, 'Windows 默认使用自签名证书，首次连接时出现此提示属于正常情况。', '是否接受该证书？'],
      choices: [
        { decision: 'cancel', label: '取消' },
        { decision: 'trust', label: '接受并保存' },
        { decision: 'once', label: '仅本次接受' },
      ],
    };
  }
  return {
    title: '安全警告',
    lines: [
      `远程桌面 ${where} 的证书已改变。`,
      '可能是重装了系统或更换了证书，也可能有人冒充该计算机。请先向计算机管理员核实。',
      ...(q.recordedExpired && q.recordedNotAfter ? [`原证书已于 ${q.recordedNotAfter} 过期，可能是 Windows 自动更换了证书。`] : []),
    ],
    choices: [
      { decision: 'cancel', label: '取消' },
      { decision: 'update', label: '已核实，更新证书' },
    ],
  };
}

function pointerToMove(p: RdpPointer): RdpMovePointer {
  return p.kind === 'bitmap' ? { ...p, rgba: Array.from(p.rgba) } : p;
}

/** 指针图形的数据和宽高对不上时按默认指针 */
function pointerFromMove(p: RdpMovePointer): RdpPointer {
  if (p.kind !== 'bitmap') return p;
  if (p.rgba.length !== p.w * p.h * 4) return { kind: 'default' };
  return { ...p, rgba: Uint8ClampedArray.from(p.rgba) };
}

const DISPLAY_MODES: readonly RdpDisplayMode[] = ['follow', 'fit', 'original'];

/** 包里的远程桌面状态（RdpPack.rdp）：结构不对返回 null */
export function parseRdpMoveState(x: unknown): RdpMoveState | null {
  if (!isObj(x) || !('toolbar' in x) || !isStr(x.trustOnce) || !isNum(x.scale) || x.scale <= 0) return null;
  const { facts, tab, pointer } = x;
  const factsOk =
    facts === null ||
    (isObj(facts) &&
      isStr(facts.fingerprint) &&
      isStr(facts.subject) &&
      isStrOrNull(facts.notAfter) &&
      isStr(facts.tlsVersion) &&
      typeof facts.nla === 'boolean' &&
      isNum(facts.width) &&
      isNum(facts.height) &&
      facts.width > 0 &&
      facts.height > 0);
  const reconnect = isObj(tab) ? tab.reconnect : undefined;
  const tabOk =
    isObj(tab) &&
    isNum(tab.width) &&
    isNum(tab.height) &&
    isStrOrNull(tab.fingerprint) &&
    isStrOrNull(tab.tlsVersion) &&
    typeof tab.nla === 'boolean' &&
    (reconnect === null || (isObj(reconnect) && isNum(reconnect.attempt) && isNum(reconnect.at))) &&
    typeof tab.clipboardShared === 'boolean' &&
    DISPLAY_MODES.includes(tab.display as RdpDisplayMode);
  const pointerOk =
    isObj(pointer) &&
    (pointer.kind === 'default' ||
      pointer.kind === 'hidden' ||
      (pointer.kind === 'bitmap' &&
        isNum(pointer.w) &&
        isNum(pointer.h) &&
        isNum(pointer.hotX) &&
        isNum(pointer.hotY) &&
        Array.isArray(pointer.rgba) &&
        pointer.rgba.every(isNum)));
  return factsOk && tabOk && pointerOk ? (x as unknown as RdpMoveState) : null;
}

function isObj(x: unknown): x is Record<string, unknown> {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}
const isStr = (x: unknown): x is string => typeof x === 'string';
const isStrOrNull = (x: unknown) => x === null || isStr(x);
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);

function passwordOf(auth: AuthConfig): string {
  return auth.type === 'password' ? auth.password : '';
}

/** 本机日期 YYYY-MM-DD，和证书到期日比 */
function localDate(ms: number): string {
  const d = new Date(ms);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

function errorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  return String(err);
}
