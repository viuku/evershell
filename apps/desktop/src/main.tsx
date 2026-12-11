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
import { lazy, StrictMode, Suspense } from 'react';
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

// 拖动实验（调试版专用，src-tauri/src/lab.rs，用完删）。条件要直接写 import.meta.env（同 DEBUG_BUILD）：
// 打包时就地换成常量，正式版里这个 import 连同 lab.tsx 一起裁掉；写成从别的文件引进来的 DEBUG_BUILD，
// lab.tsx 还会被单独打成一个没人引用的文件留在包里
const Lab =
  import.meta.env.DEV || import.meta.env.TAURI_ENV_DEBUG === 'true' ? lazy(() => import('./lab')) : null;

// 几个窗口加载同一个页面，按窗口标签决定显示哪个（src-tauri/src/windows.rs）
const kind = windowKind();
createRoot(document.getElementById('root')!).render(
  <StrictMode>
    {Lab && (kind === 'lab' || kind === 'lab-probe') ? (
      <Suspense fallback={null}>
        <Lab probe={kind === 'lab-probe'} />
      </Suspense>
    ) : kind === 'editor' ? (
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
