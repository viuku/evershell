import { lazy, Suspense, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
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
import './styles/stream.css';
import { AiAccessDialog } from './components/ai/AiAccessDialog';
import { DialogsProvider, useDialogs } from './components/common/Dialogs';
import { TooltipLayer } from './components/common/Tooltip';
import { ContextMenu, type ContextMenuState, type MenuItem } from './components/common/Menu';
import { RemoteEditContext, type RemoteEditApi } from './components/editor/remote-edit-context';
import { ConnectionManager } from './components/manager/ConnectionManager';
import { InfoTabView } from './components/monitor/InfoTabView';
import { RemoteTab } from './components/stream/RemoteTab';
import { EditConnectionDialog, type EditPage } from './components/manager/EditConnectionDialog';
import { NewTabPage } from './components/newtab/NewTabPage';
import type { BottomTab } from './components/panels/BottomPanels';
import { FileDragReceiver } from './components/panels/FileDragReceiver';
import { SessionView } from './components/SessionView';
import { SplitView } from './components/SplitView';
import { MonitorSidebar } from './components/sidebar/MonitorSidebar';
import { StatusBar } from './components/StatusBar';
import { SyncDialog } from './components/sync/SyncDialog';
import { BackupDialog } from './components/backup/BackupDialog';
import { TabBar } from './components/TabBar';
import { contentColor, sessionOptions, useFullscreen, useRdpActions, useReconnect, useSessionPrompts, useTerminalLook } from './components/use-session-host';
import { createAiChannel } from './core/ai-channel';
import { menuIsId, menuOwnsKey, menuState, type MenuId } from './core/app-menu';
import { resolveAuth } from './core/connect';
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
import { closeTopModal, hasOpenModal, onModalsChange } from './core/modal-stack';
import { localChannelPair, RemoteEdit } from './core/remote-edit';
import { pushRecent } from './core/recents-store';
import { SessionManager, type SessionInfo, type TabPair } from './core/session-manager';
import { splitMenu, type SplitAction } from './core/split-view';
import { decodePack, encodePack, mainCloseMessage, MOVE_BLOCK_TEXT } from './core/session-move';
import { SessionRegistry } from './core/session-registry';
import { sessionWindowTitle } from './core/session-window';
import {
  duplicateSessionLabel,
  isAppShortcut,
  isClearTerminalKey,
  isFullscreenKey,
  shortcutLabel,
  tabKeyAction,
  terminalMenuLabels,
} from './core/platform';
import type { TabDropLayout, TabTearHost } from './core/tab-drag';
import { closeConfirm, numberedTab, relativeTab, tabsToClose, type CloseScope } from './core/tab-list';
import { appearanceClass, appearanceMode, bottomPanelOpen, sidebarOpen } from './core/settings';
import { onStorageWriteFailure, type StorageFailureKind } from './core/storage';
import { useStore } from './core/store';
import { startSync, syncUnavailableReason } from './core/sync';
import { terminalBgImage } from './core/terminal-appearance';
import type { SshBackend, TearOff } from './types';

// 编辑器（CodeMirror）按需加载，不拖慢启动
/** 没有并排时的 pairs，免得每次画都是新数组 */
const NO_PAIRS: readonly TabPair[] = [];
/** 「连接其他服务器…」并排：这么久之内从连接管理器连上的服务器放到右边，过了就当没这回事（桌面端的连接管理器是独立窗口，不知道它什么时候关） */
const PAIR_PENDING_MS = 2 * 60_000;
/** 并排列表大约多宽：从命令栏按钮打开时让它的右边和按钮对齐（ContextMenu 再把它挪回窗口里） */
const SPLIT_MENU_WIDTH = 220;

const FloatingEditor = lazy(() => import('./components/editor/FloatingEditor'));

const errorText = (err: unknown) => (err instanceof Error ? err.message : String(err));

/** 本地存储写不进去时弹框的正文；占空间最多的通常是终端背景图片，有的话提示先清除 */
function storageFailureText(kind: StorageFailureKind, hasBgImage: boolean): string {
  if (kind === 'unavailable') return '本机存储不可用，最近的修改尚未保存，重启后将丢失。';
  return hasBgImage
    ? '本机存储空间不足，最近的修改尚未保存，重启后将丢失。请在「终端外观」中清除背景图片后重试。'
    : '本机存储空间不足，最近的修改尚未保存，重启后将丢失。';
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
  const { look, scheme, style } = useTerminalLook();
  const sidebar = useStore(sidebarOpen);
  const dialogs = useDialogs();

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
  // 主机密钥、证书、密码、二次验证的弹框；模态窗关掉后焦点还给终端（components/use-session-host.ts）
  useSessionPrompts(manager, backend, dialogs);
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
  const [backupOpen, setBackupOpen] = useState(false);
  const openSync = () => {
    const reason = syncUnavailableReason();
    if (reason) void dialogs.alert('云同步', reason);
    else setSyncOpen(true);
  };

  /** 把主窗口切到前面（AI 的确认框、会话放回主窗口后）；只有桌面端有 */
  const focusMain = useMemo(() => (backend.aiChannel ? () => backend.aiChannel!.focusMain() : undefined), [backend]);

  // 会话总表（docs/specs/tab-windows.md）：AI 控制器和编辑器经它找会话，会话移到小窗、再放回来，编号都不变；
  // 会话在小窗里时，AI 的调用由它转给那个小窗。标签栏、菜单仍直接用 manager。没有小窗的平台（网页端）它只是原样转给 manager
  const remoteEditRef = useRef<RemoteEdit | null>(null);
  const registry = useMemo(
    () =>
      new SessionRegistry(manager, {
        windows: backend.windows ?? null,
        fileAccess: backend.fileAccess ? (ref) => backend.fileAccess!(ref) : null,
        remoteEdit: () => remoteEditRef.current,
        focusMain,
      }),
    [backend, manager, focusMain],
  );
  useEffect(() => registry.start(), [registry]);

  // 远程文件编辑：桌面端开独立的编辑窗口，网页端浮在主窗口里（两头用一对内存里的消息口）。
  // 按总表的稳定编号找会话：会话移到小窗后，已经打开的文件照常能保存
  const editorPorts = useMemo(() => (backend.editorWindow ? null : localChannelPair()), [backend]);
  const [floatingEditor, setFloatingEditor] = useState(false);
  const remoteEdit = useMemo(
    () =>
      new RemoteEdit(
        backend.editorWindow ?? editorPorts![0],
        (sid) => registry.files(sid),
        () => (backend.editorWindow ? backend.editorWindow.open(contentColor()) : setFloatingEditor(true)),
        (sid, path) => registry.refreshFiles(sid, parentPath(path) ?? '/'),
        registry,
      ),
    [backend, registry, editorPorts],
  );
  remoteEditRef.current = remoteEdit;
  useEffect(() => remoteEdit.start(), [remoteEdit]);
  /** 文件区双击文件：本窗口的标签编号换成总表的稳定编号再交给编辑器 */
  const remoteEditApi = useMemo<RemoteEditApi>(
    () => ({ open: (sessionId, path, onProgress) => remoteEdit.open(registry.stableId(sessionId), path, onProgress) }),
    [remoteEdit, registry],
  );
  // 启动时默认打开一个新标签页
  useEffect(() => {
    if (manager.getSnapshot().tabs.length === 0) manager.openNewTab();
  }, [manager]);

  const { tabs, activeId, groups, pairs = NO_PAIRS } = useSyncExternalStore(manager.subscribe, manager.getSnapshot);
  const active = tabs.find((t) => t.id === activeId) ?? null;
  /** 选中的标签在并排里（docs/specs/split-view.md）：两块一起显示 */
  const pair = active && !active.info ? (pairs.find((p) => p.left === active.id || p.right === active.id) ?? null) : null;
  const pairLeft = pair ? (tabs.find((t) => t.id === pair.left)?.session ?? null) : null;
  const pairRight = pair ? (tabs.find((t) => t.id === pair.right)?.session ?? null) : null;
  // 信息页也带着所属的会话：状态栏、底部状态条照常显示这台服务器
  const session = active?.session ?? null;
  const monitor = manager.getMonitor(session?.id ?? null);
  /** 选中的是远程桌面标签 */
  const activeRdp = !!session && !active?.info && session.kind === 'rdp';

  // 窗口全屏（远程桌面工具栏的「全屏」、⌃⌘F / F11）。全屏时选中远程桌面标签就只留画面，标签栏、状态栏、侧栏都收起
  const { fullscreen, toggle: toggleFullscreen } = useFullscreen(backend);
  const fullscreenRef = useRef(false);
  fullscreenRef.current = fullscreen;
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
  /** 远程桌面标签右键菜单的「发送 Ctrl+Alt+Del」「以键盘方式输入剪贴板文字」：切到这个标签再做（components/use-session-host.ts） */
  const { sendCtrlAltDel, typeClipboard } = useRdpActions(manager, dialogs);

  const [managerOpen, setManagerOpen] = useState(false);
  const [managerImport, setManagerImport] = useState(false);
  /** 外观面板开在哪个会话上；关着为 null。切到别的标签时跟过去，并排时留在打开它的那一块 */
  const [lookFor, setLookFor] = useState<string | null>(null);
  /** 底栏的「文件 / 命令」：并排时两块各切各的，按会话记；没切过的会话用最近一次的选择 */
  const [bottomTabs, setBottomTabs] = useState<{ last: BottomTab; by: Readonly<Record<string, BottomTab>> }>({ last: 'files', by: {} });
  const bottomTabOf = (id: string) => bottomTabs.by[id] ?? bottomTabs.last;
  const setBottomTabOf = useCallback(
    (id: string, tab: BottomTab) =>
      setBottomTabs((b) => {
        // 并排的另一块还没切过：先记下它现在显示的，免得跟着一起切
        const p = manager.pairOf(id);
        const partner = p ? (p.left === id ? p.right : p.left) : null;
        const keep = partner && b.by[partner] === undefined ? { [partner]: b.last } : {};
        return { last: tab, by: { ...b.by, ...keep, [id]: tab } };
      }),
    [manager],
  );
  /** 并排列表开在哪个标签上、在哪（命令栏按钮、标签右键「并排显示…」、菜单栏共用） */
  const [splitPicker, setSplitPicker] = useState<{ tabId: string; x: number; y: number; flipY?: number; up?: boolean } | null>(null);
  /** 列表刚因为按下按钮而关掉：同一下单击不再打开 */
  const splitClosedAt = useRef(0);
  /** 「连接其他服务器…」：连上的服务器放到哪个标签右边 */
  const pendingPair = useRef<{ left: string; at: number } | null>(null);
  /** 搜索框开在哪个标签上；seq 每按一次快捷键加一，用来重新选中输入框 */
  /** 搜索框开在哪些标签上（并排时两块各开各的）；值每按一次快捷键加一，用来重新选中输入框 */
  const [finds, setFinds] = useState<Readonly<Record<string, number>>>({});
  const closeFind = useCallback((id: string) => setFinds(({ [id]: _, ...rest }) => rest), []);
  // 外观面板跟着当前标签走（同以前）；并排时留在打开它的那一块
  const activeSid = active && !active.info ? (active.session?.id ?? null) : null;
  const pairIds = pair ? `${pair.left} ${pair.right}` : '';
  useEffect(() => {
    if (lookFor === null || activeSid === null || lookFor === activeSid) return;
    if (pairIds.split(' ').includes(lookFor)) return;
    setLookFor(activeSid);
  }, [lookFor, activeSid, pairIds]);
  // 并排时切换当前那块（单击另一半标签、切标签的快捷键、在那一块里按下）：键盘输入跟过去，免得打进另一台服务器。
  // 在按下的那一刻同步做，之后浏览器照常把焦点给按下的输入框
  useLayoutEffect(() => {
    if (pairIds && activeId && !hasOpenModal()) manager.focus(activeId);
  }, [manager, activeId, pairIds]);
  const [editing, setEditing] = useState<ServerRecord | null>(null);
  /** 连接设置先显示哪一页：状态栏旧算法说明框里的「连接设置…」直接到「高级」页 */
  const [editPage, setEditPage] = useState<EditPage | 'stream' | undefined>();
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
    async (server: ServerRecord, viaManager = false) => {
      // 并排列表里点了「连接其他服务器…」：只认之后从连接管理器发起的第一次连接，连上的放到那个标签右边（远程桌面不能并排，
      // pair 不做）。先取走标记再问密码：取消了、或者从新标签页连的，标记都不再留着
      const pending = viaManager ? pendingPair.current : null;
      if (viaManager) pendingPair.current = null;
      const auth = await resolveAuth(server, backend.secrets, dialogs, keyLibrary);
      if (!auth) return;
      const snap = manager.getSnapshot();
      const current = snap.tabs.find((t) => t.id === snap.activeId);
      const id = manager.openSession(sessionOptions(server, auth), current && current.session === null ? current.id : null);
      pushRecent(server.id);
      touchServerConnected(server.id);
      if (pending && Date.now() - pending.at < PAIR_PENDING_MS) manager.pair(pending.left, id);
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
            if (server && !server.deletedAt) await connectServer(server, true);
          })
        : null,
    [backend, connectServer],
  );
  useEffect(() => managerLink?.start(), [managerLink]);

  // 点主窗口的关闭按钮（菜单栏的「退出 EverShell」也走这里）先问一句（照 FinalShell）；连着会话的话说清会断开。
  // 有小窗时小窗一起关，小窗里连着的会话也算进去（core/session-move.ts 的 mainCloseMessage）
  const askingClose = useRef(false);
  useEffect(
    () =>
      backend.onCloseRequested?.(async () => {
        if (askingClose.current) return false;
        askingClose.current = true;
        try {
          const away = (await backend.windows?.stats().catch(() => null)) ?? { windows: 0, sessions: 0 };
          return await dialogs.confirm({
            title: '关闭窗口',
            message: mainCloseMessage(manager.connectedCount() + away.sessions, away.windows),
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
   * restart：连着的先断开再连（标签右键菜单的「重新连接」）。断线后在终端里按回车键也走这里（components/use-session-host.ts）
   */
  const reconnect = useReconnect(manager, backend, dialogs, keyLibrary);

  // AI 接入（docs/specs/ai-channel.md）：只在主窗口建控制器；平台不支持（网页端）时为 null，界面不显示任何入口。
  // 认证信息和手动连接一样凑（resolveAuth）：没存密码、没选私钥照常弹框问坐在电脑前的人
  // 控制器经会话总表找会话；确认框在会话所在的窗口弹（会话在小窗里就在小窗弹，否则照旧在主窗口）
  const ai = useMemo(
    () =>
      createAiChannel(backend, registry, (server) => resolveAuth(server, backend.secrets, dialogs, keyLibrary), {
        focusFor: (serverId) => registry.focusFor(serverId),
      }),
    [backend, registry, dialogs, keyLibrary],
  );
  useEffect(() => ai?.start(), [ai]);
  useEffect(
    () => ai?.setConfirmPrompt((request, signal) => registry.confirm(request, signal, (r, s) => dialogs.aiConfirm(r, s))),
    [ai, registry, dialogs],
  );
  const stopAi = useMemo(() => (ai ? (sessionId: string) => ai.stopAi(registry.stableId(sessionId)) : undefined), [ai, registry]);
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

  const openFind = useCallback((id: string) => setFinds((f) => ({ ...f, [id]: (f[id] ?? 0) + 1 })), []);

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
      // 编辑器按总表的稳定编号记文件（放回来的会话，本窗口的编号和它不同）
      const ask = closeConfirm(
        sessions.map((s) => ({
          name: s.name,
          connected: s.status === 'connected',
          unsaved: remoteEdit.unsavedIn(registry.stableId(s.id)),
        })),
      );
      if (ask && !(await dialogs.confirm({ ...ask, okText: '关闭' }))) return;
      // 编辑器里这些会话打开的文件改按服务器找连接，同一台服务器重新连上就能接着保存
      for (const s of sessions) remoteEdit.releaseSession({ ...s, id: registry.stableId(s.id) }, registry);
      // 先选中留下的那个，免得一个个关的时候选中跳到别处、把别的收起的组展开
      const activeId = manager.getSnapshot().activeId;
      if (keep && activeId && ids.includes(activeId)) manager.activate(keep);
      for (const id of ids) manager.closeTab(id);
    },
    [manager, dialogs, remoteEdit, registry],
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
    async (sessionId: string): Promise<string | null> => {
      const s = manager.getSnapshot().tabs.find((t) => !t.info && t.session?.id === sessionId)?.session;
      if (!s) return null;
      const server = getServer(hostsStore.get(), s.serverId);
      if (!server || server.deletedAt) return manager.duplicateSession(s.id);
      const auth = await resolveAuth(server, backend.secrets, dialogs, keyLibrary);
      if (!auth) return null;
      const id = manager.duplicateSession(s.id, sessionOptions(server, auth));
      pushRecent(server.id);
      touchServerConnected(server.id);
      return id;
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

  /**
   * 把会话标签移到新的小窗（右键菜单、菜单栏的「移到新窗口」、把标签拖出标签栏；AI 标签页、命令正在执行时也可以），
   * docs/specs/tab-windows.md。返回没移成的原因（由调用方弹框说明），移成了为 null：不能移时是原因；
   * 小窗没开出来时会话总表已在原位接回，是失败的原因。
   * tear：拖出时平台已经亮出、跟着指针走的小窗，包交给它；不给时开一个新的。没移成时收起它
   */
  const relocate = useCallback(
    async (sessionId: string, tear?: TearOff): Promise<string | null> => {
      const windows = backend.windows;
      if (!windows) {
        tear?.cancel();
        return null;
      }
      const block = manager.moveBlock(sessionId);
      if (block) {
        tear?.cancel();
        return MOVE_BLOCK_TEXT[block];
      }
      // 移走的是主窗口唯一的会话时，标签栏会补一个新标签页；没移成、原位接回后把它去掉
      const alone = manager.getSnapshot().tabs.every((t) => t.session?.id === sessionId);
      // 并排中的先取消并排（小窗里只放一个会话），留下的那个占满；没移成、原位接回后恢复（docs/specs/split-view.md）
      const wasPair = manager.pairOf(sessionId);
      // 没移成时会话总表在原位接回，本窗口的编号会换：记稳定编号，接回后换成新编号再并排
      const stablePair = wasPair && { left: registry.stableId(wasPair.left), right: registry.stableId(wasPair.right), ratio: wasPair.ratio };
      manager.unpair(sessionId);
      try {
        await registry.moveOut(sessionId, async (pack) => {
          if (!tear) return windows.open(encodePack(pack), { title: sessionWindowTitle(pack.info), background: contentColor() });
          await tear.drop(encodePack(pack));
          return tear.label;
        });
      } catch (err) {
        // 会话已在原位接回：拖出来的小窗收起（已经关掉的不用管）
        tear?.cancel();
        const { tabs } = manager.getSnapshot();
        if (alone && tabs.some((t) => t.session?.id)) for (const t of tabs) if (!t.session) manager.closeTab(t.id);
        if (stablePair) {
          const left = registry.localOf(stablePair.left);
          const right = registry.localOf(stablePair.right);
          if (left && right) manager.pair(left, right, stablePair.ratio);
        }
        return `移到新窗口失败：${errorText(err)}`;
      }
      return null;
    },
    [backend, manager, registry],
  );

  /** 右键菜单、菜单栏的「移到新窗口」：没移成时弹框说明 */
  const moveOut = useCallback(
    async (sessionId: string) => {
      const failure = await relocate(sessionId);
      if (failure) await dialogs.alert('移到新窗口', failure);
    },
    [relocate, dialogs],
  );

  /**
   * 标签拖出成小窗（标签栏转来的拖动，core/tab-drag.ts）：松手后走上面的移出流程。平台没有独立窗口、
   * 或者做不了拖动标签（现在只有 Mac 能做）时没有，标签不响应拖动
   */
  const tearHost = useMemo<TabTearHost | undefined>(() => {
    const windows = backend.windows;
    if (!windows?.beginTearOff) return undefined;
    const beginTearOff = windows.beginTearOff.bind(windows);
    return {
      block: (id) => manager.moveBlock(id),
      begin: (id) => {
        const s = manager.getSnapshot().tabs.find((t) => !t.info && t.session?.id === id)?.session;
        return beginTearOff({ title: s ? sessionWindowTitle(s) : '', background: contentColor() });
      },
      // 移出结束（移成了，或没移成、会话已原位接回）再兑现，标签栏的空位留到这时；说明原因的弹框不用等
      drop: async (id, tear) => {
        const failure = await relocate(id, tear);
        if (failure) void dialogs.alert('移到新窗口', failure);
      },
      blocked: (block) => void dialogs.alert('移到新窗口', MOVE_BLOCK_TEXT[block]),
      failed: (err) => void dialogs.alert('移到新窗口', `移到新窗口失败：${errorText(err)}`),
    };
  }, [backend, manager, relocate, dialogs]);

  // 小窗拖回标签栏（docs/specs/tab-windows.md「拖动」）：标签栏量出的插入位置报给平台，全屏的远程桌面（标签栏收起）、
  // 有模态窗时不接受；平台报指针对着哪个位置，标签栏在那里画蓝线
  const [tabLayout, setTabLayout] = useState<TabDropLayout | null>(null);
  const tabLayoutRef = useRef<TabDropLayout | null>(null);
  tabLayoutRef.current = tabLayout;
  const modalOpen = useSyncExternalStore(onModalsChange, hasOpenModal);
  const [dropSlot, setDropSlot] = useState<number | null>(null);
  useEffect(() => backend.windows?.onReturnHover(setDropSlot), [backend]);
  const acceptZone = tabLayout && !immersive && !modalOpen ? JSON.stringify(tabLayout.zone) : null;
  useEffect(() => {
    backend.windows?.setDropZone(acceptZone === null ? null : JSON.parse(acceptZone));
  }, [backend, acceptZone]);

  // 小窗把会话放回来（「放回主窗口」、拖回标签栏）：插到指着的位置（slot 是报给平台的插入位置的下标，null 放最后），
  // 放回来是单独的标签，不进并排；选中它，主窗口切到前面。接上了返回 true（小窗随后关掉）；没接上返回 false，会话留在小窗
  useEffect(() => {
    const windows = backend.windows;
    if (!windows) return;
    return windows.onReturn(async (from, json, slot) => {
      const pack = decodePack(json);
      if (!pack) return false;
      const { tabs } = manager.getSnapshot();
      const before = slot === null ? null : (tabLayoutRef.current?.befores[slot] ?? null);
      // 主窗口只剩一个新标签页时（多半是会话移走时补上的），放回来以后不再留着它
      const blank = tabs.length === 1 && tabs[0]!.session === null ? tabs[0]!.id : null;
      try {
        await registry.takeBack(from, pack, before);
      } catch {
        return false;
      }
      if (blank !== null && manager.getSnapshot().tabs.length > 1) manager.closeTab(blank);
      focusMain?.();
      return true;
    });
  }, [backend, manager, registry, focusMain]);

  // ---------- 并排（docs/specs/split-view.md） ----------

  /** 在 (x, y) 打开标签 tabId 的并排列表；flipY 是按钮的上沿，下面放不下时朝上开 */
  const openSplitPicker = useCallback((tabId: string, x: number, y: number, flipY?: number, up?: boolean) => {
    // 列表开着时再点按钮：按下时列表已经关了，这一下单击不再打开
    if (Date.now() - splitClosedAt.current < 250) return;
    setSplitPicker({ tabId, x, y, flipY, up });
  }, []);
  /** 从命令栏的按钮打开：朝上开，右边和按钮对齐（上面放不下再朝下） */
  const openSplitAt = useCallback(
    (tabId: string, anchor: DOMRect) => openSplitPicker(tabId, anchor.right - SPLIT_MENU_WIDTH, anchor.bottom + 4, anchor.top - 4, true),
    [openSplitPicker],
  );
  /** 菜单栏「并排显示…」：开在这一块命令栏的按钮旁；按钮收进了「⋯」就开在「⋯」旁，都看不见时开在窗口中间 */
  const openSplitFromMenu = (tabId: string) => {
    const shown = (el: Element | null) => (el && el.getBoundingClientRect().width > 0 ? el.getBoundingClientRect() : null);
    const anchor = shown(document.querySelector(`[data-split-btn="${tabId}"]`)) ?? shown(document.querySelector(`[data-more-for="${tabId}"]`));
    if (anchor) openSplitAt(tabId, anchor);
    else openSplitPicker(tabId, window.innerWidth / 2 - 100, window.innerHeight / 3);
  };
  const runSplit = useCallback(
    async (tabId: string, action: SplitAction) => {
      switch (action.kind) {
        case 'with':
          if (manager.pair(tabId, action.tabId)) manager.activate(tabId);
          return;
        case 'duplicate': {
          const id = await duplicateSession(tabId);
          if (id) manager.pair(tabId, id);
          return;
        }
        case 'connect':
          pendingPair.current = { left: tabId, at: Date.now() };
          openManager();
          return;
        case 'swap':
          return manager.swapPair(tabId);
        case 'off':
          return manager.unpair(tabId);
      }
    },
    [manager, duplicateSession, openManager],
  );
  const splitMenuState: ContextMenuState | null = (() => {
    if (!splitPicker) return null;
    const entries = splitMenu(tabs, pairs, splitPicker.tabId);
    if (entries.length === 0) return null;
    const items = entries.map((e): MenuItem => {
      if (e.type === 'separator' || e.type === 'label') return e;
      const action = e.action;
      return { label: e.label, hint: e.hint, disabled: e.disabled, tip: e.tip, onSelect: () => action && void runSplit(splitPicker.tabId, action) };
    });
    return { x: splitPicker.x, y: splitPicker.y, flipY: splitPicker.flipY, preferUp: splitPicker.up, items };
  })();
  /** 会话的「编辑连接」：连接管理器里还有这条（没删除）时可用 */
  const editOf = (s: SessionInfo) => {
    const server = getServer(hosts, s.serverId);
    return server && !server.deletedAt ? () => setEditing(server) : null;
  };
  /** 一块会话界面（终端、命令栏、底栏）。并排时两块各一个，外观面板只在当前那块 */
  const sessionPane = (s: SessionInfo, on: boolean, paired: boolean) => (
    <SessionView
      key={s.id}
      manager={manager}
      session={s}
      backend={backend}
      scheme={scheme}
      lookOpen={lookFor === s.id}
      // 开在哪一块就在哪一块关；在另一块单击「外观」是把面板挪过去
      onToggleLook={() => setLookFor((cur) => (cur === s.id ? null : s.id))}
      bottomTab={bottomTabOf(s.id)}
      onBottomTab={(t) => setBottomTabOf(s.id, t)}
      findSeq={finds[s.id] ?? null}
      onToggleFind={() => (finds[s.id] !== undefined ? closeFind(s.id) : openFind(s.id))}
      onOpenFind={() => openFind(s.id)}
      onReconnect={() => void reconnect(s)}
      onEditConnection={editOf(s)}
      split={{ paired, onOpen: (r) => openSplitAt(s.id, r) }}
    />
  );

  /** 关掉选中的标签（关闭快捷键、菜单栏的「关闭标签」）。问「确定要关闭吗」还没答时，连按的那几下不再问一遍（确认框弹出来之前就按了第二下） */
  const closingByKey = useRef(false);
  const closeActiveTab = useCallback(() => {
    const id = manager.getSnapshot().activeId;
    if (!id || closingByKey.current) return;
    closingByKey.current = true;
    void closeTab(id).finally(() => {
      closingByKey.current = false;
    });
  }, [manager, closeTab]);

  // 快捷键：连接管理器、新标签页、关闭标签、搜索、切标签、复制会话、清空终端内容，按键见 core/platform.ts
  // （浏览器里 ⌘T、⌘W、⌘ 数字这些可能被浏览器自己接管）
  useEffect(() => {
    const hasMenu = !!backend.menu;
    const onKey = (e: KeyboardEvent) => {
      // 菜单栏上配了同一个键、且菜单和网页都会收到时，交给菜单栏（core/app-menu.ts 的 MENU_KEY_ROUTING）
      if (menuOwnsKey(e, hasMenu)) return;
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
        if (manager.getSnapshot().activeId) {
          e.preventDefault();
          closeActiveTab();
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
  }, [backend, manager, closeActiveTab, openFind, openManager, duplicateSession, clearActiveTerminal, toggleFullscreen]);

  /** 导出连接（≡ 菜单、菜单栏） */
  const exportAll = useCallback(() => {
    void exportConnections(hostsStore.get(), null, (name, bytes) => backend.saveFile(name, bytes))
      .then((where) => dialogs.alert('导出连接', where ? `已导出至 ${where}（不含密码和私钥）` : '暂无可导出的连接'))
      .catch((e: unknown) => dialogs.alert('导出失败', e instanceof Error ? e.message : String(e)));
  }, [backend, dialogs]);

  // 菜单栏（桌面端 Mac，docs/specs/tab-windows.md「菜单栏」）：报本窗口各项的状态（core/app-menu.ts），单击了哪项就做哪项。
  // 每项都接到已有的操作上，只是多一个入口；「退出」「更新日志」「报告问题」由桌面端自己办
  const bottomOpen = useStore(bottomPanelOpen);
  const menuJson = backend.menu
    ? JSON.stringify(
        menuState({
          role: 'main',
          tab: active,
          fullscreen,
          sidebarOpen: sidebarShown,
          bottomOpen,
          appearance: mode,
          hasWindows: !!backend.windows,
          aiAvailable: !!ai,
          backupAvailable: !!backend.backup,
          editable: !!editableServer,
          paired: !!pair,
        }),
      )
    : null;
  useEffect(() => {
    if (menuJson !== null) backend.menu?.setState(JSON.parse(menuJson));
  }, [backend, menuJson]);
  const onMenu = useRef<(id: MenuId) => void>(() => {});
  onMenu.current = (id) => {
    // 模态窗开着时：「关闭」关掉最上面的模态窗（同关闭快捷键），外观照常切换，其余各项不作用于后面的标签
    if (id === 'close') {
      if (hasOpenModal()) closeTopModal();
      else closeActiveTab();
      return;
    }
    if (id === 'appearance-system' || id === 'appearance-light' || id === 'appearance-dark') {
      appearanceMode.set(id === 'appearance-system' ? 'system' : id === 'appearance-light' ? 'light' : 'dark');
      return;
    }
    if (hasOpenModal()) return;
    const snap = manager.getSnapshot();
    const tab = snap.tabs.find((t) => t.id === snap.activeId) ?? null;
    /** 选中的会话标签（不是信息页、新标签页）的会话 */
    const s = tab && !tab.info ? tab.session : null;
    const ssh = s?.kind === 'ssh' ? s : null;
    switch (id) {
      case 'sync':
        return openSync();
      case 'ai-access':
        if (ai) openAiAccess();
        return;
      case 'new-tab':
        return void manager.openNewTab();
      case 'manager':
        return openManager();
      case 'import':
        return openManager(true);
      case 'export':
        return exportAll();
      case 'backup':
        if (backend.backup) setBackupOpen(true);
        return;
      case 'find':
        if (ssh && tab) openFind(tab.id);
        return;
      case 'clear':
        return clearActiveTerminal();
      case 'sidebar':
        if (!immersive) (sidebarShown ? hideSidebar : showSidebar)();
        return;
      case 'bottom':
        if (ssh) bottomPanelOpen.set((open) => !open);
        return;
      case 'look':
        if (ssh) setLookFor((cur) => (cur === ssh.id ? null : ssh.id));
        return;
      case 'fullscreen':
        return toggleFullscreen?.();
      case 'prev-tab':
      case 'next-tab': {
        const next = relativeTab(snap.tabs, snap.groups, snap.activeId, id === 'next-tab' ? 1 : -1);
        if (next) manager.activate(next);
        return;
      }
    }
    if (!s) return;
    switch (id) {
      case 'reconnect':
        return void reconnect(s, true);
      case 'disconnect':
        return manager.disconnect(s.id);
      case 'duplicate':
        if (ssh) void duplicateSession(ssh.id);
        return;
      case 'edit-connection':
        return editConnectionOf(s.id);
      case 'ctrl-alt-del':
        return sendCtrlAltDel(s.id);
      case 'type-clipboard':
        return void typeClipboard(s.id);
      case 'move-out':
        return void moveOut(s.id);
      case 'split':
        if (ssh) openSplitFromMenu(ssh.id);
        return;
      case 'split-swap':
        return manager.swapPair(s.id);
      case 'split-off':
        return manager.unpair(s.id);
      default:
        // 放回主窗口只在小窗里有；退出、更新日志、报告问题不会发过来
        return;
    }
  };
  useEffect(() => backend.menu?.onAction((id) => menuIsId(id) && onMenu.current(id)), [backend]);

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
    { label: '导出连接…', onSelect: exportAll },
    ...(backend.backup ? [{ label: '备份与恢复…', onSelect: () => setBackupOpen(true) } as MenuItem] : []),
    { label: '云同步…', onSelect: openSync },
    ...(ai ? [{ label: 'AI 接入…', onSelect: openAiAccess } as MenuItem] : []),
    { type: 'separator' },
    { type: 'label', label: '外观' },
    { label: '跟随系统', checked: mode === 'system', onSelect: () => appearanceMode.set('system') },
    { label: '浅色', checked: mode === 'light', onSelect: () => appearanceMode.set('light') },
    { label: '深色', checked: mode === 'dark', onSelect: () => appearanceMode.set('dark') },
    ...(menuExtras && menuExtras.length > 0 ? [{ type: 'separator' } as MenuItem, ...menuExtras] : []),
  ];

  return (
    <RemoteEditContext.Provider value={remoteEditApi}>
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
              onMoveOut={backend.windows ? (id) => void moveOut(id) : undefined}
              tearOff={tearHost}
              dropSlot={dropSlot}
              onDropZone={tearHost ? setTabLayout : undefined}
              pairs={pairs}
              onSplitPick={(id, x, y) => openSplitPicker(id, x, y)}
              onSplitWith={(left, right) => manager.pair(left, right)}
              onSplitSwap={(id) => manager.swapPair(id)}
              onSplitOff={(id) => manager.unpair(id)}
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
            <RemoteTab
              key={session.id}
              manager={manager}
              session={session}
              fullscreen={fullscreen}
              onToggleFullscreen={toggleFullscreen}
              onReconnect={() => void reconnect(session)}
              onEditConnection={editableServer ? () => setEditing(editableServer) : null}
            />
          ) : pair && pairLeft && pairRight && activeId ? (
            <SplitView
              pair={pair}
              activeId={activeId}
              left={pairLeft}
              right={pairRight}
              onRatio={(r) => manager.setPairRatio(pair.left, r)}
              onActivate={(id) => manager.activate(id)}
              renderPane={(s, on) => sessionPane(s, on, true)}
            />
          ) : session ? (
            sessionPane(session, true, false)
          ) : (
            <NewTabPage onConnect={(s) => void connectServer(s)} onOpenManager={() => openManager()} />
          )}
          {!immersive && (
            <StatusBar
              session={session}
              monitor={monitor}
              rates={session ? (manager.rdp(session.id)?.rates ?? null) : null}
              stream={session ? manager.stream(session.id) : null}
              onStopAi={stopAi}
              onEditConnection={
                editableServer
                  ? () => {
                      setEditPage('advanced');
                      setEditing(editableServer);
                    }
                  : null
              }
            />
          )}
        </div>
        {/* 别的窗口拖来的文件（服务器之间复制）：高亮和松手后的复制同并排的两块之间 */}
        <FileDragReceiver fileDrag={backend.fileDrag} />
        {splitMenuState && (
          <ContextMenu
            state={splitMenuState}
            onClose={() => {
              splitClosedAt.current = Date.now();
              setSplitPicker(null);
            }}
          />
        )}
        {managerOpen && (
          <ConnectionManager
            backend={backend}
            openImport={managerImport}
            onClose={() => {
              setManagerOpen(false);
              setManagerImport(false);
              // 没连就关了：「连接其他服务器…」作废
              pendingPair.current = null;
            }}
            onConnect={(server) => connectServer(server, true)}
          />
        )}
        {editing && (
          <EditConnectionDialog
            backend={backend}
            target={{ mode: 'edit', server: editing }}
            initialPage={editPage}
            streamTab={manager.rdpTabOf(editing.id) !== null}
            onClose={() => {
              setEditing(null);
              setEditPage(undefined);
            }}
            onSaved={() => {}}
            onStreamTool={(serverId, action) => {
              // 更新、卸载高性能组件（设计稿 8.5）要经这台电脑开着的远程桌面标签做（没开着时设置页里按钮不可用，这里只是兜底）
              const tab = manager.rdpTabOf(serverId);
              const ctl = manager.stream(tab);
              if (!tab || !ctl) {
                void dialogs.alert('无法完成操作', '需先打开该连接，再进行此操作。');
                return;
              }
              manager.activate(tab);
              ctl.enroll.maintain(action === 'hostUpdate' ? 'update' : 'uninstall');
            }}
          />
        )}
        {syncOpen && <SyncDialog onClose={() => setSyncOpen(false)} />}
        {backupOpen && backend.backup && (
          <BackupDialog backend={backend} platform={backend.backup} onClose={() => setBackupOpen(false)} />
        )}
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
