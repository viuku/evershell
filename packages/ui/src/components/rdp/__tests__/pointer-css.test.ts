import { describe, expect, it } from 'vitest';
import { pointerCss } from '../pointer-css';

describe('远程指针换成 CSS 光标', () => {
  it('藏起来、画在画面里的不画；默认是箭头；图像画不出来时退回箭头', () => {
    expect(pointerCss({ kind: 'hidden' }, 1)).toBe('none');
    expect(pointerCss({ kind: 'inFrame' }, 1)).toBe('none');
    expect(pointerCss({ kind: 'default' }, 1)).toBe('default');
    // 测试跑在 Node 里，没有 canvas：画不出来
    expect(pointerCss({ kind: 'bitmap', w: 2, h: 2, hotX: 0, hotY: 0, rgba: new Uint8ClampedArray(16) }, 1)).toBe('default');
    // 缩放后过大
    expect(pointerCss({ kind: 'bitmap', w: 100, h: 100, hotX: 0, hotY: 0, rgba: new Uint8ClampedArray(40000) }, 2)).toBe('default');
  });
});
