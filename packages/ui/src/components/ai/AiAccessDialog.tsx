import { useEffect } from 'react';
import type { AiChannelAccess } from '../../core/ai-link';
import { Modal } from '../common/Modal';
import { AiAccessContent } from './AiAccessContent';

// 「AI 接入」弹窗：没有独立窗口的平台（网页端、?mock）用，内容和桌面端的独立窗口（AiAccessApp）一样。
// 控制器就在主窗口，直接接 AiChannelAccess（core/ai-link.ts）。

export function AiAccessDialog({ access, onClose }: { access: AiChannelAccess; onClose(): void }) {
  // 打开时读一次程序位置（上次读失败的话再读）
  useEffect(() => access.ensureHelper(), [access]);
  return (
    <Modal title="AI 接入" onClose={onClose} width={560} className="ai-access">
      <AiAccessContent actions={access} />
    </Modal>
  );
}
