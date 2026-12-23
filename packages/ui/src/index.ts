import { lazy } from 'react';
export { HostKeyError, LegacyAlgorithmsError, RdpAuthError, RdpCertError, StreamEnrollError, StreamError, STREAM_HOST_PORT } from './types';
export type {
  AiWindowHost,
  AuthConfig,
  ClipboardPlatform,
  ConnectOptions,
  CopyItem,
  DownloadDirResult,
  DropZone,
  EditorWindowHost,
  FileDrag,
  FileDragPayload,
  FileDragPlatform,
  FileEntry,
  HostKeyInfo,
  HostKeyProblem,
  KdfParams,
  KeyboardInteractiveRequest,
  KnownHostEntry,
  LegacyAlgorithm,
  LegacyAlgorithmKind,
  LocalClip,
  LocalClipFiles,
  LocalClipImage,
  LocalRename,
  LocalTextFile,
  ManagerWindowHost,
  MenuPlatform,
  MonitorDetail,
  MonitorSnapshot,
  PermScope,
  PrivateKeyInfo,
  RdpCertProblem,
  RdpConnectOptions,
  RdpExit,
  RdpFacts,
  RdpHandlers,
  RdpInputEvent,
  RdpPlatform,
  RdpPointer,
  RdpSession,
  RdpStats,
  RecordAad,
  SecretStore,
  SessionWindowHost,
  SessionWindowOptions,
  ShellHandlers,
  SshBackend,
  SshSession,
  StorageSync,
  LocalDisplay,
  StreamConnectOptions,
  StreamCredentialInfo,
  StreamErrorReason,
  StreamFileErrorReason,
  StreamEnrollFailure,
  StreamEnrollRequest,
  StreamExit,
  StreamHostJob,
  StreamHostProbe,
  StreamHostStep,
  StreamRemoteDisplay,
  StreamRemoteDisplayChange,
  StreamVersions,
  StreamWaiting,
  StreamHandlers,
  StreamInputEvent,
  StreamPlatform,
  StreamPointer,
  StreamSettings,
  StreamSession,
  StreamStats,
  StreamVia,
  StreamViewRect,
  SyncPlatform,
  SystemInfo,
  TearOff,
  TransferProgress,
  WindowLink,
  WindowsPlatform,
} from './types';
export { App, type AppProps } from './App';
/** 只放一个会话的独立窗口（小窗，docs/specs/tab-windows.md）。和主窗口共用会话界面，不另外按需加载 */
export { SessionWindowApp, type SessionWindowAppProps } from './components/session-window/SessionWindowApp';
export type { OpenSessionOptions } from './core/session-manager';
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
