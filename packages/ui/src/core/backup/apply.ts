import type { BackupPlatform, SecretStore } from '../../types';
import { historyStore } from '../history-store';
import { hostsStore, type ServerRecord } from '../hosts-store';
import { keysStore } from '../key-library';
import { KnownHostsStore } from '../known-hosts';
import { recentsStore } from '../recents-store';
import { appearanceMode } from '../settings';
import { commitSnippetData, currentSnippetData } from '../snippets-store';
import { upsertById } from '../sync/collections';
import { setTerminalBgImage, terminalAppearance } from '../terminal-appearance';
import { backupReadOnlyReason } from './collect';
import { mergeGroups, mergeHistory, mergeRecents, type RestoreChanges, type RestoreResult } from './merge';
import { mergeKnownHosts } from './known-hosts';
import { cleanAppearanceMode, cleanBackground, cleanTerminalAppearance } from './parse';

// 把合并方案写进本机（docs/specs/backup.md「机密不经过前端」「导回时的合并规则」）。
// 顺序：先让平台写机密（一次写完，要么全写、要么都不写），再同步写各个 store，最后改 known_hosts。

function byId<T extends { id: string }>(list: readonly T[]): Map<string, T> {
  return new Map(list.map((x) => [x.id, x]));
}

/**
 * 在各 store 当前的内容上重放改动。这一段从读到写不等任何异步操作（同 sync 规格第一次合并第 5 步）：
 * 中间要是等了，别的窗口改的连接、终端刚记的历史会被盖掉
 */
function writeStores(c: RestoreChanges): void {
  if (c.folders.length || c.servers.length) {
    hostsStore.set((d) => {
      const last = new Map(d.servers.map((s) => [s.id, s.lastConnectedAt]));
      // 替换掉的服务器保留本机的上次连接时间
      const servers = c.servers.map((s): ServerRecord => (last.has(s.id) ? { ...s, lastConnectedAt: last.get(s.id) ?? null } : s));
      return { ...d, folders: upsertById(d.folders, byId(c.folders)), servers: upsertById(d.servers, byId(servers)) };
    });
  }
  if (c.keys.length || c.resetKeyMigration) {
    keysStore.set((d) => ({
      ...d,
      keys: c.keys.length ? upsertById(d.keys, byId(c.keys)) : d.keys,
      migratedServerKeys: c.resetKeyMigration ? false : d.migratedServerKeys,
    }));
  }
  if (c.snippets.length || c.groups.length) {
    const cur = currentSnippetData();
    commitSnippetData({
      groups: mergeGroups(cur.groups, [...c.groups, ...c.snippets.map((s) => s.group)]),
      snippets: c.snippets.length ? upsertById(cur.snippets, byId(c.snippets)) : cur.snippets,
    });
  }
  if (c.history.length) historyStore.set((list) => mergeHistory(list, c.history));
  if (c.recents.length) recentsStore.set((list) => mergeRecents(list, c.recents));
}

/** 写外观，返回没写进去的项 */
function writeAppearance(result: RestoreResult): string[] {
  const failures: string[] = [];
  // 方案里已经清理过，这里再查一遍：RestoreResult 的这几项是 unknown
  const ta = result.terminalAppearance === null ? null : cleanTerminalAppearance(result.terminalAppearance);
  if (ta) terminalAppearance.set(ta);
  if (result.terminalBackground !== undefined) {
    const bg = result.terminalBackground === null ? null : cleanBackground(result.terminalBackground);
    if (bg !== null && !setTerminalBgImage(bg)) failures.push('终端背景图片保存失败：本机存储空间不足或不可用');
  }
  const mode = result.appearanceMode === null ? null : cleanAppearanceMode(result.appearanceMode);
  if (mode) appearanceMode.set(mode);
  return failures;
}

function errorText(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}

/**
 * 导回：先让平台把机密写进保险箱，再写连接、私钥库、快捷命令、历史、最近连接和外观，最后加服务器指纹。
 * 本机连接或私钥库是更新版本保存的（只读）时直接报错，什么都不写。
 * 机密写入失败时报错、其他都不写；机密写好以后，指纹或背景图片没写进去时报错说明哪一项，其他内容已经导入。
 * 结束时（无论成败）让平台清掉暂存的机密
 */
export async function applyRestore(result: RestoreResult, deps: { backup: BackupPlatform; secrets: SecretStore }): Promise<void> {
  try {
    const readOnly = backupReadOnlyReason();
    if (readOnly) throw new Error(readOnly);

    // 网页端没有 applySecrets，方案里本来就没有机密写入
    if (result.secretWrites.length > 0 && deps.backup.applySecrets) await deps.backup.applySecrets(result.secretWrites);
    // 等完平台以后再查一次：别的窗口可能刚换成了更新版本的数据
    const readOnlyNow = backupReadOnlyReason();
    if (readOnlyNow) throw new Error(readOnlyNow);

    writeStores(result.changes);
    const failures = writeAppearance(result);

    if (result.knownHostsAdd.length > 0) {
      try {
        // 按写入那一刻的记录再比一遍：预览以后本机可能刚记了这台服务器
        await new KnownHostsStore(deps.secrets).editLines((lines) => {
          const add = mergeKnownHosts(lines, result.knownHostsAdd, result.knownHostNames).add;
          return add.length ? [...lines, ...add] : lines;
        });
      } catch (e) {
        failures.push(`服务器指纹保存失败：${errorText(e)}`);
      }
    }
    if (failures.length) throw new Error(`其他内容已导入。${failures.join('；')}`);
  } finally {
    await deps.backup.discard().catch(() => {});
  }
}
