import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type KeyboardEvent, type PointerEvent } from 'react';
import type { RdpDisplayMode } from '../../core/rdp/controller';
import { saveToolbarPos, toolbarPos } from '../../core/rdp/toolbar-pos';
import type { SessionStatus } from '../../core/session-manager';
import { BoltIcon, CheckIcon, ChevronDownIcon, ExitFullscreenIcon, FullscreenIcon, GearIcon, KeyboardIcon, PinIcon } from '../common/Icons';
import { Dropdown } from '../common/Menu';
import { boltAction, DISPLAY_MODES } from './rdp-text';
import { DRAG_THRESHOLD, dragPos, handleLeft, toolbarLeft, ToolbarReveal } from './toolbar-geometry';

// 远程桌面的工具栏（设计稿方案 C）：平时藏起来，画面顶端只留一道小横条；指针在横条上停 0.3 秒、或单击横条时滑出，
// 离开 1 秒后收回；钉住后一直显示。横条能沿顶边左右拖，位置按连接记在本机（core/rdp/toolbar-pos.ts）。
// 工具栏上的按钮按下时不抢画面的焦点，单击完接着在 Windows 里打字。

/** 钉住的标签（界面状态，只在这次运行里记着；切走再切回来还钉着） */
const pinnedTabs = new Set<string>();

interface Props {
  sessionId: string;
  serverId: string | null;
  /** 电脑名称（连接的名字） */
  name: string;
  status: SessionStatus;
  display: RdpDisplayMode;
  /** 画面区域的宽度（CSS 像素），摆横条和工具栏用 */
  viewWidth: number;
  /** 全屏时 macOS 菜单栏的高度：工具栏在它下面滑出，两样不抢位置 */
  topInset: number;
  fullscreen: boolean;
  onDisplay(mode: RdpDisplayMode): void;
  onCtrlAltDel(): void;
  onTypeText(): void;
  /** 平台不支持全屏时为 null，不显示按钮 */
  onToggleFullscreen: (() => void) | null;
  /** 闪电：连着时断开，断开时重新连接 */
  onDisconnect(): void;
  onReconnect(): void;
  /** 临时连接、记录已删除时为 null */
  onEditConnection: (() => void) | null;
  /** 操作完把焦点还给画面 */
  onDone(): void;
}

export function RdpToolbar(props: Props) {
  const { sessionId, serverId, name, status, display, viewWidth, topInset, fullscreen } = props;
  const [revealed, setRevealed] = useState(false);
  const reveal = useRef<ToolbarReveal | null>(null);
  reveal.current ??= new ToolbarReveal(setRevealed);
  useEffect(() => () => reveal.current?.dispose(), []);

  const [pinned, setPinned] = useState(() => pinnedTabs.has(sessionId));
  const [focusWithin, setFocusWithin] = useState(false);
  const [pos, setPos] = useState(() => toolbarPos(serverId));
  const [dragging, setDragging] = useState(false);
  const drag = useRef<{ startX: number; startPos: number; moved: boolean } | null>(null);

  const barRef = useRef<HTMLDivElement>(null);
  const [barWidth, setBarWidth] = useState(0);
  useLayoutEffect(() => {
    const w = barRef.current?.offsetWidth ?? 0;
    if (w !== barWidth) setBarWidth(w);
  });

  const visible = !dragging && (pinned || revealed || focusWithin);
  const bolt = boltAction(status);
  const current = DISPLAY_MODES.find((m) => m.mode === display) ?? DISPLAY_MODES[0]!;

  const togglePin = () => {
    const next = !pinned;
    if (next) pinnedTabs.add(sessionId);
    else pinnedTabs.delete(sessionId);
    setPinned(next);
    // 取消钉住时指针多半还在工具栏上，照常等离开再收
    if (!next) reveal.current?.showNow();
  };

  const onHandleDown = (e: PointerEvent<HTMLButtonElement>) => {
    if (e.button !== 0) return;
    // 不抢画面的焦点
    e.preventDefault();
    e.currentTarget.setPointerCapture(e.pointerId);
    drag.current = { startX: e.clientX, startPos: pos, moved: false };
  };
  const onHandleMove = (e: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d) return;
    const dx = e.clientX - d.startX;
    if (!d.moved && Math.abs(dx) <= DRAG_THRESHOLD) return;
    if (!d.moved) {
      d.moved = true;
      reveal.current?.hideNow();
      setDragging(true);
    }
    setPos(dragPos(d.startPos, dx, viewWidth));
  };
  const onHandleUp = (e: PointerEvent<HTMLButtonElement>) => {
    const d = drag.current;
    if (!d) return;
    drag.current = null;
    if (d.moved) {
      const final = dragPos(d.startPos, e.clientX - d.startX, viewWidth);
      setPos(final);
      setDragging(false);
      saveToolbarPos(serverId, final);
    } else {
      // 单击横条：马上滑出（只靠悬停不够，重要操作要有能单击的入口）
      reveal.current?.showNow();
    }
  };
  const onHandleCancel = () => {
    if (drag.current?.moved) setDragging(false);
    drag.current = null;
  };

  const run = (action: () => void) => () => {
    action();
    props.onDone();
  };

  return (
    <>
      <button
        type="button"
        className={`rdp-tb__handle${dragging ? ' rdp-tb__handle--drag' : ''}`}
        style={{ left: handleLeft(pos, viewWidth) }}
        aria-label="显示工具栏"
        onPointerEnter={() => reveal.current?.enter()}
        onPointerLeave={() => reveal.current?.leave()}
        onPointerDown={onHandleDown}
        onPointerMove={onHandleMove}
        onPointerUp={onHandleUp}
        onPointerCancel={onHandleCancel}
        onClick={(e) => {
          // 鼠标单击在 pointerup 里处理过了；这里只管键盘（回车、空格）
          if (e.detail !== 0) return;
          reveal.current?.showNow();
          requestAnimationFrame(() => barRef.current?.querySelector<HTMLElement>('button')?.focus());
        }}
      />
      <div
        ref={barRef}
        role="toolbar"
        aria-label="远程桌面工具栏"
        className={`rdp-tb__bar${visible ? ' rdp-tb__bar--on' : ''}`}
        style={{ left: toolbarLeft(pos, viewWidth, barWidth), '--rdp-top': `${topInset}px` } as CSSProperties}
        onPointerEnter={() => reveal.current?.enter()}
        onPointerLeave={() => reveal.current?.leave()}
        // 按钮按下时不抢画面的焦点（键盘照样能用 Tab 进来）
        onMouseDown={(e) => e.preventDefault()}
        onFocus={() => setFocusWithin(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false);
        }}
      >
        <span className="rdp-tb__name ellipsis" data-tip={name}>
          {name}
        </span>
        <Dropdown
          ariaLabel="画面显示方式"
          trigger={(t) => (
            <button
              ref={t.ref}
              type="button"
              className="btn rdp-tb__btn"
              aria-haspopup="menu"
              aria-expanded={t['aria-expanded']}
              onClick={t.onClick}
            >
              {current.label}
              <ChevronDownIcon size={10} />
            </button>
          )}
          panel={(close) => (
            <DisplayMenu
              value={display}
              onPick={(mode) => {
                close();
                props.onDisplay(mode);
                props.onDone();
              }}
              onClose={() => {
                close();
                props.onDone();
              }}
            />
          )}
        />
        <button type="button" className="btn rdp-tb__btn" disabled={status !== 'connected'} onClick={run(props.onCtrlAltDel)}>
          <KeyboardIcon size={13} />
          Ctrl+Alt+Del
        </button>
        <button
          type="button"
          className="cmdbar__tool"
          aria-label="以键盘方式输入剪贴板文字"
          data-tip="以键盘方式输入剪贴板文字"
          disabled={status !== 'connected'}
          onClick={props.onTypeText}
        >
          <KeyboardIcon size={14} />
        </button>
        {props.onToggleFullscreen && (
          <button
            type="button"
            className="cmdbar__tool"
            aria-label={fullscreen ? '退出全屏' : '全屏'}
            aria-pressed={fullscreen}
            data-tip={fullscreen ? '退出全屏' : '全屏'}
            onClick={run(props.onToggleFullscreen)}
          >
            {fullscreen ? <ExitFullscreenIcon size={14} /> : <FullscreenIcon size={14} />}
          </button>
        )}
        {/* 连接中也要能看到提示，所以不用 disabled（禁用的按钮不出提示），按了不响应；颜色同命令栏的闪电 */}
        <button
          type="button"
          className={`cmdbar__tool cmdbar__bolt cmdbar__bolt--${status}`}
          aria-label={bolt.label}
          aria-disabled={bolt.action === null || undefined}
          data-tip={bolt.label}
          onClick={() => {
            if (bolt.action === 'disconnect') props.onDisconnect();
            else if (bolt.action === 'reconnect') props.onReconnect();
            props.onDone();
          }}
        >
          <BoltIcon size={14} />
        </button>
        <button
          type="button"
          className="cmdbar__tool"
          aria-label="编辑连接"
          data-tip="编辑连接"
          disabled={!props.onEditConnection}
          onClick={() => props.onEditConnection?.()}
        >
          <GearIcon size={14} />
        </button>
        <span className="cmdbar__sep" aria-hidden="true" />
        <button
          type="button"
          className={`cmdbar__tool${pinned ? ' cmdbar__tool--on' : ''}`}
          aria-label={pinned ? '自动隐藏工具栏' : '固定工具栏'}
          aria-pressed={pinned}
          data-tip={pinned ? '自动隐藏工具栏' : '固定工具栏'}
          onClick={togglePin}
        >
          <PinIcon size={14} filled={pinned} />
        </button>
      </div>
    </>
  );
}

/** 「跟随窗口大小 ▾」弹出的三项，每项下面一行小字说明（设计稿）。上下键移动，Esc 关闭 */
function DisplayMenu({ value, onPick, onClose }: { value: RdpDisplayMode; onPick(mode: RdpDisplayMode): void; onClose(): void }) {
  const refs = useRef<(HTMLButtonElement | null)[]>([]);
  useEffect(() => {
    const i = DISPLAY_MODES.findIndex((m) => m.mode === value);
    // 只在打开时把焦点放到选中的那项
    refs.current[Math.max(0, i)]?.focus();
  }, []);
  const onKeyDown = (e: KeyboardEvent<HTMLDivElement>) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onClose();
    } else if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      const nodes = refs.current.filter((b): b is HTMLButtonElement => !!b);
      const i = nodes.indexOf(document.activeElement as HTMLButtonElement);
      const n = nodes.length;
      nodes[(i + (e.key === 'ArrowDown' ? 1 : -1) + n) % n]?.focus();
    }
  };
  return (
    <div role="menu" aria-label="画面显示方式" className="menu rdp-display" onKeyDown={onKeyDown}>
      {DISPLAY_MODES.map((m, i) => (
        <button
          key={m.mode}
          ref={(el) => {
            refs.current[i] = el;
          }}
          type="button"
          role="menuitemradio"
          aria-checked={m.mode === value}
          className="menu__item rdp-display__item"
          onMouseEnter={(e) => e.currentTarget.focus()}
          onClick={() => onPick(m.mode)}
        >
          <span className="menu__check">{m.mode === value && <CheckIcon size={11} />}</span>
          <span className="rdp-display__text">
            <span>{m.label}</span>
            <span className="rdp-display__desc">{m.desc}</span>
          </span>
        </button>
      ))}
    </div>
  );
}
