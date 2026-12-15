import { describe, expect, it } from 'vitest';
import type { FileEntry } from '../../types';
import {
  blockedReason,
  clashMessage,
  copyClashMessage,
  copyName,
  copyNames,
  dragLabel,
  itemsText,
  nameClashes,
  resolveTarget,
  selfOverwrite,
} from '../file-clipboard';
import { isSameOrInside } from '../paths';

const entry = (name: string, kind: FileEntry['kind'] = 'file'): FileEntry => ({
  name,
  kind,
  size: 1,
  mtime: 0,
  perm: '-rw-r--r--',
  owner: 'root',
  group: 'root',
});

describe('复制到同一个文件夹时的名字（照访达）', () => {
  const none = new Set<string>();

  it('有扩展名的放在扩展名前，文件夹和点开头的不分扩展名', () => {
    expect(copyName('nginx.conf', 'file', none)).toBe('nginx 副本.conf');
    expect(copyName('archive.tar.gz', 'file', none)).toBe('archive.tar 副本.gz');
    expect(copyName('conf.d', 'dir', none)).toBe('conf.d 副本');
    expect(copyName('.bashrc', 'file', none)).toBe('.bashrc 副本');
    expect(copyName('Makefile', 'file', none)).toBe('Makefile 副本');
  });

  it('已有副本时往后编号，复制副本时不叠「副本 副本」', () => {
    const taken = new Set(['nginx.conf', 'nginx 副本.conf', 'nginx 副本 2.conf']);
    expect(copyName('nginx.conf', 'file', taken)).toBe('nginx 副本 3.conf');
    expect(copyName('nginx 副本.conf', 'file', taken)).toBe('nginx 副本 3.conf');
    expect(copyName('logs 副本 2', 'dir', new Set(['logs 副本 2']))).toBe('logs 副本');
  });

  it('一批里的名字彼此也不重', () => {
    const list = [entry('a.txt'), entry('a 副本.txt')];
    expect(copyNames(list, [entry('a.txt'), entry('a 副本.txt')])).toEqual(['a 副本 2.txt', 'a 副本 3.txt']);
  });
});

describe('能不能移动、复制到那里', () => {
  const list = [entry('conf.d', 'dir'), entry('nginx.conf')];

  it('文件夹不能放进它自己或它里面', () => {
    expect(blockedReason('cut', '/etc/nginx', list, '/etc/nginx/conf.d')).toBe('无法移动：目标文件夹位于要移动的文件夹之内');
    expect(blockedReason('cut', '/etc/nginx', list, '/etc/nginx/conf.d/sub/')).toBe('无法移动：目标文件夹位于要移动的文件夹之内');
    expect(blockedReason('copy', '/etc/nginx', list, '/etc/nginx/conf.d')).toBe('无法复制：目标文件夹位于要复制的文件夹之内');
  });

  it('移动到原来的文件夹不算；复制到原来的文件夹可以（起名副本）', () => {
    expect(blockedReason('cut', '/etc/nginx', list, '/etc/nginx/')).toBe('无法移动：项目已位于「nginx」中');
    expect(blockedReason('copy', '/etc/nginx', list, '/etc/nginx')).toBeNull();
  });

  it('上层、旁边的文件夹可以；名字只是前缀相同的不算在里面', () => {
    expect(blockedReason('cut', '/etc/nginx', list, '/etc')).toBeNull();
    expect(blockedReason('cut', '/etc/nginx', list, '/')).toBeNull();
    expect(blockedReason('cut', '/etc/nginx', list, '/etc/nginx/conf.d2')).toBeNull();
    expect(isSameOrInside('/srv/app2', '/srv/app')).toBe(false);
    expect(isSameOrInside('/srv/app/x', '/srv/app')).toBe(true);
    expect(isSameOrInside('/anything', '/')).toBe(true);
  });
});

describe('同名冲突', () => {
  it('列出目标里重名的那几项，按要移动的顺序', () => {
    const clashes = nameClashes([entry('b'), entry('a'), entry('c')], [entry('a', 'dir'), entry('b'), entry('x')]);
    expect(clashes.map((c) => `${c.name}:${c.kind}`)).toEqual(['b:file', 'a:dir']);
  });

  it('覆盖会删掉源自己的那项认得出来', () => {
    // /a/conf.d/x 里的 conf.d 移到 /a：/a 里的 conf.d 正是源所在的文件夹
    expect(selfOverwrite('/a/conf.d/x', '/a', [entry('conf.d', 'dir')])).toBe('conf.d');
    expect(selfOverwrite('/a/b', '/c', [entry('conf.d', 'dir')])).toBeNull();
  });

  it('提示文字照设计稿，写明覆盖的后果和跳过后还剩几项', () => {
    expect(clashMessage('cut', '/etc/nginx/conf.d', [entry('nginx.conf')], 1)).toBe(
      '「conf.d」中已有 nginx.conf。覆盖后，原有的同名项目将被替换且无法恢复。',
    );
    expect(clashMessage('copy', '/srv', [entry('a'), entry('b'), entry('c'), entry('d')], 6)).toBe(
      '「srv」中已有 4 个同名项目：a、b、c 等。覆盖后，原有的同名项目将被替换且无法恢复。选择「跳过」将只复制其余 2 项。',
    );
  });

  it('从另一台服务器复制：写明从哪台到哪台和目标的完整路径；有同名文件夹时写明是合并', () => {
    expect(copyClashMessage('web-01', 'db-02', '/backup/', [entry('nginx', 'dir'), entry('access.log')], 3)).toBe(
      '从 web-01 复制到 db-02 的「/backup」时，目标中已存在 2 个同名项目：nginx、access.log。覆盖时同名文件夹将合并，其中的同名文件将被替换且无法恢复。选择「跳过」将只复制其余 1 项。',
    );
    expect(copyClashMessage('web-01', 'db-02', '/backup', [entry('my.cnf')], 1)).toBe(
      '从 web-01 复制到 db-02 的「/backup」时，目标中已有 my.cnf。覆盖后，目标中原有的同名项目将被替换且无法恢复。',
    );
  });
});

describe('「移动到…」里填的路径', () => {
  it('绝对路径照写，~ 是家目录，其余从所在的文件夹算起，空的不算', () => {
    expect(resolveTarget(' /etc//nginx/ ', '/srv', '/home/me')).toBe('/etc/nginx');
    expect(resolveTarget('~', '/srv', '/home/me')).toBe('/home/me');
    expect(resolveTarget('~/app', '/srv', '/home/me')).toBe('/home/me/app');
    expect(resolveTarget('conf.d', '/etc/nginx', '/home/me')).toBe('/etc/nginx/conf.d');
    expect(resolveTarget('../www', '/var/log', null)).toBe('/var/www');
    expect(resolveTarget('   ', '/srv', null)).toBeNull();
  });
});

describe('拖动时和确认框里的文字', () => {
  it('一项写名字，多项写「名称 等 N 项」「N 个项目」', () => {
    expect(dragLabel([entry('nginx.conf')])).toBe('nginx.conf');
    expect(dragLabel([entry('nginx.conf'), entry('mime.types')])).toBe('nginx.conf 等 2 项');
    expect(itemsText([entry('nginx.conf')])).toBe('「nginx.conf」');
    expect(`移动${itemsText([entry('a'), entry('b')])}`).toBe('移动 2 个项目');
    expect(`确定要将${itemsText([entry('nginx.conf')])}移动到`).toBe('确定要将「nginx.conf」移动到');
  });
});
