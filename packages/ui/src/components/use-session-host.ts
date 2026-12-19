// 主窗口（App.tsx）和小窗（session-window/SessionWindowApp.tsx）共用的会话界面钩子，从 App 原样搬出来（docs/specs/tab-windows.md）：
// 终端外观、会话要问人的几种弹框、重连、全屏、远程桌面标签的两项操作。只管「这个窗口里的会话」，不碰标签栏、云同步、AI 控制器

import { useCallback, useEffect, useMemo, useRef, useState, type CSSProperties } from 'react';
import { askServerPassword, describeTarget, resolveAuth } from '../core/connect';
import { getServer, hostsStore, type ServerRecord } from '../core/hosts-store';
import type { KeyLibrary } from '../core/key-library';
import { onModalsClosed } from '../core/modal-stack';
import { TYPE_TEXT_ERRORS } from '../core/rdp/controller';
import type { OpenSessionOptions, SessionInfo, SessionManager, TerminalLook } from '../core/session-manager';
import { useEffectiveScheme, type Scheme } from '../core/settings';
import { useStore } from '../core/store';
import {
  resolveScheme,
  tabNeedsEdge,
  terminalAppearance,
  terminalBgImage,
  terminalFontStack,
  toXtermTheme,
  type ResolvedScheme,
} from '../core/terminal-appearance';
import type { AuthConfig, SshBackend } from '../types';
import type { useDialogs } from './common/Dialogs';
import { readLocalClipboard } from './rdp/local-clipboard';

export type Dialogs = ReturnType<typeof useDialogs>;

/** 界面现在的底色，新开的独立窗口先铺上它，深色模式下不会先白一下（见 WindowLink.open） */
export function contentColor(): string | undefined {
  const app = document.querySelector('.app');
  const value = app ? getComputedStyle(app).getPropertyValue('--content').trim() : '';
  return /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
}

/** 按连接清单里的一条记录开会话的参数；远程桌面带上协议和远程桌面设置 */
export function sessionOptions(server: ServerRecord, auth: AuthConfig): OpenSessionOptions {
  const base = { serverId: server.id, name: server.name, host: server.host, port: server.port, user: server.user, auth };
  return server.proto === 'rdp' ? { ...base, proto: 'rdp', rdp: server.rdp } : base;
}

/**
 * 终端外观：配色（跟界面深浅色）、字号；style 是挂在 .app 上的变量：终端区底色（也是选中会话标签的底色）、前景色，
 * 以及选中标签上文字和「AI」徽标的颜色
 */
export function useTerminalLook(): { look: TerminalLook; resolved: ResolvedScheme; scheme: Scheme; style: CSSProperties } {
  const scheme = useEffectiveScheme();
  const appearance = useStore(terminalAppearance);
  const bgImage = useStore(terminalBgImage);

  const resolved = useMemo(() => resolveScheme(appearance, scheme), [appearance, scheme]);
  const look = useMemo<TerminalLook>(
    () => ({
      theme: toXtermTheme(resolved, !!bgImage),
      fontSize: appearance.fontSize,
      fontFamily: terminalFontStack(appearance.fontFamily),
      isLight: resolved.isLight,
    }),
    [resolved, bgImage, appearance.fontSize, appearance.fontFamily],
  );

  // 终端配色暴露成变量：终端区底色（也是选中会话标签的底色）、前景色
  const style = {
    '--t-bg': resolved.bg,
    '--t-fg': resolved.fg,
    // 选中标签的背景跟终端底色走，文字要和它有对比，而不是和界面深浅色走
    '--tab-on-fg': resolved.isLight ? '#1D1D1F' : '#ECECEE',
    '--tab-on-dim': resolved.isLight ? '#5C5C63' : '#A3A3AA',
    '--tab-on-edge': tabNeedsEdge(resolved.bg, scheme) ? 'var(--strip-sep)' : undefined,
    // 选中标签上的「AI」徽标同理按终端底色取 base.css 里浅色 / 深色的那组 --group-0（styles/ai.css）
    '--tab-on-ai': resolved.isLight ? '#8944ab' : '#bf5af2',
    '--tab-on-ai-fg': resolved.isLight ? '#ffffff' : '#1c1c1e',
  } as CSSProperties;

  return { look, resolved, scheme, style };
}

/** 会话连接时要问人的弹框（主机密钥、远程桌面证书、远程桌面重新登录、旧加密算法、密码、二次验证）都在本窗口弹；模态窗全部关掉后焦点还给当前终端 */
export function useSessionPrompts(manager: SessionManager, backend: SshBackend, dialogs: Dialogs): void {
  useEffect(() => manager.setHostKeyPrompt((problem) => dialogs.hostKey(problem)), [manager, dialogs]);
  useEffect(() => manager.setRdpCertPrompt((question) => dialogs.rdpCert(question)), [manager, dialogs]);
  useEffect(() => manager.setRdpLoginPrompt((question) => dialogs.rdpLogin(question)), [manager, dialogs]);
  // 服务器只支持旧加密算法时的确认框（docs/specs/legacy-algorithms.md）
  useEffect(() => manager.setLegacyPrompt((question) => dialogs.legacyAlgorithms(question)), [manager, dialogs]);
  useEffect(() => manager.setPasswordPrompt((target) => askServerPassword(target, backend.secrets, dialogs)), [manager, backend, dialogs]);
  useEffect(
    () => manager.setKeyboardInteractivePrompt((target, request, signal) => dialogs.keyboardInteractive({ where: describeTarget(target), request, signal })),
    [manager, dialogs],
  );
  // 模态窗开着时新显示的终端不抢焦点（core/modal-stack.ts）；全部关掉后焦点没处去了，就还给当前终端
  useEffect(
    () =>
      onModalsClosed(() => {
        const el = document.activeElement;
        if (!el || el === document.body) manager.focusActive();
      }),
    [manager],
  );
}

/**
 * 重连：按连接管理器里的最新设置连（用齿轮改过的这时生效）；记录已经删了就照上次的连。
 * restart：连着的先断开再连（标签右键菜单的「重新连接」），认证信息凑齐了才断，取消选私钥时连接照旧。
 * 断线后在终端里按回车键也走这里（和点命令栏的闪电一样）
 */
export function useReconnect(
  manager: SessionManager,
  backend: SshBackend,
  dialogs: Dialogs,
  keyLibrary: KeyLibrary,
): (s: SessionInfo, restart?: boolean) => Promise<void> {
  const reconnect = useCallback(
    async (s: SessionInfo, restart = false) => {
      const server = getServer(hostsStore.get(), s.serverId);
      if (!server || server.deletedAt) {
        if (restart) manager.disconnect(s.id);
        return manager.reconnect(s.id);
      }
      const auth = await resolveAuth(server, backend.secrets, dialogs, keyLibrary);
      if (!auth) return;
      if (restart) manager.disconnect(s.id);
      manager.reconnect(s.id, sessionOptions(server, auth));
    },
    [backend, manager, dialogs, keyLibrary],
  );
  // 断线后在终端里按回车键：和点命令栏的闪电一样走上面的重连
  useEffect(() => manager.setReconnectRequest(reconnect), [manager, reconnect]);
  return reconnect;
}

/** 窗口全屏（远程桌面工具栏的「全屏」、全屏快捷键，按键见 core/platform.ts 的 fullscreenLabel）。平台不支持全屏时 toggle 为 null */
export function useFullscreen(backend: SshBackend): { fullscreen: boolean; toggle: (() => void) | null } {
  const [fullscreen, setFullscreen] = useState(false);
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;
  useEffect(() => {
    let alive = true;
    void backend
      .isFullscreen?.()
      .then((on) => alive && setFullscreen(on))
      .catch(() => {});
    const off = backend.onFullscreenChange?.((on) => setFullscreen(on));
    return () => {
      alive = false;
      off?.();
    };
  }, [backend]);
  const toggle = useMemo(
    () => (backend.setFullscreen ? () => void backend.setFullscreen?.(!fullscreenRef.current).catch(() => {}) : null),
    [backend],
  );
  return { fullscreen, toggle };
}

/**
 * 远程桌面标签的「发送 Ctrl+Alt+Del」「以键盘方式输入剪贴板文字」（右键菜单、菜单栏）：先切到这个标签再做，焦点回到画面。
 * 输入剪贴板文字时读本机剪贴板，交给控制器逐字输入；剪贴板读不到、没有文字、超过 1000 个字符时弹框说明
 * （工具栏上的同一按钮在画面里提示）
 */
export function useRdpActions(
  manager: SessionManager,
  dialogs: Dialogs,
): { sendCtrlAltDel: (sessionId: string) => void; typeClipboard: (sessionId: string) => Promise<void> } {
  const sendCtrlAltDel = useCallback(
    (sessionId: string) => {
      manager.activate(sessionId);
      manager.rdp(sessionId)?.sendCtrlAltDel();
      manager.focus(sessionId);
    },
    [manager],
  );
  const typeClipboard = useCallback(
    async (sessionId: string) => {
      const ctl = manager.rdp(sessionId);
      if (!ctl) return;
      manager.activate(sessionId);
      const text = await readLocalClipboard(manager.clipboard);
      let problem: string | null = '无法读取剪贴板';
      if (text !== null) {
        const err = ctl.typeText(text);
        problem = err ? TYPE_TEXT_ERRORS[err] : null;
      }
      if (problem) await dialogs.alert('以键盘方式输入剪贴板文字', problem);
      else manager.focus(sessionId);
    },
    [manager, dialogs],
  );
  return { sendCtrlAltDel, typeClipboard };
}
