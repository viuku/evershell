import { clipText } from './ai-store';
import { Store } from './store';
import { VersionedStore } from './versioned-store';

// 每台保存过的服务器上次连得怎么样（docs/specs/ai-channel.md）：AI 的 list_servers 里显示，
// run_command 连接失败时据此提醒 AI 别反复重试。由 core/session-manager.ts 在一轮连接有了最终结果时记一次。
// 只存本机，不参与云同步（core/sync/ 按集合白名单收数据，这个键不在里面）。
// 不存主机地址、用户名；failText 是内核清理过的报错，不含密码。
// 和连接记录上的 lastConnectedAt 不是一回事：那个是点了连接就记，不管连没连上。

export interface ConnectStatus {
  /** 最近一次连接成功的时间（毫秒）；没成功过为 null */
  okAt: number | null;
  /** 最近一次连接失败的时间；没失败过，或失败之后又成功过，为 null */
  failAt: number | null;
  /** 连续失败的次数，成功一次归零 */
  fails: number;
  /** 最近一次失败的原因（给用户看的那句报错），截到 CONNECT_FAIL_TEXT_MAX 个字符；failAt 为 null 时为空串 */
  failText: string;
}

export interface ConnectStatusData {
  version: 1;
  /** 键是服务器 id */
  servers: Record<string, ConnectStatus>;
}

export const CONNECT_STATUS_VERSION = 1;
export const CONNECT_STATUS_MAX_SERVERS = 500;
export const CONNECT_FAIL_TEXT_MAX = 200;

export const EMPTY_CONNECT_STATUS: ConnectStatusData = { version: 1, servers: {} };

const isTime = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
const touchedAt = (s: ConnectStatus) => Math.max(s.okAt ?? 0, s.failAt ?? 0);

function validStatus(v: unknown): ConnectStatus | null {
  if (!v || typeof v !== 'object') return null;
  const s = v as Record<string, unknown>;
  const okAt = s.okAt === null ? null : isTime(s.okAt) ? s.okAt : undefined;
  const failAt = s.failAt === null ? null : isTime(s.failAt) ? s.failAt : undefined;
  if (okAt === undefined || failAt === undefined) return null;
  if (typeof s.fails !== 'number' || !Number.isInteger(s.fails) || s.fails < 0) return null;
  if (typeof s.failText !== 'string') return null;
  if (okAt === null && failAt === null) return null;
  return failAt === null ? { okAt, failAt: null, fails: 0, failText: '' } : { okAt, failAt, fails: Math.max(1, s.fails), failText: clipText(s.failText, CONNECT_FAIL_TEXT_MAX) };
}

/** 条目最多留 CONNECT_STATUS_MAX_SERVERS 台，超过时丢掉最久没更新的 */
function capped(servers: Record<string, ConnectStatus>): Record<string, ConnectStatus> {
  const ids = Object.keys(servers);
  if (ids.length <= CONNECT_STATUS_MAX_SERVERS) return servers;
  const keep = ids.sort((a, b) => touchedAt(servers[b]!) - touchedAt(servers[a]!)).slice(0, CONNECT_STATUS_MAX_SERVERS);
  return Object.fromEntries(keep.map((id) => [id, servers[id]!]));
}

export function normalizeConnectStatus(raw: unknown, fallback: ConnectStatusData): ConnectStatusData {
  if (!raw || typeof raw !== 'object') return fallback;
  const r = raw as { servers?: unknown };
  if (!r.servers || typeof r.servers !== 'object' || Array.isArray(r.servers)) return fallback;
  const servers: Record<string, ConnectStatus> = {};
  for (const [id, v] of Object.entries(r.servers as Record<string, unknown>)) {
    const s = validStatus(v);
    if (s) servers[id] = s;
  }
  return { version: 1, servers: capped(servers) };
}

export const connectStatusStore = new VersionedStore<ConnectStatusData>(
  'evershell.connect-status.v1',
  EMPTY_CONNECT_STATUS,
  normalizeConnectStatus,
  CONNECT_STATUS_VERSION,
);

export function connectStatusOf(data: ConnectStatusData, serverId: string): ConnectStatus | null {
  return Object.prototype.hasOwnProperty.call(data.servers, serverId) ? (data.servers[serverId] ?? null) : null;
}

/** 纯函数：记一次成功 */
export function withConnectOk(data: ConnectStatusData, serverId: string, now: number): ConnectStatusData {
  const status: ConnectStatus = { okAt: now, failAt: null, fails: 0, failText: '' };
  return { ...data, servers: capped({ ...data.servers, [serverId]: status }) };
}

/** 纯函数：记一次失败，okAt 保留 */
export function withConnectFail(data: ConnectStatusData, serverId: string, text: string, now: number): ConnectStatusData {
  const prev = connectStatusOf(data, serverId);
  const status: ConnectStatus = {
    okAt: prev?.okAt ?? null,
    failAt: now,
    fails: (prev?.fails ?? 0) + 1,
    failText: clipText(text, CONNECT_FAIL_TEXT_MAX),
  };
  return { ...data, servers: capped({ ...data.servers, [serverId]: status }) };
}

export function recordConnectOk(serverId: string, now = Date.now(), store: Store<ConnectStatusData> = connectStatusStore): void {
  store.set((d) => withConnectOk(d, serverId, now));
}

export function recordConnectFail(serverId: string, text: string, now = Date.now(), store: Store<ConnectStatusData> = connectStatusStore): void {
  store.set((d) => withConnectFail(d, serverId, text, now));
}
