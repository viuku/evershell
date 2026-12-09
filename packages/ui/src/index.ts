import { lazy } from 'react';
export { HostKeyError, RdpAuthError, RdpCertError } from './types';
export type {
  AiWindowHost,
  AuthConfig,
  ClipboardPlatform,
  ConnectOptions,
  CopyItem,
  DownloadDirResult,
  EditorWindowHost,
  FileEntry,
  HostKeyInfo,
  HostKeyProblem,
  KdfParams,
  KeyboardInteractiveRequest,
  KnownHostEntry,
  LocalRename,
  LocalTextFile,
  ManagerWindowHost,
  MonitorDetail,
  MonitorSnapshot,
  PermScope,
  PrivateKeyInfo,
  RdpCertProblem,
  RdpConnectOptions,
  RdpExit,
  RdpHandlers,
  RdpInputEvent,
  RdpPlatform,
  RdpPointer,
  RdpSession,
  RecordAad,
  SecretStore,
  ShellHandlers,
  SshBackend,
  SshSession,
  StorageSync,
  SyncPlatform,
  SystemInfo,
  TransferProgress,
  WindowLink,
} from './types';
export { App, type AppProps } from './App';
export type { EditorAppProps } from './components/editor/EditorApp';
/** 桌面端独立编辑窗口的界面，按需加载 */
export const EditorApp = lazy(() => import('./components/editor/EditorApp'));
export type { ManagerAppProps } from './components/manager/ManagerApp';
/** 桌面端独立连接管理器窗口的界面，按需加载 */
export const ManagerApp = lazy(() => import('./components/manager/ManagerApp'));
export type { AiAccessAppProps } from './components/ai/AiAccessApp';
/** 桌面端独立「AI 接入」窗口的界面，按需加载 */
export const AiAccessApp = lazy(() => import('./components/ai/AiAccessApp'));
export { connectStorageSync } from './core/storage';
export { guardStrayFileDrops } from './core/upload-items';
export { createMockBackend } from './mock/mock-backend';
export { browserDownload } from './core/browser-download';
export { isMac } from './core/platform';
export { Modal } from './components/common/Modal';
export type { MenuItem } from './components/common/Menu';
