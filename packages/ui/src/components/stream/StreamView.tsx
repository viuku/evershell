import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ComponentProps, type KeyboardEvent, type MouseEvent } from 'react';
import { hasOpenModal } from '../../core/modal-stack';
import { isMac } from '../../core/platform';
import type { SessionInfo, SessionManager } from '../../core/session-manager';
import type { StreamController } from '../../core/stream/controller';
import { STREAM_FPS_MAX, STREAM_FPS_MIN, STREAM_MBPS_MAX, STREAM_MBPS_MIN } from '../../core/hosts-store';
import { useStore } from '../../core/store';
import type { RdpInputEvent } from '../../types';
import { useDialogs } from '../common/Dialogs';
import { FocusState, lockSync, PointerButtons, WheelAccumulator } from '../rdp/input';
import { toRemotePoint, type Size } from '../rdp/layout';
import { readLocalClipboard, writeLocalClipboard } from '../rdp/local-clipboard';
import { useClipboardWatch } from '../rdp/use-clipboard-watch';
import { pointerCss } from '../rdp/pointer-css';
import { RdpToolbar } from '../rdp/RdpToolbar';
import { useDevicePixelRatio } from '../rdp/use-device-pixel-ratio';
import { StreamOverlay } from './StreamOverlay';
import { StreamPictureMenu } from './StreamPictureMenu';
import { pageRect, sameRect, seeThrough, streamCursorFactor, streamLayout } from './stream-layout';

// 高性能模式下标签的内容（设计稿第 8 节）：视频由后端画在网页下面的原生图层上，这里只留一块透明的占位，
// 把它在网页里的位置报给后端（setView），并接住键盘鼠标转给控制器。占位周围用阴影涂上底色，弹窗、菜单、工具栏照常盖在上面。
// 有画面时占位往上的每一层祖先都加 stream-see-through（透明），切走、断开时撤掉，不影响其他标签。
// 指针：按远程给的形状设成本机指针，跟着画面缩放（同标准模式）。文字剪贴板也同标准模式：挂上、画面得到焦点时读本机剪贴板交给控制器。

/** 全屏时 macOS 的菜单栏会从顶上滑下来，工具栏在它下面滑出（同 RdpView） */
const MAC_MENU_BAR = 24;
const NOTICE_MS = 3000;
/** 本机复制的图片超过上限，没有发给远程 */
const IMAGE_TOO_LARGE = '图片过大，未同步到远程计算机';

interface Props {
  manager: SessionManager;
  session: SessionInfo;
  ctl: StreamController;
  fullscreen: boolean;
  onToggleFullscreen: (() => void) | null;
  onEditConnection: (() => void) | null;
  mode: ComponentProps<typeof RdpToolbar>['mode'];
}

export function StreamView({ manager, session, ctl, fullscreen, onToggleFullscreen, onEditConnection, mode }: Props) {
  const s = useStore(ctl.state);
  const remotePointer = useStore(ctl.pointer);
  const dialogs = useDialogs();
  const areaRef = useRef<HTMLDivElement>(null);
  const holeRef = useRef<HTMLDivElement>(null);
  const [area, setArea] = useState<Size>({ width: 0, height: 0 });
  const dpr = useDevicePixelRatio();
  const remote = { width: s.width, height: s.height };
  const layout = streamLayout(s.display, remote, area, dpr);
  const live = s.phase === 'live';
  const remoteRef = useRef(remote);
  remoteRef.current = remote;

  const input = useRef({ buttons: new PointerButtons(), wheel: new WheelAccumulator(), focus: new FocusState() }).current;
  const [notice, setNotice] = useState<{ text: string; seq: number } | null>(null);
  const showNotice = useCallback((text: string) => setNotice((n) => ({ text, seq: (n?.seq ?? 0) + 1 })), []);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);

  // 画面区域的大小
  useLayoutEffect(() => {
    const el = areaRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      setArea((v) => (v.width === width && v.height === height ? v : { width, height }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);

  // 把视频的位置报给后端：大小、布局变了，窗口改大小，页面藏到后台时都报；视图摘下（切标签、关标签）时报看不见
  const reported = useRef<ReturnType<typeof pageRect> | null>(null);
  const report = useCallback(() => {
    const el = areaRef.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const next = pageRect(r.left, r.top, layout, live && document.visibilityState === 'visible');
    if (sameRect(reported.current, next)) return;
    reported.current = next;
    ctl.setView(next);
  }, [ctl, layout.left, layout.top, layout.width, layout.height, live]);
  useLayoutEffect(() => report());
  useEffect(() => {
    window.addEventListener('resize', report);
    document.addEventListener('visibilitychange', report);
    return () => {
      window.removeEventListener('resize', report);
      document.removeEventListener('visibilitychange', report);
    };
  }, [report]);
  useEffect(
    () => () => {
      reported.current = null;
      ctl.setView(null);
    },
    [ctl],
  );

  // 远程指针设成本机指针：形状或缩放变了才重新生成光标图
  const cursorFactor = streamCursorFactor(layout.width, s.width, remotePointer?.scale ?? 1);
  const cursor = useMemo(
    () => (live ? pointerCss(remotePointer?.pointer ?? { kind: 'default' }, cursorFactor) : null),
    [live, remotePointer, cursorFactor],
  );
  useLayoutEffect(() => {
    const hole = holeRef.current;
    if (hole) hole.style.cursor = cursor ?? '';
  }, [cursor]);

  // 剪贴板（「与本机共享剪贴板」开着时）：远程复制的文字写进本机，远程的图片由后端直接写进本机；本机复制的由
  // useClipboardWatch 盯着，读到的交给控制器（第一次读到的当作基准，之后变了才送给远程）。平台能分辨图片时
  // 读整个剪贴板（文字、图片，对方能粘贴文件时还有文件），图片过大、文件传不了时提示一次
  const clipboard = manager.clipboard;
  useEffect(() => {
    ctl.setClipboardWriter((text) => writeLocalClipboard(text, clipboard));
    return () => ctl.setClipboardWriter(null);
  }, [ctl, clipboard]);
  useEffect(() => {
    ctl.setTip(showNotice);
    return () => ctl.setTip(null);
  }, [ctl, showNotice]);
  const kickClipboard = useClipboardWatch(
    ctl.clipboardShared,
    clipboard,
    (text) => ctl.localClipboard(text),
    (clip, reason) => {
      if (ctl.localClip(clip, reason) === 'imageTooLarge') showNotice(IMAGE_TOO_LARGE);
    },
    () => ctl.acceptsFiles,
  );

  // 有画面时整串祖先透明，露出下面的原生图层
  useEffect(() => {
    const hole = holeRef.current;
    if (!live || !hole) return;
    return seeThrough(hole);
  }, [live]);

  // 挂上时焦点给画面（模态窗开着时不抢）
  useEffect(() => {
    if (!hasOpenModal()) holeRef.current?.focus({ preventScroll: true });
  }, []);

  const releaseAll = useCallback(() => {
    input.buttons.reset();
    if (input.focus.lose()) ctl.releaseAll();
  }, [ctl, input]);
  useEffect(() => {
    const onHidden = () => {
      if (document.visibilityState === 'hidden') releaseAll();
    };
    window.addEventListener('blur', releaseAll);
    document.addEventListener('visibilitychange', onHidden);
    return () => {
      window.removeEventListener('blur', releaseAll);
      document.removeEventListener('visibilitychange', onHidden);
    };
  }, [releaseAll]);
  useEffect(() => {
    if (live) input.focus.syncAgain();
  }, [live, input]);

  const syncLocks = useCallback(
    (e: { getModifierState(key: string): boolean }) => {
      if (ctl.connected && input.focus.active && input.focus.takeSync()) ctl.input([lockSync(e, isMac)]);
    },
    [ctl, input],
  );

  const remotePoint = useCallback((e: { clientX: number; clientY: number }) => {
    const el = holeRef.current;
    const r = el ? el.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    return toRemotePoint(e.clientX, e.clientY, r, remoteRef.current);
  }, []);

  const onKey = (e: KeyboardEvent<HTMLDivElement>) => {
    const n = e.nativeEvent;
    if (n.type === 'keydown' && !n.repeat) kickClipboard('input');
    syncLocks(n);
    const sent = ctl.key({
      code: n.code,
      type: n.type === 'keyup' ? 'keyup' : 'keydown',
      repeat: n.repeat,
      key: n.key,
      metaKey: n.metaKey,
      ctrlKey: n.ctrlKey,
      altKey: n.altKey,
      shiftKey: n.shiftKey,
    });
    if (sent) {
      e.preventDefault();
      e.stopPropagation();
    }
  };
  const onMouseDown = (e: MouseEvent<HTMLDivElement>) => {
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    kickClipboard('input');
    if (!ctl.connected) return;
    syncLocks(e.nativeEvent);
    const p = remotePoint(e);
    ctl.input([...input.buttons.move(p), ...input.buttons.down(e.button, p)]);
  };
  const onMouseUp = (e: MouseEvent<HTMLDivElement>) => {
    if (e.button === 3 || e.button === 4) e.preventDefault();
    if (!ctl.connected) return;
    const p = remotePoint(e);
    ctl.input([...input.buttons.move(p), ...input.buttons.up(e.button, p)]);
  };
  const onMouseMove = (e: MouseEvent<HTMLDivElement>) => {
    if (ctl.connected) ctl.input(input.buttons.move(remotePoint(e)));
  };
  const onMouseLeave = (e: MouseEvent<HTMLDivElement>) => {
    const events = input.buttons.leave(remotePoint(e));
    if (events.length > 0 && ctl.connected) ctl.input(events);
  };
  useEffect(() => {
    const el = holeRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!ctl.connected) return;
      syncLocks(e);
      const steps = input.wheel.take(e);
      if (steps.length === 0) return;
      const { x, y } = remotePoint(e);
      ctl.input(steps.map((w): RdpInputEvent => ({ t: 'wheel', dx: w.dx, dy: w.dy, x, y })));
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [ctl, input, syncLocks, remotePoint]);

  const focusVideo = () => holeRef.current?.focus({ preventScroll: true });

  const typeClipboard = async () => {
    const text = await readLocalClipboard(clipboard);
    if (text === null) showNotice('无法读取剪贴板');
    else {
      try {
        await ctl.typeText(text);
      } catch (e) {
        showNotice(e instanceof Error ? e.message : String(e));
      }
    }
    focusVideo();
  };

  const customFps = async () => {
    const value = await dialogs.prompt({
      title: '自定义帧率',
      label: '每秒帧数',
      initial: String(s.settings.customFps),
      okText: '确定',
      validate: (v) => {
        const n = Number(v.trim());
        return Number.isInteger(n) && n >= STREAM_FPS_MIN && n <= STREAM_FPS_MAX ? null : `请输入 ${STREAM_FPS_MIN}～${STREAM_FPS_MAX} 之间的整数`;
      },
    });
    if (value !== null) ctl.setFps('custom', Number(value.trim()));
    focusVideo();
  };

  // 「自定义码率…」（设计稿 8.6）：弹框输入，确定后立即生效
  const customBitrate = async () => {
    const value = await dialogs.prompt({
      title: '自定义码率',
      label: '码率上限（Mbps）',
      initial: String(s.settings.bitrateMbps),
      okText: '确定',
      validate: (v) => {
        const n = Number(v.trim());
        return Number.isInteger(n) && n >= STREAM_MBPS_MIN && n <= STREAM_MBPS_MAX ? null : `请输入 ${STREAM_MBPS_MIN}～${STREAM_MBPS_MAX} 之间的整数`;
      },
    });
    if (value !== null) ctl.setBitrate('custom', Number(value.trim()));
    focusVideo();
  };

  const status = session.status;
  return (
    <section className={`rdp-section stream-section${fullscreen ? ' rdp-section--fullscreen' : ''}`}>
      <div ref={areaRef} className="stream-area">
        <div
          ref={holeRef}
          className={`stream-hole${live ? ' stream-hole--live' : ''}`}
          style={{ left: layout.left, top: layout.top, width: layout.width, height: layout.height }}
          tabIndex={0}
          role="application"
          aria-label={`高性能模式 ${session.name}`}
          onFocus={() => {
            input.focus.gain();
            kickClipboard('focus');
          }}
          onBlur={releaseAll}
          onKeyDown={onKey}
          onKeyUp={onKey}
          onMouseDown={onMouseDown}
          onMouseUp={onMouseUp}
          onMouseMove={onMouseMove}
          onMouseLeave={onMouseLeave}
          onContextMenu={(e) => e.preventDefault()}
        />
      </div>
      <RdpToolbar
        sessionId={session.id}
        serverId={session.serverId}
        name={session.name}
        status={status}
        display="fit"
        resolution={{ size: 'fixed', width: 0, height: 0 }}
        onResolution={() => {}}
        quality="smooth"
        scale={100}
        viewWidth={area.width}
        topInset={fullscreen && isMac ? MAC_MENU_BAR : 0}
        fullscreen={fullscreen}
        onDisplay={() => {}}
        onQuality={() => {}}
        onScale={() => {}}
        // 高性能模式不放「Ctrl+Alt+Del」（所有者 2026-12-19 定）：Windows 不让普通程序模拟这组键，要生效得改那台电脑的系统策略，不值得。
        // 锁屏界面直接输入密码即可
        onCtrlAltDel={() => {}}
        hideCtrlAltDel
        label="高性能模式工具栏"
        onTypeText={() => void typeClipboard()}
        onToggleFullscreen={onToggleFullscreen}
        onDisconnect={() => manager.disconnect(session.id)}
        onReconnect={() => ctl.retry()}
        onEditConnection={onEditConnection}
        onDone={focusVideo}
        mode={mode}
        picture={(close) => {
          const done = () => {
            close();
            focusVideo();
          };
          return (
            <StreamPictureMenu
              settings={s.settings}
              refreshRate={s.refreshRate}
              remote={s.remote}
              remoteDisplay={s.remoteDisplay}
              remoteControl={live && s.remoteControl}
              live={live}
              display={s.display}
              onBitrate={(b) => {
                done();
                ctl.setBitrate(b);
              }}
              onCustomBitrate={() => {
                close();
                void customBitrate();
              }}
              onFollowDisplay={() => {
                done();
                ctl.setFps('display');
              }}
              onCustomFps={() => {
                close();
                void customFps();
              }}
              onScale={(v) => {
                done();
                ctl.setScale(v);
              }}
              onResolution={(r, size) => {
                done();
                ctl.setResolution(r, size);
              }}
              onDisplay={(m) => {
                done();
                ctl.setDisplay(m);
              }}
              onClose={done}
            />
          );
        }}
      />
      <StreamOverlay ctl={ctl} state={s} name={session.name} />
      {notice && (
        <div key={notice.seq} className="rdp-notice" role="status">
          {notice.text}
        </div>
      )}
    </section>
  );
}
