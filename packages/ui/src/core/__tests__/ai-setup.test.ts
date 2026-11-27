import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_COLLAPSED_MAX,
  aiAccessPrompt,
  aiLogKeys,
  aiServerTree,
  claudeCodeCommand,
  enableErrorText,
  flattenAiTree,
  formatAiLogTime,
  normalizeAiCollapsed,
  toggleAiCollapsed,
  type AiTreeNode,
} from '../ai-setup';
import type { AiLogEntry, AiSettings } from '../ai-store';
import { PersistentStore } from '../storage';
import { DEFAULT_ADVANCED, type FolderRecord, type ServerRecord } from '../hosts-store';

function server(id: string, patch: Partial<ServerRecord> = {}): ServerRecord {
  return {
    id,
    parentId: null,
    name: id,
    host: `${id}.example`,
    port: 22,
    user: 'root',
    note: '',
    proto: 'ssh',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: { ...DEFAULT_ADVANCED },
    forwards: [],
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    lastConnectedAt: null,
    ...patch,
  };
}

function folder(id: string, name: string, patch: Partial<FolderRecord> = {}): FolderRecord {
  return { id, name, parentId: null, createdAt: 0, updatedAt: 0, deletedAt: null, ...patch };
}

describe('接入提示词', () => {
  it('Claude Code 命令：装到用户级；路径放双引号里，\\ " $ ` 加反斜杠', () => {
    expect(claudeCodeCommand('/Applications/EverShell.app/Contents/MacOS/EverShell')).toBe(
      'claude mcp add --scope user evershell -- "/Applications/EverShell.app/Contents/MacOS/EverShell" mcp',
    );
    expect(claudeCodeCommand('/Users/a b/$HOME/`x`/"q"\\z')).toBe(
      'claude mcp add --scope user evershell -- "/Users/a b/\\$HOME/\\`x\\`/\\"q\\"\\\\z" mcp',
    );
  });

  it('提示词：文字照所有者定的；「命令」一行写原样路径，Claude Code 一行用转义后的命令', () => {
    expect(aiAccessPrompt('/Applications/EverShell.app/Contents/MacOS/EverShell')).toBe(
      [
        '请把 EverShell 添加为 MCP 服务器。添加后可通过它在我的服务器上执行命令，不需要我提供密码。',
        '',
        '- 名称：evershell',
        '- 传输方式：stdio',
        '- 命令：/Applications/EverShell.app/Contents/MacOS/EverShell',
        '- 参数：mcp',
        '',
        '在 Claude Code 中可运行：',
        'claude mcp add --scope user evershell -- "/Applications/EverShell.app/Contents/MacOS/EverShell" mcp',
        '',
        '其他 AI 客户端请在其 MCP 配置中填入上面的命令和参数。添加后如需重新启动才能生效，请告诉我。',
        '',
        '使用时先调用 list_servers 查看可用的服务器，再用 run_command 在指定的服务器上执行命令。首次使用某台服务器时，我需要在 EverShell 中确认。',
      ].join('\n'),
    );
    const odd = aiAccessPrompt('/Users/a $b/Ever"Shell');
    expect(odd).toContain('\n- 命令：/Users/a $b/Ever"Shell\n');
    expect(odd).toContain('\nclaude mcp add --scope user evershell -- "/Users/a \\$b/Ever\\"Shell" mcp\n');
  });

  it('开启失败：已有「无法开启 AI 接入：」开头的不重复加', () => {
    expect(enableErrorText('无法开启 AI 接入：套接字被占用')).toBe('无法开启 AI 接入：套接字被占用');
    expect(enableErrorText('套接字被占用')).toBe('无法开启 AI 接入：套接字被占用');
  });
});

describe('操作记录', () => {
  it('时间：本地时间 MM-DD HH:mm:ss，补零', () => {
    expect(formatAiLogTime(new Date(2026, 0, 5, 7, 8, 9).getTime())).toBe('01-05 07:08:09');
    expect(formatAiLogTime(new Date(2026, 10, 27, 23, 59, 30).getTime())).toBe('11-27 23:59:30');
  });

  it('每条的标识不随新记录加在前面而变；同一毫秒的几条也不重复', () => {
    const e = (t: number, text: string): AiLogEntry => ({ t, serverId: 's', serverName: 'web', kind: 'command', text });
    const before = [e(2, 'b'), e(1, 'a2'), e(1, 'a1')];
    const keys = aiLogKeys(before);
    expect(new Set(keys).size).toBe(3);
    const after = aiLogKeys([e(3, 'c'), ...before]);
    expect(after.slice(1)).toEqual(keys);
  });
});

function fakeStorage(initial: Record<string, string>) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

describe('服务器树的收起状态', () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('没有记录时全部展开；收起、展开哪个记哪个，重新读出来照旧', () => {
    const storage = fakeStorage({});
    vi.stubGlobal('localStorage', storage);
    const store = new PersistentStore<string[]>('test.ai-collapsed', [], normalizeAiCollapsed);
    expect(store.get()).toEqual([]);
    toggleAiCollapsed('f1', store);
    toggleAiCollapsed('f2', store);
    toggleAiCollapsed('f1', store);
    expect(store.get()).toEqual(['f2']);
    expect(JSON.parse(storage.map.get('test.ai-collapsed')!)).toEqual(['f2']);
    // 重启应用：从本机存储读回来
    const again = new PersistentStore<string[]>('test.ai-collapsed', [], normalizeAiCollapsed);
    expect(again.get()).toEqual(['f2']);
  });

  it('超过 500 个丢掉最早收起的；坏数据当作没有记录', () => {
    vi.stubGlobal('localStorage', fakeStorage({}));
    const store = new PersistentStore<string[]>('test.ai-collapsed2', [], normalizeAiCollapsed);
    for (let i = 0; i < AI_COLLAPSED_MAX + 3; i++) toggleAiCollapsed(`f${i}`, store);
    expect(store.get()).toHaveLength(AI_COLLAPSED_MAX);
    expect(store.get()[0]).toBe('f3');
    expect(normalizeAiCollapsed('x', [])).toEqual([]);
    expect(normalizeAiCollapsed(['a', 1, 'a', null, 'b'], [])).toEqual(['a', 'b']);
  });
});

const settings = (patch: Partial<AiSettings> = {}): AiSettings => ({ version: 1, enabled: true, denied: [], deniedFolders: [], ...patch });

/** 树写成好比对的样子：文件夹 [名称, 三态, 子项]，服务器 [名称, 是否允许] */
type Shape = [string, boolean] | [string, string, Shape[]];
const shape = (nodes: AiTreeNode[]): Shape[] =>
  nodes.map((n): Shape => (n.kind === 'folder' ? [n.name, n.state, shape(n.children)] : [n.name, n.allowed]));

describe('可使用的服务器', () => {
  const data = {
    version: 1 as const,
    folders: [
      folder('f2', '测试'),
      folder('f1', '演示'),
      folder('f3', '子', { parentId: 'f2' }),
      folder('fx', '旧', { deletedAt: 1 }),
      folder('fy', '旧的子', { parentId: 'fx' }),
      folder('fe', '空'),
    ],
    servers: [
      server('s1', { name: 'b' }),
      server('s2', { name: 'a' }),
      server('s3', { name: 'web', parentId: 'f1' }),
      server('s4', { name: 'db', parentId: 'f2' }),
      server('s5', { name: 'deep', parentId: 'f3' }),
      server('s6', { name: 'gone', deletedAt: 3 }),
      server('s7', { name: 'rdp', proto: 'rdp' }),
      server('s8', { name: 'in-trash-folder', parentId: 'fx' }),
      server('s9', { name: 'gone2', parentId: 'f1', deletedAt: 3 }),
    ],
  };

  it('树：没删除的文件夹（空的也列）和 SSH 服务器；顺序同连接管理器；不按允许与否过滤', () => {
    expect(shape(aiServerTree(data, settings({ denied: ['s4'] })))).toEqual([
      ['测试', 'mixed', [['子', 'on', [['deep', true]]], ['db', false]]],
      ['空', 'on', []],
      ['演示', 'on', [['web', true]]],
      ['a', true],
      ['b', true],
    ]);
  });

  it('三态：整夹关掉的下面全是不允许；逐台全关的也显示为不勾；空文件夹看自己或上级是否整夹关掉', () => {
    expect(shape(aiServerTree(data, settings({ deniedFolders: ['f2', 'fe'], denied: ['s3'] })))).toEqual([
      ['测试', 'off', [['子', 'off', [['deep', false]]], ['db', false]]],
      ['空', 'off', []],
      ['演示', 'off', [['web', false]]],
      ['a', true],
      ['b', true],
    ]);
    const nested = { ...data, folders: [...data.folders, folder('fe2', '空的子', { parentId: 'fe' })] };
    const fe = aiServerTree(nested, settings({ deniedFolders: ['fe'] })).find((n) => n.id === 'fe');
    expect(fe && shape([fe])).toEqual([['空', 'off', [['空的子', 'off', []]]]]);
    const fe2 = aiServerTree(nested, settings({ deniedFolders: ['fe2'] })).find((n) => n.id === 'fe');
    // 自己没关、里面有子文件夹被整夹关掉：半选，不显示成全勾
    expect(fe2 && shape([fe2])).toEqual([['空', 'mixed', [['空的子', 'off', []]]]]);
  });

  it('摊平：默认全部展开，收起的文件夹不列子项', () => {
    const tree = aiServerTree(data, settings());
    expect(flattenAiTree(tree, new Set()).map((r) => [r.node.name, r.depth, r.open])).toEqual([
      ['测试', 0, true],
      ['子', 1, true],
      ['deep', 2, false],
      ['db', 1, false],
      ['空', 0, true],
      ['演示', 0, true],
      ['web', 1, false],
      ['a', 0, false],
      ['b', 0, false],
    ]);
    expect(flattenAiTree(tree, new Set(['f2', 'f1'])).map((r) => r.node.name)).toEqual(['测试', '空', '演示', 'a', 'b']);
  });
});
