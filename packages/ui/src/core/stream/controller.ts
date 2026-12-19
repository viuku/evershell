import {
  StreamError,
  type RdpInputEvent,
  type SecretStore,
  type StreamErrorReason,
  type StreamExit,
  type StreamHandlers,
  type StreamInputEvent,
  type StreamPlatform,
  type StreamPointer,
  type StreamRemoteDisplay,
  type StreamRemoteDisplayChange,
  type StreamSettings,
  type StreamSession,
  type StreamVersions,
  type StreamViewRect,
  type StreamWaiting,
} from '../../types';
import { secretKeys } from '../connect';
import { DEFAULT_STREAM, getServer, hostsStore, normalizeRdp, normalizeStream, RDP_SCALES, updateStreamSettings, type RdpOptions, type StreamOptions } from '../hosts-store';
import type { SessionInfo } from '../session-manager';
import { ClipboardSync } from '../rdp/clipboard-sync';
import { RdpKeyboard, isAppShortcut } from '../rdp/keys';
import type { RdpKeyEvent } from '../rdp/controller';
import { RDP_STATS_INTERVAL_MS, type RdpRates } from '../rdp/stats';
import { Store } from '../store';
import { streamBitrateKbps, streamFps } from './settings';
import { isEnrolledCredential, StreamEnroll } from './enroll';

// 一个远程桌面标签的高性能模式（docs/specs/high-performance-v2.md，设计稿第 8 节）。
// 和 core/rdp/controller.ts 并排，由 core/session-manager.ts 建，界面经 manager.stream(id) 拿到。
// 标签有两种模式：标准（远程桌面）和高性能。两种不能同时用：切到高性能时先断开远程桌面，切回标准时重新连远程桌面。
// 工具栏上的切换只影响这一次；连接设置里勾了「默认启用」时，打开连接直接进高性能，不连远程桌面，没有凭据时按标准打开。
// 单击「高性能」：有凭据就直接连；没有凭据时探测那台电脑上的高性能组件、用 Windows 账户验证（enroll.ts），验证好了再连。
// 进不去时停在失败，画面中间的卡片给「重试」「使用标准模式」（授权失效、版本不一致另有按钮），不自动换。
// 高性能模式下标签的 SessionInfo.status 由这里写：正在连接、恢复画面时为 connecting，有画面时为 connected。
// 视频由后端画在网页下面的原生图层上，界面只报位置（setView）、转交键盘鼠标；远程指针由本机画（pointer），
// 文字剪贴板双向同步（同标准模式，防止来回同步用 core/rdp/clipboard-sync.ts）。
// 会话能改那台显示器时（StreamSession.setRemoteDisplay），「画面」菜单的缩放一组可用。

export type StreamMode = 'standard' | 'performance';

/** 高性能模式下的阶段 */
export type StreamPhase =
  /** 正在连接（直接进入时的卡片「正在连接 office-pc…」） */
  | 'connecting'
  /** 有画面 */
  | 'live'
  /** 连接中断了（网络断了、高性能组件重启）：自动重连，最多等 90 秒 */
  | 'recovering'
  /** 进不去：「重试」「使用标准模式」 */
  | 'failed'
  /** 自己断开了：「重新连接」 */
  | 'ended';

/** 本机要画的远程指针；scale 见 StreamHandlers.onPointer */
export interface StreamPointerState {
  pointer: StreamPointer;
  scale: number;
}

export interface StreamFailure {
  /** credential：没有可用的凭据；timeout：恢复超时；ended：后端说重连也没用（StreamExit.retry 为 false） */
  reason: StreamErrorReason | 'credential' | 'timeout' | 'ended';
  title: string;
  message: string;
}

/** 一句提示（同一时间已有一路高性能模式时），用说明框显示，「确定」关掉 */
export interface StreamNotice {
  title: string;
  message: string;
}

export type StreamDisplayMode = 'fit' | 'original';

export interface StreamTabState {
  mode: StreamMode;
  /** 这次连接能改那台电脑显示器的缩放（StreamSession.setRemoteDisplay）；没连上、不支持时为 false */
  remoteControl: boolean;
  /** 那台电脑显示器现在的缩放、分辨率（能改时连上后读到的）；不知道时为 null */
  remote: StreamRemoteDisplay | null;
  phase: StreamPhase;
  /** 正在连接时在等什么（已连上高性能组件、在等第一帧）；不知道、不在连接时为 null */
  waiting: StreamWaiting | null;
  /** 恢复画面的原因：host 远程计算机结束了会话，network 网络中断；不在恢复时为 null */
  recovering: 'host' | 'network' | null;
  /** 恢复期间后端报的原因（StreamExit.message、最近一次重连失败的原文）；没有时为 null */
  recoverMessage: string | null;
  failure: StreamFailure | null;
  /** 要显示的提示（说明框）；没有时为 null */
  notice: StreamNotice | null;
  /** 实际的画面大小；还没连上时为 0 */
  width: number;
  height: number;
  /**
   * 远程显示器的分辨率（「与远程显示器相同」的说明用）：连上后从高性能组件读到，或分辨率选「与远程显示器相同」连过才知道，
   * 这次运行里记着，不存；不知道时为 null
   */
  remoteDisplay: { width: number; height: number } | null;
  /** 这次连接定下的码率（kbps）、帧率；还没连上时为 null */
  bitrateKbps: number | null;
  fps: number | null;
  /** 本机显示器的刷新率（「跟随本机显示器（120 帧/秒）」用）；还没量到时为 null */
  refreshRate: number | null;
  display: StreamDisplayMode;
  settings: StreamOptions;
}

/** 中断后最多等多久重新连接（毫秒） */
export const STREAM_RECOVER_MS = 90_000;
/** 恢复期间隔多久试一次 */
export const STREAM_RECOVER_RETRY_MS = 5_000;
/**
 * 恢复的计时按「试了几轮」累计，不按挂钟一次算完：两次之间隔得再久（Mac 睡眠），也只算这么多。
 * 一次连接最多要 10 秒左右（高性能组件暂时不在线时后端等它上线），留一点余量
 */
export const STREAM_RECOVER_STEP_CAP_MS = 15_000;

/** 文案 */
export const STREAM_TEXT = {
  busyTitle: '无法开启高性能模式',
  /** 后端报本机已有一路、又不知道是哪个标签时 */
  busy: '同一时间仅支持一路高性能模式。请先断开正在使用高性能模式的会话。',
  failTitle: '无法进入高性能模式',
  temporary: '临时连接不支持高性能模式，请先保存该连接。',
  noCredential: '尚未验证该计算机的 Windows 账户。请切换到标准模式，再选择「高性能」完成验证。',
  recoverTimeout: '90 秒内未能重新连接。',
  ended: '连接已中断。',
};

/** 别的标签正占着高性能模式时的说明（C6） */
export function busyText(name: string | null): string {
  return name ? `「${name}」正在使用高性能模式，同一时间仅支持一路。请先断开该会话。` : STREAM_TEXT.busy;
}

/** 一句原因接在别的句子后面：没有句末标点时补一个句号 */
function sentence(text: string): string {
  const t = text.trim();
  return /[。！？.!?]$/.test(t) ? t : `${t}。`;
}

/** 和远程桌面控制器的接口：切到高性能时断开远程桌面，切回来时重新连 */
export interface StreamRdpLink {
  /** 远程桌面连着时那条会话在后端的编号（经远程桌面安装高性能组件用）；没连着、平台不给时为 null */
  ref(): string | null;
  /** 断开远程桌面，不改标签状态（由高性能模式接管） */
  standby(): void;
  /** 重新连接远程桌面 */
  resume(): void;
  /** 远程桌面的设置（声音等） */
  settings(): RdpOptions;
  /** 暂停、恢复把本机键盘鼠标转给远程桌面（安装高性能组件时打开「运行」窗口输入命令的那几秒） */
  pauseInput(on: boolean): void;
}

/** 视图给的：把远程复制的文字写进本机剪贴板（失败时 reject） */
export type StreamClipboardWriter = (text: string) => Promise<void>;

export interface StreamControllerDeps {
  platform: StreamPlatform;
  secrets: SecretStore;
  rdp: StreamRdpLink;
  info(): SessionInfo;
  update(patch: Partial<SessionInfo>): void;
  /** 本窗口里别的标签正在用高性能模式（同一时间只支持一路）：那个标签的名字；没有为 null */
  busy(): string | null;
  now(): number;
  /** 按 Mac 的键盘处理（同远程桌面） */
  mac: boolean;
  /** 在系统的文件管理器里选中下载的文件（「获取安装包…」之后的「在访达中显示」）；平台没有时不给 */
  reveal?: (path: string) => Promise<void>;
}

/** 有记录时按连接清单里的最新值，没有时用默认值 */
export function streamSettingsFor(serverId: string | null): StreamOptions {
  const rdp = getServer(hostsStore.get(), serverId)?.rdp;
  return rdp ? normalizeRdp(rdp).stream : { ...DEFAULT_STREAM };
}

function initialState(settings: StreamOptions): StreamTabState {
  return {
    mode: 'standard',
    remoteControl: false,
    remote: null,
    phase: 'connecting',
    waiting: null,
    recovering: null,
    recoverMessage: null,
    failure: null,
    notice: null,
    width: 0,
    height: 0,
    remoteDisplay: null,
    bitrateKbps: null,
    fps: null,
    refreshRate: null,
    display: 'fit',
    settings,
  };
}

export class StreamController {
  readonly state: Store<StreamTabState>;
  /** 帧率、网速、延迟，有画面并且视图挂着时每秒更新一次 */
  readonly rates = new Store<RdpRates | null>(null);
  /** 本机要画的远程指针；还没收到、没连上时为 null */
  readonly pointer = new Store<StreamPointerState | null>(null);
  /** 探测、登记、安装高性能组件（enroll.ts）。状态在 enroll.state，调试用 enroll.snapshot() */
  readonly enroll: StreamEnroll;
  /** 文字剪贴板：基准是视图第一次读到的本机剪贴板，跨重连保留（同标准模式） */
  private readonly clip = new ClipboardSync();
  private writeClipboard: StreamClipboardWriter | null = null;
  private session: StreamSession | null = null;
  private attempt = 0;
  private connecting: AbortController | null = null;
  /** 恢复已经累计等了多久、上一次计时在什么时候 */
  private recoverElapsed = 0;
  private recoverMark = 0;
  private recoverTimer: ReturnType<typeof setTimeout> | null = null;
  private statsTimer: ReturnType<typeof setInterval> | null = null;
  private sample: { bytes: number; frames: number; at: number } | null = null;
  private view: StreamViewRect | null = null;
  private readonly keyboard: RdpKeyboard;
  private disposed = false;
  private unwatchDisplay: (() => void) | null = null;

  constructor(
    private readonly serverId: string,
    private readonly deps: StreamControllerDeps,
  ) {
    const settings = streamSettingsFor(serverId);
    this.state = new Store(initialState(settings));
    this.keyboard = new RdpKeyboard(deps.rdp.settings().cmdAsCtrl, deps.mac);
    this.enroll = new StreamEnroll({
      platform: deps.platform,
      secrets: deps.secrets,
      serverId,
      host: () => deps.info().host,
      rdpPort: () => deps.info().port,
      login: () => ({ user: deps.info().user, domain: deps.rdp.settings().domain }),
      onReady: () => this.enter(),
      now: () => deps.now(),
      rdpVia: () => {
        const ref = this.get().mode === 'standard' && deps.info().status === 'connected' ? deps.rdp.ref() : null;
        return ref ? { kind: 'rdp', ref } : null;
      },
      needChannel: () => {
        if (this.active) this.useStandard();
      },
      pauseInput: (on) => deps.rdp.pauseInput(on),
      setAuto: (auto) => this.saveSettings({ auto }),
      reveal: deps.reveal ?? null,
    });
    // 屏幕换了、刷新率变了：记下新的刷新率，下次连接生效
    this.unwatchDisplay = deps.platform.onLocalDisplayChange(() => void this.measureDisplay());
    void this.measureDisplay();
  }

  private get(): StreamTabState {
    return this.state.get();
  }

  get active(): boolean {
    return this.get().mode === 'performance';
  }

  /** 正在用高性能模式（连接中、有画面、恢复中）：同一时间只能有一个 */
  get holding(): boolean {
    const s = this.get();
    return s.mode === 'performance' && (s.phase === 'connecting' || s.phase === 'live' || s.phase === 'recovering');
  }

  get connected(): boolean {
    return this.session !== null;
  }

  /**
   * 打开标签时调：连接设置里勾了「默认启用」并且有凭据，直接进入高性能模式、不连远程桌面，兑现 true。
   * 先同步地切到「正在连接」，免得远程桌面先连上；没有凭据、同一时间已有一路时退回标准，兑现 false
   */
  async openDirect(): Promise<boolean> {
    if (!this.get().settings.auto) return false;
    this.deps.rdp.standby();
    this.set({ mode: 'performance', phase: 'connecting', failure: null });
    this.deps.update({ status: 'connecting', error: null, cancelled: false });
    const credential = await this.credential();
    if (this.disposed) return false;
    const busy = this.deps.busy();
    if (!credential || busy) {
      // 没有凭据（换了电脑、备份里没带、旧做法留下的）：按标准模式打开，不提示；别的标签占着：说明是哪个
      this.set({ mode: 'standard' });
      this.deps.rdp.resume();
      if (credential && busy) this.showNotice(STREAM_TEXT.busyTitle, busyText(busy));
      return false;
    }
    void this.connect();
    return true;
  }

  /** 工具栏的「标准 | 高性能」：只影响这一次连接 */
  async switchTo(mode: StreamMode): Promise<void> {
    if (this.disposed || mode === this.get().mode) return;
    if (mode === 'standard') {
      this.useStandard();
      return;
    }
    // 探测、验证、安装正在进行：不切换（远程桌面里可能正在输入命令）
    if (this.enroll.locked) return;
    // 有凭据就直接连（同一时间仍只有一路）；没有就探测、验证，验证好了由 enroll 调 enter
    if (await this.credential()) {
      if (!this.disposed) this.enter();
      return;
    }
    if (this.disposed) return;
    await this.enroll.start();
  }

  /** 切到高性能：断开远程桌面，开始连接。别的标签正占着时不切，兑现 false */
  enter(): boolean {
    if (this.disposed) return false;
    const busy = this.deps.busy();
    if (busy) {
      this.showNotice(STREAM_TEXT.busyTitle, busyText(busy));
      return false;
    }
    this.deps.rdp.standby();
    this.set({ mode: 'performance', phase: 'connecting', waiting: null, failure: null });
    this.deps.update({ status: 'connecting', error: null, cancelled: false });
    void this.connect();
    return true;
  }

  /** 回到标准模式：断开高性能会话，重新连远程桌面 */
  useStandard(): void {
    if (this.disposed) return;
    const wasPerformance = this.active;
    this.enroll.settled();
    this.abandon();
    this.set({ mode: 'standard', phase: 'connecting', failure: null, recovering: null, recoverMessage: null, width: 0, height: 0 });
    if (wasPerformance) this.deps.rdp.resume();
  }

  /** 失败卡片、断开后的「重试」「重新连接」 */
  retry(): void {
    if (this.disposed || !this.active) return;
    const busy = this.deps.busy();
    if (busy) {
      this.showNotice(STREAM_TEXT.busyTitle, busyText(busy));
      return;
    }
    this.abandon();
    this.set({ phase: 'connecting', waiting: null, failure: null, recovering: null, recoverMessage: null });
    this.deps.update({ status: 'connecting', error: null, cancelled: false });
    void this.connect();
  }

  /** 提示说明框的「确定」 */
  dismissNotice(): void {
    if (this.get().notice) this.set({ notice: null });
  }

  /** 工具栏的「断开」：标签留着，可以再连 */
  disconnect(): void {
    if (!this.active) return;
    const s = this.get();
    if (s.phase === 'ended' || s.phase === 'failed') return;
    this.enroll.settled();
    this.abandon();
    this.set({ phase: 'ended', recovering: null, recoverMessage: null });
    this.deps.update({ status: 'closed', error: null });
  }

  /** 关标签 */
  dispose(): void {
    if (this.disposed) return;
    this.abandon();
    this.disposed = true;
    this.enroll.dispose();
    this.unwatchDisplay?.();
    this.unwatchDisplay = null;
  }

  /** 远程桌面连上了（标准模式下）：等着经远程桌面安装、更新的接着做 */
  rdpConnected(): void {
    if (this.active) return;
    this.enroll.channelReady();
  }

  // ---------- 画面设置 ----------

  /** 「画面」菜单的画质：记进连接设置，连着时在现有会话上立即生效 */
  setBitrate(bitrate: StreamOptions['bitrate'], mbps?: number): void {
    const s = this.get().settings;
    const patch: Partial<StreamOptions> = { bitrate, ...(mbps !== undefined ? { bitrateMbps: mbps } : {}) };
    if (s.bitrate === bitrate && (mbps === undefined || mbps === s.bitrateMbps)) return;
    this.saveSettings(patch);
    this.restartIfLive();
  }

  /** 「画面」菜单的帧率：跟随本机显示器，或自定义 */
  setFps(fps: StreamOptions['fps'], custom?: number): void {
    const s = this.get().settings;
    if (s.fps === fps && (custom === undefined || custom === s.customFps)) return;
    this.saveSettings({ fps, ...(custom !== undefined ? { customFps: custom } : {}) });
    this.restartIfLive();
  }

  /**
   * 「画面」菜单的分辨率：固定（size 是下拉框里选的尺寸，不给时用设置里的），或与远程显示器相同。
   * 记进连接设置，连着时在现有会话上立即生效
   */
  setResolution(resolution: StreamOptions['resolution'], size?: { width: number; height: number }): void {
    const s = this.get().settings;
    const patch: Partial<StreamOptions> = { resolution, ...(resolution === 'fixed' && size ? { width: size.width, height: size.height } : {}) };
    const next = normalizeStream({ ...s, ...patch });
    if (next.resolution === s.resolution && next.width === s.width && next.height === s.height) return;
    this.saveSettings(patch);
    this.restartIfLive();
    // 能改显示器时：把那台显示器临时调成这个分辨率（与远程显示器相同时还原）
    const session = this.session;
    if (this.get().phase === 'live' && session?.setRemoteDisplay) {
      void this.applyRemote(session, { resolution: next.resolution === 'fixed' ? { width: next.width, height: next.height } : null });
    }
  }

  /**
   * 「画面」菜单、连接设置的缩放（设计稿 8.6）：记进连接设置；连着、能改显示器时立即把那台电脑的显示缩放调成这个值，
   * 断开后由高性能组件还原。不能改的会话只记下（菜单里这一组是灰的）
   */
  setScale(scale: number): void {
    if (!RDP_SCALES.includes(scale) || scale === this.get().settings.scale) return;
    this.saveSettings({ scale });
    const session = this.session;
    if (this.get().phase === 'live' && session?.setRemoteDisplay) void this.applyRemote(session, { scale });
  }

  setDisplay(display: StreamDisplayMode): void {
    if (display !== this.get().display) this.set({ display });
  }

  // ---------- 视图、输入 ----------

  /** 视频在网页里的位置；切到别的标签、窗口最小化时 visible 为 false。null 表示视图摘下了 */
  setView(rect: StreamViewRect | null): void {
    const hidden = (r: StreamViewRect | null) => !r || !r.visible;
    const wasHidden = hidden(this.view);
    this.view = rect;
    this.session?.setView(rect ?? { x: 0, y: 0, width: 0, height: 0, visible: false });
    if (hidden(rect) !== wasHidden) {
      if (hidden(rect)) this.releaseAll();
      this.syncStats();
    }
  }

  key(e: RdpKeyEvent): boolean {
    const session = this.session;
    if (!session || isAppShortcut(e, this.deps.mac)) return false;
    const events = this.keyboard.handle(e);
    if (events.length > 0) session.input(events);
    return true;
  }

  input(events: StreamInputEvent[] | RdpInputEvent[]): void {
    if (this.session && events.length > 0) this.session.input(events);
  }

  releaseAll(): void {
    const events = this.keyboard.releaseAll();
    this.session?.input(events);
  }

  /** 以键盘方式输入剪贴板文字；不能输入时抛错（文案直接给用户看） */
  async typeText(text: string): Promise<void> {
    if (!this.session) return;
    await this.session.typeText(text);
  }

  /** 和远程同步文字剪贴板：远程桌面设置里开了「与本机共享文字」 */
  get clipboardShared(): boolean {
    return this.deps.rdp.settings().clipboard;
  }

  /** 视图挂上、摘下时给、收回写本机剪贴板的办法 */
  setClipboardWriter(write: StreamClipboardWriter | null): void {
    this.writeClipboard = write;
  }

  /**
   * 视图读到了本机剪贴板（挂上时读一次，之后画面得到焦点时读）；读不到传 null。同标准模式：
   * 第一次读到的当作基准、不推；之后变了才推给远程。没连上时读到的只当基准
   */
  localClipboard(text: string | null): void {
    if (!this.clipboardShared || text === null) return;
    const session = this.session;
    if (!session?.setClipboard) {
      if (!this.clip.hasBaseline) this.clip.localChanged(text);
      return;
    }
    const push = this.clip.localChanged(text);
    if (push !== null) session.setClipboard(push);
  }

  // ---------- 内部 ----------

  private set(patch: Partial<StreamTabState>): void {
    this.state.set((s) => ({ ...s, ...patch }));
  }

  private showNotice(title: string, message: string): void {
    this.set({ notice: { title, message } });
  }

  /** 远程复制了文字：写进本机剪贴板。先记下再写，写失败时退回（见 clipboard-sync.ts） */
  private remoteClipboard(text: string): void {
    const write = this.writeClipboard;
    if (!write || !this.clipboardShared) return;
    this.clip.fromRemote(text);
    let writing: Promise<void>;
    try {
      writing = write(text);
    } catch {
      writing = Promise.reject(new Error('写入剪贴板失败'));
    }
    writing.catch(() => this.clip.remoteWriteFailed(text));
  }

  private async credential(): Promise<string | null> {
    if (!this.deps.secrets.available) return null;
    const c = await this.deps.secrets.get(secretKeys.stream(this.serverId)).catch(() => null);
    // 读不出来的（含旧做法留下的）当作没有凭据
    return c && isEnrolledCredential(this.deps.platform, c) ? c : null;
  }

  private async measureDisplay(): Promise<number | null> {
    const d = await this.deps.platform.localDisplay().catch(() => null);
    if (this.disposed) return null;
    const rate = d && Number.isFinite(d.refreshRate) && d.refreshRate > 0 ? d.refreshRate : null;
    if (rate !== this.get().refreshRate) this.set({ refreshRate: rate });
    return rate;
  }

  private saveSettings(patch: Partial<StreamOptions>): void {
    const settings = normalizeStream({ ...this.get().settings, ...patch });
    this.set({ settings });
    updateStreamSettings(this.serverId, patch);
  }

  private restartIfLive(): void {
    if (!this.active) return;
    const phase = this.get().phase;
    const session = this.session;
    // 在现有的会话上改，不断开
    if (phase === 'live' && session) {
      void this.applyLive(session);
      return;
    }
    if (phase === 'connecting') this.retry();
  }

  private async applyLive(session: StreamSession): Promise<void> {
    const settings = streamSettingsFor(this.serverId);
    const fps = streamFps(settings, this.get().refreshRate);
    try {
      const bitrateKbps = await session.applySettings(streamParams(settings, fps));
      if (this.session === session) this.set({ fps, bitrateKbps });
    } catch {
      // 改不了：照旧重新开始
      if (this.session === session) this.retry();
    }
  }

  private async connect(): Promise<void> {
    const attempt = ++this.attempt;
    const current = () => !this.disposed && this.attempt === attempt && this.active;
    this.connecting?.abort();
    const abort = new AbortController();
    this.connecting = abort;
    const credential = await this.credential();
    if (!current()) return;
    if (credential === null) {
      this.connecting = null;
      this.fail({ reason: 'credential', title: STREAM_TEXT.failTitle, message: STREAM_TEXT.noCredential });
      return;
    }
    // 设置、刷新率每次连接时现取：换了屏幕、改了设置，下次连接生效
    const settings = streamSettingsFor(this.serverId);
    const refreshRate = await this.measureDisplay();
    if (!current()) return;
    const fps = streamFps(settings, refreshRate);
    const rdp = this.deps.rdp.settings();
    this.keyboard.setCmdAsCtrl(rdp.cmdAsCtrl);
    this.set({ settings, fps });
    try {
      const session = await this.deps.platform.connect(
        {
          host: this.deps.info().host,
          credential,
          ...streamParams(settings, fps),
          audio: rdp.audio === 'local',
          lockOnDisconnect: settings.lockOnDisconnect,
          clipboard: rdp.clipboard,
          signal: abort.signal,
        },
        this.handlers(attempt),
      );
      if (this.connecting === abort) this.connecting = null;
      if (!current()) {
        session.close();
        return;
      }
      this.onConnected(session);
    } catch (err) {
      if (this.connecting === abort) this.connecting = null;
      if (!current()) return;
      this.onConnectError(err);
    }
  }

  private onConnected(session: StreamSession): void {
    this.session = session;
    this.stopRecover();
    this.keyboard.releaseAll();
    if (this.view) session.setView(this.view);
    this.enroll.settled();
    this.set({
      phase: 'live',
      waiting: null,
      remoteControl: typeof session.setRemoteDisplay === 'function',
      remote: null,
      recovering: null,
      failure: null,
      width: session.width,
      height: session.height,
      ...this.remoteDisplayPatch(session.width, session.height),
      bitrateKbps: session.bitrateKbps,
    });
    this.deps.update({ status: 'connected', error: null, cancelled: false });
    this.syncStats();
    void this.initRemote(session);
  }

  /**
   * 能改显示器的会话：连上后读一次那台显示器的现状，缩放、分辨率和设置里的不同就改过去（断开后由高性能组件还原）。
   * 读不到、改不了时保持原样
   */
  private async initRemote(session: StreamSession): Promise<void> {
    if (!session.remoteDisplay && !session.setRemoteDisplay) return;
    try {
      let d = session.remoteDisplay ? await session.remoteDisplay() : null;
      if (this.session !== session) return;
      const s = this.get().settings;
      const change: StreamRemoteDisplayChange = {};
      if (!d || d.scale !== s.scale) change.scale = s.scale;
      if (s.resolution === 'fixed' && (!d || d.width !== s.width || d.height !== s.height)) change.resolution = { width: s.width, height: s.height };
      if (s.resolution === 'display' && d && (d.width !== d.native.width || d.height !== d.native.height)) change.resolution = null;
      if (session.setRemoteDisplay && (change.scale !== undefined || change.resolution !== undefined)) d = await session.setRemoteDisplay(change);
      if (this.session === session && d) this.set({ remote: d, remoteDisplay: d.native });
    } catch {
      // 读不到、改不了：画面照常，菜单里显示设置里的值
    }
  }

  /** 连着改那台显示器（缩放、分辨率）；改不了时保持原样，不重连 */
  private async applyRemote(session: StreamSession, change: StreamRemoteDisplayChange): Promise<void> {
    try {
      const d = await session.setRemoteDisplay!(change);
      if (this.session === session) this.set({ remote: d, remoteDisplay: d.native });
    } catch {
      // 改不了：保持原样
    }
  }

  /** 分辨率与远程显示器相同时，画面多大远程显示器就多大 */
  private remoteDisplayPatch(width: number, height: number): Partial<StreamTabState> {
    return this.get().settings.resolution === 'display' && width > 0 && height > 0 ? { remoteDisplay: { width, height } } : {};
  }

  private onConnectError(err: unknown): void {
    const reason: StreamErrorReason = err instanceof StreamError ? err.reason : 'other';
    const versions = err instanceof StreamError ? err.versions : null;
    // 授权被撤销、对方身份变了、版本不一致，交给登记流程（重新验证、提示更新）。恢复期间遇到也一样，等下去没有用
    if (reason === 'revoked') this.enroll.revoked();
    else if (reason === 'hostChanged') this.enroll.hostChanged();
    else if (reason === 'mismatch') this.enroll.mismatch(versions);
    const message = err instanceof Error ? err.message : String(err);
    // 恢复期间连不上（组件还在重启、网络还没好）：接着等，直到 90 秒；记下最近一次的原因
    if (this.get().phase === 'recovering' && (reason === 'unreachable' || reason === 'other')) {
      if (message) this.set({ recoverMessage: message });
      this.scheduleRecover();
      return;
    }
    this.fail(failureOf(reason, message, this.deps.info().name, versions));
  }

  /** 失败写在画面中间的卡片上（设计稿 8.4b、8.4c），不弹说明框 */
  private fail(failure: StreamFailure): void {
    this.stopRecover();
    this.enroll.settled();
    this.set({ phase: 'failed', waiting: null, failure, recovering: null, recoverMessage: null });
    this.deps.update({ status: 'error', error: failure.message });
  }

  private handlers(attempt: number): StreamHandlers {
    const current = () => !this.disposed && this.attempt === attempt;
    // 新的一次连接：指针等新会话报（剪贴板的记录和标准模式一样跨重连保留，基准由视图给）
    this.pointer.set(null);
    return {
      onResized: (width, height) => {
        if (current()) this.set({ width, height, ...this.remoteDisplayPatch(width, height) });
      },
      onPointer: (pointer, scale) => {
        if (current()) this.pointer.set({ pointer, scale: Number.isFinite(scale) && scale > 0 ? scale : 1 });
      },
      onClipboard: (text) => {
        if (current()) this.remoteClipboard(text);
      },
      onExit: (exit) => {
        if (current()) this.onExit(exit);
      },
      onWaiting: (what) => {
        if (current() && this.session === null) this.set({ waiting: what });
      },
    };
  }

  private onExit(exit: StreamExit): void {
    this.session = null;
    this.set({ waiting: null, remoteControl: false, remote: null });
    this.pointer.set(null);
    this.syncStats();
    this.keyboard.releaseAll();
    if (exit.kind === 'closed') {
      this.set({ phase: 'ended' });
      this.deps.update({ status: 'closed', error: null });
      return;
    }
    // 后端说重连也没用（远程计算机上的用户断开了所有连接等）：不自动重连，原因照原样显示
    if (!exit.retry) {
      this.fail({ reason: 'ended', title: STREAM_TEXT.failTitle, message: exit.message ?? STREAM_TEXT.ended });
      return;
    }
    // 网络断了、组件重启：自动重连，写明在等什么
    this.recoverElapsed = 0;
    this.recoverMark = this.deps.now();
    this.set({ phase: 'recovering', recovering: exit.kind, recoverMessage: exit.message });
    this.deps.update({ status: 'connecting', error: null });
    this.scheduleRecover();
  }

  private scheduleRecover(): void {
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
    // 每轮最多算 STREAM_RECOVER_STEP_CAP_MS：Mac 睡眠醒来后至少再试一次
    const now = this.deps.now();
    this.recoverElapsed += Math.min(Math.max(0, now - this.recoverMark), STREAM_RECOVER_STEP_CAP_MS);
    this.recoverMark = now;
    const left = STREAM_RECOVER_MS - this.recoverElapsed;
    if (left <= 0) {
      this.recoverTimer = null;
      const last = this.get().recoverMessage;
      const message = last ? `${STREAM_TEXT.recoverTimeout}最后一次连接失败：${sentence(last)}` : STREAM_TEXT.recoverTimeout;
      this.fail({ reason: 'timeout', title: STREAM_TEXT.failTitle, message });
      return;
    }
    this.recoverTimer = setTimeout(
      () => {
        this.recoverTimer = null;
        // 等的这段也算进去（睡眠时按上限算）
        const t = this.deps.now();
        this.recoverElapsed += Math.min(Math.max(0, t - this.recoverMark), STREAM_RECOVER_STEP_CAP_MS);
        this.recoverMark = t;
        void this.connect();
      },
      Math.min(STREAM_RECOVER_RETRY_MS, left),
    );
  }

  private stopRecover(): void {
    if (this.recoverTimer) clearTimeout(this.recoverTimer);
    this.recoverTimer = null;
  }

  /** 不要这次会话了：作废回调、放弃正在进行的连接、关掉会话、不再等恢复 */
  private abandon(): void {
    this.attempt++;
    this.stopRecover();
    this.connecting?.abort();
    this.connecting = null;
    const session = this.session;
    this.session = null;
    const st = this.get();
    if (st.waiting || st.remoteControl || st.remote) this.set({ waiting: null, remoteControl: false, remote: null });
    this.pointer.set(null);
    this.syncStats();
    if (session) {
      session.input(this.keyboard.releaseAll());
      session.close();
    }
  }

  /** 有画面、视图看得见时每秒取一次；其他时候停掉、清空 */
  private syncStats(): void {
    const session = this.session;
    if (this.statsTimer) clearInterval(this.statsTimer);
    this.statsTimer = null;
    this.sample = null;
    this.rates.set(null);
    if (!session || !this.view?.visible) return;
    const take = () => {
      session.stats().then(
        (s) => {
          if (this.session !== session || !this.statsTimer) return;
          const next = { bytes: s.bytes, frames: s.frames, at: this.deps.now() };
          const prev = this.sample;
          this.sample = next;
          const secs = prev ? (next.at - prev.at) / 1000 : 0;
          if (!prev || !(secs > 0) || next.frames < prev.frames || next.bytes < prev.bytes) return;
          this.rates.set({
            fps: Math.round((next.frames - prev.frames) / secs),
            down: (next.bytes - prev.bytes) / secs,
            latencyMs: s.latencyMs,
            video: false,
          });
        },
        () => {},
      );
    };
    this.statsTimer = setInterval(take, RDP_STATS_INTERVAL_MS);
    take();
  }
}

/** 连接参数、连着改设置时交给后端的画质：与远程显示器相同时不给大小，后端按那台显示器现在的大小 */
export function streamParams(settings: StreamOptions, fps: number): StreamSettings {
  return {
    width: settings.resolution === 'fixed' ? settings.width : null,
    height: settings.resolution === 'fixed' ? settings.height : null,
    fps,
    bitrateKbps: streamBitrateKbps(settings),
  };
}

/**
 * 进不去高性能模式时画面中间卡片的文字（设计稿 8.4b、8.4c、8.3e）。原因查实了才写成原因：后端给了具体原因的照原样显示。
 * 下一步做什么（重新验证、更新）由登记流程（enroll.ts 的 revoked、hostChanged、mismatch 状态）和 stream-text.ts 的 streamOverlay 给
 */
export function failureOf(reason: StreamErrorReason, message: string, name: string, versions: StreamVersions | null = null): StreamFailure {
  const pc = `「${name}」`;
  switch (reason) {
    case 'revoked':
      return { reason, title: '需要重新验证', message: `${pc}不再信任本机：可能已在该计算机上撤销授权，或重新安装了高性能组件。` };
    case 'hostChanged':
      return { reason, title: '需要重新验证', message: `${pc}的身份与首次验证时不一致：可能重新安装了高性能组件，也可能有其他设备冒充该计算机。` };
    case 'mismatch':
      return {
        reason,
        title: '需要更新高性能组件',
        message: versions?.host
          ? `${pc}上的高性能组件版本（${versions.host}）与 EverShell 不一致（需要 ${versions.ours}），请更新后再使用高性能模式。`
          : `${pc}上的高性能组件版本与 EverShell 不一致，请更新后再使用高性能模式。`,
      };
    case 'unreachable':
      return { reason, title: `无法连接到${pc}`, message: '未收到高性能组件的响应。该计算机可能已关机或未联网，也可能高性能组件未运行。' };
    case 'busy':
      return { reason, title: STREAM_TEXT.failTitle, message: STREAM_TEXT.busy };
    default:
      return { reason, title: `无法连接到${pc}`, message };
  }
}
