import { beforeEach, describe, expect, it } from 'vitest';
import { secretKeys } from '../../core/connect';
import { DEFAULT_ADVANCED, DEFAULT_RDP, hostsStore, type ServerRecord } from '../../core/hosts-store';
import { StreamError } from '../../types';
import {
  createMockStream,
  mockEnrolledCredential,
  mockLegacyCredential,
  MOCK_STREAM_HEIGHT,
  MOCK_STREAM_SERVERS,
  MOCK_STREAM_WIDTH,
  seedMockStreamServers,
} from '../mock-stream';

beforeEach(() => hostsStore.set({ version: 1, folders: [], servers: [] }));

function secrets() {
  const map = new Map<string, string>();
  return { map, set: async (id: string, v: string) => void map.set(id, v) };
}

const noop = { onResized() {}, onExit() {} };

describe('假的高性能模式', () => {
  it('预置的演示连接：都是远程桌面，已验证的放好凭据，旧版的放读不出来的凭据，默认启用的勾上；再跑一次不重复加', () => {
    const s = secrets();
    seedMockStreamServers(s, 1000);
    const servers = hostsStore.get().servers;
    expect(servers).toHaveLength(MOCK_STREAM_SERVERS.length);
    expect(servers.every((x) => x.proto === 'rdp')).toBe(true);
    const p = createMockStream();
    for (const x of MOCK_STREAM_SERVERS) {
      expect(s.map.has(secretKeys.stream(x.id))).toBe(!!x.enrolled || !!x.legacy);
      if (x.legacy) expect(p.describeCredential(s.map.get(secretKeys.stream(x.id))!)).toBeNull();
      expect(servers.find((r) => r.id === x.id)!.rdp!.stream.auto).toBe(!!x.auto);
    }
    seedMockStreamServers(s, 2000);
    expect(hostsStore.get().servers).toHaveLength(MOCK_STREAM_SERVERS.length);
    // 演示用的主机名不能撞上假远程桌面的触发词（fail、drop、changed），否则切回标准模式连不上
    for (const x of MOCK_STREAM_SERVERS) expect(x.host).not.toMatch(/fail|drop|changed/);
  });

  it('以前版本留下的演示连接（编号以 mock-hp 开头、不在清单里或主机名变了的）换成新的，别的连接不动', () => {
    const old = (id: string, host: string): ServerRecord => ({
      id,
      parentId: null,
      name: id,
      host,
      port: 3389,
      user: 'u',
      note: '',
      proto: 'rdp',
      auth: 'password',
      keyId: null,
      keyLabel: null,
      advanced: { ...DEFAULT_ADVANCED },
      forwards: [],
      rdp: { ...DEFAULT_RDP },
      createdAt: 0,
      updatedAt: 0,
      deletedAt: null,
      lastConnectedAt: null,
    });
    hostsStore.set({ version: 1, folders: [], servers: [old('mock-hp-ready', 'hp-ready-stall.lan'), old('mock-hp-deny', 'hp-deny.lan'), old('srv_mine', 'pc.lan')] });
    seedMockStreamServers(secrets(), 1000);
    const servers = hostsStore.get().servers;
    expect(servers.find((r) => r.id === 'mock-hp-ready')).toBeUndefined();
    expect(servers.find((r) => r.id === 'mock-hp-deny')!.host).toBe('hp-absent-deny.lan');
    expect(servers.find((r) => r.id === 'srv_mine')).toBeDefined();
    expect(servers).toHaveLength(MOCK_STREAM_SERVERS.length + 1);
  });

  it('按主机名触发：授权失效、身份变了、连不上、版本不一致、同一时间一路', async () => {
    const p = createMockStream({ stepMs: 0, connectMs: 0 });
    const ok = { credential: mockEnrolledCredential('u'), width: null, height: null, fps: 120, bitrateKbps: null, audio: true, lockOnDisconnect: false };
    const reason = (host: string, credential = ok.credential) =>
      p.connect({ ...ok, host, credential }, noop).then(
        () => 'ok',
        (e: unknown) => (e instanceof StreamError ? e.reason : 'other'),
      );
    expect(await reason('hp-ready.lan', mockLegacyCredential())).toBe('revoked');
    expect(await reason('hp-revoked.lan')).toBe('revoked');
    expect(await reason('hp-rekey.lan')).toBe('hostChanged');
    expect(await reason('hp-down.lan')).toBe('unreachable');
    expect(await reason('hp-oldhost.lan')).toBe('mismatch');
    const session = await p.connect({ ...ok, host: 'hp-ready.lan' }, noop);
    expect(p.live).toBe(1);
    expect(typeof session.remoteDisplay).toBe('function');
    // 同一时间只能一路
    expect(await reason('hp-other.lan')).toBe('busy');
    session.close();
    expect(p.live).toBe(0);
    expect(p.describeCredential('garbage')).toBeNull();
    const noscale = await p.connect({ ...ok, host: 'hp-noscale.lan' }, noop);
    expect(noscale.remoteDisplay).toBeUndefined();
    noscale.close();
  });

  it('按要的分辨率画假画面：固定时给要的大小，没要时是假远程显示器的大小；码率默认 30 Mbps 上限', async () => {
    const p = createMockStream({ stepMs: 0, connectMs: 0 });
    const base = { host: 'hp-ready.lan', credential: mockEnrolledCredential('u'), fps: 60, bitrateKbps: null, audio: true, lockOnDisconnect: false };
    const fixed = await p.connect({ ...base, width: 1920, height: 1080 }, noop);
    expect([fixed.width, fixed.height, fixed.bitrateKbps]).toEqual([1920, 1080, 30000]);
    fixed.close();
    const same = await p.connect({ ...base, width: null, height: null }, noop);
    expect([same.width, same.height]).toEqual([MOCK_STREAM_WIDTH, MOCK_STREAM_HEIGHT]);
    same.close();
  });

  it('交接会话：成功时断开那条远程桌面；refuse、没装组件的不成，也不断开；取消时兑现 false', async () => {
    const taken: string[] = [];
    const p = createMockStream({ stepMs: 0, connectMs: 0, takenOver: (ref) => void taken.push(ref) });
    const go = (host: string, signal?: AbortSignal) => p.handOver!(host, { kind: 'rdp', ref: host }, mockEnrolledCredential('u'), signal);
    expect(await go('hp-enrolled.lan')).toBe(true);
    expect(await go('hp-refuse.lan')).toBe(false);
    expect(await go('win-new.lan')).toBe(false);
    expect(await go('hp-enrolled.lan', AbortSignal.abort())).toBe(false);
    expect(taken).toEqual(['hp-enrolled.lan']);
  });

  it('连上以后稍晚才报能不能粘贴本机复制的文件；nofiles 是旧版组件', async () => {
    const p = createMockStream({ stepMs: 0, connectMs: 0 });
    const base = { credential: mockEnrolledCredential('u'), width: null, height: null, fps: 60, bitrateKbps: null, audio: true, lockOnDisconnect: false, clipboard: true };
    for (const [host, supported] of [['hp-ready.lan', true], ['hp-ready-nofiles.lan', false]] as const) {
      const reported: boolean[] = [];
      const s = await p.connect({ ...base, host }, { ...noop, onClipboardFiles: (v) => void reported.push(v) });
      expect(reported).toEqual([]);
      await new Promise((r) => setTimeout(r, 5));
      expect(reported).toEqual([supported]);
      s.close();
    }
  });
});
