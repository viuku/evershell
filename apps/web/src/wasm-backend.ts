import init, { backupOpen, backupSeal, WebSession } from '@evershell/ssh-wasm';
import { browserDownload, HostKeyError, LegacyAlgorithmsError } from '@evershell/ui';
import type {
  ConnectOptions,
  CopyItem,
  FileEntry,
  HostKeyProblem,
  KeyboardInteractiveRequest,
  LegacyAlgorithm,
  LegacyAlgorithmKind,
  MonitorDetail,
  MonitorSnapshot,
  PermScope,
  SecretStore,
  SshBackend,
  SshSession,
  SystemInfo,
  TransferProgress,
} from '@evershell/ui';

export type RelayConfig = { url: string; token: string };

let ready: Promise<unknown> | undefined;

/** wasm-bindgen 抛出的 JsError 是 Error 实例，这里统一成 Error 交给界面显示 */
function rethrow(err: unknown): never {
  throw err instanceof Error ? err : new Error(String(err));
}

/**
 * 指纹没通过时 WASM 抛的是 { kind: 'hostKey', problem }；服务器只支持旧算法、这次又没允许时是
 * { kind: 'legacyAlgorithms', message, algorithmKind, offered }。见 crates/ssh-wasm 的 connect
 */
function connectError(err: unknown): never {
  const kind = err && typeof err === 'object' ? (err as { kind?: unknown }).kind : undefined;
  if (kind === 'hostKey') {
    throw new HostKeyError((err as { problem: HostKeyProblem }).problem);
  }
  if (kind === 'legacyAlgorithms') {
    const e = err as { message?: unknown; algorithmKind?: unknown; offered?: unknown };
    if (typeof e.message === 'string' && typeof e.algorithmKind === 'string' && Array.isArray(e.offered)) {
      throw new LegacyAlgorithmsError(e.message, e.algorithmKind as LegacyAlgorithmKind, e.offered.filter((x): x is string => typeof x === 'string'));
    }
  }
  rethrow(err);
}

// packages/ui 的入口没导出这两个类型，从 SshBackend 上取（types.ts 的 BackupPlatform、BackupOpenResult）
type BackupPlatform = NonNullable<SshBackend['backup']>;
type BackupOpenResult = Awaited<ReturnType<BackupPlatform['open']>>;

/** 等界面先画出「正在加密…」「正在解密…」再开始算：派生要占住主线程 1～3 秒 */
function afterPaint(): Promise<void> {
  return new Promise((resolve) => requestAnimationFrame(() => setTimeout(resolve, 0)));
}

/**
 * 完整备份（docs/specs/backup.md），加解密和桌面端是同一份 Rust 代码（crates/vault，经 crates/ssh-wasm 导出）。
 * 网页端没有保险箱：导出的备份不带密码和私钥；导回时只拿到机密的编号，原文在 WASM 里就清零了，
 * 所以不提供 applySecrets、pickFile，existingSecrets 总是空的
 */
const backup: BackupPlatform = {
  async seal(passphrase, createdAt, app, data) {
    ready ??= init();
    await ready;
    await afterPaint();
    try {
      return backupSeal(passphrase, createdAt, app, data);
    } catch (err) {
      rethrow(err);
    }
  },
  async open(passphrase, file) {
    ready ??= init();
    await ready;
    await afterPaint();
    try {
      return backupOpen(passphrase, file) as BackupOpenResult;
    } catch (err) {
      rethrow(err);
    }
  },
  existingSecrets: async () => [],
  discard: async () => {},
};

/** 浏览器里没有钥匙串，界面不提供"记住密码" */
const noSecrets: SecretStore = {
  available: false,
  get: async () => null,
  set: async () => {},
  remove: async () => {},
};

class WasmSession implements SshSession {
  readonly hostKeyFingerprint: string | null;
  /** 这次连接用到的旧算法（docs/specs/legacy-algorithms.md），连上时取一次，之后不变 */
  readonly legacyAlgorithms: LegacyAlgorithm[];

  constructor(private readonly inner: WebSession) {
    this.hostKeyFingerprint = inner.hostKeyFingerprint ?? null;
    const legacy: unknown = inner.legacyAlgorithms;
    this.legacyAlgorithms = Array.isArray(legacy) ? (legacy as LegacyAlgorithm[]) : [];
  }

  // 写操作在 WASM 里排进同一个队列，按调用顺序发出
  write(data: Uint8Array): void {
    this.inner.write(data);
  }

  ack(bytes: number): void {
    this.inner.ack(bytes);
  }

  resize(cols: number, rows: number): void {
    this.inner.resize(cols, rows);
  }

  close(): void {
    this.inner.close();
  }

  watchMonitor(onSnapshot: (s: MonitorSnapshot) => void, intervalMs: number): () => void {
    this.inner.startMonitor(intervalMs, onSnapshot);
    return () => this.inner.stopMonitor();
  }

  setMonitorDetail(detail: MonitorDetail): void {
    this.inner.setMonitorDetail(detail.procs, detail.sockets);
  }

  systemInfo(): Promise<SystemInfo> {
    return (this.inner.systemInfo() as Promise<SystemInfo>).catch(rethrow);
  }

  homeDir(): Promise<string> {
    return this.inner.homeDir().catch(rethrow);
  }

  listDir(path: string): Promise<FileEntry[]> {
    return (this.inner.listDir(path) as Promise<FileEntry[]>).catch(rethrow);
  }

  mkdir(path: string): Promise<void> {
    return this.inner.mkdir(path).catch(rethrow);
  }

  remove(path: string, isDir: boolean): Promise<void> {
    return this.inner.remove(path, isDir).catch(rethrow);
  }

  rename(from: string, to: string): Promise<void> {
    return this.inner.rename(from, to).catch(rethrow);
  }

  chmod(path: string, mode: number, scope: PermScope): Promise<void> {
    return this.inner.chmod(path, mode, scope).catch(rethrow);
  }

  removeFast(paths: string[]): Promise<void> {
    return this.inner.removeFast(paths).catch(rethrow);
  }

  copy(items: CopyItem[]): Promise<void> {
    return this.inner
      .copy(
        items.map((i) => i.from),
        items.map((i) => i.to),
      )
      .catch(rethrow);
  }

  stat(path: string): Promise<FileEntry> {
    return (this.inner.stat(path) as Promise<FileEntry>).catch(rethrow);
  }

  readFile(path: string, maxBytes: number, onProgress?: (p: TransferProgress) => void): Promise<Uint8Array> {
    return this.inner.readFile(path, BigInt(maxBytes), onProgress).catch(rethrow);
  }

  // 取消：WASM 每写一块到服务器之前问一下 signal，中止了就停下，服务器上写了一半的临时文件删掉、原文件不动
  async upload(remotePath: string, data: Blob, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<void> {
    if (signal?.aborted) throw new Error('上传已取消');
    const bytes = new Uint8Array(await data.arrayBuffer());
    await this.inner.upload(remotePath, bytes, onProgress, signal ? () => signal.aborted : undefined).catch(rethrow);
  }

  /** 字节取回后交给浏览器下载，返回文件名。取消了的不交给浏览器 */
  async download(remotePath: string, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) throw new Error('下载已取消');
    const bytes = await this.inner.download(remotePath, onProgress, signal ? () => signal.aborted : undefined).catch(rethrow);
    if (signal?.aborted) throw new Error('下载已取消');
    const name = remotePath.split('/').filter(Boolean).pop() ?? 'download';
    // 拷一份，避免 SharedArrayBuffer 类型的歧义；wasm 返回的数组本来就是独立拷贝
    const url = URL.createObjectURL(new Blob([new Uint8Array(bytes)]));
    const a = document.createElement('a');
    a.href = url;
    a.download = name;
    a.style.display = 'none';
    document.body.appendChild(a);
    a.click();
    a.remove();
    // 等浏览器接手下载后再释放
    setTimeout(() => URL.revokeObjectURL(url), 60_000);
    return name;
  }
}

/**
 * 网页版后端：SSH 协议在浏览器里的 WASM 中运行，经 WebSocket 中转连到服务器。
 * 中转（services/relay-node 或 relay-worker）只转发字节，看不到密码和私钥。
 */
export function createWasmBackend(getRelay: () => RelayConfig): SshBackend {
  return {
    async connect(opts: ConnectOptions, handlers): Promise<SshSession> {
      ready ??= init();
      await ready;

      const relay = getRelay();
      if (!relay.url) throw new Error('请先在菜单的「中转设置」中填写中转地址');
      const host = opts.host.includes(':') ? `[${opts.host}]` : opts.host;
      const url =
        `${relay.url.replace(/\/+$/, '')}/relay` +
        `?target=${encodeURIComponent(`${host}:${opts.port}`)}` +
        `&token=${encodeURIComponent(relay.token)}`;

      const key = opts.auth.type === 'key' ? opts.auth : null;
      const ask = opts.onKeyboardInteractive;
      const session = await WebSession.connect(
        url,
        opts.host,
        opts.port,
        opts.knownHosts,
        opts.user,
        // 私钥认证时的密码是私钥之后服务器还要的那一步（多重认证）
        opts.auth.type === 'password' ? opts.auth.password : key?.password || null,
        key?.privateKey ?? null,
        key?.passphrase || null,
        opts.cols,
        opts.rows,
        handlers.onData,
        (code: number | null, reason: string | null) => handlers.onExit(code, reason),
        opts.termType ?? null,
        opts.encoding ?? null,
        opts.keepAliveSecs ?? null,
        // 二次验证：WASM 调它、等它的 Promise（docs/specs/keyboard-interactive.md）
        ask ? (req: KeyboardInteractiveRequest) => ask(req) : null,
        // 允许旧加密算法（docs/specs/legacy-algorithms.md）
        opts.legacyAlgorithms ?? false,
      ).catch(connectError);

      return new WasmSession(session);
    },
    secrets: noSecrets,
    backup,
    saveFile: async (name, data) => browserDownload(name, data),
  };
}
