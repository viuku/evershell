import { serverSecretIds, type FolderRecord, type HostsData, type ServerRecord } from '../hosts-store';
import { capHistory, type HistoryEntry } from '../history-store';
import { keySecrets, type KeyRecord, type KeysData } from '../key-library';
import { RECENTS_MAX, type RecentEntry } from '../recents-store';
import type { Snippet } from '../snippets-store';
import { upsertById } from '../sync/collections';
import { stableJson } from '../sync/digest';
import { serverShape } from '../sync/merge';
import type { BackupSources } from './collect';
import { hostCandidates, knownHostsLines, mergeKnownHosts } from './known-hosts';
import {
  cleanAppearanceMode,
  cleanFolder,
  cleanKey,
  cleanServer,
  cleanSnippet,
  isSecretEntryId,
  normalizeTerminalAppearance,
  parseBackupData,
  splitSecretId,
} from './parse';

// 导回备份的合并方案（docs/specs/backup.md「导回时的合并规则」1～8 条）。纯函数：给本机现状和解密出来的 data，
// 算出预览表、冲突清单，用户选了「保留本机的」或「使用备份中的」以后再算出要写的东西。
// 原则：只加不删。去重的比较办法和云同步第一次登录一致（core/sync/merge.ts）。

/** 导回时的本机现状 */
export interface LocalState extends BackupSources {
  /** 本机保险箱已有的条目（平台 existingSecrets 查出来的），只看有没有 */
  secretIds: ReadonlySet<string>;
}

/** 预览表的一行 */
export interface RestoreRow {
  kind: 'servers' | 'folders' | 'keys' | 'secrets' | 'snippets' | 'history' | 'knownHosts' | 'appearance';
  /** 新增（含本机回收站里、按备份恢复的） */
  added: number;
  /** 已存在：完全一样的、去重合并的 */
  existing: number;
  /** 同一条记录两边内容不同；机密看不到内容，为 null */
  different: number | null;
  /** 网页版跳过的机密 */
  skipped: number;
}

export type RestoreKind = RestoreRow['kind'];

export interface RestoreConflict {
  kind: RestoreKind;
  id: string;
  label: string;
}

/**
 * 相对本机的改动。applyRestore 按它在写入那一刻的最新数据上重放，而不是把预览时算好的整份写回：
 * 预览到点「导入」之间别的窗口改了连接、终端记了历史，整份写回会把这些盖掉（同 sync 规格第一次合并第 5 步）
 */
export interface RestoreChanges {
  /** 按编号新增或整条替换 */
  folders: FolderRecord[];
  servers: ServerRecord[];
  keys: KeyRecord[];
  /** 备份里带着旧式跟着服务器存的私钥：清掉私钥库的“已搬家”标记，下次启动搬进私钥库 */
  resetKeyMigration: boolean;
  snippets: Snippet[];
  /** 并进分类清单的分类（排在本机的后面） */
  groups: string[];
  /** 新增的历史命令、最近连接 */
  history: HistoryEntry[];
  recents: RecentEntry[];
}

export interface RestoreSummary {
  added: Record<RestoreKind, number>;
  /** 已存在、未改动的条数（不算机密） */
  existing: number;
  conflicts: number;
  choice: 'local' | 'backup';
  /** 网页版跳过的密码和私钥 */
  skippedSecrets: number;
  skippedSections: string[];
}

export interface RestoreResult {
  hosts: HostsData;
  keys: KeysData;
  snippets: Snippet[];
  groups: string[];
  history: HistoryEntry[];
  recents: RecentEntry[];
  /** 要加进 known_hosts 的行；写入时再和当时的记录比一遍 */
  knownHostsAdd: string[];
  /** 反算哈希过的主机名用的候选（本机和备份里所有连接的地址），写入时再比一遍要用 */
  knownHostNames: string[];
  /** 清理过的终端外观，null = 不动 */
  terminalAppearance: unknown | null;
  /** 背景图片的 data URL；undefined = 不动（导回不会清掉本机的图片） */
  terminalBackground: string | null | undefined;
  /** 清理过的深浅色，null = 不动 */
  appearanceMode: unknown | null;
  /** 交给平台 applySecrets：from 是备份里的编号，to 是本机编号 */
  secretWrites: { from: string; to: string }[];
  summary: RestoreSummary;
  /** 见 RestoreChanges */
  changes: RestoreChanges;
}

export interface RestorePlan {
  rows: RestoreRow[];
  conflicts: RestoreConflict[];
  /** 带启动命令的连接。连接现在还没有启动命令这项设置，始终为空；以后加了在这里列出，由用户确认 */
  startupCommands: { name: string; command: string }[];
  /** 版本比本机新而跳过的项的中文名 */
  skippedSections: string[];
  resolve(choice: 'local' | 'backup'): RestoreResult;
}

// ---------- 小工具 ----------

/** 备份里的一条记录和本机的关系 */
type Verdict = 'new' | 'restore' | 'same' | 'conflict' | 'dedup';

/** 最后用备份里的这条：新增、从回收站恢复、冲突时选了「使用备份中的」 */
function takesBackup(c: { verdict: Verdict }, choice: 'local' | 'backup'): boolean {
  return c.verdict === 'new' || c.verdict === 'restore' || (c.verdict === 'conflict' && choice === 'backup');
}

function mapId(map: Map<string, string>, id: string | null): string | null {
  return id === null ? null : (map.get(id) ?? id);
}

/** 比较内容时去掉的字段：时间不算不同 */
function withoutTimes(x: object): unknown {
  const { createdAt: _c, updatedAt: _u, lastConnectedAt: _l, ...rest } = x as Record<string, unknown>;
  return rest;
}

function sameJson(a: unknown, b: unknown): boolean {
  return stableJson(a) === stableJson(b);
}

function firstById<T extends { id: string }>(list: readonly T[]): Map<string, T> {
  const out = new Map<string, T>();
  for (const x of list) if (!out.has(x.id)) out.set(x.id, x);
  return out;
}

/** 文件夹按深度排：父文件夹先去重，子文件夹拿映射后的父 id 去比 */
function depthOf(folders: FolderRecord[]): (f: FolderRecord) => number {
  const byId = new Map(folders.map((f) => [f.id, f]));
  return (f) => {
    let d = 0;
    let p = f.parentId;
    const seen = new Set<string>();
    while (p && byId.has(p) && !seen.has(p) && d < 64) {
      seen.add(p);
      d++;
      p = byId.get(p)!.parentId;
    }
    return d;
  };
}

/** 上级链绕回自己的文件夹放到根目录；只改 canFix 允许的（本机原有的不动） */
function breakCycles(folders: FolderRecord[], canFix: (id: string) => boolean): FolderRecord[] {
  const byId = new Map(folders.map((f) => [f.id, f]));
  const fixed = new Set<string>();
  for (const f of folders) {
    if (!canFix(f.id)) continue;
    const seen = new Set<string>();
    let p = byId.get(f.id)!.parentId;
    while (p && byId.has(p)) {
      if (p === f.id) {
        byId.set(f.id, { ...byId.get(f.id)!, parentId: null });
        fixed.add(f.id);
        break;
      }
      if (seen.has(p) || seen.size > 64) break;
      seen.add(p);
      p = byId.get(p)!.parentId;
    }
  }
  return fixed.size ? folders.map((f) => (fixed.has(f.id) ? byId.get(f.id)! : f)) : folders;
}

// ---------- 历史、最近连接、分类：apply 时在最新数据上重放也用这几个 ----------

/** 历史按编号合并（本机已有的编号不动），按时间新的在前，裁到本机上限（capHistory） */
export function mergeHistory(current: HistoryEntry[], add: readonly HistoryEntry[]): HistoryEntry[] {
  const have = new Set(current.map((h) => h.id));
  const fresh = add.filter((h) => !have.has(h.id));
  if (!fresh.length) return current;
  return capHistory([...current, ...fresh].sort((a, b) => b.at - a.at));
}

/** 最近连接按服务器合并，同一台留新的，裁到 RECENTS_MAX */
export function mergeRecents(current: RecentEntry[], add: readonly RecentEntry[]): RecentEntry[] {
  if (!add.length) return current;
  const at = new Map<string, number>();
  for (const r of [...current, ...add]) at.set(r.serverId, Math.max(at.get(r.serverId) ?? -Infinity, r.at));
  return [...at]
    .map(([serverId, t]) => ({ serverId, at: t }))
    .sort((a, b) => b.at - a.at)
    .slice(0, RECENTS_MAX);
}

/** 分类取并集，本机的顺序在前 */
export function mergeGroups(current: string[], add: readonly string[]): string[] {
  const merged = [...new Set([...current, ...add])];
  return merged.length === current.length ? current : merged;
}

/**
 * 界面拿去问平台 existingSecrets 的条目编号：本机所有服务器（含回收站里的）的三种、本机私钥库每把私钥的两种，
 * 加上备份里的机密编号，去重。查出来的结果做 LocalState.secretIds
 */
export function secretIdsToCheck(local: BackupSources, backupSecretIds: string[]): string[] {
  return [
    ...new Set([
      ...local.hosts.servers.flatMap((s) => serverSecretIds(s.id)),
      ...local.keys.keys.flatMap((k) => [keySecrets.text(k.id), keySecrets.passphrase(k.id)]),
      ...backupSecretIds.filter(isSecretEntryId),
    ]),
  ];
}

// ---------- 合并方案 ----------

interface Classified<T> {
  /** 备份里的记录，引用已换算成本机的编号 */
  record: T;
  verdict: Verdict;
  /** 最后落到本机的编号（去重时是本机那条的） */
  target: string;
}

/**
 * 算合并方案。rawData 是平台 open 交回的 data 原文，backupSecretIds 是备份里机密的编号；
 * opts.vault 为 false（网页版没有保险箱）时机密全部跳过、只计数。数据不是 JSON 对象时抛错
 */
export function planRestore(
  local: LocalState,
  rawData: string,
  backupSecretIds: string[],
  opts: { vault: boolean; now?: number },
): RestorePlan {
  const now = opts.now ?? Date.now();
  const b = parseBackupData(rawData, now);
  const conflicts: RestoreConflict[] = [];

  const localFolders = firstById(local.hosts.folders);
  const localServers = firstById(local.hosts.servers);
  const localKeys = firstById(local.keys.keys);
  const localSnippets = firstById(local.snippets);
  const liveIds = (xs: { id: string; deletedAt: number | null }[]) => new Set(xs.filter((x) => x.deletedAt === null).map((x) => x.id));
  const localLiveFolders = liveIds(local.hosts.folders);
  const localLiveServers = liveIds(local.hosts.servers);
  const localLiveKeys = liveIds(local.keys.keys);

  // 服务器和私钥的机密在保险箱里共用一套编号：编号和另一种记录撞了的丢掉，免得借机改写别人名下的机密
  const bKeysRaw = b.keys ?? [];
  const bServersRaw = b.hosts?.servers ?? [];
  const bKeyIdsRaw = new Set(bKeysRaw.map((k) => k.id));
  const bServers0 = bServersRaw.filter((s) => !localKeys.has(s.id) && !bKeyIdsRaw.has(s.id));
  const bKeys = bKeysRaw.filter((k) => !localServers.has(k.id));

  // ---------- 引用：指向备份里或本机现有的记录才留，否则置空（文件夹放根目录） ----------
  const bFolderIds = new Set((b.hosts?.folders ?? []).map((f) => f.id));
  const bKeyIds = new Set(bKeys.map((k) => k.id));
  const bServerIds = new Set(bServers0.map((s) => s.id));
  const folderOk = (id: string | null) => id !== null && (bFolderIds.has(id) || localLiveFolders.has(id));
  const bFolders = breakCycles(
    (b.hosts?.folders ?? []).map((f) => (f.parentId === null || folderOk(f.parentId) ? f : { ...f, parentId: null })),
    () => true,
  );
  const bServers = bServers0.map((s) => {
    const parentId = folderOk(s.parentId) ? s.parentId : null;
    const keyId = s.keyId !== null && (bKeyIds.has(s.keyId) || localLiveKeys.has(s.keyId)) ? s.keyId : null;
    const jump = s.advanced.jumpServerId;
    const jumpServerId = jump !== null && jump !== s.id && (bServerIds.has(jump) || localLiveServers.has(jump)) ? jump : null;
    if (parentId === s.parentId && keyId === s.keyId && jumpServerId === jump) return s;
    return { ...s, parentId, keyId, advanced: { ...s.advanced, jumpServerId } };
  });

  // ---------- 去重：备份里编号本机没有的，和本机现有（不在回收站）的比 ----------
  const folderMap = new Map<string, string>();
  const depth = depthOf(bFolders);
  const liveLocalFolders = local.hosts.folders.filter((f) => f.deletedAt === null);
  for (const f of bFolders.filter((x) => !localFolders.has(x.id)).sort((x, y) => depth(x) - depth(y))) {
    const parent = mapId(folderMap, f.parentId);
    const match = liveLocalFolders.find((l) => l.name === f.name && l.parentId === parent);
    if (match) folderMap.set(f.id, match.id);
  }

  // 私钥：公钥指纹和名称都相同
  const keyMap = new Map<string, string>();
  const liveLocalKeys = local.keys.keys.filter((k) => k.deletedAt === null);
  for (const k of bKeys) {
    if (localKeys.has(k.id) || !k.fingerprint) continue;
    const match = liveLocalKeys.find((l) => l.fingerprint === k.fingerprint && l.name === k.name);
    if (match) keyMap.set(k.id, match.id);
  }

  // 服务器：除编号、时间以外的设置全部相同（引用按去重后的编号比）；跳板机可能后去重，反复比到没有新的
  const serverMap = new Map<string, string>();
  const mapRef = (x: string | null, kind: 'parent' | 'key' | 'jump') =>
    mapId(kind === 'parent' ? folderMap : kind === 'key' ? keyMap : serverMap, x);
  const localShape = (s: ServerRecord) => stableJson(serverShape(cleanServer(s) ?? s, (x) => x));
  const localServerShapes = local.hosts.servers.filter((s) => s.deletedAt === null).map((s) => ({ id: s.id, shape: localShape(s) }));
  const serverCandidates = bServers.filter((s) => !localServers.has(s.id));
  for (let grew = true; grew; ) {
    grew = false;
    for (const s of serverCandidates) {
      if (serverMap.has(s.id)) continue;
      const shape = stableJson(serverShape(s, mapRef));
      const match = localServerShapes.find((l) => l.shape === shape);
      if (match) {
        serverMap.set(s.id, match.id);
        grew = true;
      }
    }
  }

  // 快捷命令：名称、命令、分类、回车方式都相同
  const snippetMap = new Map<string, string>();
  for (const s of b.snippets) {
    if (localSnippets.has(s.id)) continue;
    const match = local.snippets.find((l) => l.name === s.name && l.cmd === s.cmd && l.group === s.group && !!l.noEnter === !!s.noEnter);
    if (match) snippetMap.set(s.id, match.id);
  }

  // ---------- 逐条定性 ----------
  const classify = <T extends { id: string }>(
    record: T,
    dedup: Map<string, string>,
    localOf: Map<string, T & { deletedAt?: number | null }>,
    same: (mine: T, theirs: T) => boolean,
  ): Classified<T> => {
    const deduped = dedup.get(record.id);
    if (deduped) return { record, verdict: 'dedup', target: deduped };
    const mine = localOf.get(record.id);
    if (!mine) return { record, verdict: 'new', target: record.id };
    if (mine.deletedAt) return { record, verdict: 'restore', target: record.id };
    return { record, verdict: same(mine, record) ? 'same' : 'conflict', target: record.id };
  };

  const folders = bFolders.map((f) =>
    classify({ ...f, parentId: mapId(folderMap, f.parentId) }, folderMap, localFolders, (mine, theirs) =>
      sameJson(withoutTimes(cleanFolder(mine) ?? mine), withoutTimes(theirs)),
    ),
  );
  const keys = bKeys.map((k) =>
    classify(k, keyMap, localKeys, (mine, theirs) => sameJson(withoutTimes(cleanKey(mine) ?? mine), withoutTimes(theirs))),
  );
  const servers = bServers.map((s) => {
    const remapped: ServerRecord = {
      ...s,
      parentId: mapRef(s.parentId, 'parent'),
      keyId: mapRef(s.keyId, 'key'),
      advanced: { ...s.advanced, jumpServerId: mapRef(s.advanced.jumpServerId, 'jump') },
    };
    return classify(remapped, serverMap, localServers, (mine, theirs) => localShape(mine) === stableJson(serverShape(theirs, (x) => x)));
  });
  const snippets = b.snippets.map((s) =>
    classify(s, snippetMap, localSnippets, (mine, theirs) => {
      const { updatedAt: _a, ...x } = cleanSnippet(mine) ?? mine;
      const { updatedAt: _b, ...y } = theirs;
      return sameJson(x, y);
    }),
  );

  // 冲突清单按本机的名称列，用户认得的是本机那条
  const conflictOf = <T extends { id: string }>(kind: RestoreKind, list: Classified<T>[], local: Map<string, T>, label: (x: T) => string) => {
    for (const c of list) if (c.verdict === 'conflict') conflicts.push({ kind, id: c.record.id, label: label(local.get(c.record.id) ?? c.record) });
  };
  conflictOf('servers', servers, localServers, (s) => s.name || s.host);
  conflictOf('folders', folders, localFolders, (f) => f.name);
  conflictOf('keys', keys, localKeys, (k) => k.name);
  conflictOf('snippets', snippets, localSnippets, (s) => s.name || s.cmd);

  // ---------- 历史：按编号合并，本机已有的不动 ----------
  const localHistoryIds = new Set(local.history.map((h) => h.id));
  const historyAdd = b.history.filter((h) => !localHistoryIds.has(h.id));
  const history = mergeHistory(local.history, historyAdd);
  const historyKept = new Set(history.map((h) => h.id));
  const historyAdded = historyAdd.filter((h) => historyKept.has(h.id));

  // ---------- 服务器指纹：只加本机没记过的服务器 ----------
  const knownHostNames = hostCandidates([...local.hosts.servers, ...(b.hosts?.servers ?? [])]);
  const knownHosts = mergeKnownHosts(knownHostsLines(local.knownHosts), b.knownHosts, knownHostNames);

  // ---------- 外观：本机这一项存过值就算改过（哪怕存的值不合规）；两边都按各自 store 的整理规则补齐后再比。
  // 一样的算已存在；不一样时本机没存过的直接用备份的，存过的算冲突 ----------
  const look = (same: boolean, localStored: boolean): 'none' | 'same' | 'direct' | 'conflict' =>
    same ? 'same' : localStored ? 'conflict' : 'direct';
  const taState =
    b.terminalAppearance === null
      ? 'none'
      : look(sameJson(normalizeTerminalAppearance(local.terminalAppearance), b.terminalAppearance), local.terminalAppearance !== null);
  const bgState =
    b.terminalBackground === null ? 'none' : look(local.terminalBackground === b.terminalBackground, local.terminalBackground !== null);
  const terminalConflict = taState === 'conflict' || bgState === 'conflict';
  const terminalDirect = !terminalConflict && (taState === 'direct' || bgState === 'direct');
  const terminalSame = !terminalConflict && !terminalDirect && (taState === 'same' || bgState === 'same');
  if (terminalConflict) conflicts.push({ kind: 'appearance', id: 'terminal-appearance', label: '终端外观' });

  // 深浅色存的值不合规时，store 读出来是「跟随系统」
  const modeState =
    b.appearanceMode === null
      ? 'none'
      : look((cleanAppearanceMode(local.appearanceMode) ?? 'system') === b.appearanceMode, local.appearanceMode !== null);
  const modeDirect = modeState === 'direct';
  const modeConflict = modeState === 'conflict';
  if (modeConflict) conflicts.push({ kind: 'appearance', id: 'appearance-mode', label: '界面深浅色' });

  const appearanceRow: RestoreRow = {
    kind: 'appearance',
    added: (terminalDirect ? 1 : 0) + (modeDirect ? 1 : 0),
    existing: (terminalSame ? 1 : 0) + (modeState === 'same' ? 1 : 0),
    different: (terminalConflict ? 1 : 0) + (modeConflict ? 1 : 0),
    skipped: 0,
  };

  // ---------- 机密：跟着记录走 ----------
  const serverOf = new Map(servers.map((c) => [c.record.id, c]));
  const keyOf = new Map(keys.map((c) => [c.record.id, c]));
  const validSecrets = [...new Set(backupSecretIds)].filter(isSecretEntryId);

  /**
   * 按选择算机密写入（第 4 条）：新增、恢复的照写；冲突选了备份的覆盖；其余（完全一样、去重、冲突保留本机）
   * 只补本机没有的。记录被跳过、丢掉了的，名下机密也不写
   */
  const planSecrets = (choice: 'local' | 'backup') => {
    const writes: { from: string; to: string }[] = [];
    const claimed = new Set<string>();
    let fresh = 0;
    let existing = 0;
    let legacyKeys = false;
    for (const id of validSecrets) {
      const { owner, kind } = splitSecretId(id)!;
      const server = serverOf.get(owner);
      const key = server ? undefined : keyOf.get(owner);
      const c: Classified<unknown> | undefined = server ?? key;
      // 私钥库的条目只有私钥和口令；服务器的高性能模式凭据跟着服务器走，不算旧式私钥
      if (!c || (key && (kind === 'password' || kind === 'stream'))) continue;
      const legacy = !!server && (kind === 'privateKey' || kind === 'passphrase');
      if (server && legacy) {
        // 旧式跟着服务器存的私钥、口令：只给最后还没选私钥库私钥的公钥认证服务器
        const fin = takesBackup(server, choice) ? server.record : (localServers.get(server.target) ?? server.record);
        if (fin.auth !== 'key' || fin.keyId !== null) continue;
      }
      const to = `${c.target}.${kind}`;
      if (claimed.has(to)) continue;
      if (!takesBackup(c, choice) && local.secretIds.has(to)) {
        existing++;
        continue;
      }
      claimed.add(to);
      writes.push({ from: id, to });
      if (!local.secretIds.has(to)) fresh++;
      if (legacy) legacyKeys = true;
    }
    return { writes, fresh, existing, legacyKeys };
  };
  const previewSecrets = planSecrets('local');

  // ---------- 预览表 ----------
  const count = (kind: RestoreKind, list: Classified<unknown>[]): RestoreRow => ({
    kind,
    added: list.filter((c) => c.verdict === 'new' || c.verdict === 'restore').length,
    existing: list.filter((c) => c.verdict === 'same' || c.verdict === 'dedup').length,
    different: list.filter((c) => c.verdict === 'conflict').length,
    skipped: 0,
  });
  const rows: RestoreRow[] = [
    count('servers', servers),
    count('folders', folders),
    count('keys', keys),
    {
      kind: 'secrets',
      added: opts.vault ? previewSecrets.fresh : 0,
      existing: opts.vault ? previewSecrets.existing : 0,
      different: null,
      skipped: opts.vault ? 0 : previewSecrets.writes.length,
    },
    count('snippets', snippets),
    { kind: 'history', added: historyAdded.length, existing: b.history.length - historyAdd.length, different: 0, skipped: 0 },
    { kind: 'knownHosts', added: knownHosts.add.length, existing: knownHosts.existing, different: 0, skipped: 0 },
    appearanceRow,
  ];

  // ---------- 用户选了以后：算要写的 ----------
  const resolve = (choice: 'local' | 'backup'): RestoreResult => {
    const takes = (c: Classified<unknown>) => takesBackup(c, choice);
    const stamp = <T extends { updatedAt: number }>(c: Classified<T>): T =>
      c.verdict === 'new' ? c.record : { ...c.record, updatedAt: now };

    // 文件夹：恢复的、替换的都放出回收站；上级链绕回自己的放根目录
    const folderChanges = new Map<string, FolderRecord>();
    for (const c of folders) if (takes(c)) folderChanges.set(c.record.id, { ...stamp(c), deletedAt: null });
    const allFolders = breakCycles(upsertById(local.hosts.folders, folderChanges), (id) => folderChanges.has(id));
    for (const f of allFolders) if (folderChanges.has(f.id)) folderChanges.set(f.id, f);

    // 私钥
    const keyChanges = new Map<string, KeyRecord>();
    for (const c of keys) if (takes(c)) keyChanges.set(c.record.id, { ...stamp(c), deletedAt: null });
    const allKeys = upsertById(local.keys.keys, keyChanges);

    // 服务器：引用再核对一遍，指向最后不存在（或在回收站里）的置空
    const finalFolders = liveIds(allFolders);
    const finalKeys = liveIds(allKeys);
    const serverChanges = new Map<string, ServerRecord>();
    for (const c of servers) {
      if (!takes(c)) continue;
      serverChanges.set(c.record.id, {
        ...stamp(c),
        deletedAt: null,
        lastConnectedAt: localServers.get(c.record.id)?.lastConnectedAt ?? c.record.lastConnectedAt,
      });
    }
    const finalServers = new Set([...liveIds(local.hosts.servers), ...serverChanges.keys()]);
    for (const [id, s] of serverChanges) {
      const parentId = s.parentId !== null && finalFolders.has(s.parentId) ? s.parentId : null;
      const keyId = s.keyId !== null && finalKeys.has(s.keyId) ? s.keyId : null;
      const jump = s.advanced.jumpServerId;
      const jumpServerId = jump !== null && jump !== id && finalServers.has(jump) ? jump : null;
      if (parentId !== s.parentId || keyId !== s.keyId || jumpServerId !== jump) {
        serverChanges.set(id, { ...s, parentId, keyId, advanced: { ...s.advanced, jumpServerId } });
      }
    }
    const allServers = upsertById(local.hosts.servers, serverChanges);

    // 快捷命令和分类
    const snippetChanges = new Map<string, Snippet>();
    for (const c of snippets) if (takes(c)) snippetChanges.set(c.record.id, stamp(c));
    const groupsAdd = [...b.groups, ...[...snippetChanges.values()].map((s) => s.group)];
    const groups = mergeGroups(local.groups, groupsAdd);

    // 最近连接：服务器跟着去重换算，指向不存在的丢掉；本机那台已经有同样新或更新的记录的不算改动
    const localRecentAt = new Map<string, number>();
    for (const r of local.recents) localRecentAt.set(r.serverId, Math.max(localRecentAt.get(r.serverId) ?? -Infinity, r.at));
    const recentsAdd = b.recents
      .map((r) => ({ serverId: mapId(serverMap, r.serverId)!, at: r.at }))
      .filter((r) => finalServers.has(r.serverId) && !((localRecentAt.get(r.serverId) ?? -Infinity) >= r.at));
    const recents = mergeRecents(local.recents, recentsAdd);

    // 机密
    const secretPlan = planSecrets(choice);
    const secretWrites = opts.vault ? secretPlan.writes : [];
    const resetKeyMigration = opts.vault && secretPlan.legacyKeys && local.keys.migratedServerKeys;

    // 外观
    const writeTa = taState === 'direct' || (taState === 'conflict' && choice === 'backup');
    const writeBg = bgState === 'direct' || (bgState === 'conflict' && choice === 'backup');
    const writeMode = modeDirect || (modeConflict && choice === 'backup');

    const changes: RestoreChanges = {
      folders: [...folderChanges.values()],
      servers: [...serverChanges.values()],
      keys: [...keyChanges.values()],
      resetKeyMigration,
      snippets: [...snippetChanges.values()],
      groups: groups.filter((g) => !local.groups.includes(g)),
      history: historyAdded,
      recents: recentsAdd,
    };

    const addedOf = (list: Classified<unknown>[]) => list.filter((c) => c.verdict === 'new' || c.verdict === 'restore').length;
    const summary: RestoreSummary = {
      added: {
        servers: addedOf(servers),
        folders: addedOf(folders),
        keys: addedOf(keys),
        secrets: opts.vault ? secretPlan.fresh : 0,
        snippets: addedOf(snippets),
        history: historyAdded.length,
        knownHosts: knownHosts.add.length,
        appearance: appearanceRow.added,
      },
      existing: rows.filter((r) => r.kind !== 'secrets').reduce((n, r) => n + r.existing, 0),
      conflicts: conflicts.length,
      choice,
      skippedSecrets: opts.vault ? 0 : secretPlan.writes.length,
      skippedSections: b.skippedSections,
    };

    return {
      hosts: { ...local.hosts, folders: allFolders, servers: allServers },
      keys: { ...local.keys, keys: allKeys, migratedServerKeys: resetKeyMigration ? false : local.keys.migratedServerKeys },
      snippets: upsertById(local.snippets, snippetChanges),
      groups,
      history,
      recents,
      knownHostsAdd: knownHosts.add,
      knownHostNames,
      terminalAppearance: writeTa ? b.terminalAppearance : null,
      terminalBackground: writeBg ? (b.terminalBackground ?? undefined) : undefined,
      appearanceMode: writeMode ? b.appearanceMode : null,
      secretWrites,
      summary,
      changes,
    };
  };

  return { rows, conflicts, startupCommands: [], skippedSections: b.skippedSections, resolve };
}
