import type { AiSettings } from './ai-store';
import type { HostsData } from './hosts-store';

// 哪些服务器允许 AI 使用（docs/specs/ai-channel.md「本机数据」）：逐台关掉的记在 denied，整个文件夹关掉的记在 deniedFolders。
// 一台服务器允许 ⇔ 它不在 denied 里，且它所在的文件夹及各级上级都不在 deniedFolders 里。
// 整夹关掉管的是“这个文件夹”，以后新加进来、移进来的服务器也不允许；逐台关只管那一台。
// 这里都是纯函数：输入旧设置和连接清单，输出新设置；没变化时原样返回同一个对象。
// 子文件夹、子服务器一律按 parentId 找，不看回收站：回收站里的恢复出来后保持原来的允许状态。

/** 从直接所在的文件夹往上到根的文件夹 id（不含自己）；防环 */
function ancestorsOf(data: HostsData, parentId: string | null): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  let cur = parentId;
  while (cur !== null && !seen.has(cur) && out.length < 50) {
    seen.add(cur);
    out.push(cur);
    cur = data.folders.find((f) => f.id === cur)?.parentId ?? null;
  }
  return out;
}

/** 文件夹 F 自己或某个上级被整夹关掉 */
export function isFolderDenied(settings: AiSettings, data: HostsData, folderId: string): boolean {
  const denied = new Set(settings.deniedFolders);
  return denied.has(folderId) || ancestorsOf(data, data.folders.find((f) => f.id === folderId)?.parentId ?? null).some((id) => denied.has(id));
}

/** 这台服务器允许 AI 使用 */
export function isAiAllowed(settings: AiSettings, data: HostsData, serverId: string): boolean {
  if (settings.denied.includes(serverId)) return false;
  const server = data.servers.find((s) => s.id === serverId);
  if (!server) return true;
  const denied = new Set(settings.deniedFolders);
  return !ancestorsOf(data, server.parentId).some((id) => denied.has(id));
}

/** F 下面各级的文件夹和服务器 id（不含 F）；防环 */
function descendantsOf(data: HostsData, folderId: string): { folders: Set<string>; servers: Set<string> } {
  const folders = new Set<string>();
  const servers = new Set<string>();
  const queue = [folderId];
  const seen = new Set([folderId]);
  while (queue.length) {
    const id = queue.shift()!;
    for (const f of data.folders) {
      if (f.parentId === id && !seen.has(f.id)) {
        seen.add(f.id);
        folders.add(f.id);
        queue.push(f.id);
      }
    }
    for (const s of data.servers) if (s.parentId === id) servers.add(s.id);
  }
  return { folders, servers };
}

/** 可改的一份：两个数组用 Set 操作，最后按原顺序 + 新加的排在后面输出 */
class Draft {
  readonly denied: Set<string>;
  readonly deniedFolders: Set<string>;
  constructor(private readonly base: AiSettings) {
    this.denied = new Set(base.denied);
    this.deniedFolders = new Set(base.deniedFolders);
  }
  done(): AiSettings {
    const same = (a: readonly string[], b: Set<string>) => a.length === b.size && a.every((id) => b.has(id));
    if (same(this.base.denied, this.denied) && same(this.base.deniedFolders, this.deniedFolders)) return this.base;
    return { ...this.base, denied: [...this.denied], deniedFolders: [...this.deniedFolders] };
  }
}

/**
 * 把覆盖着某一项的上级文件夹“拆开”：从根往下，遇到在 deniedFolders 里的 A，就把 A 去掉、
 * A 的直接子文件夹加进 deniedFolders、直接子服务器加进 denied，再沿路往下，直到该项不再被任何上级覆盖。
 * 这样只有这一支变成允许，A 下面的其他东西保持不允许
 */
function splitAncestors(d: Draft, data: HostsData, parentId: string | null): void {
  for (const a of ancestorsOf(data, parentId).reverse()) {
    if (!d.deniedFolders.has(a)) continue;
    d.deniedFolders.delete(a);
    for (const f of data.folders) if (f.parentId === a && f.id !== a) d.deniedFolders.add(f.id);
    for (const s of data.servers) if (s.parentId === a) d.denied.add(s.id);
  }
}

/** 单击一台服务器的复选框 */
export function withServerAllowed(settings: AiSettings, data: HostsData, serverId: string, allowed: boolean): AiSettings {
  if (isAiAllowed(settings, data, serverId) === allowed) return settings;
  const d = new Draft(settings);
  const server = data.servers.find((s) => s.id === serverId);
  if (allowed) {
    splitAncestors(d, data, server?.parentId ?? null);
    d.denied.delete(serverId);
  } else {
    // 没被上级覆盖（上面已判断过）：逐台记下；不因为一个文件夹下的都关了就记成整夹关
    d.denied.add(serverId);
  }
  return d.done();
}

/** 单击一个文件夹的复选框 */
export function withFolderAllowed(settings: AiSettings, data: HostsData, folderId: string, allowed: boolean): AiSettings {
  const d = new Draft(settings);
  const below = descendantsOf(data, folderId);
  if (allowed) {
    splitAncestors(d, data, data.folders.find((f) => f.id === folderId)?.parentId ?? null);
    d.deniedFolders.delete(folderId);
  } else {
    if (isFolderDenied(settings, data, folderId)) return settings;
    d.deniedFolders.add(folderId);
  }
  // 下面各级都已被 F 覆盖（或都已允许），保持数据干净
  for (const id of below.folders) d.deniedFolders.delete(id);
  for (const id of below.servers) d.denied.delete(id);
  return d.done();
}
