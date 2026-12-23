import { secretKeys } from '../core/connect';
import { DEFAULT_ADVANCED, DEFAULT_RDP, DEFAULT_RDP_PORT, hostsStore, type ServerRecord } from '../core/hosts-store';
import { RDP_CERT_TYPE } from '../core/known-hosts';
import {
  RdpAuthError,
  RdpCertError,
  type RdpConnectOptions,
  type RdpExit,
  type RdpFacts,
  type RdpHandlers,
  type RdpInputEvent,
  type RdpPlatform,
  type RdpSession,
  type RdpStats,
} from '../types';

// 假的远程桌面，网页端 ?mock 预览用：画一张假桌面（蓝色渐变背景、一个标题为「此电脑」的普通窗口、底部任务栏），
// 不仿任何真实系统的界面和标志。约定：
// - 连上时远程分辨率固定 1600 × 900（看缩放）；resize 照办，改完推 onResized 和整幅画面；缩放比例（scale）不管；
// - 证书和真后端一样先校验：第一次连某台抛「未记录」，带 trustOnce 或 knownHosts 里记了这张证书后放行；
//   主机含 changed 时服务器出示另一张证书，抛「已改变」（没记过时给一个已经过去的原到期日，看过期提示），
//   记下新证书后放行；
// - 证书之后才认证：密码为空或 wrong、用户名为空时抛 RdpAuthError；主机含 fail 时网络不通；
// - 主机含 drop：连上 5 秒后像网络断了一样断开（kind 为 network），看自动重连；
// - 单击处画一个小方块；打字显示在「此电脑」窗口里（字母、数字、空格、常用符号、Enter、Backspace）；
//   在假桌面里按 Ctrl+C 把窗口里的文字当成 Windows 那边复制的推给本机，Ctrl+V 粘贴本机推过来的剪贴板；
// - 「以键盘方式输入剪贴板文字」超过 1000 个字符回 tooLong、空的回 empty；不出声音；
// - 标签移到别的窗口（detach / adopt）在本页内模拟，同桌面端：暂停期间画面丢掉，指针、剪贴板、改分辨率、结束这些
//   小消息排着（最多 64 条），接上时按顺序补上，再推一整幅画面。
// 测试跑在 Node 里，没有 canvas，只画色块、不写字。

/** 连上时的远程分辨率 */
export const MOCK_RDP_WIDTH = 1600;
export const MOCK_RDP_HEIGHT = 900;
/** 主机含 drop 时连上多久断开 */
export const MOCK_RDP_DROP_MS = 5000;
/** 主机含 changed、又没记过时，记录里原证书的到期日（已过去） */
const EXPIRED_NOT_AFTER = '2026-06-08';
const NOT_AFTER = '2027-06-09';
/** 和内核一样，「以键盘方式输入剪贴板文字」一次最多这么多个字符 */
const TYPE_TEXT_MAX = 1000;
/** 暂停期间最多排这么多条小消息，同桌面端的出口 */
const PAUSED_MAX = 64;

function wait(ms: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    // 文字同桌面端（src-tauri/src/session.rs 的「连接已取消」）
    if (signal?.aborted) return reject(new Error('连接已取消'));
    const onAbort = () => {
      clearTimeout(timer);
      reject(new Error('连接已取消'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

/** 由种子算出一串像 base64 的字符（43 个，同 SHA-256 无填充的长度），同一个种子每次一样 */
function fakeDigest(seed: string): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let x = 2166136261;
  for (const ch of seed) x = Math.imul(x ^ ch.charCodeAt(0), 16777619);
  let out = '';
  for (let i = 0; i < 43; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out += abc[(x >>> 0) % 64];
  }
  return out;
}

interface MockCert {
  fingerprint: string;
  subject: string;
  notAfter: string;
}

/** 照内核 known::check 的规则对证书记录：主机写成 [host]:port、只认指纹；对不上抛 RdpCertError */
function checkCert(opts: RdpConnectOptions): MockCert {
  const name = `[${opts.host.toLowerCase()}]:${opts.port}`;
  const changed = /changed/i.test(opts.host);
  const fingerprint = `SHA256:${fakeDigest(`${name}#${changed ? 2 : 1}`)}`;
  // Windows 的自签证书上的名字就是计算机名
  const subject = /^[\d.:]+$/.test(opts.host) ? 'DESKTOP-MOCK' : (opts.host.split('.')[0] ?? '').toUpperCase().slice(0, 15);
  const cert = { fingerprint, subject, notAfter: NOT_AFTER };
  let recorded = false;
  let latest: string | null = null;
  for (const line of `${opts.knownHosts}\n${opts.trustOnce ?? ''}`.split('\n')) {
    const [hosts, type, b64, date] = line.trim().split(/\s+/);
    if (type !== RDP_CERT_TYPE || !b64 || hosts?.toLowerCase() !== name) continue;
    if (`SHA256:${b64}` === fingerprint) return cert;
    recorded = true;
    if (date && /^\d{4}-\d{2}-\d{2}$/.test(date) && (latest === null || date > latest)) latest = date;
  }
  if (recorded || changed) {
    throw new RdpCertError({ check: 'changed', ...cert, recordedNotAfter: recorded ? latest : EXPIRED_NOT_AFTER });
  }
  throw new RdpCertError({ check: 'unknown', ...cert, recordedNotAfter: null });
}

// ---------- 画假桌面 ----------

interface Rect {
  x: number;
  y: number;
  w: number;
  h: number;
}

/** 一块 RGBA 画布：浏览器里用 canvas（能写字），Node 里用一段内存（只画色块） */
interface Surface {
  readonly width: number;
  readonly height: number;
  /** color 只用 #rrggbb */
  fill(r: Rect, color: string): void;
  text(s: string, x: number, y: number, color: string, px: number, clip: Rect, align?: 'left' | 'right'): void;
  read(r: Rect): Uint8ClampedArray<ArrayBuffer>;
}

class CanvasSurface implements Surface {
  constructor(
    private readonly ctx: OffscreenCanvasRenderingContext2D,
    readonly width: number,
    readonly height: number,
  ) {}

  fill(r: Rect, color: string): void {
    this.ctx.fillStyle = color;
    this.ctx.fillRect(r.x, r.y, r.w, r.h);
  }

  text(s: string, x: number, y: number, color: string, px: number, clip: Rect, align: 'left' | 'right' = 'left'): void {
    const c = this.ctx;
    c.save();
    c.beginPath();
    c.rect(clip.x, clip.y, clip.w, clip.h);
    c.clip();
    c.fillStyle = color;
    c.font = `${px}px system-ui, sans-serif`;
    c.textBaseline = 'middle';
    c.textAlign = align;
    c.fillText(s, x, y);
    c.restore();
  }

  read(r: Rect): Uint8ClampedArray<ArrayBuffer> {
    return this.ctx.getImageData(r.x, r.y, r.w, r.h).data;
  }
}

class BufferSurface implements Surface {
  private readonly px: Uint8ClampedArray<ArrayBuffer>;

  constructor(
    readonly width: number,
    readonly height: number,
  ) {
    this.px = new Uint8ClampedArray(width * height * 4);
  }

  fill(r: Rect, color: string): void {
    const v = parseInt(color.slice(1), 16);
    const [cr, cg, cb] = [(v >> 16) & 255, (v >> 8) & 255, v & 255];
    const x0 = Math.max(0, r.x);
    const x1 = Math.min(this.width, r.x + r.w);
    for (let y = Math.max(0, r.y); y < Math.min(this.height, r.y + r.h); y++) {
      for (let x = x0; x < x1; x++) {
        const i = (y * this.width + x) * 4;
        this.px[i] = cr;
        this.px[i + 1] = cg;
        this.px[i + 2] = cb;
        this.px[i + 3] = 255;
      }
    }
  }

  text(): void {}

  read(r: Rect): Uint8ClampedArray<ArrayBuffer> {
    const out = new Uint8ClampedArray(r.w * r.h * 4);
    for (let row = 0; row < r.h; row++) {
      const start = ((r.y + row) * this.width + r.x) * 4;
      out.set(this.px.subarray(start, start + r.w * 4), row * r.w * 4);
    }
    return out;
  }
}

function createSurface(width: number, height: number): Surface {
  const ctx = typeof OffscreenCanvas === 'undefined' ? null : new OffscreenCanvas(width, height).getContext('2d');
  return ctx ? new CanvasSurface(ctx, width, height) : new BufferSurface(width, height);
}

function mix(a: string, b: string, t: number): string {
  const [x, y] = [parseInt(a.slice(1), 16), parseInt(b.slice(1), 16)];
  const ch = (shift: number) => Math.round(((x >> shift) & 255) * (1 - t) + ((y >> shift) & 255) * t);
  return `#${((ch(16) << 16) | (ch(8) << 8) | ch(0)).toString(16).padStart(6, '0')}`;
}

const TASKBAR_H = 44;
const TITLE_H = 34;
const LINE_H = 22;
const MARK = 10;

class FakeDesktop {
  readonly surface: Surface;

  constructor(
    readonly width: number,
    readonly height: number,
    private readonly marks: { x: number; y: number }[],
  ) {
    this.surface = createSurface(width, height);
  }

  get full(): Rect {
    return { x: 0, y: 0, w: this.width, h: this.height };
  }

  /** 「此电脑」窗口，按画面大小摆在左上方 */
  get window(): Rect {
    const w = Math.max(160, Math.min(720, this.width - 80));
    const h = Math.max(100, Math.min(440, this.height - TASKBAR_H - 80));
    return { x: Math.min(Math.round(this.width * 0.16), this.width - w), y: Math.round(this.height * 0.12), w, h };
  }

  get body(): Rect {
    const win = this.window;
    return { x: win.x + 1, y: win.y + TITLE_H + 1, w: win.w - 2, h: win.h - TITLE_H - 2 };
  }

  paintAll(text: string): void {
    const s = this.surface;
    const deskH = this.height - TASKBAR_H;
    for (let y = 0; y < deskH; y++) s.fill({ x: 0, y, w: this.width, h: 1 }, mix('#173e7a', '#5b9be0', y / deskH));
    const bar = { x: 0, y: deskH, w: this.width, h: TASKBAR_H };
    s.fill(bar, '#1d2530');
    const now = new Date();
    const clock = `${String(now.getHours()).padStart(2, '0')}:${String(now.getMinutes()).padStart(2, '0')}`;
    s.text(clock, this.width - 16, deskH + TASKBAR_H / 2, '#e6e9ee', 13, bar, 'right');
    const win = this.window;
    s.fill(win, '#aab4c0');
    const title = { x: win.x + 1, y: win.y + 1, w: win.w - 2, h: TITLE_H - 1 };
    s.fill(title, '#eef1f4');
    s.fill({ x: win.x + 1, y: win.y + TITLE_H, w: win.w - 2, h: 1 }, '#d5dbe2');
    s.text('此电脑', title.x + 14, title.y + title.h / 2, '#1f2328', 13, title);
    this.paintBody(text);
    for (const m of this.marks) this.paintMark(m.x, m.y);
  }

  /** 重画窗口里的文字，返回要推给界面的区域 */
  paintBody(text: string): Rect {
    const body = this.body;
    this.surface.fill(body, '#ffffff');
    const lines = text.split('\n');
    const fit = Math.max(1, Math.floor((body.h - 16) / LINE_H));
    lines.slice(-fit).forEach((line, i) => {
      this.surface.text(line, body.x + 16, body.y + 8 + LINE_H * (i + 0.5), '#1f2328', 15, body);
    });
    // 落在窗口里的方块也要重画
    for (const m of this.marks) this.paintMark(m.x, m.y);
    return body;
  }

  /** 单击处的小方块，返回它占的区域 */
  paintMark(x: number, y: number): Rect {
    const r = {
      x: Math.max(0, Math.min(this.width - MARK, x - MARK / 2)),
      y: Math.max(0, Math.min(this.height - MARK, y - MARK / 2)),
      w: MARK,
      h: MARK,
    };
    this.surface.fill(r, '#f59e0b');
    return r;
  }
}

/** 字母、数字、空格和常用符号（不按 Shift 时的那个），其余按键不出字 */
const KEY_CHARS: Record<string, string> = {
  Space: ' ',
  Minus: '-',
  Equal: '=',
  Comma: ',',
  Period: '.',
  Slash: '/',
  Semicolon: ';',
  Quote: "'",
  BracketLeft: '[',
  BracketRight: ']',
  Backslash: '\\',
  Backquote: '`',
};

function keyChar(code: string, upper: boolean): string | null {
  const letter = /^Key([A-Z])$/.exec(code)?.[1];
  if (letter) return upper ? letter : letter.toLowerCase();
  const digit = /^(?:Digit|Numpad)(\d)$/.exec(code)?.[1];
  if (digit) return digit;
  return KEY_CHARS[code] ?? null;
}

/** 窗口里最多留这么多个字（只为了不无限长） */
const TEXT_MAX = 4000;

/** 假会话的平台编号（RdpSession.ref），每连一次换一个 */
let mockRdpSeq = 0;

class MockRdpSession implements RdpSession {
  readonly ref = `mock-rdp-${++mockRdpSeq}`;
  readonly fingerprint: string;
  readonly subject: string;
  readonly notAfter: string | null;
  readonly tlsVersion = 'TLS 1.3';
  readonly nla = true;
  readonly width = MOCK_RDP_WIDTH;
  readonly height = MOCK_RDP_HEIGHT;
  private desktop: FakeDesktop;
  private readonly marks: { x: number; y: number }[] = [];
  private text = '';
  /** 本机推过来的剪贴板文字，Ctrl+V 时粘贴 */
  private clipboard = '';
  private readonly held = new Set<string>();
  private caps = false;
  private ended = false;
  private statsAt = Date.now();
  private readonly totals = { bytes: 0, frames: 0, videoFrames: 0 };
  private readonly timers = new Set<ReturnType<typeof setTimeout>>();
  /** 推送给谁；暂停（detach）之后为 null，小消息排进 paused */
  private handlers: RdpHandlers | null;
  private paused: ((h: RdpHandlers) => void)[] = [];

  constructor(
    cert: MockCert,
    host: string,
    handlers: RdpHandlers,
    /** 本页所有还在的假会话，按 ref 找（adopt 用） */
    private readonly registry: Map<string, MockRdpSession>,
    private readonly video: boolean,
  ) {
    this.handlers = handlers;
    registry.set(this.ref, this);
    this.fingerprint = cert.fingerprint;
    this.subject = cert.subject;
    this.notAfter = cert.notAfter;
    this.desktop = new FakeDesktop(this.width, this.height, this.marks);
    this.desktop.paintAll(this.text);
    // 和真后端一样，connect 兑现之后才开始推
    this.later(0, () => {
      this.send((h) => h.onPointer({ kind: 'default' }));
      this.push(this.desktop.full);
    });
    if (/drop/i.test(host)) this.later(MOCK_RDP_DROP_MS, () => this.end({ kind: 'network', message: '连接已被重置' }));
  }

  input(events: RdpInputEvent[]): void {
    if (this.ended) return;
    for (const e of events) {
      if (e.t === 'key') {
        if (e.down) {
          this.key(e.code);
          this.held.add(e.code);
        } else this.held.delete(e.code);
      } else if (e.t === 'button' && e.down) {
        this.marks.push({ x: e.x, y: e.y });
        this.push(this.desktop.paintMark(e.x, e.y));
      } else if (e.t === 'sync') this.caps = e.caps;
      else if (e.t === 'releaseAll') this.held.clear();
    }
  }

  typeText(text: string): void {
    if (this.ended) return;
    const n = [...text].length;
    if (n === 0 || n > TYPE_TEXT_MAX) {
      this.later(0, () => this.send((h) => h.onTypeTextError(n === 0 ? 'empty' : 'tooLong')));
      return;
    }
    this.append(text.replace(/\r\n?/g, '\n'));
  }

  // 假桌面不按缩放比例放大文字，只照办分辨率
  resize(width: number, height: number, _scale: number): void {
    if (this.ended) return;
    const w = Math.round(Math.min(8192, Math.max(200, width)));
    const h = Math.round(Math.min(8192, Math.max(200, height)));
    if (w === this.desktop.width && h === this.desktop.height) return;
    this.desktop = new FakeDesktop(w, h, this.marks);
    this.desktop.paintAll(this.text);
    this.later(0, () => {
      this.send((handlers) => handlers.onResized(w, h));
      this.push(this.desktop.full);
    });
  }

  setClipboard(text: string): void {
    this.clipboard = text;
  }

  // 假桌面不积压，不用回执
  ack(): void {}

  /** 编一组会变的累计数，看性能信息的样子 */
  async stats(): Promise<RdpStats> {
    const now = Date.now();
    const secs = (now - this.statsAt) / 1000;
    this.statsAt = now;
    const wave = Math.sin(now / 3000);
    this.totals.frames += Math.round((26 + 4 * wave) * secs);
    this.totals.bytes += Math.round((3.2 + wave) * 1024 * 1024 * secs);
    if (this.video) this.totals.videoFrames = this.totals.frames;
    return { ...this.totals, latencyMs: 32 + 6 * wave };
  }

  close(): void {
    if (this.ended) return;
    this.end({ kind: 'closed', message: null });
  }

  async detach(): Promise<void> {
    // 画面、消息都是经计时器推的，暂停之后到的一律排着或丢掉
    this.handlers = null;
  }

  /** 接上 detach 过的会话（RdpPlatform.adopt）：排着的小消息按顺序补上，再推一整幅画面 */
  reattach(handlers: RdpHandlers): RdpSession {
    if (this.handlers || !this.registry.has(this.ref)) throw new Error('会话不在移动中');
    this.handlers = handlers;
    const queued = this.paused;
    this.paused = [];
    for (const deliver of queued) this.send(deliver);
    this.later(0, () => this.push(this.desktop.full));
    return this;
  }

  private key(code: string): void {
    const ctrl = this.held.has('ControlLeft') || this.held.has('ControlRight');
    if (ctrl) {
      if (code === 'KeyC' && this.text) {
        const copied = this.text;
        this.later(0, () => this.send((h) => h.onClipboard(copied)));
      } else if (code === 'KeyV' && this.clipboard) this.append(this.clipboard);
      return;
    }
    if (code === 'Backspace') {
      this.text = [...this.text].slice(0, -1).join('');
      this.push(this.desktop.paintBody(this.text));
      return;
    }
    if (code === 'Enter' || code === 'NumpadEnter') return this.append('\n');
    const shift = this.held.has('ShiftLeft') || this.held.has('ShiftRight');
    const ch = keyChar(code, shift !== this.caps);
    if (ch) this.append(ch);
  }

  private append(s: string): void {
    this.text = (this.text + s).slice(-TEXT_MAX);
    this.push(this.desktop.paintBody(this.text));
  }

  /** 推一块画面（不同步调用，和真后端经 Channel 推一样） */
  private push(r: Rect): void {
    const desktop = this.desktop;
    const rgba = desktop.surface.read(r);
    this.later(0, () => {
      // 分辨率已经改了的旧画面不推；暂停期间的画面丢掉，接上时推整幅
      if (desktop === this.desktop) this.handlers?.onFrame(r.x, r.y, r.w, r.h, rgba);
    });
  }

  /** 推一条小消息：暂停期间排着，排满了丢掉最早的 */
  private send(deliver: (h: RdpHandlers) => void): void {
    if (this.handlers) {
      deliver(this.handlers);
      return;
    }
    this.paused.push(deliver);
    if (this.paused.length > PAUSED_MAX) this.paused.shift();
  }

  private later(ms: number, fn: () => void): void {
    const timer = setTimeout(() => {
      this.timers.delete(timer);
      if (!this.ended) fn();
    }, ms);
    this.timers.add(timer);
  }

  end(exit: RdpExit): void {
    this.ended = true;
    for (const t of this.timers) clearTimeout(t);
    this.timers.clear();
    // 不在 close() 里同步回调界面。结束通知送到后从 registry 拿掉；暂停期间结束的，接上时补上
    setTimeout(
      () =>
        this.send((h) => {
          this.registry.delete(this.ref);
          h.onExit(exit);
        }),
      0,
    );
  }
}

/** 假远程桌面；takenOver：那台电脑把这条会话接到了自己的屏幕上（高性能模式的交接，mock-stream.ts），连接随之断开 */
export function createMockRdp(): RdpPlatform & { takenOver(ref: string): void } {
  const sessions = new Map<string, MockRdpSession>();
  return {
    async connect(opts: RdpConnectOptions, handlers: RdpHandlers): Promise<RdpSession> {
      await wait(400 + Math.random() * 400, opts.signal);
      // 报错文字和桌面端一致（crates/ssh-core 的 connect_tcp，远程桌面复用）
      if (/fail/i.test(opts.host)) throw new Error('无法建立网络连接：连接超时，服务器在 10 秒内无响应，请检查地址、端口和网络');
      // 先校验证书，再认证：证书不对时密码不发出去
      const cert = checkCert(opts);
      await wait(200, opts.signal);
      if (!opts.user || !opts.password || opts.password === 'wrong') throw new RdpAuthError();
      return new MockRdpSession(cert, opts.host, handlers, sessions, opts.video);
    },
    async adopt(ref: string, _facts: RdpFacts, handlers: RdpHandlers): Promise<RdpSession> {
      await wait(30);
      const session = sessions.get(ref);
      if (!session) throw new Error('会话不在移动中');
      return session.reattach(handlers);
    },
    takenOver(ref: string): void {
      sessions.get(ref)?.end({ kind: 'server', message: '该会话已在其他连接中登录' });
    },
  };
}

/**
 * ?mock 打开时连接清单里预置的三台远程桌面（固定 id，已有就不再加，删到回收站的也不补）：
 * win-test 普通的；win-changed 证书已改变；win-drop 连上 5 秒后断网，看自动重连。密码都已保存
 */
export const MOCK_RDP_SERVERS: readonly { id: string; name: string; host: string }[] = [
  { id: 'mock-rdp-win-test', name: 'win-test', host: '10.1.0.50' },
  { id: 'mock-rdp-win-changed', name: 'win-changed', host: 'win-changed.lan' },
  { id: 'mock-rdp-win-drop', name: 'win-drop', host: 'win-drop.lan' },
];
export const MOCK_RDP_USER = 'Administrator';
export const MOCK_RDP_PASSWORD = 'mock';

/** 把 MOCK_RDP_SERVERS 加进连接清单、密码存进假保险箱；连接清单只读时不加 */
export function seedMockRdpServers(secrets: { set(id: string, secret: string): Promise<void> }, now: number = Date.now()): void {
  if (hostsStore.readOnly) return;
  const have = new Set(hostsStore.get().servers.map((s) => s.id));
  const add = MOCK_RDP_SERVERS.filter((s) => !have.has(s.id)).map(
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
      rdp: { ...DEFAULT_RDP },
      createdAt: now,
      updatedAt: now,
      deletedAt: null,
      lastConnectedAt: null,
    }),
  );
  if (add.length === 0) return;
  hostsStore.set((d) => ({ ...d, servers: [...d.servers, ...add] }));
  for (const s of add) void secrets.set(secretKeys.password(s.id), MOCK_RDP_PASSWORD).catch(() => {});
}
