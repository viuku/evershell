import { beforeEach, describe, expect, it } from 'vitest';
import type { FileEntry, PermScope, SshSession, TransferProgress } from '../../types';
import { chmodTargets, FileBrowser, packedLocation, removeFastCommand, renameTarget } from '../file-browser';
import { selectOnly } from '../selection';
import { cancelTransfer, localLocation, transfersStore } from '../transfers-store';

const entry = (name: string, kind: FileEntry['kind'] = 'file', size = 10): FileEntry => ({
  name,
  kind,
  size,
  mtime: 0,
  perm: kind === 'link' ? 'lrwxrwxrwx' : '-rw-r--r--',
  owner: 'root',
  group: 'root',
});

/** 等排队的 Promise 跑完 */
const settle = async (n = 5) => {
  for (let i = 0; i < n; i++) await new Promise((r) => setTimeout(r, 0));
};

/** 只实现文件区用到的方法；dirs 是每个目录里有什么，gate 卡住某个目录的 listDir */
class FakeSession {
  dirs = new Map<string, FileEntry[]>([
    ['/home/me', [entry('a.txt'), entry('logs', 'dir')]],
    ['/srv', [entry('a.txt'), entry('b.txt')]],
  ]);
  gates = new Map<string, Promise<void>>();
  failList = new Set<string>();
  calls: string[] = [];
  /** 会话断开：之后一切调用都报错 */
  dead = false;
  /** 第几次上传开始断开（从 1 数） */
  dieOnUpload = 0;
  uploads = 0;
  downloadResult = (path: string) => `/Users/me/Downloads/${path.split('/').pop()} (1)`;

  private check(): void {
    if (this.dead) throw new Error('会话不存在或已关闭');
  }

  homeDir = async () => {
    this.check();
    return '/home/me';
  };

  listDir = async (path: string) => {
    this.check();
    await this.gates.get(path);
    if (this.failList.has(path)) throw new Error('权限不足');
    return this.dirs.get(path) ?? [];
  };

  remove = async (path: string, isDir: boolean) => {
    this.check();
    this.calls.push(`remove ${path}${isDir ? ' (dir)' : ''}`);
  };

  removeFast = async (paths: string[]) => {
    this.check();
    this.calls.push(`rm ${paths.join(' ')}`);
  };

  rename = async (from: string, to: string) => {
    this.check();
    this.calls.push(`rename ${from} ${to}`);
  };

  chmod = async (path: string, mode: number, scope: PermScope) => {
    this.check();
    this.calls.push(`chmod ${path} ${mode.toString(8)} ${scope}`);
  };

  upload = async (path: string, _data: Blob, onProgress?: (p: TransferProgress) => void) => {
    this.check();
    this.uploads++;
    if (this.uploads === this.dieOnUpload) this.dead = true;
    this.check();
    onProgress?.({ done: 1, total: 1 });
    this.calls.push(`upload ${path}`);
  };

  download = async (path: string) => {
    this.check();
    this.calls.push(`download ${path}`);
    return this.downloadResult(path);
  };

  stat = async (path: string) => {
    this.check();
    throw new Error(`没有 ${path}`);
  };

  mkdir = async (path: string) => {
    this.check();
    this.calls.push(`mkdir ${path}`);
  };

  asSession(): SshSession {
    return this as unknown as SshSession;
  }
}

async function ready(fake = new FakeSession()) {
  const files = new FileBrowser(fake.asSession());
  await files.init();
  await settle();
  return { fake, files };
}

beforeEach(() => transfersStore.set([]));

describe('renameTarget', () => {
  it('原样确定什么也不做，首尾带空格的名字不会被悄悄改掉', () => {
    expect(renameTarget(' a.txt ', ' a.txt ')).toBeNull();
    expect(renameTarget('a.txt', 'a.txt')).toBeNull();
    expect(renameTarget('a.txt', '  a.txt ')).toBeNull();
  });

  it('改了名字时去掉首尾空格', () => {
    expect(renameTarget(' a.txt ', 'a.txt')).toBe('a.txt');
    expect(renameTarget('a.txt', ' b.txt ')).toBe('b.txt');
  });
});

describe('快速删除的命令', () => {
  it('每个路径加单引号，里面的单引号转义，和内核拼的一样', () => {
    expect(removeFastCommand("/srv/it's", [entry('a b'), entry('c', 'dir')])).toBe(`rm -rf -- '/srv/it'\\''s/a b' '/srv/it'\\''s/c'`);
  });
});

describe('改权限跳过符号链接', () => {
  it('chmodTargets 去掉链接', () => {
    expect(chmodTargets([entry('a'), entry('current', 'link'), entry('d', 'dir')]).map((e) => e.name)).toEqual(['a', 'd']);
  });

  it('chmodMany 不对链接调用 chmod，全是链接时什么也不做', async () => {
    const { fake, files } = await ready();
    await files.chmodMany('/srv', [entry('a'), entry('current', 'link')], 0o755, 'self');
    expect(fake.calls).toEqual(['chmod /srv/a 755 self']);
    fake.calls = [];
    await files.chmodMany('/srv', [entry('current', 'link')], 0o755, 'self');
    expect(fake.calls).toEqual([]);
  });
});

describe('切目录', () => {
  it('旧目录的行和报错马上清掉，新列表回来前没有可操作的旧行', async () => {
    const { fake, files } = await ready();
    expect(files.store.get().entries.map((e) => e.name)).toEqual(['logs', 'a.txt']);

    fake.failList.add('/root');
    await files.open('/root');
    expect(files.store.get()).toMatchObject({ cwd: '/root', error: '权限不足', entries: [] });

    let release!: () => void;
    fake.gates.set('/srv', new Promise((r) => (release = r)));
    const opening = files.open('/srv');
    // 列表还没回来：旧的「权限不足」和旧行都不在了
    expect(files.store.get()).toMatchObject({ cwd: '/srv', loading: true, error: null, entries: [] });
    expect(files.selectedEntries()).toEqual([]);
    release();
    await opening;
    expect(files.store.get().entries.map((e) => e.name)).toEqual(['a.txt', 'b.txt']);
  });

  it('刷新当前目录时保留行和选中', async () => {
    const { fake, files } = await ready();
    files.setSelection(selectOnly('a.txt'));
    let release!: () => void;
    fake.gates.set('/home/me', new Promise((r) => (release = r)));
    files.refresh();
    expect(files.store.get().entries).toHaveLength(2);
    expect(files.selectedEntries().map((e) => e.name)).toEqual(['a.txt']);
    release();
    await settle();
  });
});

describe('操作用发起时的目录', () => {
  it('确认框弹着时目录换了，删的仍是原来那个目录里的', async () => {
    const { fake, files } = await ready();
    const [target] = files.store.get().entries.filter((e) => e.name === 'a.txt');
    // 跟随终端目录：确认框还开着，文件区已经跳到了 /srv（那里也有 a.txt）
    await files.open('/srv');
    await files.removeMany('/home/me', [target!]);
    await files.removeFast('/home/me', [target!]);
    await files.rename('/home/me', target!, 'b.txt');
    await files.chmodMany('/home/me', [target!], 0o600, 'self');
    expect(fake.calls).toEqual([
      'remove /home/me/a.txt',
      'rm /home/me/a.txt',
      'rename /home/me/a.txt /home/me/b.txt',
      'chmod /home/me/a.txt 600 self',
    ]);
    expect(files.store.get().cwd).toBe('/srv');
  });
});

describe('会话断开后的传输', () => {
  it('剩下没开始的不逐个去试，合成一条记录', async () => {
    const { fake, files } = await ready();
    fake.dieOnUpload = 3;
    const items = Array.from({ length: 50 }, (_, i) => ({ path: `f${i}.txt`, file: new File(['x'], `f${i}.txt`) }));
    await files.upload('/srv', items);
    expect(fake.uploads).toBe(3);
    const list = transfersStore.get();
    expect(list.filter((t) => t.status === 'done')).toHaveLength(2);
    expect(list.filter((t) => t.status === 'error').map((t) => [t.name, t.error])).toEqual([
      ['其余 47 项', '会话已断开，未传输'],
      ['f2.txt', '会话不存在或已关闭'],
    ]);
    expect(files.store.get().opError).toBe('上传「f2.txt」失败：会话不存在或已关闭');
  });

  it('会话还在时一个失败不影响后面的', async () => {
    const { fake, files } = await ready();
    let n = 0;
    const upload = fake.upload;
    fake.upload = async (path, data, onProgress) => {
      if (++n === 1) throw new Error('磁盘已满');
      return upload(path, data, onProgress);
    };
    await files.upload('/srv', [
      { path: 'a', file: new File(['x'], 'a') },
      { path: 'b', file: new File(['x'], 'b') },
    ]);
    // 一批按传输的先后排
    expect(transfersStore.get().map((t) => `${t.name}:${t.status}`)).toEqual(['a:error', 'b:done']);
  });

  it('下载也一样', async () => {
    const { fake, files } = await ready();
    fake.dead = true;
    await files.downloadMany('/srv', [entry('a'), entry('b'), entry('c')]);
    expect(transfersStore.get().map((t) => t.name)).toEqual(['其余 2 项', 'a']);
  });
});

describe('下载记下保存位置', () => {
  it('桌面端返回本机路径（重名时带序号），记在传输记录上', async () => {
    const { files } = await ready();
    expect(await files.download('/srv', entry('a.txt'))).toBe(true);
    expect(transfersStore.get()[0]).toMatchObject({ status: 'done', savedTo: '/Users/me/Downloads/a.txt (1)' });
  });

  it('网页端只返回文件名，不知道位置', async () => {
    const { fake, files } = await ready();
    fake.downloadResult = (path) => path.split('/').pop()!;
    await files.download('/srv', entry('a.txt'));
    expect(transfersStore.get()[0]).toMatchObject({ status: 'done', savedTo: null });
  });

  it('localLocation、packedLocation', () => {
    expect(localLocation('C:\\Users\\me\\Downloads\\a.txt')).toBe('C:\\Users\\me\\Downloads\\a.txt');
    expect(localLocation('a.txt')).toBeNull();
    expect(packedLocation(['/d/x'])).toBe('/d/x');
    expect(packedLocation(['/d/x', '/d/y', '/d/z'])).toBe('/d/x 等 3 项');
    expect(packedLocation([])).toBeNull();
  });
});

/** 卡住的上传：记下每次收到的 signal，中止时像真后端一样以失败结束 */
function stallUploads(fake: FakeSession) {
  const started: { path: string; signal: AbortSignal | undefined; release: () => void; fail: (err: Error) => void }[] = [];
  fake.upload = (path, _data, _onProgress, signal) =>
    new Promise<void>((resolve, reject) => {
      started.push({ path, signal, release: resolve, fail: reject });
      signal?.addEventListener('abort', () => reject(new Error('上传已取消')));
    });
  return started;
}

const idOf = (name: string) => transfersStore.get().find((t) => t.name === name)!.id;
const rows = () => transfersStore.get().map((t) => `${t.name}:${t.status}`);
const picked = (...names: string[]) => names.map((n) => ({ path: n, file: new File(['x'], n) }));

describe('取消传输', () => {
  it('一批上传先全部排队；取消正在传的和排队中的，其余照传，取消的不算失败', async () => {
    const { fake, files } = await ready();
    const started = stallUploads(fake);
    const uploading = files.upload('/srv', picked('a', 'b', 'c', 'd'));
    await settle();
    expect(rows()).toEqual(['a:running', 'b:queued', 'c:queued', 'd:queued']);
    expect(started.map((s) => s.path)).toEqual(['/srv/a']);
    cancelTransfer(idOf('c'));
    cancelTransfer(idOf('a'));
    expect(started[0]!.signal?.aborted).toBe(true);
    await settle();
    expect(started.map((s) => s.path)).toEqual(['/srv/a', '/srv/b']);
    started[1]!.release();
    await settle();
    started[2]!.release();
    await uploading;
    expect(started.map((s) => s.path)).toEqual(['/srv/a', '/srv/b', '/srv/d']);
    expect(rows()).toEqual(['a:cancelled', 'b:done', 'c:cancelled', 'd:done']);
    expect(files.store.get().opError).toBeNull();
  });

  it('会话断开时，剩下的里已经取消的照常写已取消，没取消的合成一条', async () => {
    const { fake, files } = await ready();
    const started = stallUploads(fake);
    const uploading = files.upload('/srv', picked('a', 'b', 'c', 'd'));
    await settle();
    cancelTransfer(idOf('b'));
    fake.dead = true;
    started[0]!.fail(new Error('会话不存在或已关闭'));
    await uploading;
    expect(started).toHaveLength(1);
    expect(rows()).toEqual(['其余 2 项:error', 'a:error', 'b:cancelled']);
  });

  it('下载文件夹：记下保存位置和因重名自动编号的项；打包传输取消后不报错', async () => {
    const { fake, files } = await ready();
    const session = fake as unknown as SshSession & {
      downloadDir: SshSession['downloadDir'];
      packDownload: SshSession['packDownload'];
    };
    session.downloadDir = async () => ({
      path: '/Users/me/Downloads/logs',
      renamed: [{ remote: 'readme', local: 'readme (1)' }],
    });
    session.packDownload = (_dir, _names, _onProgress, signal) =>
      new Promise((_resolve, reject) => signal?.addEventListener('abort', () => reject(new Error('下载已取消'))));
    await files.downloadMany('/srv', [entry('logs', 'dir')]);
    expect(transfersStore.get()[0]).toMatchObject({
      status: 'done',
      savedTo: '/Users/me/Downloads/logs',
      revealPath: '/Users/me/Downloads/logs',
      renamed: [{ remote: 'readme', local: 'readme (1)' }],
    });

    const packing = files.packDownload('/srv', [entry('a.txt'), entry('b.txt')]);
    await settle();
    cancelTransfer(idOf('a.txt 等 2 项（打包）'));
    await packing;
    expect(transfersStore.get()[0]).toMatchObject({ status: 'cancelled' });
    expect(files.store.get().opError).toBeNull();
  });
});
