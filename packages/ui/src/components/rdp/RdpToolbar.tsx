import { useEffect, useLayoutEffect, useRef, useState, type CSSProperties, type PointerEvent, type ReactNode } from 'react';
import type { RdpQuality, RdpSize } from '../../core/hosts-store';
import type { RdpDisplayMode, RdpResolution } from '../../core/rdp/controller';
import { saveToolbarPos, toolbarPos } from '../../core/rdp/toolbar-pos';
import type { SessionStatus } from '../../core/session-manager';
import { BoltIcon, ChevronDownIcon, ExitFullscreenIcon, FullscreenIcon, GearIcon, KeyboardIcon, PinIcon } from '../common/Icons';
import { Dropdown } from '../common/Menu';
import { Segmented, type SegmentOption } from '../common/Segmented';
import { PictureMenu } from './PictureMenu';
import { boltAction } from './rdp-text';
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
  resolution: RdpResolution;
  quality: RdpQuality;
  /** Windows 的缩放（百分比） */
  scale: number;
  /** 画面区域的宽度（CSS 像素），摆横条和工具栏用 */
  viewWidth: number;
  /** 全屏时 macOS 菜单栏的高度：工具栏在它下面滑出，两样不抢位置 */
  topInset: number;
  fullscreen: boolean;
  onDisplay(mode: RdpDisplayMode): void;
  onResolution(size: RdpSize, fixed?: { width: number; height: number }): void;
  onQuality(quality: RdpQuality): void;
  onScale(scale: number): void;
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
  /**
   * 「标准 | 高性能」（docs/specs/high-performance-v2.md）。平台没有高性能模式时不给，不显示
   */
  mode?: { value: 'standard' | 'performance'; options: SegmentOption<'standard' | 'performance'>[]; onChange(mode: 'standard' | 'performance'): void };
  /** 换掉「画面」菜单的内容（高性能模式的码率、帧率、显示方式）；close 收起菜单 */
  picture?: (close: () => void) => ReactNode;
  /** 高性能模式不显示「Ctrl+Alt+Del」：Windows 不让普通程序模拟这组键（所有者 2026-12-19 定） */
  hideCtrlAltDel?: boolean;
  /** 工具栏的名字（无障碍），默认「远程桌面工具栏」 */
  label?: string;
}

export function RdpToolbar(props: Props) {
  const { sessionId, serverId, name, status, viewWidth, topInset, fullscreen } = props;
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

  // 滑出期间盯着指针：在工具栏、横条之外动了或按下了，就照「离开」处理。只靠工具栏自己的离开事件不够（见 ToolbarReveal.away）
  const handleRef = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (!revealed) return;
    const check = (e: globalThis.PointerEvent) => {
      const target = e.target as Node | null;
      if (target && (barRef.current?.contains(target) || handleRef.current?.contains(target))) return;
      reveal.current?.away();
    };
    document.addEventListener('pointermove', check, true);
    document.addEventListener('pointerdown', check, true);
    return () => {
      document.removeEventListener('pointermove', check, true);
      document.removeEventListener('pointerdown', check, true);
    };
  }, [revealed]);

  const visible = !dragging && (pinned || revealed || focusWithin);
  const bolt = boltAction(status);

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
        ref={handleRef}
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
        aria-label={props.label ?? '远程桌面工具栏'}
        className={`rdp-tb__bar${visible ? ' rdp-tb__bar--on' : ''}`}
        style={{ left: toolbarLeft(pos, viewWidth, barWidth), '--rdp-top': `${topInset}px` } as CSSProperties}
        onPointerEnter={() => reveal.current?.enter()}
        onPointerLeave={() => reveal.current?.leave()}
        // 按钮按下时不抢画面的焦点（键盘照样能用 Tab 进来）。下拉框、输入框除外：拦掉按下，它们就展不开、点不进去
        onMouseDown={(e) => {
          if (!(e.target as Element).closest('select, input, textarea')) e.preventDefault();
        }}
        onFocus={() => setFocusWithin(true)}
        onBlur={(e) => {
          if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setFocusWithin(false);
        }}
      >
        <span className="rdp-tb__name ellipsis" data-tip={name}>
          {name}
        </span>
        {props.mode && (
          <Segmented
            ariaLabel="模式"
            role="group"
            size="small"
            className="rdp-tb__mode"
            value={props.mode.value}
            options={props.mode.options}
            onChange={(m) => {
              props.mode?.onChange(m);
              props.onDone();
            }}
          />
        )}
        <Dropdown
          ariaLabel="画面"
          trigger={(t) => (
            <button
              ref={t.ref}
              type="button"
              className="btn rdp-tb__btn"
              aria-haspopup="menu"
              aria-expanded={t['aria-expanded']}
              onClick={t.onClick}
            >
              画面
              <ChevronDownIcon size={10} />
            </button>
          )}
          panel={(close) => {
            if (props.picture) return props.picture(close);
            // 选完就收起，焦点还给画面
            const pick =
              <T,>(action: (v: T) => void) =>
              (v: T) => {
                close();
                action(v);
                props.onDone();
              };
            return (
              <PictureMenu
                quality={props.quality}
                scale={props.scale}
                display={props.display}
                resolution={props.resolution}
                onQuality={pick(props.onQuality)}
                onScale={pick(props.onScale)}
                onDisplay={pick(props.onDisplay)}
                onResolution={(size, fixed) => {
                  close();
                  props.onResolution(size, fixed);
                  props.onDone();
                }}
                onClose={() => {
                  close();
                  props.onDone();
                }}
              />
            );
          }}
        />
        {!props.hideCtrlAltDel && (
          <button type="button" className="btn rdp-tb__btn" disabled={status !== 'connected'} onClick={run(props.onCtrlAltDel)}>
            <KeyboardIcon size={13} />
            Ctrl+Alt+Del
          </button>
        )}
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
