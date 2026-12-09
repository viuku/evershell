import { lazy, Suspense, useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type CSSProperties } from 'react';
import '@xterm/xterm/css/xterm.css';
import './styles/base.css';
import './styles/app.css';
import './styles/sidebar.css';
import './styles/terminal.css';
import './styles/panels.css';
import './styles/commands.css';
import './styles/newtab.css';
import './styles/manager.css';
import './styles/monitor.css';
import './styles/sync.css';
import './styles/ai.css';
import './styles/rdp.css';
import { AiAccessDialog } from './components/ai/AiAccessDialog';
import { DialogsProvider, useDialogs } from './components/common/Dialogs';
import { TooltipLayer } from './components/common/Tooltip';
import type { MenuItem } from './components/common/Menu';
import { RemoteEditContext } from './components/editor/remote-edit-context';
import { ConnectionManager } from './components/manager/ConnectionManager';
import { InfoTabView } from './components/monitor/InfoTabView';
import { readLocalClipboard } from './components/rdp/local-clipboard';
import { RdpView } from './components/rdp/RdpView';
import { EditConnectionDialog } from './components/manager/EditConnectionDialog';
import { NewTabPage } from './components/newtab/NewTabPage';
import type { BottomTab } from './components/panels/BottomPanels';
import { SessionView } from './components/SessionView';
import { MonitorSidebar } from './components/sidebar/MonitorSidebar';
import { StatusBar } from './components/StatusBar';
import { SyncDialog } from './components/sync/SyncDialog';
import { TabBar } from './components/TabBar';
import { createAiChannel } from './core/ai-channel';
import { askServerPassword, describeTarget, resolveAuth } from './core/connect';
import { KeyLibrary, migrateServerKeys } from './core/key-library';
import {
  getServer,
  hostsStore,
  migrateKeepAliveDefault,
  purgeExpiredTrash,
  touchServerConnected,
  TRASH_PURGE_INTERVAL_MS,
  type ServerRecord,
} from './core/hosts-store';
import { exportConnections } from './core/importers/export';
import { parentPath } from './core/paths';
import { ManagerLink } from './core/manager-link';
import { AiChannelAccess, AiWindowLink } from './core/ai-link';
import { closeTopModal, hasOpenModal, onModalsClosed } from './core/modal-stack';
import { localChannelPair, RemoteEdit } from './core/remote-edit';
import { pushRecent } from './core/recents-store';
import { TYPE_TEXT_ERRORS } from './core/rdp/controller';
import { SessionManager, type OpenSessionOptions, type SessionInfo, type TerminalLook } from './core/session-manager';
import {
  duplicateSessionLabel,
  isAppShortcut,
  isClearTerminalKey,
  isFullscreenKey,
  shortcutLabel,
  tabKeyAction,
  terminalMenuLabels,
} from './core/platform';
import { closeConfirm, numberedTab, relativeTab, tabsToClose, type CloseScope } from './core/tab-list';
import { appearanceClass, appearanceMode, sidebarOpen, useEffectiveScheme } from './core/settings';
import { onStorageWriteFailure, type StorageFailureKind } from './core/storage';
import { useStore } from './core/store';
import { startSync, syncUnavailableReason } from './core/sync';
import { resolveScheme, tabNeedsEdge, terminalAppearance, terminalBgImage, toXtermTheme } from './core/terminal-appearance';
import type { AuthConfig, SshBackend } from './types';

// 编辑器（CodeMirror）按需加载，不拖慢启动
const FloatingEditor = lazy(() => import('./components/editor/FloatingEditor'));

/** 本地存储写不进去时弹框的正文；占空间最多的通常是终端背景图片，有的话提示先清除 */
function storageFailureText(kind: StorageFailureKind, hasBgImage: boolean): string {
  if (kind === 'unavailable') return '本机存储不可用，最近的修改尚未保存，重启后将丢失。';
  return hasBgImage
    ? '本机存储空间不足，最近的修改尚未保存，重启后将丢失。请在「终端外观」中清除背景图片后重试。'
    : '本机存储空间不足，最近的修改尚未保存，重启后将丢失。';
}

/** 界面现在的底色，新开的独立窗口先铺上它，深色模式下不会先白一下（见 WindowLink.open） */
function contentColor(): string | undefined {
  const app = document.querySelector('.app');
  const value = app ? getComputedStyle(app).getPropertyValue('--content').trim() : '';
  return /^#[0-9a-f]{6}$/i.test(value) ? value : undefined;
}

/** 按连接清单里的一条记录开会话的参数；远程桌面带上协议和远程桌面设置 */
function sessionOptions(server: ServerRecord, auth: AuthConfig): OpenSessionOptions {
  const base = { serverId: server.id, name: server.name, host: server.host, port: server.port, user: server.user, auth };
  return server.proto === 'rdp' ? { ...base, proto: 'rdp', rdp: server.rdp } : base;
}

export interface AppProps {
  backend: SshBackend;
  /** ≡ 菜单末尾追加的项（网页端放“中转设置…”） */
  menuExtras?: MenuItem[];
  /** 系统窗口按钮叠在界面左上角时占的宽度（桌面端 Mac 的红绿灯）；状态栏顶部、状态栏收起后的标签栏都要让开 */
  windowButtonsInset?: number;
}

export function App(props: AppProps) {
  const mode = useStore(appearanceMode);
  // 询问密码等小对话框渲染在 .app 旁边，主题变量和字体要放在它们共同的外层
  return (
    <div className={`app-root ${appearanceClass(mode)}`}>
      <DialogsProvider pickKeyFile={props.backend.pickPrivateKeyFile}>
        <AppInner {...props} />
      </DialogsProvider>
      <TooltipLayer />
    </div>
  );
}

function AppInner({ backend, menuExtras, windowButtonsInset }: AppProps) {
  const mode = useStore(appearanceMode);
  const scheme = useEffectiveScheme();
  const appearance = useStore(terminalAppearance);
  const bgImage = useStore(terminalBgImage);
  const sidebar = useStore(sidebarOpen);
  const dialogs = useDialogs();

  const resolved = useMemo(() => resolveScheme(appearance, scheme), [appearance, scheme]);
  const look = useMemo<TerminalLook>(
    () => ({ theme: toXtermTheme(resolved, !!bgImage), fontSize: appearance.fontSize, isLight: resolved.isLight }),
    [resolved, bgImage, appearance.fontSize],
  );
  const lookRef = useRef(look);
  lookRef.current = look;

  const manager = useMemo(() => new SessionManager(backend, lookRef.current), [backend]);
  const keyLibrary = useMemo(() => KeyLibrary.of(backend), [backend]);
  // 以前跟着服务器存的私钥搬进私钥库（docs/specs/key-library.md），只在主窗口跑
  useEffect(() => void migrateServerKeys(keyLibrary, backend.secrets), [keyLibrary, backend]);
  // 心跳默认值 30 → 15 秒，已保存的旧默认值一并改（core/hosts-store.ts），每台设备只跑一次
  useEffect(() => void migrateKeepAliveDefault(), []);
  // 回收站里满 30 天的服务器：删掉它保存的密码、私钥（docs/handbook/data.md）。连接管理器打开时也会跑，重复跑没关系
  useEffect(() => {
    const run = () => void purgeExpiredTrash(backend.secrets).catch(() => {});
    run();
    const timer = setInterval(run, TRASH_PURGE_INTERVAL_MS);
    return () => clearInterval(timer);
  }, [backend]);
  useEffect(() => manager.applyLook(look), [manager, look]);
  useEffect(() => manager.setHostKeyPrompt((problem) => dialogs.hostKey(problem)), [manager, dialogs]);
  useEffect(() => manager.setRdpCertPrompt((question) => dialogs.rdpCert(question)), [manager, dialogs]);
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
  // 本地存储写不进去时说一声：没写进去的修改只在内存里，重启后就没了。同一种失败只说一次
  useEffect(() => {
    const told = new Set<string>();
    return onStorageWriteFailure((f) => {
      if (told.has(f.kind)) return;
      told.add(f.kind);
      void dialogs.alert('无法保存设置', storageFailureText(f.kind, terminalBgImage.get() !== null));
    });
  }, [dialogs]);
  // 云同步只在主窗口跑（docs/specs/sync.md），其他窗口改的数据经 store-sync 传过来
  useEffect(() => startSync(backend), [backend]);
  const [syncOpen, setSyncOpen] = useState(false);
  const openSync = () => {
    const reason = syncUnavailableReason();
    if (reason) void dialogs.alert('云同步', reason);
    else setSyncOpen(true);
  };

  // 远程文件编辑：桌面端开独立的编辑窗口，网页端浮在主窗口里（两头用一对内存里的消息口）
  const editorPorts = useMemo(() => (backend.editorWindow ? null : localChannelPair()), [backend]);
  const [floatingEditor, setFloatingEditor] = useState(false);
  const remoteEdit = useMemo(
    () =>
      new RemoteEdit(
        backend.editorWindow ?? editorPorts![0],
        (sid) => {
          const c = manager.connected(sid);
          return c ? { session: c.session, host: `${c.info.user}@${c.info.name}` } : null;
        },
        () => (backend.editorWindow ? backend.editorWindow.open(contentColor()) : setFloatingEditor(true)),
        (sid, path) => manager.getFiles(sid)?.refreshIfShowing(parentPath(path) ?? '/'),
        manager,
      ),
    [backend, manager, editorPorts],
  );
  useEffect(() => remoteEdit.start(), [remoteEdit]);
  // 启动时默认打开一个新标签页
  useEffect(() => {
    if (manager.getSnapshot().tabs.length === 0) manager.openNewTab();
  }, [manager]);

  const { tabs, activeId, groups } = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const active = tabs.find((t) => t.id === activeId) ?? null;
  // 信息页也带着所属的会话：状态栏、底部状态条照常显示这台服务器
  const session = active?.session ?? null;
  const monitor = manager.getMonitor(session?.id ?? null);
  /** 选中的是远程桌面标签 */
  const activeRdp = !!session && !active?.info && session.kind === 'rdp';

  // 窗口全屏（远程桌面工具栏的「全屏」、⌃⌘F / F11）。全屏时选中远程桌面标签就只留画面，标签栏、状态栏、侧栏都收起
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
  const toggleFullscreen = useMemo(
    () => (backend.setFullscreen ? () => void backend.setFullscreen?.(!fullscreenRef.current).catch(() => {}) : null),
    [backend],
  );
  const immersive = fullscreen && activeRdp;
  /** 远程桌面标签右键菜单的「全屏」：先切到这个标签再全屏；已经全屏时退出 */
  const toggleFullscreenOf = useMemo(
    () =>
      toggleFullscreen
        ? (sessionId: string) => {
            if (!fullscreenRef.current) manager.activate(sessionId);
            toggleFullscreen();
          }
        : null,
    [manager, toggleFullscreen],
  );
  /** 远程桌面标签右键菜单的「发送 Ctrl+Alt+Del」：切到这个标签再发，焦点回到画面 */
  const sendCtrlAltDel = useCallback(
    (sessionId: string) => {
      manager.activate(sessionId);
      manager.rdp(sessionId)?.sendCtrlAltDel();
      manager.focus(sessionId);
    },
    [manager],
  );
  /**
   * 远程桌面标签右键菜单的「以键盘方式输入剪贴板文字」：切到这个标签，读本机剪贴板，交给控制器逐字输入。
   * 剪贴板读不到、没有文字、超过 1000 个字符时弹框说明（工具栏上的同一按钮在画面里提示）
   */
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

  const [managerOpen, setManagerOpen] = useState(false);
  const [managerImport, setManagerImport] = useState(false);
  const [lookOpen, setLookOpen] = useState(false);
  const [bottomTab, setBottomTab] = useState<BottomTab>('files');
  /** 搜索框开在哪个标签上；seq 每按一次快捷键加一，用来重新选中输入框 */
  const [find, setFind] = useState<{ id: string; seq: number } | null>(null);
  const [editing, setEditing] = useState<ServerRecord | null>(null);
  const [aiOpen, setAiOpen] = useState(false);
  const hosts = useStore(hostsStore);
  const savedServer = getServer(hosts, session?.serverId);
  const editableServer = savedServer && !savedServer.deletedAt ? savedServer : null;

  // 左侧状态栏：远程桌面没有监控数据，切到远程桌面标签时收起，切回终端标签照用户的设置（sidebarOpen）。
  // 在远程桌面标签上单击标签栏的开关可以临时展开，只对这个标签有效，不改用户的设置
  const [rdpSidebarFor, setRdpSidebarFor] = useState<string | null>(null);
  const sidebarShown = !immersive && (activeRdp ? rdpSidebarFor === activeId : sidebar);
  const showSidebar = () => (activeRdp ? setRdpSidebarFor(activeId) : sidebarOpen.set(true));
  const hideSidebar = () => (activeRdp ? setRdpSidebarFor(null) : sidebarOpen.set(false));

  /** 远程桌面标签右键菜单「编辑连接…」：连接管理器里还有这条（没删除）时可用 */
  const canEditConnection = useCallback(
    (s: SessionInfo) => {
      const server = getServer(hosts, s.serverId);
      return !!server && !server.deletedAt;
    },
    [hosts],
  );
  const editConnectionOf = useCallback(
    (sessionId: string) => {
      const s = manager.getSnapshot().tabs.find((t) => !t.info && t.session?.id === sessionId)?.session;
      const server = getServer(hostsStore.get(), s?.serverId);
      if (server && !server.deletedAt) setEditing(server);
    },
    [manager],
  );

  /** 连接一台服务器：凑齐认证信息，开一个会话标签（当前是新标签页则原地替换） */
  const connectServer = useCallback(
    async (server: ServerRecord) => {
      const auth = await resolveAuth(server, backend.secrets, dialogs, keyLibrary);
      if (!auth) return;
      const snap = manager.getSnapshot();
      const current = snap.tabs.find((t) => t.id === snap.activeId);
      manager.openSession(sessionOptions(server, auth), current && current.session === null ? current.id : null);
      pushRecent(server.id);
      touchServerConnected(server.id);
    },
    [backend, manager, dialogs, keyLibrary],
  );

  // 桌面端的连接管理器是独立窗口：它让连哪台，就在这里连；网页端照旧是弹窗
  const managerLink = useMemo(
    () =>
      backend.managerWindow
        ? new ManagerLink(backend.managerWindow, async (id) => {
            let server = getServer(hostsStore.get(), id);
            // 刚在管理器里新建的，同步通知可能还没到，直接从硬盘上读一遍
            if (!server) {
              hostsStore.reload();
              server = getServer(hostsStore.get(), id);
            }
            if (server && !server.deletedAt) await connectServer(server);
          })
        : null,
    [backend, connectServer],
  );
  useEffect(() => managerLink?.start(), [managerLink]);

  // 点主窗口的关闭按钮先问一句（照 FinalShell）；连着会话的话说清会断开
  const askingClose = useRef(false);
  useEffect(
    () =>
      backend.onCloseRequested?.(async () => {
        if (askingClose.current) return false;
        askingClose.current = true;
        try {
          const n = manager.connectedCount();
          return await dialogs.confirm({
            title: '关闭窗口',
            message: n > 0 ? `确定要关闭窗口吗？当前连接的 ${n} 个会话将断开。` : '确定要关闭窗口吗？',
            okText: '关闭',
          });
        } finally {
          askingClose.current = false;
        }
      }),
    [backend, manager, dialogs],
  );
  // 主窗口画好后，在后台把连接管理器窗口先建好藏着，点开时直接亮出来（新建窗口要等它加载）
  useEffect(() => {
    const preload = backend.managerWindow?.preload;
    if (!preload) return;
    const timer = setTimeout(() => preload(contentColor()), 1500);
    return () => clearTimeout(timer);
  }, [backend]);
  /** 打开连接管理器；importing：直接进导入 */
  const openManager = useCallback(
    (importing = false) => {
      if (managerLink) {
        void managerLink.open(importing, contentColor());
        return;
      }
      setManagerImport(importing);
      setManagerOpen(true);
    },
    [managerLink],
  );

  /**
   * 重连：按连接管理器里的最新设置连（用齿轮改过的这时生效）；记录已经删了就照上次的连。
   * restart：连着的先断开再连（标签右键菜单的「重新连接」），认证信息凑齐了才断，取消选私钥时连接照旧
   */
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

  // AI 接入（docs/specs/ai-channel.md）：只在主窗口建控制器；平台不支持（网页端）时为 null，界面不显示任何入口。
  // 认证信息和手动连接一样凑（resolveAuth）：没存密码、没选私钥照常弹框问坐在电脑前的人
  const ai = useMemo(
    () => createAiChannel(backend, manager, (server) => resolveAuth(server, backend.secrets, dialogs, keyLibrary)),
    [backend, manager, dialogs, keyLibrary],
  );
  useEffect(() => ai?.start(), [ai]);
  useEffect(() => ai?.setConfirmPrompt((request, signal) => dialogs.aiConfirm(request, signal)), [ai, dialogs]);
  const stopAi = useMemo(() => (ai ? (sessionId: string) => ai.stopAi(sessionId) : undefined), [ai]);
  // 「AI 接入」的界面：桌面端是独立窗口，开关、勾选发消息回来由这里的控制器做（core/ai-link.ts）；网页端是弹窗
  const aiAccess = useMemo(() => (ai ? new AiChannelAccess(ai) : null), [ai]);
  useEffect(() => aiAccess?.start(), [aiAccess]);
  const aiWindow = useMemo(
    () => (aiAccess && backend.aiWindow ? new AiWindowLink(backend.aiWindow, aiAccess) : null),
    [aiAccess, backend],
  );
  useEffect(() => aiWindow?.start(), [aiWindow]);
  const openAiAccess = useCallback(() => {
    // 独立窗口开不出来时退回主窗口里的弹窗
    if (aiWindow) void aiWindow.open(contentColor()).catch(() => setAiOpen(true));
    else setAiOpen(true);
  }, [aiWindow]);

  const openFind = useCallback((id: string) => setFind((f) => ({ id, seq: (f?.seq ?? 0) + 1 })), []);

  /**
   * 关掉几个标签。其中有连着的会话、或编辑器里有这些会话没保存的文件时，先问一次（文字见 core/tab-list.ts 的 closeConfirm）：
   * 关掉会话后，没保存的文件要重新连上那台服务器才能存回去。keep：要关的里面有选中的标签时，改选它（右键单击的那个）
   */
  const closeTabs = useCallback(
    async (ids: readonly string[], keep: string | null = null) => {
      const sessions = manager
        .getSnapshot()
        .tabs.filter((t) => ids.includes(t.id) && !t.info)
        .flatMap((t) => (t.session ? [t.session] : []));
      const ask = closeConfirm(
        sessions.map((s) => ({ name: s.name, connected: s.status === 'connected', unsaved: remoteEdit.unsavedIn(s.id) })),
      );
      if (ask && !(await dialogs.confirm({ ...ask, okText: '关闭' }))) return;
      // 编辑器里这些会话打开的文件改按服务器找连接，同一台服务器重新连上就能接着保存
      for (const s of sessions) remoteEdit.releaseSession(s, manager);
      // 先选中留下的那个，免得一个个关的时候选中跳到别处、把别的收起的组展开
      const activeId = manager.getSnapshot().activeId;
      if (keep && activeId && ids.includes(activeId)) manager.activate(keep);
      for (const id of ids) manager.closeTab(id);
    },
    [manager, dialogs, remoteEdit],
  );
  const closeTab = useCallback((id: string) => closeTabs([id]), [closeTabs]);
  /** 右键菜单的「关闭其他标签」「关闭右侧标签」 */
  const closeTabsFrom = useCallback(
    (id: string, scope: CloseScope) => void closeTabs(tabsToClose(manager.getSnapshot().tabs, id, scope), id),
    [manager, closeTabs],
  );

  /**
   * 复制会话：在原标签右边新开一个标签，再连一次同一台服务器。保存过的服务器照连接管理器里的设置重新凑认证信息
   * （没存密码照常问）；快速连接、服务器已删除的照这个标签现有的连接参数
   */
  const duplicateSession = useCallback(
    async (sessionId: string) => {
      const s = manager.getSnapshot().tabs.find((t) => !t.info && t.session?.id === sessionId)?.session;
      if (!s) return;
      const server = getServer(hostsStore.get(), s.serverId);
      if (!server || server.deletedAt) {
        manager.duplicateSession(s.id);
        return;
      }
      const auth = await resolveAuth(server, backend.secrets, dialogs, keyLibrary);
      if (!auth) return;
      manager.duplicateSession(s.id, sessionOptions(server, auth));
      pushRecent(server.id);
      touchServerConnected(server.id);
    },
    [backend, manager, dialogs, keyLibrary],
  );
  /** 选中的是会话标签（不是信息页、新标签页）时它的会话 id：≡ 菜单的「复制当前会话」、快捷键用 */
  const activeSessionTab = active && !active.info ? (active.session?.id ?? null) : null;

  /** 清空当前会话的终端内容（≡ 菜单、快捷键），焦点回到终端 */
  const clearActiveTerminal = useCallback(() => {
    const { tabs, activeId } = manager.getSnapshot();
    const tab = tabs.find((t) => t.id === activeId);
    if (!tab?.session || tab.info) return;
    manager.clearTerminal(tab.session.id);
    manager.focus(tab.session.id);
  }, [manager]);

  // 快捷键：连接管理器、新标签页、关闭标签、搜索、切标签、复制会话、清空终端内容，按键见 core/platform.ts
  // （浏览器里 ⌘T、⌘W、⌘ 数字这些可能被浏览器自己接管）
  // ⌘W 问“确定要关闭吗”还没答时，连按的那几下不再问一遍（确认框弹出来之前就按了第二下）
  const closingByKey = useRef(false);
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      // 浮动编辑器里的 ⌘W、⌘F 归编辑器
      if ((e.target as HTMLElement | null)?.closest?.('.ed-float')) return;
      const tabKey = tabKeyAction(e);
      // 模态窗开着时不作用于后面的标签：⌘W 关掉最上面的模态窗（和按 Esc 一样），其余几个不做事
      if (hasOpenModal()) {
        if (isAppShortcut(e, 'w')) {
          e.preventDefault();
          closeTopModal();
        } else if (isAppShortcut(e, 'o') || isAppShortcut(e, 't') || isAppShortcut(e, 'f') || isClearTerminalKey(e) || tabKey) {
          e.preventDefault();
        }
        return;
      }
      const snap = manager.getSnapshot();
      const current = snap.tabs.find((t) => t.id === snap.activeId);
      /** 选中的是远程桌面：搜索、清空终端内容、复制会话这几个键交给 Windows（core/rdp/keys.ts） */
      const onRdp = !!current?.session && !current.info && current.session.kind === 'rdp';
      // 全屏：远程桌面标签上，或者已经全屏时（切到别的标签后也能退出）
      if (isFullscreenKey(e) && toggleFullscreen && (onRdp || fullscreenRef.current)) {
        e.preventDefault();
        e.stopPropagation();
        toggleFullscreen();
        return;
      }
      if (isClearTerminalKey(e)) {
        const { tabs, activeId } = manager.getSnapshot();
        const tab = tabs.find((t) => t.id === activeId);
        if (tab?.session && !tab.info && !onRdp) {
          // 不再交给终端（xterm 不看 preventDefault）
          e.preventDefault();
          e.stopPropagation();
          clearActiveTerminal();
        }
        return;
      }
      if (tabKey && !(tabKey.kind === 'duplicate' && onRdp)) {
        // 不再交给终端：xterm 不看 preventDefault，Ctrl+3、Ctrl+Tab 这些会照样发给服务器
        e.preventDefault();
        e.stopPropagation();
        const { tabs, activeId, groups } = manager.getSnapshot();
        if (tabKey.kind === 'duplicate') {
          const tab = tabs.find((t) => t.id === activeId);
          if (tab?.session && !tab.info) void duplicateSession(tab.session.id);
          return;
        }
        const id = tabKey.kind === 'nth' ? numberedTab(tabs, groups, tabKey.n) : relativeTab(tabs, groups, activeId, tabKey.kind === 'next' ? 1 : -1);
        if (id) manager.activate(id);
        return;
      }
      if (isAppShortcut(e, 'o')) {
        e.preventDefault();
        openManager();
      } else if (isAppShortcut(e, 't')) {
        e.preventDefault();
        manager.openNewTab();
      } else if (isAppShortcut(e, 'w')) {
        const id = manager.getSnapshot().activeId;
        if (id) {
          e.preventDefault();
          if (closingByKey.current) return;
          closingByKey.current = true;
          void closeTab(id).finally(() => {
            closingByKey.current = false;
          });
        }
      } else if (isAppShortcut(e, 'f')) {
        const { tabs, activeId } = manager.getSnapshot();
        const tab = tabs.find((t) => t.id === activeId);
        if (activeId && tab?.session && !tab.info && !onRdp) {
          e.preventDefault();
          openFind(activeId);
        }
      }
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, [manager, closeTab, openFind, openManager, duplicateSession, clearActiveTerminal, toggleFullscreen]);

  const menuItems: MenuItem[] = [
    { label: '连接管理器…', hint: shortcutLabel('o'), onSelect: () => openManager() },
    { label: '新标签页', hint: shortcutLabel('t'), onSelect: () => manager.openNewTab() },
    {
      label: '复制当前会话',
      hint: duplicateSessionLabel(),
      // 远程桌面没有复制会话（同一个 Windows 账号再开一个连接会把前一个挤下线）
      disabled: !activeSessionTab || activeRdp,
      onSelect: () => {
        if (activeSessionTab) void duplicateSession(activeSessionTab);
      },
    },
    { type: 'separator' },
    {
      label: '清空终端内容',
      hint: terminalMenuLabels().clear,
      // 全屏程序（vim、htop 等）开着时不能清；远程桌面没有终端
      disabled: !activeSessionTab || activeRdp || !!active?.session?.altScreen,
      onSelect: clearActiveTerminal,
    },
    { type: 'separator' },
    {
      label: '导入连接…',
      onSelect: () => openManager(true),
    },
    {
      label: '导出连接…',
      onSelect: () => {
        void exportConnections(hostsStore.get(), null, (name, bytes) => backend.saveFile(name, bytes))
          .then((where) =>
            dialogs.alert('导出连接', where ? `已导出至 ${where}（不含密码和私钥）` : '暂无可导出的连接'),
          )
          .catch((e: unknown) => dialogs.alert('导出失败', e instanceof Error ? e.message : String(e)));
      },
    },
    { label: '云同步…', onSelect: openSync },
    ...(ai ? [{ label: 'AI 接入…', onSelect: openAiAccess } as MenuItem] : []),
    { type: 'separator' },
    { type: 'label', label: '外观' },
    { label: '跟随系统', checked: mode === 'system', onSelect: () => appearanceMode.set('system') },
    { label: '浅色', checked: mode === 'light', onSelect: () => appearanceMode.set('light') },
    { label: '深色', checked: mode === 'dark', onSelect: () => appearanceMode.set('dark') },
    ...(menuExtras && menuExtras.length > 0 ? [{ type: 'separator' } as MenuItem, ...menuExtras] : []),
  ];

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

  return (
    <RemoteEditContext.Provider value={remoteEdit}>
      <div className={`app ${appearanceClass(mode)}`} style={style}>
        {sidebarShown && (
          <MonitorSidebar
            // 远程桌面没有监控数据，临时展开时按没有会话显示（系统信息、进程这些入口不可用）
            session={activeRdp ? null : session}
            monitor={activeRdp ? null : monitor}
            onToggleSidebar={hideSidebar}
            onOpenInfo={(kind) => session && manager.openInfo(session.id, kind)}
            onOpenSync={openSync}
            leadingInset={windowButtonsInset}
          />
        )}
        <div className="app__main">
          {!immersive && (
            <TabBar
              tabs={tabs}
              activeId={activeId}
              groups={groups}
              onSelect={(id) => manager.activate(id)}
              onClose={(id) => void closeTab(id)}
              onCloseTabs={closeTabsFrom}
              onDuplicate={(id) => void duplicateSession(id)}
              onReconnect={(id) => {
                const s = tabs.find((t) => !t.info && t.session?.id === id)?.session;
                if (s) void reconnect(s, true);
              }}
              onStopAi={stopAi}
              onSendCtrlAltDel={sendCtrlAltDel}
              onTypeClipboard={(id) => void typeClipboard(id)}
              onEditConnection={editConnectionOf}
              canEditConnection={canEditConnection}
              onToggleFullscreen={toggleFullscreenOf}
              fullscreen={fullscreen}
              onToggleGroup={(id) => manager.toggleGroup(id)}
              onNewTab={() => manager.openNewTab()}
              onOpenManager={() => openManager()}
              onShowSidebar={sidebarShown ? undefined : showSidebar}
              menuItems={menuItems}
              leadingInset={sidebarShown ? undefined : windowButtonsInset}
            />
          )}
          {active?.info && session ? (
            <InfoTabView
              key={active.id}
              kind={active.info}
              manager={manager}
              session={session}
              monitor={monitor}
              onReconnect={() => void reconnect(session)}
            />
          ) : session && activeRdp ? (
            <RdpView
              key={session.id}
              manager={manager}
              session={session}
              fullscreen={fullscreen}
              onToggleFullscreen={toggleFullscreen}
              onReconnect={() => void reconnect(session)}
              onEditConnection={editableServer ? () => setEditing(editableServer) : null}
            />
          ) : session ? (
            <SessionView
              manager={manager}
              session={session}
              backend={backend}
              scheme={scheme}
              lookOpen={lookOpen}
              onToggleLook={() => setLookOpen((o) => !o)}
              bottomTab={bottomTab}
              onBottomTab={setBottomTab}
              findSeq={find?.id === session.id ? find.seq : null}
              onToggleFind={() => (find?.id === session.id ? setFind(null) : openFind(session.id))}
              onOpenFind={() => openFind(session.id)}
              onReconnect={() => void reconnect(session)}
              onEditConnection={editableServer ? () => setEditing(editableServer) : null}
            />
          ) : (
            <NewTabPage onConnect={(s) => void connectServer(s)} onOpenManager={() => openManager()} />
          )}
          {!immersive && <StatusBar session={session} monitor={monitor} onStopAi={stopAi} />}
        </div>
        {managerOpen && (
          <ConnectionManager
            backend={backend}
            openImport={managerImport}
            onClose={() => {
              setManagerOpen(false);
              setManagerImport(false);
            }}
            onConnect={connectServer}
          />
        )}
        {editing && (
          <EditConnectionDialog backend={backend} target={{ mode: 'edit', server: editing }} onClose={() => setEditing(null)} onSaved={() => {}} />
        )}
        {syncOpen && <SyncDialog onClose={() => setSyncOpen(false)} />}
        {aiOpen && aiAccess && <AiAccessDialog access={aiAccess} onClose={() => setAiOpen(false)} />}
        {floatingEditor && editorPorts && (
          <Suspense fallback={null}>
            <FloatingEditor port={editorPorts[1]} onClosed={() => setFloatingEditor(false)} />
          </Suspense>
        )}
      </div>
    </RemoteEditContext.Provider>
  );
}
