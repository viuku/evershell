import type { ClipboardPlatform } from '../../types';

// 本机剪贴板的文字，远程桌面共享剪贴板、「以键盘方式输入剪贴板文字」用，都收在这里。
//
// platform 是 SshBackend.clipboard：有就用它。Mac 桌面版的网页视图读剪贴板时，系统会先弹一个「粘贴」小按钮，
// 单击后才读得到，不是用户操作引起的读取可能直接被拒绝（见 components/terminal/TerminalView.tsx 的粘贴），
// 所以桌面端由 Rust 直接读写系统剪贴板。没有这项的平台（网页端）才用浏览器接口。
// 读不到时当作没读到，不提示；平台接口读取失败时也不退回浏览器接口，免得在桌面端弹出「粘贴」按钮。

/** 读本机剪贴板里的文字；读不到（没有权限、没有文字、平台不支持）返回 null */
export async function readLocalClipboard(platform?: ClipboardPlatform | null): Promise<string | null> {
  try {
    const text = platform ? await platform.readText() : await navigator.clipboard?.readText?.();
    return typeof text === 'string' ? text : null;
  } catch {
    return null;
  }
}

/** 写进本机剪贴板；写不进去时 reject */
export function writeLocalClipboard(text: string, platform?: ClipboardPlatform | null): Promise<void> {
  if (platform) return platform.writeText(text);
  const clip = typeof navigator === 'undefined' ? undefined : navigator.clipboard;
  if (!clip?.writeText) return Promise.reject(new Error('剪贴板不可用'));
  return clip.writeText(text);
}
