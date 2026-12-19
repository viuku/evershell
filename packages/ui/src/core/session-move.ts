// 标签移到别的窗口（docs/specs/tab-windows.md）：一个标签的界面状态打成「包」，经平台交给目标窗口。
// 这里只有纯数据和纯函数；搬出、搬进的步骤在 session-manager.ts 的 exportSession、importSession。
//
// 包里有连接参数（可能含密码、私钥）：只经平台的内存转交，不进日志、事件、磁盘（types.ts 的 WindowsPlatform）。

import type { AiShellState } from './ai-shell';
import { isLegacyKind } from './legacy-algorithms';
// 和 rdp/controller.ts 互相引用：两边都只在函数里用到对方，加载顺序不影响
import { parseRdpMoveState, type RdpMoveState } from './rdp/controller';
import type { MonitorState, OpenSessionOptions, SessionInfo, SessionStatus } from './session-manager';
import { UNSAVED_ONE, unsavedWhat } from './tab-list';

/** 包的格式版本。两边窗口是同一个程序，对不上说明包坏了，不接 */
export const PACK_VERSION = 1;

/** 文件区：当前目录、左边目录树上展开着的文件夹（看得见的，父文件夹在前） */
export interface FilesPack {
  cwd: string | null;
  expanded: string[];
}

export interface SshPack {
  v: 1;
  kind: 'ssh';
  /** 后端里这条连接的编号（SshSession.ref）；没连着为 null，目标窗口只恢复界面 */
  ref: string | null;
  info: SessionInfo;
  options: OpenSessionOptions;
  /** 终端的屏幕和整个回滚区（@xterm/addon-serialize 导出的），以及当时的大小 */
  term: { data: string; cols: number; rows: number };
  cwdFromOsc: boolean;
  shellHost: string | null;
  /** 命令栏里还没发出去的命令 */
  draft: string;
  passwordAsked: boolean;
  /** 没连着时为 null */
  files: FilesPack | null;
  /** 监控图的历史 */
  monitor: MonitorState;
  /** AI 标签页的状态机（core/ai-shell.ts 的 exportState）；普通会话、或标签是 AI 标签页而状态机没带过来时为 null */
  ai: AiShellState | null;
  /** 原窗口暂停推送期间所有者敲的字（还没发给服务器），接上后先发；没有时不带 */
  input?: string;
}

export interface RdpPack {
  v: 1;
  kind: 'rdp';
  ref: string | null;
  info: SessionInfo;
  options: OpenSessionOptions;
  /** 远程桌面控制器的状态（core/rdp/controller.ts） */
  rdp: RdpMoveState;
}

export type SessionPack = SshPack | RdpPack;

export function encodePack(pack: SessionPack): string {
  return JSON.stringify(pack);
}

/** 版本不对、结构不对返回 null */
export function decodePack(json: string): SessionPack | null {
  let raw: unknown;
  try {
    raw = JSON.parse(json);
  } catch {
    return null;
  }
  if (!isObject(raw) || raw.v !== PACK_VERSION || !isRef(raw.ref) || !isOptions(raw.options)) return null;
  if (raw.kind === 'ssh') {
    const ok =
      isInfo(raw.info, 'ssh') &&
      isTerm(raw.term) &&
      typeof raw.cwdFromOsc === 'boolean' &&
      isStrOrNull(raw.shellHost) &&
      typeof raw.draft === 'string' &&
      typeof raw.passwordAsked === 'boolean' &&
      (raw.files === null || isFiles(raw.files)) &&
      isMonitor(raw.monitor) &&
      (raw.ai === null || isAiState(raw.ai)) &&
      (raw.input === undefined || typeof raw.input === 'string');
    return ok ? (raw as unknown as SshPack) : null;
  }
  if (raw.kind === 'rdp') return isInfo(raw.info, 'rdp') && parseRdpMoveState(raw.rdp) !== null ? (raw as unknown as RdpPack) : null;
  return null;
}

type Obj = Record<string, unknown>;

function isObject(x: unknown): x is Obj {
  return typeof x === 'object' && x !== null && !Array.isArray(x);
}

const isStr = (x: unknown): x is string => typeof x === 'string';
const isStrOrNull = (x: unknown) => x === null || isStr(x);
const isNum = (x: unknown): x is number => typeof x === 'number' && Number.isFinite(x);
const isRef = isStrOrNull;

const STATUSES: readonly SessionStatus[] = ['connecting', 'connected', 'closed', 'error'];

function isInfo(x: unknown, kind: SessionInfo['kind']): boolean {
  return (
    isObject(x) &&
    x.kind === kind &&
    isStr(x.id) &&
    isStrOrNull(x.serverId) &&
    isStr(x.name) &&
    isStr(x.host) &&
    isNum(x.port) &&
    isStr(x.user) &&
    STATUSES.includes(x.status as SessionStatus) &&
    isStrOrNull(x.fingerprint) &&
    isStrOrNull(x.error) &&
    (x.exitCode === null || isNum(x.exitCode)) &&
    isNum(x.cols) &&
    isNum(x.rows) &&
    isStrOrNull(x.cwd) &&
    typeof x.cancelled === 'boolean' &&
    isStr(x.termType) &&
    isStr(x.encoding) &&
    (x.ai === null || (isObject(x.ai) && isStr(x.ai.client))) &&
    typeof x.altScreen === 'boolean' &&
    (x.rdp === null || isObject(x.rdp)) &&
    Array.isArray(x.legacy) &&
    x.legacy.every((a) => isObject(a) && isLegacyKind(a.kind) && isStr(a.name))
  );
}

function isOptions(x: unknown): boolean {
  if (!isObject(x) || !isStrOrNull(x.serverId) || !isStr(x.name) || !isStr(x.host) || !isNum(x.port) || !isStr(x.user)) return false;
  if (x.proto !== undefined && x.proto !== 'ssh' && x.proto !== 'rdp') return false;
  if (x.rdp !== undefined && !isObject(x.rdp)) return false;
  if (x.legacyAlgorithms !== undefined && typeof x.legacyAlgorithms !== 'boolean') return false;
  const auth = x.auth;
  if (!isObject(auth)) return false;
  const optStr = (v: unknown) => v === undefined || isStr(v);
  if (auth.type === 'password') return isStr(auth.password);
  if (auth.type === 'key') return isStr(auth.privateKey) && optStr(auth.passphrase) && optStr(auth.password);
  return false;
}

function isTerm(x: unknown): boolean {
  return isObject(x) && isStr(x.data) && isNum(x.cols) && isNum(x.rows) && x.cols > 0 && x.rows > 0;
}

function isFiles(x: unknown): boolean {
  return isObject(x) && isStrOrNull(x.cwd) && Array.isArray(x.expanded) && x.expanded.every(isStr);
}

const AI_MODES = ['hook', 'marker', 'quiet'];

/** AI 状态机：只查外层结构（版本、口令、阶段、各列表）；每条记录的细节由 AiShell.restore 按自己的格式读 */
function isAiState(x: unknown): boolean {
  return (
    isObject(x) &&
    x.v === 1 &&
    isStr(x.token) &&
    /^[0-9a-f]{16}$/.test(x.token) &&
    (x.phase === 'ready' || x.phase === 'off') &&
    (x.mode === null || AI_MODES.includes(x.mode as string)) &&
    (x.statusVar === '?' || x.statusVar === 'status') &&
    Array.isArray(x.log) &&
    x.log.every(isObject) &&
    isNum(x.nextId) &&
    isNum(x.nextRun) &&
    (x.running === null || isObject(x.running)) &&
    (x.lastDone === null || isObject(x.lastDone))
  );
}

function isMonitor(x: unknown): boolean {
  return (
    isObject(x) &&
    (x.snapshot === null || isObject(x.snapshot)) &&
    Array.isArray(x.net) &&
    Array.isArray(x.netByIface) &&
    Array.isArray(x.ping) &&
    isNum(x.netTotal) &&
    isNum(x.pingTotal) &&
    isStrOrNull(x.iface)
  );
}

// ---------- 能不能移、确认框的文字 ----------

/** 暂时不能移动的原因：connecting 正在连接（含远程桌面等自动重连的倒计时）；transfer 该会话的文件传输还没完成 */
export type MoveBlock = 'transfer' | 'connecting' | 'stream';

export const MOVE_BLOCK_TEXT: Record<MoveBlock, string> = {
  transfer: '文件传输完成后才能移动该会话',
  connecting: '连接建立后才能移动该会话',
  // 视频画在主窗口的原生图层上，小窗里没有
  stream: '高性能模式下无法移动该会话，请先切换到标准模式',
};

/** 能移动返回 null。两样都占着时先说正在连接 */
export function moveBlock(s: { status: SessionStatus; rdpWaiting: boolean; transfers: boolean }): MoveBlock | null {
  if (s.status === 'connecting' || s.rdpWaiting) return 'connecting';
  if (s.transfers) return 'transfer';
  return null;
}

/** 关小窗前的确认。unsaved：编辑器里该会话尚未保存的文件名（RemoteEdit.unsavedIn），写法同关标签（core/tab-list.ts 的 closeConfirm） */
export function closeWindowConfirm(name: string, connected: boolean, unsaved: readonly string[]): { title: string; message: string } {
  const what = unsavedWhat(unsaved);
  const drop = connected ? `与 ${name} 的连接将断开。` : '';
  return { title: '关闭窗口', message: `确定要关闭该窗口吗？${drop}${what === null ? '' : `${what}${UNSAVED_ONE}`}` };
}

/** 关主窗口前的确认。sessions：所有窗口里连着的会话数；windows：小窗数，为 0 时就是原来的两句 */
export function mainCloseMessage(sessions: number, windows: number): string {
  if (windows === 0) return sessions > 0 ? `确定要关闭窗口吗？当前连接的 ${sessions} 个会话将断开。` : '确定要关闭窗口吗？';
  const also = `${windows} 个独立窗口将一并关闭。`;
  return sessions > 0 ? `确定要关闭窗口吗？当前连接的 ${sessions} 个会话将断开，${also}` : `确定要关闭窗口吗？${also}`;
}
