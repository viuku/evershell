// 菜单栏的各项（docs/specs/tab-windows.md「菜单栏」）：我们自己那些项的 id，以及在当前窗口、当前标签下可不可用、勾没勾、显示什么文字。
// 桌面端 Mac 由 apps/desktop/src-tauri/src/menu.rs 摆进系统菜单栏（快捷键也在那边配）；以后 Windows 版没有系统菜单栏，
// 同一套放进「≡」菜单。所以名字和状态都在界面层算。
//
// 报给平台的规则（menu.rs）：报过状态的窗口，没提到的项不可用；字段是合并的，所以每次报全量，勾选的项每次都明确给 checked。
// 「退出」「更新日志」「报告问题」由 Rust 自己办，这里只报可用。
//
// 菜单项上配的快捷键和网页自己的按键处理会不会都收到同一下按键，由 MENU_KEY_ROUTING 决定（见文件末尾 menuOwnsKey）。

import { isAppShortcut, isClearTerminalKey, isFullscreenKey, isMac, tabKeyAction } from './platform';
import type { TabInfo } from './session-manager';

/** 我们自己的项，顺序同菜单。和 core/app-menu-ids.json（Rust 测试读它）逐个一致，测试里比对 */
export const MENU_IDS = [
  'sync',
  'ai-access',
  'quit',
  'new-tab',
  'manager',
  'import',
  'export',
  'backup',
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
  'duplicate',
  'edit-connection',
  'ctrl-alt-del',
  'type-clipboard',
  'move-out',
  'put-back',
  'split',
  'split-swap',
  'split-off',
  'prev-tab',
  'next-tab',
  'changelog',
  'report',
] as const;

export type MenuId = (typeof MENU_IDS)[number];

export interface MenuItemState {
  enabled?: boolean;
  checked?: boolean;
  label?: string;
}

export interface MenuContext {
  /** main 主窗口；session 只放一个会话的小窗 */
  role: 'main' | 'session';
  /** 选中的标签（小窗里是它唯一的会话标签）；没有为 null */
  tab: TabInfo | null;
  /** 窗口现在是否全屏 */
  fullscreen: boolean;
  /** 左侧状态栏现在是否显示 */
  sidebarOpen: boolean;
  /** 文件区（底栏）现在是否显示 */
  bottomOpen: boolean;
  appearance: 'system' | 'light' | 'dark';
  /** 平台能开小窗（SshBackend.windows） */
  hasWindows: boolean;
  /** 平台支持 AI 接入 */
  aiAvailable: boolean;
  /** 平台支持完整备份（SshBackend.backup） */
  backupAvailable: boolean;
  /** 选中会话的连接还在连接管理器里（没删除），可以编辑 */
  editable: boolean;
  /** 选中的标签正在并排（docs/specs/split-view.md）；不给当作没有 */
  paired?: boolean;
}

export function menuIsId(id: string): id is MenuId {
  return (MENU_IDS as readonly string[]).includes(id);
}

/**
 * 各项的状态，键是 MENU_IDS 的全部。小窗里没有标签栏，新标签页、复制会话、移到新窗口、切标签不可用，
 * 云同步、AI 接入、导入导出、完整备份也只在主窗口做；「关闭」的文字是「关闭窗口」。
 * 主窗口的可用条件和 App.tsx 里同一操作的快捷键、≡ 菜单、标签右键菜单一致（app-menu.test.ts 核对）：
 * 选中信息页、新标签页时会话类的项都不可用。模态窗开着时状态照报，由收到单击的窗口自己忽略
 */
export function menuState(ctx: MenuContext): Record<MenuId, MenuItemState> {
  const main = ctx.role === 'main';
  const tab = ctx.tab;
  /** 选中的会话标签（不是信息页、新标签页） */
  const s = tab && !tab.info ? tab.session : null;
  const ssh = s?.kind === 'ssh' ? s : null;
  const rdp = s?.kind === 'rdp' ? s : null;
  const rdpUp = rdp?.status === 'connected';
  const on = (enabled: boolean): MenuItemState => ({ enabled });
  const look = (mode: MenuContext['appearance']): MenuItemState => ({ enabled: true, checked: ctx.appearance === mode });
  return {
    sync: on(main),
    'ai-access': on(main && ctx.aiAvailable),
    quit: on(true),
    'new-tab': on(main),
    manager: on(true),
    import: on(main),
    export: on(main),
    backup: on(main && ctx.backupAvailable),
    close: main ? { enabled: tab !== null, label: '关闭标签' } : { enabled: true, label: '关闭窗口' },
    find: on(!!ssh),
    // 全屏程序（vim、htop 等）开着时不能清
    clear: on(!!ssh && !ssh.altScreen),
    // 小窗里只有终端会话有状态栏；全屏的远程桌面只留画面
    sidebar: { enabled: main ? !(ctx.fullscreen && rdp) : !!ssh, label: ctx.sidebarOpen ? '隐藏状态栏' : '显示状态栏' },
    bottom: { enabled: !!ssh, label: ctx.bottomOpen ? '隐藏文件区' : '显示文件区' },
    look: on(!!ssh),
    'appearance-system': look('system'),
    'appearance-light': look('light'),
    'appearance-dark': look('dark'),
    fullscreen: { enabled: true, label: ctx.fullscreen ? '退出全屏' : '进入全屏' },
    // 同标签右键菜单（core/tab-menu.ts）：正在连接时不能点，远程桌面等自动重连（倒计时）时可以，等于立即重连
    reconnect: on(!!s && (s.status !== 'connecting' || !!rdp?.rdp?.reconnect)),
    // 远程桌面正在连接、等自动重连时也能断开（放弃这次连接、停掉自动重连）
    disconnect: on(!!s && (s.status === 'connected' || (!!rdp && s.status === 'connecting'))),
    // 远程桌面没有复制会话（同一个 Windows 账号再开一个连接会把前一个挤下线）
    duplicate: on(main && !!ssh),
    'edit-connection': on(!!s && ctx.editable),
    'ctrl-alt-del': on(rdpUp),
    'type-clipboard': on(rdpUp),
    // 不能移的情况（正在连接、有传输）单击后弹框说明原因，不置灰
    'move-out': on(main && ctx.hasWindows && !!s),
    'put-back': on(!main && !!s),
    // 并排（docs/specs/split-view.md）：只在主窗口、只对 SSH 会话标签；没并排时能打开列表，并排时能交换、取消
    split: on(main && !!ssh && !ctx.paired),
    'split-swap': on(main && !!ssh && !!ctx.paired),
    'split-off': on(main && !!ssh && !!ctx.paired),
    'prev-tab': on(main),
    'next-tab': on(main),
    changelog: on(true),
    report: on(true),
  };
}

/** 「退出」「更新日志」「报告问题」：不看窗口，由 Rust 自己办，任何窗口在前面都可用 */
const GLOBAL_IDS: readonly MenuId[] = ['quit', 'changelog', 'report'];

/**
 * 编辑器窗口报的状态：只有「关闭」可用，文字是「关闭文件」（编辑器里关闭快捷键原来就是关当前文件，单击菜单项同样处理），
 * 另外是不看窗口的几项。hasFile：有没有正在显示的文件
 */
export function editorMenuState(hasFile: boolean): Record<MenuId, MenuItemState> {
  const out = {} as Record<MenuId, MenuItemState>;
  for (const id of MENU_IDS) out[id] = { enabled: GLOBAL_IDS.includes(id) };
  out.close = { enabled: hasFile, label: '关闭文件' };
  return out;
}

// ---------- 菜单项的快捷键和网页的按键处理 ----------

/**
 * 菜单项配了快捷键时，按下这个键谁收到。三种取值对应施工计划任务 1 实验 ⑥ 的三种结论：
 * - 'menu'：菜单先收到，网页收不到。菜单里有的键由菜单单击触发，网页的按键处理留给没有系统菜单栏的平台
 * - 'both'：两边都收到（网页 preventDefault 也拦不住菜单）。有系统菜单栏时网页跳过菜单里已有的键，免得一个键做两次
 * - 'page'：网页先收到，preventDefault 后菜单收不到。键仍由网页处理，菜单项上的快捷键只用于显示，单击菜单项照常可用
 */
export type MenuKeyRouting = 'menu' | 'both' | 'page';

/**
 * 现在按哪种结论处理：'page'。实验 ⑥（所有者 2026-12-16 在 Mac 上试）：同一下 ⌘J，网页的 keydown 先到、菜单晚几毫秒到几十毫秒；
 * keydown 里不 preventDefault 时两边都收到，preventDefault 了菜单就收不到。所以网页处理了的快捷键一定要 preventDefault，
 * 不然菜单会再做一次；网页不处理的键（比如没有标签时的 ⌘W、⌘Q）照常由菜单做
 */
export const MENU_KEY_ROUTING: MenuKeyRouting = 'page';

type KeyLike = Pick<KeyboardEvent, 'key' | 'code' | 'metaKey' | 'ctrlKey' | 'altKey' | 'shiftKey'>;

/**
 * 这一下按键是菜单栏上哪一项的快捷键；不是为 null。按键用 core/platform.ts 的定义，和 menu.rs 给各项配的快捷键一一对应
 * （menu.rs 的测试 shortcuts_follow_platform_ts 列着同一张表）。mac 参数给测试用
 */
export function menuKeyId(e: KeyLike, mac: boolean = isMac): MenuId | null {
  if (isFullscreenKey(e, mac)) return 'fullscreen';
  if (isClearTerminalKey(e, mac)) return 'clear';
  const tab = tabKeyAction(e, mac);
  if (tab?.kind === 'duplicate') return 'duplicate';
  // ⌘1～⌘9 不在菜单里；其他系统的 Ctrl+Tab 也不在
  if (tab?.kind === 'prev') return mac ? 'prev-tab' : null;
  if (tab?.kind === 'next') return mac ? 'next-tab' : null;
  if (isAppShortcut(e, 't', mac)) return 'new-tab';
  if (isAppShortcut(e, 'o', mac)) return 'manager';
  if (isAppShortcut(e, 'w', mac)) return 'close';
  if (isAppShortcut(e, 'f', mac)) return 'find';
  if (isAppShortcut(e, 'q', mac)) return 'quit';
  return null;
}

/**
 * 这一下按键归菜单栏管、网页的 keydown 不处理（直接放过，不 preventDefault，按键照常交给终端或远程桌面）。
 * 只在平台有系统菜单栏（SshBackend.menu）、且结论是 'both' 时为 true；'menu'、'page' 两种情况网页照旧处理。
 * routing、mac 参数给测试用
 */
export function menuOwnsKey(e: KeyLike, hasMenu: boolean, routing: MenuKeyRouting = MENU_KEY_ROUTING, mac: boolean = isMac): boolean {
  return hasMenu && routing === 'both' && menuKeyId(e, mac) !== null;
}
