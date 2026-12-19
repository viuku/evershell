import { describe, expect, it } from 'vitest';
import { collectBackup } from '../collect';
import { folder, history, key, KEY_A, server, snippet, sources } from './helpers';

describe('导出：收集数据', () => {
  const src = sources({
    hosts: {
      version: 1,
      folders: [folder('dir_home', '家里'), folder('dir_old', '旧的', null, { deletedAt: 5 }), folder('dir_sub', '子', 'dir_old')],
      servers: [
        server('srv_web', { parentId: 'dir_home', lastConnectedAt: 9 }),
        server('srv_gone', { deletedAt: 5 }),
        // 自己没删，但所在的文件夹在回收站里：列表里看不见，也不带
        server('srv_under', { parentId: 'dir_sub' }),
        server('srv_key', { auth: 'key', keyId: 'key_a' }),
      ],
    },
    keys: { version: 1, keys: [key('key_a', 'dmit', 'SHA256:aaa'), key('key_old', '旧', 'SHA256:old', { deletedAt: 3 })], migratedServerKeys: true },
    snippets: [snippet('snp_1', '磁盘', 'df -h')],
    groups: ['常用', '空分类'],
    history: [history('his_1', 10)],
    recents: [
      { serverId: 'srv_web', at: 10 },
      { serverId: 'srv_gone', at: 9 },
    ],
    knownHosts: `# 注释\nweb.example ssh-ed25519 ${KEY_A}\n`,
  });

  it('不带回收站里的连接和文件夹（含被删文件夹下面的），也不带它们名下的机密', () => {
    const { data, secretIds, counts } = collectBackup(src);
    const hosts = data.hosts as { version: number; folders: { id: string }[]; servers: { id: string; lastConnectedAt: number | null }[] };
    expect(hosts.version).toBe(1);
    expect(hosts.folders.map((f) => f.id)).toEqual(['dir_home']);
    expect(hosts.servers.map((s) => s.id)).toEqual(['srv_web', 'srv_key']);
    expect(secretIds).toEqual([
      'srv_web.password',
      'srv_web.privateKey',
      'srv_web.passphrase',
      'srv_web.stream',
      'srv_key.password',
      'srv_key.privateKey',
      'srv_key.passphrase',
      'srv_key.stream',
      'key_a.privateKey',
      'key_a.passphrase',
    ]);
    expect(secretIds.some((id) => id.startsWith('srv_gone') || id.startsWith('srv_under') || id.startsWith('key_old'))).toBe(false);
    expect(counts).toEqual({ servers: 2, folders: 1, keys: 1, snippets: 1, history: 1, knownHosts: 1, appearance: false });
  });

  it('私钥库不带 migratedServerKeys 和已删除的私钥；最近连接只留导出了的服务器', () => {
    const { data } = collectBackup(src);
    expect(data.keys).toEqual({ version: 1, keys: [key('key_a', 'dmit', 'SHA256:aaa')] });
    expect(data.recents).toEqual([{ serverId: 'srv_web', at: 10 }]);
    expect(data.snippetGroups).toEqual(['常用', '空分类']);
    expect(data.knownHosts).toBe(src.knownHosts);
  });

  it('本机没存过的外观项不写，背景图片没有时写 null', () => {
    const { data } = collectBackup(src);
    expect('terminalAppearance' in data).toBe(false);
    expect('appearanceMode' in data).toBe(false);
    expect(data.terminalBackground).toBeNull();

    const withLook = collectBackup(
      sources({ terminalAppearance: { preset: 'navy', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13, fontFamily: null }, appearanceMode: 'dark' }),
    );
    expect(withLook.data.terminalAppearance).toEqual({ preset: 'navy', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13, fontFamily: null });
    expect(withLook.data.appearanceMode).toBe('dark');
    expect(withLook.counts.appearance).toBe(true);
  });
});
