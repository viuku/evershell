// 界面与后端之间的接口。桌面端（Tauri，apps/desktop/src/tauri-backend.ts）
// 和网页端（WASM + 中转，apps/web/src/wasm-backend.ts）各实现一份，界面只依赖这里。

export type AuthConfig =
  | { type: 'password'; password: string }
  | {
      type: 'key';
      privateKey: string;
      passphrase?: string;
      /** 私钥通过后服务器还要密码时用（多重认证，docs/specs/keyboard-interactive.md） */
      password?: string;
    };

/**
 * 键盘交互认证（二次验证）里服务器的一轮提问，和 crates/ssh-core 的 KbdRequest 对应。
 * 文字是服务器给的，内核已清掉控制字符，界面仍只当纯文本显示（docs/specs/keyboard-interactive.md）
 */
export interface KeyboardInteractiveRequest {
  name: string;
  instructions: string;
  /** echo：输入时显示明文（验证码一般不显示） */
  prompts: { prompt: string; echo: boolean }[];
}

export interface ConnectOptions {
  host: string;
  port: number;
  user: string;
  auth: AuthConfig;
  cols: number;
  rows: number;
  /** 服务器指纹记录（OpenSSH known_hosts 格式，见 core/known-hosts.ts）。对不上时 connect 抛 HostKeyError */
  knownHosts: string;
  /**
   * 连接还没建好时标签被关掉，界面会 abort 它：后端放弃这次连接、关掉套接字（桌面端支持）。
   * 不支持的后端可以忽略，靠连接超时兜底
   */
  signal?: AbortSignal;
  /**
   * 连接“高级”页的设置（docs/specs/advanced-options.md），不给就是默认值。
   * keepAliveSecs：心跳间隔（秒），0 表示不发；termType：TERM，只接受 xterm-256color、xterm、vt100；
   * encoding：服务器的字符编码，只接受 UTF-8、GBK、Big5。整理见 core/connect.ts 的 connectSettings
   */
  keepAliveSecs?: number;
  termType?: string;
  encoding?: string;
  /**
   * 键盘交互认证（二次验证）要问用户时调，返回每个提示的回答，null 表示取消（连接随之中止）。
   * 不给时服务器要人回答的提问会报错。同一次连接可能问好几轮
   */
  onKeyboardInteractive?(req: KeyboardInteractiveRequest): Promise<string[] | null>;
  /**
   * 允许旧加密算法（docs/specs/legacy-algorithms.md），不给就是不允许。允许时旧算法追加在新算法后面，
   * 服务器支持新算法时照旧用新算法。没允许、服务器某一类又只支持旧算法时 connect 抛 LegacyAlgorithmsError
   */
  legacyAlgorithms?: boolean;
}

/** 旧算法属于哪一类，和 crates/ssh-core/src/legacy.rs 的 LegacyKind 对应：密钥交换、主机密钥、加密、校验 */
export type LegacyAlgorithmKind = 'kex' | 'hostKey' | 'cipher' | 'mac';

/** 这次连接用到的一个旧算法（ECDH 不算），和 Rust 的 LegacyAlgorithm 对应 */
export interface LegacyAlgorithm {
  kind: LegacyAlgorithmKind;
  name: string;
}

/**
 * 服务器这一类只支持旧算法，而这次连接没允许（docs/specs/legacy-algorithms.md）。连接在密钥交换时就停下了，
 * 还没校验主机密钥、没发密码。message 是内核给的完整说明；offered 是服务器给的旧算法名（内核已清理过）
 */
export class LegacyAlgorithmsError extends Error {
  constructor(
    message: string,
    readonly algorithmKind: LegacyAlgorithmKind,
    readonly offered: string[],
  ) {
    super(message);
    this.name = 'LegacyAlgorithmsError';
  }
}

/** 一把服务器公钥，和 crates/ssh-core/src/known_hosts.rs 的 HostKey 对应 */
export interface HostKeyInfo {
  /** 如 ssh-ed25519 */
  algorithm: string;
  /** SHA256: 开头，和 ssh-keygen -l 一样 */
  fingerprint: string;
  /** known_hosts 一行里主机名后面的部分 */
  openssh: string;
}

/** 指纹记录里和这台服务器有关的一行 */
export interface KnownHostEntry {
  key: HostKeyInfo;
  /** 记录里原样的这一行 */
  line: string;
  /** 没有通配和排除，删掉不影响别的服务器 */
  exact: boolean;
}

/** 指纹校验没通过的情况，和 Rust 的 HostKeyProblem 对应 */
export type HostKeyProblem =
  | { kind: 'unknown'; host: string; port: number; key: HostKeyInfo; otherTypes: KnownHostEntry[] }
  | { kind: 'changed'; host: string; port: number; key: HostKeyInfo; recorded: KnownHostEntry[] }
  | { kind: 'revoked'; host: string; port: number; key: HostKeyInfo };

const HOST_KEY_MESSAGE: Record<HostKeyProblem['kind'], string> = {
  unknown: '需要确认主机密钥',
  changed: '主机密钥已改变，已取消连接',
  revoked: '主机密钥已被吊销，已取消连接',
};

/** 主机密钥没通过校验，连接在发送密码之前就停下了 */
export class HostKeyError extends Error {
  constructor(readonly problem: HostKeyProblem) {
    super(HOST_KEY_MESSAGE[problem.kind]);
    this.name = 'HostKeyError';
  }
}

export interface ShellHandlers {
  /** 远端输出。画完后要用 SshSession.ack 回执，否则后端积压到上限就不再送（见 core/output-ack.ts） */
  onData(data: Uint8Array): void;
  /** 会话结束。reason 是整条连接断掉的原因（心跳超时、服务器断开、网络出错），正常退出时为 null */
  onExit(code: number | null, reason: string | null): void;
}

/**
 * 采样时顺带多取哪些数据。只在开着对应标签页时打开：进程和网络连接的数据量大，一直取会加重服务器负担。
 * 和 crates/ssh-core/src/monitor.rs 的 `MonitorDetail` 对应
 */
export interface MonitorDetail {
  /** 全部进程（含用户、命令行、程序位置），给进程标签页 */
  procs: boolean;
  /** 监听端口和连接，给网络标签页 */
  sockets: boolean;
}

/** CPU 时间按用途分的百分比，加起来是 100 */
export interface CpuDetail {
  user: number;
  nice: number;
  system: number;
  idle: number;
  /** 等硬盘读写 */
  iowait: number;
  /** 硬件中断 */
  irq: number;
  /** 软件中断 */
  softirq: number;
  /** 虚拟机被宿主机拿去跑别的机器的时间（top 里的 st） */
  steal: number;
}

/** 一块网卡（含 lo）的累计收发量和速率 */
export interface IfaceStat {
  iface: string;
  rxBytes: number;
  txBytes: number;
  /** 第一次采样、或这块网卡刚出现时算不出速率，为 null */
  rxPerSec: number | null;
  txPerSec: number | null;
}

/** 进程标签页的一行 */
export interface ProcDetail {
  pid: number;
  /** 用户名；拿不到时为空字符串 */
  user: string;
  /** /proc/<pid>/stat 里的进程名，最长 15 个字符 */
  name: string;
  /** 完整命令行；内核线程没有，为空字符串。服务器给的文本，控制字符已换成空格 */
  cmdline: string;
  /** 程序文件的位置；内核线程、或没有权限看别的用户的进程时为空字符串 */
  exe: string;
  memBytes: number;
  /** 和 MonitorSnapshot.procs 的 cpuPercent 一样，100 表示占满一个核 */
  cpuPercent: number;
}

/** 网络标签页的一行：一个监听的地址和端口，或者一个进程主动连出去的连接汇总 */
export interface SocketRow {
  /** 不是 root 登录时看不到别的用户的进程，为 null */
  pid: number | null;
  /** 进程名；看不到时为空字符串 */
  name: string;
  /** 监听的地址，如 0.0.0.0、::、127.0.0.1；主动连出去的那一行为 null */
  listenIp: string | null;
  /** 监听的端口；主动连出去的那一行为 null */
  port: number | null;
  /** 有几个不同的对方 IP */
  ips: number;
  /** 几条已建立的连接 */
  conns: number;
  /** 这些连接的上传、下载速率，字节/秒；第一次采样为 0 */
  txPerSec: number;
  rxPerSec: number;
}

export interface SocketTable {
  /** 服务器上没有 ss 命令时为 false，rows 为空 */
  available: boolean;
  rows: SocketRow[];
}

/** 型号相同的一组 CPU */
export interface CpuGroup {
  /** 型号；/proc/cpuinfo 里没有时为空字符串 */
  model: string;
  /** 物理 CPU 颗数；拿不到时为 null */
  sockets: number | null;
  /** 每颗几个核心；拿不到时为 null */
  coresPerSocket: number | null;
  /** 逻辑 CPU 数（线程数），也就是 top 里看到的 CPU 个数 */
  threads: number;
  /** 当前主频（这组的平均），MHz；拿不到时为 null */
  mhz: number | null;
  /** 缓存，原样取 /proc/cpuinfo 的写法，如“16384 KB”；拿不到时为 null */
  cache: string | null;
  bogomips: number | null;
}

/** 不怎么变的系统信息，打开系统信息标签页时取一次。拿不到的项为空字符串 */
export interface SystemInfo {
  /** 发行版，如 Ubuntu 24.04 LTS */
  os: string;
  /** uname -s，如 Linux */
  kernel: string;
  /** uname -r，如 6.8.0-110-generic */
  kernelRelease: string;
  /** uname -m，如 x86_64 */
  arch: string;
  hostname: string;
  cpus: CpuGroup[];
}

/** 一次监控采样。数值都是原始单位（字节、0–100 的百分比），格式化交给界面。 */
export interface MonitorSnapshot {
  /** 服务器不是 Linux、或采集命令失败时为 false，此时其余字段无意义 */
  supported: boolean;
  uptimeSecs: number;
  load: [number, number, number];
  cpuPercent: number;
  /** CPU 时间按用途分；第一次采样为 null */
  cpuDetail: CpuDetail | null;
  cpuCores: number;
  /** 容器里 cgroup 限得比宿主机内存小时，是容器的限制和用量；交换分区总是宿主机的 */
  memTotal: number;
  memUsed: number;
  swapTotal: number;
  swapUsed: number;
  /** 各网卡（不含 lo）的速率；第一次采样还算不出速率，为空数组 */
  net: { iface: string; rxPerSec: number; txPerSec: number }[];
  /** 全部网卡（含 lo）的累计收发量和速率，给系统信息标签页 */
  ifaces: IfaceStat[];
  /**
   * 内存前 10 和 CPU 前 10 的并集（最多 20 个），按内存从高到低，界面按用户选的列重排后取前 10。
   * cpuPercent 是两次采样之间的占用，和 top 一样 100 表示占满一个核，可以超过 100；第一次采样为 0。
   */
  procs: { pid: number; name: string; memBytes: number; cpuPercent: number }[];
  /** 真实文件系统的挂载点（不含 tmpfs、overlay 等；容器的根目录 overlay 例外）。device 如 /dev/vda1，fsType 如 ext4，拿不到时为空字符串 */
  disks: { mount: string; size: number; used: number; avail: number; device: string; fsType: string }[];
  /** 磁盘那条命令卡住了（比如挂死的网络盘），disks 是上次的结果；旧后端不给时当 false */
  disksStale?: boolean;
  /** 打开了 MonitorDetail.procs 才有：全部进程，顺序不定；否则为 null */
  allProcs: ProcDetail[] | null;
  /** 打开了 MonitorDetail.sockets 才有；否则为 null */
  sockets: SocketTable | null;
  /** 本机到服务器的往返延迟；测不出时为 null */
  latencyMs: number | null;
}

export interface FileEntry {
  name: string;
  kind: 'dir' | 'file' | 'link';
  size: number;
  /** 修改时间，Unix 秒 */
  mtime: number;
  /** 形如 drwxr-xr-x */
  perm: string;
  /** 用户名；拿不到时为 uid 数字的字符串 */
  owner: string;
  /** 用户组名；拿不到时为 gid 数字的字符串 */
  group: string;
}

/**
 * 改权限时连同文件夹里的内容怎么改：self 只改它自己；all 它自己和里面的全部；
 * dirs 它自己和里面的文件夹；files 只改里面的文件、不改它自己。不是文件夹时都只改它自己
 */
export type PermScope = 'self' | 'all' | 'dirs' | 'files';

export interface TransferProgress {
  done: number;
  total: number;
}

/** 下载文件夹时本机重名、自动编号的一项，都是相对于下载下来的文件夹的路径（`/` 分隔） */
export interface LocalRename {
  /** 服务器上的名字 */
  remote: string;
  /** 本机实际用的名字，如 readme (1) */
  local: string;
}

/** 下载文件夹的结果 */
export interface DownloadDirResult {
  /** 本机文件夹路径（重名时带序号） */
  path: string;
  /** 文件夹里因本机重名（Mac 的磁盘默认不区分大小写）自动编号的项 */
  renamed: LocalRename[];
}

/** 服务器上复制的一项：都是绝对路径，to 是复制出来的那一项自己的路径（不是它所在的文件夹） */
export interface CopyItem {
  from: string;
  to: string;
}

export interface SshSession {
  readonly hostKeyFingerprint: string | null;
  /**
   * 这次连接用到的旧加密算法（docs/specs/legacy-algorithms.md），没用到是空数组。
   * 只在 connect 返回的会话上有；adopt、fileAccess 拿到的不带（界面沿用搬家包里记下的）
   */
  readonly legacyAlgorithms?: LegacyAlgorithm[];
  /**
   * 平台后端里这条会话的编号。只给「AI 接入」的文件工具用：界面放行后把它交还平台（AiReply 的 grant.session），
   * 平台据此找到连接。没有 AI 接入的平台（网页端）不提供
   */
  readonly ref?: string;
  /** 同步调用、不等待，但实现必须保证按调用顺序发出 */
  write(data: Uint8Array): void;
  /** 回执已经画完的输出字节数。不用排队，可以随时调 */
  ack(bytes: number): void;
  resize(cols: number, rows: number): void;
  close(): void;

  /** 开始周期采样，返回停止函数。同一会话同一时间只会有一个监听 */
  watchMonitor(onSnapshot: (s: MonitorSnapshot) => void, intervalMs: number): () => void;
  /** 改采样时顺带多取哪些数据，改了马上采一次；没在采样时先记下，下次开始采样时用 */
  setMonitorDetail(detail: MonitorDetail): void;
  /** 取一次系统信息（发行版、内核、CPU 型号这些不怎么变的） */
  systemInfo(): Promise<SystemInfo>;

  /** 登录用户的家目录（绝对路径） */
  homeDir(): Promise<string>;
  listDir(path: string): Promise<FileEntry[]>;
  mkdir(path: string): Promise<void>;
  remove(path: string, isDir: boolean): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  /** 一个文件或目录的信息，跟着符号链接走；服务器没给用户名时 owner 是 uid */
  stat(path: string): Promise<FileEntry>;
  /** 整个文件读进内存，给编辑器用；比 maxBytes 大就报错，不读 */
  readFile(path: string, maxBytes: number, onProgress?: (p: TransferProgress) => void): Promise<Uint8Array>;
  /**
   * 上传，已存在的覆盖。signal 中止时停下：服务器上写了一半的临时文件删掉，原来的同名文件不受影响，
   * 返回的 Promise 以失败结束（界面按 signal.aborted 认出是取消，不看报错文字）
   */
  upload(remotePath: string, data: Blob, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<void>;
  /**
   * 桌面端保存到“下载”目录并返回本地路径；网页端交给浏览器下载并返回文件名。
   * signal 中止时停下并删掉本机写了一半的文件（网页端不交给浏览器保存），同 upload 以失败结束
   */
  download(remotePath: string, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<string>;
  /** 改权限，mode 是低 12 位（含 SUID、SGID、粘滞位）；递归时不跟进符号链接（docs/specs/file-ops.md） */
  chmod(path: string, mode: number, scope: PermScope): Promise<void>;
  /** 快速删除：服务器上执行一条 rm -rf 删掉 paths（绝对路径）。命令由内核拼，路径加引号 */
  removeFast(paths: string[]): Promise<void>;
  /**
   * 复制：服务器上用 cp -R -P -p 把每项的 from 复制成 to。目标已存在时停下报错、不覆盖（要覆盖先删掉）；
   * 一项失败后面的不再复制，报错写明是哪一项。命令由内核拼，路径加引号（docs/specs/file-ops.md「移动和复制」）
   */
  copy(items: CopyItem[]): Promise<void>;
  /**
   * 下载整个文件夹到“下载”目录，返回本机路径和因重名自动编号的项；列文件夹内容时进度的 total 为 0。
   * signal 中止时停下并删掉本机建了一半的文件夹。网页端没有这项（浏览器存不了文件夹）
   */
  downloadDir?(remotePath: string, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<DownloadDirResult>;
  /**
   * 打包传输：服务器上把 dir 里的 names 打成 .tar.gz，下载后解压到“下载”目录，返回解压出来的每一项。
   * 打包时进度的 total 为 0。signal 中止时停下，删掉两头的临时包（服务器上还在打包的，打完再删）。网页端没有这项
   */
  packDownload?(dir: string, names: string[], onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<string[]>;
  /**
   * 暂停推送：标签要移到别的窗口（docs/specs/tab-windows.md）。兑现时，暂停前的输出都已交给 onData；
   * 之后本对象不再收到任何回调。连接不断，由别的窗口用 SshBackend.adopt 接上。没有独立窗口的平台不提供
   */
  detach?(): Promise<void>;
  /**
   * 从另一条会话复制一项到本会话：两台服务器之间直接传，不经本机磁盘。source 是对方会话的 ref，
   * from 是对方服务器上的路径，to 是本服务器上复制出来的那一项自己的路径；已存在的文件覆盖，文件夹合并。
   * signal 中止时停下，目标上不留写了一半的文件，同 upload 以失败结束。平台不支持时不提供
   */
  copyFrom?(
    source: string,
    from: string,
    to: string,
    isDir: boolean,
    onProgress?: (p: TransferProgress) => void,
    signal?: AbortSignal,
  ): Promise<void>;
}

/** 密码、私钥这类机密的保存位置。桌面端是加密的保险箱（钥匙在系统钥匙串里），网页端不支持。 */
export interface SecretStore {
  /** 为 false 时界面不提供“记住密码”，每次连接都询问 */
  readonly available: boolean;
  get(id: string): Promise<string | null>;
  set(id: string, secret: string): Promise<void>;
  remove(id: string): Promise<void>;
  /**
   * 现在存的和 expected 一样（null 表示没有这一条）才写，返回写了没有；比较和写入不会被别的写入插进来。
   * 几个窗口各自读改写同一条（服务器指纹）时用它，后写的不会把先写的盖掉。平台给不了就不实现，调用方退回 set
   */
  setIf?(id: string, expected: string | null, secret: string): Promise<boolean>;
}

/** 同步密码派生用的参数，随账号存在同步服务器上 */
export interface KdfParams {
  alg: 'argon2id';
  /** 内存，KiB */
  mKib: number;
  /** 轮数 */
  t: number;
  /** 线程数 */
  p: number;
}

/** 一条同步记录的身份，整个绑进加密的附加数据：挪到别的账号、别的 id、改时间戳、改删除标记都解不开 */
export interface RecordAad {
  /** 规范化后的账号名（去掉首尾空白、转小写） */
  account: string;
  collection: string;
  id: string;
  hlc: string;
  deleted: boolean;
}

/**
 * 云同步要的平台能力（docs/specs/sync.md）。数据钥匙就是保险箱钥匙，在平台那一头（桌面端在 Rust 里），
 * 所以加解密都走这里；同步密码派生出的包裹钥匙也只留在平台那一头，前端只拿到登录凭据和密文。
 */
export interface SyncPlatform {
  /** 本机默认名称，如“MacBook Pro” */
  deviceName(): Promise<string>;
  /** 用同步密码派生登录凭据；不给盐时新生成盐、用默认参数（注册、改密码）。包裹钥匙留在平台内存里给 wrapKey / adoptKey 用 */
  derive(password: string, account: string, salt?: string, kdf?: KdfParams): Promise<{ salt: string; kdf: KdfParams; authKey: string }>;
  /** 用刚派生的包裹钥匙锁本机的保险箱钥匙（没有就先生成），返回 base64 */
  wrapKey(): Promise<string>;
  /** 解开云端的保险箱钥匙并换成它；本机条目用新钥匙重新加密。和本机是同一把时什么都不做 */
  adoptKey(wrapped: string): Promise<void>;
  /** 加密普通记录，返回 base64(nonce ‖ 密文 ‖ 标签) */
  seal(items: { aad: RecordAad; plain: string }[]): Promise<string[]>;
  /** 解密普通记录；认证失败的那条返回 null */
  open(items: { aad: RecordAad; data: string }[]): Promise<(string | null)[]>;
  /** 保险箱每条的摘要，不含 known_hosts 和 sync. 开头的条目 */
  secretDigests(): Promise<Record<string, string>>;
  /** 加密保险箱里的这条；不存在返回 null。机密原文不经过前端 */
  sealSecret(id: string, aad: RecordAad): Promise<string | null>;
  /** 解密后写进保险箱（aad.deleted 为 true 时删掉这条）；认证失败返回 false */
  openSecret(id: string, aad: RecordAad, data: string): Promise<boolean>;
  /**
   * 第一次登录去重时把本机的一条机密挪到云端那条记录的 id 下：to 已经有了就不覆盖，只删掉 from；
   * from 不存在时什么都不做。在平台那一头一次做完，原文不经过前端
   */
  moveSecret(from: string, to: string): Promise<void>;
  /**
   * 本机保险箱钥匙的校验值（由钥匙派生，不是钥匙本身）；还没有钥匙时为 null。
   * 引擎记下登录时的值，对不上说明保险箱被重建过，要停下来重新登录，免得把“机密都没了”当成删除发出去
   */
  keyCheck(): Promise<string | null>;
  /**
   * 服务器指纹（known_hosts）每一行的同步记录 id，和输入一一对应：由保险箱钥匙派生的带钥匙哈希，32 个十六进制字符。
   * 记录 id 在服务器上是明文，不带钥匙就能拿公开的扫描数据反查出服务器地址（docs/specs/sync.md「记录 id 不泄露内容」）。
   * 本机没有保险箱钥匙时报错
   */
  knownHostIds(lines: string[]): Promise<string[]>;
  /** 有值时这个平台暂时不同步，值是给用户看的原因（桌面端调试版：和正式版共用本机数据） */
  readonly disabledReason?: string;
  /** 预览用的假同步服务器；正式平台不给，用全局 fetch */
  fetch?: typeof fetch;
}

/** 解开一份完整备份的结果：机密只给编号，原文留在平台那一头等 applySecrets（docs/specs/backup.md） */
export interface BackupOpenResult {
  /** 外层明文里的导出时间（ISO 8601） */
  createdAt: string;
  /** 导出它的软件和版本，如「EverShell 0.1.0」，只用于显示 */
  app: string;
  /** 备份里 data 那一项的 JSON 原文，由 core/backup 解析、清理 */
  data: string;
  /** 备份里机密的条目编号（`<id>.password` 这类） */
  secretIds: string[];
}

/**
 * 完整备份（docs/specs/backup.md）。文件格式、口令派生、加解密都在 Rust（crates/vault/src/backup.rs），
 * 机密原文只在平台那一头：导出时平台自己去保险箱取，导回时留在平台内存里，前端只碰编号和密文。
 * 口令交进来之前由前端做 NFC 规范化
 */
export interface BackupPlatform {
  /** 加密备份，返回文件内容（UTF-8 的 JSON 文本）。secretIds 是要带上的保险箱条目，不存在的跳过；没有保险箱的平台忽略 */
  seal(passphrase: string, createdAt: string, app: string, data: string, secretIds: string[]): Promise<string>;
  /** 解密备份文件。口令不对、文件被改过、格式不认识都抛错，文案直接给用户看。会替换掉上一次 open 留下的机密 */
  open(passphrase: string, file: string): Promise<BackupOpenResult>;
  /** ids 里本机保险箱已经有的那些（只查有没有，不读内容）；没有保险箱的平台返回空 */
  existingSecrets(ids: string[]): Promise<string[]>;
  /**
   * 把上一次 open 留下的机密写进保险箱，一次写完（要么全写、要么都不写），写完清掉暂存。
   * from 是备份里的编号，to 是本机编号；to 只能以 .password / .privateKey / .passphrase 结尾。
   * 没有保险箱的平台（网页端）不提供
   */
  applySecrets?(writes: { from: string; to: string }[]): Promise<void>;
  /** 清掉上一次 open 留下的机密（取消、出错、导回完成后都调） */
  discard(): Promise<void>;
  /**
   * 桌面端：弹系统的选文件框选一个备份文件，由应用进程读出来。云盘里“仅在线”的文件网页内核读不出来
   * （docs/handbook/pitfalls.md），备份又常放在云盘里。取消返回 null；读不了、超过 64 MB、不是文本时抛错（文案直接给用户看）。
   * 网页端没有这项，用网页的选文件框
   */
  pickFile?(): Promise<LocalTextFile | null>;
}

/** 别的 SSH 软件默认存配置的位置，以及在那里读到的文件。一键导入用，见 core/importers/local.ts */
export interface LocalConfigFiles {
  /** 来源，取值同 core/importers/types.ts 的 ImportSource；不认识的界面会忽略 */
  source: string;
  /** 给用户看的位置，如 ~/Library/FinalShell/conn */
  location: string;
  /** 相对路径带所在文件夹名，和浏览器选文件夹时一样；位置不存在时为空 */
  files: { path: string; bytes: Uint8Array }[];
  /** 位置在、但读不了的原因 */
  error: string | null;
}

/** 用户在本机选的一个文本文件 */
export interface LocalTextFile {
  name: string;
  text: string;
}

/** 认出来的私钥，见 crates/ssh-core/src/keys.rs */
export interface PrivateKeyInfo {
  /** RSA、ED25519、ECDSA、DSA… */
  algorithm: string;
  bits: number;
  /** 公钥指纹 SHA256:… */
  fingerprint: string;
  /** 设了口令 */
  encrypted: boolean;
}

// ---------- 远程桌面（RDP，docs/specs/remote-desktop.md） ----------
// 桌面端实现在 apps/desktop/src/tauri-backend.ts（命令和推送格式与 src-tauri/src/rdp.rs 对应），假后端在 mock/mock-rdp.ts

/** 连接参数，和桌面端 rdp.rs 的 RdpConnectOpts 对应 */
export interface RdpConnectOptions {
  host: string;
  port: number;
  /** Windows 用户名 */
  user: string;
  /** 只放在连接参数里交给后端，后端不打印、不写进报错 */
  password: string;
  /** 域；空字符串表示不填 */
  domain: string;
  /** 请求的远程分辨率（物理像素）。服务器可能调整，实际大小看 RdpSession.width、height 和 onResized */
  width: number;
  height: number;
  /**
   * Windows 的缩放比例，百分比整数（工具栏「画面」里选的）。Windows 按它放大文字和界面。
   * 不在 100～500 之间时后端按 100
   */
  scale: number;
  /** 允许 Windows 用视频方式（H.264）发画面；后端没有解码器时忽略。「画质优先」时为 false */
  video: boolean;
  /** 打开文字剪贴板通道（连接设置「与本机共享剪贴板」） */
  clipboard: boolean;
  /** 打开声音通道，声音经 onAudio 交给界面播放 */
  audio: boolean;
  /**
   * 证书记录（known_hosts 文本，和 SSH 的主机密钥在同一份里；远程桌面证书那种行见 core/known-hosts.ts 的 rdpCertLine）。
   * 服务器证书对不上时 connect 在发送密码之前抛 RdpCertError
   */
  knownHosts: string;
  /** 「仅本次接受」的证书：rdpCertLine 生成的一行，只在这次连接里当作已记录，不保存 */
  trustOnce?: string;
  /** 连接还没建好时标签被关掉，界面会 abort 它：后端放弃这次连接（同 ConnectOptions.signal） */
  signal?: AbortSignal;
}

/** 远程的鼠标指针。bitmap 是服务器给的指针图形（RGBA，w × h），界面转成本机的 CSS 光标 */
export type RdpPointer =
  | { kind: 'default' }
  | { kind: 'hidden' }
  | { kind: 'bitmap'; w: number; h: number; hotX: number; hotY: number; rgba: Uint8ClampedArray<ArrayBuffer> };

/** 连接结束 */
export interface RdpExit {
  /**
   * closed：本机调了 close()；network：网络类断开（连接被重置、超时、读写出错），只有这一种自动重连；
   * server：服务器断开（被别处的登录挤下线、Windows 注销、管理员断开）；auth：认证失败；protocol：协议或内部错误
   */
  kind: 'closed' | 'network' | 'server' | 'auth' | 'protocol';
  /** 原因。服务器给的文字后端已清掉控制字符并限长，界面只当纯文本显示；没有时为 null */
  message: string | null;
}

/**
 * 界面发给远程的输入事件，和 crates/rdp-core 的 InputEvent 对应（JSON 形如 `{"t":"key","code":"KeyA","down":true}`）。
 * 坐标是远程画面上的像素，界面负责取整、限在画面范围内
 */
export type RdpInputEvent =
  /** 按键按下或松开，code 是 KeyboardEvent.code（按键的物理位置），内核认不出的丢掉 */
  | { t: 'key'; code: string; down: boolean }
  /** 鼠标移动，不带按键状态（xrdp 会把带按键状态的移动当成松开） */
  | { t: 'move'; x: number; y: number }
  /** 鼠标键：0 左、1 中、2 右（同 MouseEvent.button），3、4 是侧键（后退、前进） */
  | { t: 'button'; button: 0 | 1 | 2 | 3 | 4; down: boolean; x: number; y: number }
  /** 滚轮，方向同 WheelEvent（正数向右、向下），单位是 RDP 的滚轮刻度（一格 120），像素、行的换算由界面做 */
  | { t: 'wheel'; dx: number; dy: number; x: number; y: number }
  /** 把本机大小写、数字、滚动锁定的状态告诉 Windows（得到焦点时发） */
  | { t: 'sync'; caps: boolean; num: boolean; scroll: boolean }
  /** 松开所有按着的键和鼠标键（失去焦点、切标签、窗口失活时发） */
  | { t: 'releaseAll' };

/**
 * 远程推给界面的东西。connect 兑现之后才开始调用（桌面端先攒着，兑现后的下一轮事件循环再送），
 * 界面拿到 RdpSession 以后再处理画面、回执都来得及
 */
export interface RdpHandlers {
  /** 一块画面更新（RGBA，w × h，画到远程画面的 x、y 处）。画完要调 session.ack(rgba.byteLength)，否则后端积压到上限就合并、暂停推送 */
  onFrame(x: number, y: number, w: number, h: number, rgba: Uint8ClampedArray<ArrayBuffer>): void;
  /** 远程分辨率变了（resize 之后，或服务器自己改的），之后的画面按新大小 */
  onResized(width: number, height: number): void;
  onPointer(pointer: RdpPointer): void;
  /** Windows 那边复制了文字。后端已限长，界面只当纯文本写进本机剪贴板 */
  onClipboard(text: string): void;
  /** 声音：交错存放的 16 位 PCM，rate 是采样率，channels 是声道数 */
  onAudio(pcm: Int16Array<ArrayBuffer>, rate: number, channels: number): void;
  /** typeText 没有输入的原因：超过 1000 个字符、或者是空的 */
  onTypeTextError(kind: 'tooLong' | 'empty'): void;
  /** 连接结束，只调一次 */
  onExit(exit: RdpExit): void;
}

/** 连上以来的累计数（RdpSession.stats），界面隔一会儿取一次算速率 */
export interface RdpStats {
  /** 收到的字节数 */
  bytes: number;
  /** 画出的帧数 */
  frames: number;
  /** 其中用视频方式（H.264）发来的画面数 */
  videoFrames: number;
  /** 网络往返时间（毫秒）；量不到时为 null */
  latencyMs: number | null;
}

export interface RdpSession {
  /** 服务器证书的指纹（SHA256: 开头）、证书上的名字（已清洗）、到期日（YYYY-MM-DD，解析不了时为 null） */
  readonly fingerprint: string;
  readonly subject: string;
  readonly notAfter: string | null;
  /** 如 TLS 1.3 */
  readonly tlsVersion: string;
  /** 用了网络级别身份验证（NLA） */
  readonly nla: boolean;
  /** 连上时的远程分辨率；之后变了经 onResized 通知 */
  readonly width: number;
  readonly height: number;
  /** 同步调用、不等待，实现必须保证按调用顺序发出 */
  input(events: RdpInputEvent[]): void;
  /** 以键盘方式输入一段文字（换行按 Enter、制表符按 Tab），超过 1000 个字符或为空时经 onTypeTextError 告知 */
  typeText(text: string): void;
  /**
   * 请求改远程分辨率（「跟随窗口大小」），scale 同 RdpConnectOptions.scale；
   * 服务器不支持时没有反应，界面退回缩放
   */
  resize(width: number, height: number, scale: number): void;
  /** 本机剪贴板的文字有变化，通知 Windows */
  setClipboard(text: string): void;
  /** 回执已经画完的画面字节数（onFrame 的 rgba.byteLength）。不用排队，可以随时调 */
  ack(bytes: number): void;
  /** 性能信息用的累计数；平台不提供时界面不显示性能信息 */
  stats?(): Promise<RdpStats>;
  /** 断开。之后会收到一次 kind 为 closed 的 onExit */
  close(): void;
  /**
   * 暂停推送：标签要移到别的窗口（同 SshSession.detach）。暂停期间画面和声音丢掉，接上时先补一整幅画面。
   * 没有独立窗口的平台不提供
   */
  detach?(): Promise<void>;
  /** 平台后端里这条会话的编号，别的窗口用 RdpPlatform.adopt 接上时用；没有独立窗口的平台不提供 */
  readonly ref?: string;
}

/** 接上一条搬过来的远程桌面会话时，RdpSession 上那几项只读信息（由搬出的窗口带过来） */
export interface RdpFacts {
  fingerprint: string;
  subject: string;
  notAfter: string | null;
  tlsVersion: string;
  nla: boolean;
  width: number;
  height: number;
}

export interface RdpPlatform {
  /**
   * 连接：TCP → TLS → 校验证书 → 认证（NLA）。证书没通过抛 RdpCertError，用户名或密码不对抛 RdpAuthError，
   * 其他失败抛 Error（文案直接给用户看）
   */
  connect(opts: RdpConnectOptions, handlers: RdpHandlers): Promise<RdpSession>;
  /** 接上一条别的窗口 detach 过的会话（docs/specs/tab-windows.md）。没有独立窗口的平台不提供 */
  adopt?(ref: string, facts: RdpFacts, handlers: RdpHandlers): Promise<RdpSession>;
}

/** 远程桌面证书没通过校验的情况，和桌面端 rdp.rs 的 RdpConnectError::Cert 对应 */
export interface RdpCertProblem {
  /** unknown：这台（主机和端口）没记过；changed：记过，但证书不一样 */
  check: 'unknown' | 'changed';
  /** 服务器这次出示的证书 */
  fingerprint: string;
  subject: string;
  notAfter: string | null;
  /** changed 时记录里原证书的到期日（YYYY-MM-DD，多行时取最晚的）；没记到期日或 unknown 时为 null */
  recordedNotAfter: string | null;
}

const RDP_CERT_MESSAGE: Record<RdpCertProblem['check'], string> = {
  unknown: '需要确认远程桌面证书',
  changed: '远程桌面证书已改变，已取消连接',
};

/** 远程桌面证书没通过校验，连接在发送密码之前就停下了 */
export class RdpCertError extends Error {
  readonly check: RdpCertProblem['check'];
  readonly fingerprint: string;
  readonly subject: string;
  readonly notAfter: string | null;
  readonly recordedNotAfter: string | null;

  constructor(problem: RdpCertProblem) {
    super(RDP_CERT_MESSAGE[problem.check]);
    this.name = 'RdpCertError';
    this.check = problem.check;
    this.fingerprint = problem.fingerprint;
    this.subject = problem.subject;
    this.notAfter = problem.notAfter;
    this.recordedNotAfter = problem.recordedNotAfter;
  }
}

/** 远程桌面的用户名或密码不对（NLA 认证没通过） */
export class RdpAuthError extends Error {
  constructor() {
    super('认证失败：用户名或密码不正确');
    this.name = 'RdpAuthError';
  }
}

// ---------- 高性能模式（docs/specs/high-performance-v2.md） ----------
// 那台电脑上装 EverShell 自己的高性能组件，用该连接的 Windows 账户验证一次，之后按地址直接连。
// 桌面端实现在 apps/desktop/src/tauri-backend.ts 和 src-tauri/src/stream/，假后端在 mock/mock-stream.ts

/**
 * 远程指针（StreamHandlers.onPointer），本机按它画指针。前三种同远程桌面；
 * hidden：对方藏起了指针（游戏、全屏视频），本机也藏起来，照常发绝对坐标（以后在这时改用指针锁定和 moveBy）；
 * inFrame：指针已经画在画面里（对方的软件光标），本机不画
 */
export type StreamPointer = RdpPointer | { kind: 'inFrame' };

/** 本机窗口所在显示器的刷新率（每秒多少次）和物理像素 */
export interface LocalDisplay {
  refreshRate: number;
  width: number;
  height: number;
}

/** 视频在网页里的位置（CSS 像素，相对网页左上角）。视频画在网页下面的原生图层上，网页这块要透明 */
export interface StreamViewRect {
  x: number;
  y: number;
  width: number;
  height: number;
  /** 切到别的标签、窗口最小化时为 false：后端停掉渲染 */
  visible: boolean;
}

/** 连着改的画质（StreamSession.applySettings），各项含义同 StreamConnectOptions 里的同名项 */
export type StreamSettings = Pick<StreamConnectOptions, 'width' | 'height' | 'fps' | 'bitrateKbps'>;

export interface StreamConnectOptions {
  host: string;
  /** 保险箱里 secretKeys.stream(id) 那一条的原文。界面不看里面的内容，只管存取 */
  credential: string;
  /**
   * 要多大的画面（像素）；都为 null 表示和远程显示器一样大。高度当短边上限把画面按比例缩小；
   * 能改那台显示器时界面另外调 StreamSession.setRemoteDisplay，连接期间把显示器调成这个分辨率，断开后还原
   */
  width: number | null;
  height: number | null;
  /** 每秒多少帧；跟随本机显示器时就是它的刷新率，自定义最高 480（后端按高性能组件的上限 120 收）。界面按本机显示器或用户填的算好 */
  fps: number;
  /** 码率上限（kbps）；null 表示「自动」（30 Mbps 上限），定下的值在 StreamSession.bitrateKbps。实际码率随网络自动调整 */
  bitrateKbps: number | null;
  /** 播放声音（后端直接播放，不经界面） */
  audio: boolean;
  /** 断开时锁定那台计算机 */
  lockOnDisconnect: boolean;
  /** 与本机共享剪贴板（远程桌面的同名设置） */
  clipboard?: boolean;
  signal?: AbortSignal;
}

/** 输入事件和远程桌面共用一套（code 是按键的物理位置，后端换算）；moveBy 是锁定鼠标后的相对移动 */
export type StreamInputEvent = RdpInputEvent | { t: 'moveBy'; dx: number; dy: number };

export interface StreamExit {
  /** closed：自己断开的；host：对方结束了；network：网络断了、长时间收不到数据。closed 以外 retry 为 true 时界面自动重连 */
  kind: 'closed' | 'host' | 'network';
  /** 后端知道的具体原因（给用户看的话），不知道时为 null。界面不拿别的话顶替它 */
  message: string | null;
  /** 值不值得自动重连。对方让使用者决定的几种（远程计算机上的用户断开了所有连接、身份变了）、本机无法解码，为 false */
  retry: boolean;
}

export interface StreamHandlers {
  /** 远程画面大小变了 */
  onResized(width: number, height: number): void;
  onExit(exit: StreamExit): void;
  /**
   * 远程指针变了。scale 是视频一个像素对应指针图像的几个像素
   * （视频比远程显示器小时小于 1），界面按它和画面缩放一起算指针的大小
   */
  onPointer?(pointer: StreamPointer, scale: number): void;
  /** 远程复制了文字（只在连接时 clipboard 为 true 时报）。后端已清掉控制字符、限长，界面只当纯文本写进本机剪贴板 */
  onClipboard?(text: string): void;
  /**
   * 远程复制的图片已由后端写进本机剪贴板（只在连接时 clipboard 为 true 时报；图片本身不经界面）。
   * 界面据此知道两边的剪贴板现在都不是文字了（core/rdp/clipboard-sync.ts）
   */
  onClipboardImage?(size: { width: number; height: number }): void;
  /**
   * 剪贴板里的一个文件传不了（只在连接时 clipboard 为 true 时报）。name 是文件名，可能是远程请求里写的，不可信：
   * 后端已清掉控制字符、限长，界面只当纯文本显示，不进日志。一次粘贴可能报很多次，提示几次由界面定
   */
  onClipboardFileError?(error: { name: string; reason: StreamFileErrorReason }): void;
  /**
   * 远程计算机上的高性能组件能不能粘贴本机公告的文件（旧版组件不能）。连上以后后端问过对方才知道，比 connect 兑现晚一点；
   * 问不到时不报。每次连接重新报：报 true 之前一律当作不能，读本机剪贴板时不认文件（ClipboardPlatform.read 的 files），
   * 也不调 sendClipboardFiles、clearClipboardFiles
   */
  onClipboardFiles?(supported: boolean): void;
  /** 连接还没完成、在等什么。在 connect 兑现之前报；兑现、失败后不再报 */
  onWaiting?(what: StreamWaiting): void;
}

/**
 * 剪贴板里的文件为什么传不了：notFound 不在了；denied 没有读取权限；changed 复制后文件变了；io 读取出错；
 * tooLarge 只能经中继传、超过中继的上限；expired 本机剪贴板已换成别的内容
 */
export type StreamFileErrorReason = 'notFound' | 'denied' | 'changed' | 'io' | 'tooLarge' | 'expired' | 'other';

/** 连接期间在等什么：firstFrame 已连上高性能组件、在等第一帧画面。以后高性能组件能说清原因时再加（如正在唤醒屏幕） */
export type StreamWaiting = 'firstFrame';

/** 连上以来的累计数，界面隔一会儿取一次算速率。frames 是真正显示到屏幕上的帧数 */
export interface StreamStats {
  bytes: number;
  frames: number;
  latencyMs: number | null;
}

export interface StreamSession {
  readonly width: number;
  readonly height: number;
  readonly bitrateKbps: number;
  /** 本机剪贴板的文字有变化，交给远程（防止来回同步的判断由界面做，同 RdpSession.setClipboard）。连接时没开共享文字的会话没有这项 */
  setClipboard?(text: string): void;
  /**
   * 本机剪贴板是图片：让后端把它缓存的那张（token 是 ClipboardPlatform.read 给的 LocalClipImage.token）发给远程。
   * 图片不经界面。剪贴板已经又变了（token 过时）、过大时 reject，界面不提示，下次读到新内容再发。
   * 防止来回同步的判断由界面做（core/stream/clipboard-image.ts）。连接时没开共享文字的会话、平台不能读图片时没有这项
   */
  sendClipboardImage?(token: number): Promise<void>;
  /**
   * 本机剪贴板是文件：让后端把它缓存的那几项（token 是 ClipboardPlatform.read 给的 LocalClipFiles.token）公告给远程，
   * 对方粘贴时才来取内容。路径不经界面。剪贴板已经又变了、文件都不在了时 reject，界面不提示。
   * 公告以后不用使用者粘贴，远程就能读这些文件：什么时候公告由界面定（core/stream/clipboard-files.ts）。
   * 有没有这项同 sendClipboardImage；有也要等 StreamHandlers.onClipboardFiles 报 true 以后才能调
   */
  sendClipboardFiles?(token: number): Promise<void>;
  /** 本机剪贴板不再是公告过的那些文件：不再给远程读（正在传的文件除外，最多再传 5 分钟）。有没有这项同 sendClipboardFiles */
  clearClipboardFiles?(): void;
  /**
   * 远程复制的图片要不要写进本机剪贴板（后端直接写，不经界面）：标签显示着才要，同文字。没说过时不写；
   * 不要的时候到的图片丢弃，不留到再显示时。有没有这项同 sendClipboardImage
   */
  receiveClipboardImages?(on: boolean): void;
  /**
   * 使用者关掉了「与本机共享剪贴板」：马上停止两个方向的同步，撤销公告过的文件。这次连接里不能再打开。
   * 连接时没开共享的会话没有这项
   */
  stopClipboard?(): void;
  /**
   * 连着改画质、帧率、分辨率，不断开重连。兑现定下的码率（kbps）；画面大小变了另经 onResized 通知。
   * 失败时 reject，界面退回重连
   */
  applySettings(settings: StreamSettings): Promise<number>;
  /**
   * 读那台电脑显示器现在的缩放、分辨率（经高性能组件给已授权设备的控制通道）。连上后界面读一次。
   * 没有这项的会话不能改缩放：「画面」菜单的缩放一组置灰
   */
  remoteDisplay?(): Promise<StreamRemoteDisplay>;
  /**
   * 连接期间临时改那台电脑显示器的缩放（百分比）和分辨率（null 表示还原成连接前的），断开后由高性能组件还原。
   * 只给要改的项；兑现改完的现状。失败时 reject（界面保持原样，不重连）
   */
  setRemoteDisplay?(change: StreamRemoteDisplayChange): Promise<StreamRemoteDisplay>;
  input(events: StreamInputEvent[]): void;
  /** 以键盘方式输入一段文字，限制同 RdpSession.typeText；不能输入时抛 Error */
  typeText(text: string): Promise<void>;
  /** 摆放视频。窗口大小、工具栏布局、标签切换时都要调 */
  setView(rect: StreamViewRect): void;
  stats(): Promise<StreamStats>;
  close(): void;
}

/** 那台电脑显示器的现状（StreamSession.remoteDisplay） */
export interface StreamRemoteDisplay {
  /** 现在的显示缩放（百分比，如 125） */
  scale: number;
  /** 这块显示器可选的缩放（Windows 按显示器大小限定，如 100、125、150、175）；界面只让选这里面的 */
  scales: number[];
  /** 现在的分辨率 */
  width: number;
  height: number;
  /** 连接前原来的分辨率（「与远程显示器相同」写的就是它） */
  native: { width: number; height: number };
}

/** StreamSession.setRemoteDisplay 的参数：只给要改的项。resolution 为 null 表示还原成连接前的分辨率 */
export interface StreamRemoteDisplayChange {
  scale?: number;
  resolution?: { width: number; height: number } | null;
}

export type StreamErrorReason =
  /** 连不上那台电脑上的高性能组件（关机、未联网，或组件未运行） */
  | 'unreachable'
  /** 本机已有一路高性能会话：同一时间只支持一路 */
  | 'busy'
  /** 高性能组件不认识本机（授权已被撤销），需要重新验证 */
  | 'revoked'
  /** 高性能组件的身份和登记时记下的不同（重装过，或有人冒充），需要重新验证 */
  | 'hostChanged'
  /** 高性能组件和本机版本不一致，双方版本在 StreamError.versions */
  | 'mismatch'
  | 'other';

/** 版本不一致时双方的版本；对方的不知道时为 null */
export interface StreamVersions {
  host: string | null;
  ours: string;
}

export class StreamError extends Error {
  constructor(
    readonly reason: StreamErrorReason,
    message: string,
    /** 只有 mismatch 带 */
    readonly versions: StreamVersions | null = null,
  ) {
    super(message);
    this.name = 'StreamError';
  }
}

// ---------- 那台电脑上的高性能组件（docs/specs/high-performance-v2.md「EverShell 这边」） ----------

/** 高性能组件的默认端口（UDP，登记和连接共用），同 Rust 的 hp_enroll::DEFAULT_PORT */
export const STREAM_HOST_PORT = 33895;

/**
 * 探测结果。present：有我们的被控端；other：端口上有程序回应，但不是我们的被控端（对方不支持）；
 * absent：主机可达（远程桌面端口有回应），被控端端口没有回应：没装、服务没运行，或防火墙没放行，分不出是哪一种；
 * unreachable：两个端口都没有回应（没开机、地址不对、网络不通）
 */
export type StreamHostProbe = 'present' | 'other' | 'absent' | 'unreachable';

/** 用 Windows 账户登记的参数。密码只在这份参数里，用完即丢 */
export interface StreamEnrollRequest {
  host: string;
  /** 被控端端口 */
  port: number;
  user: string;
  /** 单独填的域，没有时为空字符串 */
  domain: string;
  password: string;
}

/**
 * 登记失败的种类。denied：用户名或密码不正确（不细分，不泄露账户是否存在）；
 * notAllowed：密码正确，但账户不允许远程登录（不在管理员组、「远程桌面用户」组）；rateLimited：尝试过于频繁（retryAfterSecs 秒后重试）；
 * notSupported：对方不支持用 Windows 账户登记；mismatch：版本不一致（versions）；unavailable：对方暂时无法完成登记（已配对的设备已满、
 * 禁用了 NTLM 验证等）；unverified：无法验证对方身份（可能有中间人）；full：已授权的设备已达上限（32 台，要先在那台电脑上撤销不用的；
 * 后端细分出这一种之前报 unavailable）
 */
export type StreamEnrollFailure =
  | 'denied'
  | 'full'
  | 'notAllowed'
  | 'rateLimited'
  | 'notSupported'
  | 'mismatch'
  | 'unreachable'
  | 'timeout'
  | 'unavailable'
  | 'unverified'
  | 'cancelled'
  | 'other';

export class StreamEnrollError extends Error {
  constructor(
    readonly kind: StreamEnrollFailure,
    /** 只有 rateLimited 带 */
    readonly retryAfterSecs: number | null = null,
    /** 只有 mismatch 带 */
    readonly versions: StreamVersions | null = null,
  ) {
    super(kind);
    this.name = 'StreamEnrollError';
  }
}

/** 要在那台电脑上做的事：经已连着的远程桌面把安装包送过去并启动（install、update），或卸载高性能组件 */
export type StreamHostJob = 'install' | 'update' | 'uninstall';

/**
 * StreamPlatform.hostJob 的进度。launch：正在远程桌面里启动安装程序（这几秒界面不把本机的键盘鼠标转给远程）；
 * confirm：等使用者在「用户账户控制」里单击「是」；install：安装程序正在安装（卸载时是正在卸载）
 */
export type StreamHostStep = 'launch' | 'confirm' | 'install';

/** 在那台电脑上执行操作的通道：已连着的远程桌面（ref 是 RdpSession.ref） */
export type StreamVia = { kind: 'rdp'; ref: string };

/** 凭据里界面用得到的几项（界面不解析凭据原文） */
export interface StreamCredentialInfo {
  /** 登记所用的账户（「域\用户名」或邮箱），仅供显示 */
  account: string;
  /** 登记时间（毫秒） */
  enrolledAt: number;
  /** 登记时高性能组件的程序版本 */
  hostVersion: string;
  /** 高性能组件的端口 */
  port: number;
}

export interface StreamPlatform {
  localDisplay(): Promise<LocalDisplay>;
  /** 屏幕换了、刷新率变了时调，返回取消函数 */
  onLocalDisplayChange(cb: () => void): () => void;
  /** 失败抛 StreamError */
  connect(opts: StreamConnectOptions, handlers: StreamHandlers): Promise<StreamSession>;
  /** 读凭据；读不出来（没有、旧做法留下的、坏了）返回 null，当作没有凭据 */
  describeCredential(credential: string): StreamCredentialInfo | null;
  /**
   * 看这台主机上有没有高性能组件。port 是组件的端口，reachPort 是这条连接的远程桌面端口（分「主机可达」和「主机不可达」）。
   * 总时限约 6 秒；取消时 reject
   */
  probeHost(host: string, port: number, reachPort: number, signal?: AbortSignal): Promise<StreamHostProbe>;
  /**
   * 用 Windows 账户登记，兑现新的凭据原文（界面存进保险箱，连接时照常放进 StreamConnectOptions.credential）。
   * existing 是这条连接现有的凭据（读得出来时沿用本机身份，没有时为 null）。失败抛 StreamEnrollError，取消时 kind 为 cancelled
   */
  enroll(request: StreamEnrollRequest, existing: string | null, signal?: AbortSignal): Promise<string>;
  /**
   * 本机这一版 EverShell 要的高性能组件版本。设置页写「与 EverShell 一致」、版本一致时「更新」变灰；没有这项时不比较
   */
  readonly hostVersion?: string;
  /**
   * 经已连着的远程桌面在那台电脑上安装、更新、卸载高性能组件。装完、卸完才兑现；
   * 失败抛 Error（文案直接给用户看），取消时 reject。没有这项的平台界面写「此功能尚未提供」
   */
  hostJob?(host: string, via: StreamVia, job: StreamHostJob, handlers: { onStep(step: StreamHostStep): void }, signal?: AbortSignal): Promise<void>;
  /**
   * 把高性能组件的安装包存进本机的「下载」文件夹，兑现完整路径（「在访达中显示」用 SshBackend.revealInFolder）。
   * 失败抛 Error（文案直接给用户看）。没有这项的平台界面写「此功能尚未提供」
   */
  saveInstaller?(signal?: AbortSignal): Promise<string>;
  /**
   * 请那台电脑上的高性能组件删掉本机的授权（经控制通道，凭该连接的凭据）。连不上、对方没有这项功能时 reject；
   * 界面无论成败都删掉本机保存的凭据。没有这项的平台只删本机的凭据
   */
  revokeSelf?(host: string, credential: string): Promise<void>;
  /**
   * 从标准模式切到高性能时不用再输 Windows 密码（docs/specs/stream-handover.md）：把 via 那条远程桌面的会话交回那台电脑的屏幕。
   * 兑现 true：交接好了，远程桌面已经（或马上）断开，直接连高性能；兑现 false：没有接成，照旧断开远程桌面再连。
   * 没接成的原因只在后端的运行记录里，不提示；不重试。最多要一分钟左右，signal 中止时尽快兑现 false。
   * 没有这项的平台不尝试
   */
  handOver?(host: string, via: StreamVia, credential: string, signal?: AbortSignal): Promise<boolean>;
}

export interface SshBackend {
  connect(opts: ConnectOptions, handlers: ShellHandlers): Promise<SshSession>;
  /**
   * 接上一条别的窗口 detach 过的会话（标签移到别的窗口，docs/specs/tab-windows.md）。排着的输出按序补给 handlers，
   * 补发可能在兑现之前开始。没有独立窗口的平台不提供
   */
  adopt?(ref: string, facts: { hostKeyFingerprint: string | null }, handlers: ShellHandlers): Promise<SshSession>;
  /**
   * 只按后端会话号做文件操作的句柄：会话在别的窗口里时，主窗口的编辑器用它读写文件。
   * 只许用文件类方法，不许 write、resize、close、watchMonitor。没有独立窗口的平台不提供
   */
  fileAccess?(ref: string): SshSession;
  /** 独立的会话窗口（小窗），主窗口这一头。只在主窗口提供；网页端没有 */
  readonly windows?: WindowsPlatform;
  /** 系统菜单栏。网页端没有 */
  readonly menu?: MenuPlatform;
  /** 把文件拖到别的窗口的文件区（服务器之间复制）。网页端没有 */
  readonly fileDrag?: FileDragPlatform;
  /**
   * 远程桌面（docs/specs/remote-desktop.md）。网页端 M3 才有：没有这项时界面不显示远程桌面的入口
   */
  readonly rdp?: RdpPlatform;
  /** 高性能模式。没有这项时工具栏不显示「标准 | 高性能」，连接设置不显示「高性能」页 */
  readonly stream?: StreamPlatform;
  /**
   * 当前窗口进入或退出全屏（远程桌面用）。桌面端是窗口全屏（Mac 上是系统的全屏，独占一个桌面空间）；
   * 网页端以后用浏览器全屏。没有这几项的平台不显示全屏入口
   */
  setFullscreen?(on: boolean): Promise<void>;
  isFullscreen?(): Promise<boolean>;
  /** 当前窗口的全屏状态变了时调，包括用户用系统自己的方式进出全屏。返回取消函数 */
  onFullscreenChange?(cb: (on: boolean) => void): () => void;
  /**
   * 本机剪贴板的文字（远程桌面和 Windows 共享剪贴板用，docs/specs/remote-desktop.md「剪贴板」）。
   * 桌面端直接读写系统剪贴板，不经网页，不弹网页的「粘贴」按钮。没有这项的平台（网页端）用浏览器接口
   */
  readonly clipboard?: ClipboardPlatform;
  readonly secrets: SecretStore;
  /** 云同步要的平台能力（docs/specs/sync.md）。网页端没有：M2 不支持同步 */
  readonly sync?: SyncPlatform;
  /** 完整备份的加解密（docs/specs/backup.md）。没有这项的平台不显示「备份与恢复」 */
  readonly backup?: BackupPlatform;
  /** 把本地生成的文件（如导出的连接）存给用户：桌面端存进“下载”目录并返回完整路径；网页端交给浏览器下载并返回文件名 */
  saveFile(name: string, data: Uint8Array): Promise<string>;
  /**
   * 在系统的文件管理器里选中下载下来的文件（Mac 是访达）。只接受“下载”目录里的路径，别的报错；
   * 暂不支持的系统报错。网页端不知道文件存在哪，没有这项，界面也就不显示这个按钮
   */
  revealInFolder?(localPath: string): Promise<void>;
  /**
   * 一键导入：到本机各 SSH 软件默认存配置的位置读文件，只返回本平台查过的来源。
   * 读哪些位置由后端决定，不接受路径。网页端读不了本机文件，不提供。
   */
  findLocalConfigs?(): Promise<LocalConfigFiles[]>;
  /**
   * 一键导入快捷命令：同 findLocalConfigs，查的是各软件存快捷命令的位置。大配置文件（FinalShell 的 config.json）
   * 只交出命令那一块（docs/specs/command-import.md）。网页端不提供
   */
  findLocalCommands?(): Promise<LocalConfigFiles[]>;
  /**
   * 选私钥文件，由后端读出内容。取消返回 null，读不了抛错（文案直接给用户看）。
   * 桌面端用：网页内核读不了 OneDrive、iCloud 里“仅在线”的文件，选了没反应（docs/handbook/pitfalls.md）。
   * 没有这项的平台（网页端）用浏览器的选文件框
   */
  pickPrivateKeyFile?: () => Promise<LocalTextFile | null>;
  /**
   * 认私钥的类型、长度和指纹；是公钥、要口令、口令不对、认不出来时抛错（文案直接给用户看）。
   * 私钥库要用（docs/specs/key-library.md）；网页端不保存私钥，没有这项
   */
  inspectPrivateKey?: (privateKey: string, passphrase?: string) => Promise<PrivateKeyInfo>;
  /**
   * 本机装的等宽字体的名字（CSS 里能直接用的字体族名），终端字体选择用（docs/specs/terminal-font.md）。
   * 平台列不出时返回 null；没有这项或返回 null 时，界面改用 core/fonts.ts 检测常见字体（网页端就是这样）
   */
  listFonts?(): Promise<string[] | null>;
  /**
   * 点了主窗口的关闭按钮（桌面端）：handler 返回 true 才真的关，用来先问一句“确定关闭窗口吗”。
   * 返回取消函数。网页端关页签由浏览器管，没有这项
   */
  onCloseRequested?(handler: () => Promise<boolean>): () => void;
  /**
   * 独立的编辑窗口（docs/specs/remote-edit.md），主窗口这一头。
   * 没有这项的平台（网页端）编辑器在主窗口里浮着
   */
  editorWindow?: WindowLink;
  /**
   * 独立的连接管理器窗口（docs/specs/manager-window.md），主窗口这一头。
   * 没有这项的平台（网页端）连接管理器是主窗口里的弹窗
   */
  managerWindow?: WindowLink;
  /**
   * AI 接入（docs/specs/ai-channel.md）：让本机的外部 AI 通过 EverShell 使用服务器。
   * 只有桌面端有；没有这项的平台（网页端）不显示入口
   */
  aiChannel?: AiChannelPlatform;
  /**
   * 独立的「AI 接入」窗口（docs/specs/ai-channel.md），主窗口这一头，消息内容由 core/ai-link.ts 定。
   * 没有这项的平台（网页端）「AI 接入」是主窗口里的弹窗
   */
  aiWindow?: WindowLink;
}

/** 本机剪贴板（SshBackend.clipboard）。桌面端实现在 apps/desktop/src/tauri-backend.ts，Rust 在 src-tauri/src/clipboard.rs */
/**
 * 远程桌面在什么时机去读本机剪贴板（core/rdp/clipboard-watch.ts）：视图挂上、画面得到焦点、窗口回到前台、
 * 在画面上按键或按鼠标、定时兜底。只用来在运行记录里写明是哪个时机读到的，不影响读取本身
 */
export type ClipboardReadReason = 'mount' | 'focus' | 'window' | 'input' | 'poll';

export interface ClipboardPlatform {
  /** 剪贴板里的文字；没有文字（或超过 8 MiB、系统不允许读取）时为 null。读取失败时 reject。reason 见 ClipboardReadReason */
  readText(reason?: ClipboardReadReason): Promise<string | null>;
  /** 用这段文字替换剪贴板的内容。写入失败时 reject */
  writeText(text: string): Promise<void>;
  /**
   * 剪贴板里是文件、文字、图片还是都没有（高性能模式同步图片和文件用，docs/specs/stream-clipboard.md）。
   * 同一次复制里有几种时按这个先后取一种。图片数据、文件路径留在平台里，这里只给描述和凭据，发给远程用
   * StreamSession.sendClipboardImage、sendClipboardFiles。
   * files：要不要认文件，只有对方能粘贴文件时才给 true（StreamHandlers.onClipboardFiles）。不给或 false 时当作没有文件：
   * 访达里复制的文件照旧是文件名文字或图标图片。同一次复制换一种读法会重新判断，token 不变。
   * 读取失败时 reject。没有这项的平台（网页端）只同步文字
   */
  read?(reason?: ClipboardReadReason, files?: boolean): Promise<LocalClip>;
}

/** ClipboardPlatform.read 的结果。每种都带凭据（token，见 LocalClipImage.token），按它认是不是同一次复制 */
export type LocalClip =
  | { kind: 'text'; token: number; text: string }
  | { kind: 'image'; image: LocalClipImage }
  | { kind: 'files'; files: LocalClipFiles }
  | { kind: 'none'; token: number };

/** 本机剪贴板里的文件（路径和文件名不在界面） */
export interface LocalClipFiles {
  /** 凭据，同 LocalClipImage.token */
  token: number;
  /** 选中了几项（文件夹算一项） */
  count: number;
  /** 是远程复制过来、后端写进本机剪贴板的：不要再公告回去（Windows → Mac 的文件还没做，现在总是 false） */
  fromRemote: boolean;
}

/** 本机剪贴板里的图片（数据不在界面） */
export interface LocalClipImage {
  /** 凭据：剪贴板每变一次就不同（Mac 上是系统剪贴板的变更计数）。同一个 token 是同一张图片 */
  token: number;
  /** 尺寸（像素）；不知道时（数据过大没读、无法读取）为 null */
  width: number | null;
  height: number | null;
  /** 是远程复制过来、后端写进本机剪贴板的：不要再发回去 */
  fromRemote: boolean;
  /**
   * ready：已转成远程能用的格式，可以发；tooLarge：超过上限（PNG 32 MiB、单边 16384 像素、像素数据 64 MiB），不同步，
   * 界面提示一次；unreadable：有图片但无法读取，不同步、不提示
   */
  status: 'ready' | 'tooLarge' | 'unreadable';
}

/** AI 发来的一次请求。闸门和业务都在 core/ai-channel.ts，平台只管收发 */
export interface AiRequest {
  /** MCP 客户端自报的名字。不可信，只用于显示；平台已清掉控制字符并限长 */
  client: string;
  /**
   * 工具名：list_servers、run_command、read_terminal、list_commands、read_command_output、send_input、close_session，
   * 以及文件工具 read_file、write_file、upload_file、download_file（这四个界面只回 grant 或 error）
   */
  tool: string;
  /** 工具参数，原样来自 AI，不可信，用之前逐项检查类型和范围 */
  args: unknown;
}

/**
 * 答复：text 是直接交给 AI 的文字；error 是没做成的原因，同样会交给 AI。
 * grant 用于文件工具（read_file、write_file、upload_file、download_file）：界面只过闸门、把 AI 标签页准备好，
 * 文件内容不经过界面，由平台拿着 grant.session（SshSession.ref）在那条连接上读写，结果文字也由平台给
 */
export type AiReply = { ok: true; text: string } | { ok: true; grant: { session: string } } | { ok: false; error: string };

export interface AiChannelPlatform {
  /**
   * 开或关本机的监听。关着时外面的程序连不上。开不了时抛错（文案直接给用户看）。
   * 重复开、重复关都算成功
   */
  setEnabled(enabled: boolean): Promise<void>;
  /**
   * 收请求，handler 的返回值就是答复；同一时刻可能有好几个请求在等。返回取消函数。只有主窗口挂。
   * signal 中止表示这次调用作废（AI 取消了调用、超时或退出了，答复已经没人收）：没写进终端的不再写，开着的确认框关掉
   */
  onRequest(handler: (request: AiRequest, signal: AbortSignal) => Promise<AiReply>): () => void;
  /** 「接入提示词」里要写的可执行文件完整路径 */
  helperPath(): Promise<string>;
  /** 要所有者确认时把主窗口带到前面 */
  focusMain(): void;
}

/** 主窗口这一头：打开某个独立窗口、和它收发消息。消息内容由 core/remote-edit.ts、core/manager-link.ts、core/ai-link.ts 定 */
export interface WindowLink {
  /**
   * 打开窗口，已经开着就切到前面。background 是界面现在的底色（#rrggbb）：
   * 新窗口里的网页画出来之前先露出这个颜色，深色模式下不会先白一下
   */
  open(background?: string): Promise<void>;
  /** 先在后台把窗口建好、藏着，之后 open 时直接亮出来，不用等它加载（连接管理器用） */
  preload?(background?: string): void;
  post(message: unknown): void;
  /** 返回取消函数 */
  listen(handler: (message: unknown) => void): () => void;
}

/** 连接管理器窗口这一头 */
export interface ManagerWindowHost {
  post(message: unknown): void;
  listen(handler: (message: unknown) => void): () => void;
  /** 关掉连接管理器窗口（桌面端其实是藏起来，下次打开不用再加载） */
  close(): void;
  /** 把主窗口切到前面（连接是在主窗口里开的） */
  focusMain(): void;
}

/** 「AI 接入」窗口这一头。开关、勾选这些写操作都发消息给主窗口做（core/ai-link.ts），不直接调平台的 AI 接入能力 */
export interface AiWindowHost {
  post(message: unknown): void;
  listen(handler: (message: unknown) => void): () => void;
  /** 关掉「AI 接入」窗口（真的关，下次打开重新建） */
  close(): void;
}

/**
 * 几个窗口共用本地数据时，一个窗口写了，通知其他窗口换成新内容（见 core/storage.ts）。
 * 只有桌面端有多个窗口；浏览器多开页签靠自带的 storage 事件，不用这个
 */
export interface StorageSync {
  publish(key: string, json: string): void;
  /** 收别的窗口写的；返回取消函数 */
  subscribe(handler: (key: string, json: string) => void): () => void;
}

// ---------- 标签移到独立窗口（小窗）、系统菜单栏、跨窗口拖文件（docs/specs/tab-windows.md） ----------
// 会话的界面状态打成「包」（core/session-move.ts 的 encodePack），包里有连接参数，平台只在内存里转交，不进日志、不落盘

export interface SessionWindowOptions {
  /** 小窗标题，如「web-01（203.0.113.11）」 */
  title: string;
  /** 界面现在的底色（#rrggbb），小窗的网页画出来之前先露出这个颜色（同 WindowLink.open） */
  background?: string;
  /** 屏幕坐标：小窗标题栏中点放在这里；不给由平台定 */
  at?: { x: number; y: number };
}

/** 主窗口标签栏能放下小窗的区域（窗口内坐标），拖回时平台据此判断指针在不在标签栏上 */
export interface DropZone {
  x: number;
  y: number;
  width: number;
  height: number;
  /** 各插入位置的 x，从左到右，窗口内坐标；和 core/tab-list.ts 的 dropTargets 一一对应 */
  slots: number[];
}

/** 拖出中的小窗：平台自己让它跟着指针走，松手就停 */
export interface TearOff {
  /** 小窗的名字，登记进会话总表用 */
  readonly label: string;
  /** 松手后：把包交给它 */
  drop(pack: string): Promise<void>;
  /** 不拖了：小窗收起来 */
  cancel(): void;
}

/** 主窗口这一头：开小窗、接回小窗放回来的会话、和小窗收发消息 */
export interface WindowsPlatform {
  /** 开一个小窗并把包交给它，返回小窗的名字 */
  open(pack: string, opts: SessionWindowOptions): Promise<string>;
  /**
   * 交给小窗后它迟迟没报接上（或报了没接上）：收回。ref 是包里的后端会话号（没连着为 null）。
   * 小窗已经接上了兑现 false（会话留在小窗）；没接上就删掉小窗还没取走的包、关掉小窗，兑现 true，主窗口用自己留着的包原位接回
   */
  reclaim(label: string, ref: string | null): Promise<boolean>;
  /**
   * 小窗要把会话放回来；handler 兑现 true 表示已经接上（小窗随后关掉），false 表示没接上（会话留在小窗）。
   * slot 是 DropZone.slots 的下标，null 放最后。返回取消函数
   */
  onReturn(handler: (from: string, pack: string, slot: number | null) => Promise<boolean>): () => void;
  /** 小窗拖到标签栏上方时，指针对着的插入位置；离开时为 null。返回取消函数 */
  onReturnHover(handler: (slot: number | null) => void): () => void;
  /** 标签栏的位置变了就报；全屏的远程桌面、有模态窗时给 null（不接受拖回） */
  setDropZone(zone: DropZone | null): void;
  /**
   * 开始拖出一个标签：平台亮出一个小窗跟着指针走。平台做不了拖动标签（拖出、拖回，现在只有 Mac 能做）时不提供，
   * 界面里标签不响应拖动、也不报标签栏的位置，右键菜单和菜单栏的「移到新窗口」照常
   */
  beginTearOff?(opts: SessionWindowOptions): Promise<TearOff>;
  /** 小窗有几个、小窗里连着的会话有几个（关主窗口前的确认用） */
  stats(): Promise<{ windows: number; sessions: number }>;
  /** 把某个小窗切到前面（AI 的确认框在小窗里弹时） */
  focus(label: string): void;
  /** 给某个小窗发消息（内容由 core/window-rpc.ts 定） */
  post(label: string, message: unknown): void;
  /** 收各小窗发来的消息；小窗没了时收到 { type: 'gone' }。返回取消函数 */
  listen(handler: (label: string, message: unknown) => void): () => void;
}

/** 小窗这一头（由入口传给 SessionWindowApp） */
export interface SessionWindowHost {
  /** 取给本窗口的包，只能取到一次；还没有时为 null（等 onPack） */
  take(): Promise<string | null>;
  /** 包到了（拖出时窗口先建、包后给）。返回取消函数 */
  onPack(handler: () => void): () => void;
  /**
   * 把会话放回主窗口；兑现 true 表示主窗口已经接上。slot 同 WindowsPlatform.onReturn；ref 是包里的后端会话号
   * （没连着为 null），主窗口没答复时平台按它查会话实际归谁，免得两边都接上
   */
  putBack(pack: string, slot: number | null, ref: string | null): Promise<boolean>;
  /** 小窗拖到主窗口标签栏上松了手，slot 是插入位置。返回取消函数 */
  onDrop(handler: (slot: number) => void): () => void;
  /** 点了小窗的关闭按钮。handler 返回 false 就不关。返回取消函数 */
  onCloseRequested(handler: () => Promise<boolean>): () => void;
  /** 关掉小窗（不再问） */
  close(): void;
  setTitle(title: string): void;
  /** 给主窗口发消息（内容由 core/window-rpc.ts 定） */
  post(message: unknown): void;
  /** 收主窗口发来的消息。返回取消函数 */
  listen(handler: (message: unknown) => void): () => void;
}

/** 系统菜单栏（桌面端）。各项的 id 和可用状态由 core/app-menu.ts 算 */
export interface MenuPlatform {
  /** 报本窗口这些项的状态；哪个窗口在前面，菜单栏就用哪个窗口报的 */
  setState(patch: Record<string, { enabled?: boolean; checked?: boolean; label?: string }>): void;
  /** 单击了菜单项（只发给有焦点的窗口）。返回取消函数 */
  onAction(handler: (id: string) => void): () => void;
}

/** 跨窗口拖的文件：从哪条会话、哪个目录拖出来的哪几项 */
export interface FileDragPayload {
  /** 来源会话的后端编号（SshSession.ref） */
  ref: string;
  /** 显示用的连接名 */
  server: string;
  /** host:port:user，判断是不是同一台 */
  hostKey: string;
  dir: string;
  entries: FileEntry[];
}

/** 拖出本窗口的文件：平台自己跟踪指针、认出指针下面的窗口、得知松手 */
export interface FileDrag {
  /** 指针回到本窗口、按了 Esc：不放了 */
  cancel(): void;
}

export interface FileDragPlatform {
  /**
   * 指针拖出本窗口时开始。onEnd：这次拖动结束了（dropped 表示松手时指针在我们别的窗口上）；
   * 平台没接手这次拖动（比如选中的项目过多）时 dropped 为 false，error 是原因，界面显示在来源文件区
   */
  begin(payload: FileDragPayload, label: string, onEnd: (dropped: boolean, error?: string) => void): FileDrag;
  /** 别的窗口拖着文件经过本窗口：x、y 是本窗口内的坐标，label 是指针旁显示的文字；离开时为 null。返回取消函数 */
  onOver(handler: (over: { x: number; y: number; label: string } | null) => void): () => void;
  /** 别的窗口拖来的文件在本窗口松了手。返回取消函数 */
  onDrop(handler: (payload: FileDragPayload, at: { x: number; y: number }) => void): () => void;
}

/** 编辑窗口这一头，只在有独立编辑窗口的平台上有 */
export interface EditorWindowHost {
  post(message: unknown): void;
  listen(handler: (message: unknown) => void): () => void;
  /** 告诉平台编辑窗口里有没有没保存的修改：主窗口要关时据此决定先别关 */
  setDirty(dirty: boolean): void;
  /** 主窗口要关、编辑窗口里还有没保存的：让编辑窗口问一下。返回取消函数 */
  onQuitRequested(handler: () => void): () => void;
  /** 问完了（保存了或不要了），把编辑窗口和主窗口一起关掉 */
  quit(): void;
  /** 点了编辑窗口的关闭按钮。handler 返回 false 就不关。返回取消函数 */
  onCloseRequested(handler: () => Promise<boolean>): () => void;
  /** 关掉编辑窗口（不再问） */
  close(): void;
}
