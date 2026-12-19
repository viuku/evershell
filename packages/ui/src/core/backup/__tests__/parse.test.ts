import { describe, expect, it } from 'vitest';
import { MAX_FORWARDS, MAX_HISTORY, MAX_LONG_TEXT, MAX_RECENTS, MAX_RECORDS, MAX_TEXT, parseBackupData } from '../parse';
import { folder, history, key, server, snippet } from './helpers';

const parse = (data: unknown) => parseBackupData(JSON.stringify(data), 1_800_000_000_000);
const hosts = (servers: unknown[], folders: unknown[] = []) => ({ hosts: { version: 1, folders, servers } });

describe('备份数据的上限', () => {
  it('一般字符串超过 4 KB 的整条丢掉，不截断', () => {
    const long = 'x'.repeat(MAX_TEXT + 1);
    const ok = 'x'.repeat(MAX_TEXT);
    expect(parse(hosts([server('srv_a', { name: long }), server('srv_b', { host: long }), server('srv_c', { name: ok })])).hosts!.servers.map((s) => s.id)).toEqual([
      'srv_c',
    ]);
    expect(parse(hosts([server('srv_a', { advanced: { ...server('x').advanced, termType: long } })])).hosts!.servers).toEqual([]);
    const fwd = { id: 'fwd_1', type: 'local', bindHost: long, bindPort: 1, targetHost: 'h', targetPort: 1 };
    expect(parse(hosts([{ ...server('srv_a'), forwards: [fwd] }])).hosts!.servers).toEqual([]);
    expect(parse(hosts([], [folder('dir_a', long)])).hosts!.folders).toEqual([]);
    expect(parse({ keys: { version: 1, keys: [key('key_a', 'k', long)] } }).keys).toEqual([]);
    expect(parse({ snippets: [snippet('snp_a', 'n', 'ls', long)] }).snippets).toEqual([]);
    expect(parse({ history: [history('his_a', 1, 'ls', { target: long })] }).history).toEqual([]);
    expect(parse({ snippetGroups: ['ok', long] }).groups).toEqual(['ok']);
  });

  it('备注、命令这类长文本到 64 KB', () => {
    const ok = 'x'.repeat(MAX_LONG_TEXT);
    const long = 'x'.repeat(MAX_LONG_TEXT + 1);
    expect(parse(hosts([server('srv_a', { note: ok }), server('srv_b', { note: long })])).hosts!.servers.map((s) => s.id)).toEqual(['srv_a']);
    expect(parse({ snippets: [snippet('snp_a', 'n', ok), snippet('snp_b', 'n', long)] }).snippets.map((s) => s.id)).toEqual(['snp_a']);
    expect(parse({ history: [history('his_a', 1, ok), history('his_b', 2, long)] }).history.map((h) => h.id)).toEqual(['his_a']);
  });

  it('条数超出的留前面的，后面的丢掉', () => {
    const many = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));
    const d = parse({
      ...hosts(many(MAX_RECORDS + 5, (i) => server(`srv_${i}`)), many(MAX_RECORDS + 5, (i) => folder(`dir_${i}`, `f${i}`))),
      keys: { version: 1, keys: many(MAX_RECORDS + 5, (i) => key(`key_${i}`, `k${i}`, null)) },
      snippets: many(MAX_RECORDS + 5, (i) => snippet(`snp_${i}`, `s${i}`, 'ls')),
      snippetGroups: many(MAX_RECORDS + 5, (i) => `g${i}`),
      history: many(MAX_HISTORY + 5, (i) => history(`his_${i}`, i)),
      recents: many(MAX_RECENTS + 5, (i) => ({ serverId: `srv_${i}`, at: i })),
    });
    expect(d.hosts!.servers).toHaveLength(MAX_RECORDS);
    expect(d.hosts!.servers.at(-1)!.id).toBe(`srv_${MAX_RECORDS - 1}`);
    expect(d.hosts!.folders).toHaveLength(MAX_RECORDS);
    expect(d.keys).toHaveLength(MAX_RECORDS);
    expect(d.snippets).toHaveLength(MAX_RECORDS);
    expect(d.groups).toHaveLength(MAX_RECORDS);
    expect(d.history).toHaveLength(MAX_HISTORY);
    expect(d.recents).toHaveLength(MAX_RECENTS);
  });

  it('坏记录不占名额', () => {
    const d = parse({ snippets: [{ id: 'bad id', cmd: 'x' }, ...Array.from({ length: MAX_RECORDS }, (_, i) => snippet(`snp_${i}`, 'n', 'ls'))] });
    expect(d.snippets).toHaveLength(MAX_RECORDS);
  });

  it('每台服务器的端口转发规则最多 1000 条', () => {
    const forwards = Array.from({ length: MAX_FORWARDS + 2 }, (_, i) => ({
      id: `fwd_${i}`,
      type: 'local',
      bindHost: '127.0.0.1',
      bindPort: 1000 + (i % 60000),
      targetHost: '192.0.2.5',
      targetPort: 80,
    }));
    expect(parse(hosts([{ ...server('srv_a'), forwards }])).hosts!.servers[0]!.forwards).toHaveLength(MAX_FORWARDS);
  });
});

describe('远程桌面设置和高性能模式的凭据（2026-12-18 加）', () => {
  it('远程桌面连接的设置跟着备份走，逐项检查；以前的备份没有时用默认值；旧做法的设置（access）丢掉', async () => {
    const { DEFAULT_RDP, DEFAULT_STREAM } = await import('../../hosts-store');
    // 2026-12-19 以前的备份：高性能设置里带着旧做法的「允许访问」
    const stream = { auto: true, bitrate: 'custom', bitrateMbps: 999, fps: 'custom', customFps: 100, lockOnDisconnect: true, access: 'any', later: 1 };
    const d = parse(hosts([server('srv_a', { proto: 'rdp', rdp: { ...DEFAULT_RDP, domain: 'CORP', stream } as never }), server('srv_b', { proto: 'rdp' })]));
    const [a, b] = d.hosts!.servers;
    // 以前存的高性能设置没有分辨率：与远程显示器相同（C14）
    expect(a!.rdp).toEqual({
      ...DEFAULT_RDP,
      domain: 'CORP',
      stream: { ...DEFAULT_STREAM, auto: true, bitrate: 'custom', bitrateMbps: 150, fps: 'custom', customFps: 100, lockOnDisconnect: true, resolution: 'display' },
    });
    expect(a!.rdp!.stream).not.toHaveProperty('access');
    expect(b!.rdp).toEqual(DEFAULT_RDP);
    // SSH 连接没有这一项
    expect(parse(hosts([server('srv_c')])).hosts!.servers[0]).not.toHaveProperty('rdp');
  });

  it('保险箱条目认 .stream', async () => {
    const { isSecretEntryId, splitSecretId } = await import('../parse');
    expect(isSecretEntryId('srv_a.stream')).toBe(true);
    expect(splitSecretId('srv_a.stream')).toEqual({ owner: 'srv_a', kind: 'stream' });
    expect(isSecretEntryId('srv_a.streams')).toBe(false);
  });
});
