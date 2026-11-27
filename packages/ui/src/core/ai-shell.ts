import type { IBuffer, IDisposable, IMarker, Terminal } from '@xterm/xterm';

// AI 标签页里的 shell 状态机（docs/specs/ai-channel.md「怎么知道一条命令跑完了」）。
//
// AI 和所有者共用一个真实的终端标签，所以命令什么时候跑完、终端忙不忙，要靠 shell 自己报告：
// 连上后往 shell 里装一次提示符钩子，每次显示提示符前发一个 xterm 不显示的标记
// `ESC ] 7797 ; <口令> ; <事件> [; <参数>] BEL`。装钩子那两行的回显不显示（“不显示”窗口）。
// 三档：钩子（bash、zsh）> 逐条标记（命令后面跟一句 printf）> 按安静判断（标记一直不来）。
//
// 输出文字从 xterm 的缓冲区取，不自己解析转义序列：行编辑器、进度条这类重画只有终端模拟器算得对。
// 一个会话一个，跟着终端走；每次连上（attach）重新装钩子，断开（detach）时等着的请求马上得到答复。

export const AI_OSC = 7797;

/** hook：提示符钩子；marker：每条命令后面跟一句 printf；quiet：输出安静下来就算结束（退出码未知） */
export type AiShellMode = 'hook' | 'marker' | 'quiet';
/** off：没连着；settling：等登录后的输出安静；probing / installing：“不显示”窗口里；ready：可以用了 */
export type AiShellPhase = 'off' | 'settling' | 'probing' | 'installing' | 'ready';
/** 逐条标记里取退出码的变量：sh 一族是 $?，fish、csh、tcsh 是 $status */
export type StatusVar = '?' | 'status';

export const AI_TIMING = {
  /** 登录后的输出安静这么久才发探测行 */
  settleQuiet: 400,
  /** 最多等这么久就发 */
  settleMax: 5000,
  /** 探测、安装各等这么久的标记 */
  markerWait: 3000,
  /** 按安静判断时，输出安静这么久算命令结束 */
  quietDone: 1500,
};

export interface AiClock {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(handle: unknown): void;
}

export const realClock: AiClock = {
  setTimeout: (fn, ms) => setTimeout(fn, ms),
  clearTimeout: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

/** 交给 AI 的错误：message 原样作为答复 */
export class AiError extends Error {}

export type BusyReason = '上一条命令仍在运行' | '终端中有命令正在执行' | '终端中有尚未发送的输入';

export type RunOutcome =
  | { kind: 'busy'; reason: BusyReason; recent: string[] }
  | { kind: 'done'; exitCode: number | null; output: string[]; scrolledOut: boolean }
  | { kind: 'running'; output: string[]; scrolledOut: boolean };

// ---------- 发给 shell 的字 ----------

/** 每个 AI 会话随机的 16 个十六进制字符。标记里口令不对的一律不认 */
export function newAiToken(): string {
  const bytes = new Uint8Array(8);
  crypto.getRandomValues(bytes);
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 探测行：问 shell 的 $SHELL。前面带空格，设了 ignorespace 的 shell 不记进历史 */
export function probeLine(token: string): string {
  return ` printf '\\033]7797;${token};S;%s\\007' "$SHELL"\r`;
}

/**
 * 安装行（bash、zsh 装钩子，其他 sh 一族回 N）。要点：
 * - __es_p 排在最前，拿到的 $? 才是上一条命令的；最后 return $r，后面的钩子和提示符里的 $? 不受影响。
 * - bash 的 PROMPT_COMMAND 原有内容（以分号结尾也行）接在后面；5.1 起它可以是数组，给数组赋标量只改第 0 项，其余项照跑。
 * - bash ≥ 4.4 有 PS0（命令开始执行前显示），追加 C 标记，不覆盖原有内容。版本用 case 判断，dash 这类 shell 也解析得了。
 * - zsh 的数组写法放进 eval：dash、ash 解析整行时遇到 `a=(…)` 会报语法错误，连 N 都回不来。
 */
export function installLine(token: string): string {
  const p = `printf '\\033]7797;${token};P;%s\\007' "$r"`;
  return (
    ' if [ -n "$BASH_VERSION" ]; then' +
    ` __es_p() { local r=$?; ${p}; return $r; };` +
    ' PROMPT_COMMAND="__es_p${PROMPT_COMMAND:+;$PROMPT_COMMAND}";' +
    ` case $BASH_VERSION in [123].*|4.[0123].*) ;; *) PS0="\${PS0-}"'\\e]7797;${token};C\\a';; esac;` +
    ' elif [ -n "$ZSH_VERSION" ]; then' +
    ` __es_p() { local r=$?; ${p}; return $r; };` +
    ` __es_c() { printf '\\033]7797;${token};C\\007'; };` +
    " eval 'precmd_functions=(__es_p $precmd_functions); preexec_functions+=(__es_c)';" +
    ` else printf '\\033]7797;${token};N\\007'; fi\r`
  );
}

export function markerTail(token: string, statusVar: StatusVar): string {
  return `printf '\\033]7797;${token};D;%s\\007' ${statusVar === 'status' ? '$status' : '"$?"'}`;
}

function trimCommand(command: string): string {
  return command.replace(/\r\n?/g, '\n').replace(/\n+$/, '');
}

/** 钩子模式、按安静判断：命令原样敲进去，换行换成回车（多行命令、heredoc 逐行敲，shell 自己显示续行提示符） */
export function hookInput(command: string): string {
  return `${trimCommand(command).replace(/\n/g, '\r')}\r`;
}

/** 逐条标记的结束标记要不要另起一行：多行命令、带 # 的（尾巴可能被当成注释）另起一行 */
function tailOnOwnLine(command: string): boolean {
  return command.includes('\n') || command.includes('#');
}

/**
 * 逐条标记模式：单行命令后面接 `; printf …`；结尾的分号去掉（`a;; b` 是语法错误），
 * 以单个 & 结尾的用空格接（`a &; b` 也是语法错误）。多行命令敲完后另起一行敲那句 printf
 */
export function markerInput(command: string, token: string, statusVar: StatusVar): string {
  const cmd = trimCommand(command);
  const tail = markerTail(token, statusVar);
  if (tailOnOwnLine(cmd)) return `${cmd.replace(/\n/g, '\r')}\r${tail}\r`;
  const body = cmd.replace(/[\s;]+$/, '');
  const sep = /(^|[^&])&$/.test(body) ? ' ' : '; ';
  return `${body}${sep}${tail}\r`;
}

/** 按 $SHELL 的文件名决定装不装钩子：fish、csh、tcsh 不装，退出码用 $status；其他先试着装 */
export function shellProfile(shellPath: string): { install: boolean; statusVar: StatusVar } {
  const name = (shellPath.trim().split('/').pop() ?? '').replace(/^-/, '').toLowerCase();
  if (name === 'fish' || name === 'csh' || name === 'tcsh') return { install: false, statusVar: 'status' };
  return { install: true, statusVar: '?' };
}

// ---------- 标记 ----------

export type AiEvent = 'S' | 'P' | 'C' | 'N' | 'D';

export interface AiMarker {
  event: AiEvent;
  param: string;
}

const EVENTS: readonly string[] = ['S', 'P', 'C', 'N', 'D'];

/** OSC 7797 的内容（`<口令>;<事件>[;<参数>]`）；口令不对、事件不认识的返回 null */
export function parseMarker(data: string, token: string): AiMarker | null {
  const first = data.indexOf(';');
  if (first < 0 || data.slice(0, first) !== token) return null;
  const rest = data.slice(first + 1);
  const second = rest.indexOf(';');
  const event = second < 0 ? rest : rest.slice(0, second);
  if (!EVENTS.includes(event)) return null;
  return { event: event as AiEvent, param: second < 0 ? '' : rest.slice(second + 1) };
}

/** 退出码；不是数字（参数没展开之类）返回 null */
export function exitCodeOf(param: string): number | null {
  return /^\d{1,3}$/.test(param.trim()) ? Number(param.trim()) : null;
}

/**
 * 在原始字节里找标记（“不显示”窗口里用，这些字节不经过 xterm）。end 是标记最后一个字节之后的位置。
 * 没收完整的标记不算，下次带上新数据重新找
 */
export function scanMarkers(bytes: Uint8Array, token: string): (AiMarker & { end: number })[] {
  const out: (AiMarker & { end: number })[] = [];
  const prefix = `\x1b]${AI_OSC};`;
  let text = '';
  for (const b of bytes) text += String.fromCharCode(b);
  let from = 0;
  for (;;) {
    const at = text.indexOf(prefix, from);
    if (at < 0) break;
    const bodyStart = at + prefix.length;
    let end = -1;
    let stop = -1;
    /** 后面还没收到：等下一块数据 */
    let partial = true;
    for (let i = bodyStart; i < text.length; i++) {
      const c = text.charCodeAt(i);
      if (c === 0x07) {
        stop = i;
        end = i + 1;
        break;
      }
      if (c === 0x1b) {
        if (i + 1 >= text.length) break;
        if (text[i + 1] === '\\') {
          stop = i;
          end = i + 2;
        } else partial = false;
        break;
      }
    }
    if (end < 0) {
      if (partial) break;
      // 中间夹了别的转义序列，不是完整的标记，从下一个字节接着找
      from = bodyStart;
      continue;
    }
    const m = parseMarker(text.slice(bodyStart, stop), token);
    if (m) out.push({ ...m, end });
    from = end;
  }
  return out;
}

// ---------- 从缓冲区取文字 ----------

/** 终端里占几列：东亚宽字符、表情算 2，组合字符算 0 */
export function displayWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    const c = ch.codePointAt(0) ?? 0;
    if (c < 0x20 || (c >= 0x7f && c < 0xa0)) continue;
    if ((c >= 0x300 && c <= 0x36f) || (c >= 0x200b && c <= 0x200f) || (c >= 0xfe00 && c <= 0xfe0f)) continue;
    const wide =
      (c >= 0x1100 && c <= 0x115f) ||
      (c >= 0x2e80 && c <= 0xa4cf && c !== 0x303f) ||
      (c >= 0xac00 && c <= 0xd7a3) ||
      (c >= 0xf900 && c <= 0xfaff) ||
      (c >= 0xfe30 && c <= 0xfe4f) ||
      (c >= 0xff00 && c <= 0xff60) ||
      (c >= 0xffe0 && c <= 0xffe6) ||
      (c >= 0x1f300 && c <= 0x1faff) ||
      (c >= 0x20000 && c <= 0x3fffd);
    w += wide ? 2 : 1;
  }
  return w;
}

/** 从 startCol 开始敲 text，回显占几行 */
export function echoRows(startCol: number, text: string, cols: number): number {
  return Math.max(1, Math.ceil((startCol + displayWidth(text)) / Math.max(1, cols)));
}

export interface BufferPos {
  /** 缓冲区里的绝对行号（含滚出屏幕的部分） */
  row: number;
  col: number;
}

/**
 * 从 from 到 to（to 那一列不含）的文字，一行一项。自动换行接出来的行（isWrapped）接回上一行；
 * 去掉每行行尾的空格和末尾的空行
 */
export function extractLines(buf: IBuffer, from: BufferPos, to: BufferPos): string[] {
  const out: string[] = [];
  if (from.row < 0 || from.row > to.row) return out;
  for (let r = from.row; r <= to.row; r++) {
    const line = buf.getLine(r);
    if (!line) break;
    const startCol = r === from.row ? from.col : 0;
    const endCol = r === to.row ? to.col : undefined;
    if (r === to.row && r > from.row && endCol === 0) break;
    const continues = r < to.row && !!buf.getLine(r + 1)?.isWrapped;
    const text = line.translateToString(!continues, startCol, endCol);
    if (line.isWrapped && r > from.row && out.length > 0) out[out.length - 1] += text;
    else out.push(text);
  }
  for (let i = 0; i < out.length; i++) out[i] = out[i]!.replace(/\s+$/, '');
  while (out.length > 0 && out[out.length - 1] === '') out.pop();
  return out;
}

/** 缓冲区最后 n 行（去掉末尾的空行） */
export function tailLines(buf: IBuffer, n: number): string[] {
  if (n <= 0) return [];
  const last = buf.length - 1;
  const lines = extractLines(buf, { row: 0, col: 0 }, { row: last, col: buf.getLine(last)?.length ?? 0 });
  return lines.slice(-n);
}

// ---------- 状态机 ----------

interface Deferred<T> {
  promise: Promise<T>;
  resolve(v: T): void;
  reject(e: unknown): void;
}

function deferred<T>(): Deferred<T> {
  let resolve!: (v: T) => void;
  let reject!: (e: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  // 没人等的时候被 reject 不报“未处理”
  promise.catch(() => {});
  return { promise, resolve, reject };
}

interface Anchor {
  marker: IMarker | undefined;
  /** 没有 marker（备用屏幕）时用这个 */
  row: number;
  col: number;
}

interface Running {
  start: Anchor;
  /** 命令开始执行时（C 标记）的位置；没有 C 为 null */
  exec: Anchor | null;
  /** 单行命令：输出从起点行往下数这么多行开始（跳过回显）；多行命令为 0，回显一并带上 */
  echo: number;
  /** 起点那一行光标前面的文字（提示符），按安静判断时用来认出最后那个新提示符 */
  prompt: string;
  done: Deferred<{ exitCode: number | null; output: string[]; scrolledOut: boolean }>;
  quietTimer: unknown;
}

/** 状态变化时通知（界面不用；控制器的测试和以后的状态显示用） */
export type AiShellListener = () => void;

export class AiShell {
  readonly token: string;
  private readonly clock: AiClock;
  private send: ((text: string) => void) | null = null;
  private osc: IDisposable | null;
  private disposed: string | null = null;

  private phaseValue: AiShellPhase = 'off';
  private modeValue: AiShellMode | null = null;
  private statusVar: StatusVar = '?';
  private shellPath: string | null = null;
  private readyWait = deferred<void>();
  /** 断开的原因，等着的请求拿它当答复 */
  private offReason = 'AI 标签页未连接';

  /** 这次连接收到过输出 */
  private sawOutput = false;
  private settleTimer: unknown = null;
  private settleMaxTimer: unknown = null;
  private windowTimer: unknown = null;
  /** “不显示”窗口里攒着的字节 */
  private held: Uint8Array[] = [];
  private handledMarks = 0;
  /** 窗口没结束时所有者敲的字，结束后再发 */
  private queuedInput = '';

  /** 钩子模式：上一个事件是 P（提示符已显示），之后没有命令开始执行 */
  private atPrompt = false;
  /** 提示符后面敲了字还没回车 */
  private draft = false;
  private running: Running | null = null;

  constructor(
    private readonly term: Terminal,
    opts: { token?: string; clock?: AiClock } = {},
  ) {
    this.token = opts.token ?? newAiToken();
    this.clock = opts.clock ?? realClock;
    this.osc = term.parser.registerOscHandler(AI_OSC, (data) => {
      const m = parseMarker(data, this.token);
      if (m) this.onMarker(m);
      return true;
    });
  }

  get phase(): AiShellPhase {
    return this.phaseValue;
  }

  get mode(): AiShellMode | null {
    return this.modeValue;
  }

  /** 探测到的 $SHELL；没探测到为 null */
  get shell(): string | null {
    return this.shellPath;
  }

  /** “不显示”窗口还没结束（含等安静），这时所有者的按键先攒着 */
  get holdingInput(): boolean {
    return this.phaseValue === 'settling' || this.phaseValue === 'probing' || this.phaseValue === 'installing';
  }

  // ---------- 会话层调用 ----------

  /** 连上了：send 是往这次连接写字的函数。等登录后的输出安静下来再装钩子 */
  attach(send: (text: string) => void): void {
    if (this.disposed) return;
    this.clearTimers();
    this.send = send;
    this.phaseValue = 'settling';
    this.modeValue = null;
    this.shellPath = null;
    this.atPrompt = false;
    this.draft = false;
    this.queuedInput = '';
    if (this.sawOutput) this.armSettle();
    this.settleMaxTimer = this.clock.setTimeout(() => this.beginWindow(), AI_TIMING.settleMax);
  }

  /** 连接结束（断开、失败）：攒着的输出补写进终端，等着的请求马上得到 reason */
  detach(reason: string): void {
    this.clearTimers();
    this.releaseHeld();
    this.send = null;
    this.queuedInput = '';
    this.sawOutput = false;
    this.offReason = reason;
    this.phaseValue = 'off';
    this.failWaiters(reason);
  }

  /**
   * 不再是 AI 标签页（停止 AI 使用、关掉标签）。连接还在时攒着的按键照发，之后这个会话就是普通会话；
   * 已经装进 shell 的钩子还会发标记，xterm 不显示也不处理
   */
  dispose(reason: string): void {
    if (this.disposed) return;
    const send = this.send;
    const queued = this.queuedInput;
    this.detach(reason);
    if (send && queued) send(queued);
    this.disposed = reason;
    this.osc?.dispose();
    this.osc = null;
  }

  /** 一块远端输出。“不显示”窗口里先攒着、马上回执（不回执的话后端停读，两边互等）；其他时候照常写进终端 */
  output(data: Uint8Array, ack: () => void): void {
    if (this.phaseValue === 'probing' || this.phaseValue === 'installing') {
      this.held.push(data);
      ack();
      this.scanHeld();
      return;
    }
    this.term.write(data, ack);
    this.sawOutput = true;
    if (this.phaseValue === 'settling') this.armSettle();
    const r = this.running;
    if (r && this.phaseValue === 'ready' && this.modeValue === 'quiet') this.armQuiet(r);
  }

  /** 所有者在终端里敲的字（含命令栏、快捷命令发来的）。窗口没结束时先攒着 */
  ownerInput(text: string): void {
    if (this.disposed) return;
    if (this.holdingInput) {
      this.queuedInput += text;
      return;
    }
    this.track(text);
    this.send?.(text);
  }

  // ---------- 控制器调用 ----------

  /** 等钩子装完（不论装没装上）；没连着或中途断开时抛 AiError */
  async whenReady(): Promise<void> {
    this.ensureLive();
    if (this.phaseValue === 'off') throw new AiError(this.offReason);
    if (this.phaseValue !== 'ready') await this.readyWait.promise;
  }

  /** 现在能不能发命令；能发返回 null */
  busyReason(): BusyReason | null {
    if (this.running) return '上一条命令仍在运行';
    if (this.modeValue === 'hook' && !this.atPrompt) return '终端中有命令正在执行';
    if (this.draft) return '终端中有尚未发送的输入';
    return null;
  }

  /** AI 命令正在跑（含到了时限还没结束的） */
  get commandRunning(): boolean {
    return this.running !== null;
  }

  /**
   * 执行一条命令，等它结束或到 timeoutMs。到时限时这条命令继续算在跑，之后结束标记到了再清。
   * onSent 在真正写进终端时调用（忙的时候不调），控制器在这里记操作记录
   */
  async run(command: string, timeoutMs: number, onSent?: () => void): Promise<RunOutcome> {
    await this.whenReady();
    await this.flush();
    this.ensureLive();
    const send = this.send;
    if (!send || this.phaseValue !== 'ready') throw new AiError(this.offReason);
    const busy = this.busyReason();
    if (busy) return { kind: 'busy', reason: busy, recent: tailLines(this.term.buffer.active, 10) };

    const buf = this.term.buffer.active;
    const start = this.anchor();
    const prompt = buf.getLine(start.row)?.translateToString(true, 0, start.col) ?? '';
    const cmd = trimCommand(command);
    const mode = this.modeValue ?? 'quiet';
    const input = mode === 'marker' ? markerInput(cmd, this.token, this.statusVar) : hookInput(cmd);
    const multi = mode === 'marker' ? tailOnOwnLine(cmd) : cmd.includes('\n');
    const typed = input.replace(/\r$/, '');
    const running: Running = {
      start,
      exec: null,
      echo: multi ? 0 : echoRows(start.col, typed, this.term.cols),
      prompt,
      done: deferred(),
      quietTimer: null,
    };
    this.running = running;
    if (mode === 'hook') this.atPrompt = false;
    send(input);
    onSent?.();
    if (mode === 'quiet') this.armQuiet(running);

    let timer: unknown = null;
    const timeout = new Promise<'timeout'>((r) => {
      timer = this.clock.setTimeout(() => r('timeout'), timeoutMs);
    });
    try {
      const result = await Promise.race([running.done.promise, timeout]);
      if (result !== 'timeout') return { kind: 'done', ...result };
    } finally {
      this.clock.clearTimeout(timer);
    }
    await this.flush();
    this.ensureLive();
    const { from, scrolledOut } = this.outputStart(running);
    const end = this.cursor();
    return { kind: 'running', output: extractLines(this.term.buffer.active, from, end), scrolledOut };
  }

  /** 最后 lines 行。waitMs > 0 时先等这么久（AI 命令提前结束就不再等） */
  async read(lines: number, waitMs: number): Promise<string[]> {
    this.ensureLive();
    if (waitMs > 0) {
      const r = this.running;
      let timer: unknown = null;
      await Promise.race([
        new Promise<void>((res) => {
          timer = this.clock.setTimeout(res, waitMs);
        }),
        r ? r.done.promise.then(() => {}, () => {}) : new Promise<void>(() => {}),
      ]);
      this.clock.clearTimeout(timer);
    }
    await this.flush();
    this.ensureLive();
    return tailLines(this.term.buffer.active, lines);
  }

  /** AI 送一段文字或按键。和所有者敲字一样算进“有未发送的输入” */
  async input(bytes: string): Promise<void> {
    await this.whenReady();
    this.ensureLive();
    const send = this.send;
    if (!send) throw new AiError(this.offReason);
    this.track(bytes);
    send(bytes);
  }

  // ---------- 内部 ----------

  private ensureLive(): void {
    if (this.disposed) throw new AiError(this.disposed);
  }

  /** 等 xterm 把已经收到的输出都解析完，光标位置、缓冲区才是最新的 */
  private flush(): Promise<void> {
    if (this.disposed) return Promise.resolve();
    return new Promise((r) => this.term.write('', r));
  }

  private cursor(): BufferPos {
    const buf = this.term.buffer.active;
    return { row: buf.baseY + buf.cursorY, col: buf.cursorX };
  }

  private anchor(): Anchor {
    const pos = this.cursor();
    // 备用屏幕上建不了 marker（xterm 返回 undefined），就记行号
    const marker = this.term.buffer.active.type === 'normal' ? this.term.registerMarker(0) : undefined;
    return { marker, ...pos };
  }

  /** 锚点现在在第几行；已经滚出缓冲区返回 -1 */
  private rowOf(a: Anchor): number {
    if (!a.marker) return a.row;
    return a.marker.isDisposed ? -1 : a.marker.line;
  }

  private outputStart(r: Running): { from: BufferPos; scrolledOut: boolean } {
    if (r.exec) {
      const row = this.rowOf(r.exec);
      return row < 0 ? { from: { row: 0, col: 0 }, scrolledOut: true } : { from: { row, col: r.exec.col }, scrolledOut: false };
    }
    const row = this.rowOf(r.start);
    if (row < 0) return { from: { row: 0, col: 0 }, scrolledOut: true };
    return { from: r.echo > 0 ? { row: row + r.echo, col: 0 } : { row, col: r.start.col }, scrolledOut: false };
  }

  private onMarker(m: AiMarker): void {
    if (this.phaseValue !== 'ready') return;
    if (m.event === 'P') {
      // 后来才装上的钩子（安装超时后迟到的 P）也认：从这时起按钩子判断
      this.modeValue = 'hook';
      this.atPrompt = true;
      this.draft = false;
      if (this.running) this.complete(this.running, exitCodeOf(m.param), true);
    } else if (m.event === 'C') {
      this.atPrompt = false;
      if (this.running && !this.running.exec) this.running.exec = this.anchor();
    } else if (m.event === 'D') {
      if (this.running) this.complete(this.running, exitCodeOf(m.param), false);
    }
  }

  /** 命令结束：就在标记到达的这一刻取输出（这时之前的输出都已进了缓冲区，之后的还没进） */
  private complete(r: Running, exitCode: number | null, prompt: boolean): void {
    const buf = this.term.buffer.active;
    const { from, scrolledOut } = this.outputStart(r);
    let end = this.cursor();
    let stripMark = false;
    // zsh 在显示提示符前（precmd 之前）先输出 PROMPT_SP：输出没以换行结尾时，在行尾补一个反白的 % 并折到下一行。
    // 这时光标在折出来的空行开头，输出的最后一行末尾多了那个 %（root 是 #）
    const line = buf.getLine(end.row);
    if (prompt && end.row > from.row && line?.isWrapped && line.translateToString(true, 0, end.col).trim() === '') {
      end = { row: end.row - 1, col: this.term.cols };
      stripMark = true;
    }
    const output = extractLines(buf, from, end);
    if (stripMark && output.length > 0) output[output.length - 1] = output[output.length - 1]!.replace(/[%#]$/, '');
    this.finish(r, { exitCode, output, scrolledOut });
  }

  private finish(r: Running, result: { exitCode: number | null; output: string[]; scrolledOut: boolean }): void {
    this.clock.clearTimeout(r.quietTimer);
    r.start.marker?.dispose();
    r.exec?.marker?.dispose();
    if (this.running === r) this.running = null;
    r.done.resolve(result);
  }

  private armQuiet(r: Running): void {
    this.clock.clearTimeout(r.quietTimer);
    r.quietTimer = this.clock.setTimeout(() => void this.quietDone(r), AI_TIMING.quietDone);
  }

  /** 按安静判断：输出停了 1.5 秒算结束，退出码未知。最后那行要是和起点的提示符一样，是新显示的提示符，不算输出 */
  private async quietDone(r: Running): Promise<void> {
    await this.flush();
    if (this.running !== r || this.disposed) return;
    const buf = this.term.buffer.active;
    const { from, scrolledOut } = this.outputStart(r);
    let end = this.cursor();
    const current = buf.getLine(end.row)?.translateToString(true, 0, end.col) ?? '';
    if (r.prompt.trim() && current.trim() === r.prompt.trim() && end.row > from.row) end = { row: end.row, col: 0 };
    this.finish(r, { exitCode: null, output: extractLines(buf, from, end), scrolledOut });
  }

  /** 按键怎么影响“忙不忙”。AI 命令在跑、或钩子模式下有命令在跑时，敲的字是给那个程序的，不算 */
  private track(text: string): void {
    if (this.running) return;
    if (this.modeValue === 'hook' && !this.atPrompt) return;
    if (text.includes('\r')) {
      this.draft = false;
      if (this.modeValue === 'hook') this.atPrompt = false;
      return;
    }
    // Ctrl-C、Ctrl-U：丢掉这一行
    if (/[\x03\x15]/.test(text)) {
      this.draft = false;
      return;
    }
    // 焦点、鼠标上报不是输入
    if (/^\x1b\[(?:I|O|M[\s\S]{3}|<[\d;]+[mM])$/.test(text)) return;
    this.draft = true;
  }

  private armSettle(): void {
    this.clock.clearTimeout(this.settleTimer);
    this.settleTimer = this.clock.setTimeout(() => this.beginWindow(), AI_TIMING.settleQuiet);
  }

  /** 开始“不显示”窗口，发探测行 */
  private beginWindow(): void {
    if (this.phaseValue !== 'settling' || !this.send) return;
    this.clearTimers();
    this.phaseValue = 'probing';
    this.held = [];
    this.handledMarks = 0;
    this.windowTimer = this.clock.setTimeout(() => this.abortWindow('quiet'), AI_TIMING.markerWait);
    this.send(probeLine(this.token));
  }

  private scanHeld(): void {
    const bytes = concat(this.held);
    const marks = scanMarkers(bytes, this.token);
    for (; this.handledMarks < marks.length; this.handledMarks++) {
      const m = marks[this.handledMarks]!;
      if (this.phaseValue === 'probing' && m.event === 'S') {
        this.shellPath = m.param;
        const profile = shellProfile(m.param);
        this.statusVar = profile.statusVar;
        if (!profile.install) {
          this.endWindow(bytes, m.end, 'marker');
          return;
        }
        this.phaseValue = 'installing';
        this.clock.clearTimeout(this.windowTimer);
        // S 回来了说明 printf 能用：钩子装不上也能逐条标记
        this.windowTimer = this.clock.setTimeout(() => this.abortWindow('marker'), AI_TIMING.markerWait);
        this.send?.(installLine(this.token));
      } else if (this.phaseValue === 'installing' && (m.event === 'P' || m.event === 'N')) {
        this.endWindow(bytes, m.end, m.event === 'P' ? 'hook' : 'marker');
        return;
      }
    }
  }

  /** 等到了标记：攒着的（我们那两行的回显）丢掉，清掉旧提示符所在的行，标记之后的（新提示符）照常显示 */
  private endWindow(bytes: Uint8Array, end: number, mode: AiShellMode): void {
    this.clock.clearTimeout(this.windowTimer);
    this.held = [];
    this.term.write('\r\x1b[2K');
    if (end < bytes.length) this.term.write(bytes.slice(end));
    this.becomeReady(mode);
    if (mode === 'hook') this.atPrompt = true;
  }

  /** 没等到标记：攒着的原样补写，不吞掉真实输出（登录后强制改密码的提示、跳板机菜单） */
  private abortWindow(mode: AiShellMode): void {
    if (this.phaseValue !== 'probing' && this.phaseValue !== 'installing') return;
    this.releaseHeld();
    this.becomeReady(mode);
  }

  private releaseHeld(): void {
    if (this.held.length > 0 && !this.disposed) this.term.write(concat(this.held));
    this.held = [];
  }

  private becomeReady(mode: AiShellMode): void {
    this.phaseValue = 'ready';
    this.modeValue = mode;
    this.atPrompt = false;
    this.draft = false;
    const queued = this.queuedInput;
    this.queuedInput = '';
    const wait = this.readyWait;
    this.readyWait = deferred<void>();
    wait.resolve();
    if (queued) this.ownerInput(queued);
  }

  private failWaiters(reason: string): void {
    const wait = this.readyWait;
    this.readyWait = deferred<void>();
    wait.reject(new AiError(reason));
    const r = this.running;
    if (r) {
      this.clock.clearTimeout(r.quietTimer);
      r.start.marker?.dispose();
      r.exec?.marker?.dispose();
      this.running = null;
      r.done.reject(new AiError(reason));
    }
  }

  private clearTimers(): void {
    this.clock.clearTimeout(this.settleTimer);
    this.clock.clearTimeout(this.settleMaxTimer);
    this.clock.clearTimeout(this.windowTimer);
    this.settleTimer = this.settleMaxTimer = this.windowTimer = null;
  }
}

function concat(chunks: Uint8Array[]): Uint8Array {
  if (chunks.length === 1) return chunks[0]!;
  let n = 0;
  for (const c of chunks) n += c.length;
  const out = new Uint8Array(n);
  let at = 0;
  for (const c of chunks) {
    out.set(c, at);
    at += c.length;
  }
  return out;
}
