import { beforeEach, describe, expect, it } from 'vitest';
import { secretKeys } from '../connect';
import {
  DEFAULT_ADVANCED,
  hostsStore,
  isTrashExpired,
  migrateKeepAliveDefault,
  purgeExpiredTrash,
  serverSecretIds,
  setFolderDeleted,
  setServerDeleted,
  TRASH_RETENTION_MS,
  trashDaysLeft,
  visibleServerCount,
  withFolderDeleted,
  withServerDeleted,
  type FolderRecord,
  type HostsData,
  type ServerRecord,
} from '../hosts-store';
import type { SecretStore } from '../../types';

const T = 1_800_000_000_000;
const DAY = 24 * 60 * 60 * 1000;

function folder(id: string, parentId: string | null = null, deletedAt: number | null = null): FolderRecord {
  return { id, name: id, parentId, createdAt: T, updatedAt: T, deletedAt };
}

function server(id: string, parentId: string | null = null, deletedAt: number | null = null): ServerRecord {
  return {
    id,
    parentId,
    name: id,
    host: '192.0.2.1',
    port: 22,
    user: 'root',
    note: '',
    proto: 'ssh',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: { ...DEFAULT_ADVANCED },
    forwards: [],
    createdAt: T,
    updatedAt: T,
    deletedAt,
    lastConnectedAt: null,
  };
}

const byId = <R extends { id: string }>(list: R[], id: string) => list.find((r) => r.id === id)!;

/** F 下面有 S1、S2 和子文件夹 G，G 下面有 S3；根下有 R */
const tree = (): HostsData => ({
  version: 1,
  folders: [folder('F'), folder('G', 'F')],
  servers: [server('S1', 'F'), server('S2', 'F'), server('S3', 'G'), server('R')],
});

describe('回收站：文件夹和里面的连接', () => {
  it('先单独删连接，再删文件夹：恢复文件夹时只恢复随它一起删的', () => {
    let d = withServerDeleted(tree(), 'S1', true, T + 1);
    d = withFolderDeleted(d, 'F', true, T + 2);
    // 先删的 S1 保持原来的删除时间，没被改写
    expect(byId(d.servers, 'S1')).toMatchObject({ deletedAt: T + 1, updatedAt: T + 1 });
    expect(byId(d.servers, 'S2').deletedAt).toBe(T + 2);
    expect(byId(d.servers, 'S3').deletedAt).toBe(T + 2);
    expect(byId(d.folders, 'G').deletedAt).toBe(T + 2);

    d = withFolderDeleted(d, 'F', false, T + 3);
    expect(byId(d.folders, 'F').deletedAt).toBeNull();
    expect(byId(d.folders, 'G').deletedAt).toBeNull();
    expect(byId(d.servers, 'S2').deletedAt).toBeNull();
    expect(byId(d.servers, 'S3').deletedAt).toBeNull();
    expect(byId(d.servers, 'S1').deletedAt).toBe(T + 1);
  });

  it('单独删掉的子文件夹和它里面的连接，恢复上级时留在回收站', () => {
    let d = withFolderDeleted(tree(), 'G', true, T + 1);
    d = withFolderDeleted(d, 'F', true, T + 2);
    d = withFolderDeleted(d, 'F', false, T + 3);
    expect(byId(d.folders, 'G').deletedAt).toBe(T + 1);
    expect(byId(d.servers, 'S3').deletedAt).toBe(T + 1);
    expect(byId(d.servers, 'S1').deletedAt).toBeNull();
  });

  it('单独恢复一台连接时，它所在的文件夹一并恢复（只恢复文件夹本身）', () => {
    let d = withFolderDeleted(tree(), 'F', true, T + 1);
    d = withServerDeleted(d, 'S3', false, T + 2);
    expect(byId(d.servers, 'S3').deletedAt).toBeNull();
    expect(byId(d.folders, 'G')).toMatchObject({ deletedAt: null, updatedAt: T + 2 });
    expect(byId(d.folders, 'F')).toMatchObject({ deletedAt: null, updatedAt: T + 2 });
    // 同一文件夹里的其他连接还在回收站
    expect(byId(d.servers, 'S1').deletedAt).toBe(T + 1);
    expect(byId(d.servers, 'S2').deletedAt).toBe(T + 1);
    // 列表里看得见它，底部的台数和列表一致
    expect(visibleServerCount(d)).toBe(2);
  });

  it('恢复子文件夹时，上级文件夹一并恢复', () => {
    let d = withFolderDeleted(tree(), 'G', true, T + 1);
    d = withFolderDeleted(d, 'F', true, T + 2);
    d = withFolderDeleted(d, 'G', false, T + 3);
    expect(byId(d.folders, 'F').deletedAt).toBeNull();
    expect(byId(d.folders, 'G').deletedAt).toBeNull();
    expect(byId(d.servers, 'S3').deletedAt).toBeNull();
    // F 里随 F 一起删的连接不跟着恢复
    expect(byId(d.servers, 'S1').deletedAt).toBe(T + 2);
  });

  it('已经是那个状态的不动，同步不会当成新改动', () => {
    const d = withServerDeleted(tree(), 'S1', true, T + 1);
    expect(withServerDeleted(d, 'S1', true, T + 5)).toBe(d);
    expect(withServerDeleted(d, 'R', false, T + 5)).toBe(d);
    expect(withFolderDeleted(d, 'F', false, T + 5)).toBe(d);
    expect(withServerDeleted(d, 'nope', true, T + 5)).toBe(d);
    const f = withFolderDeleted(d, 'F', true, T + 2);
    expect(withFolderDeleted(f, 'F', true, T + 9)).toBe(f);
    // 删文件夹时没动的记录还是原来那个对象
    expect(byId(f.servers, 'R')).toBe(byId(d.servers, 'R'));
  });

  it('同时选中文件夹和里面的连接删除：连接跟着文件夹一起删，恢复文件夹时一起回来', () => {
    hostsStore.set(tree());
    setFolderDeleted('F', true);
    // 列表按树的顺序处理，文件夹在前；连接已经在回收站里了，再删一次不改它的删除时间
    const stamp = byId(hostsStore.get().servers, 'S1').deletedAt;
    setServerDeleted('S1', true);
    expect(byId(hostsStore.get().servers, 'S1').deletedAt).toBe(stamp);
    setFolderDeleted('F', false);
    expect(hostsStore.get().servers.every((s) => s.deletedAt === null)).toBe(true);
  });
});

describe('visibleServerCount', () => {
  it('不算已删除的，也不算上级文件夹在回收站里或不存在的', () => {
    const d: HostsData = {
      version: 1,
      folders: [folder('F', null, T), folder('G', 'F'), folder('H')],
      servers: [server('a'), server('b', 'H'), server('c', 'G'), server('d', 'F'), server('e', 'missing'), server('f', null, T)],
    };
    expect(visibleServerCount(d)).toBe(2);
  });
});

describe('回收站 30 天', () => {
  it('满 30 天算到期；剩余天数向上取整', () => {
    const r = { deletedAt: T };
    expect(isTrashExpired(r, T + TRASH_RETENTION_MS - 1)).toBe(false);
    expect(isTrashExpired(r, T + TRASH_RETENTION_MS)).toBe(true);
    expect(isTrashExpired({ deletedAt: null }, T + 100 * DAY)).toBe(false);
    expect(trashDaysLeft(r, T)).toBe(30);
    // 界面上的 now 比删除时间早（每小时才更新一次）也不会显示 31 天
    expect(trashDaysLeft(r, T - 2 * 60 * 60 * 1000)).toBe(30);
    expect(trashDaysLeft(r, T + 29.5 * DAY)).toBe(1);
    expect(trashDaysLeft(r, T + 30 * DAY)).toBeNull();
    expect(trashDaysLeft({ deletedAt: null }, T)).toBeNull();
  });

  it('到期的不能恢复', () => {
    const d = withFolderDeleted(tree(), 'F', true, T);
    const later = T + TRASH_RETENTION_MS;
    expect(withFolderDeleted(d, 'F', false, later)).toBe(d);
    expect(withServerDeleted(d, 'S1', false, later)).toBe(d);
    expect(byId(withServerDeleted(d, 'S1', false, later - 1).servers, 'S1').deletedAt).toBeNull();
  });
});

function memorySecrets(initial: Record<string, string> = {}): SecretStore & { map: Map<string, string>; writes: number } {
  const map = new Map(Object.entries(initial));
  const s = {
    available: true,
    map,
    writes: 0,
    get: async (id: string) => map.get(id) ?? null,
    set: async (id: string, secret: string) => {
      s.writes++;
      map.set(id, secret);
    },
    remove: async (id: string) => {
      s.writes++;
      map.delete(id);
    },
  };
  return s;
}

describe('purgeExpiredTrash', () => {
  beforeEach(() => hostsStore.set({ version: 1, folders: [], servers: [] }));

  const allSecrets = (...ids: string[]) => Object.fromEntries(ids.flatMap((id) => serverSecretIds(id).map((k) => [k, `secret-of-${k}`])));

  it('条目名和 connect.ts 的 secretKeys 一致', () => {
    expect(serverSecretIds('srv_x')).toEqual([secretKeys.password('srv_x'), secretKeys.privateKey('srv_x'), secretKeys.passphrase('srv_x')]);
  });

  it('未到期的不动；到期的删掉保存的密码、私钥、口令，记录（墓碑）留着', async () => {
    const before: HostsData = {
      version: 1,
      folders: [],
      servers: [server('old', null, T), server('recent', null, T + 20 * DAY), server('live')],
    };
    hostsStore.set(before);
    const secrets = memorySecrets(allSecrets('old', 'recent', 'live'));
    const now = T + TRASH_RETENTION_MS + 1;

    expect(await purgeExpiredTrash(secrets, now)).toBe(3);
    for (const k of serverSecretIds('old')) expect(secrets.map.has(k)).toBe(false);
    for (const k of [...serverSecretIds('recent'), ...serverSecretIds('live')]) expect(secrets.map.has(k)).toBe(true);
    // 连接清单一点没变（不推同步），到期的那条照样带着 deletedAt
    expect(hostsStore.get()).toBe(before);
    expect(byId(hostsStore.get().servers, 'old').deletedAt).toBe(T);

    // 再跑一次：已经清掉的不再写保险箱
    const writes = secrets.writes;
    expect(await purgeExpiredTrash(secrets, now + DAY)).toBe(0);
    expect(secrets.writes).toBe(writes);
  });

  it('恢复后不会被清理', async () => {
    hostsStore.set({ version: 1, folders: [], servers: [server('s')] });
    const secrets = memorySecrets(allSecrets('s'));
    setServerDeleted('s', true);
    setServerDeleted('s', false);
    expect(await purgeExpiredTrash(secrets, Date.now() + TRASH_RETENTION_MS * 2)).toBe(0);
    expect(secrets.map.size).toBe(3);
  });

  it('保险箱不可用时什么都不做', async () => {
    hostsStore.set({ version: 1, folders: [], servers: [server('old', null, T)] });
    const secrets = { ...memorySecrets(allSecrets('old')), available: false };
    expect(await purgeExpiredTrash(secrets, T + TRASH_RETENTION_MS)).toBe(0);
  });
});

describe('migrateKeepAliveDefault', () => {
  beforeEach(() => hostsStore.set({ version: 1, folders: [], servers: [] }));

  const withKeepAlive = (id: string, secs: number): ServerRecord => {
    const s = server(id);
    return { ...s, advanced: { ...s.advanced, keepAliveSecs: secs } };
  };
  const flag = () => {
    let done = false;
    return { done: () => done, mark: () => void (done = true) };
  };

  it('新建连接的默认心跳是 15 秒', () => {
    expect(DEFAULT_ADVANCED.keepAliveSecs).toBe(15);
  });

  it('只把还是旧默认 30 秒的改成 15 秒，别的值不动；每台设备只跑一次', () => {
    hostsStore.set({ version: 1, folders: [], servers: [withKeepAlive('a', 30), withKeepAlive('b', 60), withKeepAlive('c', 0)] });
    const f = flag();
    expect(migrateKeepAliveDefault(f)).toBe(1);
    expect(hostsStore.get().servers.map((s) => s.advanced.keepAliveSecs)).toEqual([15, 60, 0]);
    // 之后用户自己设成 30 的，不再被改
    hostsStore.set((d) => ({ ...d, servers: [withKeepAlive('d', 30)] }));
    expect(migrateKeepAliveDefault(f)).toBe(0);
    expect(hostsStore.get().servers[0]!.advanced.keepAliveSecs).toBe(30);
  });
});
