import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { rdpCertLine } from '../../core/known-hosts';
import { RdpAuthError, RdpCertError, type RdpConnectOptions, type RdpExit, type RdpHandlers } from '../../types';
import { createMockRdp, MOCK_RDP_DROP_MS, MOCK_RDP_HEIGHT, MOCK_RDP_WIDTH } from '../mock-rdp';

function options(host: string, extra: Partial<RdpConnectOptions> = {}): RdpConnectOptions {
  return {
    host,
    port: 3389,
    user: 'tester',
    password: 'pw',
    domain: '',
    width: 1280,
    height: 720,
    scale: 200,
    video: true,
    clipboard: true,
    audio: false,
    knownHosts: '',
    ...extra,
  };
}

function recorder() {
  const frames: { x: number; y: number; w: number; h: number; bytes: number }[] = [];
  const exits: RdpExit[] = [];
  const typeErrors: string[] = [];
  const clipboard: string[] = [];
  const resized: [number, number][] = [];
  const handlers: RdpHandlers = {
    onFrame: (x, y, w, h, rgba) => frames.push({ x, y, w, h, bytes: rgba.byteLength }),
    onResized: (w, h) => resized.push([w, h]),
    onPointer: () => {},
    onClipboard: (text) => clipboard.push(text),
    onAudio: () => {},
    onTypeTextError: (kind) => typeErrors.push(kind),
    onExit: (exit) => exits.push(exit),
  };
  return { handlers, frames, exits, typeErrors, clipboard, resized };
}

/**
 * 连接：假计时器每次走 50 毫秒，连接一有结果就停（假后端连接要等的时间是随机的），
 * 再走 10 毫秒让连上后马上推的画面送到。返回结果或报错
 */
async function connect(opts: RdpConnectOptions, handlers = recorder().handlers) {
  let settled = false;
  const result = createMockRdp()
    .connect(opts, handlers)
    .then(
      (session) => ({ session, error: null }),
      (error: unknown) => ({ session: null, error }),
    )
    .finally(() => {
      settled = true;
    });
  for (let i = 0; i < 100 && !settled; i++) await vi.advanceTimersByTimeAsync(50);
  await vi.advanceTimersByTimeAsync(10);
  return result;
}

async function certError(opts: RdpConnectOptions): Promise<RdpCertError> {
  const { error } = await connect(opts);
  expect(error).toBeInstanceOf(RdpCertError);
  return error as RdpCertError;
}

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe('假远程桌面的证书', () => {
  it('没记过的主机报「未记录」，带上证书信息', async () => {
    const err = await certError(options('win-test.local'));
    expect(err.check).toBe('unknown');
    expect(err.fingerprint).toMatch(/^SHA256:[A-Za-z0-9+/]{43}$/);
    expect(err.subject).toBe('WIN-TEST');
    expect(err.notAfter).toBe('2027-06-09');
    expect(err.recordedNotAfter).toBeNull();
  });

  it('仅本次接受（trustOnce）或记进 knownHosts 后放行，指纹和报错时一样', async () => {
    const err = await certError(options('win-test.local'));
    const line = rdpCertLine('win-test.local', 3389, err.fingerprint, err.notAfter);

    const once = await connect(options('win-test.local', { trustOnce: line }));
    expect(once.error).toBeNull();
    expect(once.session?.fingerprint).toBe(err.fingerprint);

    // 主机名大小写不同也认（记录里一律小写）
    const saved = await connect(options('WIN-TEST.local', { knownHosts: `[other]:3389 x-rdp-cert-sha256 abc\n${line}` }));
    expect(saved.error).toBeNull();
    expect(saved.session).toMatchObject({ width: MOCK_RDP_WIDTH, height: MOCK_RDP_HEIGHT, nla: true });
  });

  it('同一主机别的端口的记录不算', async () => {
    const err = await certError(options('win-test.local'));
    const other = rdpCertLine('win-test.local', 3390, err.fingerprint, err.notAfter);
    expect((await certError(options('win-test.local', { knownHosts: other }))).check).toBe('unknown');
  });

  it('主机含 changed：报「已改变」，没记过时给一个已过去的原到期日；记了别的证书时给记录里的到期日', async () => {
    const first = await certError(options('changed-pc'));
    expect(first.check).toBe('changed');
    expect(first.recordedNotAfter).toBe('2026-06-08');

    const old = '[changed-pc]:3389 x-rdp-cert-sha256 b2xkY2VydA 2026-12-01';
    const second = await certError(options('changed-pc', { knownHosts: old }));
    expect(second.check).toBe('changed');
    expect(second.recordedNotAfter).toBe('2026-12-01');

    // 「已核实，更新证书」记下新证书后放行
    const updated = rdpCertLine('changed-pc', 3389, second.fingerprint, second.notAfter);
    expect((await connect(options('changed-pc', { knownHosts: updated }))).error).toBeNull();
  });

  it('先校验证书再认证：证书不对时密码错了也只报证书', async () => {
    expect((await certError(options('win-test', { password: 'wrong' }))).check).toBe('unknown');
  });

  it('证书通过后密码不对、密码为空报 RdpAuthError', async () => {
    const err = await certError(options('win-test'));
    const knownHosts = rdpCertLine('win-test', 3389, err.fingerprint, err.notAfter);
    for (const password of ['wrong', '']) {
      const { error } = await connect(options('win-test', { knownHosts, password }));
      expect(error).toBeInstanceOf(RdpAuthError);
      // 报错里没有密码
      expect((error as Error).message).toBe('认证失败：用户名或密码不正确');
    }
  });

  it('abort 时放弃连接', async () => {
    const abort = new AbortController();
    const rdp = createMockRdp();
    const result = rdp.connect(options('win-test', { signal: abort.signal }), recorder().handlers).catch((e: unknown) => e);
    abort.abort();
    await vi.advanceTimersByTimeAsync(2000);
    expect(await result).toEqual(new Error('连接已取消'));
  });
});

describe('假远程桌面的会话', () => {
  async function trusted(host: string, rec = recorder()) {
    const err = await certError(options(host));
    const knownHosts = rdpCertLine(host, 3389, err.fingerprint, err.notAfter);
    const { session } = await connect(options(host, { knownHosts }), rec.handlers);
    if (!session) throw new Error('应当连上');
    return session;
  }

  it('连上后推一整幅画面', async () => {
    const rec = recorder();
    await trusted('win-test', rec);
    expect(rec.frames[0]).toEqual({ x: 0, y: 0, w: MOCK_RDP_WIDTH, h: MOCK_RDP_HEIGHT, bytes: MOCK_RDP_WIDTH * MOCK_RDP_HEIGHT * 4 });
  });

  it('主机含 drop：连上 5 秒后以 network 断开，只断一次', async () => {
    const rec = recorder();
    // connect 返回时连上不到 60 毫秒
    await trusted('drop-pc', rec);
    await vi.advanceTimersByTimeAsync(MOCK_RDP_DROP_MS - 100);
    expect(rec.exits).toEqual([]);
    await vi.advanceTimersByTimeAsync(200);
    expect(rec.exits).toEqual([{ kind: 'network', message: expect.any(String) }]);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rec.exits).toHaveLength(1);
  });

  it('不含 drop 的主机不会自己断开；close 后收到一次 closed，之后 drop 计时也不再触发', async () => {
    const rec = recorder();
    const session = await trusted('win-test', rec);
    await vi.advanceTimersByTimeAsync(30_000);
    expect(rec.exits).toEqual([]);
    session.close();
    session.close();
    await vi.advanceTimersByTimeAsync(10);
    expect(rec.exits).toEqual([{ kind: 'closed', message: null }]);

    const dropped = recorder();
    const s2 = await trusted('drop-pc', dropped);
    s2.close();
    await vi.advanceTimersByTimeAsync(30_000);
    expect(dropped.exits).toEqual([{ kind: 'closed', message: null }]);
  });

  it('以键盘方式输入：超过 1000 个字符回 tooLong，空的回 empty，正好 1000 个照常输入', async () => {
    const rec = recorder();
    const session = await trusted('win-test', rec);
    const before = rec.frames.length;
    session.typeText('字'.repeat(1001));
    session.typeText('');
    session.typeText('字'.repeat(1000));
    await vi.advanceTimersByTimeAsync(10);
    expect(rec.typeErrors).toEqual(['tooLong', 'empty']);
    expect(rec.frames.length).toBe(before + 1);
  });

  it('单击和打字推回对应区域的画面；Ctrl+C 把窗口里的文字推给本机剪贴板', async () => {
    const rec = recorder();
    const session = await trusted('win-test', rec);
    rec.frames.length = 0;
    session.input([{ t: 'button', button: 0, down: true, x: 100, y: 200 }]);
    await vi.advanceTimersByTimeAsync(10);
    expect(rec.frames).toEqual([{ x: 95, y: 195, w: 10, h: 10, bytes: 400 }]);

    session.input([
      { t: 'key', code: 'ShiftLeft', down: true },
      { t: 'key', code: 'KeyH', down: true },
      { t: 'key', code: 'KeyH', down: false },
      { t: 'key', code: 'ShiftLeft', down: false },
      { t: 'key', code: 'KeyI', down: true },
      { t: 'key', code: 'KeyI', down: false },
      { t: 'key', code: 'ControlLeft', down: true },
      { t: 'key', code: 'KeyC', down: true },
      { t: 'key', code: 'KeyC', down: false },
      { t: 'key', code: 'ControlLeft', down: false },
    ]);
    await vi.advanceTimersByTimeAsync(10);
    expect(rec.clipboard).toEqual(['Hi']);
  });

  it('resize 后推 onResized 和新大小的整幅画面，同样大小不重推', async () => {
    const rec = recorder();
    const session = await trusted('win-test', rec);
    rec.frames.length = 0;
    session.resize(1280, 720, 200);
    session.resize(1280, 720, 200);
    await vi.advanceTimersByTimeAsync(10);
    expect(rec.resized).toEqual([[1280, 720]]);
    expect(rec.frames).toEqual([{ x: 0, y: 0, w: 1280, h: 720, bytes: 1280 * 720 * 4 }]);
  });
});
