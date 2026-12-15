import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type MouseEvent } from 'react';
import { hasOpenModal } from '../../core/modal-stack';
import { isMac } from '../../core/platform';
import { TYPE_TEXT_ERRORS, type RdpView as RdpViewApi } from '../../core/rdp/controller';
import type { SessionInfo, SessionManager } from '../../core/session-manager';
import type { RdpInputEvent, RdpPointer } from '../../types';
import { rdpAudioFor, releaseRdpAudio } from './audio';
import { FocusState, lockSync, PointerButtons, WheelAccumulator } from './input';
import { canvasLayout, cursorBox, deviceSize, toRemotePoint, type Size } from './layout';
import { readLocalClipboard, writeLocalClipboard } from './local-clipboard';
import { RdpOverlay } from './RdpOverlay';
import { RdpToolbar } from './RdpToolbar';
import { rdpDimmed } from './rdp-text';

// 远程桌面标签的内容（docs/specs/remote-desktop.md「界面」）：远程画面画在 canvas 上，顶上是能藏起来的工具栏，
// 中间按状态显示连接中、自动重连、断开的提示。连接、重连、键盘换算都在 core/rdp/controller.ts，
// 这里只管画、量大小、把鼠标键盘交给控制器。

/** 全屏时 macOS 的菜单栏会从顶上滑下来，工具栏在它下面滑出 */
const MAC_MENU_BAR = 24;
/** 「以键盘方式输入剪贴板文字」的提示显示多久 */
const NOTICE_MS = 3000;
/** 读不到本机剪贴板（没有权限、平台不支持） */
const CLIPBOARD_UNREADABLE = '无法读取剪贴板';

interface Props {
  manager: SessionManager;
  session: SessionInfo;
  fullscreen: boolean;
  /** 平台不支持全屏时为 null */
  onToggleFullscreen: (() => void) | null;
  /** 断开、失败后重新连接：按连接管理器里的最新设置连（App 的 reconnect） */
  onReconnect(): void;
  /** 临时连接、记录已删除时为 null */
  onEditConnection: (() => void) | null;
}

/** 屏幕缩放比例；拖到另一块屏幕上、改了系统缩放时跟着变 */
function useDevicePixelRatio(): number {
  const [dpr, setDpr] = useState(() => (typeof window === 'undefined' ? 1 : window.devicePixelRatio || 1));
  useEffect(() => {
    const mq = window.matchMedia(`(resolution: ${dpr}dppx)`);
    const update = () => setDpr(window.devicePixelRatio || 1);
    mq.addEventListener('change', update);
    return () => mq.removeEventListener('change', update);
  }, [dpr]);
  return dpr;
}

/** 远程指针画成 PNG 的 data URL，缩放到 box 的大小；画不出来时返回 null */
function pointerImage(p: Extract<RdpPointer, { kind: 'bitmap' }>, box: { w: number; h: number }): string | null {
  if (p.rgba.length < p.w * p.h * 4) return null;
  const src = document.createElement('canvas');
  src.width = p.w;
  src.height = p.h;
  const g = src.getContext('2d');
  if (!g) return null;
  g.putImageData(new ImageData(p.rgba.slice(0, p.w * p.h * 4), p.w, p.h), 0, 0);
  if (box.w === p.w && box.h === p.h) return src.toDataURL('image/png');
  const out = document.createElement('canvas');
  out.width = box.w;
  out.height = box.h;
  const o = out.getContext('2d');
  if (!o) return null;
  o.imageSmoothingQuality = 'high';
  o.drawImage(src, 0, 0, box.w, box.h);
  return out.toDataURL('image/png');
}

export function RdpView({ manager, session, fullscreen, onToggleFullscreen, onReconnect, onEditConnection }: Props) {
  const ctl = manager.rdp(session.id);
  /** 平台的剪贴板接口（桌面端直接读写系统剪贴板）；没有时为 null，local-clipboard.ts 改用浏览器接口 */
  const clipboard = manager.clipboard;
  const viewRef = useRef<HTMLDivElement>(null);
  const canvasRef = useRef<HTMLCanvasElement>(null);
  const [remote, setRemote] = useState<Size>({ width: 0, height: 0 });
  const [view, setView] = useState<Size>({ width: 0, height: 0 });
  const dpr = useDevicePixelRatio();
  const display = session.rdp?.display ?? 'fit';
  const layout = canvasLayout(display, remote, view, dpr);

  // 鼠标键、滚轮零头、焦点：都不触发重画
  const input = useRef({ buttons: new PointerButtons(), wheel: new WheelAccumulator(), focus: new FocusState() }).current;
  /** 远程指针现在的样子；画面缩放变了时按新的大小重画光标 */
  const pointerRef = useRef<RdpPointer>({ kind: 'default' });
  const cursorFactor = useRef(1);
  const remoteRef = useRef(remote);
  remoteRef.current = remote;

  const [notice, setNotice] = useState<{ text: string; seq: number } | null>(null);
  const showNotice = useCallback((text: string) => setNotice((n) => ({ text, seq: (n?.seq ?? 0) + 1 })), []);
  useEffect(() => {
    if (!notice) return;
    const t = setTimeout(() => setNotice(null), NOTICE_MS);
    return () => clearTimeout(t);
  }, [notice]);

  const applyCursor = useCallback(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const p = pointerRef.current;
    let css = 'default';
    if (p.kind === 'hidden') css = 'none';
    else if (p.kind === 'bitmap') {
      const box = cursorBox(p, cursorFactor.current);
      const url = box ? pointerImage(p, box) : null;
      if (box && url) css = `url("${url}") ${box.hotX} ${box.hotY}, default`;
    }
    canvas.style.cursor = css;
  }, []);

  // 挂到控制器上：它补一整幅画面和指针，之后有更新就画。切到别的标签时摘下（控制器松开所有键）
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!ctl || !canvas) return;
    const g = canvas.getContext('2d', { alpha: false });
    const audio = rdpAudioFor(session.id);
    const api: RdpViewApi = {
      frame(x, y, w, h, rgba) {
        const n = w * h * 4;
        if (!g || w <= 0 || h <= 0 || rgba.length < n) return;
        g.putImageData(new ImageData(rgba.length === n ? rgba : rgba.subarray(0, n), w, h), x, y);
      },
      resized(width, height) {
        if (canvas.width !== width) canvas.width = width;
        if (canvas.height !== height) canvas.height = height;
        setRemote((r) => (r.width === width && r.height === height ? r : { width, height }));
      },
      pointer(p) {
        pointerRef.current = p;
        applyCursor();
      },
      audio(pcm, rate, channels) {
        audio.push(pcm, rate, channels);
      },
      writeClipboard: (text) => writeLocalClipboard(text, clipboard),
      typeTextError(kind) {
        showNotice(TYPE_TEXT_ERRORS[kind]);
      },
      focus() {
        canvas.focus({ preventScroll: true });
      },
    };
    ctl.setView(api);
    // 连接时本机剪贴板里的内容当作基准，不推过去
    if (ctl.rdpSettings.clipboard) void readLocalClipboard(clipboard).then((t) => ctl.localClipboard(t));
    // 同终端：密码框这类模态窗开着时不抢焦点，模态窗关掉后由 focusActive 还回来
    if (!hasOpenModal()) canvas.focus({ preventScroll: true });
    return () => {
      ctl.setView(null);
      input.buttons.reset();
      input.wheel.reset();
      input.focus.lose();
      // 标签关掉了（控制器已经不在）：声音也停掉
      if (manager.rdp(session.id) === null) releaseRdpAudio(session.id);
    };
  }, [ctl, manager, clipboard, session.id, input, applyCursor, showNotice]);

  // 画面区域的大小：跟随窗口大小时按它请求远程分辨率（控制器防抖），第一次量到时开始连接
  useLayoutEffect(() => {
    const el = viewRef.current;
    if (!el) return;
    const measure = () => {
      const width = el.clientWidth;
      const height = el.clientHeight;
      setView((v) => (v.width === width && v.height === height ? v : { width, height }));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  useEffect(() => {
    if (!ctl || !(view.width > 0 && view.height > 0)) return;
    ctl.start(deviceSize(view, dpr));
  }, [ctl, view, dpr]);

  // 光标跟着画面一起缩放
  useEffect(() => {
    const factor = layout.scale / dpr;
    if (Math.abs(factor - cursorFactor.current) < 1e-6) return;
    cursorFactor.current = factor;
    applyCursor();
  }, [layout.scale, dpr, applyCursor]);

  // 重新连上：新会话也要同步一次锁定键
  const connected = session.status === 'connected';
  useEffect(() => {
    if (connected) input.focus.syncAgain();
  }, [connected, input]);

  /** 画面失去焦点、窗口失活、页面藏到后台：松开所有键和鼠标键，只做一次 */
  const releaseAll = useCallback(() => {
    input.buttons.reset();
    if (input.focus.lose()) ctl?.releaseAll();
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

  /** 得到焦点后的第一个输入事件之前，先把本机锁定键的状态告诉 Windows */
  const syncLocks = useCallback(
    (e: { getModifierState(key: string): boolean }) => {
      if (ctl?.connected && input.focus.active && input.focus.takeSync()) ctl.input([lockSync(e, isMac)]);
    },
    [ctl, input],
  );

  /** 指针在远程画面上的像素（只读 ref，不随重画变） */
  const remotePoint = useCallback((e: { clientX: number; clientY: number }) => {
    const canvas = canvasRef.current;
    const r = canvas ? canvas.getBoundingClientRect() : { left: 0, top: 0, width: 0, height: 0 };
    return toRemotePoint(e.clientX, e.clientY, r, remoteRef.current);
  }, []);

  const onKey = (e: KeyboardEvent<HTMLCanvasElement>) => {
    if (!ctl) return;
    const n = e.nativeEvent;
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
    // 发给了 Windows 的键不再交给浏览器（Tab 不切焦点，浏览器自己的快捷键不生效）；应用自己的快捷键照常往上走
    if (sent) {
      e.preventDefault();
      e.stopPropagation();
    }
  };

  const onMouseDown = (e: MouseEvent<HTMLCanvasElement>) => {
    // 不选中文字、中键不出自动滚动；焦点自己给
    e.preventDefault();
    e.currentTarget.focus({ preventScroll: true });
    // 浏览器要求先有用户操作才能出声：第一次单击画面时开始播放
    if (ctl) rdpAudioFor(session.id).unlock(ctl.rdpSettings.audio === 'local');
    if (!ctl?.connected) return;
    syncLocks(e.nativeEvent);
    const p = remotePoint(e);
    ctl.input([...input.buttons.move(p), ...input.buttons.down(e.button, p)]);
  };
  const onMouseUp = (e: MouseEvent<HTMLCanvasElement>) => {
    // 后退、前进键不让浏览器翻页
    if (e.button === 3 || e.button === 4) e.preventDefault();
    if (!ctl?.connected) return;
    const p = remotePoint(e);
    ctl.input([...input.buttons.move(p), ...input.buttons.up(e.button, p)]);
  };
  const onMouseMove = (e: MouseEvent<HTMLCanvasElement>) => {
    if (!ctl?.connected) return;
    ctl.input(input.buttons.move(remotePoint(e)));
  };
  /** 按着键拖出画面：在离开的地方补发松开，Windows 那边不会以为一直按着 */
  const onMouseLeave = (e: MouseEvent<HTMLCanvasElement>) => {
    const events = input.buttons.leave(remotePoint(e));
    if (events.length > 0 && ctl?.connected) ctl.input(events);
  };

  // 滚轮要能 preventDefault，React 的 onWheel 是被动监听，自己挂
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !ctl) return;
    const onWheel = (e: WheelEvent) => {
      e.preventDefault();
      if (!ctl.connected) return;
      syncLocks(e);
      const steps = input.wheel.take(e);
      if (steps.length === 0) return;
      const { x, y } = remotePoint(e);
      ctl.input(steps.map((s): RdpInputEvent => ({ t: 'wheel', dx: s.dx, dy: s.dy, x, y })));
    };
    canvas.addEventListener('wheel', onWheel, { passive: false });
    return () => canvas.removeEventListener('wheel', onWheel);
  }, [ctl, input, syncLocks, remotePoint]);

  const typeClipboard = async () => {
    if (!ctl) return;
    const text = await readLocalClipboard(clipboard);
    if (text === null) showNotice(CLIPBOARD_UNREADABLE);
    else {
      const err = ctl.typeText(text);
      if (err) showNotice(TYPE_TEXT_ERRORS[err]);
    }
    canvasRef.current?.focus({ preventScroll: true });
  };

  if (!ctl) return null;
  return (
    <section className={`rdp-section${fullscreen ? ' rdp-section--fullscreen' : ''}`}>
      <div ref={viewRef} className={`rdp-view${layout.scroll ? ' rdp-view--scroll' : ''}`}>
        <canvas
          ref={canvasRef}
          className={`rdp-canvas${layout.pixelated ? ' rdp-canvas--crisp' : ''}${rdpDimmed(session) ? ' rdp-canvas--dim' : ''}`}
          // 还没有画面时大小为 0（不用 visibility 藏：藏起来就拿不到焦点）
          style={{ width: layout.width, height: layout.height, left: layout.left, top: layout.top }}
          tabIndex={0}
          role="application"
          aria-label={`远程桌面 ${session.name}`}
          onFocus={() => {
            input.focus.gain();
            // 本机复制的文字：回到画面时读一次，变了才推给 Windows（控制器判断）
            if (ctl.rdpSettings.clipboard) void readLocalClipboard(clipboard).then((t) => ctl.localClipboard(t));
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
        status={session.status}
        display={display}
        viewWidth={view.width}
        topInset={fullscreen && isMac ? MAC_MENU_BAR : 0}
        fullscreen={fullscreen}
        onDisplay={(mode) => ctl.setDisplay(mode)}
        onCtrlAltDel={() => ctl.sendCtrlAltDel()}
        onTypeText={() => void typeClipboard()}
        onToggleFullscreen={onToggleFullscreen}
        onDisconnect={() => manager.disconnect(session.id)}
        onReconnect={onReconnect}
        onEditConnection={onEditConnection}
        onDone={() => canvasRef.current?.focus({ preventScroll: true })}
      />
      <RdpOverlay
        session={session}
        onReconnect={onReconnect}
        onCancelRetry={() => ctl.cancelReconnect()}
        onRetryNow={() => ctl.reconnectNow()}
      />
      {notice && (
        <div key={notice.seq} className="rdp-notice" role="status">
          {notice.text}
        </div>
      )}
    </section>
  );
}
