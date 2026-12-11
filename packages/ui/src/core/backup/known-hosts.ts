// 导回备份时服务器指纹怎么合（docs/specs/backup.md「导回时的合并规则」第 6 条）：
// 只加本机还没有记录的服务器，本机已经记过的一行都不动，防止旧备份把服务器换过的旧钥匙加回来。
// 判断“记过没有”照 Rust 校验时的匹配规则（crates/ssh-core/src/known_hosts.rs 的 host_matches）：
// 本机任何一行（含通配、排除、哈希过的主机名）能匹配上的主机名都算记过。
//
// 备份当不可信输入：
// - 每行只收可打印 ASCII、空格、制表符，拆分也只按空格和制表符。JS 的 \s 和 Rust 的 split_whitespace
//   对 U+0085 这类字符看法不一样，混进去就能让这里看到的主机名和 Rust 看到的不是同一个；
// - 带 `@` 标记的行（@cert-authority、@revoked）、主机名里有通配 `*` `?` 或排除 `!` 的行一律不加：
//   一行 `* ssh-ed25519 …` 能让所有没记过的服务器都“认识”攻击者的钥匙；
// - 哈希过的主机名先用候选主机名反算出是哪台，再按明文的规则判断；反算不出来的不加；
// - 行数、行长、哈希计算量都有上限，防止恶意文件让界面卡死。

/** 备份里最多看多少行（不算空行、注释），超出的不加 */
export const MAX_BACKUP_KNOWN_HOSTS = 5000;
/** 单行最长多少字符，超出的不加 */
export const MAX_KNOWN_HOST_LINE = 8 * 1024;
/** 一次合并最多算多少次 HMAC（备份哈希行数 × 候选主机名数，加上和本机哈希行的比对）；超出的当成反算不出、不加 */
export const HMAC_BUDGET = 200_000;

const HASHED_PREFIX = '|1|';
const KEY_TYPE = /^[A-Za-z0-9@._+-]+$/;
const KEY_BASE64 = /^[A-Za-z0-9+/]+={0,2}$/;
/** 备份行允许的字符：可打印 ASCII（0x21～0x7e）、空格、制表符 */
const BACKUP_CHARS = /^[\x20-\x7e\t]*$/;
const BLANKS = /[ \t]+/;

/** 只去掉两头的空格和制表符 */
function trimBlanks(s: string): string {
  return s.replace(/^[ \t]+|[ \t]+$/g, '');
}

/** 只转 ASCII 字母，和 Rust 的 to_ascii_lowercase 一致 */
function asciiLower(s: string): string {
  return s.replace(/[A-Z]/g, (c) => c.toLowerCase());
}

/** 一行拆开：标记、主机名字段、后面的部分（钥匙类型、钥匙、注释，原样）。空行、注释、看不懂的行为 null */
interface ParsedLine {
  marker: string | null;
  hosts: string;
  rest: string;
}

function parseLine(raw: string): ParsedLine | null {
  const line = trimBlanks(raw);
  if (!line || line.startsWith('#')) return null;
  const fields = line.split(BLANKS);
  let i = 0;
  let marker: string | null = null;
  if (fields[0]!.startsWith('@')) {
    marker = fields[0]!;
    i = 1;
  }
  const hosts = fields[i];
  // 主机名、钥匙类型、钥匙三段都要有
  if (!hosts || fields.length < i + 3) return null;
  const at = line.indexOf(hosts, marker ? marker.length : 0);
  return { marker, hosts, rest: trimBlanks(line.slice(at + hosts.length)) };
}

function isLiteral(pattern: string): boolean {
  return pattern !== '' && !/[*?!]/.test(pattern);
}

// ---------- 和 Rust 一致的主机名匹配 ----------

/** `*` 任意多个字符、`?` 一个字符 */
function glob(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === '?' || pattern[p] === text[t])) {
      p++;
      t++;
    } else if (p < pattern.length && pattern[p] === '*') {
      star = p++;
      mark = t;
    } else if (star >= 0) {
      p = star + 1;
      t = ++mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === '*') p++;
  return p === pattern.length;
}

function base64Bytes(b64: string): Uint8Array | null {
  try {
    const bin = atob(b64);
    const out = new Uint8Array(bin.length);
    for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}

/** `|1|盐|哈希` 拆开解码；不是这个样子的返回 null。mac 是用这个盐算 HMAC 的函数 */
interface Hashed {
  mac: (message: Uint8Array) => Uint8Array;
  hash: Uint8Array;
}

function decodeHashed(pattern: string): Hashed | null {
  if (!pattern.startsWith(HASHED_PREFIX)) return null;
  const body = pattern.slice(HASHED_PREFIX.length);
  const bar = body.indexOf('|');
  if (bar < 0) return null;
  const salt = base64Bytes(body.slice(0, bar));
  const hash = base64Bytes(body.slice(bar + 1));
  return salt && hash ? { mac: hmacSha1Keyed(salt), hash } : null;
}

const encoder = new TextEncoder();

function hashedMatch(h: Hashed, name: string): boolean {
  if (h.hash.length !== 20) return false;
  const mac = h.mac(encoder.encode(name));
  return mac.every((b, i) => b === h.hash[i]);
}

/** 一行的主机名字段能不能匹配上 name（已转小写）：任何一个排除项匹配上整行就不算，否则有一项匹配上就算 */
export function hostMatches(field: string, name: string): boolean {
  let matched = false;
  for (const raw of field.split(',')) {
    const negated = raw.startsWith('!');
    const pattern = negated ? raw.slice(1) : raw;
    let hit: boolean;
    if (pattern.startsWith(HASHED_PREFIX)) {
      const h = decodeHashed(pattern);
      hit = !!h && hashedMatch(h, name);
    } else {
      hit = glob(asciiLower(pattern), name);
    }
    if (hit) {
      if (negated) return false;
      matched = true;
    }
  }
  return matched;
}

// ---------- 合并 ----------

/** 编译好的一个主机名样式：哈希过的先解码，明文的先转小写。`|1|` 开头却解不开的什么都不匹配（同 Rust） */
interface Pattern {
  negated: boolean;
  hashed: Hashed | null;
  glob: string | null;
}

function compile(field: string): Pattern[] {
  return field.split(',').map((raw) => {
    const negated = raw.startsWith('!');
    const pattern = negated ? raw.slice(1) : raw;
    if (pattern.startsWith(HASHED_PREFIX)) return { negated, hashed: decodeHashed(pattern), glob: null };
    return { negated, hashed: null, glob: asciiLower(pattern) };
  });
}

/** HMAC 计算量的账：花之前先看够不够，不够就不算 */
class Budget {
  constructor(public left: number) {}

  take(n: number): boolean {
    if (n > this.left) return false;
    this.left -= n;
    return true;
  }
}

/** 本机记录：判断某个主机名记过没有。算不完（哈希计算量超了）返回 null */
function localMatcher(localLines: readonly string[], budget: Budget): (name: string) => boolean | null {
  const lines: Pattern[][] = [];
  for (const raw of localLines) {
    const l = parseLine(raw);
    if (l) lines.push(compile(l.hosts));
  }
  const hashedCount = lines.reduce((n, ps) => n + ps.filter((p) => p.hashed).length, 0);
  const memo = new Map<string, boolean | null>();
  return (name) => {
    const cached = memo.get(name);
    if (cached !== undefined) return cached;
    // 本机的哈希行每条都要拿这个名字算一次；计算量不够时不判断，返回 null，调用方整行不加
    let out: boolean | null = null;
    if (hashedCount === 0 || budget.take(hashedCount)) {
      out = lines.some((ps) => {
        let matched = false;
        for (const p of ps) {
          const hit = p.hashed ? hashedMatch(p.hashed, name) : p.glob !== null && glob(p.glob, name);
          if (hit) {
            if (p.negated) return false;
            matched = true;
          }
        }
        return matched;
      });
    }
    memo.set(name, out);
    return out;
  };
}

/** 备份里能加的一行：字符、长度合规，没有标记，主机名没有通配和排除，钥匙类型和钥匙像样。不能加的返回 null */
function backupLine(raw: string): { patterns: string[]; rest: string } | null {
  if (raw.length > MAX_KNOWN_HOST_LINE || !BACKUP_CHARS.test(raw)) return null;
  const line = parseLine(raw);
  if (!line || line.marker) return null;
  const patterns = line.hosts.split(',');
  if (!patterns.every(isLiteral)) return null;
  const [type, key] = line.rest.split(BLANKS);
  if (!type || !key || !KEY_TYPE.test(type) || !KEY_BASE64.test(key)) return null;
  return { patterns, rest: line.rest };
}

export interface KnownHostsMerge {
  /** 要加进本机的行（可能只保留了原行里本机没记过的那几个主机名） */
  add: string[];
  /** 备份里本机已经记过、没加的行 */
  existing: number;
  /** 拒绝的行：带标记、通配、怪字符、格式不对、超出上限、哈希反算不出来 */
  rejected: number;
}

/** 连接的地址在 known_hosts 里的两种写法：主机名，端口不是 22 时再加 `[host]:port`；都转小写 */
export function hostCandidates(servers: readonly { host: string; port: number }[]): string[] {
  const out = new Set<string>();
  for (const s of servers) {
    const host = asciiLower(s.host.trim());
    if (!host) continue;
    out.add(host);
    if (s.port !== 22) out.add(`[${host}]:${s.port}`);
  }
  return [...out];
}

/**
 * 备份里的哪些行要加进本机。逗号隔开的几个主机名逐个比，只留本机没记过的。
 * 哈希过的主机名（备份里的盐和本机的不同，没法直接比）先用候选主机名反算出是哪台：候选是本机明文行写明的主机名，
 * 加上 candidates（本机和备份里所有连接的地址，见 hostCandidates）；反算出来以后照明文的规则判断，反算不出来的整行不加。
 * 本机记录读的是写入那一刻的最新内容（applyRestore 里再算一遍），预览时算的只用于显示。hmacBudget 只给测试改
 */
export function mergeKnownHosts(
  localLines: readonly string[],
  backupLines: readonly string[],
  candidates: readonly string[] = [],
  hmacBudget: number = HMAC_BUDGET,
): KnownHostsMerge {
  const budget = new Budget(hmacBudget);
  const recorded = localMatcher(localLines, budget);

  // 反算用的候选主机名：本机明文行写明的，加上连接的地址
  const names = new Set<string>(candidates.map(asciiLower));
  for (const raw of localLines) {
    const l = parseLine(raw);
    if (!l) continue;
    for (const p of l.hosts.split(',')) if (isLiteral(p) && !p.startsWith(HASHED_PREFIX)) names.add(asciiLower(p));
  }
  const nameList = [...names];
  const resolved = new Map<string, string | null>();
  /** 哈希过的主机名是哪台；反算不出来（或计算量超了）为 null */
  const resolve = (pattern: string): string | null => {
    if (resolved.has(pattern)) return resolved.get(pattern)!;
    const h = decodeHashed(pattern);
    const name = h && budget.take(nameList.length) ? (nameList.find((n) => hashedMatch(h, n)) ?? null) : null;
    resolved.set(pattern, name);
    return name;
  };

  const add: string[] = [];
  const seen = new Set<string>();
  let existing = 0;
  let rejected = 0;
  let taken = 0;
  for (const raw of backupLines) {
    const trimmed = trimBlanks(raw);
    if (!trimmed || trimmed.startsWith('#')) continue;
    if (++taken > MAX_BACKUP_KNOWN_HOSTS) {
      rejected++;
      continue;
    }
    const line = backupLine(raw);
    if (!line) {
      rejected++;
      continue;
    }
    const fresh: string[] = [];
    let ok = true;
    for (const p of line.patterns) {
      const name = p.startsWith(HASHED_PREFIX) ? resolve(p) : asciiLower(p);
      const known = name === null ? null : recorded(name);
      // 反算不出来、算不完的：整行不加
      if (known === null) {
        ok = false;
        break;
      }
      if (!known) fresh.push(p);
    }
    if (!ok) {
      rejected++;
      continue;
    }
    if (fresh.length === 0) {
      existing++;
      continue;
    }
    const text = `${fresh.join(',')} ${line.rest}`;
    if (seen.has(text)) continue;
    seen.add(text);
    add.push(text);
  }
  return { add, existing, rejected };
}

/** known_hosts 文本拆成行，去掉行尾的 \r 和空行（和 KnownHostsStore 的 lines 一致） */
export function knownHostsLines(text: string): string[] {
  return text
    .split('\n')
    .map((l) => l.replace(/\r$/, ''))
    .filter((l) => l.trim() !== '');
}

/** 有内容的行数（不算空行、注释），导出时显示 */
export function countKnownHosts(text: string): number {
  return knownHostsLines(text).filter((l) => !l.trim().startsWith('#')).length;
}

// ---------- SHA-1 / HMAC-SHA1（RFC 3174 / RFC 2104）----------
// 只用来认 OpenSSH 哈希过的主机名（HashKnownHosts），要同步算，WebCrypto 是异步的，所以自己实现。
// 同一个盐要和很多候选主机名比，hmacSha1Keyed 先把钥匙那两块算好，之后每个名字只算两块

const IV = new Uint32Array([0x67452301, 0xefcdab89, 0x98badcfe, 0x10325476, 0xc3d2e1f0]);
const W = new Uint32Array(80);

function rotl(x: number, n: number): number {
  return ((x << n) | (x >>> (32 - n))) >>> 0;
}

/** 处理一块 64 字节，结果写回 h */
function compress(h: Uint32Array, view: DataView, off: number): void {
  for (let i = 0; i < 16; i++) W[i] = view.getUint32(off + i * 4);
  for (let i = 16; i < 80; i++) W[i] = rotl(W[i - 3]! ^ W[i - 8]! ^ W[i - 14]! ^ W[i - 16]!, 1);
  let a = h[0]!;
  let b = h[1]!;
  let c = h[2]!;
  let d = h[3]!;
  let e = h[4]!;
  for (let i = 0; i < 80; i++) {
    let f: number;
    let k: number;
    if (i < 20) {
      f = (b & c) | (~b & d);
      k = 0x5a827999;
    } else if (i < 40) {
      f = b ^ c ^ d;
      k = 0x6ed9eba1;
    } else if (i < 60) {
      f = (b & c) | (b & d) | (c & d);
      k = 0x8f1bbcdc;
    } else {
      f = b ^ c ^ d;
      k = 0xca62c1d6;
    }
    const temp = (rotl(a, 5) + (f >>> 0) + e + k + W[i]!) >>> 0;
    e = d;
    d = c;
    c = rotl(b, 30);
    b = a;
    a = temp;
  }
  h[0] = (h[0]! + a) >>> 0;
  h[1] = (h[1]! + b) >>> 0;
  h[2] = (h[2]! + c) >>> 0;
  h[3] = (h[3]! + d) >>> 0;
  h[4] = (h[4]! + e) >>> 0;
}

/** 从已经处理了 done 字节（64 的倍数）的状态接着算完 input，返回摘要 */
function finish(state: Uint32Array, done: number, input: Uint8Array): Uint8Array {
  const h = new Uint32Array(state);
  const len = input.length;
  const total = (((len + 8) >> 6) + 1) << 6;
  const buf = new Uint8Array(total);
  buf.set(input);
  buf[len] = 0x80;
  const view = new DataView(buf.buffer);
  const bits = (done + len) * 8;
  view.setUint32(total - 8, Math.floor(bits / 2 ** 32));
  view.setUint32(total - 4, bits >>> 0);
  for (let off = 0; off < total; off += 64) compress(h, view, off);
  const out = new Uint8Array(20);
  const ov = new DataView(out.buffer);
  for (let i = 0; i < 5; i++) ov.setUint32(i * 4, h[i]!);
  return out;
}

export function sha1(input: Uint8Array): Uint8Array {
  return finish(IV, 0, input);
}

/** 钥匙固定的 HMAC-SHA1：内外两块先算好 */
export function hmacSha1Keyed(key: Uint8Array): (message: Uint8Array) => Uint8Array {
  const block = new Uint8Array(64);
  block.set(key.length > 64 ? sha1(key) : key);
  const pad = (x: number): Uint32Array => {
    const b = block.map((v) => v ^ x);
    const h = new Uint32Array(IV);
    compress(h, new DataView(b.buffer), 0);
    return h;
  };
  const inner = pad(0x36);
  const outer = pad(0x5c);
  return (message) => finish(outer, 64, finish(inner, 64, message));
}

export function hmacSha1(key: Uint8Array, message: Uint8Array): Uint8Array {
  return hmacSha1Keyed(key)(message);
}
