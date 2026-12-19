import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import '@xterm/xterm/css/xterm.css';
import '../../styles/base.css';
import '../../styles/app.css';
import '../../styles/sidebar.css';
import '../../styles/terminal.css';
import '../../styles/panels.css';
import '../../styles/commands.css';
import '../../styles/manager.css';
import '../../styles/ai.css';
import '../../styles/rdp.css';
import '../../styles/stream.css';
import '../../styles/session-window.css';
import { menuIsId, menuOwnsKey, menuState, type MenuId } from '../../core/app-menu';
import { getServer, hostsStore, type ServerRecord } from '../../core/hosts-store';
import { KeyLibrary } from '../../core/key-library';
import { closeTopModal, hasOpenModal } from '../../core/modal-stack';
import { dragRegion, isAppShortcut, isClearTerminalKey, isFullscreenKey, tabKeyAction } from '../../core/platform';
import { SessionManager, type OpenSessionOptions } from '../../core/session-manager';
import { NO_SESSION_TEXT, SessionWindow, sessionWindowTitle, whenShown, type Notice, type WindowPresence } from '../../core/session-window';
import { appearanceClass, appearanceMode, bottomPanelOpen } from '../../core/settings';
import { useStore } from '../../core/store';
import type { SessionWindowHost, SshBackend } from '../../types';
import { AiBadge } from '../ai/AiBadge';
import { DialogsProvider, useDialogs } from '../common/Dialogs';
import { TooltipLayer } from '../common/Tooltip';
import { RemoteEditContext, type RemoteEditApi } from '../editor/remote-edit-context';
import { EditConnectionDialog, type EditPage } from '../manager/EditConnectionDialog';
import type { BottomTab } from '../panels/BottomPanels';
import { FileDragReceiver } from '../panels/FileDragReceiver';
import { RdpView } from '../rdp/RdpView';
import { MODE_OPTIONS } from '../stream/stream-text';
import { SessionView } from '../SessionView';
import { MonitorSidebar } from '../sidebar/MonitorSidebar';
import { SidebarToggle } from '../sidebar/SidebarToggle';
import { StatusBar } from '../StatusBar';
import { contentColor, useFullscreen, useRdpActions, useReconnect, useSessionPrompts, useTerminalLook } from '../use-session-host';

export interface SessionWindowAppProps {
  backend: SshBackend;
  host: SessionWindowHost;
  /** 系统窗口按钮叠在界面左上角时占的宽度（桌面端 Mac 的红绿灯）：标题栏、展开的状态栏顶部要让开 */
  windowButtonsInset?: number;
  /** 网页预览用：不取包，直接开这个会话 */
  preview?: OpenSessionOptions;
}

/**
 * 只放一个会话的独立窗口（小窗，docs/specs/tab-windows.md）：顶上一条标题栏（「连接名（地址）」、「放回主窗口」），
 * 下面是完整的会话界面。终端会话：终端、文件区、状态条，左侧状态栏默认收起；远程桌面：画面和藏起来的工具栏。
 * 逻辑在 core/session-window.ts
 */
/** 小窗里的「标准 | 高性能」：「高性能」不可选 */
const WINDOW_MODE = {
  value: 'standard' as const,
  options: MODE_OPTIONS.map((o) => (o.id === 'performance' ? { ...o, disabled: true, tip: '会话小窗中无法使用高性能模式，请将该标签移回主窗口' } : o)),
  onChange: () => {},
};

export function SessionWindowApp(props: SessionWindowAppProps) {
  const mode = useStore(appearanceMode);
  return (
    <div className={`app-root ${appearanceClass(mode)}`}>
      <DialogsProvider pickKeyFile={props.backend.pickPrivateKeyFile}>
        <SessionWindowInner {...props} />
      </DialogsProvider>
      <TooltipLayer />
    </div>
  );
}

/** 本页面亮没亮、窗口有没有焦点：藏着的备用小窗等亮出来、拖出中的小窗等松手后得到焦点，才开始计等包的时间（whenShown） */
const pagePresence: WindowPresence = {
  visible: () => document.visibilityState === 'visible',
  focused: () => document.hasFocus(),
  watch: (handler) => {
    document.addEventListener('visibilitychange', handler);
    window.addEventListener('focus', handler);
    return () => {
      document.removeEventListener('visibilitychange', handler);
      window.removeEventListener('focus', handler);
    };
  },
};

const whenVisible = (fn: () => void) => whenShown(pagePresence, fn);

function SessionWindowInner({ backend, host, windowButtonsInset, preview }: SessionWindowAppProps) {
  const mode = useStore(appearanceMode);
  const { look, scheme, style } = useTerminalLook();
  const dialogs = useDialogs();
  const lookRef = useRef(look);
  lookRef.current = look;

  // 小窗里不能用高性能模式：视频画在主窗口的原生图层上（docs/specs/high-performance-v2.md）。工具栏上照样显示切换，
  // 「高性能」不可选并写明原因；高性能模式下的标签也不能移进小窗（core/session-move.ts 的 MOVE_BLOCK_TEXT.stream）
  const manager = useMemo(() => new SessionManager(backend, lookRef.current, { stream: false }), [backend]);
  const keyLibrary = useMemo(() => KeyLibrary.of(backend), [backend]);
  const win = useMemo(() => new SessionWindow(manager, host, { whenVisible }), [manager, host]);
  useEffect(() => manager.applyLook(look), [manager, look]);
  // 主机密钥、证书、密码、二次验证都在本窗口弹
  useSessionPrompts(manager, backend, dialogs);
  const reconnect = useReconnect(manager, backend, dialogs, keyLibrary);
  const { fullscreen, toggle: toggleFullscreen } = useFullscreen(backend);
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;
  const { sendCtrlAltDel, typeClipboard } = useRdpActions(manager, dialogs);

  // 取包、接上会话（只做一次）；接上后替会话答复主窗口，AI 的确认框在本窗口弹
  useEffect(() => win.start(preview), [win, preview]);
  const { phase, first } = useSyncExternalStore(win.subscribe, win.getSnapshot);
  useEffect(() => (first === null ? undefined : win.serve((request, signal) => dialogs.aiConfirm(request, signal))), [win, first, dialogs]);
  // 文件区双击文件：请主窗口的编辑器打开（预览里没有主窗口，不能编辑）
  const remoteEdit = useMemo<RemoteEditApi | null>(() => (preview ? null : { open: (_id, path) => win.openInEditor(path) }), [win, preview]);

  const { tabs } = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const tab = tabs.find((t) => !t.info && t.session) ?? null;
  // 放回主窗口途中，会话打好包从本窗口拿掉之前照常显示
  const session = tab?.session ?? null;
  const ssh = session?.kind === 'ssh' ? session : null;
  const monitor = manager.getMonitor(ssh?.id ?? null);
  /** 全屏的远程桌面只留画面 */
  const immersive = fullscreen && session?.kind === 'rdp';

  // 左侧状态栏：只有终端会话有，开关只管本窗口，默认收起
  const [sidebar, setSidebar] = useState(false);
  const sidebarShown = sidebar && !!ssh;
  const [lookOpen, setLookOpen] = useState(false);
  const [bottomTab, setBottomTab] = useState<BottomTab>('files');
  const bottomOpen = useStore(bottomPanelOpen);
  /** 搜索框开着时是第几次打开（快捷键每按一次加一，用来重新选中输入框），关着为 null */
  const [findSeq, setFindSeq] = useState<number | null>(null);
  const openFind = useCallback(() => setFindSeq((n) => (n ?? 0) + 1), []);
  const [editing, setEditing] = useState<ServerRecord | null>(null);
  /** 连接设置先显示哪一页：状态栏旧算法说明框里的「连接设置…」直接到「高级」页 */
  const [editPage, setEditPage] = useState<EditPage | undefined>();
  const hosts = useStore(hostsStore);
  const savedServer = getServer(hosts, session?.serverId);
  const editableServer = savedServer && !savedServer.deletedAt ? savedServer : null;

  /** 连接管理器照常能开，在那里连的服务器开在主窗口 */
  const openManager = useCallback(() => void backend.managerWindow?.open(contentColor()).catch(() => {}), [backend]);

  /** 清空终端内容，焦点回到终端；远程桌面、全屏程序开着时不做 */
  const clearTerminal = useCallback(() => {
    const s = win.tab()?.session;
    if (!s || s.kind !== 'ssh') return;
    manager.clearTerminal(s.id);
    manager.focus(s.id);
  }, [win, manager]);

  const putBack = useCallback(
    async (slot: number | null) => {
      const notice = await win.putBack(slot);
      if (notice) await dialogs.alert(notice.title, notice.message);
    },
    [win, dialogs],
  );

  const askClose = useCallback((n: Notice) => dialogs.confirm({ ...n, okText: '关闭' }), [dialogs]);
  /** 快捷键、菜单的「关闭窗口」：和点红点一样先问，确定后关掉 */
  const requestClose = useCallback(async () => {
    if (await win.confirmClose(askClose)) host.close();
  }, [win, host, askClose]);
  // 点红点：先问；确定后关掉会话再放行
  useEffect(() => host.onCloseRequested(() => win.confirmClose(askClose)), [host, win, askClose]);
  // 拖到主窗口的标签栏上松手：放回去（插在指着的位置，放回去是单独的标签）
  useEffect(() => host.onDrop((slot) => void putBack(slot)), [host, putBack]);

  // 快捷键（按键见 core/platform.ts）：关闭窗口、搜索、清空终端内容、全屏、连接管理器。小窗里没有别的标签，新标签页、切标签、复制会话不做事
  useEffect(() => {
    const hasMenu = !!backend.menu;
    const onKey = (e: KeyboardEvent) => {
      // 菜单栏上配了同一个键、且菜单和网页都会收到时，交给菜单栏（同主窗口，core/app-menu.ts 的 MENU_KEY_ROUTING）
      if (menuOwnsKey(e, hasMenu)) return;
      const tabKey = tabKeyAction(e);
      // 模态窗开着时不作用于后面的会话：关闭键关掉最上面的模态窗（和按 Esc 一样），其余几个不做事
      if (hasOpenModal()) {
        if (isAppShortcut(e, 'w')) {
          e.preventDefault();
          closeTopModal();
        } else if (isAppShortcut(e, 'o') || isAppShortcut(e, 't') || isAppShortcut(e, 'f') || isClearTerminalKey(e) || tabKey) {
          e.preventDefault();
        }
        return;
      }
      const s = win.tab()?.session ?? null;
      /** 远程桌面：搜索、清空终端内容、复制会话这几个键交给 Windows（core/rdp/keys.ts） */
      const onRdp = s?.kind === 'rdp';
      if (isFullscreenKey(e) && toggleFullscreen && (onRdp || fullscreenRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        toggleFullscreen();
        return;
      }
      if (isClearTerminalKey(e)) {
        if (s && !onRdp) {
          // 不再交给终端（xterm 不看 preventDefault）
          e.preventDefault();
          e.stopPropagation();
          clearTerminal();
        }
        return;
      }
      if (tabKey && !(tabKey.kind === 'duplicate' && onRdp)) {
        // 和主窗口一样不交给终端（xterm 不看 preventDefault）
        e.preventDefault();
        e.stopPropagation();
        return;
      }
      if (isAppShortcut(e, 'o')) {
        e.preventDefault();
        openManager();
      } else if (isAppShortcut(e, 't')) {
        e.preventDefault();
      } else if (isAppShortcut(e, 'w')) {
        e.preventDefault();
        void requestClose();
      } else if (isAppShortcut(e, 'f')) {
        if (s && !onRdp) {
          e.preventDefault();
          openFind();
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [backend, win, toggleFullscreen, clearTerminal, openManager, requestClose, openFind]);

  // 菜单栏（桌面端）：报本窗口各项的状态，单击了哪项就做哪项
  const menuJson = JSON.stringify(
    menuState({
      role: 'session',
      tab,
      fullscreen,
      sidebarOpen: sidebarShown,
      bottomOpen,
      appearance: mode,
      hasWindows: false,
      aiAvailable: false,
      backupAvailable: false,
      editable: !!editableServer,
    }),
  );
  useEffect(() => backend.menu?.setState(JSON.parse(menuJson)), [backend, menuJson]);
  const onMenu = useRef<(id: MenuId) => void>(() => {});
  onMenu.current = (id) => {
    if (id === 'close') {
      if (hasOpenModal()) closeTopModal();
      else if (phase === 'empty' || phase === 'waiting') host.close();
      else void requestClose();
      return;
    }
    if (id === 'appearance-system' || id === 'appearance-light' || id === 'appearance-dark') {
      appearanceMode.set(id === 'appearance-system' ? 'system' : id === 'appearance-light' ? 'light' : 'dark');
      return;
    }
    // 模态窗开着时其余各项不作用于后面的会话（同快捷键）
    if (hasOpenModal()) return;
    if (id === 'manager') return openManager();
    if (id === 'fullscreen') return toggleFullscreen?.();
    if (!session) return;
    switch (id) {
      case 'put-back':
        return void putBack(null);
      case 'find':
        if (ssh) openFind();
        return;
      case 'clear':
        return clearTerminal();
      case 'reconnect':
        return void reconnect(session, true);
      case 'disconnect':
        return manager.disconnect(session.id);
      case 'edit-connection':
        if (editableServer) setEditing(editableServer);
        return;
      case 'ctrl-alt-del':
        return sendCtrlAltDel(session.id);
      case 'type-clipboard':
        return void typeClipboard(session.id);
      case 'sidebar':
        if (ssh) setSidebar((open) => !open);
        return;
      case 'bottom':
        if (ssh) bottomPanelOpen.set((open) => !open);
        return;
      case 'look':
        if (ssh) setLookOpen((open) => !open);
        return;
      default:
        // 新标签页、复制会话、移到新窗口、切标签、云同步、AI 接入、导入导出：小窗里不可用
        return;
    }
  };
  useEffect(() => backend.menu?.onAction((id) => menuIsId(id) && onMenu.current(id)), [backend]);

  const title = session ? sessionWindowTitle(session) : '';

  return (
    <RemoteEditContext.Provider value={remoteEdit}>
      <div className={`app swin ${appearanceClass(mode)}`} style={style}>
        {sidebarShown && (
          <MonitorSidebar session={ssh} monitor={monitor} onToggleSidebar={() => setSidebar(false)} leadingInset={windowButtonsInset} />
        )}
        <div className="app__main">
          {!immersive && (
            <header className="swin-bar" {...dragRegion}>
              <div className="swin-bar__side" style={sidebarShown ? undefined : { paddingLeft: windowButtonsInset }} {...dragRegion}>
                {ssh && !sidebarShown && <SidebarToggle onToggle={() => setSidebar(true)} />}
              </div>
              <div className="swin-bar__title" title={title || undefined} {...dragRegion}>
                {session?.ai && <AiBadge />}
                <span className="swin-bar__name" {...dragRegion}>
                  {title}
                </span>
              </div>
              <div className="swin-bar__side swin-bar__side--end" {...dragRegion}>
                {session && (
                  <button type="button" className="btn swin-bar__back" disabled={phase !== 'ready'} onClick={() => void putBack(null)}>
                    放回主窗口
                  </button>
                )}
              </div>
            </header>
          )}
          {session?.kind === 'rdp' ? (
            <RdpView
              key={session.id}
              manager={manager}
              session={session}
              fullscreen={fullscreen}
              onToggleFullscreen={toggleFullscreen}
              onReconnect={() => void reconnect(session)}
              onEditConnection={editableServer ? () => setEditing(editableServer) : null}
              mode={backend.stream ? WINDOW_MODE : undefined}
            />
          ) : ssh ? (
            <>
              <SessionView
                manager={manager}
                session={ssh}
                backend={backend}
                scheme={scheme}
                lookOpen={lookOpen}
                onToggleLook={() => setLookOpen((o) => !o)}
                bottomTab={bottomTab}
                onBottomTab={setBottomTab}
                findSeq={findSeq}
                onToggleFind={() => (findSeq === null ? openFind() : setFindSeq(null))}
                onOpenFind={openFind}
                onReconnect={() => void reconnect(ssh)}
                onEditConnection={editableServer ? () => setEditing(editableServer) : null}
              />
              {/* 停止 AI 使用：去掉 AI 标志，主窗口的 AI 控制器看到后作废确认、记「停止使用」 */}
              <StatusBar
                session={ssh}
                monitor={monitor}
                rates={ssh ? (manager.rdp(ssh.id)?.rates ?? null) : null}
                onStopAi={(id) => win.stopAi(id)}
                onEditConnection={
                  editableServer
                    ? () => {
                        setEditPage('advanced');
                        setEditing(editableServer);
                      }
                    : null
                }
              />
            </>
          ) : phase === 'empty' ? (
            <div className="swin-empty">
              <p className="swin-empty__text">{NO_SESSION_TEXT}</p>
              <button type="button" className="btn" onClick={() => host.close()}>
                关闭窗口
              </button>
            </div>
          ) : (
            <div className="swin-empty" {...dragRegion}>
              {phase === 'moving' && <p className="swin-empty__text muted">正在放回主窗口…</p>}
            </div>
          )}
        </div>
        {/* 别的窗口拖来的文件（服务器之间复制）；远程桌面的窗口不能放 */}
        <FileDragReceiver fileDrag={backend.fileDrag} refuse={session?.kind === 'rdp'} />
        {editing && (
          <EditConnectionDialog
            backend={backend}
            target={{ mode: 'edit', server: editing }}
            initialPage={editPage}
            onClose={() => {
              setEditing(null);
              setEditPage(undefined);
            }}
            onSaved={() => {}}
          />
        )}
      </div>
    </RemoteEditContext.Provider>
  );
}

export default SessionWindowApp;
