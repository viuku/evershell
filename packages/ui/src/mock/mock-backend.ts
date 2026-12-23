import { hostName } from '../core/known-hosts';
import { readJson, writeJson } from '../core/storage';
import {
  HostKeyError,
  type AiChannelPlatform,
  type AiReply,
  type AiRequest,
  type ConnectOptions,
  type CopyItem,
  type DownloadDirResult,
  type FileEntry,
  type HostKeyInfo,
  type KnownHostEntry,
  type LegacyAlgorithm,
  type LocalConfigFiles,
  type LocalRename,
  type MonitorDetail,
  type MonitorSnapshot,
  type PermScope,
  type PrivateKeyInfo,
  type ProcDetail,
  type ShellHandlers,
  type SshBackend,
  type SshSession,
  type SocketRow,
  type SystemInfo,
  type TransferProgress,
} from '../types';
import { FakeShell, fakeShellFlavor } from './fake-shell';
import { MockFs, type MockNode } from './mock-fs';
import { SOURCE_GONE } from '../core/file-drag';
import { basename, joinPath, parentPath } from '../core/paths';
import { createMockBackupPlatform } from './mock-backup';
import { createMockSyncPlatform, createPreviewSyncFetch, type MockVault } from './mock-sync';
import { createMockRdp, seedMockRdpServers } from './mock-rdp';
import { createMockStream, seedMockStreamServers } from './mock-stream';
import { mockNegotiate, seedMockLegacyServer } from './mock-legacy';
import { browserDownload } from '../core/browser-download';
import { encodeUtf8 } from '../core/importers/text';

// 不连服务器也能完整预览界面的假后端。网页端 URL 带 ?mock 时使用。
// 约定几个特殊输入方便测试：主机含 fail → 连接失败；密码 wrong → 认证失败；主机含 bsd → 监控不支持；
// 主机含 rekey → 信任过一次指纹后再连，服务器换一把钥匙（看“指纹变了”的警告）；
// 主机含 retype → 信任过一次指纹后再连，服务器改出示另一种类型的钥匙（ECDSA），看“以前记录的是另一种类型”的警告；
// 主机含 flaky → 连上 8 秒后像网络断了一样断开（看断线提示）；断开后文件操作都报错，正在上传的也失败；
// 主机含 nfs → 磁盘采集卡住，状态栏磁盘表写「未更新」；
// 主机含 slow → 网络很慢：列目录、查文件信息多等 1.5 秒，传文件约 20KB/s（看“正在载入”和进度）。
// 私钥库：按文件头给类型（RSA 头是 RSA 2048，其他算 ED25519）；内容里有 ENCRYPTED 的要口令 secret。
// 服务器指纹和真的一样要先确认：第一次连每台服务器都会弹确认框。
// 密码留空时只有主机含 nopass 能连上（模拟不要密码的服务器），其他主机和真服务器一样报认证失败，界面再弹框要密码。
// 主机含 otp → 认证通过后要二次验证，验证码 123456（含 otp2 时一次问两项：账号随便填、验证码）；
// 主机含 keypass 且用私钥登录 → 私钥之后还要密码（密码填 wrong 报密码不对）。
// 两个可以和 nopass 一起用，比如 nopass-otp.local。
// 主机含 legacy 或地址是 192.168.1.1 → 只支持旧加密算法：没允许时弹「安全警告」，允许后状态栏标「旧算法」；
// 连接清单里预置一台「老交换机」（192.168.1.1，密码已保存），见 mock-legacy.ts。
// 每台服务器（按主机名）一个假文件系统，同一台服务器的各个会话共用；服务器之间直接复制（copyFrom）在两个假文件系统之间拷。
// 标签移到别的窗口（detach / adopt）在本页内模拟：暂停期间的输出排队，接上时按顺序补上。没有独立窗口、菜单栏、跨窗口拖文件。
// 导入窗口的一键导入：假装找到了 FinalShell 和 ~/.ssh/config，SecureCRT、PuTTY 没找到。
// 云同步：内存里的假同步服务器，任何 https 地址都能注册；地址含 invite 要邀请码 evershell、含 closed 关闭注册、
// 含 offline 连不上；预置账号 demo（同步密码 demo1234）里有数据，用来看登录时的合并。刷新页面后假服务器清空（mock-sync.ts）。
// 远程桌面：一张假桌面，证书、断网、打字这些约定见 mock-rdp.ts；高性能模式见 mock-stream.ts。全屏只记状态、不真的让浏览器全屏（见 createMockFullscreen）。

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

/** 由种子算出一串像 base64 的字符，同一个种子每次一样 */
function fakeBase64(seed: string, length: number): string {
  const abc = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  let x = 2166136261;
  for (const ch of seed) x = Math.imul(x ^ ch.charCodeAt(0), 16777619);
  let out = '';
  for (let i = 0; i < length; i++) {
    x ^= x << 13;
    x ^= x >>> 17;
    x ^= x << 5;
    out += abc[(x >>> 0) % 64];
  }
  return out;
}

function mockKey(openssh: string): HostKeyInfo {
  return { algorithm: openssh.split(' ')[0] ?? 'ssh-ed25519', fingerprint: `SHA256:${fakeBase64(openssh, 43)}`, openssh };
}

/** 假的“认私钥”：照真后端的几种报错，指纹按内容算 */
async function mockInspectKey(text: string, passphrase?: string): Promise<PrivateKeyInfo> {
  await delay(120);
  const t = text.trim();
  const first = t.split('\n')[0] ?? '';
  if (/^(ssh-|ecdsa-|sk-)/.test(first) || first.includes('PUBLIC KEY-----')) {
    throw new Error('所选文件是公钥（通常为 .pub 文件），请选择不带 .pub 扩展名的私钥文件');
  }
  if (!/PRIVATE KEY-----|^PuTTY-User-Key-File-/.test(t)) {
    throw new Error('无法识别该私钥。支持 OpenSSH、PEM（RSA、EC、PKCS#8）和 PuTTY 格式');
  }
  const encrypted = t.includes('ENCRYPTED');
  if (encrypted && !passphrase) throw new Error('该私钥已设置口令，请输入口令');
  if (encrypted && passphrase !== 'secret') throw new Error('口令不正确');
  const rsa = first.includes('RSA');
  return { algorithm: rsa ? 'RSA' : 'ED25519', bits: rsa ? 2048 : 256, fingerprint: `SHA256:${fakeBase64(t, 43)}`, encrypted };
}

/** 主机名含 rekey、已经换过钥匙的服务器 */
const rekeyed = new Set<string>();
/** 主机名含 retype、已经换成另一种类型钥匙的服务器 */
const retyped = new Set<string>();

/** 假服务器的钥匙按主机名算，同一台每次一样。照真后端的规则对指纹记录，对不上抛 HostKeyError */
function checkHostKey(opts: ConnectOptions): HostKeyInfo {
  const name = hostName(opts.host, opts.port);
  const keyOf = (version: number) => mockKey(`ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAI${fakeBase64(`${name}#${version}`, 43)}`);
  const recorded: KnownHostEntry[] = [];
  for (const line of opts.knownHosts.split('\n')) {
    const fields = line.trim().split(/\s+/);
    if (fields.length < 3 || fields[0]!.startsWith('#') || !fields[0]!.split(',').includes(name)) continue;
    recorded.push({ key: mockKey(`${fields[1]} ${fields[2]}`), line, exact: true });
  }
  if (/rekey/i.test(opts.host) && recorded.some((r) => r.key.openssh === keyOf(1).openssh)) rekeyed.add(name);
  if (/retype/i.test(opts.host) && recorded.some((r) => r.key.openssh === keyOf(1).openssh)) retyped.add(name);
  const key = retyped.has(name)
    ? mockKey(`ecdsa-sha2-nistp256 AAAAE2VjZHNhLXNoYTItbmlzdHAyNTYAAAAI${fakeBase64(`${name}#ecdsa`, 43)}`)
    : keyOf(rekeyed.has(name) ? 2 : 1);
  if (recorded.some((r) => r.key.openssh === key.openssh)) return key;
  // 和内核一样：记过同类型的钥匙算“已改变”，只记过别的类型算“没记过”，带上记过的那几把
  const sameType = recorded.filter((r) => r.key.algorithm === key.algorithm);
  if (sameType.length) throw new HostKeyError({ kind: 'changed', host: opts.host, port: opts.port, key, recorded: sameType });
  throw new HostKeyError({ kind: 'unknown', host: opts.host, port: opts.port, key, otherTypes: recorded });
}

// 后面几个内存小、CPU 高，按 CPU 排时才排得上来。内核线程没有命令行和程序位置
const PROCS = [
  { pid: 2314, user: 'deploy', name: 'node', cmd: 'node /srv/app/server.js --port 3000', exe: '/usr/bin/node', mem: 1.1 * 2 ** 30, cpu: 12.4 },
  { pid: 981, user: 'root', name: 'dockerd', cmd: '/usr/bin/dockerd -H fd:// --containerd=/run/containerd/containerd.sock', exe: '/usr/bin/dockerd', mem: 612 * 2 ** 20, cpu: 3.1 },
  { pid: 1420, user: 'redis', name: 'redis-server', cmd: '/usr/bin/redis-server 127.0.0.1:6379', exe: '/usr/bin/redis-server', mem: 488 * 2 ** 20, cpu: 0.8 },
  { pid: 1102, user: 'www-data', name: 'nginx', cmd: 'nginx: worker process', exe: '/usr/sbin/nginx', mem: 236 * 2 ** 20, cpu: 4.6 },
  { pid: 873, user: 'root', name: 'containerd', cmd: '/usr/bin/containerd', exe: '/usr/bin/containerd', mem: 142 * 2 ** 20, cpu: 0.2 },
  { pid: 412, user: 'root', name: 'systemd-journal', cmd: '/usr/lib/systemd/systemd-journald', exe: '/usr/lib/systemd/systemd-journald', mem: 64 * 2 ** 20, cpu: 0.1 },
  { pid: 4410, user: 'www-data', name: 'php-fpm', cmd: 'php-fpm: pool www', exe: '/usr/sbin/php-fpm8.3', mem: 52 * 2 ** 20, cpu: 6.2 },
  { pid: 1033, user: 'root', name: 'sshd', cmd: 'sshd: root@pts/0', exe: '/usr/sbin/sshd', mem: 38 * 2 ** 20, cpu: 0.1 },
  { pid: 1, user: 'root', name: 'systemd', cmd: '/lib/systemd/systemd --system --deserialize=29', exe: '/usr/lib/systemd/systemd', mem: 12 * 2 ** 20, cpu: 0 },
  { pid: 702, user: 'root', name: 'cron', cmd: '/usr/sbin/cron -f -P', exe: '/usr/sbin/cron', mem: 3 * 2 ** 20, cpu: 0 },
  { pid: 5120, user: 'root', name: 'tar', cmd: 'tar -czf /backup/www.tar.gz /var/www', exe: '/usr/bin/tar', mem: 6 * 2 ** 20, cpu: 38 },
  { pid: 5121, user: 'root', name: 'gzip', cmd: 'gzip', exe: '/usr/bin/gzip', mem: 2 * 2 ** 20, cpu: 96 },
  { pid: 23, user: 'root', name: 'kswapd0', cmd: '', exe: '', mem: 0, cpu: 1.5 },
  { pid: 2, user: 'root', name: 'kthreadd', cmd: '', exe: '', mem: 0, cpu: 0 },
  { pid: 15, user: 'root', name: 'ksoftirqd/0', cmd: '', exe: '', mem: 0, cpu: 0.3 },
  { pid: 1201, user: 'systemd-resolve', name: 'systemd-resolve', cmd: '/usr/lib/systemd/systemd-resolved', exe: '/usr/lib/systemd/systemd-resolved', mem: 9 * 2 ** 20, cpu: 0 },
  { pid: 1190, user: 'messagebus', name: 'dbus-daemon', cmd: '@dbus-daemon --system --address=systemd: --nofork --nopidfile --systemd-activation --syslog-only', exe: '/usr/bin/dbus-daemon', mem: 4 * 2 ** 20, cpu: 0 },
];

const DISKS = [
  { mount: '/', device: '/dev/vda1', fsType: 'ext4', size: 80 * 2 ** 30, used: 36 * 2 ** 30, avail: 42 * 2 ** 30 },
  { mount: '/data', device: '/dev/vdb1', fsType: 'xfs', size: 500 * 2 ** 30, used: 412 * 2 ** 30, avail: 88 * 2 ** 30 },
  { mount: '/boot', device: '/dev/vda2', fsType: 'ext4', size: 2 ** 30, used: 180 * 2 ** 20, avail: 780 * 2 ** 20 },
];

/** 网络页的行：[pid, 名称, 监听地址, 端口, 几个 IP, 几条连接, 上传、下载的量级]。地址为 null 的是主动连出去的；pid 为 null 是看不到的进程 */
const LISTENS: [number | null, string, string | null, number | null, number, number, number, number][] = [
  [1033, 'sshd', '0.0.0.0', 22, 1, 2, 18 * 1024, 1500],
  [1102, 'nginx', '0.0.0.0', 443, 23, 41, 860 * 1024, 96 * 1024],
  [1102, 'nginx', '0.0.0.0', 80, 6, 7, 12 * 1024, 4 * 1024],
  [2314, 'node', '127.0.0.1', 3000, 1, 8, 640 * 1024, 80 * 1024],
  [1420, 'redis-server', '127.0.0.1', 6379, 1, 4, 30 * 1024, 26 * 1024],
  [1201, 'systemd-resolve', '127.0.0.53', 53, 0, 0, 0, 0],
  [981, 'dockerd', '::', 2375, 0, 0, 0, 0],
  [null, '', '0.0.0.0', 9100, 1, 1, 2 * 1024, 300],
  [2314, 'node', null, null, 3, 5, 40 * 1024, 210 * 1024],
];

/** 随机游走，让数字看起来像真的在动 */
class Drift {
  constructor(
    private value: number,
    private readonly min: number,
    private readonly max: number,
    private readonly step: number,
  ) {}

  next(): number {
    this.value += (Math.random() - 0.5) * 2 * this.step;
    // 偶尔来一个尖峰
    if (Math.random() < 0.05) this.value += this.step * 4;
    this.value = Math.max(this.min, Math.min(this.max, this.value));
    return this.value;
  }
}

class MockMonitor {
  private readonly cpu = new Drift(23, 2, 95, 4);
  private readonly mem = new Drift(0.65, 0.3, 0.95, 0.01);
  private readonly rx = new Drift(380 * 1024, 20 * 1024, 4 * 2 ** 20, 60 * 1024);
  private readonly tx = new Drift(1.2 * 2 ** 20, 50 * 1024, 8 * 2 ** 20, 200 * 1024);
  private readonly dockerRx = new Drift(40 * 1024, 0, 400 * 1024, 15 * 1024);
  private readonly latency = new Drift(18, 6, 120, 3);
  private readonly started = Date.now();
  private samples = 0;
  /** 各网卡累计的 [收, 发] 字节，每次采样按速率往上加 */
  private readonly totals: Record<string, [number, number]> = {
    eth0: [182 * 2 ** 30, 96 * 2 ** 30],
    docker0: [3.2 * 2 ** 30, 1.1 * 2 ** 30],
    lo: [5.4 * 2 ** 30, 5.4 * 2 ** 30],
  };
  /** 开着网络页以来第几次采样；第一次没有上一次的数可减，速率记 0，和真后端一样 */
  private socketSamples = 0;
  detail: MonitorDetail = { procs: false, sockets: false };

  /** disksStale：模拟服务器上有挂死的网络盘，df 卡住，磁盘一直是第一次的结果 */
  constructor(
    private readonly supported: boolean,
    private readonly disksStale = false,
  ) {}

  snapshot(): MonitorSnapshot {
    this.samples++;
    this.socketSamples = this.detail.sockets ? this.socketSamples + 1 : 0;
    if (!this.supported) {
      return {
        supported: false,
        uptimeSecs: 0,
        load: [0, 0, 0],
        cpuPercent: 0,
        cpuDetail: null,
        cpuCores: 0,
        memTotal: 0,
        memUsed: 0,
        swapTotal: 0,
        swapUsed: 0,
        net: [],
        ifaces: [],
        procs: [],
        disks: [],
        allProcs: null,
        sockets: null,
        latencyMs: Math.round(this.latency.next()),
      };
    }
    const cpu = this.cpu.next();
    const memTotal = 8 * 2 ** 30;
    const first = this.samples === 1;
    // 第一次采样算不出速率
    const net = first
      ? []
      : [
          { iface: 'eth0', rxPerSec: this.rx.next(), txPerSec: this.tx.next() },
          { iface: 'docker0', rxPerSec: this.dockerRx.next(), txPerSec: this.dockerRx.next() / 3 },
          { iface: 'lo', rxPerSec: 6 * 1024 * (0.5 + Math.random()), txPerSec: 0 },
        ];
    for (const n of net) {
      if (n.iface === 'lo') n.txPerSec = n.rxPerSec;
      const t = this.totals[n.iface]!;
      t[0] += n.rxPerSec * 2;
      t[1] += n.txPerSec * 2;
    }
    const procs = PROCS.map((p) => ({ ...p, cpuNow: first ? 0 : p.cpu * (0.6 + Math.random() * 0.8) }));
    // 总占用拆成几份，剩下的是空闲
    const user = cpu * 0.55;
    const system = cpu * 0.3;
    const steal = cpu * 0.08;
    const softirq = cpu * 0.05;
    const iowait = cpu - user - system - steal - softirq;
    return {
      supported: true,
      uptimeSecs: 41 * 86400 + 6 * 3600 + Math.floor((Date.now() - this.started) / 1000),
      load: [0.42 + cpu / 200, 0.51, 0.47],
      cpuPercent: cpu,
      cpuDetail: first ? null : { user, nice: 0, system, idle: 100 - cpu, iowait, irq: 0, softirq, steal },
      cpuCores: 4,
      memTotal,
      memUsed: Math.round(memTotal * this.mem.next()),
      swapTotal: 2 * 2 ** 30,
      swapUsed: 0.1 * 2 ** 30,
      // 状态栏的网速不含 lo
      net: net.filter((n) => n.iface !== 'lo'),
      ifaces: ['lo', 'eth0', 'docker0'].map((iface) => {
        const n = net.find((x) => x.iface === iface);
        const [rxBytes, txBytes] = this.totals[iface]!;
        return { iface, rxBytes, txBytes, rxPerSec: n?.rxPerSec ?? null, txPerSec: n?.txPerSec ?? null };
      }),
      // 真实后端只给内存前 10 和 CPU 前 10，这里进程少，全给；第一次采样 CPU 算不出来
      procs: procs.map((p) => ({ pid: p.pid, name: p.name, memBytes: p.mem, cpuPercent: p.cpuNow })),
      disks: DISKS,
      disksStale: this.disksStale && this.samples > 1,
      allProcs: this.detail.procs
        ? procs.map((p): ProcDetail => ({ pid: p.pid, user: p.user, name: p.name, cmdline: p.cmd, exe: p.exe, memBytes: p.mem, cpuPercent: p.cpuNow }))
        : null,
      sockets: this.detail.sockets ? { available: true, rows: this.socketRows() } : null,
      latencyMs: Math.round(this.latency.next()),
    };
  }

  private socketRows(): SocketRow[] {
    const wiggle = () => (this.socketSamples === 1 ? 0 : 0.4 + Math.random() * 1.2);
    return LISTENS.map(([pid, name, listenIp, port, ips, conns, tx, rx]) => ({
      pid,
      name,
      listenIp,
      port,
      ips,
      conns,
      txPerSec: tx * wiggle(),
      rxPerSec: rx * wiggle(),
    }));
  }
}

/** 假服务器的系统信息；监控不支持的主机只给 uname 拿得到的 */
function mockSystemInfo(supported: boolean, hostname: string): SystemInfo {
  if (!supported) return { os: '', kernel: 'FreeBSD', kernelRelease: '14.1-RELEASE', arch: 'amd64', hostname, cpus: [] };
  return {
    os: 'Ubuntu 24.04.1 LTS',
    kernel: 'Linux',
    kernelRelease: '6.8.0-45-generic',
    arch: 'x86_64',
    hostname,
    cpus: [
      {
        model: 'Intel(R) Xeon(R) Platinum 8259CL CPU @ 2.50GHz',
        sockets: 1,
        coresPerSocket: 2,
        threads: 4,
        mhz: 2499.996,
        cache: '36608 KB',
        bogomips: 4999.99,
      },
    ],
  };
}

type TransferWhat = '上传' | '下载' | '复制';

/** 传输被取消时的报错，文字同桌面端（界面按 signal.aborted 认，不看文字） */
function checkAborted(signal: AbortSignal | undefined, what: TransferWhat): void {
  if (signal?.aborted) throw new Error(`${what}已取消`);
}

/**
 * 模拟分块传输进度，大约 6MB/s（slow：约 20KB/s，最多 8 秒），至少走 400ms。
 * signal 中止时在下一块停下并报错，和真后端一样什么都不留下
 */
async function simulateTransfer(
  total: number,
  onProgress?: (p: TransferProgress) => void,
  slow = false,
  signal?: AbortSignal,
  what: TransferWhat = '下载',
): Promise<void> {
  const size = Math.max(total, 1);
  const durationMs = slow
    ? Math.min(8000, Math.max(1500, (size / (20 * 1024)) * 1000))
    : Math.max(400, (size / (6 * 2 ** 20)) * 1000);
  const ticks = Math.max(4, Math.ceil(durationMs / 100));
  for (let i = 1; i <= ticks; i++) {
    checkAborted(signal, what);
    await delay(durationMs / ticks);
    checkAborted(signal, what);
    onProgress?.({ done: Math.round((size * i) / ticks), total: size });
  }
}

/**
 * 照桌面端的 LocalTree（apps/desktop/src-tauri/src/transfer.rs）：Mac 的磁盘默认不区分大小写，
 * 文件夹里名字只差大小写的，后来的加序号（readme (1)、a (1).txt）。返回改了名的项
 */
function mockRenames(fs: MockFs, root: string): LocalRename[] {
  const out: LocalRename[] = [];
  const walk = (dir: string, remoteRel: string, localRel: string) => {
    const seen = new Set<string>();
    for (const e of fs.list(dir)) {
      if (e.kind === 'link') continue;
      const dot = e.kind === 'file' ? e.name.lastIndexOf('.') : -1;
      const [stem, ext] = dot > 0 ? [e.name.slice(0, dot), e.name.slice(dot)] : [e.name, ''];
      let name = e.name;
      for (let n = 1; seen.has(name.toLowerCase()); n++) name = `${stem} (${n})${ext}`;
      seen.add(name.toLowerCase());
      const remote = remoteRel ? `${remoteRel}/${e.name}` : e.name;
      const local = localRel ? `${localRel}/${name}` : name;
      if (name !== e.name) out.push({ remote, local });
      if (e.kind === 'dir') walk(joinPath(dir, e.name), remote, local);
    }
  };
  walk(root, '', '');
  return out;
}

/** 假的「下载」文件夹里已经有的名字：和桌面端一样，重名时加序号（nginx (1).conf），不覆盖 */
const mockDownloads = new Set<string>();

function mockDownloadPath(name: string): string {
  const dot = name.lastIndexOf('.');
  const [stem, ext] = dot > 0 ? [name.slice(0, dot), name.slice(dot)] : [name, ''];
  let pick = name;
  for (let n = 1; mockDownloads.has(pick); n++) pick = `${stem} (${n})${ext}`;
  mockDownloads.add(pick);
  return `~/Downloads/${pick}`;
}

/** 假会话的平台编号（SshSession.ref）：每连一次换一个，和桌面端重连后是新的后端会话一样 */
let mockSessionSeq = 0;

/** 文件夹连同里面的内容复制一份（服务器之间复制用） */
function cloneTree(node: MockNode): MockNode {
  if (node.kind !== 'dir') return { ...node };
  return { ...node, children: new Map([...node.children].map(([name, child]) => [name, cloneTree(child)])) };
}

/** 把 node 放到 fs 的 path：已存在的文件覆盖，文件夹合并（和 copyFrom 的约定一样） */
function graft(fs: MockFs, path: string, node: MockNode): void {
  const parent = fs.dirOf(parentPath(path) ?? '/');
  const name = basename(path);
  const old = parent.children.get(name);
  if (node.kind === 'dir' && old?.kind === 'dir') {
    for (const [child, sub] of node.children) graft(fs, joinPath(path, child), sub);
  } else {
    parent.children.set(name, cloneTree(node));
  }
  parent.mtime = Math.floor(Date.now() / 1000);
}

/** detach 期间排着的推送，adopt 时按顺序补上 */
type Pending = { data: Uint8Array } | { code: number | null; reason: string | null };

class MockSession implements SshSession {
  readonly hostKeyFingerprint: string;
  /** 这次连接用到的旧加密算法（mock-legacy.ts） */
  readonly legacyAlgorithms: LegacyAlgorithm[];
  readonly ref = `mock-${++mockSessionSeq}`;
  private readonly shell: FakeShell;
  private readonly monitor: MockMonitor;
  private closed = false;
  private readonly home: string;
  /** 正在采样时，立刻采一次 */
  private sampleNow: (() => void) | null = null;
  /** 推送给谁；detach 之后为 null，推送排进 pending */
  private handlers: ShellHandlers | null;
  private pending: Pending[] = [];

  constructor(
    private readonly fs: MockFs,
    private readonly opts: ConnectOptions,
    handlers: ShellHandlers,
    hostKey: HostKeyInfo,
    /** 本页所有还在的假会话，按 ref 找（adopt、copyFrom 用） */
    private readonly registry: Map<string, MockSession>,
    legacy: LegacyAlgorithm[] = [],
  ) {
    this.legacyAlgorithms = legacy;
    this.handlers = handlers;
    registry.set(this.ref, this);
    this.hostKeyFingerprint = hostKey.fingerprint;
    this.home = fs.ensureHome(opts.user);
    // IP 原样显示，域名只取第一段
    const hostname = /^[\d.:]+$/.test(opts.host) ? opts.host : opts.host.split('.')[0] || 'server';
    this.shell = new FakeShell(
      fs,
      opts.user,
      hostname,
      this.home,
      (data) => this.push({ data }),
      (code) => {
        if (this.closed) return;
        this.closed = true;
        this.push({ code, reason: null });
      },
      fakeShellFlavor(opts.host),
    );
    this.monitor = new MockMonitor(!/bsd|unsupported/i.test(opts.host), /nfs/i.test(opts.host));
    setTimeout(() => this.shell.start(), 50);
    if (/flaky/i.test(opts.host)) {
      setTimeout(() => {
        if (this.closed) return;
        this.closed = true;
        this.shell.close();
        this.push({ code: null, reason: '约 1 分钟未收到服务器响应，可能是网络中断或电脑曾进入睡眠' });
      }, 8000);
    }
  }

  /** 推送输出或结束通知；暂停（detach）期间排队。结束通知送到后从 registry 拿掉 */
  private push(item: Pending): void {
    const h = this.handlers;
    if (!h) {
      this.pending.push(item);
      return;
    }
    if ('data' in item) {
      h.onData(item.data);
      return;
    }
    this.registry.delete(this.ref);
    this.handlers = null;
    h.onExit(item.code, item.reason);
  }

  async detach(): Promise<void> {
    // 假终端的输出都是同步推的，到这里暂停前的都已交给 onData
    if (this.handlers) this.handlers = null;
  }

  /** 接上 detach 过的会话（backend.adopt）：排着的推送按顺序补上 */
  reattach(handlers: ShellHandlers): SshSession {
    if (this.handlers || !this.registry.has(this.ref)) throw new Error('会话不在移动中');
    this.handlers = handlers;
    const queued = this.pending;
    this.pending = [];
    for (const item of queued) this.push(item);
    return this;
  }

  /**
   * 从别的假会话复制一项过来：两台服务器各自的假文件系统之间拷，已存在的文件覆盖、文件夹合并。
   * 文件夹和桌面端一样先统计（进度的 total 为 0），传输列表里能看到「正在统计文件夹…」
   */
  async copyFrom(
    source: string,
    from: string,
    to: string,
    isDir: boolean,
    onProgress?: (p: TransferProgress) => void,
    signal?: AbortSignal,
  ): Promise<void> {
    this.alive();
    const src = this.registry.get(source);
    if (!src || src.closed) throw new Error(SOURCE_GONE);
    const node = src.fs.resolve(from);
    if (!node) throw new Error(`没有这个文件：${basename(from)}`);
    if ((node.kind === 'dir') !== isDir) throw new Error(isDir ? `不是目录：${from}` : `是目录：${from}`);
    if (isDir) {
      onProgress?.({ done: 0, total: 0 });
      await this.roundTrip(300);
      checkAborted(signal, '复制');
    }
    await simulateTransfer(src.fs.treeSize(from), onProgress, this.slow || src.slow, signal, '复制');
    this.alive();
    graft(this.fs, to, node);
  }

  write(data: Uint8Array): void {
    this.shell.input(data);
  }

  // 假终端一次只吐几行，不需要流控
  ack(): void {}

  resize(): void {}

  close(): void {
    this.closed = true;
    this.handlers = null;
    this.pending = [];
    this.registry.delete(this.ref);
    this.shell.close();
  }

  watchMonitor(onSnapshot: (s: MonitorSnapshot) => void, intervalMs: number): () => void {
    let timer: ReturnType<typeof setInterval> | null = null;
    // 和真后端一样，改了要多取的数据就马上采一次，再从这时起重新计时
    const restart = () => {
      if (timer) clearInterval(timer);
      timer = setInterval(() => onSnapshot(this.monitor.snapshot()), intervalMs);
    };
    const first = setTimeout(() => onSnapshot(this.monitor.snapshot()), 300);
    restart();
    this.sampleNow = () => {
      onSnapshot(this.monitor.snapshot());
      restart();
    };
    return () => {
      clearTimeout(first);
      if (timer) clearInterval(timer);
      this.sampleNow = null;
    };
  }

  setMonitorDetail(detail: MonitorDetail): void {
    this.monitor.detail = detail;
    this.sampleNow?.();
  }

  async systemInfo(): Promise<SystemInfo> {
    await delay(150);
    return mockSystemInfo(!/bsd|unsupported/i.test(this.opts.host), this.opts.host);
  }

  /** 和真后端一样：会话断开或关掉以后，文件操作一律报错 */
  private alive(): void {
    if (this.closed) throw new Error('会话不存在或已关闭');
  }

  /** 主机含 slow 时模拟很慢的网络 */
  private get slow(): boolean {
    return /slow/i.test(this.opts.host);
  }

  /** 一次往返的等待；网络慢时多等 1.5 秒 */
  private roundTrip(ms: number): Promise<void> {
    return delay(this.slow ? ms + 1500 : ms);
  }

  async homeDir(): Promise<string> {
    this.alive();
    await this.roundTrip(80);
    return this.home;
  }

  async listDir(path: string) {
    this.alive();
    await this.roundTrip(60 + Math.random() * 120);
    return this.fs.list(path);
  }

  async mkdir(path: string): Promise<void> {
    this.alive();
    await delay(80);
    this.fs.mkdir(path, this.opts.user);
  }

  async remove(path: string): Promise<void> {
    this.alive();
    await delay(80);
    this.fs.remove(path);
  }

  async rename(from: string, to: string): Promise<void> {
    this.alive();
    await delay(80);
    this.fs.rename(from, to);
  }

  async stat(path: string): Promise<FileEntry> {
    this.alive();
    await this.roundTrip(40);
    return this.fs.stat(path);
  }

  async readFile(path: string, maxBytes: number, onProgress?: (p: TransferProgress) => void): Promise<Uint8Array> {
    this.alive();
    const node = this.fs.stat(path);
    if (node.size > maxBytes) throw new Error(`文件大小为 ${node.size} 字节，超过 ${maxBytes} 字节的上限`);
    await simulateTransfer(node.size, onProgress, this.slow);
    return this.fs.readBytes(path);
  }

  async upload(remotePath: string, data: Blob, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<void> {
    this.alive();
    // 取消了的和真后端一样不留下文件，原来的同名文件不动
    await simulateTransfer(data.size, onProgress, this.slow, signal, '上传');
    // 传到一半断开的也算失败
    this.alive();
    // 小文件按文本存下来，编辑器保存后再打开能看到改过的内容
    const content = data.size <= 1024 * 1024 ? await data.text() : null;
    this.fs.writeFile(remotePath, data.size, this.opts.user, content);
  }

  async chmod(path: string, mode: number, scope: PermScope): Promise<void> {
    this.alive();
    await delay(120);
    this.fs.chmod(path, mode, scope);
  }

  async removeFast(paths: string[]): Promise<void> {
    this.alive();
    await delay(150);
    for (const p of paths) this.fs.remove(p);
  }

  /** 和真后端一样：目标已存在时停下报错，一项失败后面的不再复制。等一会儿，好看到「正在复制…」 */
  async copy(items: CopyItem[]): Promise<void> {
    this.alive();
    await this.roundTrip(600);
    for (const { from, to } of items) {
      try {
        this.fs.copy(from, to);
      } catch (err) {
        throw new Error(`复制「${basename(from)}」失败：${err instanceof Error ? err.message : String(err)}`);
      }
    }
  }

  async downloadDir(remotePath: string, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<DownloadDirResult> {
    this.alive();
    onProgress?.({ done: 0, total: 0 });
    await this.roundTrip(300);
    checkAborted(signal, '下载');
    const renamed = mockRenames(this.fs, remotePath);
    await simulateTransfer(this.fs.treeSize(remotePath), onProgress, this.slow, signal);
    return { path: mockDownloadPath(basename(remotePath)), renamed };
  }

  async packDownload(dir: string, names: string[], onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<string[]> {
    this.alive();
    onProgress?.({ done: 0, total: 0 });
    await this.roundTrip(600);
    checkAborted(signal, '下载');
    // 压缩后大约是原来的三分之一
    const total = Math.max(1024, Math.round(names.reduce((n, name) => n + this.fs.treeSize(joinPath(dir, name)), 0) / 3));
    await simulateTransfer(total, onProgress, this.slow, signal);
    return names.map((n) => mockDownloadPath(n));
  }

  async download(remotePath: string, onProgress?: (p: TransferProgress) => void, signal?: AbortSignal): Promise<string> {
    this.alive();
    const node = this.fs.resolve(remotePath);
    if (!node) throw new Error(`没有这个文件：${remotePath}`);
    await simulateTransfer(node.kind === 'dir' ? 4096 : node.size, onProgress, this.slow, signal);
    return mockDownloadPath(basename(remotePath));
  }
}

/** 一键导入的样例：像 Mac 上装了 FinalShell、写过 ~/.ssh/config，SecureCRT 和 PuTTY 没装。密码密文取自导入测试的样例 */
function mockLocalConfigs(): LocalConfigFiles[] {
  const json = (path: string, rec: Record<string, unknown>) => ({ path, bytes: encodeUtf8(JSON.stringify(rec)) });
  const conn = (folder: string, id: string, name: string, host: string, port: number, user: string, password: string) =>
    json(`conn/${folder}/${id}_connect_config.json`, {
      id,
      name,
      host,
      port,
      user_name: user,
      password,
      parent_id: folder,
      conection_type: 100,
      authentication_type: 1,
    });
  const pw = 'OhHCBX4pkEsVowU9xIn1UBVPg3QVyR4W';
  const finalshell = [
    json('conn/p1/folder.json', { id: 'p1', name: '生产环境', parent_id: '' }),
    conn('p1', 'a1', 'web-01', '203.0.113.11', 22, 'root', pw),
    conn('p1', 'a2', 'web-02', '203.0.113.12', 22, 'root', pw),
    conn('p1', 'a3', 'db-master', '203.0.113.20', 2222, 'dba', 'YY4C8xQVZgeoticpurt8nK/FbdF/of7s'),
    json('conn/t1/folder.json', { id: 't1', name: '测试', parent_id: '' }),
    conn('t1', 'b1', 'test-box', '192.0.2.50', 22, 'ubuntu', ''),
  ];
  const sshConfig = 'Host bastion\n  HostName 198.51.100.9\n  User ops\n\nHost *.internal\n  User me\n\nHost build\n  HostName 192.0.2.30\n  Port 2200\n';
  return [
    { source: 'finalshell', location: '~/Library/FinalShell/conn', files: finalshell, error: null },
    { source: 'putty', location: '~/.putty/sessions', files: [], error: null },
    { source: 'securecrt', location: '~/Library/Application Support/VanDyke/SecureCRT/Config/Sessions', files: [], error: null },
    { source: 'openssh', location: '~/.ssh/config', files: [{ path: 'config', bytes: encodeUtf8(sshConfig) }], error: null },
  ];
}

/** 一键导入快捷命令的样例：FinalShell 的 config.json 只交出 quick_commands 那一块（和桌面端一样） */
function mockLocalCommands(): LocalConfigFiles[] {
  let order = 0;
  const cmd = (name: string, command: string, appendCr = true) => ({ id: `c${++order}`, name, command, append_cr: appendCr, order, delete_time: 0 });
  const group = (id: string, name: string, commands: ReturnType<typeof cmd>[]) => ({ id, name, order: ++order, delete_time: 0, commands });
  const quick_commands = [
    group('g1', '常用', [
      cmd('查看磁盘', 'df -h'),
      cmd('内存占用前 10', 'ps aux --sort=-%mem | head -11'),
      cmd('杀进程', 'kill -9 ', false),
      cmd('查端口', 'ss -lntp | grep ', false),
      cmd('系统负载', 'uptime'),
    ]),
    group('g2', 'Docker', [
      cmd('容器状态', 'docker ps'),
      cmd('进容器', 'docker exec -it ', false),
      cmd('看容器日志', 'docker logs --tail 100 -f ', false),
      cmd('清理镜像', 'docker image prune -f'),
    ]),
    group('g3', '部署', [cmd('发布', 'cd /srv/app\ngit pull\nsystemctl restart app'), cmd('服务状态', 'systemctl status app')]),
    group('g4', '日志', [cmd('访问日志', 'tail -n 50 /var/log/nginx/access.log'), cmd('某个服务的日志', 'journalctl -u ', false)]),
  ];
  return [
    { source: 'finalshell', location: '~/Library/FinalShell/config.json', files: [{ path: 'config.json', bytes: encodeUtf8(JSON.stringify({ quick_commands })) }], error: null },
    { source: 'securecrt', location: '~/Library/Application Support/VanDyke/SecureCRT/Config/ButtonBarV5.ini', files: [], error: null },
  ];
}

const SECRETS_KEY = 'evershell.mock-secrets';

/** 假保险箱：存在 localStorage，只为了让“记住密码”流程能走通 */
class MockSecrets implements MockVault {
  readonly available = true;
  private readonly map = new Map<string, string>(Object.entries(readJson<Record<string, string>>(SECRETS_KEY, {})));

  /** 假同步平台要列出全部条目 */
  ids(): string[] {
    return [...this.map.keys()];
  }

  async get(id: string): Promise<string | null> {
    return this.map.get(id) ?? null;
  }

  async set(id: string, secret: string): Promise<void> {
    this.map.set(id, secret);
    writeJson(SECRETS_KEY, Object.fromEntries(this.map));
  }

  async setIf(id: string, expected: string | null, secret: string): Promise<boolean> {
    if ((this.map.get(id) ?? null) !== expected) return false;
    await this.set(id, secret);
    return true;
  }

  async remove(id: string): Promise<void> {
    this.map.delete(id);
    writeJson(SECRETS_KEY, Object.fromEntries(this.map));
  }
}

/**
 * 假的 AI 接入：开关直接成功。浏览器控制台里用 `await __evershellMockAi('run_command', { server: 'web-01', command: 'uptime' })`
 * 模拟一次 AI 请求（先在「AI 接入」里打开总开关）；工具名和参数同 docs/specs/ai-channel.md
 */
function createMockAiChannel(): AiChannelPlatform {
  let handler: ((request: AiRequest, signal: AbortSignal) => Promise<AiReply>) | null = null;
  if (typeof window !== 'undefined') {
    // 文件工具放行时前端回 grant，桌面端由平台接着用 SFTP 读写；预览里只把它换成一句文字（不是产品文案）
    (window as unknown as { __evershellMockAi?: unknown }).__evershellMockAi = async (tool: string, args?: unknown, client = 'Claude Code（模拟）') => {
      if (!handler) return { ok: false, error: 'EverShell 未运行，或未开启 AI 接入' };
      const reply = await handler({ client, tool, args: args ?? {} }, new AbortController().signal);
      return reply.ok && 'grant' in reply ? { ok: true, text: `（预览）已放行 ${tool}，会话 ${reply.grant.session}` } : reply;
    };
  }
  return {
    async setEnabled() {
      await delay(150);
    },
    onRequest(h) {
      handler = h;
      return () => {
        if (handler === h) handler = null;
      };
    },
    helperPath: async () => '/Applications/EverShell.app/Contents/MacOS/EverShell',
    focusMain() {},
  };
}

/**
 * 假的全屏：只记状态、通知界面，界面据此按全屏的样子排版。不调浏览器的全屏：
 * 浏览器要求用户亲手操作才能进全屏，自动截图时进不去
 */
function createMockFullscreen(): Pick<SshBackend, 'setFullscreen' | 'isFullscreen' | 'onFullscreenChange'> {
  let on = false;
  const listeners = new Set<(on: boolean) => void>();
  return {
    async setFullscreen(next: boolean) {
      if (next === on) return;
      on = next;
      for (const cb of listeners) cb(on);
    },
    isFullscreen: async () => on,
    onFullscreenChange(cb) {
      listeners.add(cb);
      return () => void listeners.delete(cb);
    },
  };
}

export function createMockBackend(): SshBackend {
  // 每台服务器一个假文件系统（按主机名，不分大小写）
  const filesystems = new Map<string, MockFs>();
  const fsOf = (host: string) => {
    const key = host.toLowerCase();
    let fs = filesystems.get(key);
    if (!fs) filesystems.set(key, (fs = new MockFs()));
    return fs;
  };
  const sessions = new Map<string, MockSession>();
  const secrets = new MockSecrets();
  // 连接清单里预置三台远程桌面（mock-rdp.ts 的 MOCK_RDP_SERVERS）和一台只支持旧加密算法的「老交换机」（mock-legacy.ts）
  seedMockRdpServers(secrets);
  seedMockLegacyServer(secrets);
  // 高性能模式的演示连接（mock-stream.ts 的 MOCK_STREAM_SERVERS），按主机名触发各种情况
  seedMockStreamServers(secrets);
  const rdp = createMockRdp();
  return {
    secrets,
    rdp,
    stream: createMockStream({ takenOver: (ref) => rdp.takenOver(ref) }),
    ...createMockFullscreen(),
    aiChannel: createMockAiChannel(),
    sync: createMockSyncPlatform(secrets, { fetch: createPreviewSyncFetch(), deriveDelayMs: 300 }),
    backup: createMockBackupPlatform(secrets),
    async saveFile(name: string, data: Uint8Array): Promise<string> {
      return browserDownload(name, data);
    },
    // 预览里没有真的「下载」文件夹，单击「在访达中显示」什么也不做；路径不在下载目录里时照桌面端报错
    async revealInFolder(localPath: string): Promise<void> {
      await delay(80);
      if (!localPath.startsWith('~/Downloads/')) throw new Error('只能显示「下载」文件夹中的文件');
    },
    async findLocalConfigs(): Promise<LocalConfigFiles[]> {
      await delay(120);
      return mockLocalConfigs();
    },
    async findLocalCommands(): Promise<LocalConfigFiles[]> {
      await delay(120);
      return mockLocalCommands();
    },
    inspectPrivateKey: mockInspectKey,
    async connect(opts: ConnectOptions, handlers: ShellHandlers): Promise<SshSession> {
      await delay(400 + Math.random() * 500);
      // 报错文字和桌面端内核一致（crates/ssh-core/src/lib.rs）
      if (/fail/i.test(opts.host)) throw new Error('无法建立网络连接：连接超时，服务器在 10 秒内无响应，请检查地址、端口和网络');
      // 和内核一样，协商算法在校验主机密钥之前
      const legacy = mockNegotiate(opts);
      const hostKey = checkHostKey(opts);
      if (opts.auth.type === 'password' && opts.auth.password === '' && !/nopass/i.test(opts.host)) {
        throw new Error('认证失败：服务器要求输入密码');
      }
      if (opts.auth.type === 'password' && opts.auth.password === 'wrong') {
        throw new Error('认证失败：用户名或密码不正确');
      }
      // 私钥之后还要密码（AuthenticationMethods publickey,password）
      if (opts.auth.type === 'key' && /keypass/i.test(opts.host)) {
        if (!opts.auth.password) throw new Error('私钥已通过验证，服务器还要求输入密码');
        if (opts.auth.password === 'wrong') throw new Error('认证失败：用户名或密码不正确');
      }
      if (/otp/i.test(opts.host)) await mockVerify(opts, /otp2/i.test(opts.host));
      if (!opts.user) throw new Error('用户名不能为空');
      return new MockSession(fsOf(opts.host), opts, handlers, hostKey, sessions, legacy);
    },
    async adopt(ref: string, _facts: { hostKeyFingerprint: string | null }, handlers: ShellHandlers): Promise<SshSession> {
      await delay(30);
      const session = sessions.get(ref);
      if (!session) throw new Error('会话不在移动中');
      return session.reattach(handlers);
    },
  };
}

/** 二次验证（键盘交互认证）：验证码 123456；two 时一次问两项（回显的账号，随便填；验证码）。报错文字同内核 */
async function mockVerify(opts: ConnectOptions, two: boolean): Promise<void> {
  const ask = opts.onKeyboardInteractive;
  if (!ask) throw new Error('服务器要求键盘交互认证（常用于二次验证），当前连接无法输入验证信息');
  const code = { prompt: 'Verification code: ', echo: false };
  const request = two
    ? { name: '', instructions: 'Enter your account and the code from your authenticator app.', prompts: [{ prompt: 'Account: ', echo: true }, code] }
    : { name: 'Two-factor authentication', instructions: 'Open the authenticator app on your phone.', prompts: [code] };
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<'timeout'>((r) => {
    timer = setTimeout(() => r('timeout'), 120_000);
  });
  const answers = await Promise.race([ask(request), timeout]).finally(() => clearTimeout(timer));
  if (answers === 'timeout') throw new Error('2 分钟内未输入验证信息，已取消连接');
  if (answers === null) throw new Error('已取消验证');
  await delay(300);
  if (answers[answers.length - 1] !== '123456') throw new Error('认证失败：验证信息不正确');
}
