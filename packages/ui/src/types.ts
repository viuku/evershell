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

export interface SshBackend {
  connect(opts: ConnectOptions, handlers: ShellHandlers): Promise<SshSession>;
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
  /** 收请求，handler 的返回值就是答复；同一时刻可能有好几个请求在等。返回取消函数。只有主窗口挂 */
  onRequest(handler: (request: AiRequest) => Promise<AiReply>): () => void;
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
