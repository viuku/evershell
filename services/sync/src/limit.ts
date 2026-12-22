// 拿密码换令牌的几个接口（登录、注册的邀请码、清空云端数据、后台登录）的失败限流，
// 规则见 docs/specs/sync.md「限流」。按“网络 + 对象”分开计数：知道账号名的人在别的网络输错，
// 锁不住账号主人自己的网络；对象所有网络合计的上限只在很多网络一起猜时才会碰到。
// 带令牌的接口（同步、改密码、退出）不走这里，账号被锁着时已经登录的设备照常同步。

import type { Context } from 'hono';
import { fail } from './common.ts';
import type { FailureCounts, FailureKey, Store } from './store.ts';

export const FAIL_WINDOW = 15 * 60_000;
/** 都看最近 15 分钟：同一网络同一对象、同一网络所有对象合计、同一对象所有网络合计 */
export const FAIL_LIMITS = { pair: 10, network: 30, scope: 100 } as const;

/** 注册邀请码、后台登录在失败记录里的对象名。普通账号一律转小写，撞不上 */
export const SCOPE_INVITE = 'INVITE';
export const SCOPE_ADMIN = 'ADMIN';

/** 三条上限到了任何一条就是锁住 */
export const isLocked = (n: FailureCounts) =>
  n.pair >= FAIL_LIMITS.pair || n.network >= FAIL_LIMITS.network || n.scope >= FAIL_LIMITS.scope;

/**
 * 到了任何一条上限就回 429。必须在核对凭据之前调：锁着的时候对的也不放行，
 * 不然锁住以后还能拿它验证猜没猜对
 */
export async function checkFailures(store: Store, scope: string, network: string, now: number, message: string): Promise<void> {
  const n = await store.countFailures(scope, network, now - FAIL_WINDOW);
  if (isLocked(n)) fail(429, 'too_many_attempts', message);
}

export function recordFailure(store: Store, scope: string, network: string, now: number): Promise<void> {
  return store.addFailure(scope, network, now, now - FAIL_WINDOW);
}

/**
 * 管理员解除锁定：先删这一对的记录；还被「网络合计」或「对象合计」锁着时，再删掉这个网络、这个对象的全部记录，
 * 保证解除以后不再锁着
 */
export async function unlock(store: Store, key: FailureKey, now: number): Promise<void> {
  await store.clearFailures(key);
  const n = await store.countFailures(key.scope, key.network, now - FAIL_WINDOW);
  if (n.network >= FAIL_LIMITS.network) await store.clearFailuresOf('network', key.network);
  if (n.scope >= FAIL_LIMITS.scope) await store.clearFailuresOf('scope', key.scope);
}

// ---- 请求方的 IP ----

/**
 * Workers：CF-Connecting-IP 由 Cloudflare 的边缘节点填写。官方文档没有明说客户端自己带的会不会被覆盖，
 * 部署后要实测（docs/handbook/sync-service.md「限流」）；本机 wrangler dev 会原样透传
 */
export const cloudflareClientIp = (c: Context) => c.req.header('cf-connecting-ip');

/**
 * 自建版：连接的对端是本机或内网地址时，说明前面有反向代理（Caddy、nginx），
 * 用 X-Forwarded-For 最右边那一项（代理自己加的，客户端伪造的在它左边）；
 * 对端是公网地址时不看这个头，免得直连的人随便填一个地址绕过限流
 */
export function proxiedClientIp(peer: string | undefined, forwarded: string | string[] | undefined): string | undefined {
  if (!peer || forwarded === undefined || !isPrivate(peer)) return peer;
  const list = (Array.isArray(forwarded) ? forwarded.join(',') : forwarded)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  return list.length ? stripPort(list[list.length - 1]) : peer;
}

/**
 * IP 换成计数用的“网络”：IPv4 原样；IPv6 取 /64 前缀（一户宽带、一台 VPS 通常分到一整段 /64，
 * 按单个地址算等于不限）；::ffff: 开头的映射地址按 IPv4。拿不到给空串；认不出的都归成同一个 "?"，
 * 乱填的地址换不出新的计数
 */
export function networkOf(ip: string | null | undefined): string {
  if (!ip) return '';
  const s = ip.trim();
  const v4 = parseV4(s);
  if (v4) return v4.join('.');
  const v6 = parseV6(s);
  if (!v6) return '?';
  const mapped = mappedV4(v6);
  if (mapped) return mapped.join('.');
  return `${v6
    .slice(0, 4)
    .map((g) => g.toString(16))
    .join(':')}::/64`;
}

/** 本机、内网、链路本地地址 */
export function isPrivate(ip: string): boolean {
  const s = stripPort(ip.trim());
  const v6 = parseV6(s);
  const v4 = parseV4(s) ?? (v6 && mappedV4(v6));
  if (v4) {
    const [a, b] = v4;
    return a === 127 || a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
  }
  if (!v6) return false;
  const loopback = v6.slice(0, 7).every((g) => g === 0) && v6[7] === 1;
  return loopback || (v6[0] & 0xfe00) === 0xfc00 || (v6[0] & 0xffc0) === 0xfe80;
}

function stripPort(s: string): string {
  const bracket = /^\[([^\]]+)\](?::\d{1,5})?$/.exec(s);
  if (bracket) return bracket[1];
  const v4 = /^(\d{1,3}(?:\.\d{1,3}){3}):\d{1,5}$/.exec(s);
  return v4 ? v4[1] : s;
}

function parseV4(s: string): number[] | null {
  const m = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(s);
  if (!m) return null;
  const parts = m.slice(1).map(Number);
  return parts.every((n) => n <= 255) ? parts : null;
}

/** 八组 16 位整数；支持 ::、末尾内嵌 IPv4、%网卡后缀 */
function parseV6(raw: string): number[] | null {
  const s = raw.replace(/%[0-9A-Za-z._~-]+$/, '');
  if (!s.includes(':') || s.length > 64) return null;
  const halves = s.split('::');
  if (halves.length > 2) return null;
  const groups = (part: string): number[] | null => {
    if (part === '') return [];
    const out: number[] = [];
    const items = part.split(':');
    for (let i = 0; i < items.length; i++) {
      const item = items[i];
      if (i === items.length - 1 && item.includes('.')) {
        const v4 = parseV4(item);
        if (!v4) return null;
        out.push((v4[0] << 8) | v4[1], (v4[2] << 8) | v4[3]);
      } else if (/^[0-9a-fA-F]{1,4}$/.test(item)) {
        out.push(parseInt(item, 16));
      } else {
        return null;
      }
    }
    return out;
  };
  const head = groups(halves[0]);
  if (!head) return null;
  if (halves.length === 1) return head.length === 8 ? head : null;
  // 内嵌 IPv4 只能在最后，所以只在 :: 后面那半找
  if (halves[0].includes('.')) return null;
  const tail = groups(halves[1]);
  if (!tail || head.length + tail.length > 7) return null;
  return [...head, ...new Array<number>(8 - head.length - tail.length).fill(0), ...tail];
}

/** ::ffff:a.b.c.d */
function mappedV4(g: number[]): number[] | null {
  if (!g.slice(0, 5).every((x) => x === 0) || g[5] !== 0xffff) return null;
  return [g[6] >> 8, g[6] & 255, g[7] >> 8, g[7] & 255];
}
