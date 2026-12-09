import { describe, expect, it } from 'vitest';
import type { HostKeyInfo, SecretStore } from '../../types';
import {
  applyHostKeyDecision,
  hostKeyTypes,
  KnownHostsStore,
  lineFor,
  rdpCertLine,
  setRdpCert,
  uniqueFingerprints,
  withTrustOnce,
} from '../known-hosts';

function memorySecrets(): SecretStore & { data: Map<string, string> } {
  const data = new Map<string, string>();
  return {
    data,
    available: true,
    get: async (id) => data.get(id) ?? null,
    set: async (id, v) => void data.set(id, v),
    remove: async (id) => void data.delete(id),
  };
}

const keyA: HostKeyInfo = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:aaa', openssh: 'ssh-ed25519 AAAAkeyA' };
const keyB: HostKeyInfo = { algorithm: 'ssh-ed25519', fingerprint: 'SHA256:bbb', openssh: 'ssh-ed25519 AAAAkeyB' };

describe('KnownHostsStore', () => {
  it('写法和 OpenSSH 一致：22 端口只写主机名，其它端口写 [host]:port', () => {
    expect(lineFor('srv.example', 22, keyA)).toBe('srv.example ssh-ed25519 AAAAkeyA');
    expect(lineFor('10.0.0.5', 2222, keyA)).toBe('[10.0.0.5]:2222 ssh-ed25519 AAAAkeyA');
  });

  it('信任后追加一行，存在保险箱里', async () => {
    const secrets = memorySecrets();
    const store = new KnownHostsStore(secrets);
    await store.trust('a.example', 22, keyA);
    await store.trust('b.example', 2200, keyB);
    expect(await store.load()).toBe('a.example ssh-ed25519 AAAAkeyA\n[b.example]:2200 ssh-ed25519 AAAAkeyB\n');
    expect(secrets.data.has('known_hosts')).toBe(true);
  });

  it('更新指纹只删属于这台服务器的旧行，别的记录和带通配的行原样保留', async () => {
    const secrets = memorySecrets();
    secrets.data.set(
      'known_hosts',
      '# 从 OpenSSH 导入\nother.example ssh-ed25519 AAAAkeyB\nsrv.example ssh-ed25519 AAAAkeyA\n*.example ssh-ed25519 AAAAkeyA\n',
    );
    const store = new KnownHostsStore(secrets);
    await store.replace({
      kind: 'changed',
      host: 'srv.example',
      port: 22,
      key: keyB,
      recorded: [
        { key: keyA, line: 'srv.example ssh-ed25519 AAAAkeyA', exact: true },
        { key: keyA, line: '*.example ssh-ed25519 AAAAkeyA', exact: false },
      ],
    });
    expect(await store.load()).toBe(
      '# 从 OpenSSH 导入\nother.example ssh-ed25519 AAAAkeyB\n*.example ssh-ed25519 AAAAkeyA\nsrv.example ssh-ed25519 AAAAkeyB\n',
    );
  });

  it('同时信任两台不会互相覆盖', async () => {
    const store = new KnownHostsStore(memorySecrets());
    await Promise.all([store.trust('a', 22, keyA), store.trust('b', 22, keyB)]);
    const text = await store.load();
    expect(text).toContain('a ssh-ed25519 AAAAkeyA');
    expect(text).toContain('b ssh-ed25519 AAAAkeyB');
  });

  it('读不出保险箱时当作空记录', async () => {
    const store = new KnownHostsStore({
      available: true,
      get: async () => {
        throw new Error('钥匙串拒绝访问');
      },
      set: async () => {},
      remove: async () => {},
    });
    expect(await store.load()).toBe('');
  });
});

describe('KnownHostsStore 读不出来时不覆盖', () => {
  /** 保险箱里有记录，调了 fail() 之后读失败（钥匙串一时拒绝访问之类）；记下每次写入 */
  function flakySecrets(initial: string) {
    const writes: string[] = [];
    let failing = false;
    const secrets: SecretStore = {
      available: true,
      get: async () => {
        if (failing) throw new Error('钥匙串拒绝访问');
        return initial;
      },
      set: async (_id, v) => void writes.push(v),
      remove: async () => {},
    };
    return { secrets, writes, fail: () => (failing = true) };
  }

  it('信任新服务器时读不出旧记录：不写入、报错，旧记录原样留着', async () => {
    const s = flakySecrets('old.example ssh-ed25519 AAAAkeyB\n');
    const store = new KnownHostsStore(s.secrets);
    s.fail();
    await expect(store.trust('a.example', 22, keyA)).rejects.toThrow('为避免将其覆盖');
    expect(s.writes).toEqual([]);
  });

  it('更新密钥、同步改写时读不出来也一样中止', async () => {
    const s = flakySecrets('h ssh-ed25519 AAAAkeyA\n');
    const store = new KnownHostsStore(s.secrets);
    s.fail();
    await expect(
      store.replace({ kind: 'changed', host: 'h', port: 22, key: keyB, recorded: [{ key: keyA, line: 'h ssh-ed25519 AAAAkeyA', exact: true }] }),
    ).rejects.toThrow();
    await expect(store.editLines(() => [])).rejects.toThrow();
    expect(s.writes).toEqual([]);
  });

  it('同步读全部行时读不出来就抛错，不当成没有记录；连接校验照旧当作空记录', async () => {
    const s = flakySecrets('h ssh-ed25519 AAAAkeyA\n');
    const store = new KnownHostsStore(s.secrets);
    expect(await store.lines()).toEqual(['h ssh-ed25519 AAAAkeyA']);
    s.fail();
    await expect(store.lines()).rejects.toThrow();
    expect(await store.load()).toBe('');
  });

  it('一次读失败不影响排在后面的修改', async () => {
    const secrets = memorySecrets();
    let failOnce = true;
    const get = secrets.get;
    secrets.get = async (id) => {
      if (failOnce) {
        failOnce = false;
        throw new Error('钥匙串拒绝访问');
      }
      return get(id);
    };
    const store = new KnownHostsStore(secrets);
    await expect(store.trust('a', 22, keyA)).rejects.toThrow();
    await store.trust('b', 22, keyB);
    expect(await store.load()).toBe('b ssh-ed25519 AAAAkeyB\n');
  });

  it('网页端（没有保险箱）存不进本地存储时报错', async () => {
    (globalThis as { localStorage?: unknown }).localStorage = {
      getItem: () => null,
      setItem: () => {
        throw Object.assign(new Error('quota'), { name: 'QuotaExceededError' });
      },
      removeItem: () => {},
    };
    try {
      const store = new KnownHostsStore({ ...memorySecrets(), available: false });
      await expect(store.trust('a', 22, keyA)).rejects.toThrow('本机存储空间不足');
    } finally {
      delete (globalThis as { localStorage?: unknown }).localStorage;
    }
  });
});

describe('记录里的密钥类型和指纹', () => {
  const rsa: HostKeyInfo = { algorithm: 'ssh-rsa', fingerprint: 'SHA256:rrr', openssh: 'ssh-rsa AAAArsa' };
  const entries = [
    { key: rsa, line: 'h ssh-rsa AAAArsa', exact: true },
    { key: keyA, line: 'h ssh-ed25519 AAAAkeyA', exact: true },
    { key: rsa, line: 'h,10.0.0.1 ssh-rsa AAAArsa', exact: false },
  ];

  it('去重、照原顺序', () => {
    expect(hostKeyTypes(entries)).toEqual(['ssh-rsa', 'ssh-ed25519']);
    expect(uniqueFingerprints(entries)).toEqual(['SHA256:rrr', 'SHA256:aaa']);
  });
});

describe('applyHostKeyDecision', () => {
  const unknown = { kind: 'unknown' as const, host: 'h', port: 2222, key: keyA, otherTypes: [] };
  const changed = {
    kind: 'changed' as const,
    host: 'h',
    port: 22,
    key: keyB,
    recorded: [{ key: keyA, line: 'h ssh-ed25519 AAAAkeyA', exact: true }],
  };

  it('接受并保存：记下后重连', async () => {
    const store = new KnownHostsStore(memorySecrets());
    expect(await applyHostKeyDecision(store, unknown, 'trust')).toEqual({ retry: true, trustOnce: '' });
    expect(await store.load()).toBe('[h]:2222 ssh-ed25519 AAAAkeyA\n');
  });

  it('仅本次接受：不保存，只给这一次的临时记录', async () => {
    const store = new KnownHostsStore(memorySecrets());
    const outcome = await applyHostKeyDecision(store, unknown, 'once');
    expect(outcome).toEqual({ retry: true, trustOnce: '[h]:2222 ssh-ed25519 AAAAkeyA' });
    expect(await store.load()).toBe('');
    expect(withTrustOnce('a b c', '[h]:2222 ssh-ed25519 AAAAkeyA')).toBe('a b c\n[h]:2222 ssh-ed25519 AAAAkeyA\n');
  });

  it('密钥变了只有“更新”能连，“仅本次接受”不算数', async () => {
    const secrets = memorySecrets();
    secrets.data.set('known_hosts', 'h ssh-ed25519 AAAAkeyA\n');
    const store = new KnownHostsStore(secrets);
    expect(await applyHostKeyDecision(store, changed, 'once')).toEqual({ retry: false });
    expect(await applyHostKeyDecision(store, changed, 'trust')).toEqual({ retry: false });
    expect(await store.load()).toBe('h ssh-ed25519 AAAAkeyA\n');
    expect(await applyHostKeyDecision(store, changed, 'update')).toEqual({ retry: true, trustOnce: '' });
    expect(await store.load()).toBe('h ssh-ed25519 AAAAkeyB\n');
  });

  it('取消就不连', async () => {
    const store = new KnownHostsStore(memorySecrets());
    expect(await applyHostKeyDecision(store, unknown, 'cancel')).toEqual({ retry: false });
  });
});

describe('远程桌面证书记录', () => {
  // 和 crates/rdp-core 的 known::line 测试用同一组值，两边写死同一个期望字符串
  const FP = 'SHA256:q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJo';
  const LINE = '[win-test.local]:3389 x-rdp-cert-sha256 q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJo 2027-06-09';

  it('rdpCertLine 和 Rust 的 known::line 一字不差：主机名小写，指纹去掉 SHA256: 前缀', () => {
    expect(rdpCertLine('Win-Test.local', 3389, FP, '2027-06-09')).toBe(LINE);
  });

  it('没有到期日时省掉最后一段；任何端口都写成 [host]:port', () => {
    expect(rdpCertLine('Win-Test.local', 3389, FP, null)).toBe('[win-test.local]:3389 x-rdp-cert-sha256 q83vEjRWeJq83vEjRWeJq83vEjRWeJq83vEjRWeJo');
    expect(rdpCertLine('10.0.0.5', 22, 'SHA256:abc', '2027-01-01')).toBe('[10.0.0.5]:22 x-rdp-cert-sha256 abc 2027-01-01');
  });

  it('setRdpCert 删掉这台主机这个端口的旧证书行再追加；SSH 行、注释、别的主机和端口的证书行不动', () => {
    const before = [
      '# 从 OpenSSH 导入',
      '[win-test.local]:3389 ssh-ed25519 AAAAkeyA',
      '[win-test.local]:3389 x-rdp-cert-sha256 OLD1 2026-06-09',
      'srv.example ssh-ed25519 AAAAkeyB',
      '[Win-Test.LOCAL]:3389 x-rdp-cert-sha256 OLD2',
      '[win-test.local]:3390 x-rdp-cert-sha256 OTHERPORT',
      '[other.local]:3389 x-rdp-cert-sha256 OTHERHOST 2027-01-01',
    ].join('\n');
    expect(setRdpCert(`${before}\n`, 'WIN-TEST.local', 3389, LINE)).toBe(
      [
        '# 从 OpenSSH 导入',
        '[win-test.local]:3389 ssh-ed25519 AAAAkeyA',
        'srv.example ssh-ed25519 AAAAkeyB',
        '[win-test.local]:3390 x-rdp-cert-sha256 OTHERPORT',
        '[other.local]:3389 x-rdp-cert-sha256 OTHERHOST 2027-01-01',
        LINE,
        '',
      ].join('\n'),
    );
  });

  it('setRdpCert：空记录时只有新的一行；Windows 换行的旧行也认得出', () => {
    expect(setRdpCert('', 'Win-Test.local', 3389, LINE)).toBe(`${LINE}\n`);
    expect(setRdpCert('a ssh-ed25519 AAAAkeyA\r\n[win-test.local]:3389 x-rdp-cert-sha256 OLD 2026-06-09\r\n', 'win-test.local', 3389, LINE)).toBe(
      `a ssh-ed25519 AAAAkeyA\r\n${LINE}\n`,
    );
  });

  it('KnownHostsStore.saveRdpCert 经同一个队列写回保险箱', async () => {
    const secrets = memorySecrets();
    secrets.data.set('known_hosts', 'srv.example ssh-ed25519 AAAAkeyA\n[win-test.local]:3389 x-rdp-cert-sha256 OLD\n');
    const store = new KnownHostsStore(secrets);
    await store.saveRdpCert('win-test.local', 3389, LINE);
    expect(await store.load()).toBe(`srv.example ssh-ed25519 AAAAkeyA\n${LINE}\n`);
  });
});
