import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { isImeKey } from '../../core/platform';
import { CheckIcon, ChevronRightIcon } from './Icons';

export type MenuItem =
  | { type: 'separator' }
  | { type: 'label'; label: string }
  /** 二级菜单：鼠标移上去、单击或按 → 打开 */
  | { type: 'submenu'; label: string; items: MenuItem[]; disabled?: boolean }
  | {
      type?: 'item';
      label: string;
      onSelect(): void;
      /** 单选项：显示勾 */
      checked?: boolean;
      disabled?: boolean;
      danger?: boolean;
      hint?: string;
      /** 文字放不下被省略时，将指针悬停在该项上显示的全文；不给就显示 label */
      tip?: string;
      /** 将指针悬停在该项上时总是显示的说明（不管文字有没有省略），如「粘贴」的「从 web-01 复制」 */
      note?: string;
      /** 文字的样式，如字体下拉里每个字体名用它自己的字体显示 */
      labelStyle?: React.CSSProperties;
    };

/** 悬停提示最多显示这么多字，几千字的命令也不会铺满屏幕 */
const TIP_MAX = 500;

/** 菜单项的文字（.menu__text）被省略了才给悬停提示，没省略的不出提示 */
export function markTruncated(button: HTMLElement | null, full: string): void {
  const text = button?.querySelector<HTMLElement>('.menu__text');
  if (!button || !text) return;
  if (text.scrollWidth > text.clientWidth) button.dataset.tip = full.length > TIP_MAX ? `${full.slice(0, TIP_MAX)}…` : full;
  else delete button.dataset.tip;
}

interface ListProps {
  items: MenuItem[];
  onClose(): void;
  ariaLabel?: string;
  /** 打开时把焦点放到第一项。鼠标移上去打开的二级菜单不抢焦点 */
  autoFocus?: boolean;
  /** 二级菜单里按 ← 或 Esc：收起它，焦点回到上一级 */
  onBack?(): void;
}

/** 菜单项列表，Dropdown、ContextMenu 和二级菜单共用 */
function MenuList({ items, onClose, ariaLabel, autoFocus = true, onBack }: ListProps) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  const rootRef = useRef<HTMLDivElement>(null);
  /** 打开着的二级菜单是第几项，keyboard：是按键打开的（焦点要进去） */
  const [sub, setSub] = useState<{ index: number; keyboard: boolean } | null>(null);
  /**
   * 菜单比窗口可用空间高（styles/app.css 的 .menu 有最大高度）时才能滚动。
   * 不一直开着滚动：开了以后伸到菜单外面的二级菜单会被裁掉
   */
  const [scroll, setScroll] = useState(false);

  const enabled = () => refs.current.filter((b): b is HTMLButtonElement => !!b && !b.disabled);

  useEffect(() => {
    // 不滚动外面的区域：第一项本来就在菜单顶上看得见，滚了反而会让放在滚动区域里的下拉被收起
    if (autoFocus) enabled()[0]?.focus({ preventScroll: true });
  }, [autoFocus]);

  useLayoutEffect(() => {
    items.forEach((item, i) => {
      if ((item.type === undefined || item.type === 'item') && item.note) {
        const el = refs.current[i];
        if (el) el.dataset.tip = item.note;
      } else if (item.type === undefined || item.type === 'item') markTruncated(refs.current[i] ?? null, item.tip ?? item.label);
      else if (item.type === 'submenu') markTruncated(refs.current[i] ?? null, item.label);
    });
    // 二级菜单开着时不量：它伸到菜单外面，也会算进超出的高度
    const el = rootRef.current;
    if (el && sub === null) {
      const over = el.scrollHeight > el.clientHeight;
      if (over !== scroll) setScroll(over);
    }
  });

  const move = (dir: 1 | -1) => {
    const nodes = enabled();
    const i = nodes.indexOf(document.activeElement as HTMLButtonElement);
    const next = nodes[(i + dir + nodes.length) % nodes.length];
    next?.focus();
  };

  return (
    <div
      ref={rootRef}
      role="menu"
      aria-label={ariaLabel}
      className={`menu${scroll ? ' menu--scroll' : ''}`}
      onKeyDown={(e) => {
        if (e.key === 'Escape') {
          e.stopPropagation();
          if (onBack) onBack();
          else onClose();
        } else if (e.key === 'ArrowLeft' && onBack) {
          e.stopPropagation();
          onBack();
        } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
          e.preventDefault();
          e.stopPropagation();
          move(e.key === 'ArrowDown' ? 1 : -1);
        }
      }}
    >
      {items.map((item, i) => {
        if (item.type === 'separator') return <div key={i} role="separator" className="menu__sep" />;
        if (item.type === 'label')
          return (
            <div key={i} className="menu__label">
              {item.label}
            </div>
          );
        if (item.type === 'submenu') {
          const open = sub?.index === i;
          return (
            <div key={i} className="menu__subwrap" onMouseEnter={() => !item.disabled && setSub({ index: i, keyboard: false })}>
              <button
                ref={(el) => {
                  refs.current[i] = el;
                }}
                type="button"
                role="menuitem"
                aria-haspopup="menu"
                aria-expanded={open}
                aria-disabled={item.disabled || undefined}
                disabled={item.disabled}
                className={`menu__item${open ? ' menu__item--open' : ''}`}
                onMouseEnter={(e) => !item.disabled && e.currentTarget.focus()}
                onClick={() => setSub(open ? null : { index: i, keyboard: false })}
                onKeyDown={(e) => {
                  if (isImeKey(e.nativeEvent)) return;
                  if (e.key === 'ArrowRight' || e.key === 'Enter' || e.key === ' ') {
                    e.preventDefault();
                    e.stopPropagation();
                    setSub({ index: i, keyboard: true });
                  }
                }}
              >
                <span className="menu__check" />
                <span className="menu__text">{item.label}</span>
                <ChevronRightIcon size={11} className="menu__more" />
              </button>
              {open && (
                <SubMenu
                  items={item.items}
                  onClose={onClose}
                  keyboard={sub.keyboard}
                  onBack={() => {
                    setSub(null);
                    refs.current[i]?.focus();
                  }}
                />
              )}
            </div>
          );
        }
        const radio = item.checked !== undefined;
        return (
          <button
            key={i}
            ref={(el) => {
              refs.current[i] = el;
            }}
            type="button"
            role={radio ? 'menuitemradio' : 'menuitem'}
            aria-checked={radio ? item.checked : undefined}
            aria-disabled={item.disabled || undefined}
            disabled={item.disabled}
            className={`menu__item${item.danger ? ' menu__item--danger' : ''}`}
            onMouseEnter={(e) => {
              // 高亮跟着鼠标走：焦点也移过来，免得键盘焦点停在第一项、和鼠标指着的那项同时亮着
              setSub(null);
              if (!item.disabled) e.currentTarget.focus();
            }}
            onClick={() => {
              if (item.disabled) return;
              onClose();
              item.onSelect();
            }}
          >
            <span className="menu__check">{item.checked && <CheckIcon size={11} />}</span>
            <span className="menu__text" style={item.labelStyle}>{item.label}</span>
            {item.hint && <span className="menu__hint">{item.hint}</span>}
          </button>
        );
      })}
    </div>
  );
}

/** 二级菜单贴在那一项右边，右边放不下就放左边 */
function SubMenu({ items, onClose, onBack, keyboard }: { items: MenuItem[]; onClose(): void; onBack(): void; keyboard: boolean }) {
  const ref = useRef<HTMLDivElement>(null);
  const [left, setLeft] = useState(false);
  useLayoutEffect(() => {
    const r = ref.current?.getBoundingClientRect();
    if (r && r.right > window.innerWidth - 4) setLeft(true);
  }, []);
  return (
    <div ref={ref} className={`menu__sub${left ? ' menu__sub--left' : ''}`}>
      <MenuList items={items} onClose={onClose} onBack={onBack} autoFocus={keyboard} />
    </div>
  );
}

function useDismiss(onClose: () => void, ignore?: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const onDown = (e: MouseEvent) => {
      const target = e.target as Node;
      if (ignore?.current?.contains(target)) return;
      if ((target as HTMLElement).closest?.('.menu')) return;
      onClose();
    };
    const onBlur = () => onClose();
    document.addEventListener('mousedown', onDown, true);
    window.addEventListener('blur', onBlur);
    return () => {
      document.removeEventListener('mousedown', onDown, true);
      window.removeEventListener('blur', onBlur);
    };
  }, [onClose, ignore]);
}

interface DropdownProps {
  /** 触发按钮；菜单贴在它下方 */
  trigger: (props: {
    onClick(): void;
    'aria-expanded': boolean;
    'aria-haspopup': 'menu' | 'dialog';
    ref: React.RefObject<HTMLButtonElement | null>;
  }) => ReactNode;
  items?: MenuItem[];
  /**
   * 不用 items，自己画弹出的内容（如命令栏的历史菜单，顶上带搜索框）。close 关掉它。
   * 内容的最外层要带 .menu：点在它里面不算点在外面；最大高度用 CSS 变量 --menu-max-h
   */
  panel?: (close: () => void) => ReactNode;
  align?: 'left' | 'right';
  /** 向上弹（命令栏在底部时用） */
  direction?: 'down' | 'up';
  ariaLabel?: string;
  /**
   * 弹出层按窗口定位（fixed），不随按钮所在的区域裁切。按钮放在会滚动的区域里时用（如外观浮层），
   * 否则弹出层会被那个区域裁掉。打开时那个区域一滚动就收起
   */
  fixed?: boolean;
}

/** fixed 时弹出层的位置（窗口坐标） */
interface FixedPos {
  left?: number;
  right?: number;
  top?: number;
  bottom?: number;
}

/** 菜单离窗口边至少留多少（含和按钮之间 4px 的空隙） */
const EDGE = 12;

export function Dropdown({ trigger, items = [], panel, align = 'left', direction = 'down', ariaLabel, fixed = false }: DropdownProps) {
  const [open, setOpen] = useState(false);
  const btnRef = useRef<HTMLButtonElement>(null);
  const popRef = useRef<HTMLDivElement>(null);
  /** 菜单伸出窗口时往回挪的距离（正数往左） */
  const [shift, setShift] = useState(0);
  /** 按钮到窗口上边（向上弹）或下边的空间，菜单最高这么高，超出可以滚动 */
  const [room, setRoom] = useState<number | null>(null);
  /** fixed 时量好的位置和实际方向；不是 fixed 或还没打开时为 null */
  const [placed, setPlaced] = useState<{ pos: FixedPos; dir: 'down' | 'up' } | null>(null);
  const close = () => setOpen(false);
  useDismiss(close, btnRef);

  /** fixed：按按钮现在的位置算弹出层的位置。想要的方向放不下（不到 240px）而另一边更宽时，换到另一边 */
  const measureFixed = (): { pos: FixedPos; dir: 'down' | 'up'; room: number } | null => {
    const b = btnRef.current?.getBoundingClientRect();
    if (!b) return null;
    const above = Math.floor(b.top - EDGE);
    const below = Math.floor(window.innerHeight - b.bottom - EDGE);
    const want = direction === 'up' ? above : below;
    const other = direction === 'up' ? below : above;
    const dir = want < 240 && other > want ? (direction === 'up' ? 'down' : 'up') : direction;
    const pos: FixedPos = {
      ...(align === 'left' ? { left: b.left } : { right: window.innerWidth - b.right }),
      ...(dir === 'up' ? { bottom: window.innerHeight - b.top + 4 } : { top: b.bottom + 4 }),
    };
    return { pos, dir, room: dir === 'up' ? above : below };
  };

  // fixed 时按钮所在的区域滚动了、窗口大小变了，弹出层就不再贴着按钮：收起。
  // 只认包含按钮的区域（或整页）的滚动，弹出层自己、别处的列表滚动不算
  useEffect(() => {
    if (!open || !fixed) return;
    const onScroll = (e: Event) => {
      const target = e.target as Node;
      if (target === document || (btnRef.current && target.contains?.(btnRef.current))) setOpen(false);
    };
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', close);
    };
  }, [open, fixed]);

  useLayoutEffect(() => {
    if (!open) {
      setShift(0);
      if (placed) setPlaced(null);
      return;
    }
    if (fixed) {
      const m = measureFixed();
      if (m) {
        if (m.room !== room) setRoom(m.room);
        if (JSON.stringify({ pos: m.pos, dir: m.dir }) !== JSON.stringify(placed)) setPlaced({ pos: m.pos, dir: m.dir });
      }
    } else {
      const b = btnRef.current?.getBoundingClientRect();
      if (b) {
        const nextRoom = Math.floor(direction === 'up' ? b.top - EDGE : window.innerHeight - b.bottom - EDGE);
        if (nextRoom !== room) setRoom(nextRoom);
      }
    }
    const r = popRef.current?.getBoundingClientRect();
    if (!r) return;
    const left = r.left + shift;
    const right = r.right + shift;
    const over = right - (window.innerWidth - 8);
    // 往左挪到放得下为止，但不挪出窗口左边
    const next = over > 0 ? Math.min(over, Math.max(0, left - 8)) : 0;
    if (next !== shift) setShift(next);
  });

  const toggle = () => {
    // fixed：打开前先量好位置，第一帧就按窗口定位。否则第一帧弹出层还在滚动区域里，
    // 菜单把焦点放到第一项时浏览器会滚动那个区域，弹出层随即被上面的监听收起
    if (fixed && !open) {
      const m = measureFixed();
      if (m) {
        setPlaced({ pos: m.pos, dir: m.dir });
        setRoom(m.room);
      }
    }
    setOpen((o) => !o);
  };
  const dir = fixed && placed ? placed.dir : direction;

  return (
    <div className="dropdown">
      {trigger({ onClick: toggle, 'aria-expanded': open, 'aria-haspopup': panel ? 'dialog' : 'menu', ref: btnRef })}
      {open && (
        <div
          ref={popRef}
          className={`dropdown__pop dropdown__pop--${align} dropdown__pop--${dir}`}
          style={
            {
              ...(fixed && placed
                ? {
                    position: 'fixed',
                    left: placed.pos.left ?? 'auto',
                    right: placed.pos.right ?? 'auto',
                    top: placed.pos.top ?? 'auto',
                    bottom: placed.pos.bottom ?? 'auto',
                  }
                : {}),
              transform: shift ? `translateX(${-shift}px)` : undefined,
              '--menu-max-h': room !== null ? `${Math.max(room, 0)}px` : undefined,
            } as React.CSSProperties
          }
        >
          {panel ? panel(close) : <MenuList items={items} onClose={close} ariaLabel={ariaLabel} />}
        </div>
      )}
    </div>
  );
}

export interface ContextMenuState {
  x: number;
  y: number;
  items: MenuItem[];
  /**
   * 从按钮弹出时给按钮的上沿：y 往下放不下，就把菜单的下沿贴到这里（朝上开），不盖住按钮。
   * 不给时和右键一样，放不下就往上挪
   */
  flipY?: number;
  /** 给了 flipY 时优先朝上开（按钮在窗口下半部的命令栏里）；上面放不下再朝下 */
  preferUp?: boolean;
}

/** 右键菜单：固定定位在鼠标位置，超出窗口时往回挪 */
export function ContextMenu({ state, onClose }: { state: ContextMenuState; onClose(): void }) {
  const ref = useRef<HTMLDivElement>(null);
  const [pos, setPos] = useState({ x: state.x, y: state.y });
  useDismiss(onClose);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const fitsBelow = state.y + r.height + 4 <= window.innerHeight;
    const fitsAbove = state.flipY !== undefined && state.flipY - r.height >= 4;
    const y = state.flipY !== undefined && ((state.preferUp && fitsAbove) || !fitsBelow) ? state.flipY - r.height : state.y;
    setPos({
      x: Math.max(4, Math.min(state.x, window.innerWidth - r.width - 4)),
      y: Math.max(4, Math.min(y, window.innerHeight - r.height - 4)),
    });
  }, [state]);

  return (
    <div ref={ref} className="context-menu" style={{ left: pos.x, top: pos.y }}>
      <MenuList items={state.items} onClose={onClose} />
    </div>
  );
}
