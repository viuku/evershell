import { secretKeys } from '../core/connect';
import { DEFAULT_ADVANCED, DEFAULT_RDP, DEFAULT_RDP_PORT, DEFAULT_STREAM, hostsStore, type ServerRecord, type StreamOptions } from '../core/hosts-store';
import {
  STREAM_HOST_PORT,
  StreamEnrollError,
  StreamError,
  type LocalDisplay,
  type StreamEnrollRequest,
  type StreamHostJob,
  type StreamHostProbe,
  type StreamHostStep,
  type StreamRemoteDisplay,
  type StreamRemoteDisplayChange,
  type StreamConnectOptions,
  type StreamHandlers,
  type StreamInputEvent,
  type StreamCredentialInfo,
  type StreamPlatform,
  type StreamPointer,
  type StreamSettings,
  type StreamSession,
  type StreamStats,
  type StreamVia,
  type StreamViewRect,
} from '../types';
import { MOCK_RDP_PASSWORD, MOCK_RDP_USER } from './mock-rdp';

// 假的高性能模式，网页端 ?mock 预览用（docs/handbook/quality.md「?mock 里能看到的情况」）。
// 真后端把视频画在网页下面的原生图层上；这里在 body 最底层（z-index -1）放一块 canvas 按 setView 给的位置画会动的假画面，
// 网页那块必须透明才看得见，正好验证「祖先元素透明」那套样式。
// 流程（探测、用 Windows 账户验证、按凭据连接，core/stream/enroll.ts；界面见设计稿第 8 节）按主机名里的词触发（可以组合）：
// - 主机名里没有「hp-」的（假远程桌面那几台）：探测报 absent，单击「高性能」出安装框
// - enrolled（演示连接预置了凭据，直接连）；fresh 已装未验证（用保存的密码自动验证成功后连接）；
// - badpw 保存的密码不正确（验证报 denied，输入别的密码后成功）；notallowed 账户不允许远程登录（换一个用户名后成功）；
// - ratelimit 被限速（第一次验证报 30 秒后重试，30 秒后成功）；nosupport 端口上不是我们的高性能组件（探测报 other）；
// - mismatch 版本不一致（验证报 mismatch，组件 0.0.9；「更新」后一致）；absent 没装高性能组件（探测报 absent；「在远程桌面中安装」
//   走完启动安装程序、等「用户账户控制」、安装三步后装好；「获取安装包…」约 8 秒后算作在那台电脑上装好了）；
// - deny 安装时在「用户账户控制」里选了「否」；gone 主机不可达；full 已授权的设备已达上限；unavail 暂时无法完成验证；
// - revoked 预置了凭据，但那台电脑已撤销本机（连接报 revoked，重新验证后能连）；rekey 连接报对方身份变了（重新验证后能连；
//   不用 changed，假远程桌面拿它看证书改变）；down 连接时高性能组件没有响应；oldhost 连接时版本不一致（「更新」后能连）；
// - slow 连上后约 3 秒才来第一帧（看「正在等待画面…」）；relink 每次连上 4 秒后断线（自动重连）；kicked 连上 4 秒后
//   远程计算机上的用户断开了所有连接（不自动重连）；noscale 会话不能改那台显示器（「画面」菜单里缩放一组是灰的）；
// - nofiles 旧版高性能组件，不能粘贴本机复制的文件（其余的连上以后稍等一会儿报能；网页端没有平台剪贴板，只在测试里看得出）；
// - 从连着的远程桌面切过去时先交接会话（docs/specs/stream-handover.md），约 1 秒后交接成功，远程桌面由对方断开；
//   refuse 被拒绝，退回输密码的流程：假画面的方块上写「登录界面」；
// - legacy：保险箱里是 2026-12-19 以前的旧做法留下的凭据，读不出来，当作没有凭据（单击「高性能」重新验证）。
// 连上以后：指针由本机画（假画面不画指针）：在白色方块上是手形、在任务栏上是文本光标、在左上角「游戏区」里藏起来，其余是箭头；
// 在画面里按 ⌘C（Ctrl+C）假装远程复制了一段文字（开了「与本机共享剪贴板」时写进本机剪贴板），按 ⇧⌘C（Ctrl+Shift+C）假装
// 远程复制了一张图片（只报「已写进本机剪贴板」，网页端不真写）；本机复制的文字、图片（平台能读图片时）显示在任务栏上；
// 「画面」菜单里改画质、帧率、分辨率不断开（假画面任务栏上的帧率、大小跟着变），改缩放后假画面里的方块、文字跟着变大。
// 凭据是一段 JSON：{"mock":2,"engine":"airhand","account":…,"enrolledAt":…,"hostVersion":…}。测试跑在 Node 里，没有 document 时不画。

/** 假的远程分辨率 */
export const MOCK_STREAM_WIDTH = 2560;
export const MOCK_STREAM_HEIGHT = 1440;

class Cancelled extends Error {}

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) return reject(new Cancelled('操作已取消'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Cancelled('操作已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

const has = (host: string, word: string) => host.toLowerCase().includes(word);

/** 假高性能组件的版本，和本机一样 */
export const MOCK_HOST_VERSION = '0.1.0';
/** ratelimit：要等多少秒 */
export const MOCK_RATE_LIMIT_SECS = 30;
/** 「获取安装包…」以后多久算作那台电脑装好了 */
export const MOCK_PACKAGE_INSTALL_MS = 8000;
/** slow：连上后多久来第一帧 */
export const MOCK_SLOW_FIRST_FRAME_MS = 3000;
/** relink、kicked：连上后多久断开 */
export const MOCK_DROP_AFTER_MS = 4000;
/** 假安装包存在哪 */
export const MOCK_INSTALLER_PATH = '~/Downloads/EverShellHostSetup.exe';
/** 假远程显示器可选的缩放 */
const MOCK_SCALES = [100, 125, 150, 175, 200];
/** 「自动」画质的码率上限（同 stream/airhand.rs 的 DEFAULT_BITRATE_KBPS） */
const MOCK_DEFAULT_KBPS = 30_000;

/** 假凭据 */
export function mockEnrolledCredential(account: string, enrolledAt = 0): string {
  return JSON.stringify({ mock: 2, engine: 'airhand', account, enrolledAt, hostVersion: MOCK_HOST_VERSION });
}

/** 2026-12-19 以前的旧做法留下的假凭据（读不出来） */
export function mockLegacyCredential(): string {
  return JSON.stringify({ mock: 1, ours: true, paired: true, admin: true });
}

function parseEnrolled(c: string): StreamCredentialInfo | null {
  try {
    const v = JSON.parse(c) as { mock?: number; engine?: string; account?: unknown; enrolledAt?: unknown; hostVersion?: unknown };
    if (!v || v.mock !== 2 || v.engine !== 'airhand' || typeof v.account !== 'string') return null;
    return {
      account: v.account,
      enrolledAt: typeof v.enrolledAt === 'number' ? v.enrolledAt : 0,
      hostVersion: typeof v.hostVersion === 'string' ? v.hostVersion : MOCK_HOST_VERSION,
      port: STREAM_HOST_PORT,
    };
  } catch {
    return null;
  }
}

export interface MockStreamOptions {
  /** 每一步等多久（毫秒）；测试里设成 0 */
  stepMs?: number;
  /** 连接要多久 */
  connectMs?: number;
  now?: () => number;
  /** 本机显示器 */
  display?: LocalDisplay;
  /** 交接成功时断开那条假远程桌面（ref 是 RdpSession.ref） */
  takenOver?: (ref: string) => void;
}

export function createMockStream(opts: MockStreamOptions = {}): StreamPlatform & { readonly live: number } {
  const step = opts.stepMs ?? 1200;
  const connectMs = opts.connectMs ?? 1200;
  const now = opts.now ?? Date.now;
  const displayListeners = new Set<() => void>();
  let live = 0;
  /** 重新验证过的主机（revoked、rekey 的不再报） */
  const reenrolled = new Set<string>();
  /** ratelimit 的主机到什么时候能再验证 */
  const limitedUntil = new Map<string, number>();
  /** 经远程桌面装好、更新过、卸载了的主机 */
  const installed = new Set<string>();
  const updated = new Set<string>();
  const uninstalled = new Set<string>();
  /** 最近一次交接被拒绝的主机：进去看到的是登录界面 */
  const atLogin = new Set<string>();
  /** 最近一次「获取安装包…」的时刻（之后 MOCK_PACKAGE_INSTALL_MS 算作装好了；只有一份，不分主机） */
  let packageSavedAt: number | null = null;
  /** 那台电脑上现在有没有高性能组件 */
  const present = (key: string) =>
    has(key, 'hp-') &&
    !uninstalled.has(key) &&
    (!has(key, 'absent') || installed.has(key) || (packageSavedAt !== null && now() - packageSavedAt >= MOCK_PACKAGE_INSTALL_MS));

  return {
    get live() {
      return live;
    },
    async localDisplay(): Promise<LocalDisplay> {
      if (opts.display) return opts.display;
      const dpr = typeof window === 'undefined' ? 2 : window.devicePixelRatio || 1;
      const w = typeof window === 'undefined' ? 1512 : window.screen.width;
      const h = typeof window === 'undefined' ? 982 : window.screen.height;
      return { refreshRate: 120, width: Math.round(w * dpr), height: Math.round(h * dpr) };
    },
    onLocalDisplayChange(cb) {
      displayListeners.add(cb);
      return () => void displayListeners.delete(cb);
    },
    async probeHost(host: string, _port: number, _reachPort: number, signal?: AbortSignal): Promise<StreamHostProbe> {
      await wait(step / 2, signal);
      const key = host.toLowerCase();
      if (has(key, 'gone')) return 'unreachable';
      if (!present(key)) return 'absent';
      if (has(key, 'nosupport')) return 'other';
      return 'present';
    },
    hostVersion: MOCK_HOST_VERSION,
    async hostJob(host: string, _via: StreamVia, job: StreamHostJob, handlers: { onStep(step: StreamHostStep): void }, signal?: AbortSignal): Promise<void> {
      const key = host.toLowerCase();
      const steps: StreamHostStep[] = ['launch', 'confirm', 'install'];
      try {
        for (const st of steps) {
          handlers.onStep(st);
          await wait(st === 'confirm' ? step * 1.5 : step, signal);
          if (st === 'confirm' && has(key, 'deny')) throw new Error('已在「用户账户控制」中取消，未做任何更改。');
        }
      } catch (e) {
        if (e instanceof Cancelled) throw new Error('已取消。');
        throw e;
      }
      if (job === 'uninstall') {
        uninstalled.add(key);
        installed.delete(key);
        return;
      }
      uninstalled.delete(key);
      installed.add(key);
      if (job === 'update') updated.add(key);
    },
    async saveInstaller(signal?: AbortSignal): Promise<string> {
      await wait(step / 3, signal);
      packageSavedAt = now();
      return MOCK_INSTALLER_PATH;
    },
    async revokeSelf(host: string): Promise<void> {
      await wait(step / 3);
      reenrolled.delete(host.toLowerCase());
    },
    async handOver(host: string, via: StreamVia, _credential: string, signal?: AbortSignal): Promise<boolean> {
      const key = host.toLowerCase();
      try {
        await wait(step, signal);
      } catch {
        return false;
      }
      if (!present(key) || has(key, 'refuse')) {
        atLogin.add(key);
        return false;
      }
      atLogin.delete(key);
      opts.takenOver?.(via.ref);
      return true;
    },
    async enroll(req: StreamEnrollRequest, _existing: string | null, signal?: AbortSignal): Promise<string> {
      try {
        await wait(step, signal);
      } catch {
        throw new StreamEnrollError('cancelled');
      }
      const key = req.host.toLowerCase();
      if (!req.password) throw new StreamEnrollError('denied');
      if (has(key, 'nosupport')) throw new StreamEnrollError('notSupported');
      if (!present(key)) throw new StreamEnrollError('unreachable');
      if (has(key, 'mismatch') && !updated.has(key)) throw new StreamEnrollError('mismatch', null, { host: '0.0.9', ours: MOCK_HOST_VERSION });
      if (has(key, 'full')) throw new StreamEnrollError('full');
      if (has(key, 'unavail')) throw new StreamEnrollError('unavailable');
      if (has(key, 'badpw') && req.password === MOCK_RDP_PASSWORD) throw new StreamEnrollError('denied');
      if (has(key, 'notallowed') && req.user === MOCK_RDP_USER) throw new StreamEnrollError('notAllowed');
      if (has(key, 'ratelimit')) {
        const until = limitedUntil.get(key);
        if (until === undefined) limitedUntil.set(key, now() + MOCK_RATE_LIMIT_SECS * 1000);
        if (until === undefined || until > now()) {
          throw new StreamEnrollError('rateLimited', Math.max(1, Math.ceil(((until ?? now() + MOCK_RATE_LIMIT_SECS * 1000) - now()) / 1000)));
        }
      }
      reenrolled.add(key);
      const account = req.domain ? `${req.domain}\\${req.user}` : req.user;
      return mockEnrolledCredential(account, now());
    },
    describeCredential: parseEnrolled,
    async connect(o: StreamConnectOptions, handlers: StreamHandlers): Promise<StreamSession> {
      await wait(connectMs, o.signal);
      const key = o.host.toLowerCase();
      // 授权被撤销、不可达时报错；连上前报「在等第一帧」
      if (!parseEnrolled(o.credential)) throw new StreamError('revoked', '尚未授权本机使用该计算机的高性能模式，需要重新验证');
      if (has(key, 'revoked') && !reenrolled.has(key)) throw new StreamError('revoked', '远程计算机已撤销本机的授权，需要重新验证');
      if (has(key, 'rekey') && !reenrolled.has(key)) throw new StreamError('hostChanged', '远程计算机的身份已改变，需要重新验证');
      if (has(key, 'gone') || has(key, 'down') || uninstalled.has(key)) throw new StreamError('unreachable', '无法连接远程计算机上的高性能组件');
      if (has(key, 'oldhost') && !updated.has(key)) throw new StreamError('mismatch', '远程计算机上的高性能组件与本机版本不一致，请更新后重试', { host: '0.0.9', ours: MOCK_HOST_VERSION });
      if (live > 0) throw new StreamError('busy', '同一时间仅支持一个高性能会话');
      handlers.onWaiting?.('firstFrame');
      await wait(has(key, 'slow') ? MOCK_SLOW_FIRST_FRAME_MS : connectMs / 2, o.signal);
      const session = new MockStreamSession(
        o,
        handlers,
        () => {
          live--;
        },
        atLogin.has(key),
      );
      live++;
      // 同真后端：连上以后问过对方才知道
      session.later(step / 4, () => handlers.onClipboardFiles?.(!has(key, 'nofiles')));
      if (has(key, 'relink')) session.later(MOCK_DROP_AFTER_MS, () => session.end({ kind: 'network', message: '远程计算机长时间无响应', retry: true }));
      if (has(key, 'kicked')) session.later(MOCK_DROP_AFTER_MS, () => session.end({ kind: 'host', message: '远程计算机上的用户已断开所有连接', retry: false }));
      return session;
    },
  };
}

/** 来回跑的方块的边长、左上角「游戏区」的边长（远程画面的像素） */
const BOX = 220;
const GAME_AREA = 360;

type MockCursor = 'arrow' | 'hand' | 'text' | 'hidden';

/** 假的远程指针图像（32 × 32，RGBA）：箭头、手形（圆点）、文本光标 */
export function mockPointer(kind: MockCursor): StreamPointer {
  if (kind === 'hidden') return { kind: 'hidden' };
  const size = 32;
  const rgba = new Uint8ClampedArray(size * size * 4);
  const put = (x: number, y: number, v: number) => {
    if (x < 0 || y < 0 || x >= size || y >= size) return;
    const i = (y * size + x) * 4;
    rgba[i] = v;
    rgba[i + 1] = v;
    rgba[i + 2] = v;
    rgba[i + 3] = 255;
  };
  let hot = { x: 0, y: 0 };
  if (kind === 'arrow') {
    // 左上角的三角形：白边黑心
    for (let y = 0; y < 22; y++) for (let x = 0; x <= y * 0.6; x++) put(x, y, x === 0 || x >= y * 0.6 - 1 || y === 21 ? 255 : 0);
  } else if (kind === 'hand') {
    // 实心圆点：白边黑心，热点在中间
    for (let y = 0; y < size; y++)
      for (let x = 0; x < size; x++) {
        const d = Math.hypot(x - 15.5, y - 15.5);
        if (d <= 11) put(x, y, d > 9 ? 255 : 0);
      }
    hot = { x: 16, y: 16 };
  } else {
    // 「I」形：竖线加上下两横
    for (let y = 4; y < 28; y++) for (let x = 14; x < 18; x++) put(x, y, x === 14 || x === 17 ? 255 : 0);
    for (const y of [3, 4, 27, 28]) for (let x = 9; x < 23; x++) put(x, y, y === 3 || y === 28 ? 255 : 0);
    hot = { x: 16, y: 16 };
  }
  return { kind: 'bitmap', w: size, h: size, hotX: hot.x, hotY: hot.y, rgba };
}

/** 一路假会话：按 setView 的位置在网页最底层画会动的画面 */
class MockStreamSession implements StreamSession {
  /** 要了多大就给多大；没要时是假远程显示器的大小。连着改画质、改那台显示器的分辨率时会变 */
  width: number;
  height: number;
  bitrateKbps: number;
  /** 那台显示器的缩放、分辨率（noscale 的没有） */
  readonly remoteDisplay?: () => Promise<StreamRemoteDisplay>;
  readonly setRemoteDisplay?: (change: StreamRemoteDisplayChange) => Promise<StreamRemoteDisplay>;
  /** 那台显示器现在的缩放（百分比）：假画面里的方块、文字按它放大 */
  private scale = 100;
  private fps: number;
  readonly setClipboard?: (text: string) => void;
  readonly sendClipboardImage?: (token: number) => Promise<void>;
  readonly sendClipboardFiles?: (token: number) => Promise<void>;
  readonly clearClipboardFiles?: () => void;
  readonly receiveClipboardImages?: (on: boolean) => void;
  readonly stopClipboard?: () => void;
  /** 界面要不要远程复制的图片；关掉共享以后两样都不同步 */
  private images = false;
  private sharing: boolean;
  /** 本机发过来的图片凭据（测试看） */
  readonly sentImages: number[] = [];
  /** 本机公告着的文件的凭据 */
  private offeredFiles: number | null = null;
  private readonly started = Date.now();
  /** 最近报给界面的指针、按着的 Ctrl、本机复制过来的文字、假远程复制的次数 */
  private shape: MockCursor | null = null;
  private ctrl = false;
  private shift = false;
  private localText = '';
  private copies = 0;
  private closed = false;
  private timers: ReturnType<typeof setTimeout>[] = [];
  private canvas: HTMLCanvasElement | null = null;
  private raf = 0;
  private frames = 0;
  private rect: StreamViewRect | null = null;
  private pointer: { x: number; y: number };
  private typed = '';
  private clicks: { x: number; y: number }[] = [];

  constructor(
    private readonly opts: StreamConnectOptions,
    private readonly handlers: StreamHandlers,
    private readonly onClose: () => void,
    /** 停在登录界面（交接被拒绝） */
    private readonly atLogin: boolean,
  ) {
    this.width = opts.width ?? MOCK_STREAM_WIDTH;
    this.height = opts.height ?? MOCK_STREAM_HEIGHT;
    this.pointer = { x: this.width / 2, y: this.height / 2 };
    // 同真后端：「自动」是 30 Mbps 上限
    this.bitrateKbps = opts.bitrateKbps ?? MOCK_DEFAULT_KBPS;
    this.fps = opts.fps;
    if (!has(opts.host, 'noscale')) {
      const current = (): StreamRemoteDisplay => ({
        scale: this.scale,
        scales: [...MOCK_SCALES],
        width: this.width,
        height: this.height,
        native: { width: MOCK_STREAM_WIDTH, height: MOCK_STREAM_HEIGHT },
      });
      this.remoteDisplay = async () => {
        if (this.closed) throw new Error('连接已断开');
        return current();
      };
      this.setRemoteDisplay = async (change) => {
        if (this.closed) throw new Error('连接已断开');
        await new Promise((r) => setTimeout(r, 300));
        if (change.scale !== undefined && MOCK_SCALES.includes(change.scale)) this.scale = change.scale;
        if (change.resolution !== undefined) {
          const width = change.resolution?.width ?? MOCK_STREAM_WIDTH;
          const height = change.resolution?.height ?? MOCK_STREAM_HEIGHT;
          if (width !== this.width || height !== this.height) {
            this.width = width;
            this.height = height;
            this.pointer = { x: width / 2, y: height / 2 };
            this.handlers.onResized(width, height);
          }
        }
        return current();
      };
    }
    this.sharing = opts.clipboard === true;
    if (opts.clipboard) {
      this.receiveClipboardImages = (on) => (this.images = on);
      this.stopClipboard = () => {
        this.sharing = false;
        this.offeredFiles = null;
        this.localText = '';
      };
    }
    if (opts.clipboard) this.setClipboard = (text) => (this.localText = text.replace(/\s+/g, ' ').slice(0, 40));
    if (opts.clipboard)
      this.sendClipboardImage = async (token) => {
        if (this.closed) throw new Error('连接已断开');
        this.sentImages.push(token);
        this.localText = `图片 ${token}`;
      };
    if (opts.clipboard) {
      this.sendClipboardFiles = async (token) => {
        if (this.closed) throw new Error('连接已断开');
        this.offeredFiles = token;
        this.localText = `文件 ${token}`;
      };
      this.clearClipboardFiles = () => {
        this.offeredFiles = null;
        this.localText = '';
      };
    }
    this.later(0, () => this.updateCursor());
  }

  /** 连着改画质，不重连 */
  async applySettings(s: StreamSettings): Promise<number> {
    if (this.closed) throw new Error('连接已断开');
    const width = s.width ?? MOCK_STREAM_WIDTH;
    const height = s.height ?? MOCK_STREAM_HEIGHT;
    this.fps = s.fps;
    this.bitrateKbps = s.bitrateKbps ?? MOCK_DEFAULT_KBPS;
    if (width !== this.width || height !== this.height) {
      this.width = width;
      this.height = height;
      this.pointer = { x: width / 2, y: height / 2 };
      this.handlers.onResized(width, height);
    }
    return this.bitrateKbps;
  }

  /** 指针所在的地方决定形状，变了才报 */
  private updateCursor(): void {
    if (this.closed) return;
    const { x, y } = this.pointer;
    const box = this.box((Date.now() - this.started) / 1000);
    const k = this.scale / 100;
    const kind: MockCursor =
      x < GAME_AREA * k && y < GAME_AREA * k
        ? 'hidden'
        : y >= this.height - 64 * k
          ? 'text'
          : x >= box.x && x < box.x + BOX * k && y >= box.y && y < box.y + BOX * k
            ? 'hand'
            : 'arrow';
    if (kind === this.shape) return;
    this.shape = kind;
    this.handlers.onPointer?.(mockPointer(kind), 1);
  }

  /** 来回跑的方块在远程画面上的位置 */
  private box(t: number): { x: number; y: number } {
    const b = BOX * (this.scale / 100);
    return { x: ((Math.sin(t * 1.6) + 1) / 2) * (this.width - b), y: ((Math.cos(t * 1.1) + 1) / 2) * (this.height - b - 120) + 60 };
  }

  later(ms: number, fn: () => void): void {
    this.timers.push(
      setTimeout(() => {
        if (!this.closed) fn();
      }, ms),
    );
  }

  /** 远程计算机结束了会话、网络断了 */
  end(exit: { kind: 'host' | 'network'; message: string | null; retry: boolean }): void {
    if (this.closed) return;
    this.teardown();
    this.handlers.onExit(exit);
  }

  input(events: StreamInputEvent[]): void {
    for (const e of events) {
      if (e.t === 'move' || e.t === 'button') this.pointer = { x: e.x, y: e.y };
      if (e.t === 'moveBy') this.pointer = { x: this.pointer.x + e.dx, y: this.pointer.y + e.dy };
      if (e.t === 'button' && e.down) this.clicks = [...this.clicks.slice(-7), { x: e.x, y: e.y }];
      if (e.t === 'key' && (e.code === 'ControlLeft' || e.code === 'ControlRight')) this.ctrl = e.down;
      if (e.t === 'key' && (e.code === 'ShiftLeft' || e.code === 'ShiftRight')) this.shift = e.down;
      if (e.t === 'key' && e.down && this.ctrl && e.code === 'KeyC') {
        if (this.sharing && this.shift) {
          if (this.images) this.handlers.onClipboardImage?.({ width: 640, height: 480 });
        } else if (this.sharing) this.handlers.onClipboard?.(`远程复制的文字 ${++this.copies}`);
        continue;
      }
      // Ctrl+Shift+V：假装在远程粘贴本机公告的文件，取的时候失败
      if (e.t === 'key' && e.down && this.ctrl && this.shift && e.code === 'KeyV' && this.offeredFiles !== null) {
        this.handlers.onClipboardFileError?.({ name: '会议纪要.docx', reason: 'changed' });
        continue;
      }
      if (e.t === 'key' && e.down) {
        const m = /^Key([A-Z])$|^Digit(\d)$/.exec(e.code);
        if (m) this.typed = (this.typed + (m[1] ?? m[2] ?? '').toLowerCase()).slice(-40);
        else if (e.code === 'Space') this.typed = `${this.typed} `.slice(-40);
        else if (e.code === 'Backspace') this.typed = this.typed.slice(0, -1);
      }
    }
    this.updateCursor();
  }

  async typeText(text: string): Promise<void> {
    if (!text) throw new Error('剪贴板中没有文字');
    if ([...text].length > 1000) throw new Error('剪贴板文字超过 1000 个字符，未输入');
    this.typed = (this.typed + text.replace(/\s+/g, ' ')).slice(-40);
  }

  setView(rect: StreamViewRect): void {
    this.rect = rect;
    if (typeof document === 'undefined' || this.closed) return;
    if (!this.canvas) {
      const c = document.createElement('canvas');
      c.className = 'mock-stream-video';
      c.setAttribute('aria-hidden', 'true');
      Object.assign(c.style, { position: 'fixed', zIndex: '-1', pointerEvents: 'none' });
      document.body.appendChild(c);
      this.canvas = c;
      this.loop();
    }
    const c = this.canvas;
    c.style.display = rect.visible && rect.width > 0 && rect.height > 0 ? 'block' : 'none';
    Object.assign(c.style, { left: `${rect.x}px`, top: `${rect.y}px`, width: `${rect.width}px`, height: `${rect.height}px` });
    const dpr = window.devicePixelRatio || 1;
    const w = Math.max(1, Math.round(rect.width * dpr));
    const h = Math.max(1, Math.round(rect.height * dpr));
    if (c.width !== w) c.width = w;
    if (c.height !== h) c.height = h;
  }

  async stats(): Promise<StreamStats> {
    const secs = (Date.now() - this.started) / 1000;
    const visible = !!this.rect?.visible;
    return {
      bytes: Math.round(secs * (this.bitrateKbps / 8) * 1000 * 0.8),
      frames: visible && typeof document !== 'undefined' ? this.frames : Math.round(secs * this.fps),
      latencyMs: 16,
    };
  }

  close(): void {
    if (this.closed) return;
    this.teardown();
    this.handlers.onExit({ kind: 'closed', message: null, retry: false });
  }

  private teardown(): void {
    this.closed = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers = [];
    if (this.raf) cancelAnimationFrame(this.raf);
    this.canvas?.remove();
    this.canvas = null;
    this.onClose();
  }

  /** 画一帧：渐变背景、来回跑的方块、帧数、最近的点击和打的字，都按远程画面的坐标缩放 */
  private loop = () => {
    const c = this.canvas;
    if (!c || this.closed) return;
    this.raf = requestAnimationFrame(this.loop);
    if (c.style.display === 'none') return;
    const g = c.getContext('2d');
    if (!g) return;
    this.frames++;
    const t = (Date.now() - this.started) / 1000;
    const sx = c.width / this.width;
    const sy = c.height / this.height;
    const grad = g.createLinearGradient(0, 0, c.width, c.height);
    const hue = (t * 12) % 360;
    grad.addColorStop(0, `hsl(${hue}, 45%, 32%)`);
    grad.addColorStop(1, `hsl(${(hue + 60) % 360}, 50%, 18%)`);
    g.fillStyle = grad;
    g.fillRect(0, 0, c.width, c.height);
    // 来回跑的方块：看得出是不是在动、动得顺不顺。那台显示器的缩放越大，方块、文字越大
    const k = this.scale / 100;
    const box = BOX * k;
    const { x, y } = this.box(t);
    g.fillStyle = 'rgba(255,255,255,0.88)';
    g.fillRect(x * sx, y * sy, box * sx, box * sy);
    g.fillStyle = 'rgba(0,0,0,0.75)';
    g.font = `${Math.max(10, 40 * k * sy)}px -apple-system, sans-serif`;
    g.fillText(this.atLogin ? '登录界面' : '假画面', (x + 40 * k) * sx, (y + 120 * k) * sy);
    // 任务栏
    const bar = 64 * k;
    g.fillStyle = 'rgba(20,28,38,0.92)';
    g.fillRect(0, (this.height - bar) * sy, c.width, bar * sy);
    g.fillStyle = '#e8eaf0';
    g.font = `${Math.max(9, 28 * k * sy)}px ui-monospace, monospace`;
    const clip = this.setClipboard ? ` · 本机复制：${this.localText || '无'}` : '';
    const zoom = this.setRemoteDisplay ? ` · 缩放 ${this.scale}%` : '';
    g.fillText(`${this.fps} 帧/秒 · ${this.width} × ${this.height}${zoom} · 第 ${this.frames} 帧 · ${this.typed || '在画面中打字会显示在这里'}${clip}`, 24 * sx, (this.height - 22 * k) * sy);
    for (const p of this.clicks) {
      g.fillStyle = 'rgba(255,200,0,0.9)';
      g.fillRect((p.x - 8) * sx, (p.y - 8) * sy, 16 * sx, 16 * sy);
    }
    // 指针由本机画，画面里不画；左上角是「游戏区」（指针藏起来）
    g.strokeStyle = 'rgba(255,255,255,0.5)';
    g.lineWidth = 2;
    g.strokeRect(2, 2, GAME_AREA * sx, GAME_AREA * sy);
    g.fillStyle = 'rgba(255,255,255,0.8)';
    g.font = `${Math.max(9, 24 * sy)}px -apple-system, sans-serif`;
    g.fillText('游戏区：指针隐藏', 16 * sx, 40 * sy);
    this.updateCursor();
  };
}

/**
 * ?mock 打开时连接清单里预置的高性能模式演示连接（固定 id，已有就不再加）。都是远程桌面连接，除 nopw 外密码已保存。
 * enrolled 的预先放好凭据（已验证，可以直接切换）；legacy 的放旧做法留下的凭据；auto 的勾了「默认启用」
 */
export const MOCK_STREAM_SERVERS: readonly { id: string; name: string; host: string; auto?: boolean; enrolled?: boolean; legacy?: boolean; noPassword?: boolean }[] = [
  { id: 'mock-hp-enrolled', name: 'hp-enrolled（已安装已验证）', host: 'hp-enrolled.lan', enrolled: true },
  { id: 'mock-hp-fresh', name: 'hp-fresh（已安装未验证）', host: 'hp-fresh.lan' },
  { id: 'mock-hp-legacy', name: 'hp-legacy（旧版留下的凭据）', host: 'hp-legacy.lan', legacy: true },
  { id: 'mock-hp-badpw', name: 'hp-badpw（密码不正确）', host: 'hp-badpw.lan' },
  { id: 'mock-hp-notallowed', name: 'hp-notallowed（账户不允许）', host: 'hp-notallowed.lan' },
  { id: 'mock-hp-ratelimit', name: 'hp-ratelimit（被限速）', host: 'hp-ratelimit.lan' },
  { id: 'mock-hp-nosupport', name: 'hp-nosupport（对方不支持）', host: 'hp-nosupport.lan' },
  { id: 'mock-hp-mismatch', name: 'hp-mismatch（版本不一致）', host: 'hp-mismatch.lan' },
  { id: 'mock-hp-absent', name: 'hp-absent（未安装高性能组件）', host: 'hp-absent.lan' },
  { id: 'mock-hp-gone', name: 'hp-gone（主机不可达）', host: 'hp-gone.lan' },
  { id: 'mock-hp-revoked', name: 'hp-revoked（授权已被撤销）', host: 'hp-revoked.lan', enrolled: true },
  { id: 'mock-hp-full', name: 'hp-full（已授权设备已满）', host: 'hp-full.lan' },
  { id: 'mock-hp-unavail', name: 'hp-unavail（暂时无法验证）', host: 'hp-unavail.lan' },
  { id: 'mock-hp-nopw', name: 'hp-nopw（未保存密码）', host: 'hp-nopw.lan', noPassword: true },
  { id: 'mock-hp-deny', name: 'hp-deny（安装时拒绝确认）', host: 'hp-absent-deny.lan' },
  { id: 'mock-hp-rekey', name: 'hp-rekey（身份已改变）', host: 'hp-rekey.lan', enrolled: true },
  { id: 'mock-hp-refuse', name: 'hp-refuse（交接被拒绝）', host: 'hp-refuse.lan', enrolled: true },
  { id: 'mock-hp-relink', name: 'hp-relink（连上后断线）', host: 'hp-relink.lan', enrolled: true },
  { id: 'mock-hp-kicked', name: 'hp-kicked（被对方断开）', host: 'hp-kicked.lan', enrolled: true },
  { id: 'mock-hp-slow', name: 'hp-slow（直接进入，等待画面）', host: 'hp-slow.lan', enrolled: true, auto: true },
  { id: 'mock-hp-down', name: 'hp-down（直接进入，连接失败）', host: 'hp-down.lan', enrolled: true, auto: true },
  { id: 'mock-hp-oldhost', name: 'hp-oldhost（直接进入，版本不一致）', host: 'hp-oldhost.lan', enrolled: true, auto: true },
];

/** 以前的演示连接（编号以它开头）：不在上面清单里的，或主机名不一样的，换成新的 */
const MOCK_STREAM_ID_PREFIX = 'mock-hp';

/** 把 MOCK_STREAM_SERVERS 加进连接清单、密码和凭据存进假保险箱；连接清单只读时不加 */
export function seedMockStreamServers(secrets: { set(id: string, secret: string): Promise<void> }, now: number = Date.now()): void {
  if (hostsStore.readOnly) return;
  const wanted = new Map(MOCK_STREAM_SERVERS.map((s) => [s.id, s]));
  // 去掉以前版本留下的演示连接（旧做法那一批、改过主机名的）
  const stale = (r: ServerRecord) => r.id.startsWith(MOCK_STREAM_ID_PREFIX) && wanted.get(r.id)?.host !== r.host;
  if (hostsStore.get().servers.some(stale)) hostsStore.set((d) => ({ ...d, servers: d.servers.filter((r) => !stale(r)) }));
  const have = new Set(hostsStore.get().servers.map((s) => s.id));
  const add = MOCK_STREAM_SERVERS.filter((s) => !have.has(s.id));
  const records = add.map(
    (s): ServerRecord => ({
      id: s.id,
      parentId: null,
      name: s.name,
      host: s.host,
      port: DEFAULT_RDP_PORT,
      user: MOCK_RDP_USER,
      note: '',
      proto: 'rdp',
      auth: 'password',
      keyId: null,
      keyLabel: null,
      advanced: { ...DEFAULT_ADVANCED },
      forwards: [],
      rdp: { ...DEFAULT_RDP, stream: { ...DEFAULT_STREAM, auto: !!s.auto } satisfies StreamOptions },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      lastConnectedAt: null,
    }),
  );
  if (records.length > 0) hostsStore.set((d) => ({ ...d, servers: [...d.servers, ...records] }));
  // 凭据每次都放：假保险箱不跨页面保存
  for (const s of MOCK_STREAM_SERVERS) {
    if (!have.has(s.id) && !s.noPassword) void secrets.set(secretKeys.password(s.id), MOCK_RDP_PASSWORD).catch(() => {});
    if (s.enrolled) void secrets.set(secretKeys.stream(s.id), mockEnrolledCredential(MOCK_RDP_USER, now)).catch(() => {});
    if (s.legacy) void secrets.set(secretKeys.stream(s.id), mockLegacyCredential()).catch(() => {});
  }
}
