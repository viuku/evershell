import { useEffect, useRef } from 'react';
import { rdpSizeLabel, STREAM_RESOLUTION_LABELS } from '../../core/connection-form';
import { RDP_SCALES, type StreamBitrate, type StreamOptions, type StreamResolution } from '../../core/hosts-store';
import type { StreamDisplayMode } from '../../core/stream/controller';
import { bitrateChoices, displayFps } from '../../core/stream/settings';
import type { StreamRemoteDisplay } from '../../types';
import { FixedSizeItem, pictureItem as item, pictureMenuKeyDown } from '../rdp/PictureMenu';

const DISPLAY_MODES: { mode: StreamDisplayMode; label: string }[] = [
  { mode: 'fit', label: '缩放以适应窗口' },
  { mode: 'original', label: '原始大小' },
];

interface Props {
  settings: StreamOptions;
  refreshRate: number | null;
  /** 那台电脑显示器的现状（能改时连上后读到的）；不知道时为 null */
  remote: StreamRemoteDisplay | null;
  /** 远程显示器原来的分辨率，不知道时为 null */
  remoteDisplay: { width: number; height: number } | null;
  /** 这次连接能改那台电脑的显示缩放、分辨率 */
  remoteControl: boolean;
  /** 已连上：改了立即生效，画面不中断 */
  live: boolean;
  display: StreamDisplayMode;
  onBitrate(bitrate: StreamBitrate): void;
  /** 「自定义码率…」：由外面弹框输入 */
  onCustomBitrate(): void;
  onFollowDisplay(): void;
  onCustomFps(): void;
  onScale(scale: number): void;
  onResolution(resolution: StreamResolution, size?: { width: number; height: number }): void;
  onDisplay(mode: StreamDisplayMode): void;
  onClose(): void;
}

/** 缩放一组不能用时的原因（会话还不能改那台电脑的显示器：高性能组件还没有这项功能） */
export const SCALE_UNAVAILABLE = '该计算机上的高性能组件暂不支持调整缩放';

/**
 * 高性能模式下「画面 ▾」弹出的菜单（设计稿 8.6，所有者 2026-12-19 定）：画质（写码率上限）、帧率、缩放（100%～200%，按钮样式同标准模式）、
 * 分辨率（与远程显示器相同 / 固定）、显示方式，最下面一句「更改后立即生效，画面不中断」。
 * 缩放、固定分辨率要会话能改那台电脑的显示器（StreamSession.setRemoteDisplay）：不能时缩放一组置灰、写明原因，
 * 固定分辨率退回把画面缩放到那么大，说明也照实写。方向键移动，Esc 关闭
 */
export function StreamPictureMenu(props: Props) {
  const { settings, display } = props;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => ref.current?.querySelector<HTMLButtonElement>('[aria-checked="true"]')?.focus(), []);
  // 能改时显示那台显示器现在的缩放（菜单打开时连上后读到的），否则显示设置里的
  const scale = props.remoteControl && props.remote ? props.remote.scale : settings.scale;
  const allowed = props.remote?.scales ?? RDP_SCALES;
  const native = props.remote?.native ?? props.remoteDisplay;
  return (
    <div ref={ref} role="menu" aria-label="画面" className="menu rdp-display stream-picture" onKeyDown={(e) => pictureMenuKeyDown(e, props.onClose)}>
      <div role="group" aria-label="画质">
        <div className="menu__label">画质</div>
        {bitrateChoices(settings).map((c) =>
          item(c.id, c.id === settings.bitrate, c.label, c.desc, () => (c.id === 'custom' ? props.onCustomBitrate() : props.onBitrate(c.id))),
        )}
      </div>
      <div className="menu__sep" role="separator" />
      <div role="group" aria-label="帧率">
        <div className="menu__label">帧率</div>
        {item(
          'display',
          settings.fps === 'display',
          '跟随本机显示器',
          props.refreshRate ? `${displayFps(props.refreshRate)} 帧/秒` : null,
          props.onFollowDisplay,
        )}
        {item('custom', settings.fps === 'custom', settings.fps === 'custom' ? `自定义（${settings.customFps} 帧/秒）…` : '自定义…', null, props.onCustomFps)}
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
              disabled={!props.remoteControl || !allowed.includes(s)}
              className={`rdp-display__scale${s === scale ? ' rdp-display__scale--on' : ''}`}
              onClick={() => props.onScale(s)}
            >
              {s}%
            </button>
          ))}
        </div>
        <div className="stream-picture__hint">{props.remoteControl ? '连接期间调整该计算机的显示缩放，断开后还原' : SCALE_UNAVAILABLE}</div>
      </div>
      <div className="menu__sep" role="separator" />
      <div role="group" aria-label="分辨率">
        <div className="menu__label">分辨率</div>
        {item(
          'display',
          settings.resolution === 'display',
          STREAM_RESOLUTION_LABELS.display,
          native ? rdpSizeLabel(native) : null,
          () => props.onResolution('display'),
        )}
        <FixedSizeItem checked={settings.resolution === 'fixed'} value={settings} onPick={(size) => props.onResolution('fixed', size)} />
        <div className="stream-picture__hint">
          {props.remoteControl ? '连接期间临时改为此分辨率，断开后还原' : '画面将缩放为此分辨率，不更改该计算机显示器的设置'}
        </div>
      </div>
      <div className="menu__sep" role="separator" />
      <div role="group" aria-label="显示方式">
        <div className="menu__label">显示方式</div>
        {DISPLAY_MODES.map((m) => item(m.mode, m.mode === display, m.label, null, () => props.onDisplay(m.mode)))}
      </div>
      {props.live && <div className="stream-picture__foot">更改后立即生效，画面不中断</div>}
    </div>
  );
}
