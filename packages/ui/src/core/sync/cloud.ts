import type { FolderRecord, ServerRecord } from '../hosts-store';
import type { HistoryEntry } from '../history-store';
import type { KeyRecord } from '../key-library';
import type { RecentEntry } from '../recents-store';
import type { Snippet } from '../snippets-store';
import { isLive } from './collections';
import { OVERWRITE_COLLECTIONS, type CompareEntry } from './engine';

// 云端数据窗口要显示的东西（docs/specs/sync-admin.md「读取和比较」「显示什么」）：
// 引擎给出云端和本机逐条对照的原始材料，这里算出每条和本机比是什么状态、每一列写什么、覆盖会改几项。
// 只做计算，不发请求、不写数据，单元测试直接喂材料。

export type CloudCompare = 'same' | 'localOnly' | 'cloudOnly' | 'localNewer' | 'cloudNewer';
export type CloudCategoryKey = 'server' | 'folder' | 'key' | 'secret' | 'snippet' | 'history' | 'recent' | 'known-host';

export interface CloudItem {
  /** 显示的各列，和 CloudCategory.columns 一一对应 */
  fields: string[];
  /** 毫秒；从时间戳里取，历史命令、最近连接取它自己的时间 */
  modifiedAt: number;
  /** 设备名；本机写本机名称，找不到的写「已移除的设备」 */
  modifiedBy: string;
  /** 历史命令、最近连接为 null（不比较） */
  compare: CloudCompare | null;
}

export interface CloudCategory {
  key: CloudCategoryKey;
  label: string;
  /** 内容列的表头；界面后面再接 timeLabel、deviceLabel，compared 时再接「本机」 */
  columns: string[];
  timeLabel: string;
  deviceLabel: string;
  compared: boolean;
  /** 云端现有的条数（不含删除记录、回收站里的） */
  count: number;
  /** 云端现有的 + 仅本机的；已排好序 */
  items: CloudItem[];
  /** 这一类只列出来、内容不显示时的说明 */
  note?: string;
}

export interface OverwriteCounts {
  updated: number;
  added: number;
  removed: number;
}

export interface CloudData {
  account: string;
  usedBytes: number;
  quotaBytes: number;
  readAt: number;
  categories: CloudCategory[];
  /** 删除记录的条数 */
  tombstones: number;
  /** 照现在的差异算出来的，给确认框用；真正执行时重新读一遍云端，以执行结果为准 */
  pullPlan: OverwriteCounts;
  pushPlan: OverwriteCounts;
}

export interface CloudContext {
  account: string;
  usedBytes: number;
  quotaBytes: number;
  readAt: number;
  selfDeviceId: string;
  selfName: string;
  /** 设备 id → 名称（GET /v1/account 的设备名单） */
  devices: Map<string, string>;
}

const REMOVED_DEVICE = '已移除的设备';
const NONE = '—';

/** 时间戳前 15 位是毫秒，最后 16 位是设备 id */
export function hlcTime(hlc: string): number {
  return Number(hlc.slice(0, 15)) || 0;
}

export function hlcDevice(hlc: string): string {
  return hlc.slice(-16);
}

/** 这条和本机比是什么状态；两边都没有（云端是墓碑、本机也没有）返回 null */
export function compareEntry(e: CompareEntry): CloudCompare | null {
  const cloudLive = !!e.cloud && !e.cloud.deleted;
  const localLive = !!e.local;
  if (!cloudLive && !localLive) return null;
  const ledgerHlc = e.ledger?.[0] ?? null;
  if (cloudLive && !localLive) {
    // 本机删了、墓碑还没推上去
    if (e.pending && ledgerHlc && ledgerHlc > e.cloud!.hlc) return 'localNewer';
    return 'cloudOnly';
  }
  if (!cloudLive) {
    // 云端是墓碑而且比本机账本新：别的设备删了，本机还没同步到
    if (e.cloud && !e.pending && (!ledgerHlc || e.cloud.hlc > ledgerHlc)) return 'cloudNewer';
    return 'localOnly';
  }
  const cloudHlc = e.cloud!.hlc;
  if (e.pending || (ledgerHlc && ledgerHlc > cloudHlc)) return 'localNewer';
  if (!ledgerHlc || cloudHlc > ledgerHlc) return 'cloudNewer';
  return 'same';
}

/** 显示用的内容：本机较新、仅本机的取本机的，其余取云端的（云端解不开就退回本机的） */
function shownValue(e: CompareEntry, c: CloudCompare): unknown {
  if (c === 'localOnly' || c === 'localNewer') return e.local?.value ?? e.cloud?.value;
  if (e.cloud && !e.cloud.deleted && e.cloud.value !== undefined) return e.cloud.value;
  return e.local?.value;
}

/** 回收站里的不显示、不计数（覆盖时照常处理） */
function visible(e: CompareEntry, c: CloudCompare): boolean {
  if (e.collection === 'meta') return false;
  const v = shownValue(e, c);
  return v === undefined || isLive(v);
}

/**
 * 覆盖会改几项。local：以云端为准覆盖本机；cloud：以本机为准覆盖云端。
 * 只算参与覆盖、界面上看得到的那些（不含分类清单、水位线、回收站里的）
 */
export function overwritePlan(entries: CompareEntry[], direction: 'local' | 'cloud'): OverwriteCounts {
  const out: OverwriteCounts = { updated: 0, added: 0, removed: 0 };
  for (const e of entries) {
    if (!OVERWRITE_COLLECTIONS.has(e.collection)) continue;
    const c = compareEntry(e);
    if (!c || c === 'same' || !visible(e, c)) continue;
    const cloudLive = !!e.cloud && !e.cloud.deleted;
    const localLive = !!e.local;
    const [target, current] = direction === 'local' ? [cloudLive, localLive] : [localLive, cloudLive];
    if (target && current) out.updated++;
    else if (target) out.added++;
    else if (current) out.removed++;
  }
  return out;
}

export function describeOverwrite(direction: 'local' | 'cloud', c: OverwriteCounts): string {
  const head = direction === 'local' ? '本机已与云端一致' : '云端已与本机一致';
  if (!c.updated && !c.added && !c.removed) return head;
  return `${head}：更新 ${c.updated} 项，新增 ${c.added} 项，删除 ${c.removed} 项`;
}

export function hasDifference(c: OverwriteCounts): boolean {
  return c.updated + c.added + c.removed > 0;
}

// ---------- 每一类显示什么 ----------

type Obj = Record<string, unknown>;
const obj = (v: unknown): Obj => (v && typeof v === 'object' && !Array.isArray(v) ? (v as Obj) : {});
const text = (v: unknown, fallback = NONE): string => (typeof v === 'string' && v.trim() ? v : fallback);

/** ssh-ed25519 → ED25519 这类给人看的名字 */
export function keyTypeName(type: string): string {
  if (type === 'ssh-ed25519' || type === 'sk-ssh-ed25519@openssh.com') return 'ED25519';
  if (type === 'ssh-rsa' || type.startsWith('rsa-sha2')) return 'RSA';
  if (type.startsWith('ecdsa-sha2') || type.startsWith('sk-ecdsa')) return 'ECDSA';
  if (type === 'ssh-dss') return 'DSA';
  return type || NONE;
}

/** 公钥（base64）的 SHA-256 指纹，写法和 ssh-keygen -l 一样：SHA256: 加 base64 去掉补齐 */
export async function keyFingerprint(b64: string): Promise<string> {
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    const bin = atob(b64);
    bytes = Uint8Array.from(bin, (ch) => ch.charCodeAt(0));
  } catch {
    return NONE;
  }
  const hash = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
  let s = '';
  for (const b of hash) s += String.fromCharCode(b);
  return `SHA256:${btoa(s).replace(/=+$/, '')}`;
}

/** known_hosts 一行：主机、密钥类型、公钥。@cert-authority 这类标记开头的跳过标记 */
export function splitKnownHost(line: string): { host: string; type: string; key: string } {
  const parts = line.trim().split(/\s+/);
  if (parts[0]?.startsWith('@')) parts.shift();
  return { host: parts[0] ?? '', type: parts[1] ?? '', key: parts[2] ?? '' };
}

interface Names {
  server: (id: string) => string | null;
  folder: (id: string | null) => string;
  key: (id: string) => string | null;
}

function namesFrom(entries: CompareEntry[]): Names {
  const pick = (collection: string) => {
    const m = new Map<string, Obj>();
    for (const e of entries) {
      if (e.collection !== collection) continue;
      const v = e.local?.value ?? e.cloud?.value;
      if (v !== undefined) m.set(e.id, obj(v));
    }
    return m;
  };
  const servers = pick('server');
  const folders = pick('folder');
  const keys = pick('key');
  return {
    server: (id) => (servers.has(id) ? text(servers.get(id)!.name, text(servers.get(id)!.host, id)) : null),
    folder: (id) => (id && folders.has(id) ? text(folders.get(id)!.name) : NONE),
    key: (id) => (keys.has(id) ? text(keys.get(id)!.name, id) : null),
  };
}

const SECRET_KINDS: [suffix: string, label: string][] = [
  ['.password', '的登录密码'],
  ['.privateKey', '的私钥内容'],
  ['.passphrase', '的私钥密码'],
  ['.stream', '的高性能模式凭据'],
];

export function secretLabel(id: string, names: Pick<Names, 'server' | 'key'>): string {
  for (const [suffix, label] of SECRET_KINDS) {
    if (!id.endsWith(suffix)) continue;
    const owner = id.slice(0, -suffix.length);
    const name = names.server(owner) ?? names.key(owner);
    return `「${name ?? owner}」${label}`;
  }
  return id;
}

interface CategorySpec {
  key: CloudCategoryKey;
  label: string;
  columns: string[];
  timeLabel: string;
  deviceLabel: string;
  compared: boolean;
  note?: string;
  fields: (value: unknown, e: CompareEntry, names: Names) => Promise<string[]> | string[];
  /** 不给就用修改时间 */
  time?: (value: unknown) => number | null;
  sort: (a: CloudItem, b: CloudItem) => number;
}

const byText = (i: number) => (a: CloudItem, b: CloudItem) => (a.fields[i] ?? '').localeCompare(b.fields[i] ?? '', 'zh-Hans-CN');
const byTimeDesc = (a: CloudItem, b: CloudItem) => b.modifiedAt - a.modifiedAt;

const SPECS: CategorySpec[] = [
  {
    key: 'server',
    label: '服务器',
    columns: ['名称', '地址', '文件夹'],
    timeLabel: '修改时间',
    deviceLabel: '修改设备',
    compared: true,
    fields: (v, e, names) => {
      const s = obj(v) as Partial<ServerRecord>;
      const host = text(s.host, '');
      const port = typeof s.port === 'number' ? s.port : 22;
      const user = text(s.user, '');
      const address = host ? `${user ? `${user}@` : ''}${host}:${port}` : NONE;
      return [text(s.name, host || e.id), address, names.folder(s.parentId ?? null)];
    },
    sort: byText(0),
  },
  {
    key: 'folder',
    label: '文件夹',
    columns: ['名称', '上级文件夹'],
    timeLabel: '修改时间',
    deviceLabel: '修改设备',
    compared: true,
    fields: (v, e, names) => {
      const f = obj(v) as Partial<FolderRecord>;
      return [text(f.name, e.id), names.folder(f.parentId ?? null)];
    },
    sort: byText(0),
  },
  {
    key: 'key',
    label: '私钥',
    columns: ['名称', '类型', '指纹'],
    timeLabel: '修改时间',
    deviceLabel: '修改设备',
    compared: true,
    fields: (v, e) => {
      const k = obj(v) as Partial<KeyRecord>;
      const alg = text(k.algorithm, '');
      const type = alg ? (/^(RSA|DSA)$/i.test(alg) && typeof k.bits === 'number' && k.bits > 0 ? `${alg} ${k.bits}` : alg) : NONE;
      return [text(k.name, e.id), type, text(k.fingerprint)];
    },
    sort: byText(0),
  },
  {
    key: 'secret',
    label: '密码和私钥内容',
    columns: ['条目', '内容'],
    timeLabel: '修改时间',
    deviceLabel: '修改设备',
    compared: true,
    note: '密码和私钥内容只在各设备本机解密，此处不显示。',
    fields: (_v, e, names) => [secretLabel(e.id, names), '已加密，不显示'],
    sort: byText(0),
  },
  {
    key: 'snippet',
    label: '快捷命令',
    columns: ['名称', '命令', '分类'],
    timeLabel: '修改时间',
    deviceLabel: '修改设备',
    compared: true,
    fields: (v, e) => {
      const s = obj(v) as Partial<Snippet>;
      return [text(s.name, e.id), text(s.cmd), text(s.group)];
    },
    sort: (a, b) => byText(2)(a, b) || byText(0)(a, b),
  },
  {
    key: 'history',
    label: '历史命令',
    columns: ['命令', '会话'],
    timeLabel: '时间',
    deviceLabel: '设备',
    compared: false,
    fields: (v) => {
      const h = obj(v) as Partial<HistoryEntry>;
      return [text(h.cmd), text(h.target)];
    },
    time: (v) => (typeof (v as HistoryEntry | null)?.at === 'number' ? (v as HistoryEntry).at : null),
    sort: byTimeDesc,
  },
  {
    key: 'recent',
    label: '最近连接',
    columns: ['服务器'],
    timeLabel: '连接时间',
    deviceLabel: '设备',
    compared: false,
    fields: (_v, e, names) => [names.server(e.id) ?? '已删除的服务器'],
    time: (v) => (typeof (v as RecentEntry | null)?.at === 'number' ? (v as RecentEntry).at : null),
    sort: byTimeDesc,
  },
  {
    key: 'known-host',
    label: '服务器指纹',
    columns: ['主机', '密钥类型', '指纹'],
    timeLabel: '修改时间',
    deviceLabel: '修改设备',
    compared: true,
    fields: async (v) => {
      const { host, type, key } = splitKnownHost(text(obj(v).line, ''));
      return [host || NONE, keyTypeName(type), key ? await keyFingerprint(key) : NONE];
    },
    sort: byText(0),
  },
];

/** 把对照材料整理成界面要的样子 */
export async function buildCloudData(entries: CompareEntry[], ctx: CloudContext): Promise<CloudData> {
  const names = namesFrom(entries);
  const deviceName = (hlc: string | null | undefined) => {
    if (!hlc) return ctx.selfName;
    const id = hlcDevice(hlc);
    if (id === ctx.selfDeviceId) return ctx.selfName;
    return ctx.devices.get(id) || REMOVED_DEVICE;
  };
  let tombstones = 0;
  const categories: CloudCategory[] = [];
  for (const spec of SPECS) {
    const items: CloudItem[] = [];
    let count = 0;
    for (const e of entries) {
      if (e.collection !== spec.key) continue;
      const c = compareEntry(e);
      if (!c) {
        tombstones++;
        continue;
      }
      if (!visible(e, c)) continue;
      if (e.cloud && !e.cloud.deleted) count++;
      const value = shownValue(e, c);
      // 哪一版在显示，就写哪一版的修改时间和设备
      const fromLocal = c === 'localOnly' || c === 'localNewer' || !e.cloud || e.cloud.deleted;
      const hlc = fromLocal ? (e.ledger?.[0] ?? null) : e.cloud!.hlc;
      const undecryptable = !fromLocal && e.cloud?.undecryptable && value === undefined;
      const fields = undecryptable ? ['（无法解密）', ...spec.columns.slice(1).map(() => NONE)] : await spec.fields(value, e, names);
      items.push({
        fields,
        modifiedAt: spec.time?.(value) ?? (hlc ? hlcTime(hlc) : ctx.readAt),
        modifiedBy: deviceName(hlc),
        compare: spec.compared ? c : null,
      });
    }
    items.sort(spec.sort);
    categories.push({
      key: spec.key,
      label: spec.label,
      columns: spec.columns,
      timeLabel: spec.timeLabel,
      deviceLabel: spec.deviceLabel,
      compared: spec.compared,
      count,
      items,
      ...(spec.note ? { note: spec.note } : {}),
    });
  }
  // meta 的墓碑不显示，但也算删除记录
  for (const e of entries) if (e.collection === 'meta' && !compareEntry(e)) tombstones++;
  return {
    account: ctx.account,
    usedBytes: ctx.usedBytes,
    quotaBytes: ctx.quotaBytes,
    readAt: ctx.readAt,
    categories,
    tombstones,
    pullPlan: overwritePlan(entries, 'local'),
    pushPlan: overwritePlan(entries, 'cloud'),
  };
}
