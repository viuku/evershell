import { describe, expect, it } from 'vitest';
import type { FileDrag, FileDragPayload, FileDragPlatform, FileEntry } from '../../types';
import { dragLabel as moveDragLabel } from '../file-clipboard';
import { copyRoute, dragLabel, FileDragOut, isOutsideView, parseFileDragPayload, serverKey, SOURCE_GONE } from '../file-drag';

const entry = (name: string, kind: FileEntry['kind'] = 'file'): FileEntry => ({
  name,
  kind,
  size: 1,
  mtime: 0,
  perm: '-rw-r--r--',
  owner: 'root',
  group: 'root',
});

const payload = (dir: string, ...names: string[]): FileDragPayload => ({
  ref: 's1',
  server: 'web-01',
  hostKey: 'web-01:22:root',
  dir,
  entries: names.map((n) => entry(n)),
});

describe('跨服务器复制的文字（docs/specs/tab-windows.md）', () => {
  it('copyRoute：传输列表的路线「源连接名:源目录 → 目标连接名:目标目录」', () => {
    expect(copyRoute(payload('/var/log', 'a'), { server: 'db-02' }, '/backup')).toBe('web-01:/var/log → db-02:/backup');
    // 目标目录按远程路径的规则整理
    expect(copyRoute(payload('/', 'a'), { server: 'db-02' }, '/backup/./x/')).toBe('web-01:/ → db-02:/backup/x');
  });

  it('dragLabel：和文件区内拖动移动的标签一样，一项写名字，多项写「名称 等 N 项」', () => {
    const one = [entry('nginx.conf')];
    const many = [entry('logs', 'dir'), entry('a.txt'), entry('b.txt')];
    expect(dragLabel(one)).toBe('nginx.conf');
    expect(dragLabel(many)).toBe('logs 等 3 项');
    expect(dragLabel(many)).toBe(moveDragLabel(many));
  });

  it('serverKey：host:port:user，主机名不分大小写', () => {
    expect(serverKey('Web-01.Example.com', 22, 'root')).toBe('web-01.example.com:22:root');
    expect(serverKey('10.0.0.5', 2222, 'deploy')).toBe('10.0.0.5:2222:deploy');
  });

  it('源会话断开时的原因照文案表', () => {
    expect(SOURCE_GONE).toBe('源服务器的连接已断开');
  });
});

describe('跨窗口拖文件的内容（parseFileDragPayload）', () => {
  it('payload 往返：经 Rust（JSON）转一圈后原样取回', () => {
    const p: FileDragPayload = { ...payload('/var/log', 'a.log', 'b.log'), entries: [entry('a.log'), entry('nginx', 'dir'), entry('x', 'link')] };
    const back = parseFileDragPayload(JSON.parse(JSON.stringify(p)));
    expect(back).toEqual(p);
  });

  it('结构不对的不认：缺字段、类型不对、条目不对、空的', () => {
    const good = payload('/srv', 'a');
    const bad: unknown[] = [
      null,
      'x',
      [],
      { ...good, ref: 1 },
      { ...good, server: undefined },
      { ...good, hostKey: null },
      { ...good, dir: 3 },
      { ...good, entries: 'a' },
      { ...good, entries: [] },
      { ...good, entries: [{ ...entry('a'), kind: 'socket' }] },
      { ...good, entries: [{ ...entry('a'), size: '1' }] },
      { ...good, entries: [{ ...entry('a'), name: '' }] },
      { ...good, entries: [{ ...entry('a'), name: 'a/b' }] },
      { ...good, entries: [{ ...entry('a'), name: '..' }] },
      { ...good, entries: [{ ...entry('a'), name: '.' }] },
      { ...good, entries: [null] },
    ];
    for (const v of bad) expect(parseFileDragPayload(v)).toBeNull();
  });

  it('多出来的字段丢掉', () => {
    const back = parseFileDragPayload({ ...payload('/srv', 'a'), secret: 'x', entries: [{ ...entry('a'), extra: 1 }] });
    expect(back).toEqual(payload('/srv', 'a'));
  });
});

describe('指针在不在本窗口里（isOutsideView）', () => {
  it('网页坐标超出视口就是出了窗口', () => {
    const view = { width: 800, height: 600 };
    expect(isOutsideView(0, 0, view)).toBe(false);
    expect(isOutsideView(799, 599, view)).toBe(false);
    expect(isOutsideView(-1, 10, view)).toBe(true);
    expect(isOutsideView(10, -1, view)).toBe(true);
    expect(isOutsideView(800, 10, view)).toBe(true);
    expect(isOutsideView(10, 600, view)).toBe(true);
  });
});

/** 假平台：记下每次开始、取消；ends[i] 是第 i 次开始的结束回调 */
function fakeDragPlatform() {
  const log: string[] = [];
  const ends: ((dropped: boolean, error?: string) => void)[] = [];
  const platform: FileDragPlatform = {
    begin: (p, label, onEnd): FileDrag => {
      const n = ends.length + 1;
      log.push(`begin#${n} ${p.dir} ${label}`);
      ends.push(onEnd);
      return { cancel: () => log.push(`cancel#${n}`) };
    },
    onOver: () => () => {},
    onDrop: () => () => {},
  };
  return { platform, log, ends };
}

describe('文件拖出本窗口（FileDragOut）', () => {
  const start = () => {
    const f = fakeDragPlatform();
    let finished = 0;
    const out = new FileDragOut(f.platform, payload('/srv', 'a'), 'a', () => finished++);
    return { ...f, out, finished: () => finished };
  };

  it('指针出了窗口交给平台；回到窗口就取消、恢复成窗口内拖动；再出去重新开始', () => {
    const t = start();
    t.out.leave();
    expect(t.out.out).toBe(true);
    t.out.leave();
    expect(t.log).toEqual(['begin#1 /srv a']);
    t.out.enter();
    expect(t.out.out).toBe(false);
    expect(t.log).toEqual(['begin#1 /srv a', 'cancel#1']);
    t.out.leave();
    expect(t.log).toEqual(['begin#1 /srv a', 'cancel#1', 'begin#2 /srv a']);
    expect(t.finished()).toBe(0);
  });

  it('平台报结束：只收尾一次（本窗口随后收到松手、平台重复报都不再收尾）', () => {
    const t = start();
    t.out.leave();
    t.ends[0]!(true);
    expect(t.finished()).toBe(1);
    t.out.release();
    t.ends[0]!(true);
    expect(t.finished()).toBe(1);
    expect(t.log).toEqual(['begin#1 /srv a']);
  });

  it('本窗口先收到松手：收尾一次、不取消平台那头（由它把内容交给目标窗口），平台随后报结束不再收尾', () => {
    const t = start();
    t.out.leave();
    t.out.release();
    expect(t.finished()).toBe(1);
    t.ends[0]!(true);
    expect(t.finished()).toBe(1);
    expect(t.log).toEqual(['begin#1 /srv a']);
  });

  it('已取消的那一次晚到的结束不算（回到窗口后又拖出去）', () => {
    const t = start();
    t.out.leave();
    t.out.enter();
    t.out.leave();
    t.ends[0]!(false);
    expect(t.finished()).toBe(0);
    expect(t.out.out).toBe(true);
    t.ends[1]!(true);
    expect(t.finished()).toBe(1);
  });

  it('Esc：取消平台那头并收尾；之后的结束不再收尾', () => {
    const t = start();
    t.out.leave();
    t.out.cancel();
    expect(t.log).toEqual(['begin#1 /srv a', 'cancel#1']);
    expect(t.finished()).toBe(1);
    t.ends[0]!(false);
    t.out.cancel();
    expect(t.finished()).toBe(1);
  });

  it('平台没接手（比如选中的项目过多）：收尾一次并带上原因，由来源文件区显示', () => {
    const f = fakeDragPlatform();
    const done: (string | undefined)[] = [];
    const out = new FileDragOut(f.platform, payload('/srv', 'a'), 'a', (error) => done.push(error));
    out.leave();
    f.ends[0]!(false, '无法跨窗口拖动：选中的项目过多');
    expect(done).toEqual(['无法跨窗口拖动：选中的项目过多']);
    out.release();
    out.cancel();
    expect(done).toHaveLength(1);

    // 正常结束、本窗口先松手、Esc 都不带原因
    const g = fakeDragPlatform();
    const ok: (string | undefined)[] = [];
    const out2 = new FileDragOut(g.platform, payload('/srv', 'a'), 'a', (error) => ok.push(error));
    out2.leave();
    g.ends[0]!(true);
    expect(ok).toEqual([undefined]);
  });

  it('收尾以后不再拖出', () => {
    const t = start();
    t.out.cancel();
    expect(t.finished()).toBe(1);
    t.out.leave();
    expect(t.log).toEqual([]);
  });
});
