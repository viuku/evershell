// 远程桌面的整幅画面（RGBA，一行接一行，和 canvas 的 ImageData 一样）。
// 后端只推变了的矩形，切到别的标签时视图不在，那段时间的画面要有地方存：
// 控制器把每块都画在这里，视图重新挂上时先拿整幅补一次（core/rdp/controller.ts 的 setView）。

export class Framebuffer {
  width: number;
  height: number;
  data: Uint8ClampedArray<ArrayBuffer>;

  constructor(width: number, height: number) {
    this.width = Math.max(0, Math.floor(width));
    this.height = Math.max(0, Math.floor(height));
    this.data = new Uint8ClampedArray(this.width * this.height * 4);
  }

  /** 把一块（w × h，行跨度 w × 4 字节）画到 x、y 处；越界的部分裁掉，数据比宽高说的短时整块不画 */
  blit(x: number, y: number, w: number, h: number, rgba: Uint8ClampedArray): void {
    if (w <= 0 || h <= 0 || rgba.length < w * h * 4) return;
    const x0 = Math.max(0, x);
    const y0 = Math.max(0, y);
    const x1 = Math.min(this.width, x + w);
    const y1 = Math.min(this.height, y + h);
    if (x0 >= x1 || y0 >= y1) return;
    const rowBytes = (x1 - x0) * 4;
    for (let row = y0; row < y1; row++) {
      const src = ((row - y) * w + (x0 - x)) * 4;
      this.data.set(rgba.subarray(src, src + rowBytes), (row * this.width + x0) * 4);
    }
  }

  /** 改大小：左上角重叠的部分留着，新出来的部分是空的（透明） */
  resize(width: number, height: number): void {
    const w = Math.max(0, Math.floor(width));
    const h = Math.max(0, Math.floor(height));
    if (w === this.width && h === this.height) return;
    const old = this.data;
    const oldW = this.width;
    const keepW = Math.min(oldW, w);
    const keepH = Math.min(this.height, h);
    this.data = new Uint8ClampedArray(w * h * 4);
    for (let row = 0; row < keepH; row++) {
      this.data.set(old.subarray(row * oldW * 4, (row * oldW + keepW) * 4), row * w * 4);
    }
    this.width = w;
    this.height = h;
  }
}
