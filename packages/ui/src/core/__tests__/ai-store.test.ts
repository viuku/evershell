import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AI_LOG_MAX_ENTRIES,
  AI_LOG_MAX_TEXT,
  AI_LOG_MAX_TOTAL,
  AI_LOG_VERSION,
  AI_SETTINGS_VERSION,
  aiLogStore,
  aiSettingsStore,
  appendAiLog,
  clearAiLog,
  normalizeAiLog,
  normalizeAiSettings,
  type AiLogData,
  type AiSettings,
} from '../ai-store';
import { withFolderAllowed, withServerAllowed } from '../ai-allow';
import type { HostsData } from '../hosts-store';
import { VersionedStore } from '../versioned-store';

function fakeStorage(initial: Record<string, string>) {
  const map = new Map(Object.entries(initial));
  return {
    map,
    getItem: (k: string) => map.get(k) ?? null,
    setItem: (k: string, v: string) => void map.set(k, v),
    removeItem: (k: string) => void map.delete(k),
  };
}

const EMPTY_SETTINGS: AiSettings = { version: 1, enabled: false, denied: [], deniedFolders: [] };
const EMPTY_LOG: AiLogData = { version: 1, entries: [] };

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('AI 接入设置', () => {
  it('默认关闭、全部允许；逐台、整夹关掉分别记进 denied、deniedFolders', () => {
    expect(aiSettingsStore.get()).toEqual(EMPTY_SETTINGS);
    const storage = fakeStorage({});
    vi.stubGlobal('localStorage', storage);
    const store = new VersionedStore('test.ai.allowed', EMPTY_SETTINGS, normalizeAiSettings, AI_SETTINGS_VERSION);
    const data: HostsData = { version: 1, folders: [], servers: [] };
    store.set((s) => withServerAllowed(s, data, 'srv_a', false));
    store.set((s) => withServerAllowed(s, data, 'srv_a', false));
    store.set((s) => withServerAllowed(s, data, 'srv_b', false));
    store.set((s) => withServerAllowed(s, data, 'srv_b', true));
    store.set((s) => withFolderAllowed(s, data, 'fld_a', false));
    expect(JSON.parse(storage.map.get('test.ai.allowed')!)).toEqual({ version: 1, enabled: false, denied: ['srv_a'], deniedFolders: ['fld_a'] });
  });

  it('读进来的数据逐项检查；没有 deniedFolders 的老数据当作空数组', () => {
    expect(normalizeAiSettings({ version: 1, enabled: 'yes', denied: ['a', 3, 'a', null] }, EMPTY_SETTINGS)).toEqual({
      version: 1,
      enabled: false,
      denied: ['a'],
      deniedFolders: [],
    });
    expect(normalizeAiSettings({ version: 1, enabled: true, denied: [], deniedFolders: ['f', 'f', 1, 'g'] }, EMPTY_SETTINGS)).toEqual({
      version: 1,
      enabled: true,
      denied: [],
      deniedFolders: ['f', 'g'],
    });
    expect(normalizeAiSettings({ version: 1, enabled: true, denied: [], deniedFolders: 'f' }, EMPTY_SETTINGS).deniedFolders).toEqual([]);
    expect(normalizeAiSettings('bad', EMPTY_SETTINGS)).toBe(EMPTY_SETTINGS);
  });

  it('没有 deniedFolders 的老数据：读进来补上，下次写回时带上', () => {
    const storage = fakeStorage({ 'test.ai.old': JSON.stringify({ version: 1, enabled: true, denied: ['x'] }) });
    vi.stubGlobal('localStorage', storage);
    const store = new VersionedStore('test.ai.old', EMPTY_SETTINGS, normalizeAiSettings, AI_SETTINGS_VERSION);
    expect(store.readOnly).toBe(false);
    expect(store.get()).toEqual({ version: 1, enabled: true, denied: ['x'], deniedFolders: [] });
    store.set((s) => withFolderAllowed(s, { version: 1, folders: [], servers: [] }, 'f', false));
    expect(JSON.parse(storage.map.get('test.ai.old')!)).toEqual({ version: 1, enabled: true, denied: ['x'], deniedFolders: ['f'] });
  });

  it('读到更高版本：只读，不写回', () => {
    const future = JSON.stringify({ version: 2, enabled: true, denied: ['x'], more: 1 });
    const storage = fakeStorage({ 'test.ai': future });
    vi.stubGlobal('localStorage', storage);
    const store = new VersionedStore('test.ai', EMPTY_SETTINGS, normalizeAiSettings, AI_SETTINGS_VERSION);
    expect(store.readOnly).toBe(true);
    expect(store.get().enabled).toBe(true);
    store.set((s) => withServerAllowed(s, { version: 1, folders: [], servers: [] }, 'x', true));
    expect(store.get().denied).toEqual([]);
    expect(storage.map.get('test.ai')).toBe(future);
  });
});

describe('AI 操作记录', () => {
  it('新的在前，最多 300 条，每条文字截到 2000 个字符', () => {
    vi.stubGlobal('localStorage', fakeStorage({}));
    const store = new VersionedStore('test.ai-log', EMPTY_LOG, normalizeAiLog, AI_LOG_VERSION);
    for (let i = 0; i < AI_LOG_MAX_ENTRIES + 5; i++) {
      appendAiLog({ t: i, serverId: 's', serverName: 'web', kind: 'command', text: `cmd ${i}` }, store);
    }
    const { entries } = store.get();
    expect(entries).toHaveLength(AI_LOG_MAX_ENTRIES);
    expect(entries[0]?.text).toBe(`cmd ${AI_LOG_MAX_ENTRIES + 4}`);
    expect(entries.at(-1)?.text).toBe('cmd 5');

    appendAiLog({ serverId: 's', serverName: 'web', kind: 'command', text: '汉'.repeat(2500) }, store);
    const long = store.get().entries[0]!.text;
    expect(Array.from(long)).toHaveLength(AI_LOG_MAX_TEXT);
    expect(long.endsWith('…')).toBe(true);
    expect(AI_LOG_MAX_TEXT).toBe(2000);
  });

  it('2000 个字符以内的长命令原样保存', () => {
    vi.stubGlobal('localStorage', fakeStorage({}));
    const store = new VersionedStore('test.ai-log-long', EMPTY_LOG, normalizeAiLog, AI_LOG_VERSION);
    const heredoc = `cat > /etc/app.conf <<'EOF'\n${'key = value\n'.repeat(150)}EOF`;
    expect(heredoc.length).toBeGreaterThan(500);
    expect(heredoc.length).toBeLessThanOrEqual(AI_LOG_MAX_TEXT);
    appendAiLog({ serverId: 's', serverName: 'web', kind: 'command', text: heredoc }, store);
    expect(store.get().entries[0]?.text).toBe(heredoc);
  });

  it('文字总量超过 200,000 个字符时从最旧的开始丢', () => {
    vi.stubGlobal('localStorage', fakeStorage({}));
    const store = new VersionedStore('test.ai-log-total', EMPTY_LOG, normalizeAiLog, AI_LOG_VERSION);
    // 每条 2000 个字符，100 条正好 200,000；第 101 条进来时丢掉最旧的一条
    for (let i = 0; i < 101; i++) {
      appendAiLog({ t: i, serverId: 's', serverName: 'web', kind: 'command', text: String(i % 10).repeat(AI_LOG_MAX_TEXT) }, store);
    }
    const { entries } = store.get();
    expect(entries).toHaveLength(100);
    expect(entries[0]?.t).toBe(100);
    expect(entries.at(-1)?.t).toBe(1);
    expect(entries.reduce((n, e) => n + e.text.length, 0)).toBeLessThanOrEqual(AI_LOG_MAX_TOTAL);
    // 短的照样能记到 300 条
    for (let i = 0; i < 400; i++) appendAiLog({ t: 1000 + i, serverId: 's', serverName: 'web', kind: 'command', text: 'ls' }, store);
    expect(store.get().entries).toHaveLength(AI_LOG_MAX_ENTRIES);
  });

  it('读旧数据：500 字以内的旧记录原样读进来；读进来的超过总量也照样从最旧的丢', () => {
    const old = { version: 1, entries: [{ t: 2, serverId: 's', serverName: 'a', kind: 'command', text: 'x'.repeat(499) + '…' }] };
    expect(normalizeAiLog(old, EMPTY_LOG).entries[0]?.text).toBe(old.entries[0]!.text);
    const big = {
      version: 1,
      entries: Array.from({ length: 150 }, (_, i) => ({ t: 150 - i, serverId: 's', serverName: 'a', kind: 'command', text: 'y'.repeat(2000) })),
    };
    const { entries } = normalizeAiLog(big, EMPTY_LOG);
    expect(entries).toHaveLength(100);
    expect(entries[0]?.t).toBe(150);
  });

  it('清空；订阅能收到变化', () => {
    vi.stubGlobal('localStorage', fakeStorage({}));
    const store = new VersionedStore('test.ai-log2', EMPTY_LOG, normalizeAiLog, AI_LOG_VERSION);
    let calls = 0;
    const off = store.subscribe(() => calls++);
    appendAiLog({ serverId: 's', serverName: 'web', kind: 'start', text: '开始使用（Claude）' }, store);
    clearAiLog(store);
    clearAiLog(store);
    expect(store.get().entries).toEqual([]);
    expect(calls).toBe(2);
    off();
  });

  it('读到更高版本：只读；坏条目丢掉', () => {
    const future = JSON.stringify({ version: 5, entries: [{ t: 1, serverId: 's', serverName: 'a', kind: 'stop', text: '停止使用' }, { t: 'x' }] });
    const storage = fakeStorage({ 'test.ai-log3': future });
    vi.stubGlobal('localStorage', storage);
    const store = new VersionedStore('test.ai-log3', EMPTY_LOG, normalizeAiLog, AI_LOG_VERSION);
    expect(store.readOnly).toBe(true);
    expect(store.get().entries).toHaveLength(1);
    clearAiLog(store);
    expect(storage.map.get('test.ai-log3')).toBe(future);
  });

  it('认文件工具的记录（kind 为 file），不认的种类丢掉', () => {
    const raw = {
      version: 1,
      entries: [
        { t: 2, serverId: 's', serverName: 'a', kind: 'file', text: '读取文件 /etc/hosts' },
        { t: 1, serverId: 's', serverName: 'a', kind: 'sftp', text: 'x' },
      ],
    };
    expect(normalizeAiLog(raw, EMPTY_LOG).entries).toEqual([{ t: 2, serverId: 's', serverName: 'a', kind: 'file', text: '读取文件 /etc/hosts' }]);
  });

  it('全局的记录存储默认为空', () => {
    expect(aiLogStore.get()).toEqual(EMPTY_LOG);
  });
});
