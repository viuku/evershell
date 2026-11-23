import type { RecordAad, SecretStore, SyncPlatform } from '../../types';
import type { Store } from '../store';
import { formatUsage } from '../sync-text';
import { SyncClient, classify, reasonFor, statusReason, type PulledRecord, type WireRecord } from './client';
import {
  COLLECTIONS,
  COLLECTIONS_VERSION,
  belowMark,
  countField,
  countLocal,
  isCollection,
  isLive,
  knownHostSnapshot,
  parseKnownHost,
  plainCollections,
  writeKnownHosts,
  MARK_IDS,
  type KnownHostLines,
  type PlainCollection,
  type StoreName,
  type SyncStores,
} from './collections';
import { digest } from './digest';
import { HybridClock, parseHlc } from './hlc';
import { aliasLegacyKnownHosts, isLegacyKnownHostId, legacyKnownHostId, type AliasedKnownHost } from './known-host-ids';
import { detectChanges, isNewer, ledgerDelete, ledgerGet, ledgerSet, pendingKey, splitPendingKey, type LedgerEntry } from './ledger';
import { SyncError, emptyCounts, type SyncCounts, type SyncState, type SyncStatus } from './model';
import { SESSION_SECRET, type StateHolder, type SyncStateData } from './state';

// 同步引擎（docs/specs/sync.md「同步引擎」）：发现本机改动、一轮同步（先推后拉）、调度、状态。
// 所有依赖从构造函数进来，正式的单例在 index.ts 里组装；测试里两个模拟客户端各建一个，数据互不相干。

export const INTERVAL_MS = 30_000;
export const DEBOUNCE_MS = 1_500;
export const BACKOFF_MS = [30_000, 60_000, 120_000, 300_000];
/** 窗口来回切换时不要每次都同步 */
const FOCUS_THROTTLE_MS = 5_000;
const PUSH_BATCH = 500;
const PULL_LIMIT = 500;
/** 服务器每条最多 64 KiB、每次请求最多 4 MiB，留点余量 */
const MAX_DATA = 64 * 1024;
const MAX_BODY = 3 * 1024 * 1024;
/** 存下的时钟比现在快这么多，就当系统时间被改回来了，把时钟拨回现在 */
const CLOCK_AHEAD_MS = 60_000;
export const VAULT_RESET_MESSAGE = '本机保险箱已重建，请重新登录同步';

export interface Timers {
  set(fn: () => void, ms: number): unknown;
  clear(handle: unknown): void;
}

const realTimers: Timers = {
  set: (fn, ms) => setTimeout(fn, ms),
  clear: (h) => clearTimeout(h as ReturnType<typeof setTimeout>),
};

export interface EngineDeps {
  platform: SyncPlatform;
  secrets: SecretStore;
  stores: SyncStores;
  knownHosts: KnownHostLines;
  state: StateHolder;
  status: Store<SyncStatus>;
  /** 不给就用平台的假服务器或全局 fetch */
  fetch?: typeof fetch;
  now?: () => number;
  timers?: Timers;
  /** navigator.onLine；测试里可以关掉网络 */
  online?: () => boolean;
  /** 设备平台：'macos' | 'windows' | 'linux' | 'web' | … */
  platformName?: string;
  /** 开着同步时先把还没落盘的默认数据写下来（快捷命令的默认几条每次启动 id 都不一样） */
  materialize?: () => void;
}

/** sync. 开头的（同步自己的登录凭据）和 known_hosts（走 known-host 集合）不同步 */
export function syncableSecret(id: string): boolean {
  return id !== 'known_hosts' && !id.startsWith('sync.');
}

export function aadFor(account: string, collection: string, id: string, hlc: string, deleted: boolean): RecordAad {
  return { account, collection, id, hlc, deleted };
}

/** 云端和本机逐条对照的一项（docs/specs/sync-admin.md「读取和比较」） */
export interface CompareEntry {
  collection: string;
  id: string;
  /** 云端这条；value 是解密后的内容（机密、墓碑、不解密时没有），undecryptable 表示解不开 */
  cloud: { hlc: string; deleted: boolean; value?: unknown; undecryptable?: boolean } | null;
  /** 本机现有的（回收站里的也算）；机密没有 value */
  local: { value?: unknown } | null;
  /** 本机账本：[时间戳, 摘要]，删掉的摘要为 null */
  ledger: [string, string | null] | null;
  /** 在待上传里 */
  pending: boolean;
}

/** 覆盖本机、覆盖云端时参与的集合：历史命令、最近连接只增不改，各设备合并即可，不参与 */
export const OVERWRITE_COLLECTIONS: ReadonlySet<string> = new Set(['folder', 'key', 'server', 'secret', 'snippet', 'known-host', 'meta']);

export function detectPlatform(): string {
  if (typeof navigator === 'undefined') return 'unknown';
  const s = `${navigator.platform ?? ''} ${navigator.userAgent ?? ''}`;
  if (/Mac|darwin/i.test(s)) return 'macos';
  if (/Win/i.test(s)) return 'windows';
  if (/Linux|X11/i.test(s)) return 'linux';
  return 'unknown';
}

/**
 * 解密、校验一批远端的普通记录（机密、老 id 的指纹不在这里）。返回值与输入一一对应：null 表示解不开或内容不对，
 * 'skip' 表示不认识、不用管。指纹记录要核对 id 确实是那一行算出来的（平台用保险箱钥匙算）
 */
export async function decodeRecords(
  platform: SyncPlatform,
  account: string,
  records: PulledRecord[],
  byName: Map<string, PlainCollection>,
): Promise<(unknown | null | 'skip')[]> {
  if (!records.length) return [];
  const opened = await platform.open(records.map((r) => ({ aad: aadFor(account, r.collection, r.id, r.hlc, r.deleted), data: r.data })));
  const out: (unknown | null | 'skip')[] = [];
  const knownHostLines: { i: number; line: string }[] = [];
  for (let i = 0; i < records.length; i++) {
    const r = records[i]!;
    const plain = opened[i];
    if (typeof plain !== 'string') {
      out.push(null);
      continue;
    }
    if (r.deleted) {
      // 墓碑：内容为空，值记 undefined 和“解不开”区分
      out.push(undefined);
      continue;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(plain);
    } catch {
      out.push(null);
      continue;
    }
    if (r.collection === 'known-host') {
      const v = parseKnownHost(raw);
      if (v) knownHostLines.push({ i, line: v.line });
      out.push(v);
      continue;
    }
    if (r.collection === 'meta' && !['snippet-groups', ...MARK_IDS].includes(r.id)) {
      // 更新版本加的 meta，不认识就不管
      out.push('skip');
      continue;
    }
    const col = byName.get(r.collection);
    out.push(col ? col.parse(r.id, raw) : 'skip');
  }
  if (knownHostLines.length) {
    const ids = await platform.knownHostIds(knownHostLines.map((k) => k.line));
    knownHostLines.forEach(({ i }, j) => {
      if (ids[j] !== records[i]!.id) out[i] = null;
    });
  }
  return out;
}

/** 远端的这条是不是老 id 的指纹记录：不直接用，换算成新 id（aliasLegacyKnownHosts） */
export function isLegacyKnownHost(r: { collection: string; id: string }): boolean {
  return r.collection === 'known-host' && isLegacyKnownHostId(r.id);
}

export class SyncEngine {
  readonly platform: SyncPlatform;
  readonly secrets: SecretStore;
  readonly stores: SyncStores;
  readonly knownHosts: KnownHostLines;
  readonly status: Store<SyncStatus>;
  readonly fetchFn: typeof fetch;
  readonly now: () => number;
  readonly platformName: string;
  readonly collections: PlainCollection[];
  readonly byName: Map<string, PlainCollection>;
  private readonly timers: Timers;
  private readonly online: () => boolean;
  private readonly byStore = new Map<StoreName, PlainCollection[]>();

  private st: SyncStateData | null = null;
  /** 同步状态是更新版本写的：不同步、不写回 */
  private future = false;
  private token: string | null = null;
  private clock: HybridClock | null = null;
  private pending = new Set<string>();
  private running: Promise<void> | null = null;
  private timer: unknown = null;
  private timerAt = Infinity;
  private failures = 0;
  private reloginNeeded = false;
  /** 启动时读保险箱里的登录令牌出错（钥匙串弹框被拒、超时）：不是没有令牌，每一轮先重读一次 */
  private tokenUnread = false;
  /**
   * 加密后超过服务器单条上限的待上传：待上传键 → 当时账本里的时间戳。它们留在待上传里（重启后照样知道没传上去），
   * 时间戳没变（内容没改）就不再加密重试；内容改了、删了，时间戳跟着变，下一批照常重试
   */
  private oversized = new Map<string, string>();
  /** 正在写远端来的数据：清空检测不当成用户点了「清空」 */
  private applying = false;
  private started = false;
  private unsubs: (() => void)[] = [];
  private prevLen = { history: 0, recents: 0 };
  private knownHostCount = 0;
  private lastRoundAt = -Infinity;
  /** 正在查看云端数据、覆盖、清空：期间不开始新的一轮同步 */
  private exclusive = false;
  /** 排队中的最后一件云端操作做完时兑现，后来的排在它后面 */
  private exclusiveTail: Promise<void> = Promise.resolve();

  constructor(private readonly deps: EngineDeps) {
    this.platform = deps.platform;
    this.secrets = deps.secrets;
    this.stores = deps.stores;
    this.knownHosts = deps.knownHosts;
    this.status = deps.status;
    const f = deps.fetch ?? deps.platform.fetch ?? globalThis.fetch;
    this.fetchFn = (input, init) => f(input, init);
    this.now = deps.now ?? (() => Date.now());
    this.timers = deps.timers ?? realTimers;
    this.online = deps.online ?? (() => typeof navigator === 'undefined' || navigator.onLine !== false);
    this.platformName = deps.platformName ?? detectPlatform();
    this.collections = plainCollections(deps.stores, {
      get: () => this.st?.marks ?? {},
      set: (name, at) => {
        if (this.st) this.st.marks[name] = at;
      },
    });
    this.byName = new Map(this.collections.map((c) => [c.name, c]));
    for (const c of this.collections) {
      for (const s of c.stores) this.byStore.set(s, [...(this.byStore.get(s) ?? []), c]);
    }
  }

  // ---------- 生命周期 ----------

  /** 主窗口启动时：读同步状态，开着同步就开始定时同步 */
  async start(): Promise<void> {
    if (this.started) return;
    this.started = true;
    for (const name of Object.keys(this.stores) as StoreName[]) {
      this.unsubs.push(this.stores[name].subscribe(() => this.onStoreChange(name)));
    }
    this.prevLen = { history: this.stores.history.get().length, recents: this.stores.recents.get().length };
    this.refreshCounts();
    const loaded = this.deps.state.load();
    if (loaded === 'future') {
      this.future = true;
      this.setState('error', '同步状态由较新版本的 EverShell 写入，请升级到最新版本后再同步');
    } else if (loaded) {
      this.load(loaded);
      this.persist();
      this.deps.materialize?.();
      this.setState('syncing', '');
      this.tokenUnread = true;
      try {
        if (await this.readToken(loaded)) this.schedule(0);
        else if (!this.reloginNeeded) return;
      } catch (e) {
        // 读不出来：按一般失败退避，下一轮先重读令牌
        if (!this.started || !this.alive(loaded)) return;
        this.failures++;
        this.setState(classify(e), statusReason(e));
        this.schedule(this.backoff());
      }
    }
    await this.refreshKnownHostCount();
  }

  /**
   * 读保险箱里的登录令牌。读不出来（钥匙串弹框被拒、超时）抛 keychain 错误，按一般失败退避重试，不当成没有令牌；
   * 确实没有才转「需重新登录」并返回 false。令牌没了多半是保险箱重建过（令牌也存在里面），查一下好给出原因，查不了就不给原因
   */
  private async readToken(st: SyncStateData): Promise<boolean> {
    let token: string | null;
    try {
      token = await this.secrets.get(SESSION_SECRET);
    } catch (e) {
      console.warn('[sync] 读取登录令牌失败', e);
      throw new SyncError('keychain', reasonFor('keychain'));
    }
    if (!this.started || !this.alive(st)) return false;
    this.tokenUnread = false;
    if (token) {
      this.token = token;
      return true;
    }
    const reset = await this.vaultLooksReset().catch(() => false);
    if (!this.started || !this.alive(st)) return false;
    this.markRelogin(reset ? VAULT_RESET_MESSAGE : '');
    return false;
  }

  /** 第几次失败该等多久：30 秒、1 分钟、2 分钟、5 分钟封顶 */
  private backoff(): number {
    return BACKOFF_MS[Math.min(this.failures - 1, BACKOFF_MS.length - 1)]!;
  }

  stop(): void {
    this.started = false;
    this.clearTimer();
    for (const off of this.unsubs) off();
    this.unsubs = [];
  }

  get active(): boolean {
    return !!this.st && !this.future;
  }

  /** 同步状态在、但是更新版本写的 */
  get isFuture(): boolean {
    return this.future;
  }

  get session(): Readonly<SyncStateData> | null {
    return this.st;
  }

  get sessionToken(): string | null {
    return this.token;
  }

  get needsRelogin(): boolean {
    return this.reloginNeeded;
  }

  /** 登录令牌暂时读不出来（不是没有）：要登录的操作报「无法读取本机保险箱钥匙」，不转「需重新登录」 */
  get tokenUnreadable(): boolean {
    return this.tokenUnread && !this.token;
  }

  client(server?: string, token?: string | null): SyncClient {
    return new SyncClient(server ?? this.st?.server ?? '', this.fetchFn, token === undefined ? this.token : token);
  }

  /** 开启同步（注册、登录完成后）：存下状态和令牌。不跑同步，调用方接着 syncNow */
  async activate(state: SyncStateData, token: string): Promise<void> {
    // 令牌先存：存不进保险箱就什么都不变
    await this.secrets.set(SESSION_SECRET, token);
    this.load(state);
    this.future = false;
    this.token = token;
    this.tokenUnread = false;
    this.reloginNeeded = false;
    this.failures = 0;
    this.oversized.clear();
    this.deps.materialize?.();
    this.persist();
    this.setState('syncing', '');
  }

  /** 退出登录：删掉同步状态和令牌，本机数据不动 */
  async deactivate(): Promise<void> {
    this.clearTimer();
    this.st = null;
    this.token = null;
    this.clock = null;
    this.pending = new Set();
    this.future = false;
    this.tokenUnread = false;
    this.reloginNeeded = false;
    this.failures = 0;
    this.oversized.clear();
    this.deps.state.clear();
    await this.secrets.remove(SESSION_SECRET).catch(() => {});
    this.status.set((prev) => ({ ...prev, state: 'off', message: '', lastSyncAt: null, server: null, account: null, deviceName: null }));
  }

  /**
   * 重新登录成功：换上新令牌、记下新的钥匙校验值，接着同步。
   * resetSecrets：保险箱重建过，机密的账本作废、游标归零，先把云端的机密拉回来，不把本机缺的当成删除
   */
  async resume(token: string, opts: { keyCheck: string | null; resetSecrets: boolean }): Promise<void> {
    const st = this.st;
    if (!st) return;
    await this.secrets.set(SESSION_SECRET, token);
    if (this.st !== st) return;
    this.token = token;
    this.tokenUnread = false;
    this.reloginNeeded = false;
    this.failures = 0;
    st.keyCheck = opts.keyCheck;
    if (opts.resetSecrets) {
      // known_hosts 也存在保险箱里，重建后一样没了，一起作废
      delete st.ledger.secret;
      delete st.ledger['known-host'];
      for (const key of [...this.pending]) if (key.startsWith('secret/') || key.startsWith('known-host/')) this.pending.delete(key);
      st.cursor = 0;
      st.secretsResync = true;
    }
    st.vaultReset = false;
    this.persist();
    this.setState('syncing', '');
    this.schedule(0);
  }

  markRelogin(message = ''): void {
    if (!this.st) return;
    this.reloginNeeded = true;
    this.clearTimer();
    this.setState('relogin', message);
  }

  /** 第一次登录、开启以后才写进保险箱时解不开的机密：记下来，状态显示同步失败 */
  recordUndecryptable(records: { collection: string; id: string; hlc: string; seq: number }[]): void {
    const st = this.st;
    if (!st || !records.length) return;
    for (const r of records) this.noteUndecryptable(st, r);
    this.persist();
    if (!this.reloginNeeded) this.setState('error', reasonFor('decrypt'));
  }

  /** 记下一条解不开的远端记录（存进同步状态，重启后也记得）；同一条留时间戳大的 */
  private noteUndecryptable(st: SyncStateData, r: { collection: string; id: string; hlc: string; seq: number }): void {
    const key = pendingKey(r.collection, r.id);
    const prev = st.undecryptable[key];
    if (!prev || r.hlc >= prev.hlc) st.undecryptable[key] = { hlc: r.hlc, seq: r.seq };
  }

  /** 这一条拿到了能用的版本：解开了不比它旧的（给 hlc），或本机的版本推上去被服务器收下了（不给） */
  private clearUndecryptable(st: SyncStateData, collection: string, id: string, hlc?: string): void {
    const key = pendingKey(collection, id);
    const prev = st.undecryptable[key];
    if (prev && (hlc === undefined || hlc >= prev.hlc)) delete st.undecryptable[key];
  }

  /** 还有没有解不开的。本机已经有不比它旧、而且传上去了的版本（例如覆盖过）也算解决，顺手去掉 */
  private hasUndecryptable(st: SyncStateData): boolean {
    for (const [key, u] of Object.entries(st.undecryptable)) {
      const k = splitPendingKey(key);
      const entry = k && ledgerGet(st.ledger, k.collection, k.id);
      if (entry && entry[0] >= u.hlc && !this.pending.has(key)) delete st.undecryptable[key];
    }
    return Object.keys(st.undecryptable).length > 0;
  }

  setDeviceName(name: string): void {
    if (!this.st) return;
    this.st.deviceName = name;
    this.persist();
    this.status.set((prev) => ({ ...prev, deviceName: name }));
  }

  newHlc(): string {
    if (!this.clock) throw new Error('同步未开启');
    return this.clock.tick();
  }

  private load(state: SyncStateData): void {
    this.st = state;
    this.clock = new HybridClock(state.deviceId, state.clock, this.now);
    this.pending = new Set(state.pending);
    if (state.collectionsVersion < COLLECTIONS_VERSION) {
      state.cursor = 0;
      state.collectionsVersion = COLLECTIONS_VERSION;
    }
    this.fixClockIfAhead();
  }

  /**
   * 存下的时钟比现在快一分钟以上（系统时间曾经调快、后来改回来了）：拨回现在，待上传的重新取时间戳，
   * 不然服务器一直以「时间太快」拒收。只在读入状态和服务器报时间太快时做，平时快一点是见过别的设备的时间戳，属正常
   */
  private fixClockIfAhead(): boolean {
    const st = this.st;
    if (!st || !this.clock) return false;
    const now = this.now();
    if (this.clock.snapshot().ms <= now + CLOCK_AHEAD_MS) return false;
    // 不拨到见过的远端时间戳以下：之后本机的改动一定比已经拉到的新
    const seen = st.maxSeen ? parseHlc(st.maxSeen) : null;
    const base = seen && seen.ms > now ? { ms: seen.ms, c: seen.c } : { ms: now, c: 0 };
    if (base.ms >= this.clock.snapshot().ms) return false;
    const clock = new HybridClock(st.deviceId, base, this.now);
    this.clock = clock;
    for (const key of this.pending) {
      const k = splitPendingKey(key);
      const e = k && ledgerGet(st.ledger, k.collection, k.id);
      if (k && e) ledgerSet(st.ledger, k.collection, k.id, [clock.tick(), e[1]]);
    }
    return true;
  }

  private alive(st: SyncStateData): boolean {
    return this.st === st && !this.future;
  }

  private persist(): void {
    const st = this.st;
    // 停掉以后（例如开发时 React 重挂载、换了一个新引擎）还没结束的那一轮不再写，免得拿旧状态盖掉新的
    if (!st || this.future || !this.clock || !this.started) return;
    st.clock = this.clock.snapshot();
    st.pending = [...this.pending];
    this.deps.state.save(st);
  }

  // ---------- 状态 ----------

  private setState(state: SyncState, message: string): void {
    const st = this.st;
    this.status.set((prev) => ({
      ...prev,
      state,
      message,
      lastSyncAt: st?.lastSyncAt ?? null,
      server: st?.server ?? null,
      account: st?.account ?? null,
      deviceName: st?.deviceName ?? null,
    }));
  }

  private refreshCounts(): void {
    const counts = countLocal(this.stores, this.knownHostCount);
    this.status.set((prev) => (sameCounts(prev.counts, counts) ? prev : { ...prev, counts }));
  }

  /** known_hosts 现有的行，按记录 id（平台用保险箱钥匙算）；不给 lines 就现读 */
  async knownHostSnapshot(lines?: string[]): Promise<Map<string, { line: string }>> {
    return knownHostSnapshot(lines ?? (await this.readKnownHostLines()), (l) => this.platform.knownHostIds(l));
  }

  /**
   * known_hosts 的全部行。读不出来（钥匙串拒绝访问等）抛 keychain 错误，这一轮按一般失败退避重试：
   * 当成空的话，每条指纹都会被当成删了，删除发到所有设备上
   */
  async readKnownHostLines(): Promise<string[]> {
    try {
      return await this.knownHosts.lines();
    } catch (e) {
      console.warn('[sync] 读取服务器指纹失败', e);
      throw new SyncError('keychain', reasonFor('keychain'));
    }
  }

  private async refreshKnownHostCount(): Promise<void> {
    try {
      this.knownHostCount = (await this.knownHosts.lines()).length;
    } catch {
      return;
    }
    this.refreshCounts();
  }

  // ---------- 发现本机改动 ----------

  private onStoreChange(name: StoreName): void {
    this.refreshCounts();
    let cleared = false;
    if (name === 'history' || name === 'recents') {
      const len = this.stores[name].get().length;
      const prev = this.prevLen[name];
      this.prevLen[name] = len;
      // 「清空」现在只是把数组清掉，挤出去不会清空，所以整份从有变成没有就是用户点了清空
      if (this.st && !this.future && !this.applying && prev > 0 && len === 0) {
        this.st.marks[name === 'history' ? 'history-cleared' : 'recents-cleared'] = this.now();
        cleared = true;
      }
    }
    if (!this.st || this.future) return;
    const cols = [...(this.byStore.get(name) ?? [])];
    if (cleared) cols.push(this.byName.get('meta')!);
    if (this.scanPlain(cols) || cleared) {
      this.persist();
      this.scheduleSoon();
    }
  }

  /** 前端数据的集合和账本比；有变化返回 true */
  private scanPlain(cols: PlainCollection[] = this.collections): boolean {
    const st = this.st;
    const clock = this.clock;
    if (!st || !clock) return false;
    const tick = () => clock.tick();
    let changed = false;
    for (const c of cols) {
      const digests = new Map<string, string>();
      for (const [id, v] of c.snapshot()) digests.set(id, digest(v));
      if (detectChanges(st.ledger, this.pending, c.name, digests, tick, c.tombstones).length) changed = true;
    }
    return changed;
  }

  /** 全部比一遍：前端数据、known_hosts、保险箱。每轮同步前都跑，防止漏掉通知（保险箱和 known_hosts 没有通知） */
  async scanAll(): Promise<void> {
    const st = this.st;
    if (!st || !this.clock || this.future) return;
    this.scanPlain();
    // 重建后重新登录的那一轮，先拉云端的机密和 known_hosts 回来再比
    const resync = st.secretsResync;
    const lines = await this.readKnownHostLines();
    const rawDigests = await this.platform.secretDigests();
    const secretDigests = Object.fromEntries(Object.entries(rawDigests).filter(([id]) => syncableSecret(id)));
    // 保险箱重建过时本机的机密和 known_hosts 都没了，比出来全是删除：先停下，绝不发这两样的墓碑。
    // 要在算指纹 id 之前查：钥匙没了时算 id 会报错，查出来的是“需重新登录”而不是一般的失败
    if (await this.vaultLooksReset({ secretCount: Object.keys(secretDigests).length, knownHostCount: lines.length })) {
      if (this.alive(st)) {
        st.vaultReset = true;
        this.persist();
      }
      throw new SyncError('vault_reset', VAULT_RESET_MESSAGE);
    }
    if (!this.alive(st)) return;
    const kh = await this.knownHostSnapshot(lines);
    if (!this.alive(st) || !this.clock) return;
    if (st.knownHostsRekey) await this.rekeyKnownHosts(st, kh);
    if (!this.alive(st) || !this.clock) return;
    const clock = this.clock;
    const tick = () => clock.tick();
    this.knownHostCount = kh.size;
    this.refreshCounts();
    const khDigests = new Map<string, string>();
    for (const [id, v] of kh) khDigests.set(id, digest(v));
    if (!resync) {
      detectChanges(st.ledger, this.pending, 'known-host', khDigests, tick, true);
      detectChanges(st.ledger, this.pending, 'secret', new Map(Object.entries(secretDigests)), tick, true);
    }
    this.persist();
  }

  /**
   * 第 1 版同步状态升上来后的第一次扫描：账本里的指纹账目从老 id 挪到新 id（docs/specs/sync.md「老 id 怎么迁移」第 3 步）。
   * 本机现有的每一行，老 id 的账目（时间戳、摘要）原样挪到新 id 名下，挪过来的标为待上传，让服务器上也有新 id 的那份；
   * 时间戳不变，别的设备在这之后的删除仍然比它新，不会因为升级被撤销。本机已经没有那一行的老账目丢掉，老 id 的待上传也去掉。
   * 已经是新 id 的账目（升上来以后又拉到的）留着，老账目只在它更新时才盖上去
   */
  private async rekeyKnownHosts(st: SyncStateData, kh: Map<string, { line: string }>): Promise<void> {
    const old = st.ledger['known-host'] ?? {};
    const legacyOf = new Map<string, string>();
    for (const [id, { line }] of kh) legacyOf.set(id, await legacyKnownHostId(line));
    if (!this.alive(st)) return;
    const book: Record<string, LedgerEntry> = {};
    for (const [id, e] of Object.entries(old)) if (!isLegacyKnownHostId(id)) book[id] = e;
    for (const [id, legacy] of legacyOf) {
      const e = old[legacy];
      if (!e || (book[id] && book[id][0] >= e[0])) continue;
      book[id] = e;
      if (e[1] !== null) this.pending.add(pendingKey('known-host', id));
    }
    for (const key of [...this.pending]) {
      const k = splitPendingKey(key);
      if (k && isLegacyKnownHost(k)) this.pending.delete(key);
    }
    st.ledger['known-host'] = book;
    st.knownHostsRekey = false;
    this.persist();
  }

  /**
   * 保险箱是不是重建过（或被清空）：
   * - 已经发现过、还没重新登录；
   * - 钥匙校验值和登录时记下的对不上（换了钥匙，或平台给的保险箱编号变了）；
   * - 兜底：账本里有机密（或 known_hosts），本机一条都没有了，而且登录令牌也不在保险箱里。
   *   令牌和它们存在同一个保险箱里，用户自己删光密码时令牌还在，所以不会把正常的删除当成重建。
   * 读不出来（钥匙串一时读不了、和平台通信出错）不算重建：抛错，这一轮按普通失败退避重试。
   * 误判成重建的代价很大（重新登录后本机的旧机密会盖掉云端更新的），只有真的对不上、或根本没有钥匙才算
   */
  async vaultLooksReset(found?: { secretCount: number; knownHostCount: number }): Promise<boolean> {
    const st = this.st;
    if (!st) return false;
    if (st.vaultReset) return true;
    let check: string | null;
    try {
      check = await this.platform.keyCheck();
    } catch (e) {
      console.warn('[sync] 读取保险箱钥匙校验值失败', e);
      throw new SyncError('keychain', reasonFor('keychain'));
    }
    if (check === null || check !== st.keyCheck) return true;
    const liveSecrets = liveCount(st.ledger.secret);
    const liveKnownHosts = liveCount(st.ledger['known-host']);
    if (!liveSecrets && !liveKnownHosts) return false;
    const counts = found ?? {
      secretCount: Object.keys(await this.platform.secretDigests()).filter(syncableSecret).length,
      knownHostCount: (await this.readKnownHostLines()).length,
    };
    const emptied = (liveSecrets > 0 && counts.secretCount === 0) || (liveKnownHosts > 0 && counts.knownHostCount === 0);
    if (!emptied) return false;
    let token: string | null;
    try {
      token = await this.secrets.get(SESSION_SECRET);
    } catch (e) {
      console.warn('[sync] 读取登录令牌失败', e);
      throw new SyncError('keychain', reasonFor('keychain'));
    }
    return token === null;
  }

  /** 记下见过的远端时间戳：拨上本机时钟，并留下最大的一个，拨回时钟时不拨到它以下 */
  private observe(st: SyncStateData, hlc: string): void {
    this.clock?.observe(hlc);
    if (!st.maxSeen || hlc > st.maxSeen) st.maxSeen = hlc;
  }

  /** 第一次登录在开启以后才写进本机的云端机密：写完重新取摘要记账 */
  async recordSecretsApplied(records: { id: string; hlc: string; deleted: boolean }[]): Promise<void> {
    const st = this.st;
    if (!st || !records.length) return;
    const digests = await this.platform.secretDigests();
    if (!this.alive(st)) return;
    for (const r of records) {
      this.observe(st, r.hlc);
      ledgerSet(st.ledger, 'secret', r.id, [r.hlc, r.deleted ? null : (digests[r.id] ?? null)]);
      this.pending.delete(pendingKey('secret', r.id));
    }
    this.persist();
  }

  /** 待上传里现有的条数（墓碑、回收站里的不算），给完成框用。exclude 里的待上传键不算（比如从云端老 id 换算来、只是换个 id 重传的） */
  pendingCounts(exclude?: ReadonlySet<string>): SyncCounts {
    const counts = emptyCounts();
    const snaps = new Map<string, Map<string, unknown>>();
    for (const key of this.pending) {
      if (exclude?.has(key) || this.oversized.has(key)) continue;
      const k = splitPendingKey(key);
      if (!k) continue;
      const field = countField(k.collection);
      const entry = this.st && ledgerGet(this.st.ledger, k.collection, k.id);
      if (!field || !entry || entry[1] === null) continue;
      const col = this.byName.get(k.collection);
      if (col) {
        let snap = snaps.get(col.name);
        if (!snap) snaps.set(col.name, (snap = col.snapshot()));
        if (!isLive(snap.get(k.id))) continue;
      }
      counts[field]++;
    }
    return counts;
  }

  // ---------- 一轮同步 ----------

  /**
   * 立即同步一轮；正在同步时等这一轮结束。出错不抛，看状态。
   * retryUndecryptable：用户单击「重试」时，把解不开的那几条从服务器上重拉一遍再试
   */
  syncNow(opts: { retryUndecryptable?: boolean } = {}): Promise<void> {
    return this.round(true, opts.retryUndecryptable === true);
  }

  private round(manual: boolean, retry = false): Promise<void> {
    if (this.running) return this.running;
    const p = this.runRound(manual, retry).finally(() => {
      if (this.running === p) this.running = null;
    });
    this.running = p;
    return p;
  }

  private async runRound(manual: boolean, retry: boolean): Promise<void> {
    const st = this.st;
    if (!st || this.future || this.reloginNeeded || this.exclusive) return;
    if (!this.token && !this.tokenUnread) return;
    this.clearTimer();
    if (!this.online()) {
      this.setState('offline', '网络未连接');
      this.schedule(INTERVAL_MS);
      return;
    }
    this.lastRoundAt = this.now();
    // 后台每 30 秒一轮时不把「已同步」闪成「正在同步…」
    if (manual || this.status.get().state !== 'ok') this.setState('syncing', '');
    try {
      if (!this.token && !(await this.readToken(st))) return;
      await this.scanAll();
      if (!this.alive(st)) return;
      // 推送被拒（例如云端空间已满）不耽误拉取，别的设备的修改照样拿下来，最后再报推送的错。
      // 连不上、令牌失效时拉取也一样不行，直接报
      let pushError: unknown = null;
      try {
        await this.push(st);
      } catch (e) {
        if (!this.alive(st) || classify(e) !== 'error') throw e;
        pushError = e;
      }
      // 重试解不开的：游标退到其中最小的序号前面重拉。重拉完还没见到的，已经从服务器上没了，不用再提示
      const retrying = retry && Object.keys(st.undecryptable).length > 0;
      const seen = retrying ? new Set<string>() : undefined;
      if (retrying) {
        const from = Math.min(...Object.values(st.undecryptable).map((u) => u.seq)) - 1;
        st.cursor = Math.max(0, Math.min(st.cursor, from));
      }
      const rewound = await this.pullAll(st, seen);
      if (!this.alive(st)) return;
      if (seen) {
        for (const key of Object.keys(st.undecryptable)) if (!seen.has(key)) delete st.undecryptable[key];
        this.persist();
      }
      let resynced = false;
      if (st.secretsResync) {
        // 云端的机密拉回来了，现在才比本机的：云端没有的才上传
        st.secretsResync = false;
        this.persist();
        await this.scanAll();
        resynced = true;
      }
      if (pushError) throw pushError;
      if (rewound || resynced) await this.push(st);
      if (!this.alive(st)) return;
      st.lastSyncAt = this.now();
      this.persist();
      this.failures = 0;
      const oversized = this.hasOversized(st);
      if (this.hasUndecryptable(st)) this.setState('error', reasonFor('decrypt'));
      else if (oversized) this.setState('error', reasonFor('too_large'));
      else this.setState('ok', '');
      this.schedule(this.hasPushable() ? DEBOUNCE_MS : INTERVAL_MS);
    } catch (e) {
      if (!this.alive(st)) return;
      this.persist();
      const kind = classify(e);
      if (kind === 'relogin') {
        this.markRelogin(e instanceof SyncError && e.code === 'vault_reset' ? VAULT_RESET_MESSAGE : '');
        return;
      }
      if (kind === 'error') console.warn('[sync] 同步失败', e);
      this.failures++;
      const reason = await this.failureReason(e);
      if (!this.alive(st) || this.reloginNeeded) return;
      this.setState(kind, reason);
      this.schedule(this.backoff());
    }
  }

  /** 状态栏的原因。云端空间已满时再问一次服务器，补上已用和上限；问不到就只写空间已满 */
  private async failureReason(e: unknown): Promise<string> {
    const reason = statusReason(e);
    if (!(e instanceof SyncError && e.code === 'quota_exceeded') || !this.token) return reason;
    const info = await this.client().account().catch(() => null);
    if (!info?.quotaBytes) return reason;
    return quotaReason(info.usedBytes, info.quotaBytes);
  }

  /** 过大、传不上去的还有没有（内容改了、删了、被远端的盖掉了的不算，顺手去掉） */
  private hasOversized(st: SyncStateData): boolean {
    for (const [key, hlc] of this.oversized) {
      const k = splitPendingKey(key);
      const entry = k && ledgerGet(st.ledger, k.collection, k.id);
      if (this.pending.has(key) && entry && entry[0] === hlc) return true;
      this.oversized.delete(key);
    }
    return false;
  }

  /** 待上传里有没有这一轮之后还能推的（过大、内容没变的不算），有就 1.5 秒后再来一轮 */
  private hasPushable(): boolean {
    for (const key of this.pending) if (!this.oversized.has(key)) return true;
    return false;
  }

  /** 推送；服务器说时间太快、而存下的时钟确实比现在快时，拨回时钟重推一次 */
  private async push(st: SyncStateData): Promise<void> {
    try {
      await this.pushPending(st);
    } catch (e) {
      if (!(e instanceof SyncError && e.code === 'clock_skew' && this.alive(st) && this.fixClockIfAhead())) throw e;
      this.persist();
      await this.pushPending(st);
    }
  }

  private async pushPending(st: SyncStateData): Promise<void> {
    // 每批推完都会从待上传里去掉；推的过程中又改了的会再推一次。上限只是防万一
    for (let guard = 0; guard < 10_000 && this.alive(st); guard++) {
      const batch = await this.buildBatch(st);
      if (!batch.length || !this.alive(st)) return;
      const results = await this.client().push(batch.map((b) => b.wire));
      if (!this.alive(st)) return;
      results.forEach((r, i) => {
        const w = batch[i]!.wire;
        const key = pendingKey(w.collection, w.id);
        // stale：服务器上已有更新的，拉取时会拿回来。推的时候本机又改了（账本时间戳变了）就留着下次推
        const entry = ledgerGet(st.ledger, w.collection, w.id);
        if (!entry || entry[0] === w.hlc) this.pending.delete(key);
        this.oversized.delete(key);
        // 服务器收下了本机的这一版，云端那条解不开的就被盖掉了
        if (r.status === 'ok') this.clearUndecryptable(st, w.collection, w.id);
      });
      this.persist();
    }
  }

  /** 取一批待上传的、加密好。普通记录在同一个同步段里读内容和账本，保证内容和时间戳对得上 */
  private async buildBatch(st: SyncStateData): Promise<{ wire: WireRecord }[]> {
    this.scanPlain();
    const order = (c: string) => (COLLECTIONS as readonly string[]).indexOf(c);
    const keys = [...this.pending]
      .map((key) => ({ key, k: splitPendingKey(key) }))
      .sort((a, b) => order(a.k?.collection ?? '') - order(b.k?.collection ?? ''));
    const snaps = new Map<string, Map<string, unknown>>();
    type Item = { collection: string; id: string; hlc: string; deleted: boolean; plain: string | null };
    const items: Item[] = [];
    for (const { key, k } of keys) {
      if (items.length >= PUSH_BATCH) break;
      const entry = k && isCollection(k.collection) ? ledgerGet(st.ledger, k.collection, k.id) : undefined;
      if (!k || !entry) {
        this.pending.delete(key);
        continue;
      }
      // 上次加密后过大、内容没再改过的，不再加密重试
      if (this.oversized.get(key) === entry[0]) continue;
      const [hlc, d] = entry;
      const deleted = d === null;
      let plain: string | null = deleted ? '' : null;
      const col = this.byName.get(k.collection);
      if (!deleted && col) {
        let snap = snaps.get(col.name);
        if (!snap) snaps.set(col.name, (snap = col.snapshot()));
        const v = snap.get(k.id);
        // 刚扫描过，普通记录不会对不上；万一对不上就留到下一轮
        if (v === undefined) continue;
        plain = JSON.stringify(v);
      }
      items.push({ collection: k.collection, id: k.id, hlc, deleted, plain });
    }
    if (!items.length) return [];

    // known_hosts、机密不在前端，异步读；读的时候已经没了就改成墓碑
    const toTombstone = (it: Item) => {
      const e = ledgerGet(st.ledger, it.collection, it.id);
      if (!e || e[0] !== it.hlc || !this.clock) return;
      it.hlc = this.clock.tick();
      it.deleted = true;
      it.plain = '';
      ledgerSet(st.ledger, it.collection, it.id, [it.hlc, null]);
    };
    if (items.some((it) => it.collection === 'known-host' && it.plain === null)) {
      const kh = await this.knownHostSnapshot();
      for (const it of items) {
        if (it.collection !== 'known-host' || it.plain !== null) continue;
        const v = kh.get(it.id);
        if (v) it.plain = JSON.stringify(v);
        else toTombstone(it);
      }
    }
    // 机密（含墓碑）一律经保险箱加密，平台的 seal 不收 secret 集合
    const sealedSecrets = new Map<Item, string>();
    for (const it of items) {
      if (it.collection !== 'secret') continue;
      let data = it.deleted ? null : await this.platform.sealSecret(it.id, aadFor(st.account, 'secret', it.id, it.hlc, false));
      if (!it.deleted && data === null) toTombstone(it);
      if (it.deleted) data = await this.platform.sealSecret(it.id, aadFor(st.account, 'secret', it.id, it.hlc, true));
      if (data !== null) sealedSecrets.set(it, data);
    }
    if (!this.alive(st)) return [];
    const plainItems = items.filter((it) => it.collection !== 'secret' && it.plain !== null);
    const sealed = plainItems.length
      ? await this.platform.seal(plainItems.map((it) => ({ aad: aadFor(st.account, it.collection, it.id, it.hlc, it.deleted), plain: it.plain! })))
      : [];
    const dataOf = new Map<Item, string>(sealedSecrets);
    plainItems.forEach((it, i) => dataOf.set(it, sealed[i]!));

    const out: { wire: WireRecord }[] = [];
    let bytes = 0;
    for (const it of items) {
      const data = dataOf.get(it);
      if (data === undefined) continue;
      if (data.length > MAX_DATA) {
        // 服务器收不下：留在待上传里（重启后照样知道它没传上去），内容改了再试
        this.oversized.set(pendingKey(it.collection, it.id), it.hlc);
        continue;
      }
      bytes += data.length + it.id.length + 120;
      if (out.length && bytes > MAX_BODY) break;
      out.push({ wire: { collection: it.collection, id: it.id, hlc: it.hlc, deleted: it.deleted, data } });
    }
    return out;
  }

  /** 拉 since=游标 直到 more=false。服务器序号比游标小（恢复过备份）就从 0 重拉，返回 true。seen 收集拉到的每条的待上传键 */
  private async pullAll(st: SyncStateData, seen?: Set<string>): Promise<boolean> {
    const client = this.client();
    let rewound = false;
    for (let guard = 0; guard < 100_000; guard++) {
      const res = await client.pull(st.cursor, PULL_LIMIT);
      if (!this.alive(st)) return rewound;
      if (res.seq < st.cursor && !rewound) {
        // 服务器倒回去了：游标归零重拉，账本照常按时间戳判断，旧版本会被拒收。
        // 本机账本里有的都重新推一遍，补上服务器丢掉的那部分
        rewound = true;
        st.cursor = 0;
        for (const [collection, book] of Object.entries(st.ledger)) {
          for (const id of Object.keys(book)) this.pending.add(pendingKey(collection, id));
        }
        this.persist();
        continue;
      }
      if (seen) for (const r of res.records) if (r.collection) seen.add(pendingKey(r.collection, r.id));
      await this.applyRemote(st, res.records);
      if (!this.alive(st)) return rewound;
      const last = res.records[res.records.length - 1];
      if (last) st.cursor = Math.max(st.cursor, last.seq);
      this.persist();
      if (!res.more || !res.records.length) break;
    }
    return rewound;
  }

  /**
   * 应用一页远端记录：比账本新的才要；每个集合先更新账本再写数据，写入触发的改动发现看到的摘要就是一致的。
   * 中间要等解密、等保险箱，这期间本机可能改了同一条：写之前先把本机的改动记进账本，再按时间戳比一次，
   * 远端的不比本机新就不写（本机的留着、照常上传）
   */
  async applyRemote(st: SyncStateData, records: PulledRecord[]): Promise<void> {
    const fresh: PulledRecord[] = [];
    const secretsIn: PulledRecord[] = [];
    const legacyKnownHosts: PulledRecord[] = [];
    for (const r of records) {
      // 不认识的集合是更新版本加的，跳过；游标照常往前走
      if (!r.collection || !isCollection(r.collection)) continue;
      if (r.collection === 'secret' && !syncableSecret(r.id)) continue;
      // 老 id 的指纹（老版本写的）：换算成新 id 再比，见下
      if (isLegacyKnownHost(r)) {
        legacyKnownHosts.push(r);
        continue;
      }
      if (!isNewer(st.ledger, r.collection, r.id, r.hlc)) continue;
      (r.collection === 'secret' ? secretsIn : fresh).push(r);
    }
    const values = await decodeRecords(this.platform, st.account, fresh, this.byName);
    if (!this.alive(st)) return;
    // 前端数据改了会立刻记账（onStoreChange），这里再扫一遍兜底，然后按时间戳重新比
    const names = new Set(fresh.map((r) => r.collection));
    this.scanPlain(this.collections.filter((c) => names.has(c.name)));

    const grouped = new Map<string, { r: PulledRecord; value: unknown }[]>();
    fresh.forEach((r, i) => {
      const v = values[i];
      if (v === 'skip') return;
      if (r.collection !== 'known-host' && !isNewer(st.ledger, r.collection, r.id, r.hlc)) return;
      if (v === null) {
        this.noteUndecryptable(st, r);
        return;
      }
      this.clearUndecryptable(st, r.collection, r.id, r.hlc);
      const list = grouped.get(r.collection) ?? [];
      list.push({ r, value: r.deleted ? null : v });
      grouped.set(r.collection, list);
    });

    // 水位线（meta）先应用，同一页里早于它的历史就不写了
    const knownHostItems: { r: PulledRecord; value: unknown }[] = [];
    this.applying = true;
    try {
      for (const name of ['meta', 'folder', 'key', 'server', 'snippet', 'history', 'recent', 'known-host']) {
        const items = grouped.get(name);
        if (!items) continue;
        // known_hosts 不在前端，写成功了才记账（见下）
        if (name === 'known-host') {
          knownHostItems.push(...items);
          continue;
        }
        const changes = new Map<string, unknown | null>();
        for (const { r, value } of items) {
          if (value !== null && belowMark(name, value, st.marks)) continue;
          this.observe(st, r.hlc);
          ledgerSet(st.ledger, name, r.id, [r.hlc, value === null ? null : digest(value)]);
          this.pending.delete(pendingKey(name, r.id));
          changes.set(r.id, value);
        }
        if (changes.size) this.byName.get(name)!.write(changes);
      }
    } finally {
      this.applying = false;
    }
    // 前端数据和账本一起落盘，再去等保险箱的写入；那边失败时游标不往前走，下一轮重拉这一页
    this.persist();

    // 老版本写的老 id 指纹换算成新 id，和新 id 的一起按时间戳比；换算来的服务器上还没有新 id 的那份，标为待上传
    let aliased: AliasedKnownHost[] = [];
    if (legacyKnownHosts.length) {
      const res = await aliasLegacyKnownHosts(this.platform, st.account, legacyKnownHosts, await this.readKnownHostLines());
      if (!this.alive(st)) return;
      const bad = new Set(res.bad);
      for (const r of legacyKnownHosts) {
        if (bad.has(r)) this.noteUndecryptable(st, r);
        else this.clearUndecryptable(st, r.collection, r.id, r.hlc);
      }
      aliased = res.aliased.filter((a) => isNewer(st.ledger, 'known-host', a.record.id, a.record.hlc));
    }
    if (knownHostItems.length || aliased.length) {
      const byId = new Map<string, { r: PulledRecord; value: unknown; alias: boolean }>();
      for (const it of knownHostItems) byId.set(it.r.id, { ...it, alias: false });
      for (const a of aliased) {
        const prev = byId.get(a.record.id);
        if (!prev || a.record.hlc > prev.r.hlc) byId.set(a.record.id, { r: a.record, value: a.value, alias: true });
      }
      const current = await this.knownHostSnapshot();
      if (!this.alive(st)) return;
      let items: { r: PulledRecord; value: unknown; alias: boolean }[];
      if (st.secretsResync) {
        // 保险箱重建后的那次重拉：本机已有的是重建后存的，不让云端的覆盖或删掉，留给之后的比较推上去
        items = [...byId.values()].filter(({ r }) => !current.has(r.id));
      } else {
        const now = new Map([...current].map(([id, v]) => [id, digest(v)]));
        const skip = this.catchUpLocal(st, 'known-host', byId.keys(), now);
        items = [...byId.values()].filter(({ r }) => !skip.has(r.id) && isNewer(st.ledger, 'known-host', r.id, r.hlc));
      }
      const changes = new Map<string, { line: string } | null>();
      for (const { r, value } of items) changes.set(r.id, value as { line: string } | null);
      await writeKnownHosts(this.knownHosts, changes, current);
      if (!this.alive(st)) return;
      for (const { r, value, alias } of items) {
        this.observe(st, r.hlc);
        ledgerSet(st.ledger, 'known-host', r.id, [r.hlc, value === null ? null : digest(value)]);
        if (alias) this.pending.add(pendingKey('known-host', r.id));
        else this.pending.delete(pendingKey('known-host', r.id));
      }
      this.persist();
      void this.refreshKnownHostCount();
    }

    // 机密：解密后直接写进保险箱。摘要由平台算（对原文的带钥匙哈希），写完重新取，不自己算
    const applied: PulledRecord[] = [];
    if (secretsIn.length) {
      const existing = await this.platform.secretDigests();
      if (!this.alive(st)) return;
      // 同上：重建后本机已有的机密不碰，只补本机没有的
      const skip = st.secretsResync
        ? new Set(Object.keys(existing))
        : this.catchUpLocal(st, 'secret', secretsIn.map((r) => r.id), new Map(Object.entries(existing)));
      for (let i = secretsIn.length - 1; i >= 0; i--) {
        const r = secretsIn[i]!;
        if (skip.has(r.id) || !isNewer(st.ledger, 'secret', r.id, r.hlc)) secretsIn.splice(i, 1);
      }
    }
    for (const r of secretsIn) {
      const ok = await this.platform.openSecret(r.id, aadFor(st.account, 'secret', r.id, r.hlc, r.deleted), r.data);
      if (ok) {
        applied.push(r);
        this.clearUndecryptable(st, 'secret', r.id, r.hlc);
      } else this.noteUndecryptable(st, r);
    }
    if (applied.length) {
      const digests = await this.platform.secretDigests();
      if (!this.alive(st)) return;
      for (const r of applied) {
        this.observe(st, r.hlc);
        ledgerSet(st.ledger, 'secret', r.id, [r.hlc, r.deleted ? null : (digests[r.id] ?? null)]);
        this.pending.delete(pendingKey('secret', r.id));
      }
      this.persist();
    }
  }

  /**
   * 远端要写进 known_hosts、保险箱的这几条，本机在这一轮扫描以后又改过没有（这两样没有改动通知，只在每轮开头比一遍）。
   * 新增或改过的现在记新时间戳、标为待上传，之后照常按时间戳和远端的比；本机删掉了的返回出来，这次不写远端的，
   * 留给下一轮扫描记成删除（那里先查保险箱是不是重建过，不会把重建当成删除发出去）
   */
  private catchUpLocal(st: SyncStateData, collection: 'known-host' | 'secret', ids: Iterable<string>, current: Map<string, string>): Set<string> {
    const skip = new Set<string>();
    const clock = this.clock;
    if (!clock) return skip;
    for (const id of ids) {
      const entry = ledgerGet(st.ledger, collection, id);
      const d = current.get(id);
      if (d === undefined) {
        if (entry && entry[1] !== null) skip.add(id);
        continue;
      }
      if (entry && entry[1] === d) continue;
      ledgerSet(st.ledger, collection, id, [clock.tick(), d]);
      this.pending.add(pendingKey(collection, id));
    }
    return skip;
  }

  // ---------- 云端数据：查看、覆盖（docs/specs/sync-admin.md「三个操作」） ----------

  /**
   * 独占执行：等正在进行的那一轮结束，期间不开始新的一轮；做完照常同步。
   * 出错照常抛，令牌失效时顺便把状态改成「需重新登录」
   */
  async exclusively<T>(fn: (st: SyncStateData) => Promise<T>): Promise<T> {
    // 已有一件在做（例如读取还没完又点了刷新、关了又马上打开）：排在它后面，不报错
    const prev = this.exclusiveTail;
    let release!: () => void;
    const mine = new Promise<void>((resolve) => (release = resolve));
    this.exclusiveTail = prev.then(() => mine);
    await prev;
    try {
      return await this.runExclusive(fn);
    } finally {
      release();
    }
  }

  private async runExclusive<T>(fn: (st: SyncStateData) => Promise<T>): Promise<T> {
    const st = this.st;
    if (!st || this.future) throw new SyncError('state', '尚未开启云同步');
    if (this.tokenUnreadable) throw new SyncError('keychain', reasonFor('keychain'));
    if (this.reloginNeeded || !this.token) throw new SyncError('unauthorized', reasonFor('unauthorized'));
    this.exclusive = true;
    this.clearTimer();
    try {
      if (this.running) await this.running.catch(() => {});
      if (!this.alive(st)) throw new SyncError('state', '尚未开启云同步');
      return await fn(st);
    } catch (e) {
      if (this.alive(st)) {
        this.persist();
        const kind = classify(e);
        if (kind === 'relogin') {
          this.exclusive = false;
          this.markRelogin(e instanceof SyncError && e.code === 'vault_reset' ? VAULT_RESET_MESSAGE : '');
        } else if (this.status.get().state === 'syncing') {
          this.setState(kind, statusReason(e));
        }
      }
      throw e;
    } finally {
      this.exclusive = false;
      if (this.alive(st) && !this.reloginNeeded) this.schedule(this.hasPushable() ? DEBOUNCE_MS : INTERVAL_MS);
    }
  }

  /** 从头拉一遍云端的全部记录（只在内存里，不写本机、不动游标）；同一条只留序号最大的 */
  private async fetchAllRemote(onProgress?: (read: number) => void): Promise<{ records: PulledRecord[]; seq: number }> {
    const client = this.client();
    const byKey = new Map<string, PulledRecord>();
    let since = 0;
    let seq = 0;
    for (let guard = 0; guard < 100_000; guard++) {
      const res = await client.pull(since, PULL_LIMIT);
      for (const r of res.records) {
        if (!r.collection || !isCollection(r.collection)) continue;
        if (r.collection === 'secret' && !syncableSecret(r.id)) continue;
        byKey.set(pendingKey(r.collection, r.id), r);
      }
      onProgress?.(byKey.size);
      seq = res.seq;
      const last = res.records[res.records.length - 1];
      if (last) since = Math.max(since, last.seq);
      if (!res.more || !res.records.length) break;
    }
    return { records: [...byKey.values()], seq };
  }

  /**
   * 云端和本机逐条对照的原始材料：先 scanAll 让账本跟上本机，再拉云端全部记录。
   * decode 为 false 时不解密（覆盖云端只要 id、时间戳和是否墓碑）
   */
  private async compareEntries(
    st: SyncStateData,
    opts: { decode: boolean; onProgress?: (read: number) => void },
  ): Promise<{ entries: CompareEntry[]; remote: PulledRecord[]; seq: number }> {
    await this.scanAll();
    if (!this.alive(st)) throw new SyncError('state', '尚未开启云同步');
    const fetched = await this.fetchAllRemote(opts.onProgress);
    const { seq } = fetched;
    if (!this.alive(st)) throw new SyncError('state', '尚未开启云同步');
    // 老 id 的服务器指纹（docs/specs/sync.md「老 id 怎么迁移」）不直接用：换算成新 id。
    // 云端已有同一行的新 id 记录、而且不比它旧时，以新 id 的为准。换算出来的记录不带密文（aliased），内容另给
    const records = fetched.records.filter((r) => !isLegacyKnownHost(r));
    const aliased = new Map<PulledRecord, { line: string } | null>();
    const legacy = fetched.records.filter(isLegacyKnownHost);
    if (legacy.length) {
      const { aliased: list } = await aliasLegacyKnownHosts(this.platform, st.account, legacy, await this.readKnownHostLines());
      if (!this.alive(st)) throw new SyncError('state', '尚未开启云同步');
      for (const a of list) {
        const i = records.findIndex((r) => r.collection === 'known-host' && r.id === a.record.id);
        if (i >= 0 && records[i]!.hlc >= a.record.hlc) continue;
        if (i >= 0) records.splice(i, 1);
        records.push(a.record);
        aliased.set(a.record, a.value);
      }
    }
    const plain = records.filter((r) => r.collection !== 'secret' && !r.deleted && !aliased.has(r));
    const values = opts.decode ? await decodeRecords(this.platform, st.account, plain, this.byName) : [];
    const decoded = new Map<PulledRecord, unknown | null | 'skip'>();
    plain.forEach((r, i) => decoded.set(r, opts.decode ? values[i] : undefined));
    for (const [r, v] of aliased) decoded.set(r, v ?? undefined);

    const entries = new Map<string, CompareEntry>();
    const entryFor = (collection: string, id: string): CompareEntry => {
      const k = pendingKey(collection, id);
      let e = entries.get(k);
      if (!e) {
        const book = ledgerGet(st.ledger, collection, id);
        e = { collection, id, cloud: null, local: null, ledger: book ? [book[0], book[1]] : null, pending: this.pending.has(k) };
        entries.set(k, e);
      }
      return e;
    };
    for (const r of records) {
      const v = decoded.get(r);
      if (v === 'skip') continue;
      entryFor(r.collection, r.id).cloud = { hlc: r.hlc, deleted: r.deleted, value: v ?? undefined, undecryptable: v === null };
    }
    for (const c of this.collections) {
      for (const [id, value] of c.snapshot()) entryFor(c.name, id).local = { value };
    }
    for (const [id, value] of await this.knownHostSnapshot()) entryFor('known-host', id).local = { value };
    for (const id of Object.keys(await this.platform.secretDigests())) {
      if (syncableSecret(id)) entryFor('secret', id).local = {};
    }
    return { entries: [...entries.values()], remote: records, seq };
  }

  /** 查看云端数据：对照材料，外加读取时用的设备名单由调用方另取 */
  cloudSnapshot(onProgress?: (read: number) => void): Promise<CompareEntry[]> {
    return this.exclusively(async (st) => (await this.compareEntries(st, { decode: true, onProgress })).entries);
  }

  /**
   * 以云端为准覆盖本机：每个参与的集合改成和云端完全一样，账本记成云端的时间戳，待上传清空，游标设成服务器当前序号。
   * 历史命令、最近连接不参与。返回覆盖前的对照材料（调用方据此算更新、新增、删除了几项）
   */
  overwriteLocal(): Promise<CompareEntry[]> {
    return this.exclusively(async (st) => {
      const { entries, remote, seq } = await this.compareEntries(st, { decode: true });
      const byKey = new Map(entries.map((e) => [pendingKey(e.collection, e.id), e]));
      const remoteOf = (collection: string) => remote.filter((r) => r.collection === collection);
      const takeLedger = (collection: string, id: string, entry: [string, string | null] | null) => {
        if (entry) ledgerSet(st.ledger, collection, id, entry);
        else ledgerDelete(st.ledger, collection, id);
        this.pending.delete(pendingKey(collection, id));
      };
      // 解不开的照这次读到的整个云端重新记（游标会跳到最新，没记下的以后就拉不到了）；机密的在下面解密时记
      st.undecryptable = {};
      for (const r of remote) if (byKey.get(pendingKey(r.collection, r.id))?.cloud?.undecryptable) this.noteUndecryptable(st, r);

      // 前端数据：先改账本再写，写入触发的改动发现看到的摘要就是一致的
      this.applying = true;
      try {
        for (const col of this.collections) {
          if (!OVERWRITE_COLLECTIONS.has(col.name)) continue;
          const changes = new Map<string, unknown | null>();
          const seen = new Set<string>();
          for (const r of remoteOf(col.name)) {
            const e = byKey.get(pendingKey(r.collection, r.id));
            if (!e?.cloud) continue;
            // 解不开的留着本机的不动，照常报「部分数据无法解密」
            if (!r.deleted && e.cloud.value === undefined) {
              seen.add(r.id);
              continue;
            }
            seen.add(r.id);
            this.observe(st, r.hlc);
            if (r.deleted) {
              takeLedger(col.name, r.id, [r.hlc, null]);
              if (e.local) changes.set(r.id, null);
            } else {
              takeLedger(col.name, r.id, [r.hlc, digest(e.cloud.value)]);
              changes.set(r.id, e.cloud.value);
            }
          }
          // 云端没有的：从本机删掉，账本里也删掉（不发墓碑）。分类清单、水位线只取云端的，不删本机的
          if (col.name !== 'meta') {
            for (const id of col.snapshot().keys()) {
              if (seen.has(id)) continue;
              takeLedger(col.name, id, null);
              changes.set(id, null);
            }
            for (const id of Object.keys(st.ledger[col.name] ?? {})) if (!seen.has(id)) takeLedger(col.name, id, null);
          }
          if (changes.size) col.write(changes);
        }
      } finally {
        this.applying = false;
      }
      this.persist();

      // known_hosts
      const khCurrent = await this.knownHostSnapshot();
      const khChanges = new Map<string, { line: string } | null>();
      const khSeen = new Set<string>();
      const khLedger: [string, [string, string | null] | null][] = [];
      for (const r of remoteOf('known-host')) {
        const e = byKey.get(pendingKey(r.collection, r.id));
        if (!e?.cloud) continue;
        khSeen.add(r.id);
        if (!r.deleted && e.cloud.value === undefined) continue;
        // 从老 id 换算来的（不带密文）：云端还没有这一行的新 id 记录，账本里不记，下一轮扫描时按新 id 传上去
        const fromLegacy = r.data === '';
        if (r.deleted) {
          if (khCurrent.has(r.id)) khChanges.set(r.id, null);
          khLedger.push([r.id, fromLegacy ? null : [r.hlc, null]]);
        } else {
          khChanges.set(r.id, e.cloud.value as { line: string });
          khLedger.push([r.id, fromLegacy ? null : [r.hlc, digest(e.cloud.value)]]);
        }
        this.observe(st, r.hlc);
      }
      for (const id of khCurrent.keys()) {
        if (khSeen.has(id)) continue;
        khChanges.set(id, null);
        khLedger.push([id, null]);
      }
      for (const id of Object.keys(st.ledger['known-host'] ?? {})) if (!khSeen.has(id)) khLedger.push([id, null]);
      await writeKnownHosts(this.knownHosts, khChanges, khCurrent);
      if (!this.alive(st)) throw new SyncError('state', '尚未开启云同步');
      for (const [id, entry] of khLedger) takeLedger('known-host', id, entry);
      this.persist();
      void this.refreshKnownHostCount();

      // 机密：云端有的解密写进保险箱（墓碑就删掉），本机有、云端没有的删掉
      const localSecrets = Object.keys(await this.platform.secretDigests()).filter(syncableSecret);
      const applied: PulledRecord[] = [];
      const secretSeen = new Set<string>();
      for (const r of remoteOf('secret')) {
        secretSeen.add(r.id);
        if (r.deleted && !localSecrets.includes(r.id)) {
          applied.push(r);
          continue;
        }
        const ok = await this.platform.openSecret(r.id, aadFor(st.account, 'secret', r.id, r.hlc, r.deleted), r.data);
        if (ok) applied.push(r);
        else this.noteUndecryptable(st, r);
      }
      const dropped: string[] = [];
      for (const id of localSecrets) {
        if (secretSeen.has(id)) continue;
        await this.secrets.remove(id);
        dropped.push(id);
      }
      const digests = await this.platform.secretDigests();
      if (!this.alive(st)) throw new SyncError('state', '尚未开启云同步');
      for (const r of applied) {
        this.observe(st, r.hlc);
        takeLedger('secret', r.id, [r.hlc, r.deleted ? null : (digests[r.id] ?? null)]);
      }
      for (const id of dropped) takeLedger('secret', id, null);
      for (const id of Object.keys(st.ledger.secret ?? {})) if (!secretSeen.has(id)) takeLedger('secret', id, null);

      st.cursor = Math.max(st.cursor, seq);
      st.lastSyncAt = this.now();
      this.persist();
      this.refreshCounts();
      const undecryptable = this.hasUndecryptable(st);
      this.setState(undecryptable ? 'error' : 'ok', undecryptable ? reasonFor('decrypt') : '');
      return entries;
    });
  }

  /**
   * 以本机为准覆盖云端：本机现有的每一条都取新时间戳、标为待上传；云端现有而本机没有的记成墓碑、标为待上传；然后推送。
   * 历史命令、最近连接不参与。返回覆盖前的对照材料
   */
  overwriteCloud(): Promise<CompareEntry[]> {
    return this.exclusively(async (st) => {
      const { entries } = await this.compareEntries(st, { decode: false });
      const clock = this.clock;
      if (!clock) throw new SyncError('state', '尚未开启云同步');
      for (const e of entries) {
        if (!OVERWRITE_COLLECTIONS.has(e.collection)) continue;
        const book = ledgerGet(st.ledger, e.collection, e.id);
        if (e.local && book && book[1] !== null) {
          ledgerSet(st.ledger, e.collection, e.id, [clock.tick(), book[1]]);
          this.pending.add(pendingKey(e.collection, e.id));
        } else if (!e.local && e.cloud && !e.cloud.deleted) {
          ledgerSet(st.ledger, e.collection, e.id, [clock.tick(), null]);
          this.pending.add(pendingKey(e.collection, e.id));
        }
      }
      this.persist();
      this.setState('syncing', '');
      await this.push(st);
      if (!this.alive(st)) throw new SyncError('state', '尚未开启云同步');
      // 推完拉一遍，把游标带到最新（拉回来的是自己刚推的，账本里已有，不会再写）
      await this.pullAll(st);
      st.lastSyncAt = this.now();
      this.persist();
      const oversized = this.hasOversized(st);
      const undecryptable = this.hasUndecryptable(st);
      this.setState(undecryptable || oversized ? 'error' : 'ok', undecryptable ? reasonFor('decrypt') : oversized ? reasonFor('too_large') : '');
      return entries;
    });
  }

  // ---------- 调度 ----------

  private clearTimer(): void {
    if (this.timer !== null) this.timers.clear(this.timer);
    this.timer = null;
    this.timerAt = Infinity;
  }

  private schedule(ms: number): void {
    this.clearTimer();
    if (!this.started || !this.st || this.future || this.reloginNeeded || this.exclusive) return;
    this.timerAt = this.now() + ms;
    this.timer = this.timers.set(() => {
      this.timer = null;
      this.timerAt = Infinity;
      void this.round(false);
    }, ms);
  }

  /** 本机改了：1.5 秒后推一次。出错退避期间不提前，正在同步时这一轮结束后看待上传再排 */
  private scheduleSoon(): void {
    if (!this.started || !this.st || this.reloginNeeded || this.failures > 0 || this.running) return;
    if (this.timerAt - this.now() > DEBOUNCE_MS) this.schedule(DEBOUNCE_MS);
  }

  /** 窗口回到前台、网络恢复：立刻一轮 */
  wake(reason: 'focus' | 'online'): void {
    if (!this.started || !this.st || this.reloginNeeded || this.future || this.running || this.exclusive) return;
    if (reason === 'focus' && this.now() - this.lastRoundAt < FOCUS_THROTTLE_MS) return;
    this.schedule(0);
  }
}

/** 云端空间已满时的原因，带上服务器给的已用和上限 */
export function quotaReason(usedBytes: number, quotaBytes: number): string {
  return `云端空间已满（${formatUsage(usedBytes, quotaBytes)}），请在同步服务的管理后台提高空间上限`;
}

function liveCount(book: Record<string, [string, string | null]> | undefined): number {
  return book ? Object.values(book).filter((e) => e[1] !== null).length : 0;
}

function sameCounts(a: SyncCounts, b: SyncCounts): boolean {
  return (Object.keys(a) as (keyof SyncCounts)[]).every((k) => a[k] === b[k]);
}
