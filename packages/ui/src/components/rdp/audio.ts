// 远程桌面的声音在本机播放（docs/specs/remote-desktop.md「声音」）：PCM 交给 AudioWorklet（rdp-audio-worklet.js），
// 缓冲、丢弃、淡入淡出都在那边做。浏览器要求先有用户操作才能出声：第一次单击画面时才建 AudioContext（unlock）。
//
// 一个远程桌面标签一份，按会话 id 存着：切到别的标签时视图摘下、声音停（控制器只把声音交给挂着的视图），
// 切回来接着用同一个 AudioContext，不用再单击一次；标签关掉时释放。

/** 和 rdp-audio-worklet.js 的 RDP_PCM_PROCESSOR 一样 */
const PROCESSOR = 'evershell-rdp-pcm';
/** 服务器只报 44.1 kHz 的 PCM（ADPCM 解出来一般也是），先按它建；不一样时重建 */
const DEFAULT_RATE = 44100;

/**
 * worklet 的地址：打包时当资源原样复制成单独的文件。no-inline 不让打包器把小文件内联成 data: 地址，
 * 桌面端的内容安全策略（script-src 'self'）不允许从 data: 加载脚本
 */
function workletUrl(): string {
  return new URL('./rdp-audio-worklet.js?no-inline', import.meta.url).href;
}

export class RdpAudio {
  private ctx: AudioContext | null = null;
  private node: AudioWorkletNode | null = null;
  private rate = 0;
  private unlocked = false;
  private closed = false;

  /**
   * 单击了画面（用户操作）：第一次时建 AudioContext；之后再单击时，被浏览器暂停的接着放。
   * enabled 为 false（连接设置里选了「不播放」）时什么也不做
   */
  unlock(enabled: boolean): void {
    if (this.closed || !enabled) return;
    this.unlocked = true;
    if (!this.ctx) this.restart(this.rate || DEFAULT_RATE);
    else if (this.ctx.state === 'suspended') void this.ctx.resume().catch(() => {});
  }

  /** 一段声音（交错存放的 16 位 PCM）。还没单击过画面、还在加载时丢掉 */
  push(pcm: Int16Array, rate: number, channels: number): void {
    if (this.closed || !this.unlocked || !(rate > 0) || !(channels > 0)) return;
    if (rate !== this.rate) this.restart(rate);
    const node = this.node;
    if (!node) return;
    // 交给音频线程后这段内存归它，先拷一份（控制器给的那份调用完就可能复用）
    const copy = pcm.slice();
    node.port.postMessage({ pcm: copy, channels }, [copy.buffer]);
  }

  close(): void {
    this.closed = true;
    this.teardown();
  }

  private restart(rate: number): void {
    this.teardown();
    this.rate = rate;
    const Ctx = typeof AudioContext === 'undefined' ? null : AudioContext;
    if (!Ctx) return;
    let ctx: AudioContext;
    try {
      ctx = new Ctx({ sampleRate: rate, latencyHint: 'interactive' });
    } catch {
      return;
    }
    this.ctx = ctx;
    ctx.audioWorklet
      .addModule(workletUrl())
      .then(() => {
        if (this.ctx !== ctx) return;
        const node = new AudioWorkletNode(ctx, PROCESSOR, { numberOfInputs: 0, numberOfOutputs: 1, outputChannelCount: [2] });
        node.connect(ctx.destination);
        this.node = node;
      })
      // 加载不了（平台不支持 AudioWorklet 等）就不出声，不打扰
      .catch(() => {});
  }

  private teardown(): void {
    this.node?.disconnect();
    this.node = null;
    const ctx = this.ctx;
    this.ctx = null;
    if (ctx) void ctx.close().catch(() => {});
  }
}

const players = new Map<string, RdpAudio>();

/** 这个远程桌面标签的声音 */
export function rdpAudioFor(sessionId: string): RdpAudio {
  let a = players.get(sessionId);
  if (!a) {
    a = new RdpAudio();
    players.set(sessionId, a);
  }
  return a;
}

/** 标签关掉了：停掉、释放 */
export function releaseRdpAudio(sessionId: string): void {
  players.get(sessionId)?.close();
  players.delete(sessionId);
}
