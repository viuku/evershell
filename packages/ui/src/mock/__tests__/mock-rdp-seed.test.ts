import { beforeEach, describe, expect, it } from 'vitest';
import { secretKeys } from '../../core/connect';
import { hostsStore } from '../../core/hosts-store';
import { MOCK_RDP_PASSWORD, MOCK_RDP_SERVERS, seedMockRdpServers } from '../mock-rdp';

function secrets() {
  const map = new Map<string, string>();
  return {
    map,
    async set(id: string, secret: string) {
      map.set(id, secret);
    },
  };
}

describe('?mock 预置的三台远程桌面', () => {
  beforeEach(() => hostsStore.set({ version: 1, folders: [], servers: [] }));

  it('加进连接清单：协议是远程桌面、端口 3389、密码已保存；主机名照 mock-rdp 的约定（changed、drop）', async () => {
    const s = secrets();
    seedMockRdpServers(s, 1000);
    const servers = hostsStore.get().servers;
    expect(servers.map((x) => x.name)).toEqual(['win-test', 'win-changed', 'win-drop']);
    expect(servers.every((x) => x.proto === 'rdp' && x.port === 3389 && x.auth === 'password' && x.rdp)).toBe(true);
    expect(servers[1]!.host).toContain('changed');
    expect(servers[2]!.host).toContain('drop');
    expect(servers[0]!.host).not.toMatch(/changed|drop|fail|wrong/);
    await Promise.resolve();
    for (const x of MOCK_RDP_SERVERS) expect(s.map.get(secretKeys.password(x.id))).toBe(MOCK_RDP_PASSWORD);
  });

  it('已经有了就不再加；删到回收站的也不补', () => {
    seedMockRdpServers(secrets());
    hostsStore.set((d) => ({ ...d, servers: d.servers.map((x) => (x.name === 'win-drop' ? { ...x, deletedAt: 5 } : x)) }));
    const again = secrets();
    seedMockRdpServers(again);
    expect(hostsStore.get().servers).toHaveLength(3);
    expect(again.map.size).toBe(0);
  });

  it('别的连接原样保留', () => {
    seedMockRdpServers(secrets());
    const before = hostsStore.get().servers.length;
    hostsStore.set((d) => ({ ...d, servers: d.servers.filter((x) => x.name !== 'win-test') }));
    seedMockRdpServers(secrets());
    expect(hostsStore.get().servers).toHaveLength(before);
    expect(hostsStore.get().servers.at(-1)!.name).toBe('win-test');
  });
});
