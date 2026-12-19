import { DEFAULT_ADVANCED, HOSTS_VERSION, normalizeHosts, normalizeRdp, type AdvancedOptions, type FolderRecord, type ForwardRule, type HostsData, type ServerRecord } from '../hosts-store';
import type { HistoryEntry } from '../history-store';
import { KEYS_VERSION, normalizeKeys, type KeyRecord, type KeysData } from '../key-library';
import type { RecentEntry } from '../recents-store';
import type { AppearanceMode } from '../settings';
import type { Snippet } from '../snippets-store';
import { parseFolder, parseGroups, parseHistory, parseKey, parseServer, parseSnippet } from '../sync/collections';
import { FONT_SIZES, normalizeFontFamily, PRESETS, type TerminalAppearance } from '../terminal-appearance';
import { isNewerVersion } from '../versioned-store';
import { knownHostsLines } from './known-hosts';

// 备份里的 data 当不可信输入（docs/specs/backup.md「导入的文件当不可信输入」）：备份可能是别人做好发过来的，
// 解密成功不等于可信。每项先走本机存储现有的解析（normalizeHosts 这类迁移、sync/collections 的 parse 校验），
// 再只留白名单字段、检查类型；编号只收 newId 产生的那类字符；坏记录丢掉，不报错。
//
// 防恶意文件让界面卡死或撑爆本地存储，各项有上限（和 normalize 丢掉类型不对的记录一样处理）：
// - 字符串超长的整条记录丢掉，不截断：截断的命令、地址意思就变了；
// - 条数超出的，按备份里的顺序留前面的，后面的丢掉。

/** 一般字符串字段（名称、地址、用户名、分类名…）最长多少字符 */
export const MAX_TEXT = 4 * 1024;
/** 长文本（备注、命令）最长多少字符 */
export const MAX_LONG_TEXT = 64 * 1024;
/** 服务器、文件夹、私钥、快捷命令、分类各最多收多少条 */
export const MAX_RECORDS = 10_000;
/** 历史最多收多少条（合并后还会按本机上限裁） */
export const MAX_HISTORY = 10_000;
/** 最近连接最多收多少条（合并后还会按本机上限裁） */
export const MAX_RECENTS = 1_000;
/** 每台服务器的端口转发规则最多收多少条 */
export const MAX_FORWARDS = 1_000;
/** 时间比现在晚超过这么久的历史、最近连接，时间截到现在：不然会一直排在最前、把本机的挤掉 */
export const FUTURE_SLACK_MS = 24 * 60 * 60 * 1000;

type Obj = Record<string, unknown>;

function isObj(v: unknown): v is Obj {
  return !!v && typeof v === 'object' && !Array.isArray(v);
}

/** 记录编号：字母、数字、`_`、`-`，1～64 个（newId 产生的就是这样） */
const RECORD_ID = /^[A-Za-z0-9_-]{1,64}$/;

export function isRecordId(v: unknown): v is string {
  return typeof v === 'string' && RECORD_ID.test(v);
}

const SECRET_ENTRY = /^[A-Za-z0-9_-]{1,64}\.(password|privateKey|passphrase|stream)$/;

/**
 * 能从备份写进保险箱的条目编号：`<记录编号>.password` / `.privateKey` / `.passphrase` / `.stream`（高性能模式的凭据）。
 * known_hosts、sync. 开头的（同步令牌）上面的正则本来就排除了，这里仍显式写明，和 Rust 的 is_secret_entry_id 一致
 */
export function isSecretEntryId(id: string): boolean {
  if (id === 'known_hosts' || id.startsWith('sync.')) return false;
  return SECRET_ENTRY.test(id);
}

/** 条目编号拆成记录编号和后缀 */
export type SecretKind = 'password' | 'privateKey' | 'passphrase' | 'stream';

export function splitSecretId(id: string): { owner: string; kind: SecretKind } | null {
  if (!isSecretEntryId(id)) return null;
  const dot = id.indexOf('.');
  return { owner: id.slice(0, dot), kind: id.slice(dot + 1) as SecretKind };
}

function refOrNull(v: unknown): string | null {
  return isRecordId(v) ? v : null;
}

function portOr(v: unknown, fallback: number, min = 1): number {
  return typeof v === 'number' && Number.isInteger(v) && v >= min && v <= 65535 ? v : fallback;
}

function strOr(v: unknown, fallback: string): string {
  return typeof v === 'string' ? v : fallback;
}

function idOf(raw: unknown): string | null {
  return isObj(raw) && isRecordId(raw.id) ? raw.id : null;
}

/** 字符串都没超长（null 不算） */
function fits(max: number, ...values: (string | null)[]): boolean {
  return values.every((v) => v === null || v.length <= max);
}

// ---------- 各种记录 ----------

export function cleanFolder(raw: unknown): FolderRecord | null {
  const id = idOf(raw);
  const f = id ? parseFolder(id, raw) : null;
  if (!id || !f || !fits(MAX_TEXT, f.name)) return null;
  return { id, name: f.name, parentId: refOrNull(f.parentId), createdAt: f.createdAt, updatedAt: f.updatedAt, deletedAt: f.deletedAt };
}

function cleanAdvanced(raw: unknown): AdvancedOptions {
  const a = isObj(raw) ? raw : {};
  const keepAlive = a.keepAliveSecs;
  return {
    jumpServerId: refOrNull(a.jumpServerId),
    proxy: a.proxy === 'http' || a.proxy === 'socks5' ? a.proxy : 'none',
    proxyHost: strOr(a.proxyHost, DEFAULT_ADVANCED.proxyHost),
    proxyPort: portOr(a.proxyPort, DEFAULT_ADVANCED.proxyPort),
    keepAliveSecs:
      typeof keepAlive === 'number' && Number.isFinite(keepAlive) && keepAlive >= 0 ? keepAlive : DEFAULT_ADVANCED.keepAliveSecs,
    encoding: strOr(a.encoding, DEFAULT_ADVANCED.encoding),
    termType: strOr(a.termType, DEFAULT_ADVANCED.termType),
    // 只认 true（docs/specs/legacy-algorithms.md）
    legacyAlgorithms: a.legacyAlgorithms === true,
  };
}

function cleanForwards(raw: unknown): ForwardRule[] {
  if (!Array.isArray(raw)) return [];
  const out: ForwardRule[] = [];
  raw.slice(0, MAX_FORWARDS).forEach((r: unknown, i) => {
    if (!isObj(r) || (r.type !== 'local' && r.type !== 'remote' && r.type !== 'dynamic')) return;
    out.push({
      id: isRecordId(r.id) ? r.id : `fwd_${i}`,
      type: r.type,
      bindHost: strOr(r.bindHost, '127.0.0.1'),
      bindPort: portOr(r.bindPort, 0, 0),
      targetHost: strOr(r.targetHost, ''),
      targetPort: portOr(r.targetPort, 0, 0),
    });
  });
  return out;
}

export function cleanServer(raw: unknown): ServerRecord | null {
  const id = idOf(raw);
  const s = id ? parseServer(id, raw) : null;
  if (!id || !s) return null;
  const last = (raw as Obj).lastConnectedAt;
  const advanced = cleanAdvanced(s.advanced);
  const forwards = cleanForwards(s.forwards);
  const short = [s.name, s.host, s.user, s.keyLabel, advanced.proxyHost, advanced.encoding, advanced.termType];
  for (const f of forwards) short.push(f.bindHost, f.targetHost);
  if (!fits(MAX_TEXT, ...short) || !fits(MAX_LONG_TEXT, s.note)) return null;
  return {
    id,
    parentId: refOrNull(s.parentId),
    name: s.name,
    host: s.host,
    port: portOr(s.port, 22),
    user: s.user,
    note: s.note,
    proto: s.proto,
    auth: s.auth,
    keyId: refOrNull(s.keyId),
    keyLabel: s.keyLabel,
    advanced,
    forwards,
    // 远程桌面设置（含高性能模式的设置）只认识的字段、逐项检查；以前的备份没有这一项，读入时用默认值
    ...(s.proto === 'rdp' || isObj((raw as Obj).rdp) ? { rdp: normalizeRdp((raw as Obj).rdp) } : {}),
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    deletedAt: s.deletedAt,
    lastConnectedAt: typeof last === 'number' && Number.isFinite(last) ? last : null,
  };
}

export function cleanKey(raw: unknown): KeyRecord | null {
  const id = idOf(raw);
  const k = id ? parseKey(id, raw) : null;
  if (!id || !k || !fits(MAX_TEXT, k.name, k.algorithm, k.fingerprint)) return null;
  return {
    id,
    name: k.name,
    algorithm: k.algorithm,
    bits: k.bits,
    fingerprint: k.fingerprint,
    createdAt: k.createdAt,
    updatedAt: k.updatedAt,
    deletedAt: k.deletedAt,
  };
}

export function cleanSnippet(raw: unknown): Snippet | null {
  const id = idOf(raw);
  const s = id ? parseSnippet(id, raw) : null;
  if (!id || !s || !fits(MAX_TEXT, s.name, s.group) || !fits(MAX_LONG_TEXT, s.cmd)) return null;
  return { id, name: s.name, cmd: s.cmd, group: s.group, updatedAt: s.updatedAt, ...(s.noEnter === true ? { noEnter: true as const } : {}) };
}

export function cleanHistory(raw: unknown): HistoryEntry | null {
  const id = idOf(raw);
  const h = id ? parseHistory(id, raw) : null;
  if (!id || !h || !fits(MAX_TEXT, h.target) || !fits(MAX_LONG_TEXT, h.cmd)) return null;
  return { id, at: h.at, cmd: h.cmd, target: h.target, ...(h.by === 'ai' ? { by: 'ai' as const } : {}) };
}

export function cleanRecent(raw: unknown): RecentEntry | null {
  if (!isObj(raw) || !isRecordId(raw.serverId) || typeof raw.at !== 'number' || !Number.isFinite(raw.at)) return null;
  return { serverId: raw.serverId, at: raw.at };
}

// ---------- 外观 ----------

const HEX = /^#[0-9a-fA-F]{6}$/;

/**
 * 终端外观：配色、自定义颜色、字号三项都合规才收（规则同 core/terminal-appearance.ts 的 normalize），不认识的字段丢掉。
 * 字体是 2026-12-11 加的：旧备份没有这项、或者不合规时，按系统默认（null）收
 */
export function cleanTerminalAppearance(raw: unknown): TerminalAppearance | null {
  if (!isObj(raw)) return null;
  const preset = raw.preset;
  const custom = raw.custom;
  const fontSize = raw.fontSize;
  if (typeof preset !== 'string' || (preset !== 'custom' && !PRESETS.some((p) => p.id === preset))) return null;
  if (!isObj(custom) || typeof custom.bg !== 'string' || typeof custom.fg !== 'string' || !HEX.test(custom.bg) || !HEX.test(custom.fg)) {
    return null;
  }
  if (typeof fontSize !== 'number' || !FONT_SIZES.includes(fontSize)) return null;
  return { preset, custom: { bg: custom.bg, fg: custom.fg }, fontSize, fontFamily: normalizeFontFamily(raw.fontFamily) };
}

/** 终端外观的默认值，和 core/terminal-appearance.ts 的 DEFAULT_APPEARANCE 一致（测试里拿 store 核对） */
export const DEFAULT_TERMINAL_APPEARANCE: TerminalAppearance = {
  preset: 'navy',
  custom: { bg: '#1E2B24', fg: '#D5E4D9' },
  fontSize: 12.5,
  fontFamily: null,
};

/**
 * 照 core/terminal-appearance.ts 的 normalize 逐项整理：不合规的项换成默认值（store 读出来就是这个样子），
 * 不认识的字段丢掉。比较本机和备份的外观、收备份里的外观都用它
 */
export function normalizeTerminalAppearance(raw: unknown): TerminalAppearance {
  const fb = DEFAULT_TERMINAL_APPEARANCE;
  if (!isObj(raw)) return { ...fb, custom: { ...fb.custom } };
  const { preset, custom, fontSize, fontFamily } = raw;
  const presetOk = typeof preset === 'string' && (preset === 'custom' || PRESETS.some((p) => p.id === preset));
  const customOk = isObj(custom) && typeof custom.bg === 'string' && typeof custom.fg === 'string' && HEX.test(custom.bg) && HEX.test(custom.fg);
  return {
    preset: presetOk ? preset : fb.preset,
    custom: customOk ? { bg: custom.bg as string, fg: custom.fg as string } : { ...fb.custom },
    fontSize: typeof fontSize === 'number' && FONT_SIZES.includes(fontSize) ? fontSize : fb.fontSize,
    fontFamily: normalizeFontFamily(fontFamily),
  };
}

const MODES: AppearanceMode[] = ['system', 'light', 'dark'];

export function cleanAppearanceMode(raw: unknown): AppearanceMode | null {
  return MODES.includes(raw as AppearanceMode) ? (raw as AppearanceMode) : null;
}

/**
 * 背景图片只收图片的 data URL：终端区直接拿它拼进 CSS 的 url(…)，别的写法可能借机去请求外部地址。
 * 现在选图后会压到 1 MB 以内，早期版本存过原图，上限放宽到本地存储能放下的 5 MB
 */
const BG_DATA_URL = /^data:image\/(png|jpeg|gif|webp|bmp|avif);base64,[A-Za-z0-9+/]+={0,2}$/;
const BG_MAX_CHARS = 5 * 1024 * 1024;

export function cleanBackground(raw: unknown): string | null {
  return typeof raw === 'string' && raw.length <= BG_MAX_CHARS && BG_DATA_URL.test(raw) ? raw : null;
}

// ---------- 整份 data ----------

/** 解析清理过的备份数据。trash（deletedAt 不为空）的记录也丢掉：备份本来就不带回收站里的 */
export interface ParsedBackup {
  /** 没有这一项、格式不对或版本更新而跳过时为 null */
  hosts: { folders: FolderRecord[]; servers: ServerRecord[] } | null;
  keys: KeyRecord[] | null;
  snippets: Snippet[];
  groups: string[];
  history: HistoryEntry[];
  recents: RecentEntry[];
  knownHosts: string[];
  /** 备份里有这一项（是个对象）时，逐项整理过的样子 */
  terminalAppearance: TerminalAppearance | null;
  /** 只在备份里是合规的图片时有值；null 当作没有，导回不会清掉本机的图片 */
  terminalBackground: string | null;
  appearanceMode: AppearanceMode | null;
  /** 版本比本机新而跳过的项（中文名） */
  skippedSections: string[];
}

export const SECTION_HOSTS = '连接和文件夹';
export const SECTION_KEYS = '私钥库';

/** 逐条清理，坏的、编号重复的（留第一条）丢掉；够 max 条以后的丢掉 */
function list<T extends object>(raw: unknown, clean: (r: unknown) => T | null, key: (x: T) => string, max: number): T[] {
  if (!Array.isArray(raw)) return [];
  const out: T[] = [];
  const seen = new Set<string>();
  for (const r of raw) {
    if (out.length >= max) break;
    const x = clean(r);
    if (!x || seen.has(key(x))) continue;
    seen.add(key(x));
    out.push(x);
  }
  return out;
}

function live<T extends { deletedAt: number | null }>(xs: T[]): T[] {
  return xs.filter((x) => x.deletedAt === null);
}

/** data 的 JSON 原文 → 清理过的数据。不是 JSON 对象时抛错，文案给用户看。now 用来截掉未来的时间 */
export function parseBackupData(rawData: string, now: number = Date.now()): ParsedBackup {
  let data: unknown;
  try {
    data = JSON.parse(rawData);
  } catch {
    throw new Error('无法识别该备份文件：数据不是有效的 JSON');
  }
  if (!isObj(data)) throw new Error('无法识别该备份文件：数据格式不正确');

  const skippedSections: string[] = [];
  const byId = (x: { id: string }) => x.id;

  let hosts: ParsedBackup['hosts'] = null;
  if (isNewerVersion(data.hosts, HOSTS_VERSION)) skippedSections.push(SECTION_HOSTS);
  else if (isObj(data.hosts) && Array.isArray(data.hosts.folders) && Array.isArray(data.hosts.servers)) {
    // 先走本机的迁移（如旧的 keychain 认证方式），再逐条清理
    const empty: HostsData = { version: 1, folders: [], servers: [] };
    const h = normalizeHosts(data.hosts, empty);
    hosts = {
      folders: live(list(h.folders, cleanFolder, byId, MAX_RECORDS)),
      servers: live(list(h.servers, cleanServer, byId, MAX_RECORDS)),
    };
  }

  let keys: KeyRecord[] | null = null;
  if (isNewerVersion(data.keys, KEYS_VERSION)) skippedSections.push(SECTION_KEYS);
  else if (isObj(data.keys) && Array.isArray(data.keys.keys)) {
    const empty: KeysData = { version: 1, keys: [], migratedServerKeys: false };
    const k = normalizeKeys(data.keys, empty);
    keys = live(list(k.keys, cleanKey, byId, MAX_RECORDS));
  }

  // 时间晚于现在超过一天的截到现在（选截而不丢：别的电脑时钟快了也不丢记录）
  const notFuture = <T extends { at: number }>(x: T): T => (x.at > now + FUTURE_SLACK_MS ? { ...x, at: now } : x);

  return {
    hosts,
    keys,
    snippets: list(data.snippets, cleanSnippet, byId, MAX_RECORDS),
    groups: (parseGroups(data.snippetGroups) ?? []).filter((g) => g.length <= MAX_TEXT).slice(0, MAX_RECORDS),
    history: list(data.history, cleanHistory, byId, MAX_HISTORY).map(notFuture),
    recents: list(data.recents, cleanRecent, (r) => r.serverId, MAX_RECENTS).map(notFuture),
    knownHosts: typeof data.knownHosts === 'string' ? knownHostsLines(data.knownHosts) : [],
    terminalAppearance: isObj(data.terminalAppearance) ? normalizeTerminalAppearance(data.terminalAppearance) : null,
    terminalBackground: cleanBackground(data.terminalBackground),
    appearanceMode: cleanAppearanceMode(data.appearanceMode),
    skippedSections,
  };
}
