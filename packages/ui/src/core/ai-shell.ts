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
//
// 会话移到另一个窗口（docs/specs/tab-windows.md）时状态机跟着搬：exportState 导出（缓冲区里的位置换算成
// 距最后一行几行），新窗口把终端内容写回后 restore，接上连接后 resume。钩子还在服务器的 shell 里，不重新装；
// 正在执行的命令也带过去，调用方按执行编号到新位置接着 runWait。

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

/** 这个状态机已经搬去别的窗口（exportState 之后）：等着的调用以它结束，调用方到新位置重来 */
export class AiMoved extends AiError {
  constructor() {
    super('会话已移到其他窗口');
  }
}

/** 这次调用已作废（AI 那头取消了、超时或退出了）：不再往终端里写。答复没人收，文字只给测试和日志看 */
export class AiCancelled extends AiError {
  constructor() {
    super('AI 已取消本次调用');
  }
}

export type BusyReason =
  | '上一条命令仍在运行'
  | '终端中有命令正在执行'
  | '终端中有尚未发送的输入'
  | '终端中有全屏程序正在运行'
  | '终端中可能有程序正在运行或等待输入';

/**
 * done、running 里的 earlier：这条 AI 命令发出之前，所有者执行了、AI 还没被告知的命令（只有钩子模式分得出）；
 * 没有时不带这一项
 */
export type RunOutcome =
  | { kind: 'busy'; reason: BusyReason; recent: string[] }
  | { kind: 'done'; exitCode: number | null; output: string[]; scrolledOut: boolean; earlier?: CommandInfo[] }
  | { kind: 'running'; output: string[]; scrolledOut: boolean; earlier?: CommandInfo[] };

/** runStart 的结果：忙，或者已经发出（run 是这次执行的编号，runWait 用；earlier 同 RunOutcome） */
export type RunStart = { kind: 'busy'; reason: BusyReason; recent: string[] } | { kind: 'started'; run: number; earlier?: CommandInfo[] };

/** runWait 的结果：结束了，或者到时限还在跑（到目前为止的输出） */
export type RunResult =
  | { kind: 'done'; exitCode: number | null; output: string[]; scrolledOut: boolean }
  | { kind: 'running'; output: string[]; scrolledOut: boolean };

// ---------- 搬到另一个窗口时导出的状态 ----------

/**
 * 缓冲区里的一个位置。
 * - `{ up, col }`：普通缓冲区里的（有 marker），up 是距普通缓冲区最后一行往上数几行。以最后一行为基准：
 *   终端内容序列化再写回时，开头的行数可能不同（新终端的回滚区小，最上面的行就丢了）
 * - `{ row, col }`：备用屏幕上记的（备用屏幕上不建 marker，见 anchorAt），行号原样
 * - `'gone'`：已滚出缓冲区（或被清空），恢复后按现有的「滚出缓冲区」处理
 *
 * 字段为 null 表示没有这个位置（和 'gone' 不同：比如命令还没结束，就没有终点）
 */
export type AiPos = { up: number; col: number } | { row: number; col: number } | 'gone';

/** 命令记录里的一条 */
export interface AiLoggedState {
  id: number;
  by: CommandBy;
  text: string | null;
  resolved: string | null;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  state: CommandState;
  line: AiPos | null;
  promptFrom: AiPos | null;
  exec: AiPos | null;
  end: AiPos | null;
  stripMark: boolean;
  echo: number;
}

/** 正在执行的那条 AI 命令。已收到的输出不单独带：它在终端缓冲区里，随序列化过去，靠 start、exec 取 */
export interface AiRunningState {
  run: number;
  start: AiPos;
  exec: AiPos | null;
  echo: number;
  prompt: string;
  /** 命令记录里那一条的 id（钩子模式为 null） */
  log: number | null;
  /** 发命令时认出的提示符（Running.promptSeen）；没有这项当作空串 */
  promptSeen?: string;
  /** 运行中按过 Ctrl+C 之类（Running.interrupted）；没有这项当作没按过 */
  interrupted?: boolean;
}

/** 一次执行的结果 */
export interface AiRunDone {
  run: number;
  exitCode: number | null;
  output: string[];
  scrolledOut: boolean;
}

export interface AiShellState {
  v: 1;
  token: string;
  /** 导出时连着（ready）还是断开（off）。断开的恢复后不 resume，所有者重连时照常 attach、重新装钩子 */
  phase: 'ready' | 'off';
  mode: AiShellMode | null;
  statusVar: StatusVar;
  shellPath: string | null;
  atPrompt: boolean;
  draft: boolean;
  nextId: number;
  noticed: number;
  promptText: string;
  log: AiLoggedState[];
  /** 还没结束的那条的 id */
  open: number | null;
  promptMark: AiPos | null;
  lineStart: AiPos | null;
  seen: AiPos | null;
  extra: { by: CommandBy; left: number } | null;
  nextRun: number;
  running: AiRunningState | null;
  /** 最近结束的一次执行：搬家途中结束的，后来的 runWait 按编号取 */
  lastDone: AiRunDone | null;
  /** 第 2、3 档上次认出的提示符（AiShell.shellPrompt）；没有这项当作 null */
  shellPrompt?: string | null;
  /** 第 2 档“接下来一定是提示符”（AiShell.fresh）：'line' 从行首算，位置从那里算；没有这项当作 null */
  fresh?: AiPos | 'line' | null;
}

// ---------- 命令记录 ----------

/** 谁执行的：经 run_command 发出、或 AI 用 send_input 按的回车算 AI，其余算所有者 */
export type CommandBy = 'owner' | 'ai';
/** running：还没结束；done：结束了；lost：没等到结束连接就断了 */
export type CommandState = 'running' | 'done' | 'lost';

/** 命令记录里的一条（list_commands 用） */
export interface CommandInfo {
  /** 本标签页里从 1 起，不重复 */
  id: number;
  by: CommandBy;
  /** 命令文字。所有者的从终端缓冲区取（多行命令带着续行提示符）；取不到为空串 */
  command: string;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  state: CommandState;
}

/** read_command_output 用：一条命令的输出 */
export interface CommandOutput {
  info: CommandInfo;
  output: string[];
  /** 开头一段已滚出缓冲区（或被清空），output 从缓冲区最上面取 */
  scrolledOut: boolean;
  /** 整段输出都已不在缓冲区里 */
  gone: boolean;
}

/** 命令记录最多留几条，再多从最旧的丢起 */
export const COMMAND_LOG_MAX = 100;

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

/**
 * 钩子模式（bash、zsh）：多行命令包进 `{ … }`，shell 读完整组才开始执行，整组跑完只显示一次提示符（一个 P 标记）。
 * 不包的话每一行各是一条命令：第一行跑完就来了 P，后面几行还在跑就当成结束了（bash 4.4 以前没有 C 标记，
 * 下一条命令还会被敲进正在运行的程序）。单行命令同 hookInput
 */
export function hookGroupInput(command: string): string {
  const cmd = trimCommand(command);
  if (!cmd.includes('\n')) return hookInput(cmd);
  return `{ ${cmd.replace(/\n/g, '\r')}\r}\r`;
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

// ---------- 认提示符（第 2、3 档判断忙不忙） ----------

/** 光标前面的文字去掉行首终端回显的 ^C、^Z、^\（ksh 按 Ctrl+C 后新提示符接在 ^C 后面，不换行）和行尾空格 */
export function promptText(text: string): string {
  return text.replace(/^(?:\^[CZ\\])+/, '').trimEnd();
}

/**
 * 光标前面的文字和上次认出的提示符是不是同一个。一样的当然算；另外只有中间一段不含空格的文字不同也算
 * （多半是当前目录、时间、上一条的退出码，比如 `user@host:~$` 和 `user@host:/tmp$`），这时要求结尾的符号一样、
 * 开头也一样，开头不同的（`~ $` 和 `/tmp $`）结尾至少两个字符一样。空的不算提示符（程序在跑，光标停在空行开头）
 */
export function samePrompt(current: string, known: string): boolean {
  const a = promptText(current);
  const b = promptText(known);
  if (!a || !b) return false;
  if (a === b) return true;
  if (a[a.length - 1] !== b[b.length - 1]) return false;
  let p = 0;
  while (p < a.length && p < b.length && a[p] === b[p]) p++;
  let s = 0;
  while (s < a.length - p && s < b.length - p && a[a.length - 1 - s] === b[b.length - 1 - s]) s++;
  if (p === 0 && s < 2) return false;
  return !/\s/.test(a.slice(p, a.length - s)) && !/\s/.test(b.slice(p, b.length - s));
}

/**
 * 还没认出过提示符时（第 3 档的第一条命令、所有者先回车执行过命令），只能看光标前面的文字像不像提示符：
 * 以 $ # % > 结尾。只有 > 和 -、.（续行提示符、mysql 的续行）的不算
 */
export function looksLikePrompt(text: string): boolean {
  const t = promptText(text);
  return /[$#%>]$/.test(t) && !/^[\s>.-]*$/.test(t);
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

/** 标记的内容（口令、事件、参数）最长多少字节，再长的不是我们的标记。参数最长的是探测回来的 $SHELL 路径 */
const MARKER_BODY_MAX = 4096;
const OSC_PREFIX = Array.from(`\x1b]${AI_OSC};`, (c) => c.charCodeAt(0));

/**
 * 在原始字节流里找标记（“不显示”窗口里用，这些字节不经过 xterm）。一块一块喂，每块只看新来的字节，
 * 标记分在几块里也认得；没收完整的先记着，等下一块。end 是标记最后一个字节之后的位置，从喂的第一个字节算起
 */
export class MarkerScanner {
  /** 已经看过的字节数 */
  private seen = 0;
  /** 前缀 `ESC ] 7797 ;` 已经对上了几个字节 */
  private matched = 0;
  /** 正在收的标记内容；不在标记里为 null */
  private body: number[] | null = null;
  /** 标记内容里刚收到一个 ESC（后面是 \ 就是结尾） */
  private esc = false;

  constructor(private readonly token: string) {}

  feed(bytes: Uint8Array): (AiMarker & { end: number })[] {
    const out: (AiMarker & { end: number })[] = [];
    for (let i = 0; i < bytes.length; i++) {
      const b = bytes[i]!;
      this.seen++;
      if (this.body) {
        if (this.esc) {
          this.esc = false;
          if (b === 0x5c) {
            this.close(out);
            continue;
          }
          // 中间夹了别的转义序列，不是完整的标记：那个 ESC 可能是下一个标记的开头
          this.body = null;
          this.matched = 1;
        } else if (b === 0x07) {
          this.close(out);
          continue;
        } else if (b === 0x1b) {
          this.esc = true;
          continue;
        } else if (this.body.length < MARKER_BODY_MAX) {
          this.body.push(b);
          continue;
        } else {
          this.body = null;
          this.matched = 0;
        }
      }
      // 找前缀。前缀里只有第一个字节是 ESC，对不上时从这个字节重新开始对就行
      if (b === OSC_PREFIX[this.matched]) this.matched++;
      else this.matched = b === 0x1b ? 1 : 0;
      if (this.matched === OSC_PREFIX.length) {
        this.matched = 0;
        this.body = [];
      }
    }
    return out;
  }

  private close(out: (AiMarker & { end: number })[]): void {
    const body = this.body ?? [];
    this.body = null;
    let text = '';
    for (const c of body) text += String.fromCharCode(c);
    const m = parseMarker(text, this.token);
    if (m) out.push({ ...m, end: this.seen });
  }
}

/** 在一段完整的原始字节里找标记（同 MarkerScanner，一次喂完）。没收完整的标记不算 */
export function scanMarkers(bytes: Uint8Array, token: string): (AiMarker & { end: number })[] {
  return new MarkerScanner(token).feed(bytes);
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
  /** 没有 marker（备用屏幕）时用这个；-1 表示已滚出缓冲区 */
  row: number;
  col: number;
  /**
   * 恢复时新终端开着备用屏幕，普通缓冲区里的位置建不了 marker：先记行号（普通缓冲区里的），
   * 回到普通屏幕时再标上
   */
  pending?: boolean;
}

interface Running {
  /** 执行编号（runWait 用），本标签页里从 1 起，搬家后接着排 */
  run: number;
  start: Anchor;
  /** 命令开始执行时（C 标记）的位置；没有 C 为 null */
  exec: Anchor | null;
  /** 单行命令：输出从起点行往下数这么多行开始（跳过回显）；多行命令为 0，回显一并带上 */
  echo: number;
  /** 起点那一行光标前面的文字（提示符），按安静判断时用来认出最后那个新提示符 */
  prompt: string;
  done: Deferred<{ exitCode: number | null; output: string[]; scrolledOut: boolean }>;
  quietTimer: unknown;
  /** 逐条标记、按安静判断时这条命令在命令记录里的那一条（钩子模式由提示符标记记，这里为 null） */
  log: Logged | null;
  /** 发命令时认出的提示符（promptText 处理过）。逐条标记模式按过 Ctrl+C 后，回到这个提示符就算结束 */
  promptSeen: string;
  /**
   * 逐条标记模式下运行中按过 Ctrl+C、Ctrl+Z 或 Ctrl+\：dash、ksh、tcsh 会连同后面那句 printf 一起丢掉，结束标记不再来。
   * 之后输出安静下来、光标停在 promptSeen 那样的提示符上就算结束（退出码未知）；结束标记照样来的照常收
   */
  interrupted: boolean;
}

/** “不显示”窗口里最多攒这么多字节，超过就和超时一样放弃：攒着的原样补写，不再找标记 */
export const HELD_MAX = 1 << 20;

/** 命令记录里的一条（内部）。位置都用 xterm 的 marker 记，跟着滚动走，滚出缓冲区就失效 */
interface Logged {
  id: number;
  by: CommandBy;
  /** AI 发的命令原文；所有者的为 null，从缓冲区取（取到后存进 resolved） */
  text: string | null;
  resolved: string | null;
  startedAt: number;
  endedAt: number | null;
  exitCode: number | null;
  state: CommandState;
  /** 命令文字的起点（提示符后面）；不知道时为 null，这时从 promptFrom 取、去掉提示符 */
  line: Anchor | null;
  /** line 为 null 时：提示符标记到达时的位置（提示符就从这里开始画） */
  promptFrom: Anchor | null;
  /** 命令开始执行（C 标记）的位置；没有 C 为 null */
  exec: Anchor | null;
  /** 输出结束的位置（下一个提示符标记、D 标记、安静判断或断开时的光标） */
  end: Anchor | null;
  /** 输出最后一行末尾是 zsh PROMPT_SP 补的 %，取的时候去掉 */
  stripMark: boolean;
  /** 没有 C 时 AI 单行命令的回显占几行（输出从 line 往下数这么多行开始）；0 表示回显和输出一起带上 */
  echo: number;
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
  /** “不显示”窗口里攒着的字节，最多 HELD_MAX */
  private held: Uint8Array[] = [];
  private heldBytes = 0;
  /** 在攒着的字节里找标记，每块只看新来的 */
  private scanner: MarkerScanner | null = null;
  /** 窗口没结束时所有者敲的字，结束后再发 */
  private queuedInput = '';

  /** 钩子模式：上一个事件是 P（提示符已显示），之后没有命令开始执行 */
  private atPrompt = false;
  /** 提示符后面敲了字还没回车 */
  private draft = false;
  private running: Running | null = null;
  /**
   * 第 2、3 档：上次认出的提示符（promptText 处理过）。没有钩子，shell 不报告什么时候回到提示符，
   * 发命令前拿光标所在行和它比，对不上就当作有程序在跑（所有者开着交互程序、在输密码）。还没认出过为 null
   */
  private shellPrompt: string | null = null;
  /**
   * 第 2 档：AI 命令的结束标记（或探测、安装行的回应）到了，之后没人再敲过字，shell 接下来一定是显示提示符：
   * 发命令时光标所在行就是提示符，不用比，直接记下来。'line' 表示提示符从行首画，锚点表示从标记的位置画
   *（输出没以换行结尾时，提示符接在输出后面）；不是这种情况为 null
   */
  private fresh: Anchor | 'line' | null = null;

  // 命令记录（list_commands、read_command_output）
  private readonly now: () => number;
  private log: Logged[] = [];
  private nextId = 1;
  /** 还没结束的那条（钩子模式：回车之后、下一个提示符之前） */
  private open: Logged | null = null;
  /** 钩子模式：最近一个提示符标记到达时的位置 */
  private promptMark: Anchor | null = null;
  /** 钩子模式：提示符后面第一次有输入时的光标位置，也就是命令文字的起点 */
  private lineStart: Anchor | null = null;
  /** 最近一次认出来的提示符（起点那一行光标前面的文字），用来从没有起点的命令文字里去掉提示符 */
  private promptText = '';
  /** 一次敲进去好几个回车（粘贴多行、AI 的多行命令）时，后面几条命令算谁的 */
  private extra: { by: CommandBy; left: number } | null = null;
  /** AI 上次读取或执行命令时终端写到了哪里（read_terminal 的 since） */
  private seen: Anchor | null = null;
  /** 告诉过 AI 的命令记录编号到几（run_command 末尾提醒所有者执行过的命令） */
  private noticed = 0;

  // 执行编号、搬家
  private nextRun = 1;
  /** 最近结束的一次执行（不管有没有人在等），runWait 晚到时从这里取 */
  private lastDone: AiRunDone | null = null;
  /** 已导出（搬去别的窗口），本对象作废 */
  private moved = false;
  /**
   * 要搬走了（freeze 之后）：发命令、送输入先等着，不往连接里写。搬走了（exportState）以 AiMoved 结束，
   * 没搬成（thaw）接着写；没冻结为 null
   */
  private frozen: Deferred<void> | null = null;
  /** 带等待的读取：导出时叫醒，马上结束 */
  private readonly leaveWaiters = new Set<() => void>();
  /** 恢复出来、等 resume 的连着的会话：resume 之前到的输出（排在后端里的）里的标记照样认 */
  private adopting = false;
  private pendingAnchors: Anchor[] = [];
  private bufferWatch: IDisposable | null = null;

  constructor(
    private readonly term: Terminal,
    opts: { token?: string; clock?: AiClock; now?: () => number } = {},
  ) {
    this.token = opts.token ?? newAiToken();
    this.clock = opts.clock ?? realClock;
    this.now = opts.now ?? Date.now;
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
    if (this.disposed || this.moved) return;
    this.clearTimers();
    this.adopting = false;
    this.send = send;
    this.phaseValue = 'settling';
    this.modeValue = null;
    this.shellPath = null;
    this.atPrompt = false;
    this.draft = false;
    this.queuedInput = '';
    this.shellPrompt = null;
    this.setFresh(null);
    if (this.sawOutput) this.armSettle();
    this.settleMaxTimer = this.clock.setTimeout(() => this.beginWindow(), AI_TIMING.settleMax);
  }

  /** 连接结束（断开、失败）：攒着的输出补写进终端，等着的请求马上得到 reason */
  detach(reason: string): void {
    if (this.moved) return;
    // 冻结着等的发命令、送输入接着走，在 whenReady 拿到断开的原因
    this.thaw();
    this.clearTimers();
    this.releaseHeld();
    this.adopting = false;
    this.send = null;
    this.queuedInput = '';
    this.sawOutput = false;
    this.offReason = reason;
    this.phaseValue = 'off';
    this.setFresh(null);
    this.loseOpen();
    this.failWaiters(reason);
  }

  /**
   * 不再是 AI 标签页（停止 AI 使用、关掉标签）。连接还在时攒着的按键照发，之后这个会话就是普通会话；
   * 已经装进 shell 的钩子还会发标记，xterm 不显示也不处理
   */
  dispose(reason: string): void {
    if (this.disposed || this.moved) return;
    const send = this.send;
    const queued = this.queuedInput;
    this.detach(reason);
    if (send && queued) send(queued);
    this.disposed = reason;
    this.osc?.dispose();
    this.osc = null;
    this.bufferWatch?.dispose();
    this.bufferWatch = null;
  }

  /**
   * 一块远端输出。“不显示”窗口里先攒着、马上回执（不回执的话后端停读，两边互等），攒到 HELD_MAX 就放弃窗口；
   * 其他时候照常写进终端
   */
  output(data: Uint8Array, ack: () => void): void {
    if (this.moved) {
      // 搬走以后不该再有输出（后端已经暂停）；万一有，回执掉，不卡住流控
      ack();
      return;
    }
    if (this.phaseValue === 'probing' || this.phaseValue === 'installing') {
      this.held.push(data);
      this.heldBytes += data.length;
      ack();
      this.scanHeld(data);
      return;
    }
    this.term.write(data, ack);
    this.sawOutput = true;
    if (this.phaseValue === 'settling') this.armSettle();
    const r = this.running;
    if (r && this.phaseValue === 'ready' && (this.modeValue === 'quiet' || r.interrupted)) this.armQuiet(r);
  }

  /** 所有者在终端里敲的字（含命令栏、快捷命令发来的）。窗口没结束时先攒着 */
  ownerInput(text: string): void {
    if (this.disposed || this.moved) return;
    if (this.holdingInput) {
      this.queuedInput += text;
      return;
    }
    this.track(text, 'owner');
    this.send?.(text);
  }

  // ---------- 搬到另一个窗口（session-manager 的 exportSession / importSession 调用） ----------

  /**
   * 要搬走了，暂停推送之前调：之后的发命令（runStart）、送输入（input）先等着，不往连接里写。暂停推送以后写进去的字节
   * 到不了服务器（后端已经不认这个窗口），却会被记成已发出。导出（exportState）时等着的以 AiMoved 结束，
   * 会话总表到新位置重来；没搬成就 thaw，接着在这里写
   */
  freeze(): void {
    if (this.disposed || this.moved) return;
    this.frozen ??= deferred<void>();
  }

  /** 没搬成：解冻，等着的接着写 */
  thaw(): void {
    const f = this.frozen;
    this.frozen = null;
    f?.resolve();
  }

  /** 装钩子的那一小会儿（等安静、探测、安装）过去后兑现，装上没装上、中途断开都算；不在这几个阶段时立即兑现 */
  settled(): Promise<void> {
    if (!this.holdingInput) return Promise.resolve();
    return this.readyWait.promise.then(
      () => undefined,
      () => undefined,
    );
  }

  /**
   * 导出状态，正在执行的命令一并导出。调用前先 settled()，并等 xterm 把收到的输出写完（位置按当时的缓冲区算）。
   * 导出后本对象作废：等着的 runWait、带等待的读取以 AiMoved 结束，之后的调用也抛 AiMoved；终端里不写任何提示。
   * 已停止 AI 使用（dispose）的返回 null
   */
  exportState(): AiShellState | null {
    if (this.moved) throw new AiMoved();
    if (this.disposed) return null;
    // 装钩子那一小会儿攒着的字节和按键带不过去
    if (this.holdingInput) throw new Error('AI 标签页正在初始化，请稍后重试');
    const pos = (a: Anchor | null) => this.posState(a);
    const r = this.running;
    const state: AiShellState = {
      v: 1,
      token: this.token,
      phase: this.phaseValue === 'ready' || this.adopting ? 'ready' : 'off',
      mode: this.modeValue,
      statusVar: this.statusVar,
      shellPath: this.shellPath,
      atPrompt: this.atPrompt,
      draft: this.draft,
      nextId: this.nextId,
      noticed: this.noticed,
      promptText: this.promptText,
      log: this.log.map((e) => ({
        id: e.id,
        by: e.by,
        text: e.text,
        resolved: e.resolved,
        startedAt: e.startedAt,
        endedAt: e.endedAt,
        exitCode: e.exitCode,
        state: e.state,
        line: pos(e.line),
        promptFrom: pos(e.promptFrom),
        exec: pos(e.exec),
        end: pos(e.end),
        stripMark: e.stripMark,
        echo: e.echo,
      })),
      open: this.open?.id ?? null,
      promptMark: pos(this.promptMark),
      lineStart: pos(this.lineStart),
      seen: pos(this.seen),
      extra: this.extra ? { ...this.extra } : null,
      nextRun: this.nextRun,
      running: r
        ? {
            run: r.run,
            start: pos(r.start) ?? 'gone',
            exec: pos(r.exec),
            echo: r.echo,
            prompt: r.prompt,
            log: r.log?.id ?? null,
            promptSeen: r.promptSeen,
            interrupted: r.interrupted,
          }
        : null,
      lastDone: this.lastDone ? { ...this.lastDone, output: [...this.lastDone.output] } : null,
      shellPrompt: this.shellPrompt,
      fresh: this.fresh === 'line' ? 'line' : pos(this.fresh),
    };
    this.leave();
    return state;
  }

  /**
   * 在新窗口里恢复。term 里已经写好了序列化的终端内容（大小和原来一样，之后再改大小）。
   * 恢复出来的阶段是 off：连着的等 resume；断开的不用管，所有者重连时照常 attach。
   * 终端内容里开着备用屏幕时，普通缓冲区里的位置等程序退出备用屏幕时才标上，这之间改了列数（折行变了）位置可能偏；
   * 要完全准，就先只写普通缓冲区那部分、调 restore，再写备用屏幕那部分
   */
  static restore(term: Terminal, state: AiShellState, opts: { clock?: AiClock; now?: () => number } = {}): AiShell {
    if (state.v !== 1) throw new Error('无法恢复 AI 标签页：状态版本不受支持');
    const shell = new AiShell(term, { ...opts, token: state.token });
    shell.load(state);
    return shell;
  }

  /**
   * 接上搬过来的连接：直接进 ready，用原来的模式和口令，不探测、不装钩子；有正在执行的命令时接着等
   * （按安静判断的重新起计时）。断开时导出的照 attach 处理（新连接上没有钩子，要重新装）；已经连着的不做什么
   */
  resume(send: (text: string) => void): void {
    if (this.disposed || this.moved) return;
    if (!this.adopting) {
      if (this.phaseValue === 'off') this.attach(send);
      return;
    }
    this.adopting = false;
    this.send = send;
    this.phaseValue = 'ready';
    this.sawOutput = true;
    const wait = this.readyWait;
    this.readyWait = deferred<void>();
    wait.resolve();
    const r = this.running;
    if (r && (this.modeValue === 'quiet' || r.interrupted)) this.armQuiet(r);
  }

  // ---------- 控制器调用 ----------

  /** 等钩子装完（不论装没装上）；没连着或中途断开时抛 AiError；搬走了抛 AiMoved */
  async whenReady(): Promise<void> {
    this.ensureLive();
    if (this.phaseValue === 'off' && !this.adopting) throw new AiError(this.offReason);
    if (this.phaseValue !== 'ready') await this.readyWait.promise;
  }

  /**
   * 现在能不能发命令；能发返回 null。看的是终端缓冲区，调用前先等 xterm 把收到的输出写完。
   * 备用屏幕开着（vim、top、less 这类全屏程序）一律算忙。第 1 档靠提示符标记；第 2、3 档没有钩子，
   * 拿光标所在行和上次认出的提示符比（samePrompt），对不上就算忙（所有者开着 mysql、sudo 在等密码之类）
   */
  busyReason(): BusyReason | null {
    if (this.running) return '上一条命令仍在运行';
    if (this.term.buffer.active.type === 'alternate') return '终端中有全屏程序正在运行';
    if (this.modeValue === 'hook' && !this.atPrompt) return '终端中有命令正在执行';
    if (this.draft) return '终端中有尚未发送的输入';
    if ((this.modeValue === 'marker' || this.modeValue === 'quiet') && !this.atShellPrompt()) return '终端中可能有程序正在运行或等待输入';
    return null;
  }

  /** AI 命令正在跑（含到了时限还没结束的） */
  get commandRunning(): boolean {
    return this.running !== null;
  }

  /**
   * 执行一条命令，等它结束或到 timeoutMs。到时限时这条命令继续算在跑，之后结束标记到了再清。
   * onSent 在真正写进终端时调用（忙的时候不调），控制器在这里记操作记录。就是 runStart + runWait。
   * signal 中止表示这次调用作废（AI 取消了、超时或退出了）：还没写进终端的不再写，抛 AiCancelled
   */
  async run(command: string, timeoutMs: number, onSent?: () => void, signal?: AbortSignal): Promise<RunOutcome> {
    const start = await this.runStart(command, onSent, signal);
    if (start.kind === 'busy') return start;
    const result = await this.runWait(start.run, timeoutMs, signal);
    return start.earlier ? { ...result, earlier: start.earlier } : result;
  }

  /** 发出一条命令，不等结果（忙就返回 busy）。onSent、signal 同 run */
  async runStart(command: string, onSent?: () => void, signal?: AbortSignal): Promise<RunStart> {
    await this.writable(true);
    // 从这里到写进终端之间没有 await：这时还没作废，就一定是在作废之前写的
    if (signal?.aborted) throw new AiCancelled();
    const send = this.send;
    if (!send || this.phaseValue !== 'ready') throw new AiError(this.offReason);
    const busy = this.busyReason();
    if (busy) return { kind: 'busy', reason: busy, recent: tailLines(this.term.buffer.active, 10) };

    const buf = this.term.buffer.active;
    const start = this.anchor();
    const prompt = buf.getLine(start.row)?.translateToString(true, 0, start.col) ?? '';
    const promptSeen = this.currentPrompt();
    if (mode2or3(this.modeValue) && promptSeen) this.shellPrompt = promptSeen;
    this.setFresh(null);
    const cmd = trimCommand(command);
    const mode = this.modeValue ?? 'quiet';
    const input = mode === 'marker' ? markerInput(cmd, this.token, this.statusVar) : mode === 'hook' ? hookGroupInput(cmd) : hookInput(cmd);
    const multi = mode === 'marker' ? tailOnOwnLine(cmd) : cmd.includes('\n');
    const typed = input.replace(/\r$/, '');
    const echo = multi ? 0 : echoRows(start.col, typed, this.term.cols);
    const run = this.nextRun++;
    const running: Running = {
      run,
      start,
      exec: null,
      echo,
      prompt,
      done: deferred(),
      quietTimer: null,
      log: null,
      promptSeen,
      interrupted: false,
    };
    const earlier = this.unseenOwnerCommands();
    // 钩子模式的多行命令包成了一组，shell 当一条执行
    const enters = mode === 'hook' && multi ? 1 : input.split('\r').length - 1;
    // 命令记录：钩子模式由提示符标记记（一次敲进去的几条命令也分得开），另两档在这里记、结束时一起收
    if (mode === 'hook') this.submit('ai', cmd, this.anchor(), echo, enters);
    else running.log = this.addEntry({ by: 'ai', text: cmd, line: this.anchor(), echo });
    this.running = running;
    if (mode === 'hook') this.atPrompt = false;
    send(input);
    onSent?.();
    if (mode === 'quiet') this.armQuiet(running);
    return earlier.length > 0 ? { kind: 'started', run, earlier } : { kind: 'started', run };
  }

  /**
   * 等编号为 run 的那次执行结束，或到 timeoutMs（不大于 0 时不等）。可以重复调，也可以在恢复出来的状态机上接着调：
   * 还在跑就等；已经结束、是最近一次的就直接给结果；编号对不上抛 AiError。
   * 到时限返回 running（到目前为止的输出），命令继续算在跑
   */
  async runWait(run: number, timeoutMs: number, signal?: AbortSignal): Promise<RunResult> {
    this.ensureLive();
    const r = this.running;
    if (!r || r.run !== run) return this.finished(run);
    if (timeoutMs > 0) {
      let timer: unknown = null;
      let onAbort: () => void = () => {};
      const timeout = new Promise<'timeout'>((res) => {
        timer = this.clock.setTimeout(() => res('timeout'), timeoutMs);
      });
      // 调用作废了就不再等（命令已经发出去了，照常跑完）
      const aborted = new Promise<'aborted'>((res) => {
        onAbort = () => res('aborted');
        if (signal?.aborted) onAbort();
        else signal?.addEventListener('abort', onAbort, { once: true });
      });
      try {
        const result = await Promise.race([r.done.promise, timeout, aborted]);
        if (result === 'aborted') throw new AiCancelled();
        if (result !== 'timeout') {
          this.markSeen();
          return { kind: 'done', ...result };
        }
      } finally {
        this.clock.clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      }
    }
    await this.flush();
    this.ensureLive();
    const { from, scrolledOut } = this.outputStart(r);
    const end = this.cursor();
    this.markSeen();
    return { kind: 'running', output: extractLines(this.term.buffer.active, from, end), scrolledOut };
  }

  /** 最后 lines 行。waitMs > 0 时先等这么久（AI 命令提前结束就不再等） */
  async read(lines: number, waitMs: number): Promise<string[]> {
    const { lines: all } = await this.readText({ since: false, waitMs, markSeen: true });
    return all.slice(-lines);
  }

  /**
   * read_terminal 的新读法：since 为 true 时取 AI 上次读取或执行命令之后新出现的内容（含所有者敲的命令），
   * 否则取整个缓冲区。markSeen 为 true 时把“上次读到哪里”挪到现在（按关键字查找不挪：AI 没看全）。
   * 上次的位置已滚出缓冲区时从最上面取，scrolledOut 为 true
   */
  async readText(opts: { since: boolean; waitMs: number; markSeen: boolean }): Promise<{ lines: string[]; scrolledOut: boolean }> {
    this.ensureLive();
    await this.waitOutput(opts.waitMs);
    await this.flush();
    this.ensureLive();
    const buf = this.term.buffer.active;
    let from: BufferPos = { row: 0, col: 0 };
    let scrolledOut = false;
    if (opts.since && this.seen) {
      const row = this.rowOf(this.seen);
      if (row < 0) scrolledOut = true;
      else from = { row, col: this.seen.col };
    }
    const last = buf.length - 1;
    const lines = extractLines(buf, from, { row: last, col: buf.getLine(last)?.length ?? 0 });
    if (opts.markSeen) this.markSeen();
    return { lines, scrolledOut };
  }

  /**
   * AI 送一段文字或按键。和所有者敲字一样算进“有未发送的输入”；在提示符后面按的回车，这条命令记成 AI 执行的。
   * signal 同 run：作废了就不再写
   */
  async input(bytes: string, signal?: AbortSignal): Promise<void> {
    await this.writable(false);
    if (signal?.aborted) throw new AiCancelled();
    const send = this.send;
    if (!send) throw new AiError(this.offReason);
    this.track(bytes, 'ai');
    send(bytes);
  }

  /** 命令记录，最旧的在前。调用后算作已告知 AI，之后 run_command 不再提醒这些命令 */
  async listCommands(): Promise<CommandInfo[]> {
    this.ensureLive();
    await this.flush();
    this.noticed = this.nextId - 1;
    return this.log.map((e) => this.infoOf(e));
  }

  /** 一条命令的输出；编号不在记录里返回 null。还在运行的取到目前为止 */
  async commandOutput(id: number): Promise<CommandOutput | null> {
    this.ensureLive();
    await this.flush();
    const e = this.log.find((x) => x.id === id);
    if (!e) return null;
    return { info: this.infoOf(e), ...this.outputOf(e) };
  }

  // ---------- 内部 ----------

  private ensureLive(): void {
    if (this.moved) throw new AiMoved();
    if (this.disposed) throw new AiError(this.disposed);
  }

  /**
   * 写之前：等钩子装好（flush 为 true 时再等 xterm 把收到的输出解析完），冻结着就等解冻再来一遍。
   * 兑现之后到写入之间不能再 await，免得中途又冻结
   */
  private async writable(flush: boolean): Promise<void> {
    for (;;) {
      await this.whenReady();
      if (flush) await this.flush();
      const f = this.frozen;
      if (!f) break;
      await f.promise;
    }
    this.ensureLive();
  }

  /** read_terminal 的 wait_seconds：等这么久，AI 命令提前结束、搬走了就不再等 */
  private async waitOutput(waitMs: number): Promise<void> {
    if (waitMs <= 0) return;
    const r = this.running;
    let timer: unknown = null;
    let wake!: () => void;
    const left = new Promise<void>((res) => (wake = res));
    this.leaveWaiters.add(wake);
    await Promise.race([
      new Promise<void>((res) => {
        timer = this.clock.setTimeout(res, waitMs);
      }),
      r ? r.done.promise.then(() => {}, () => {}) : new Promise<void>(() => {}),
      left,
    ]);
    this.clock.clearTimeout(timer);
    this.leaveWaiters.delete(wake);
  }

  /** runWait 要的那次执行已经不在跑了：是最近结束的那次就给结果 */
  private finished(run: number): RunResult {
    const d = this.lastDone;
    if (d && d.run === run) {
      this.markSeen();
      return { kind: 'done', exitCode: d.exitCode, output: [...d.output], scrolledOut: d.scrolledOut };
    }
    // 断开时等着的请求拿断开的原因当答复，晚到的也一样
    if (this.phaseValue === 'off' && !this.adopting) throw new AiError(this.offReason);
    throw new AiError('无法获取该命令的执行结果');
  }

  /** AI 看过终端了：since 从这里算起，之前的命令记录不再提醒 */
  private markSeen(): void {
    disposeAnchor(this.seen);
    this.seen = this.anchor();
    this.noticed = this.nextId - 1;
  }

  /** 等 xterm 把已经收到的输出都解析完，光标位置、缓冲区才是最新的 */
  private flush(): Promise<void> {
    // 搬走以后原来的终端随时会被销毁，销毁了的终端不再回调
    if (this.disposed || this.moved) return Promise.resolve();
    return new Promise((r) => this.term.write('', r));
  }

  private cursor(): BufferPos {
    const buf = this.term.buffer.active;
    return { row: buf.baseY + buf.cursorY, col: buf.cursorX };
  }

  private anchor(): Anchor {
    return this.anchorAt(this.cursor());
  }

  /** 缓冲区里某个位置的锚点（marker 按和光标所在行的距离建） */
  private anchorAt(pos: BufferPos): Anchor {
    const buf = this.term.buffer.active;
    // 备用屏幕上不建 marker，只记行号：xterm 6 会把 marker 建在备用缓冲区上，程序一退出备用屏幕就随缓冲区清掉
    //（2026-12-10 实测）
    const marker = buf.type === 'normal' ? this.term.registerMarker(pos.row - (buf.baseY + buf.cursorY)) : undefined;
    return { marker, ...pos };
  }

  /** 锚点现在的位置；已经滚出缓冲区返回 null */
  private posOf(a: Anchor): BufferPos | null {
    const row = this.rowOf(a);
    return row < 0 ? null : { row, col: a.col };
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
    if (this.phaseValue !== 'ready' && !this.adopting) return;
    if (m.event === 'P') {
      // 后来才装上的钩子（安装超时后迟到的 P）也认：从这时起按钩子判断
      this.modeValue = 'hook';
      this.atPrompt = true;
      this.draft = false;
      if (this.running) this.complete(this.running, exitCodeOf(m.param), true);
      this.logPrompt(exitCodeOf(m.param));
    } else if (m.event === 'C') {
      this.atPrompt = false;
      if (this.running && !this.running.exec) this.running.exec = this.anchor();
      this.logExec();
    } else if (m.event === 'D') {
      if (this.running) {
        this.complete(this.running, exitCodeOf(m.param), false);
        // 结束标记是那句 printf 打的，shell 接下来显示提示符：从这里画起
        if (this.modeValue === 'marker') this.setFresh(this.anchor());
      }
    }
  }

  // ---------- 第 2、3 档认提示符 ----------

  /** 光标前面的文字（promptText 处理过）。第 2 档刚收到结束标记时，从标记的位置算起（前面是命令的输出） */
  private currentPrompt(): string {
    const cur = this.cursor();
    const f = this.fresh;
    const from = f && f !== 'line' ? this.posOf(f) : null;
    const col = from && from.row === cur.row && from.col <= cur.col ? from.col : 0;
    return promptText(this.term.buffer.active.getLine(cur.row)?.translateToString(true, col, cur.col) ?? '');
  }

  /** 第 2、3 档：光标是不是停在 shell 的提示符上（说明见 shellPrompt、fresh） */
  private atShellPrompt(): boolean {
    if (this.fresh) return true;
    const cur = this.currentPrompt();
    return this.shellPrompt !== null ? samePrompt(cur, this.shellPrompt) : looksLikePrompt(cur);
  }

  private setFresh(f: Anchor | 'line' | null): void {
    if (this.fresh && this.fresh !== 'line') disposeAnchor(this.fresh);
    this.fresh = f;
  }

  /**
   * 提示符标记到达时输出的终点。zsh 在显示提示符前（precmd 之前）先输出 PROMPT_SP：输出没以换行结尾时，
   * 在行尾补一个反白的 % 并折到下一行。这时光标在折出来的空行开头，输出的最后一行末尾多了那个 %（root 是 #）
   */
  private promptEnd(fromRow: number): { end: BufferPos; stripMark: boolean } {
    const end = this.cursor();
    const line = this.term.buffer.active.getLine(end.row);
    if (end.row > fromRow && line?.isWrapped && line.translateToString(true, 0, end.col).trim() === '') {
      return { end: { row: end.row - 1, col: this.term.cols }, stripMark: true };
    }
    return { end, stripMark: false };
  }

  /** 命令结束：就在标记到达的这一刻取输出（这时之前的输出都已进了缓冲区，之后的还没进） */
  private complete(r: Running, exitCode: number | null, prompt: boolean): void {
    const { from, scrolledOut } = this.outputStart(r);
    const { end, stripMark } = prompt ? this.promptEnd(from.row) : { end: this.cursor(), stripMark: false };
    const output = extractLines(this.term.buffer.active, from, end);
    if (stripMark && output.length > 0) output[output.length - 1] = output[output.length - 1]!.replace(/[%#]$/, '');
    if (r.log) this.closeEntry(r.log, exitCode, end, stripMark);
    this.finish(r, { exitCode, output, scrolledOut });
  }

  private finish(r: Running, result: { exitCode: number | null; output: string[]; scrolledOut: boolean }): void {
    this.clock.clearTimeout(r.quietTimer);
    disposeAnchor(r.start);
    disposeAnchor(r.exec);
    if (this.running === r) this.running = null;
    // 不管有没有人在等都留着：搬家途中结束的，调用方到新位置再来取
    this.lastDone = { run: r.run, exitCode: result.exitCode, output: [...result.output], scrolledOut: result.scrolledOut };
    r.done.resolve(result);
  }

  private armQuiet(r: Running): void {
    this.clock.clearTimeout(r.quietTimer);
    r.quietTimer = this.clock.setTimeout(() => void this.quietDone(r), AI_TIMING.quietDone);
  }

  /**
   * 按安静判断：输出停了 1.5 秒算结束，退出码未知。最后那行要是和起点的提示符一样，是新显示的提示符，不算输出。
   * 逐条标记模式按过 Ctrl+C 的（interrupted）：光标得停在和发命令时一样的提示符上才算结束，不然接着等
   */
  private async quietDone(r: Running): Promise<void> {
    await this.flush();
    if (this.running !== r || this.disposed) return;
    const buf = this.term.buffer.active;
    const { from, scrolledOut } = this.outputStart(r);
    let end = this.cursor();
    const current = buf.getLine(end.row)?.translateToString(true, 0, end.col) ?? '';
    if (this.modeValue !== 'quiet') {
      const known = r.promptSeen || this.shellPrompt;
      if (buf.type !== 'normal' || !(known ? samePrompt(current, known) : looksLikePrompt(current))) return;
      // 新提示符那一行不算输出（ksh 的 ^C 和新提示符在同一行，一起去掉）
      end = { row: end.row, col: 0 };
      this.shellPrompt = promptText(current);
    } else if (r.prompt.trim() && current.trim() === r.prompt.trim() && end.row > from.row) end = { row: end.row, col: 0 };
    if (r.log) this.closeEntry(r.log, null, end, false);
    this.finish(r, { exitCode: null, output: extractLines(buf, from, end), scrolledOut });
  }

  /**
   * 按键怎么影响“忙不忙”。AI 命令在跑、或钩子模式下有命令在跑时，敲的字是给那个程序的，不算。
   * 钩子模式下顺带记命令：提示符后面第一次有输入时记下命令文字的起点，回车时记一条命令（by 是按回车的一方）
   */
  private track(text: string, by: CommandBy): void {
    // 焦点、鼠标上报不是输入
    if (/^\x1b\[(?:I|O|M[\s\S]{3}|<[\d;]+[mM])$/.test(text)) return;
    // 有人敲字了，shell 不一定还停在提示符上。敲第一个字的时候光标还在提示符后面：先把提示符记下来
    if (this.fresh && !this.running && mode2or3(this.modeValue)) {
      const p = this.currentPrompt();
      if (p) this.shellPrompt = p;
    }
    this.setFresh(null);
    const r = this.running;
    if (r) {
      if (this.modeValue === 'marker' && /[\x03\x1a\x1c]/.test(text) && !r.interrupted) {
        r.interrupted = true;
        this.armQuiet(r);
      }
      return;
    }
    if (this.modeValue === 'hook' && !this.atPrompt) return;
    // 全屏程序（vim、top）里敲的字是给它的，不是没发出的命令：不然按 q 退出 top 以后一直算“有尚未发送的输入”
    if (this.term.buffer.active.type === 'alternate') return;
    const hook = this.modeValue === 'hook';
    // Ctrl-C、Ctrl-U：丢掉这一行
    if (!text.includes('\r') && /[\x03\x15]/.test(text)) {
      this.draft = false;
      if (hook) this.resetLineStart();
      return;
    }
    if (hook && !this.lineStart) this.captureLineStart();
    if (text.includes('\r')) {
      this.draft = false;
      if (hook) {
        this.atPrompt = false;
        this.submit(by, null, null, 0, text.split('\r').length - 1);
      }
      return;
    }
    this.draft = true;
  }

  // ---------- 命令记录 ----------

  private resetLineStart(): void {
    disposeAnchor(this.lineStart);
    this.lineStart = null;
  }

  /** 提示符后面第一次有输入：这时回显还没回来，光标就在提示符后面 */
  private captureLineStart(): void {
    const a = this.anchor();
    this.lineStart = a;
    this.promptText = this.term.buffer.active.getLine(a.row)?.translateToString(true, 0, a.col) ?? '';
  }

  private addEntry(p: { by: CommandBy; text: string | null; line: Anchor | null; echo: number; promptFrom?: Anchor | null }): Logged {
    const e: Logged = {
      id: this.nextId++,
      by: p.by,
      text: p.text,
      resolved: null,
      startedAt: this.now(),
      endedAt: null,
      exitCode: null,
      state: 'running',
      line: p.line,
      promptFrom: p.promptFrom ?? null,
      exec: null,
      end: null,
      stripMark: false,
      echo: p.echo,
    };
    this.log.push(e);
    while (this.log.length > COMMAND_LOG_MAX) disposeEntry(this.log.shift()!);
    return e;
  }

  /** 钩子模式下按了回车（所有者、AI 的 send_input，或 run_command）：记一条，等 C 或下一个 P */
  private submit(by: CommandBy, text: string | null, line: Anchor | null, echo: number, enters: number): void {
    // 上一条没等到提示符标记就又回车了（不该发生）：当它结束在这里
    if (this.open) this.closeEntry(this.open, null, this.cursor(), false);
    const start = line ?? this.lineStart;
    if (line) disposeAnchor(this.lineStart);
    this.lineStart = null;
    this.open = this.addEntry({ by, text, line: start, echo });
    this.extra = enters > 1 ? { by, left: enters - 1 } : null;
  }

  /** C 标记：命令开始执行。没有回车就开始的（一次敲进去的第二条起、上一条运行时提前敲的）另记一条 */
  private logExec(): void {
    let e = this.open;
    if (!e || e.exec) {
      if (e) this.closeEntry(e, null, this.cursor(), false);
      let by: CommandBy = 'owner';
      if (this.extra && this.extra.left > 0) {
        by = this.extra.by;
        this.extra.left--;
      }
      const promptFrom = this.promptMark ? this.anchorAt(this.posOf(this.promptMark) ?? this.cursor()) : null;
      e = this.addEntry({ by, text: null, line: null, echo: 0, promptFrom });
      this.open = e;
    }
    e.exec = this.anchor();
    if (e.text === null) e.resolved = this.commandText(e);
  }

  /**
   * P 标记：上一条命令结束（参数是它的退出码），新的提示符要显示了。
   * 没有 C 的 shell（bash 4.4 以前）回车后直接等到 P：命令文字是起点那一行，是空的（空回车）就不算一条命令
   */
  private logPrompt(exitCode: number | null): void {
    const e = this.open;
    this.open = null;
    if (e) {
      if (!e.exec && e.text === null) e.resolved = this.commandText(e);
      // 有 C 的说明命令确实执行了，文字取不到也留着
      if (!e.exec && e.text === null && !e.resolved) this.removeEntry(e);
      else {
        const start = e.exec ?? e.line ?? e.promptFrom;
        const { end, stripMark } = this.promptEnd((start && this.posOf(start)?.row) ?? 0);
        this.closeEntry(e, exitCode, end, stripMark);
      }
    }
    disposeAnchor(this.promptMark);
    this.promptMark = this.anchor();
    this.resetLineStart();
  }

  private closeEntry(e: Logged, exitCode: number | null, end: BufferPos, stripMark: boolean, state: CommandState = 'done'): void {
    if (e.state !== 'running') return;
    e.state = state;
    e.exitCode = exitCode;
    e.endedAt = this.now();
    e.end = this.anchorAt(end);
    e.stripMark = stripMark;
    if (this.open === e) this.open = null;
  }

  private removeEntry(e: Logged): void {
    disposeEntry(e);
    this.log = this.log.filter((x) => x !== e);
    // 最后一条被撤掉时编号收回，免得编号无故跳号
    if (e.id === this.nextId - 1) this.nextId--;
  }

  /** 连接断了：没结束的命令都记成「连接断开」 */
  private loseOpen(): void {
    const end = this.cursor();
    for (const e of this.log) if (e.state === 'running') this.closeEntry(e, null, end, false, 'lost');
    this.open = null;
    this.extra = null;
    this.resetLineStart();
    disposeAnchor(this.promptMark);
    this.promptMark = null;
  }

  /**
   * 命令文字。AI 的用原文；所有者的从缓冲区取：从起点取到 C 标记（多行命令连续行提示符一起），
   * 没有 C 时只取起点那一行；没有起点时从提示符开始取，去掉提示符。取过的存下来，之后滚出缓冲区也还在
   */
  private commandText(e: Logged): string {
    if (e.text !== null) return e.text;
    if (e.resolved !== null) return e.resolved;
    const start = e.line ?? e.promptFrom;
    const from = start ? this.posOf(start) : null;
    if (!from) return '';
    const to = (e.exec && this.posOf(e.exec)) || this.cursor();
    const lines = extractLines(this.term.buffer.active, from, to);
    if (!e.line && lines.length > 0 && this.promptText.trim() && lines[0]!.startsWith(this.promptText.trimEnd())) {
      lines[0] = lines[0]!.slice(this.promptText.trimEnd().length);
    }
    const text = (e.exec ? lines : lines.slice(0, 1)).join('\n').trim();
    return text;
  }

  /** 输出：有 C 从 C 取；AI 的单行命令跳过回显；所有者没有 C 的去掉第一行（命令本身）。还没结束的取到光标 */
  private outputOf(e: Logged): { output: string[]; scrolledOut: boolean; gone: boolean } {
    const gone = { output: [], scrolledOut: false, gone: true };
    const end = e.end ? this.posOf(e.end) : this.cursor();
    if (!end) return gone;
    const top = { row: 0, col: 0 };
    let from: BufferPos;
    let scrolledOut = false;
    let skipFirst = false;
    if (e.exec) {
      const p = this.posOf(e.exec);
      from = p ?? top;
      scrolledOut = !p;
    } else if (e.line) {
      const p = this.posOf(e.line);
      if (!p) {
        from = top;
        scrolledOut = true;
      } else if (e.text !== null) from = e.echo > 0 ? { row: p.row + e.echo, col: 0 } : p;
      else {
        from = p;
        skipFirst = true;
      }
    } else return gone;
    let output = extractLines(this.term.buffer.active, from, end);
    if (skipFirst) output = output.slice(1);
    if (e.stripMark && output.length > 0) output[output.length - 1] = output[output.length - 1]!.replace(/[%#]$/, '');
    return { output, scrolledOut, gone: false };
  }

  private infoOf(e: Logged): CommandInfo {
    return {
      id: e.id,
      by: e.by,
      command: this.commandText(e),
      startedAt: e.startedAt,
      endedAt: e.endedAt,
      exitCode: e.exitCode,
      state: e.state,
    };
  }

  /** 所有者执行的、还没告诉过 AI 的命令 */
  private unseenOwnerCommands(): CommandInfo[] {
    return this.log.filter((e) => e.by === 'owner' && e.id > this.noticed).map((e) => this.infoOf(e));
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
    this.heldBytes = 0;
    this.scanner = new MarkerScanner(this.token);
    this.windowTimer = this.clock.setTimeout(() => this.abortWindow('quiet'), AI_TIMING.markerWait);
    this.send(probeLine(this.token));
  }

  /**
   * 新攒进来一块：只在这一块里接着找标记（之前的已经找过）。攒着的超过 HELD_MAX 就和超时一样放弃：
   * 登录后一直大量输出时（恶意服务器也可以这样），不能无限攒在内存里
   */
  private scanHeld(chunk: Uint8Array): void {
    const marks = this.scanner?.feed(chunk) ?? [];
    for (const m of marks) {
      if (this.phaseValue === 'probing' && m.event === 'S') {
        this.shellPath = m.param;
        const profile = shellProfile(m.param);
        this.statusVar = profile.statusVar;
        if (!profile.install) {
          this.endWindow(m.end, 'marker');
          return;
        }
        this.phaseValue = 'installing';
        this.clock.clearTimeout(this.windowTimer);
        // S 回来了说明 printf 能用：钩子装不上也能逐条标记
        this.windowTimer = this.clock.setTimeout(() => this.abortWindow('marker'), AI_TIMING.markerWait);
        this.send?.(installLine(this.token));
      } else if (this.phaseValue === 'installing' && (m.event === 'P' || m.event === 'N')) {
        this.endWindow(m.end, m.event === 'P' ? 'hook' : 'marker');
        return;
      }
    }
    if (this.heldBytes > HELD_MAX) this.abortWindow(this.phaseValue === 'installing' ? 'marker' : 'quiet');
  }

  /**
   * 等到了标记：攒着的（我们那两行的回显）丢掉，清掉旧提示符所在的行，标记之后的（新提示符）照常显示。
   * end 是标记之后的位置，从窗口里攒的第一个字节算起
   */
  private endWindow(end: number, mode: AiShellMode): void {
    this.clock.clearTimeout(this.windowTimer);
    const bytes = concat(this.held);
    this.held = [];
    this.heldBytes = 0;
    this.scanner = null;
    this.term.write('\r\x1b[2K');
    if (end < bytes.length) this.term.write(bytes.slice(end));
    // shell 回应了探测、安装行，接下来显示的是提示符（上面清掉了旧的那一行，新提示符从行首画）。
    // 放在 becomeReady 之前：那里补发攒着的按键时会清掉它
    if (mode === 'marker') this.setFresh('line');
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
    this.heldBytes = 0;
    this.scanner = null;
  }

  private becomeReady(mode: AiShellMode): void {
    this.phaseValue = 'ready';
    this.modeValue = mode;
    this.atPrompt = false;
    this.draft = false;
    // read_terminal 的 since 第一次从这里算起：登录时的欢迎信息之类不算新内容
    this.seen ??= this.anchor();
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
      disposeAnchor(r.start);
      disposeAnchor(r.exec);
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

  // ---------- 导出、恢复 ----------

  /** 导出一个位置（说明见 AiPos） */
  private posState(a: Anchor | null): AiPos | null {
    if (!a) return null;
    const last = this.term.buffer.normal.length - 1;
    if (a.marker) return a.marker.isDisposed ? 'gone' : { up: last - a.marker.line, col: a.col };
    if (a.pending) return { up: last - a.row, col: a.col };
    return a.row < 0 ? 'gone' : { row: a.row, col: a.col };
  }

  /** 在新终端里重新标上一个位置 */
  private anchorFrom(p: AiPos | null): Anchor | null {
    if (p === null) return null;
    if (p === 'gone') return { marker: undefined, row: -1, col: 0 };
    if (!('up' in p)) return { marker: undefined, row: p.row, col: p.col };
    const normal = this.term.buffer.normal;
    const row = normal.length - 1 - p.up;
    if (row < 0) return { marker: undefined, row: -1, col: p.col };
    if (this.term.buffer.active.type === 'normal') {
      return { marker: this.term.registerMarker(row - (normal.baseY + normal.cursorY)), row, col: p.col };
    }
    const a: Anchor = { marker: undefined, row, col: p.col, pending: true };
    this.pendingAnchors.push(a);
    return a;
  }

  private load(s: AiShellState): void {
    this.adopting = s.phase === 'ready';
    this.modeValue = s.mode;
    this.statusVar = s.statusVar;
    this.shellPath = s.shellPath;
    this.atPrompt = s.atPrompt;
    this.draft = s.draft;
    this.nextId = s.nextId;
    this.noticed = s.noticed;
    this.promptText = s.promptText;
    this.extra = s.extra ? { ...s.extra } : null;
    this.log = s.log.map((e) => ({
      id: e.id,
      by: e.by,
      text: e.text,
      resolved: e.resolved,
      startedAt: e.startedAt,
      endedAt: e.endedAt,
      exitCode: e.exitCode,
      state: e.state,
      line: this.anchorFrom(e.line),
      promptFrom: this.anchorFrom(e.promptFrom),
      exec: this.anchorFrom(e.exec),
      end: this.anchorFrom(e.end),
      stripMark: e.stripMark,
      echo: e.echo,
    }));
    const entry = (id: number | null) => (id === null ? null : (this.log.find((e) => e.id === id) ?? null));
    this.open = entry(s.open);
    this.promptMark = this.anchorFrom(s.promptMark);
    this.lineStart = this.anchorFrom(s.lineStart);
    this.seen = this.anchorFrom(s.seen);
    this.nextRun = s.nextRun;
    this.lastDone = s.lastDone ? { ...s.lastDone, output: [...s.lastDone.output] } : null;
    const r = s.running;
    if (r) {
      this.running = {
        run: r.run,
        start: this.anchorFrom(r.start) ?? { marker: undefined, row: -1, col: 0 },
        exec: this.anchorFrom(r.exec),
        echo: r.echo,
        prompt: r.prompt,
        done: deferred(),
        quietTimer: null,
        log: entry(r.log),
        promptSeen: typeof r.promptSeen === 'string' ? r.promptSeen : '',
        interrupted: r.interrupted === true,
      };
    }
    this.shellPrompt = typeof s.shellPrompt === 'string' ? s.shellPrompt : null;
    this.fresh = s.fresh === 'line' ? 'line' : this.anchorFrom(s.fresh ?? null);
    if (this.pendingAnchors.length > 0) {
      // 程序退出备用屏幕的那一刻（解析到一半，后面的输出还没写）把普通缓冲区里的位置标上
      this.bufferWatch = this.term.buffer.onBufferChange((buf) => {
        if (buf.type !== 'normal') return;
        const base = buf.baseY + buf.cursorY;
        for (const a of this.pendingAnchors) {
          if (!a.pending) continue;
          a.marker = this.term.registerMarker(a.row - base);
          a.pending = false;
        }
        this.pendingAnchors = [];
        this.bufferWatch?.dispose();
        this.bufferWatch = null;
      });
    }
  }

  /** 导出之后：本对象作废，等着的以 AiMoved 结束 */
  private leave(): void {
    this.moved = true;
    const frozen = this.frozen;
    this.frozen = null;
    frozen?.reject(new AiMoved());
    this.adopting = false;
    this.clearTimers();
    this.send = null;
    this.osc?.dispose();
    this.osc = null;
    this.bufferWatch?.dispose();
    this.bufferWatch = null;
    const r = this.running;
    this.running = null;
    if (r) {
      this.clock.clearTimeout(r.quietTimer);
      r.done.reject(new AiMoved());
    }
    const wait = this.readyWait;
    this.readyWait = deferred<void>();
    wait.reject(new AiMoved());
    for (const wake of this.leaveWaiters) wake();
    this.leaveWaiters.clear();
  }
}

/** 第 2、3 档：没有钩子，靠认提示符判断忙不忙 */
function mode2or3(mode: AiShellMode | null): boolean {
  return mode === 'marker' || mode === 'quiet';
}

function disposeAnchor(a: Anchor | null): void {
  a?.marker?.dispose();
  // 还没标上的不再标
  if (a?.pending) a.pending = false;
}

function disposeEntry(e: Logged): void {
  for (const a of [e.line, e.promptFrom, e.exec, e.end]) disposeAnchor(a);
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
