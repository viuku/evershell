import { useRef, useState, type ChangeEvent } from 'react';
import type { Scheme } from '../../core/settings';
import { useStore } from '../../core/store';
import {
  BG_IMAGE_SOURCE_MAX_BYTES,
  compressBackgroundImage,
  FONT_SIZES,
  PRESETS,
  resolveCustom,
  resolvePreset,
  setTerminalBgImage,
  terminalAppearance,
  terminalBgImage,
  type ResolvedScheme,
} from '../../core/terminal-appearance';
import { CloseIcon } from '../common/Icons';

/** “终端外观”浮层：8 个预设 + 自定义颜色、字号、背景图片。改动立刻生效并持久化 */
export function AppearancePanel({ scheme, onClose }: { scheme: Scheme; onClose(): void }) {
  const appearance = useStore(terminalAppearance);
  const bgImage = useStore(terminalBgImage);
  const [imageError, setImageError] = useState<string | null>(null);
  const [processing, setProcessing] = useState(false);
  const fileRef = useRef<HTMLInputElement>(null);
  const isCustom = appearance.preset === 'custom';

  // 选图后在本机缩小、压成 JPEG 再存（见 core/terminal-appearance.ts），本地存储只有约 5 MB
  const pickImage = async (e: ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    if (!file) return;
    if (!file.type.startsWith('image/')) {
      setImageError('请选择图片文件');
      return;
    }
    if (file.size > BG_IMAGE_SOURCE_MAX_BYTES) {
      setImageError('无法使用该图片：文件大小超过 40 MB');
      return;
    }
    setImageError(null);
    setProcessing(true);
    try {
      const url = await compressBackgroundImage(file);
      if (!setTerminalBgImage(url)) setImageError('无法保存背景图片：本机存储空间不足');
    } catch (err) {
      setImageError(err instanceof Error ? err.message : '无法读取该图片');
    } finally {
      setProcessing(false);
    }
  };

  return (
    <div role="dialog" aria-label="终端外观" className="look" onKeyDown={(e) => e.key === 'Escape' && onClose()}>
      <div className="look__head">
        <strong>终端外观</strong>
        <button type="button" className="tb look__close" aria-label="关闭" onClick={onClose}>
          <CloseIcon size={10} />
        </button>
      </div>
      {/* 窗口矮时标题和关闭按钮留在上面，下面这块滚动 */}
      <div className="look__body scroll">
        <div className="look__grid">
          {PRESETS.map((p) => (
            <PresetCard
              key={p.id}
              scheme={resolvePreset(p, scheme)}
              selected={appearance.preset === p.id}
              onPick={() => terminalAppearance.set((a) => ({ ...a, preset: p.id }))}
            />
          ))}
        </div>
        <div className="look__custom">
          <span className={`look__customLabel${isCustom ? ' look__customLabel--on' : ''}`}>自定义</span>
          <label className="look__color">
            背景色
            <input
              type="color"
              value={appearance.custom.bg}
              onChange={(e) => terminalAppearance.set((a) => ({ ...a, preset: 'custom', custom: { ...a.custom, bg: e.target.value } }))}
            />
          </label>
          <label className="look__color">
            文字色
            <input
              type="color"
              value={appearance.custom.fg}
              onChange={(e) => terminalAppearance.set((a) => ({ ...a, preset: 'custom', custom: { ...a.custom, fg: e.target.value } }))}
            />
          </label>
          <span className="look__size">
            <label htmlFor="tsize">字号</label>
            <select
              id="tsize"
              className="field"
              value={String(appearance.fontSize)}
              onChange={(e) => terminalAppearance.set((a) => ({ ...a, fontSize: Number(e.target.value) }))}
            >
              {FONT_SIZES.map((s) => (
                <option key={s} value={String(s)}>
                  {s}
                </option>
              ))}
            </select>
          </span>
          <button type="button" className="btn" disabled={processing} onClick={() => fileRef.current?.click()}>
            背景图片…
          </button>
          {bgImage && (
            <button
              type="button"
              className="btn"
              disabled={processing}
              onClick={() => {
                setImageError(null);
                setTerminalBgImage(null);
              }}
            >
              清除图片
            </button>
          )}
          <input ref={fileRef} type="file" accept="image/*" className="sr-only" tabIndex={-1} onChange={(e) => void pickImage(e)} />
        </div>
        <span className="look__hint" role={imageError ? 'alert' : undefined}>
          {imageError ??
            (processing ? '正在处理图片…' : '设置对所有会话生效。「跟随系统」在浅色模式下为浅灰色背景，在深色模式下为黑色背景。')}
        </span>
        {isCustom && <CustomPreview scheme={resolveCustom(appearance.custom)} />}
      </div>
    </div>
  );
}

function PresetCard({ scheme, selected, onPick }: { scheme: ResolvedScheme; selected: boolean; onPick(): void }) {
  return (
    <button type="button" className="preset" aria-pressed={selected} onClick={onPick}>
      <span className={`preset__swatch${selected ? ' preset__swatch--on' : ''}`} style={{ background: scheme.bg, color: scheme.fg }}>
        <span className="preset__line">
          <span style={{ color: scheme.green }}>root@web</span>:<span style={{ color: scheme.blue }}>~</span>$ ls
        </span>
        <span className="preset__line">
          app logs <span style={{ color: scheme.red }}>error</span>
        </span>
      </span>
      <span className={`preset__name${selected ? ' preset__name--on' : ''}`}>{scheme.name}</span>
    </button>
  );
}

/** 自定义配色的即时预览：看一眼提示符颜色对不对 */
function CustomPreview({ scheme }: { scheme: ResolvedScheme }) {
  return (
    <span className="preset__swatch look__preview" style={{ background: scheme.bg, color: scheme.fg }}>
      <span className="preset__line">
        <span style={{ color: scheme.green }}>root@web</span>:<span style={{ color: scheme.blue }}>~</span>$ ls
      </span>
      <span className="preset__line">
        app logs <span style={{ color: scheme.red }}>error</span> <span style={{ color: scheme.amber }}>warn</span>{' '}
        <span style={{ color: scheme.cyan }}>notice</span>
      </span>
    </span>
  );
}
