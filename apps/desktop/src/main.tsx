import {
  AiAccessApp,
  App,
  connectStorageSync,
  EditorApp,
  guardStrayFileDrops,
  isMac,
  ManagerApp,
  SessionWindowApp,
} from '@evershell/ui';
import { StrictMode, Suspense } from 'react';
import { createRoot } from 'react-dom/client';
import {
  aiHost,
  editorHost,
  managerHost,
  preloadSessionWindow,
  sessionWindowHost,
  storageSync,
  tauriBackend,
  windowKind,
} from './tauri-backend';

// Mac 上系统标题栏是透明的（tauri.macos.conf.json），红绿灯叠在界面左上角，约占 78px 宽
const windowButtonsInset = isMac ? 78 : undefined;

// 主窗口、编辑窗口、连接管理器、AI 接入窗口、会话小窗共用本地数据，一个窗口写了通知其他窗口
connectStorageSync(storageSync);

// 文件拖到没人接的地方时不让网页内核把窗口换成那个文件
guardStrayFileDrops();

// 几个窗口加载同一个页面，按窗口标签决定显示哪个（src-tauri/src/windows.rs）
const kind = windowKind();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {kind === 'editor' ? (
      <Suspense fallback={null}>
        <EditorApp host={editorHost} menu={tauriBackend.menu} windowButtonsInset={windowButtonsInset} />
      </Suspense>
    ) : kind === 'manager' ? (
      <Suspense fallback={null}>
        <ManagerApp backend={tauriBackend} host={managerHost} />
      </Suspense>
    ) : kind === 'ai' ? (
      // 不建 AI 接入的控制器、不挂确认框，那些都在主窗口
      <Suspense fallback={null}>
        <AiAccessApp host={aiHost} />
      </Suspense>
    ) : kind === 'session' ? (
      // 会话小窗（docs/specs/tab-windows.md）：只放一个从主窗口移过来的会话，不启动云同步、不建 AI 控制器
      <Suspense fallback={null}>
        <SessionWindowApp backend={tauriBackend} host={sessionWindowHost} windowButtonsInset={windowButtonsInset} />
      </Suspense>
    ) : (
      <App backend={tauriBackend} windowButtonsInset={windowButtonsInset} />
    )}
  </StrictMode>,
);

// 主窗口画好后，在后台预先建一个藏着的会话小窗（src-tauri/src/session_windows.rs）。连接管理器在 1.5 秒时预先建
// （App.tsx），错开一点，别同时抢主线程
if (kind === 'main') setTimeout(preloadSessionWindow, 3000);
