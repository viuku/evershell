import { beforeEach, describe, expect, it } from 'vitest';
import * as account from '../account';
import { kdfInRange } from '../client';
import { digest } from '../digest';
import { SyncEngine } from '../engine';
import { formatHlc } from '../hlc';
import { legacyKnownHostId } from '../known-host-ids';
import { ledgerGet, type LedgerEntry } from '../ledger';
import { loadStoredState, normalizeState } from '../state';
import { FakeClock, MockSyncServer, PASSWORD, loginClient, makeClient, registerClient, serverRecords, type TestClient } from './helpers';

// 2026-11-23 查到的两处安全问题（docs/specs/sync.md「加密和钥匙」「记录 id 不泄露内容」），每条一组测试

let clock: FakeClock;
let srv: MockSyncServer;

beforeEach(() => {
  clock = new FakeClock();
  srv = new MockSyncServer({ now: clock.now });
});

describe('被攻破的服务器降低密码派生参数', () => {
  it('下限就是默认值：64 MiB、3 轮以下都不收', () => {
    expect(kdfInRange({ alg: 'argon2id', mKib: 64 * 1024, t: 3, p: 1 })).toBe(true);
    expect(kdfInRange({ alg: 'argon2id', mKib: 1024 * 1024, t: 10, p: 4 })).toBe(true);
    for (const kdf of [
      { alg: 'argon2id', mKib: 8 * 1024, t: 1, p: 1 },
      { alg: 'argon2id', mKib: 64 * 1024 - 1, t: 3, p: 1 },
      { alg: 'argon2id', mKib: 64 * 1024, t: 2, p: 1 },
      { alg: 'argon2id', mKib: 1024 * 1024, t: 1, p: 1 },
      { alg: 'argon2i', mKib: 64 * 1024, t: 3, p: 1 },
    ]) {
      expect(kdfInRange(kdf), JSON.stringify(kdf)).toBe(false);
    }
  });

  it('登录、重新登录时服务器给了弱参数：不派生、不发登录凭据，报错说明原因', async () => {
    const a = await makeClient(srv, clock, 'A');
    await registerClient(a);
    // 注册用的是默认参数
    expect(srv.accounts.get('ops')!.kdf).toEqual({ alg: 'argon2id', mKib: 64 * 1024, t: 3, p: 1 });

    // 服务器被攻破，把参数改成最低
    srv.accounts.get('ops')!.kdf = { alg: 'argon2id', mKib: 8 * 1024, t: 1, p: 1 };
    const logins = () => srv.requests.filter(([m, p]) => m === 'POST' && p === '/v1/login').length;
    const before = logins();

    const b = await makeClient(srv, clock, 'B');
    await expect(loginClient(b)).rejects.toThrow('登录失败：密钥参数不在允许范围内，同步服务器可能已被篡改');
    expect(b.engine.active).toBe(false);

    a.engine.markRelogin();
    await expect(account.relogin(a.engine, PASSWORD)).rejects.toThrow('密钥参数不在允许范围内');
    expect(logins()).toBe(before);
  });
});

// ---------- 服务器指纹的记录 id ----------

const L = 'web.example ssh-ed25519 AAAA';
const M = '[192.0.2.7]:2222 ssh-ed25519 MMMM';
/** 老版本设备的设备 id，只出现在它写的时间戳里 */
const OLD_DEVICE = '0b0b0b0b0b0b0b0b';

/** 升级到新版本：同一份数据、同一个同步状态，换一个新引擎 */
async function restart(c: TestClient): Promise<SyncEngine> {
  c.engine.stop();
  const engine = new SyncEngine({
    platform: c.platform,
    secrets: c.vault,
    stores: c.stores,
    knownHosts: c.knownHosts,
    state: c.state,
    status: c.status,
    timers: c.timers,
    now: clock.now,
    online: () => true,
    platformName: 'macos',
  });
  await engine.start();
  c.engine = engine;
  return engine;
}

/** 老版本写的一条老 id 指纹记录（不带钥匙的 SHA-256 前 16 位），借 via 的令牌和记录钥匙直接推到服务器 */
async function pushLegacy(via: TestClient, line: string, opts: { deleted?: boolean; hlc?: string } = {}) {
  const id = await legacyKnownHostId(line);
  const hlc = opts.hlc ?? formatHlc(clock.t, 0, OLD_DEVICE);
  const deleted = opts.deleted === true;
  const aad = { account: 'ops', collection: 'known-host', id, hlc, deleted };
  const [data] = await via.platform.seal([{ aad, plain: deleted ? '' : JSON.stringify({ line }) }]);
  const [r] = await via.engine.client().push([{ collection: 'known-host', id, hlc, deleted, data: data! }]);
  expect(r!.status).toBe('ok');
  return { id, hlc };
}

/** 把设备的同步状态改成旧版本写的第 1 版，指纹账目按老 id 记（引擎先停下，像退出了应用） */
function setV1(c: TestClient, knownHostBook: Record<string, LedgerEntry>): void {
  c.engine.stop();
  const saved = JSON.parse(c.state.json!) as Record<string, unknown>;
  saved.version = 1;
  delete saved.knownHostsRekey;
  (saved.ledger as Record<string, unknown>)['known-host'] = knownHostBook;
  saved.pending = (saved.pending as string[]).filter((k) => !k.startsWith('known-host/'));
  c.state.json = JSON.stringify(saved);
}

async function idOf(c: TestClient, line: string): Promise<string> {
  const [id] = await c.platform.knownHostIds([line]);
  return id!;
}

async function syncTwice(c: TestClient): Promise<void> {
  for (let i = 0; i < 2; i++) {
    clock.advance(1000);
    await c.engine.syncNow();
  }
}

describe('服务器指纹的记录 id 反查不出服务器', () => {
  it('id 是带钥匙的哈希：不是那一行的 SHA-256；同一账号的设备相同、天然去重；别的账号不同', async () => {
    const a = await makeClient(srv, clock, 'A');
    await a.knownHosts.editLines(() => [L]);
    await registerClient(a);
    const [rec] = serverRecords(srv, 'ops', 'known-host');
    expect(rec!.id).toMatch(/^[0-9a-f]{32}$/);
    expect(rec!.id).toBe(await idOf(a, L));
    // 拿那一行（地址 + 公钥）不带钥匙地算哈希，对不上
    const plain = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(L));
    const plainHex = [...new Uint8Array(plain)].map((b) => b.toString(16).padStart(2, '0')).join('');
    expect(plainHex.startsWith(rec!.id)).toBe(false);
    expect(rec!.id.startsWith(plainHex.slice(0, 16))).toBe(false);

    // 另一台设备本机也有这一行：登录后用的是同一把保险箱钥匙，id 相同，云端只有一条
    const b = await makeClient(srv, clock, 'B');
    await b.knownHosts.editLines(() => [L]);
    await loginClient(b);
    await syncTwice(b);
    expect(await idOf(b, L)).toBe(rec!.id);
    expect(serverRecords(srv, 'ops', 'known-host')).toHaveLength(1);
    expect(await b.knownHosts.lines()).toEqual([L]);

    // 别的账号（另一把保险箱钥匙）同一行 id 不同
    const c = await makeClient(srv, clock, 'C');
    await c.knownHosts.editLines(() => [L]);
    await registerClient(c, 'other');
    expect(serverRecords(srv, 'other', 'known-host').map((r) => r.id)).not.toContain(rec!.id);
  });

  it('升级时同步状态先原样备份；第 2 版不再备份', () => {
    const v1 = { version: 1, server: 'https://s', account: 'ops', deviceId: '3f9a1c2b7d4e5f60', ledger: {}, pending: [] };
    const backups: string[] = [];
    const up = loadStoredState(v1, (json) => backups.push(json));
    expect(backups).toEqual([JSON.stringify(v1)]);
    expect(up).toMatchObject({ version: 2, knownHostsRekey: true });
    loadStoredState(JSON.parse(JSON.stringify(up)), (json) => backups.push(json));
    expect(backups).toHaveLength(1);
    // 旧版本只认第 1 版：读到第 2 版当作较新版本写的（这里拿第 3 版模拟本版本读到更新的）
    expect(normalizeState({ ...(up as object), version: 3 })).toBe('future');
  });

  it('两台都用旧版本同步过：先后升级，账目挪到新 id、时间戳不变；先升级的那台之后删掉的，后升级的不会撤销', async () => {
    const a = await makeClient(srv, clock, 'A');
    await registerClient(a);
    const b = await makeClient(srv, clock, 'B');
    await loginClient(b);

    // 旧版本时：A 信任了 L，用老 id 传上去，两台都同步过（本机有这一行，账本按老 id 记）
    const legacy = await pushLegacy(a, L);
    const entry: LedgerEntry = [legacy.hlc, digest({ line: L })];
    for (const c of [a, b]) {
      setV1(c, { [legacy.id]: entry });
      await c.knownHosts.editLines(() => [L]);
    }

    // A 升级
    const ea = await restart(a);
    expect(ea.session).toMatchObject({ version: 2, cursor: 0, knownHostsRekey: true });
    await syncTwice(a);
    const id = await idOf(a, L);
    expect(ea.session!.knownHostsRekey).toBe(false);
    expect(ea.session!.ledger['known-host']).toEqual({ [id]: entry });
    expect(srv.record('ops', 'known-host', id)).toMatchObject({ hlc: legacy.hlc, deleted: false });
    expect(await a.knownHosts.lines()).toEqual([L]);
    expect(a.status.get().state).toBe('ok');

    // A 删掉 L（比如服务器重装后核实了新密钥）
    await a.knownHosts.editLines(() => []);
    await syncTwice(a);
    expect(srv.record('ops', 'known-host', id)!.deleted).toBe(true);

    // B 这时才升级：它挪过来的账目还是老时间戳，A 的删除更新，B 跟着删
    const eb = await restart(b);
    await syncTwice(b);
    expect(await b.knownHosts.lines()).toEqual([]);
    expect(srv.record('ops', 'known-host', id)!.deleted).toBe(true);
    expect(ledgerGet(eb.session!.ledger, 'known-host', id)?.[1]).toBeNull();
    expect(Object.keys(eb.session!.ledger['known-host'] ?? {}).every((k) => k.length === 32)).toBe(true);
    expect(b.status.get().state).toBe('ok');
  });

  it('混用期间老版本新增、删除的指纹：升级了的设备换算成新 id 收下，并把新 id 的那份传上去', async () => {
    const a = await makeClient(srv, clock, 'A');
    await registerClient(a);

    // 老版本新增 M
    clock.advance(1000);
    const added = await pushLegacy(a, M);
    await syncTwice(a);
    const id = await idOf(a, M);
    expect(await a.knownHosts.lines()).toEqual([M]);
    expect(ledgerGet(a.engine.session!.ledger, 'known-host', id)).toEqual([added.hlc, digest({ line: M })]);
    expect(srv.record('ops', 'known-host', id)).toMatchObject({ hlc: added.hlc, deleted: false });
    expect(a.status.get().state).toBe('ok');

    // 老版本又删了 M（墓碑没有内容，拿本机的行算老 id 认出来）
    clock.advance(1000);
    const removed = await pushLegacy(a, M, { deleted: true });
    await syncTwice(a);
    expect(await a.knownHosts.lines()).toEqual([]);
    expect(srv.record('ops', 'known-host', id)).toMatchObject({ hlc: removed.hlc, deleted: true });

    // 再拉一遍（比如游标归零）：旧的老记录不会把它带回来
    a.engine.stop();
    const saved = JSON.parse(a.state.json!);
    saved.cursor = 0;
    a.state.json = JSON.stringify(saved);
    await restart(a);
    await syncTwice(a);
    expect(await a.knownHosts.lines()).toEqual([]);

    // 内容和老 id 对不上的（被篡改或坏了）：不收，状态显示部分数据无法解密
    const evil = await legacyKnownHostId('evil');
    const hlc = formatHlc(clock.t, 0, OLD_DEVICE);
    const aad = { account: 'ops', collection: 'known-host', id: evil, hlc, deleted: false };
    const [data] = await a.platform.seal([{ aad, plain: JSON.stringify({ line: 'x.example ssh-ed25519 XXXX' }) }]);
    await a.engine.client().push([{ collection: 'known-host', id: evil, hlc, deleted: false, data: data! }]);
    await syncTwice(a);
    expect(await a.knownHosts.lines()).toEqual([]);
    expect(a.status.get()).toMatchObject({ state: 'error', message: '部分数据无法解密' });
  });

  it('混用期间新设备第一次登录：老 id 的记录也换算收下，同一行留时间戳最大的，换算来的传上去', async () => {
    const a = await makeClient(srv, clock, 'A');
    await registerClient(a);
    const N = 'n.example ssh-ed25519 NNNN';
    const Q = 'q.example ssh-ed25519 QQQQ';
    const R = 'r.example ssh-ed25519 RRRR';
    // 老版本：新增 N；删了 Q；删了 R，之后 A（新版本）又信任了 R
    await pushLegacy(a, N);
    await pushLegacy(a, Q, { deleted: true });
    await pushLegacy(a, R, { deleted: true });
    clock.advance(1000);
    await a.knownHosts.editLines(() => [R]);
    await syncTwice(a);

    const c = await makeClient(srv, clock, 'C');
    await c.knownHosts.editLines(() => [Q, R]);
    const result = await loginClient(c);
    // N 是云端本来就有的，换个 id 重传不算“上传了本机的”
    expect(result.uploaded.knownHosts).toBe(0);
    expect(result.downloaded.knownHosts).toBe(1);
    await syncTwice(c);
    expect((await c.knownHosts.lines()).sort()).toEqual([N, R].sort());
    expect(c.status.get().state).toBe('ok');
    expect(srv.record('ops', 'known-host', await idOf(c, N))).toMatchObject({ deleted: false });
    expect(srv.record('ops', 'known-host', await idOf(c, R))).toMatchObject({ deleted: false });
    // A 也收到 N（C 传上去的新 id 那份，或者自己换算的）
    await syncTwice(a);
    expect((await a.knownHosts.lines()).sort()).toEqual([N, R].sort());
  });
});
