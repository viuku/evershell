import { beforeEach, describe, expect, it } from 'vitest';
import type { CopyItem, FileEntry, PermScope, SshSession, TransferProgress } from '../../types';
import { chmodTargets, FileBrowser, packedLocation, removeFastCommand, renameTarget } from '../file-browser';
import { fileClipboard, type ClashChoice } from '../file-clipboard';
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

async function ready(fake = new FakeSession()) {
  const files = new FileBrowser(fake.asSession());
  await files.init();
  await settle();
  return { fake, files };
}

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
