import {
  Fragment,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';
import { dragRegion, isMac, shortcutLabel } from '../core/platform';
import { pairableTab, type InfoKind, type SessionInfo, type TabGroup, type TabInfo, type TabPair } from '../core/session-manager';
import { sameDropLayout, TabTear, tabDropLayout, type Box, type TabDropLayout, type TabTearHost } from '../core/tab-drag';
import { dropTargets, type CloseScope } from '../core/tab-list';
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
  /**
   * 把会话标签拖出标签栏变成小窗（docs/specs/tab-windows.md「拖动」）。不传（平台没有独立窗口，如网页端）时标签不响应拖动
   */
  tearOff?: TabTearHost;
  /** 小窗拖回标签栏时指着的插入位置（onDropZone 报的 befores 的下标），在那里画一条蓝线；没有为 null */
  dropSlot?: number | null;
  /** 标签栏能插入的位置变了（小窗拖回用），卸载时报 null。不传不量 */
  onDropZone?: (layout: TabDropLayout | null) => void;
}

/** 换行后的排布：哪些标签是每行的第一个（不画左边的分隔线），选中的标签是否不在最后一行 */
interface Rows {
  rowStarts: ReadonlySet<string>;
  activeUpper: boolean;
}

const NO_ROWS: Rows = { rowStarts: new Set(), activeUpper: false };
const NO_TORN: ReadonlySet<string> = new Set();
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
  const { tearOff, dropSlot = null, onDropZone } = props;
  const pairOf = (id: string | null) => (id ? pairs.find((p) => p.left === id || p.right === id) : undefined);
  const barRef = useRef<HTMLDivElement>(null);
  const navRef = useRef<HTMLElement>(null);
  const pairs = props.pairs ?? NO_PAIRS;
  const rows = useRows(navRef, tabs, activeId, groups, pairs);
  const dropLayout = useDropLayout(barRef, navRef, tabs, activeId, groups, pairs, onDropZone);
  const { torn, suppressClick, startTear } = useTearOff(barRef, tearOff);
  const dropMark = dropSlot === null ? undefined : dropLayout?.marks[dropSlot];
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

  /**
   * 组的名字块放在会话标签前面；会话标签总是组里的第一个。unit：它属于标签栏上哪个单位
   * （单位打头的标签编号，量插入位置用，见 useDropLayout）
   */
  const chipOf = (t: TabInfo, unit?: string) => {
    const s = t.session;
    const group = s ? groups[s.id] : undefined;
    return group && s && !t.info ? (
      <GroupChip key={`g-${s.id}`} name={s.name} group={group} ai={!!s.ai} unit={unit} onToggle={() => onToggleGroup(s.id)} />
    ) : null;
  };

  /** 一个标签。inPair：在并排的一块里，选中的样子由外面那一块画，这里只标出是哪一半（tab--focus） */
  const tabEl = (t: TabInfo, inPair = false, unit?: string) => {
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
      s && !t.info && s.kind === 'rdp' && 'tab--rdp',
      group && 'tab--grouped',
      rows.rowStarts.has(t.id) && 'tab--row-start',
      menuState && menu?.id === t.id && 'tab--menu',
      // 拖出成小窗途中、松手后会话还没搬完：原位留一个虚线的空位
      torn.has(t.id) && 'tab--torn',
    ];
    const where = s ? `${s.user}@${s.host}:${s.port}` : undefined;
    return (
      <div
        key={t.id}
        data-tab={t.id}
        data-unit={unit}
        className={cls.filter(Boolean).join(' ')}
        style={group ? ({ '--group': `var(--group-${group.color})` } as CSSProperties) : undefined}
        title={t.info && s ? `${INFO_LABEL[t.info]} · ${s.name}` : where}
        onPointerDown={(e) => startTear(e, t)}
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
          onClick={() => {
            // 拖过了（拖出成小窗、或在标签栏里拖了拖）：松手后的这一下单击不算选中
            if (!suppressClick.current) onSelect(t.id);
          }}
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
    <div ref={barRef} className="tabbar" style={leadingInset ? { paddingLeft: leadingInset } : undefined} {...dragRegion}>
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
            // 整对是一个单位：小窗拖回时不插进两个中间
            return (
              <Fragment key={`p-${t.id}`}>
                {chipOf(t, t.id)}
                {chipOf(r, t.id)}
                <div
                  role="group"
                  data-unit={t.id}
                  aria-label={`并排显示：${t.session?.name ?? ''}、${r.session?.name ?? ''}`}
                  className={cls.filter(Boolean).join(' ')}
                >
                  {tabEl(t, true)}
                  {tabEl(r, true)}
                </div>
              </Fragment>
            );
          }
          const s = t.session;
          const group = s ? groups[s.id] : undefined;
          if (group?.collapsed) return chipOf(t, t.id);
          return (
            <Fragment key={t.id}>
              {chipOf(t, t.id)}
              {tabEl(t, false, t.id)}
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
      {/* 小窗拖回时的插入位置（远程桌面设计稿第 5 块 ③）：2 像素的蓝线，和标签文字同一条中线 */}
      {dropMark && <div className="tabbar__drop" style={{ left: dropMark.x, top: dropMark.top + 3 }} aria-hidden="true" />}
    </div>
  );
}

/** 标签组的名字块：组的颜色、服务器名，点了收起 / 展开整组。收起时看不见会话标签，是 AI 标签页的话名字前面带「AI」徽标 */
function GroupChip({ name, group, ai, unit, onToggle }: { name: string; group: TabGroup; ai: boolean; unit?: string; onToggle(): void }) {
  return (
    <div
      data-unit={unit}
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

const boxOf = (el: Element): Box => {
  const r = el.getBoundingClientRect();
  return { left: r.left, top: r.top, right: r.right, bottom: r.bottom };
};

/**
 * 量标签栏能插入的位置（小窗拖回用，core/tab-drag.ts 的 tabDropLayout）：每个单位（标签、组的名字块加标签、并排的一对）
 * 的元素标着 data-unit。布局变了（标签增减、换行、窗口大小、状态栏开关）才重新报。不传 onDropZone 时不量
 */
function useDropLayout(
  barRef: RefObject<HTMLElement | null>,
  navRef: RefObject<HTMLElement | null>,
  tabs: TabInfo[],
  activeId: string | null,
  groups: Readonly<Record<string, TabGroup>>,
  pairs: readonly TabPair[],
  onDropZone: ((layout: TabDropLayout | null) => void) | undefined,
): TabDropLayout | null {
  const [layout, setLayout] = useState<TabDropLayout | null>(null);
  const report = useRef(onDropZone);
  report.current = onDropZone;
  const last = useRef<TabDropLayout | null>(null);
  const enabled = !!onDropZone;

  useLayoutEffect(() => {
    const bar = barRef.current;
    const nav = navRef.current;
    if (!enabled || !bar || !nav) return;
    const measure = () => {
      const units = Array.from(nav.querySelectorAll<HTMLElement>('[data-unit]')).map((el) => ({ id: el.dataset.unit!, ...boxOf(el) }));
      const next = tabDropLayout(boxOf(bar), units, dropTargets(tabs, groups, pairs));
      if (sameDropLayout(last.current, next)) return;
      last.current = next;
      setLayout(next);
      report.current?.(next);
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    observer.observe(nav);
    window.addEventListener('resize', measure);
    return () => {
      observer.disconnect();
      window.removeEventListener('resize', measure);
    };
  }, [enabled, barRef, navRef, tabs, activeId, groups, pairs]);

  // 标签栏收起（全屏的远程桌面）或卸载：不再接受拖回
  useEffect(() => {
    if (!enabled) return;
    return () => {
      last.current = null;
      report.current?.(null);
    };
  }, [enabled]);

  return enabled ? layout : null;
}

/**
 * 标签上按下到松手（core/tab-drag.ts 的 TabTear）：拖离标签栏上下超过 20 像素就让平台亮出小窗跟着指针走，
 * 标签原位留空位（torn）；松手在标签栏外走「移到新窗口」，空位留到移出结束；回到标签栏或按 Esc 等于没拖。
 * 移动不到 5 像素仍是单击；拖过以后松手的那一下单击不算（suppressClick）。只有会话标签（终端、远程桌面）能拖
 */
function useTearOff(barRef: RefObject<HTMLElement | null>, host: TabTearHost | undefined) {
  /** 画空位的标签：拖出中的那个，加上松了手、还在搬的（上一个还没搬完时又拖了一个，两个都留空位） */
  const [torn, setTorn] = useState<ReadonlySet<string>>(NO_TORN);
  const suppressClick = useRef(false);
  /** 正在进行的那一次：结束它（拆掉监听，拖出中的收起小窗） */
  const current = useRef<(() => void) | null>(null);
  useEffect(() => () => current.current?.(), []);

  const startTear = (e: ReactPointerEvent<HTMLElement>, t: TabInfo) => {
    const s = t.session;
    if (!host || !s || t.info || e.button !== 0) return;
    // Mac 上 Ctrl+单击是右键；关闭按钮照常单击
    if ((isMac && e.ctrlKey) || (e.target as HTMLElement).closest('.tab__close')) return;
    current.current?.();
    const el = e.currentTarget;
    const pointerId = e.pointerId;
    const bar = () => (barRef.current ? boxOf(barRef.current) : { left: 0, top: 0, right: 0, bottom: 0 });
    const tear = new TabTear(s.id, { x: e.clientX, y: e.clientY }, host, (phase) => {
      if (phase === 'dragging') {
        suppressClick.current = true;
        // 指针出了窗口也照样收到移动和松手（同拖动实验 ②）
        try {
          el.setPointerCapture(pointerId);
        } catch {
          // 指针已经松开
        }
      }
      const hole = phase === 'torn' || phase === 'handing';
      setTorn((prev) => {
        if (prev.has(t.id) === hole) return prev;
        const next = new Set(prev);
        if (hole) next.add(t.id);
        else next.delete(t.id);
        return next;
      });
    });
    const end = () => {
      window.removeEventListener('pointermove', onMove, true);
      window.removeEventListener('pointerup', onUp, true);
      window.removeEventListener('pointercancel', onCancel, true);
      window.removeEventListener('keydown', onKey, true);
      window.removeEventListener('blur', onBlur);
      if (current.current === abort) current.current = null;
      // 松手后的单击紧接着就到，过了这一轮恢复
      setTimeout(() => {
        suppressClick.current = false;
      }, 0);
    };
    const abort = () => {
      tear.escape();
      end();
    };
    const onUp = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      end();
      tear.up({ x: ev.clientX, y: ev.clientY }, bar());
    };
    const onMove = (ev: PointerEvent) => {
      if (ev.pointerId !== pointerId) return;
      // 松手没收到（按键已经放开）：当作在这里松手
      if ((ev.buttons & 1) === 0) return onUp(ev);
      tear.move({ x: ev.clientX, y: ev.clientY }, bar());
    };
    const onCancel = (ev: PointerEvent) => {
      if (ev.pointerId === pointerId) abort();
    };
    // 拖出中的 Esc 归拖动：小窗收起，不再交给终端（菜单快捷键的结论：网页处理了的键要 preventDefault）
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key !== 'Escape' || !tear.escape()) return;
      ev.preventDefault();
      ev.stopPropagation();
      end();
    };
    // 窗口失去焦点（切到别的应用）就不拖了；拖出中不算（小窗由平台跟着指针走，松手时照常收到）
    const onBlur = () => {
      if (tear.phase !== 'torn') abort();
    };
    current.current = abort;
    window.addEventListener('pointermove', onMove, true);
    window.addEventListener('pointerup', onUp, true);
    window.addEventListener('pointercancel', onCancel, true);
    window.addEventListener('keydown', onKey, true);
    window.addEventListener('blur', onBlur);
  };

  return { torn, suppressClick, startTear };
}
