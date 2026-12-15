import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import {
  editorMenuState,
  MENU_IDS,
  MENU_KEY_ROUTING,
  menuIsId,
  menuKeyId,
  menuOwnsKey,
  menuState,
  type MenuContext,
  type MenuKeyRouting,
} from '../app-menu';
import type { SessionInfo, TabInfo } from '../session-manager';

// 菜单栏各项的状态（docs/specs/tab-windows.md「菜单栏」）：主窗口、小窗、编辑器窗口；菜单快捷键和网页按键谁处理

function info(over: Partial<SessionInfo> = {}): SessionInfo {
  return {
    id: 's1',
    serverId: 'srv',
    name: 'web-01',
    host: '10.0.0.11',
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

const tabOf = (session: SessionInfo): TabInfo => ({ id: session.id, session, info: null });

function ctx(over: Partial<MenuContext> = {}): MenuContext {
  return {
    role: 'session',
    tab: tabOf(info()),
    fullscreen: false,
    sidebarOpen: false,
    bottomOpen: true,
    appearance: 'system',
    hasWindows: false,
    aiAvailable: false,
    backupAvailable: false,
    editable: true,
    ...over,
  };
}

const enabled = (state: ReturnType<typeof menuState>) =>
  Object.entries(state)
    .filter(([, s]) => s.enabled)
    .map(([id]) => id);

describe('菜单栏 id 清单', () => {
  it('和 Rust 读的 app-menu-ids.json 逐个一致，顺序也一样', () => {
    const shared = JSON.parse(readFileSync(new URL('../app-menu-ids.json', import.meta.url), 'utf8')) as string[];
    expect([...MENU_IDS]).toEqual(shared);
  });

  it('menuState 返回的键就是全部 id', () => {
    expect(Object.keys(menuState(ctx())).sort()).toEqual([...MENU_IDS].sort());
    expect(Object.keys(menuState(ctx({ role: 'main', tab: null }))).sort()).toEqual([...MENU_IDS].sort());
  });

  it('menuIsId 只认清单里的', () => {
    expect(menuIsId('put-back')).toBe(true);
    expect(menuIsId('toString')).toBe(false);
  });
});

describe('小窗的菜单状态', () => {
  it('新标签页、复制会话、移到新窗口、切标签不可用；放回主窗口可用；关闭的文字是「关闭窗口」', () => {
    const s = menuState(ctx());
    for (const id of ['new-tab', 'duplicate', 'move-out', 'prev-tab', 'next-tab'] as const) expect(s[id].enabled).toBe(false);
    expect(s['put-back'].enabled).toBe(true);
    expect(s.close).toEqual({ enabled: true, label: '关闭窗口' });
  });

  it('云同步、AI 接入、导入导出、备份只在主窗口；退出、帮助两项始终可用', () => {
    const s = menuState(ctx({ aiAvailable: true, backupAvailable: true }));
    for (const id of ['sync', 'ai-access', 'import', 'export', 'backup'] as const) expect(s[id].enabled).toBe(false);
    for (const id of ['quit', 'changelog', 'report', 'manager'] as const) expect(s[id].enabled).toBe(true);
  });

  it('终端会话：搜索、清空、文件区、终端外观、状态栏可用，远程桌面两项不可用', () => {
    expect(enabled(menuState(ctx()))).toEqual([
      'quit',
      'manager',
      'close',
      'find',
      'clear',
      'sidebar',
      'bottom',
      'look',
      'appearance-system',
      'appearance-light',
      'appearance-dark',
      'fullscreen',
      'reconnect',
      'disconnect',
      'edit-connection',
      'put-back',
      'changelog',
      'report',
    ]);
  });

  it('全屏程序开着时不能清空；断开后不能断开、可以重连；正在连接时不能重连', () => {
    expect(menuState(ctx({ tab: tabOf(info({ altScreen: true })) })).clear.enabled).toBe(false);
    const closed = menuState(ctx({ tab: tabOf(info({ status: 'closed' })) }));
    expect([closed.disconnect.enabled, closed.reconnect.enabled]).toEqual([false, true]);
    const connecting = menuState(ctx({ tab: tabOf(info({ status: 'connecting' })) }));
    expect([connecting.disconnect.enabled, connecting.reconnect.enabled]).toEqual([false, false]);
  });

  it('远程桌面：没有终端、状态栏、文件区；连上后 Ctrl+Alt+Del、输入剪贴板文字可用；等自动重连时可以立即重连、断开', () => {
    const rdp = info({ kind: 'rdp', port: 3389, cols: 0, rows: 0, termType: '', encoding: '' });
    const s = menuState(ctx({ tab: tabOf(rdp) }));
    for (const id of ['find', 'clear', 'sidebar', 'bottom', 'look', 'duplicate'] as const) expect(s[id].enabled).toBe(false);
    expect([s['ctrl-alt-del'].enabled, s['type-clipboard'].enabled, s['put-back'].enabled]).toEqual([true, true, true]);
    const waiting = info({
      kind: 'rdp',
      status: 'connecting',
      rdp: { reconnect: { attempt: 1, at: 0 } } as unknown as SessionInfo['rdp'],
    });
    const w = menuState(ctx({ tab: tabOf(waiting) }));
    expect([w.reconnect.enabled, w.disconnect.enabled, w['ctrl-alt-del'].enabled]).toEqual([true, true, false]);
  });

  it('没有会话（没拿到包）：只有关闭窗口、连接管理器、外观、全屏和不看窗口的几项', () => {
    expect(enabled(menuState(ctx({ tab: null })))).toEqual([
      'quit',
      'manager',
      'close',
      'appearance-system',
      'appearance-light',
      'appearance-dark',
      'fullscreen',
      'changelog',
      'report',
    ]);
  });

  it('连接已从连接管理器删除时不能编辑连接', () => {
    expect(menuState(ctx({ editable: false }))['edit-connection'].enabled).toBe(false);
  });

  it('显示 / 隐藏、进入 / 退出全屏的文字跟着状态走；外观三项每次都明确给勾', () => {
    const a = menuState(ctx({ sidebarOpen: true, bottomOpen: false, fullscreen: true, appearance: 'dark' }));
    expect([a.sidebar.label, a.bottom.label, a.fullscreen.label]).toEqual(['隐藏状态栏', '显示文件区', '退出全屏']);
    expect([a['appearance-system'].checked, a['appearance-light'].checked, a['appearance-dark'].checked]).toEqual([false, false, true]);
    const b = menuState(ctx({ sidebarOpen: false, bottomOpen: true, fullscreen: false, appearance: 'system' }));
    expect([b.sidebar.label, b.bottom.label, b.fullscreen.label]).toEqual(['显示状态栏', '隐藏文件区', '进入全屏']);
    expect([b['appearance-system'].checked, b['appearance-light'].checked, b['appearance-dark'].checked]).toEqual([true, false, false]);
  });
});

describe('主窗口的菜单状态', () => {
  const main = (over: Partial<MenuContext> = {}) => ctx({ role: 'main', hasWindows: true, aiAvailable: true, backupAvailable: true, sidebarOpen: true, ...over });
  const rdp = (over: Partial<SessionInfo> = {}) =>
    info({ id: 'w1', name: 'win-01', kind: 'rdp', port: 3389, cols: 0, rows: 0, termType: '', encoding: '', ...over });
  /** 选中哪种标签都可用的几项 */
  const always = ['sync', 'ai-access', 'quit', 'new-tab', 'manager', 'import', 'export', 'backup', 'close', 'sidebar'];
  const looks = ['appearance-system', 'appearance-light', 'appearance-dark', 'fullscreen'];

  it('选中终端标签：会话类的项、移到新窗口可用；远程桌面两项、放回主窗口不可用；关闭的文字是「关闭标签」', () => {
    const s = menuState(main());
    expect(enabled(s)).toEqual([
      ...always.slice(0, -1),
      'find',
      'clear',
      'sidebar',
      'bottom',
      'look',
      ...looks,
      'reconnect',
      'disconnect',
      'duplicate',
      'edit-connection',
      'move-out',
      'split',
      'prev-tab',
      'next-tab',
      'changelog',
      'report',
    ]);
    expect(s.close).toEqual({ enabled: true, label: '关闭标签' });
  });

  it('并排（docs/specs/split-view.md）：没并排时只有「并排显示…」，并排时只有交换、取消；远程桌面、信息页、小窗里三项都不可用', () => {
    const pick = (s: ReturnType<typeof menuState>) => [s.split.enabled, s['split-swap'].enabled, s['split-off'].enabled];
    expect(pick(menuState(main()))).toEqual([true, false, false]);
    expect(pick(menuState(main({ paired: true })))).toEqual([false, true, true]);
    expect(pick(menuState(main({ tab: tabOf(rdp()) })))).toEqual([false, false, false]);
    expect(pick(menuState(main({ tab: { id: 'i1', session: info(), info: 'procs' } })))).toEqual([false, false, false]);
    expect(pick(menuState(ctx({ paired: true })))).toEqual([false, false, false]);
  });

  it('选中远程桌面标签：没有搜索、清空、文件区、终端外观、复制会话；连上后 Ctrl+Alt+Del、输入剪贴板文字可用', () => {
    expect(enabled(menuState(main({ tab: tabOf(rdp()) })))).toEqual([
      ...always,
      ...looks,
      'reconnect',
      'disconnect',
      'edit-connection',
      'ctrl-alt-del',
      'type-clipboard',
      'move-out',
      'prev-tab',
      'next-tab',
      'changelog',
      'report',
    ]);
    // 全屏的远程桌面只留画面：状态栏打不开
    const full = menuState(main({ tab: tabOf(rdp()), fullscreen: true }));
    expect([full.sidebar.enabled, full.fullscreen.label]).toEqual([false, '退出全屏']);
  });

  it('选中信息页、新标签页：会话类的项、移到新窗口都不可用，关闭、新标签页、切标签照常', () => {
    const only = [...always, ...looks, 'prev-tab', 'next-tab', 'changelog', 'report'];
    expect(enabled(menuState(main({ tab: { id: 'i1', session: info(), info: 'procs' } })))).toEqual(only);
    expect(enabled(menuState(main({ tab: { id: 't1', session: null, info: null } })))).toEqual(only);
  });

  it('没有选中的标签时不能关闭；平台没有小窗时不能移到新窗口；不支持 AI 接入、完整备份时这两项不可用', () => {
    expect(menuState(main({ tab: null })).close.enabled).toBe(false);
    expect(menuState(main({ hasWindows: false }))['move-out'].enabled).toBe(false);
    expect(menuState(main({ aiAvailable: false }))['ai-access'].enabled).toBe(false);
    expect(menuState(main({ backupAvailable: false })).backup.enabled).toBe(false);
  });

  it('AI 标签页、正在连接的会话也能单击「移到新窗口」（不能移时单击后弹框说明原因）', () => {
    expect(menuState(main({ tab: tabOf(info({ ai: { client: 'Claude' } })) }))['move-out'].enabled).toBe(true);
    expect(menuState(main({ tab: tabOf(info({ status: 'connecting' })) }))['move-out'].enabled).toBe(true);
    expect(menuState(main({ tab: tabOf(rdp({ status: 'connecting' })) }))['move-out'].enabled).toBe(true);
  });

  it('全屏程序开着时不能清空；断开后可以重连、不能断开；状态栏、文件区的文字跟着状态走', () => {
    expect(menuState(main({ tab: tabOf(info({ altScreen: true })) })).clear.enabled).toBe(false);
    const closed = menuState(main({ tab: tabOf(info({ status: 'closed' })) }));
    expect([closed.reconnect.enabled, closed.disconnect.enabled]).toEqual([true, false]);
    const s = menuState(main({ sidebarOpen: true, bottomOpen: false }));
    expect([s.sidebar.label, s.bottom.label]).toEqual(['隐藏状态栏', '显示文件区']);
  });
});

describe('编辑器窗口的菜单状态', () => {
  it('只有「关闭文件」和退出、帮助两项可用；没有文件时关闭也不可用', () => {
    const s = editorMenuState(true);
    expect(Object.keys(s).sort()).toEqual([...MENU_IDS].sort());
    expect(enabled(s)).toEqual(['quit', 'close', 'changelog', 'report']);
    expect(s.close).toEqual({ enabled: true, label: '关闭文件' });
    expect(enabled(editorMenuState(false))).toEqual(['quit', 'changelog', 'report']);
  });
});

describe('菜单快捷键和网页按键（实验 ⑥ 的三种结论）', () => {
  type Key = Parameters<typeof menuKeyId>[0];
  /** 把 menu.rs 的快捷键写法（Shift+Cmd+D）换成网页收到的按键 */
  function press(accel: string): Key {
    const parts = accel.split('+');
    const k = parts.pop()!;
    const shiftKey = parts.includes('Shift');
    const brackets: Record<string, [string, string, string]> = { '[': ['[', '{', 'BracketLeft'], ']': [']', '}', 'BracketRight'] };
    const b = brackets[k];
    const digit = /^[0-9]$/.test(k);
    return {
      key: b ? b[shiftKey ? 1 : 0] : shiftKey ? k.toUpperCase() : k.toLowerCase(),
      code: b ? b[2] : digit ? `Digit${k}` : `Key${k.toUpperCase()}`,
      metaKey: parts.includes('Cmd'),
      ctrlKey: parts.includes('Ctrl'),
      altKey: parts.includes('Alt'),
      shiftKey,
    };
  }

  /** menu.rs 里我们的项配的快捷键：[id, 快捷键] */
  function menuAccels(): [string, string][] {
    const rs = readFileSync(new URL('../../../../../apps/desktop/src-tauri/src/menu.rs', import.meta.url), 'utf8');
    const consts: Record<string, string> = { QUIT: 'quit', CLOSE: 'close', CHANGELOG: 'changelog', REPORT: 'report' };
    return [...rs.matchAll(/Ours\((\w+|"[^"]+"), "[^"]*", Some\("([^"]+)"\)\)/g)].map((m): [string, string] => [
      m[1]!.startsWith('"') ? m[1]!.slice(1, -1) : consts[m[1]!]!,
      m[2]!,
    ]);
  }
  const menuKeys = () => menuAccels().map(([, accel]) => press(accel));

  /** 菜单栏里没有的键 */
  const others: Key[] = [
    press('Cmd+1'),
    press('Cmd+C'),
    press('Cmd+V'),
    press('Cmd+A'),
    press('Alt+Cmd+H'),
    press('Shift+Cmd+N'),
    press('Ctrl+K'),
    press('Shift+Cmd+F'),
    press('K'),
  ];

  it('menuKeyId 认得出 menu.rs 给每一项配的快捷键，菜单里没有的键为 null', () => {
    const accels = menuAccels();
    expect(accels.map(([id]) => id).sort()).toEqual([
      'clear',
      'close',
      'duplicate',
      'find',
      'fullscreen',
      'manager',
      'new-tab',
      'next-tab',
      'prev-tab',
      'quit',
    ]);
    for (const [id, accel] of accels) {
      expect(menuKeyId(press(accel), true), accel).toBe(id);
      expect(menuIsId(id)).toBe(true);
    }
    for (const e of others) expect(menuKeyId(e, true)).toBeNull();
  });

  it("'page'（网页先收到，preventDefault 后菜单收不到）：网页照旧处理全部快捷键", () => {
    for (const e of menuKeys()) expect(menuOwnsKey(e, true, 'page', true)).toBe(false);
  });

  it("'menu'（菜单先收到，网页收不到）：网页的按键处理照旧留着（只在菜单项不可用、或没有系统菜单栏的平台上收到）", () => {
    for (const e of menuKeys()) expect(menuOwnsKey(e, true, 'menu', true)).toBe(false);
  });

  it("'both'（两边都收到）：有系统菜单栏时菜单里有的键归菜单，网页跳过；没有菜单栏、菜单里没有的键照旧由网页处理", () => {
    for (const e of menuKeys()) {
      expect(menuOwnsKey(e, true, 'both', true)).toBe(true);
      expect(menuOwnsKey(e, false, 'both', true)).toBe(false);
    }
    for (const e of others) expect(menuOwnsKey(e, true, 'both', true)).toBe(false);
  });

  it('不传 routing 时按 MENU_KEY_ROUTING', () => {
    const routings: MenuKeyRouting[] = ['menu', 'both', 'page'];
    expect(routings).toContain(MENU_KEY_ROUTING);
    for (const e of [...menuKeys(), ...others]) {
      expect(menuOwnsKey(e, true, undefined, true)).toBe(menuOwnsKey(e, true, MENU_KEY_ROUTING, true));
    }
  });
});
