import { FitAddon } from '@xterm/addon-fit';
import { SearchAddon, type ISearchOptions } from '@xterm/addon-search';
import { SerializeAddon } from '@xterm/addon-serialize';
import { Terminal, type IDisposable, type ITheme } from '@xterm/xterm';
import {
  HostKeyError,
  LegacyAlgorithmsError,
  type AuthConfig,
  type ClipboardPlatform,
  type ConnectOptions,
  type HostKeyProblem,
  type KeyboardInteractiveRequest,
  type LegacyAlgorithm,
  type MonitorDetail,
  type MonitorSnapshot,
  type ShellHandlers,
  type SshBackend,
  type SshSession,
  type SystemInfo,
} from '../types';
import {
  authForReconnect,
  connectSettings,
  isAuthFailure,
  isBlankPassword,
  needsKeyPassword,
  needsPassword,
  withoutPassword,
  type ConnectSettings,
  type ConnectTarget,
} from './connect';
import { AiMoved, AiShell, type AiShellState } from './ai-shell';
import { connectStatusStore, recordConnectFail, recordConnectOk, type ConnectStatusData } from './connect-status';
import { getServer, hostsStore, updateServer, type Protocol, type RdpOptions } from './hosts-store';
import { cleanRequest } from './keyboard-interactive';
import { FileBrowser } from './file-browser';
import { serverKey } from './file-drag';
import { preloadSubfolders } from './settings';
import { pushHistory } from './history-store';
import { applyHostKeyDecision, KnownHostsStore, withTrustOnce, type AskableHostKeyProblem, type HostKeyDecision } from './known-hosts';
import { hasOpenModal } from './modal-stack';
import type { LegacyDecision, LegacyPrompt } from './legacy-algorithms';
import { AckBatcher } from './output-ack';
import { normalizePath } from './paths';
import { isMac } from './platform';
import { parseRdpMoveState, RdpController, type RdpCertPrompt, type RdpLoginPrompt, type RdpMoveState, type RdpTabState } from './rdp/controller';
import { StreamController } from './stream/controller';
import {
  moveBlock as moveBlockOf,
  MOVE_BLOCK_TEXT,
  PACK_VERSION,
  type FilesPack,
  type MoveBlock,
  type RdpPack,
  type SessionPack,
  type SshPack,
} from './session-move';
import { Store } from './store';
import { clearTerminal, keepScrollbackOnClear } from './terminal-clear';

export type SessionStatus = 'connecting' | 'connected' | 'closed' | 'error';

export interface SessionInfo {
  id: string;
  /** 来自连接管理器的哪条记录；临时连接为 null */
  serverId: string | null;
  name: string;
  host: string;
  port: number;
  user: string;
  status: SessionStatus;
  fingerprint: string | null;
  /** 连接失败的原因，或连接中途断掉的原因（心跳超时等）；正常结束为 null */
  error: string | null;
  exitCode: number | null;
  cols: number;
  rows: number;
  /** 终端当前目录（OSC 7 或从标题推断），不知道时为 null */
  cwd: string | null;
  /** 最近一次连接是用户取消的（主机密钥、密码框点了取消）：状态是“未连接”，不是“连接已断开” */
  cancelled: boolean;
  /** 这次（最近一次）连接用的终端类型和字符编码，状态栏显示 */
  termType: string;
  encoding: string;
  /**
   * AI 标签页（docs/specs/ai-channel.md）：client 是 MCP 客户端自报的名字，只用于显示。
   * 普通会话为 null；停止 AI 使用、AI 结束使用后也变回 null，标签和终端照旧
   */
  ai: { client: string } | null;
  /** 终端在备用屏幕上（vim、htop、less 这类全屏程序开着）：这时不能「清空终端内容」 */
  altScreen: boolean;
  /**
   * 终端会话（ssh）还是远程桌面（rdp，docs/specs/remote-desktop.md）。远程桌面没有终端、命令栏、文件区、监控、
   * 信息页、复制会话、AI；它的 cols、rows 为 0，termType、encoding 为空串，exitCode 一直为 null
   */
  kind: 'ssh' | 'rdp';
  /** 远程桌面的状态（core/rdp/controller.ts）；终端会话为 null */
  rdp: RdpTabState | null;
  /**
   * 这次（最近一次）连接用到的旧加密算法（docs/specs/legacy-algorithms.md），状态栏据此标黄。
   * 每次开始连接时清空，连上时取 SshSession.legacyAlgorithms；没用到、远程桌面为空数组
   */
  legacy: LegacyAlgorithm[];
}

/** 从会话打开的信息页：系统信息、进程、网络 */
export type InfoKind = 'sysinfo' | 'procs' | 'net';

/** 标签页：session 为 null 就是“新标签页”；info 不为 null 的是从 session 打开的信息页 */
export interface TabInfo {
  id: string;
  session: SessionInfo | null;
  info: InfoKind | null;
}

/** 组的颜色有几种，界面里是 --group-0 … --group-6 */
export const GROUP_COLORS = 7;

/** 会话标签和它的信息页组成的标签组 */
export interface TabGroup {
  /** 0 … GROUP_COLORS - 1 */
  color: number;
  collapsed: boolean;
}

export interface WorkspaceSnapshot {
  tabs: TabInfo[];
  activeId: string | null;
  /** 键是会话 id。会话开着信息页时才有组，最后一个信息页关掉组就散了 */
  groups: Readonly<Record<string, TabGroup>>;
  /**
   * 并排显示的标签（docs/specs/split-view.md），只在内存里。right 在 tabs 里总是紧跟着 left。
   * SessionManager 每次通知前填好；没有并排、或别处拼的快照（测试、会话总表）可以不给
   */
  pairs?: readonly TabPair[];
}

/** 左右并排的两个 SSH 会话标签（标签 id）；ratio 是左边那块占的宽度比例 */
export interface TabPair {
  left: string;
  right: string;
  ratio: number;
}

/** 能并排的标签：SSH 会话标签（含 AI 标签页）。信息页、新标签页、远程桌面不行 */
export function pairableTab(t: TabInfo | null | undefined): t is TabInfo & { session: SessionInfo } {
  return !!t && !!t.session && !t.info && t.session.kind !== 'rdp';
}

/** 系统信息页要的那份不怎么变的信息，打开时取一次，重连后重取 */
export type SystemInfoState =
  | { status: 'idle' }
  | { status: 'loading' }
  | { status: 'ok'; info: SystemInfo }
  | { status: 'error'; message: string };

export interface OpenSessionOptions {
  serverId: string | null;
  name: string;
  host: string;
  port: number;
  user: string;
  /** 远程桌面只用密码（auth.type 为 password；密码为空时连接前先看保险箱、再弹密码框） */
  auth: AuthConfig;
  /** rdp 开成远程桌面标签；不给就是 SSH */
  proto?: Protocol;
  /** 远程桌面设置。有 serverId 时每次连接按连接清单里的最新值，这里的只在记录里没有时用；都没有用默认值 */
  rdp?: RdpOptions;
  /**
   * 这个标签「仅本次允许」了旧加密算法（docs/specs/legacy-algorithms.md）。同一标签里重连、复制会话、
   * 移到别的窗口时沿用，关掉标签就没了。连接时和服务器设置里的开关取「或」
   */
  legacyAlgorithms?: boolean;
}

/** 状态栏用的监控数据：最新快照 + 最近若干次采样画图 */
export interface MonitorState {
  snapshot: MonitorSnapshot | null;
  /** 图上画的网速：选中网卡（没选就是所有网卡相加）最近的采样，字节/秒。比图上的格数多留一个，给正在滑出左边的那根柱子 */
  net: { rx: number; tx: number }[];
  /** 和 net 一一对应：每次采样时各网卡各自的网速。换网卡时从这里重算 net，不用从头攒 */
  netByIface: MonitorSnapshot['net'][];
  /** 最近的延迟采样，毫秒；测不出的点记 0。同样多留一个 */
  ping: number[];
  /** 到现在一共收到几次网速、延迟采样，清空时不归零；柱状图拿它给每根柱子编号 */
  netTotal: number;
  pingTotal: number;
  /** 选中的网卡；null 表示所有网卡求和 */
  iface: string | null;
}

// 每秒一根，图上能看多久由图的宽度定（网速图约 85 秒，延迟图约 105 秒，见 components/sidebar/MonitorSidebar.tsx）；
// 这里存得比图上多一点，图变宽时也够
export const NET_SAMPLES = 120;
export const PING_SAMPLES = 120;
/** 每秒采一次（所有者 2026-12-01 定，原来两秒）；服务器慢时内核会自己放慢 */
const MONITOR_INTERVAL = 1000;

export class MonitorStore extends Store<MonitorState> {
  constructor() {
    super({ snapshot: null, net: [], netByIface: [], ping: [], netTotal: 0, pingTotal: 0, iface: null });
  }

  push(snapshot: MonitorSnapshot): void {
    this.set((s) => {
      const hasNet = snapshot.net.length > 0;
      // 每次连上后的第一次采样算不出网速、没有网卡，不算“选中的网卡没了”，不然重连后总是回到「全部」
      const iface = s.iface && (!hasNet || snapshot.net.some((n) => n.iface === s.iface)) ? s.iface : null;
      const netByIface = hasNet ? [...s.netByIface, snapshot.net].slice(-(NET_SAMPLES + 1)) : s.netByIface;
      return {
        snapshot,
        iface,
        netByIface,
        // 选中的网卡没了会改回相加，这时整条都要重算
        net: hasNet || iface !== s.iface ? netByIface.map((rates) => pickRate(rates, iface)) : s.net,
        ping: [...s.ping, snapshot.latencyMs ?? 0].slice(-(PING_SAMPLES + 1)),
        netTotal: hasNet ? s.netTotal + 1 : s.netTotal,
        pingTotal: s.pingTotal + 1,
      };
    });
  }

  setIface(iface: string | null): void {
    this.set((s) => ({ ...s, iface, net: s.netByIface.map((rates) => pickRate(rates, iface)) }));
  }

  reset(): void {
    this.set((s) => ({ ...s, snapshot: null, net: [], netByIface: [], ping: [] }));
  }
}

/** 一次采样里选中网卡的网速；iface 为 null 时所有网卡相加，这次没出现的网卡记 0 */
function pickRate(rates: MonitorSnapshot['net'], iface: string | null): { rx: number; tx: number } {
  const picked = iface ? rates.filter((n) => n.iface === iface) : rates;
  return { rx: picked.reduce((a, n) => a + n.rxPerSec, 0), tx: picked.reduce((a, n) => a + n.txPerSec, 0) };
}

interface Entry {
  info: SessionInfo;
  options: OpenSessionOptions;
  term: Terminal;
  fit: FitAddon;
  search: SearchAddon;
  /** xterm 只能 open 一次，挂载点由会话自己持有，React 只负责放进 / 移出 DOM */
  container: HTMLDivElement;
  session: SshSession | null;
  started: boolean;
  inputListeners: IDisposable[];
  monitor: MonitorStore;
  stopMonitor: (() => void) | null;
  files: FileBrowser | null;
  /** 采样时顺带多取哪些数据，跟着开着的信息页走 */
  detail: MonitorDetail;
  sysInfo: Store<SystemInfoState>;
  /** 收到过 OSC 7 之后就不再用标题猜目录 */
  cwdFromOsc: boolean;
  /**
   * 这次连接里登录 shell 所在的主机名（OSC 7、标题里第一次出现的那个）。之后出现别的主机名，
   * 是在终端里又 ssh 到了别的服务器，那边的目录在这台上不存在，文件区不跟
   */
  shellHost: string | null;
  /** 命令栏输入框里还没发出去的命令 */
  draft: string;
  /** 这一轮连接已经问过密码：输了密码还是认证失败就报错停下，不再接着问。用户点重连时清掉 */
  passwordAsked: boolean;
  /** 已经按回车键要求重连、还在等界面凑认证信息，再按回车不重复要 */
  reconnectRequested: boolean;
  /** 正在进行的连接；关标签或换一次连接时 abort，后端放弃它 */
  connecting: AbortController | null;
  /** 第几次连接。主动断开或重连后，旧连接迟到的输出和结束通知按这个认出来丢掉 */
  attempt: number;
  /** 搜索框开着：选中色换成搜索的橙色 */
  finding: boolean;
  /** AI 标签页的 shell 状态机（core/ai-shell.ts）；普通会话为 null */
  ai: AiShell | null;
  /** 这次连接的回执（core/output-ack.ts）；没连着为 null。搬去别的窗口前要把攒着的发掉 */
  acks: AckBatcher | null;
  /**
   * 正在搬去别的窗口（暂停推送前后）时所有者敲的字，先攒着不发：暂停以后写进去的到不了服务器。
   * 搬成了随包带过去，没搬成在原处补发；不在搬家时为 null
   */
  held: string | null;
}

/** 不带密码没连上时向用户要密码；返回 null 表示取消 */
export type PasswordPrompt = (target: ConnectTarget) => Promise<string | null>;

/**
 * 键盘交互认证（二次验证）时向用户要服务器问的信息，返回每个提示的回答，null 表示取消。
 * signal 中止表示这次连接已经结束（超时、出错、标签关掉），弹框要关掉
 */
export type KeyboardInteractivePrompt = (
  target: ConnectTarget,
  request: KeyboardInteractiveRequest,
  signal: AbortSignal,
) => Promise<string[] | null>;

/** 断线后在终端里按回车键要求重连。由界面提供，走和命令栏闪电一样的重连流程（按连接管理器里的最新设置） */
export type ReconnectRequest = (session: SessionInfo) => void | Promise<void>;

export interface TerminalLook {
  theme: ITheme;
  fontSize: number;
  /** 终端的字体设置，拼好的整串（core/terminal-appearance.ts 的 terminalFontStack，docs/specs/terminal-font.md） */
  fontFamily: string;
  /** 终端是不是浅色底，搜索高亮按它挑颜色 */
  isLight: boolean;
}

/** 搜索结果：第几个（从 1 数，0 表示没有选中的）/ 一共几个 */
export interface FindResults {
  index: number;
  count: number;
}

// 高亮色要求 #RRGGBB；文字颜色不变，所以深色底用暗一些的黄和橙，字才看得清
const FIND_COLORS = {
  light: { match: '#FFE066', active: '#FFA94D' },
  dark: { match: '#6E5B00', active: '#B8560B' },
};

export type { AskableHostKeyProblem, HostKeyDecision } from './known-hosts';
export type { LegacyDecision, LegacyPrompt, LegacyQuestion } from './legacy-algorithms';
export type { RdpCertDecision, RdpCertPrompt, RdpCertQuestion, RdpLoginPrompt, RdpTabState } from './rdp/controller';
/** 由界面提供：弹“安全警告”框，返回用户的决定 */
export type HostKeyPrompt = (problem: AskableHostKeyProblem) => Promise<HostKeyDecision>;

const encoder = new TextEncoder();
/** 连接结束（断开、失败、取消）后写在终端里的一行：这时按回车键就重连（见 openSession 里的 onData） */
export const RECONNECT_HINT = '\x1b[90m[按回车键重新连接]\x1b[0m\r\n';
/** AI 结束使用（close_session）后写在终端里的一行 */
const AI_ENDED_LINE = '\r\n\x1b[90m[AI 已结束使用]\x1b[0m\r\n';
/** 搬出失败接回时 AI 的状态机没能原样带回：等着的调用拿这句 */
const AI_REINIT = 'AI 标签页已重新初始化，请重试';

/** 远程桌面标签：SessionInfo、远程桌面控制器、高性能模式控制器（平台没有高性能模式、临时连接、小窗里为 null） */
interface RdpHolder {
  info: SessionInfo;
  ctl: RdpController;
  stream: StreamController | null;
}

/**
 * 持有所有标签页、终端实例和连接状态，不依赖具体后端。
 * 标签列表通过 subscribe/getSnapshot 接给 React；监控数据放在每个会话自己的 MonitorStore 里，
 * 刷新时只有订阅它的状态栏重绘。
 */
export class SessionManager {
  private readonly entries = new Map<string, Entry>();
  /** 远程桌面标签：SessionInfo 和它的控制器。和 entries 分开放，终端的那些操作按 id 找不到它，自然不起作用 */
  private readonly rdps = new Map<string, RdpHolder>();
  private readonly listeners = new Set<() => void>();
  private snapshot: WorkspaceSnapshot = { tabs: [], activeId: null, groups: {} };
  /** 并排的标签，emit 时整理好放进快照（normalizePairs） */
  private pairList: readonly TabPair[] = [];
  private seq = 0;
  private look: TerminalLook;
  /** 服务器指纹记录，连接前读出来交给后端校验 */
  readonly knownHosts: KnownHostsStore;
  private hostKeyPrompt: HostKeyPrompt = async () => 'cancel';
  private passwordPrompt: PasswordPrompt = async () => null;
  private keyboardInteractivePrompt: KeyboardInteractivePrompt = async () => null;
  private rdpCertPrompt: RdpCertPrompt = async () => 'cancel';
  private rdpLoginPrompt: RdpLoginPrompt = async () => null;
  private legacyPrompt: LegacyPrompt = async () => 'cancel';
  private reconnectRequest: ReconnectRequest = (s) => this.reconnect(s.id);

  /** 每台保存过的服务器上次连得怎么样（core/connect-status.ts）；测试里换成内存里的 */
  private readonly connectStatus: Store<ConnectStatusData>;
  private readonly now: () => number;
  /** 远程桌面按 Mac 的键盘处理；测试里指定 */
  private readonly mac: boolean;
  /**
   * 远程桌面标签能不能切到高性能模式。会话小窗里不能（docs/specs/tab-windows.md）：视频画在窗口的原生图层上，
   * 后端只给主窗口做；高性能模式下的标签也不能移到小窗（moveBlock）
   */
  private readonly streamEnabled: boolean;

  constructor(
    private readonly backend: SshBackend,
    look: TerminalLook,
    deps: { connectStatus?: Store<ConnectStatusData>; now?: () => number; mac?: boolean; stream?: boolean } = {},
  ) {
    this.look = look;
    this.knownHosts = new KnownHostsStore(backend.secrets);
    this.connectStatus = deps.connectStatus ?? connectStatusStore;
    this.now = deps.now ?? Date.now;
    this.mac = deps.mac ?? isMac;
    this.streamEnabled = deps.stream ?? true;
  }

  /** 界面挂上确认框；没挂时一律当作不连 */
  setHostKeyPrompt(prompt: HostKeyPrompt): void {
    this.hostKeyPrompt = prompt;
  }

  /** 界面挂上密码框；没挂时服务器要密码就当作取消 */
  setPasswordPrompt(prompt: PasswordPrompt): void {
    this.passwordPrompt = prompt;
  }

  /** 界面挂上二次验证的输入框；没挂时服务器问验证码就当作取消 */
  setKeyboardInteractivePrompt(prompt: KeyboardInteractivePrompt): void {
    this.keyboardInteractivePrompt = prompt;
  }

  /** 界面挂上远程桌面的证书框；没挂时一律当作不连 */
  setRdpCertPrompt(prompt: RdpCertPrompt): void {
    this.rdpCertPrompt = prompt;
  }

  /** 界面挂上远程桌面重新填写用户名、密码的框；没挂时当作取消，停在失败 */
  setRdpLoginPrompt(prompt: RdpLoginPrompt): void {
    this.rdpLoginPrompt = prompt;
  }

  /** 界面挂上旧加密算法的确认框（docs/specs/legacy-algorithms.md）；没挂时一律当作不连 */
  setLegacyPrompt(prompt: LegacyPrompt): void {
    this.legacyPrompt = prompt;
  }

  /** 界面挂上重连流程；没挂时照上次的设置重连 */
  setReconnectRequest(request: ReconnectRequest): void {
    this.reconnectRequest = request;
  }

  readonly subscribe = (listener: () => void): (() => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };

  readonly getSnapshot = (): WorkspaceSnapshot => this.snapshot;

  // ---------- 标签 ----------

  openNewTab(): string {
    const id = `t${++this.seq}`;
    this.snapshot = { ...this.snapshot, tabs: [...this.snapshot.tabs, { id, session: null, info: null }], activeId: id };
    this.emit();
    return id;
  }

  /**
   * 新建会话标签。replaceTabId 指向一个“新标签页”时原地替换它，否则追加到末尾。
   * ai 不为空时是 AI 标签页（core/ai-channel.ts 开的），连上后自动装提示符钩子
   */
  openSession(options: OpenSessionOptions, replaceTabId?: string | null, ai?: { client: string } | null): string {
    // 远程桌面没有 AI 接入（core/ai-channel.ts 只列 SSH 服务器），ai 不看
    if (options.proto === 'rdp') return this.openRdp(options, replaceTabId);
    const id = `s${++this.seq}`;
    const settings = this.settingsFor(options.serverId);
    const entry = this.createTerminal(
      id,
      options,
      (term) => ({
        id,
        serverId: options.serverId,
        name: options.name,
        host: options.host,
        port: options.port,
        user: options.user,
        status: 'connecting',
        fingerprint: null,
        error: null,
        exitCode: null,
        cols: term.cols,
        rows: term.rows,
        cwd: null,
        cancelled: false,
        termType: settings.termType,
        encoding: settings.encoding,
        ai: ai ? { client: ai.client } : null,
        altScreen: false,
        kind: 'ssh',
        rdp: null,
        legacy: [],
      }),
      (term) => (ai ? new AiShell(term) : null),
    );
    this.placeTab(entry.info, replaceTabId);
    return id;
  }

  /**
   * 建终端和会话条目，挂上终端自己的监听（目录、标题、大小、断线后按回车重连），放进 entries。
   * 新开会话（openSession）和从别的窗口搬进来（importSession）共用
   */
  private createTerminal(
    id: string,
    options: OpenSessionOptions,
    makeInfo: (term: Terminal) => SessionInfo,
    makeAi: (term: Terminal) => AiShell | null,
  ): Entry {
    const term = new Terminal({
      cursorBlink: true,
      fontFamily: this.look.fontFamily,
      fontSize: this.look.fontSize,
      lineHeight: 1.1,
      scrollback: 5000,
      allowTransparency: true,
      // 搜索高亮用的 registerDecoration 在 xterm 里算试验接口，要先打开
      allowProposedApi: true,
      theme: this.look.theme,
    });
    const fit = new FitAddon();
    term.loadAddon(fit);
    const search = new SearchAddon();
    term.loadAddon(search);
    const container = document.createElement('div');
    container.className = 'term-host';

    const info = makeInfo(term);
    const entry: Entry = {
      info,
      options,
      term,
      fit,
      search,
      container,
      session: null,
      started: false,
      inputListeners: [],
      monitor: new MonitorStore(),
      stopMonitor: null,
      files: null,
      detail: { procs: false, sockets: false },
      sysInfo: new Store<SystemInfoState>({ status: 'idle' }),
      cwdFromOsc: false,
      shellHost: null,
      draft: '',
      passwordAsked: false,
      reconnectRequested: false,
      connecting: null,
      attempt: 0,
      finding: false,
      held: null,
      ai: makeAi(term),
      acks: null,
    };
    this.entries.set(id, entry);

    // clear 之后之前的内容留在回滚区（core/terminal-clear.ts）
    keepScrollbackOnClear(term);
    term.buffer.onBufferChange((buf) => this.update(id, { altScreen: buf.type === 'alternate' }));
    term.parser.registerOscHandler(7, (data) => {
      const osc = parseOsc7(data);
      if (osc) {
        entry.cwdFromOsc = true;
        if (this.onShellHost(entry, osc.host)) this.setCwd(id, osc.path);
      }
      return true;
    });
    term.onTitleChange((title) => {
      if (entry.cwdFromOsc) return;
      const parsed = parseTitle(title);
      if (!parsed || !this.onShellHost(entry, parsed.host)) return;
      const path = resolveTitlePath(parsed, entry.options.user, entry.files?.store.get().home ?? null);
      if (path) this.setCwd(id, path);
    });
    term.onResize(({ cols, rows }) => this.update(id, { cols, rows }));
    // 断线后在终端里按回车键重连；其他按键不做事。连着的时候按键走 connect 里挂的那几个监听
    term.onData((text) => {
      if (text !== '\r' || entry.reconnectRequested) return;
      const { status } = entry.info;
      if (status !== 'closed' && status !== 'error') return;
      entry.reconnectRequested = true;
      void Promise.resolve()
        .then(() => this.reconnectRequest(entry.info))
        .catch(() => {})
        .finally(() => {
          entry.reconnectRequested = false;
        });
    });
    return entry;
  }

  /** 新会话的标签：replaceTabId 指向一个“新标签页”时原地替换它，否则追加到末尾；并选中它 */
  private placeTab(info: SessionInfo, replaceTabId?: string | null): void {
    const tab: TabInfo = { id: info.id, session: info, info: null };
    const index = replaceTabId ? this.snapshot.tabs.findIndex((t) => t.id === replaceTabId && t.session === null) : -1;
    const tabs = index >= 0 ? this.snapshot.tabs.map((t, i) => (i === index ? tab : t)) : [...this.snapshot.tabs, tab];
    this.snapshot = { ...this.snapshot, tabs, activeId: info.id };
    this.emit();
  }

  /** 远程桌面标签。视图第一次挂上时（manager.rdp(id).start）才开始连，那时才知道画面区域多大 */
  private openRdp(options: OpenSessionOptions, replaceTabId?: string | null): string {
    const id = `s${++this.seq}`;
    const ctl = this.rdpController(id, options, () => info);
    const info: SessionInfo = {
      id,
      serverId: options.serverId,
      name: options.name,
      host: options.host,
      port: options.port,
      user: options.user,
      status: 'connecting',
      fingerprint: null,
      error: null,
      exitCode: null,
      cols: 0,
      rows: 0,
      cwd: null,
      cancelled: false,
      termType: '',
      encoding: '',
      ai: null,
      altScreen: false,
      kind: 'rdp',
      rdp: ctl.tabState,
      legacy: [],
    };
    const stream = this.streamController(id, ctl, options.serverId);
    this.rdps.set(id, { info, ctl, stream });
    this.placeTab(info, replaceTabId);
    // 连接设置里勾了「默认启用高性能模式」：直接进入，不连远程桌面（同步地先让远程桌面待命，视图挂上时不会先连）
    if (stream) void stream.openDirect();
    return id;
  }

  /** 高性能模式的控制器：平台有高性能模式、是保存过的连接（凭据按连接存）、不在小窗里时才有 */
  private streamController(id: string, ctl: RdpController, serverId: string | null): StreamController | null {
    const platform = this.backend.stream;
    if (!platform || !serverId || !this.streamEnabled) return null;
    return new StreamController(serverId, {
      platform,
      secrets: this.backend.secrets,
      rdp: {
        ref: () => ctl.sessionRef,
        beginHandOver: () => ctl.beginHandOver(),
        standby: () => ctl.standby(),
        resume: () => ctl.resume(),
        settings: () => ctl.savedSettings,
        pauseInput: (on) => ctl.pauseInput(on),
      },
      info: () => this.rdps.get(id)!.info,
      update: (patch) => this.update(id, patch),
      busy: () => [...this.rdps.entries()].find(([other, r]) => other !== id && !!r.stream?.holding)?.[1].info.name ?? null,
      now: this.now,
      mac: this.mac,
      ...(this.backend.revealInFolder ? { reveal: (path: string) => this.backend.revealInFolder!(path) } : {}),
    });
  }

  /**
   * 建远程桌面标签 id 的控制器。initial 是放进 rdps 之前的 SessionInfo；
   * adopt 是从别的窗口搬来时带的状态（importSession）
   */
  private rdpController(
    id: string,
    options: OpenSessionOptions,
    initial: () => SessionInfo,
    adopt?: { ref: string | null; state: RdpMoveState },
  ): RdpController {
    return new RdpController(options, {
      rdp: this.backend.rdp ?? null,
      knownHosts: this.knownHosts,
      secrets: this.backend.secrets,
      info: () => this.rdps.get(id)?.info ?? initial(),
      update: (patch) => {
        this.update(id, patch);
        // 远程桌面连上了：等着经远程桌面安装、更新高性能组件的接着做
        if (patch.status === 'connected') this.rdps.get(id)?.stream?.rdpConnected();
      },
      askPassword: (target) => this.passwordPrompt(target),
      askCert: (question) => this.rdpCertPrompt(question),
      askLogin: (question) => this.rdpLoginPrompt(question),
      connectStatus: this.connectStatus,
      now: this.now,
      mac: this.mac,
      ...(adopt ? { adopt } : {}),
    });
  }

  /** 远程桌面标签的控制器（components/rdp/ 用）；不是远程桌面标签、标签已关时返回 null */
  rdp(id: string | null): RdpController | null {
    return id ? (this.rdps.get(id)?.ctl ?? null) : null;
  }

  /** 远程桌面标签的高性能模式控制器（components/stream/ 用）；没有高性能模式、不是远程桌面标签时返回 null */
  stream(id: string | null): StreamController | null {
    return id ? (this.rdps.get(id)?.stream ?? null) : null;
  }

  /** 本窗口的远程桌面标签能用高性能模式（平台有、不在小窗里） */
  get streamSupported(): boolean {
    return !!this.backend.stream && this.streamEnabled;
  }

  /** 某个保存过的连接现在开着的远程桌面标签（连接设置里的「卸载…」等要经它操作）；没开着为 null */
  rdpTabOf(serverId: string): string | null {
    for (const [id, r] of this.rdps) if (r.info.serverId === serverId && r.stream) return id;
    return null;
  }

  /** 本机剪贴板（SshBackend.clipboard），远程桌面的视图用；平台没有时为 null，视图改用浏览器接口 */
  get clipboard(): ClipboardPlatform | null {
    return this.backend.clipboard ?? null;
  }

  /**
   * 打开会话的信息页，已经开着就切过去。新开的放在这个会话的组的最后；
   * 这是会话的第一个信息页时成组，颜色挑一个别的组没在用的。组收着的话展开
   */
  openInfo(sessionId: string, kind: InfoKind): string | null {
    const entry = this.entries.get(sessionId);
    if (!entry) return null;
    const { tabs, groups } = this.snapshot;
    const existing = tabs.find((t) => t.info === kind && t.session?.id === sessionId);
    if (existing) {
      this.snapshot = { ...this.snapshot, activeId: existing.id, groups: withExpanded(groups, sessionId) };
      this.emit();
      return existing.id;
    }
    let last = -1;
    tabs.forEach((t, i) => {
      if (t.session?.id === sessionId) last = i;
    });
    if (last < 0) return null;
    const id = `i${++this.seq}`;
    const next = [...tabs.slice(0, last + 1), { id, session: entry.info, info: kind }, ...tabs.slice(last + 1)];
    const group = groups[sessionId];
    this.snapshot = {
      tabs: next,
      activeId: id,
      groups: { ...groups, [sessionId]: group ? { ...group, collapsed: false } : { color: pickGroupColor(groups), collapsed: false } },
    };
    this.emit();
    this.syncDetail(entry);
    return id;
  }

  /** 收起 / 展开会话的标签组。收起时选中的标签在组里，就切到组外最近的标签，组外没有标签就开一个新标签页 */
  toggleGroup(sessionId: string): void {
    const group = this.snapshot.groups[sessionId];
    if (!group) return;
    // 收起组就是把这个会话收起来，它在并排里的话先取消并排，标签顺序先还原成各组连在一起，再找附近的标签
    if (!group.collapsed && this.pairOf(sessionId)) {
      this.pairList = this.pairList.filter((p) => p.left !== sessionId && p.right !== sessionId);
      this.normalizePairs();
    }
    const groups = { ...this.snapshot.groups, [sessionId]: { ...group, collapsed: !group.collapsed } };
    if (group.collapsed) {
      this.snapshot = { ...this.snapshot, groups };
      this.emit();
      return;
    }
    const { tabs, activeId } = this.snapshot;
    const inGroup = (t: TabInfo) => t.session?.id === sessionId;
    const active = tabs.find((t) => t.id === activeId);
    if (!active || !inGroup(active)) {
      this.snapshot = { ...this.snapshot, groups };
      this.emit();
      return;
    }
    const visible = (t: TabInfo) => !inGroup(t) && !(t.session && groups[t.session.id]?.collapsed);
    const first = tabs.findIndex(inGroup);
    let lastIndex = first;
    tabs.forEach((t, i) => {
      if (inGroup(t)) lastIndex = i;
    });
    const after = tabs.slice(lastIndex + 1).find(visible);
    const before = tabs.slice(0, first).reverse().find(visible);
    const target = after ?? before;
    this.snapshot = { ...this.snapshot, groups, activeId: target?.id ?? activeId };
    this.emit();
    if (!target) this.openNewTab();
  }

  activate(id: string): void {
    const tab = this.snapshot.tabs.find((t) => t.id === id);
    if (this.snapshot.activeId === id || !tab) return;
    const sid = tab.session?.id;
    this.snapshot = { ...this.snapshot, activeId: id, groups: sid ? withExpanded(this.snapshot.groups, sid) : this.snapshot.groups };
    this.emit();
  }

  /** 关掉标签。关会话标签时它的信息页一起关；会话最后一个信息页关掉时组就散了 */
  closeTab(id: string): void {
    const closing = this.snapshot.tabs.find((t) => t.id === id);
    if (!closing) return;
    const owner = closing.session ? this.entries.get(closing.session.id) : undefined;
    const entry = closing.info ? undefined : owner;
    // 远程桌面标签：断开、停掉自动重连（它没有信息页）
    const rdp = closing.session && !closing.info ? this.rdps.get(closing.session.id) : undefined;
    if (rdp) {
      rdp.stream?.dispose();
      rdp.ctl.dispose();
      this.rdps.delete(rdp.info.id);
    }
    if (entry) {
      // 等着的 AI 请求马上得到答复；要在 term.dispose 之前
      entry.ai?.dispose('用户已关闭该 AI 标签页');
      entry.ai = null;
      entry.stopMonitor?.();
      // 还在连接的：让后端放弃这次连接，不留着套接字等超时
      entry.connecting?.abort();
      entry.connecting = null;
      entry.session?.close();
      // 文件区的剪贴板只在这个连接里有效，跟着清掉
      entry.files?.dispose();
      entry.term.dispose();
      entry.container.remove();
      this.entries.delete(id);
    }
    const tabs = this.removeTabs(closing, entry ? entry.info.id : null);
    if (owner && !entry) this.syncDetail(owner);
    // 始终保留至少一个标签
    if (tabs.length === 0) this.openNewTab();
  }

  /**
   * 从标签栏拿掉 closing；withInfoOf 不为 null 时连同这个会话的信息页一起（会话最后一个信息页没了组就散了）。
   * 选中的被拿掉了就选附近的。返回剩下的标签（关标签、搬去别的窗口共用）
   */
  private removeTabs(closing: TabInfo, withInfoOf: string | null): TabInfo[] {
    const { id } = closing;
    const index = this.snapshot.tabs.findIndex((t) => t.id === id);
    const gone = (t: TabInfo) => t.id === id || (withInfoOf !== null && t.session?.id === withInfoOf);
    const tabs = this.snapshot.tabs.filter((t) => !gone(t));
    const groups = { ...this.snapshot.groups };
    const sid = closing.session?.id;
    if (sid && !tabs.some((t) => t.info && t.session?.id === sid)) delete groups[sid];
    let activeId = this.snapshot.activeId;
    if (!tabs.some((t) => t.id === activeId)) {
      // 并排中当前那块被拿掉（关掉、移到新窗口）：另一块占满
      const p = this.pairOf(id);
      const partner = p ? (p.left === id ? p.right : p.left) : null;
      activeId = partner && activeId === id && tabs.some((t) => t.id === partner) ? partner : (pickNear(tabs, groups, index)?.id ?? null);
    }
    const target = tabs.find((t) => t.id === activeId);
    const targetSid = target?.session?.id;
    this.snapshot = { tabs, activeId, groups: targetSid ? withExpanded(groups, targetSid) : groups };
    this.emit();
    return tabs;
  }

  // ---------- 终端挂载 ----------

  attach(id: string, host: HTMLElement): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    host.appendChild(entry.container);
    if (!entry.term.element) entry.term.open(entry.container);
    this.fit(id);
    if (!entry.started) {
      entry.started = true;
      void this.connect(entry);
    }
    // 密码框之类的模态窗开着时不抢焦点，不然输入的密码会打进这个终端；模态窗关掉后由 focusActive 还回来。
    // 并排时两块一起挂上，只有当前那块拿焦点，不然键盘输入会进另一台服务器（docs/specs/split-view.md）
    if (!hasOpenModal() && this.snapshot.activeId === id) entry.term.focus();
  }

  detach(id: string): void {
    this.entries.get(id)?.container.remove();
  }

  fit(id: string): void {
    const entry = this.entries.get(id);
    // 不在 DOM 里或尺寸为 0 时 fit 会算出 NaN
    if (entry?.container.isConnected && entry.container.clientWidth > 0 && entry.container.clientHeight > 0) {
      entry.fit.fit();
    }
  }

  focus(id: string): void {
    this.entries.get(id)?.term.focus();
    this.rdps.get(id)?.ctl.focus();
  }

  /** 选中的是会话标签（不是信息页）就把焦点放进它的终端（远程桌面是画面）；模态窗全部关掉后用 */
  focusActive(): void {
    const tab = this.snapshot.tabs.find((t) => t.id === this.snapshot.activeId);
    const sid = tab && !tab.info ? tab.session?.id : undefined;
    const entry = sid ? this.entries.get(sid) : undefined;
    if (entry?.container.isConnected) entry.term.focus();
    if (sid) this.rdps.get(sid)?.ctl.focus();
  }

  /** 命令栏输入框里还没发出去的命令，每个会话一份 */
  getDraft(id: string): string {
    return this.entries.get(id)?.draft ?? '';
  }

  setDraft(id: string, text: string): void {
    const entry = this.entries.get(id);
    if (entry) entry.draft = text;
  }

  getMonitor(id: string | null): MonitorStore | null {
    return id ? (this.entries.get(id)?.monitor ?? null) : null;
  }

  getFiles(id: string | null): FileBrowser | null {
    return id ? (this.entries.get(id)?.files ?? null) : null;
  }

  /** 连着的会话（编辑远程文件用），没连上返回 null */
  connected(id: string): { session: SshSession; info: SessionInfo } | null {
    const entry = this.entries.get(id);
    return entry?.session && entry.info.status === 'connected' ? { session: entry.session, info: entry.info } : null;
  }

  getSystemInfo(id: string): Store<SystemInfoState> | null {
    return this.entries.get(id)?.sysInfo ?? null;
  }

  /** 系统信息还没取过（或上次失败了）就去取；没连上时什么也不做 */
  loadSystemInfo(id: string): void {
    const entry = this.entries.get(id);
    const session = entry?.session;
    if (!entry || !session || entry.info.status !== 'connected') return;
    const state = entry.sysInfo.get().status;
    if (state === 'loading' || state === 'ok') return;
    const attempt = entry.attempt;
    const current = () => this.entries.has(id) && entry.attempt === attempt;
    entry.sysInfo.set({ status: 'loading' });
    session.systemInfo().then(
      (info) => {
        if (current()) entry.sysInfo.set({ status: 'ok', info });
      },
      (err: unknown) => {
        if (current()) entry.sysInfo.set({ status: 'error', message: errorMessage(err) });
      },
    );
  }

  // ---------- 外观 ----------

  applyLook(look: TerminalLook): void {
    this.look = look;
    for (const entry of this.entries.values()) {
      entry.term.options.theme = this.themeFor(entry);
      entry.term.options.fontSize = look.fontSize;
      // 换字体后 xterm 重新量字宽，下面的 fit 按新字宽重算行列数
      entry.term.options.fontFamily = look.fontFamily;
    }
    if (this.snapshot.activeId) this.fit(this.snapshot.activeId);
  }

  // ---------- 搜索 ----------

  /**
   * 在会话的终端输出里找 query，往上翻才看得到的也算。返回有没有找到。
   * typing：边打字边找，当前这处还对得上就不动；next / prev：跳到下一处 / 上一处
   */
  find(id: string, query: string, step: 'typing' | 'next' | 'prev'): boolean {
    const entry = this.entries.get(id);
    if (!entry) return false;
    const colors = FIND_COLORS[this.look.isLight ? 'light' : 'dark'];
    const opts: ISearchOptions = {
      decorations: {
        matchBackground: colors.match,
        matchOverviewRuler: colors.match,
        activeMatchBackground: colors.active,
        activeMatchColorOverviewRuler: colors.active,
      },
    };
    if (!query) {
      entry.search.clearDecorations();
      return false;
    }
    if (!entry.finding) {
      entry.finding = true;
      entry.term.options.theme = this.themeFor(entry);
    }
    if (step === 'prev') return entry.search.findPrevious(query, opts);
    return entry.search.findNext(query, { ...opts, incremental: step === 'typing' });
  }

  /** 搜索结果数量变了就通知，返回取消订阅 */
  onFindResults(id: string, listener: (r: FindResults) => void): () => void {
    const entry = this.entries.get(id);
    if (!entry) return () => {};
    const sub = entry.search.onDidChangeResults(({ resultIndex, resultCount }) =>
      listener({ index: resultIndex + 1, count: resultCount }),
    );
    return () => sub.dispose();
  }

  /** 关掉搜索时去掉高亮，选中色换回来 */
  clearFind(id: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.search.clearDecorations();
    if (entry.finding) {
      entry.finding = false;
      entry.term.options.theme = this.themeFor(entry);
    }
  }

  /**
   * 当前这一处是靠“选中”标出来的，而 xterm 画选中的格子时会盖掉高亮色，
   * 所以搜索期间把选中色换成橙色，当前这处才和其他找到的分得开
   */
  private themeFor(entry: Entry): ITheme {
    if (!entry.finding) return this.look.theme;
    const active = FIND_COLORS[this.look.isLight ? 'light' : 'dark'].active;
    return { ...this.look.theme, selectionBackground: active, selectionInactiveBackground: active };
  }

  /** 终端里选中的文字（只取第一行），打开搜索时拿来当默认关键字 */
  selectedText(id: string): string {
    return this.entries.get(id)?.term.getSelection().split('\n')[0]?.trim() ?? '';
  }

  // ---------- 终端右键菜单、≡ 菜单 ----------

  /**
   * 终端里的程序（开了鼠标的 tmux、vim 等）在接收鼠标点击：这时右键交给程序，不弹右键菜单，
   * 按住 Shift 再右键才弹（和 xterm 按住 Shift 选文字的规矩一样）
   */
  mouseTracking(id: string): boolean {
    const mode = this.entries.get(id)?.term.modes.mouseTrackingMode;
    return !!mode && mode !== 'none';
  }

  /** 终端里有没有选中的文字 */
  hasSelection(id: string): boolean {
    return this.entries.get(id)?.term.hasSelection() ?? false;
  }

  /** 选中的文字原样（多行），和按 ⌘C 复制的一样 */
  selection(id: string): string {
    return this.entries.get(id)?.term.getSelection() ?? '';
  }

  /**
   * 把剪贴板里的文字粘贴进终端。经过 xterm 的粘贴处理（换行换成回车、shell 开了括号粘贴模式就包上），
   * 和在终端里按 ⌘V 一样，再按所有者的输入送出。没连上返回 false
   */
  paste(id: string, text: string): boolean {
    const entry = this.entries.get(id);
    if (!entry?.session || entry.info.status !== 'connected' || !entry.term.element) return false;
    entry.term.paste(text);
    return true;
  }

  /** 清空终端内容（屏幕和回滚区，留下光标所在的那一行）。全屏程序开着时不做，返回 false */
  clearTerminal(id: string): boolean {
    const entry = this.entries.get(id);
    return entry ? clearTerminal(entry.term) : false;
  }

  // ---------- 命令 ----------

  /** 发到指定会话；没连上时返回 false。enter 为 false 时只放进终端、不按回车，也不记历史（没有执行） */
  sendCommand(id: string, cmd: string, enter = true): boolean {
    const entry = this.entries.get(id);
    if (!entry?.session || entry.info.status !== 'connected') return false;
    this.ownerWrite(entry, enter ? `${cmd}\r` : cmd);
    if (enter) pushHistory(cmd, entry.info.name);
    return true;
  }

  /** 发到所有已连接的会话，返回发送数量；enter 同 sendCommand */
  sendToAll(cmd: string, enter = true): number {
    let count = 0;
    for (const entry of this.entries.values()) {
      if (entry.session && entry.info.status === 'connected') {
        this.ownerWrite(entry, enter ? `${cmd}\r` : cmd);
        count++;
      }
    }
    if (count > 0 && enter) pushHistory(cmd, count === 1 ? this.onlyConnectedName() : `全部会话（${count}）`);
    return count;
  }

  /** 连着的会话数，远程桌面也算（关窗口前的确认用） */
  connectedCount(): number {
    let n = 0;
    for (const e of this.entries.values()) if (e.info.status === 'connected') n++;
    for (const r of this.rdps.values()) if (r.info.status === 'connected') n++;
    return n;
  }

  private onlyConnectedName(): string {
    for (const e of this.entries.values()) if (e.info.status === 'connected') return e.info.name;
    return '';
  }

  /** 主动断开：标签留着，终端里提示一行，之后可以重连。远程桌面还会放弃正在进行的连接、停掉自动重连 */
  disconnect(id: string): void {
    const rdp = this.rdps.get(id);
    if (rdp?.stream?.active) rdp.stream.disconnect();
    else rdp?.ctl.disconnect();
    const entry = this.entries.get(id);
    const session = entry?.session;
    if (!entry || !session || entry.info.status !== 'connected') return;
    // 先作废这次连接的回调，后端随后报的结束就不会再写一遍提示
    entry.attempt++;
    entry.ai?.detach('用户已断开连接');
    this.teardown(entry);
    session.close();
    this.update(id, { status: 'closed', error: null, exitCode: null });
    entry.term.write('\r\n\x1b[90m[连接已断开，按回车键重新连接]\x1b[0m\r\n');
  }

  // ---------- AI 标签页（core/ai-channel.ts 用） ----------

  /** 会话的 shell 状态机；不是 AI 标签页返回 null */
  aiShell(id: string): AiShell | null {
    return this.entries.get(id)?.ai ?? null;
  }

  /** 这台服务器开着的 AI 标签页（同一时刻最多一个） */
  aiSessionFor(serverId: string): SessionInfo | null {
    for (const e of this.entries.values()) if (e.ai && e.info.ai && e.info.serverId === serverId) return e.info;
    return null;
  }

  /** 会话在平台后端里的编号（文件工具交还平台用）。重连后是新的后端会话、编号会变，所以每次现取；没连着或平台不提供时为 null */
  aiSessionRef(id: string): string | null {
    return this.entries.get(id)?.session?.ref ?? null;
  }

  /** 去掉 AI 标志（停止 AI 使用）：标签和连接都留着，变成普通会话。等着的 AI 请求得到 reason */
  clearAi(id: string, reason: string): void {
    const entry = this.entries.get(id);
    if (!entry?.ai) return;
    entry.ai.dispose(reason);
    entry.ai = null;
    this.update(id, { ai: null });
  }

  /**
   * AI 结束使用（close_session）：去掉 AI 标志并断开连接，终端里写「[AI 已结束使用]」和重连提示。
   * 之后所有者按回车键重连，就是普通会话
   */
  endAiSession(id: string, reason: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    entry.ai?.dispose(reason);
    entry.ai = null;
    const { status } = entry.info;
    if (status === 'connected' && entry.session) {
      const session = entry.session;
      entry.attempt++;
      this.teardown(entry);
      session.close();
      this.update(id, { status: 'closed', error: null, exitCode: null, ai: null });
      entry.term.write(AI_ENDED_LINE + RECONNECT_HINT);
    } else if (status === 'connecting') {
      entry.attempt++;
      entry.connecting?.abort();
      entry.connecting = null;
      this.update(id, { status: 'closed', error: null, exitCode: null, ai: null });
      entry.term.write(AI_ENDED_LINE + RECONNECT_HINT);
    } else {
      // 已经断开：重连提示之前写过了
      this.update(id, { ai: null });
      entry.term.write(AI_ENDED_LINE);
    }
  }

  /** 断开的会话走界面挂上的重连流程（和在终端里按回车键一样，按连接管理器里的最新设置） */
  requestReconnect(id: string): Promise<void> {
    const holder = this.entries.get(id) ?? this.rdps.get(id);
    if (!holder) return Promise.resolve();
    return Promise.resolve().then(() => this.reconnectRequest(holder.info));
  }

  /** 所有者的输入（终端里敲的、命令栏发的）：AI 标签页要经过状态机，它据此判断终端忙不忙。正在搬家时先攒着 */
  private ownerWrite(entry: Entry, text: string): void {
    if (entry.held !== null) {
      entry.held += text;
      return;
    }
    if (entry.ai) entry.ai.ownerInput(text);
    else entry.session?.write(encoder.encode(text));
  }

  /** 重连。fresh 是连接管理器里的最新设置（用齿轮改过的这时生效），不给就照上次的连 */
  reconnect(id: string, fresh?: OpenSessionOptions): void {
    // 远程桌面：不管 fresh 里的 proto，标签照旧是远程桌面；高性能模式下重新开始串流
    const rdp = this.rdps.get(id);
    if (rdp?.stream?.active) rdp.stream.retry();
    else rdp?.ctl.reconnect(fresh);
    const entry = this.entries.get(id);
    if (!entry || entry.info.status === 'connecting' || entry.info.status === 'connected') return;
    if (fresh) {
      entry.options = keepLegacyOnce({ ...fresh, auth: authForReconnect(fresh, entry.options) }, entry.options);
      const { serverId, name, host, port, user } = fresh;
      this.update(id, { serverId, name, host, port, user });
    }
    entry.term.write('\r\n\x1b[90m[正在重新连接…]\x1b[0m\r\n');
    // 用户要求的重连：服务器要密码的话可以再问一次
    entry.passwordAsked = false;
    // 监控数据和系统信息留到连上再清：连不上时信息页还能看断开前的数据，和顶上的提示对得上
    this.update(id, { status: 'connecting', error: null, exitCode: null, fingerprint: null });
    void this.connect(entry);
  }

  // ---------- 移到别的窗口（docs/specs/tab-windows.md） ----------

  /** 会话标签现在能不能移到别的窗口：能移为 null，不能时是原因（文字见 session-move.ts 的 MOVE_BLOCK_TEXT） */
  moveBlock(id: string): MoveBlock | null {
    const entry = this.entries.get(id);
    if (entry) return moveBlockOf({ status: entry.info.status, rdpWaiting: false, transfers: entry.files?.transferring() ?? false });
    const rdp = this.rdps.get(id);
    if (rdp?.stream?.active) return 'stream';
    if (rdp) return moveBlockOf({ status: rdp.info.status, rdpWaiting: rdp.ctl.waiting, transfers: false });
    return null;
  }

  /**
   * 搬出：暂停后端推送、打包、把标签（连同它的信息页）从本窗口拿掉，连接不关。
   * 不能移、或者暂停没成功时本窗口状态不变并抛错；暂停之后出了错，在原位接回同一条连接（编号不变）再抛错
   */
  async exportSession(id: string): Promise<SessionPack> {
    const rdp = this.rdps.get(id);
    if (rdp) return this.exportRdp(id, rdp);
    const entry = this.entries.get(id);
    if (!entry) throw new Error('会话不存在或已关闭');
    const block = this.moveBlock(id);
    if (block) throw new Error(MOVE_BLOCK_TEXT[block]);
    if (this.moving.has(id)) throw new Error('该会话正在移动');
    const unsupported = (s: SshSession | null) => s !== null && (!s.detach || !s.ref);
    if (unsupported(entry.info.status === 'connected' ? entry.session : null)) throw new Error('当前平台不支持移动会话');
    this.moving.add(id);
    // 暂停推送之后写进去的到不了服务器（后端只认会话现在所在的窗口），所以从这里起所有者敲的字先攒着、
    // AI 的发命令和送输入先等着（core/ai-shell.ts 的 freeze）；搬成了一起带过去，没搬成在原处接着发
    entry.held = '';
    entry.ai?.freeze();
    let gone = false;
    try {
      // 0. AI 标签页：正在装钩子的（最多几秒）先等装完，那一小会儿攒着的输出和按键带不过去。等的时候可能变了，再查一遍
      if (entry.ai) {
        await entry.ai.settled();
        if (this.entries.get(id) !== entry) throw new Error('会话不存在或已关闭');
        const again = this.moveBlock(id);
        if (again) throw new Error(MOVE_BLOCK_TEXT[again]);
      }
      const live = entry.info.status === 'connected' ? entry.session : null;
      if (unsupported(live)) throw new Error('当前平台不支持移动会话');
      // 1. 连着的：暂停推送，等暂停前的输出都画进终端、回执发完。没连着的也要等：刚断开、刚连接失败时，
      //    最后的输出和失败原因可能还在终端的写入队列里，不等就打不进包
      const paused = live ? await this.pause(entry, live) : null;
      if (!live) {
        await new Promise<void>((resolve) => entry.term.write('', resolve));
        // 等的时候可能被关掉、或者按了回车开始重连，再查一遍
        if (this.entries.get(id) !== entry) throw new Error('会话不存在或已关闭');
        const again = this.moveBlock(id);
        if (again) throw new Error(MOVE_BLOCK_TEXT[again]);
      }
      // 2. 打包
      let pack: SshPack;
      try {
        pack = this.packEntry(entry, paused?.ref ?? null);
      } catch (err) {
        if (paused?.ref) await this.adoptInPlace(entry, paused.ref, paused);
        throw err;
      }
      // 暂停期间敲的字：连着的带过去，接上以后再发；没连着的发不出去，不带
      if (entry.held && pack.ref !== null) pack.input = entry.held;
      // 3. 本窗口不再管它：连接不关
      this.dropEntry(entry);
      gone = true;
      return pack;
    } finally {
      this.moving.delete(id);
      if (!gone) this.thawInput(entry);
    }
  }

  /** 没搬成：AI 的发命令、送输入接着走；暂停期间所有者敲的字在原处补发（已经断开的发不出去，丢掉） */
  private thawInput(entry: Entry): void {
    const held = entry.held;
    entry.held = null;
    entry.ai?.thaw();
    if (held && entry.session && entry.info.status === 'connected') this.ownerWrite(entry, held);
  }

  /**
   * 搬进：建标签、恢复界面状态、接上后端（不重连）。before 是插在哪个标签前面，null 或找不到放最后；选中新标签。
   * 返回新标签的 id。接不上时标签照样留着，状态是出错，终端里写原因和重连提示。
   * AI 标签页：终端内容写完后恢复状态机（包里没有状态机的新建一个，接上后重新装钩子）。
   * opts.onTab：标签放进标签栏之前同步调用（会话总表 core/session-registry.ts 在这时把新编号记到稳定编号名下）
   */
  async importSession(pack: SessionPack, before: string | null = null, opts: { onTab?: (id: string) => void } = {}): Promise<string> {
    if (pack.kind === 'rdp') return this.importRdp(pack, before, opts.onTab);
    const id = `s${++this.seq}`;
    const entry = this.createTerminal(
      id,
      pack.options,
      () => ({ ...pack.info, id }),
      () => null,
    );
    // 连接在别的窗口建好了，终端显示出来时不再连
    entry.started = true;
    entry.cwdFromOsc = pack.cwdFromOsc;
    entry.shellHost = pack.shellHost;
    entry.draft = pack.draft;
    entry.passwordAsked = pack.passwordAsked;
    entry.monitor.set(pack.monitor);
    // 先按原来的大小写回内容（换行位置才对得上），写完再接后端，排着的输出接在后面
    const { data, cols, rows } = pack.term;
    entry.term.resize(cols, rows);
    await new Promise<void>((resolve) => entry.term.write(data, resolve));
    if (pack.info.ai) {
      entry.ai = restoreAi(entry.term, pack.ai);
      // 暂停期间连接已经结束、包里却是连着的（不该有）：别让等着的调用一直等
      if (pack.ref === null && pack.ai?.phase === 'ready') entry.ai.detach('AI 标签页未连接');
    }
    opts.onTab?.(id);
    this.insertTab(entry.info, before);
    if (pack.ref !== null) await this.adoptInto(entry, pack.ref, pack.files, { cols, rows });
    // 原窗口暂停期间所有者敲的字：接上以后照常发（接不上就发不出去）
    if (pack.input && entry.session && this.entries.get(id) === entry) this.ownerWrite(entry, pack.input);
    return id;
  }

  /** 正在搬出的会话：连着点两次时第二次不做 */
  private readonly moving = new Set<string>();

  /**
   * 远程桌面搬出：控制器松开按键、暂停推送、交出状态（core/rdp/controller.ts 的 exportState），再把标签拿掉（它没有信息页）。
   * 不能移、暂停没成功时什么都不动并抛错
   */
  private async exportRdp(id: string, holder: RdpHolder): Promise<RdpPack> {
    const block = this.moveBlock(id);
    if (block) throw new Error(MOVE_BLOCK_TEXT[block]);
    if (this.moving.has(id)) throw new Error('该会话正在移动');
    this.moving.add(id);
    try {
      const { ref, options, state } = await holder.ctl.exportState();
      const pack: RdpPack = { v: PACK_VERSION, kind: 'rdp', ref, info: { ...holder.info, rdp: state.tab }, options, rdp: state };
      holder.stream?.dispose();
      this.rdps.delete(id);
      const closing = this.snapshot.tabs.find((t) => t.id === id) ?? { id, session: holder.info, info: null };
      const tabs = this.removeTabs(closing, null);
      if (tabs.length === 0) this.openNewTab();
      return pack;
    } finally {
      this.moving.delete(id);
    }
  }

  /**
   * 远程桌面搬进：建标签和带着原状态的控制器，插在 before 前面并选中。视图挂上（start）时控制器才接上连接，不重新连；
   * 包里没连着（ref 为 null）的只恢复界面
   */
  private importRdp(pack: RdpPack, before: string | null, onTab?: (id: string) => void): string {
    const state = parseRdpMoveState(pack.rdp);
    if (!state || (pack.ref !== null && state.facts === null)) throw new Error('会话数据已损坏');
    const id = `s${++this.seq}`;
    const info: SessionInfo = { ...pack.info, id, kind: 'rdp', rdp: state.tab };
    const ctl = this.rdpController(id, pack.options, () => info, { ref: pack.ref, state });
    // 以前的包里的标签状态由控制器换成现在的样子（分辨率挪出显示方式，见 rdp/controller.ts 的 migrateRdpTab）
    info.rdp = ctl.tabState;
    this.rdps.set(id, { info, ctl, stream: this.streamController(id, ctl, pack.options.serverId) });
    onTab?.(id);
    this.insertTab(info, before);
    return id;
  }

  /**
   * 搬出时暂停推送：停监控 → 后端 detach（兑现时暂停前的输出都已交给 onData）→ 等 xterm 写完 → 把攒着的回执发掉。
   * 返回后端编号和后端那头终端的大小；暂停期间连接已经结束（结束提示已经写进终端）时 ref 为 null。暂停没成功时恢复监控再抛错。
   * 调之前 exportSession 已经冻结了输入（entry.held、AiShell.freeze）
   */
  private async pause(entry: Entry, session: SshSession): Promise<{ ref: string | null; cols: number; rows: number }> {
    // 信息页不跟过去：让后端别再顺带多取进程、网络。这两个请求和 detach 的到达顺序没有保证，桌面端的 Rust 在暂停时
    // 自己也会停监控、复位详情（src-tauri/src/commands.rs 的 detach_session），这里照发是给别的平台
    if (entry.detail.procs || entry.detail.sockets) session.setMonitorDetail({ procs: false, sockets: false });
    entry.stopMonitor?.();
    entry.stopMonitor = null;
    try {
      await session.detach!();
    } catch (err) {
      if (this.entries.get(entry.info.id) === entry && entry.session === session) this.startMonitor(entry, session);
      throw err;
    }
    if (this.entries.get(entry.info.id) !== entry) throw new Error('会话不存在或已关闭');
    // 之后这个会话对象不再有回调，敲的字、改的大小也不再发给它
    for (const l of entry.inputListeners) l.dispose();
    entry.inputListeners = [];
    const { cols, rows } = entry.term;
    await new Promise<void>((resolve) => entry.term.write('', resolve));
    // 新窗口从零开始攒回执：这里攒着的不发掉，后端就永远少收这一截
    entry.acks?.flushNow();
    return { ref: entry.session === session ? session.ref! : null, cols, rows };
  }

  private packEntry(entry: Entry, ref: string | null): SshPack {
    const serializer = new SerializeAddon();
    entry.term.loadAddon(serializer);
    let data: string;
    try {
      // 屏幕和整个回滚区，含颜色、光标位置、备用屏幕
      data = serializer.serialize();
    } finally {
      serializer.dispose();
    }
    return {
      v: PACK_VERSION,
      kind: 'ssh',
      ref,
      info: entry.info,
      options: entry.options,
      term: { data, cols: entry.term.cols, rows: entry.term.rows },
      cwdFromOsc: entry.cwdFromOsc,
      shellHost: entry.shellHost,
      draft: entry.draft,
      passwordAsked: entry.passwordAsked,
      files: ref === null ? null : (entry.files?.exportState() ?? null),
      monitor: entry.monitor.get(),
      // 放在最后：导出后状态机就作废了，前面任何一步出错都还能原样接回
      ai: entry.ai?.exportState() ?? null,
    };
  }

  /** 搬出的最后一步：标签连同它的信息页从本窗口拿掉，拿空了补一个新标签页。不调 session.close()，连接归新窗口 */
  private dropEntry(entry: Entry): void {
    const id = entry.info.id;
    // 旧连接万一还有迟到的回调，一律丢掉
    entry.attempt++;
    this.teardown(entry);
    // 状态机已导出（作废），新窗口里有恢复出来的那个
    entry.ai = null;
    entry.term.dispose();
    entry.container.remove();
    this.entries.delete(id);
    const closing = this.snapshot.tabs.find((t) => t.id === id) ?? { id, session: entry.info, info: null };
    const tabs = this.removeTabs(closing, id);
    if (tabs.length === 0) this.openNewTab();
  }

  /** 搬出时暂停之后出了错：在原位接回同一条连接，标签、终端内容、编号都不变 */
  private async adoptInPlace(entry: Entry, ref: string, remote: { cols: number; rows: number }): Promise<void> {
    let files: FilesPack | null = null;
    try {
      files = entry.files?.exportState() ?? null;
    } catch {
      files = null;
    }
    // 文件区换成接在新会话对象上的
    entry.files?.dispose();
    entry.files = null;
    entry.session = null;
    entry.acks = null;
    // AI 的状态机还往旧的会话对象写字：导出再恢复，接上后 resume 到新的会话对象上（不重新装钩子）。
    // 导出不了（不该有）就当断开处理，接上后重新装钩子
    const ai = entry.ai;
    if (ai) {
      try {
        const state = ai.exportState();
        entry.ai = state ? AiShell.restore(entry.term, state) : null;
      } catch (err) {
        if (err instanceof AiMoved) entry.ai = new AiShell(entry.term);
        else ai.detach(AI_REINIT);
      }
    }
    await this.adoptInto(entry, ref, files, remote);
  }

  /**
   * 接上一条 detach 过的连接（从别的窗口搬来的，或本窗口搬出失败要接回的）：排着的输出按序补进终端，
   * 再挂上输入、监控、文件区。remote 是后端那头终端的大小，和现在的不同就改过去。
   * 接不上时状态改成出错，终端里写原因和重连提示；暂停期间连接已经结束的，补来的结束通知照常处理
   */
  private async adoptInto(entry: Entry, ref: string, files: FilesPack | null, remote: { cols: number; rows: number }): Promise<void> {
    const id = entry.info.id;
    const attempt = ++entry.attempt;
    const current = () => this.entries.get(id) === entry && entry.attempt === attempt;
    const acks = new AckBatcher();
    const handlers = this.shellHandlers(entry, current, acks);
    let ended = false;
    try {
      if (!this.backend.adopt) throw new Error('当前平台不支持移动会话');
      // 排着的输出可能在兑现之前就补过来：回执先攒着，接上去处时一并发
      const session = await this.backend.adopt(
        ref,
        { hostKeyFingerprint: entry.info.fingerprint },
        {
          onData: handlers.onData,
          onExit: (code, reason) => {
            ended = true;
            handlers.onExit(code, reason);
          },
        },
      );
      if (!current()) {
        // 接上之前标签已被关掉
        session.close();
        return;
      }
      if (ended) return;
      entry.session = session;
      entry.acks = acks;
      acks.attach((n) => session.ack(n));
      entry.inputListeners = this.listenInput(entry, session);
      const { term } = entry;
      if (term.cols !== remote.cols || term.rows !== remote.rows) session.resize(term.cols, term.rows);
      this.startMonitor(entry, session);
      entry.files = new FileBrowser(session, {
        preload: () => preloadSubfolders.get(),
        self: this.fileSelf(entry, session),
        ...(files ? { restore: files } : {}),
      });
      void entry.files.init();
      // AI 标签页：接着用原来的模式和口令，不重新装钩子（包里没有状态机的这时装）
      entry.ai?.resume((text) => session.write(encoder.encode(text)));
    } catch (err) {
      if (!current()) return;
      const message = errorMessage(err);
      // 等着的 AI 调用马上得到原因
      entry.ai?.detach(`连接已断开：${message}`);
      this.update(id, { status: 'error', error: message });
      // 等写进终端再返回：调用方（搬进的窗口）拿到的标签里已经有原因
      await new Promise<void>((resolve) => entry.term.write(`\r\n\x1b[33m[连接已断开：${message}]\x1b[0m\r\n${RECONNECT_HINT}`, resolve));
    }
  }

  /** 文件区在服务器之间复制时的身份（core/file-browser.ts 的 self）：连接名、认服务器用的主机键、现在的后端会话号 */
  private fileSelf(entry: Entry, session: SshSession): { server: string; hostKey: string; ref: () => string | null } {
    return { server: entry.info.name, hostKey: serverKey(entry.info.host, entry.info.port, entry.info.user), ref: () => session.ref ?? null };
  }

  /** 搬进来的标签：插在 before 前面（null 或找不到时放最后），并选中它 */
  private insertTab(info: SessionInfo, before: string | null): void {
    const tab: TabInfo = { id: info.id, session: info, info: null };
    const tabs = [...this.snapshot.tabs];
    const at = before === null ? -1 : tabs.findIndex((t) => t.id === before);
    tabs.splice(at < 0 ? tabs.length : at, 0, tab);
    this.snapshot = { ...this.snapshot, tabs, activeId: info.id };
    this.emit();
  }

  // ---------- 内部 ----------

  /** `trustOnce`：用户选了“只连这一次”时临时加上的一行指纹记录，不保存 */
  private async connect(entry: Entry, trustOnce = ''): Promise<void> {
    const { term, info } = entry;
    // 上次连接用到的旧算法：这次还没连上，状态栏不再标
    if (entry.info.legacy.length > 0) this.update(info.id, { legacy: [] });
    const attempt = ++entry.attempt;
    const current = () => this.entries.has(info.id) && entry.attempt === attempt;
    const knownHosts = await this.knownHosts.load();
    if (!current()) return;
    // 上一次还没连完的（主动断开后马上重连）先放弃
    entry.connecting?.abort();
    const connecting = new AbortController();
    entry.connecting = connecting;
    // “高级”页的设置每次连接时现取：在连接管理器里改了，重连就按新的连
    const settings = this.settingsFor(entry.options.serverId);
    if (settings.termType !== info.termType || settings.encoding !== info.encoding) {
      this.update(info.id, { termType: settings.termType, encoding: settings.encoding });
    }
    // 二次验证的弹框：这次连接结束（连上、失败、超时、标签关掉）时跟着关掉
    const asking = new AbortController();
    connecting.signal.addEventListener('abort', () => asking.abort(), { once: true });
    let verifyCancelled = false;
    const opts: ConnectOptions = {
      host: entry.options.host,
      port: entry.options.port,
      user: entry.options.user,
      auth: entry.options.auth,
      cols: term.cols,
      rows: term.rows,
      knownHosts: withTrustOnce(knownHosts, trustOnce),
      signal: connecting.signal,
      ...settings,
      // 服务器设置里开了，或者这个标签「仅本次允许」了（docs/specs/legacy-algorithms.md）
      legacyAlgorithms: settings.legacyAlgorithms || entry.options.legacyAlgorithms === true,
      onKeyboardInteractive: async (req) => {
        if (!current() || asking.signal.aborted) return null;
        const answers = await this.keyboardInteractivePrompt(info, cleanRequest(req), asking.signal).catch(() => null);
        if (answers === null && !asking.signal.aborted) verifyCancelled = true;
        return current() ? answers : null;
      },
    };
    const acks = new AckBatcher();
    // 重连可能换了服务器（齿轮里改过），登录 shell 的主机名、目录来源重新认
    entry.shellHost = null;
    entry.cwdFromOsc = false;
    try {
      const session = await this.backend.connect(opts, this.shellHandlers(entry, current, acks));
      if (entry.connecting === connecting) entry.connecting = null;
      if (!current()) {
        // 等待握手期间标签已被关掉
        session.close();
        return;
      }
      entry.session = session;
      entry.acks = acks;
      acks.attach((n) => session.ack(n));
      entry.inputListeners = this.listenInput(entry, session);
      // 握手期间窗口可能变过
      if (term.cols !== opts.cols || term.rows !== opts.rows) session.resize(term.cols, term.rows);
      // 上次连接留下的监控数据、系统信息到这时才清（重连失败时还要给信息页看）；系统信息页开着的话会重取
      entry.monitor.reset();
      entry.sysInfo.set({ status: 'idle' });
      this.startMonitor(entry, session);
      entry.files = new FileBrowser(session, { preload: () => preloadSubfolders.get(), self: this.fileSelf(entry, session) });
      void entry.files.init();
      // AI 标签页：每次连上（含重连）都重新装钩子
      entry.ai?.attach((text) => session.write(encoder.encode(text)));
      if (entry.info.serverId) recordConnectOk(entry.info.serverId, this.now(), this.connectStatus);
      this.update(info.id, { status: 'connected', fingerprint: session.hostKeyFingerprint, error: null, legacy: [...(session.legacyAlgorithms ?? [])] });
    } catch (err) {
      if (entry.connecting === connecting) entry.connecting = null;
      if (!current()) return;
      if (err instanceof HostKeyError) {
        void this.resolveHostKey(entry, err.problem);
        return;
      }
      // 服务器只支持旧算法：问用户（开关已开却仍报这个错时不再问，免得来回弹，按普通失败处理）
      if (err instanceof LegacyAlgorithmsError && !opts.legacyAlgorithms) {
        void this.resolveLegacy(entry, err, trustOnce);
        return;
      }
      // 二次验证的弹框里点了取消：和密码框取消一样，是“未连接”
      if (verifyCancelled) {
        this.update(info.id, { status: 'closed', error: '连接已取消', cancelled: true });
        term.write(`\r\n\x1b[90m[连接已取消]\x1b[0m\r\n${RECONNECT_HINT}`);
        return;
      }
      const message = errorMessage(err);
      const { auth } = entry.options;
      // 不带密码试过、服务器要密码（验证码答错不算）；私钥过了、服务器还要密码：问一次再重连
      const askable = (needsPassword(message) && isBlankPassword(auth)) || (needsKeyPassword(message) && auth.type === 'key');
      if (askable && !entry.passwordAsked) {
        void this.askPassword(entry, trustOnce);
        return;
      }
      // 输过的密码不对：不留着重连时再用，下次重连（没存密码时）重新问
      if (isAuthFailure(message)) entry.options = { ...entry.options, auth: withoutPassword(auth) };
      // 这一轮连接的最终结果。要在改状态之前记：core/ai-channel.ts 在状态变成 error 时同步读连续失败次数。
      // 取消、弹主机密钥框、弹密码框都在上面提前返回了，不记
      if (entry.info.serverId) recordConnectFail(entry.info.serverId, message, this.now(), this.connectStatus);
      this.update(info.id, { status: 'error', error: message });
      term.write(`\r\n\x1b[31m连接失败：${message}\x1b[0m\r\n${RECONNECT_HINT}`);
    } finally {
      asking.abort();
    }
  }

  /** 后端推来的输出和结束通知。current() 为 false 的（换了一次连接、标签关了、搬去了别的窗口）丢掉 */
  private shellHandlers(entry: Entry, current: () => boolean, acks: AckBatcher): ShellHandlers {
    const { term } = entry;
    return {
      onData: (data) => {
        // 画完再回执，后端据此决定要不要继续读，大量输出时内存不涨、Ctrl-C 马上停。
        // AI 标签页交给状态机：装钩子那一小会儿它攒着不画，但照样马上回执
        if (!current()) return;
        if (entry.ai) entry.ai.output(data, () => acks.done(data.length));
        else term.write(data, () => acks.done(data.length));
      },
      onExit: (code, reason) => {
        if (!current()) return;
        entry.ai?.detach(reason ? `连接已断开：${reason}` : `会话已结束${code === null ? '' : `，退出码 ${code}`}`);
        this.teardown(entry);
        this.update(entry.info.id, { status: 'closed', exitCode: code, error: reason });
        term.write(
          (reason
            ? `\r\n\x1b[33m[连接已断开：${reason}]\x1b[0m\r\n`
            : `\r\n\x1b[90m[会话已结束${code === null ? '' : `，退出码 ${code}`}]\x1b[0m\r\n`) + RECONNECT_HINT,
        );
      },
    };
  }

  /** 连着时终端里敲的字、改的大小发给后端 */
  private listenInput(entry: Entry, session: SshSession): IDisposable[] {
    const { term } = entry;
    return [
      term.onData((text) => this.ownerWrite(entry, text)),
      term.onBinary((text) => session.write(Uint8Array.from(text, (c) => c.charCodeAt(0)))),
      term.onResize(({ cols, rows }) => session.resize(cols, rows)),
    ];
  }

  /** 开始采监控；开着进程、网络页的，告诉后端顺带多取 */
  private startMonitor(entry: Entry, session: SshSession): void {
    entry.stopMonitor = session.watchMonitor((s) => entry.monitor.push(s), MONITOR_INTERVAL);
    if (entry.detail.procs || entry.detail.sockets) session.setMonitorDetail(entry.detail);
  }

  /** 连接“高级”页里生效的设置。按会话的 serverId 去连接清单里取最新的；快速连接用默认值 */
  private settingsFor(serverId: string | null): ConnectSettings {
    return connectSettings(getServer(hostsStore.get(), serverId)?.advanced);
  }

  /** 主机密钥没通过：问用户，按决定记下密钥后重连，或者停在这里。问的时候标签保持“连接中” */
  private async resolveHostKey(entry: Entry, problem: HostKeyProblem): Promise<void> {
    const { term, info } = entry;
    // 被吊销的密钥没有商量余地，不弹框
    const decision: HostKeyDecision =
      problem.kind === 'revoked' ? 'cancel' : await this.hostKeyPrompt(problem).catch(() => 'cancel' as const);
    if (!this.entries.has(info.id)) return;
    try {
      const outcome = await applyHostKeyDecision(this.knownHosts, problem, decision);
      if (outcome.retry) return void this.connect(entry, outcome.trustOnce);
    } catch (err) {
      const message = `保存主机密钥失败：${errorMessage(err)}`;
      this.update(info.id, { status: 'error', error: message });
      term.write(`\r\n\x1b[31m${message}\x1b[0m\r\n${RECONNECT_HINT}`);
      return;
    }
    if (problem.kind === 'unknown') {
      this.update(info.id, { status: 'closed', error: '连接已取消', cancelled: true });
      term.write(`\r\n\x1b[90m[连接已取消]\x1b[0m\r\n${RECONNECT_HINT}`);
    } else {
      const where = problem.port === 22 ? problem.host : `${problem.host}:${problem.port}`;
      const what = problem.kind === 'changed' ? '的密钥已改变' : '的密钥已被吊销';
      this.update(info.id, { status: 'error', error: new HostKeyError(problem).message });
      term.write(`\r\n\x1b[33m[已取消连接：主机 ${where} ${what}]\x1b[0m\r\n${RECONNECT_HINT}`);
    }
  }

  /**
   * 服务器只支持旧加密算法（docs/specs/legacy-algorithms.md）：问用户，问的时候标签保持“连接中”。
   * save：这台服务器的设置里打开开关并保存，再连；once：只记在这个标签上，再连；cancel：和主机密钥点取消一样是“未连接”。
   * AI 接入发起的连接也走这里，同样等人点（AI 不能替人允许）。`trustOnce` 原样带回重连
   */
  private async resolveLegacy(entry: Entry, err: LegacyAlgorithmsError, trustOnce: string): Promise<void> {
    const { term, info } = entry;
    const { serverId, host, port } = entry.options;
    const saved = getServer(hostsStore.get(), serverId);
    const canSave = !!saved && !saved.deletedAt && !hostsStore.readOnly;
    const decision: LegacyDecision = await this.legacyPrompt({ host, port, algorithmKind: err.algorithmKind, offered: err.offered, canSave }).catch(
      () => 'cancel' as const,
    );
    if (!this.entries.has(info.id)) return;
    if (decision === 'save' || decision === 'once') {
      // 等用户点的时候记录可能被改过、删掉了，按现在的保存
      const server = decision === 'save' && canSave ? getServer(hostsStore.get(), serverId) : null;
      if (server && !server.deletedAt) updateServer(server.id, { advanced: { ...server.advanced, legacyAlgorithms: true } });
      // 仅本次允许；点了保存却没存上（记录刚被删掉、连接清单只读）也照样放行这一次
      if (!this.settingsFor(serverId).legacyAlgorithms) entry.options = { ...entry.options, legacyAlgorithms: true };
      void this.connect(entry, trustOnce);
      return;
    }
    this.update(info.id, { status: 'closed', error: '连接已取消', cancelled: true });
    term.write(`\r\n\x1b[90m[连接已取消]\x1b[0m\r\n${RECONNECT_HINT}`);
  }

  /** 不带密码没连上，说明服务器要密码：问用户要，拿到后重连。问的时候标签保持“连接中”。
   *  私钥认证时是私钥过了、服务器还要密码：密码放进私钥认证里，带着私钥和密码重连。
   *  `trustOnce` 原样带回重连，免得“只接受本次”的主机密钥再问一遍 */
  private async askPassword(entry: Entry, trustOnce = ''): Promise<void> {
    const { term, info } = entry;
    entry.passwordAsked = true;
    const password = await this.passwordPrompt(info).catch(() => null);
    if (!this.entries.has(info.id)) return;
    if (password === null) {
      this.update(info.id, { status: 'closed', error: '连接已取消', cancelled: true });
      term.write(`\r\n\x1b[90m[连接已取消]\x1b[0m\r\n${RECONNECT_HINT}`);
      return;
    }
    const { auth } = entry.options;
    entry.options = { ...entry.options, auth: auth.type === 'key' ? { ...auth, password } : { type: 'password', password } };
    void this.connect(entry, trustOnce);
  }

  private teardown(entry: Entry): void {
    for (const l of entry.inputListeners) l.dispose();
    entry.inputListeners = [];
    entry.stopMonitor?.();
    entry.stopMonitor = null;
    entry.session = null;
    entry.acks = null;
    // 连接断开：文件区的剪贴板只在这个连接里有效，跟着清掉
    entry.files?.dispose();
    entry.files = null;
    // 正在取的系统信息不会再回来了（attempt 变了，结果会被丢掉），别一直显示「正在读取…」
    if (entry.sysInfo.get().status === 'loading') entry.sysInfo.set({ status: 'idle' });
  }

  /**
   * 终端报了一个主机名（OSC 7 或标题里的）：是这次登录的那台就返回 true。
   * 第一次报的就当作登录的那台；之后报的对不上，说明在终端里又连到了别的服务器
   */
  private onShellHost(entry: Entry, host: string | null): boolean {
    if (!host) return true;
    if (!entry.shellHost) {
      entry.shellHost = host;
      return true;
    }
    // 连接地址写的就是主机名时，和它一样也算（登录 shell 第一次报的是全名、之后是短名之类）
    return sameHost(host, entry.shellHost) || sameHost(host, entry.info.host);
  }

  /** 按会话开着的信息页决定采样时顺带多取什么，变了才告诉后端 */
  private syncDetail(entry: Entry): void {
    const open = (kind: InfoKind) => this.snapshot.tabs.some((t) => t.info === kind && t.session?.id === entry.info.id);
    const detail: MonitorDetail = { procs: open('procs'), sockets: open('net') };
    if (detail.procs === entry.detail.procs && detail.sockets === entry.detail.sockets) return;
    entry.detail = detail;
    entry.session?.setMonitorDetail(detail);
  }

  private setCwd(id: string, path: string): void {
    const entry = this.entries.get(id);
    if (!entry) return;
    const cwd = normalizePath(path);
    if (entry.info.cwd !== cwd) this.update(id, { cwd });
  }

  private update(id: string, patch: Partial<SessionInfo>): void {
    const entry = this.entries.get(id) ?? this.rdps.get(id);
    if (!entry) return;
    // 状态一变，“取消”就作废，除非这次就是取消
    const cancelled = patch.status !== undefined ? (patch.cancelled ?? false) : entry.info.cancelled;
    entry.info = { ...entry.info, ...patch, cancelled };
    // 信息页也带着所属会话的信息，一起换
    this.snapshot = {
      ...this.snapshot,
      tabs: this.snapshot.tabs.map((t) => (t.session?.id === id ? { ...t, session: entry.info } : t)),
    };
    this.emit();
  }

  private emit(): void {
    this.normalizePairs();
    for (const listener of this.listeners) listener();
  }

  /**
   * 整理并排：标签没了、变成不能并排的、一个标签出现在两对里的，那一对作废。然后按组排好标签顺序：
   * 每个会话标签后面紧跟它的信息页；并排的一对是「左、右、左的信息页、右的信息页」连成一块。
   * 所以右边那个总是紧跟着左边（左边会话后面插了信息页、复制会话插了新标签都会挪好），取消并排后两个组也各自连回一起。
   * 结果放进快照的 pairs；顺序没变时 tabs 还是原来那个数组
   */
  private normalizePairs(): void {
    const before = this.snapshot.tabs;
    const byId = new Map(before.map((t) => [t.id, t]));
    const used = new Set<string>();
    const pairs = this.pairList.filter((p) => {
      const ok = p.left !== p.right && pairableTab(byId.get(p.left)) && pairableTab(byId.get(p.right)) && !used.has(p.left) && !used.has(p.right);
      if (ok) used.add(p.left).add(p.right);
      return ok;
    });
    const rightOf = new Map(pairs.map((p) => [p.left, p.right]));
    const rights = new Set(pairs.map((p) => p.right));
    // 会话 id → 它的信息页（按现在的先后）；会话标签已经不在的信息页照原位置放
    const heads = new Set(before.filter((t) => t.session && !t.info).map((t) => t.session!.id));
    const infos = new Map<string, TabInfo[]>();
    for (const t of before) {
      if (t.info && t.session && heads.has(t.session.id)) infos.set(t.session.id, [...(infos.get(t.session.id) ?? []), t]);
    }
    const tabs: TabInfo[] = [];
    for (const t of before) {
      if ((t.info && t.session && heads.has(t.session.id)) || rights.has(t.id)) continue;
      tabs.push(t);
      const right = byId.get(rightOf.get(t.id) ?? '');
      if (right) tabs.push(right);
      if (t.session && !t.info) tabs.push(...(infos.get(t.session.id) ?? []));
      if (right?.session) tabs.push(...(infos.get(right.session.id) ?? []));
    }
    const same = tabs.length === before.length && tabs.every((t, i) => t === before[i]);
    this.pairList = pairs;
    this.snapshot = { ...this.snapshot, tabs: same ? before : tabs, pairs };
  }

  /**
   * 复制会话：新开一个会话标签再连一次。fresh 是连接管理器里的设置（界面重新凑好的认证信息），
   * 不给就照原会话这次的连接参数（快速连接没处可查）。新标签放在原会话的组（会话标签和它的信息页）右边；
   * 原会话已经关掉时 fresh 照样能开，放在最后
   */
  duplicateSession(sessionId: string, fresh?: OpenSessionOptions): string | null {
    // 远程桌面没有复制会话：同一个 Windows 账号开第二个连接会把第一个挤掉
    if (this.rdps.has(sessionId) || fresh?.proto === 'rdp') return null;
    const prev = this.entries.get(sessionId)?.options;
    // 原标签「仅本次允许」了旧加密算法的，复制出来的也允许（docs/specs/legacy-algorithms.md）
    const options = fresh ? keepLegacyOnce(fresh, prev) : prev;
    if (!options) return null;
    const id = this.openSession(options);
    const tabs = this.snapshot.tabs.filter((t) => t.id !== id);
    const tab = this.snapshot.tabs.find((t) => t.id === id);
    let last = -1;
    tabs.forEach((t, i) => {
      if (t.session?.id === sessionId) last = i;
    });
    if (tab && last >= 0 && last < tabs.length - 1) {
      this.snapshot = { ...this.snapshot, tabs: [...tabs.slice(0, last + 1), tab, ...tabs.slice(last + 1)] };
      this.emit();
    }
    return id;
  }

  // ---------- 并排（docs/specs/split-view.md） ----------

  /** 标签所在的那一对；不在并排里为 null */
  pairOf(tabId: string): TabPair | null {
    return this.pairList.find((p) => p.left === tabId || p.right === tabId) ?? null;
  }

  /**
   * 把 right 放到 left 右边并排：right 挪到 left 后面，right 的信息页跟到 left 的会话（含信息页）后面，两边的组展开。
   * 两个都得是能并排的标签（pairableTab）、不是同一个、都不在别的并排里，否则不做、返回 false。选中的标签不变
   */
  pair(left: string, right: string, ratio = 0.5): boolean {
    const tabs = this.snapshot.tabs;
    const l = tabs.find((t) => t.id === left);
    const r = tabs.find((t) => t.id === right);
    if (left === right || !pairableTab(l) || !pairableTab(r) || this.pairOf(left) || this.pairOf(right)) return false;
    const lsid = l.session.id;
    const rsid = r.session.id;
    const rInfos = tabs.filter((t) => t.info && t.session?.id === rsid);
    let next = tabs.filter((t) => t.id !== right && !(t.info && t.session?.id === rsid));
    const li = next.findIndex((t) => t.id === left) + 1;
    next = [...next.slice(0, li), r, ...next.slice(li)];
    let last = -1;
    next.forEach((t, i) => {
      if (t.session?.id === lsid || t.id === right) last = i;
    });
    next = [...next.slice(0, last + 1), ...rInfos, ...next.slice(last + 1)];
    this.pairList = [...this.pairList, { left, right, ratio: clampRatio(ratio) }];
    this.snapshot = { ...this.snapshot, tabs: next, groups: withExpanded(withExpanded(this.snapshot.groups, lsid), rsid) };
    this.emit();
    return true;
  }

  /** 取消标签所在的并排；两个标签都还在，挨着放，选中的不变 */
  unpair(tabId: string): void {
    if (!this.pairOf(tabId)) return;
    this.pairList = this.pairList.filter((p) => p.left !== tabId && p.right !== tabId);
    this.emit();
  }

  /** 交换左右位置，两块的宽度跟着换 */
  swapPair(tabId: string): void {
    const p = this.pairOf(tabId);
    if (!p) return;
    this.pairList = this.pairList.map((x) => (x === p ? { left: p.right, right: p.left, ratio: clampRatio(1 - p.ratio) } : x));
    this.emit();
  }

  /** 拖分隔线：左边那块占的比例（每块最少多宽由界面按窗口宽度算好再给） */
  setPairRatio(tabId: string, ratio: number): void {
    const p = this.pairOf(tabId);
    const next = clampRatio(ratio);
    if (!p || p.ratio === next) return;
    this.pairList = this.pairList.map((x) => (x === p ? { ...p, ratio: next } : x));
    this.emit();
  }
}

/** 并排时左边那块的比例，限在 5%～95%（界面再按每块最少 300 像素收紧） */
function clampRatio(ratio: number): number {
  return Number.isFinite(ratio) ? Math.min(0.95, Math.max(0.05, ratio)) : 0.5;
}

/** 换成新的连接参数（重连、复制会话时按连接管理器里的最新设置）：原标签「仅本次允许」了旧加密算法的，接着允许 */
function keepLegacyOnce(next: OpenSessionOptions, prev: OpenSessionOptions | undefined): OpenSessionOptions {
  return prev?.legacyAlgorithms === true && next.legacyAlgorithms !== true ? { ...next, legacyAlgorithms: true } : next;
}

/** 挑一个别的组没在用的颜色；都用上了就轮着来 */
export function pickGroupColor(groups: Readonly<Record<string, TabGroup>>): number {
  const used = new Set(Object.values(groups).map((g) => g.color));
  for (let c = 0; c < GROUP_COLORS; c++) if (!used.has(c)) return c;
  return used.size % GROUP_COLORS;
}

function withExpanded(groups: Readonly<Record<string, TabGroup>>, sessionId: string): Readonly<Record<string, TabGroup>> {
  const g = groups[sessionId];
  return g?.collapsed ? { ...groups, [sessionId]: { ...g, collapsed: false } } : groups;
}

/** 关掉标签后选哪个：原位置往右第一个看得见的，没有就往左；都在收起的组里就选原位置那个（它的组会被展开） */
function pickNear(tabs: TabInfo[], groups: Readonly<Record<string, TabGroup>>, index: number): TabInfo | undefined {
  const visible = (t: TabInfo) => !(t.session && groups[t.session.id]?.collapsed);
  const at = Math.min(index, tabs.length - 1);
  return tabs.slice(at).find(visible) ?? tabs.slice(0, at).reverse().find(visible) ?? tabs[at];
}

/** OSC 7 的内容形如 file://host/path，取出主机名和 path；主机名为空时 host 为 null */
export function parseOsc7(data: string): { host: string | null; path: string } | null {
  const m = /^file:\/\/([^/]*)(\/.*)$/.exec(data.trim());
  if (!m?.[2]) return null;
  let path = m[2];
  try {
    path = decodeURIComponent(path);
  } catch {}
  return { host: m[1] || null, path };
}

/**
 * 很多 shell 默认把标题设成 user@host: /path，从里面取用户、主机和目录。
 * 只有目录（比如 ~/src）时用户和主机为 null；标题结尾不是目录的（vim、top 之类）返回 null
 */
export function parseTitle(title: string): { user: string | null; host: string | null; path: string } | null {
  const t = title.trim();
  const m = /(?:^|:\s*)(~[^\s/]*(?:\/[^\s]*)?|\/[^\s]*)\s*$/.exec(t);
  const path = m?.[1];
  if (!m || !path) return null;
  const who = /(?:^|\s)([A-Za-z0-9._-]+)@([A-Za-z0-9._-]+)$/.exec(t.slice(0, m.index));
  return { user: who?.[1] ?? null, host: who?.[2] ?? null, path };
}

/**
 * 把标题里的目录换成绝对路径。~ 按标题里的用户解析：是登录用户就用他的家目录，root 是 /root；
 * 别的用户（sudo -iu postgres 之类）的家目录拿不准，返回 null 不跟。~name 形式同理
 */
export function resolveTitlePath(
  parsed: { user: string | null; path: string },
  loginUser: string,
  home: string | null,
): string | null {
  const { path } = parsed;
  if (!path.startsWith('~')) return path;
  const slash = path.indexOf('/');
  const named = path.slice(1, slash < 0 ? undefined : slash);
  const rest = slash < 0 ? '' : path.slice(slash);
  const user = named || parsed.user || loginUser;
  if (user === loginUser && home) return home + rest;
  if (user === 'root') return `/root${rest}`;
  return null;
}

/** 两个主机名是不是同一台：不分大小写；一边是短名（web-1）一边是全名（web-1.example.com）也算。IP 要完全一样 */
export function sameHost(a: string, b: string): boolean {
  const x = a.toLowerCase();
  const y = b.toLowerCase();
  if (x === y) return true;
  const ip = /^[\d.]+$|:/;
  if (ip.test(x) || ip.test(y)) return false;
  const [short, long] = x.length <= y.length ? [x, y] : [y, x];
  return !short.includes('.') && long.startsWith(`${short}.`);
}

/** Tauri 的 invoke 失败时 reject 的是字符串，其他后端可能是 Error */
/** 搬进来的 AI 标签页的状态机：包里有就恢复（版本不认识时当作没有），没有就新建一个，接上后重新装钩子 */
function restoreAi(term: Terminal, state: AiShellState | null): AiShell {
  if (state) {
    try {
      return AiShell.restore(term, state);
    } catch {
      // 落到下面：新建
    }
  }
  return new AiShell(term);
}

function errorMessage(err: unknown): string {
  if (typeof err === 'string') return err;
  if (err instanceof Error) return err.message;
  try {
    return JSON.stringify(err);
  } catch {
    return String(err);
  }
}
