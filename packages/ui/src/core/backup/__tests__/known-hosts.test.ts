import { createHash, createHmac } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  countKnownHosts,
  hmacSha1,
  hostCandidates,
  hostMatches,
  knownHostsLines,
  MAX_BACKUP_KNOWN_HOSTS,
  MAX_KNOWN_HOST_LINE,
  mergeKnownHosts,
  sha1,
} from '../known-hosts';
import { KEY_A, KEY_B, KEY_C } from './helpers';

const enc = (s: string) => new TextEncoder().encode(s);
const hex = (b: Uint8Array) => Buffer.from(b).toString('hex');

/** OpenSSH HashKnownHosts 的写法：|1|base64(盐)|base64(HMAC-SHA1(盐, 主机名)) */
const SALT1 = 'c2FsdHNhbHRzYWx0c2FsdHNhbHQ=';
const SALT2 = 'b3RoZXJzYWx0b3RoZXJzYWx0b3Q=';

function hashed(name: string, salt = SALT1): string {
  const mac = createHmac('sha1', Buffer.from(salt, 'base64')).update(name).digest('base64');
  return `|1|${salt}|${mac}`;
}

describe('SHA-1 / HMAC-SHA1', () => {
  it('和 Node 的结果一致（空串、刚好一块、跨块）', () => {
    for (const s of ['', 'abc', 'a'.repeat(55), 'a'.repeat(56), 'a'.repeat(64), 'b'.repeat(200), '中文主机名']) {
      expect(hex(sha1(enc(s)))).toBe(createHash('sha1').update(s).digest('hex'));
    }
  });

  it('RFC 2202 的测试向量', () => {
    expect(hex(hmacSha1(new Uint8Array(20).fill(0x0b), enc('Hi There')))).toBe('b617318655057264e28bc0b6fb378c8ef146be00');
    expect(hex(hmacSha1(enc('Jefe'), enc('what do ya want for nothing?')))).toBe('effcdf6ae5eb2fa2d27416d5f184df9c259a7c79');
    // 钥匙比一块长时先哈希
    expect(hex(hmacSha1(new Uint8Array(80).fill(0xaa), enc('Test Using Larger Than Block-Size Key - Hash Key First')))).toBe(
      'aa4ae5e15272d00e95705637ce8a3b55ed402112',
    );
  });
});

describe('主机名匹配（和 Rust 的 host_matches 一致）', () => {
  it('逗号多个名字、通配、排除、哈希', () => {
    expect(hostMatches('a.example,b.example', 'b.example')).toBe(true);
    expect(hostMatches('*.example', 'web.example')).toBe(true);
    expect(hostMatches('web?.example', 'web1.example')).toBe(true);
    expect(hostMatches('*.example,!db.example', 'db.example')).toBe(false);
    expect(hostMatches('WEB.example', 'web.example')).toBe(true);
    expect(hostMatches(hashed('web.example'), 'web.example')).toBe(true);
    expect(hostMatches(hashed('web.example'), 'db.example')).toBe(false);
    expect(hostMatches('|1|坏的|也是坏的', 'web.example')).toBe(false);
  });
});

describe('导回时加哪些指纹', () => {
  it('只加本机没记过的主机；非 22 端口的 [host]:port 当成另一台', () => {
    const local = [`web.example ssh-ed25519 ${KEY_A}`];
    const backup = [
      `web.example ssh-ed25519 ${KEY_B}`,
      `[web.example]:2222 ssh-ed25519 ${KEY_B}`,
      `db.example ssh-ed25519 ${KEY_C} note`,
    ];
    const m = mergeKnownHosts(local, backup);
    // 本机记过的 web.example 一行都不动，旧钥匙 KEY_B 不会加回来
    expect(m.add).toEqual([`[web.example]:2222 ssh-ed25519 ${KEY_B}`, `db.example ssh-ed25519 ${KEY_C} note`]);
    expect(m.existing).toBe(1);
  });

  it('逗号隔开的几个主机名逐个比，只留本机没记过的', () => {
    const m = mergeKnownHosts([`a.example ssh-ed25519 ${KEY_A}`], [`a.example,192.0.2.7 ssh-ed25519 ${KEY_B}`]);
    expect(m.add).toEqual([`192.0.2.7 ssh-ed25519 ${KEY_B}`]);
  });

  it('本机用通配记过的也算记过', () => {
    const m = mergeKnownHosts([`*.example ssh-ed25519 ${KEY_A}`], [`web.example ssh-ed25519 ${KEY_B}`]);
    expect(m.add).toEqual([]);
    expect(m.existing).toBe(1);
  });

  it('哈希过的行：先用候选主机名反算出是哪台，再按明文的规则判断', () => {
    const h = hashed('web.example');
    // 本机换过钥匙（明文行），旧备份里是哈希过的旧钥匙：本机写明的主机名就是候选
    expect(mergeKnownHosts([`web.example ssh-ed25519 ${KEY_A}`], [`${h} ssh-ed25519 ${KEY_B}`]).add).toEqual([]);
    // 本机是哈希过的，备份里是明文
    expect(mergeKnownHosts([`${h} ssh-ed25519 ${KEY_A}`], [`web.example ssh-ed25519 ${KEY_B}`]).add).toEqual([]);
    // 整行一样的（候选里有这台）
    expect(mergeKnownHosts([`${h} ssh-ed25519 ${KEY_A}`], [`${h} ssh-ed25519 ${KEY_A}`], ['web.example']).existing).toBe(1);
  });

  it('本机用哈希行（盐不同）或通配行记过 prod：备份里换了盐的 prod 哈希行不加', () => {
    const backup = [`${hashed('prod.example.com', SALT2)} ssh-ed25519 ${KEY_B}`];
    const candidates = hostCandidates([{ host: 'prod.example.com', port: 22 }]);
    const byHash = mergeKnownHosts([`${hashed('prod.example.com', SALT1)} ssh-ed25519 ${KEY_A}`], backup, candidates);
    expect(byHash).toEqual({ add: [], existing: 1, rejected: 0 });
    const byWildcard = mergeKnownHosts([`*.example.com ssh-ed25519 ${KEY_A}`], backup, candidates);
    expect(byWildcard).toEqual({ add: [], existing: 1, rejected: 0 });
  });

  it('反算不出是哪台的哈希行不加，计入拒绝；本机没记过的连接主机的哈希行照常加', () => {
    const unknown = `${hashed('secret.example')} ssh-ed25519 ${KEY_C}`;
    expect(mergeKnownHosts([], [unknown], ['web.example'])).toEqual({ add: [], existing: 0, rejected: 1 });
    // 同一行里有一个反算不出来，整行不加
    expect(mergeKnownHosts([], [`new.example,${hashed('secret.example')} ssh-ed25519 ${KEY_C}`], ['new.example']).rejected).toBe(1);

    const fresh = `${hashed('[new.example]:2222', SALT2)} ssh-ed25519 ${KEY_C}`;
    const candidates = hostCandidates([{ host: 'New.Example', port: 2222 }]);
    expect(candidates).toEqual(['new.example', '[new.example]:2222']);
    expect(mergeKnownHosts([`${hashed('prod.example.com')} ssh-ed25519 ${KEY_A}`], [fresh], candidates).add).toEqual([fresh]);
  });

  it('哈希计算量有上限：超出的哈希行当成反算不出，不加', () => {
    const candidates = ['a.example', 'b.example', 'c.example', 'd.example', 'e.example'];
    const lines = ['a.example', 'b.example', 'c.example'].map((n, i) => `${hashed(n, [SALT1, SALT2, SALT1][i])} ssh-ed25519 ${KEY_A}`);
    // 每行反算要算 5 次：预算 10 只够前两行
    const m = mergeKnownHosts([], lines, candidates, 10);
    expect(m.add).toEqual(lines.slice(0, 2));
    expect(m.rejected).toBe(1);

    // 本机有 3 条哈希行：每个新名字要和它们各比一次，预算 4 只够判断第一个
    const local = ['x.example', 'y.example', 'z.example'].map((n) => `${hashed(n)} ssh-ed25519 ${KEY_A}`);
    const plain = mergeKnownHosts(local, [`a.example ssh-ed25519 ${KEY_B}`, `b.example ssh-ed25519 ${KEY_B}`], [], 4);
    expect(plain.add).toEqual([`a.example ssh-ed25519 ${KEY_B}`]);
    expect(plain.rejected).toBe(1);
  });

  it('行数、行长有上限', () => {
    const many = Array.from({ length: MAX_BACKUP_KNOWN_HOSTS + 3 }, (_, i) => `h${i}.example ssh-ed25519 ${KEY_A}`);
    const m = mergeKnownHosts([], many);
    expect(m.add).toHaveLength(MAX_BACKUP_KNOWN_HOSTS);
    expect(m.rejected).toBe(3);

    const long = `long.example ssh-ed25519 ${KEY_A} ${'x'.repeat(MAX_KNOWN_HOST_LINE)}`;
    expect(mergeKnownHosts([], [long]).rejected).toBe(1);
  });

  it('只收可打印 ASCII、空格、制表符：含 U+0085、U+00A0、U+2028 的行整行拒绝', () => {
    for (const ch of ['\u0085', '\u00a0', '\u2028']) {
      expect(mergeKnownHosts([], [`web.example${ch}ssh-ed25519 ${KEY_A}`]).rejected).toBe(1);
      expect(mergeKnownHosts([], [`web.example ssh-ed25519 ${KEY_A} 注释${ch}`]).rejected).toBe(1);
    }
    // 制表符照常当分隔符（加进去的行主机名后面换成一个空格，后面原样）
    expect(mergeKnownHosts([], [`web.example\tssh-ed25519\t${KEY_A}`]).add).toEqual([`web.example ssh-ed25519\t${KEY_A}`]);
  });

  it('借 U+0085 让两边看到的主机名不一样的写法都进不来', () => {
    // Rust 以前把 U+0085 当空白：会把这行读成主机名 prod.example.com、钥匙 KEY_B
    const smuggled = `prod.example.com\u0085ssh-ed25519\u0085${KEY_B} ssh-ed25519 ${KEY_B}`;
    const revoked = `\u0085@revoked\u0085prod.example.com ssh-ed25519 ${KEY_A}`;
    const m = mergeKnownHosts([`prod.example.com ssh-ed25519 ${KEY_A}`], [smuggled, revoked], ['prod.example.com']);
    expect(m.add).toEqual([]);
    expect(m.rejected).toBe(2);
  });

  it('带标记、通配、排除的行，格式不对的行都不加', () => {
    const m = mergeKnownHosts(
      [],
      [
        `* ssh-ed25519 ${KEY_A}`,
        `*.example ssh-ed25519 ${KEY_A}`,
        `web?.example ssh-ed25519 ${KEY_A}`,
        `a.example,!b.example ssh-ed25519 ${KEY_A}`,
        `@cert-authority *.example ssh-ed25519 ${KEY_A}`,
        `@revoked web.example ssh-ed25519 ${KEY_A}`,
        'web.example ssh-ed25519',
        'web.example ssh-ed25519 不是base64',
        `web.example\u0000 ssh-ed25519 ${KEY_A}`,
        '# 注释',
        `ok.example ssh-ed25519 ${KEY_A}`,
      ],
    );
    expect(m.add).toEqual([`ok.example ssh-ed25519 ${KEY_A}`]);
    expect(m.rejected).toBe(9);
  });

  it('备份里重复的行只加一次', () => {
    const line = `web.example ssh-ed25519 ${KEY_A}`;
    expect(mergeKnownHosts([], [line, line]).add).toEqual([line]);
  });

  it('拆行、计数不算空行和注释', () => {
    const text = `# 注释\r\nweb.example ssh-ed25519 ${KEY_A}\r\n\n  \ndb.example ssh-ed25519 ${KEY_B}\n`;
    expect(knownHostsLines(text)).toEqual(['# 注释', `web.example ssh-ed25519 ${KEY_A}`, `db.example ssh-ed25519 ${KEY_B}`]);
    expect(countKnownHosts(text)).toBe(2);
  });
});
