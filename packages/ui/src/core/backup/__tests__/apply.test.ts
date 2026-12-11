import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { BackupPlatform } from '../../../types';
import { historyStore } from '../../history-store';
import { hostsStore } from '../../hosts-store';
import { keysStore } from '../../key-library';
import { recentsStore } from '../../recents-store';
import { appearanceMode } from '../../settings';
import { groupsStore, snippetsStore } from '../../snippets-store';
import { terminalAppearance, terminalBgImage } from '../../terminal-appearance';
import { applyRestore } from '../apply';
import { HOSTS_READ_ONLY_BACKUP, KEYS_READ_ONLY_BACKUP, readBackupSources } from '../collect';
import { planRestore, secretIdsToCheck } from '../merge';
import { cleanTerminalAppearance, normalizeTerminalAppearance } from '../parse';
import { exported, fakeStorage, folder, history, key, KEY_A, KEY_B, KEY_C, memorySecrets, server, snippet } from './helpers';

const NOW = 1_800_000_000_000;
const LOOK = { preset: 'navy', custom: { bg: '#1E2B24', fg: '#D5E4D9' }, fontSize: 13, fontFamily: null };
const IMAGE = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';
const EMPTY_HOSTS = JSON.stringify({ version: 1, folders: [], servers: [] });
const EMPTY_KEYS = JSON.stringify({ version: 1, keys: [], migratedServerKeys: true });

/** 假的平台：记下调用顺序，applySecrets 时顺便看一眼 store 还没被写 */
function fakeBackup(opts: { vault?: boolean; failApply?: boolean } = {}) {
  const calls: string[] = [];
  const seenServersAtApply: string[][] = [];
  const platform: BackupPlatform = {
    seal: async () => '',
    open: async () => ({ createdAt: '', app: '', data: '{}', secretIds: [] }),
    existingSecrets: async () => [],
    discard: async () => {
      calls.push('discard');
    },
  };
  if (opts.vault !== false) {
    platform.applySecrets = async (writes) => {
      calls.push(`apply:${writes.map((w) => `${w.from}>${w.to}`).join(',')}`);
      seenServersAtApply.push(hostsStore.get().servers.map((s) => s.id));
      if (opts.failApply) throw new Error('保险箱写入失败');
    };
  }
  return { platform, calls, seenServersAtApply };
}

beforeEach(() => {
  vi.stubGlobal('localStorage', fakeStorage());
  hostsStore.applyRemote(EMPTY_HOSTS);
  hostsStore.set((d) => d);
  keysStore.applyRemote(EMPTY_KEYS);
  snippetsStore.set([]);
  groupsStore.set([]);
  historyStore.set([]);
  recentsStore.set([]);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function planFromStores(raw: string, backupSecretIds: string[], secrets = memorySecrets(), vault = true) {
  const src = await readBackupSources(secrets);
  const have = (await Promise.all(secretIdsToCheck(src, backupSecretIds).map(async (id) => ((await secrets.get(id)) !== null ? id : null)))).filter(
    (id): id is string => id !== null,
  );
  return planRestore({ ...src, secretIds: new Set(have) }, raw, backupSecretIds, { vault, now: NOW });
}

describe('applyRestore', () => {
  it('先让平台写机密，再写各个 store、外观和指纹，最后清掉平台暂存', async () => {
    const secrets = memorySecrets({ known_hosts: `web.example ssh-ed25519 ${KEY_A}\n` });
    const { raw } = exported({
      hosts: { version: 1, folders: [folder('dir_a', '家里')], servers: [server('srv_a', { parentId: 'dir_a' })] },
      keys: { version: 1, keys: [key('key_a', 'k', 'SHA256:k')], migratedServerKeys: true },
      snippets: [snippet('snp_a', '磁盘', 'df -h', 'Docker')],
      groups: ['Docker', '空的'],
      history: [history('his_a', 10)],
      recents: [{ serverId: 'srv_a', at: 10 }],
      knownHosts: `web.example ssh-ed25519 ${KEY_B}\ndb.example ssh-ed25519 ${KEY_C}\n`,
      terminalAppearance: LOOK,
      terminalBackground: IMAGE,
      appearanceMode: 'dark',
    });
    const plan = await planFromStores(raw, ['srv_a.password', 'key_a.privateKey'], secrets);
    const result = plan.resolve('local');
    const { platform, calls, seenServersAtApply } = fakeBackup();

    await applyRestore(result, { backup: platform, secrets });

    expect(calls).toEqual(['apply:srv_a.password>srv_a.password,key_a.privateKey>key_a.privateKey', 'discard']);
    // 平台写机密的时候连接还没写
    expect(seenServersAtApply).toEqual([[]]);
    expect(hostsStore.get().servers.map((s) => s.id)).toEqual(['srv_a']);
    expect(hostsStore.get().folders.map((f) => f.id)).toEqual(['dir_a']);
    expect(keysStore.get().keys.map((k) => k.id)).toEqual(['key_a']);
    expect(snippetsStore.get().map((s) => s.id)).toEqual(['snp_a']);
    expect(groupsStore.get()).toEqual(['Docker', '空的']);
    expect(historyStore.get().map((h) => h.id)).toEqual(['his_a']);
    expect(recentsStore.get()).toEqual([{ serverId: 'srv_a', at: 10 }]);
    // 本机记过的 web.example 不动，只加 db.example
    expect(secrets.map.get('known_hosts')).toBe(`web.example ssh-ed25519 ${KEY_A}\ndb.example ssh-ed25519 ${KEY_C}\n`);
    expect(terminalAppearance.get()).toEqual(LOOK);
    expect(terminalBgImage.get()).toBe(IMAGE);
    expect(appearanceMode.get()).toBe('dark');
  });

  it('预览以后别的窗口改的连接、刚记的历史不会被盖掉；预览以后才记下的指纹也不会再加', async () => {
    const secrets = memorySecrets();
    hostsStore.set({ version: 1, folders: [], servers: [server('srv_mine', { name: 'mine' })] });
    const { raw } = exported({
      hosts: { version: 1, folders: [], servers: [server('srv_b', { name: 'b' })] },
      history: [history('his_b', 5)],
      knownHosts: `db.example ssh-ed25519 ${KEY_C}\n`,
    });
    const result = (await planFromStores(raw, [], secrets)).resolve('local');
    expect(result.knownHostsAdd).toHaveLength(1);

    // 点「导入」之前：连接管理器改了名字，终端记了一条历史，又连了一次 db.example 并信任了新钥匙
    hostsStore.set((d) => ({ ...d, servers: d.servers.map((s) => ({ ...s, name: 'mine-改过', lastConnectedAt: 123 })) }));
    historyStore.set((list) => [history('his_new', 50), ...list]);
    secrets.map.set('known_hosts', `db.example ssh-ed25519 ${KEY_A}\n`);

    await applyRestore(result, { backup: fakeBackup().platform, secrets });
    expect(hostsStore.get().servers.map((s) => [s.id, s.name])).toEqual([
      ['srv_mine', 'mine-改过'],
      ['srv_b', 'b'],
    ]);
    expect(historyStore.get().map((h) => h.id)).toEqual(['his_new', 'his_b']);
    expect(secrets.map.get('known_hosts')).toBe(`db.example ssh-ed25519 ${KEY_A}\n`);
  });

  it('替换掉的服务器保留本机最新的上次连接时间', async () => {
    hostsStore.set({ version: 1, folders: [], servers: [server('srv_a', { name: 'web', lastConnectedAt: 10 })] });
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [server('srv_a', { name: 'web-新' })] } });
    const result = (await planFromStores(raw, [])).resolve('backup');
    hostsStore.set((d) => ({ ...d, servers: d.servers.map((s) => ({ ...s, lastConnectedAt: 99 })) }));
    await applyRestore(result, { backup: fakeBackup().platform, secrets: memorySecrets() });
    expect(hostsStore.get().servers[0]).toMatchObject({ name: 'web-新', lastConnectedAt: 99, updatedAt: NOW });
  });

  it('平台写机密失败：报错，其他什么都不写，照样清掉暂存', async () => {
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [server('srv_a')] } });
    const result = (await planFromStores(raw, ['srv_a.password'])).resolve('local');
    const { platform, calls } = fakeBackup({ failApply: true });
    await expect(applyRestore(result, { backup: platform, secrets: memorySecrets() })).rejects.toThrow('保险箱写入失败');
    expect(hostsStore.get().servers).toEqual([]);
    expect(calls).toEqual(['apply:srv_a.password>srv_a.password', 'discard']);
  });

  it('本机连接或私钥库是更新版本保存的（只读）：直接报错，平台和 store 都不碰', async () => {
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [server('srv_a')] } });
    const result = (await planFromStores(raw, ['srv_a.password'])).resolve('local');

    hostsStore.applyRemote(JSON.stringify({ version: 2, folders: [], servers: [] }));
    const first = fakeBackup();
    await expect(applyRestore(result, { backup: first.platform, secrets: memorySecrets() })).rejects.toThrow(HOSTS_READ_ONLY_BACKUP);
    expect(first.calls).toEqual(['discard']);
    expect(hostsStore.get().servers).toEqual([]);
    await expect(readBackupSources(memorySecrets())).rejects.toThrow(HOSTS_READ_ONLY_BACKUP);

    hostsStore.applyRemote(EMPTY_HOSTS);
    keysStore.applyRemote(JSON.stringify({ version: 3, keys: [] }));
    const second = fakeBackup();
    await expect(applyRestore(result, { backup: second.platform, secrets: memorySecrets() })).rejects.toThrow(KEYS_READ_ONLY_BACKUP);
    expect(second.calls).toEqual(['discard']);
    keysStore.applyRemote(EMPTY_KEYS);
  });

  it('网页版：平台没有 applySecrets，其他照常写', async () => {
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [server('srv_a')] } });
    const result = (await planFromStores(raw, ['srv_a.password'], memorySecrets(), false)).resolve('local');
    expect(result.secretWrites).toEqual([]);
    const { platform, calls } = fakeBackup({ vault: false });
    await applyRestore(result, { backup: platform, secrets: memorySecrets() });
    expect(hostsStore.get().servers.map((s) => s.id)).toEqual(['srv_a']);
    expect(calls).toEqual(['discard']);
  });

  it('指纹写不进去：其他内容已经导入，报错说明哪一项', async () => {
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [server('srv_a')] }, knownHosts: `db.example ssh-ed25519 ${KEY_C}\n` });
    const result = (await planFromStores(raw, [])).resolve('local');
    const secrets = memorySecrets();
    secrets.get = async () => {
      throw new Error('钥匙串拒绝访问');
    };
    await expect(applyRestore(result, { backup: fakeBackup().platform, secrets })).rejects.toThrow(
      /^其他内容已导入。服务器指纹保存失败：.*钥匙串拒绝访问/,
    );
    expect(hostsStore.get().servers.map((s) => s.id)).toEqual(['srv_a']);
  });

  it('旧式私钥：清掉私钥库的“已搬家”标记', async () => {
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [server('srv_old', { auth: 'key' })] } });
    const result = (await planFromStores(raw, ['srv_old.privateKey'])).resolve('local');
    expect(keysStore.get().migratedServerKeys).toBe(true);
    await applyRestore(result, { backup: fakeBackup().platform, secrets: memorySecrets() });
    expect(keysStore.get().migratedServerKeys).toBe(false);
  });
});

describe('外观的整理规则', () => {
  it('备份里的终端外观带上字体；旧备份没有字体、或字体名不合规时按系统默认', () => {
    const base = { preset: 'navy', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13 };
    expect(cleanTerminalAppearance(base)?.fontFamily).toBeNull();
    expect(cleanTerminalAppearance({ ...base, fontFamily: 'JetBrains Mono' })?.fontFamily).toBe('JetBrains Mono');
    expect(cleanTerminalAppearance({ ...base, fontFamily: 'x'.repeat(500) })?.fontFamily).toBeNull();
    expect(cleanTerminalAppearance({ ...base, fontSize: 99, fontFamily: 'JetBrains Mono' })).toBeNull();
  });

  it('normalizeTerminalAppearance 和 terminalAppearance store 自己的整理结果一致', () => {
    const samples: unknown[] = [
      null,
      'str',
      {},
      { preset: 'evil' },
      { preset: 'navy', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13 },
      { preset: 'custom', custom: { bg: 'bad', fg: '#FFFFFF' }, fontSize: 99, extra: 1 },
      { preset: 'paper', custom: { bg: '#123456', fg: '#ABCDEF', more: 1 } },
      { preset: 'navy', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13, fontFamily: '  JetBrains Mono ' },
      { preset: 'navy', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13, fontFamily: 'bad\u0007name' },
      { preset: 'navy', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13, fontFamily: 42 },
    ];
    for (const raw of samples) {
      terminalAppearance.applyRemote(JSON.stringify(raw));
      const fromStore = terminalAppearance.get();
      expect(normalizeTerminalAppearance(raw)).toEqual({ ...fromStore, custom: { bg: fromStore.custom.bg, fg: fromStore.custom.fg } });
    }
  });
});

describe('applyRestore：哈希过的指纹', () => {
  it('写入时用方案带来的候选主机名再反算一遍', async () => {
    const { createHmac } = await import('node:crypto');
    const salt = 'c2FsdHNhbHRzYWx0c2FsdHNhbHQ=';
    const line = `|1|${salt}|${createHmac('sha1', Buffer.from(salt, 'base64')).update('db.example').digest('base64')} ssh-ed25519 ${KEY_C}`;
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [server('srv_db', { host: 'db.example' })] }, knownHosts: `${line}\n` });
    const secrets = memorySecrets();
    const result = (await planFromStores(raw, [], secrets)).resolve('local');
    expect(result.knownHostsAdd).toEqual([line]);
    await applyRestore(result, { backup: fakeBackup().platform, secrets });
    expect(secrets.map.get('known_hosts')).toBe(`${line}\n`);
  });
});

describe('readBackupSources', () => {
  it('从各个 store 读；外观三项读存储键原文，没存过为 null；指纹读不出来时报错', async () => {
    hostsStore.set({ version: 1, folders: [], servers: [server('srv_a')] });
    snippetsStore.set([snippet('snp_a', 'a', 'a', '工作')]);
    groupsStore.set(['常用']);
    const src = await readBackupSources(memorySecrets({ known_hosts: `web.example ssh-ed25519 ${KEY_A}\r\n\n` }));
    expect(src.hosts.servers.map((s) => s.id)).toEqual(['srv_a']);
    expect(src.groups).toEqual(['常用', '工作']);
    expect(src.knownHosts).toBe(`web.example ssh-ed25519 ${KEY_A}\n`);
    expect([src.terminalAppearance, src.terminalBackground, src.appearanceMode]).toEqual([null, null, null]);

    terminalAppearance.set(LOOK);
    appearanceMode.set('light');
    const after = await readBackupSources(memorySecrets());
    expect([after.terminalAppearance, after.appearanceMode, after.knownHosts]).toEqual([LOOK, 'light', '']);

    const broken = memorySecrets();
    broken.get = async () => {
      throw new Error('钥匙串拒绝访问');
    };
    await expect(readBackupSources(broken)).rejects.toThrow('钥匙串拒绝访问');
  });
});
