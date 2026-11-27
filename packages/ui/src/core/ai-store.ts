import { VersionedStore } from './versioned-store';

// AI 接入的本机数据（docs/specs/ai-channel.md「本机数据」）：开关、不允许 AI 使用的服务器和文件夹、操作记录。
// 怎么判断允许、勾选 / 取消勾选怎么改数据在 core/ai-allow.ts。
// 两个键都只存本机，不参与云同步（core/sync/ 按集合白名单收数据，这里的键不在里面）。
// 读到更高版本时只读不写回（core/versioned-store.ts）。

export interface AiSettings {
  version: 1;
  /** 总开关，默认关 */
  enabled: boolean;
  /** 逐台取消勾选的服务器 id */
  denied: string[];
  /**
   * 整个取消勾选的文件夹 id：里面各级的服务器（包括以后新加、移进来的）都不允许。
   * 存的数据里可以没有这个字段（加它之前写的），读进来当作空数组
   */
  deniedFolders: string[];
}

export const AI_SETTINGS_VERSION = 1;

const DEFAULT_SETTINGS: AiSettings = { version: 1, enabled: false, denied: [], deniedFolders: [] };

export function normalizeAiSettings(raw: unknown, fallback: AiSettings): AiSettings {
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<AiSettings>;
  const ids = (v: unknown) => (Array.isArray(v) ? [...new Set(v.filter((id): id is string => typeof id === 'string'))] : []);
  return { version: 1, enabled: r.enabled === true, denied: ids(r.denied), deniedFolders: ids(r.deniedFolders) };
}

export const aiSettingsStore = new VersionedStore<AiSettings>('evershell.ai.v1', DEFAULT_SETTINGS, normalizeAiSettings, AI_SETTINGS_VERSION);

// ---------- 操作记录 ----------

/**
 * start：开始使用；command：执行命令；input：发送输入；stop：停止 / 结束使用；
 * file：文件工具（读取、写入、上传、下载）。file 是放行时记的，表示 AI 请求了该操作且已放行，
 * 不代表平台那头最后一定成功
 */
export type AiLogKind = 'start' | 'command' | 'input' | 'stop' | 'file';

export interface AiLogEntry {
  /** 毫秒时间戳 */
  t: number;
  serverId: string;
  /** 记录当时的服务器名称（之后改名、删除也看得出是哪台） */
  serverName: string;
  kind: AiLogKind;
  text: string;
}

export interface AiLogData {
  version: 1;
  /** 新的在前 */
  entries: AiLogEntry[];
}

export const AI_LOG_VERSION = 1;
export const AI_LOG_MAX_ENTRIES = 300;
/** 每条的文字最多这么多个字符；heredoc 这类长命令也能存全 */
export const AI_LOG_MAX_TEXT = 2000;
/** 全部条目的文字加起来最多这么多（按 UTF-16 码元数，不少于字符数）；超了从最旧的丢，免得本机存储被记录占满 */
export const AI_LOG_MAX_TOTAL = 200_000;

const KINDS: readonly AiLogKind[] = ['start', 'command', 'input', 'stop', 'file'];
const EMPTY_LOG: AiLogData = { version: 1, entries: [] };

/** 截到 max 个字符（按码点算，不切半个汉字或表情），超出的最后一个字符换成「…」 */
export function clipText(text: string, max: number): string {
  const chars = Array.from(text);
  return chars.length <= max ? text : `${chars.slice(0, max - 1).join('')}…`;
}

/** 新的在前：最多留 AI_LOG_MAX_ENTRIES 条，文字总量超过 AI_LOG_MAX_TOTAL 时从最旧的开始丢 */
export function capAiLog(entries: readonly AiLogEntry[]): AiLogEntry[] {
  let total = 0;
  let keep = 0;
  for (const e of entries) {
    if (keep >= AI_LOG_MAX_ENTRIES || total + e.text.length > AI_LOG_MAX_TOTAL) break;
    total += e.text.length;
    keep++;
  }
  return entries.slice(0, keep);
}

export function normalizeAiLog(raw: unknown, fallback: AiLogData): AiLogData {
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<AiLogData>;
  if (!Array.isArray(r.entries)) return fallback;
  const entries = r.entries
    .filter(
      (e): e is AiLogEntry =>
        !!e &&
        typeof e.t === 'number' &&
        typeof e.serverId === 'string' &&
        typeof e.serverName === 'string' &&
        typeof e.text === 'string' &&
        KINDS.includes(e.kind),
    )
    .slice(0, AI_LOG_MAX_ENTRIES)
    .map((e) => ({ t: e.t, serverId: e.serverId, serverName: e.serverName, kind: e.kind, text: clipText(e.text, AI_LOG_MAX_TEXT) }));
  return { version: 1, entries: capAiLog(entries) };
}

export const aiLogStore = new VersionedStore<AiLogData>('evershell.ai-log.v1', EMPTY_LOG, normalizeAiLog, AI_LOG_VERSION);

/** 记一条；最多留 AI_LOG_MAX_ENTRIES 条、文字总量不超过 AI_LOG_MAX_TOTAL，最旧的先丢 */
export function appendAiLog(entry: Omit<AiLogEntry, 't'> & { t?: number }, store = aiLogStore): void {
  const e: AiLogEntry = {
    t: entry.t ?? Date.now(),
    serverId: entry.serverId,
    serverName: entry.serverName,
    kind: entry.kind,
    text: clipText(entry.text, AI_LOG_MAX_TEXT),
  };
  store.set((d) => ({ ...d, entries: capAiLog([e, ...d.entries]) }));
}

export function clearAiLog(store = aiLogStore): void {
  store.set((d) => (d.entries.length ? { ...d, entries: [] } : d));
}
