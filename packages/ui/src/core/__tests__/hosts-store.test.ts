import { beforeEach, describe, expect, it } from 'vitest';
import { secretKeys } from '../connect';
import {
  DEFAULT_ADVANCED,
  DEFAULT_RDP,
  HOSTS_VERSION,
  hostsStore,
  isTrashExpired,
  migrateKeepAliveDefault,
  normalizeHosts,
  normalizeRdp,
  normalizeStream,
  DEFAULT_STREAM,
  updateStreamSettings,
  withRdpDefaults,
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
    expect(serverSecretIds('srv_x')).toEqual([
      secretKeys.password('srv_x'),
      secretKeys.privateKey('srv_x'),
      secretKeys.passphrase('srv_x'),
      secretKeys.stream('srv_x'),
    ]);
  });

  it('未到期的不动；到期的删掉保存的密码、私钥、口令、高性能模式凭据，记录（墓碑）留着', async () => {
    const before: HostsData = {
      version: 1,
      folders: [],
      servers: [server('old', null, T), server('recent', null, T + 20 * DAY), server('live')],
    };
    hostsStore.set(before);
    const secrets = memorySecrets(allSecrets('old', 'recent', 'live'));
    const now = T + TRASH_RETENTION_MS + 1;

    expect(await purgeExpiredTrash(secrets, now)).toBe(4);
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
    expect(secrets.map.size).toBe(4);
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

describe('远程桌面设置 normalizeRdp', () => {
  it('默认值；不是对象时整份用默认值', () => {
    expect(DEFAULT_RDP).toEqual({
      domain: '',
      // 新建的连接默认固定 1920 × 1080（所有者 2026-12-18 定，以前是 window）
      size: 'fixed',
      width: 1920,
      height: 1080,
      clipboard: true,
      audio: 'local',
      cmdAsCtrl: true,
      scale: 100,
      quality: 'smooth',
      stream: {
        auto: false,
        bitrate: 'default',
        bitrateMbps: 50,
        fps: 'display',
        customFps: 120,
        lockOnDisconnect: false,
        resolution: 'fixed',
        width: 1920,
        height: 1080,
        scale: 100,
      },
    });
    for (const raw of [undefined, null, 'x', 3, [], true]) expect(normalizeRdp(raw)).toEqual(DEFAULT_RDP);
    // 返回新对象，改它不会改到默认值
    expect(normalizeRdp(undefined)).not.toBe(DEFAULT_RDP);
  });

  it('合法的值原样保留，不认识的字段丢掉', () => {
    const stream = {
      auto: true,
      bitrate: 'custom',
      bitrateMbps: 100,
      fps: 'custom',
      customFps: 100,
      lockOnDisconnect: true,
      resolution: 'display',
      width: 2560,
      height: 1440,
      scale: 125,
    };
    const v = { domain: 'CORP', size: 'fixed', width: 2560, height: 1440, clipboard: false, audio: 'off', cmdAsCtrl: false, scale: 175, quality: 'quality', stream };
    expect(normalizeRdp({ ...v, gateway: 'gw.example', password: 'x' })).toEqual(v);
    // 旧做法的「允许访问」（2026-12-19 退役）：丢掉
    expect(normalizeRdp({ ...v, stream: { ...stream, access: 'any' } })).toEqual(v);
  });

  it('类型不对的逐项换成默认值', () => {
    expect(normalizeRdp({ domain: 5, size: 'auto', width: '1920', height: null, clipboard: 'yes', audio: true, cmdAsCtrl: 1, scale: 130, quality: 'best' })).toEqual(DEFAULT_RDP);
    expect(normalizeRdp({ size: 'fixed', audio: 'remote' })).toEqual({ ...DEFAULT_RDP, size: 'fixed' });
    // 分辨率三种都认（follow 是 2026-12-18 加的）；已有记录存着的 window 原样保留，没有这一项时按新默认
    expect(normalizeRdp({ size: 'window' }).size).toBe('window');
    expect(normalizeRdp({ size: 'follow' }).size).toBe('follow');
    expect(normalizeRdp({ domain: 'X' })).toMatchObject({ size: 'fixed', width: 1920, height: 1080 });
  });

  it('宽高取整并限制在 200～8192；NaN、无穷大用默认值', () => {
    expect(normalizeRdp({ width: 1366.6, height: 767.4 })).toMatchObject({ width: 1367, height: 767 });
    expect(normalizeRdp({ width: 50, height: 100000 })).toMatchObject({ width: 200, height: 8192 });
    expect(normalizeRdp({ width: -1, height: 0 })).toMatchObject({ width: 200, height: 200 });
    expect(normalizeRdp({ width: NaN, height: Infinity })).toMatchObject({ width: 1920, height: 1080 });
  });

  it('域去掉控制字符，最长 255 个字符，不从一个字的中间截断', () => {
    expect(normalizeRdp({ domain: 'CO\u0000R\nP\u007f\u009b\t' }).domain).toBe('CORP');
    expect(normalizeRdp({ domain: 'a'.repeat(300) }).domain).toBe('a'.repeat(255));
    expect(Array.from(normalizeRdp({ domain: '𝔸'.repeat(300) }).domain)).toHaveLength(255);
  });
});

describe('normalizeHosts：远程桌面连接', () => {
  const empty: HostsData = { version: 1, folders: [], servers: [] };
  const load = (servers: unknown[]) => normalizeHosts({ version: 1, folders: [], servers }, empty);

  it('不升连接清单的格式版本', () => {
    expect(HOSTS_VERSION).toBe(1);
    expect(load([{ id: 'r', host: 'win', proto: 'rdp' }]).version).toBe(1);
  });

  it('老格式（没有 rdp 字段）的远程桌面连接补默认值；认证方式固定为密码，端口缺省 3389', () => {
    const [s] = load([{ id: 'r', host: 'win', proto: 'rdp', auth: 'key' }]).servers;
    expect(s).toMatchObject({ proto: 'rdp', auth: 'password', port: 3389, rdp: DEFAULT_RDP });
    // SSH 连接的端口缺省照旧是 22
    expect(load([{ id: 's', host: 'h' }]).servers[0]!.port).toBe(22);
  });

  it('远程桌面设置逐项检查；以后版本加的字段原样留着，写回时不丢', () => {
    const [s] = load([{ id: 'r', host: 'win', proto: 'rdp', port: 13389, rdp: { domain: 'CORP', size: 'fixed', width: 1e6, audio: 7, future: 'x' } }]).servers;
    expect(s!.port).toBe(13389);
    expect(s!.rdp).toEqual({ ...DEFAULT_RDP, domain: 'CORP', size: 'fixed', width: 8192, future: 'x' });
  });

  it('高性能设置里旧做法的字段（access，2026-12-19 退役）读到时丢掉，不当成以后版本加的字段留着；以后加的照样留着', () => {
    const stream = { ...DEFAULT_STREAM, auto: true, access: 'any', later: 1 };
    const [s] = load([{ id: 'r', host: 'win', proto: 'rdp', rdp: { ...DEFAULT_RDP, stream } }]).servers;
    expect(s!.rdp!.stream).toEqual({ ...DEFAULT_STREAM, auto: true, later: 1 });
    expect(s!.rdp!.stream).not.toHaveProperty('access');
  });

  it('SSH 连接上出现的 rdp 原样保留，不报错；没有就不加', () => {
    const rdp = { ...DEFAULT_RDP, domain: 'X', width: 'bad' };
    const d = load([
      { id: 's', host: 'h', proto: 'ssh', auth: 'key', rdp },
      { id: 't', host: 'h2', proto: 'ssh' },
    ]);
    expect(d.servers[0]).toMatchObject({ proto: 'ssh', auth: 'key', rdp });
    expect(d.servers[1]!.rdp).toBeUndefined();
    expect(Object.keys(d.servers[1]!)).not.toContain('rdp');
  });
});

describe('高性能模式的设置 normalizeStream（2026-12-18 加）', () => {
  it('旧记录没有这一项时用默认值：不默认启用、码率按分辨率定、帧率跟随本机显示器', () => {
    expect(normalizeRdp({ domain: 'CORP' }).stream).toEqual(DEFAULT_STREAM);
    expect(DEFAULT_STREAM).toMatchObject({ auto: false, bitrate: 'default', fps: 'display', lockOnDisconnect: false });
    expect(DEFAULT_STREAM).not.toHaveProperty('access');
    for (const raw of [undefined, null, 'x', [], 3]) expect(normalizeStream(raw)).toEqual(DEFAULT_STREAM);
  });

  it('逐项检查：类型不对用默认值，数字取整并限在范围内；auto、lockOnDisconnect 只认 true', () => {
    expect(normalizeStream({ auto: 'yes', bitrate: 'ultra', bitrateMbps: '80', fps: 60, customFps: null, lockOnDisconnect: 1, access: 'public', resolution: 'x', scale: 130 })).toEqual(
      DEFAULT_STREAM,
    );
    // 帧率上限 120（高性能组件的协议上限）
    expect(normalizeStream({ bitrateMbps: 2, customFps: 5000 })).toMatchObject({ bitrateMbps: 5, customFps: 120 });
    expect(normalizeStream({ bitrateMbps: 99.6, customFps: 99.5 })).toMatchObject({ bitrateMbps: 100, customFps: 100 });
    expect(normalizeStream({ bitrateMbps: Number.NaN, customFps: Infinity })).toMatchObject({ bitrateMbps: 50, customFps: 120 });
    const ok = {
      auto: true,
      bitrate: 'high',
      bitrateMbps: 150,
      fps: 'custom',
      customFps: 100,
      lockOnDisconnect: true,
      resolution: 'display',
      width: 3840,
      height: 2160,
      scale: 200,
    };
    expect(normalizeStream({ ...ok, extra: 1, access: 'any' })).toEqual(ok);
  });

  it('缩放（2026-12-19 加）：只认 100～200 五档，以前存的没有这一项时是 100（不改）', () => {
    expect(DEFAULT_STREAM.scale).toBe(100);
    expect(normalizeStream({ auto: true }).scale).toBe(100);
    for (const v of [100, 125, 150, 175, 200]) expect(normalizeStream({ scale: v }).scale).toBe(v);
    for (const v of [0, 110, 250, '150', null, Number.NaN]) expect(normalizeStream({ scale: v }).scale).toBe(100);
  });

  it('分辨率（2026-12-18 加）：已有的设置没有这一项时与远程显示器相同（C14），没有设置时默认固定 1920 × 1080；不认识的值用默认，宽高取整并限在 200～8192', () => {
    expect(normalizeStream({ auto: true })).toMatchObject({ resolution: 'display', width: 1920, height: 1080 });
    expect(normalizeStream(undefined)).toMatchObject({ resolution: 'fixed', width: 1920, height: 1080 });
    expect(normalizeRdp({ domain: 'CORP' }).stream.resolution).toBe('fixed');
    expect(normalizeStream({ resolution: 'native', width: '2560', height: null })).toMatchObject({ resolution: 'fixed', width: 1920, height: 1080 });
    expect(normalizeStream({ resolution: 'display', width: 50, height: 99999.4 })).toMatchObject({ resolution: 'display', width: 200, height: 8192 });
    expect(normalizeStream({ width: 1365.6, height: 767.5 })).toMatchObject({ width: 1366, height: 768 });
  });

  it('读入连接清单：远程桌面连接补上默认值，stream 里以后版本加的字段原样留着', () => {
    const rdp = withRdpDefaults({ domain: 'X', stream: { auto: true, later: 'keep' }, newer: 1 });
    expect(rdp.stream).toEqual({ ...DEFAULT_STREAM, auto: true, resolution: 'display', later: 'keep' });
    expect(rdp).toMatchObject({ domain: 'X', newer: 1 });
    const data = normalizeHosts({ version: 1, folders: [], servers: [{ ...server('r'), proto: 'rdp' }] }, { version: 1, folders: [], servers: [] });
    expect(data.servers[0]!.rdp!.stream).toEqual(DEFAULT_STREAM);
  });

  it('updateStreamSettings：只改远程桌面连接的 stream，别的字段和不认识的字段都不动', () => {
    hostsStore.set({
      version: 1,
      folders: [],
      servers: [{ ...server('r'), proto: 'rdp', rdp: { ...DEFAULT_RDP, domain: 'D', stream: { ...DEFAULT_STREAM, later: 1 } as never } }, server('s')],
    });
    updateStreamSettings('r', { auto: true, bitrateMbps: 999 });
    updateStreamSettings('s', { auto: true });
    const [r, s] = hostsStore.get().servers;
    expect(r!.rdp).toMatchObject({ domain: 'D', stream: { ...DEFAULT_STREAM, auto: true, bitrateMbps: 150, later: 1 } });
    expect(s!.rdp).toBeUndefined();
  });
});
