import type { SyncPlatform } from '../../types';
import type { PulledRecord } from './client';
import { parseKnownHost } from './collections';

// 服务器指纹（known-host 集合）的老 id（docs/specs/sync.md「记录 id 不泄露内容」「老 id 怎么迁移」）。
// 新 id 由平台用保险箱钥匙算（SyncPlatform.knownHostIds，32 个十六进制字符）。2026-11-23 以前的老 id 是那一行
// 不带钥匙的 SHA-256 前 16 个十六进制字符，能反查出服务器地址：新版本不再写它，读到时换算成新 id。

/** 老 id：16 个十六进制字符。新 id 是 32 个，一眼分得开 */
export function isLegacyKnownHostId(id: string): boolean {
  return /^[0-9a-f]{16}$/.test(id);
}

/** 那一行的老 id：不带钥匙的 SHA-256 前 16 个十六进制字符。只用来认出老记录，不再上传 */
export async function legacyKnownHostId(line: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(line));
  return [...new Uint8Array(buf).slice(0, 8)].map((b) => b.toString(16).padStart(2, '0')).join('');
}

/** 换算好的一条：id 换成新 id，时间戳、是否墓碑照旧；墓碑的 value 为 null */
export interface AliasedKnownHost {
  record: PulledRecord;
  value: { line: string } | null;
}

/**
 * 把老 id 的指纹记录换算成新 id：
 * - 有内容的：解密，核对“那一行的老 id 等于记录 id”，用那一行算新 id；
 * - 墓碑：解密核对后，拿 localLines 逐行算老 id，对上的就是它删掉的那一行；对不上说明本机本来就没有，跳过。
 * 解不开、核对不上的算作坏数据（bad）。同一个新 id 有好几条时留时间戳最大的。
 * 换算出的记录不带密文（data 为空）：老密文绑的是老 id，不能拿来当新 id 的用
 */
export async function aliasLegacyKnownHosts(
  platform: SyncPlatform,
  account: string,
  records: PulledRecord[],
  localLines: string[],
): Promise<{ aliased: AliasedKnownHost[]; bad: PulledRecord[] }> {
  if (!records.length) return { aliased: [], bad: [] };
  const opened = await platform.open(
    records.map((r) => ({ aad: { account, collection: 'known-host', id: r.id, hlc: r.hlc, deleted: r.deleted }, data: r.data })),
  );
  const localByLegacy = new Map<string, string>();
  if (records.some((r) => r.deleted)) {
    for (const line of localLines) {
      const id = await legacyKnownHostId(line);
      if (!localByLegacy.has(id)) localByLegacy.set(id, line);
    }
  }
  const bad: PulledRecord[] = [];
  const picked: { r: PulledRecord; line: string }[] = [];
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    const plain = opened[i];
    if (typeof plain !== 'string') {
      bad.push(r);
      continue;
    }
    if (r.deleted) {
      const line = localByLegacy.get(r.id);
      if (line !== undefined) picked.push({ r, line });
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(plain);
    } catch {
      bad.push(r);
      continue;
    }
    const v = parseKnownHost(raw);
    if (!v || (await legacyKnownHostId(v.line)) !== r.id) {
      bad.push(r);
      continue;
    }
    picked.push({ r, line: v.line });
  }
  if (!picked.length) return { aliased: [], bad };
  const ids = await platform.knownHostIds(picked.map((p) => p.line));
  const best = new Map<string, AliasedKnownHost>();
  picked.forEach(({ r, line }, i) => {
    const id = ids[i];
    if (!id) return;
    const prev = best.get(id);
    if (prev && prev.record.hlc >= r.hlc) return;
    best.set(id, { record: { ...r, id, data: '' }, value: r.deleted ? null : { line } });
  });
  return { aliased: [...best.values()], bad };
}
