import type { EnrollFailedReason, EnrollState, EnrollTask } from '../../core/stream/enroll';
import type { StreamHostJob, StreamVersions } from '../../types';

// 高性能模式的进度卡、说明框的文字（设计稿第 8 节「高性能模式第二版」）：右下角的进度卡、各个说明框。按状态算出来，组件只管摆。
// 界面上统一叫「高性能组件」「授权」「验证 Windows 账户」，不出现被控端、中继、配对、控制码、指纹（所有者 2026-12-19 定）。

export type StepState = 'done' | 'now' | 'todo';

export interface CardStep {
  key: string;
  label: string;
  state: StepState;
  /** 右边的灰字（「请勿操作键盘和鼠标」） */
  hint: string | null;
  /** hint 要醒目（正在输入命令时） */
  warn: boolean;
}

export interface EnrollCard {
  title: string;
  steps: CardStep[];
  /** 步骤下面的一行说明；没有时为 null */
  note: string | null;
  /** 没有步骤、只写一行状态时（正在以标准模式连接） */
  status: string | null;
  /** 取消按钮的字 */
  cancel: string;
}

/** 在远程桌面里启动安装程序那一步的灰字（这几秒本机的键盘鼠标不转给远程） */
export const LAUNCH_HINT = '请勿操作键盘和鼠标';

/** 一步的写法：正在做的写「正在…」加省略号，其余写名字 */
function step(key: string, label: string, now: string, state: StepState, hint: string | null = null): CardStep {
  return { key, label: state === 'now' ? now : label, state, hint: state === 'now' ? hint : null, warn: state === 'now' && hint !== null };
}

/** 第几步正在做：前面的都做完，后面的都没做 */
function progress(count: number, at: number): StepState[] {
  return Array.from({ length: count }, (_, i) => (i < at ? 'done' : i === at ? 'now' : 'todo'));
}

const JOB_TITLE: Record<StreamHostJob, string> = {
  install: '正在安装高性能组件',
  update: '正在更新高性能组件',
  uninstall: '正在卸载高性能组件',
};

/** 经远程桌面安装、更新、卸载的几步（设计稿 8.2c）：装完的「验证 Windows 账户」并在最后一步里，不单独列出 */
function jobSteps(job: StreamHostJob, at: number): CardStep[] {
  const uninstall = job === 'uninstall';
  const st = progress(uninstall ? 3 : 4, at);
  const list = [
    step('launch', uninstall ? '启动卸载程序' : '启动安装程序', uninstall ? '正在启动卸载程序…' : '正在启动安装程序…', st[0]!, LAUNCH_HINT),
    step('confirm', '在 Windows 中确认', '正在等待 Windows 中的确认…', st[1]!),
    step('install', uninstall ? '卸载' : '安装', uninstall ? '正在卸载…' : '正在安装…', st[2]!),
  ];
  if (!uninstall) list.push(step('switch', '切换到高性能模式', '正在切换到高性能模式…', st[3]!));
  return list;
}

/**
 * 右下角的进度卡（设计稿 8.1a、8.1b、8.2c）；不显示卡片的状态为 null。
 * saved：这条连接保存的账户（「使用该连接保存的账户「user」」）
 */
export function enrollCard(s: EnrollState, saved: string): EnrollCard | null {
  // 装完、更新完：接着显示安装的最后一步
  const after = s.kind === 'probing' || s.kind === 'enrolling' || s.kind === 'switching' ? s.after : undefined;
  if (after) return { title: JOB_TITLE[after], steps: jobSteps(after, 3), note: null, status: null, cancel: '取消' };
  switch (s.kind) {
    case 'installing': {
      const at = s.step === 'confirm' ? 1 : s.step === 'install' ? 2 : 0;
      return { title: JOB_TITLE[s.job], steps: jobSteps(s.job, at), note: null, status: null, cancel: s.job === 'install' ? '取消安装' : '取消' };
    }
    case 'waitingChannel':
      return { title: JOB_TITLE[s.job], steps: [], note: null, status: '正在以标准模式连接…', cancel: '取消' };
    case 'probing':
    case 'enrolling':
    case 'switching': {
      const at = s.kind === 'probing' ? 0 : s.kind === 'enrolling' ? 1 : 2;
      const st = progress(3, at);
      const account = s.kind === 'enrolling' ? s.account : saved;
      const typed = s.kind === 'enrolling' && s.typed;
      return {
        title: '正在开启高性能模式',
        steps: [
          step('connect', '连接高性能组件', '正在连接高性能组件…', st[0]!),
          step('verify', '验证 Windows 账户', '正在验证 Windows 账户…', st[1]!),
          step('switch', '切换到高性能模式', '正在切换到高性能模式…', st[2]!),
        ],
        note: account ? (typed ? `使用账户「${account}」` : `使用该连接保存的账户「${account}」，仅首次需要`) : null,
        status: null,
        cancel: '取消',
      };
    }
    default:
      return null;
  }
}

/** 还要等多久：「1 分 40 秒」「40 秒」 */
export function waitText(secs: number): string {
  const n = Math.max(0, Math.ceil(secs));
  const m = Math.floor(n / 60);
  const r = n % 60;
  if (m === 0) return `${r} 秒`;
  return r === 0 ? `${m} 分钟` : `${m} 分 ${r} 秒`;
}

/** 倒数时「重试」按钮上的时间：「重试（1:40）」；到 0 后只写「重试」 */
export function retryLabel(secs: number): string {
  const n = Math.max(0, Math.ceil(secs));
  if (n === 0) return '重试';
  return `重试（${Math.floor(n / 60)}:${String(n % 60).padStart(2, '0')}）`;
}

/** 说明框统一的标题 */
export const ENROLL_FAIL_TITLE = '无法开启高性能模式';

/** 「无法开启高性能模式」一类说明框的两段话：lead 加粗，note 灰字 */
export interface AlertText {
  title: string;
  lead: string;
  note: string | null;
}

/** 验证没通过的几种（设计稿 8.3b、8.3d、8.3f，其余几种稿子没画，按同样的写法补） */
export function failedText(reason: EnrollFailedReason, name: string): AlertText {
  const pc = `「${name}」`;
  switch (reason) {
    case 'full':
      return { title: ENROLL_FAIL_TITLE, lead: `${pc}已授权的设备已达上限。`, note: '请先在该计算机上撤销不再使用的设备，再重试。' };
    case 'unavailable':
      return { title: ENROLL_FAIL_TITLE, lead: `${pc}暂时无法完成 Windows 账户验证。`, note: '该计算机可能禁止了这种验证方式，常见于由单位统一管理的计算机。' };
    case 'timeout':
      return { title: ENROLL_FAIL_TITLE, lead: `${pc}长时间未响应，验证未完成。`, note: '请确认该计算机已开机并联网，再重试。' };
    case 'unverified':
      return {
        title: ENROLL_FAIL_TITLE,
        lead: `无法确认${pc}的身份，验证已停止。`,
        note: '网络中可能有其他设备冒充该计算机。请确认网络环境安全后重试。',
      };
    case 'unreachable':
      return { title: ENROLL_FAIL_TITLE, lead: `无法连接到${pc}上的高性能组件。`, note: '该计算机可能已关机或未联网，也可能高性能组件未运行。' };
    default:
      return { title: ENROLL_FAIL_TITLE, lead: '验证 Windows 账户时出错。', note: '请重试。如仍无法完成，可继续使用标准模式。' };
  }
}

/** 探测时主机不可达（稿子没画） */
export function unreachableText(name: string): AlertText {
  return { title: ENROLL_FAIL_TITLE, lead: `无法连接到「${name}」。`, note: '该计算机可能已关机或未联网。' };
}

/** 端口上的程序不接受 Windows 账户验证（稿子没画）：不是 EverShell 的高性能组件，或版本过旧 */
export function notSupportedText(name: string): AlertText {
  return {
    title: ENROLL_FAIL_TITLE,
    lead: `「${name}」上的程序不支持 Windows 账户验证。`,
    note: '该程序可能不是 EverShell 高性能组件，或版本过旧。请在该计算机上重新安装高性能组件。',
  };
}

/** 账户不允许远程登录（设计稿 8.3b） */
export function notAllowedText(user: string, name: string): AlertText {
  return {
    title: ENROLL_FAIL_TITLE,
    lead: `账户「${user}」不允许远程登录「${name}」。`,
    note: '仅管理员组和「远程桌面用户」组中的账户可以使用高性能模式。请在该计算机上将该账户加入其中一组，或更换账户。',
  };
}

/** 尝试过多（设计稿 8.3c） */
export function rateLimitedText(remaining: number, name: string): AlertText {
  return {
    title: ENROLL_FAIL_TITLE,
    lead: remaining > 0 ? `验证失败次数过多，请在 ${waitText(remaining)}后重试。` : '验证失败次数过多，现在可以重试。',
    note: `为避免 Windows 锁定该账户，「${name}」暂停接受验证。已授权的设备可正常连接。`,
  };
}

/** 版本不一致（设计稿 8.3e）。afterStandard：现在在高性能模式，更新前要先切回标准模式 */
export function mismatchText(versions: StreamVersions | null, name: string, afterStandard: boolean): AlertText {
  const known = versions?.host ? `当前版本 ${versions.host}，需要 ${versions.ours}。` : '';
  const switching = afterStandard ? '将先切换到标准模式，再' : '将';
  return {
    title: '需要更新高性能组件',
    lead: `「${name}」上的高性能组件版本与 EverShell 不一致，请更新后再使用高性能模式。`,
    note: `${known}EverShell ${switching}在远程桌面中传送新版本并安装，Windows 将弹出「用户账户控制」窗口，请在画面中单击「是」。`,
  };
}

/** 安装框（设计稿 8.2a，方案二）：说明只留一句，不罗列组件能做什么 */
export function installText(name: string): { title: string; lead: string; note: string } {
  return {
    title: '安装高性能组件',
    lead: `使用高性能模式前，需要在「${name}」上安装高性能组件（约 4 MB）。`,
    note: '安装时 Windows 将请求确认，请在画面中单击「是」。',
  };
}

/** 「获取安装包…」之后（设计稿 8.2d） */
export function packageText(name: string): string {
  return `安装包已保存到「下载」文件夹。请在「${name}」上双击安装，完成后将自动继续。`;
}

/** 失败框的标题（稿子没画，照「安装失败」的写法） */
export const TASK_FAILED: Record<EnrollTask, string> = {
  install: '安装失败',
  update: '更新失败',
  uninstall: '卸载失败',
  package: '无法获取安装包',
};

/** 后台还没提供的功能（稿子没画）：明确说没有，不假装成功 */
export const NOT_PROVIDED: Record<EnrollTask, string> = {
  install: '当前版本的 EverShell 尚不支持在远程桌面中安装高性能组件。',
  update: '当前版本的 EverShell 尚不支持更新高性能组件。',
  uninstall: '当前版本的 EverShell 尚不支持卸载高性能组件。',
  package: '当前版本的 EverShell 尚未提供高性能组件安装包。',
};
export const NOT_PROVIDED_TITLE = '此功能尚未提供';

/** 卸载确认（沿用设计稿第 6 节 Set2 的样子） */
export function uninstallText(name: string): { title: string; lead: string; note: string } {
  return {
    title: '卸载高性能组件',
    lead: `确定要从「${name}」卸载高性能组件吗？`,
    note: '服务、防火墙规则和授权信息将一并删除。卸载后无法使用高性能模式，远程桌面不受影响。',
  };
}

/** 卸载完成（稿子没画） */
export function uninstalledText(name: string): string {
  return `已从「${name}」卸载高性能组件。如需再次使用高性能模式，可在工具栏中单击「高性能」重新安装。`;
}

/** 重新输入密码的框（设计稿 8.3a，沿用标准模式「登录 PC」的框） */
export const LOGIN_TEXT = {
  denied: '验证失败：用户名或密码不正确，请重新输入。',
  /** 连接没有保存密码（稿子没画） */
  missing: '请输入该计算机的 Windows 账户密码。',
  /** 「更换账户…」（稿子没画） */
  change: '请输入管理员组或「远程桌面用户」组中的账户。',
  remember: '验证成功后记住',
  note: '使用 Microsoft 账户时，请输入账户密码，不能使用 PIN 码，且该账户需在此计算机上至少用密码登录过一次。多次输错可能导致账户暂时锁定。',
  submit: '验证',
};

/** 授权的时间（设计稿 8.5a）：「2026-12-19 21:40 验证」；不知道时为 null */
export function enrolledAtText(ms: number): string | null {
  if (!Number.isFinite(ms) || ms <= 0) return null;
  const d = new Date(ms);
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())} 验证`;
}

/** 撤销授权的确认（设计稿 8.5d） */
export function revokeText(name: string): { title: string; lead: string; note: string } {
  return {
    title: '撤销授权',
    lead: `确定要撤销本机在「${name}」上的授权吗？`,
    note: '撤销后，以高性能模式连接该计算机时需重新验证 Windows 账户。标准模式不受影响。',
  };
}

/** 撤销以后（稿子没画）：那台电脑上的记录没能一起删掉时照实说 */
export function revokedText(where: 'host' | 'local'): string {
  return where === 'host' ? '已撤销授权。' : '已删除本机保存的授权。该计算机上的授权记录未能同步删除，可在该计算机上撤销。';
}
