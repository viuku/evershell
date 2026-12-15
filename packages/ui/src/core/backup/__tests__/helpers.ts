import { DEFAULT_ADVANCED, type FolderRecord, type ServerRecord } from '../../hosts-store';
import type { KeyRecord } from '../../key-library';
import type { Snippet } from '../../snippets-store';
import type { HistoryEntry } from '../../history-store';
import type { SecretStore } from '../../../types';
import { collectBackup, type BackupSources } from '../collect';
import type { LocalState } from '../merge';

// 备份测试用的编造数据：地址用文档专用网段（192.0.2.0/24），指纹、钥匙都是假的

export function folder(id: string, name: string, parentId: string | null = null, patch: Partial<FolderRecord> = {}): FolderRecord {
  return { id, name, parentId, createdAt: 1, updatedAt: 1, deletedAt: null, ...patch };
}

export function server(id: string, patch: Partial<ServerRecord> = {}): ServerRecord {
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
    createdAt: 1,
    updatedAt: 1,
    deletedAt: null,
    lastConnectedAt: null,
    ...patch,
  };
}

export function key(id: string, name: string, fingerprint: string | null, patch: Partial<KeyRecord> = {}): KeyRecord {
  return { id, name, algorithm: 'ED25519', bits: 256, fingerprint, createdAt: 1, updatedAt: 1, deletedAt: null, ...patch };
}

export function snippet(id: string, name: string, cmd: string, group = '常用', patch: Partial<Snippet> = {}): Snippet {
  return { id, name, cmd, group, updatedAt: 1, ...patch };
}

export function history(id: string, at: number, cmd = `echo ${id}`, patch: Partial<HistoryEntry> = {}): HistoryEntry {
  return { id, at, cmd, target: 'web', ...patch };
}

/** 假的 ed25519 公钥（base64 看着像就行，不做校验） */
export const KEY_A = 'AAAAC3NzaC1lZDI1NTE5AAAAIAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA';
export const KEY_B = 'AAAAC3NzaC1lZDI1NTE5AAAAIBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB';
export const KEY_C = 'AAAAC3NzaC1lZDI1NTE5AAAAICCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC';

export function sources(patch: Partial<BackupSources> = {}): BackupSources {
  return {
    hosts: { version: 1, folders: [], servers: [] },
    keys: { version: 1, keys: [], migratedServerKeys: true },
    snippets: [],
    groups: [],
    history: [],
    recents: [],
    knownHosts: '',
    terminalAppearance: null,
    terminalBackground: null,
    appearanceMode: null,
    ...patch,
  };
}

export function localState(patch: Partial<BackupSources> = {}, secretIds: string[] = []): LocalState {
  return { ...sources(patch), secretIds: new Set(secretIds) };
}

/** 另一台电脑导出的 data 原文和机密编号（编号用 collectBackup 算，和正式导出一样） */
export function exported(patch: Partial<BackupSources> = {}): { raw: string; secretIds: string[] } {
  const { data, secretIds } = collectBackup(sources(patch));
  return { raw: JSON.stringify(data), secretIds };
}

export function memorySecrets(initial: Record<string, string> = {}): SecretStore & { map: Map<string, string> } {
  const map = new Map(Object.entries(initial));
  return {
    available: true,
    map,
    get: async (id) => map.get(id) ?? null,
    set: async (id, secret) => void map.set(id, secret),
    remove: async (id) => void map.delete(id),
  };
}

export function fakeStorage(initial: Record<string, string> = {}) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}
