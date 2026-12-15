import { describe, expect, it } from 'vitest';
import type { InfoKind, SessionInfo, TabGroup, TabInfo } from '../session-manager';
import { closeConfirm, dropTargets, numberedTab, relativeTab, tabSlots, tabsToClose } from '../tab-list';

function session(id: string, name = id): SessionInfo {
  return {
    id,
    serverId: null,
    name,
    host: `${id}.example`,
    port: 22,
    user: 'root',
    status: 'connected',
    fingerprint: null,
    error: null,
    exitCode: null,
    cols: 80,
    rows: 24,
    cwd: null,
    cancelled: false,
    termType: 'xterm-256color',
    encoding: 'UTF-8',
    ai: null,
    altScreen: false,
    kind: 'ssh',
    rdp: null,
    legacy: [],
  };
}

const s1 = session('s1', 'web');
const s2 = session('s2', 'db');
const tab = (id: string, s: SessionInfo | null, info: InfoKind | null = null): TabInfo => ({ id, session: s, info });

// 新标签页 t1 | web 组：s1 终端、i1 进程、i2 网络 | db 终端 s2 | 新标签页 t2
const tabs: TabInfo[] = [tab('t1', null), tab('s1', s1), tab('i1', s1, 'procs'), tab('i2', s1, 'net'), tab('s2', s2), tab('t2', null)];
const open: Record<string, TabGroup> = { s1: { color: 0, collapsed: false } };
const folded: Record<string, TabGroup> = { s1: { color: 0, collapsed: true } };

describe('标签栏上的位置', () => {
  it('看得见的标签各占一个位置；收起的组算一个，由会话标签代表', () => {
    expect(tabSlots(tabs, open)).toEqual(['t1', 's1', 'i1', 'i2', 's2', 't2']);
    expect(tabSlots(tabs, folded)).toEqual(['t1', 's1', 's2', 't2']);
  });

  it('⌘1～⌘8 数看得见的位置，⌘9 是最后一个，超出的不动', () => {
    expect(numberedTab(tabs, open, 1)).toBe('t1');
    expect(numberedTab(tabs, open, 3)).toBe('i1');
    expect(numberedTab(tabs, folded, 3)).toBe('s2');
    // 收起的组：切到它的会话标签（activate 会展开）
    expect(numberedTab(tabs, folded, 2)).toBe('s1');
    expect(numberedTab(tabs, open, 9)).toBe('t2');
    expect(numberedTab(tabs, open, 8)).toBeNull();
    expect(numberedTab([], {}, 9)).toBeNull();
  });

  it('上一个 / 下一个：到头了绕回另一头，跳过收起的组', () => {
    expect(relativeTab(tabs, open, 's1', 1)).toBe('i1');
    expect(relativeTab(tabs, open, 't2', 1)).toBe('t1');
    expect(relativeTab(tabs, open, 't1', -1)).toBe('t2');
    expect(relativeTab(tabs, folded, 't1', 1)).toBe('s2');
    expect(relativeTab(tabs, folded, 's2', -1)).toBe('t1');
    // 只剩一个看得见的：原地不动
    expect(relativeTab([tab('s1', s1), tab('i1', s1, 'procs'), tab('t1', null)], folded, 't1', 1)).toBe('t1');
  });
});

describe('一次关掉多个标签', () => {
  it('关闭右侧标签：右边的全关，收起的组里的也算', () => {
    expect(tabsToClose(tabs, 't1', 'right')).toEqual(['s1', 'i1', 'i2', 's2', 't2']);
    expect(tabsToClose(tabs, 'i1', 'right')).toEqual(['i2', 's2', 't2']);
    expect(tabsToClose(tabs, 't2', 'right')).toEqual([]);
  });

  it('关闭其他标签：会话标签的信息页也关；信息页留下它的会话标签', () => {
    expect(tabsToClose(tabs, 's1', 'others')).toEqual(['t1', 'i1', 'i2', 's2', 't2']);
    expect(tabsToClose(tabs, 'i2', 'others')).toEqual(['t1', 'i1', 's2', 't2']);
    expect(tabsToClose([tab('t1', null)], 't1', 'others')).toEqual([]);
    expect(tabsToClose(tabs, 'nope', 'others')).toEqual([]);
  });
});

describe('关标签前的确认', () => {
  const s = (name: string, connected: boolean, unsaved: string[] = []) => ({ name, connected, unsaved });

  it('关一个会话：照原来的说法', () => {
    expect(closeConfirm([s('web', true)])).toEqual({ title: '关闭会话', message: '「web」仍处于连接状态，确定要关闭吗？' });
    expect(closeConfirm([s('web', true, ['a.conf'])])?.message).toBe(
      '「a.conf」尚未保存。关闭会话后，需重新连接该服务器才能保存。确定要关闭吗？',
    );
    expect(closeConfirm([s('web', false, ['a.conf', 'b.conf'])])?.message).toBe(
      '「a.conf」等 2 个文件尚未保存。关闭会话后，需重新连接该服务器才能保存。确定要关闭吗？',
    );
    expect(closeConfirm([s('web', false)])).toBeNull();
    expect(closeConfirm([])).toBeNull();
  });

  it('关好几个：只问一次，说清断开几个会话', () => {
    expect(closeConfirm([s('web', true), s('db', true), s('cache', true), s('old', false)])).toEqual({
      title: '关闭标签',
      message: '将断开 3 个会话，确定要关闭吗？',
    });
    expect(closeConfirm([s('web', false), s('db', true)])).toEqual({ title: '关闭标签', message: '「db」仍处于连接状态，确定要关闭吗？' });
    expect(closeConfirm([s('web', false), s('db', false)])).toBeNull();
  });

  it('关好几个、有没保存的文件：文件和要断开的会话一起说', () => {
    expect(closeConfirm([s('web', true, ['a.conf']), s('db', true, ['b.sql'])])?.message).toBe(
      '将断开 2 个会话。「a.conf」等 2 个文件尚未保存。关闭会话后，需重新连接对应的服务器才能保存。确定要关闭吗？',
    );
    expect(closeConfirm([s('web', false, ['a.conf']), s('db', false)])?.message).toBe(
      '「a.conf」尚未保存。关闭会话后，需重新连接对应的服务器才能保存。确定要关闭吗？',
    );
  });
});

describe('小窗拖回标签栏的插入位置', () => {
  it('只在组的边界：不插进会话标签和它的信息页之间，最后一个位置是末尾', () => {
    expect(dropTargets(tabs, open)).toEqual(['t1', 's1', 's2', 't2', null]);
    expect(dropTargets(tabs, folded)).toEqual(['t1', 's1', 's2', 't2', null]);
    expect(dropTargets([], {})).toEqual([null]);
  });
});
