import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  addServer,
  DEFAULT_ADVANCED,
  HOSTS_VERSION,
  hostsStore,
  normalizeHosts,
  purgeExpiredTrash,
  renameFolder,
  setFolderDeleted,
  setServerDeleted,
  TRASH_RETENTION_MS,
  updateServer,
  type HostsData,
  type ServerRecord,
} from '../hosts-store';
import { keySecrets, keysStore, KeyLibrary, migrateServerKeys, normalizeKeys, KEYS_VERSION, type KeysData } from '../key-library';
import { connectStorageSync } from '../storage';
import { isNewerVersion, VersionedStore } from '../versioned-store';
import type { PrivateKeyInfo, SecretStore } from '../../types';

// data.md「格式版本和迁移」第 1 条：读到比自己新的版本只读，绝不覆盖写回

/** 假的本地存储：测试环境（node）没有，存储层读写时用它 */
function fakeStorage(initial: Record<string, string>) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

function server(id: string, patch: Partial<ServerRecord> = {}): ServerRecord {
  return {
    id,
    parentId: null,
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
    createdAt: 0,
    updatedAt: 0,
    deletedAt: null,
    lastConnectedAt: null,
    ...patch,
  };
}

const EMPTY_HOSTS: HostsData = { version: 1, folders: [], servers: [] };
/** 更新版本写的连接清单：多了一个本版本不认识的字段 */
const FUTURE_HOSTS = JSON.stringify({ version: 2, folders: [{ id: 'F', name: '生产', parentId: null, createdAt: 0, updatedAt: 0, deletedAt: null }], servers: [server('srv_a', { parentId: 'F' })], newThing: { a: 1 } });

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('isNewerVersion', () => {
  it('只认数字的 version 比当前大', () => {
    expect(isNewerVersion({ version: 2 }, 1)).toBe(true);
    expect(isNewerVersion({ version: 1 }, 1)).toBe(false);
    expect(isNewerVersion({ version: '2' }, 1)).toBe(false);
    expect(isNewerVersion({}, 1)).toBe(false);
    expect(isNewerVersion(null, 1)).toBe(false);
  });
});

describe('VersionedStore', () => {
  it('读到更新的版本：能看，但改动不写回本地存储、不广播', () => {
    const storage = fakeStorage({ 'test.hosts.future': FUTURE_HOSTS });
    vi.stubGlobal('localStorage', storage);
    const published: string[] = [];
    const off = connectStorageSync({ publish: (key) => published.push(key), subscribe: () => () => {} });

    const store = new VersionedStore<HostsData>('test.hosts.future', EMPTY_HOSTS, normalizeHosts, HOSTS_VERSION);
    expect(store.readOnly).toBe(true);
    expect(store.get().servers.map((s) => s.id)).toEqual(['srv_a']);

    store.set((d) => ({ ...d, servers: [] }));
    // 内存里换了（例如同步拉下来的），本地存储里还是新版本的原样
    expect(store.get().servers).toEqual([]);
    expect(storage.map.get('test.hosts.future')).toBe(FUTURE_HOSTS);
    expect(published).toEqual([]);
    off();
  });

  it('当前版本照常写回；别的窗口写成新版本后变成只读，写回旧版本后恢复', () => {
    const storage = fakeStorage({ 'test.hosts.now': JSON.stringify(EMPTY_HOSTS) });
    vi.stubGlobal('localStorage', storage);
    const store = new VersionedStore<HostsData>('test.hosts.now', EMPTY_HOSTS, normalizeHosts, HOSTS_VERSION);
    expect(store.readOnly).toBe(false);
    store.set({ ...EMPTY_HOSTS, servers: [server('srv_b')] });
    expect(JSON.parse(storage.map.get('test.hosts.now')!).servers[0].id).toBe('srv_b');

    store.applyRemote(FUTURE_HOSTS);
    expect(store.readOnly).toBe(true);
    store.set(EMPTY_HOSTS);
    expect(JSON.parse(storage.map.get('test.hosts.now')!).servers[0].id).toBe('srv_b');

    store.applyRemote(JSON.stringify(EMPTY_HOSTS));
    expect(store.readOnly).toBe(false);
  });

  it('私钥库清单同样处理', () => {
    const future = JSON.stringify({ version: 3, keys: [], migratedServerKeys: true });
    const storage = fakeStorage({ 'test.keys': future });
    vi.stubGlobal('localStorage', storage);
    const empty: KeysData = { version: 1, keys: [], migratedServerKeys: false };
    const store = new VersionedStore<KeysData>('test.keys', empty, normalizeKeys, KEYS_VERSION);
    expect(store.readOnly).toBe(true);
    store.set(empty);
    expect(storage.map.get('test.keys')).toBe(future);
  });
});

function memorySecrets(initial: Record<string, string> = {}): SecretStore & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    available: true,
    map,
    get: async (id) => map.get(id) ?? null,
    set: async (id, secret) => void map.set(id, secret),
    remove: async (id) => void map.delete(id),
  };
}

const inspect = async (): Promise<PrivateKeyInfo> => ({ algorithm: 'ED25519', bits: 256, fingerprint: 'fp', encrypted: false });

describe('连接清单只读时，修改一律不做', () => {
  beforeEach(() => {
    hostsStore.applyRemote(FUTURE_HOSTS);
    keysStore.applyRemote(JSON.stringify({ version: 1, keys: [{ id: 'key_a', name: 'a', algorithm: 'RSA', bits: 2048, fingerprint: 'fp-a', createdAt: 0, updatedAt: 0, deletedAt: null }], migratedServerKeys: false }));
  });
  afterEach(() => {
    hostsStore.applyRemote(JSON.stringify(EMPTY_HOSTS));
  });

  it('新建抛错，编辑、删除、改名不改数据', () => {
    expect(hostsStore.readOnly).toBe(true);
    const before = hostsStore.get();
    expect(() => addServer({ ...server('x'), name: 'x' })).toThrow('更新版本');
    updateServer('srv_a', { name: '改过' });
    setServerDeleted('srv_a', true);
    setFolderDeleted('F', true);
    renameFolder('F', '改过');
    expect(hostsStore.get()).toBe(before);
  });

  it('不搬私钥、不删私钥：保险箱里的东西都留着', async () => {
    hostsStore.applyRemote(JSON.stringify({ version: 2, folders: [], servers: [server('srv_k', { auth: 'key' })] }));
    const secrets = memorySecrets({ [keySecrets.text('srv_k')]: 'KEY:x', [keySecrets.text('key_a')]: 'KEY:a' });
    const lib = new KeyLibrary(secrets, inspect);
    expect(await migrateServerKeys(lib, secrets)).toBe(false);
    expect(secrets.map.get(keySecrets.text('srv_k'))).toBe('KEY:x');
    await expect(lib.remove('key_a')).rejects.toThrow('更新版本');
    expect(secrets.map.get(keySecrets.text('key_a'))).toBe('KEY:a');
    expect(keysStore.get().keys[0]!.deletedAt).toBeNull();
  });

  it('不清理回收站', async () => {
    hostsStore.applyRemote(JSON.stringify({ version: 2, folders: [], servers: [server('srv_old', { deletedAt: 1 })] }));
    const secrets = memorySecrets({ 'srv_old.password': 'pw' });
    expect(await purgeExpiredTrash(secrets, 1 + TRASH_RETENTION_MS * 2)).toBe(0);
    expect(secrets.map.get('srv_old.password')).toBe('pw');
  });
});

describe('私钥库只读时', () => {
  afterEach(() => {
    keysStore.applyRemote(JSON.stringify({ version: 1, keys: [], migratedServerKeys: false }));
  });

  it('导入不往保险箱里写，改名不做', async () => {
    keysStore.applyRemote(JSON.stringify({ version: 2, keys: [{ id: 'key_a', name: 'a', algorithm: 'RSA', bits: 2048, fingerprint: 'fp-a', createdAt: 0, updatedAt: 0, deletedAt: null }], migratedServerKeys: true }));
    const secrets = memorySecrets();
    const lib = new KeyLibrary(secrets, inspect);
    await expect(lib.add({ privateKey: 'KEY:new', passphrase: '', name: 'new' })).rejects.toThrow('更新版本');
    expect(secrets.map.size).toBe(0);
    const before = keysStore.get();
    lib.rename('key_a', 'b');
    expect(keysStore.get()).toBe(before);
  });
});
