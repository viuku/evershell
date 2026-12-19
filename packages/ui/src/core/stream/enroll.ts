import {
  STREAM_HOST_PORT,
  StreamEnrollError,
  type SecretStore,
  type StreamEnrollFailure,
  type StreamHostJob,
  type StreamHostProbe,
  type StreamHostStep,
  type StreamPlatform,
  type StreamVersions,
  type StreamVia,
} from '../../types';
import { secretKeys } from '../connect';
import { getServer, hostsStore, updateServer } from '../hosts-store';
import { Store } from '../store';

// 高性能模式的连接流程（docs/specs/high-performance-v2.md「EverShell 这边」）：探测那台电脑上的高性能组件、用 Windows 账户验证、
// 安装和维护组件。一个远程桌面标签一份，由 core/stream/controller.ts 建，界面按 state 显示（components/stream/EnrollPanel.tsx，
// 设计稿第 8 节）。状态机：
//
//   idle ──start──▶ 有凭据 ───────────────────────────────────────────────────────────────▶ onReady（连接）
//                 └ 没有 ─▶ probing ─┬─ present ─▶ 有保存的密码 ─▶ enrolling ─┬─ 成功：存凭据 ─▶ onReady（连接）
//                                    │             └ 没有 ─▶ password(missing) ─┤  denied ─▶ password(denied) ──submitPassword──▶ enrolling
//                                    │                                          │  notAllowed ─▶ notAllowed ──submitPassword──▶ enrolling
//                                    │                                          │  rateLimited ─▶ rateLimited（每秒倒数，到 0 后 retry）
//                                    │                                          │  mismatch ─▶ mismatch；notSupported ─▶ notSupported
//                                    │                                          └  其余 ─▶ failed(reason)
//                                    ├─ other ─▶ notSupported
//                                    ├─ absent ─▶ install（安装框）─┬ installHere ─▶ installing（经远程桌面安装）─▶ probing ─▶ …
//                                    │                              └ getPackage ─▶ package（安装包存进「下载」，每隔几秒探测，装好了接着登记）
//                                    └─ unreachable ─▶ unreachable
//   登记成功 ─▶ switching（「正在切换到高性能模式…」，控制器连上或失败后调 settled 回 idle）
//   安装、更新、卸载要经已连着的远程桌面：不在标准模式时 waitingChannel，控制器切回标准模式、连上后调 channelReady 接着做。
//   平台没有 hostJob、saveInstaller 时进 notProvided（「此功能尚未提供」），不假装成功。
//
//   连接时（controller）：revoked ─▶ revoked；hostChanged ─▶ hostChanged；mismatch ─▶ mismatch。revoked、hostChanged 由使用者确认后
//   reverify（不看现有凭据，从 probing 起重新登记，沿用本机身份）。被控端那边撤销过本机，不自动重新登记：撤销的意思要尊重。
//
// 「取消」：探测、登记中的发出取消，立即回 idle，迟到的结果丢掉；只有一种例外：登记其实已经成功（被控端已记下本机），凭据照存、不连接，
// 免得那边多出一条本机用不上的记录。密码只在一次登记里经手，不进状态、不进日志。

/** 失败的种类（failed 状态）。full：已授权的设备已达上限 */
export type EnrollFailedReason = 'timeout' | 'unavailable' | 'unverified' | 'unreachable' | 'full' | 'other';

/** 连接设置「高性能」页里经远程桌面做的事：更新、卸载高性能组件（App 交给那个标签的 enroll.maintain） */
export type HostAction = 'hostUpdate' | 'hostUninstall';

/** 经远程桌面做的事，加上「获取安装包」 */
export type EnrollTask = StreamHostJob | 'package';

export type EnrollState =
  | { kind: 'idle' }
  /** 正在看那台电脑上有没有被控端。after：刚装完、更新完（进度卡接着显示安装的最后一步） */
  | { kind: 'probing'; after?: StreamHostJob }
  /** 正在用 Windows 账户验证（登记）；account 是用的账户（显示用）；typed：使用者刚输入的（不是连接保存的） */
  | { kind: 'enrolling'; account: string; typed?: true; after?: StreamHostJob }
  /** 验证通过，正在切换到高性能模式（控制器连上、失败后调 settled） */
  | { kind: 'switching'; after?: StreamHostJob }
  /**
   * 需要输入密码。missing：这条连接没有保存密码；denied：用户名或密码不正确。
   * user 是预填的用户名；canRemember：能不能「记住密码」（同标准模式的规矩）
   */
  | { kind: 'password'; reason: 'missing' | 'denied'; user: string; canRemember: boolean }
  /** 密码正确，但账户不允许远程登录。可以换一个账户 */
  | { kind: 'notAllowed'; user: string; canRemember: boolean }
  /** 尝试过于频繁。until：可以重试的时刻（毫秒）；remaining：还要等多少秒，每秒更新，到 0 后可以重试 */
  | { kind: 'rateLimited'; until: number; remaining: number }
  /** 对方不支持用 Windows 账户登记（端口上不是我们的被控端，或旧版被控端） */
  | { kind: 'notSupported' }
  /** 被控端和本机版本不一致；versions 不知道时为 null */
  | { kind: 'mismatch'; versions: StreamVersions | null }
  /** 主机可达，被控端端口没有回应（没装、服务没运行或防火墙没放行，分不出来）：安装框。saving：正在保存安装包 */
  | { kind: 'install'; saving?: true }
  /** 正在经远程桌面安装、更新、卸载；step 还没收到第一步时为 null */
  | { kind: 'installing'; job: StreamHostJob; step: StreamHostStep | null }
  /** 要经远程桌面做事，正在切回标准模式、等远程桌面连上 */
  | { kind: 'waitingChannel'; job: StreamHostJob }
  /** 安装包已存进「下载」（path），正在等那台电脑装好 */
  | { kind: 'package'; path: string }
  /** 卸载前确认（连接设置里的「卸载…」） */
  | { kind: 'confirmUninstall' }
  /** 安装、更新、卸载、保存安装包失败；message 是后端的原文 */
  | { kind: 'jobFailed'; task: EnrollTask; message: string }
  /** 卸载完了 */
  | { kind: 'uninstalled' }
  /** 平台还没有这项功能（安装、更新、卸载、安装包的后台还没做）：明确告诉使用者，不假装成功 */
  | { kind: 'notProvided'; task: EnrollTask }
  /** 主机不可达 */
  | { kind: 'unreachable' }
  /** 连接时被控端不认识本机：授权已被撤销，需要重新验证 */
  | { kind: 'revoked' }
  /** 连接时被控端的身份和登记时不同（重装过，或有人冒充）：确认后重新验证 */
  | { kind: 'hostChanged' }
  | { kind: 'failed'; reason: EnrollFailedReason };

/** 调试用的只读快照：现在的状态和最近的状态变化（不含密码） */
export interface EnrollSnapshot {
  readonly state: EnrollState;
  readonly history: readonly { readonly at: number; readonly kind: EnrollState['kind'] }[];
}

/** 快照里留最近几次变化 */
const HISTORY_MAX = 50;

export interface StreamEnrollDeps {
  platform: StreamPlatform;
  secrets: SecretStore;
  serverId: string;
  host(): string;
  /** 这条连接的远程桌面端口（探测时分「主机可达」和「主机不可达」） */
  rdpPort(): number;
  /** 这条连接保存的 Windows 用户名和域（密码另从保险箱取） */
  login(): { user: string; domain: string };
  /** 凭据已就绪（直接有，或刚登记好、已存进保险箱）：连接。兑现 false 表示没能开始（别的标签正占着），回到空闲 */
  onReady(): boolean | void;
  now(): number;
  /** 已连着的远程桌面（标准模式、已连上），安装、更新、卸载经它做；没有时为 null。不给时当作没有 */
  rdpVia?(): StreamVia | null;
  /** 要经远程桌面做事、现在没有：切回标准模式（连上后控制器调 channelReady） */
  needChannel?(): void;
  /** 「启动安装程序」那几秒不把本机的键盘鼠标转给远程桌面（「运行」窗口里正在输入命令） */
  pauseInput?(on: boolean): void;
  /** 卸载后把「默认启用」改回 false */
  setAuto?(auto: boolean): void;
  /** 在系统的文件管理器里选中安装包（SshBackend.revealInFolder）；平台没有时为 null */
  reveal?: ((path: string) => Promise<void>) | null;
}

/**
 * 这次运行里每条连接最近一次探测的结果（按连接 id），连接设置「高性能」页写「已安装」「未安装」用；没探测过的不在里面。
 * 只在内存里，不存
 */
export const hostProbes = new Map<string, StreamHostProbe>();

/** 选了「获取安装包…」以后，隔多久看一次那台电脑装好了没有 */
export const PACKAGE_POLL_MS = 3000;

/** 使用者重新输入的登录信息（password、notAllowed 状态下） */
export interface EnrollLogin {
  user: string;
  password: string;
  /** 成功后存回这条连接（同标准模式「记住密码」） */
  remember: boolean;
}

/** 凭据读得出来（没有、旧做法留下的、坏了的都读不出来） */
export function isEnrolledCredential(platform: StreamPlatform, credential: string): boolean {
  return platform.describeCredential(credential) !== null;
}

/**
 * 连接设置里的「撤销授权…」（设计稿 8.5d）：先请那台电脑删掉本机的授权（平台有 revokeSelf 时），无论成败都删掉本机保存的凭据。
 * 兑现 host：那台电脑上的授权也删了；local：只删了本机的（那台电脑上的记录要在那边撤销）
 */
export async function revokeAuthorization(platform: StreamPlatform, secrets: SecretStore, serverId: string, host: string): Promise<'host' | 'local'> {
  const key = secretKeys.stream(serverId);
  const credential = secrets.available ? await secrets.get(key).catch(() => null) : null;
  let where: 'host' | 'local' = 'local';
  if (credential && platform.revokeSelf) {
    where = await platform.revokeSelf(host, credential).then(
      () => 'host' as const,
      () => 'local' as const,
    );
  }
  if (secrets.available) await secrets.remove(key);
  return where;
}

export class StreamEnroll {
  readonly state = new Store<EnrollState>({ kind: 'idle' });
  /** 每做一件事加一；旧的结果按它认出来丢掉 */
  private seq = 0;
  private abort: AbortController | null = null;
  private countdown: ReturnType<typeof setInterval> | null = null;
  /** 「获取安装包」以后隔一会儿探测一次 */
  private poll: ReturnType<typeof setTimeout> | null = null;
  /** waitingChannel 时远程桌面连上后接着做的事 */
  private pending: StreamHostJob | null = null;
  private history: { at: number; kind: EnrollState['kind'] }[] = [];
  private disposed = false;

  constructor(private readonly deps: StreamEnrollDeps) {}

  /** 正在探测、登记、经远程桌面安装：不开新任务、不切换模式 */
  get locked(): boolean {
    const k = this.state.get().kind;
    return k === 'probing' || k === 'enrolling' || k === 'installing';
  }

  /** 能在系统的文件管理器里选中安装包 */
  get canReveal(): boolean {
    return typeof this.deps.reveal === 'function';
  }

  /** 这条连接保存的账户（「使用该连接保存的账户「user」」），有域时带上域 */
  savedAccount(): string {
    const { user, domain } = this.deps.login();
    return domain.trim() ? `${domain.trim()}\\${user.trim()}` : user.trim();
  }

  /** 调试用的只读快照 */
  snapshot(): EnrollSnapshot {
    return { state: this.state.get(), history: this.history.slice() };
  }

  /** 单击「高性能」：有凭据就直接连；没有就探测、登记、存凭据、再连 */
  async start(): Promise<void> {
    if (this.locked || this.disposed) return;
    const seq = this.next();
    const credential = await this.credential();
    if (seq !== this.seq) return;
    if (credential && isEnrolledCredential(this.deps.platform, credential)) {
      this.set({ kind: 'idle' });
      this.deps.onReady();
      return;
    }
    await this.probeThenEnroll(seq, null);
  }

  /** 重新验证（授权被撤销、对方身份变了、更新被控端以后）：不看现有凭据，重新探测、登记（沿用本机身份） */
  async reverify(): Promise<void> {
    if (this.locked || this.disposed) return;
    await this.probeThenEnroll(this.next(), null);
  }

  /** 失败、没装、不可达、版本不一致、被限速倒数完以后的「重试」：从探测起再走一遍 */
  retry(): void {
    const s = this.state.get();
    if (this.locked || this.disposed) return;
    if (s.kind === 'rateLimited' && s.remaining > 0) return;
    // 安装、更新、卸载、保存安装包失败：再做一次那件事
    if (s.kind === 'jobFailed') {
      if (s.task !== 'package') {
        void this.runJob(s.task);
        return;
      }
      this.set({ kind: 'install' });
      void this.getPackage();
      return;
    }
    void this.probeThenEnroll(this.next(), null);
  }

  /** 输入密码后重试（password、notAllowed 状态）。用户名可以改 */
  submitPassword(login: EnrollLogin): void {
    const s = this.state.get();
    if (this.disposed || (s.kind !== 'password' && s.kind !== 'notAllowed')) return;
    if (!login.user.trim() || !login.password) return;
    void this.enroll(this.next(), login);
  }

  /** 安装框的「在远程桌面中安装」：经已连着的远程桌面装好，接着探测、登记、切换 */
  install(): void {
    if (this.state.get().kind !== 'install') return;
    void this.runJob('install');
  }

  /** 版本不一致时的「更新」（也是连接设置里的「更新」）：经远程桌面装新版，接着重新登记（记下新版本）、切换 */
  update(): void {
    void this.runJob('update');
  }

  /** 连接设置里的「更新」「卸载…」：卸载先确认 */
  maintain(action: 'update' | 'uninstall'): void {
    if (this.locked || this.disposed) return;
    if (action === 'update') return this.update();
    this.cancelWork();
    this.set({ kind: 'confirmUninstall' });
  }

  /** 卸载确认框 */
  confirmUninstall(ok: boolean): void {
    if (this.state.get().kind !== 'confirmUninstall') return;
    if (!ok) return this.set({ kind: 'idle' });
    void this.runJob('uninstall');
  }

  /** 安装框的「获取安装包…」：存进「下载」，之后隔几秒探测一次，那台电脑装好了接着登记 */
  async getPackage(): Promise<void> {
    const s = this.state.get();
    if (this.disposed || s.kind !== 'install' || s.saving) return;
    const save = this.deps.platform.saveInstaller;
    if (!save) return this.set({ kind: 'notProvided', task: 'package' });
    const seq = this.next();
    this.set({ kind: 'install', saving: true });
    const abort = new AbortController();
    this.abort = abort;
    let path: string;
    try {
      path = await save.call(this.deps.platform, abort.signal);
    } catch (e) {
      if (seq !== this.seq) return;
      this.set({ kind: 'jobFailed', task: 'package', message: errorText(e) });
      return;
    }
    if (seq !== this.seq) return;
    this.set({ kind: 'package', path });
    this.waitInstalled(seq);
  }

  /** 「在访达中显示」安装包 */
  async revealPackage(): Promise<void> {
    const s = this.state.get();
    if (s.kind === 'package' && this.deps.reveal) await this.deps.reveal(s.path).catch(() => {});
  }

  /** 远程桌面连上了（控制器调）：等着通道的安装、更新、卸载接着做 */
  channelReady(): void {
    const s = this.state.get();
    if (s.kind !== 'waitingChannel' || this.disposed) return;
    const job = this.pending ?? s.job;
    this.pending = null;
    void this.runJob(job, true);
  }

  /** 切换到高性能模式有了结果（连上、失败、放弃）：进度卡收起（控制器调） */
  settled(): void {
    if (this.state.get().kind === 'switching') this.set({ kind: 'idle' });
  }

  /** 连接时被控端不认识本机：授权已被撤销（controller 调） */
  revoked(): void {
    this.cancelWork();
    this.set({ kind: 'revoked' });
  }

  /** 连接时被控端的身份变了（controller 调） */
  hostChanged(): void {
    this.cancelWork();
    this.set({ kind: 'hostChanged' });
  }

  /** 连接时版本不一致（controller 调） */
  mismatch(versions: StreamVersions | null): void {
    this.cancelWork();
    this.set({ kind: 'mismatch', versions });
  }

  /** 撤销本机这一侧：删掉保险箱里的凭据（被控端那一侧的撤销在被控端上做）。下次单击「高性能」时重新登记 */
  async forget(): Promise<void> {
    this.cancel();
    if (!this.deps.secrets.available) return;
    await this.deps.secrets.remove(secretKeys.stream(this.deps.serverId)).catch(() => {});
  }

  /** 关掉弹窗、取消正在做的：立即回空闲 */
  cancel(): void {
    if (this.state.get().kind === 'installing') this.deps.pauseInput?.(false);
    this.pending = null;
    this.cancelWork();
    if (this.state.get().kind !== 'idle') this.set({ kind: 'idle' });
  }

  dispose(): void {
    this.cancel();
    this.disposed = true;
  }

  // ---------- 内部 ----------

  private next(): number {
    this.cancelWork();
    return this.seq;
  }

  /** 作废正在做的（seq 加一、发出取消、停倒数、停探测），不改状态 */
  private cancelWork(): void {
    this.seq++;
    this.abort?.abort();
    this.abort = null;
    this.stopCountdown();
    if (this.poll) clearTimeout(this.poll);
    this.poll = null;
  }

  private set(state: EnrollState): void {
    if (state.kind !== 'rateLimited') this.stopCountdown();
    const prev = this.state.get();
    this.state.set(state);
    if (prev.kind !== state.kind) {
      this.history.push({ at: this.deps.now(), kind: state.kind });
      if (this.history.length > HISTORY_MAX) this.history.splice(0, this.history.length - HISTORY_MAX);
    }
  }

  private async credential(): Promise<string | null> {
    if (!this.deps.secrets.available) return null;
    const c = await this.deps.secrets.get(secretKeys.stream(this.deps.serverId)).catch(() => null);
    return c && isEnrolledCredential(this.deps.platform, c) ? c : null;
  }

  /** 凭据里的端口；没有凭据时用默认端口 */
  private port(existing: string | null): number {
    return (existing && this.deps.platform.describeCredential(existing)?.port) || STREAM_HOST_PORT;
  }

  private canRemember(): boolean {
    return this.deps.secrets.available && !!getServer(hostsStore.get(), this.deps.serverId);
  }

  /**
   * 经远程桌面安装、更新、卸载。平台没有这项时说「此功能尚未提供」；没有连着的远程桌面时先切回标准模式等它连上
   * （resumed：已经等过一次，这次还没有就不再等，报失败）。装完、更新完接着探测、登记、切换；卸载完删掉凭据
   */
  private async runJob(job: StreamHostJob, resumed = false): Promise<void> {
    if (this.locked || this.disposed) return;
    const hostJob = this.deps.platform.hostJob;
    if (!hostJob) {
      this.cancelWork();
      this.set({ kind: 'notProvided', task: job });
      return;
    }
    const via = this.deps.rdpVia?.() ?? null;
    if (!via) {
      this.cancelWork();
      if (resumed || !this.deps.needChannel) {
        this.set({ kind: 'jobFailed', task: job, message: ENROLL_TEXT.noChannel });
        return;
      }
      this.pending = job;
      this.set({ kind: 'waitingChannel', job });
      this.deps.needChannel();
      return;
    }
    const seq = this.next();
    this.set({ kind: 'installing', job, step: null });
    const abort = new AbortController();
    this.abort = abort;
    try {
      await hostJob.call(
        this.deps.platform,
        this.deps.host(),
        via,
        job,
        {
          onStep: (step) => {
            if (seq !== this.seq) return;
            this.deps.pauseInput?.(step === 'launch');
            this.set({ kind: 'installing', job, step });
          },
        },
        abort.signal,
      );
    } catch (e) {
      if (seq !== this.seq) return;
      this.deps.pauseInput?.(false);
      this.set({ kind: 'jobFailed', task: job, message: errorText(e) });
      return;
    }
    if (seq !== this.seq) return;
    this.deps.pauseInput?.(false);
    if (job === 'uninstall') {
      hostProbes.set(this.deps.serverId, 'absent');
      if (this.deps.secrets.available) await this.deps.secrets.remove(secretKeys.stream(this.deps.serverId)).catch(() => {});
      this.deps.setAuto?.(false);
      if (seq === this.seq) this.set({ kind: 'uninstalled' });
      return;
    }
    await this.probeThenEnroll(seq, null, job);
  }

  /** 「获取安装包」以后：隔一会儿探测一次，装好了接着登记；取消、换了状态就停 */
  private waitInstalled(seq: number): void {
    const platform = this.deps.platform;
    this.poll = setTimeout(() => {
      this.poll = null;
      if (seq !== this.seq) return;
      void (async () => {
        let found: StreamHostProbe | null = null;
        try {
          found = await platform.probeHost(this.deps.host(), STREAM_HOST_PORT, this.deps.rdpPort());
        } catch {
          found = null;
        }
        if (seq !== this.seq) return;
        if (found) hostProbes.set(this.deps.serverId, found);
        if (found === 'present') await this.enroll(seq, null);
        else if (found === 'other') this.set({ kind: 'notSupported' });
        else this.waitInstalled(seq);
      })();
    }, PACKAGE_POLL_MS);
  }

  private async probeThenEnroll(seq: number, login: EnrollLogin | null, after?: StreamHostJob): Promise<void> {
    this.set(after ? { kind: 'probing', after } : { kind: 'probing' });
    const abort = new AbortController();
    this.abort = abort;
    const existing = await this.credential();
    if (seq !== this.seq) return;
    let found: StreamHostProbe;
    try {
      found = await this.deps.platform.probeHost(this.deps.host(), this.port(existing), this.deps.rdpPort(), abort.signal);
    } catch {
      if (seq !== this.seq) return;
      this.set({ kind: 'failed', reason: 'other' });
      return;
    }
    if (seq !== this.seq) return;
    hostProbes.set(this.deps.serverId, found);
    switch (found) {
      case 'present':
        await this.enroll(seq, login, after);
        return;
      case 'other':
        this.set({ kind: 'notSupported' });
        return;
      case 'absent':
        this.set({ kind: 'install' });
        return;
      default:
        this.set({ kind: 'unreachable' });
    }
  }

  /** 登记：login 为 null 时用这条连接保存的用户名、密码；没有保存密码时请使用者输入 */
  private async enroll(seq: number, login: EnrollLogin | null, after?: StreamHostJob): Promise<void> {
    const saved = this.deps.login();
    const user = (login?.user ?? saved.user).trim();
    // 不拿空密码去试：Windows 会记一次失败登录（同标准模式）
    const password = login?.password ?? (await this.savedPassword());
    if (seq !== this.seq) return;
    if (!user || !password) {
      this.set({ kind: 'password', reason: 'missing', user, canRemember: this.canRemember() });
      return;
    }
    const domain = saved.domain.trim();
    this.set({ kind: 'enrolling', account: domain ? `${domain}\\${user}` : user, ...(login ? { typed: true as const } : {}), ...(after ? { after } : {}) });
    const abort = new AbortController();
    this.abort = abort;
    const existing = await this.credential();
    if (seq !== this.seq) return;
    const port = this.port(existing);
    let credential: string;
    try {
      credential = await this.deps.platform.enroll({ host: this.deps.host(), port, user, domain, password }, existing, abort.signal);
    } catch (e) {
      if (seq !== this.seq) return;
      this.onEnrollError(e, user);
      return;
    }
    // 取消没赶上、登记已经成功：被控端已记下本机，凭据照存（不连接）
    const saveOk = await this.deps.secrets
      .set(secretKeys.stream(this.deps.serverId), credential)
      .then(() => true)
      .catch(() => false);
    if (seq !== this.seq) return;
    if (!saveOk) {
      this.set({ kind: 'failed', reason: 'other' });
      return;
    }
    if (login?.remember) await this.saveLogin(login);
    if (seq !== this.seq) return;
    this.set(after ? { kind: 'switching', after } : { kind: 'switching' });
    if (this.deps.onReady() === false) this.settled();
  }

  private onEnrollError(e: unknown, user: string): void {
    const kind: StreamEnrollFailure = e instanceof StreamEnrollError ? e.kind : 'other';
    switch (kind) {
      case 'denied':
        this.set({ kind: 'password', reason: 'denied', user, canRemember: this.canRemember() });
        return;
      case 'notAllowed':
        this.set({ kind: 'notAllowed', user, canRemember: this.canRemember() });
        return;
      case 'rateLimited':
        this.startCountdown(e instanceof StreamEnrollError && e.retryAfterSecs ? e.retryAfterSecs : 60);
        return;
      case 'notSupported':
        this.set({ kind: 'notSupported' });
        return;
      case 'mismatch':
        this.set({ kind: 'mismatch', versions: e instanceof StreamEnrollError ? e.versions : null });
        return;
      case 'cancelled':
        // 不是这里发起的取消（这里取消过的结果在上面已经丢掉）：当作失败
        this.set({ kind: 'failed', reason: 'other' });
        return;
      case 'full':
      case 'timeout':
      case 'unavailable':
      case 'unverified':
      case 'unreachable':
        this.set({ kind: 'failed', reason: kind });
        return;
      default:
        this.set({ kind: 'failed', reason: 'other' });
    }
  }

  private startCountdown(secs: number): void {
    const until = this.deps.now() + Math.ceil(secs) * 1000;
    const remaining = () => Math.max(0, Math.ceil((until - this.deps.now()) / 1000));
    this.set({ kind: 'rateLimited', until, remaining: remaining() });
    this.stopCountdown();
    this.countdown = setInterval(() => {
      const s = this.state.get();
      if (s.kind !== 'rateLimited') {
        this.stopCountdown();
        return;
      }
      const left = remaining();
      if (left !== s.remaining) this.state.set({ ...s, remaining: left });
      if (left === 0) this.stopCountdown();
    }, 1000);
  }

  private stopCountdown(): void {
    if (this.countdown) clearInterval(this.countdown);
    this.countdown = null;
  }

  private async savedPassword(): Promise<string> {
    if (!this.deps.secrets.available) return '';
    return (await this.deps.secrets.get(secretKeys.password(this.deps.serverId)).catch(() => null)) ?? '';
  }

  /** 登记成功、勾了「记住密码」：写回连接记录和保险箱（同标准模式的 saveLogin）。记录已经删了就不存，存不进去不影响这次 */
  private async saveLogin(login: EnrollLogin): Promise<void> {
    const server = getServer(hostsStore.get(), this.deps.serverId);
    if (!server || !this.deps.secrets.available) return;
    const user = login.user.trim();
    if (server.user !== user) updateServer(server.id, { user });
    await this.deps.secrets.set(secretKeys.password(server.id), login.password).catch(() => {});
  }
}

/** 状态机自己的文案（显示的地方在 components/stream/enroll-text.ts） */
export const ENROLL_TEXT = {
  noChannel: '需要先以标准模式连接该计算机，请连接后重试。',
  failed: '操作失败。',
};

/** 后端报错的原文；没有时用一句通用的 */
function errorText(e: unknown): string {
  const m = e instanceof Error ? e.message.trim() : typeof e === 'string' ? e.trim() : '';
  return m || ENROLL_TEXT.failed;
}
