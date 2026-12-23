import { HostKeyError, isMac, LegacyAlgorithmsError, RdpAuthError, RdpCertError, StreamEnrollError, StreamError } from '@evershell/ui';
import { describeCredential } from './stream-credential';
import type {
  AiWindowHost,
  ClipboardPlatform,
  ConnectOptions,
  LocalClip,
  CopyItem,
  DownloadDirResult,
  EditorWindowHost,
  FileDrag,
  FileDragPayload,
  FileDragPlatform,
  FileEntry,
  HostKeyProblem,
  KdfParams,
  KeyboardInteractiveRequest,
  LegacyAlgorithm,
  LegacyAlgorithmKind,
  LocalTextFile,
  ManagerWindowHost,
  MenuPlatform,
  MonitorDetail,
  MonitorSnapshot,
  PermScope,
  PrivateKeyInfo,
  RdpCertProblem,
  RdpConnectOptions,
  RdpExit,
  RdpFacts,
  RdpHandlers,
  RdpInputEvent,
  RdpPlatform,
  RdpPointer,
  RdpSession,
  RdpStats,
  SecretStore,
  SessionWindowHost,
  SessionWindowOptions,
  ShellHandlers,
  SshBackend,
  SshSession,
  StorageSync,
  LocalDisplay,
  StreamConnectOptions,
  StreamErrorReason,
  StreamFileErrorReason,
  StreamEnrollFailure,
  StreamEnrollRequest,
  StreamExit,
  StreamHandlers,
  StreamHostJob,
  StreamHostProbe,
  StreamHostStep,
  StreamRemoteDisplay,
  StreamRemoteDisplayChange,
  StreamVersions,
  StreamWaiting,
  StreamInputEvent,
  StreamPlatform,
  StreamPointer,
  StreamSettings,
  StreamSession,
  StreamStats,
  StreamVia,
  StreamViewRect,
  SyncPlatform,
  SystemInfo,
  TearOff,
  TransferProgress,
  WindowsPlatform,
} from '@evershell/ui';
import { Channel, invoke } from '@tauri-apps/api/core';
import { emit, emitTo, listen } from '@tauri-apps/api/event';
import { getCurrentWebviewWindow } from '@tauri-apps/api/webviewWindow';
import { getCurrentWindow } from '@tauri-apps/api/window';

// 窗口的标签名和窗口间的事件名，和 src-tauri/src/windows.rs、session_windows.rs 对应
const MAIN_LABEL = 'main';
const EDITOR_LABEL = 'editor';
const MANAGER_LABEL = 'manager';
const AI_LABEL = 'ai';
/** 会话小窗：标签名 session-<序号> */
const SESSION_PREFIX = 'session-';
const EDITOR_MSG = 'editor-msg';
const MANAGER_MSG = 'manager-msg';
const AI_MSG = 'ai-msg';
// 主窗口和小窗之间的消息、放回请求、菜单栏单击不走事件，走 Rust 转发的收件箱（见下面「窗口间消息」，src-tauri/src/window_msg.rs）
/** 给小窗：包到了，来取（不带内容） */
const SESSION_PACK = 'session-pack';
const STORE_SYNC = 'store-sync';

/** 本页面是不是主窗口、会话小窗（含藏着的备用小窗）。窗口的标签名建窗口时就定了，不会变 */
const IS_MAIN = getCurrentWebviewWindow().label === MAIN_LABEL;
const IS_SESSION = getCurrentWebviewWindow().label.startsWith(SESSION_PREFIX);

// 与 src-tauri/src/commands.rs 对应
interface ConnectReply {
  id: string;
  fingerprint: string | null;
  /** 这次连接用到的旧算法，没用到为空（docs/specs/legacy-algorithms.md） */
  legacy: LegacyAlgorithm[];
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

/**
 * 「已暂停」标记（src-tauri/src/outlet.rs 的 detached_marker）：标签要移到别的窗口，session_detach 之后 Rust 经原 Channel
 * 发的最后一条，之后这条 Channel 不再有东西，排着的推送等别的窗口 session_attach 接走（docs/specs/tab-windows.md）
 */
type Detached = { detached: true };

/** 远端输出是原始字节（ArrayBuffer），退出事件是一条 JSON */
type ShellEvent =
  | ArrayBuffer
  | Uint8Array
  | { exit: number | null; reason: string | null }
  /** 键盘交互认证（二次验证）要问用户，用 ssh_auth_answer 回答（docs/specs/keyboard-interactive.md） */
  | { kbd: { id: number; request: KeyboardInteractiveRequest } }
  | Detached;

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
function throwIfAborted(signal: AbortSignal | undefined, what: '上传' | '下载' | '复制'): void {
  if (signal?.aborted) throw new Error(`${what}已取消`);
}

/**
 * 能取消的下载、下载文件夹、打包传输、服务器间复制：给 Rust 一个编号，signal 中止时用 sftp_transfer_cancel 取消，
 * Rust 停下并删掉写了一半的东西。取消可能比请求先到 Rust，那边会记下（和 ssh_connect_cancel 一样）
 */
async function cancellable<T>(
  signal: AbortSignal | undefined,
  run: (transferId: string | null) => Promise<T>,
  what: '下载' | '复制' = '下载',
): Promise<T> {
  if (!signal) return run(null);
  throwIfAborted(signal, what);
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

/**
 * ssh_connect 的错误是 { kind: 'message', message }、{ kind: 'hostKey', problem }
 * 或 { kind: 'legacyAlgorithms', message, algorithmKind, offered }，见 commands.rs 的 ConnectError
 */
function connectError(err: unknown): never {
  if (err && typeof err === 'object' && 'kind' in err) {
    const e = err as { kind: string; message?: string; problem?: HostKeyProblem; algorithmKind?: LegacyAlgorithmKind; offered?: string[] };
    if (e.kind === 'hostKey' && e.problem) throw new HostKeyError(e.problem);
    if (e.kind === 'legacyAlgorithms' && typeof e.message === 'string' && e.algorithmKind && Array.isArray(e.offered)) {
      throw new LegacyAlgorithmsError(e.message, e.algorithmKind, e.offered);
    }
    if (typeof e.message === 'string') throw new Error(e.message);
  }
  rethrow(err);
}

function isDetached(msg: object): msg is Detached {
  return 'detached' in msg;
}

/**
 * 等原 Channel 上的「已暂停」标记。detach 要等两样：session_detach 的回复和这条标记，两者谁先到没有保证；
 * 标记之前的推送都已交给界面，之后这条 Channel 再来什么一律丢弃
 */
class PauseGate {
  private paused = false;
  private wake: (() => void) | null = null;

  get closed(): boolean {
    return this.paused;
  }

  /** 收到了标记 */
  close(): void {
    this.paused = true;
    this.wake?.();
    this.wake = null;
  }

  /** 发 session_detach 之前调，标记可能比回复先到 */
  untilClosed(): Promise<void> {
    if (this.paused) return Promise.resolve();
    return new Promise((resolve) => {
      this.wake = resolve;
    });
  }
}

/** 一条 SSH 会话的推送，ssh_connect 和 session_attach 的 Channel 共用 */
class ShellPipe {
  readonly gate = new PauseGate();
  readonly channel = new Channel<ShellEvent>();

  constructor(
    private readonly handlers: ShellHandlers,
    private readonly ask?: ConnectOptions['onKeyboardInteractive'],
  ) {
    this.channel.onmessage = (msg) => this.receive(msg);
  }

  private receive(msg: ShellEvent): void {
    if (this.gate.closed) return;
    if (msg instanceof ArrayBuffer) this.handlers.onData(new Uint8Array(msg));
    else if (msg instanceof Uint8Array) this.handlers.onData(msg);
    else if (isDetached(msg)) this.gate.close();
    // 接过来的会话（session_attach）已经认证完，不会再问；万一问了，没有回调就当作取消
    else if ('kbd' in msg) void answerQuestion(msg.kbd.id, msg.kbd.request, this.ask);
    else this.handlers.onExit(msg.exit, msg.reason ?? null);
  }
}

class TauriSession implements SshSession {
  // 每次 invoke 是一个独立的 fetch，到达顺序没有保证；串成一条链，上一条确认后再发下一条
  private chain: Promise<unknown> = Promise.resolve();
  /** 已经暂停（标签移去别的窗口）：之后链上的操作不再发，发了 Rust 也当作旧窗口的操作拒掉 */
  private detached = false;

  /** pipe 为 null：只做文件操作的句柄（fileAccess），收不到推送，不能 detach */
  constructor(
    private readonly id: string,
    readonly hostKeyFingerprint: string | null,
    private readonly pipe: ShellPipe | null,
    /** 这次连接用到的旧算法；adopt、fileAccess 拿到的句柄不知道，不带 */
    readonly legacyAlgorithms?: LegacyAlgorithm[],
  ) {}

  /** Rust 那头的会话编号（ssh_connect 回的）。「AI 接入」的文件工具放行时交还给 Rust（AiReply 的 grant.session） */
  get ref(): string {
    return this.id;
  }

  /**
   * 暂停推送，标签要移到别的窗口（docs/specs/tab-windows.md）。请求排在链上已有的按键后面发：先敲的字先送到服务器。
   * session_detach 的回复和原 Channel 上的「已暂停」标记都到了才兑现，这时标记之前的输出都已交给 onData
   */
  async detach(): Promise<void> {
    const pipe = this.pipe;
    if (!pipe) throw new Error('当前平台不支持移动会话');
    const paused = pipe.gate.untilClosed();
    const request = this.chain.then(() => invoke('session_detach', { id: this.id }));
    this.chain = request.catch(() => {});
    await request.catch(rethrow);
    this.detached = true;
    await paused;
  }

  /**
   * 服务器之间复制（SshSession.copyFrom，docs/specs/tab-windows.md「在两台服务器之间复制文件」）：并排两块之间拖、
   * 复制后到另一个连接粘贴（docs/specs/split-view.md），以及主窗口、小窗之间拖文件（下面的 fileDrag）
   */
  readonly copyFrom = this.copyBetween.bind(this);

  /** 从另一条会话（source 是它的 ref）复制一项到本会话，两台服务器之间直接传（commands.rs 的 sftp_copy_between） */
  private copyBetween(
    source: string,
    from: string,
    to: string,
    isDir: boolean,
    onProgress?: (p: TransferProgress) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    const progress = new Channel<TransferProgress>();
    progress.onmessage = (p) => onProgress?.(p);
    return cancellable(
      signal,
      (transferId) =>
        call('sftp_copy_between', { src: source, dst: this.id, from, to, isDir, transferId, onProgress: progress }),
      '复制',
    );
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
    this.chain = this.chain
      .then(() => (this.detached ? undefined : op()))
      .catch((err: unknown) => {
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

// packages/ui 的入口没导出这两个类型，从 SshBackend 上取（types.ts 的 BackupPlatform、BackupOpenResult）
type BackupPlatform = NonNullable<SshBackend['backup']>;
type BackupOpenResult = Awaited<ReturnType<BackupPlatform['open']>>;

/**
 * 完整备份，见 src-tauri/src/backup.rs（docs/specs/backup.md）。机密原文只在 Rust：导出时 Rust 自己去保险箱取，
 * 导回时解开的机密留在 Rust 的内存里，等 applySecrets 写进保险箱或 discard 清掉，这边只拿到编号和密文。
 * 选文件、读文件也交给 Rust：备份常放在网盘里，“仅在线”的文件网页内核读不出来（src-tauri/src/local_file.rs）
 */
const backup: BackupPlatform = {
  seal: (passphrase, createdAt, app, data, secretIds) =>
    call<string>('backup_seal', { passphrase, createdAt, app, data, secretIds }),
  open: (passphrase, file) => call<BackupOpenResult>('backup_open', { passphrase, file }),
  existingSecrets: (ids) => call<string[]>('backup_existing_secrets', { ids }),
  applySecrets: (writes) => call('backup_apply_secrets', { writes }),
  discard: () => call('backup_discard'),
  pickFile: () => call<LocalTextFile | null>('backup_pick_file'),
};

// ---------- AI 接入（docs/specs/ai-channel.md），和 src-tauri/src/ai_channel.rs 对应 ----------
// Rust 只转交：收到 AI 的请求发 `ai-request` 事件给主窗口，前端答复后用 `ai_reply` 送回；
// 没等到答复就作废了（转接程序断开、超时）发 `ai-cancel`，前端拿它中止那次处理

// packages/ui 的入口没导出这几个类型，从 SshBackend 上取（types.ts 的 AiChannelPlatform、AiRequest、AiReply）
type AiChannelPlatform = NonNullable<SshBackend['aiChannel']>;
type AiRequestHandler = Parameters<AiChannelPlatform['onRequest']>[0];
type AiRequest = Parameters<AiRequestHandler>[0];
type AiReply = Awaited<ReturnType<AiRequestHandler>>;

/** ai-request 事件的负载 */
type AiRequestEvent = AiRequest & { id: string };

let aiHandler: AiRequestHandler | null = null;
let aiListening = false;
/** 还在处理的请求：编号 → 中止它（收到 ai-cancel 时） */
const aiInflight = new Map<string, AbortController>();

/** 主窗口里一直听着：还没挂 handler 时来的请求也要答复，不然 AI 那头要等到超时 */
function ensureAiListener(): void {
  if (aiListening || getCurrentWebviewWindow().label !== MAIN_LABEL) return;
  aiListening = true;
  listenHere('ai-request', (payload) => {
    const { id, client, tool, args } = payload as AiRequestEvent;
    const handler = aiHandler;
    const ctl = new AbortController();
    if (typeof id === 'string') aiInflight.set(id, ctl);
    const answer: Promise<AiReply> = handler
      ? handler({ client, tool, args }, ctl.signal).catch((err: unknown) => ({
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        }))
      : Promise.resolve({ ok: false, error: 'EverShell 尚未就绪，请稍后重试' });
    // 原样交给 Rust：文件工具放行时是 { ok: true, grant: { session } }，文件内容不经过这里（src-tauri/src/ai_channel.rs）。
    // 已作废的 Rust 那头不认，照样交回也无妨
    void answer.then((reply) => {
      if (aiInflight.get(id) === ctl) aiInflight.delete(id);
      return invoke('ai_reply', { id, reply }).catch(() => {});
    });
  });
  // 这次调用作废：AI 那头已经不等了，没写进终端的不再写，开着的确认框关掉（core/ai-channel.ts）
  listenHere('ai-cancel', (payload) => {
    const id = (payload as { id?: unknown } | null)?.id;
    if (typeof id !== 'string') return;
    const ctl = aiInflight.get(id);
    aiInflight.delete(id);
    ctl?.abort();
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

/** 画面和声音是原始字节（ArrayBuffer），按首字节区分；其余是一条 JSON；暂停时最后一条是「已暂停」标记 */
type RdpEvent = ArrayBuffer | Uint8Array | RdpJsonEvent | Detached;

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

/**
 * 一条远程桌面会话的推送，rdp_connect 和 session_attach 的 Channel 共用。会话对象建好（bind）之前到的先攒着
 * （Rust 连上、接上以后马上开始推画面），bind 后的下一轮事件循环再送，界面那时已经拿到 session
 */
class RdpPipe {
  readonly gate = new PauseGate();
  readonly channel = new Channel<RdpEvent>();
  private early: RdpEvent[] | null = [];
  private session: TauriRdpSession | null = null;

  constructor(private readonly handlers: RdpHandlers) {
    this.channel.onmessage = (msg) => (this.early ? this.early.push(msg) : this.dispatch(msg));
  }

  bind(session: TauriRdpSession): void {
    this.session = session;
    setTimeout(() => {
      const queued = this.early ?? [];
      this.early = null;
      for (const msg of queued) this.dispatch(msg);
    }, 0);
  }

  private dispatch(msg: RdpEvent): void {
    if (this.gate.closed) return;
    if (msg instanceof ArrayBuffer || msg instanceof Uint8Array) {
      rdpRaw(msg, this.handlers, (bytes) => this.session?.ack(bytes));
    } else if (msg && typeof msg === 'object') {
      if (isDetached(msg)) return this.gate.close();
      if ('exit' in msg) this.session?.markEnded();
      rdpJson(msg, this.handlers);
    }
  }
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
  /** 已经暂停（标签移去别的窗口）：之后链上的操作不再发（同 TauriSession） */
  private detached = false;

  constructor(
    private readonly id: string,
    facts: RdpFacts,
    private readonly pipe: RdpPipe,
  ) {
    this.fingerprint = facts.fingerprint;
    this.subject = facts.subject;
    this.notAfter = facts.notAfter ?? null;
    this.tlsVersion = facts.tlsVersion;
    this.nla = facts.nla;
    this.width = facts.width;
    this.height = facts.height;
  }

  /** Rust 那头的会话编号，别的窗口用 rdp.adopt 接上时用 */
  get ref(): string {
    return this.id;
  }

  /**
   * 暂停推送，标签要移到别的窗口（同 TauriSession.detach）。请求排在链上已有的输入后面发：界面先发的「松开所有按键」先送到，
   * 之后来的输入不再并进那一批，免得松开以后又按下。暂停期间 Rust 丢掉画面和声音，接上时补一整幅
   */
  async detach(): Promise<void> {
    const paused = this.pipe.gate.untilClosed();
    this.batch = null;
    const request = this.chain.then(() => invoke('session_detach', { id: this.id }));
    this.chain = request.catch(() => {});
    await request.catch(rethrow);
    this.detached = true;
    await paused;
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
    if (!this.detached) this.batch = batch;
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

  stats(): Promise<RdpStats> {
    return invoke('rdp_stats', { id: this.id });
  }

  // 已经收到 exit 的也照样发一次，Rust 那边万一还留着这条会话就清掉；会话已经不在时的报错不用管。
  // 已经移去别的窗口的不发：连接归那个窗口了（Rust 也会拒掉）
  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.ended = true;
    this.batch = null;
    this.chain = this.chain
      .then(() => (this.detached ? undefined : invoke('rdp_close', { id: this.id })))
      .catch(() => {});
  }

  /** 连接已经结束（收到 exit）：之后的调用不再发给 Rust，免得控制台里一串「会话不存在」 */
  markEnded(): void {
    this.ended = true;
  }

  // 只打印报错，不打印参数：输入、剪贴板都是用户的数据
  private enqueue(op: () => Promise<unknown>): void {
    if (this.ended || this.detached) return;
    this.batch = null;
    this.chain = this.chain
      .then(() => (this.detached ? undefined : op()))
      .catch((err: unknown) => {
        console.error(`[rdp ${this.id}]`, err);
      });
  }
}

const rdp: RdpPlatform = {
  async connect(options: RdpConnectOptions, handlers: RdpHandlers): Promise<RdpSession> {
    const { signal, domain, trustOnce, ...rest } = options;
    // 密码只在这份参数里，不打印
    const opts = { ...rest, domain: domain || null, trustOnce: trustOnce || null };
    // connect 兑现之前到的推送先攒着，兑现后的下一轮事件循环再送（RdpPipe）
    const pipe = new RdpPipe(handlers);

    const connectId = signal ? `${RDP_CONNECT_PREFIX}${++rdpConnectSeq}` : null;
    // 取消可能比连接请求先到 Rust，那边会记下（同 ssh_connect_cancel）
    const cancel = () => void invoke('rdp_connect_cancel', { connectId }).catch(() => {});
    const connecting = invoke<RdpConnectReply>('rdp_connect', { opts, connectId, onEvent: pipe.channel });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      const reply = await connecting.catch(rdpConnectError);
      const session = new TauriRdpSession(reply.id, reply, pipe);
      // 取消晚了一步、连接已经建好：马上断开，不留一个占着 Windows 登录的会话
      if (signal?.aborted) {
        session.close();
        throw new Error('连接已取消');
      }
      pipe.bind(session);
      return session;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
  /**
   * 接上别的窗口暂停过的会话（docs/specs/tab-windows.md）：Rust 先推当前大小，再推一整幅画面，然后照常推。
   * 证书信息、分辨率由搬出的窗口带过来。接上之前到的推送同 connect 先攒着
   */
  async adopt(ref: string, facts: RdpFacts, handlers: RdpHandlers): Promise<RdpSession> {
    const pipe = new RdpPipe(handlers);
    await invoke<{ ended: boolean }>('session_attach', { id: ref, onEvent: pipe.channel }).catch(rethrow);
    const session = new TauriRdpSession(ref, facts, pipe);
    pipe.bind(session);
    return session;
  },
};

// ---------- 高性能模式（docs/specs/high-performance-v2.md），和 src-tauri/src/stream/manager.rs、host/ 对应 ----------

/** stream_connect 的回复，见 stream/session.rs 的 ConnectReply */
interface StreamConnectReply {
  id: string;
  width: number;
  height: number;
  bitrateKbps: number;
  clipboard?: boolean;
  /** 能经控制通道查、改那台显示器的缩放和分辨率 */
  remoteDisplay?: boolean;
}

/** 推送里的远程指针，见 stream/session.rs 的 Pointer。图像是 base64 */
type StreamPointerJson =
  | { kind: 'default' | 'hidden' | 'inFrame' }
  | { kind: 'bitmap'; w: number; h: number; hotX: number; hotY: number; rgba: string; scale: number };

/** Channel 上的推送，见 stream/session.rs 的 Event。服务器给的文字 Rust 已清洗 */
type StreamEvent =
  | { resized: { width: number; height: number } }
  | { exit: { kind: StreamExit['kind']; message: string | null; retry: boolean } }
  | { pointer: StreamPointerJson }
  | { clipboard: string }
  | { clipboardImage: { width: number; height: number } }
  | { clipboardFileError: { name: string; reason: StreamFileErrorReason } }
  | { clipboardFiles: boolean }
  | { waiting: StreamWaiting };

const STREAM_REASONS: readonly StreamErrorReason[] = ['unreachable', 'busy', 'revoked', 'hostChanged', 'mismatch', 'other'];
/** 剪贴板里的文件传不了的原因，见 stream/session.rs 的 FileErrorReason */
const STREAM_FILE_ERRORS: readonly StreamFileErrorReason[] = ['notFound', 'denied', 'changed', 'io', 'tooLarge', 'expired', 'other'];
const STREAM_WAITING: readonly StreamWaiting[] = ['firstFrame'];
/** stream_probe 的回复，见 stream/host/mod.rs 的 ProbeState */
const STREAM_PROBES: readonly StreamHostProbe[] = ['present', 'other', 'absent', 'unreachable'];
/** stream_enroll 的错误种类，见 stream/host/mod.rs 的 EnrollKind */
const STREAM_ENROLL_FAILURES: readonly StreamEnrollFailure[] = [
  'denied',
  // 已授权的设备已达上限：Rust 一侧细分出这一种之前报 unavailable
  'full',
  'notAllowed',
  'rateLimited',
  'notSupported',
  'mismatch',
  'unreachable',
  'timeout',
  'unavailable',
  'unverified',
  'cancelled',
  'other',
];

/** 版本不一致时的 { host, ours }（Rust 的 Versions）；不像样的当作没有 */
function streamVersions(v: unknown): StreamVersions | null {
  if (!v || typeof v !== 'object') return null;
  const x = v as { host?: unknown; ours?: unknown };
  if (typeof x.ours !== 'string' || (x.host !== null && typeof x.host !== 'string')) return null;
  return { host: x.host, ours: x.ours };
}

/** stream_enroll 的错误是 { kind, retryAfterSecs?, versions? }（stream/host/mod.rs 的 EnrollError），还原成 StreamEnrollError */
function enrollError(err: unknown): never {
  if (err && typeof err === 'object' && 'kind' in err) {
    const e = err as { kind: unknown; retryAfterSecs?: unknown; versions?: unknown };
    const kind = STREAM_ENROLL_FAILURES.includes(e.kind as StreamEnrollFailure) ? (e.kind as StreamEnrollFailure) : 'other';
    const secs = typeof e.retryAfterSecs === 'number' && Number.isFinite(e.retryAfterSecs) && e.retryAfterSecs > 0 ? Math.ceil(e.retryAfterSecs) : null;
    throw new StreamEnrollError(kind, kind === 'rateLimited' ? (secs ?? 60) : null, kind === 'mismatch' ? streamVersions(e.versions) : null);
  }
  throw new StreamEnrollError('other');
}
const STREAM_EXIT_KINDS: readonly StreamExit['kind'][] = ['closed', 'host', 'network'];
const STREAM_PREFIX = `h${Date.now().toString(36)}-`;
let streamSeq = 0;

/** stream_connect 的错误是 { reason, message }（stream/session.rs 的 StreamError），还原成 StreamError */
function streamError(err: unknown): never {
  if (err && typeof err === 'object' && 'reason' in err && 'message' in err) {
    const e = err as { reason: unknown; message: unknown; versions?: unknown };
    const reason = STREAM_REASONS.includes(e.reason as StreamErrorReason) ? (e.reason as StreamErrorReason) : 'other';
    throw new StreamError(reason, typeof e.message === 'string' ? e.message : '', reason === 'mismatch' ? streamVersions(e.versions) : null);
  }
  throw new StreamError('other', err instanceof Error ? err.message : String(err));
}

/** 连续的绝对移动只留最后一个，连续的相对移动合成一个（都不带按键状态，合并不影响点击和拖动） */
function pushStreamInput(batch: StreamInputEvent[], event: StreamInputEvent): void {
  const last = batch[batch.length - 1];
  if (event.t === 'move' && last?.t === 'move') batch[batch.length - 1] = event;
  else if (event.t === 'moveBy' && last?.t === 'moveBy') batch[batch.length - 1] = { t: 'moveBy', dx: last.dx + event.dx, dy: last.dy + event.dy };
  else batch.push(event);
}

/** 一路高性能会话的推送。connect 兑现之前到的先攒着，兑现后的下一轮事件循环再送（同 RdpPipe） */
class StreamPipe {
  readonly channel = new Channel<StreamEvent>();
  private early: StreamEvent[] | null = [];
  private session: TauriStreamSession | null = null;

  constructor(private readonly handlers: StreamHandlers) {
    this.channel.onmessage = (msg) => {
      // 「在等什么」本来就是连接兑现之前的事：不攒着，马上给
      if (msg && typeof msg === 'object' && 'waiting' in msg) {
        if (STREAM_WAITING.includes(msg.waiting)) this.handlers.onWaiting?.(msg.waiting);
        return;
      }
      if (this.early) this.early.push(msg);
      else this.dispatch(msg);
    };
  }

  bind(session: TauriStreamSession): void {
    this.session = session;
    setTimeout(() => {
      const queued = this.early ?? [];
      this.early = null;
      for (const msg of queued) this.dispatch(msg);
    }, 0);
  }

  private dispatch(msg: StreamEvent): void {
    if (!msg || typeof msg !== 'object') return;
    if ('resized' in msg) this.handlers.onResized(msg.resized.width, msg.resized.height);
    else if ('pointer' in msg) {
      const p = msg.pointer;
      if (!p || typeof p !== 'object') return;
      let pointer: StreamPointer;
      let scale = 1;
      if (p.kind === 'bitmap') {
        pointer = { kind: 'bitmap', w: p.w, h: p.h, hotX: p.hotX, hotY: p.hotY, rgba: base64Pixels(p.rgba) };
        scale = typeof p.scale === 'number' && Number.isFinite(p.scale) && p.scale > 0 ? p.scale : 1;
      } else pointer = { kind: p.kind === 'hidden' || p.kind === 'inFrame' ? p.kind : 'default' };
      this.handlers.onPointer?.(pointer, scale);
    } else if ('clipboard' in msg) {
      if (typeof msg.clipboard === 'string') this.handlers.onClipboard?.(msg.clipboard);
    } else if ('clipboardImage' in msg) {
      const size = msg.clipboardImage;
      if (size && typeof size.width === 'number' && typeof size.height === 'number') this.handlers.onClipboardImage?.({ width: size.width, height: size.height });
    } else if ('clipboardFileError' in msg) {
      const e = msg.clipboardFileError;
      if (e && typeof e.name === 'string')
        this.handlers.onClipboardFileError?.({ name: e.name, reason: STREAM_FILE_ERRORS.includes(e.reason) ? e.reason : 'other' });
    } else if ('clipboardFiles' in msg) {
      this.handlers.onClipboardFiles?.(msg.clipboardFiles === true);
    } else if ('exit' in msg) {
      this.session?.markEnded();
      const kind = STREAM_EXIT_KINDS.includes(msg.exit.kind) ? msg.exit.kind : 'network';
      // retry 缺了（不该发生）按「值得重连」算：和以前的行为一样
      this.handlers.onExit({ kind, message: typeof msg.exit.message === 'string' ? msg.exit.message : null, retry: msg.exit.retry !== false });
    }
  }
}

class TauriStreamSession implements StreamSession {
  readonly width: number;
  readonly height: number;
  readonly bitrateKbps: number;
  /** 只有能同步文字剪贴板的会话（连接时开了共享文字）才有 */
  readonly setClipboard?: (text: string) => void;
  /** 同 setClipboard：只有连接时开了共享文字的会话才有。图片在 Rust 的缓存里，这里只传凭据 */
  readonly sendClipboardImage?: (token: number) => Promise<void>;
  /** 同上：文件的路径在 Rust 的缓存里 */
  readonly sendClipboardFiles?: (token: number) => Promise<void>;
  readonly clearClipboardFiles?: () => void;
  readonly receiveClipboardImages?: (on: boolean) => void;
  readonly stopClipboard?: () => void;
  /** 只有有控制通道的会话才有 */
  readonly remoteDisplay?: () => Promise<StreamRemoteDisplay>;
  readonly setRemoteDisplay?: (change: StreamRemoteDisplayChange) => Promise<StreamRemoteDisplay>;
  // invoke 的到达顺序没有保证：串成一条链（同 TauriRdpSession），输入按调用顺序发出
  private chain: Promise<unknown> = Promise.resolve();
  /** 链上最后一个还没发出的输入批次：这期间来的输入并进去 */
  private batch: StreamInputEvent[] | null = null;
  /** setView 每帧只发一次，只发最新的位置 */
  private view: StreamViewRect | null = null;
  private viewFrame = 0;
  private ended = false;
  private closing = false;

  constructor(
    private readonly id: string,
    reply: StreamConnectReply,
  ) {
    this.width = reply.width;
    this.height = reply.height;
    this.bitrateKbps = reply.bitrateKbps;
    // 本机复制的文字进输入链：和按键的先后不乱（同 TauriRdpSession.setClipboard），不打印内容
    if (reply.clipboard === true) this.setClipboard = (text) => this.enqueue(() => invoke('stream_set_clipboard', { id: this.id, text }));
    // 本机复制的图片也进输入链：公告排在之后的粘贴键前面（src-tauri/src/stream/manager.rs 的 stream_set_clipboard_image）
    // 文件同样：公告、撤销和按键的先后不乱（stream_set_clipboard_files 最多等 1 秒）
    if (reply.clipboard === true) {
      const sendCopied = (command: string) => (token: number) => {
        if (this.ended) return Promise.reject(new Error('连接已断开'));
        this.batch = null;
        const request = this.chain.then(() => invoke<void>(command, { id: this.id, token }));
        this.chain = request.catch(() => {});
        return request;
      };
      this.sendClipboardImage = sendCopied('stream_set_clipboard_image');
      this.sendClipboardFiles = sendCopied('stream_set_clipboard_files');
      this.clearClipboardFiles = () => this.enqueue(() => invoke('stream_clear_clipboard_files', { id: this.id }));
      this.receiveClipboardImages = (on) => this.enqueue(() => invoke('stream_receive_clipboard_images', { id: this.id, on }));
      // 不进输入链：马上生效，链上排着的剪贴板命令到了 Rust 那边也不再放行
      this.stopClipboard = () => {
        if (this.ended) return;
        invoke('stream_stop_clipboard', { id: this.id }).catch((err: unknown) => console.error(`[stream ${this.id}]`, err));
      };
    }
    // 经控制通道查、改那台显示器（src-tauri/src/stream/host/remote.rs）。不进输入链：要等对方回答，不挡按键
    if (reply.remoteDisplay === true) {
      this.remoteDisplay = () =>
        this.ended ? Promise.reject(new Error('连接已断开')) : call<StreamRemoteDisplay>('stream_remote_display', { id: this.id });
      this.setRemoteDisplay = (change) =>
        this.ended ? Promise.reject(new Error('连接已断开')) : call<StreamRemoteDisplay>('stream_set_remote_display', { id: this.id, change });
    }
  }

  /** 连着改画质，进输入链：和按键的先后不乱 */
  applySettings(settings: StreamSettings): Promise<number> {
    if (this.ended) return Promise.reject(new Error('连接已断开'));
    this.batch = null;
    const request = this.chain.then(() => invoke<number>('stream_apply_settings', { id: this.id, settings }));
    this.chain = request.catch(() => {});
    return request;
  }

  input(events: StreamInputEvent[]): void {
    if (this.ended || events.length === 0) return;
    if (this.batch) {
      for (const e of events) pushStreamInput(this.batch, e);
      return;
    }
    const batch: StreamInputEvent[] = [];
    for (const e of events) pushStreamInput(batch, e);
    this.enqueue(() => {
      if (this.batch === batch) this.batch = null;
      return invoke('stream_input', { id: this.id, events: batch });
    });
    this.batch = batch;
  }

  typeText(text: string): Promise<void> {
    if (this.ended) return Promise.reject(new Error('无法输入文字：连接已断开'));
    this.batch = null;
    const request = this.chain.then(() => invoke('stream_type_text', { id: this.id, text }));
    this.chain = request.catch(() => {});
    return request.then(() => undefined, rethrow);
  }

  setView(rect: StreamViewRect): void {
    if (this.ended) return;
    this.view = rect;
    // 藏起来马上发：窗口最小化时 requestAnimationFrame 停了，等不到下一帧
    if (!rect.visible) {
      if (this.viewFrame) cancelAnimationFrame(this.viewFrame);
      this.viewFrame = 0;
      invoke('stream_set_view', { id: this.id, rect }).catch(() => {});
      return;
    }
    if (this.viewFrame) return;
    this.viewFrame = requestAnimationFrame(() => {
      this.viewFrame = 0;
      const next = this.view;
      if (!next || this.ended) return;
      // 不进输入链：摆放和输入互不等待，先后无所谓
      invoke('stream_set_view', { id: this.id, rect: next }).catch(() => {});
    });
  }

  stats(): Promise<StreamStats> {
    return call<StreamStats>('stream_stats', { id: this.id });
  }

  // 已经收到 exit 的也照样发一次：Rust 那边万一还留着就清掉；会话已经不在时的报错不用管
  close(): void {
    if (this.closing) return;
    this.closing = true;
    this.ended = true;
    this.batch = null;
    if (this.viewFrame) cancelAnimationFrame(this.viewFrame);
    this.viewFrame = 0;
    this.chain = this.chain.then(() => invoke('stream_close', { id: this.id })).catch(() => {});
  }

  markEnded(): void {
    this.ended = true;
  }

  // 只打印报错，不打印参数：输入是用户的数据
  private enqueue(op: () => Promise<unknown>): void {
    if (this.ended) return;
    this.batch = null;
    this.chain = this.chain.then(op).catch((err: unknown) => {
      console.error(`[stream ${this.id}]`, err);
    });
  }
}

const stream: StreamPlatform = {
  localDisplay: () => call<LocalDisplay>('stream_local_display'),
  onLocalDisplayChange(cb) {
    const channel = new Channel<null>();
    channel.onmessage = () => cb();
    let stopped = false;
    const id = invoke<number>('stream_display_watch', { onChange: channel }).catch(() => null);
    return () => {
      if (stopped) return;
      stopped = true;
      void id.then((n) => (n === null ? undefined : invoke('stream_display_unwatch', { id: n }).catch(() => {})));
    };
  },
  async connect(options: StreamConnectOptions, handlers: StreamHandlers): Promise<StreamSession> {
    const { signal, ...opts } = options;
    const pipe = new StreamPipe(handlers);
    const connectId = signal ? `${STREAM_PREFIX}${++streamSeq}` : null;
    // 取消可能比连接请求先到 Rust，那边会记下
    const cancel = () => void invoke('stream_connect_cancel', { connectId }).catch(() => {});
    // 凭据只在这份参数里，不打印
    const connecting = invoke<StreamConnectReply>('stream_connect', { opts, connectId, onEvent: pipe.channel });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      const reply = await connecting.catch(streamError);
      const session = new TauriStreamSession(reply.id, reply);
      // 取消晚了一步、已经连上：马上断开
      if (signal?.aborted) {
        session.close();
        throw new StreamError('other', '连接已取消');
      }
      pipe.bind(session);
      return session;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
  describeCredential,
  // 探测、登记（src-tauri/src/stream/host）。取消可能比请求先到 Rust，那边会记下
  async probeHost(host: string, port: number, reachPort: number, signal?: AbortSignal): Promise<StreamHostProbe> {
    const probeId = signal ? `${STREAM_PREFIX}probe-${++streamSeq}` : null;
    const cancel = () => void invoke('stream_probe_cancel', { probeId }).catch(() => {});
    const probing = invoke<string>('stream_probe', { host, port, reachPort, probeId });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      const state = await probing.catch(rethrow);
      return STREAM_PROBES.includes(state as StreamHostProbe) ? (state as StreamHostProbe) : 'unreachable';
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
  async enroll(request: StreamEnrollRequest, existing: string | null, signal?: AbortSignal): Promise<string> {
    const enrollId = signal ? `${STREAM_PREFIX}enroll-${++streamSeq}` : null;
    const cancel = () => void invoke('stream_enroll_cancel', { enrollId }).catch(() => {});
    // 密码只在这份参数里，不打印
    const enrolling = invoke<string>('stream_enroll', { request, existing, enrollId });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      return await enrolling.catch(enrollError);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
  // 本机附带的高性能组件版本（resources/host/host-version.txt）：启动时问一次，问到之前没有
  get hostVersion(): string | undefined {
    return hostVersion ?? undefined;
  },
  // 经远程桌面安装、更新、卸载（src-tauri/src/stream/host/installer.rs）。取消可能比请求先到 Rust
  async hostJob(host: string, via: StreamVia, job: StreamHostJob, handlers: { onStep(step: StreamHostStep): void }, signal?: AbortSignal): Promise<void> {
    const onStep = new Channel<StreamHostStep>();
    onStep.onmessage = (step) => {
      if (step === 'launch' || step === 'confirm' || step === 'install') handlers.onStep(step);
    };
    const jobId = signal ? `${STREAM_PREFIX}host-${++streamSeq}` : null;
    const cancel = () => void invoke('stream_host_job_cancel', { jobId }).catch(() => {});
    const running = invoke<void>('stream_host_job', { host, via: { kind: 'rdp', ref: via.ref }, job, jobId, onStep });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      await running.catch(rethrow);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
  // 存进「下载」文件夹，兑现完整路径。复制很快，不接取消
  saveInstaller: () => call<string>('stream_save_installer'),
  // 经控制通道请那台电脑撤销本机的授权；凭据只在这份参数里，不打印
  revokeSelf: (host, credential) => call<void>('stream_revoke_self', { host, credential }),
  // 把远程桌面的会话交回那台电脑的屏幕（src-tauri/src/stream/host/handover.rs）。取消可能比请求先到 Rust
  async handOver(host: string, via: StreamVia, credential: string, signal?: AbortSignal): Promise<boolean> {
    const handOverId = signal ? `${STREAM_PREFIX}handover-${++streamSeq}` : null;
    const cancel = () => void invoke('stream_hand_over_cancel', { handOverId }).catch(() => {});
    // 凭据只在这份参数里，不打印
    const running = invoke<boolean>('stream_hand_over', { host, credential, via: { kind: 'rdp', ref: via.ref }, handOverId });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      return (await running.catch(rethrow)) === true;
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
};

/** 本机附带的高性能组件版本：没有安装包资源时为 null */
let hostVersion: string | null = null;
if (isMac && IS_MAIN)
  void invoke<string | null>('stream_host_version')
    .then((v) => (hostVersion = typeof v === 'string' && v ? v : null))
    .catch(() => {});

/**
 * 本机剪贴板由 Rust 直接读写（src-tauri/src/clipboard.rs）：网页的 navigator.clipboard.readText() 在 WKWebView 中
 * 会先弹「粘贴」按钮，不是用户操作引起的读取可能被拒绝，远程桌面每次回到画面都要读
 */
const clipboard: ClipboardPlatform = {
  readText: (reason) => call<string | null>('clipboard_read_text', { reason: reason ?? null }),
  writeText: (text) => call('clipboard_write_text', { text }),
  // 文字，或者图片、文件的描述（高性能模式用）；图片数据、文件路径留在 Rust 里，见 clipboard.rs 的 clipboard_read
  read: (reason, files) => call<LocalClip>('clipboard_read', { reason: reason ?? null, files: files === true }),
};

// ---------- 窗口间消息（src-tauri/src/window_msg.rs） ----------
// Tauri 的事件谁都能发，负载里的「我是谁」可以伪造。主窗口和小窗之间的消息（AI 的工具调用、确认框和答案）、菜单栏单击
// 改走 Rust：每个窗口把一个 Channel 登记成自己的收件箱，发消息用 window_msg_send，由 Rust 填上调用方窗口的真实标签名。
// Channel 只能送回登记它的网页，别的网页塞不进来，所以收到的 from 可信

/** 收件箱里的一条（和 window_msg.rs 的 Mail 对应）。msg 的 from 由 Rust 填；gone、return、menu 只有 Rust 发得出 */
type Mail =
  | { kind: 'msg'; from: string; message: unknown }
  /** 小窗没了（发给主窗口） */
  | { kind: 'gone'; label: string }
  /** 小窗要把会话放回来（发给主窗口）：from 是 Rust 记的发起窗口，凭 token 另取包（不带包） */
  | { kind: 'return'; token: string; from: string; slot: number | null }
  /** 菜单栏单击了我们的某一项（发给在前面的窗口） */
  | { kind: 'menu'; id: string }
  // 下面几种和拖动有关（docs/specs/tab-windows.md「拖动」，src-tauri/src/tearoff.rs、file_drag.rs）
  /** 小窗拖回中，指针对着的插入位置变了（进出标签栏也算）；slot 是 tearoff_zone 报的 slots 的下标（发给主窗口） */
  | { kind: 'tearoffHover'; slot: number | null }
  /** 小窗在主窗口的标签栏上松了手（发给这个小窗） */
  | { kind: 'tearoffDrop'; slot: number }
  /** 别的窗口拖着文件经过本窗口：x、y 是本窗口网页里的坐标，label 是指针旁的文字 */
  | { kind: 'fileDragOver'; x: number; y: number; label: string }
  /** 指针离开了本窗口（到了别的窗口、别的应用上，或者拖动结束） */
  | { kind: 'fileDragLeave' }
  /** 别的窗口拖来的文件在本窗口松了手：随后用 file_drag_take 取内容 */
  | { kind: 'fileDragDrop'; x: number; y: number }
  /** 本窗口发起的文件拖动结束了（松手、取消、超时），每次拖动只发一次 */
  | { kind: 'fileDragEnd'; dropped: boolean };

const mailHandlers = new Set<(mail: Mail) => void>();
/** 本窗口的收件箱登记好了没有；登记失败时清掉，下次用到再登记 */
let inboxReady: Promise<void> | null = null;
/** 本窗口发出的消息一条接一条发，到对方时保持发送顺序（window-rpc 的 state 要先于随后的调用结果到） */
let mailChain: Promise<void> = Promise.resolve();

function openInbox(): Promise<void> {
  if (!inboxReady) {
    const inbox = new Channel<Mail>();
    // 一个处理出错不影响其他处理收到这一条（菜单、小窗消息共用这一个收件箱）
    inbox.onmessage = (mail) => {
      for (const h of [...mailHandlers]) {
        try {
          h(mail);
        } catch (err) {
          console.error('[window-msg]', err);
        }
      }
    };
    const ready = invoke<void>('window_msg_inbox', { inbox }).catch((err: unknown) => {
      if (inboxReady === ready) inboxReady = null;
      throw err;
    });
    inboxReady = ready;
  }
  return inboxReady;
}

/** 收本窗口收件箱里的每一条。返回取消函数 */
function onMail(handler: (mail: Mail) => void): () => void {
  mailHandlers.add(handler);
  void openInbox().catch(() => {});
  return () => void mailHandlers.delete(handler);
}

/**
 * 发给另一个窗口（只许主窗口和小窗互发，Rust 核对）。先等本窗口的收件箱登记好，对方的回复才有地方收；
 * 对方不在时 Rust 报错，这里丢掉，和事件没人收一样（window-rpc 靠「收到」回执的时限认出对方没响应）
 */
function sendMail(to: string, message: unknown): void {
  mailChain = mailChain
    .then(openInbox)
    .then(() => invoke<void>('window_msg_send', { to, message }))
    .catch(() => {});
}

// 主窗口和小窗一启动就登记收件箱：别的窗口可能在本窗口发出第一条消息之前就发来（备用小窗加载完就登记好）
if (IS_MAIN || IS_SESSION) void openInbox().catch(() => {});

/** 本窗口网页左上角的屏幕坐标变了这么多才再报（点） */
const ORIGIN_SLACK = 0.5;

/**
 * 网页左上角的屏幕坐标报给 Rust（window_origin），它换算标签栏、指针在网页里的位置用（docs/specs/tab-windows.md「拖动」）。
 * 只有网页自己量得准：有标题栏的窗口上系统把网页内容往下让出标题栏，窗口的 inner_position 量不出这一段。
 * Rust 存成相对窗口外框的偏移，窗口挪了照样对，所以只在变了时报
 */
function reportOrigin(): void {
  let last: { x: number; y: number } | null = null;
  window.addEventListener(
    'pointermove',
    (e) => {
      const x = e.screenX - e.clientX;
      const y = e.screenY - e.clientY;
      if (last && Math.abs(x - last.x) < ORIGIN_SLACK && Math.abs(y - last.y) < ORIGIN_SLACK) return;
      last = { x, y };
      void invoke('window_origin', { x, y }).catch(() => {});
    },
    { capture: true, passive: true },
  );
}
if (IS_MAIN || IS_SESSION) reportOrigin();

// ---------- 标签移到独立窗口（小窗）、系统菜单栏（docs/specs/tab-windows.md） ----------
// 和 src-tauri/src/session_windows.rs、menu.rs 对应。包里有连接参数（可能含密码、私钥）：只经 invoke 的请求和回复传，
// 不放进事件、不打印。窗口间消息经上面的收件箱，内容由 core/window-rpc.ts 定，里面不放连接参数和文件内容

/**
 * 拖出中的小窗（src-tauri/src/tearoff.rs）：Rust 让它跟着指针走，左键松开就停。交包用 session_window_give，
 * 再让它得到焦点；不拖了就销毁
 */
function tearOff(label: string): TearOff {
  return {
    label,
    async drop(pack) {
      await call('session_window_give', { label, pack });
      // 包已经交出去了，小窗会自己来取：让它得到焦点失败不算移出失败（否则主窗口会在原位再接一次）
      await invoke('tearoff_end', { label, keep: true }).catch(() => {});
    },
    cancel: () => void invoke('tearoff_end', { label, keep: false }).catch(() => {}),
  };
}

/** 主窗口这一头 */
const sessionWindows: WindowsPlatform = {
  // Rust 先用藏着的备用小窗（preloadSessionWindow 预先建的），没有再现建
  open: (pack, opts) =>
    call<string>('session_window_open', {
      pack,
      title: opts.title,
      background: opts.background ?? null,
      at: opts.at ?? null,
    }),
  // 包交给小窗之后它迟迟没报接上：Rust 删掉没取走的包、按出口定归属，小窗没接上就销毁它（session_windows.rs）
  reclaim: (label, ref) => call<boolean>('session_window_reclaim', { label, id: ref }),
  // 小窗要放回：收件箱里只有口令（Rust 发的，from 是 Rust 记的发起窗口，别的网页伪造不了），凭口令取包
  // （null 表示已经作废，不用答复），接上没有都要答复，小窗在等
  onReturn: (handler) =>
    onMail((mail) => {
      if (mail.kind !== 'return') return;
      const { token, from, slot } = mail;
      if (typeof token !== 'string' || typeof from !== 'string' || !from.startsWith(SESSION_PREFIX)) return;
      void (async () => {
        const pack = await invoke<string | null>('session_return_take', { token }).catch(() => null);
        if (pack === null) return;
        const ok = await Promise.resolve()
          .then(() => handler(from, pack, typeof slot === 'number' ? slot : null))
          .catch(() => false);
        await invoke('session_return_done', { token, ok }).catch(() => {});
      })();
    }),
  // 小窗拖回中指针对着的插入位置（Rust 发的，离开标签栏、拖动结束时为 null）
  onReturnHover: (handler) =>
    onMail((mail) => {
      if (mail.kind === 'tearoffHover') handler(typeof mail.slot === 'number' ? mail.slot : null);
    }),
  // 标签栏的范围和插入位置（网页坐标）。界面只在变了时报
  setDropZone: (zone) => void invoke('tearoff_zone', { zone }).catch(() => {}),
  // 把标签拖出成小窗、拖回标签栏只有 Mac 上有（src-tauri/src/tearoff.rs 读指针、挪窗口的系统调用只写了 Mac 的）；
  // 别的系统不提供，标签不响应拖动，右键菜单和菜单栏的「移到新窗口」照常。小窗的位置由 Rust 定（指针处），opts.at 不用
  ...(isMac
    ? {
        beginTearOff: async (opts: SessionWindowOptions) =>
          tearOff(await call<string>('tearoff_begin', { title: opts.title, background: opts.background ?? null })),
      }
    : {}),
  stats: () => call<{ windows: number; sessions: number }>('session_stats'),
  focus: (label) => void invoke('session_window_focus', { label }).catch(() => {}),
  post: (label, message) => {
    if (label.startsWith(SESSION_PREFIX)) sendMail(label, message);
  },
  // from 是 Rust 填的真实发送方，只收小窗的。{ type: 'gone' } 只认 Rust 发的那种：小窗自己发的同样内容丢掉，
  // 免得一个小窗让主窗口以为它（或别的）没了
  listen: (handler) =>
    onMail((mail) => {
      if (mail.kind === 'gone') {
        if (typeof mail.label === 'string' && mail.label.startsWith(SESSION_PREFIX)) handler(mail.label, { type: 'gone' });
        return;
      }
      if (mail.kind !== 'msg' || typeof mail.from !== 'string' || !mail.from.startsWith(SESSION_PREFIX)) return;
      const m = mail.message;
      if (typeof m === 'object' && m !== null && (m as { type?: unknown }).type === 'gone') return;
      handler(mail.from, m);
    }),
};

/**
 * 系统菜单栏：各窗口报自己的状态，哪个窗口在前面菜单栏就用哪个的；单击我们的项时 Rust 只往在前面的窗口的收件箱送
 * { kind: 'menu', id }（不用事件，网页伪造不了）。退出、更新日志、报告问题由 Rust 自己办，不发过来（src-tauri/src/menu.rs）
 */
const menu: MenuPlatform = {
  setState: (patch) => void invoke('menu_state', { patch }).catch(() => {}),
  onAction: (handler) =>
    onMail((mail) => {
      if (mail.kind === 'menu' && typeof mail.id === 'string') handler(mail.id);
    }),
};

// ---------- 跨窗口拖文件（docs/specs/tab-windows.md「在两台服务器之间复制文件」，src-tauri/src/file_drag.rs） ----------
// 指针拖出本窗口时把拖的是什么交给 Rust（不解析，超过 256 KB 拒绝），Rust 跟踪指针、认出下面是我们的哪个窗口，
// 经收件箱通知它（fileDragOver / fileDragLeave / fileDragDrop），松手后那个窗口用 file_drag_take 取内容（只取得到一次）。
// 结束（fileDragEnd）只发给发起的窗口，每次拖动一次，取消的也发

/** 已经交给 Rust、还没收到结束的拖动，按开始的顺序；live 为 false 的是本窗口已经不等它了（取消了） */
interface OutgoingDrag {
  onEnd: (dropped: boolean, error?: string) => void;
  live: boolean;
}
const dragsOut: OutgoingDrag[] = [];
/** 开始、取消一条接一条发：上一次的取消到了 Rust，下一次才开始 */
let dragChain: Promise<void> = Promise.resolve();
let dragEndListening = false;

/** 结束消息不带编号：Rust 对每次开始只发一次结束，按开始的顺序对上 */
function listenDragEnd(): void {
  if (dragEndListening) return;
  dragEndListening = true;
  onMail((mail) => {
    if (mail.kind !== 'fileDragEnd') return;
    const drag = dragsOut.shift();
    if (!drag?.live) return;
    drag.live = false;
    drag.onEnd(mail.dropped === true);
  });
}

/** 收到 fileDragDrop 后取一次内容，分给各个处理（取走即删，不能各取各的） */
const dropHandlers = new Set<(payload: FileDragPayload, at: { x: number; y: number }) => void>();
let dropListening = false;

function listenDrop(): void {
  if (dropListening) return;
  dropListening = true;
  onMail((mail) => {
    if (mail.kind !== 'fileDragDrop' || typeof mail.x !== 'number' || typeof mail.y !== 'number') return;
    const at = { x: mail.x, y: mail.y };
    void invoke<unknown>('file_drag_take')
      .catch(() => null)
      .then((payload) => {
        // Rust 不解析内容，原样交给界面，界面再核对结构（core/file-drag.ts 的 parseFileDragPayload）
        if (typeof payload !== 'object' || payload === null) return;
        for (const h of [...dropHandlers]) h(payload as FileDragPayload, at);
      });
  });
}

const fileDrag: FileDragPlatform = {
  begin(payload, label, onEnd): FileDrag {
    listenDragEnd();
    const drag: OutgoingDrag = { onEnd, live: true };
    let cancelled = false;
    dragChain = dragChain.then(async () => {
      if (cancelled) return;
      // 先排上：结束消息可能比这次 invoke 的回复先到
      dragsOut.push(drag);
      try {
        await invoke('file_drag_begin', { payload, label });
      } catch (err) {
        // Rust 没接（选中的项目过多等）：不会有结束消息，这里就算结束，原因交给来源文件区显示
        const i = dragsOut.indexOf(drag);
        if (i >= 0) dragsOut.splice(i, 1);
        if (drag.live) {
          drag.live = false;
          drag.onEnd(false, err instanceof Error ? err.message : String(err));
        }
      }
    });
    return {
      cancel: () => {
        if (cancelled) return;
        cancelled = true;
        drag.live = false;
        dragChain = dragChain.then(() =>
          dragsOut.includes(drag) ? invoke('file_drag_cancel').then(() => undefined, () => undefined) : undefined,
        );
      },
    };
  },
  onOver: (handler) =>
    onMail((mail) => {
      if (mail.kind === 'fileDragLeave') handler(null);
      else if (mail.kind === 'fileDragOver' && typeof mail.x === 'number' && typeof mail.y === 'number') {
        handler({ x: mail.x, y: mail.y, label: typeof mail.label === 'string' ? mail.label : '' });
      }
    }),
  onDrop: (handler) => {
    listenDrop();
    dropHandlers.add(handler);
    return () => void dropHandlers.delete(handler);
  },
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
  // 高性能模式只有 Mac 版（解码、原生图层、声音用的是系统框架），且只在主窗口（小窗里不提供，契约如此）
  ...(isMac && IS_MAIN ? { stream } : {}),
  // 当前窗口全屏，Mac 上是系统的全屏（独占一个桌面空间）；要 capabilities 里的 core:window:allow-set-fullscreen
  setFullscreen: (on) => getCurrentWindow().setFullscreen(on).catch(rethrow),
  isFullscreen: () => getCurrentWindow().isFullscreen().catch(rethrow),
  onFullscreenChange: watchFullscreen,
  clipboard,
  async connect(options: ConnectOptions, handlers) {
    const { signal, onKeyboardInteractive, ...opts } = options;
    const pipe = new ShellPipe(handlers, onKeyboardInteractive);
    const connectId = signal ? `c${++connectSeq}` : null;
    // 取消可能比连接请求先到 Rust，那边会记下
    const cancel = () => void invoke('ssh_connect_cancel', { connectId }).catch(() => {});
    const connecting = invoke<ConnectReply>('ssh_connect', { opts, connectId, onEvent: pipe.channel });
    if (signal?.aborted) cancel();
    else signal?.addEventListener('abort', cancel, { once: true });
    try {
      const reply = await connecting.catch(connectError);
      return new TauriSession(reply.id, reply.fingerprint, pipe, reply.legacy ?? []);
    } finally {
      signal?.removeEventListener('abort', cancel);
    }
  },
  // 接上别的窗口暂停过的会话（docs/specs/tab-windows.md）：排着的输出按序补过来，补发可能比这次 invoke 的回复先到；
  // 暂停期间连接已经结束的（回复里 ended 为 true），退出也在补发里，界面照常收到 onExit
  async adopt(ref, facts, handlers) {
    const pipe = new ShellPipe(handlers);
    await invoke<{ ended: boolean }>('session_attach', { id: ref, onEvent: pipe.channel }).catch(rethrow);
    return new TauriSession(ref, facts.hostKeyFingerprint, pipe);
  },
  // SFTP 命令本来就不分窗口（commands.rs 不核对窗口），会话在小窗里时主窗口的编辑器拿它读写文件
  fileAccess: (ref) => new TauriSession(ref, null, null),
  // 小窗（主窗口这一头）只在主窗口里有；系统菜单栏只有 Mac 有（lib.rs 只在 Mac 上挂菜单），
  // 别的平台的同一套项放进界面自己的「≡」菜单（docs/specs/tab-windows.md「菜单栏」）
  ...(IS_MAIN ? { windows: sessionWindows } : {}),
  // 主窗口、小窗之间拖文件（服务器之间复制）。只有 Mac 上有（src-tauri/src/file_drag.rs 认指针下面的窗口只写了 Mac 的）；
  // 别的系统不提供，指针出了窗口照旧是本窗口里的拖动
  ...(isMac && (IS_MAIN || IS_SESSION) ? { fileDrag } : {}),
  ...(isMac ? { menu } : {}),
  secrets,
  sync,
  backup,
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
  // Mac 用 AppKit 列；别的系统 Rust 返回 null，界面改用检测名单（src-tauri/src/fonts.rs）
  listFonts: () => call<string[] | null>('local_monospace_fonts'),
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

// ---------- 独立窗口：编辑器（docs/specs/remote-edit.md）、连接管理器（docs/specs/manager-window.md）、AI 接入、会话小窗 ----------
// 和 src-tauri/src/windows.rs、session_windows.rs 对应。几个窗口加载同一个页面，按窗口标签决定显示哪个界面
// （窗口标签名、事件名的常量在文件开头）

export type WindowKind = 'main' | 'editor' | 'manager' | 'ai' | 'session';

export function windowKind(): WindowKind {
  const label = getCurrentWebviewWindow().label;
  // 会话小窗（含藏着的备用小窗）：标签名 session-<序号>
  if (label.startsWith(SESSION_PREFIX)) return 'session';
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

/** 小窗等「包到了」提醒的监听登记完了没有（onPack 调了以后才有；取包前等它） */
let packListening: Promise<void> = Promise.resolve();

/**
 * 会话小窗这一头（docs/specs/tab-windows.md，src-tauri/src/session_windows.rs）。包只经 invoke 的回复拿：
 * 现建的小窗加载好自己来取；备用小窗、拖出的小窗早就加载好了，等 session-pack 提醒再取
 */
export const sessionWindowHost: SessionWindowHost = {
  // 等提醒的监听登记好了再取：登记之前 Rust 存的包，这次取得到；之后存的，提醒收得到
  take: () =>
    packListening
      .then(() => invoke<string | null>('session_window_take'))
      .catch(() => null),
  onPack: (handler) => {
    const off = getCurrentWebviewWindow().listen(SESSION_PACK, () => handler());
    packListening = off.then(
      () => undefined,
      () => undefined,
    );
    return () => void off.then((f) => f());
  },
  // 主窗口 10 秒没来取包时报「主窗口未响应」；还没答复时 Rust 按 id（后端会话号）查会话实际归谁
  putBack: (pack, slot, ref) => call<boolean>('session_window_return', { pack, slot, id: ref }),
  // 拖到主窗口标签栏上松了手（只有 Rust 发得出 tearoffDrop），slot 是插入位置
  onDrop: (handler) =>
    onMail((mail) => {
      if (mail.kind === 'tearoffDrop' && typeof mail.slot === 'number') handler(mail.slot);
    }),
  // Rust 不拦小窗的关闭（编辑器窗口同样），由这里问完再决定；要 capabilities/session.json 里的 allow-destroy
  onCloseRequested: (handler) => {
    const off = getCurrentWindow().onCloseRequested(async (e) => {
      if (!(await handler())) e.preventDefault();
    });
    return () => void off.then((f) => f());
  },
  // 不再问：直接销毁。归本窗口的会话由 Rust 随窗口销毁关掉（commands.rs 的 close_owned）
  close: () => void getCurrentWindow().destroy(),
  setTitle: (title) => void getCurrentWindow().setTitle(title).catch(() => {}),
  // 发送方由 Rust 填（本窗口的标签名），不用自己报
  post: (message) => sendMail(MAIN_LABEL, message),
  // 只收主窗口发来的（from 由 Rust 填，别的网页冒充不了）
  listen: (handler) =>
    onMail((mail) => {
      if (mail.kind === 'msg' && mail.from === MAIN_LABEL) handler(mail.message);
    }),
};

/**
 * 主窗口启动后调：让 Rust 预先建一个藏着的备用小窗（session_windows.rs 的 session_window_preload），「移到新窗口」时
 * 直接亮出来，不用等网页加载（现建实测卡约 0.2 秒）。底色用界面当前的，深色模式下不会先白一下；已经有了 Rust 就不建
 */
export function preloadSessionWindow(): void {
  void invoke('session_window_preload', { background: contentColor() ?? null }).catch(() => {});
}

/** 界面现在的底色（同 packages/ui 的 App.tsx 里的 contentColor：读 .app 上的 --content） */
function contentColor(): string | undefined {
  const app = document.querySelector('.app');
  const value = app ? getComputedStyle(app).getPropertyValue('--content').trim() : '';
  return /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
}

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
