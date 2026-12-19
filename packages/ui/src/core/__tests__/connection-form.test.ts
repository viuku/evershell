import { beforeEach, describe, expect, it } from 'vitest';
import type { SecretStore } from '../../types';
import {
  newConnectionKinds,
  rdpFormFor,
  rdpServerInput,
  rdpSizeOptions,
  saveRdpConnection,
  sshServerInput,
  targetProto,
  validateRdpForm,
  type RdpForm,
} from '../connection-form';
import { DEFAULT_ADVANCED, DEFAULT_RDP,
  DEFAULT_STREAM, hostsStore, updateServer, type ServerRecord } from '../hosts-store';

const T = 1_800_000_000_000;

function record(over: Partial<ServerRecord> & { id: string }): ServerRecord {
  return {
    parentId: null,
    name: over.id,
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
    lastConnectedAt: null,
    ...over,
  };
}

function memorySecrets(): SecretStore & { map: Map<string, string> } {
  const map = new Map<string, string>();
  return {
    available: true,
    map,
    get: async (id) => map.get(id) ?? null,
    set: async (id, secret) => void map.set(id, secret),
    remove: async (id) => void map.delete(id),
  };
}

const byId = (id: string) => hostsStore.get().servers.find((s) => s.id === id)!;

beforeEach(() => hostsStore.set({ version: 1, folders: [], servers: [] }));

describe('「新建连接 ▾」下拉', () => {
  it('平台有远程桌面时两项：SSH 连接、远程桌面连接', () => {
    expect(newConnectionKinds(true)).toEqual([
      { proto: 'ssh', label: 'SSH 连接' },
      { proto: 'rdp', label: '远程桌面连接' },
    ]);
  });

  it('没有远程桌面（网页端）时只有 SSH，界面上不出下拉', () => {
    expect(newConnectionKinds(false)).toEqual([{ proto: 'ssh', label: 'SSH 连接' }]);
  });

  it('弹窗的种类：新建看下拉选的（不给为 SSH），编辑看记录本身', () => {
    expect(targetProto({ mode: 'new', parentId: null })).toBe('ssh');
    expect(targetProto({ mode: 'new', parentId: null, proto: 'rdp' })).toBe('rdp');
    expect(targetProto({ mode: 'edit', server: record({ id: 'a', proto: 'rdp' }) })).toBe('rdp');
    expect(targetProto({ mode: 'edit', server: record({ id: 'b' }) })).toBe('ssh');
  });
});

describe('远程桌面弹窗的表单', () => {
  it('新建：端口 3389，设置都是默认值，放在右键单击的文件夹里', () => {
    const f = rdpFormFor({ mode: 'new', parentId: 'F', proto: 'rdp' });
    expect(f.port).toBe('3389');
    expect(f.parentId).toBe('F');
    expect(f.rdp).toEqual(DEFAULT_RDP);
    expect(f.remember).toBe(true);
  });

  it('分辨率：新建默认固定 1920 × 1080（高性能模式同样）；编辑已有的「按窗口大小」「跟随窗口大小」原样保存', async () => {
    const f = rdpFormFor({ mode: 'new', parentId: null, proto: 'rdp' });
    expect(f.rdp).toMatchObject({ size: 'fixed', width: 1920, height: 1080 });
    expect(f.rdp.stream).toMatchObject({ resolution: 'fixed', width: 1920, height: 1080 });
    for (const size of ['window', 'follow'] as const) {
      const old = record({ id: 'w', proto: 'rdp', rdp: { ...DEFAULT_RDP, size, width: 1440, height: 900 } });
      hostsStore.set({ version: 1, folders: [], servers: [old] });
      const form = rdpFormFor({ mode: 'edit', server: old });
      expect(form.rdp).toMatchObject({ size, width: 1440, height: 900 });
      await saveRdpConnection({ ...form, rdp: { ...form.rdp, stream: { ...form.rdp.stream, resolution: 'display' } } }, old, memorySecrets());
      expect(byId('w').rdp).toMatchObject({ size, width: 1440, height: 900, stream: { resolution: 'display', width: 1920, height: 1080 } });
    }
  });

  it('校验：主机、端口、用户名', () => {
    const ok: RdpForm = { ...rdpFormFor({ mode: 'new', parentId: null, proto: 'rdp' }), host: '10.1.0.50', user: 'Administrator' };
    expect(validateRdpForm(ok)).toBeNull();
    const general = (message: string) => ({ page: 'general', message });
    expect(validateRdpForm({ ...ok, host: ' ' })).toEqual(general('请填写主机'));
    expect(validateRdpForm({ ...ok, port: '70000' })).toEqual(general('端口必须为 1–65535 之间的整数'));
    expect(validateRdpForm({ ...ok, port: '33.5' })).toEqual(general('端口必须为 1–65535 之间的整数'));
    expect(validateRdpForm({ ...ok, user: '' })).toEqual(general('请填写用户名'));
  });

  it('校验：高性能页自定义的码率、帧率只在选了自定义时查，错了留在那一页', () => {
    const ok: RdpForm = { ...rdpFormFor({ mode: 'new', parentId: null, proto: 'rdp' }), host: '10.1.0.50', user: 'Administrator' };
    const withStream = (p: Partial<RdpForm['rdp']['stream']>): RdpForm => ({ ...ok, rdp: { ...ok.rdp, stream: { ...ok.rdp.stream, ...p } } });
    // 没选自定义时，填坏的数字不管（保存时按默认值）
    expect(validateRdpForm(withStream({ bitrateMbps: Number.NaN, customFps: 3 }))).toBeNull();
    expect(validateRdpForm(withStream({ bitrate: 'custom', bitrateMbps: 150 }))).toBeNull();
    expect(validateRdpForm(withStream({ bitrate: 'custom', bitrateMbps: 151 }))).toEqual({ page: 'stream', message: '自定义码率应为 5～150 之间的整数' });
    expect(validateRdpForm(withStream({ bitrate: 'custom', bitrateMbps: 4.5 }))?.page).toBe('stream');
    expect(validateRdpForm(withStream({ fps: 'custom', customFps: 120 }))).toBeNull();
    expect(validateRdpForm(withStream({ fps: 'custom', customFps: 121 }))?.page).toBe('stream');
    expect(validateRdpForm(withStream({ fps: 'custom', customFps: Number.NaN }))).toEqual({ page: 'stream', message: '自定义帧率应为 10～120 之间的整数' });
  });

  it('固定分辨率的下拉：记录里的尺寸不在常见尺寸中时也列上', () => {
    expect(rdpSizeOptions({ width: 1920, height: 1080 }).filter((s) => s.width === 1920 && s.height === 1080)).toHaveLength(1);
    const odd = rdpSizeOptions({ width: 1234, height: 800 });
    expect(odd.some((s) => s.width === 1234 && s.height === 800)).toBe(true);
  });
});

describe('保存远程桌面连接', () => {
  it('新建：proto 为 rdp、认证为密码、rdp 设置照表单，密码记进保险箱', async () => {
    const secrets = memorySecrets();
    const form: RdpForm = {
      ...rdpFormFor({ mode: 'new', parentId: null, proto: 'rdp' }),
      name: '',
      host: ' 10.1.0.50 ',
      user: 'Administrator',
      password: 'pw',
      rdp: { ...DEFAULT_RDP, domain: ' CORP ', size: 'fixed', width: 1600, height: 900, clipboard: false, audio: 'off', cmdAsCtrl: false, scale: 125, quality: 'quality' },
    };
    const id = await saveRdpConnection(form, null, secrets);
    const s = byId(id);
    expect(s.proto).toBe('rdp');
    expect(s.auth).toBe('password');
    expect(s.name).toBe('10.1.0.50');
    expect(s.host).toBe('10.1.0.50');
    expect(s.port).toBe(3389);
    expect(s.keyId).toBeNull();
    expect(s.rdp).toEqual({
      domain: 'CORP',
      size: 'fixed',
      width: 1600,
      height: 900,
      clipboard: false,
      audio: 'off',
      cmdAsCtrl: false,
      scale: 125,
      quality: 'quality',
      stream: DEFAULT_STREAM,
    });
    expect(secrets.map.get(`${id}.password`)).toBe('pw');
  });

  it('编辑：仍是 rdp，改过的设置写进去，以后版本加的字段和 SSH 才用的字段原样留着；不勾记住密码时删掉保存的密码', async () => {
    const old = record({
      id: 'w',
      proto: 'rdp',
      port: 3390,
      user: 'admin',
      advanced: { ...DEFAULT_ADVANCED, keepAliveSecs: 60 },
      rdp: { ...DEFAULT_RDP, future: 1 } as ServerRecord['rdp'],
    });
    hostsStore.set({ version: 1, folders: [], servers: [old] });
    const secrets = memorySecrets();
    secrets.map.set('w.password', 'old');
    const form = rdpFormFor({ mode: 'edit', server: old });
    expect(form.port).toBe('3390');
    await saveRdpConnection({ ...form, remember: false, rdp: { ...form.rdp, audio: 'off' } }, old, secrets);
    const s = byId('w');
    expect(s.proto).toBe('rdp');
    expect(s.port).toBe(3390);
    expect(s.rdp?.audio).toBe('off');
    expect((s.rdp as unknown as Record<string, unknown>).future).toBe(1);
    expect(s.advanced.keepAliveSecs).toBe(60);
    expect(secrets.map.has('w.password')).toBe(false);
  });

  it('编辑时密码留空：沿用保险箱里保存的', async () => {
    const old = record({ id: 'w', proto: 'rdp', rdp: { ...DEFAULT_RDP } });
    hostsStore.set({ version: 1, folders: [], servers: [old] });
    const secrets = memorySecrets();
    secrets.map.set('w.password', 'keep');
    await saveRdpConnection(rdpFormFor({ mode: 'edit', server: old }), old, secrets);
    expect(secrets.map.get('w.password')).toBe('keep');
  });

  it('rdp 设置不合法的值照常检查（宽高限在 200～8192）', () => {
    const form = rdpFormFor({ mode: 'new', parentId: null, proto: 'rdp' });
    const input = rdpServerInput({ ...form, host: 'h', user: 'u', rdp: { ...form.rdp, width: 99999, height: 10 } }, null);
    expect(input.rdp?.width).toBe(8192);
    expect(input.rdp?.height).toBe(200);
  });
});

describe('编辑 SSH 连接不受影响', () => {
  const fields = {
    name: 'web',
    parentId: '',
    host: ' 192.0.2.9 ',
    port: 2222,
    user: ' root ',
    note: '',
    auth: 'password' as const,
    keyId: 'k1',
    keyLabel: 'id_ed25519',
    advanced: { ...DEFAULT_ADVANCED },
    forwards: [],
  };

  it('保存的字段和以前一样：proto 为 ssh，用密码时不带私钥，没有 rdp', () => {
    const input = sshServerInput(fields);
    expect(input).toEqual({
      name: 'web',
      parentId: null,
      host: '192.0.2.9',
      port: 2222,
      user: 'root',
      note: '',
      proto: 'ssh',
      auth: 'password',
      keyId: null,
      keyLabel: null,
      advanced: { ...DEFAULT_ADVANCED },
      forwards: [],
    });
    expect('rdp' in input).toBe(false);
    expect(sshServerInput({ ...fields, auth: 'key' })).toMatchObject({ auth: 'key', keyId: 'k1', keyLabel: 'id_ed25519' });
  });

  it('更新后 proto 还是 ssh，记录上原有的 rdp 字段原样留着', () => {
    const extra = { ...DEFAULT_RDP, domain: 'X' };
    hostsStore.set({ version: 1, folders: [], servers: [record({ id: 's', rdp: extra })] });
    updateServer('s', sshServerInput(fields));
    const s = byId('s');
    expect(s.proto).toBe('ssh');
    expect(s.port).toBe(2222);
    expect(s.rdp).toEqual(extra);
  });
});
