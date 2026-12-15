// 假后端里只支持旧加密算法的服务器（docs/specs/legacy-algorithms.md），给网页版 ?mock 看弹框、「高级」页和状态栏标签。
// 主机含 legacy、或地址是 192.168.1.1 的都算：没允许旧算法时照内核报 LegacyAlgorithmsError（密钥交换这一类），
// 允许后能连上，连接结果里带着用到的旧算法。连接清单里预置一台「老交换机」，密码已保存。

import { secretKeys } from '../core/connect';
import { DEFAULT_ADVANCED, hostsStore, type ServerRecord } from '../core/hosts-store';
import { LegacyAlgorithmsError, type ConnectOptions, type LegacyAlgorithm } from '../types';

export const MOCK_LEGACY_SERVER = { id: 'mock-ssh-legacy-switch', name: '老交换机', host: '192.168.1.1', user: 'admin' } as const;
export const MOCK_LEGACY_PASSWORD = 'mock';

/** 服务器给的密钥交换算法里只有这一个旧的 */
const OFFERED_KEX = ['diffie-hellman-group14-sha1'];

/** 允许后连上时用到的旧算法 */
export const MOCK_LEGACY_USED: readonly LegacyAlgorithm[] = [
  { kind: 'kex', name: 'diffie-hellman-group14-sha1' },
  { kind: 'cipher', name: 'aes128-cbc' },
  { kind: 'mac', name: 'hmac-sha1' },
];

export function isLegacyOnlyHost(host: string): boolean {
  return /legacy/i.test(host) || host.trim() === MOCK_LEGACY_SERVER.host;
}

/**
 * 照内核协商：只支持旧算法的服务器，没允许时抛 LegacyAlgorithmsError（文字同 crates/ssh-core 的 Error::LegacyAlgorithms），
 * 允许了返回用到的旧算法；别的服务器返回空数组
 */
export function mockNegotiate(opts: Pick<ConnectOptions, 'host' | 'legacyAlgorithms'>): LegacyAlgorithm[] {
  if (!isLegacyOnlyHost(opts.host)) return [];
  if (!opts.legacyAlgorithms) {
    throw new LegacyAlgorithmsError(`无法与服务器协商密钥交换算法：服务器仅支持旧加密算法（${OFFERED_KEX.join('、')}）`, 'kex', [...OFFERED_KEX]);
  }
  return MOCK_LEGACY_USED.map((a) => ({ ...a }));
}

/** 把「老交换机」加进连接清单、密码存进假保险箱；已经有了、连接清单只读时不加（照 mock-rdp.ts 的 seedMockRdpServers） */
export function seedMockLegacyServer(secrets: { set(id: string, secret: string): Promise<void> }, now: number = Date.now()): void {
  if (hostsStore.readOnly) return;
  if (hostsStore.get().servers.some((s) => s.id === MOCK_LEGACY_SERVER.id)) return;
  const s = MOCK_LEGACY_SERVER;
  const record: ServerRecord = {
    id: s.id,
    parentId: null,
    name: s.name,
    host: s.host,
    port: 22,
    user: s.user,
    note: '',
    proto: 'ssh',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: { ...DEFAULT_ADVANCED },
    forwards: [],
    createdAt: now,
    updatedAt: now,
    deletedAt: null,
    lastConnectedAt: null,
  };
  hostsStore.set((d) => ({ ...d, servers: [...d.servers, record] }));
  void secrets.set(secretKeys.password(s.id), MOCK_LEGACY_PASSWORD).catch(() => {});
}
