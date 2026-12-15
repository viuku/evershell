import { createContext, useContext } from 'react';
import type { RemoteEdit } from '../../core/remote-edit';

/**
 * 文件区双击文件时用到的编辑能力（文件区只用 open）。
 * 主窗口给一层薄包装：open(本窗口的标签编号, …) → remoteEdit.open(registry.stableId(标签编号), …)；
 * 小窗给 { open: (_id, path) => agent.openInEditor(path) }（由主窗口的编辑器打开，进度不报，文件区显示不确定进度）
 */
export type RemoteEditApi = Pick<RemoteEdit, 'open'>;

export const RemoteEditContext = createContext<RemoteEditApi | null>(null);

export function useRemoteEdit(): RemoteEditApi | null {
  return useContext(RemoteEditContext);
}
