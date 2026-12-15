import { beforeEach, describe, expect, it } from 'vitest';
import { secretKeys } from '../../core/connect';
import { hostsStore } from '../../core/hosts-store';
import { LegacyAlgorithmsError } from '../../types';
import { MOCK_LEGACY_PASSWORD, MOCK_LEGACY_SERVER, MOCK_LEGACY_USED, mockNegotiate, seedMockLegacyServer } from '../mock-legacy';

function secrets() {
  const map = new Map<string, string>();
  return {
    map,
    async set(id: string, secret: string) {
      map.set(id, secret);
    },
  };
}

describe('?mock 里只支持旧加密算法的「老交换机」', () => {
  beforeEach(() => hostsStore.set({ version: 1, folders: [], servers: [] }));

  it('加进连接清单：SSH、192.168.1.1、开关默认关、密码已保存；已经有了不再加', async () => {
    const s = secrets();
    seedMockLegacyServer(s, 1000);
    const [sw] = hostsStore.get().servers;
    expect(sw).toMatchObject({ id: MOCK_LEGACY_SERVER.id, name: '老交换机', host: '192.168.1.1', port: 22, proto: 'ssh', auth: 'password' });
    expect(sw!.advanced.legacyAlgorithms).toBe(false);
    await Promise.resolve();
    expect(s.map.get(secretKeys.password(MOCK_LEGACY_SERVER.id))).toBe(MOCK_LEGACY_PASSWORD);

    const again = secrets();
    seedMockLegacyServer(again);
    expect(hostsStore.get().servers).toHaveLength(1);
    expect(again.map.size).toBe(0);
  });

  it('没允许时照内核报错（密钥交换这一类），允许后返回用到的旧算法；别的服务器不受影响', () => {
    let err: unknown;
    try {
      mockNegotiate({ host: '192.168.1.1' });
    } catch (e) {
      err = e;
    }
    expect(err).toBeInstanceOf(LegacyAlgorithmsError);
    expect(err).toMatchObject({
      message: '无法与服务器协商密钥交换算法：服务器仅支持旧加密算法（diffie-hellman-group14-sha1）',
      algorithmKind: 'kex',
      offered: ['diffie-hellman-group14-sha1'],
    });
    expect(() => mockNegotiate({ host: 'legacy-router.lan', legacyAlgorithms: false })).toThrow(LegacyAlgorithmsError);
    expect(mockNegotiate({ host: '192.168.1.1', legacyAlgorithms: true })).toEqual(MOCK_LEGACY_USED);
    expect(mockNegotiate({ host: 'web.example' })).toEqual([]);
    expect(mockNegotiate({ host: 'web.example', legacyAlgorithms: true })).toEqual([]);
  });
});
