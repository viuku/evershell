import type { StreamController } from '../../core/stream/controller';
import { useStore } from '../../core/store';
import { Modal } from '../common/Modal';
import { EnrollPanel } from './EnrollPanel';

// 高性能模式的弹窗和右下角的卡片，两种模式下都在：探测、验证、安装的进度卡和说明框在 EnrollPanel（设计稿第 8 节），
// 这里另加一个提示框（同一时间已有一路高性能模式时）。状态在 core/stream/controller.ts、enroll.ts，这里只按状态显示、把按钮接回去。

interface Props {
  ctl: StreamController;
  name: string;
}

export function StreamPanels({ ctl, name }: Props) {
  const tab = useStore(ctl.state);
  const notice = tab.notice;
  return (
    <>
      {notice && (
        <Modal title={notice.title} onClose={() => ctl.dismissNotice()} width={420} tone="sheet" className="stream-dialog">
          <div className="dialog-body">
            <p className="dialog-message">{notice.message}</p>
            <div className="dialog-actions stream-dialog__actions">
              <button type="button" className="btn btn-primary" data-autofocus onClick={() => ctl.dismissNotice()}>
                确定
              </button>
            </div>
          </div>
        </Modal>
      )}
      <EnrollPanel ctl={ctl} name={name} />
    </>
  );
}
