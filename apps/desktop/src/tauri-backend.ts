import { HostKeyError, RdpAuthError, RdpCertError } from '@evershell/ui';
import type {
  AiWindowHost,
  ClipboardPlatform,
  ConnectOptions,
  CopyItem,
  DownloadDirResult,
  EditorWindowHost,
  FileEntry,
  HostKeyProblem,
  KdfParams,
  KeyboardInteractiveRequest,
  LocalTextFile,
  ManagerWindowHost,
  MonitorDetail,
  MonitorSnapshot,
  PermScope,
  PrivateKeyInfo,
  RdpCertProblem,
  RdpConnectOptions,
  RdpExit,
  RdpHandlers,
  RdpInputEvent,
  RdpPlatform,
  RdpPointer,
  RdpSession,
  SecretStore,
  SshBackend,
  SshSession,
  StorageSync,
  SyncPlatform,
  SystemInfo,
  TransferProgress,
} from '@evershell/ui';
import { Channel, invoke } from '@tauri-apps/api/core';
import { emit, emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';

// 与 src-tauri/src/commands.rs 对应
interface ConnectReply {
  id: string;
  fingerprint: string | null;
}

/** import_find_local / import_find_local_commands 的一项，见 src-tauri/src/local_import.rs 的 LocalConfig */
interface LocalConfigReply {
  source: string;
  location: string;
  files: { path: string; bytes: number[] }[];
  error: string | null;
}

/** 文件内容是 JSON 里的数字数组（配置文件很小），这里转回字节 */
const toLocalConfigs = (list: LocalConfigReply[]) =>
  list.map((c) => ({ ...c, files: c.files.map((f) => ({ path: f.path, bytes: Uint8Array.from(f.bytes) })) }));

/** 远端输出是原始字节（ArrayBuffer），退出事件是一条 JSON */
type ShellEvent =
  | ArrayBuffer
  | Uint8Array
  | { exit: number | null; reason: string | null }
  /** 键盘交互认证（二次验证）要问用户，用 ssh_auth_answer 回答（docs/specs/keyboard-interactive.md） */
  | { kbd: { id: number; request: KeyboardInteractiveRequest } };

/** 原始字节请求（write / 上传的一块）的元数据放在请求头里 */
const SESSION_HEADER = 'x-session';
const UPLOAD_HEADER = 'x-upload';

/**
 * 上传时每次送多少字节。整个文件不先读进内存：一块一块从 Blob 里切出来送，Rust 边收边写到服务器，
 * 进度从第一块就开始走（src-tauri/src/transfer.rs）
 */
const UPLOAD_CHUNK = 1024 * 1024;

/** 连接参数里的 AbortSignal 中止时（关掉还在连接的标签），取消还没连上的连接，Rust 那边的连接任务随之结束 */
let connectSeq = 0;

/** 问用户（没给回调就当作取消），把回答送回 Rust；回答不打印 */
async function answerQuestion(
  id: number,
  request: KeyboardInteractiveRequest,
  ask: ConnectOptions['onKeyboardInteractive'],
): Promise<void> {
  const answers = ask ? await ask(request).catch(() => null) : null;
  await invoke('ssh_auth_answer', { id, answers }).catch(() => {});
}

/**
 * 能取消的下载各自的编号（sftp_transfer_cancel 用）。带上页面加载的时刻：开发时页面重新加载，
 * 序号从头数，不会和 Rust 那边还没结束的旧下载撞上
 */
const TRANSFER_PREFIX = `t${Date.now().toString(36)}-`;
let transferSeq = 0;

/** 已经取消了：和 Rust 那边的报错一样（界面按 signal.aborted 认出是取消，不看文字） */
function throwIfAborted(signal: AbortSignal | undefined, what: '上传' | '下载'): void {
  if (signal?.aborted) throw new Error(`${what}已取消`);
}

/**
 * 能取消的下载、下载文件夹、打包传输：给 Rust 一个编号，signal 中止时用 sftp_transfer_cancel 取消，
 * Rust 停下并删掉本机写了一半的东西。取消可能比下载请求先到 Rust，那边会记下（和 ssh_connect_cancel 一样）
 */
async function cancellable<T>(signal: AbortSignal | undefined, run: (transferId: string | null) => Promise<T>): Promise<T> {
  if (!signal) return run(null);
  throwIfAborted(signal, '下载');
  const transferId = `${TRANSFER_PREFIX}${++transferSeq}`;
  const cancel = () => void invoke('sftp_transfer_cancel', { transferId }).catch(() => {});
  signal.addEventListener('abort', cancel, { once: true });
  try {
    return await run(transferId);
  } finally {
    signal.removeEventListener('abort', cancel);
  }
}

/** Rust 侧返回的错误是字符串，统一包成 Error 交给界面显示 */
function call<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  return invoke<T>(cmd, args).catch(rethrow);
}

function rethrow(err: unknown): never {
  throw err instanceof Error ? err : new Error(String(err));
}

/** ssh_connect 的错误是 { kind: 'message', message } 或 { kind: 'hostKey', problem }，见 commands.rs 的 ConnectError */
function connectError(err: unknown): never {
  if (err && typeof err === 'object' && 'kind' in err) {
    const e = err as { kind: string; message?: string; problem?: HostKeyProblem };
    if (e.kind === 'hostKey' && e.problem) throw new HostKeyError(e.problem);
    if (typeof e.message === 'string') throw new Error(e.message);
  }
  rethrow(err);
}

class TauriSession implements SshSession {
  // 每次 invoke 是一个独立的 fetch，到达顺序没有保证；串成一条链，上一条确认后再发下一条
  private chain: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly id: string,
    readonly hostKeyFingerprint: string | null,
  ) {}

  /** Rust 那头的会话编号（ssh_connect 回的）。「AI 接入」的文件工具放行时交还给 Rust（AiReply 的 grant.session） */
  get ref(): string {
    return this.id;
  }

  write(data: Uint8Array): void {
    this.enqueue(() => invoke('ssh_write', data, { headers: { [SESSION_HEADER]: this.id } }));
  }

  // 回执不进 chain：输出暂停时 Rust 那边的按键可能也在等，回执排在按键后面就会互等
  ack(bytes: number): void {
    invoke('ssh_ack', { id: this.id, bytes }).catch(() => {});
  }

  resize(cols: number, rows: number): void {
    this.enqueue(() => invoke('ssh_resize', { id: this.id, cols, rows }));
  }

  close(): void {
    this.enqueue(() => invoke('ssh_close', { id: this.id }));
  }

  watchMonitor(onSnapshot: (s: MonitorSnapshot) => void, intervalMs: number): () => void {
    const channel = new Channel<MonitorSnapshot>();
    channel.onmessage = onSnapshot;
    let stopped = false;
    call('ssh_monitor_start', { id: this.id, intervalMs, onSnapshot: channel }).catch((err: unknown) => {
      if (!stopped) console.error(`[monitor ${this.id}]`, err);
    });
    return () => {
      stopped = true;
      invoke('ssh_monitor_stop', { id: this.id }).catch(() => {});
    };
  }

  // 会话已关时 Rust 报“会话不存在”，不用管；先于 ssh_monitor_start 到达也没关系，Rust 会记下
  setMonitorDetail(detail: MonitorDetail): void {
    invoke('ssh_monitor_detail', { id: this.id, procs: detail.procs, sockets: detail.sockets }).catch(() => {});
  }

  systemInfo(): Promise<SystemInfo> {
    return call('ssh_system_info', { id: this.id });
  }

  homeDir(): Promise<string> {
    return call('sftp_home', { id: this.id });
  }

  listDir(path: string): Promise<FileEntry[]> {
    return call('sftp_list', { id: this.id, path });
  }

  mkdir(path: string): Promise<void> {
    return call('sftp_mkdir', { id: this.id, path });
  }

  remove(path: string, isDir: boolean): Promise<void> {
    return call('sftp_remove', { id: this.id, path, isDir });
  }

  rename(from: string, to: string): Promise<void> {
    return call('sftp_rename', { id: this.id, from, to });
  }

  stat(path: string): Promise<FileEntry> {
    return call('sftp_stat', { id: this.id, path });
  }

  // Rust 直接回原始字节，这边拿到的是 ArrayBuffer
  async readFile(path: string, maxBytes: number, onProgress?: (p: TransferProgress) => void): Promise<Uint8Array> {
    const progress = new Channel<TransferProgress>();
    progress.onmessage = (p) => onProgress?.(p);
    return new Uint8Array(await call<ArrayBuffer>('sftp_read', { id: this.id, path, maxBytes, onProgress: progress }));
  }

  // 一块一块送：每块作为原始字节正文发出，不转 JSON 数组；上一块 Rust 收下了再送下一块（服务器写得慢时跟着慢）
  async upload(remotePath: string, data: Blob, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<void> {
    throwIfAborted(signal, '上传');
    const progress = new Channel<TransferProgress>();
    progress.onmessage = (p) => onProgress?.(p);
    const upload = await call<number>('sftp_upload_begin', {
      id: this.id,
      path: remotePath,
      total: data.size,
      onProgress: progress,
    });
    // 放弃这次上传：服务器上写了一半的临时文件清掉，原文件不动。单击取消时马上发，不等手上这一块送完
    let aborted = false;
    const abort = () => {
      if (aborted) return;
      aborted = true;
      invoke('sftp_upload_abort', { upload }).catch(() => {});
    };
    signal?.addEventListener('abort', abort, { once: true });
    try {
      for (let at = 0; at < data.size; at += UPLOAD_CHUNK) {
        throwIfAborted(signal, '上传');
        const bytes = new Uint8Array(await data.slice(at, at + UPLOAD_CHUNK).arrayBuffer());
        await invoke('sftp_upload_chunk', bytes, { headers: { [UPLOAD_HEADER]: String(upload) } });
      }
      throwIfAborted(signal, '上传');
    } catch (err) {
      // 读本机文件失败、服务器那头已经出错、或者取消了（含开始上传时就已取消的）
      abort();
      rethrow(err);
    } finally {
      signal?.removeEventListener('abort', abort);
    }
    await call('sftp_upload_finish', { upload });
  }

  download(remotePath: string, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<string> {
    const progress = new Channel<TransferProgress>();
    progress.onmessage = (p) => onProgress?.(p);
    return cancellable(signal, (transferId) =>
      call('sftp_download', { id: this.id, path: remotePath, transferId, onProgress: progress }),
    );
  }

  downloadDir(remotePath: string, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<DownloadDirResult> {
    const progress = new Channel<TransferProgress>();
    progress.onmessage = (p) => onProgress?.(p);
    // 结果和 commands.rs 的 DownloadDirReply 一样：本机路径，和因本机磁盘不区分大小写等原因改了名的项
    return cancellable(signal, (transferId) =>
      call<DownloadDirResult>('sftp_download_dir', { id: this.id, path: remotePath, transferId, onProgress: progress }),
    );
  }

  packDownload(dir: string, names: string[], onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<string[]> {
    const progress = new Channel<TransferProgress>();
    progress.onmessage = (p) => onProgress?.(p);
    return cancellable(signal, (transferId) =>
      call('sftp_pack_download', { id: this.id, dir, names, transferId, onProgress: progress }),
    );
  }

  chmod(path: string, mode: number, scope: PermScope): Promise<void> {
    return call('sftp_chmod', { id: this.id, path, mode, scope });
  }

  removeFast(paths: string[]): Promise<void> {
    return call('ssh_remove_fast', { id: this.id, paths });
  }

  copy(items: CopyItem[]): Promise<void> {
    return call('ssh_copy', { id: this.id, items });
  }

  private enqueue(op: () => Promise<unknown>): void {
    this.chain = this.chain.then(op).catch((err: unknown) => {
      console.error(`[ssh ${this.id}]`, err);
    });
  }
}

/** 加密保险箱，开锁的钥匙在系统钥匙串里，见 src-tauri/src/secrets.rs */
const secrets: SecretStore = {
  available: true,
  get: (id) => call<string | null>('secret_get', { id }),
  set: (id, secret) => call('secret_set', { id, secret }),
  remove: (id) => call('secret_remove', { id }),
  setIf: (id, expected, secret) => call<boolean>('secret_set_if', { id, expected, secret }),
};

/**
 * 调试版和所有者的正式版共用本机数据（应用标识相同），两边同时同步会互相覆盖，所以调试版不开同步。
 * `tauri dev` 走 vite 开发服务器，DEV 一定为 true；scripts/mac-preview.sh 用的 `tauri build --debug`
 * 由 Tauri CLI 设 TAURI_ENV_DEBUG=true（正式的 `tauri build` 不设），要经 vite.config.ts 的 envPrefix 才进得来
 */
export const DEBUG_BUILD = import.meta.env.DEV || import.meta.env.TAURI_ENV_DEBUG === 'true';

/**
 * 云同步的加解密，见 src-tauri/src/sync.rs。保险箱钥匙、同步密码派生出的包裹钥匙、机密原文都留在 Rust 里，
 * 这边只拿到登录凭据和密文。没给的盐和参数显式传 null，和 key_inspect 的写法一致
 */
const sync: SyncPlatform = {
  deviceName: () => call<string>('sync_device_name'),
  derive: (password, account, salt, kdf) =>
    call<{ salt: string; kdf: KdfParams; authKey: string }>('sync_derive', {
      password,
      account,
      salt: salt ?? null,
      kdf: kdf ?? null,
    }),
  wrapKey: () => call<string>('sync_wrap_key'),
  adoptKey: (wrapped) => call('sync_adopt_key', { wrapped }),
  seal: (items) => call<string[]>('sync_seal', { items }),
  open: (items) => call<(string | null)[]>('sync_open', { items }),
  secretDigests: () => call<Record<string, string>>('sync_secret_digests'),
  sealSecret: (id, aad) => call<string | null>('sync_seal_secret', { id, aad }),
  openSecret: (id, aad, data) => call<boolean>('sync_open_secret', { id, aad, data }),
  moveSecret: (from, to) => call('sync_move_secret', { from, to }),
  keyCheck: () => call<string | null>('sync_key_check'),
  knownHostIds: (lines) => call<string[]>('sync_known_host_ids', { lines }),
  disabledReason: DEBUG_BUILD ? '调试版不启动云同步：调试版和正式版共用本机数据，同时同步会互相覆盖。' : undefined,
};

// ---------- AI 接入（docs/specs/ai-channel.md），和 src-tauri/src/ai_channel.rs 对应 ----------
// Rust 只转交：收到 AI 的请求发 `ai-request` 事件给主窗口，前端答复后用 `ai_reply` 送回

// packages/ui 的入口没导出这几个类型，从 SshBackend 上取（types.ts 的 AiChannelPlatform、AiRequest、AiReply）
type AiChannelPlatform = NonNullable<SshBackend['aiChannel']>;
type AiRequestHandler = Parameters<AiChannelPlatform['onRequest']>[0];
type AiRequest = Parameters<AiRequestHandler>[0];
type AiReply = Awaited<ReturnType<AiRequestHandler>>;

/** ai-request 事件的负载 */
type AiRequestEvent = AiRequest & { id: string };

let aiHandler: AiRequestHandler | null = null;
let aiListening = false;

/** 主窗口里一直听着：还没挂 handler 时来的请求也要答复，不然 AI 那头要等到超时 */
function ensureAiListener(): void {
  if (aiListening || getCurrentWebviewWindow().label !== MAIN_LABEL) return;
  aiListening = true;
  listenHere('ai-request', (payload) => {
    const { id, client, tool, args } = payload as AiRequestEvent;
    const handler = aiHandler;
    const answer: Promise<AiReply> = handler
      ? handler({ client, tool, args }).catch((err: unknown) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }))
      : Promise.resolve({ ok: false, error: 'EverShell 尚未就绪，请稍后重试' });
    // 原样交给 Rust：文件工具放行时是 { ok: true, grant: { session } }，文件内容不经过这里（src-tauri/src/ai_channel.rs）
    void answer.then((reply) => invoke('ai_reply', { id, reply }).catch(() => {}));
  });
}

const aiChannel: AiChannelPlatform = {
  setEnabled: (enabled) => {
    ensureAiListener();
    return call('ai_channel_set_enabled', { enabled });
  },
  onRequest: (handler) => {
    ensureAiListener();
    aiHandler = handler;
    return () => {
      if (aiHandler === handler) aiHandler = null;
    };
  },
  helperPath: () => call<string>('ai_helper_path'),
  // 最小化、藏起来的也亮出来（src-tauri/src/windows.rs）
  focusMain: () => void invoke('main_window_focus').catch(() => {}),
};

// ---------- 远程桌面（docs/specs/remote-desktop.md），和 src-tauri/src/rdp.rs 对应 ----------

/** rdp_connect 的回复，见 rdp.rs 的 RdpConnectReply（camelCase） */
interface RdpConnectReply {
  id: string;
  fingerprint: string;
  subject: string;
  notAfter: string | null;
  tlsVersion: string;
  nla: boolean;
  width: number;
  height: number;
}

/** Channel 上的 JSON 推送；服务器给的文字（剪贴板、断开原因）Rust 已清洗、限长 */
type RdpJsonEvent =
  | { resized: { width: number; height: number } }
  | { pointer: { kind: 'default' } | { kind: 'hidden' } | { kind: 'bitmap'; w: number; h: number; hotX: number; hotY: number; rgba: string } }
  | { clipboard: string }
  | { typeTextError: 'tooLong' | 'empty' }
  | { exit: { kind: RdpExit['kind']; message: string | null } };

/** 画面和声音是原始字节（ArrayBuffer），按首字节区分；其余是一条 JSON */
type RdpEvent = ArrayBuffer | Uint8Array | RdpJsonEvent;

/** 原始字节推送的首字节：1 画面 `[1][x][y][w][h][RGBA…]`（坐标、宽高都是 u16 小端）；2 声音 `[2][采样率 u32 小端][声道数 u8][PCM i16 小端…]` */
const RDP_FRAME = 1;
const RDP_AUDIO = 2;
const RDP_FRAME_HEADER = 9;
const RDP_AUDIO_HEADER = 6;
const RDP_EXIT_KINDS: readonly RdpExit['kind'][] = ['closed', 'network', 'server', 'auth', 'protocol'];

/** 连接编号带上页面加载的时刻：开发时页面重新加载，序号从头数，不会和 Rust 那边还没结束的旧连接撞上 */
const RDP_CONNECT_PREFIX = `r${Date.now().toString(36)}-`;
let rdpConnectSeq = 0;

/** rdp_connect 的错误按 kind 分：cert 证书没通过、auth 用户名或密码不对、message 其他（见 rdp.rs 的 RdpConnectError） */
function rdpConnectError(err: unknown): never {
  if (err && typeof err === 'object' && 'kind' in err) {
    const e = err as { kind: string; message?: unknown } & Partial<Record<keyof RdpCertProblem, unknown>>;
    if (e.kind === 'cert' && (e.check === 'unknown' || e.check === 'changed') && typeof e.fingerprint === 'string') {
      throw new RdpCertError({
        check: e.check,
        fingerprint: e.fingerprint,
        subject: typeof e.subject === 'string' ? e.subject : '',
        notAfter: typeof e.notAfter === 'string' ? e.notAfter : null,
        recordedNotAfter: typeof e.recordedNotAfter === 'string' ? e.recordedNotAfter : null,
      });
    }
    if (e.kind === 'auth') throw new RdpAuthError();
    if (typeof e.message === 'string') throw new Error(e.message);
  }
  rethrow(err);
}

/** 字节视图换成独占 ArrayBuffer 的（Channel 给的本来就是，Uint8Array 的情况兜底） */
function ownBytes(msg: ArrayBuffer | Uint8Array): Uint8Array<ArrayBuffer> {
  if (msg instanceof ArrayBuffer) return new Uint8Array(msg);
  return msg.buffer instanceof ArrayBuffer ? new Uint8Array(msg.buffer, msg.byteOffset, msg.byteLength) : msg.slice();
}

function base64Pixels(b64: string): Uint8ClampedArray<ArrayBuffer> {
  const bin = atob(b64);
  const out = new Uint8ClampedArray(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

/** 一条原始字节推送：画面或声音。长度不对的画面丢掉，但照样回执，免得 Rust 那边一直以为界面没画完 */
function rdpRaw(msg: ArrayBuffer | Uint8Array, handlers: RdpHandlers, ack: (bytes: number) => void): void {
  const bytes = ownBytes(msg);
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (bytes[0] === RDP_FRAME && bytes.length >= RDP_FRAME_HEADER) {
    const [x, y, w, h] = [1, 3, 5, 7].map((at) => view.getUint16(at, true)) as [number, number, number, number];
    const size = bytes.length - RDP_FRAME_HEADER;
    if (size !== w * h * 4) return ack(size);
    handlers.onFrame(x, y, w, h, new Uint8ClampedArray(bytes.buffer, bytes.byteOffset + RDP_FRAME_HEADER, size));
  } else if (bytes[0] === RDP_AUDIO && bytes.length >= RDP_AUDIO_HEADER) {
    const rate = view.getUint32(1, true);
    const channels = bytes[5] ?? 0;
    const samples = (bytes.length - RDP_AUDIO_HEADER) >> 1;
    if (!rate || !channels || !samples) return;
    // Int16Array 要按 2 字节对齐，对不齐时复制一份；PCM 是小端，和能跑本应用的平台一致
    const start = bytes.byteOffset + RDP_AUDIO_HEADER;
    const pcm =
      start % 2 === 0
        ? new Int16Array(bytes.buffer, start, samples)
        : new Int16Array(bytes.slice(RDP_AUDIO_HEADER, RDP_AUDIO_HEADER + samples * 2).buffer);
    handlers.onAudio(pcm, rate, channels);
  }
}

function rdpJson(msg: RdpJsonEvent, handlers: RdpHandlers): void {
  if ('resized' in msg) handlers.onResized(msg.resized.width, msg.resized.height);
  else if ('pointer' in msg) {
    const p = msg.pointer;
    const pointer: RdpPointer =
      p.kind === 'bitmap'
        ? { kind: 'bitmap', w: p.w, h: p.h, hotX: p.hotX, hotY: p.hotY, rgba: base64Pixels(p.rgba) }
        : { kind: p.kind === 'hidden' ? 'hidden' : 'default' };
    handlers.onPointer(pointer);
  } else if ('clipboard' in msg) {
    if (typeof msg.clipboard === 'string') handlers.onClipboard(msg.clipboard);
  } else if ('typeTextError' in msg) {
    handlers.onTypeTextError(msg.typeTextError === 'empty' ? 'empty' : 'tooLong');
  } else if ('exit' in msg) {
    const kind = RDP_EXIT_KINDS.includes(msg.exit.kind) ? msg.exit.kind : 'protocol';
    handlers.onExit({ kind, message: typeof msg.exit.message === 'string' ? msg.exit.message : null });
  }
}

/** 连续的鼠标移动只留最后一个（移动不带按键状态，丢掉中间的不影响点击和拖动） */
function pushInput(batch: RdpInputEvent[], event: RdpInputEvent): void {
  if (event.t === 'move' && batch[batch.length - 1]?.t === 'move') batch[batch.length - 1] = event;
  else batch.push(event);
}

class TauriRdpSession implements RdpSession {
  readonly fingerprint: string;
  readonly subject: string;
  readonly notAfter: string | null;
  readonly tlsVersion: string;
  readonly nla: boolean;
  readonly width: number;
  readonly height: number;
  // 每次 invoke 是一个独立的 fetch，到达顺序没有保证；串成一条链，上一条确认后再发下一条（同 TauriSession）
  private chain: Promise<unknown> = Promise.resolve();
  /** 链上最后一个还没发出的输入批次：这期间来的输入并进去，一次发出，鼠标移动多时不至于越排越长 */
  private batch: RdpInputEvent[] | null = null;
  private ended = false;
  private closing = false;

  constructor(private readonly id: string, reply: RdpConnectReply) {
    this.fingerprint = reply.fingerprint;
    this.subject = reply.subject;
    this.notAfter = reply.notAfter ?? null;
    this.tlsVersion = reply.tlsVersion;
    this.nla = reply.nla;
    this.width = reply.width;
    this.height = reply.height;
  }

  input(events: RdpInputEvent[]): void {
    if (this.ended || events.length === 0) return;
    if (this.batch) {
      for (const e of events) pushInput(this.batch, e);
      return;
    }
    const batch: RdpInputEvent[] = [];
    for (const e of events) pushInput(batch, e);
    this.enqueue(() => {
      if (this.batch === batch) this.batch = null;
      return invoke('rdp_input', { id: this.id, events: batch });
    });
    this.batch = batch;
  }

  typeText(text: string): void {
    this.enqueue(() => invoke('rdp_type_text', { id: this.id, text }));
  }

  resize(width: number, height: number, scale: number): void {
    this.enqueue(() => invoke('rdp_resize', { id: this.id, width, height, scale }));
  }

  setClipboard(text: string): void {
    this.enqueue(() => invoke('rdp_clipboard', { id: this.id, text }));
  }

  // 回执不进 chain：画面积压时 Rust 那边可能正等着回执，排在输入后面会互等（同 TauriSession.ack）
  ack(bytes: number): void {
    if (!this.ended) invoke('rdp_ack', { id: this.id, bytes }).catch(() => {});
  }

  // 已经收到 exit 的也照样发一次，Rust 那边万一还留着这条会话就清掉；会话已经不在时的报错不用管
  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.ended = true;
    this.batch = null;
    this.chain = this.chain.then(() => invoke('rdp_close', { id: this.id })).catch(() => {});
  }

  /** 连接已经结束（收到 exit）：之后的调用不再发给 Rust，免得控制台里一串「会话不存在」 */
  markEnded(): void {
    this.ended = true;
  }

  // 只打印报错，不打印参数：输入、剪贴板都是用户的数据
  private enqueue(op: () => Promise<unknown>): void {
    if (this.ended) return;
    this.batch = null;
    this.chain = this.chain.then(op).catch((err: unknown) => {
      console.error(`[rdp ${this.id}]`, err);
    });
  }
}

const rdp: RdpPlatform = {
  async connect(options: RdpConnectOptions, handlers: RdpHandlers): Promise<RdpSession> {
    const { signal, domain, trustOnce, ...rest } = options;
    // 密码只在这份参数里，不打印
    const opts = { ...rest, domain: domain || null, trustOnce: trustOnce || null };
    let session: TauriRdpSession | null = null;
    const dispatch = (msg: RdpEvent) => {
      if (msg instanceof ArrayBuffer || msg instanceof Uint8Array) {
        rdpRaw(msg, handlers, (bytes) => session?.ack(bytes));
      } else if (msg && typeof msg === 'object') {
        if ('exit' in msg) session?.markEnded();
        rdpJson(msg, handlers);
      }
    };
    // connect 兑现之前到的推送先攒着（Rust 连上以后马上开始推画面），兑现后的下一轮事件循环再送，界面那时已经拿到 session
    let early: RdpEvent[] | null = [];
    const onEvent = new Channel<RdpEvent>();
    onEvent.onmessage = (msg) => (early ? early.push(msg) : dispatch(msg));

    const connectId = signal ? `${RDP_CONNECT_PREFIX}${++rdpConnectSeq}` : null;
    // 取消可能比连接请求先到 Rust，那边会记下（同 ssh_connect_cancel）
    const cancel = () => void invoke('rdp_connect_cancel', { connectId }).catch(() => {});
    const connecting = invoke<RdpConnectReply>('rdp_connect', { opts, connectId, onEvent });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      const reply = await connecting.catch(rdpConnectError);
      session = new TauriRdpSession(reply.id, reply);
      // 取消晚了一步、连接已经建好：马上断开，不留一个占着 Windows 登录的会话
      if (signal?.aborted) {
        session.close();
        throw new Error('连接已取消');
      }
      setTimeout(() => {
        const queued = early ?? [];
        early = null;
        for (const msg of queued) dispatch(msg);
      }, 0);
      return session;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
};

/**
 * 本机剪贴板由 Rust 直接读写（src-tauri/src/clipboard.rs）：网页的 navigator.clipboard.readText() 在 WKWebView 中
 * 会先弹「粘贴」按钮，不是用户操作引起的读取可能被拒绝，远程桌面每次回到画面都要读
 */
const clipboard: ClipboardPlatform = {
  readText: () => call<string | null>('clipboard_read_text'),
  writeText: (text) => call('clipboard_write_text', { text }),
};

/**
 * 全屏状态变了就告诉界面。Tauri 没有专门的全屏事件，窗口大小变了以后查一次；
 * Mac 进出全屏有动画，大小会连着变好几次，停下 150 毫秒后再查
 */
function watchFullscreen(cb: (on: boolean) => void): () => void {
  const win = getCurrentWindow();
  let last: boolean | null = null;
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  void win
    .isFullscreen()
    .then((on) => {
      if (last === null) last = on;
    })
    .catch(() => {});
  const check = () =>
    void win
      .isFullscreen()
      .then((on) => {
        if (stopped || on === last) return;
        last = on;
        cb(on);
      })
      .catch(() => {});
  const off = win.onResized(() => {
    clearTimeout(timer);
    timer = setTimeout(check, 150);
  });
  return () => {
    stopped = true;
    clearTimeout(timer);
    void off.then((f) => f());
  };
}

export const tauriBackend: SshBackend = {
  rdp,
  // 当前窗口全屏，Mac 上是系统的全屏（独占一个桌面空间）；要 capabilities 里的 core:window:allow-set-fullscreen
  setFullscreen: (on) => getCurrentWindow().setFullscreen(on).catch(rethrow),
  isFullscreen: () => getCurrentWindow().isFullscreen().catch(rethrow),
  onFullscreenChange: watchFullscreen,
  clipboard,
  async connect(options: ConnectOptions, handlers) {
    const { signal, onKeyboardInteractive, ...opts } = options;
    const onEvent = new Channel<ShellEvent>();
    onEvent.onmessage = (msg) => {
      if (msg instanceof ArrayBuffer) handlers.onData(new Uint8Array(msg));
      else if (msg instanceof Uint8Array) handlers.onData(msg);
      else if ('kbd' in msg) void answerQuestion(msg.kbd.id, msg.kbd.request, onKeyboardInteractive);
      else handlers.onExit(msg.exit, msg.reason ?? null);
    };
    const connectId = signal ? `c${++connectSeq}` : null;
    // 取消可能比连接请求先到 Rust，那边会记下
    const cancel = () => void invoke('ssh_connect_cancel', { connectId }).catch(() => {});
    const connecting = invoke<ConnectReply>('ssh_connect', { opts, connectId, onEvent });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      const reply = await connecting.catch(connectError);
      return new TauriSession(reply.id, reply.fingerprint);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
  secrets,
  sync,
  // WKWebView 不处理 <a download>，交给 Rust 写进"下载"目录
  saveFile: (name, data) =>
    invoke<string>('save_download', data, { headers: { 'x-name': encodeURIComponent(name) } }).catch(rethrow),
  // 只接受「下载」文件夹里的路径，Rust 那边规范化后再查一遍（commands.rs 的 reveal_in_folder）
  revealInFolder: (localPath) => call('reveal_in_folder', { path: localPath }),
  async findLocalConfigs() {
    return toLocalConfigs(await call<LocalConfigReply[]>('import_find_local'));
  },
  async findLocalCommands() {
    return toLocalConfigs(await call<LocalConfigReply[]>('import_find_local_commands'));
  },
  // 网页内核读不了云盘里“仅在线”的文件，弹框、读文件都交给 Rust（src-tauri/src/local_file.rs）
  pickPrivateKeyFile: () => call<LocalTextFile | null>('local_pick_key_file'),
  inspectPrivateKey: (privateKey, passphrase) =>
    call<PrivateKeyInfo>('key_inspect', { privateKey, passphrase: passphrase || null }),
  editorWindow: {
    open: (background) => call('editor_window_open', { background }),
    post: (message) => void emitTo(EDITOR_LABEL, EDITOR_MSG, message).catch(() => {}),
    listen: (handler) => listenHere(EDITOR_MSG, handler),
  },
  // 先让 Rust 拦下关闭，问完点了关闭再真的关（src-tauri/src/windows.rs）
  onCloseRequested: (handler) =>
    listenHere('main-close-requested', () => {
      void handler().then((ok) => ok && invoke('main_close_confirmed').catch(() => {}));
    }),
  managerWindow: {
    open: (background) => call('manager_window_open', { background }),
    preload: (background) => void invoke('manager_window_preload', { background }).catch(() => {}),
    post: (message) => void emitTo(MANAGER_LABEL, MANAGER_MSG, message).catch(() => {}),
    listen: (handler) => listenHere(MANAGER_MSG, handler),
  },
  aiChannel,
  // 不预先建：这个窗口不常开，不值得常驻一个网页进程；关掉就销毁（src-tauri/src/windows.rs）
  aiWindow: {
    open: (background) => call('ai_window_open', { background }),
    post: (message) => void emitTo(AI_LABEL, AI_MSG, message).catch(() => {}),
    listen: (handler) => listenHere(AI_MSG, handler),
  },
};

// ---------- 独立窗口：编辑器（docs/specs/remote-edit.md）、连接管理器（docs/specs/manager-window.md）、AI 接入 ----------
// 和 src-tauri/src/windows.rs 对应。几个窗口加载同一个页面，按窗口标签决定显示哪个界面

const MAIN_LABEL = 'main';
const EDITOR_LABEL = 'editor';
const MANAGER_LABEL = 'manager';
const AI_LABEL = 'ai';
const EDITOR_MSG = 'editor-msg';
const MANAGER_MSG = 'manager-msg';
const AI_MSG = 'ai-msg';
const STORE_SYNC = 'store-sync';

export type WindowKind = 'main' | 'editor' | 'manager' | 'ai' | 'lab' | 'lab-probe';

export function windowKind(): WindowKind {
  const label = getCurrentWebviewWindow().label;
  // 拖动实验的两种窗口只在调试版里有（src-tauri/src/lab.rs，用完删）；正式版里 DEBUG_BUILD 是常量 false，这两行打包时裁掉
  if (DEBUG_BUILD && label === 'lab') return 'lab';
  if (DEBUG_BUILD && label.startsWith('lab-probe-')) return 'lab-probe';
  return label === EDITOR_LABEL ? 'editor' : label === MANAGER_LABEL ? 'manager' : label === AI_LABEL ? 'ai' : 'main';
}

/** 只收发给本窗口的事件。listen 是异步注册的，取消时等它注册完 */
function listenHere(event: string, handler: (payload: unknown) => void): () => void {
  const off = getCurrentWebviewWindow().listen(event, (e) => handler(e.payload));
  return () => void off.then((f) => f());
}

export const editorHost: EditorWindowHost = {
  post: (message) => void emitTo(MAIN_LABEL, EDITOR_MSG, message).catch(() => {}),
  listen: (handler) => listenHere(EDITOR_MSG, handler),
  setDirty: (dirty) => void invoke('editor_set_dirty', { dirty }).catch(() => {}),
  onQuitRequested: (handler) => listenHere('editor-quit-requested', () => handler()),
  quit: () => void invoke('editor_quit').catch(() => {}),
  onCloseRequested: (handler) => {
    const off = getCurrentWindow().onCloseRequested(async (e) => {
      if (!(await handler())) e.preventDefault();
    });
    return () => void off.then((f) => f());
  },
  close: () => void getCurrentWindow().destroy(),
};

export const managerHost: ManagerWindowHost = {
  post: (message) => void emitTo(MAIN_LABEL, MANAGER_MSG, message).catch(() => {}),
  listen: (handler) => listenHere(MANAGER_MSG, handler),
  // 藏起来，不真的关（src-tauri/src/windows.rs）
  close: () => void invoke('window_hide').catch(() => {}),
  focusMain: () => void invoke('main_window_focus').catch(() => {}),
};

/**
 * 「AI 接入」窗口这一头：开关、勾选都发消息给主窗口的控制器做（packages/ui/src/core/ai-link.ts），
 * 不调 ai_channel_set_enabled、ai_reply 这些命令
 */
export const aiHost: AiWindowHost = {
  post: (message) => void emitTo(MAIN_LABEL, AI_MSG, message).catch(() => {}),
  listen: (handler) => listenHere(AI_MSG, handler),
  // 真的关掉，下次打开重新建（src-tauri/src/windows.rs）
  close: () => void getCurrentWindow().destroy(),
};

/** 一个窗口写了本地数据，发给所有窗口；自己发的不处理（core/storage.ts） */
export const storageSync: StorageSync = {
  publish: (key, json) => void emit(STORE_SYNC, { from: getCurrentWebviewWindow().label, key, json }).catch(() => {}),
  subscribe: (handler) => {
    const me = getCurrentWebviewWindow().label;
    const off = listen<{ from: string; key: string; json: string }>(STORE_SYNC, (e) => {
      if (e.payload.from !== me) handler(e.payload.key, e.payload.json);
    });
    return () => void off.then((f) => f());
  },
};
