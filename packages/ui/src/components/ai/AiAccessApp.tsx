import { useEffect, useMemo } from 'react';
import '../../styles/base.css';
import '../../styles/app.css';
import '../../styles/ai.css';
import { AiWindowClient } from '../../core/ai-link';
import { dragRegion, isEditorShortcut } from '../../core/platform';
import { appearanceClass, appearanceMode } from '../../core/settings';
import { useStore } from '../../core/store';
import type { AiWindowHost } from '../../types';
import { DialogsProvider } from '../common/Dialogs';
import { TooltipLayer } from '../common/Tooltip';
import { AiAccessContent } from './AiAccessContent';

export interface AiAccessAppProps {
  host: AiWindowHost;
}

/**
 * 桌面端独立「AI 接入」窗口的整个界面（docs/specs/ai-channel.md「界面」）。内容和弹窗版一样（AiAccessContent）；
 * 控制器在主窗口，开关、勾选都发消息过去（core/ai-link.ts），这里不建控制器，也不弹首次确认框
 */
export default function AiAccessApp({ host }: AiAccessAppProps) {
  const mode = useStore(appearanceMode);
  const client = useMemo(() => new AiWindowClient(host), [host]);

  // 桌面端的窗口标题跟着网页标题走（系统「窗口」菜单里显示的名字）
  useEffect(() => {
    document.title = 'AI 接入';
  }, []);

  // 收主窗口发来的状态，并告诉主窗口加载好了
  useEffect(() => client.start(), [client]);

  // “关闭”快捷键关掉这个窗口
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!isEditorShortcut(e, 'w')) return;
      e.preventDefault();
      host.close();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [host]);

  return (
    <div className={`app-root ${appearanceClass(mode)}`}>
      <DialogsProvider>
        {/* 顶上一条和主窗口标签栏一样高的标题栏，按住能拖（Mac 的红绿灯叠在左边）；同连接管理器窗口 */}
        <div className="ai-access ai-window">
          <header className="ai-window__head" {...dragRegion}>
            <h1 className="ai-window__title" {...dragRegion}>
              AI 接入
            </h1>
          </header>
          <AiAccessContent actions={client} />
        </div>
      </DialogsProvider>
      <TooltipLayer />
    </div>
  );
}
