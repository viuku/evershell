import { useEffect, useRef, useState } from 'react';
import { copyDrop, copyZone, parseFileDragPayload, type CopyDrop } from '../../core/file-drag';
import type { FileDragPlatform } from '../../types';
import { copyAt, ghostPosition, sameDrop } from './use-move-drag';

interface Props {
  /** 平台的跨窗口拖文件（SshBackend.fileDrag）；没有（网页端）时什么也不做 */
  fileDrag?: FileDragPlatform;
  /** 本窗口不接文件（远程桌面的小窗）：经过时指针旁的标签带禁止标记 */
  refuse?: boolean;
}

interface Ghost {
  x: number;
  y: number;
  label: string;
  copy: 'ok' | 'no' | null;
}

/**
 * 接别的窗口拖来的文件（服务器之间复制，docs/specs/tab-windows.md「在两台服务器之间复制文件」）。
 * 按住鼠标时本窗口收不到指针事件，由平台告诉这里指针在哪、指针旁写什么；高亮、提示、松手后的复制都和同一窗口里
 * 两块文件区之间拖一样（core/file-drag.ts 的 copyDrop，FileBrowser.copyFromSession）。经过时还不知道拖的是什么，
 * 能不能放先按目标文件区能不能接来画，松手取到内容后由 copyFromSession 细查（同一台服务器上放进自己里面时报原因）
 */
export function FileDragReceiver({ fileDrag, refuse = false }: Props) {
  const [ghost, setGhost] = useState<Ghost | null>(null);
  const refuseRef = useRef(refuse);
  refuseRef.current = refuse;

  useEffect(() => {
    if (!fileDrag) return;
    /** 这里设的高亮（不动本窗口自己拖动时设的） */
    let shown: CopyDrop | null = null;
    const show = (next: CopyDrop | null) => {
      if (!sameDrop(next, shown)) copyDrop.set(next);
      shown = next;
    };
    const offOver = fileDrag.onOver((over) => {
      if (!over) {
        show(null);
        setGhost(null);
        return;
      }
      const hit = refuseRef.current ? null : copyAt(over.x, over.y, null, (zone) => zone.files.acceptsCopies());
      show(hit);
      const copy = hit ? (hit.ok ? 'ok' : 'no') : refuseRef.current ? 'no' : null;
      setGhost({ x: over.x, y: over.y, label: over.label, copy });
    });
    const offDrop = fileDrag.onDrop((raw, at) => {
      show(null);
      setGhost(null);
      const payload = parseFileDragPayload(raw);
      if (!payload || refuseRef.current) return;
      const hit = copyAt(at.x, at.y, null, (zone, path) => zone.files.canCopyFrom(payload, path));
      const zone = hit ? copyZone(hit.to) : null;
      // 能不能放、同名怎么办、排进传输列表都由目标文件区自己办
      if (hit && zone) void zone.files.copyFromSession(payload, hit.path, zone.ask);
    });
    return () => {
      offOver();
      offDrop();
      show(null);
    };
  }, [fileDrag]);

  if (!ghost) return null;
  return (
    // 指针旁的「名称 等 N 项」，样子同本窗口里拖动（FilesPanel）
    <div
      className={`files__drag-ghost${ghost.copy ? ` files__drag-ghost--${ghost.copy}` : ''}`}
      style={ghostPosition(ghost.x, ghost.y)}
      aria-hidden="true"
    >
      {ghost.copy && <span className="files__drag-mark">{ghost.copy === 'ok' ? '+' : '⊘'}</span>}
      {ghost.label}
    </div>
  );
}
