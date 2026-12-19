import { useState, type ReactNode } from 'react';
import type { StreamController } from '../../core/stream/controller';
import type { EnrollState } from '../../core/stream/enroll';
import { useStore } from '../../core/store';
import { revealLabel } from '../../core/platform';
import { CautionIcon, SpinnerIcon } from '../common/Icons';
import { Modal } from '../common/Modal';
import { WindowsLoginDialog } from '../common/WindowsLoginDialog';
import { CornerCard, StepList } from './CornerCard';
import {
  enrollCard,
  failedText,
  installText,
  LOGIN_TEXT,
  mismatchText,
  NOT_PROVIDED,
  NOT_PROVIDED_TITLE,
  notAllowedText,
  notSupportedText,
  packageText,
  rateLimitedText,
  retryLabel,
  TASK_FAILED,
  uninstallText,
  uninstalledText,
  unreachableText,
  type AlertText,
} from './enroll-text';

// 高性能模式的进度卡和说明框（设计稿第 8 节：8.1 进度卡、8.2 安装、8.3 验证未通过、8.5d 之外的卸载确认）。
// 状态在 core/stream/enroll.ts 的 StreamEnroll，这里只按状态显示、把按钮接回去。
// 进度放在画面右下角（可拖动的卡片），不挡 Windows 弹出的「用户账户控制」窗口；授权失效、连不上的卡片在
// 画面中间（StreamOverlay）。

interface Props {
  ctl: StreamController;
  name: string;
}

/** 「使用标准模式」：关掉说明框；在高性能模式里时切回标准模式 */
function toStandard(ctl: StreamController): void {
  ctl.enroll.cancel();
  if (ctl.active) ctl.useStandard();
}

/** 说明框：左边警告图标，右边一句加粗的话和一段灰字（设计稿 8.3b～8.3f） */
function AlertDialog({ text, onClose, children }: { text: AlertText; onClose(): void; children: ReactNode }) {
  return (
    <Modal title={text.title} onClose={onClose} width={460} tone="sheet" className="stream-dialog">
      <div className="dialog-body">
        <div className="hostkey">
          <CautionIcon className="hostkey__icon" size={28} />
          <div className="hostkey__text">
            <p className="stream-alert__lead">{text.lead}</p>
            {text.note && <p className="stream-dialog__note">{text.note}</p>}
          </div>
        </div>
        <div className="dialog-actions">{children}</div>
      </div>
    </Modal>
  );
}

/** 「使用标准模式」「重试」两个按钮（8.3d、8.3f 和稿子没画的几种） */
function StandardOrRetry({ ctl, text }: { ctl: StreamController; text: AlertText }) {
  return (
    <AlertDialog text={text} onClose={() => ctl.enroll.cancel()}>
      <button type="button" className="btn" onClick={() => toStandard(ctl)}>
        使用标准模式
      </button>
      <button type="button" className="btn btn-primary" data-autofocus onClick={() => ctl.enroll.retry()}>
        重试
      </button>
    </AlertDialog>
  );
}

/** 只有一个「确定」的说明框 */
function Notice({ title, message, onClose }: { title: string; message: string; onClose(): void }) {
  return (
    <Modal title={title} onClose={onClose} width={420} tone="sheet" className="stream-dialog">
      <div className="dialog-body">
        <p className="dialog-message">{message}</p>
        <div className="dialog-actions">
          <button type="button" className="btn btn-primary" data-autofocus onClick={onClose}>
            确定
          </button>
        </div>
      </div>
    </Modal>
  );
}

export function EnrollPanel({ ctl, name }: Props) {
  const enroll = ctl.enroll;
  const st = useStore(enroll.state);
  const card = enrollCard(st, enroll.savedAccount());
  if (card) {
    // 「切换到高性能模式」那一步取消：放弃这次切换，回到标准模式
    const cancel = st.kind === 'switching' ? () => toStandard(ctl) : () => enroll.cancel();
    return (
      <CornerCard title={card.title}>
        {card.steps.length > 0 && <StepList steps={card.steps} />}
        {card.status && (
          <div className="stream-corner__status">
            <SpinnerIcon size={12} />
            {card.status}
          </div>
        )}
        {card.note && <p className="stream-corner__note">{card.note}</p>}
        <div className="stream-corner__actions">
          <button type="button" className="btn" onClick={cancel}>
            {card.cancel}
          </button>
        </div>
      </CornerCard>
    );
  }
  return <EnrollDialog ctl={ctl} st={st} name={name} />;
}

function EnrollDialog({ ctl, st, name }: { ctl: StreamController; st: EnrollState; name: string }) {
  const enroll = ctl.enroll;
  const close = () => enroll.cancel();
  // 「更换账户…」以后的输入框（8.3b）
  const [changing, setChanging] = useState(false);
  switch (st.kind) {
    case 'password':
      return (
        <WindowsLoginDialog
          name={name}
          user={st.user}
          canRemember={st.canRemember}
          message={st.reason === 'denied' ? LOGIN_TEXT.denied : LOGIN_TEXT.missing}
          error={st.reason === 'denied'}
          rememberLabel={LOGIN_TEXT.remember}
          note={LOGIN_TEXT.note}
          submitText={LOGIN_TEXT.submit}
          onSubmit={(a) => enroll.submitPassword(a)}
          onCancel={close}
        />
      );
    case 'notAllowed':
      if (changing) {
        return (
          <WindowsLoginDialog
            name={name}
            user=""
            canRemember={st.canRemember}
            message={LOGIN_TEXT.change}
            error={false}
            rememberLabel={LOGIN_TEXT.remember}
            note={LOGIN_TEXT.note}
            submitText={LOGIN_TEXT.submit}
            onSubmit={(a) => {
              setChanging(false);
              enroll.submitPassword(a);
            }}
            onCancel={() => setChanging(false)}
          />
        );
      }
      return (
        <AlertDialog text={notAllowedText(st.user, name)} onClose={close}>
          <button type="button" className="btn" onClick={() => toStandard(ctl)}>
            使用标准模式
          </button>
          <button type="button" className="btn btn-primary" data-autofocus onClick={() => setChanging(true)}>
            更换账户…
          </button>
        </AlertDialog>
      );
    case 'rateLimited':
      return (
        <AlertDialog text={rateLimitedText(st.remaining, name)} onClose={close}>
          <button type="button" className="btn" data-autofocus onClick={close}>
            取消
          </button>
          <button type="button" className="btn btn-primary" disabled={st.remaining > 0} onClick={() => enroll.retry()}>
            {retryLabel(st.remaining)}
          </button>
        </AlertDialog>
      );
    case 'failed':
      return <StandardOrRetry ctl={ctl} text={failedText(st.reason, name)} />;
    case 'notSupported':
      return <StandardOrRetry ctl={ctl} text={notSupportedText(name)} />;
    case 'unreachable':
      return <StandardOrRetry ctl={ctl} text={unreachableText(name)} />;
    case 'mismatch':
      return (
        <AlertDialog text={mismatchText(st.versions, name, ctl.active)} onClose={close}>
          <button type="button" className="btn" onClick={close}>
            取消
          </button>
          <button type="button" className="btn btn-primary" data-autofocus onClick={() => enroll.update()}>
            更新
          </button>
        </AlertDialog>
      );
    case 'install':
      return <InstallDialog ctl={ctl} saving={!!st.saving} name={name} />;
    case 'package':
      return (
        <Modal title="获取安装包" onClose={close} width={460} tone="sheet" className="stream-dialog">
          <div className="dialog-body">
            <p className="dialog-message">{packageText(name)}</p>
            <div className="stream-corner__status" role="status">
              <SpinnerIcon size={12} />
              正在等待安装完成…
            </div>
            <div className="dialog-actions stream-dialog__actions">
              {enroll.canReveal && (
                <span className="stream-dialog__aside">
                  <button type="button" className="btn" onClick={() => void enroll.revealPackage()}>
                    {revealLabel()}
                  </button>
                </span>
              )}
              <button type="button" className="btn" data-autofocus onClick={close}>
                取消
              </button>
            </div>
          </div>
        </Modal>
      );
    case 'confirmUninstall': {
      const t = uninstallText(name);
      return (
        <Modal title={t.title} onClose={() => enroll.confirmUninstall(false)} width={440} tone="sheet" className="stream-dialog">
          <div className="dialog-body">
            <p className="dialog-message">{t.lead}</p>
            <p className="stream-dialog__note">{t.note}</p>
            <div className="dialog-actions">
              <button type="button" className="btn" onClick={() => enroll.confirmUninstall(false)}>
                取消
              </button>
              <button type="button" className="btn btn-danger" data-autofocus onClick={() => enroll.confirmUninstall(true)}>
                卸载
              </button>
            </div>
          </div>
        </Modal>
      );
    }
    case 'jobFailed':
      return (
        <Modal title={TASK_FAILED[st.task]} onClose={close} width={440} tone="sheet" className="stream-dialog">
          <div className="dialog-body">
            <p className="dialog-message">{st.message}</p>
            <div className="dialog-actions">
              <button type="button" className="btn" onClick={close}>
                关闭
              </button>
              <button type="button" className="btn btn-primary" data-autofocus onClick={() => enroll.retry()}>
                重试
              </button>
            </div>
          </div>
        </Modal>
      );
    case 'uninstalled':
      return <Notice title="已卸载高性能组件" message={uninstalledText(name)} onClose={close} />;
    case 'notProvided':
      return <Notice title={NOT_PROVIDED_TITLE} message={NOT_PROVIDED[st.task]} onClose={close} />;
    default:
      // idle；revoked、hostChanged 在画面中间的卡片上（StreamOverlay）
      return null;
  }
}

/** 安装高性能组件（设计稿 8.2a，所有者 2026-12-19 定方案二）：主按钮「在远程桌面中安装」，「获取安装包…」是左下角的文字链接 */
function InstallDialog({ ctl, saving, name }: { ctl: StreamController; saving: boolean; name: string }) {
  const t = installText(name);
  const close = () => ctl.enroll.cancel();
  return (
    <Modal title={t.title} onClose={close} width={460} tone="sheet" className="stream-dialog">
      <div className="dialog-body">
        <p className="dialog-message">{t.lead}</p>
        <p className="stream-dialog__note">{t.note}</p>
        <div className="dialog-actions stream-dialog__actions">
          <span className="stream-dialog__aside">
            <button type="button" className="link-btn stream-dialog__link" disabled={saving} onClick={() => void ctl.enroll.getPackage()}>
              {saving ? '正在保存安装包…' : '获取安装包…'}
            </button>
          </span>
          <button type="button" className="btn" onClick={close}>
            取消
          </button>
          <button type="button" className="btn btn-primary" data-autofocus disabled={saving} onClick={() => ctl.enroll.install()}>
            在远程桌面中安装
          </button>
        </div>
      </div>
    </Modal>
  );
}
