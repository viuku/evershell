import { Fragment, useLayoutEffect, useMemo, useRef, useState, type CSSProperties, type RefObject } from 'react';
import { dragRegion, duplicateSessionLabel, shortcutLabel } from '../core/platform';
import type { InfoKind, TabGroup, TabInfo } from '../core/session-manager';
import { tabsToClose, type CloseScope } from '../core/tab-list';
import { AiBadge } from './ai/AiBadge';
import { CloseIcon, FolderOutlineIcon, MenuIcon, PlusIcon } from './common/Icons';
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
  /** 点组的名字块：收起 / 展开 */
  onToggleGroup(sessionId: string): void;
  onNewTab(): void;
  onOpenManager(): void;
  /** 状态栏收起时传入：最前面放状态栏开关（展开时开关在状态栏顶部） */
  onShowSidebar?: () => void;
  menuItems: MenuItem[];
  /** 左边让出的宽度，给叠在窗口左上角的系统按钮 */
  leadingInset?: number;
}

/** 换行后的排布：哪些标签是每行的第一个（不画左边的分隔线），选中的标签是否不在最后一行 */
interface Rows {
  rowStarts: ReadonlySet<string>;
  activeUpper: boolean;
}

const NO_ROWS: Rows = { rowStarts: new Set(), activeUpper: false };

/** 组里的标签不再写服务器名（名字块上有），只写是哪一页 */
const INFO_LABEL: Record<InfoKind, string> = { sysinfo: '系统信息', procs: '进程', net: '网络' };

/**
 * 顶部标签栏：状态栏开关（收起时）、连接管理器按钮、标签、「+」、≡ 菜单。
 * 标签多了像 FinalShell 一样换行，「+」始终跟在最后一个标签后面。空白处可拖动窗口。
 * 会话开着信息页时，会话标签和信息页组成 Chrome 式标签组：前面一个带颜色的名字块，下面一条同色的线，
 * 选中的标签描一圈同色的边；点名字块收起整组。
 * 标签上单击右键：会话标签有「复制会话」「重新连接」（AI 标签页再加「停止 AI 使用」）和关闭的三项，信息页和新标签页只有关闭的三项
 */
export function TabBar(props: Props) {
  const { tabs, activeId, groups, onSelect, onClose, onToggleGroup, onNewTab, onOpenManager, onShowSidebar, menuItems, leadingInset } = props;
  const { onCloseTabs, onDuplicate, onReconnect, onStopAi } = props;
  const navRef = useRef<HTMLElement>(null);
  const rows = useRows(navRef, tabs, activeId, groups);
  /** 右键菜单开在哪个标签上 */
  const [menu, setMenu] = useState<{ id: string; x: number; y: number } | null>(null);
  // 菜单开着时会话可能连上、断开，或者标签被别处关掉：跟着标签现在的样子重算
  const menuState = useMemo(() => {
    const t = menu && tabs.find((x) => x.id === menu.id);
    if (!menu || !t) return null;
    const items: MenuItem[] = [
      { label: '关闭标签', hint: shortcutLabel('w'), onSelect: () => onClose(t.id) },
      { label: '关闭其他标签', disabled: tabsToClose(tabs, t.id, 'others').length === 0, onSelect: () => onCloseTabs(t.id, 'others') },
      { label: '关闭右侧标签', disabled: tabsToClose(tabs, t.id, 'right').length === 0, onSelect: () => onCloseTabs(t.id, 'right') },
    ];
    const s = t.session;
    if (s && !t.info) {
      items.unshift(
        { label: '复制会话', hint: duplicateSessionLabel(), onSelect: () => onDuplicate(s.id) },
        { label: '重新连接', disabled: s.status === 'connecting', onSelect: () => onReconnect(s.id) },
        { type: 'separator' },
        ...(s.ai && onStopAi ? ([{ label: '停止 AI 使用', onSelect: () => onStopAi(s.id) }, { type: 'separator' }] as MenuItem[]) : []),
      );
    }
    return { x: menu.x, y: menu.y, items };
  }, [menu, tabs, onClose, onCloseTabs, onDuplicate, onReconnect, onStopAi]);

  return (
    <div className="tabbar" style={leadingInset ? { paddingLeft: leadingInset } : undefined} {...dragRegion}>
      {onShowSidebar && <SidebarToggle onToggle={onShowSidebar} />}
      <button type="button" className="tb tabbar__manager" aria-label="连接管理器" title={`连接管理器（${shortcutLabel('o')}）`} onClick={onOpenManager}>
        <FolderOutlineIcon size={18} />
      </button>
      <nav ref={navRef} aria-label="会话" className="tabbar__tabs" {...dragRegion}>
        {tabs.map((t) => {
          const on = t.id === activeId;
          const s = t.session;
          const group = s ? groups[s.id] : undefined;
          // 组的名字块放在会话标签前面；会话标签总是组里的第一个
          const chip = group && s && !t.info && (
            <GroupChip key={`g-${s.id}`} name={s.name} group={group} ai={!!s.ai} onToggle={() => onToggleGroup(s.id)} />
          );
          if (group?.collapsed) return chip || null;
          const name = t.info ? INFO_LABEL[t.info] : group ? '终端' : s ? s.name : '新标签页';
          const cls = [
            'tab',
            on && 'tab--on',
            on && rows.activeUpper && 'tab--upper',
            !s && 'tab--newtab',
            t.info && 'tab--info',
            group && 'tab--grouped',
            rows.rowStarts.has(t.id) && 'tab--row-start',
            menuState && menu?.id === t.id && 'tab--menu',
          ];
          const where = s ? `${s.user}@${s.host}:${s.port}` : undefined;
          return (
            <Fragment key={t.id}>
              {chip}
              <div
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
                  {s && !t.info && <span className={`tab__dot tab__dot--${s.status}`} />}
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
      for (const el of els) {
        if (el.offsetTop !== top) rowStarts.add(el.dataset.tab!);
        top = el.offsetTop;
        if (el.dataset.tab === activeId) active = el;
      }
      const activeUpper = !!active && active.offsetTop < top;
      setRows((prev) =>
        prev.activeUpper === activeUpper && sameSet(prev.rowStarts, rowStarts) ? prev : { rowStarts, activeUpper },
      );
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(nav);
    return () => observer.disconnect();
  }, [navRef, tabs, activeId, groups]);

  return rows;
}

function sameSet(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  if (a.size !== b.size) return false;
  for (const v of a) if (!b.has(v)) return false;
  return true;
}
