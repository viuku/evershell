import { useEffect, useRef, useState } from 'react';
import { terminalMenuLabels } from '../../core/platform';
import type { SessionInfo, SessionManager } from '../../core/session-manager';
import { useStore } from '../../core/store';
import { terminalBgImage } from '../../core/terminal-appearance';
import { useDialogs } from '../common/Dialogs';
import { ContextMenu, type ContextMenuState, type MenuItem } from '../common/Menu';

interface Props {
  manager: SessionManager;
  session: SessionInfo;
  /** 右键菜单的「搜索…」：打开终端搜索框 */
  onFind(): void;
}

/** 把会话持有的 xterm 容器放进 DOM，跟随尺寸变化 fit；右键菜单。断线后重连走命令栏的闪电 */
export function TerminalView({ manager, session, onFind }: Props) {
  const hostRef = useRef<HTMLDivElement>(null);
  const bgImage = useStore(terminalBgImage);
  const dialogs = useDialogs();
  const [menu, setMenu] = useState<ContextMenuState | null>(null);
  const id = session.id;

  useEffect(() => {
    const host = hostRef.current;
    if (!host) return;
    manager.attach(id, host);

    // 拖窗口时事件很密，合并到下一帧再 fit
    let frame = 0;
    const observer = new ResizeObserver(() => {
      cancelAnimationFrame(frame);
      frame = requestAnimationFrame(() => manager.fit(id));
    });
    observer.observe(host);

    return () => {
      observer.disconnect();
      cancelAnimationFrame(frame);
      manager.detach(id);
    };
  }, [manager, id]);

  // 换标签时收起
  useEffect(() => setMenu(null), [id]);

  const labels = terminalMenuLabels();

  const copy = () => {
    const text = manager.selection(id);
    if (!text) return;
    navigator.clipboard.writeText(text).catch((err: unknown) => {
      void dialogs.alert('无法复制', `写入剪贴板失败：${err instanceof Error ? err.message : String(err)}`);
    });
  };

  // 读剪贴板要在单击的这一刻发起（浏览器只在用户操作时允许）。Mac 桌面版上系统可能先弹一个「粘贴」小按钮，单击后才读得到
  const paste = () => {
    const failed = () => void dialogs.alert('无法粘贴', `读取剪贴板失败，请按 ${labels.paste} 粘贴。`);
    const reading = navigator.clipboard?.readText?.();
    if (!reading) return failed();
    reading.then((text) => {
      if (text) manager.paste(id, text);
    }, failed);
  };

  const items = (): MenuItem[] => [
    { label: '复制', hint: labels.copy, disabled: !manager.hasSelection(id), onSelect: copy },
    { label: '粘贴', hint: labels.paste, disabled: session.status !== 'connected', onSelect: paste },
    { type: 'separator' },
    { label: '搜索…', hint: labels.find, onSelect: onFind },
    { type: 'separator' },
    { label: '清空终端内容', hint: labels.clear, disabled: session.altScreen, onSelect: () => manager.clearTerminal(id) },
  ];

  return (
    <div className="term-wrap">
      {bgImage && <div className="term-bg" style={{ backgroundImage: `url(${bgImage})` }} aria-hidden="true" />}
      <div
        ref={hostRef}
        className="term-view"
        onMouseDown={() => manager.focus(id)}
        onContextMenu={(e) => {
          e.preventDefault();
          // 程序在接收鼠标（开了鼠标的 tmux、vim）时右键交给它，按住 Shift 才弹菜单
          if (manager.mouseTracking(id) && !e.shiftKey) return;
          // 用键盘打开（Shift+F10、菜单键）时没有鼠标位置，贴在终端左上角
          const r = e.currentTarget.getBoundingClientRect();
          const byKey = e.clientX === 0 && e.clientY === 0;
          setMenu({ x: byKey ? r.left + 8 : e.clientX, y: byKey ? r.top + 8 : e.clientY, items: items() });
        }}
      />
      {menu && (
        <ContextMenu
          state={menu}
          onClose={() => {
            setMenu(null);
            // 焦点还给终端，接着打字；「搜索…」随后会把焦点放进搜索框
            manager.focus(id);
          }}
        />
      )}
    </div>
  );
}
