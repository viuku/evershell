import type { SecretStore } from '../types';
import { newId, readText, writeText } from './storage';
import { VersionedStore } from './versioned-store';

// 连接管理器的数据：文件夹 + 服务器，存在 localStorage。
// 每条记录带 id / updatedAt / deletedAt（软删除墓碑），方便以后按记录做云同步。
// deletedAt 也是回收站：进回收站满 30 天后不再列出、不能恢复，保险箱里的机密删掉（purgeExpiredTrash），记录本身留作墓碑。

export type AuthMethod = 'password' | 'key';
export type Protocol = 'ssh' | 'rdp';

export interface FolderRecord {
  id: string;
  name: string;
  parentId: string | null;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
}

export interface ForwardRule {
  id: string;
  type: 'local' | 'remote' | 'dynamic';
  bindHost: string;
  bindPort: number;
  targetHost: string;
  targetPort: number;
}

/**
 * “高级”页的字段。心跳、编码、终端类型、旧加密算法连接时生效（core/connect.ts 的 connectSettings，docs/specs/advanced-options.md）；
 * 跳板机、代理现在只存不生效
 */
export interface AdvancedOptions {
  jumpServerId: string | null;
  proxy: 'none' | 'http' | 'socks5';
  proxyHost: string;
  proxyPort: number;
  keepAliveSecs: number;
  encoding: string;
  termType: string;
  /**
   * 允许旧加密算法（docs/specs/legacy-algorithms.md），默认 false。后来加的字段，没升格式版本：
   * 旧数据没有这一项读成 false；读进来只认 true，别的值一律当 false
   */
  legacyAlgorithms: boolean;
}

/**
 * 远程桌面连接独有的设置（docs/specs/remote-desktop.md「数据格式」）。
 * 存在连接记录的可选字段 `rdp` 里，没升 evershell.hosts.v1 的版本
 */
export interface RdpOptions {
  /** 域，选填；空字符串表示不填 */
  domain: string;
  /** 分辨率：跟随窗口大小，或固定 */
  size: 'window' | 'fixed';
  /** 固定分辨率时的宽高，200～8192 */
  width: number;
  height: number;
  /** 和本机共享文字剪贴板 */
  clipboard: boolean;
  /** 声音：在本机播放 / 不播放 */
  audio: 'local' | 'off';
  /** ⌘ 键当作 Ctrl 键（只在 Mac 上有意义） */
  cmdAsCtrl: boolean;
}

export const DEFAULT_RDP: RdpOptions = {
  domain: '',
  size: 'window',
  width: 1920,
  height: 1080,
  clipboard: true,
  audio: 'local',
  cmdAsCtrl: true,
};

/** 远程桌面的默认端口 */
export const DEFAULT_RDP_PORT = 3389;

const RDP_MIN_SIZE = 200;
const RDP_MAX_SIZE = 8192;
const RDP_DOMAIN_MAX = 255;
/** 控制字符和会改变显示方向、看不见的格式字符 */
const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/g;

function rdpSize(v: unknown, fallback: number): number {
  if (typeof v !== 'number' || !Number.isFinite(v)) return fallback;
  return Math.min(RDP_MAX_SIZE, Math.max(RDP_MIN_SIZE, Math.round(v)));
}

/**
 * 远程桌面设置逐项检查：类型不对的用默认值，宽高取整并限制在 200～8192，域去掉控制字符、最长 255 个字符。
 * 只返回认识的 7 个字段（导入文件用它做白名单）；不是对象时整份用默认值
 */
export function normalizeRdp(raw: unknown): RdpOptions {
  const r = raw && typeof raw === 'object' && !Array.isArray(raw) ? (raw as Record<string, unknown>) : {};
  const d = DEFAULT_RDP;
  return {
    domain: typeof r.domain === 'string' ? Array.from(r.domain.replace(CONTROL_CHARS, '')).slice(0, RDP_DOMAIN_MAX).join('') : d.domain,
    size: r.size === 'window' || r.size === 'fixed' ? r.size : d.size,
    width: rdpSize(r.width, d.width),
    height: rdpSize(r.height, d.height),
    clipboard: typeof r.clipboard === 'boolean' ? r.clipboard : d.clipboard,
    audio: r.audio === 'local' || r.audio === 'off' ? r.audio : d.audio,
    cmdAsCtrl: typeof r.cmdAsCtrl === 'boolean' ? r.cmdAsCtrl : d.cmdAsCtrl,
  };
}

export interface ServerRecord {
  id: string;
  parentId: string | null;
  name: string;
  host: string;
  /** SSH 缺省 22，远程桌面缺省 3389 */
  port: number;
  /** 登录用户名；远程桌面是 Windows 用户名 */
  user: string;
  note: string;
  proto: Protocol;
  /** 远程桌面连接固定为 password */
  auth: AuthMethod;
  /** 认证方式是公钥时，用私钥库里的哪把（core/key-library.ts）；还没选为 null，连接时再问 */
  keyId: string | null;
  /** 原来用的私钥文件名，只用于提示（从别的软件导入、还没选私钥时）；搬进私钥库时用来起名 */
  keyLabel: string | null;
  /** SSH 用；远程桌面连接不用，照旧存默认值 */
  advanced: AdvancedOptions;
  forwards: ForwardRule[];
  /**
   * 远程桌面设置。proto 为 rdp 的记录读进来时一定有（normalizeHosts 补默认值、逐项检查）；
   * SSH 记录上出现时原样保留，不检查
   */
  rdp?: RdpOptions;
  createdAt: number;
  updatedAt: number;
  deletedAt: number | null;
  lastConnectedAt: number | null;
}

export interface HostsData {
  version: 1;
  folders: FolderRecord[];
  servers: ServerRecord[];
}

export const DEFAULT_ADVANCED: AdvancedOptions = {
  jumpServerId: null,
  proxy: 'none',
  proxyHost: '',
  proxyPort: 1080,
  // 2026-11-24 所有者定 15 秒（断网约 1 分钟发现，和 OpenSSH 的 ServerAliveInterval 15 一样）；以前是 30，见 migrateKeepAliveDefault
  keepAliveSecs: 15,
  encoding: 'UTF-8',
  termType: 'xterm-256color',
  legacyAlgorithms: false,
};

/** 以前的心跳默认值。那时这项设置不生效，存着 30 的都是没人动过的默认值 */
const OLD_DEFAULT_KEEPALIVE = 30;
const KEEPALIVE_MIGRATED_KEY = 'evershell.migrated.keepalive-15';

/**
 * 心跳默认值从 30 秒改成 15 秒（所有者 2026-11-24 定）：已保存、还是旧默认 30 秒的服务器一并改成 15 秒。
 * 只在主窗口启动时跑，每台设备只跑一次（记在本机，不同步）；连接清单只读时不跑。返回改了几台
 */
export function migrateKeepAliveDefault(
  flag: { done(): boolean; mark(): void } = {
    done: () => readText(KEEPALIVE_MIGRATED_KEY) === '1',
    mark: () => writeText(KEEPALIVE_MIGRATED_KEY, '1'),
  },
): number {
  if (flag.done() || hostsStore.readOnly) return 0;
  const stale = (s: ServerRecord) => s.advanced.keepAliveSecs === OLD_DEFAULT_KEEPALIVE;
  const count = hostsStore.get().servers.filter(stale).length;
  if (count > 0) {
    hostsStore.set((d) => ({
      ...d,
      servers: d.servers.map((s) =>
        stale(s) ? { ...s, advanced: { ...s.advanced, keepAliveSecs: DEFAULT_ADVANCED.keepAliveSecs } } : s,
      ),
    }));
  }
  flag.mark();
  return count;
}

/** 本版本认识的格式版本；读到更新的只读（core/versioned-store.ts） */
export const HOSTS_VERSION = 1;

const EMPTY: HostsData = { version: 1, folders: [], servers: [] };

export function normalizeHosts(raw: unknown, fallback: HostsData): HostsData {
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as Partial<HostsData>;
  if (!Array.isArray(r.folders) || !Array.isArray(r.servers)) return fallback;
  return {
    version: 1,
    folders: r.folders.filter((f) => f && typeof f.id === 'string' && typeof f.name === 'string'),
    servers: r.servers
      .filter((s) => s && typeof s.id === 'string' && typeof s.host === 'string')
      .map((s) => {
        const rdp = s.proto === 'rdp';
        return {
          ...s,
          port: Number(s.port) || (rdp ? DEFAULT_RDP_PORT : 22),
          note: s.note ?? '',
          proto: rdp ? 'rdp' : 'ssh',
          // 以前有个没做完的「密钥库」(keychain)，现在公钥都从私钥库选，当成 key。远程桌面只用密码
          auth: !rdp && ((s.auth as string) === 'key' || (s.auth as string) === 'keychain') ? 'key' : 'password',
          keyId: typeof s.keyId === 'string' ? s.keyId : null,
          keyLabel: s.keyLabel ?? null,
          // 不认识的字段原样留着（更新版本加的），免得写回时丢掉；旧加密算法只认 true
          advanced: { ...DEFAULT_ADVANCED, ...(s.advanced ?? {}), legacyAlgorithms: s.advanced?.legacyAlgorithms === true },
          forwards: Array.isArray(s.forwards) ? s.forwards : [],
          ...(rdp ? { rdp: withRdpDefaults(s.rdp) } : {}),
          deletedAt: s.deletedAt ?? null,
          lastConnectedAt: s.lastConnectedAt ?? null,
        };
      }),
  };
}

/** 连接清单里的远程桌面设置：认识的字段逐项检查；以后版本加的字段原样留着，免得写回时丢掉 */
function withRdpDefaults(raw: unknown): RdpOptions {
  const extra = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  return { ...extra, ...normalizeRdp(raw) };
}

export const hostsStore = new VersionedStore<HostsData>('evershell.hosts.v1', EMPTY, normalizeHosts, HOSTS_VERSION);

/** 连接清单是更新版本写的、当前只读时，界面上的说明 */
export const HOSTS_READ_ONLY_HINT = '连接数据由更新版本的 EverShell 保存，当前为只读';
export const HOSTS_READ_ONLY_MESSAGE = '连接数据由更新版本的 EverShell 保存，当前版本只能查看。如需修改，请使用更新版本的 EverShell。';

/** 新建 / 编辑弹窗提交的字段 */
export type ServerInput = Pick<
  ServerRecord,
  'name' | 'parentId' | 'host' | 'port' | 'user' | 'note' | 'proto' | 'auth' | 'keyId' | 'keyLabel' | 'advanced' | 'forwards' | 'rdp'
>;

/** 只读时新建抛错（界面先拦下，提示 HOSTS_READ_ONLY_MESSAGE）；其他修改直接不做 */
export function addServer(input: ServerInput): ServerRecord {
  if (hostsStore.readOnly) throw new Error(HOSTS_READ_ONLY_MESSAGE);
  const now = Date.now();
  const record: ServerRecord = {
    id: newId('srv'),
    ...input,
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    lastConnectedAt: null,
  };
  hostsStore.set((d) => ({ ...d, servers: [...d.servers, record] }));
  return record;
}

export function updateServer(id: string, patch: Partial<ServerInput>): void {
  if (hostsStore.readOnly) return;
  hostsStore.set((d) => ({
    ...d,
    servers: d.servers.map((s) => (s.id === id ? { ...s, ...patch, updatedAt: Date.now() } : s)),
  }));
}

// ---------- 回收站 ----------

/** 进回收站后保留多久；到期后不再列出、不能恢复，保存的机密一并删掉 */
export const TRASH_RETENTION_DAYS = 30;
const DAY_MS = 24 * 60 * 60 * 1000;
export const TRASH_RETENTION_MS = TRASH_RETENTION_DAYS * DAY_MS;
/** 开着的窗口多久清理一次回收站（purgeExpiredTrash） */
export const TRASH_PURGE_INTERVAL_MS = 60 * 60 * 1000;

/** 进回收站满 30 天 */
export function isTrashExpired(r: { deletedAt: number | null }, now: number): boolean {
  return r.deletedAt !== null && now - r.deletedAt >= TRASH_RETENTION_MS;
}

/**
 * 回收站里还能留几天（向上取整，1 到 30）；没删除或已到期为 null。
 * now 可能比 deletedAt 早（界面上的 now 每小时才更新一次，或别的设备时钟快），不会超过 30
 */
export function trashDaysLeft(r: { deletedAt: number | null }, now: number): number | null {
  if (r.deletedAt === null || isTrashExpired(r, now)) return null;
  const days = Math.ceil((r.deletedAt + TRASH_RETENTION_MS - now) / DAY_MS);
  return Math.min(TRASH_RETENTION_DAYS, Math.max(1, days));
}

/** 把 parentId 往上的一串文件夹都移出回收站（只动文件夹本身，不动里面别的东西） */
function restoreAncestors(folders: FolderRecord[], parentId: string | null, now: number): FolderRecord[] {
  const chain = new Set<string>();
  for (let cur = parentId; cur && !chain.has(cur); cur = folders.find((f) => f.id === cur)?.parentId ?? null) chain.add(cur);
  if (![...chain].some((id) => folders.find((f) => f.id === id)?.deletedAt)) return folders;
  return folders.map((f) => (chain.has(f.id) && f.deletedAt ? { ...f, deletedAt: null, updatedAt: now } : f));
}

/**
 * 删除或恢复一台服务器。已经是那个状态的不动（不改 deletedAt 和 updatedAt，同步不会当成新改动）；
 * 到期的不能恢复。恢复时它所在的文件夹如果也在回收站里，一并恢复，不然列表里找不到它。
 */
export function withServerDeleted(data: HostsData, id: string, deleted: boolean, now: number): HostsData {
  const target = data.servers.find((s) => s.id === id);
  if (!target || !!target.deletedAt === deleted) return data;
  if (!deleted && isTrashExpired(target, now)) return data;
  return {
    ...data,
    folders: deleted ? data.folders : restoreAncestors(data.folders, target.parentId, now),
    servers: data.servers.map((s) => (s.id === id ? { ...s, deletedAt: deleted ? now : null, updatedAt: now } : s)),
  };
}

/**
 * 删除文件夹：它和里面还没删除的子文件夹、服务器一起进回收站，用同一个 deletedAt；
 * 之前单独删掉的保持原样。恢复：只恢复 deletedAt 和它相同的（也就是随它一起删的），
 * 并恢复它的上级文件夹。到期的不能恢复。
 */
export function withFolderDeleted(data: HostsData, id: string, deleted: boolean, now: number): HostsData {
  const target = data.folders.find((f) => f.id === id);
  if (!target || !!target.deletedAt === deleted) return data;

  if (deleted) {
    const ids = new Set<string>([id]);
    let grew = true;
    while (grew) {
      grew = false;
      for (const f of data.folders) {
        if (f.parentId && ids.has(f.parentId) && !ids.has(f.id)) {
          ids.add(f.id);
          grew = true;
        }
      }
    }
    const mark = <R extends { deletedAt: number | null }>(r: R): R => (r.deletedAt ? r : { ...r, deletedAt: now, updatedAt: now });
    return {
      ...data,
      folders: data.folders.map((f) => (ids.has(f.id) ? mark(f) : f)),
      servers: data.servers.map((s) => (s.parentId && ids.has(s.parentId) ? mark(s) : s)),
    };
  }

  if (isTrashExpired(target, now)) return data;
  const stamp = target.deletedAt;
  // 从这个文件夹往下，只经过被恢复的文件夹：单独删掉的子文件夹和它里面的东西留在回收站
  const restored = new Set<string>([id]);
  const queue = [id];
  while (queue.length > 0) {
    const parent = queue.shift()!;
    for (const f of data.folders) {
      if (f.parentId === parent && f.deletedAt === stamp && !restored.has(f.id)) {
        restored.add(f.id);
        queue.push(f.id);
      }
    }
  }
  const folders = restoreAncestors(
    data.folders.map((f) => (restored.has(f.id) ? { ...f, deletedAt: null, updatedAt: now } : f)),
    target.parentId,
    now,
  );
  return {
    ...data,
    folders,
    servers: data.servers.map((s) =>
      s.parentId && restored.has(s.parentId) && s.deletedAt === stamp ? { ...s, deletedAt: null, updatedAt: now } : s,
    ),
  };
}

export function setServerDeleted(id: string, deleted: boolean): void {
  if (hostsStore.readOnly) return;
  const before = hostsStore.get();
  const next = withServerDeleted(before, id, deleted, Date.now());
  if (next !== before) hostsStore.set(next);
}

/** 文件夹进出回收站，规则见 withFolderDeleted */
export function setFolderDeleted(id: string, deleted: boolean): void {
  if (hostsStore.readOnly) return;
  const before = hostsStore.get();
  const next = withFolderDeleted(before, id, deleted, Date.now());
  if (next !== before) hostsStore.set(next);
}

/** 服务器在保险箱里的机密条目，和 core/connect.ts 的 secretKeys 一致（测试里核对） */
export function serverSecretIds(id: string): string[] {
  return [`${id}.password`, `${id}.privateKey`, `${id}.passphrase`];
}

/**
 * 清理回收站：进回收站满 30 天的服务器，删掉它在保险箱里保存的密码、私钥、口令。
 * 记录本身保留（deletedAt 是墓碑，同步靠它把删除传给其他设备），只是不再列出、不能恢复；文件夹没有机密，只隐藏。
 * 连接管理器打开时和之后每小时调用一次；主窗口启动时也可以调。返回删掉的机密条数。
 * 连接清单是更新版本写的（只读）时不清理：看不懂新版本的规则，不动它的机密。
 */
export async function purgeExpiredTrash(secrets: SecretStore, now: number = Date.now()): Promise<number> {
  if (!secrets.available || hostsStore.readOnly) return 0;
  let removed = 0;
  for (const s of hostsStore.get().servers) {
    if (!isTrashExpired(s, now)) continue;
    for (const secretId of serverSecretIds(s.id)) {
      try {
        // 先查再删：已经清理过的不再写保险箱
        if ((await secrets.get(secretId)) === null) continue;
        await secrets.remove(secretId);
        removed++;
      } catch {
        // 保险箱暂时不可用，下次再清
      }
    }
  }
  return removed;
}

export function touchServerConnected(id: string): void {
  hostsStore.set((d) => ({
    ...d,
    servers: d.servers.map((s) => (s.id === id ? { ...s, lastConnectedAt: Date.now() } : s)),
  }));
}

export function addFolder(name: string, parentId: string | null): FolderRecord {
  if (hostsStore.readOnly) throw new Error(HOSTS_READ_ONLY_MESSAGE);
  const now = Date.now();
  const record: FolderRecord = { id: newId('dir'), name, parentId, createdAt: now, updatedAt: now, deletedAt: null };
  hostsStore.set((d) => ({ ...d, folders: [...d.folders, record] }));
  return record;
}

export function renameFolder(id: string, name: string): void {
  if (hostsStore.readOnly) return;
  hostsStore.set((d) => ({
    ...d,
    folders: d.folders.map((f) => (f.id === id ? { ...f, name, updatedAt: Date.now() } : f)),
  }));
}

/** 列表里看得见（没删除、上级文件夹都在且没删除）的服务器有几台，和连接管理器不勾「显示已删除」时列出的一致 */
export function visibleServerCount(data: HostsData): number {
  const folders = new Map(data.folders.map((f) => [f.id, f]));
  const memo = new Map<string, boolean>();
  const folderVisible = (id: string, depth = 0): boolean => {
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const f = folders.get(id);
    const ok = !!f && !f.deletedAt && depth < 50 && (f.parentId === null || folderVisible(f.parentId, depth + 1));
    memo.set(id, ok);
    return ok;
  };
  return data.servers.filter((s) => !s.deletedAt && (s.parentId === null || folderVisible(s.parentId))).length;
}

export function getServer(data: HostsData, id: string | null | undefined): ServerRecord | null {
  if (!id) return null;
  return data.servers.find((s) => s.id === id) ?? null;
}

export function getFolder(data: HostsData, id: string | null | undefined): FolderRecord | null {
  if (!id) return null;
  return data.folders.find((f) => f.id === id) ?? null;
}

/** 文件夹的完整路径，形如 /家里/网络设备；根目录是 / */
export function folderPath(data: HostsData, folderId: string | null): string {
  const parts: string[] = [];
  let cur = getFolder(data, folderId);
  let guard = 0;
  while (cur && guard++ < 50) {
    parts.unshift(cur.name);
    cur = getFolder(data, cur.parentId);
  }
  return `/${parts.join('/')}`;
}

/** 位置下拉框的选项：按树的顺序列出所有未删除文件夹 */
export function folderOptions(data: HostsData): { id: string; label: string }[] {
  const out: { id: string; label: string }[] = [];
  const walk = (parentId: string | null, prefix: string) => {
    for (const f of data.folders) {
      if (f.parentId !== parentId || f.deletedAt) continue;
      const label = prefix ? `${prefix} / ${f.name}` : f.name;
      out.push({ id: f.id, label });
      walk(f.id, label);
    }
  };
  walk(null, '');
  return out;
}
