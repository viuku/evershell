import type { ClipboardReadReason, LocalClipFiles, StreamFileErrorReason } from '../../types';

// 高性能模式的文件剪贴板，本机 → 远程（docs/specs/stream-clipboard.md 第 3 步）：本机复制的文件要不要公告给远程。
// 路径在平台里（桌面端是 Rust），界面只拿到凭据和个数。规则和图片（clipboard-image.ts）一样，另加三条：
// - 对方能粘贴文件才认文件（控制器的 acceptsFiles，连上以后稍晚才知道）。在那之前同一次复制是按文字、图片读的，
//   所以按凭据认是不是同一次复制：连接时就有的，知道对方能以后读成了文件，仍是基准，不公告；连上以后才复制的要公告；
// - 公告出去以后，不用使用者粘贴，远程就能读那些文件。所以只在使用者正在这个画面上操作的时机公告（mayOfferFiles）；
// - 本机剪贴板不再是那些文件时要撤销公告。

/**
 * 在哪些时机读到的文件可以公告。只改这里就能调整。
 * 没有 poll（窗口在前台期间每秒一次的兜底）：它不代表使用者有动作。poll 读到的先不记，
 * 等使用者在画面上单击、按键，或者回到窗口、回到画面时再公告
 */
const OFFER_REASONS: ReadonlySet<ClipboardReadReason> = new Set(['mount', 'focus', 'window', 'input']);

export function mayOfferFiles(reason: ClipboardReadReason | undefined): boolean {
  return reason !== undefined && OFFER_REASONS.has(reason);
}

/** observe 的结果：公告这个凭据的文件、撤销之前的公告，或什么都不做 */
export type FileClipAction = { offer: number } | 'withdraw' | null;

/** 提示里的文件名最多多少个字符，长的省略中间（保留扩展名） */
const NAME_MAX = 40;

const FAILURES: Record<Exclude<StreamFileErrorReason, 'other'>, string> = {
  notFound: '文件不存在或已移动',
  denied: '没有读取权限',
  changed: '文件在复制后已修改，请重新复制',
  io: '读取文件时出错',
  tooLarge: '文件总大小超过中继上限',
  expired: '本机剪贴板的内容已变化，请重新复制',
};

export class FileClipboardSync {
  /** 上次处理过的本机剪贴板的凭据，不论里面是什么；undefined 表示还没有基准 */
  private seen: number | undefined = undefined;
  /** 最近一次读成文件的凭据 */
  private asFiles: number | undefined = undefined;
  /** 公告着、还没撤销 */
  private offered = false;
  /** 这次连接里公告过；最近一次公告以后已经提示过失败 */
  private ever = false;
  private reported = false;

  /** 换了一次连接：上一次连接的公告随它一起没了 */
  newSession(): void {
    this.offered = false;
    this.ever = false;
    this.reported = false;
  }

  /**
   * 这一份内容已经按文件处理过。重新连接后、还不知道对方能不能粘贴文件时，它会被读成文件名文字或图标图片：
   * 不能当成新复制的发过去
   */
  handled(token: number): boolean {
    return token === this.asFiles;
  }

  /**
   * 读到本机剪贴板不是文件（或者没有按文件读）。返回 true 时要撤销之前的公告。
   * accepts：会话能公告文件。不能时只记基准：之后能了，再读到同一份内容要重新判断
   */
  notFiles(token: number, accepts: boolean): boolean {
    if (!accepts && this.seen !== undefined) return false;
    this.seen = token;
    return this.withdraw();
  }

  /** 读到本机剪贴板是这些文件。只在会话能公告文件时调 */
  observe(files: LocalClipFiles, reason: ClipboardReadReason | undefined): FileClipAction {
    const first = this.seen === undefined;
    this.asFiles = files.token;
    if (files.token === this.seen) return null;
    const skip = first || files.fromRemote;
    // 现在不能公告：不记，之后在能公告的时机读到再处理。之前公告的已经不是剪贴板里的内容，先撤销
    if (!skip && !mayOfferFiles(reason)) return this.withdraw() ? 'withdraw' : null;
    this.seen = files.token;
    if (skip) return this.withdraw() ? 'withdraw' : null;
    this.offered = true;
    this.ever = true;
    this.reported = false;
    return { offer: files.token };
  }

  /**
   * 一个文件传不了：要提示的话，不提示时为 null。一次复制只提示一次（一个文件夹里可能有很多个文件都失败）。
   * 图片也借文件那一套传，名字是 clipboard.png：没公告着文件时它就是图片，不提示
   */
  failed(name: string, reason: StreamFileErrorReason): string | null {
    if (!this.ever || this.reported || (name === 'clipboard.png' && !this.offered)) return null;
    this.reported = true;
    const what = `「${shortName(name)}」复制到远程计算机失败`;
    return reason === 'other' ? `${what}，请重试` : `${what}：${FAILURES[reason]}`;
  }

  private withdraw(): boolean {
    const was = this.offered;
    this.offered = false;
    return was;
  }
}

function shortName(name: string): string {
  const chars = [...name];
  if (chars.length <= NAME_MAX) return name;
  const tail = 12;
  return `${chars.slice(0, NAME_MAX - tail - 1).join('')}…${chars.slice(-tail).join('')}`;
}
