import { useEffect, useRef, type KeyboardEvent, type ReactNode } from 'react';
import { parseRdpSizeKey, RDP_SIZE_CHOICES, rdpSizeKey, rdpSizeLabel, rdpSizeOptions, STREAM_RESOLUTION_LABELS } from '../../core/connection-form';
import { RDP_SCALES, type RdpQuality, type RdpSize } from '../../core/hosts-store';
import type { RdpDisplayMode, RdpResolution } from '../../core/rdp/controller';
import { CheckIcon } from '../common/Icons';
import { DISPLAY_MODES, QUALITIES } from './rdp-text';

interface Props {
  quality: RdpQuality;
  scale: number;
  display: RdpDisplayMode;
  resolution: RdpResolution;
  onQuality(quality: RdpQuality): void;
  onScale(scale: number): void;
  onDisplay(mode: RdpDisplayMode): void;
  /** 选了分辨率；fixed 时带上下拉框里的尺寸 */
  onResolution(size: RdpSize, fixed?: { width: number; height: number }): void;
  onClose(): void;
}

type Size = { width: number; height: number };

/**
 * 「画面」菜单的方向键：在按钮和下拉框之间上下移动（下拉框用空格键或回车键展开，按住 Option 时方向键交给下拉框），Esc 关闭。
 * 标准、高性能两个菜单共用；滑块自己用方向键
 */
export function pictureMenuKeyDown(e: KeyboardEvent<HTMLDivElement>, onClose: () => void): void {
  if (e.key === 'Escape') {
    e.stopPropagation();
    onClose();
    return;
  }
  const target = e.target as HTMLElement;
  if (target.tagName === 'INPUT') return;
  if (target.tagName === 'SELECT' && e.altKey) return;
  const step = e.key === 'ArrowDown' || e.key === 'ArrowRight' ? 1 : e.key === 'ArrowUp' || e.key === 'ArrowLeft' ? -1 : 0;
  if (!step) return;
  e.preventDefault();
  const nodes = [...e.currentTarget.querySelectorAll<HTMLElement>('button, input, select')];
  const i = nodes.indexOf(document.activeElement as HTMLElement);
  nodes[(i + step + nodes.length) % nodes.length]?.focus();
}

/** 菜单里的一项：左边勾，名字下面一行小字说明 */
export function pictureItem(key: string, checked: boolean, label: string, desc: ReactNode, onClick: () => void) {
  return (
    <button
      key={key}
      type="button"
      role="menuitemradio"
      aria-checked={checked}
      className="menu__item rdp-display__item"
      onMouseEnter={(e) => e.currentTarget.focus()}
      onClick={onClick}
    >
      <span className="menu__check">{checked && <CheckIcon size={11} />}</span>
      <span className="rdp-display__text">
        <span>{label}</span>
        {desc && <span className="rdp-display__desc">{desc}</span>}
      </span>
    </button>
  );
}

/**
 * 分辨率里「固定」那一行（设计稿「7 在工具栏里改分辨率」）：同一行里一个下拉框选尺寸，选项同连接设置。
 * 单击「固定」用下拉框里现在的尺寸；改下拉框就是固定成那个尺寸
 */
export function FixedSizeItem({ checked, value, onPick }: { checked: boolean; value: Size; onPick(size: Size): void }) {
  return (
    <div className="rdp-display__fixed">
      <button
        type="button"
        role="menuitemradio"
        aria-checked={checked}
        className="menu__item rdp-display__item rdp-display__fixedItem"
        onMouseEnter={(e) => e.currentTarget.focus()}
        onClick={() => onPick(value)}
      >
        <span className="menu__check">{checked && <CheckIcon size={11} />}</span>
        <span className="rdp-display__text">{STREAM_RESOLUTION_LABELS.fixed}</span>
      </button>
      <select
        className="field rdp-display__select"
        aria-label="固定分辨率"
        value={rdpSizeKey(value)}
        onChange={(e) => {
          const size = parseRdpSizeKey(e.target.value);
          if (size) onPick(size);
        }}
      >
        {rdpSizeOptions(value).map((s) => (
          <option key={rdpSizeKey(s)} value={rdpSizeKey(s)}>
            {rdpSizeLabel(s)}
          </option>
        ))}
      </select>
    </div>
  );
}

/** 工具栏「画面 ▾」弹出的菜单（所有者 2026-12-17 定稿，2026-12-18 加分辨率）：画质、缩放、分辨率、显示方式 */
export function PictureMenu(props: Props) {
  const { quality, scale, display, resolution } = props;
  const ref = useRef<HTMLDivElement>(null);
  // 打开时焦点放在选中的画质上，键盘可以接着用
  useEffect(() => ref.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus(), []);

  return (
    <div ref={ref} role="menu" aria-label="画面" className="menu rdp-display" onKeyDown={(e) => pictureMenuKeyDown(e, props.onClose)}>
      <div role="group" aria-label="画质">
        <div className="menu__label">画质</div>
        {QUALITIES.map((q) => pictureItem(q.quality, q.quality === quality, q.label, q.desc, () => props.onQuality(q.quality)))}
      </div>
      <div className="menu__sep" role="separator" />
      <div role="group" aria-label="缩放">
        <div className="menu__label">缩放</div>
        <div className="rdp-display__scales">
          {RDP_SCALES.map((s) => (
            <button
              key={s}
              type="button"
              role="menuitemradio"
              aria-checked={s === scale}
              className={`rdp-display__scale${s === scale ? ' rdp-display__scale--on' : ''}`}
              onClick={() => props.onScale(s)}
            >
              {s}%
            </button>
          ))}
        </div>
      </div>
      <div className="menu__sep" role="separator" />
      <div role="group" aria-label="分辨率">
        <div className="menu__label">分辨率</div>
        {RDP_SIZE_CHOICES.map((c) =>
          c.size === 'fixed' ? (
            <FixedSizeItem
              key={c.size}
              checked={resolution.size === 'fixed'}
              value={resolution}
              onPick={(size) => props.onResolution('fixed', size)}
            />
          ) : (
            pictureItem(c.size, resolution.size === c.size, c.label, c.menuDesc, () => props.onResolution(c.size))
          ),
        )}
      </div>
      <div className="menu__sep" role="separator" />
      <div role="group" aria-label="显示方式">
        <div className="menu__label">显示方式</div>
        {DISPLAY_MODES.map((m) => pictureItem(m.mode, m.mode === display, m.label, null, () => props.onDisplay(m.mode)))}
      </div>
    </div>
  );
}
