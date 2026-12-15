import type { SessionInfo, SessionManager } from '../core/session-manager';
import { bottomPanelOpen, type Scheme } from '../core/settings';
import { useStore } from '../core/store';
import type { SshBackend } from '../types';
import { BottomPanels, type BottomTab } from './panels/BottomPanels';
import { AppearancePanel } from './terminal/AppearancePanel';
import { CommandBar } from './terminal/CommandBar';
import { TerminalSearch } from './terminal/TerminalSearch';
import { TerminalView } from './terminal/TerminalView';

interface Props {
  manager: SessionManager;
  session: SessionInfo;
  backend: SshBackend;
  scheme: Scheme;
  lookOpen: boolean;
  onToggleLook(): void;
  bottomTab: BottomTab;
  onBottomTab(tab: BottomTab): void;
  /** 搜索框开着时是第几次打开（快捷键每按一次加一），关着为 null */
  findSeq: number | null;
  onToggleFind(): void;
  /** 打开搜索框（已经开着就重新选中输入框）：终端右键菜单的「搜索…」 */
  onOpenFind(): void;
  onReconnect(): void;
  onEditConnection: (() => void) | null;
  /** 命令栏的「并排显示」按钮（docs/specs/split-view.md）；小窗不给 */
  split?: { paired: boolean; onOpen(anchor: DOMRect): void };
}

/** 一个会话标签的内容：终端 + 搜索框 + 命令栏（含外观浮层）+ 底栏 */
export function SessionView(props: Props) {
  const { manager, session, scheme, lookOpen, onToggleLook, bottomTab, onBottomTab, findSeq, onToggleFind, onReconnect } = props;
  const bottomOpen = useStore(bottomPanelOpen);

  return (
    <>
      <section aria-label="终端" className="term-section">
        <TerminalView manager={manager} session={session} onFind={props.onOpenFind} />
        {findSeq !== null && (
          <TerminalSearch
            key={session.id}
            manager={manager}
            sessionId={session.id}
            focusSeq={findSeq}
            onClose={() => {
              onToggleFind();
              manager.focus(session.id);
            }}
          />
        )}
        {/* 每个会话一份输入框草稿：换标签时重建，从会话里取回这个会话没发出去的命令 */}
        <CommandBar
          key={session.id}
          draft={manager.getDraft(session.id)}
          onDraft={(text) => manager.setDraft(session.id, text)}
          lookOpen={lookOpen}
          onToggleLook={onToggleLook}
          status={session.status}
          onSend={(cmd) => manager.sendCommand(session.id, cmd)}
          onToggleConnection={() => (session.status === 'connected' ? manager.disconnect(session.id) : onReconnect())}
          findOpen={findSeq !== null}
          onToggleFind={onToggleFind}
          onEditConnection={props.onEditConnection}
          bottomOpen={bottomOpen}
          onToggleBottom={() => bottomPanelOpen.set((open) => !open)}
          split={props.split ? { id: session.id, ...props.split } : undefined}
        />
        {lookOpen && <AppearancePanel scheme={scheme} onClose={onToggleLook} listFonts={props.backend.listFonts?.bind(props.backend)} />}
      </section>
      {bottomOpen && <BottomPanels manager={manager} session={session} backend={props.backend} tab={bottomTab} onTab={onBottomTab} />}
    </>
  );
}
