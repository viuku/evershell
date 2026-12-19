import { beforeEach, describe, expect, it } from 'vitest';
import * as account from '../account';
import { compareEntry, describeOverwrite, keyFingerprint, keyTypeName, overwritePlan, secretLabel, splitKnownHost } from '../cloud';
import type { CompareEntry } from '../engine';
import { formatHlc } from '../hlc';
import { legacyKnownHostId } from '../known-host-ids';
import { FakeClock, MockSyncServer, PASSWORD, folder, loginClient, makeClient, registerClient, server, serverRecords, snippet, view, type TestClient } from './helpers';

// 云端数据窗口（docs/specs/sync-admin.md「客户端」）：读取和比较、两种覆盖、清空云端

const DEV_A = 'aaaaaaaaaaaaaaaa';
const DEV_B = 'bbbbbbbbbbbbbbbb';
const h = (ms: number, dev = DEV_A) => formatHlc(ms, 0, dev);

function entry(patch: Partial<CompareEntry>): CompareEntry {
  return { collection: 'server', id: 'srv_1', cloud: null, local: null, ledger: null, pending: false, ...patch };
}

describe('比较规则', () => {
  it('五种状态和不显示的墓碑', () => {
    const live = (ms: number, dev?: string) => ({ hlc: h(ms, dev), deleted: false, value: {} });
    // 一致：云端时间戳 = 账本、不在待上传
    expect(compareEntry(entry({ cloud: live(10), local: { value: {} }, ledger: [h(10), 'd'] }))).toBe('same');
    // 本机较新：待上传，或账本比云端新
    expect(compareEntry(entry({ cloud: live(10), local: { value: {} }, ledger: [h(20), 'd'], pending: true }))).toBe('localNewer');
    // 云端较新：别的设备改了，本机还没拉到
    expect(compareEntry(entry({ cloud: live(30, DEV_B), local: { value: {} }, ledger: [h(10), 'd'] }))).toBe('cloudNewer');
    // 仅云端、仅本机
    expect(compareEntry(entry({ cloud: live(10, DEV_B) }))).toBe('cloudOnly');
    expect(compareEntry(entry({ local: { value: {} }, ledger: [h(10), 'd'], pending: true }))).toBe('localOnly');
    // 云端是墓碑、本机还有：墓碑比账本新是别的设备删了（云端较新），否则算仅本机
    expect(compareEntry(entry({ cloud: { hlc: h(30, DEV_B), deleted: true }, local: { value: {} }, ledger: [h(10), 'd'] }))).toBe('cloudNewer');
    expect(compareEntry(entry({ cloud: { hlc: h(5), deleted: true }, local: { value: {} }, ledger: [h(10), 'd'], pending: true }))).toBe('localOnly');
    // 本机删了、墓碑还没推：本机较新
    expect(compareEntry(entry({ cloud: live(10), ledger: [h(20), null], pending: true }))).toBe('localNewer');
    // 两边都没有
    expect(compareEntry(entry({ cloud: { hlc: h(10), deleted: true } }))).toBeNull();
  });

  it('覆盖的计数：两个方向互为镜像；历史命令、分类清单、回收站里的不算', () => {
    const live = (ms: number, value: unknown = {}) => ({ hlc: h(ms), deleted: false, value });
    const entries = [
      entry({ id: 'same', cloud: live(10), local: { value: {} }, ledger: [h(10), 'd'] }),
      entry({ id: 'newer', cloud: live(30), local: { value: {} }, ledger: [h(10), 'd'] }),
      entry({ id: 'cloud', cloud: live(10) }),
      entry({ id: 'local1', local: { value: {} }, ledger: [h(10), 'd'], pending: true }),
      entry({ id: 'local2', local: { value: {} }, ledger: [h(11), 'd'], pending: true }),
      entry({ id: 'trash', cloud: live(10, { deletedAt: 5 }) }),
      entry({ collection: 'history', id: 'his', cloud: live(10) }),
      entry({ collection: 'meta', id: 'snippet-groups', cloud: live(30), local: { value: [] }, ledger: [h(10), 'd'] }),
    ];
    expect(overwritePlan(entries, 'local')).toEqual({ updated: 1, added: 1, removed: 2 });
    expect(overwritePlan(entries, 'cloud')).toEqual({ updated: 1, added: 2, removed: 1 });
    expect(describeOverwrite('local', { updated: 1, added: 1, removed: 2 })).toBe('本机已与云端一致：更新 1 项，新增 1 项，删除 2 项');
    expect(describeOverwrite('cloud', { updated: 0, added: 0, removed: 0 })).toBe('云端已与本机一致');
  });

  it('显示用的小工具：机密条目名、密钥类型、指纹', async () => {
    const names = { server: (id: string) => (id === 'srv_1' ? 'web-01' : null), key: (id: string) => (id === 'key_1' ? 'deploy' : null) };
    expect(secretLabel('srv_1.password', names)).toBe('「web-01」的登录密码');
    expect(secretLabel('key_1.privateKey', names)).toBe('「deploy」的私钥内容');
    expect(secretLabel('srv_1.stream', names)).toBe('「web-01」的高性能模式凭据');
    expect(secretLabel('key_1.passphrase', names)).toBe('「deploy」的私钥密码');
    expect(secretLabel('srv_gone.password', names)).toBe('「srv_gone」的登录密码');
    expect(secretLabel('other', names)).toBe('other');
    expect(keyTypeName('ssh-ed25519')).toBe('ED25519');
    expect(keyTypeName('ecdsa-sha2-nistp256')).toBe('ECDSA');
    expect(keyTypeName('rsa-sha2-512')).toBe('RSA');
    expect(splitKnownHost('[db.example]:2222 ssh-ed25519 AAAA')).toEqual({ host: '[db.example]:2222', type: 'ssh-ed25519', key: 'AAAA' });
    expect(splitKnownHost('@revoked bad.example ssh-rsa BBBB').host).toBe('bad.example');
    // ssh-keygen 的写法：SHA256: 加去掉补齐的 base64（43 个字符）
    expect(await keyFingerprint('AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl')).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(await keyFingerprint('不是 base64')).toBe('—');
  });
});

describe('两台设备', () => {
  let clock: FakeClock;
  let srv: MockSyncServer;
  let a: TestClient;
  let b: TestClient;

  /** a 注册并上传几样数据，b 登录拿到同样的数据 */
  beforeEach(async () => {
    clock = new FakeClock();
    srv = new MockSyncServer({ now: clock.now });
    a = await makeClient(srv, clock, 'MacBook Pro');
    a.stores.hosts.set({
      version: 1,
      folders: [folder('dir_1', '生产')],
      servers: [server('srv_1', { name: 'web-01', parentId: 'dir_1', host: '203.0.113.24', user: 'root' }), server('srv_2', { name: 'db-01', host: '198.51.100.10', port: 2222, user: 'admin' })],
    });
    a.stores.snippets.set([snippet('snp_1', '查看磁盘', 'df -h')]);
    a.stores.groups.set(['常用']);
    a.stores.history.set([{ id: 'his_1', at: 100, cmd: 'ls', target: 'web-01' }]);
    await a.vault.set('srv_1.password', 'pw1');
    await a.knownHosts.editLines(() => ['203.0.113.24 ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl']);
    await registerClient(a);
    clock.advance(1000);
    b = await makeClient(srv, clock, 'Mac mini');
    await loginClient(b);
    clock.advance(1000);
  });

  /** b 本机新增一台（不同步）、a 改一台并同步：b 那边一台仅本机、一台云端较新 */
  async function diverge() {
    b.stores.hosts.set((d) => ({ ...d, servers: [...d.servers, server('srv_b', { name: 'only-b', createdAt: clock.t, updatedAt: clock.t })] }));
    a.stores.hosts.set((d) => ({ ...d, servers: d.servers.map((s) => (s.id === 'srv_2' ? { ...s, port: 2200, updatedAt: clock.t } : s)) }));
    clock.advance(10);
    await a.engine.syncNow();
    clock.advance(10);
  }

  it('读取：各类别的列、条数、修改设备和与本机比较', async () => {
    await diverge();
    const progress: number[] = [];
    const data = await account.loadCloud(b.engine, (n) => progress.push(n));
    expect(progress.length).toBeGreaterThan(0);
    expect(data.account).toBe('ops');
    expect(data.quotaBytes).toBe(50 * 1024 * 1024);
    expect(data.usedBytes).toBeGreaterThan(0);

    const servers = data.categories.find((c) => c.key === 'server')!;
    expect(servers.count).toBe(2);
    expect(servers.items.map((i) => [i.fields, i.modifiedBy, i.compare])).toEqual([
      [['db-01', 'admin@198.51.100.10:2200', '—'], 'MacBook Pro', 'cloudNewer'],
      [['only-b', 'root@192.0.2.1:22', '—'], 'Mac mini', 'localOnly'],
      [['web-01', 'root@203.0.113.24:22', '生产'], 'MacBook Pro', 'same'],
    ]);
    const secret = data.categories.find((c) => c.key === 'secret')!;
    expect(secret.items.map((i) => i.fields)).toEqual([['「web-01」的登录密码', '已加密，不显示']]);
    expect(secret.note).toBe('密码和私钥内容只在各设备本机解密，此处不显示。');
    const kh = data.categories.find((c) => c.key === 'known-host')!;
    expect(kh.items[0]!.fields[0]).toBe('203.0.113.24');
    expect(kh.items[0]!.fields[1]).toBe('ED25519');
    const history = data.categories.find((c) => c.key === 'history')!;
    expect(history.compared).toBe(false);
    expect(history.items).toEqual([{ fields: ['ls', 'web-01'], modifiedAt: 100, modifiedBy: 'MacBook Pro', compare: null }]);
    expect(data.pullPlan).toEqual({ updated: 1, added: 0, removed: 1 });
    expect(data.pushPlan).toEqual({ updated: 1, added: 1, removed: 0 });

    // 读取不改本机、不动游标：b 的仅本机那台还在待上传
    expect(b.stores.hosts.get().servers.map((s) => s.id).sort()).toEqual(['srv_1', 'srv_2', 'srv_b']);
    expect(serverRecords(srv, 'ops', 'server').map((r) => r.id).sort()).toEqual(['srv_1', 'srv_2']);
  });

  it('以云端为准覆盖本机：仅本机的删掉、云端较新的取回；历史命令不受影响；之后照常同步', async () => {
    await diverge();
    b.stores.history.set((list) => [{ id: 'his_b', at: 200, cmd: 'pwd', target: 'db-01' }, ...list]);
    await b.vault.set('srv_b.password', 'only-b');
    const counts = await account.overwriteLocal(b.engine);
    // 删除的是那台服务器和它的密码
    expect(counts).toEqual({ updated: 1, added: 0, removed: 2 });
    expect(b.stores.hosts.get().servers.find((s) => s.id === 'srv_2')!.port).toBe(2200);
    expect(b.stores.hosts.get().servers.some((s) => s.id === 'srv_b')).toBe(false);
    expect(b.vault.map.has('srv_b.password')).toBe(false);
    expect(b.stores.history.get().map((x) => x.id)).toContain('his_b');
    expect(b.status.get().state).toBe('ok');

    // 覆盖完不会把删掉的当成删除发墓碑；同步后两边一致（b 的历史照常传上去）
    clock.advance(10);
    await b.engine.syncNow();
    expect(serverRecords(srv, 'ops', 'server').every((r) => !r.deleted)).toBe(true);
    clock.advance(10);
    await a.engine.syncNow();
    const [va, vb] = [await view(a), await view(b)];
    expect(vb.servers).toEqual(va.servers);
    expect(vb.secrets).toEqual(va.secrets);
    expect(va.history.map((x) => x.id)).toContain('his_b');
  });

  it('以本机为准覆盖云端：别的设备同步后和本机一致，它还没上传的修改被盖掉', async () => {
    await diverge();
    // a 还有一个没推上去的修改：b 覆盖以后它推上来是旧的，被拒收后拉到 b 这一版
    a.stores.hosts.set((d) => ({ ...d, servers: d.servers.map((s) => (s.id === 'srv_1' ? { ...s, note: 'a 的修改', updatedAt: clock.t } : s)) }));
    clock.advance(10);
    const counts = await account.overwriteCloud(b.engine);
    expect(counts).toEqual({ updated: 1, added: 1, removed: 0 });
    expect(serverRecords(srv, 'ops', 'server').map((r) => r.id).sort()).toEqual(['srv_1', 'srv_2', 'srv_b']);
    clock.advance(10);
    await a.engine.syncNow();
    clock.advance(10);
    await a.engine.syncNow();
    const [va, vb] = [await view(a), await view(b)];
    expect(va.servers).toEqual(vb.servers);
    // a 改成的 2200 被 b 本机的 2222 盖掉
    expect(va.servers.find((s) => s.id === 'srv_2')!.port).toBe(2222);
    expect(va.servers.find((s) => s.id === 'srv_1')!.note).toBe('');
    expect(va.snippets).toEqual(vb.snippets);
    expect(va.knownHosts).toEqual(vb.knownHosts);
  });

  it('以本机为准覆盖云端：云端有、本机没有的发墓碑，别的设备上也删掉', async () => {
    b.stores.hosts.set((d) => ({ ...d, servers: d.servers.filter((s) => s.id !== 'srv_2') }));
    // 不让 b 先把删除同步上去：直接覆盖，这一条在比较里算仅云端
    const counts = await account.overwriteCloud(b.engine);
    expect(counts.removed).toBe(1);
    clock.advance(10);
    await a.engine.syncNow();
    expect(a.stores.hosts.get().servers.map((s) => s.id)).toEqual(['srv_1']);
  });

  it('清空云端：密码错不清；对了云端清空、本机退出同步，另一台变成需重新登录，重新登录后数据传回云端', async () => {
    await expect(account.clearCloud(b.engine, 'wrong password')).rejects.toMatchObject({ code: 'bad_credentials', message: '同步密码不正确' });
    expect(serverRecords(srv, 'ops', 'server')).toHaveLength(2);
    expect(b.engine.active).toBe(true);

    await account.clearCloud(b.engine, PASSWORD);
    expect(b.engine.active).toBe(false);
    expect(b.status.get().state).toBe('off');
    expect(srv.accounts.get('ops')!.records.size).toBe(0);
    // 本机数据保留
    expect(b.stores.hosts.get().servers).toHaveLength(2);

    clock.advance(10);
    await a.engine.syncNow();
    expect(a.status.get().state).toBe('relogin');
    await account.relogin(a.engine, PASSWORD);
    clock.advance(10);
    await a.engine.syncNow();
    expect(serverRecords(srv, 'ops', 'server').map((r) => r.id).sort()).toEqual(['srv_1', 'srv_2']);
    expect(serverRecords(srv, 'ops', 'secret').map((r) => r.id)).toEqual(['srv_1.password']);
  });

  it('云端还有老 id 的服务器指纹（没升级的设备传的）：换算成新 id 显示；覆盖本机时写进本机，之后按新 id 传上去', async () => {
    const line = 'old.example ssh-ed25519 AAAAC3NzaC1lZDI1NTE5AAAAIOMqqnkVzrm0SdG6UOoqKLsabgH5C9okWi0dh2l9GKJl';
    const id = await legacyKnownHostId(line);
    const hlc = formatHlc(clock.t, 0, DEV_A);
    const [data] = await a.platform.seal([{ aad: { account: 'ops', collection: 'known-host', id, hlc, deleted: false }, plain: JSON.stringify({ line }) }]);
    const acc = srv.accounts.get('ops')!;
    acc.records.set(`known-host/${id}`, { collection: 'known-host', id, hlc, deleted: false, data: data!, seq: ++acc.seq });
    clock.advance(10);

    const data1 = await account.loadCloud(b.engine);
    const kh = data1.categories.find((c) => c.key === 'known-host')!;
    expect(kh.items.find((i) => i.fields[0] === 'old.example')?.compare).toBe('cloudOnly');
    expect(data1.pullPlan.added).toBe(1);

    await account.overwriteLocal(b.engine);
    expect(await b.knownHosts.lines()).toContain(line);
    clock.advance(10);
    await b.engine.syncNow();
    // 传上去的是新 id（32 位），不再写老 id
    const ids = serverRecords(srv, 'ops', 'known-host').filter((r) => !r.deleted).map((r) => r.id);
    expect(ids.filter((x) => x.length === 32)).toHaveLength(2);
  });

  it('同时发起两次读取（读到一半关掉又打开）：后一次排队，不报错', async () => {
    const [x, y] = await Promise.all([account.loadCloud(b.engine), account.loadCloud(b.engine)]);
    expect(x.categories.find((c) => c.key === 'server')!.count).toBe(2);
    expect(y.categories.find((c) => c.key === 'server')!.count).toBe(2);
  });

  it('需重新登录时不能读取', async () => {
    b.engine.markRelogin();
    await expect(account.loadCloud(b.engine)).rejects.toMatchObject({ code: 'unauthorized' });
  });
});
