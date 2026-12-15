import type { AiChannelPlatform, AiReply, AiRequest, AuthConfig, SshBackend } from '../types';
import {
  AiCancelled,
  AiError,
  COMMAND_LOG_MAX,
  realClock,
  type AiClock,
  type AiShell,
  type AiShellMode,
  type BusyReason,
  type CommandBy,
  type CommandInfo,
  type CommandOutput,
} from './ai-shell';
import { isAiAllowed, withFolderAllowed, withServerAllowed } from './ai-allow';
import { aiLogStore, aiSettingsStore, appendAiLog, type AiLogData, type AiLogKind, type AiSettings } from './ai-store';
import { connectStatusOf, connectStatusStore, type ConnectStatus, type ConnectStatusData } from './connect-status';
import { formatAgo } from './format';
import { getFolder, hostsStore, type HostsData, type ServerRecord } from './hosts-store';
import { pushHistory } from './history-store';
import type { OpenSessionOptions, SessionInfo, WorkspaceSnapshot } from './session-manager';
import { Store } from './store';
import type { VersionedStore } from './versioned-store';

// AI 接入的控制器（docs/specs/ai-channel.md）：收平台转来的请求，过闸门（总开关、逐台开关、每台首次确认），
// 开 / 复用 AI 标签页，交给 core/ai-shell.ts 跑命令，把结果拼成紧凑的文字交回去，记操作记录。
// 只在主窗口建一个（App 里接）；平台没有 aiChannel（网页端）时不建，界面也不显示入口。

// ---------- 交给 AI 的文字 ----------

export const AI_MESSAGES = {
  notFound: '未找到该服务器，或该服务器未允许 AI 使用。请调用 list_servers 查看可用的服务器',
  rejected: '用户已拒绝 AI 使用该服务器',
  confirmPending: '正在等待用户在 EverShell 中确认，请稍后重试',
  connectPending: '正在等待用户在 EverShell 中完成连接确认，请稍后重试',
  cancelled: '用户取消了连接',
  noTab: '该服务器没有打开的 AI 标签页，请先调用 run_command',
  notConnected: 'AI 标签页未连接，请调用 run_command 重新连接',
  stopped: '用户已停止 AI 使用该会话',
  tabClosed: '用户已关闭该 AI 标签页',
  ended: 'AI 已结束使用该会话',
  disabled: 'EverShell 未开启 AI 接入',
  turnedOff: '用户已关闭 AI 接入',
  noServers: '没有允许 AI 使用的服务器',
  empty: '[终端中暂无内容]',
  nothingNew: '[自上次读取以来暂无新内容]',
  sent: '已发送',
  closed: '已结束使用，连接已断开',
  badRemotePath: '远程路径须为绝对路径，或以 ~/ 开头',
  noFileSupport: '当前平台不支持文件操作',
} as const;

export const OUTPUT_LIMITS = { lines: 200, bytes: 16 * 1024, head: 50, tail: 150, lineChars: 2000 };

const utf8 = new TextEncoder();
const byteLength = (lines: readonly string[]) => utf8.encode(lines.join('\n')).length;

/**
 * 输出截断：超过 200 行或 16 KB 时留头 50 行、尾 150 行，中间写「[已省略 N 行]」；单行超过 2000 个字符的截断加「…」。
 * 字节数仍然超出时头尾按比例一起再减，保证不超过 16 KB（省略那一行不算）
 */
export function truncateOutput(lines: readonly string[]): string[] {
  const L = OUTPUT_LIMITS;
  const clipped = lines.map((l) => {
    if (l.length <= L.lineChars) return l;
    const chars = Array.from(l);
    return chars.length <= L.lineChars ? l : `${chars.slice(0, L.lineChars).join('')}…`;
  });
  if (clipped.length <= L.lines && byteLength(clipped) <= L.bytes) return clipped;
  const n = clipped.length;
  let head = Math.min(L.head, n);
  let tail = Math.min(L.tail, n - head);
  const pick = () => [...clipped.slice(0, head), ...clipped.slice(n - tail)];
  for (;;) {
    const size = byteLength(pick());
    if (size <= L.bytes || head + tail === 0) break;
    const total = head + tail;
    const next = Math.min(total - 1, Math.floor((total * L.bytes) / size));
    const nextHead = Math.floor((next * head) / total);
    head = nextHead;
    tail = next - nextHead;
  }
  const omitted = n - head - tail;
  return omitted > 0 ? [...clipped.slice(0, head), `[已省略 ${omitted} 行]`, ...clipped.slice(n - tail)] : pick();
}

const SCROLLED_OUT = '[更早的输出已滚出缓冲区]';

/** run_command 结束：第一行 `[exit 码]`（不知道写 ?），后面是输出 */
export function formatRunResult(exitCode: number | null, output: readonly string[], scrolledOut = false): string {
  const head = `[exit ${exitCode ?? '?'}]`;
  return [head, ...(scrolledOut ? [SCROLLED_OUT] : []), ...truncateOutput(output)].join('\n');
}

/** run_command 到了时限还没结束 */
export function formatRunning(seconds: number, output: readonly string[], scrolledOut = false): string {
  const head = `[仍在运行，已等待 ${seconds} 秒。可用 read_terminal 查看后续输出，用 send_input 发送按键]`;
  return [head, ...(scrolledOut ? [SCROLLED_OUT] : []), ...truncateOutput(output)].join('\n');
}

export function formatBusy(reason: BusyReason, recent: readonly string[]): string {
  return [`终端正忙：${reason}。最近的终端内容：`, ...truncateOutput(recent)].join('\n');
}

// ---------- 命令记录、只读新内容、查找 ----------

/** 命令文字放进一行：换行换成空格，超长截断 */
function oneLine(s: string, max: number): string {
  const flat = s.replace(/[\t\r\n]+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= max ? flat : `${chars.slice(0, max).join('')}…`;
}

const pad2 = (n: number) => String(n).padStart(2, '0');

/** 本机时间 时:分:秒 */
export function clockTime(ms: number): string {
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

/** 耗时：不到 1 分钟写到 0.1 秒 */
export function formatDuration(ms: number): string {
  const s = Math.max(0, ms) / 1000;
  if (s < 60) return `${Math.round(s * 10) / 10} 秒`;
  const m = Math.floor(s / 60);
  if (m < 60) return `${m} 分 ${Math.floor(s % 60)} 秒`;
  return `${Math.floor(m / 60)} 小时 ${m % 60} 分`;
}

const BY_LABEL: Record<CommandBy, string> = { owner: '用户', ai: 'AI' };

function exitLabel(c: CommandInfo): string {
  if (c.state === 'running') return '运行中';
  if (c.state === 'lost') return '连接断开';
  return c.exitCode === null ? '?' : String(c.exitCode);
}

/** 第 2、3 档分不出所有者的命令，如实说明 */
const MODE_NOTE: Partial<Record<AiShellMode, string>> = {
  marker: '[该终端的 shell 未装上提示符钩子：只列出 AI 执行的命令，用户手动执行的命令无法区分，可用 read_terminal 查看]',
  quiet: '[该终端无法识别命令的开始和结束：只列出 AI 执行的命令，结束时间按输出停止推测，退出码未知]',
};

export const LIST_COMMANDS_DEFAULT = 20;
export const LIST_COMMANDS_MAX = 100;

/** list_commands：最旧的在前，制表符分隔 */
export function formatCommandList(list: readonly CommandInfo[], mode: AiShellMode | null, limit: number): string {
  const note = mode ? MODE_NOTE[mode] : undefined;
  const shown = list.slice(-limit);
  const head = [
    ...(note ? [note] : []),
    ...(shown.length < list.length ? [`[共 ${list.length} 条，只列出最近 ${shown.length} 条]`] : []),
  ];
  if (shown.length === 0) return [...head, '[暂无命令记录]'].join('\n');
  return [
    ...head,
    'id\t执行者\t开始\t耗时\t退出码\t命令',
    ...shown.map((c) =>
      [
        c.id,
        BY_LABEL[c.by],
        clockTime(c.startedAt),
        c.endedAt === null ? '-' : formatDuration(c.endedAt - c.startedAt),
        exitLabel(c),
        oneLine(c.command, 200) || '-',
      ].join('\t'),
    ),
  ].join('\n');
}

/** read_command_output：第一行写明是哪条、结束了没有，后面是输出（照常截断） */
export function formatCommandOutput(out: CommandOutput): string {
  const c = out.info;
  const state = c.state === 'running' ? '仍在运行' : c.state === 'lost' ? '连接断开，未等到结束' : `exit ${c.exitCode ?? '?'}`;
  const head = `[#${c.id} ${BY_LABEL[c.by]} · ${state}] ${oneLine(c.command, 200)}`;
  if (out.gone) return `${head}\n[该命令的输出已不在终端缓冲区中（已滚出或被清空）]`;
  return [head, ...(out.scrolledOut ? [SCROLLED_OUT] : []), ...truncateOutput(out.output)].join('\n');
}

/** run_command 末尾：这条命令发出之前用户执行过、AI 还不知道的命令。最多列 5 条 */
export function earlierNotice(list: readonly CommandInfo[]): string {
  const shown = list.slice(-5);
  const items = shown.map((c) => `#${c.id} ${oneLine(c.command, 80)}（${c.state === 'done' ? `exit ${c.exitCode ?? '?'}` : exitLabel(c)}）`);
  const more = list.length > shown.length ? `等 ${list.length} 条` : '';
  return `[自上次操作以来，用户在该终端执行了 ${list.length} 条命令：${items.join('、')}${more}。可用 read_command_output 查看输出]`;
}

export const GREP_MAX = 200;
export const GREP_CONTEXT_DEFAULT = 2;
export const GREP_CONTEXT_MAX = 10;

/**
 * 按关键字查找（不区分大小写，按文字匹配，不当正则）：匹配的行写「行号:内容」，前后的行写「行号-内容」，
 * 不相连的几段之间隔一行「--」，和 grep -n -C 一样。行号从查找范围的第一行算起
 */
export function grepLines(lines: readonly string[], query: string, context: number): { out: string[]; matches: number } {
  const q = query.toLowerCase();
  const hits = new Set<number>();
  lines.forEach((l, i) => {
    if (l.toLowerCase().includes(q)) hits.add(i);
  });
  const out: string[] = [];
  let shownTo = -1;
  for (const i of hits) {
    const from = Math.max(0, i - context, shownTo + 1);
    const to = Math.min(lines.length - 1, i + context);
    if (from > to) continue;
    if (shownTo >= 0 && from > shownTo + 1) out.push('--');
    for (let j = from; j <= to; j++) out.push(`${j + 1}${hits.has(j) ? ':' : '-'}${lines[j]}`);
    shownTo = to;
  }
  return { out, matches: hits.size };
}

export function formatGrep(lines: readonly string[], query: string, context: number, scrolledOut: boolean): string {
  const { out, matches } = grepLines(lines, query, context);
  const note = scrolledOut ? [SCROLLED_OUT] : [];
  if (matches === 0) return [...note, `[未找到「${oneLine(query, GREP_MAX)}」]`].join('\n');
  return [...note, `[共 ${matches} 行匹配]`, ...truncateOutput(out)].join('\n');
}

export interface ServerListRow {
  id: string;
  name: string;
  /** 从根到所在文件夹，` / ` 连接；根目录写 - */
  folder: string;
  /** 「上次连接」一列（lastConnectLabel） */
  lastConnect: string;
  aiOpen: boolean;
}

/** 制表符分隔的一格里不能有制表符、换行 */
const cell = (s: string) => s.replace(/[\t\r\n]+/g, ' ');

/**
 * list_servers 的「上次连接」：没有记录写 -；最近一次成功写「成功（3 小时前）」；
 * 最近一次失败写「失败（刚刚）：原因」，连续失败 2 次起写「失败（刚刚，已连续失败 3 次）：原因」
 */
export function lastConnectLabel(status: ConnectStatus | null, now: number): string {
  if (!status) return '-';
  if (status.failAt === null) return status.okAt === null ? '-' : `成功（${formatAgo(status.okAt, now)}）`;
  const ago = formatAgo(status.failAt, now);
  const head = status.fails >= 2 ? `失败（${ago}，已连续失败 ${status.fails} 次）` : `失败（${ago}）`;
  return `${head}：${cell(status.failText)}`;
}

/** run_command 连接失败、这台已连续失败 2 次起：在原因后面另起一行追加 */
export function repeatedFailNotice(fails: number): string {
  return `该服务器已连续 ${fails} 次连接失败。请勿反复重试，以免被服务器的防暴力破解规则封禁；请将情况告知用户。`;
}

/** list_servers：不输出主机地址、端口、用户名、备注 */
export function formatServerList(rows: readonly ServerListRow[]): string {
  if (rows.length === 0) return AI_MESSAGES.noServers;
  return [
    'id\t名称\t文件夹\t上次连接\tAI 标签页',
    ...rows.map((r) => [r.id, cell(r.name), cell(r.folder), cell(r.lastConnect), r.aiOpen ? '已打开' : '-'].join('\t')),
  ].join('\n');
}

/** 文件夹路径：从根到所在文件夹，` / ` 连接；根目录写 - */
export function folderLabel(data: HostsData, parentId: string | null): string {
  const parts: string[] = [];
  let cur = getFolder(data, parentId);
  for (let guard = 0; cur && guard < 50; guard++) {
    parts.unshift(cur.name);
    cur = getFolder(data, cur.parentId);
  }
  return parts.length ? parts.join(' / ') : '-';
}

/** 没删除（自己和所在的文件夹都不在回收站里）的 SSH 服务器 */
function liveSshServers(data: HostsData): ServerRecord[] {
  const memo = new Map<string, boolean>();
  const folderLive = (id: string | null): boolean => {
    if (id === null) return true;
    const known = memo.get(id);
    if (known !== undefined) return known;
    memo.set(id, false);
    const f = getFolder(data, id);
    const ok = !!f && !f.deletedAt && folderLive(f.parentId);
    memo.set(id, ok);
    return ok;
  };
  return data.servers.filter((s) => !s.deletedAt && s.proto === 'ssh' && folderLive(s.parentId));
}

/** AI 能用的服务器：没删除、SSH、没被逐台取消勾选、所在的各级文件夹没被整个取消勾选 */
export function allowedServers(data: HostsData, settings: AiSettings): ServerRecord[] {
  return liveSshServers(data).filter((s) => isAiAllowed(settings, data, s.id));
}

/**
 * 按 server 参数找服务器：先当 id，再按名称精确匹配（去首尾空格）。只在 AI 能用的里面找，
 * 找不到、已删除、未允许的统一回同一句话，不透露它存在；名称重名时列出各项让 AI 改用 id
 */
export function resolveServer(data: HostsData, settings: AiSettings, ref: string): ServerRecord {
  const usable = allowedServers(data, settings);
  const key = ref.trim();
  const byId = usable.find((s) => s.id === key);
  if (byId) return byId;
  const named = usable.filter((s) => s.name.trim() === key);
  if (named.length === 1) return named[0]!;
  if (named.length > 1) {
    const list = named.map((s) => `${s.name}（${folderLabel(data, s.parentId)}）· ${s.id}`);
    throw new AiError([`有 ${named.length} 台服务器名为「${key}」，请改用 id：`, ...list].join('\n'));
  }
  throw new AiError(AI_MESSAGES.notFound);
}

// ---------- 参数检查（args 原样来自 AI，不可信） ----------

type Args = Record<string, unknown>;

function argsOf(raw: unknown): Args {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) throw new AiError('参数格式不正确：应为对象');
  return raw as Args;
}

function stringArg(args: Args, name: string, opts: { required: true; max: number }): string;
function stringArg(args: Args, name: string, opts: { required: false; max: number }): string | undefined;
function stringArg(args: Args, name: string, opts: { required: boolean; max: number }): string | undefined {
  const v = args[name];
  if (v === undefined || v === null) {
    if (opts.required) throw new AiError(`缺少参数 ${name}`);
    return undefined;
  }
  if (typeof v !== 'string') throw new AiError(`参数 ${name} 应为字符串`);
  if (v.length > opts.max) throw new AiError(`参数 ${name} 过长，最多 ${opts.max} 个字符`);
  return v;
}

function numberArg(args: Args, name: string, min: number, max: number, fallback: number, integer = false): number {
  const v = args[name];
  if (v === undefined || v === null) return fallback;
  if (typeof v !== 'number' || !Number.isFinite(v) || v < min || v > max || (integer && !Number.isInteger(v))) {
    throw new AiError(`参数 ${name} 应为 ${min} 到 ${max} 之间的${integer ? '整数' : '数字'}`);
  }
  return v;
}

function boolArg(args: Args, name: string): boolean {
  const v = args[name];
  if (v === undefined || v === null) return false;
  if (typeof v !== 'boolean') throw new AiError(`参数 ${name} 应为 true 或 false`);
  return v;
}

/** send_input 的 key 能取的值，和写进终端的字节 */
export const AI_KEYS: Readonly<Record<string, { bytes: string; label: string }>> = {
  enter: { bytes: '\r', label: '回车' },
  'ctrl-c': { bytes: '\x03', label: 'Ctrl+C' },
  'ctrl-d': { bytes: '\x04', label: 'Ctrl+D' },
  'ctrl-z': { bytes: '\x1a', label: 'Ctrl+Z' },
  tab: { bytes: '\t', label: 'Tab' },
  escape: { bytes: '\x1b', label: 'Esc' },
  up: { bytes: '\x1b[A', label: '上方向键' },
  down: { bytes: '\x1b[B', label: '下方向键' },
  left: { bytes: '\x1b[D', label: '左方向键' },
  right: { bytes: '\x1b[C', label: '右方向键' },
};

export const COMMAND_MAX = 16_000;
export const INPUT_TEXT_MAX = 4000;

/** 命令里不许有控制字符（换行、制表符除外）：按键要走 send_input，免得把 Ctrl-C 之类混在命令里 */
function checkCommand(command: string): string {
  const cmd = command.replace(/\r\n?/g, '\n');
  if (!cmd.trim()) throw new AiError('参数 command 不能为空');
  if (/[\x00-\x08\x0b-\x1f\x7f]/.test(cmd)) throw new AiError('参数 command 不能包含控制字符，如需发送按键，请使用 send_input');
  return cmd;
}

// ---------- 文件工具 ----------

/** 文件工具：远程路径在哪个参数里、操作记录的前缀 */
const FILE_TOOLS = {
  read_file: { pathArg: 'path', label: '读取文件 ' },
  write_file: { pathArg: 'path', label: '写入文件 ' },
  upload_file: { pathArg: 'remote_path', label: '上传文件到 ' },
  download_file: { pathArg: 'remote_path', label: '下载文件 ' },
} as const;

type FileTool = keyof typeof FILE_TOOLS;

/** 文件工具放行：把这条会话在平台后端的编号交还平台，由平台去读写 */
interface FileGrant {
  grant: { session: string };
}

export const REMOTE_PATH_MAX = 4096;

/** 远程路径：绝对路径或以 ~/ 开头，不含 NUL，不超过 4096 个字符。平台还会再查一遍，这里先挡掉明显不对的，免得白弹确认框、白开标签 */
function remotePathArg(args: Args, name: string): string {
  const v = args[name];
  if (typeof v !== 'string' || v.length > REMOTE_PATH_MAX || v.includes('\u0000') || !(v.startsWith('/') || v.startsWith('~/'))) {
    throw new AiError(AI_MESSAGES.badRemotePath);
  }
  return v;
}

/** 客户端名：平台已清理过，这里再清一次控制字符、限长 */
export function cleanClient(client: unknown): string {
  const s = typeof client === 'string' ? client.replace(/[\x00-\x1f\x7f-\x9f​-‏‪-‮⁦-⁩]/g, '').trim() : '';
  const chars = Array.from(s);
  return (chars.length > 64 ? chars.slice(0, 64).join('') : s) || '未知客户端';
}

function errorText(err: unknown): string {
  if (err instanceof Error) return err.message;
  return typeof err === 'string' ? err : String(err);
}

// ---------- 控制器 ----------

/** 首次确认框要显示的东西。client 是对方自报的，当纯文本显示 */
export interface AiConfirmRequest {
  client: string;
  server: { id: string; name: string; host: string; port: number; user: string };
}

/** 由界面提供：弹确认框，返回是否允许。signal 中止表示这次确认作废（总开关关了），弹框要关掉 */
export type AiConfirmPrompt = (request: AiConfirmRequest, signal: AbortSignal) => Promise<boolean>;

export interface AiChannelState {
  /** 正在开 / 关总开关 */
  switching: boolean;
  /** 最近一次开启失败的原因（文案直接给用户看）；成功开启或关闭后清掉 */
  enableError: string | null;
  /** 正在显示的确认（同一时刻只有一个） */
  confirming: AiConfirmRequest | null;
  /** 排着队等确认的服务器数（不含正在显示的） */
  queuedConfirms: number;
}

/** 控制器用到的 AI 终端能力（core/ai-shell.ts）；测试里用替身 */
export type AiShellApi = Pick<AiShell, 'run' | 'read' | 'readText' | 'input' | 'listCommands' | 'commandOutput' | 'mode'>;

/** 控制器要的会话层能力，SessionManager 都有；测试里用替身 */
export interface AiSessionHost {
  subscribe(listener: () => void): () => void;
  getSnapshot(): WorkspaceSnapshot;
  openSession(options: OpenSessionOptions, replaceTabId?: string | null, ai?: { client: string } | null): string;
  aiSessionFor(serverId: string): SessionInfo | null;
  aiShell(id: string): AiShellApi | null;
  clearAi(id: string, reason: string): void;
  endAiSession(id: string, reason: string): void;
  requestReconnect(id: string): Promise<void>;
  /** 会话在平台后端里的编号（SshSession.ref）；平台不提供或没连着时为 null。重连后会变，每次现取 */
  aiSessionRef(id: string): string | null;
}

export interface AiChannelDeps {
  platform: AiChannelPlatform;
  manager: AiSessionHost;
  /**
   * 凑认证信息（App 里是 resolveAuth(server, backend.secrets, dialogs, keyLibrary)）：保存过的直接用，
   * 没选私钥时弹框问人。返回 null 表示人取消了
   */
  authFor(server: ServerRecord): Promise<AuthConfig | null>;
  hosts?: Store<HostsData>;
  settings?: VersionedStore<AiSettings>;
  log?: VersionedStore<AiLogData>;
  /** 每台服务器上次连得怎么样，由 SessionManager 记（core/connect-status.ts） */
  connectStatus?: Store<ConnectStatusData>;
  clock?: AiClock;
  /** 现在的时间（毫秒），算「多久以前」用 */
  now?: () => number;
  /** AI 执行的命令记进命令栏「历史 ▾」（带 AI 标记）；默认写 core/history-store.ts */
  addHistory?: (command: string, target: string) => void;
  /**
   * 要弹确认框时把哪个窗口切到前面（会话总表的 focusFor：这台服务器的 AI 会话在小窗里就切小窗）。
   * 不给时照旧切主窗口（platform.focusMain）
   */
  focusFor?: (serverId: string) => void;
}

/** 等人处理（确认框、连接时的弹框）最多这么久，之后先回「请稍后重试」，弹框留着 */
export const AI_WAIT_MS = 2 * 60 * 1000;
const RUN_TIMEOUT_DEFAULT = 30;
const RUN_TIMEOUT_MAX = 600;
const READ_LINES_DEFAULT = 50;
const READ_LINES_MAX = 500;
const READ_WAIT_MAX = 60;

interface Tracked {
  serverId: string;
  serverName: string;
  started: boolean;
}

interface PendingConfirm {
  promise: Promise<boolean>;
  abort: AbortController;
  /** 正在等这个确认框的请求数。等着的都作废了（AI 取消了调用）就关掉它 */
  waiters: number;
}

/** 这次调用已作废：抛 AiCancelled，后面的步骤都不做 */
function checkLive(signal: AbortSignal | undefined): void {
  if (signal?.aborted) throw new AiCancelled();
}

export class AiChannel {
  readonly state = new Store<AiChannelState>({ switching: false, enableError: null, confirming: null, queuedConfirms: 0 });
  private readonly platform: AiChannelPlatform;
  private readonly manager: AiSessionHost;
  private readonly authFor: (server: ServerRecord) => Promise<AuthConfig | null>;
  private readonly hosts: Store<HostsData>;
  private readonly settings: VersionedStore<AiSettings>;
  private readonly log: VersionedStore<AiLogData>;
  private readonly clock: AiClock;
  private readonly connectStatus: Store<ConnectStatusData>;
  private readonly now: () => number;
  private readonly addHistory: (command: string, target: string) => void;
  private readonly focusFor: ((serverId: string) => void) | null;

  private confirmPrompt: AiConfirmPrompt = async () => false;
  /** 本次运行里同意过的服务器；不落盘，退出就忘 */
  private readonly approved = new Set<string>();
  private readonly confirms = new Map<string, PendingConfirm>();
  private confirmQueue: Promise<unknown> = Promise.resolve();
  /** 正在处理的请求；总开关关掉时都立即答复 */
  private readonly inflight = new Set<(error: string) => void>();
  /** 控制器开的 AI 标签页 */
  private readonly tracked = new Map<string, Tracked>();
  private readonly opening = new Map<string, Promise<string>>();

  constructor(deps: AiChannelDeps) {
    this.platform = deps.platform;
    this.manager = deps.manager;
    this.authFor = deps.authFor;
    this.hosts = deps.hosts ?? hostsStore;
    this.settings = deps.settings ?? aiSettingsStore;
    this.log = deps.log ?? aiLogStore;
    this.clock = deps.clock ?? realClock;
    this.connectStatus = deps.connectStatus ?? connectStatusStore;
    this.now = deps.now ?? Date.now;
    this.addHistory = deps.addHistory ?? ((command, target) => pushHistory(command, target, 'ai'));
    this.focusFor = deps.focusFor ?? null;
  }

  /** 挂上请求处理；设置里开着就开始监听。返回停止函数（React 的 useEffect 直接返回它） */
  start(): () => void {
    const offRequest = this.platform.onRequest((req, signal) => this.handle(req, signal));
    const offSessions = this.manager.subscribe(() => this.watchSessions());
    if (this.settings.get().enabled) {
      this.platform.setEnabled(true).catch((err: unknown) => this.patch({ enableError: errorText(err) }));
    }
    return () => {
      offRequest();
      offSessions();
    };
  }

  /** 界面挂上确认框；没挂时一律当作拒绝 */
  setConfirmPrompt(prompt: AiConfirmPrompt): void {
    this.confirmPrompt = prompt;
  }

  /** 「接入提示词」里写的可执行文件路径 */
  helperPath(): Promise<string> {
    return this.platform.helperPath();
  }

  /**
   * 总开关：先让平台开 / 关监听，成功了再写设置。返回是否成功；失败原因在 state.enableError。
   * 关的时候等待中的请求、确认一律作废，开着的 AI 标签页都停止 AI 使用，本次运行的确认全部作废（再打开要重新确认）
   */
  async setEnabled(on: boolean): Promise<boolean> {
    this.patch({ switching: true });
    try {
      await this.platform.setEnabled(on);
    } catch (err) {
      this.patch({ switching: false, enableError: errorText(err) });
      return false;
    }
    this.settings.set((s) => (s.enabled === on ? s : { ...s, enabled: on }));
    if (!on) {
      this.cancelAll(AI_MESSAGES.turnedOff);
      for (const t of this.manager.getSnapshot().tabs) {
        if (!t.info && t.session?.ai) this.stopAi(t.session.id);
      }
      this.approved.clear();
    }
    this.patch({ switching: false, enableError: null });
    return true;
  }

  /** 勾选 / 取消勾选一台服务器（规则在 core/ai-allow.ts） */
  setServerAllowed(serverId: string, allowed: boolean): void {
    this.changeAllowed((s, data) => withServerAllowed(s, data, serverId, allowed));
  }

  /** 勾选 / 取消勾选整个文件夹；取消后以后新加进来的服务器也不允许 */
  setFolderAllowed(folderId: string, allowed: boolean): void {
    this.changeAllowed((s, data) => withFolderAllowed(s, data, folderId, allowed));
  }

  /** 改完统一扫一遍：开着 AI 标签页、服务器已变成不允许的，都停止 AI 使用 */
  private changeAllowed(update: (s: AiSettings, data: HostsData) => AiSettings): void {
    const data = this.hosts.get();
    this.settings.set((s) => update(s, data));
    const settings = this.settings.get();
    for (const t of this.manager.getSnapshot().tabs) {
      const info = t.info ? null : t.session;
      if (info?.ai && info.serverId && !isAiAllowed(settings, data, info.serverId)) this.stopAi(info.id);
    }
  }

  /** 「停止 AI 使用」：去掉 AI 标志（标签、连接都留着），这台服务器的确认作废，等着的 AI 请求得到答复 */
  stopAi(sessionId: string): void {
    const info = this.sessionInfo(sessionId);
    if (!info?.ai) return;
    this.tracked.delete(sessionId);
    this.manager.clearAi(sessionId, AI_MESSAGES.stopped);
    if (info.serverId) {
      this.approved.delete(info.serverId);
      this.record(info.serverId, info.name, 'stop', '停止使用');
    }
  }

  /**
   * 处理一次 AI 请求。总开关中途关掉时立即答复，不悬着。
   * signal 中止表示这次调用作废（AI 取消了调用、超时或退出了）：立即答复（没人收），还没做的步骤都不做——
   * 首次确认框只有这一个请求在等的就关掉，命令、按键在写进终端之前拦下，文件工具不放行
   */
  handle(request: AiRequest, signal?: AbortSignal): Promise<AiReply> {
    return new Promise<AiReply>((resolve) => {
      const cancel = (error: string) => resolve({ ok: false, error });
      const onAbort = () => cancel(new AiCancelled().message);
      this.inflight.add(cancel);
      signal?.addEventListener('abort', onAbort, { once: true });
      this.dispatch(request, signal)
        .then(
          (result) => resolve(typeof result === 'string' ? { ok: true, text: result } : { ok: true, grant: result.grant }),
          (err: unknown) => resolve({ ok: false, error: err instanceof AiError ? err.message : `执行失败：${errorText(err)}` }),
        )
        .finally(() => {
          this.inflight.delete(cancel);
          signal?.removeEventListener('abort', onAbort);
        });
    });
  }

  // ---------- 工具 ----------

  private async dispatch(request: AiRequest, signal?: AbortSignal): Promise<string | FileGrant> {
    checkLive(signal);
    if (!this.settings.get().enabled) throw new AiError(AI_MESSAGES.disabled);
    const client = cleanClient(request.client);
    const args = argsOf(request.args);
    switch (request.tool) {
      case 'list_servers':
        return this.listServers();
      case 'run_command':
        return this.runCommand(client, args, signal);
      case 'read_terminal':
        return this.readTerminal(args);
      case 'list_commands':
        return this.listCommands(args);
      case 'read_command_output':
        return this.readCommandOutput(args);
      case 'send_input':
        return this.sendInput(args, signal);
      case 'close_session':
        return this.closeSession(args);
      case 'read_file':
      case 'write_file':
      case 'upload_file':
      case 'download_file':
        return this.fileTool(request.tool, client, args, signal);
      default:
        throw new AiError(`不支持的工具：${cleanClient(request.tool)}`);
    }
  }

  private listServers(): string {
    const data = this.hosts.get();
    const status = this.connectStatus.get();
    const now = this.now();
    const rows = allowedServers(data, this.settings.get()).map((s) => ({
      id: s.id,
      name: s.name,
      folder: folderLabel(data, s.parentId),
      lastConnect: lastConnectLabel(connectStatusOf(status, s.id), now),
      aiOpen: this.manager.aiSessionFor(s.id) !== null,
    }));
    return formatServerList(rows);
  }

  private server(args: Args): ServerRecord {
    const ref = stringArg(args, 'server', { required: true, max: 500 });
    return resolveServer(this.hosts.get(), this.settings.get(), ref);
  }

  private async runCommand(client: string, args: Args, signal?: AbortSignal): Promise<string> {
    const server = this.server(args);
    const command = checkCommand(stringArg(args, 'command', { required: true, max: COMMAND_MAX }));
    const timeout = numberArg(args, 'timeout_seconds', 1, RUN_TIMEOUT_MAX, RUN_TIMEOUT_DEFAULT);
    await this.gate(server, client, signal);
    const id = await this.ensureSession(server, client, signal);
    checkLive(signal);
    const shell = this.shellOf(id);
    // 真正发到终端时才记：AI 操作记录一条，命令栏「历史 ▾」一条。作废了的在写进终端之前拦下（core/ai-shell.ts 的 runStart）
    const outcome = await shell.run(
      command,
      Math.round(timeout * 1000),
      () => {
        this.record(server.id, server.name, 'command', command);
        this.addHistory(command, server.name);
      },
      signal,
    );
    if (outcome.kind === 'busy') throw new AiError(formatBusy(outcome.reason, outcome.recent));
    const text =
      outcome.kind === 'running'
        ? formatRunning(timeout, outcome.output, outcome.scrolledOut)
        : formatRunResult(outcome.exitCode, outcome.output, outcome.scrolledOut);
    return outcome.earlier?.length ? `${text}\n${earlierNotice(outcome.earlier)}` : text;
  }

  /**
   * 三种读法：默认取最后若干行；since 为 last 时只取 AI 上次读取或执行命令之后的新内容；
   * 给了 grep 时在缓冲区（或新内容）里按关键字查找，带前后几行
   */
  private async readTerminal(args: Args): Promise<string> {
    const server = this.server(args);
    const lines = numberArg(args, 'lines', 1, READ_LINES_MAX, READ_LINES_DEFAULT, true);
    const waitMs = Math.round(numberArg(args, 'wait_seconds', 0, READ_WAIT_MAX, 0) * 1000);
    const sinceArg = stringArg(args, 'since', { required: false, max: 16 });
    if (sinceArg !== undefined && sinceArg !== 'last') throw new AiError('参数 since 只能是 last');
    const since = sinceArg === 'last';
    const grep = stringArg(args, 'grep', { required: false, max: GREP_MAX });
    const context = numberArg(args, 'context', 0, GREP_CONTEXT_MAX, GREP_CONTEXT_DEFAULT, true);
    const shell = this.shellOf(this.openTab(server).id);
    if (grep !== undefined) {
      if (!grep.trim()) throw new AiError('参数 grep 不能为空');
      const r = await shell.readText({ since, waitMs, markSeen: false });
      return formatGrep(r.lines, grep, context, r.scrolledOut);
    }
    if (since) {
      const r = await shell.readText({ since: true, waitMs, markSeen: true });
      if (r.lines.length === 0) return r.scrolledOut ? SCROLLED_OUT : AI_MESSAGES.nothingNew;
      return [...(r.scrolledOut ? [SCROLLED_OUT] : []), ...truncateOutput(r.lines)].join('\n');
    }
    const text = await shell.read(lines, waitMs);
    return text.length ? truncateOutput(text).join('\n') : AI_MESSAGES.empty;
  }

  private async listCommands(args: Args): Promise<string> {
    const server = this.server(args);
    const limit = numberArg(args, 'limit', 1, LIST_COMMANDS_MAX, LIST_COMMANDS_DEFAULT, true);
    const shell = this.shellOf(this.openTab(server).id);
    const list = await shell.listCommands();
    return formatCommandList(list, shell.mode, limit);
  }

  private async readCommandOutput(args: Args): Promise<string> {
    const server = this.server(args);
    const id = args.id;
    if (typeof id !== 'number' || !Number.isSafeInteger(id) || id < 1) throw new AiError('参数 id 应为 list_commands 列出的编号（正整数）');
    const shell = this.shellOf(this.openTab(server).id);
    const out = await shell.commandOutput(id);
    if (!out) throw new AiError(`未找到编号为 ${id} 的命令。只保留最近 ${COMMAND_LOG_MAX} 条，可调用 list_commands 查看`);
    return formatCommandOutput(out);
  }

  private async sendInput(args: Args, signal?: AbortSignal): Promise<string> {
    const server = this.server(args);
    const text = stringArg(args, 'text', { required: false, max: INPUT_TEXT_MAX });
    const enter = boolArg(args, 'enter');
    const keyName = stringArg(args, 'key', { required: false, max: 32 });
    const key = keyName === undefined ? undefined : AI_KEYS[keyName];
    if (keyName !== undefined && !key) throw new AiError(`参数 key 只能是 ${Object.keys(AI_KEYS).join('、')} 之一`);
    if (!text && !key) throw new AiError('参数 text 和 key 至少要提供一项');
    const info = this.openTab(server);
    if (info.status !== 'connected') throw new AiError(AI_MESSAGES.notConnected);
    const bytes = `${(text ?? '').replace(/\r\n?|\n/g, '\r')}${enter ? '\r' : ''}${key?.bytes ?? ''}`;
    await this.shellOf(info.id).input(bytes, signal);
    // 输入的内容可能是密码，记录里只记字数和按键
    const parts = [
      ...(text ? [`发送输入（${Array.from(text).length} 个字符）`] : []),
      ...(enter ? ['回车'] : []),
      ...(key ? [key.label] : []),
    ];
    this.record(server.id, server.name, 'input', parts.join('，'));
    return AI_MESSAGES.sent;
  }

  private closeSession(args: Args): string {
    const server = this.server(args);
    const info = this.openTab(server);
    this.tracked.delete(info.id);
    this.manager.endAiSession(info.id, AI_MESSAGES.ended);
    this.record(server.id, server.name, 'stop', '结束使用');
    return AI_MESSAGES.closed;
  }

  /**
   * 文件工具：内容不经过前端。这里只过闸门、连好 AI 标签页、记一条操作记录，然后把会话编号交还平台，
   * 由平台在那条连接上用 SFTP 读写。不要求终端空闲（不走终端）。偏移、大小、内容、本机路径等参数前端不看、不记
   */
  private async fileTool(tool: FileTool, client: string, args: Args, signal?: AbortSignal): Promise<FileGrant> {
    const ref = stringArg(args, 'server', { required: true, max: 500 });
    const path = remotePathArg(args, FILE_TOOLS[tool].pathArg);
    const server = resolveServer(this.hosts.get(), this.settings.get(), ref);
    await this.gate(server, client, signal);
    const id = await this.ensureSession(server, client, signal);
    // 作废了的不放行，也不记操作记录（Rust 那头也已经不等了）
    checkLive(signal);
    const session = this.manager.aiSessionRef(id);
    if (!session) throw new AiError(AI_MESSAGES.noFileSupport);
    this.record(server.id, server.name, 'file', `${FILE_TOOLS[tool].label}${path}`);
    return { grant: { session } };
  }

  /** 这台服务器开着的 AI 标签页；没有就报错（只有 run_command 会开） */
  private openTab(server: ServerRecord): SessionInfo {
    const info = this.manager.aiSessionFor(server.id);
    if (!info) throw new AiError(AI_MESSAGES.noTab);
    return info;
  }

  private shellOf(id: string): AiShellApi {
    const shell = this.manager.aiShell(id);
    if (!shell) throw new AiError(this.sessionInfo(id) ? AI_MESSAGES.stopped : AI_MESSAGES.tabClosed);
    return shell;
  }

  // ---------- 确认 ----------

  /**
   * 每台服务器本次运行第一次被用时问一次。同一台的共用一个确认框，不同服务器的排队，一次一个。
   * 等着的请求作废了（signal）就不再等；在等这个框的请求全都作废了，框也关掉（排着队的不再弹），
   * 免得所有者之后点「允许」时 AI 早就走了。等了 2 分钟先回「请稍后重试」的不算作废，框留着
   */
  private async gate(server: ServerRecord, client: string, signal?: AbortSignal): Promise<void> {
    checkLive(signal);
    if (this.approved.has(server.id)) return;
    const pending = this.confirms.get(server.id) ?? this.askConfirm(server, client);
    pending.waiters++;
    let onAbort: () => void = () => {};
    const aborted = new Promise<never>((_, reject) => {
      onAbort = () => reject(new AiCancelled());
      signal?.addEventListener('abort', onAbort, { once: true });
    });
    aborted.catch(() => {});
    try {
      const ok = await this.withTimeout(Promise.race([pending.promise, aborted]), AI_WAIT_MS, AI_MESSAGES.confirmPending);
      if (pending.abort.signal.aborted) throw new AiError(AI_MESSAGES.turnedOff);
      if (!ok) throw new AiError(AI_MESSAGES.rejected);
    } finally {
      signal?.removeEventListener('abort', onAbort);
      pending.waiters--;
      if (signal?.aborted && pending.waiters === 0 && !pending.abort.signal.aborted) {
        pending.abort.abort();
        if (this.confirms.get(server.id) === pending) this.confirms.delete(server.id);
      }
    }
  }

  private askConfirm(server: ServerRecord, client: string): PendingConfirm {
    const abort = new AbortController();
    const request: AiConfirmRequest = {
      client,
      server: { id: server.id, name: server.name, host: server.host, port: server.port, user: server.user },
    };
    const previous = this.confirmQueue;
    this.patch({ queuedConfirms: this.state.get().queuedConfirms + 1 });
    const promise = (async () => {
      await previous;
      this.patch({ queuedConfirms: Math.max(0, this.state.get().queuedConfirms - 1) });
      if (abort.signal.aborted) return false;
      this.patch({ confirming: request });
      if (this.focusFor) this.focusFor(server.id);
      else this.platform.focusMain();
      try {
        const aborted = new Promise<boolean>((r) => abort.signal.addEventListener('abort', () => r(false), { once: true }));
        return await Promise.race([this.confirmPrompt(request, abort.signal).catch(() => false), aborted]);
      } finally {
        this.patch({ confirming: null });
      }
    })();
    const pending: PendingConfirm = { promise, abort, waiters: 0 };
    this.confirmQueue = promise.catch(() => {});
    this.confirms.set(server.id, pending);
    void promise.then((ok) => {
      if (this.confirms.get(server.id) === pending) this.confirms.delete(server.id);
      if (ok && !abort.signal.aborted) this.approved.add(server.id);
    });
    return pending;
  }

  // ---------- AI 标签页 ----------

  /**
   * 这台服务器的 AI 标签页，连上为止。已连接的复用（不切换当前标签），断开的走重连，没有的新开。
   * 调用作废了就不再等连接（连接本身照旧进行，连接时的弹框是所有者的事）
   */
  private async ensureSession(server: ServerRecord, client: string, signal?: AbortSignal): Promise<string> {
    const existing = this.manager.aiSessionFor(server.id);
    if (existing) {
      if (existing.status === 'connected') return existing.id;
      if (existing.status !== 'connecting') {
        await this.manager.requestReconnect(existing.id);
        const now = this.sessionInfo(existing.id);
        if (now && now.status !== 'connecting' && now.status !== 'connected') throw new AiError(AI_MESSAGES.cancelled);
      }
      await this.waitConnected(existing.id, signal);
      return existing.id;
    }
    let opening = this.opening.get(server.id);
    if (!opening) {
      opening = this.openNew(server, client).finally(() => this.opening.delete(server.id));
      this.opening.set(server.id, opening);
    }
    const id = await opening;
    await this.waitConnected(id, signal);
    return id;
  }

  private async openNew(server: ServerRecord, client: string): Promise<string> {
    const auth = await this.authFor(server);
    if (!auth) throw new AiError(AI_MESSAGES.cancelled);
    const snap = this.manager.getSnapshot();
    const current = snap.tabs.find((t) => t.id === snap.activeId);
    const id = this.manager.openSession(
      { serverId: server.id, name: server.name, host: server.host, port: server.port, user: server.user, auth },
      current && current.session === null ? current.id : null,
      { client },
    );
    this.tracked.set(id, { serverId: server.id, serverName: server.name, started: false });
    this.watchSessions();
    return id;
  }

  /** 等连上，最多 2 分钟（多半是在等人处理主机密钥、密码、二次验证的弹框）；AI 这头不参与。signal 中止就不等了 */
  private waitConnected(id: string, signal?: AbortSignal): Promise<void> {
    // 这之后记下的失败才是这一轮的（主机密钥被拒之类不记失败的 error，不拿以前的次数说事）
    const since = this.now();
    return new Promise<void>((resolve, reject) => {
      let timer: unknown = null;
      let off: () => void = () => {};
      const onAbort = () => {
        this.clock.clearTimeout(timer);
        off();
        reject(new AiCancelled());
      };
      const end = (err?: string) => {
        this.clock.clearTimeout(timer);
        off();
        signal?.removeEventListener('abort', onAbort);
        if (err) reject(new AiError(err));
        else resolve();
      };
      const check = () => {
        const info = this.sessionInfo(id);
        if (!info) return end(AI_MESSAGES.tabClosed);
        if (!info.ai) return end(AI_MESSAGES.stopped);
        if (info.status === 'connected') return end();
        if (info.status === 'error') return end(this.connectFailText(info, since));
        if (info.status === 'closed') return end(info.cancelled ? AI_MESSAGES.cancelled : info.error ? `连接已断开：${info.error}` : '连接已断开');
      };
      off = this.manager.subscribe(check);
      timer = this.clock.setTimeout(() => end(AI_MESSAGES.connectPending), AI_WAIT_MS);
      signal?.addEventListener('abort', onAbort, { once: true });
      if (signal?.aborted) return onAbort();
      check();
    });
  }

  /** 记「开始使用」；发现所有者关掉了 AI 标签页（或别处去掉了 AI 标志）时作废确认、记「停止使用」 */
  private watchSessions(): void {
    for (const [id, t] of this.tracked) {
      const info = this.sessionInfo(id);
      if (!info?.ai) {
        this.tracked.delete(id);
        this.approved.delete(t.serverId);
        this.record(t.serverId, info?.name ?? t.serverName, 'stop', '停止使用');
        continue;
      }
      if (!t.started && info.status === 'connected') {
        t.started = true;
        this.record(t.serverId, info.name, 'start', `开始使用（${info.ai.client}）`);
      }
    }
  }

  /**
   * 连接失败的答复。SessionManager 在把状态改成 error 之前就记下了这次失败，这里读到的是记完之后的次数；
   * 连续失败 2 次起另起一行提醒别反复重试
   */
  private connectFailText(info: SessionInfo, since: number): string {
    const reason = `连接失败：${info.error ?? '未知错误'}`;
    const status = info.serverId ? connectStatusOf(this.connectStatus.get(), info.serverId) : null;
    const fresh = status && status.failAt !== null && status.failAt >= since;
    return fresh && status.fails >= 2 ? `${reason}\n${repeatedFailNotice(status.fails)}` : reason;
  }

  private sessionInfo(id: string): SessionInfo | null {
    return this.manager.getSnapshot().tabs.find((t) => !t.info && t.session?.id === id)?.session ?? null;
  }

  // ---------- 其他 ----------

  private record(serverId: string, serverName: string, kind: AiLogKind, text: string): void {
    appendAiLog({ serverId, serverName, kind, text }, this.log);
  }

  private cancelAll(reason: string): void {
    for (const c of this.confirms.values()) c.abort.abort();
    this.confirms.clear();
    for (const cancel of [...this.inflight]) cancel(reason);
    this.inflight.clear();
  }

  private withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
    return new Promise<T>((resolve, reject) => {
      const timer = this.clock.setTimeout(() => reject(new AiError(message)), ms);
      promise.then(
        (v) => {
          this.clock.clearTimeout(timer);
          resolve(v);
        },
        (e: unknown) => {
          this.clock.clearTimeout(timer);
          reject(e);
        },
      );
    });
  }

  private patch(p: Partial<AiChannelState>): void {
    this.state.set((s) => ({ ...s, ...p }));
  }
}

/**
 * 平台支持 AI 接入（桌面端）才建控制器；网页端返回 null，界面不显示入口。
 * 有小窗的平台：manager 给会话总表（core/session-registry.ts），extra.focusFor 给 registry.focusFor
 */
export function createAiChannel(
  backend: Pick<SshBackend, 'aiChannel'>,
  manager: AiSessionHost,
  authFor: AiChannelDeps['authFor'],
  extra: Pick<AiChannelDeps, 'focusFor'> = {},
): AiChannel | null {
  return backend.aiChannel ? new AiChannel({ platform: backend.aiChannel, manager, authFor, ...extra }) : null;
}
