import { useCallback, useEffect, useRef } from 'react';
import { CLIPBOARD_POLL_MS, ClipboardWatch } from '../../core/rdp/clipboard-watch';
import type { ClipboardPlatform, ClipboardReadReason, LocalClip } from '../../types';
import { readLocalClip, readLocalClipboard } from './local-clipboard';

/**
 * 远程桌面的画面（标准、高性能）显示期间盯着本机剪贴板，读到的文字交给 onText（控制器判断要不要送给远程）。
 * onText 的第二个参数 empty：平台确实读到了、里面没有文字（空的，或是图片、文件）；读取失败时 text 为 null、empty 不为 true。
 * 给了 onClip 并且平台能分辨文字、图片和文件（ClipboardPlatform.read，高性能模式用）时改为读整个剪贴板交给 onClip，
 * 不再调 onText；时机相同，不另起一套。onClip 的第二个参数是在哪个时机读到的：文件不是每个时机都公告。
 * acceptFiles：现在要不要认文件，每次读之前现问（对方能不能粘贴文件，连上以后稍晚才知道）；不给时不认。
 * 返回 kick：画面得到焦点、在画面上按键或按鼠标时调。时机和间隔见 core/rdp/clipboard-watch.ts。
 *
 * 只有平台自己能读剪贴板（桌面端，没变就不读内容）时才在按键、鼠标、定时这些时机读；用浏览器接口读的平台
 * 每读一次都可能弹权限提示，只在挂上和画面得到焦点时读，和以前一样。
 * enabled 为 false（没开「与本机共享剪贴板」）时什么都不做
 */
export function useClipboardWatch(
  enabled: boolean,
  platform: ClipboardPlatform | null | undefined,
  onText: (text: string | null, empty?: boolean) => void,
  onClip?: (clip: LocalClip | null, reason: ClipboardReadReason) => void,
  acceptFiles?: () => boolean,
): (reason: ClipboardReadReason) => void {
  const handler = useRef(onText);
  handler.current = onText;
  const clipHandler = useRef(onClip);
  clipHandler.current = onClip;
  const files = useRef(acceptFiles);
  files.current = acceptFiles;
  const whole = !!onClip && !!platform?.read;
  const watch = useRef<ClipboardWatch | null>(null);
  const cheap = !!platform;

  useEffect(() => {
    if (!enabled) return;
    const w = new ClipboardWatch((reason) =>
      whole
        ? readLocalClip(platform, reason, files.current?.() === true).then((clip) => clipHandler.current?.(clip ?? null, reason))
        : platform
          ? // 平台自己读：分得清「确实没有文字」（resolve null，empty 为 true）和「读取失败」（reject，不算数）
            platform.readText(reason).then(
              (text) => (typeof text === 'string' ? handler.current(text) : handler.current(null, true)),
              () => handler.current(null),
            )
          : readLocalClipboard(undefined, reason).then((text) => handler.current(text)),
    );
    watch.current = w;
    w.kick('mount');
    if (!cheap) {
      return () => {
        w.stop();
        watch.current = null;
      };
    }
    const onWindowFocus = () => w.kick('window');
    const poll = () => {
      if (document.visibilityState === 'visible' && document.hasFocus()) w.kick('poll');
    };
    window.addEventListener('focus', onWindowFocus);
    const timer = setInterval(poll, CLIPBOARD_POLL_MS);
    return () => {
      window.removeEventListener('focus', onWindowFocus);
      clearInterval(timer);
      w.stop();
      watch.current = null;
    };
  }, [enabled, platform, cheap, whole]);

  return useCallback(
    (reason: ClipboardReadReason) => {
      if (!cheap && reason !== 'focus') return;
      watch.current?.kick(reason);
    },
    [cheap],
  );
}
