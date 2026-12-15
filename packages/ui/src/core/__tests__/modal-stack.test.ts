import { describe, expect, it } from 'vitest';
import { closeTopModal, hasOpenModal, onModalsChange, onModalsClosed, pushModal } from '../modal-stack';

const tick = () => new Promise((r) => setTimeout(r, 1));

describe('模态窗登记', () => {
  it('关闭标签的快捷键关的是最上面那个', () => {
    const closed: string[] = [];
    const releaseA = pushModal(() => closed.push('a'));
    const releaseB = pushModal(() => closed.push('b'));
    expect(hasOpenModal()).toBe(true);
    expect(closeTopModal()).toBe(true);
    expect(closed).toEqual(['b']);
    releaseB();
    closeTopModal();
    expect(closed).toEqual(['b', 'a']);
    releaseA();
    expect(hasOpenModal()).toBe(false);
    expect(closeTopModal()).toBe(false);
  });

  it('全部关掉后通知一次；关一个马上又开一个（排队的对话框）不算全部关掉', async () => {
    let notified = 0;
    const off = onModalsClosed(() => notified++);
    const first = pushModal(() => {});
    first();
    const second = pushModal(() => {});
    await tick();
    expect(notified).toBe(0);
    second();
    await tick();
    expect(notified).toBe(1);
    off();
  });

  it('注销两次不出错', () => {
    const release = pushModal(() => {});
    release();
    release();
    expect(hasOpenModal()).toBe(false);
  });

  it('开、关都马上通知（主窗口有模态窗时不接受小窗拖回标签栏）', () => {
    const seen: boolean[] = [];
    const off = onModalsChange(() => seen.push(hasOpenModal()));
    const release = pushModal(() => {});
    release();
    release();
    off();
    pushModal(() => {})();
    expect(seen).toEqual([true, false]);
  });
});
