import { Fragment, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { dragRegion, shortcutLabel } from '../core/platform';
import { pairableTab, type InfoKind, type SessionInfo, type TabGroup, type TabInfo, type TabPair } from '../core/session-manager';
import type { CloseScope } from '../core/tab-list';
import { tabMenu, type TabMenuAction } from '../core/tab-menu';
import { AiBadge } from './ai/AiBadge';
import { CloseIcon, FolderOutlineIcon, MenuIcon, MonitorIcon, PlusIcon } from './common/Icons';
import { ContextMenu, Dropdown, type MenuItem } from './common/Menu';
import { SidebarToggle } from './sidebar/SidebarToggle';

interface Props {
  tabs: TabInfo[];
  activeId: string | null;
  /** 键是会话 id，见 core/session-manager.ts 的 WorkspaceSnapshot */
  groups: Readonly<Record<string, TabGroup>>;
  onSelect(id: string): void;
  onClose(id: string): void;
  /** 右键菜单的「关闭其他标签」「关闭右侧标签」，id 是右键单击的那个标签 */
  onCloseTabs(id: string, scope: CloseScope): void;
  /** 右键菜单的「复制会话」「重新连接」，只有会话标签有 */
  onDuplicate(sessionId: string): void;
  onReconnect(sessionId: string): void;
  /** 右键菜单的「停止 AI 使用」，只有 AI 标签页有；不传（平台不支持 AI 接入）时不显示 */
  onStopAi?: (sessionId: string) => void;
  /** 远程桌面标签右键菜单的「发送 Ctrl+Alt+Del」「以键盘方式输入剪贴板文字」「编辑连接…」 */
  onSendCtrlAltDel(sessionId: string): void;
  onTypeClipboard(sessionId: string): void;
  onEditConnection(sessionId: string): void;
  /** 该远程桌面连接还在连接管理器里，「编辑连接…」可用 */
  canEditConnection(session: SessionInfo): boolean;
  /** 右键菜单的「移到新窗口」（终端和远程桌面标签）；不传（平台没有独立窗口，如网页端）时不显示 */
  onMoveOut?: (sessionId: string) => void;
  /** 远程桌面标签右键菜单的「全屏」「退出全屏」；平台不支持全屏时为 null，不显示这一项 */
  onToggleFullscreen: ((sessionId: string) => void) | null;
  /** 窗口现在是否全屏 */
  fullscreen: boolean;
  /** 点组的名字块：收起 / 展开 */
  onToggleGroup(sessionId: string): void;
  onNewTab(): void;
  onOpenManager(): void;
  /** 状态栏收起时传入：最前面放状态栏开关（展开时开关在状态栏顶部） */
  onShowSidebar?: () => void;
  menuItems: MenuItem[];
  /** 左边让出的宽度，给叠在窗口左上角的系统按钮 */
  leadingInset?: number;
  /** 并排的标签（docs/specs/split-view.md）：每一对画成连在一起的一块 */
  pairs?: readonly TabPair[];
  /** 右键菜单的并排一组；onSplitPick 在 (x, y) 打开这个标签的并排列表。不传 onSplitPick 时没有这一组 */
  onSplitPick?: (tabId: string, x: number, y: number) => void;
  onSplitWith?: (left: string, right: string) => void;
  onSplitSwap?: (tabId: string) => void;
  onSplitOff?: (tabId: string) => void;
}

/** 换行后的排布：哪些标签是每行的第一个（不画左边的分隔线），选中的标签是否不在最后一行 */
interface Rows {
  rowStarts: ReadonlySet<string>;
  activeUpper: boolean;
}

const NO_ROWS: Rows = { rowStarts: new Set(), activeUpper: false };
const NO_PAIRS: readonly TabPair[] = [];

/** 组里的标签不再写服务器名（名字块上有），只写是哪一页 */
const INFO_LABEL: Record<InfoKind, string> = { sysinfo: '系统信息', procs: '进程', net: '网络' };

/**
 * 顶部标签栏：状态栏开关（收起时）、连接管理器按钮、标签、「+」、≡ 菜单。
 * 标签多了像 FinalShell 一样换行，「+」始终跟在最后一个标签后面。空白处可拖动窗口。
 * 会话开着信息页时，会话标签和信息页组成 Chrome 式标签组：前面一个带颜色的名字块，下面一条同色的线，
 * 选中的标签描一圈同色的边；点名字块收起整组。
 * 远程桌面标签前面是显示器图标（颜色同终端标签的圆点），没有标签组。
 * 标签上单击右键的菜单见 core/tab-menu.ts
 */
export function TabBar(props: Props) {
  const { tabs, activeId, groups, onSelect, onClose, onToggleGroup, onNewTab, onOpenManager, onShowSidebar, menuItems, leadingInset } = props;
  const { onCloseTabs, onDuplicate, onReconnect, onStopAi, onSendCtrlAltDel, onTypeClipboard, onEditConnection, canEditConnection } = props;
  const { onToggleFullscreen, fullscreen, onMoveOut, onSplitPick, onSplitWith, onSplitSwap, onSplitOff } = props;
  const pairOf = (id: string | null) => (id ? pairs.find((p) => p.left === id || p.right === id) : undefined);
  const navRef = useRef<HTMLElement>(null);
  const pairs = props.pairs ?? NO_PAIRS;
  const rows = useRows(navRef, tabs, activeId, groups, pairs);
  /** 右键菜单开在哪个标签上 */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // 菜单开着时会话可能连上、断开，或者标签被别处关掉：跟着标签现在的样子重算
  const menuState = useMemo(() => {
    const t = menu && tabs.find((x) => x.id === menu.id);
    if (!menu || !t) return null;
    const s = t.session;
    const sid = s?.id;
    const run: Record<TabMenuAction, () => void> = {
      close: () => onClose(t.id),
      closeOthers: () => onCloseTabs(t.id, 'others'),
      closeRight: () => onCloseTabs(t.id, 'right'),
      duplicate: () => sid && onDuplicate(sid),
      reconnect: () => sid && onReconnect(sid),
      stopAi: () => sid && onStopAi?.(sid),
      ctrlAltDel: () => sid && onSendCtrlAltDel(sid),
      typeClipboard: () => sid && onTypeClipboard(sid),
      fullscreen: () => sid && onToggleFullscreen?.(sid),
      editConnection: () => sid && onEditConnection(sid),
      moveOut: () => sid && onMoveOut?.(sid),
      split: () => onSplitPick?.(t.id, menu.x, menu.y),
      splitWith: () => activeId && onSplitWith?.(activeId, t.id),
      splitSwap: () => onSplitSwap?.(t.id),
      splitOff: () => onSplitOff?.(t.id),
    };
    // 右键的不是选中的标签、两个都能并排且都没在并排里：第一项直接「与「选中的」并排显示」
    const current = tabs.find((x) => x.id === activeId);
    const inPair = (id: string | null) => !!id && pairs.some((p) => p.left === id || p.right === id);
    const withName =
      t.id !== activeId && pairableTab(current) && pairableTab(t) && !inPair(activeId) && !inPair(t.id) ? current.session.name : null;
    const entries = tabMenu(t, tabs, {
      stopAi: !!onStopAi,
      fullscreen: onToggleFullscreen ? fullscreen : null,
      editable: !!s && canEditConnection(s),
      moveOut: !!onMoveOut,
      split: onSplitPick ? { paired: inPair(t.id), withName } : undefined,
    });
    const items = entries.map((e): MenuItem =>
      e.type === 'separator' ? e : { label: e.label, hint: e.hint, disabled: e.disabled, onSelect: run[e.action] },
    );
    return { x: menu.x, y: menu.y, items };
  }, [
    menu,
    tabs,
    onClose,
    onCloseTabs,
    onDuplicate,
    onReconnect,
    onStopAi,
    onSendCtrlAltDel,
    onTypeClipboard,
    onEditConnection,
    canEditConnection,
    onToggleFullscreen,
    fullscreen,
    onMoveOut,
    activeId,
    pairs,
    onSplitPick,
    onSplitWith,
    onSplitSwap,
    onSplitOff,
  ]);

  /** 组的名字块放在会话标签前面；会话标签总是组里的第一个 */
  const chipOf = (t: TabInfo) => {
    const s = t.session;
    const group = s ? groups[s.id] : undefined;
    return group && s && !t.info ? <GroupChip key={`g-${s.id}`} name={s.name} group={group} ai={!!s.ai} onToggle={() => onToggleGroup(s.id)} /> : null;
  };

  /** 一个标签。inPair：在并排的一块里，选中的样子由外面那一块画，这里只标出是哪一半（tab--focus） */
  const tabEl = (t: TabInfo, inPair = false) => {
    const on = t.id === activeId;
    const s = t.session;
    const group = s ? groups[s.id] : undefined;
    const name = t.info ? INFO_LABEL[t.info] : group ? '终端' : s ? s.name : '新标签页';
    const cls = [
      'tab',
      on && !inPair && 'tab--on',
      on && !inPair && rows.activeUpper && 'tab--upper',
      inPair && 'tab--paired',
      inPair && on && 'tab--focus',
      !s && 'tab--newtab',
      t.info && 'tab--info',
      group && 'tab--grouped',
      rows.rowStarts.has(t.id) && 'tab--row-start',
      menuState && menu?.id === t.id && 'tab--menu',
    ];
    const where = s ? `${s.user}@${s.host}:${s.port}` : undefined;
    return (
      <div
        key={t.id}
        data-tab={t.id}
        className={cls.filter(Boolean).join(' ')}
        style={group ? ({ '--group': `var(--group-${group.color})` } as CSSProperties) : undefined}
        title={t.info && s ? `${INFO_LABEL[t.info]} · ${s.name}` : where}
        onContextMenu={(e) => {
          e.preventDefault();
          // 用键盘打开（Shift+F10、菜单键）时没有鼠标位置，贴在标签下面
          const r = e.currentTarget.getBoundingClientRect();
          const byKey = e.clientX === 0 && e.clientY === 0;
          setMenu({ id: t.id, x: byKey ? r.left : e.clientX, y: byKey ? r.bottom : e.clientY });
        }}
      >
        <button
          type="button"
          className="tab__pick"
          aria-current={on ? 'page' : undefined}
          onClick={() => onSelect(t.id)}
          onAuxClick={(e) => {
            if (e.button === 1) onClose(t.id);
          }}
        >
          {s && !t.info && s.kind === 'rdp' && <MonitorIcon size={13} className={`tab__rdp tab__rdp--${s.status}`} />}
          {s && !t.info && s.kind !== 'rdp' && <span className={`tab__dot tab__dot--${s.status}`} />}
          {s?.ai && !t.info && <AiBadge />}
          <span className="tab__name">{name}</span>
        </button>
        <button
          type="button"
          className="tb tab__close"
          aria-label={t.info ? `关闭${name}` : s ? `关闭会话 ${s.name}` : '关闭标签页'}
          onClick={() => onClose(t.id)}
        >
          <CloseIcon size={9} />
        </button>
      </div>
    );
  };

  return (
    <div className="tabbar" style={leadingInset ? { paddingLeft: leadingInset } : undefined} {...dragRegion}>
      {onShowSidebar && <SidebarToggle onToggle={onShowSidebar} />}
      <button type="button" className="tb tabbar__manager" aria-label="连接管理器" title={`连接管理器（${shortcutLabel('o')}）`} onClick={onOpenManager}>
        <FolderOutlineIcon size={18} />
      </button>
      <nav ref={navRef} aria-label="会话" className="tabbar__tabs" {...dragRegion}>
        {tabs.map((t) => {
          const p = pairOf(t.id);
          const r = p ? tabs.find((x) => x.id === p.right) : undefined;
          // 并排的一对：右边那个和左边画在一起（SessionManager 保证它紧跟着左边）
          if (p && p.right === t.id) return null;
          if (p && r) {
            const on = activeId === p.left || activeId === p.right;
            const cls = ['tab-pair', on && 'tab-pair--on', on && rows.activeUpper && 'tab-pair--upper'];
            return (
              <Fragment key={`p-${t.id}`}>
                {chipOf(t)}
                {chipOf(r)}
                <div role="group" aria-label={`并排显示：${t.session?.name ?? ''}、${r.session?.name ?? ''}`} className={cls.filter(Boolean).join(' ')}>
                  {tabEl(t, true)}
                  {tabEl(r, true)}
                </div>
              </Fragment>
            );
          }
          const s = t.session;
          const group = s ? groups[s.id] : undefined;
          if (group?.collapsed) return chipOf(t);
          return (
            <Fragment key={t.id}>
              {chipOf(t)}
              {tabEl(t)}
            </Fragment>
          );
        })}
        <button type="button" className="tb tabbar__new" aria-label="新标签页" title={`新标签页（${shortcutLabel('t')}）`} onClick={onNewTab}>
          <PlusIcon size={14} />
        </button>
      </nav>
      <Dropdown
        align="right"
        ariaLabel="菜单"
        items={menuItems}
        trigger={(p) => (
          <button type="button" className="tb tabbar__tool" aria-label="菜单" {...p}>
            <MenuIcon size={16} />
          </button>
        )}
      />
      {menuState && <ContextMenu state={menuState} onClose={() => setMenu(null)} />}
    </div>
  );
}

/** 标签组的名字块：组的颜色、服务器名，点了收起 / 展开整组。收起时看不见会话标签，是 AI 标签页的话名字前面带「AI」徽标 */
function GroupChip({ name, group, ai, onToggle }: { name: string; group: TabGroup; ai: boolean; onToggle(): void }) {
  return (
    <div
      className={`tab-chip${group.collapsed ? ' tab-chip--collapsed' : ''}`}
      style={{ '--group': `var(--group-${group.color})`, '--group-fg': `var(--group-${group.color}-fg)` } as CSSProperties}
    >
      <button
        type="button"
        className="tab-chip__btn"
        aria-expanded={!group.collapsed}
        title={group.collapsed ? `展开标签组「${name}」` : `收起标签组「${name}」`}
        onClick={onToggle}
      >
        {ai && group.collapsed && <AiBadge />}
        <span className="tab-chip__name">{name}</span>
      </button>
    </div>
  );
}

/** 量出标签换行后的排布。只影响分隔线和选中标签的画法，不改变尺寸，所以不会来回触发 */
function useRows(
  navRef: RefObject<HTMLElement | null>,
  tabs: TabInfo[],
  activeId: string | null,
  groups: Readonly<Record<string, TabGroup>>,
  pairs: readonly TabPair[],
): Rows {
  const [rows, setRows] = useState<Rows>(NO_ROWS);

  useLayoutEffect(() => {
    const nav = navRef.current;
    if (!nav) return;
    const measure = () => {
      const els = Array.from(nav.querySelectorAll<HTMLElement>('[data-tab]'));
      const rowStarts = new Set<string>();
      let top = Number.NaN;
      let active: HTMLElement | null = null;
      // 用屏幕坐标量：并排那一块里的标签，offsetTop 是相对那一块的
      const topOf = (el: HTMLElement) => Math.round(el.getBoundingClientRect().top);
      for (const el of els) {
        if (topOf(el) !== top) rowStarts.add(el.dataset.tab!);
        top = topOf(el);
        if (el.dataset.tab === activeId) active = el;
      }
      const activeUpper = !!active && topOf(active) < top;
      setRows((prev) =>
        prev.activeUpper === activeUpper && sameSet(prev.rowStarts, rowStarts) ? prev : { rowStarts, activeUpper },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    return () => observer.disconnect();
    // 并排、取消并排时标签的外框变了，换行位置可能跟着变
  }, [navRef, tabs, activeId, groups, pairs]);

  return rows;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}
