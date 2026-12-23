import { describe, expect, it } from 'vitest';
import type { LocalClipFiles } from '../../../types';
import { FileClipboardSync, mayOfferFiles } from '../clipboard-files';

const files = (token: number, fromRemote = false): LocalClipFiles => ({ token, count: 2, fromRemote });

/** 连着、基准不是文件 */
function ready(): FileClipboardSync {
  const s = new FileClipboardSync();
  s.newSession();
  s.notFiles(0, true);
  return s;
}

describe('FileClipboardSync', () => {
  it('连接时就有的文件是基准，不公告；之后复制的公告一次', () => {
    const s = new FileClipboardSync();
    expect(s.observe(files(1), 'mount')).toBeNull();
    expect(s.observe(files(1), 'input')).toBeNull();
    expect(s.observe(files(2), 'window')).toEqual({ offer: 2 });
    expect(s.observe(files(2), 'input')).toBeNull();
  });

  it('只在使用者有动作的时机公告；定时查看读到的留到下一次动作', () => {
    expect((['mount', 'focus', 'window', 'input', 'poll'] as const).filter(mayOfferFiles)).toEqual(['mount', 'focus', 'window', 'input']);
    expect(mayOfferFiles(undefined)).toBe(false);
    const s = ready();
    expect(s.observe(files(3), 'poll')).toBeNull();
    expect(s.observe(files(3), 'poll')).toBeNull();
    expect(s.observe(files(3), 'input')).toEqual({ offer: 3 });
  });

  it('定时查看读到的基准仍是基准', () => {
    const s = new FileClipboardSync();
    expect(s.observe(files(1), 'poll')).toBeNull();
    expect(s.observe(files(1), 'input')).toBeNull();
  });

  it('换成别的内容时撤销一次；没公告过的不用撤销', () => {
    const s = ready();
    expect(s.notFiles(101, true)).toBe(false);
    s.observe(files(1), 'input');
    expect(s.notFiles(102, true)).toBe(true);
    expect(s.notFiles(103, true)).toBe(false);
    // 换成了别的文件、但现在不能公告：旧的先撤销
    s.observe(files(2), 'input');
    expect(s.observe(files(3), 'poll')).toBe('withdraw');
    expect(s.observe(files(3), 'poll')).toBeNull();
    expect(s.observe(files(3), 'focus')).toEqual({ offer: 3 });
  });

  it('远程来的文件不公告回去，之前公告的撤销', () => {
    const s = ready();
    expect(s.observe(files(1, true), 'input')).toBeNull();
    s.observe(files(2), 'input');
    expect(s.observe(files(3, true), 'input')).toBe('withdraw');
    expect(s.observe(files(3, true), 'input')).toBeNull();
  });

  it('还不知道对方能不能时只记基准；知道以后，连接时就有的不公告，之后复制的公告', () => {
    // 连接时剪贴板里就是文件（读成了文件名文字）
    const s = new FileClipboardSync();
    expect(s.notFiles(1, false)).toBe(false);
    expect(s.notFiles(1, false)).toBe(false);
    expect(s.observe(files(1), 'input')).toBeNull();
    // 连上以后、还不知道时复制的（也读成了文件名文字）
    const t = new FileClipboardSync();
    t.notFiles(1, false);
    expect(t.notFiles(2, false)).toBe(false);
    expect(t.observe(files(2), 'poll')).toBeNull();
    expect(t.observe(files(2), 'input')).toEqual({ offer: 2 });
  });

  it('换了连接：不用撤销上一次的，同一批文件不重新公告；按文件处理过的认得出', () => {
    const s = ready();
    expect(s.handled(5)).toBe(false);
    s.observe(files(5), 'input');
    s.newSession();
    expect(s.handled(5)).toBe(true);
    expect(s.notFiles(6, false)).toBe(false);
    expect(s.observe(files(5), 'input')).toBeNull();
    expect(s.notFiles(6, true)).toBe(false);
    expect(s.handled(6)).toBe(false);
  });

  it('传不了时一次复制只提示一次；再复制后可以再提示', () => {
    const s = ready();
    expect(s.failed('a.txt', 'denied')).toBeNull();
    s.observe(files(1), 'input');
    expect(s.failed('a.txt', 'changed')).toBe('「a.txt」复制到远程计算机失败：文件在复制后已修改，请重新复制');
    expect(s.failed('b.txt', 'changed')).toBeNull();
    s.observe(files(2), 'input');
    expect(s.failed('b.txt', 'other')).toBe('「b.txt」复制到远程计算机失败，请重试');
    // 撤销以后才来取的也提示
    s.observe(files(3), 'input');
    s.notFiles(105, true);
    expect(s.failed('c.txt', 'expired')).toBe('「c.txt」复制到远程计算机失败：本机剪贴板的内容已变化，请重新复制');
  });

  it('图片借文件那一套传：没公告着文件时 clipboard.png 不提示', () => {
    const s = ready();
    s.observe(files(1), 'input');
    s.notFiles(106, true);
    expect(s.failed('clipboard.png', 'io')).toBeNull();
    s.observe(files(2), 'input');
    expect(s.failed('clipboard.png', 'io')).toContain('clipboard.png');
  });

  it('文件名过长时省略中间，保留扩展名', () => {
    const s = ready();
    s.observe(files(1), 'input');
    const text = s.failed(`${'长'.repeat(100)}.pdf`, 'io')!;
    expect(text).toMatch(/^「长+…长+\.pdf」/);
    expect([...text.slice(1, text.indexOf('」'))].length).toBe(40);
  });
});
