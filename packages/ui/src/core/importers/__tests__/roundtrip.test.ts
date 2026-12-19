import { describe, expect, it } from 'vitest';
import { DEFAULT_ADVANCED, DEFAULT_RDP, type FolderRecord, type HostsData, type ServerRecord } from '../../hosts-store';
import type { KeysData } from '../../key-library';
import { parseEverShell } from '../evershell';
import { buildExport, EXPORT_FORMAT, EXPORT_VERSION, exportFileName } from '../export';
import { mergeImport } from '../merge';

// 导出 → JSON → 导入 → 合并，结构和字段要原样回来（id 会变）

const T = 1_700_000_000_000;
const folder = (id: string, name: string, parentId: string | null = null, deletedAt: number | null = null): FolderRecord => ({
  id,
  name,
  parentId,
  createdAt: T,
  updatedAt: T,
  deletedAt,
});
const server = (id: string, p: Partial<ServerRecord>): ServerRecord => ({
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
  createdAt: T,
  updatedAt: T,
  deletedAt: null,
  lastConnectedAt: T,
  ...p,
});

const data: HostsData = {
  version: 1,
  folders: [folder('dA', '生产'), folder('dB', '华东', 'dA'), folder('dC', '测试'), folder('dD', '已删', null, T)],
  servers: [
    server('s1', {
      parentId: 'dB',
      name: 'web-01',
      host: '192.0.2.10',
      user: 'deploy',
      note: '前端',
      advanced: { ...DEFAULT_ADVANCED, jumpServerId: 's3', encoding: 'GBK' },
      forwards: [{ id: 'f1', type: 'local', bindHost: '127.0.0.1', bindPort: 8080, targetHost: '127.0.0.1', targetPort: 80 }],
    }),
    server('s2', { parentId: 'dA', name: 'db-01', host: '198.51.100.20', port: 2222, user: 'dbadmin', auth: 'key', keyLabel: 'db_ed25519' }),
    server('s3', { name: 'bastion', host: 'bastion.example.com', user: 'ops', advanced: { ...DEFAULT_ADVANCED, proxy: 'http', proxyHost: 'proxy.example.com', proxyPort: 3128 } }),
    server('s4', {
      parentId: 'dC',
      name: 'rdp-box',
      host: '203.0.113.50',
      port: 3389,
      proto: 'rdp',
      user: 'Administrator',
      rdp: {
        domain: 'CORP',
        size: 'fixed',
        width: 2560,
        height: 1440,
        clipboard: false,
        audio: 'off',
        cmdAsCtrl: false,
        scale: 150,
        quality: 'quality',
        stream: { auto: true, bitrate: 'custom', bitrateMbps: 100, fps: 'custom', customFps: 100, lockOnDisconnect: true, resolution: 'display', width: 2560, height: 1440, scale: 150 },
      },
    }),
    server('s5', { name: 'gone', host: '203.0.113.99', deletedAt: T }),
  ],
};

const pathOf = (d: HostsData, s: ServerRecord) => {
  const parts: string[] = [];
  for (let id = s.parentId; id; ) {
    const f = d.folders.find((x) => x.id === id)!;
    parts.unshift(f.name);
    id = f.parentId;
  }
  return parts.join('/');
};

describe('export file', () => {
  it('has a version tag, no secrets and no deleted records', () => {
    const file = buildExport(data, null, new Date(T));
    expect(file.format).toBe(EXPORT_FORMAT);
    expect(file.version).toBe(EXPORT_VERSION);
    expect(file.folders.map((f) => f.name).sort()).toEqual(['华东', '测试', '生产']);
    expect(file.servers.map((s) => s.name).sort()).toEqual(['bastion', 'db-01', 'rdp-box', 'web-01']);
    const text = JSON.stringify(file);
    expect(text).not.toMatch(/"password"\s*:|privateKey|passphrase|createdAt|lastConnectedAt|deletedAt/);
    expect(exportFileName(new Date(2026, 9, 17))).toBe('evershell-connections-20261017.json');
  });

  it('writes the key library name into keyLabel instead of the keyId', () => {
    const keys: KeysData = {
      version: 1,
      migratedServerKeys: true,
      keys: [
        { id: 'key_dmit', name: 'dmit', algorithm: 'RSA', bits: 2048, fingerprint: 'SHA256:x', createdAt: T, updatedAt: T, deletedAt: null },
        { id: 'key_gone', name: 'old', algorithm: 'RSA', bits: 2048, fingerprint: 'SHA256:y', createdAt: T, updatedAt: T, deletedAt: T },
      ],
    };
    const withKeys: HostsData = {
      ...data,
      servers: [
        server('k1', { name: 'lib', auth: 'key', keyId: 'key_dmit', keyLabel: 'id_rsa' }),
        server('k2', { name: 'deleted-key', auth: 'key', keyId: 'key_gone', keyLabel: 'id_old' }),
        server('k3', { name: 'not-chosen', auth: 'key', keyId: null, keyLabel: 'db.ppk' }),
        server('k4', { name: 'password', auth: 'password', keyId: null, keyLabel: null }),
      ],
    };
    const file = buildExport(withKeys, null, new Date(T), keys);
    const label = (name: string) => file.servers.find((s) => s.name === name)!.keyLabel;
    expect(label('lib')).toBe('dmit');
    // 选的私钥已经删了、还没选私钥的：照原样
    expect(label('deleted-key')).toBe('id_old');
    expect(label('not-chosen')).toBe('db.ppk');
    expect(label('password')).toBeNull();
    expect(JSON.stringify(file)).not.toContain('keyId');
    // 不给私钥库时照原样
    expect(buildExport(withKeys, null, new Date(T)).servers.find((s) => s.name === 'lib')!.keyLabel).toBe('id_rsa');

    // 导回来：没有 keyId，keyLabel 是私钥名，编辑连接、连接时据此提示
    const parsed = parseEverShell([{ path: 'export.json', bytes: new TextEncoder().encode(JSON.stringify(file)) }]);
    const out = mergeImport({ version: 1, folders: [], servers: [] }, parsed, {
      selected: new Set(parsed.servers.map((s) => s.id)),
      policy: 'skip',
      target: { kind: 'root' },
      now: T,
    });
    expect(out.data.servers.find((s) => s.name === 'lib')).toMatchObject({ auth: 'key', keyId: null, keyLabel: 'dmit' });
  });

  it('exports a selected folder subtree and selected servers at the top level', () => {
    const file = buildExport(data, ['dA', 's3', 's1'], new Date(T));
    expect(file.folders.map((f) => [f.name, f.parentId])).toEqual([
      ['生产', null],
      ['华东', 'dA'],
    ]);
    // s1 在选中的文件夹里，不重复导出；s3 作为单独选中的连接放在根
    expect(file.servers.map((s) => [s.name, s.parentId]).sort()).toEqual([
      ['bastion', null],
      ['db-01', 'dA'],
      ['web-01', 'dB'],
    ]);
  });
});

describe('round trip', () => {
  it('comes back identical through parseEverShell + mergeImport', () => {
    const text = JSON.stringify(buildExport(data, null, new Date(T)));
    const parsed = parseEverShell([{ path: 'export.json', bytes: new TextEncoder().encode(text) }]);
    expect(parsed.issues).toEqual([]);
    expect(parsed.warnings).toEqual([]);
    const selected = new Set([...parsed.folders.map((f) => f.id), ...parsed.servers.map((s) => s.id)]);
    const out = mergeImport({ version: 1, folders: [], servers: [] }, parsed, { selected, policy: 'skip', target: { kind: 'root' }, now: T });
    expect(out).toMatchObject({ added: 4, folders: 3, skipped: 0, overwritten: 0 });
    expect(out.passwords).toEqual([]);

    const originals = data.servers.filter((s) => !s.deletedAt);
    for (const o of originals) {
      const copy = out.data.servers.find((s) => s.name === o.name)!;
      expect(copy).toBeDefined();
      expect(pathOf(out.data, copy)).toBe(pathOf(data, o));
      const { id: _i, parentId: _p, createdAt: _c, updatedAt: _u, lastConnectedAt: _l, advanced, ...rest } = o;
      expect(copy).toMatchObject(rest);
      expect(copy.advanced).toEqual({ ...advanced, jumpServerId: advanced.jumpServerId ? out.data.servers.find((s) => s.name === 'bastion')!.id : null });
    }
    expect(out.data.servers.find((s) => s.name === 'web-01')!.forwards).toEqual(originals[0]!.forwards);
  });

  it('exporting the merged copy again yields the same document modulo ids', () => {
    const first = buildExport(data, null, new Date(T));
    const parsed = parseEverShell([{ path: 'export.json', bytes: new TextEncoder().encode(JSON.stringify(first)) }]);
    const selected = new Set([...parsed.folders.map((f) => f.id), ...parsed.servers.map((s) => s.id)]);
    const merged = mergeImport({ version: 1, folders: [], servers: [] }, parsed, { selected, policy: 'skip', target: { kind: 'root' }, now: T });
    const second = buildExport(merged.data, null, new Date(T));
    const strip = (f: ReturnType<typeof buildExport>) => ({
      folders: f.folders.map((x) => x.name).sort(),
      servers: f.servers
        .map(({ id: _i, parentId: _p, advanced, ...rest }) => ({ ...rest, advanced: { ...advanced, jumpServerId: advanced.jumpServerId ? 'ref' : null } }))
        .sort((a, b) => a.name.localeCompare(b.name)),
    });
    expect(strip(second)).toEqual(strip(first));
  });
});

describe('remote desktop connections', () => {
  const importInto = (base: HostsData, file: unknown, policy: 'skip' | 'overwrite' = 'skip') => {
    const parsed = parseEverShell([{ path: 'export.json', bytes: new TextEncoder().encode(JSON.stringify(file)) }]);
    const selected = new Set([...parsed.folders.map((f) => f.id), ...parsed.servers.map((s) => s.id)]);
    return mergeImport(base, parsed, { selected, policy, target: { kind: 'root' }, now: T });
  };

  it('exports the rdp settings only where there are some, and they come back identical', () => {
    const file = buildExport(data, null, new Date(T));
    const box = data.servers.find((s) => s.id === 's4')!;
    expect(file.servers.find((s) => s.name === 'rdp-box')!.rdp).toEqual(box.rdp);
    expect(file.servers.find((s) => s.name === 'web-01')).not.toHaveProperty('rdp');

    const out = importInto({ version: 1, folders: [], servers: [] }, file);
    const copy = out.data.servers.find((s) => s.name === 'rdp-box')!;
    expect(copy).toMatchObject({ proto: 'rdp', auth: 'password', port: 3389, user: 'Administrator', rdp: box.rdp });
    expect(out.data.servers.find((s) => s.name === 'web-01')).not.toHaveProperty('rdp');
  });

  it('an rdp record saved by an older version gets the defaults on export and import', () => {
    const old = server('o1', { name: 'old-rdp', host: '203.0.113.60', port: 3389, proto: 'rdp' });
    const file = buildExport({ version: 1, folders: [], servers: [old] }, null, new Date(T));
    expect(file.servers[0]!.rdp).toEqual(DEFAULT_RDP);
    const out = importInto({ version: 1, folders: [], servers: [] }, { ...file, servers: [{ ...file.servers[0], rdp: undefined }] });
    expect(out.data.servers[0]).toMatchObject({ proto: 'rdp', rdp: DEFAULT_RDP });
  });

  it('an export written before 2026-12-19 still imports; the retired stream setting (access) is dropped', () => {
    const file = buildExport(data, ['s4'], new Date(T));
    const box = data.servers.find((s) => s.id === 's4')!;
    const oldFile = JSON.parse(JSON.stringify(file)) as typeof file;
    // 旧版导出的文件：高性能设置里带着旧做法的「允许访问」
    (oldFile.servers[0]!.rdp!.stream as unknown as Record<string, unknown>).access = 'any';
    const out = importInto({ version: 1, folders: [], servers: [] }, JSON.parse(JSON.stringify(oldFile)));
    const copy = out.data.servers[0]!;
    expect(copy.rdp).toEqual(box.rdp);
    expect(copy.rdp!.stream).not.toHaveProperty('access');
  });

  it('overwriting an existing connection takes the imported rdp settings', () => {
    const existing = server('e1', { name: 'rdp-box', host: '203.0.113.50', port: 3389, proto: 'rdp', user: 'Administrator', rdp: { ...DEFAULT_RDP } });
    const out = importInto({ version: 1, folders: [], servers: [existing] }, buildExport(data, ['s4'], new Date(T)), 'overwrite');
    expect(out.overwritten).toBe(1);
    expect(out.data.servers).toHaveLength(1);
    expect(out.data.servers[0]!.rdp).toEqual(data.servers.find((s) => s.id === 's4')!.rdp);
  });
});
