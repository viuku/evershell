import type { StreamController, StreamTabState } from '../../core/stream/controller';
import { useStore } from '../../core/store';
import { BoltIcon, CautionIcon, SpinnerIcon } from '../common/Icons';
import { streamOverlay } from './stream-text';

interface Props {
  ctl: StreamController;
  state: StreamTabState;
  name: string;
}

/** 失败卡片的主按钮（设计稿 8.4b、8.4c） */
const PRIMARY_LABEL = { reverify: '重新验证', update: '更新', retry: '重试' } as const;

/**
 * 高性能模式画面中间的卡片：正在连接、正在等待画面（设计稿 8.4a）、中断后正在重新连接、
 * 断开或进不去（「重新连接」「使用标准模式」；8.4b 连接失败、8.4c 需要重新验证）。卡片之外不挡鼠标
 */
export function StreamOverlay({ ctl, state, name }: Props) {
  const enroll = useStore(ctl.enroll.state);
  const o = streamOverlay(state, name, enroll.kind);
  if (o.kind === 'none') return null;
  const toStandard = () => {
    ctl.enroll.cancel();
    ctl.useStandard();
  };
  return (
    <div className="rdp-overlay">
      <div className={`rdp-overlay__card stream-card${o.kind === 'ended' && o.caution ? ' stream-card--wide' : ''}`} role="status" aria-live="polite">
        {(o.kind === 'connecting' || o.kind === 'recovering') && (
          <>
            <div className="rdp-overlay__title">
              <SpinnerIcon size={14} />
              {o.title}
            </div>
            <div className="rdp-overlay__detail stream-card__detail">{o.detail}</div>
            {o.kind === 'recovering' && o.message && <div className="rdp-overlay__detail stream-card__detail">{o.message}</div>}
            <div className="rdp-overlay__actions">
              {o.kind === 'connecting' ? (
                <button type="button" className="btn" onClick={() => ctl.disconnect()}>
                  取消
                </button>
              ) : (
                <button type="button" className="btn" onClick={() => ctl.useStandard()}>
                  返回标准模式
                </button>
              )}
            </div>
          </>
        )}
        {o.kind === 'ended' && (
          <>
            <div className="rdp-overlay__title">
              {o.caution && <CautionIcon size={15} className="stream-card__caution" />}
              {o.title}
            </div>
            {o.detail && <div className="rdp-overlay__detail stream-card__detail">{o.detail}</div>}
            {o.note && <div className="rdp-overlay__detail stream-card__detail">{o.note}</div>}
            <div className="rdp-overlay__actions">
              <button type="button" className="btn" onClick={toStandard}>
                使用标准模式
              </button>
              {o.primary ? (
                <button
                  type="button"
                  className="btn btn-primary"
                  onClick={() => {
                    if (o.primary === 'reverify') void ctl.enroll.reverify();
                    else if (o.primary === 'update') ctl.enroll.update();
                    else ctl.retry();
                  }}
                >
                  {PRIMARY_LABEL[o.primary]}
                </button>
              ) : (
                <button type="button" className="btn btn-primary" onClick={() => ctl.retry()}>
                  <BoltIcon size={12} />
                  {o.failed ? '重试' : '重新连接'}
                </button>
              )}
            </div>
          </>
        )}
      </div>
    </div>
  );
}
