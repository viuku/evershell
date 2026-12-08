import { joinPath, normalizePath } from '../core/paths';
import type { MockFs } from './mock-fs';

// 一个只认几条命令的假 shell：回显、提示符、cd 时发 OSC 7，够在界面上走通流程。
// AI 标签页的标记（core/ai-shell.ts）：认得探测行和安装行，flavor 决定怎么答——
// bash：探测回 /bin/bash，装上钩子后每次提示符前发 P、执行前发 C；fish：探测回 fish，命令后面跟着的逐条标记照办；
// nohook：探测行当普通命令（找不到 printf），走按安静判断

/** 主机名里含 fish 的走逐条标记，含 nohook 的不回应探测 */
export type FakeShellFlavor = 'bash' | 'fish' | 'nohook';

export function fakeShellFlavor(host: string): FakeShellFlavor {
  if (/nohook/i.test(host)) return 'nohook';
  if (/fish/i.test(host)) return 'fish';
  return 'bash';
}

const PROBE = /^\s*printf '\\033\]7797;([0-9a-f]{16});S;%s\\007' "\$SHELL"\s*$/;
const INSTALL = /__es_p\(\).*7797;([0-9a-f]{16});P;/;
const MARKER_TAIL = /(?:^|;\s*|\s+)printf '\\033\]7797;([0-9a-f]{16});D;%s\\007' (?:"\$\?"|\$status)\s*$/;

const ESC = '\x1b';
const C = {
  reset: `${ESC}[0m`,
  dim: `${ESC}[90m`,
  red: `${ESC}[31m`,
  green: `${ESC}[32m`,
  yellow: `${ESC}[33m`,
  blue: `${ESC}[34m`,
  cyan: `${ESC}[36m`,
  bold: `${ESC}[1m`,
};

const encoder = new TextEncoder();
const decoder = new TextDecoder();

function delay(ms: number): Promise<void> {
  return new Promise((r) => setTimeout(r, ms));
}

export class FakeShell {
  private cwd: string;
  private buf = '';
  private esc = '';
  private busy = false;
  /** 命令跑着时打进来的字 */
  private ahead = '';
  private closed = false;
  /** 装上钩子后的口令 */
  private hook: string | null = null;
  /** 上一条命令的退出码 */
  private code = 0;
  /** 正在跑的 sleep：Ctrl-C 提前结束 */
  private interrupt: (() => void) | null = null;

  constructor(
    private readonly fs: MockFs,
    private readonly user: string,
    private readonly hostname: string,
    private readonly home: string,
    private readonly out: (data: Uint8Array) => void,
    private readonly exit: (code: number) => void,
    private readonly flavor: FakeShellFlavor = 'bash',
  ) {
    this.cwd = home;
  }

  start(): void {
    const d = new Date(Date.now() - 3 * 3600_000).toString().slice(0, 24);
    this.write(`${C.dim}Last login: ${d} from 203.0.113.24${C.reset}\r\n`);
    this.write(`${C.dim}（Mock 后端：输入 help 查看可用命令）${C.reset}\r\n`);
    this.prompt();
  }

  input(data: Uint8Array): void {
    if (this.closed) return;
    const text = decoder.decode(data);
    for (const ch of text) this.key(ch);
  }

  close(): void {
    this.closed = true;
  }

  private write(s: string): void {
    if (!this.closed) this.out(encoder.encode(s));
  }

  private cwdDisplay(): string {
    if (this.cwd === this.home) return '~';
    if (this.cwd.startsWith(`${this.home}/`)) return `~${this.cwd.slice(this.home.length)}`;
    return this.cwd;
  }

  private prompt(): void {
    const sym = this.user === 'root' ? '#' : '$';
    if (this.hook) this.write(`${ESC}]7797;${this.hook};P;${this.code}\x07`);
    // OSC 7 告诉界面当前目录，OSC 0 设置标题
    this.write(`${ESC}]7;file://${this.hostname}${this.cwd}\x07`);
    this.write(`${ESC}]0;${this.user}@${this.hostname}: ${this.cwdDisplay()}\x07`);
    this.write(`${C.green}${this.user}@${this.hostname}${C.reset}:${C.blue}${this.cwdDisplay()}${C.reset}${sym} `);
  }

  private key(ch: string): void {
    // 吞掉方向键之类的转义序列
    if (this.esc) {
      this.esc += ch;
      if (/[A-Za-z~]/.test(ch)) this.esc = '';
      return;
    }
    if (ch === ESC) {
      this.esc = ch;
      return;
    }
    // 命令还在跑时打进来的字先攒着，跑完再处理，和真终端一样（多行命令一次发过来也是这样）
    if (this.busy) {
      if (ch === '\x03') {
        this.write('^C\r\n');
        this.ahead = '';
        this.interrupt?.();
      } else this.ahead += ch;
      return;
    }
    switch (ch) {
      case '\r':
      case '\n':
        this.write('\r\n');
        void this.run(this.buf);
        this.buf = '';
        return;
      case '\x7f':
      case '\b':
        if (this.buf) {
          this.buf = this.buf.slice(0, -1);
          this.write('\b \b');
        }
        return;
      case '\x03':
        this.write('^C\r\n');
        this.buf = '';
        this.prompt();
        return;
      case '\x0c':
        this.write(`${ESC}[2J${ESC}[H`);
        this.prompt();
        this.write(this.buf);
        return;
      case '\x04':
        if (!this.buf) {
          this.write('logout\r\n');
          this.closed = true;
          this.exit(0);
        }
        return;
      case '\t':
        return;
      default:
        if (ch >= ' ') {
          this.buf += ch;
          this.write(ch);
        }
    }
  }

  private async run(line: string): Promise<void> {
    let trimmed = line.trim();
    // AI 标签页的探测行、安装行、逐条标记
    const probe = PROBE.exec(trimmed);
    if (probe && this.flavor !== 'nohook') {
      this.busy = true;
      this.write(`${ESC}]7797;${probe[1]};S;${this.flavor === 'fish' ? '/usr/bin/fish' : '/bin/bash'}\x07`);
      this.ready();
      return;
    }
    const install = INSTALL.exec(trimmed);
    if (install && this.flavor === 'bash') {
      this.hook = install[1] ?? null;
      this.code = 0;
      this.ready();
      return;
    }
    const tail = this.flavor === 'fish' ? MARKER_TAIL.exec(trimmed) : null;
    if (tail) trimmed = trimmed.slice(0, tail.index).trim();
    if (!trimmed) {
      this.busy = true;
      if (tail) this.write(`${ESC}]7797;${tail[1]};D;${this.code}\x07`);
      this.ready();
      return;
    }
    this.busy = true;
    if (this.hook) this.write(`${ESC}]7797;${this.hook};C\x07`);
    await delay(40 + Math.random() * 80);
    const [cmd = '', ...args] = tokenize(trimmed);
    this.code = 0;
    try {
      if (cmd === 'sleep') await this.sleep(Number(args[0]) || 1);
      const output = cmd === 'sleep' ? '' : this.exec(cmd, args, trimmed);
      if (output === null) return; // exit
      if (output) this.write(output.replace(/\n/g, '\r\n'));
    } catch (err) {
      this.code = 1;
      this.write(`${err instanceof Error ? err.message : String(err)}\r\n`);
    }
    if (tail) this.write(`${ESC}]7797;${tail[1]};D;${this.code}\x07`);
    if (this.closed) {
      this.busy = false;
      return;
    }
    this.ready();
  }

  /**
   * 出提示符，再处理攒着的输入。输出是同步送到界面的，界面收到标记可能马上回一行输入（AI 标签页装钩子时就是）；
   * 提示符写完之前到的输入都先攒着，不然会比提示符先处理，顺序和真 shell 不一样
   */
  private ready(): void {
    this.busy = true;
    this.prompt();
    this.busy = false;
    const queued = this.ahead;
    this.ahead = '';
    for (const c of queued) this.key(c);
  }

  /** sleep：Ctrl-C 提前结束，退出码 130 */
  private sleep(secs: number): Promise<void> {
    return new Promise((r) => {
      const timer = setTimeout(done, Math.min(secs, 600) * 1000);
      const self = this;
      function done() {
        clearTimeout(timer);
        self.interrupt = null;
        r();
      }
      this.interrupt = () => {
        this.code = 130;
        done();
      };
    });
  }

  private resolve(p: string): string {
    if (!p || p === '~') return this.home;
    if (p.startsWith('~/')) return normalizePath(`${this.home}/${p.slice(2)}`);
    return p.startsWith('/') ? normalizePath(p) : joinPath(this.cwd, p);
  }

  private exec(cmd: string, args: string[], raw: string): string | null {
    switch (cmd) {
      case 'help':
        return `可用命令：ls、cd、pwd、cat、echo、mkdir、touch、rm、df、free、uptime、uname、whoami、hostname、date、seq、sleep、true、false、clear、exit\n`;
      case 'true':
        return '';
      case 'false':
        this.code = 1;
        return '';
      case 'seq': {
        const [a, b] = args.length > 1 ? [Number(args[0]), Number(args[1])] : [1, Number(args[0])];
        if (!Number.isFinite(a) || !Number.isFinite(b)) return '';
        const out: string[] = [];
        for (let i = a; i <= Math.min(b, a + 20000); i++) out.push(String(i));
        return out.length ? `${out.join('\n')}\n` : '';
      }
      case 'pwd':
        return `${this.cwd}\n`;
      case 'cd': {
        const target = this.resolve(args[0] ?? '');
        this.fs.dirOf(target);
        this.cwd = target;
        return '';
      }
      case 'ls':
        return this.ls(args);
      case 'cat':
        return args.map((a) => this.fs.readFile(this.resolve(a))).join('');
      case 'echo':
        return `${args.join(' ')}\n`;
      case 'mkdir':
        for (const a of args) if (!a.startsWith('-')) this.fs.mkdir(this.resolve(a), this.user);
        return '';
      case 'touch':
        for (const a of args) this.fs.touch(this.resolve(a), this.user);
        return '';
      case 'rm':
        for (const a of args) if (!a.startsWith('-')) this.fs.remove(this.resolve(a));
        return '';
      case 'whoami':
        return `${this.user}\n`;
      case 'hostname':
        return `${this.hostname}\n`;
      case 'date':
        return `${new Date().toString()}\n`;
      case 'uname':
        return args.includes('-a')
          ? `Linux ${this.hostname} 6.8.0-45-generic #45-Ubuntu SMP x86_64 GNU/Linux\n`
          : 'Linux\n';
      case 'uptime':
        return ` ${new Date().toTimeString().slice(0, 8)} up 41 days,  6:12,  1 user,  load average: 0.42, 0.51, 0.47\n`;
      case 'df':
        return (
          `${C.dim}Filesystem      Size  Used Avail Use% Mounted on${C.reset}\n` +
          `/dev/nvme0n1p2   80G   38G   42G  48% /\n` +
          `/dev/nvme1n1    500G  412G   88G  ${C.yellow}82%${C.reset} /data\n` +
          `/dev/nvme0n1p1  1.0G  220M  780M  22% /boot\n`
        );
      case 'free':
        return (
          `${C.dim}               total        used        free      shared  buff/cache   available${C.reset}\n` +
          `Mem:           8.0Gi       5.2Gi       0.9Gi       0.3Gi       1.9Gi       2.4Gi\n` +
          `Swap:          2.0Gi       0.1Gi       1.9Gi\n`
        );
      case 'docker':
        if (args[0] === 'ps') {
          return (
            `${C.dim}CONTAINER ID   IMAGE             STATUS        NAMES${C.reset}\n` +
            `a3f9c2d1e8b0   nginx:1.27        Up 6 days     web-nginx\n` +
            `7be21c09f4aa   app/api:2.14.0    Up 6 days     api\n` +
            `c41d8e7a2f13   redis:7.4         Up 12 days    cache\n`
          );
        }
        return `docker: '${args[0] ?? ''}' is not a docker command（Mock）\n`;
      case 'clear':
        // 照 Linux 上较新的 clear：清屏后再清回滚区（EverShell 拦下后者，之前的内容留在回滚区）
        return `${ESC}[H${ESC}[2J${ESC}[3J`;
      case 'exit':
      case 'logout':
        this.write('logout\r\n');
        this.closed = true;
        this.exit(0);
        return null;
      default:
        if (raw.includes('|') || raw.includes('&&')) return `${C.dim}（Mock shell 不支持管道和组合命令）${C.reset}\n`;
        this.code = 127;
        return `bash: ${cmd}: command not found\n`;
    }
  }

  private ls(args: string[]): string {
    const long = args.some((a) => a.startsWith('-') && a.includes('l'));
    const all = args.some((a) => a.startsWith('-') && a.includes('a'));
    const target = this.resolve(args.find((a) => !a.startsWith('-')) ?? '');
    const entries = this.fs
      .list(target)
      .filter((e) => all || !e.name.startsWith('.'))
      .sort((a, b) => a.name.localeCompare(b.name));
    const paint = (e: (typeof entries)[number]) => {
      if (e.kind === 'dir') return `${C.bold}${C.blue}${e.name}${C.reset}`;
      if (e.kind === 'link') return `${C.cyan}${e.name}${C.reset}`;
      if (e.perm.includes('x')) return `${C.green}${e.name}${C.reset}`;
      return e.name;
    };
    if (!long) return entries.length ? `${entries.map(paint).join('  ')}\n` : '';
    const lines = entries.map((e) => {
      const d = new Date(e.mtime * 1000);
      const when = `${d.toLocaleString('en-US', { month: 'short' })} ${String(d.getDate()).padStart(2)} ${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
      return `${e.perm} 1 ${e.owner.padEnd(8)} ${e.owner.padEnd(8)} ${String(e.size).padStart(10)} ${when} ${paint(e)}`;
    });
    return `total ${entries.length}\n${lines.join('\n')}\n`;
  }
}

function tokenize(line: string): string[] {
  const out: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  let m: RegExpExecArray | null;
  while ((m = re.exec(line))) out.push(m[1] ?? m[2] ?? m[3] ?? '');
  return out;
}
