import { describe, expect, it } from 'vitest';
import { ClipboardSync } from '../clipboard-sync';

describe('ClipboardSync', () => {
  it('连接时本机剪贴板里就有的内容不推；之后复制的新内容推一次，没变不重复推', () => {
    const sync = new ClipboardSync('连接前复制的密码');
    expect(sync.localChanged('连接前复制的密码')).toBeNull();
    expect(sync.localChanged('ls -la')).toBe('ls -la');
    expect(sync.localChanged('ls -la')).toBeNull();
  });

  it('从 Windows 来的文字写进本机后，再读到它不会传回去', () => {
    const sync = new ClipboardSync('');
    sync.fromRemote('来自 Windows');
    expect(sync.localChanged('来自 Windows')).toBeNull();
    expect(sync.localChanged('来自 Windows')).toBeNull();
  });

  it('写进本机失败时，本机剪贴板还是原来的，原来的内容不会被当成新复制推过去盖掉 Windows 的', () => {
    const sync = new ClipboardSync('本机旧内容');
    sync.fromRemote('来自 Windows');
    sync.remoteWriteFailed('来自 Windows');
    expect(sync.localChanged('本机旧内容')).toBeNull();
    // 之后本机真复制了别的，照常推
    expect(sync.localChanged('新内容')).toBe('新内容');
  });

  it('Windows 复制过别的之后，本机再复制和上次推过的一样的文字，照样推（Windows 那边已经不是它了）', () => {
    const sync = new ClipboardSync(null);
    expect(sync.localChanged('X')).toBe('X');
    sync.fromRemote('R');
    expect(sync.localChanged('X')).toBe('X');
  });

  it('连接时的内容后来又被复制了一次（中间复制过别的）：是用户新复制的，照样推', () => {
    const sync = new ClipboardSync('B');
    expect(sync.localChanged('X')).toBe('X');
    expect(sync.localChanged('B')).toBe('B');
  });

  it('本机复制的文字和 Windows 那边现在的一样：不用推', () => {
    const sync = new ClipboardSync('L');
    sync.fromRemote('R');
    expect(sync.localChanged('Y')).toBe('Y');
    sync.fromRemote('R');
    expect(sync.localChanged('R')).toBeNull();
  });

  it('不知道连接时的内容（没给基准）：第一次读到的当作基准，不推', () => {
    const sync = new ClipboardSync();
    expect(sync.hasBaseline).toBe(false);
    expect(sync.localChanged('连接前的内容')).toBeNull();
    expect(sync.hasBaseline).toBe(true);
    expect(sync.localChanged('新内容')).toBe('新内容');
  });

  it('没给基准、Windows 先来了文字但写进本机失败：第一次读到的本机内容仍当作基准，不推', () => {
    const sync = new ClipboardSync();
    sync.fromRemote('R');
    sync.remoteWriteFailed('R');
    expect(sync.localChanged('连接前的内容')).toBeNull();
  });

  it('基准为 null（读不到）时，读到的任何文字都算新复制的', () => {
    const sync = new ClipboardSync(null);
    expect(sync.hasBaseline).toBe(true);
    expect(sync.localChanged('a')).toBe('a');
  });

  it('剪贴板换成图片以后（高性能模式）：再复制和以前一样的文字也推', () => {
    const sync = new ClipboardSync('a');
    expect(sync.localChanged('b')).toBe('b');
    // 本机复制了图片、发给了远程
    sync.localOther();
    sync.remoteOther();
    expect(sync.localChanged('b')).toBe('b');
  });

  it('远程的图片写进本机以后：复制和远程以前一样的文字也推', () => {
    const sync = new ClipboardSync(null);
    sync.fromRemote('x');
    sync.localOther();
    sync.remoteOther();
    expect(sync.localChanged('x')).toBe('x');
  });

  it('第一次读到的是图片：它就是基准，之后复制的文字照推', () => {
    const sync = new ClipboardSync();
    sync.localOther();
    expect(sync.hasBaseline).toBe(true);
    expect(sync.localChanged('a')).toBe('a');
  });
});
