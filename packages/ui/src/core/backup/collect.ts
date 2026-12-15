import type { SecretStore } from '../../types';
import { hostsStore, serverSecretIds, type FolderRecord, type HostsData } from '../hosts-store';
import { historyStore, type HistoryEntry } from '../history-store';
import { keySecrets, keysStore, liveKeys, type KeysData } from '../key-library';
import { KnownHostsStore } from '../known-hosts';
import { recentsStore, type RecentEntry } from '../recents-store';
import { currentSnippetData, type Snippet } from '../snippets-store';
import { readJson, readText } from '../storage';
import type { BackupData } from './format';
import { countKnownHosts } from './known-hosts';

// 导出备份：从本机各个存储收集数据（docs/specs/backup.md「备份里有什么」）。
// 机密不经过前端：这里只列出要带上的保险箱条目编号，平台自己去取。

/** 外观三项的存储键，和各自 store 用的一致（core/terminal-appearance.ts、core/settings.ts） */
export const TERMINAL_APPEARANCE_KEY = 'evershell.terminal-appearance.v1';
export const TERMINAL_BG_IMAGE_KEY = 'evershell.terminal-bg-image';
export const APPEARANCE_MODE_KEY = 'evershell.appearance-mode';

/** 导出要用的本机数据；导回时 LocalState 也是这个样子 */
export interface BackupSources {
  hosts: HostsData;
  keys: KeysData;
  snippets: Snippet[];
  /** 分类清单，已和命令里引用到的合并（listGroups） */
  groups: string[];
  history: HistoryEntry[];
  recents: RecentEntry[];
  /** known_hosts 文本 */
  knownHosts: string;
  /** 存储键里的原文（解析过的 JSON），本机没存过为 null */
  terminalAppearance: unknown | null;
  terminalBackground: string | null;
  appearanceMode: unknown | null;
}

export interface ExportCounts {
  servers: number;
  folders: number;
  keys: number;
  snippets: number;
  history: number;
  knownHosts: number;
  /** 带不带外观设置（配色字号、背景图、深浅色有一样存过就算） */
  appearance: boolean;
}

/** 在回收站里，或者上级文件夹有一层在回收站里（列表里看不见的） */
function trashedFolders(folders: FolderRecord[]): (id: string | null) => boolean {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const memo = new Map<string, boolean>();
  const trashed = (id: string | null, depth = 0): boolean => {
    if (!id) return false;
    const cached = memo.get(id);
    if (cached !== undefined) return cached;
    const f = byId.get(id);
    // 找不到的上级文件夹不算在回收站：导回时放根目录
    const out = !!f && (f.deletedAt !== null || (depth < 64 && f.parentId !== id && trashed(f.parentId, depth + 1)));
    memo.set(id, out);
    return out;
  };
  return trashed;
}

/**
 * 整理导出的 data 和要带上的机密编号。不带回收站里的连接和文件夹（连同名下的机密）、已删除的私钥；
 * 私钥库不带 migratedServerKeys（每台设备自己的搬家进度）
 */
export function collectBackup(src: BackupSources): { data: BackupData; secretIds: string[]; counts: ExportCounts } {
  const inTrash = trashedFolders(src.hosts.folders);
  const folders = src.hosts.folders.filter((f) => f.deletedAt === null && !inTrash(f.id));
  const servers = src.hosts.servers.filter((s) => s.deletedAt === null && !inTrash(s.parentId));
  const keys = liveKeys(src.keys);
  const serverIds = new Set(servers.map((s) => s.id));

  const data: BackupData = {
    hosts: { version: src.hosts.version, folders, servers },
    keys: { version: src.keys.version, keys },
    snippets: src.snippets,
    snippetGroups: src.groups,
    history: src.history,
    recents: src.recents.filter((r) => serverIds.has(r.serverId)),
    knownHosts: src.knownHosts,
  };
  // 本机没存过的外观项不写；背景图片没有时写 null
  if (src.terminalAppearance !== null) data.terminalAppearance = src.terminalAppearance;
  data.terminalBackground = src.terminalBackground;
  if (src.appearanceMode !== null) data.appearanceMode = src.appearanceMode;

  const secretIds = [
    ...servers.flatMap((s) => serverSecretIds(s.id)),
    ...keys.flatMap((k) => [keySecrets.text(k.id), keySecrets.passphrase(k.id)]),
  ];

  return {
    data,
    secretIds: [...new Set(secretIds)],
    counts: {
      servers: servers.length,
      folders: folders.length,
      keys: keys.length,
      snippets: src.snippets.length,
      history: src.history.length,
      knownHosts: countKnownHosts(src.knownHosts),
      appearance: src.terminalAppearance !== null || src.terminalBackground !== null || src.appearanceMode !== null,
    },
  };
}

/** 连接或私钥库是更新版本保存的（只读）时，导出和导回都不做：本版本看不全，导出会丢掉新字段，导回写不进去 */
export const HOSTS_READ_ONLY_BACKUP = '连接数据由更新版本的 EverShell 保存，请使用更新版本的 EverShell 备份和恢复';
export const KEYS_READ_ONLY_BACKUP = '私钥库由更新版本的 EverShell 保存，请使用更新版本的 EverShell 备份和恢复';

/** 本机数据只读时的说明，可以备份和恢复时为 null */
export function backupReadOnlyReason(): string | null {
  if (hostsStore.readOnly) return HOSTS_READ_ONLY_BACKUP;
  if (keysStore.readOnly) return KEYS_READ_ONLY_BACKUP;
  return null;
}

/**
 * 从正式的各个存储读出 BackupSources（导出用，导回时也拿它当本机现状）。指纹记录读不出来时抛错：
 * 不能当成没有，否则导出时会悄悄少一项。本机数据只读时抛错（backupReadOnlyReason）
 */
export async function readBackupSources(secrets: SecretStore): Promise<BackupSources> {
  const readOnly = backupReadOnlyReason();
  if (readOnly) throw new Error(readOnly);
  const lines = await new KnownHostsStore(secrets).lines();
  // 异步的读完再一次性读各个 store，中间不等别的
  const { groups, snippets } = currentSnippetData();
  return {
    hosts: hostsStore.get(),
    keys: keysStore.get(),
    snippets,
    groups,
    history: historyStore.get(),
    recents: recentsStore.get(),
    knownHosts: lines.length ? `${lines.join('\n')}\n` : '',
    terminalAppearance: readJson<unknown>(TERMINAL_APPEARANCE_KEY, null),
    terminalBackground: readText(TERMINAL_BG_IMAGE_KEY),
    appearanceMode: readJson<unknown>(APPEARANCE_MODE_KEY, null),
  };
}
