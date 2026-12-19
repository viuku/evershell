import { createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { HISTORY_MAX } from '../../history-store';
import { knownHostsLines } from '../known-hosts';
import { planRestore, secretIdsToCheck, type LocalState, type RestoreResult, type RestoreRow } from '../merge';
import { SECTION_HOSTS } from '../parse';
import { exported, folder, history, key, KEY_A, KEY_B, KEY_C, localState, server, snippet, sources } from './helpers';

const NOW = 1_800_000_000_000;
const LOOK = { preset: 'navy', custom: { bg: '#1E2B24', fg: '#D5E4D9' }, fontSize: 13, fontFamily: null };
const LOOK2 = { preset: 'paper', custom: { bg: '#1E2B24', fg: '#D5E4D9' }, fontSize: 14, fontFamily: null };
const IMAGE = 'data:image/jpeg;base64,/9j/4AAQSkZJRgABAQ==';

function row(rows: RestoreRow[], kind: RestoreRow['kind']): Omit<RestoreRow, 'kind'> {
  const { kind: _k, ...rest } = rows.find((r) => r.kind === kind)!;
  return rest;
}

/** 把导回结果当成写进了本机：下一次导回时的本机现状 */
function afterRestore(local: LocalState, r: RestoreResult): LocalState {
  return {
    ...local,
    hosts: r.hosts,
    keys: r.keys,
    snippets: r.snippets,
    groups: r.groups,
    history: r.history,
    recents: r.recents,
    knownHosts: [...knownHostsLines(local.knownHosts), ...r.knownHostsAdd].join('\n'),
    terminalAppearance: r.terminalAppearance ?? local.terminalAppearance,
    terminalBackground: r.terminalBackground === undefined ? local.terminalBackground : r.terminalBackground,
    appearanceMode: r.appearanceMode ?? local.appearanceMode,
    secretIds: new Set([...local.secretIds, ...r.secretWrites.map((w) => w.to)]),
  };
}

/** 另一台电脑上的全套数据 */
function fullMachine() {
  return exported({
    hosts: {
      version: 1,
      folders: [folder('dir_home', '家里'), folder('dir_net', '网络', 'dir_home')],
      servers: [
        server('srv_web', { parentId: 'dir_net', name: 'web', host: '192.0.2.10', lastConnectedAt: 30 }),
        server('srv_db', {
          name: 'db',
          host: '192.0.2.11',
          auth: 'key',
          keyId: 'key_a',
          advanced: { ...server('x').advanced, jumpServerId: 'srv_web' },
          forwards: [{ id: 'fwd_1', type: 'local', bindHost: '127.0.0.1', bindPort: 5432, targetHost: '127.0.0.1', targetPort: 5432 }],
        }),
      ],
    },
    keys: { version: 1, keys: [key('key_a', 'dmit', 'SHA256:aaa')], migratedServerKeys: true },
    snippets: [snippet('snp_1', '磁盘', 'df -h'), snippet('snp_2', '进容器', 'docker exec -it ', 'Docker', { noEnter: true })],
    groups: ['常用', 'Docker', '空分类'],
    history: [history('his_1', 10), history('his_2', 20, 'uptime', { by: 'ai' })],
    recents: [{ serverId: 'srv_web', at: 30 }],
    knownHosts: `web.example ssh-ed25519 ${KEY_A}\n`,
    terminalAppearance: LOOK,
    terminalBackground: IMAGE,
    appearanceMode: 'dark',
  });
}

const FULL_SECRETS = ['srv_web.password', 'srv_db.password', 'key_a.privateKey', 'key_a.passphrase'];

describe('导回：空电脑', () => {
  it('全部新增，保留备份里的编号，机密原样写', () => {
    const { raw } = fullMachine();
    const plan = planRestore(localState(), raw, FULL_SECRETS, { vault: true, now: NOW });
    expect(plan.conflicts).toEqual([]);
    expect(plan.skippedSections).toEqual([]);
    expect(plan.startupCommands).toEqual([]);
    expect(row(plan.rows, 'servers')).toEqual({ added: 2, existing: 0, different: 0, skipped: 0 });
    expect(row(plan.rows, 'folders')).toEqual({ added: 2, existing: 0, different: 0, skipped: 0 });
    expect(row(plan.rows, 'keys')).toEqual({ added: 1, existing: 0, different: 0, skipped: 0 });
    expect(row(plan.rows, 'secrets')).toEqual({ added: 4, existing: 0, different: null, skipped: 0 });
    expect(row(plan.rows, 'snippets')).toEqual({ added: 2, existing: 0, different: 0, skipped: 0 });
    expect(row(plan.rows, 'history')).toEqual({ added: 2, existing: 0, different: 0, skipped: 0 });
    expect(row(plan.rows, 'knownHosts')).toEqual({ added: 1, existing: 0, different: 0, skipped: 0 });
    expect(row(plan.rows, 'appearance')).toEqual({ added: 2, existing: 0, different: 0, skipped: 0 });

    const r = plan.resolve('local');
    expect(r.hosts.folders.map((f) => f.id)).toEqual(['dir_home', 'dir_net']);
    expect(r.hosts.servers.map((s) => s.id)).toEqual(['srv_web', 'srv_db']);
    const db = r.hosts.servers.find((s) => s.id === 'srv_db')!;
    expect(db.keyId).toBe('key_a');
    expect(db.advanced.jumpServerId).toBe('srv_web');
    expect(db.forwards).toHaveLength(1);
    // 新增的保留备份里的时间
    expect(r.hosts.servers.find((s) => s.id === 'srv_web')!.updatedAt).toBe(1);
    expect(r.keys.keys.map((k) => k.id)).toEqual(['key_a']);
    expect(r.snippets.map((s) => s.id)).toEqual(['snp_1', 'snp_2']);
    expect(r.snippets[1]!.noEnter).toBe(true);
    expect(r.groups).toEqual(['常用', 'Docker', '空分类']);
    expect(r.history.map((h) => h.id)).toEqual(['his_2', 'his_1']);
    expect(r.history[0]!.by).toBe('ai');
    expect(r.recents).toEqual([{ serverId: 'srv_web', at: 30 }]);
    expect(r.knownHostsAdd).toEqual([`web.example ssh-ed25519 ${KEY_A}`]);
    expect(r.terminalAppearance).toEqual(LOOK);
    expect(r.terminalBackground).toBe(IMAGE);
    expect(r.appearanceMode).toBe('dark');
    expect(r.secretWrites).toEqual(FULL_SECRETS.map((id) => ({ from: id, to: id })));
    expect(r.summary).toEqual({
      added: { servers: 2, folders: 2, keys: 1, secrets: 4, snippets: 2, history: 2, knownHosts: 1, appearance: 2 },
      existing: 0,
      conflicts: 0,
      choice: 'local',
      skippedSecrets: 0,
      skippedSections: [],
    });
    expect(r.changes.servers.map((s) => s.id)).toEqual(['srv_web', 'srv_db']);
    expect(r.changes.groups).toEqual(['常用', 'Docker', '空分类']);
  });

  it('同一份导两次：第二次全是「已存在」，什么都不加，保险箱不重复写', () => {
    const { raw } = fullMachine();
    const first = planRestore(localState(), raw, FULL_SECRETS, { vault: true, now: NOW }).resolve('local');
    const local = afterRestore(localState(), first);
    const plan = planRestore(local, raw, FULL_SECRETS, { vault: true, now: NOW + 1000 });
    expect(plan.conflicts).toEqual([]);
    for (const r of plan.rows) expect(r.added).toBe(0);
    expect(row(plan.rows, 'servers').existing).toBe(2);
    expect(row(plan.rows, 'secrets')).toEqual({ added: 0, existing: 4, different: null, skipped: 0 });
    expect(row(plan.rows, 'knownHosts').existing).toBe(1);
    expect(row(plan.rows, 'appearance').existing).toBe(2);
    for (const choice of ['local', 'backup'] as const) {
      const r = plan.resolve(choice);
      expect(r.secretWrites).toEqual([]);
      expect(r.knownHostsAdd).toEqual([]);
      expect(r.terminalAppearance).toBeNull();
      expect(r.terminalBackground).toBeUndefined();
      expect(r.appearanceMode).toBeNull();
      expect(r.changes).toEqual({ folders: [], servers: [], keys: [], resetKeyMigration: false, snippets: [], groups: [], history: [], recents: [] });
      expect(r.hosts).toEqual(local.hosts);
      expect(r.summary.added).toEqual({ servers: 0, folders: 0, keys: 0, secrets: 0, snippets: 0, history: 0, knownHosts: 0, appearance: 0 });
    }
  });
});

describe('导回：去重和引用换算', () => {
  it('完全相同、编号不同的只留本机那份；文件夹、私钥、跳板机的引用改指本机那份', () => {
    const jumpTo = (id: string) => ({ ...server('x').advanced, jumpServerId: id });
    const local = localState(
      {
        hosts: {
          version: 1,
          folders: [folder('dir_L', '家里')],
          servers: [
            server('srv_L', { parentId: 'dir_L', name: 'web', host: '192.0.2.10', auth: 'key', keyId: 'key_L' }),
            server('srv_Lj', { name: 'via', host: '192.0.2.12', advanced: jumpTo('srv_L') }),
          ],
        },
        keys: { version: 1, keys: [key('key_L', 'dmit', 'SHA256:aaa')], migratedServerKeys: true },
        snippets: [snippet('snp_L', '磁盘', 'df -h')],
        recents: [{ serverId: 'srv_L', at: 40 }],
      },
      ['key_L.privateKey'],
    );
    const { raw } = exported({
      hosts: {
        version: 1,
        folders: [folder('dir_B', '家里', null, { createdAt: 7, updatedAt: 8 }), folder('dir_Bsub', '网络', 'dir_B')],
        servers: [
          // 和 srv_L 只差编号、时间和端口转发规则的内部编号
          server('srv_B', { parentId: 'dir_B', name: 'web', host: '192.0.2.10', auth: 'key', keyId: 'key_B', createdAt: 5, updatedAt: 6, lastConnectedAt: 99 }),
          // 跳板机指向的 srv_B 去重以后它才对得上 srv_Lj
          server('srv_Bj', { name: 'via', host: '192.0.2.12', advanced: jumpTo('srv_B') }),
          server('srv_Bnew', { parentId: 'dir_Bsub', name: 'new', host: '192.0.2.13', auth: 'key', keyId: 'key_B', advanced: jumpTo('srv_B') }),
        ],
      },
      keys: { version: 1, keys: [key('key_B', 'dmit', 'SHA256:aaa', { createdAt: 3 })], migratedServerKeys: true },
      snippets: [snippet('snp_B', '磁盘', 'df -h', '常用', { updatedAt: 9 })],
      recents: [
        { serverId: 'srv_B', at: 50 },
        { serverId: 'srv_Bnew', at: 45 },
      ],
    });
    const ids = ['srv_B.password', 'key_B.privateKey', 'key_B.passphrase', 'srv_Bnew.password'];
    const plan = planRestore(local, raw, ids, { vault: true, now: NOW });
    expect(plan.conflicts).toEqual([]);
    expect(row(plan.rows, 'servers')).toEqual({ added: 1, existing: 2, different: 0, skipped: 0 });
    expect(row(plan.rows, 'folders')).toEqual({ added: 1, existing: 1, different: 0, skipped: 0 });
    expect(row(plan.rows, 'keys')).toEqual({ added: 0, existing: 1, different: 0, skipped: 0 });
    expect(row(plan.rows, 'snippets')).toEqual({ added: 0, existing: 1, different: 0, skipped: 0 });

    const r = plan.resolve('local');
    expect(r.hosts.folders.map((f) => [f.id, f.parentId])).toEqual([
      ['dir_L', null],
      ['dir_Bsub', 'dir_L'],
    ]);
    expect(r.hosts.servers.map((s) => s.id)).toEqual(['srv_L', 'srv_Lj', 'srv_Bnew']);
    const added = r.hosts.servers.find((s) => s.id === 'srv_Bnew')!;
    expect([added.parentId, added.keyId, added.advanced.jumpServerId]).toEqual(['dir_Bsub', 'key_L', 'srv_L']);
    expect(r.keys.keys.map((k) => k.id)).toEqual(['key_L']);
    expect(r.snippets.map((s) => s.id)).toEqual(['snp_L']);
    // 本机没存 srv_L 的密码：补上；私钥本机有：不写；私钥口令本机没有：补上
    expect(r.secretWrites).toEqual([
      { from: 'srv_B.password', to: 'srv_L.password' },
      { from: 'key_B.passphrase', to: 'key_L.passphrase' },
      { from: 'srv_Bnew.password', to: 'srv_Bnew.password' },
    ]);
    expect(row(plan.rows, 'secrets')).toEqual({ added: 3, existing: 1, different: null, skipped: 0 });
    // 最近连接跟着换算，同一台留新的
    expect(r.recents).toEqual([
      { serverId: 'srv_L', at: 50 },
      { serverId: 'srv_Bnew', at: 45 },
    ]);
  });

  it('引用指向不存在（或本机回收站里）的记录：文件夹放根目录，私钥、跳板机置空', () => {
    const local = localState({ hosts: { version: 1, folders: [folder('dir_trash', '旧', null, { deletedAt: 5 })], servers: [] } });
    const { raw } = exported({
      hosts: {
        version: 1,
        folders: [folder('dir_orphan', '孤儿', 'dir_missing')],
        servers: [
          server('srv_a', { parentId: 'dir_missing', auth: 'key', keyId: 'key_missing', advanced: { ...server('x').advanced, jumpServerId: 'srv_missing' } }),
          server('srv_b', { parentId: 'dir_trash', advanced: { ...server('x').advanced, jumpServerId: 'srv_b' } }),
        ],
      },
    });
    const r = planRestore(local, raw, [], { vault: true, now: NOW }).resolve('local');
    expect(r.hosts.folders.find((f) => f.id === 'dir_orphan')!.parentId).toBeNull();
    const a = r.hosts.servers.find((s) => s.id === 'srv_a')!;
    expect([a.parentId, a.keyId, a.advanced.jumpServerId]).toEqual([null, null, null]);
    const b = r.hosts.servers.find((s) => s.id === 'srv_b')!;
    expect([b.parentId, b.advanced.jumpServerId]).toEqual([null, null]);
  });

  it('文件夹的上级链绕成圈：放到根目录，不会死循环', () => {
    const { raw } = exported({
      hosts: { version: 1, folders: [folder('dir_a', 'A', 'dir_b'), folder('dir_b', 'B', 'dir_a'), folder('dir_c', 'C', 'dir_c')], servers: [] },
    });
    const r = planRestore(localState(), raw, [], { vault: true, now: NOW }).resolve('local');
    const byId = new Map(r.hosts.folders.map((f) => [f.id, f]));
    for (const f of r.hosts.folders) {
      let p = f.parentId;
      for (let i = 0; i < 5 && p; i++) p = byId.get(p)!.parentId;
      expect(p).toBeNull();
    }
    expect(byId.get('dir_c')!.parentId).toBeNull();
  });
});

describe('导回：同编号冲突', () => {
  const local = localState(
    {
      hosts: {
        version: 1,
        folders: [],
        servers: [
          server('srv_a', { name: 'web', host: '192.0.2.1', lastConnectedAt: 77 }),
          server('srv_t', { name: 'same', createdAt: 1, updatedAt: 1, lastConnectedAt: 3 }),
        ],
      },
      keys: { version: 1, keys: [key('key_a', 'dmit', 'SHA256:aaa')], migratedServerKeys: true },
      snippets: [snippet('snp_a', '磁盘', 'df -h')],
    },
    ['srv_a.password'],
  );
  const backup = exported({
    hosts: {
      version: 1,
      folders: [],
      servers: [
        server('srv_a', { name: 'web-新', host: '192.0.2.2', updatedAt: 5 }),
        // 只有时间不同：不算冲突
        server('srv_t', { name: 'same', createdAt: 100, updatedAt: 200, lastConnectedAt: 300 }),
      ],
    },
    keys: { version: 1, keys: [key('key_a', 'dmit-备份', 'SHA256:aaa')], migratedServerKeys: true },
    snippets: [snippet('snp_a', '磁盘', 'df -hT')],
  });
  const ids = ['srv_a.password', 'key_a.privateKey'];

  it('列出冲突（按本机的名称），预览里算「与本机不同」', () => {
    const plan = planRestore(local, backup.raw, ids, { vault: true, now: NOW });
    expect(plan.conflicts).toEqual([
      { kind: 'servers', id: 'srv_a', label: 'web' },
      { kind: 'keys', id: 'key_a', label: 'dmit' },
      { kind: 'snippets', id: 'snp_a', label: '磁盘' },
    ]);
    expect(row(plan.rows, 'servers')).toEqual({ added: 0, existing: 1, different: 1, skipped: 0 });
  });

  it('保留本机的：本机那条不动，机密只补本机没有的', () => {
    const r = planRestore(local, backup.raw, ids, { vault: true, now: NOW }).resolve('local');
    expect(r.hosts.servers[0]).toBe(local.hosts.servers[0]);
    expect(r.keys.keys[0]!.name).toBe('dmit');
    expect(r.snippets[0]!.cmd).toBe('df -h');
    expect(r.secretWrites).toEqual([{ from: 'key_a.privateKey', to: 'key_a.privateKey' }]);
    expect(r.changes.servers).toEqual([]);
    expect(r.summary).toMatchObject({ conflicts: 3, choice: 'local', existing: 1 });
  });

  it('使用备份中的：换成备份里的（修改时间记成现在，上次连接时间留本机的），连同机密覆盖', () => {
    const r = planRestore(local, backup.raw, ids, { vault: true, now: NOW }).resolve('backup');
    const a = r.hosts.servers.find((s) => s.id === 'srv_a')!;
    expect([a.name, a.host, a.updatedAt, a.lastConnectedAt]).toEqual(['web-新', '192.0.2.2', NOW, 77]);
    expect(r.hosts.servers.find((s) => s.id === 'srv_t')).toBe(local.hosts.servers[1]);
    expect(r.keys.keys[0]!.name).toBe('dmit-备份');
    expect(r.snippets[0]!.cmd).toBe('df -hT');
    expect(r.secretWrites).toEqual([
      { from: 'srv_a.password', to: 'srv_a.password' },
      { from: 'key_a.privateKey', to: 'key_a.privateKey' },
    ]);
    // 覆盖本机已有的不算新增
    expect(r.summary.added.secrets).toBe(1);
    expect(r.summary.choice).toBe('backup');
    expect(r.changes.servers.map((s) => s.id)).toEqual(['srv_a']);
  });
});

describe('导回：回收站和机密', () => {
  it('本机回收站里的连接和文件夹恢复成备份里的样子，机密照写', () => {
    const local = localState(
      {
        hosts: {
          version: 1,
          folders: [folder('dir_x', '旧机房', null, { deletedAt: 100 })],
          servers: [server('srv_x', { parentId: 'dir_x', name: '老机器', deletedAt: 100 })],
        },
      },
      ['srv_x.password'],
    );
    const { raw } = exported({
      hosts: { version: 1, folders: [folder('dir_x', '旧机房')], servers: [server('srv_x', { parentId: 'dir_x', name: '老机器' })] },
    });
    const plan = planRestore(local, raw, ['srv_x.password'], { vault: true, now: NOW });
    expect(plan.conflicts).toEqual([]);
    expect(row(plan.rows, 'servers').added).toBe(1);
    expect(row(plan.rows, 'folders').added).toBe(1);
    const r = plan.resolve('local');
    expect(r.hosts.folders[0]).toMatchObject({ id: 'dir_x', deletedAt: null, updatedAt: NOW });
    expect(r.hosts.servers[0]).toMatchObject({ id: 'srv_x', parentId: 'dir_x', deletedAt: null, updatedAt: NOW });
    expect(r.secretWrites).toEqual([{ from: 'srv_x.password', to: 'srv_x.password' }]);
  });

  it('本机没存密码而备份里有：补上；本机已经存了：不动', () => {
    const servers = [server('srv_p', { name: 'p' }), server('srv_q', { name: 'q' })];
    const local = localState({ hosts: { version: 1, folders: [], servers } }, ['srv_p.password']);
    const { raw } = exported({ hosts: { version: 1, folders: [], servers } });
    const plan = planRestore(local, raw, ['srv_p.password', 'srv_q.password'], { vault: true, now: NOW });
    expect(row(plan.rows, 'secrets')).toEqual({ added: 1, existing: 1, different: null, skipped: 0 });
    expect(plan.resolve('backup').secretWrites).toEqual([{ from: 'srv_q.password', to: 'srv_q.password' }]);
  });

  it('旧式跟着服务器存的私钥：只给没选私钥库私钥的公钥认证服务器写，并让私钥库下次启动重新搬家', () => {
    const { raw } = exported({
      hosts: {
        version: 1,
        folders: [],
        servers: [
          server('srv_old', { auth: 'key', keyId: null }),
          server('srv_k', { auth: 'key', keyId: 'key_a' }),
          server('srv_pw', { auth: 'password' }),
        ],
      },
      keys: { version: 1, keys: [key('key_a', 'k', 'SHA256:k')], migratedServerKeys: true },
    });
    const ids = ['srv_old.privateKey', 'srv_old.passphrase', 'srv_old.password', 'srv_k.privateKey', 'srv_pw.privateKey', 'key_a.password'];
    const r = planRestore(localState(), raw, ids, { vault: true, now: NOW }).resolve('local');
    expect(r.secretWrites.map((w) => w.to)).toEqual(['srv_old.privateKey', 'srv_old.passphrase', 'srv_old.password']);
    expect(r.changes.resetKeyMigration).toBe(true);
    expect(r.keys.migratedServerKeys).toBe(false);
  });

  it('高性能模式的凭据跟着服务器恢复，不当成旧式私钥；私钥库的条目没有这一种', () => {
    const { raw } = exported({
      hosts: { version: 1, folders: [], servers: [server('srv_k', { auth: 'key', keyId: 'key_a' }), server('srv_pw', { proto: 'rdp' })] },
      keys: { version: 1, keys: [key('key_a', 'k', 'SHA256:k')], migratedServerKeys: true },
    });
    const ids = ['srv_k.stream', 'srv_pw.stream', 'srv_pw.password', 'key_a.stream'];
    const r = planRestore(localState(), raw, ids, { vault: true, now: NOW }).resolve('local');
    expect(r.secretWrites.map((w) => w.to)).toEqual(['srv_k.stream', 'srv_pw.stream', 'srv_pw.password']);
    expect(r.changes.resetKeyMigration).toBe(false);
  });

  it('服务器和私钥的编号撞了（机密编号共用一套）：备份里撞了的那条丢掉', () => {
    const local = localState({
      hosts: { version: 1, folders: [], servers: [server('srv_mine')] },
      keys: { version: 1, keys: [key('key_mine', 'mine', 'SHA256:m')], migratedServerKeys: true },
    });
    const { raw } = exported({
      hosts: { version: 1, folders: [], servers: [server('key_mine', { auth: 'key' })] },
      keys: { version: 1, keys: [key('srv_mine', 'evil', 'SHA256:e')], migratedServerKeys: true },
    });
    const r = planRestore(local, raw, ['key_mine.privateKey', 'srv_mine.privateKey', 'key_mine.password'], { vault: true, now: NOW }).resolve(
      'backup',
    );
    expect(r.hosts.servers.map((s) => s.id)).toEqual(['srv_mine']);
    expect(r.keys.keys.map((k) => k.id)).toEqual(['key_mine']);
    expect(r.secretWrites).toEqual([]);
  });

  it('网页版（没有保险箱）：机密一项不写，只计跳过了几项', () => {
    const { raw } = fullMachine();
    const plan = planRestore(localState(), raw, FULL_SECRETS, { vault: false, now: NOW });
    expect(row(plan.rows, 'secrets')).toEqual({ added: 0, existing: 0, different: null, skipped: 4 });
    const r = plan.resolve('local');
    expect(r.secretWrites).toEqual([]);
    expect(r.summary.skippedSecrets).toBe(4);
    expect(r.summary.added.secrets).toBe(0);
    // 其他照常导回
    expect(r.hosts.servers).toHaveLength(2);
  });
});

describe('导回：指纹、分类、历史', () => {
  it('服务器指纹只加本机没记过的', () => {
    const local = localState({ knownHosts: `web.example ssh-ed25519 ${KEY_A}\n` });
    const { raw } = exported({
      knownHosts: [
        `web.example ssh-ed25519 ${KEY_B}`,
        `[web.example]:2222 ssh-ed25519 ${KEY_B}`,
        `web.example,db.example ssh-ed25519 ${KEY_C}`,
        `* ssh-ed25519 ${KEY_C}`,
      ].join('\n'),
    });
    const plan = planRestore(local, raw, [], { vault: true, now: NOW });
    expect(row(plan.rows, 'knownHosts')).toEqual({ added: 2, existing: 1, different: 0, skipped: 0 });
    expect(plan.resolve('backup').knownHostsAdd).toEqual([`[web.example]:2222 ssh-ed25519 ${KEY_B}`, `db.example ssh-ed25519 ${KEY_C}`]);
  });

  it('快捷命令分类取并集，本机的顺序在前；备份里命令引用到、清单里没有的也加上', () => {
    const local = localState({ groups: ['常用', '工作'], snippets: [snippet('snp_1', 'a', 'a', '常用')] });
    const { raw } = exported({ groups: ['Docker', '常用', '空的'], snippets: [snippet('snp_2', 'b', 'b', '临时')] });
    const r = planRestore(local, raw, [], { vault: true, now: NOW }).resolve('local');
    expect(r.groups).toEqual(['常用', '工作', 'Docker', '空的', '临时']);
    expect(r.changes.groups).toEqual(['Docker', '空的', '临时']);
  });

  it('历史按编号合并，超出本机上限时丢最旧的；AI 执行的另算', () => {
    const own = Array.from({ length: HISTORY_MAX - 5 }, (_, i) => history(`his_l${i}`, 1000 + i));
    const local = localState({ history: [...own].reverse() });
    const backupHistory = [
      ...Array.from({ length: 10 }, (_, i) => history(`his_old${i}`, i)),
      ...Array.from({ length: 3 }, (_, i) => history(`his_new${i}`, 2000 + i)),
      history('his_ai1', 5, 'ls', { by: 'ai' }),
      history('his_ai2', 6, 'ls', { by: 'ai' }),
      // 本机已有的编号
      history('his_l0', 1000),
    ];
    const { raw } = exported({ history: backupHistory });
    const plan = planRestore(local, raw, [], { vault: true, now: NOW });
    const r = plan.resolve('local');
    expect(r.history.filter((h) => !h.by)).toHaveLength(HISTORY_MAX);
    expect(r.history.filter((h) => h.by === 'ai')).toHaveLength(2);
    // 最旧的 8 条（his_old0 ~ his_old7）被挤掉
    expect(r.history.some((h) => h.id === 'his_old7')).toBe(false);
    expect(r.history.some((h) => h.id === 'his_old8')).toBe(true);
    expect(r.history[0]!.id).toBe('his_new2');
    expect(row(plan.rows, 'history')).toEqual({ added: 7, existing: 1, different: 0, skipped: 0 });
  });
});

describe('导回：外观', () => {
  it('本机从没改过：直接用备份的', () => {
    const { raw } = exported({ terminalAppearance: LOOK, appearanceMode: 'dark' });
    const plan = planRestore(localState(), raw, [], { vault: true, now: NOW });
    expect(plan.conflicts).toEqual([]);
    const r = plan.resolve('local');
    expect([r.terminalAppearance, r.appearanceMode]).toEqual([LOOK, 'dark']);
  });

  it('两边都改过且不同算冲突，按同一个选择处理；本机没有背景图片时直接用备份的，导回不会清掉本机的图片', () => {
    const local = localState({ terminalAppearance: LOOK, appearanceMode: 'light' });
    const { raw } = exported({ terminalAppearance: LOOK2, appearanceMode: 'dark', terminalBackground: IMAGE });
    const plan = planRestore(local, raw, [], { vault: true, now: NOW });
    expect(plan.conflicts).toEqual([
      { kind: 'appearance', id: 'terminal-appearance', label: '终端外观' },
      { kind: 'appearance', id: 'appearance-mode', label: '界面深浅色' },
    ]);
    expect(row(plan.rows, 'appearance')).toEqual({ added: 0, existing: 0, different: 2, skipped: 0 });
    const keep = plan.resolve('local');
    expect([keep.terminalAppearance, keep.terminalBackground, keep.appearanceMode]).toEqual([null, IMAGE, null]);
    const take = plan.resolve('backup');
    expect([take.terminalAppearance, take.terminalBackground, take.appearanceMode]).toEqual([LOOK2, IMAGE, 'dark']);

    // 本机有图片、备份没有：不动
    const withImage = localState({ terminalBackground: IMAGE });
    const r = planRestore(withImage, exported({}).raw, [], { vault: true, now: NOW }).resolve('backup');
    expect(r.terminalBackground).toBeUndefined();
  });
});

describe('导回：外观的比较', () => {
  it('本机存过、但存的值不合规：仍算改过，和备份不同时是冲突，不直接覆盖', () => {
    const local = localState({ terminalAppearance: { preset: 'evil', fontSize: 99 }, appearanceMode: 'purple' });
    const { raw } = exported({ terminalAppearance: LOOK, appearanceMode: 'dark' });
    const plan = planRestore(local, raw, [], { vault: true, now: NOW });
    expect(plan.conflicts.map((c) => c.id)).toEqual(['terminal-appearance', 'appearance-mode']);
    const keep = plan.resolve('local');
    expect([keep.terminalAppearance, keep.appearanceMode]).toEqual([null, null]);
  });

  it('两边按 store 的整理规则补齐后一样：算已存在', () => {
    // 本机存的少了字号、多了不认识的字段；整理后都是默认字号
    const local = localState({ terminalAppearance: { preset: 'navy', custom: { ...LOOK.custom, extra: 1 }, other: true }, appearanceMode: 'purple' });
    const { raw } = exported({ terminalAppearance: { ...LOOK, fontSize: 12.5 }, appearanceMode: 'system' });
    const plan = planRestore(local, raw, [], { vault: true, now: NOW });
    expect(plan.conflicts).toEqual([]);
    expect(row(plan.rows, 'appearance')).toEqual({ added: 0, existing: 2, different: 0, skipped: 0 });
  });

  it('本机没存过、备份里的就是默认值：已存在，不写', () => {
    const { raw } = exported({ terminalAppearance: { preset: 'navy', custom: { bg: '#1E2B24', fg: '#D5E4D9' }, fontSize: 12.5 }, appearanceMode: 'system' });
    const plan = planRestore(localState(), raw, [], { vault: true, now: NOW });
    expect(row(plan.rows, 'appearance')).toEqual({ added: 0, existing: 2, different: 0, skipped: 0 });
    expect(plan.resolve('backup').terminalAppearance).toBeNull();
  });
});

describe('导回：时间在未来的记录', () => {
  const DAY = 24 * 60 * 60 * 1000;

  it('比现在晚超过一天的历史、最近连接，时间截到现在；之后本机新记的能排到它前面', () => {
    const local = localState({
      hosts: { version: 1, folders: [], servers: [server('srv_a'), server('srv_b')] },
      history: [history('his_l', NOW - 1000)],
      recents: [{ serverId: 'srv_a', at: NOW - 1000 }],
    });
    const { raw } = exported({
      hosts: { version: 1, folders: [], servers: [server('srv_a'), server('srv_b')] },
      history: [history('his_far', NOW + 10 * DAY), history('his_near', NOW + 3600_000)],
      recents: [{ serverId: 'srv_b', at: NOW + 365 * DAY }],
    });
    const r = planRestore(local, raw, [], { vault: true, now: NOW }).resolve('local');
    expect(r.history.map((h) => [h.id, h.at])).toEqual([
      ['his_near', NOW + 3600_000],
      ['his_far', NOW],
      ['his_l', NOW - 1000],
    ]);
    expect(r.recents).toEqual([
      { serverId: 'srv_b', at: NOW },
      { serverId: 'srv_a', at: NOW - 1000 },
    ]);
  });
});

describe('导回：哈希过的指纹', () => {
  const hashed = (name: string, salt: string) =>
    `|1|${salt}|${createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64')}`;
  const SALT = 'c2FsdHNhbHRzYWx0c2FsdHNhbHQ=';

  it('用本机和备份里连接的地址反算：反算得出且本机没记过的加，反算不出的不加', () => {
    const local = localState({
      hosts: { version: 1, folders: [], servers: [server('srv_prod', { host: 'prod.example.com' })] },
      knownHosts: `${hashed('prod.example.com', 'b3RoZXJzYWx0b3RoZXJzYWx0b3Q=')} ssh-ed25519 ${KEY_A}\n`,
    });
    const fresh = `${hashed('[db.example.com]:2222', SALT)} ssh-ed25519 ${KEY_C}`;
    const { raw } = exported({
      hosts: { version: 1, folders: [], servers: [server('srv_db', { host: 'db.example.com', port: 2222 })] },
      knownHosts: [`${hashed('prod.example.com', SALT)} ssh-ed25519 ${KEY_B}`, fresh, `${hashed('secret.example', SALT)} ssh-ed25519 ${KEY_C}`].join('\n'),
    });
    const plan = planRestore(local, raw, [], { vault: true, now: NOW });
    expect(row(plan.rows, 'knownHosts')).toEqual({ added: 1, existing: 1, different: 0, skipped: 0 });
    const r = plan.resolve('local');
    expect(r.knownHostsAdd).toEqual([fresh]);
    expect(r.knownHostNames).toEqual(expect.arrayContaining(['prod.example.com', 'db.example.com', '[db.example.com]:2222']));
  });
});

describe('导回：不可信的备份', () => {
  it('分项版本比本机新：整项跳过（连带名下的机密），其他照常', () => {
    const raw = JSON.stringify({
      hosts: { version: 2, folders: [folder('dir_n', 'n')], servers: [server('srv_new')], newThing: 1 },
      keys: { version: 1, keys: [key('key_n', 'n', 'SHA256:n')] },
      recents: [{ serverId: 'srv_new', at: 5 }],
      snippets: [snippet('snp_n', 'n', 'echo n')],
    });
    const plan = planRestore(localState(), raw, ['srv_new.password', 'key_n.privateKey'], { vault: true, now: NOW });
    expect(plan.skippedSections).toEqual([SECTION_HOSTS]);
    expect(row(plan.rows, 'servers').added).toBe(0);
    expect(row(plan.rows, 'folders').added).toBe(0);
    expect(row(plan.rows, 'keys').added).toBe(1);
    const r = plan.resolve('local');
    expect(r.hosts.servers).toEqual([]);
    expect(r.recents).toEqual([]);
    expect(r.snippets.map((s) => s.id)).toEqual(['snp_n']);
    expect(r.secretWrites).toEqual([{ from: 'key_n.privateKey', to: 'key_n.privateKey' }]);
    expect(r.summary.skippedSections).toEqual([SECTION_HOSTS]);
  });

  it('坏记录、坏编号、不认识的字段被丢掉；机密只认规定的条目编号', () => {
    const good = {
      ...server('srv_dup', { port: 70000 }),
      evil: 'rm -rf /',
      advanced: { jumpServerId: '../srv', proxy: 'ftp', proxyPort: 99999, keepAliveSecs: -1, encoding: 5, termType: 'xterm', extra: 1, legacyAlgorithms: 'yes' },
      forwards: [
        { type: 'evil' },
        'str',
        { id: 'fwd_1', type: 'local', bindHost: '127.0.0.1', bindPort: 8080, targetHost: '192.0.2.5', targetPort: 80, cmd: 'rm' },
      ],
    };
    const raw = JSON.stringify({
      hosts: {
        version: 1,
        folders: [{ id: 'dir_1', name: 7 }, folder('dir.x', 'x'), folder('dir_ok', 'ok', '../up')],
        servers: [server('srv ok'), { id: 'srv_bad', host: 5 }, 'str', null, 5, server('../x'), server('a'.repeat(65)), good, server('srv_dup', { name: 'second' })],
      },
      keys: { version: 1, keys: [{ id: 'key 1', name: 'x' }, { id: 'key_ok', name: 3 }] },
      snippets: [{ id: 'snp_1' }, { id: 'snp_2', cmd: 'ls', group: 5, name: 'n', noEnter: 'yes' }],
      snippetGroups: ['ok', 5, '', '  '],
      history: [{ id: 'his.1', at: 1, cmd: 'x' }, { id: 'his_2', at: 'x', cmd: 'y' }, history('his_3', 3)],
      recents: [{ serverId: '../x', at: 1 }, { serverId: 'srv_dup', at: '1' }],
      knownHosts: 42,
      terminalAppearance: { preset: 'evil', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13 },
      terminalBackground: 'https://tracker.example/x.png',
      appearanceMode: 'purple',
    });
    const secretIds = ['../x.password', 'sync.session', 'known_hosts', 'srv_dup', 'srv_dup.token', 'srv_dup.password.x', 'srv_dup.password', 'srv_dup.password'];
    const r = planRestore(localState(), raw, secretIds, { vault: true, now: NOW }).resolve('backup');

    expect(r.hosts.folders.map((f) => [f.id, f.parentId])).toEqual([['dir_ok', null]]);
    expect(r.hosts.servers).toHaveLength(1);
    const s = r.hosts.servers[0]!;
    expect(s.name).toBe('srv_dup');
    expect('evil' in s).toBe(false);
    expect(s.port).toBe(22);
    // 旧加密算法只认 true（docs/specs/legacy-algorithms.md）
    expect(s.advanced).toEqual({
      jumpServerId: null,
      proxy: 'none',
      proxyHost: '',
      proxyPort: 1080,
      keepAliveSecs: 15,
      encoding: 'UTF-8',
      termType: 'xterm',
      legacyAlgorithms: false,
    });
    expect(s.forwards).toEqual([{ id: 'fwd_1', type: 'local', bindHost: '127.0.0.1', bindPort: 8080, targetHost: '192.0.2.5', targetPort: 80 }]);
    expect(r.keys.keys).toEqual([]);
    expect(r.snippets).toEqual([{ id: 'snp_2', name: 'n', cmd: 'ls', group: '默认分类', updatedAt: 0 }]);
    expect(r.groups).toEqual(['ok', '默认分类']);
    expect(r.history.map((h) => h.id)).toEqual(['his_3']);
    expect(r.recents).toEqual([]);
    expect(r.knownHostsAdd).toEqual([]);
    // 外观逐项整理：不认识的配色换成默认的「深海蓝」，合规的颜色、字号留着
    expect(r.terminalAppearance).toEqual({ preset: 'navy', custom: { bg: '#000000', fg: '#FFFFFF' }, fontSize: 13, fontFamily: null });
    expect([r.terminalBackground, r.appearanceMode]).toEqual([undefined, null]);
    expect(r.secretWrites).toEqual([{ from: 'srv_dup.password', to: 'srv_dup.password' }]);
  });

  it('背景图片只收图片的 data URL', () => {
    for (const bad of ['data:image/png;base64,AAAA) , url(https://tracker.example/x', 'data:text/html;base64,AAAA', 'data:image/svg+xml;base64,AAAA']) {
      const { raw } = exported({ terminalBackground: bad });
      expect(planRestore(localState(), raw, [], { vault: true, now: NOW }).resolve('local').terminalBackground).toBeUndefined();
    }
  });

  it('data 不是 JSON 对象：报「无法识别该备份文件」', () => {
    expect(() => planRestore(localState(), 'not json', [], { vault: true })).toThrow('无法识别该备份文件');
    expect(() => planRestore(localState(), '[]', [], { vault: true })).toThrow('无法识别该备份文件');
    expect(() => planRestore(localState(), 'null', [], { vault: true })).toThrow('无法识别该备份文件');
  });

  it('什么都没有的 data：什么都不加', () => {
    const r = planRestore(localState(), '{}', [], { vault: true, now: NOW }).resolve('local');
    expect(r.summary.added).toEqual({ servers: 0, folders: 0, keys: 0, secrets: 0, snippets: 0, history: 0, knownHosts: 0, appearance: 0 });
  });
});

describe('要问平台有没有的机密编号', () => {
  it('本机所有服务器（含回收站里的）、私钥库每把私钥，加上备份里合规的编号，去重', () => {
    const local = sources({
      hosts: { version: 1, folders: [], servers: [server('srv_a'), server('srv_t', { deletedAt: 5 })] },
      keys: { version: 1, keys: [key('key_a', 'a', null)], migratedServerKeys: true },
    });
    expect(secretIdsToCheck(local, ['srv_a.password', 'srv_b.password', 'sync.session', '../x.password'])).toEqual([
      'srv_a.password',
      'srv_a.privateKey',
      'srv_a.passphrase',
      'srv_a.stream',
      'srv_t.password',
      'srv_t.privateKey',
      'srv_t.passphrase',
      'srv_t.stream',
      'key_a.privateKey',
      'key_a.passphrase',
      'srv_b.password',
    ]);
  });
});
