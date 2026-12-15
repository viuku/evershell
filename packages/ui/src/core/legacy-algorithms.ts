// 旧加密算法（docs/specs/legacy-algorithms.md）：连接失败时弹框问的事、状态栏说明框里的文字。
// 只有纯数据和纯函数；弹框在 components/common/Dialogs.tsx，状态栏标签在 components/StatusBar.tsx，
// 问、保存、重连的流程在 session-manager.ts 的 resolveLegacy。

import type { LegacyAlgorithm, LegacyAlgorithmKind } from '../types';

/** 弹框里问的事：服务器只支持旧算法，这次连接没允许 */
export interface LegacyQuestion {
  host: string;
  port: number;
  /** 协商失败的那一类 */
  algorithmKind: LegacyAlgorithmKind;
  /** 服务器给的这一类旧算法名（内核已清理过） */
  offered: string[];
  /** 保存过的服务器才有「允许并保存」；快速连接只能「仅本次允许」 */
  canSave: boolean;
}

/** save：允许并保存到这台服务器的设置；once：仅本次允许（记在这个标签上）；cancel：不连 */
export type LegacyDecision = 'save' | 'once' | 'cancel';

/** 由界面提供：弹「安全警告」框，返回用户的决定 */
export type LegacyPrompt = (question: LegacyQuestion) => Promise<LegacyDecision>;

/** 弹框里的类别名：「服务器支持的密钥交换算法：…」 */
export const LEGACY_KIND_NAME: Record<LegacyAlgorithmKind, string> = {
  kex: '密钥交换算法',
  hostKey: '主机密钥算法',
  cipher: '加密算法',
  mac: '消息校验算法',
};

/** 状态栏说明框里每一行的类别 */
export const LEGACY_KIND_LABEL: Record<LegacyAlgorithmKind, string> = {
  kex: '密钥交换',
  hostKey: '主机密钥',
  cipher: '加密',
  mac: '校验',
};

const KIND_ORDER: readonly LegacyAlgorithmKind[] = ['kex', 'hostKey', 'cipher', 'mac'];

export function isLegacyKind(x: unknown): x is LegacyAlgorithmKind {
  return KIND_ORDER.includes(x as LegacyAlgorithmKind);
}

/** 主机地址，端口不是 22 时带上（和主机密钥弹框的写法一样） */
export function legacyWhere(host: string, port: number): string {
  return port === 22 ? host : `${host}:${port}`;
}

/** 弹框正文的三段，最后一段的算法名另外用等宽字体显示 */
export function legacyQuestionText(q: Pick<LegacyQuestion, 'host' | 'port' | 'algorithmKind'>): {
  intro: string;
  ask: string;
  offeredLabel: string;
} {
  return {
    intro: `服务器 ${legacyWhere(q.host, q.port)} 仅支持旧加密算法，连接的安全性较低。此情况常见于交换机、路由器等旧设备。`,
    ask: '是否使用旧算法连接？',
    offeredLabel: `服务器支持的${LEGACY_KIND_NAME[q.algorithmKind]}：`,
  };
}

/** 状态栏说明框的行：按密钥交换、主机密钥、加密、校验排，同一类里照原顺序 */
export function legacyRows(list: readonly LegacyAlgorithm[]): { label: string; name: string }[] {
  return [...list]
    .filter((a) => isLegacyKind(a.kind))
    .sort((a, b) => KIND_ORDER.indexOf(a.kind) - KIND_ORDER.indexOf(b.kind))
    .map((a) => ({ label: LEGACY_KIND_LABEL[a.kind], name: a.name }));
}

/** 「测试连接」没勾「允许旧加密算法」、服务器又只支持旧算法时的提示 */
export const LEGACY_TEST_HINT = '该服务器仅支持旧加密算法，请勾选「允许旧加密算法」后重试';
