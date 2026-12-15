import type { SecretStore } from '../types';
import { secretKeys } from './connect';
import {
  addServer,
  DEFAULT_ADVANCED,
  DEFAULT_RDP,
  DEFAULT_RDP_PORT,
  normalizeRdp,
  updateServer,
  type AdvancedOptions,
  type AuthMethod,
  type ForwardRule,
  type Protocol,
  type RdpOptions,
  type ServerInput,
  type ServerRecord,
} from './hosts-store';

// 新建 / 编辑连接弹窗里不画界面的部分（components/manager/EditConnectionDialog.tsx、RdpConnectionDialog.tsx）：
// 弹窗编辑的是哪种连接、「新建连接 ▾」下拉有哪几项、远程桌面表单的初始值和校验、表单变成连接记录。

/** 弹窗编辑的对象。新建时 proto 是「新建连接 ▾」里选的那种，不给为 SSH；编辑时看记录本身 */
export type ConnectionTarget = { mode: 'new'; parentId: string | null; proto?: Protocol } | { mode: 'edit'; server: ServerRecord };

export function targetProto(target: ConnectionTarget): Protocol {
  return target.mode === 'edit' ? target.server.proto : (target.proto ?? 'ssh');
}

/**
 * 「新建连接 ▾」下拉里的各项（连接管理器工具栏、文件夹右键菜单）。
 * 平台没有远程桌面（SshBackend.rdp，网页端 M3 之前）时只有 SSH，界面上不显示下拉
 */
export function newConnectionKinds(rdp: boolean): { proto: Protocol; label: string }[] {
  const kinds: { proto: Protocol; label: string }[] = [{ proto: 'ssh', label: 'SSH 连接' }];
  if (rdp) kinds.push({ proto: 'rdp', label: '远程桌面连接' });
  return kinds;
}

/** 端口文本是 1～65535 的整数时返回数字，否则 null */
export function parsePort(text: string): number | null {
  const n = Number(text);
  return Number.isInteger(n) && n > 0 && n <= 65535 ? n : null;
}

export const PORT_ERROR = '端口必须为 1–65535 之间的整数';

// ---------- SSH ----------

/** SSH 弹窗交来的字段；keyId 已经核对过私钥库（选的私钥可能刚在「选择私钥」里删掉了） */
export interface SshInputFields {
  name: string;
  parentId: string;
  host: string;
  port: number;
  user: string;
  note: string;
  auth: AuthMethod;
  keyId: string | null;
  keyLabel: string | null;
  advanced: AdvancedOptions;
  forwards: ForwardRule[];
}

/** SSH 弹窗保存时的连接记录字段。不带 rdp：编辑时记录上原有的 rdp 原样留着（hosts-store 的 updateServer 只覆盖给出的字段） */
export function sshServerInput(f: SshInputFields): ServerInput {
  return {
    name: f.name.trim() || f.host.trim(),
    parentId: f.parentId || null,
    host: f.host.trim(),
    port: f.port,
    user: f.user.trim(),
    note: f.note.trim(),
    proto: 'ssh',
    auth: f.auth,
    keyId: f.auth === 'key' ? f.keyId : null,
    keyLabel: f.auth === 'password' ? null : f.keyLabel,
    advanced: f.advanced,
    forwards: f.forwards,
  };
}

// ---------- 远程桌面 ----------

/** 远程桌面弹窗的表单：「常规」页的连接信息和「显示与设备」页的设置（rdp） */
export interface RdpForm {
  name: string;
  /** 所在文件夹，根目录为空字符串 */
  parentId: string;
  host: string;
  port: string;
  note: string;
  user: string;
  /** 编辑时留空表示沿用保险箱里保存的密码 */
  password: string;
  remember: boolean;
  rdp: RdpOptions;
}

export function rdpFormFor(target: ConnectionTarget): RdpForm {
  if (target.mode === 'edit') {
    const s = target.server;
    return {
      name: s.name,
      parentId: s.parentId ?? '',
      host: s.host,
      port: String(s.port),
      note: s.note,
      user: s.user,
      password: '',
      remember: true,
      rdp: normalizeRdp(s.rdp),
    };
  }
  return {
    name: '',
    parentId: target.parentId ?? '',
    host: '',
    port: String(DEFAULT_RDP_PORT),
    note: '',
    user: '',
    password: '',
    remember: true,
    rdp: { ...DEFAULT_RDP },
  };
}

export function validateRdpForm(f: RdpForm): string | null {
  if (!f.host.trim()) return '请填写主机';
  if (parsePort(f.port) === null) return PORT_ERROR;
  if (!f.user.trim()) return '请填写用户名';
  return null;
}

/**
 * 远程桌面弹窗保存时的连接记录字段。认证固定为密码；SSH 才用的高级设置、端口转发编辑时原样保留，新建时存默认值。
 * rdp 里以后版本加的字段原样留着（同 hosts-store 读入时的做法），免得用旧版本编辑一次就丢掉
 */
export function rdpServerInput(f: RdpForm, editing: ServerRecord | null): ServerInput {
  return {
    name: f.name.trim() || f.host.trim(),
    parentId: f.parentId || null,
    host: f.host.trim(),
    port: parsePort(f.port) ?? DEFAULT_RDP_PORT,
    user: f.user.trim(),
    note: f.note.trim(),
    proto: 'rdp',
    auth: 'password',
    keyId: null,
    keyLabel: null,
    advanced: editing?.advanced ?? { ...DEFAULT_ADVANCED },
    forwards: editing?.forwards ?? [],
    rdp: { ...(editing?.rdp ?? {}), ...normalizeRdp({ ...f.rdp, domain: f.rdp.domain.trim() }) },
  };
}

/**
 * 保存远程桌面连接：新建或更新记录，密码按「记住密码」存进保险箱（`<服务器 id>.password`，和 SSH 同一个位置）或删掉。
 * 调用前先校验（validateRdpForm）、先确认连接清单不是只读。返回记录的 id
 */
export async function saveRdpConnection(f: RdpForm, editing: ServerRecord | null, secrets: SecretStore): Promise<string> {
  const input = rdpServerInput(f, editing);
  let id: string;
  if (editing) {
    updateServer(editing.id, input);
    id = editing.id;
  } else {
    id = addServer(input).id;
  }
  if (secrets.available) {
    try {
      if (f.password && f.remember) await secrets.set(secretKeys.password(id), f.password);
      else if (!f.remember) await secrets.remove(secretKeys.password(id));
    } catch {
      // 保险箱写入失败不影响保存连接本身
    }
  }
  return id;
}

/** 「固定」分辨率下拉里的常见尺寸 */
export const RDP_FIXED_SIZES: readonly { width: number; height: number }[] = [
  { width: 1280, height: 720 },
  { width: 1280, height: 800 },
  { width: 1366, height: 768 },
  { width: 1440, height: 900 },
  { width: 1600, height: 900 },
  { width: 1680, height: 1050 },
  { width: 1920, height: 1080 },
  { width: 1920, height: 1200 },
  { width: 2560, height: 1440 },
  { width: 2560, height: 1600 },
  { width: 3840, height: 2160 },
];

/** 下拉的选项：常见尺寸，记录里的尺寸不在其中时（导入、手改的）也列上，按面积排 */
export function rdpSizeOptions(current: { width: number; height: number }): { width: number; height: number }[] {
  const known = RDP_FIXED_SIZES.some((s) => s.width === current.width && s.height === current.height);
  const list = known ? [...RDP_FIXED_SIZES] : [...RDP_FIXED_SIZES, { width: current.width, height: current.height }];
  return list.sort((a, b) => a.width * a.height - b.width * b.height || a.width - b.width);
}

/** 分辨率的写法：1920 × 1080 */
export function rdpSizeLabel(s: { width: number; height: number }): string {
  return `${s.width} × ${s.height}`;
}
