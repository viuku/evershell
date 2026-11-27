import { describe, expect, it } from 'vitest';
import type { AiChannelState } from '../ai-channel';
import {
  AiChannelAccess,
  AiWindowClient,
  AiWindowLink,
  asFromAiWindow,
  asToAiWindow,
  type AiAccessController,
} from '../ai-link';
import { localChannelPair } from '../remote-edit';
import { Store } from '../store';

const settle = () => new Promise((r) => setTimeout(r, 0));

/** 控制器替身：记下调用，开关可以设成失败 */
function fakeController(helper: () => Promise<string> = async () => '/Applications/EverShell.app/Contents/MacOS/EverShell') {
  const calls: unknown[][] = [];
  const state = new Store<AiChannelState>({ switching: false, enableError: null, confirming: null, queuedConfirms: 0 });
  const ai: AiAccessController = {
    state,
    helperPath: helper,
    setEnabled: async (on) => {
      calls.push(['setEnabled', on]);
      return true;
    },
    setServerAllowed: (id, allowed) => void calls.push(['server', id, allowed]),
    setFolderAllowed: (id, allowed) => void calls.push(['folder', id, allowed]),
  };
  return { ai, state, calls };
}

function setup(helper?: () => Promise<string>) {
  const [main, win] = localChannelPair();
  const c = fakeController(helper);
  const access = new AiChannelAccess(c.ai);
  const offAccess = access.start();
  const link = new AiWindowLink({ ...main, open: async () => {} }, access);
  const offLink = link.start();
  const client = new AiWindowClient({ ...win, close: () => {} });
  return { ...c, access, link, client, stop: () => (offAccess(), offLink()) };
}

describe('AI 接入窗口和主窗口', () => {
  it('窗口说 ready 后收到 state（带程序位置），之前开关不可用', async () => {
    const t = setup();
    expect(t.client.state.get()).toBeNull();
    t.client.start();
    await settle();
    await settle();
    expect(t.client.state.get()).toEqual({
      switching: false,
      enableError: null,
      helper: { state: 'ok', path: '/Applications/EverShell.app/Contents/MacOS/EverShell' },
    });
  });

  it('控制器状态一变就再发一条；确认框排队这类无关变化不发', async () => {
    const t = setup();
    t.client.start();
    await settle();
    await settle();
    const seen: unknown[] = [];
    t.client.state.subscribe(() => seen.push(t.client.state.get()));
    t.state.set((s) => ({ ...s, switching: true }));
    await settle();
    expect(t.client.state.get()?.switching).toBe(true);
    t.state.set((s) => ({ ...s, switching: false, enableError: '端口被占用' }));
    await settle();
    expect(t.client.state.get()?.enableError).toBe('端口被占用');
    const n = seen.length;
    t.state.set((s) => ({ ...s, queuedConfirms: 3 }));
    await settle();
    expect(seen).toHaveLength(n);
  });

  it('程序位置读不到时把原因发过去；窗口重新打开再读一次', async () => {
    let fail = true;
    const t = setup(async () => {
      if (fail) throw new Error('找不到程序');
      return '/x/EverShell';
    });
    t.client.start();
    await settle();
    await settle();
    expect(t.client.state.get()?.helper).toEqual({ state: 'error', reason: '找不到程序' });
    fail = false;
    t.client.start();
    await settle();
    await settle();
    expect(t.client.state.get()?.helper).toEqual({ state: 'ok', path: '/x/EverShell' });
  });

  it('窗口里的开关、勾选交给主窗口的控制器做', async () => {
    const t = setup();
    t.client.start();
    t.client.setEnabled(true);
    t.client.setServerAllowed('srv-1', false);
    t.client.setFolderAllowed('fld-1', true);
    await settle();
    expect(t.calls).toEqual([
      ['setEnabled', true],
      ['server', 'srv-1', false],
      ['folder', 'fld-1', true],
    ]);
  });

  it('主窗口这头收到格式不对的、不认识的消息不理', async () => {
    const [main, win] = localChannelPair();
    const c = fakeController();
    const access = new AiChannelAccess(c.ai);
    new AiWindowLink({ ...main, open: async () => {} }, access).start();
    win.post({ type: 'set-enabled', on: 'yes' });
    win.post({ type: 'set-server', id: 5, allowed: true });
    win.post({ type: 'set-folder', id: 'f', allowed: 1 });
    win.post({ type: 'set-server', id: 'x'.repeat(500), allowed: true });
    win.post({ type: 'ai_reply', id: '1' });
    win.post('ready');
    win.post(null);
    await settle();
    expect(c.calls).toEqual([]);
  });

  it('消息校验', () => {
    expect(asFromAiWindow({ type: 'set-enabled', on: false })).toEqual({ type: 'set-enabled', on: false });
    expect(asFromAiWindow({ type: 'set-server', id: 's', allowed: true, extra: 1 })).toEqual({ type: 'set-server', id: 's', allowed: true });
    expect(asFromAiWindow({ type: 'set-folder', id: '', allowed: true })).toBeNull();
    expect(asFromAiWindow({ type: 'gone' })).toEqual({ type: 'gone' });
    expect(asFromAiWindow([{ type: 'ready' }])).toBeNull();
    expect(asToAiWindow({ type: 'state', state: { switching: false, enableError: null, helper: { state: 'loading' } } })).not.toBeNull();
    expect(asToAiWindow({ type: 'state', state: { switching: 'no', enableError: null, helper: { state: 'loading' } } })).toBeNull();
    expect(asToAiWindow({ type: 'state', state: { switching: false, enableError: 3, helper: { state: 'loading' } } })).toBeNull();
    expect(asToAiWindow({ type: 'state', state: { switching: false, enableError: null, helper: { state: 'ok' } } })).toBeNull();
    expect(asToAiWindow({ type: 'other' })).toBeNull();
  });

  it('窗口这头收到坏的 state 不更新', async () => {
    const [main, win] = localChannelPair();
    const client = new AiWindowClient({ ...win, close: () => {} });
    client.start();
    main.post({ type: 'state', state: { switching: 1 } });
    await settle();
    expect(client.state.get()).toBeNull();
  });
});
