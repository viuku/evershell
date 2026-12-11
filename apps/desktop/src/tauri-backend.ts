import { HostKeyError } from '@evershell/ui';
import type {
  AiWindowHost,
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
const DEBUG_BUILD = import.meta.env.DEV || import.meta.env.TAURI_ENV_DEBUG === 'true';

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

export const tauriBackend: SshBackend = {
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

export type WindowKind = 'main' | 'editor' | 'manager' | 'ai';

export function windowKind(): WindowKind {
  const label = getCurrentWebviewWindow().label;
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
