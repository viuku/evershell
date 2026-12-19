import type { SessionInfo, SessionManager } from '../../core/session-manager';
import { STREAM_TEXT } from '../../core/stream/controller';
import { useMaybeStore } from '../../core/store';
import { RdpView } from '../rdp/RdpView';
import { MODE_OPTIONS } from './stream-text';
import { StreamPanels } from './StreamPanels';
import { StreamView } from './StreamView';

interface Props {
  manager: SessionManager;
  session: SessionInfo;
  fullscreen: boolean;
  onToggleFullscreen: (() => void) | null;
  onReconnect(): void;
  onEditConnection: (() => void) | null;
}

const BUSY_TIP = '请等待当前操作完成';

/**
 * 远程桌面标签的内容：标准模式是远程桌面（RdpView），高性能模式是 StreamView，工具栏上的「标准 | 高性能」切换
 * （docs/specs/high-performance-v2.md）。高性能模式的弹窗、右下角的进度卡片两种模式下都在。
 * 平台没有高性能模式时只有远程桌面，不显示切换；临时连接显示但不能选「高性能」（凭据按连接保存）
 */
export function RemoteTab(props: Props) {
  const { manager, session } = props;
  const ctl = manager.stream(session.id);
  const state = useMaybeStore(ctl?.state ?? null);
  const enrollState = useMaybeStore(ctl?.enroll.state ?? null);
  // 正在探测、验证、经远程桌面安装时不能再单击「高性能」（远程桌面里可能正在输入命令），也不重复开始
  const busy = !!enrollState && (enrollState.kind === 'probing' || enrollState.kind === 'enrolling' || enrollState.kind === 'installing');
  const mode = state?.mode ?? 'standard';

  const modeProp =
    ctl && state
      ? {
          value: mode,
          options: mode === 'standard' && busy ? MODE_OPTIONS.map((o) => (o.id === 'performance' ? { ...o, disabled: true, tip: BUSY_TIP } : o)) : MODE_OPTIONS,
          onChange: (m: 'standard' | 'performance') => {
            if (m === 'performance' && busy) return;
            void ctl.switchTo(m);
          },
        }
      : manager.streamSupported
        ? {
            value: 'standard' as const,
            options: MODE_OPTIONS.map((o) => (o.id === 'performance' ? { ...o, disabled: true, tip: STREAM_TEXT.temporary } : o)),
            onChange: () => {},
          }
        : undefined;

  return (
    <div className="remote-tab">
      {ctl && mode === 'performance' ? (
        <StreamView
          key={`${session.id}-stream`}
          manager={manager}
          session={session}
          ctl={ctl}
          fullscreen={props.fullscreen}
          onToggleFullscreen={props.onToggleFullscreen}
          onEditConnection={props.onEditConnection}
          mode={modeProp}
        />
      ) : (
        <RdpView
          key={session.id}
          manager={manager}
          session={session}
          fullscreen={props.fullscreen}
          onToggleFullscreen={props.onToggleFullscreen}
          onReconnect={props.onReconnect}
          onEditConnection={props.onEditConnection}
          mode={modeProp}
        />
      )}
      {ctl && <StreamPanels ctl={ctl} name={session.name} />}
    </div>
  );
}

