// 远程桌面声音的 AudioWorklet（docs/specs/remote-desktop.md「声音」，借鉴 RustDesk）。
// 这个文件原样交给浏览器的音频线程（components/rdp/audio.ts 用 new URL 引用，打包时当资源原样复制），
// 所以写成不依赖任何东西的 JS；类型声明在同名的 .d.ts 里，环形缓冲的逻辑由 __tests__/audio-ring.test.ts 测。
//
// 规则：
// - 攒够约 150 毫秒才开始播（100～200 毫秒之间），网络抖一下不至于马上断；
// - 播空了就补静音、重新攒，宁可停一下也不放慢，声音不会越拖越慢；
// - 积压超过约 1 秒就丢掉旧的，追到只剩 150 毫秒；
// - 开始、播空、丢弃处都做约 5 毫秒的淡入淡出，免得咔哒一声；
// - 音频线程每 128 帧调一次 pull，里面不分配内存。

/** 和 audio.ts 里注册时用的名字一样 */
export const RDP_PCM_PROCESSOR = 'evershell-rdp-pcm';
export const START_MS = 150;
export const MAX_BACKLOG_MS = 1000;
export const FADE_MS = 5;

export class PcmRing {
  /**
   * @param {number} rate 采样率，也就是播放的采样率（AudioContext 按 PCM 的采样率建）
   * @param {number} [capacitySeconds] 最多存几秒，要比 MAX_BACKLOG_MS 大
   */
  constructor(rate, capacitySeconds = 2) {
    const r = rate > 0 ? rate : 44100;
    this.cap = Math.max(1, Math.ceil(r * capacitySeconds));
    this.left = new Float32Array(this.cap);
    this.right = new Float32Array(this.cap);
    // 读写位置都是从 0 起一直往上数的帧数，取余才是数组下标
    this.readPos = 0;
    this.writePos = 0;
    this.startFrames = Math.max(1, Math.round((r * START_MS) / 1000));
    this.maxFrames = Math.max(this.startFrames + 1, Math.round((r * MAX_BACKLOG_MS) / 1000));
    this.fadeFrames = Math.max(1, Math.round((r * FADE_MS) / 1000));
    this.playing = false;
    // 当前音量 0～1：淡入时一帧一帧往上加
    this.gain = 0;
    // 积压太多要跳过：读到 skipAt 处（先淡出）再跳到最新的 150 毫秒；没有要跳的时为 -1
    this.skipAt = -1;
  }

  /** 还没播的帧数 */
  get available() {
    return this.writePos - this.readPos;
  }

  /**
   * 收一段交错存放的 16 位 PCM。超过一个声道的只取前两个，单声道两边一样
   * @param {Int16Array} pcm
   * @param {number} channels
   */
  push(pcm, channels) {
    const ch = channels >= 1 ? Math.floor(channels) : 1;
    let frames = Math.floor(pcm.length / ch);
    let offset = 0;
    if (frames > this.cap) {
      offset = frames - this.cap;
      frames = this.cap;
    }
    // 放不下（音频线程停着、一直没读）：直接丢掉最旧的，接上时淡入
    if (this.available + frames > this.cap) {
      this.readPos = this.writePos + frames - this.cap;
      this.skipAt = -1;
      this.gain = 0;
    }
    for (let i = 0; i < frames; i++) {
      const base = (offset + i) * ch;
      const l = pcm[base] / 32768;
      const idx = this.writePos % this.cap;
      this.left[idx] = l;
      this.right[idx] = ch > 1 ? pcm[base + 1] / 32768 : l;
      this.writePos++;
    }
    if (this.available > this.maxFrames) {
      if (!this.playing) {
        // 还没开始播（或刚播空），不用淡出，直接丢
        this.readPos = this.writePos - this.startFrames;
      } else if (this.skipAt < 0) {
        this.skipAt = this.readPos + this.fadeFrames;
      }
    }
  }

  /**
   * 填一个音频块（两个声道，长度一样；单声道输出时两个传同一个数组）
   * @param {Float32Array} outL
   * @param {Float32Array} outR
   */
  pull(outL, outR) {
    const n = outL.length;
    const step = 1 / this.fadeFrames;
    for (let i = 0; i < n; i++) {
      if (!this.playing) {
        if (this.available < this.startFrames) {
          outL[i] = 0;
          outR[i] = 0;
          continue;
        }
        this.playing = true;
        this.gain = 0;
      }
      if (this.skipAt >= 0 && this.readPos >= this.skipAt) {
        const to = this.writePos - this.startFrames;
        if (to > this.readPos) this.readPos = to;
        this.skipAt = -1;
        this.gain = 0;
      }
      const left = this.available;
      if (left <= 0) {
        // 播空了：补静音，攒够了再开始
        this.playing = false;
        this.gain = 0;
        outL[i] = 0;
        outR[i] = 0;
        continue;
      }
      // 剩下的不到淡出的长度（快播空了，或者到了要跳过的地方）：音量跟着剩下的帧数线性降到 0
      let limit = left < this.fadeFrames ? left / this.fadeFrames : 1;
      if (this.skipAt >= 0) limit = Math.min(limit, Math.max(0, this.skipAt - this.readPos) / this.fadeFrames);
      this.gain = this.gain < limit ? Math.min(limit, this.gain + step) : limit;
      const idx = this.readPos % this.cap;
      outL[i] = this.left[idx] * this.gain;
      outR[i] = this.right[idx] * this.gain;
      this.readPos++;
    }
  }
}

// 在音频线程里才注册；测试在 Node 里只用上面的 PcmRing
if (typeof registerProcessor === 'function' && typeof AudioWorkletProcessor === 'function') {
  class RdpPcmProcessor extends AudioWorkletProcessor {
    constructor() {
      super();
      // sampleRate 是音频线程里的全局变量：AudioContext 的采样率
      this.ring = new PcmRing(sampleRate);
      this.port.onmessage = (e) => {
        const d = e.data;
        if (d && d.pcm instanceof Int16Array) this.ring.push(d.pcm, d.channels);
      };
    }

    process(_inputs, outputs) {
      const out = outputs[0];
      if (out && out.length > 0) this.ring.pull(out[0], out[1] || out[0]);
      return true;
    }
  }
  registerProcessor(RDP_PCM_PROCESSOR, RdpPcmProcessor);
}
