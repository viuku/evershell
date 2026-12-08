import { describe, expect, it } from 'vitest';
import type { FileEntry, SshSession, TransferProgress } from '../../types';
import { EditorDocs } from '../editor-docs';
import {
  decodeText,
  EDIT_MAX_BYTES,
  encodeText,
  localChannelPair,
  RemoteEdit,
  sameServer,
  type SessionDirectory,
} from '../remote-edit';
import type { SessionInfo } from '../session-manager';

const enc = (s: string) => new TextEncoder().encode(s);
/** 等消息在两头之间来回几趟 */
const settle = () => new Promise((r) => setTimeout(r, 0));
const settleMany = async (n = 8) => {
  for (let i = 0; i < n; i++) await settle();
};

describe('decodeText', () => {
  it('普通文本', () => {
    expect(decodeText(enc('user www-data;\nworker_processes auto;\n'))).toEqual({
      text: 'user www-data;\nworker_processes auto;\n',
      eol: '\n',
      bom: false,
    });
  });

  it('Windows 换行统一成 \\n，记下来保存时换回去', () => {
    const d = decodeText(enc('a\r\nb\r\nc'));
    expect(d).toEqual({ text: 'a\nb\nc', eol: '\r\n', bom: false });
    expect(new TextDecoder().decode(encodeText(d!.text, d!.eol, d!.bom))).toBe('a\r\nb\r\nc');
  });

  it('换行混着的按多数算', () => {
    expect(decodeText(enc('a\nb\nc\r\nd'))?.eol).toBe('\n');
    expect(decodeText(enc('a\r\nb\r\nc\nd'))?.eol).toBe('\r\n');
  });

  it('BOM 去掉，保存时加回去', () => {
    const bytes = new Uint8Array([0xef, 0xbb, 0xbf, ...enc('中文')]);
    const d = decodeText(bytes);
    expect(d).toEqual({ text: '中文', eol: '\n', bom: true });
    expect([...encodeText(d!.text, d!.eol, d!.bom)]).toEqual([...bytes]);
  });

  it('有 0 字节或不是 UTF-8 的不当文本', () => {
    expect(decodeText(new Uint8Array([0x89, 0x50, 0x4e, 0x47, 0x00, 0x01]))).toBeNull();
    expect(decodeText(new Uint8Array([0xc4, 0xe3, 0xba, 0xc3]))).toBeNull(); // GBK 的“你好”
  });

  it('空文件能打开', () => {
    expect(decodeText(new Uint8Array())).toEqual({ text: '', eol: '\n', bom: false });
  });
});

/** 只实现编辑器用到的几个方法 */
class FakeSession {
  files = new Map<string, { data: Uint8Array; mtime: number }>();
  uploads: string[] = [];
  clock = 1000;

  put(path: string, text: string | Uint8Array): void {
    this.files.set(path, { data: typeof text === 'string' ? enc(text) : text, mtime: ++this.clock });
  }

  stat = async (path: string): Promise<FileEntry> => {
    const f = this.files.get(path);
    if (!f) throw new Error('文件不存在');
    return { name: path.split('/').pop()!, kind: 'file', size: f.data.length, mtime: f.mtime, perm: '-rw-r--r--', owner: 'root', group: 'root' };
  };

  readFile = async (path: string, max: number, onProgress?: (p: TransferProgress) => void): Promise<Uint8Array> => {
    const f = this.files.get(path);
    if (!f) throw new Error('文件不存在');
    if (f.data.length > max) throw new Error('超过了上限');
    onProgress?.({ done: 0, total: f.data.length });
    onProgress?.({ done: f.data.length, total: f.data.length });
    return f.data;
  };

  /** 上传卡在一半，测进度用 */
  hold: Promise<void> | null = null;
  /** 上传到一半失败 */
  fail = false;

  upload = async (path: string, data: Blob, onProgress?: (p: TransferProgress) => void): Promise<void> => {
    onProgress?.({ done: Math.floor(data.size / 2), total: data.size });
    if (this.hold) await this.hold;
    if (this.fail) throw new Error('连接已断开');
    onProgress?.({ done: data.size, total: data.size });
    const text = await data.text();
    this.uploads.push(text);
    this.put(path, text);
  };

  asSession(): SshSession {
    return this as unknown as SshSession;
  }
}

function setup() {
  const fake = new FakeSession();
  const [mainPort, editorPort] = localChannelPair();
  let shown = 0;
  const saved: string[] = [];
  let connected = true;
  const main = new RemoteEdit(
    mainPort,
    (sid) => (sid === 's1' && connected ? { session: fake.asSession(), host: 'root@web-01' } : null),
    () => {
      shown++;
    },
    (_sid, path) => saved.push(path),
  );
  main.start();
  const dirty: boolean[] = [];
  const docs = new EditorDocs(editorPort, (d) => dirty.push(d));
  return {
    fake,
    main,
    docs,
    saved,
    dirty,
    shown: () => shown,
    disconnect: () => {
      connected = false;
    },
  };
}

describe('RemoteEdit 和 EditorDocs', () => {
  it('打开：编辑窗口准备好之前的消息先攒着', async () => {
    const t = setup();
    t.fake.put('/etc/nginx/nginx.conf', 'a\r\nb\r\n');
    expect(await t.main.open('s1', '/etc/nginx/nginx.conf')).toEqual({ kind: 'opened' });
    expect(t.shown()).toBe(1);
    await settle();
    expect(t.docs.store.get().tabs).toEqual([]);

    t.docs.start();
    await settle();
    const [tab] = t.docs.store.get().tabs;
    expect(tab).toMatchObject({ name: 'nginx.conf', path: '/etc/nginx/nginx.conf', host: 'root@web-01', eol: '\r\n', loadSeq: 1 });
    expect(t.docs.store.get().activeId).toBe(tab!.id);
    expect(t.docs.takeText(tab!.id)).toBe('a\nb\n');
    expect(t.docs.takeText(tab!.id)).toBeNull();
  });

  it('打开、保存、重新载入都报进度', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/f', 'abcdefgh');
    const seen: number[] = [];
    await t.main.open('s1', '/f', (p) => seen.push(p.done));
    expect(seen).toEqual([0, 8]);
    await settle();
    const id = t.docs.store.get().activeId!;

    let release!: () => void;
    t.fake.hold = new Promise((r) => (release = r));
    t.docs.save(id, '12345678');
    expect(t.docs.store.get().tabs[0]).toMatchObject({ status: 'saving', progress: null });
    for (let i = 0; i < 5; i++) await settle();
    expect(t.docs.store.get().tabs[0]!.progress).toBe(0.5);
    release();
    for (let i = 0; i < 5; i++) await settle();
    expect(t.docs.store.get().tabs[0]).toMatchObject({ status: 'saved', progress: null });

    t.fake.hold = null;
    t.docs.reload(id);
    expect(t.docs.store.get().tabs[0]!.status).toBe('loading');
    for (let i = 0; i < 5; i++) await settle();
    expect(t.docs.store.get().tabs[0]).toMatchObject({ status: 'idle', progress: null, loadSeq: 2 });
  });

  it('同一个文件再打开只是切过去', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/a', 'x');
    t.fake.put('/b', 'y');
    await t.main.open('s1', '/a');
    await t.main.open('s1', '/b');
    await settle();
    const [a] = t.docs.store.get().tabs;
    await t.main.open('s1', '//a');
    await settle();
    expect(t.docs.store.get().tabs).toHaveLength(2);
    expect(t.docs.store.get().activeId).toBe(a!.id);
    expect(t.main.openCount).toBe(2);
  });

  it('太大、不是文本的不打开', async () => {
    const t = setup();
    t.fake.put('/big', new Uint8Array(EDIT_MAX_BYTES + 1).fill(97));
    t.fake.put('/bin', new Uint8Array([1, 0, 2]));
    expect(await t.main.open('s1', '/big')).toEqual({ kind: 'too-large', size: EDIT_MAX_BYTES + 1 });
    expect(await t.main.open('s1', '/bin')).toEqual({ kind: 'not-text' });
    expect(t.main.openCount).toBe(0);
    await expect(t.main.open('s2', '/big')).rejects.toThrow('会话未连接');
  });

  it('保存：换行符换回去，上传后状态变成已保存', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/etc/hosts', 'a\r\n');
    await t.main.open('s1', '/etc/hosts');
    await settle();
    const id = t.docs.store.get().activeId!;
    t.docs.setDirty(id, true);
    expect(t.dirty.at(-1)).toBe(true);
    t.docs.save(id, 'a\nb\n');
    expect(t.docs.store.get().tabs[0]!.status).toBe('saving');
    await settle();
    await settle();
    expect(t.fake.uploads).toEqual(['a\r\nb\r\n']);
    expect(t.docs.store.get().tabs[0]).toMatchObject({ status: 'saved', error: null });
    expect(t.saved).toEqual(['/etc/hosts']);

    // 刚存过再存不算冲突（记下了新的修改时间）
    t.docs.save(id, 'c\n');
    await settle();
    await settle();
    expect(t.fake.uploads).toHaveLength(2);
  });

  it('服务器上的文件被别人改过：先问，仍然保存才覆盖', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/f', 'old');
    await t.main.open('s1', '/f');
    await settle();
    const id = t.docs.store.get().activeId!;
    t.fake.put('/f', 'someone else');
    t.docs.save(id, 'mine');
    await settle();
    await settle();
    expect(t.fake.uploads).toEqual([]);
    expect(t.docs.store.get().tabs[0]!.conflict).toEqual({ remoteMtime: t.fake.clock });

    t.docs.save(id, 'mine', true);
    await settle();
    await settle();
    expect(t.fake.uploads).toEqual(['mine']);
    expect(t.docs.store.get().tabs[0]).toMatchObject({ status: 'saved', conflict: null });
  });

  it('服务器上的文件没了也算冲突', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/f', 'old');
    await t.main.open('s1', '/f');
    await settle();
    t.fake.files.delete('/f');
    t.docs.save(t.docs.store.get().activeId!, 'x');
    await settle();
    await settle();
    expect(t.docs.store.get().tabs[0]!.conflict).toEqual({ remoteMtime: null });
  });

  it('重新载入换掉文字', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/f', 'one');
    await t.main.open('s1', '/f');
    await settle();
    const id = t.docs.store.get().activeId!;
    t.docs.takeText(id);
    t.docs.setDirty(id, true);
    t.fake.put('/f', 'two\r\n');
    t.docs.reload(id);
    await settle();
    await settle();
    expect(t.docs.store.get().tabs[0]).toMatchObject({ loadSeq: 2, dirty: false, eol: '\r\n' });
    expect(t.docs.takeText(id)).toBe('two\n');
    expect(t.dirty.at(-1)).toBe(false);
  });

  it('会话断开时保存失败，说清原因', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/f', 'x');
    await t.main.open('s1', '/f');
    await settle();
    t.disconnect();
    t.docs.save(t.docs.store.get().activeId!, 'y');
    await settle();
    expect(t.docs.store.get().tabs[0]).toMatchObject({ status: 'error', error: '会话已断开，请重新连接后再保存' });
  });

  it('关掉文件、编辑器整个关掉，主窗口都忘掉它们', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/a', 'x');
    t.fake.put('/b', 'y');
    await t.main.open('s1', '/a');
    await t.main.open('s1', '/b');
    await settle();
    const [a, b] = t.docs.store.get().tabs;
    t.docs.close(b!.id);
    expect(t.docs.store.get().activeId).toBe(a!.id);
    await settle();
    expect(t.main.openCount).toBe(1);

    t.docs.closeAll(true);
    await settle();
    expect(t.main.openCount).toBe(0);
    // 编辑器没了以后再打开，要等它重新说 ready 才发
    await t.main.open('s1', '/a');
    await settle();
    expect(t.docs.store.get().tabs).toEqual([]);
  });
});

describe('上传中再次保存', () => {
  async function opened(text = 'v0') {
    const t = setup();
    t.docs.start();
    t.fake.put('/f', text);
    await t.main.open('s1', '/f');
    await settle();
    const id = t.docs.store.get().activeId!;
    const tab = () => t.docs.store.get().tabs[0]!;
    return { t, id, tab };
  }

  it('这次传完接着传最新的那份；中间状态仍是正在上传，存好的编号如实', async () => {
    const { t, id, tab } = await opened();
    let release1!: () => void;
    t.fake.hold = new Promise((r) => (release1 = r));
    const s1 = t.docs.save(id, 'v1');
    await settleMany();
    // 正在上传时连按两次：只记最新的
    const s2 = t.docs.save(id, 'v2');
    const s3 = t.docs.save(id, 'v3');
    expect(s1).not.toBeNull();
    expect(s2).not.toBe(s1);
    expect(tab()).toMatchObject({ status: 'saving', savedSeq: null });

    let release2!: () => void;
    t.fake.hold = new Promise((r) => (release2 = r));
    release1();
    await settleMany();
    expect(t.fake.uploads).toEqual(['v1']);
    expect(tab()).toMatchObject({ status: 'saving', savedSeq: s1 });

    release2();
    await settleMany();
    expect(t.fake.uploads).toEqual(['v1', 'v3']);
    expect(tab()).toMatchObject({ status: 'saved', savedSeq: s3, conflict: null });
  });

  it('上传失败时，上传期间又按的那次不再发，等用户看了原因再存', async () => {
    const { t, id, tab } = await opened();
    let release!: () => void;
    t.fake.hold = new Promise((r) => (release = r));
    t.fake.fail = true;
    t.docs.save(id, 'v1');
    await settleMany();
    t.docs.save(id, 'v2');
    release();
    await settleMany();
    expect(tab()).toMatchObject({ status: 'error', error: '保存失败：连接已断开' });
    t.fake.fail = false;
    await settleMany();
    expect(t.fake.uploads).toEqual([]);

    // 再存一次就正常传
    t.docs.save(id, 'v2');
    await settleMany();
    expect(t.fake.uploads).toEqual(['v2']);
    expect(tab().status).toBe('saved');
  });

  it('正在重新载入时不存', async () => {
    const { t, id } = await opened();
    t.docs.reload(id);
    expect(t.docs.save(id, 'x')).toBeNull();
  });
});

describe('关会话标签', () => {
  it('主窗口知道哪些文件没保存', async () => {
    const t = setup();
    t.docs.start();
    t.fake.put('/etc/a.conf', 'x');
    t.fake.put('/etc/b.conf', 'y');
    await t.main.open('s1', '/etc/a.conf');
    await t.main.open('s1', '/etc/b.conf');
    await settle();
    const [a, b] = t.docs.store.get().tabs;
    t.docs.setDirty(a!.id, true);
    t.docs.setDirty(b!.id, true);
    await settle();
    expect(t.main.unsavedIn('s1')).toEqual(['a.conf', 'b.conf']);
    expect(t.main.unsavedIn('s2')).toEqual([]);

    t.docs.setDirty(a!.id, false);
    t.docs.reload(b!.id);
    await settleMany();
    expect(t.main.unsavedIn('s1')).toEqual([]);
  });

  it('标签关掉后，重新连上同一台服务器（新标签）就能接着保存', async () => {
    const old = new FakeSession();
    old.put('/etc/hosts', 'a\n');
    const fresh = new FakeSession();
    fresh.files = old.files;
    const [mainPort, editorPort] = localChannelPair();
    // 现在连着的会话标签；s1 是打开文件的那个
    type Live = { id: string; host: string; port: number; user: string; fake: FakeSession };
    let live: Live[] = [{ id: 's1', host: 'web-01.example', port: 22, user: 'root', fake: old }];
    const info = (s: Live) => ({ id: s.id, name: 'web-01', host: s.host, port: s.port, user: s.user }) as SessionInfo;
    const directory: SessionDirectory = {
      getSnapshot: () => ({ tabs: live.map((s) => ({ id: s.id, session: info(s), info: null })), activeId: null, groups: {} }),
      connected: (id) => {
        const s = live.find((x) => x.id === id);
        return s ? { session: s.fake.asSession(), info: info(s) } : null;
      },
    };
    const refreshed: string[] = [];
    const main = new RemoteEdit(
      mainPort,
      (sid) => {
        const c = directory.connected(sid);
        return c ? { session: c.session, host: `${c.info.user}@${c.info.name}` } : null;
      },
      () => {},
      (sid) => refreshed.push(sid),
    );
    main.start();
    const docs = new EditorDocs(editorPort);
    docs.start();
    await main.open('s1', '/etc/hosts');
    await settle();
    const id = docs.store.get().activeId!;
    const tab = () => docs.store.get().tabs[0]!;

    // 关掉 s1 的标签
    main.releaseSession({ id: 's1', host: 'web-01.example', port: 22, user: 'root' }, directory);
    live = [];
    docs.save(id, 'b\n');
    await settleMany();
    expect(tab()).toMatchObject({ status: 'error', error: '会话已断开，请重新连接后再保存' });

    // 换了用户名的不算同一台
    live = [{ id: 's5', host: 'web-01.example', port: 22, user: 'deploy', fake: fresh }];
    docs.save(id, 'b\n');
    await settleMany();
    expect(tab().status).toBe('error');

    live.push({ id: 's6', host: 'WEB-01.example', port: 22, user: 'root', fake: fresh });
    docs.save(id, 'b\n');
    await settleMany();
    expect(tab().status).toBe('saved');
    expect(fresh.uploads).toEqual(['b\n']);
    expect(refreshed).toEqual(['s6']);

    // 从新标签再打开同一个文件：切过去，不开第二份
    await main.open('s6', '/etc/hosts');
    await settle();
    expect(main.openCount).toBe(1);
  });

  it('原标签断开但没关，另开新标签连上同一台服务器，也能接着保存', async () => {
    const old = new FakeSession();
    old.put('/etc/hosts', 'a\n');
    const fresh = new FakeSession();
    fresh.files = old.files;
    const [mainPort, editorPort] = localChannelPair();
    type Live = { id: string; host: string; port: number; user: string; fake: FakeSession; up: boolean };
    const live: Live[] = [{ id: 's1', host: 'web-01.example', port: 22, user: 'root', fake: old, up: true }];
    const info = (s: Live) => ({ id: s.id, name: 'web-01', host: s.host, port: s.port, user: s.user }) as SessionInfo;
    const directory: SessionDirectory = {
      getSnapshot: () => ({ tabs: live.map((s) => ({ id: s.id, session: info(s), info: null })), activeId: null, groups: {} }),
      connected: (id) => {
        const s = live.find((x) => x.id === id && x.up);
        return s ? { session: s.fake.asSession(), info: info(s) } : null;
      },
    };
    const main = new RemoteEdit(
      mainPort,
      (sid) => {
        const c = directory.connected(sid);
        return c ? { session: c.session, host: `${c.info.user}@${c.info.name}` } : null;
      },
      () => {},
      undefined,
      directory,
    );
    main.start();
    const docs = new EditorDocs(editorPort);
    docs.start();
    await main.open('s1', '/etc/hosts');
    await settle();
    const id = docs.store.get().activeId!;
    const tab = () => docs.store.get().tabs[0]!;

    // s1 断开了，标签还在；没有别的连着同一台的会话
    live[0]!.up = false;
    docs.save(id, 'b\n');
    await settleMany();
    expect(tab()).toMatchObject({ status: 'error', error: '会话已断开，请重新连接后再保存' });

    // 新开 s2 连上同一台：不用回原标签重连就能存
    live.push({ id: 's2', host: 'web-01.example', port: 22, user: 'root', fake: fresh, up: true });
    docs.save(id, 'b\n');
    await settleMany();
    expect(tab().status).toBe('saved');
    expect(fresh.uploads).toEqual(['b\n']);
  });

  it('sameServer：主机不分大小写，端口和用户名都要一样', () => {
    const a = { host: 'Web-01', port: 22, user: 'root' };
    expect(sameServer(a, { host: 'web-01', port: 22, user: 'root' })).toBe(true);
    expect(sameServer(a, { host: 'web-01', port: 2222, user: 'root' })).toBe(false);
    expect(sameServer(a, { host: 'web-01', port: 22, user: 'admin' })).toBe(false);
  });
});
