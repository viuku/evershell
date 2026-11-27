import { isAiAllowed, isFolderDenied } from './ai-allow';
import type { AiLogEntry, AiSettings } from './ai-store';
import type { FolderRecord, HostsData, ServerRecord } from './hosts-store';
import { PersistentStore } from './storage';

// 「AI 接入」窗口要显示的东西（components/ai/AiAccessContent.tsx 只管显示）：接入提示词、服务器树及其收起状态、记录的时间和标识。

/** Claude Code 的接入命令（装到用户级，各项目都能用）。路径放进双引号，里面的 \ " $ ` 加反斜杠，粘到 shell 里原样传过去 */
export function claudeCodeCommand(helperPath: string): string {
  const quoted = helperPath.replace(/[\\"$`]/g, (c) => `\\${c}`);
  return `claude mcp add --scope user evershell -- "${quoted}" mcp`;
}

/** 「接入提示词」：所有者发给 AI，由 AI 完成接入。文字由所有者定，改动前先问 */
export function aiAccessPrompt(helperPath: string): string {
  return [
    '请把 EverShell 添加为 MCP 服务器。添加后可通过它在我的服务器上执行命令，不需要我提供密码。',
    '',
    '- 名称：evershell',
    '- 传输方式：stdio',
    `- 命令：${helperPath}`,
    '- 参数：mcp',
    '',
    '在 Claude Code 中可运行：',
    claudeCodeCommand(helperPath),
    '',
    '其他 AI 客户端请在其 MCP 配置中填入上面的命令和参数。添加后如需重新启动才能生效，请告诉我。',
    '',
    '使用时先调用 list_servers 查看可用的服务器，再用 run_command 在指定的服务器上执行命令。首次使用某台服务器时，我需要在 EverShell 中确认。',
  ].join('\n');
}

/** AI 接入设置是更新版本写的：只能看（core/versioned-store.ts），说法同连接数据、私钥库的只读提示 */
export const AI_SETTINGS_READ_ONLY_HINT = 'AI 接入设置由更新版本的 EverShell 保存，当前为只读';

export const ENABLE_ERROR_PREFIX = '无法开启 AI 接入：';

/** 开启失败的提示：平台给的文字多半已经以「无法开启 AI 接入：」开头，有就原样用，没有才加 */
export function enableErrorText(error: string): string {
  return error.startsWith(ENABLE_ERROR_PREFIX) ? error : `${ENABLE_ERROR_PREFIX}${error}`;
}

const pad = (n: number) => String(n).padStart(2, '0');

/** 操作记录的时间：本地时间 MM-DD HH:mm:ss */
export function formatAiLogTime(t: number): string {
  const d = new Date(t);
  return `${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}:${pad(d.getSeconds())}`;
}

// ---------- 可使用的服务器 ----------

/** 文件夹复选框：勾选、不勾、半选 */
export type AiCheckState = 'on' | 'off' | 'mixed';

export type AiTreeNode =
  | { kind: 'folder'; id: string; name: string; state: AiCheckState; children: AiTreeNode[] }
  | { kind: 'server'; id: string; name: string; allowed: boolean };

const byName = <T extends { name: string }>(a: T, b: T) => a.name.localeCompare(b.name, 'zh-Hans-CN');

/**
 * 「可使用的服务器」树：没删除的文件夹（空的也列）和没删除的 SSH 服务器（自己和各级上级都不在回收站里，
 * 和 core/ai-channel.ts 的 allowedServers 同一口径），不按允许与否过滤。顺序同连接管理器：每层先文件夹、后服务器，各按名称排。
 * 文件夹的三态按下面各级服务器算：全部允许为 on、全部不允许为 off、都有为 mixed；
 * 下面一台服务器都没有的，自己或上级被整夹关掉为 off；自己没关、但里面有子文件夹被关掉为 mixed；否则为 on
 */
export function aiServerTree(data: HostsData, settings: AiSettings): AiTreeNode[] {
  const walk = (parent: FolderRecord | null, seen: Set<string>): { nodes: AiTreeNode[]; on: number; off: number } => {
    const parentId = parent?.id ?? null;
    const nodes: AiTreeNode[] = [];
    let on = 0;
    let off = 0;
    if (seen.size > 50) return { nodes, on, off };
    const folders = data.folders.filter((f) => f.parentId === parentId && !f.deletedAt && !seen.has(f.id)).sort(byName);
    for (const f of folders) {
      const sub = walk(f, new Set(seen).add(f.id));
      on += sub.on;
      off += sub.off;
      const state: AiCheckState =
        sub.on + sub.off === 0
          ? isFolderDenied(settings, data, f.id)
            ? 'off'
            : sub.nodes.some((n) => n.kind === 'folder' && n.state !== 'on')
              ? 'mixed'
              : 'on'
          : sub.off === 0
            ? 'on'
            : sub.on === 0
              ? 'off'
              : 'mixed';
      nodes.push({ kind: 'folder', id: f.id, name: f.name, state, children: sub.nodes });
    }
    const servers = data.servers.filter((s: ServerRecord) => s.parentId === parentId && !s.deletedAt && s.proto === 'ssh').sort(byName);
    for (const s of servers) {
      const allowed = isAiAllowed(settings, data, s.id);
      if (allowed) on++;
      else off++;
      nodes.push({ kind: 'server', id: s.id, name: s.name, allowed });
    }
    return { nodes, on, off };
  };
  return walk(null, new Set()).nodes;
}

export interface AiTreeRow {
  node: AiTreeNode;
  depth: number;
  /** 文件夹是否展开；服务器恒为 false */
  open: boolean;
}

/** 收起的文件夹最多记这么多个，再多丢掉最早收起的 */
export const AI_COLLAPSED_MAX = 500;

/** 收起的文件夹 id：去重、只留字符串，超过上限时留最近的 */
export function normalizeAiCollapsed(raw: unknown, fallback: readonly string[]): string[] {
  if (!Array.isArray(raw)) return [...fallback];
  return [...new Set(raw.filter((id): id is string => typeof id === 'string'))].slice(-AI_COLLAPSED_MAX);
}

/**
 * 「可使用的服务器」里收起的文件夹，本机界面状态，记住上次的样子（服务器多时不用每次都重新收起）。
 * 没有记录时全部展开；已经删掉的文件夹 id 留着无害
 */
export const aiCollapsedStore = new PersistentStore<string[]>('evershell.ai-access.collapsed', [], normalizeAiCollapsed);

/** 收起 / 展开一个文件夹：收起的追加到末尾，超过上限丢掉最早的 */
export function toggleAiCollapsed(folderId: string, store: PersistentStore<string[]> = aiCollapsedStore): void {
  store.set((ids) => (ids.includes(folderId) ? ids.filter((id) => id !== folderId) : [...ids, folderId].slice(-AI_COLLAPSED_MAX)));
}

/** 树摊平成行；collapsed 里的文件夹不展开（界面默认全部展开） */
export function flattenAiTree(nodes: readonly AiTreeNode[], collapsed: ReadonlySet<string>): AiTreeRow[] {
  const out: AiTreeRow[] = [];
  const walk = (list: readonly AiTreeNode[], depth: number) => {
    for (const node of list) {
      const open = node.kind === 'folder' && !collapsed.has(node.id);
      out.push({ node, depth, open });
      if (node.kind === 'folder' && open) walk(node.children, depth + 1);
    }
  };
  walk(nodes, 0);
  return out;
}

// ---------- 操作记录 ----------

/**
 * 每条记录在界面上的标识（记哪几行展开着用）。新记录加在最前面、旧的从末尾丢，所以不用下标；
 * 时间、服务器、种类都相同的几条，按从旧到新的次序再加一个序号
 */
export function aiLogKeys(entries: readonly AiLogEntry[]): string[] {
  const seen = new Map<string, number>();
  const keys = new Array<string>(entries.length);
  for (let i = entries.length - 1; i >= 0; i--) {
    const e = entries[i]!;
    const base = `${e.t}:${e.kind}:${e.serverId}`;
    const n = seen.get(base) ?? 0;
    seen.set(base, n + 1);
    keys[i] = `${base}:${n}`;
  }
  return keys;
}
