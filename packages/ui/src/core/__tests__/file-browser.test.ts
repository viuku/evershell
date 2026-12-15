import { beforeEach, describe, expect, it } from 'vitest';
import type { CopyItem, FileEntry, PermScope, SshSession, TransferProgress } from '../../types';
import {
  CACHE_DIR_ENTRIES_MAX,
  CACHE_ENTRIES_MAX,
  chmodTargets,
  FileBrowser,
  packedLocation,
  PRELOAD_MAX,
  removeFastCommand,
  renameTarget,
  type FileBrowserOptions,
} from '../file-browser';
import { fileClipboard, type ClashChoice } from '../file-clipboard';
import { selectOnly } from '../selection';
import { cancelTransfer, localLocation, queueTransfers, transfersStore } from '../transfers-store';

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
  /** 列过哪些目录，按先后 */
  lists: string[] = [];
  /** 每次列目录时调用（测试里拨时钟） */
  onList: (path: string) => void = () => {};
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
    this.lists.push(path);
    this.onList(path);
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

  copy = async (items: CopyItem[]) => {
    this.check();
    this.calls.push(`copy ${items.map((i) => `${i.from} → ${i.to}`).join(', ')}`);
  };

  chmod = async (path: string, mode: number, scope: PermScope) => {
    this.check();
    this.calls.push(`chmod ${path} ${mode.toString(8)} ${scope}`);
  };

  upload = async (path: string, _data: Blob, onProgress?: (p: TransferProgress) => void, _signal?: AbortSignal) => {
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

  /** stat 能查到的；没有的报错 */
  stats = new Map<string, FileEntry>();
  stat = async (path: string) => {
    this.check();
    const found = this.stats.get(path);
    if (!found) throw new Error(`没有 ${path}`);
    return found;
  };

  mkdir = async (path: string) => {
    this.check();
    this.calls.push(`mkdir ${path}`);
  };

  asSession(): SshSession {
    return this as unknown as SshSession;
  }
}

async function ready(fake = new FakeSession(), options?: FileBrowserOptions) {
  const files = new FileBrowser(fake.asSession(), options);
  await files.init();
  await settle();
  return { fake, files };
}

/** 卡住 path 的下一次列目录，返回放行函数 */
function hold(fake: FakeSession, path: string): () => void {
  let release!: () => void;
  fake.gates.set(
    path,
    new Promise<void>((r) => (release = r)).then(() => void fake.gates.delete(path)),
  );
  return () => release();
}

const names = (files: FileBrowser) => files.store.get().entries.map((e) => e.name);

beforeEach(() => {
  transfersStore.set([]);
  fileClipboard.set(null);
});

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

/** 同名时怎么选，记下问了什么 */
function answer(choice: ClashChoice) {
  const asked: string[] = [];
  const ask = async (message: string) => {
    asked.push(message);
    return choice;
  };
  return { asked, ask };
}

/** 调用记录里挪开时起的名字带随机后缀，换成 * 再比 */
function asideCalls(fake: FakeSession): string[] {
  return fake.calls.map((c) => c.replace(/\.evershell-old-[0-9a-z]+/g, '.evershell-old-*'));
}

describe('剪切、复制、粘贴', () => {
  it('剪贴板只在同一个连接里有效，连接断开时清空', async () => {
    const { files } = await ready();
    const other = (await ready()).files;
    files.clip('copy', '/home/me', [entry('a.txt')]);
    expect(files.canPaste('/srv')).toBe(true);
    expect(other.canPaste('/srv')).toBe(false);
    other.dispose();
    expect(fileClipboard.get()).not.toBeNull();
    files.dispose();
    expect(fileClipboard.get()).toBeNull();
    expect(files.canPaste('/srv')).toBe(false);
  });

  it('剪切后 Esc 取消；复制的不受 Esc 影响；再剪切、复制别的换掉原来的', async () => {
    const { files } = await ready();
    files.clip('cut', '/home/me', [entry('a.txt')]);
    files.clip('cut', '/home/me', [entry('logs', 'dir')]);
    expect(fileClipboard.get()?.entries.map((e) => e.name)).toEqual(['logs']);
    expect(files.cancelCut()).toBe(true);
    expect(fileClipboard.get()).toBeNull();
    files.clip('copy', '/home/me', [entry('a.txt')]);
    expect(files.cancelCut()).toBe(false);
    expect(fileClipboard.get()?.mode).toBe('copy');
  });

  it('不能粘贴的位置：剪切到原来的文件夹、放进被剪切 / 复制的文件夹里', async () => {
    const { files } = await ready();
    files.clip('cut', '/home/me', [entry('logs', 'dir')]);
    expect(files.canPaste('/home/me')).toBe(false);
    expect(files.canPaste('/home/me/logs')).toBe(false);
    expect(files.canPaste('/home/me/logs/2026')).toBe(false);
    expect(files.canPaste('/srv')).toBe(true);
    files.clip('copy', '/home/me', [entry('logs', 'dir')]);
    expect(files.canPaste('/home/me')).toBe(true);
    expect(files.canPaste('/home/me/logs')).toBe(false);
  });

  it('剪切 + 粘贴 = 用完整路径 rename，粘贴后清空剪贴板、不弹确认', async () => {
    const { fake, files } = await ready();
    files.clip('cut', '/home/me', [entry('logs', 'dir')]);
    const { asked, ask } = answer('cancel');
    await files.paste('/srv', ask);
    expect(fake.calls).toEqual(['rename /home/me/logs /srv/logs']);
    expect(asked).toEqual([]);
    expect(fileClipboard.get()).toBeNull();
  });

  it('复制 + 粘贴 = 交给 SshSession.copy 一对对的绝对路径，不拼命令；剪贴板留着可以再粘贴', async () => {
    const { fake, files } = await ready();
    files.clip('copy', '/srv', [entry('b.txt'), entry("it's $(x)")]);
    await files.paste('/home/me', answer('cancel').ask);
    expect(fake.calls).toEqual(["copy /srv/b.txt → /home/me/b.txt, /srv/it's $(x) → /home/me/it's $(x)"]);
    expect(fileClipboard.get()?.mode).toBe('copy');
    expect(files.store.get().busy).toBeNull();
  });

  it('复制到原来的文件夹：自动起名「副本」，不问同名', async () => {
    const { fake, files } = await ready();
    const { asked, ask } = answer('overwrite');
    await files.copyMany('/home/me', [entry('a.txt'), entry('logs', 'dir')], '/home/me', ask);
    expect(fake.calls).toEqual(['copy /home/me/a.txt → /home/me/a 副本.txt, /home/me/logs → /home/me/logs 副本']);
    expect(asked).toEqual([]);
  });

  it('同名：跳过只做其余的；取消什么也不做；覆盖时原有的先挪开，做完再删', async () => {
    const { fake, files } = await ready();
    const list = [entry('a.txt'), entry('logs', 'dir')];

    const skip = answer('skip');
    await files.moveMany('/home/me', list, '/srv', skip.ask);
    expect(skip.asked).toEqual(['「srv」中已有 a.txt。覆盖后，原有的同名项目将被替换且无法恢复。选择「跳过」将只移动其余 1 项。']);
    expect(fake.calls).toEqual(['rename /home/me/logs /srv/logs']);

    fake.calls = [];
    expect(await files.copyMany('/home/me', list, '/srv', answer('cancel').ask)).toBe(false);
    expect(fake.calls).toEqual([]);

    fake.calls = [];
    await files.moveMany('/home/me', list, '/srv', answer('overwrite').ask);
    expect(asideCalls(fake)).toEqual([
      'rename /srv/a.txt /srv/.a.txt.evershell-old-*',
      'rename /home/me/a.txt /srv/a.txt',
      'remove /srv/.a.txt.evershell-old-*',
      'rename /home/me/logs /srv/logs',
    ]);
    expect(files.store.get().opError).toBeNull();

    fake.calls = [];
    await files.copyMany('/home/me', list, '/srv', answer('overwrite').ask);
    expect(asideCalls(fake)).toEqual([
      'copy /home/me/logs → /srv/logs',
      'rename /srv/a.txt /srv/.a.txt.evershell-old-*',
      'copy /home/me/a.txt → /srv/a.txt',
      'rm /srv/.a.txt.evershell-old-*',
    ]);
    expect(files.store.get().opError).toBeNull();
  });

  it('覆盖时移动失败：原有的改回原名，不会丢', async () => {
    const { fake, files } = await ready();
    const rename = fake.rename;
    fake.rename = async (from, to) => {
      if (from === '/home/me/a.txt') throw new Error('权限不足');
      return rename(from, to);
    };
    await files.moveMany('/home/me', [entry('a.txt')], '/srv', answer('overwrite').ask);
    expect(asideCalls(fake)).toEqual([
      'rename /srv/a.txt /srv/.a.txt.evershell-old-*',
      'rename /srv/.a.txt.evershell-old-* /srv/a.txt',
    ]);
    expect(files.store.get().opError).toBe('移动「a.txt」失败：权限不足');
  });

  it('覆盖时复制失败：删掉复制到一半的，原有的改回原名；改不回去时写明现在叫什么', async () => {
    const { fake, files } = await ready();
    fake.copy = async (items) => {
      fake.calls.push(`copy ${items.map((i) => `${i.from} → ${i.to}`).join(', ')}`);
      throw new Error('磁盘空间不足');
    };
    await files.copyMany('/home/me', [entry('a.txt')], '/srv', answer('overwrite').ask);
    expect(asideCalls(fake)).toEqual([
      'rename /srv/a.txt /srv/.a.txt.evershell-old-*',
      'copy /home/me/a.txt → /srv/a.txt',
      'rm /srv/a.txt',
      'rename /srv/.a.txt.evershell-old-* /srv/a.txt',
    ]);
    expect(files.store.get().opError).toBe('磁盘空间不足');

    const rename = fake.rename;
    fake.rename = async (from, to) => {
      if (to === '/srv/a.txt') throw new Error('连接已断开');
      return rename(from, to);
    };
    await files.copyMany('/home/me', [entry('a.txt')], '/srv', answer('overwrite').ask);
    expect(files.store.get().opError).toMatch(
      /^磁盘空间不足。原有的同名项目未能恢复，现名为「\.a\.txt\.evershell-old-[0-9a-z]+」，请手动改回原名$/,
    );
  });

  it('覆盖完成但删不掉挪开的原有项目：报出它现在的名字', async () => {
    const { fake, files } = await ready();
    fake.remove = async () => {
      throw new Error('权限不足');
    };
    await files.moveMany('/home/me', [entry('a.txt')], '/srv', answer('overwrite').ask);
    expect(files.store.get().opError).toMatch(/^覆盖已完成，但原有的同名项目未能删除，现名为「\.a\.txt\.evershell-old-[0-9a-z]+」，请手动删除$/);
  });

  it('覆盖会删掉源自己时不做', async () => {
    const { fake, files } = await ready();
    fake.dirs.set('/srv/logs/x', [entry('logs', 'dir')]);
    fake.dirs.set('/srv', [entry('logs', 'dir')]);
    await files.moveMany('/srv/logs/x', [entry('logs', 'dir')], '/srv', answer('overwrite').ask);
    expect(fake.calls).toEqual([]);
    expect(files.store.get().opError).toBe('无法覆盖「logs」：要移动的项目位于其中');
  });

  it('文件夹不能移进自己里面，报在文件表上方', async () => {
    const { fake, files } = await ready();
    expect(await files.moveMany('/home/me', [entry('logs', 'dir')], '/home/me/logs/2026', answer('skip').ask)).toBe(false);
    expect(fake.calls).toEqual([]);
    expect(files.store.get().opError).toBe('无法移动：目标文件夹位于要移动的文件夹之内');
  });

  it('移动失败的写明是哪一项，其余照做', async () => {
    const { fake, files } = await ready();
    const rename = fake.rename;
    fake.rename = async (from, to) => {
      if (from.endsWith('a.txt')) throw new Error('目标已存在或权限不足');
      return rename(from, to);
    };
    await files.moveMany('/home/me', [entry('a.txt'), entry('logs', 'dir')], '/data', answer('skip').ask);
    expect(fake.calls).toEqual(['rename /home/me/logs /data/logs']);
    expect(files.store.get().opError).toBe('移动「a.txt」失败：目标已存在或权限不足');
  });

  it('「移动到…」的目标要存在、是文件夹、不在要移动的文件夹里面', async () => {
    const { fake, files } = await ready();
    fake.stats.set('/srv', entry('srv', 'dir'));
    fake.stats.set('/srv/a.txt', entry('a.txt'));
    const list = [entry('logs', 'dir')];
    expect(await files.moveTargetError('/home/me', list, '/srv')).toBeNull();
    expect(await files.moveTargetError('/home/me', list, '/srv/a.txt')).toBe('无法移动：「/srv/a.txt」不是文件夹');
    expect(await files.moveTargetError('/home/me', list, '/nope')).toBe('无法移动：「/nope」不存在或无法访问');
    expect(await files.moveTargetError('/home/me', list, '/home/me/logs/x')).toBe('无法移动：目标文件夹位于要移动的文件夹之内');
    expect(await files.moveTargetError('/home/me', list, '/home/me')).toBe('无法移动：项目已位于「me」中');
  });

  it('重命名失败的报错前面写明是重命名', async () => {
    const { fake, files } = await ready();
    fake.rename = async () => {
      throw new Error('目标已存在或权限不足');
    };
    await files.rename('/home/me', entry('a.txt'), 'b.txt');
    expect(files.store.get().opError).toBe('重命名失败：目标已存在或权限不足');
  });
});

describe('记住进过的目录（所有者 2026-12-08 定）', () => {
  it('再进进过的目录：立刻显示上次的列表，向服务器核对完换成新的，期间选中的保留', async () => {
    const { fake, files } = await ready();
    await files.open('/srv');
    fake.dirs.set('/home/me', [entry('a.txt'), entry('new.txt'), entry('logs', 'dir')]);
    const release = hold(fake, '/home/me');
    const opening = files.open('/home/me');
    expect(files.store.get()).toMatchObject({ cwd: '/home/me', loading: false, refreshing: true, error: null });
    expect(names(files)).toEqual(['logs', 'a.txt']);
    files.setSelection(selectOnly('a.txt'));
    release();
    await opening;
    expect(files.store.get()).toMatchObject({ loading: false, refreshing: false });
    expect(names(files)).toEqual(['logs', 'a.txt', 'new.txt']);
    expect(files.selectedEntries().map((e) => e.name)).toEqual(['a.txt']);
  });

  it('没进过的目录照旧清空等列表；刷新当前目录时列表照常显示，只标记正在核对', async () => {
    const { fake, files } = await ready();
    const release = hold(fake, '/srv');
    const opening = files.open('/srv');
    expect(files.store.get()).toMatchObject({ cwd: '/srv', loading: true, refreshing: false, entries: [] });
    release();
    await opening;
    const again = hold(fake, '/srv');
    files.refresh();
    expect(files.store.get()).toMatchObject({ loading: false, refreshing: true });
    expect(names(files)).toEqual(['a.txt', 'b.txt']);
    again();
    await settle();
    expect(files.store.get().refreshing).toBe(false);
  });

  it('核对失败（目录删了、没有权限）：换成失败原因，并忘掉记住的列表', async () => {
    const { fake, files } = await ready();
    await files.open('/srv');
    fake.failList.add('/home/me');
    await files.open('/home/me');
    expect(files.store.get()).toMatchObject({ cwd: '/home/me', error: '权限不足', entries: [], refreshing: false });
    expect(files.hasCached('/home/me')).toBe(false);
  });

  it('核对中又换了目录：旧的核对结果不覆盖新目录', async () => {
    const { fake, files } = await ready();
    await files.open('/srv');
    const release = hold(fake, '/home/me');
    const back = files.open('/home/me');
    await files.open('/srv');
    release();
    await back;
    expect(files.store.get()).toMatchObject({ cwd: '/srv', refreshing: false });
    expect(names(files)).toEqual(['a.txt', 'b.txt']);
  });

  it('删除、重命名、移动文件夹后，它和下面各层记住的都忘掉；改动了的别的目录也忘掉', async () => {
    const fake = new FakeSession();
    fake.dirs.set('/home/me/logs', [entry('old', 'dir')]);
    const { files } = await ready(fake);
    await files.open('/home/me/logs');
    await files.open('/home/me/logs/old');
    await files.open('/srv');
    await files.open('/home/me');
    expect(['/home/me/logs', '/home/me/logs/old', '/srv'].map((d) => files.hasCached(d))).toEqual([true, true, true]);

    await files.rename('/home/me', entry('logs', 'dir'), 'logs2');
    expect(files.hasCached('/home/me/logs')).toBe(false);
    expect(files.hasCached('/home/me/logs/old')).toBe(false);

    await files.moveMany('/home/me', [entry('a.txt')], '/srv', answer('overwrite').ask);
    expect(files.hasCached('/srv')).toBe(false);

    await files.open('/home/me/logs');
    await files.open('/home/me');
    await files.removeMany('/home/me', [entry('logs', 'dir')]);
    expect(files.hasCached('/home/me/logs')).toBe(false);
  });

  it('编辑器保存了别的目录里的文件：那个目录忘掉，下次进去重新列', async () => {
    const { files } = await ready();
    await files.open('/srv');
    await files.open('/home/me');
    files.refreshIfShowing('/srv');
    expect(files.hasCached('/srv')).toBe(false);
  });

  it('查同名时，列表还没核对完就去服务器列一次，不用记住的', async () => {
    const { fake, files } = await ready();
    await files.open('/srv');
    fake.dirs.set('/home/me', [entry('a.txt'), entry('fresh.txt')]);
    const release = hold(fake, '/home/me');
    void files.open('/home/me');
    fake.gates.delete('/home/me');
    expect((await files.existing('/home/me')).map((e) => e.name)).toEqual(['a.txt', 'fresh.txt']);
    release();
    await settle();
    // 核对完以后直接用列好的
    fake.lists = [];
    expect((await files.existing('/home/me')).map((e) => e.name)).toEqual(['a.txt', 'fresh.txt']);
    expect(fake.lists).toEqual([]);
  });

  it('上限：特别大的目录不记；合计超了丢掉最久没用到的', async () => {
    const many = (n: number) => Array.from({ length: n }, (_, i) => entry(`f${i}`));
    const fake = new FakeSession();
    fake.dirs.set('/huge', many(CACHE_DIR_ENTRIES_MAX + 1));
    const third = Math.floor(CACHE_ENTRIES_MAX / 2.5);
    for (const d of ['/a', '/b', '/c']) fake.dirs.set(d, many(third));
    const { files } = await ready(fake);
    await files.open('/huge');
    expect(files.hasCached('/huge')).toBe(false);
    await files.open('/a');
    await files.open('/b');
    await files.open('/a');
    await files.open('/c');
    expect(['/a', '/b', '/c'].map((d) => files.hasCached(d))).toEqual([true, false, true]);
  });

  it('连接断开、关标签（dispose）后全部扔掉', async () => {
    const { files } = await ready();
    await files.open('/srv');
    files.dispose();
    expect(files.hasCached('/srv')).toBe(false);
    expect(files.hasCached('/home/me')).toBe(false);
  });
});

describe('预读子文件夹（所有者 2026-12-08 定）', () => {
  /** 列过的目录，不算左边树为了显示当前目录而列的 / 和 /home */
  const lists = (fake: FakeSession) => fake.lists.filter((p) => p !== '/' && p !== '/home');

  function tree() {
    const fake = new FakeSession();
    fake.dirs.set('/', [entry('home', 'dir')]);
    fake.dirs.set('/home', [entry('me', 'dir')]);
    fake.dirs.set('/home/me', [entry('a.txt'), entry('logs', 'dir'), entry('www', 'dir'), entry('.cache', 'dir'), entry('cur', 'link')]);
    fake.dirs.set('/home/me/logs', [entry('app.log')]);
    fake.dirs.set('/home/me/www', [entry('index.html'), entry('img', 'dir')]);
    return fake;
  }

  it('进目录后一个一个预读下面的子文件夹，跳过隐藏的和链接；点进去、在树上展开都不用等', async () => {
    const fake = tree();
    const { files } = await ready(fake, { preload: () => true, preloadDelayMs: 0 });
    await settle(10);
    expect(lists(fake)).toEqual(['/home/me', '/home/me/logs', '/home/me/www']);
    expect(files.hasCached('/home/me/www')).toBe(true);
    fake.lists = [];
    await files.toggleNode('/home/me');
    await files.toggleNode('/home/me/www');
    expect(fake.lists).toEqual([]);
    const me = files.store.get().root.children?.[0]?.children?.[0];
    expect(me?.children?.find((n) => n.name === 'www')?.children?.map((n) => n.name)).toEqual(['img']);
    const release = hold(fake, '/home/me/www');
    void files.open('/home/me/www');
    expect(files.store.get()).toMatchObject({ loading: false, refreshing: true });
    expect(names(files)).toEqual(['img', 'index.html']);
    release();
  });

  it('开关关着不预读；预读途中关掉就停', async () => {
    const off = tree();
    await ready(off, { preload: () => false, preloadDelayMs: 0 });
    await settle(10);
    expect(lists(off)).toEqual(['/home/me']);

    let on = true;
    const fake = tree();
    const release = hold(fake, '/home/me/logs');
    await ready(fake, { preload: () => on, preloadDelayMs: 0 });
    on = false;
    release();
    await settle(10);
    expect(lists(fake)).toEqual(['/home/me', '/home/me/logs']);
  });

  it('用户一换目录就停：进行中的那一个读完也不记，剩下的不再读', async () => {
    const fake = tree();
    const release = hold(fake, '/home/me/logs');
    const { files } = await ready(fake, { preload: () => true, preloadDelayMs: 0 });
    await settle();
    expect(lists(fake)).toEqual(['/home/me', '/home/me/logs']);
    await files.open('/srv');
    release();
    await settle(10);
    expect(lists(fake)).toEqual(['/home/me', '/home/me/logs', '/srv']);
    expect(files.hasCached('/home/me/logs')).toBe(false);
  });

  it('有上传、下载在排队或进行时不预读', async () => {
    queueTransfers('down', [{ name: 'big.iso', route: '/srv → 本机', total: 1 }]);
    const fake = tree();
    await ready(fake, { preload: () => true, preloadDelayMs: 0 });
    await settle(10);
    expect(lists(fake)).toEqual(['/home/me']);
  });

  it('/proc、/sys、/dev 下面不预读；一次最多预读 PRELOAD_MAX 个', async () => {
    const fake = new FakeSession();
    fake.dirs.set('/', ['proc', 'sys', 'dev', 'etc', 'srv'].map((n) => entry(n, 'dir')));
    fake.dirs.set('/home/me', Array.from({ length: PRELOAD_MAX + 5 }, (_, i) => entry(`d${String(i).padStart(2, '0')}`, 'dir')));
    const { files } = await ready(fake, { preload: () => true, preloadDelayMs: 0 });
    await settle(40);
    expect(lists(fake)).toHaveLength(1 + PRELOAD_MAX);
    fake.lists = [];
    await files.open('/');
    await settle(10);
    expect(fake.lists).toEqual(['/', '/etc', '/srv']);
  });

  it('服务器慢：预读慢了两次，这个连接就不再预读', async () => {
    let t = 0;
    const fake = tree();
    fake.dirs.set('/srv', [entry('x', 'dir'), entry('y', 'dir')]);
    fake.onList = (path) => {
      if (path.startsWith('/home/me/')) t += 2000;
    };
    const { files } = await ready(fake, { preload: () => true, preloadDelayMs: 0, now: () => t });
    await settle(10);
    expect(lists(fake)).toEqual(['/home/me', '/home/me/logs', '/home/me/www']);
    fake.lists = [];
    await files.open('/srv');
    await settle(10);
    expect(fake.lists).toEqual(['/srv']);
  });
});

describe('会话移到别的窗口（docs/specs/tab-windows.md）', () => {
  /** 树上 path 那个节点展开着没有；节点不在树上为 undefined */
  const expanded = (files: FileBrowser, path: string) => {
    type Node = ReturnType<FileBrowser['store']['get']>['root'];
    const walk = (n: Node): boolean | undefined => (n.path === path ? n.expanded : n.children?.map(walk).find((x) => x !== undefined));
    return walk(files.store.get().root);
  };

  it('exportState 记下当前目录和看得见的展开的文件夹；restore 进原来的目录、逐个展开，不在了的跳过', async () => {
    const fake = new FakeSession();
    fake.dirs.set('/', [entry('home', 'dir'), entry('srv', 'dir')]);
    fake.dirs.set('/srv', [entry('a.txt'), entry('www', 'dir')]);
    fake.dirs.set('/srv/www', [entry('x', 'dir')]);
    const { files } = await ready(fake, {
      restore: { cwd: '/srv', expanded: ['/srv', '/missing', '/missing/deep', '/srv/www', '/srv/www/x'] },
    });
    await settle();
    expect(files.store.get()).toMatchObject({ home: '/home/me', cwd: '/srv', error: null });
    expect(names(files)).toEqual(['www', 'a.txt']);
    expect(expanded(files, '/srv/www')).toBe(true);
    expect(expanded(files, '/srv/www/x')).toBe(true);
    expect(expanded(files, '/missing')).toBeUndefined();
    expect(files.exportState()).toEqual({ cwd: '/srv', expanded: ['/srv', '/srv/www', '/srv/www/x'] });

    // 收起的文件夹里面展开着的不算（看不见）
    await files.toggleNode('/srv/www');
    expect(files.exportState()).toEqual({ cwd: '/srv', expanded: ['/srv'] });
  });

  it('transferring：本文件区发起的上传、下载还有没结束的；别处的传输不算', async () => {
    const { fake, files } = await ready();
    expect(files.transferring()).toBe(false);
    queueTransfers('up', [{ name: 'other', route: '本机 → /tmp', total: 1 }]);
    expect(files.transferring()).toBe(false);

    let release!: () => void;
    fake.upload = async () => {
      await new Promise<void>((r) => (release = r));
    };
    const up = files.upload('/srv', [{ path: 'a.bin', file: new File(['x'], 'a.bin') }]);
    await settle();
    expect(files.transferring()).toBe(true);
    release();
    await up;
    expect(files.transferring()).toBe(false);

    const down = files.downloadMany('/srv', [entry('a.txt'), entry('b.txt')]);
    expect(files.transferring()).toBe(true);
    await down;
    expect(files.transferring()).toBe(false);
  });
});

// ---- 跨服务器复制（docs/specs/tab-windows.md「在两台服务器之间复制文件」）----

/** 一次跨服务器复制的调用：卡住时由测试放行或让它失败 */
interface CopyCall {
  source: string;
  from: string;
  to: string;
  isDir: boolean;
  signal: AbortSignal | undefined;
  onProgress: ((p: TransferProgress) => void) | undefined;
  release: () => void;
  fail: (err: Error) => void;
}

/** 能从别的会话复制进来的假会话：ref 是后端编号，copyFrom 记下每次调用；复制成功的项出现在目标目录的列表里 */
class CopySession extends FakeSession {
  copies: CopyCall[] = [];
  /** 为 true 时每次复制都卡住，等测试放行 */
  stall = false;
  /** 源会话已断开：复制报「源服务器的连接已断开」，和桌面端一样 */
  sourceGone = false;
  /** 断开了就是 null（FileBrowserOptions.self.ref） */
  connected = true;

  constructor(readonly ref: string) {
    super();
  }

  copyFrom = (
    source: string,
    from: string,
    to: string,
    isDir: boolean,
    onProgress?: (p: TransferProgress) => void,
    signal?: AbortSignal,
  ): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      if (this.dead) return reject(new Error('会话不存在或已关闭'));
      if (this.sourceGone) return reject(new Error('源服务器的连接已断开'));
      const done = () => {
        const dir = to.slice(0, to.lastIndexOf('/')) || '/';
        const name = to.slice(to.lastIndexOf('/') + 1);
        const list = (this.dirs.get(dir) ?? []).filter((e) => e.name !== name);
        this.dirs.set(dir, [...list, entry(name, isDir ? 'dir' : 'file')]);
        resolve();
      };
      this.copies.push({ source, from, to, isDir, signal, onProgress, release: done, fail: reject });
      signal?.addEventListener('abort', () => reject(new Error('复制已取消')));
      if (!this.stall) {
        onProgress?.({ done: 1, total: 1 });
        done();
      }
    });
}

/** 一条连着的会话的文件区：server 是连接名，hostKey 判断是不是同一台 */
async function connected(ref: string, server: string, hostKey: string) {
  const fake = new CopySession(ref);
  fake.dirs.set('/srv', [entry('a.txt'), entry('b.txt', 'file', 300), entry('www', 'dir')]);
  const { files } = await ready(fake, { self: { server, hostKey, ref: () => (fake.connected ? ref : null) } });
  return { fake, files };
}

const copyRows = () => transfersStore.get().map((t) => `${t.name}:${t.status}`);
const copied = (fake: CopySession) => fake.copies.map((c) => `${c.source} ${c.from} → ${c.to}${c.isDir ? ' (dir)' : ''}`);

describe('跨服务器复制（docs/specs/tab-windows.md）', () => {
  it('copy_from_other_session_creates_items_and_refreshes：一项一个传输任务，路线写两头的连接名，完成后刷新目标目录', async () => {
    const web = await connected('s1', 'web-01', 'web-01:22:root');
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    const payload = web.files.dragPayload('/srv', [entry('b.txt', 'file', 300), entry('www', 'dir')]);
    expect(payload).toEqual({
      ref: 's1',
      server: 'web-01',
      hostKey: 'web-01:22:root',
      dir: '/srv',
      entries: [entry('b.txt', 'file', 300), entry('www', 'dir')],
    });
    expect(db.files.canCopyFrom(payload!, '/home/me')).toBe(true);
    const lists = db.fake.lists.length;

    const { asked, ask } = answer('cancel');
    await db.files.copyFromSession(payload!, '/home/me', ask);
    await settle();
    expect(asked).toEqual([]);
    expect(copied(db.fake)).toEqual(['s1 /srv/b.txt → /home/me/b.txt', 's1 /srv/www → /home/me/www (dir)']);
    expect(transfersStore.get().map((t) => [t.dir, t.name, t.route, t.status])).toEqual([
      ['copy', 'b.txt', 'web-01:/srv → db-02:/home/me', 'done'],
      ['copy', 'www', 'web-01:/srv → db-02:/home/me', 'done'],
    ]);
    // 源服务器上什么也不动
    expect(web.fake.calls).toEqual([]);
    expect(db.fake.lists.slice(lists)).toContain('/home/me');
    expect(names(db.files)).toEqual(['logs', 'www', 'a.txt', 'b.txt']);
    expect(db.files.store.get().opError).toBeNull();
  });

  it('clash_overwrite_skip_cancel：同名的问一次「存在同名项目」；取消什么也不做，跳过只复制其余的，覆盖时文件直接盖、文件夹合并', async () => {
    const web = await connected('s1', 'web-01', 'web-01:22:root');
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    web.fake.dirs.set('/opt', [entry('a.txt'), entry('logs', 'dir'), entry('c.txt')]);
    const payload = web.files.dragPayload('/opt', [entry('a.txt'), entry('logs', 'dir'), entry('c.txt')])!;

    const cancel = answer('cancel');
    await db.files.copyFromSession(payload, '/home/me', cancel.ask);
    // 写明从哪台复制到哪台（远程桌面设计稿第 9 块方案 A）
    expect(cancel.asked).toEqual([
      '从 web-01 复制到 db-02 的「/home/me」时，目标中已存在 2 个同名项目：a.txt、logs。覆盖时同名文件夹将合并，其中的同名文件将被替换且无法恢复。选择「跳过」将只复制其余 1 项。',
    ]);
    expect(db.fake.copies).toEqual([]);
    expect(transfersStore.get()).toEqual([]);

    await db.files.copyFromSession(payload, '/home/me', answer('skip').ask);
    expect(copied(db.fake)).toEqual(['s1 /opt/c.txt → /home/me/c.txt']);

    db.fake.copies = [];
    await db.files.copyFromSession(payload, '/home/me', answer('overwrite').ask);
    expect(copied(db.fake)).toEqual([
      's1 /opt/a.txt → /home/me/a.txt',
      's1 /opt/logs → /home/me/logs (dir)',
      's1 /opt/c.txt → /home/me/c.txt',
    ]);
    // 覆盖交给后端（先写临时文件再改名），不先挪开、不删原有的
    expect(db.fake.calls).toEqual([]);
    expect(db.files.store.get().opError).toBeNull();
  });

  it('folder_shows_waiting_then_progress：文件夹先显示「正在统计文件夹…」，统计完换成进度；复制中算本文件区的传输', async () => {
    const web = await connected('s1', 'web-01', 'web-01:22:root');
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    db.fake.stall = true;
    const payload = web.files.dragPayload('/srv', [entry('www', 'dir'), entry('b.txt', 'file', 300)])!;
    const copying = db.files.copyFromSession(payload, '/home/me', answer('cancel').ask);
    await settle();
    expect(transfersStore.get()).toMatchObject([
      { name: 'www', dir: 'copy', status: 'running', total: 0, waiting: '正在统计文件夹…' },
      { name: 'b.txt', dir: 'copy', status: 'queued', total: 300, waiting: null },
    ]);
    expect(db.files.transferring()).toBe(true);
    expect(web.files.transferring()).toBe(false);

    const call = db.fake.copies[0]!;
    call.onProgress?.({ done: 0, total: 0 });
    expect(transfersStore.get()[0]).toMatchObject({ total: 0, waiting: '正在统计文件夹…' });
    call.onProgress?.({ done: 50, total: 200 });
    expect(transfersStore.get()[0]).toMatchObject({ done: 50, total: 200 });
    call.release();
    await settle();
    db.fake.copies[1]!.release();
    await copying;
    expect(copyRows()).toEqual(['www:done', 'b.txt:done']);
    expect(db.files.transferring()).toBe(false);
  });

  it('cancel_one_item_continues_with_the_rest：取消正在复制的和排队中的，其余照常，取消的不算失败', async () => {
    const web = await connected('s1', 'web-01', 'web-01:22:root');
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    web.fake.dirs.set('/opt', [entry('x'), entry('y'), entry('z')]);
    db.fake.stall = true;
    const payload = web.files.dragPayload('/opt', [entry('x'), entry('y'), entry('z')])!;
    const copying = db.files.copyFromSession(payload, '/srv', answer('cancel').ask);
    await settle();
    // 目标 /srv 里已有 a.txt、b.txt、www，和这几项不同名，不问
    expect(copyRows()).toEqual(['x:running', 'y:queued', 'z:queued']);
    cancelTransfer(idOf('y'));
    cancelTransfer(idOf('x'));
    expect(db.fake.copies[0]!.signal?.aborted).toBe(true);
    await settle();
    expect(db.fake.copies.map((c) => c.from)).toEqual(['/opt/x', '/opt/z']);
    db.fake.copies[1]!.release();
    await copying;
    expect(copyRows()).toEqual(['x:cancelled', 'y:cancelled', 'z:done']);
    expect(db.files.store.get().opError).toBeNull();
  });

  it('source_gone_collapses_remaining_into_one_record：源会话断开，剩下的不逐个去试，合成一条记录；目标断开也一样', async () => {
    const web = await connected('s1', 'web-01', 'web-01:22:root');
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    const list = ['f1', 'f2', 'f3', 'f4', 'f5'].map((n) => entry(n));
    web.fake.dirs.set('/opt', list);
    db.fake.sourceGone = true;
    await db.files.copyFromSession(web.files.dragPayload('/opt', list)!, '/srv', answer('cancel').ask);
    expect(db.fake.copies).toEqual([]);
    expect(transfersStore.get().map((t) => [t.dir, t.name, t.route, t.status, t.error])).toEqual([
      ['copy', '其余 4 项', 'web-01:/opt → db-02:/srv', 'error', '会话已断开，未传输'],
      ['copy', 'f1', 'web-01:/opt → db-02:/srv', 'error', '源服务器的连接已断开'],
    ]);
    expect(db.files.store.get().opError).toBe('复制「f1」失败：源服务器的连接已断开');

    transfersStore.set([]);
    db.fake.sourceGone = false;
    db.fake.stall = true;
    const copying = db.files.copyFromSession(web.files.dragPayload('/opt', list)!, '/srv', answer('cancel').ask);
    await settle();
    db.fake.dead = true;
    db.fake.copies[0]!.fail(new Error('会话不存在或已关闭'));
    await copying;
    expect(db.fake.copies).toHaveLength(1);
    expect(copyRows()).toEqual(['其余 4 项:error', 'f1:error']);
  });

  it('cannot_copy_into_own_subfolder_on_same_server：同一台服务器（另一条会话）上不能把文件夹复制进它自己里面', async () => {
    const one = await connected('s1', 'web-01', 'web-01:22:root');
    const two = await connected('s2', 'web-01 (2)', 'web-01:22:root');
    const other = await connected('s3', 'db-02', 'db-02:22:root');
    const payload = one.files.dragPayload('/srv', [entry('www', 'dir')])!;
    expect(two.files.canCopyFrom(payload, '/srv/www')).toBe(false);
    expect(two.files.canCopyFrom(payload, '/srv/www/x')).toBe(false);
    expect(two.files.canCopyFrom(payload, '/home/me')).toBe(true);
    // 不是同一台：路径一样也没关系
    expect(other.files.canCopyFrom(payload, '/srv/www')).toBe(true);

    await two.files.copyFromSession(payload, '/srv/www', answer('overwrite').ask);
    expect(two.fake.copies).toEqual([]);
    expect(transfersStore.get()).toEqual([]);
    expect(two.files.store.get().opError).toBe('无法复制：目标文件夹位于要复制的文件夹之内');
  });

  it('same_session_payload_is_rejected：同一条会话走现有的复制，不走这里；没连着、平台不支持时也不行', async () => {
    const web = await connected('s1', 'web-01', 'web-01:22:root');
    const payload = web.files.dragPayload('/srv', [entry('b.txt')])!;
    expect(web.files.canCopyFrom(payload, '/home/me')).toBe(false);
    await web.files.copyFromSession(payload, '/home/me', answer('overwrite').ask);
    expect(web.fake.copies).toEqual([]);
    expect(transfersStore.get()).toEqual([]);

    // 目标没连着
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    db.fake.connected = false;
    expect(db.files.canCopyFrom(payload, '/home/me')).toBe(false);
    const gone = await connected('s3', 'db-03', 'db-03:22:root');
    gone.files.dispose();
    expect(gone.files.canCopyFrom(payload, '/home/me')).toBe(false);

    // 平台没有 copyFrom、没有会话编号（网页端）：既不能放，也拖不出来
    const plain = await ready(new FakeSession(), { self: { server: 'x', hostKey: 'x:22:root', ref: () => null } });
    expect(plain.files.canCopyFrom(payload, '/home/me')).toBe(false);
    expect(plain.files.dragPayload('/srv', [entry('a.txt')])).toBeNull();
    expect((await ready()).files.dragPayload('/srv', [entry('a.txt')])).toBeNull();
    expect(db.files.dragPayload('/srv', [entry('a.txt')])).toBeNull();
    expect(web.files.dragPayload('/srv', [])).toBeNull();
  });

  it('accepts_copies_without_payload：别的窗口拖着文件经过时还不知道拖的是什么，按本文件区现在能不能接来画高亮', async () => {
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    expect(db.files.acceptsCopies()).toBe(true);
    db.fake.connected = false;
    expect(db.files.acceptsCopies()).toBe(false);
    const gone = await connected('s3', 'db-03', 'db-03:22:root');
    gone.files.dispose();
    expect(gone.files.acceptsCopies()).toBe(false);
    // 平台没有服务器之间复制（网页端）
    const plain = await ready(new FakeSession(), { self: { server: 'x', hostKey: 'x:22:root', ref: () => null } });
    expect(plain.files.acceptsCopies()).toBe(false);
    expect((await ready()).files.acceptsCopies()).toBe(false);
  });

  it('paste_across_sessions_in_same_window：A 里「复制」，B 里「粘贴」走服务器之间复制；A 断开后剪贴板清空', async () => {
    const web = await connected('s1', 'web-01', 'web-01:22:root');
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    web.files.clip('copy', '/srv', [entry('b.txt', 'file', 300)]);
    expect(fileClipboard.get()?.source).toEqual(web.files.dragPayload('/srv', [entry('b.txt', 'file', 300)]));
    expect(db.files.canPaste('/home/me')).toBe(true);
    // A 自己照旧
    expect(web.files.canPaste('/home/me')).toBe(true);

    await db.files.paste('/home/me', answer('cancel').ask);
    expect(copied(db.fake)).toEqual(['s1 /srv/b.txt → /home/me/b.txt']);
    expect(web.fake.calls).toEqual([]);
    expect(db.fake.calls).toEqual([]);
    expect(copyRows()).toEqual(['b.txt:done']);
    // 剪贴板留着，可以再粘贴
    expect(fileClipboard.get()?.mode).toBe('copy');

    web.files.dispose();
    expect(fileClipboard.get()).toBeNull();
    expect(db.files.canPaste('/home/me')).toBe(false);
  });

  it('cut_cannot_be_pasted_across_sessions：「剪切」的只能在同一个连接里粘贴；平台不支持时「复制」的也一样', async () => {
    const web = await connected('s1', 'web-01', 'web-01:22:root');
    const db = await connected('s2', 'db-02', 'db-02:22:root');
    web.files.clip('cut', '/srv', [entry('b.txt')]);
    expect(fileClipboard.get()?.source).toBeNull();
    expect(db.files.canPaste('/home/me')).toBe(false);
    await db.files.paste('/home/me', answer('overwrite').ask);
    expect(db.fake.copies).toEqual([]);
    expect(db.fake.calls).toEqual([]);
    expect(web.files.canPaste('/home/me')).toBe(true);

    const plain = (await ready()).files;
    plain.clip('copy', '/srv', [entry('b.txt')]);
    expect(fileClipboard.get()?.source).toBeNull();
    expect(db.files.canPaste('/home/me')).toBe(false);
  });
});
