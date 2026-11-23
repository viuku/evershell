import { beforeEach, describe, expect, it } from 'vitest';
import type { SecretStore } from '../../../types';
import { KnownHostsStore } from '../../known-hosts';
import { memoryVault } from '../../../mock/mock-sync';
import * as account from '../account';
import { BACKOFF_MS, SyncEngine } from '../engine';
import { SESSION_SECRET } from '../state';
import {
  FakeClock,
  MockSyncServer,
  loginClient,
  makeClient,
  registerClient,
  server,
  snippet,
  type TestClient,
} from './helpers';

// 「项目完善检查」审查报的同步引擎可靠性问题（2026-11-23，审查第 1～5 条），每条先写测试复现

let clock: FakeClock;
let srv: MockSyncServer;

beforeEach(() => {
  clock = new FakeClock();
  srv = new MockSyncServer({ now: clock.now });
});

/** 重启：同一份数据、同一个同步状态，换一个新引擎 */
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

function editServer(c: TestClient, id: string, patch: Record<string, unknown>) {
  c.stores.hosts.set((d) => ({ ...d, servers: d.servers.map((s) => (s.id === id ? { ...s, ...patch, updatedAt: clock.t } : s)) }));
}

function addServer(c: TestClient, id: string, patch: Record<string, unknown> = {}) {
  c.stores.hosts.set((d) => ({ ...d, servers: [...d.servers, server(id, { createdAt: clock.t, updatedAt: clock.t, ...patch })] }));
}

function serverNamed(c: TestClient, id: string): string | undefined {
  return c.stores.hosts.get().servers.find((s) => s.id === id)?.name;
}

/** 下一次 platform.open 解密到这个集合的记录时先跑 fn（模拟解密那一下用户在本机改了东西） */
function duringDecrypt(c: TestClient, collection: string, fn: () => void | Promise<void>): void {
  const open = c.platform.open.bind(c.platform);
  let fired = false;
  c.platform.open = async (items) => {
    if (!fired && items.some((it) => it.aad.collection === collection)) {
      fired = true;
      await fn();
    }
    return open(items);
  };
}

async function twoClients(): Promise<[TestClient, TestClient]> {
  const a = await makeClient(srv, clock, 'A');
  addServer(a, 'srv_1', { name: '原名' });
  await a.vault.set('srv_1.password', 'pw-original');
  await registerClient(a);
  const b = await makeClient(srv, clock, 'B');
  await loginClient(b);
  return [a, b];
}

describe('第 1 条：拉取解密期间本机改了同一条，不被远端的旧内容盖掉', () => {
  it('普通记录：解密时本机改了同一台服务器，本机的修改留着并上传', async () => {
    const [a, b] = await twoClients();
    clock.advance(1000);
    editServer(b, 'srv_1', { name: 'B 改的' });
    await b.engine.syncNow();
    expect(srv.record('ops', 'server', 'srv_1')).toBeTruthy();

    clock.advance(1000);
    duringDecrypt(a, 'server', () => {
      clock.advance(1000);
      editServer(a, 'srv_1', { name: 'A 后改的' });
    });
    await a.engine.syncNow();
    expect(serverNamed(a, 'srv_1')).toBe('A 后改的');
    expect(a.engine.session!.pending).toContain('server/srv_1');

    clock.advance(1000);
    await a.engine.syncNow();
    clock.advance(1000);
    await b.engine.syncNow();
    expect(serverNamed(b, 'srv_1')).toBe('A 后改的');
    expect(a.engine.session!.pending).toEqual([]);
  });

  it('远端那条确实更新（时间戳更大）时照常收下', async () => {
    const [a, b] = await twoClients();
    // B 的时钟快 1 分钟：它的修改比 A 解密期间做的修改新
    const fast = { now: () => clock.t + 60_000 };
    b.engine.stop();
    const bFast = new SyncEngine({
      platform: b.platform,
      secrets: b.vault,
      stores: b.stores,
      knownHosts: b.knownHosts,
      state: b.state,
      status: b.status,
      timers: b.timers,
      now: fast.now,
      online: () => true,
      platformName: 'macos',
    });
    await bFast.start();
    b.engine = bFast;
    clock.advance(1000);
    editServer(b, 'srv_1', { name: 'B 改的' });
    await b.engine.syncNow();

    duringDecrypt(a, 'server', () => {
      clock.advance(1000);
      editServer(a, 'srv_1', { name: 'A 改的' });
    });
    await a.engine.syncNow();
    expect(serverNamed(a, 'srv_1')).toBe('B 改的');
    expect(a.engine.session!.pending).not.toContain('server/srv_1');
  });

  it('机密：解密时本机改了同一条密码，本机的留着并上传', async () => {
    const [a, b] = await twoClients();
    clock.advance(1000);
    await b.vault.set('srv_1.password', 'pw-from-b');
    editServer(b, 'srv_1', { name: '顺带改个名' });
    await b.engine.syncNow();
    expect(srv.record('ops', 'secret', 'srv_1.password')).toBeTruthy();

    clock.advance(1000);
    duringDecrypt(a, 'server', async () => {
      clock.advance(1000);
      await a.vault.set('srv_1.password', 'pw-from-a-later');
    });
    await a.engine.syncNow();
    expect(a.vault.map.get('srv_1.password')).toBe('pw-from-a-later');

    clock.advance(1000);
    await a.engine.syncNow();
    clock.advance(1000);
    await b.engine.syncNow();
    expect(b.vault.map.get('srv_1.password')).toBe('pw-from-a-later');
  });

  it('第一次登录合并期间本机又加了服务器、记了历史：合并写回时不丢，开启后上传', async () => {
    const a = await makeClient(srv, clock, 'A');
    addServer(a, 'srv_cloud');
    await registerClient(a);

    const b = await makeClient(srv, clock, 'B');
    addServer(b, 'srv_local');
    const set = b.vault.set.bind(b.vault);
    let fired = false;
    b.vault.set = async (id, v) => {
      // 第一次存登录令牌的那一下，连接管理器窗口加了一台服务器、终端里记了一条历史
      if (id === SESSION_SECRET && !fired) {
        fired = true;
        addServer(b, 'srv_added_meanwhile');
        b.stores.history.set((list) => [{ id: 'his_meanwhile', at: clock.t, cmd: 'uptime', target: 'srv_local' }, ...list]);
      }
      return set(id, v);
    };
    await loginClient(b);
    const ids = b.stores.hosts.get().servers.map((s) => s.id).sort();
    expect(ids).toEqual(['srv_added_meanwhile', 'srv_cloud', 'srv_local']);
    expect(b.stores.history.get().map((h) => h.id)).toContain('his_meanwhile');
    expect(srv.record('ops', 'server', 'srv_added_meanwhile')).toBeTruthy();
    expect(srv.record('ops', 'history', 'his_meanwhile')).toBeTruthy();
  });
});

describe('第 2 条：启动时读登录令牌出错不当成没有令牌', () => {
  it('钥匙串一时读不了：显示同步失败（不是需重新登录），按退避重试，读到后照常同步', async () => {
    const [a] = await twoClients();
    const get = a.vault.get.bind(a.vault);
    let broken = true;
    a.vault.get = async (id) => {
      if (broken && id === SESSION_SECRET) throw new Error('用户拒绝了钥匙串访问');
      return get(id);
    };
    await restart(a);
    expect(a.engine.needsRelogin).toBe(false);
    expect(a.status.get()).toMatchObject({ state: 'error', message: '无法读取本机保险箱钥匙，稍后将自动重试' });
    expect(a.timers.next).toBe(BACKOFF_MS[0]);

    // 重试时还是读不了：继续退避
    a.timers.fire();
    await a.engine.syncNow();
    expect(a.status.get().state).toBe('error');
    expect(a.timers.next).toBe(BACKOFF_MS[1]);

    broken = false;
    a.timers.fire();
    await a.engine.syncNow();
    expect(a.status.get().state).toBe('ok');
    expect(a.engine.sessionToken).toBeTruthy();
  });

  it('令牌确实没了：照旧需重新登录', async () => {
    const [a] = await twoClients();
    await a.vault.remove(SESSION_SECRET);
    await restart(a);
    expect(a.engine.needsRelogin).toBe(true);
    expect(a.status.get().state).toBe('relogin');
  });

  it('令牌读不出来时打开同步窗口：设备列表报读不了保险箱，不把状态改成需重新登录', async () => {
    const [a] = await twoClients();
    const get = a.vault.get.bind(a.vault);
    a.vault.get = async (id) => {
      if (id === SESSION_SECRET) throw new Error('用户拒绝了钥匙串访问');
      return get(id);
    };
    await restart(a);
    await expect(account.listDevices(a.engine)).rejects.toThrow('获取设备列表失败：无法读取本机保险箱钥匙，稍后将自动重试');
    expect(a.engine.needsRelogin).toBe(false);
    expect(a.status.get().state).toBe('error');
  });
});

describe('第 3 条：服务器指纹读失败、多个窗口同时写，都不把指纹当成删除推出去', () => {
  it('known_hosts 读不出来：这一轮同步失败、稍后重试，不给指纹发删除', async () => {
    const [a, b] = await twoClients();
    await a.knownHosts.editLines(() => ['a.example ssh-ed25519 AAAA']);
    clock.advance(1000);
    await a.engine.syncNow();
    clock.advance(1000);
    await b.engine.syncNow();
    expect(await b.knownHosts.lines()).toEqual(['a.example ssh-ed25519 AAAA']);

    const get = a.vault.get.bind(a.vault);
    a.vault.get = async (id) => {
      if (id === 'known_hosts') throw new Error('用户拒绝了钥匙串访问');
      return get(id);
    };
    clock.advance(1000);
    await a.engine.syncNow();
    expect(a.status.get()).toMatchObject({ state: 'error', message: '无法读取本机保险箱钥匙，稍后将自动重试' });
    const records = [...srv.accounts.get('ops')!.records.values()].filter((r) => r.collection === 'known-host');
    expect(records.length).toBeGreaterThan(0);
    expect(records.every((r) => !r.deleted)).toBe(true);

    clock.advance(1000);
    await b.engine.syncNow();
    expect(await b.knownHosts.lines()).toEqual(['a.example ssh-ed25519 AAAA']);
  });

  it('两个窗口各自的 KnownHostsStore 同时读改写：两边写的行都在', async () => {
    const vault = memoryVault();
    // 两个窗口是两个独立的 JS 环境，各有各的 SecretStore 对象，背后是同一个保险箱
    const mainWindow: SecretStore = { available: true, get: (id) => vault.get(id), set: (id, v) => vault.set(id, v), remove: (id) => vault.remove(id), setIf: (id, e, v) => vault.setIf!(id, e, v) };
    const managerWindow: SecretStore = { available: true, get: (id) => vault.get(id), set: (id, v) => vault.set(id, v), remove: (id) => vault.remove(id), setIf: (id, e, v) => vault.setIf!(id, e, v) };
    const main = new KnownHostsStore(mainWindow);
    const manager = new KnownHostsStore(managerWindow);
    await main.editLines(() => ['old.example ssh-ed25519 OLD']);
    await Promise.all([
      main.editLines((lines) => [...lines, 'from-sync.example ssh-ed25519 SYNC']),
      manager.editLines((lines) => [...lines, 'trusted.example ssh-ed25519 TRUST']),
    ]);
    expect((await main.lines()).sort()).toEqual(['from-sync.example ssh-ed25519 SYNC', 'old.example ssh-ed25519 OLD', 'trusted.example ssh-ed25519 TRUST']);
  });

  it('同步写入指纹的同时连接管理器窗口信任了新服务器：两行都在，下一轮也不发删除', async () => {
    const [a, b] = await twoClients();
    await b.knownHosts.editLines(() => ['from-b.example ssh-ed25519 BBBB']);
    clock.advance(1000);
    await b.engine.syncNow();

    // 连接管理器窗口：另一个 SecretStore 对象、另一个队列，背后是 A 的同一个保险箱
    const managerSecrets: SecretStore = {
      available: true,
      get: (id) => a.vault.get(id),
      set: (id, v) => a.vault.set(id, v),
      remove: (id) => a.vault.remove(id),
      setIf: (id, e, v) => a.vault.setIf!(id, e, v),
    };
    const manager = new KnownHostsStore(managerSecrets);
    const editLines = a.knownHosts.editLines.bind(a.knownHosts);
    a.knownHosts.editLines = (edit) => {
      const mine = editLines(edit);
      // 主窗口同步写指纹的同时，连接管理器窗口点了「信任」
      void manager.editLines((lines) => [...lines, 'trusted-in-manager.example ssh-ed25519 MMMM']);
      return mine;
    };
    clock.advance(1000);
    await a.engine.syncNow();
    await new Promise((r) => setTimeout(r, 0));
    a.knownHosts.editLines = editLines;
    expect((await a.knownHosts.lines()).sort()).toEqual(['from-b.example ssh-ed25519 BBBB', 'trusted-in-manager.example ssh-ed25519 MMMM']);

    clock.advance(1000);
    await a.engine.syncNow();
    clock.advance(1000);
    await b.engine.syncNow();
    expect((await b.knownHosts.lines()).sort()).toEqual(['from-b.example ssh-ed25519 BBBB', 'trusted-in-manager.example ssh-ed25519 MMMM']);
  });
});

describe('第 4 条：推送失败时照样拉取，空间满时给出用量', () => {
  it('云端空间满：推送被拒，别的设备的修改照样拉下来；状态写出已用和上限', async () => {
    srv = new MockSyncServer({ now: clock.now, quotaBytes: 20_000 });
    const [a, b] = await twoClients();
    clock.advance(1000);
    a.stores.snippets.set((list) => [...list, snippet('snp_big', '大脚本', 'x'.repeat(30_000))]);
    editServer(b, 'srv_1', { name: 'B 改的' });
    await b.engine.syncNow();
    expect(b.status.get().state).toBe('ok');

    clock.advance(1000);
    await a.engine.syncNow();
    expect(serverNamed(a, 'srv_1')).toBe('B 改的');
    expect(a.status.get().state).toBe('error');
    expect(a.status.get().message).toMatch(/^云端空间已满（已用 .+ \/ .+），请在同步服务的管理后台提高空间上限$/);
    expect(a.engine.session!.pending).toContain('snippet/snp_big');
  });
});

describe('第 5 条：失败的原因说清楚，重启后不显示成已同步', () => {
  it('过大的那条：重启后仍显示无法上传，改小以后照常上传', async () => {
    const [a] = await twoClients();
    clock.advance(1000);
    a.stores.snippets.set((list) => [...list, snippet('snp_huge', '超大', 'x'.repeat(70_000))]);
    await a.engine.syncNow();
    expect(a.status.get()).toMatchObject({ state: 'error', message: '部分数据过大，无法上传' });

    await restart(a);
    clock.advance(1000);
    await a.engine.syncNow();
    expect(a.status.get()).toMatchObject({ state: 'error', message: '部分数据过大，无法上传' });

    a.stores.snippets.set((list) => list.map((s) => (s.id === 'snp_huge' ? { ...s, cmd: 'echo ok' } : s)));
    clock.advance(1000);
    await a.engine.syncNow();
    expect(a.status.get().state).toBe('ok');
    expect(srv.record('ops', 'snippet', 'snp_huge')).toBeTruthy();
  });

  it('同步服务没配 PEPPER：说出是部署配置的问题，而不是只给 HTTP 500', async () => {
    const a = await makeClient(srv, clock, 'A');
    srv.failNext = { status: 500, body: { error: 'misconfigured', message: '同步服务配置不完整：未设置 PEPPER' } };
    await expect(registerClient(a)).rejects.toThrow('注册失败：同步服务的部署配置有误，请对照部署文档检查 PEPPER 等设置');
    srv.failNext = { status: 500, body: { error: 'misconfigured', message: '同步服务配置不完整：未设置 PEPPER' } };
    await expect(account.serverInfo(a.engine.fetchFn, 'https://sync.test')).rejects.toThrow(
      '无法连接同步服务器：同步服务的部署配置有误，请对照部署文档检查 PEPPER 等设置',
    );
  });

  it('本机名称超过 64 个字：本机就拦下并说明，不发给服务器', async () => {
    const [a] = await twoClients();
    const before = srv.requests.length;
    await expect(account.renameDevice(a.engine, '名'.repeat(65))).rejects.toThrow('本机名称不能超过 64 个字符');
    expect(srv.requests.length).toBe(before);
    await account.renameDevice(a.engine, '名'.repeat(64));
    expect(a.engine.session!.deviceName).toBe('名'.repeat(64));
  });

  it('系统给的电脑名称超过 64 个字：注册时截短，不被服务器拒绝', async () => {
    const a = await makeClient(srv, clock, 'M'.repeat(80));
    await registerClient(a);
    expect(a.engine.session!.deviceName).toBe('M'.repeat(64));
  });

  it('本机名称含控制字符：改名时拦下；系统给的名称里的控制字符去掉', async () => {
    const [a] = await twoClients();
    await expect(account.renameDevice(a.engine, 'Mac\u0007Book')).rejects.toThrow('本机名称不能包含控制字符');
    expect(account.cleanDeviceName('  Kai\u0000ros 的 Mac\n ')).toBe('Kairos 的 Mac');
    // 按字符数截，不把表情符号截成半个
    expect(account.cleanDeviceName('😀'.repeat(70))).toBe('😀'.repeat(64));
  });
});

describe('第 5 条：解不开的记录重启后仍提示，重试时真的再试', () => {
  /** 把服务器上这条的内容换成解不开的（序号、时间戳不变），返回原来那份 */
  function breakRecord(collection: string, id: string) {
    const good = srv.record('ops', collection, id)!;
    srv.accounts.get('ops')!.records.set(`${collection}/${id}`, { ...good, data: btoa('broken') });
    return good;
  }

  async function brokenOnA(): Promise<[TestClient, TestClient, ReturnType<typeof breakRecord>]> {
    const [a, b] = await twoClients();
    clock.advance(1000);
    editServer(b, 'srv_1', { name: 'B 改的' });
    await b.engine.syncNow();
    const good = breakRecord('server', 'srv_1');
    clock.advance(1000);
    await a.engine.syncNow();
    expect(a.status.get()).toMatchObject({ state: 'error', message: '部分数据无法解密' });
    return [a, b, good];
  }

  it('重启后仍显示无法解密；服务器上那条修好后，平常的同步拿不到，单击「重试」会重新拉取', async () => {
    const [a, , good] = await brokenOnA();
    await restart(a);
    clock.advance(1000);
    await a.engine.syncNow();
    expect(a.status.get()).toMatchObject({ state: 'error', message: '部分数据无法解密' });

    srv.accounts.get('ops')!.records.set('server/srv_1', good);
    clock.advance(1000);
    await a.engine.syncNow();
    expect(a.status.get().state).toBe('error');
    await a.engine.syncNow({ retryUndecryptable: true });
    expect(a.status.get().state).toBe('ok');
    expect(serverNamed(a, 'srv_1')).toBe('B 改的');
    expect(a.engine.session!.undecryptable).toEqual({});
  });

  it('重试时还是解不开：继续提示；那条已经从服务器上没了：提示消失', async () => {
    const [a] = await brokenOnA();
    await a.engine.syncNow({ retryUndecryptable: true });
    expect(a.status.get()).toMatchObject({ state: 'error', message: '部分数据无法解密' });
    srv.accounts.get('ops')!.records.delete('server/srv_1');
    await a.engine.syncNow({ retryUndecryptable: true });
    expect(a.status.get().state).toBe('ok');
  });

  it('别的设备传来能解开的新版本：提示自动消失', async () => {
    const [a, b] = await brokenOnA();
    clock.advance(1000);
    editServer(b, 'srv_1', { name: 'B 又改的' });
    await b.engine.syncNow();
    clock.advance(1000);
    await a.engine.syncNow();
    expect(a.status.get().state).toBe('ok');
    expect(serverNamed(a, 'srv_1')).toBe('B 又改的');
  });

  it('以本机为准覆盖云端：解不开的那条被盖掉，提示消失，重启后也不再出现', async () => {
    const [a] = await brokenOnA();
    clock.advance(1000);
    await account.overwriteCloud(a.engine);
    expect(a.status.get().state).toBe('ok');
    await restart(a);
    clock.advance(1000);
    await a.engine.syncNow();
    expect(a.status.get().state).toBe('ok');
  });

  it('第一次登录时就有解不开的（普通记录和密码）：重启后仍提示', async () => {
    await twoClients();
    breakRecord('server', 'srv_1');
    breakRecord('secret', 'srv_1.password');
    const c = await makeClient(srv, clock, 'C');
    await loginClient(c);
    expect(c.status.get()).toMatchObject({ state: 'error', message: '部分数据无法解密' });
    expect(Object.keys(c.engine.session!.undecryptable).sort()).toEqual(['secret/srv_1.password', 'server/srv_1']);
    await restart(c);
    clock.advance(1000);
    await c.engine.syncNow();
    expect(c.status.get()).toMatchObject({ state: 'error', message: '部分数据无法解密' });
  });
});

describe('KnownHostsStore 的比较后写入', () => {
  it('一直被别的窗口抢先改：重做 10 次后报错，不硬写', async () => {
    const vault = memoryVault({ known_hosts: 'a\n' });
    let tries = 0;
    const secrets: SecretStore = {
      available: true,
      get: (id) => vault.get(id),
      set: (id, v) => vault.set(id, v),
      remove: (id) => vault.remove(id),
      setIf: async () => {
        tries++;
        return false;
      },
    };
    await expect(new KnownHostsStore(secrets).editLines((l) => [...l, 'b'])).rejects.toThrow('无法保存服务器指纹：其他窗口正在修改，请稍后重试');
    expect(tries).toBe(10);
    expect(vault.map.get('known_hosts')).toBe('a\n');
  });

  it('读不出来：lines 报错，写入也不做（不会拿空内容加一行盖掉原来的）', async () => {
    const vault = memoryVault({ known_hosts: 'a\n' });
    const secrets: SecretStore = {
      available: true,
      get: async () => {
        throw new Error('用户拒绝了钥匙串访问');
      },
      set: (id, v) => vault.set(id, v),
      remove: (id) => vault.remove(id),
      setIf: (id, e, v) => vault.setIf!(id, e, v),
    };
    const store = new KnownHostsStore(secrets);
    await expect(store.lines()).rejects.toThrow('用户拒绝了钥匙串访问');
    await expect(store.editLines((l) => [...l, 'b'])).rejects.toThrow('用户拒绝了钥匙串访问');
    expect(vault.map.get('known_hosts')).toBe('a\n');
  });

  it('平台没有 setIf（网页端没有保险箱）：照旧读改写', async () => {
    const vault = memoryVault();
    const secrets: SecretStore = { available: true, get: (id) => vault.get(id), set: (id, v) => vault.set(id, v), remove: (id) => vault.remove(id) };
    const store = new KnownHostsStore(secrets);
    await store.editLines(() => ['a']);
    await store.editLines((l) => [...l, 'b']);
    expect(await store.lines()).toEqual(['a', 'b']);
  });
});
