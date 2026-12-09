// rdp-audio-worklet.js 的类型（那个文件要原样交给音频线程，写成了 JS）

export declare const RDP_PCM_PROCESSOR: string;
export declare const START_MS: number;
export declare const MAX_BACKLOG_MS: number;
export declare const FADE_MS: number;

/** 声音的环形缓冲：攒够再播、播空补静音、积压太多丢旧的，断档处淡入淡出 */
export declare class PcmRing {
  constructor(rate: number, capacitySeconds?: number);
  readonly cap: number;
  readonly startFrames: number;
  readonly maxFrames: number;
  readonly fadeFrames: number;
  readonly playing: boolean;
  readonly available: number;
  /** 交错存放的 16 位 PCM */
  push(pcm: Int16Array, channels: number): void;
  /** 填一个音频块；单声道输出时两个传同一个数组 */
  pull(outL: Float32Array, outR: Float32Array): void;
}
