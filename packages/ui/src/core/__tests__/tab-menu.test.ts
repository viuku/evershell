import { describe, expect, it } from 'vitest';
import type { RdpTabState } from '../rdp/controller';
import type { SessionInfo, SessionStatus, TabInfo } from '../session-manager';
import { tabMenu, type TabMenuEntry, type TabMenuOptions } from '../tab-menu';

function session(id: string, over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id,
    serverId: null,
    name: id,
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
    ...over,
  };
}

const rdpState = (over: Partial<RdpTabState> = {}): RdpTabState => ({
  width: 1600,
  height: 900,
  fingerprint: null,
  tlsVersion: null,
  nla: true,
  reconnect: null,
  clipboardShared: true,
  display: 'fit',
  scale: 100,
  quality: 'smooth',
  resolution: { size: 'follow', width: 1920, height: 1080 },
  ...over,
});

const rdp = (id: string, status: SessionStatus = 'connected', state: Partial<RdpTabState> = {}) =>
  session(id, { kind: 'rdp', port: 3389, user: 'Administrator', status, rdp: rdpState(state) });

const tab = (s: SessionInfo | null, id = s?.id ?? 'new'): TabInfo => ({ id, session: s, info: null });

const opts: TabMenuOptions = { stopAi: true, fullscreen: false, editable: true, mac: true };

/** 菜单的文字，分隔线写成「-」 */
const labels = (entries: TabMenuEntry[]) => entries.map((e) => (e.type === 'separator' ? '-' : e.label));
const item = (entries: TabMenuEntry[], label: string) => entries.find((e) => e.type !== 'separator' && e.label === label) as Exclude<TabMenuEntry, { type: 'separator' }>;

describe('远程桌面标签的右键菜单', () => {
  const w = tab(rdp('w'));
  const tabs = [tab(session('a')), w, tab(null, 't')];

  it('按设计稿：重新连接、Ctrl+Alt+Del、输入剪贴板文字、全屏、编辑连接，分隔线后关闭三项；没有复制会话和移到新窗口', () => {
    expect(labels(tabMenu(w, tabs, opts))).toEqual([
      '重新连接',
      '发送 Ctrl+Alt+Del',
      '以键盘方式输入剪贴板文字',
      '全屏',
      '编辑连接…',
      '-',
      '关闭标签',
      '关闭其他标签',
      '关闭右侧标签',
    ]);
  });

  it('快捷键文字走 platform.ts：Mac 全屏 ⌃⌘F、关闭 ⌘W；其他系统 F11、Ctrl+Shift+W', () => {
    const mac = tabMenu(w, tabs, opts);
    expect(item(mac, '全屏').hint).toBe('⌃⌘F');
    expect(item(mac, '关闭标签').hint).toBe('⌘W');
    const other = tabMenu(w, tabs, { ...opts, mac: false });
    expect(item(other, '全屏').hint).toBe('F11');
    expect(item(other, '关闭标签').hint).toBe('Ctrl+Shift+W');
  });

  it('已经全屏时写「退出全屏」；平台不支持全屏时没有这一项', () => {
    expect(labels(tabMenu(w, tabs, { ...opts, fullscreen: true }))).toContain('退出全屏');
    const none = labels(tabMenu(w, tabs, { ...opts, fullscreen: null }));
    expect(none).not.toContain('全屏');
    expect(none).not.toContain('退出全屏');
  });

  it('没连上时 Ctrl+Alt+Del 和输入剪贴板文字不可用；正在连接时不能重新连接，等自动重连的倒计时里可以', () => {
    const closed = tabMenu(tab(rdp('w', 'closed')), tabs, opts);
    expect(item(closed, '发送 Ctrl+Alt+Del').disabled).toBe(true);
    expect(item(closed, '以键盘方式输入剪贴板文字').disabled).toBe(true);
    expect(item(closed, '重新连接').disabled).toBe(false);
    expect(item(tabMenu(tab(rdp('w', 'connecting')), tabs, opts), '重新连接').disabled).toBe(true);
    const waiting = tabMenu(tab(rdp('w', 'connecting', { reconnect: { attempt: 1, at: 0 } })), tabs, opts);
    expect(item(waiting, '重新连接').disabled).toBe(false);
    const on = tabMenu(w, tabs, opts);
    expect(item(on, '发送 Ctrl+Alt+Del').disabled).toBe(false);
    expect(item(on, '以键盘方式输入剪贴板文字').disabled).toBe(false);
  });

  it('连接已不在连接管理器里时「编辑连接…」不可用', () => {
    expect(item(tabMenu(w, tabs, { ...opts, editable: false }), '编辑连接…').disabled).toBe(true);
    expect(item(tabMenu(w, tabs, opts), '编辑连接…').disabled).toBe(false);
  });

  it('每项带上要做的事', () => {
    const actions = tabMenu(w, tabs, opts).flatMap((e) => (e.type === 'separator' ? [] : [e.action]));
    expect(actions).toEqual(['reconnect', 'ctrlAltDel', 'typeClipboard', 'fullscreen', 'editConnection', 'close', 'closeOthers', 'closeRight']);
  });
});

describe('终端标签、新标签页的右键菜单照旧', () => {
  it('终端标签：复制会话、重新连接，关闭三项', () => {
    const a = tab(session('a'));
    const entries = tabMenu(a, [a], opts);
    expect(labels(entries)).toEqual(['复制会话', '重新连接', '-', '关闭标签', '关闭其他标签', '关闭右侧标签']);
    expect(item(entries, '复制会话').hint).toBe('⇧⌘D');
    // 只有一个标签：关闭其他、关闭右侧都不可用
    expect(item(entries, '关闭其他标签').disabled).toBe(true);
    expect(item(entries, '关闭右侧标签').disabled).toBe(true);
  });

  it('AI 标签页再加「停止 AI 使用」；平台不支持 AI 接入时没有', () => {
    const a = tab(session('a', { ai: { client: 'Claude' } }));
    expect(labels(tabMenu(a, [a], opts))).toEqual(['复制会话', '重新连接', '-', '停止 AI 使用', '-', '关闭标签', '关闭其他标签', '关闭右侧标签']);
    expect(labels(tabMenu(a, [a], { ...opts, stopAi: false }))).not.toContain('停止 AI 使用');
  });

  it('新标签页、信息页只有关闭三项', () => {
    const a = session('a');
    const tabs = [tab(null, 't'), tab(a), { id: 'i', session: a, info: 'procs' as const }];
    expect(labels(tabMenu(tabs[0]!, tabs, opts))).toEqual(['关闭标签', '关闭其他标签', '关闭右侧标签']);
    expect(labels(tabMenu(tabs[2]!, tabs, opts))).toEqual(['关闭标签', '关闭其他标签', '关闭右侧标签']);
  });
});

describe('并排（docs/specs/split-view.md）', () => {
  it('终端标签最前面一组：没并排时「并排显示…」；能直接和选中的标签并排时写明和谁；并排时交换、取消', () => {
    const a = tab(session('a'));
    expect(labels(tabMenu(a, [a], { ...opts, split: { paired: false, withName: null } })).slice(0, 3)).toEqual(['并排显示…', '-', '复制会话']);
    const withWeb = tabMenu(a, [a], { ...opts, split: { paired: false, withName: 'web-1' } });
    expect(labels(withWeb).slice(0, 2)).toEqual(['与「web-1」并排显示', '-']);
    expect(item(withWeb, '与「web-1」并排显示').action).toBe('splitWith');
    const paired = tabMenu(a, [a], { ...opts, split: { paired: true, withName: null } });
    expect(labels(paired).slice(0, 4)).toEqual(['交换左右位置', '取消并排', '-', '复制会话']);
    expect([item(paired, '交换左右位置').action, item(paired, '取消并排').action]).toEqual(['splitSwap', 'splitOff']);
  });

  it('远程桌面标签、信息页、新标签页没有并排的一组；不给 split 时终端标签也没有', () => {
    const split = { paired: false, withName: null };
    const has = (entries: TabMenuEntry[]) => labels(entries).some((l) => l.includes('并排'));
    expect(has(tabMenu(tab(rdp('w')), [], { ...opts, split }))).toBe(false);
    expect(has(tabMenu({ id: 'i', session: session('a'), info: 'procs' }, [], { ...opts, split }))).toBe(false);
    expect(has(tabMenu(tab(null), [], { ...opts, split }))).toBe(false);
    expect(has(tabMenu(tab(session('a')), [], opts))).toBe(false);
  });
});

describe('移到新窗口（docs/specs/tab-windows.md）', () => {
  const move = { ...opts, moveOut: true };

  it('平台有独立窗口时：终端标签在「重新连接」那组后面、关闭那组前面多一组', () => {
    const a = tab(session('a'));
    const entries = tabMenu(a, [a], move);
    expect(labels(entries)).toEqual(['复制会话', '重新连接', '-', '移到新窗口', '-', '关闭标签', '关闭其他标签', '关闭右侧标签']);
    expect(item(entries, '移到新窗口').action).toBe('moveOut');
    // 正在连接时也能点：单击后弹框说明原因
    expect(item(tabMenu(tab(session('a', { status: 'connecting' })), [a], move), '移到新窗口').disabled).toBeFalsy();
  });

  it('AI 标签页：放在「停止 AI 使用」前面', () => {
    const a = tab(session('a', { ai: { client: 'Claude' } }));
    expect(labels(tabMenu(a, [a], move))).toEqual([
      '复制会话',
      '重新连接',
      '-',
      '移到新窗口',
      '-',
      '停止 AI 使用',
      '-',
      '关闭标签',
      '关闭其他标签',
      '关闭右侧标签',
    ]);
  });

  it('远程桌面标签：编辑连接那组后面', () => {
    const w = tab(rdp('w'));
    expect(labels(tabMenu(w, [w], move))).toEqual([
      '重新连接',
      '发送 Ctrl+Alt+Del',
      '以键盘方式输入剪贴板文字',
      '全屏',
      '编辑连接…',
      '-',
      '移到新窗口',
      '-',
      '关闭标签',
      '关闭其他标签',
      '关闭右侧标签',
    ]);
  });

  it('平台没有独立窗口时没有；新标签页、信息页也没有', () => {
    const a = session('a');
    const tabs = [tab(null, 't'), tab(a), { id: 'i', session: a, info: 'procs' as const }];
    expect(labels(tabMenu(tabs[1]!, tabs, opts))).not.toContain('移到新窗口');
    expect(labels(tabMenu(tabs[1]!, tabs, { ...opts, moveOut: false }))).not.toContain('移到新窗口');
    expect(labels(tabMenu(tabs[0]!, tabs, move))).not.toContain('移到新窗口');
    expect(labels(tabMenu(tabs[2]!, tabs, move))).not.toContain('移到新窗口');
  });
});
