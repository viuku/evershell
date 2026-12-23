import type { LocalClipImage } from '../../types';

// 高性能模式的图片剪贴板：本机剪贴板里的图片要不要发给远程（docs/specs/stream-clipboard.md「图片」）。
// 图片数据在平台里（桌面端是 Rust），界面只拿到描述和凭据（LocalClipImage.token，剪贴板每变一次就不同），
// 所以这里只按凭据和「是不是远程来的」判断，规则和文字（core/rdp/clipboard-sync.ts）一致：
// - 第一次读到的本机剪贴板（不论文字、图片还是空）是基准：连接时就有的图片不发；
// - 远程复制过来、平台写进本机的图片不发回去；
// - 同一个凭据只处理一次：发过的不再发，过大的只提示一次；
// - 没连上时只记基准，连上以后读到的变化才发。

/** observe 的结果：发这个凭据的图片、提示过大，或什么都不做 */
export type ImageClipAction = { send: number } | 'tooLarge' | null;

export class ImageClipboardSync {
  /** 上次处理过的本机剪贴板：图片的凭据；null 表示不是图片；undefined 表示还没有基准 */
  private seen: number | null | undefined = undefined;

  /** 已经知道连接时本机剪贴板里是什么 */
  get hasBaseline(): boolean {
    return this.seen !== undefined;
  }

  /** 读到本机剪贴板不是图片（文字、空的）。没连上且已有基准时不记，同文字 */
  notImage(connected: boolean): void {
    if (!connected && this.seen !== undefined) return;
    this.seen = null;
  }

  /** 读到本机剪贴板是这张图片。connected：会话能发图片 */
  observe(image: LocalClipImage, connected: boolean): ImageClipAction {
    const first = this.seen === undefined;
    if (image.token === this.seen) return null;
    if (!connected) {
      if (first) this.seen = image.token;
      return null;
    }
    this.seen = image.token;
    if (first || image.fromRemote) return null;
    if (image.status === 'tooLarge') return 'tooLarge';
    if (image.status === 'ready') return { send: image.token };
    return null;
  }
}
