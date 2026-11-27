import { describe, expect, it } from 'vitest';
import { isAiAllowed, isFolderDenied, withFolderAllowed, withServerAllowed } from '../ai-allow';
import type { AiSettings } from '../ai-store';
import { DEFAULT_ADVANCED, type FolderRecord, type HostsData, type ServerRecord } from '../hosts-store';

function server(id: string, parentId: string | null, patch: Partial<ServerRecord> = {}): ServerRecord {
  return {
    id,
    parentId,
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

function folder(id: string, parentId: string | null, patch: Partial<FolderRecord> = {}): FolderRecord {
  return { id, name: id, parentId, createdAt: 0, updatedAt: 0, deletedAt: null, ...patch };
}

/**
 * 生产(P)
 * ├─ 北京(B)
 * │  ├─ 一区(B1)：b1a、b1b
 * │  ├─ 二区(B2)：b2a
 * │  └─ ba、bb
 * ├─ 上海(S)：sa
 * └─ pa
 * 测试(T)：ta
 * 根：ra
 */
const data: HostsData = {
  version: 1,
  folders: [folder('P', null), folder('B', 'P'), folder('B1', 'B'), folder('B2', 'B'), folder('S', 'P'), folder('T', null)],
  servers: [
    server('b1a', 'B1'),
    server('b1b', 'B1'),
    server('b2a', 'B2'),
    server('ba', 'B'),
    server('bb', 'B'),
    server('sa', 'S'),
    server('pa', 'P'),
    server('ta', 'T'),
    server('ra', null),
  ],
};
const ALL = data.servers.map((s) => s.id);

const settings = (patch: Partial<AiSettings> = {}): AiSettings => ({ version: 1, enabled: true, denied: [], deniedFolders: [], ...patch });
const allowedIds = (s: AiSettings, d: HostsData = data) => d.servers.map((x) => x.id).filter((id) => isAiAllowed(s, d, id));
const sorted = (s: AiSettings) => ({ denied: [...s.denied].sort(), deniedFolders: [...s.deniedFolders].sort() });

describe('判断允许', () => {
  it('逐台关的、在整夹关掉的文件夹（任一级上级）里的都不允许', () => {
    expect(allowedIds(settings())).toEqual(ALL);
    expect(allowedIds(settings({ denied: ['ba'] }))).toEqual(ALL.filter((id) => id !== 'ba'));
    expect(allowedIds(settings({ deniedFolders: ['B'] }))).toEqual(['sa', 'pa', 'ta', 'ra']);
    expect(allowedIds(settings({ deniedFolders: ['P'] }))).toEqual(['ta', 'ra']);
    expect(isFolderDenied(settings({ deniedFolders: ['P'] }), data, 'B1')).toBe(true);
    expect(isFolderDenied(settings({ deniedFolders: ['B1'] }), data, 'B')).toBe(false);
  });

  it('整夹关掉以后新加、移进来的服务器也不允许', () => {
    const s = withFolderAllowed(settings(), data, 'B', false);
    const added: HostsData = { ...data, servers: [...data.servers, server('new', 'B2'), server('moved', 'B')] };
    expect(isAiAllowed(s, added, 'new')).toBe(false);
    expect(isAiAllowed(s, added, 'moved')).toBe(false);
    // 移出去就又允许了
    const out: HostsData = { ...added, servers: added.servers.map((x) => (x.id === 'moved' ? { ...x, parentId: 'T' } : x)) };
    expect(isAiAllowed(s, out, 'moved')).toBe(true);
  });

  it('文件夹的上级关系成环也不卡死', () => {
    const loop: HostsData = { version: 1, folders: [folder('X', 'Y'), folder('Y', 'X')], servers: [server('x1', 'X')] };
    expect(isAiAllowed(settings({ deniedFolders: ['Y'] }), loop, 'x1')).toBe(false);
    const s = withFolderAllowed(settings({ deniedFolders: ['Y'] }), loop, 'X', true);
    expect(isAiAllowed(s, loop, 'x1')).toBe(true);
    expect(withFolderAllowed(settings(), loop, 'X', false).deniedFolders).toEqual(['X']);
  });
});

describe('不允许一个文件夹', () => {
  it('记进 deniedFolders；下面各级的子文件夹、服务器从两个数组里去掉', () => {
    const before = settings({ denied: ['b1a', 'ba', 'sa'], deniedFolders: ['B2'] });
    expect(sorted(withFolderAllowed(before, data, 'B', false))).toEqual({ denied: ['sa'], deniedFolders: ['B'] });
  });

  it('自己或上级已经关掉：原样不动', () => {
    const s = settings({ deniedFolders: ['P'], denied: ['x'] });
    expect(withFolderAllowed(s, data, 'B1', false)).toBe(s);
    expect(withFolderAllowed(s, data, 'P', false)).toBe(s);
  });
});

describe('允许一个文件夹', () => {
  it('没被上级覆盖：自己和下面各级都从两个数组里去掉', () => {
    const s = settings({ denied: ['b1a', 'sa'], deniedFolders: ['B', 'B2', 'T'] });
    expect(sorted(withFolderAllowed(s, data, 'B', true))).toEqual({ denied: ['sa'], deniedFolders: ['T'] });
  });

  it('被上级覆盖：沿路拆开，只有这一支变成允许，其他保持不允许', () => {
    const s = withFolderAllowed(settings({ deniedFolders: ['P'] }), data, 'B1', true);
    expect(sorted(s)).toEqual({ denied: ['ba', 'bb', 'pa'], deniedFolders: ['B2', 'S'] });
    expect(allowedIds(s)).toEqual(['b1a', 'b1b', 'ta', 'ra']);
    // 拆开后整夹关的仍然管着新加的：上海、二区里新加的不允许，北京直接下面新加的因为北京已拆开而允许
    const added: HostsData = { ...data, servers: [...data.servers, server('n_s', 'S'), server('n_b2', 'B2'), server('n_b', 'B')] };
    expect(isAiAllowed(s, added, 'n_s')).toBe(false);
    expect(isAiAllowed(s, added, 'n_b2')).toBe(false);
    expect(isAiAllowed(s, added, 'n_b')).toBe(true);
  });

  it('已经全部允许：原样不动', () => {
    const s = settings({ denied: ['ta'] });
    expect(withFolderAllowed(s, data, 'P', true)).toBe(s);
  });
});

describe('一台服务器', () => {
  it('允许：先把覆盖它的上级拆开到直接所在的文件夹，同级其他的保持不允许', () => {
    const s = withServerAllowed(settings({ deniedFolders: ['P'] }), data, 'b1a', true);
    expect(sorted(s)).toEqual({ denied: ['b1b', 'ba', 'bb', 'pa'], deniedFolders: ['B2', 'S'] });
    expect(allowedIds(s)).toEqual(['b1a', 'ta', 'ra']);
  });

  it('允许：逐台关掉的直接去掉；已经允许的原样不动', () => {
    expect(withServerAllowed(settings({ denied: ['ra', 'ta'] }), data, 'ra', true).denied).toEqual(['ta']);
    const s = settings({ denied: ['ta'] });
    expect(withServerAllowed(s, data, 'ra', true)).toBe(s);
  });

  it('不允许：被上级覆盖的不动；否则逐台记下，同一文件夹下的都关了也不记成整夹关', () => {
    const covered = settings({ deniedFolders: ['B'] });
    expect(withServerAllowed(covered, data, 'b1a', false)).toBe(covered);
    let s = withServerAllowed(settings(), data, 'b1a', false);
    s = withServerAllowed(s, data, 'b1b', false);
    expect(s).toEqual(settings({ denied: ['b1a', 'b1b'] }));
    // 以后新加进一区的仍然允许
    expect(isAiAllowed(s, { ...data, servers: [...data.servers, server('n', 'B1')] }, 'n')).toBe(true);
  });

  it('逐台全关的文件夹整夹允许：下面的都变成允许', () => {
    const s = settings({ denied: ['b1a', 'b1b'] });
    expect(withFolderAllowed(s, data, 'B1', true)).toEqual(settings());
  });

  it('回收站里的子项也跟着拆开、清理（恢复后保持原来的状态）', () => {
    const trash: HostsData = { ...data, servers: [...data.servers, server('old', 'B', { deletedAt: 1 })] };
    const s = withServerAllowed(settings({ deniedFolders: ['B'] }), trash, 'ba', true);
    expect(isAiAllowed(s, trash, 'old')).toBe(false);
    expect(withFolderAllowed(s, trash, 'B', true)).toEqual(settings());
  });
});
