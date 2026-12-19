import { describe, expect, it } from 'vitest';
import {
  enrollCard,
  enrolledAtText,
  failedText,
  mismatchText,
  rateLimitedText,
  retryLabel,
  revokedText,
  waitText,
} from '../enroll-text';

// 高性能模式的进度卡和说明框的文字（设计稿第 8 节）

const labels = (c: ReturnType<typeof enrollCard>) => c?.steps.map((s) => `${s.state}:${s.label}`);

describe('进度卡（8.1b 三个状态）', () => {
  it('刚单击、正在验证、验证通过随即切换', () => {
    expect(labels(enrollCard({ kind: 'probing' }, 'user'))).toEqual(['now:正在连接高性能组件…', 'todo:验证 Windows 账户', 'todo:切换到高性能模式']);
    expect(labels(enrollCard({ kind: 'enrolling', account: 'user' }, 'user'))).toEqual(['done:连接高性能组件', 'now:正在验证 Windows 账户…', 'todo:切换到高性能模式']);
    expect(labels(enrollCard({ kind: 'switching' }, 'user'))).toEqual(['done:连接高性能组件', 'done:验证 Windows 账户', 'now:正在切换到高性能模式…']);
    expect(enrollCard({ kind: 'probing' }, 'user')).toMatchObject({ title: '正在开启高性能模式', note: '使用该连接保存的账户「user」，仅首次需要', cancel: '取消' });
    // 刚输入的账户不说「保存的」
    expect(enrollCard({ kind: 'enrolling', account: 'other', typed: true }, 'user')?.note).toBe('使用账户「other」');
    expect(enrollCard({ kind: 'idle' }, 'user')).toBeNull();
    expect(enrollCard({ kind: 'install' }, 'user')).toBeNull();
  });
});

describe('安装进度（8.2c 四步）', () => {
  it('启动安装程序（请勿操作键盘和鼠标）→ 等「用户账户控制」→ 安装 → 切换；验证并在最后一步里', () => {
    const start = enrollCard({ kind: 'installing', job: 'install', step: 'launch' }, 'u')!;
    expect(start.title).toBe('正在安装高性能组件');
    expect(start.cancel).toBe('取消安装');
    expect(start.steps[0]).toMatchObject({ state: 'now', label: '正在启动安装程序…', hint: '请勿操作键盘和鼠标', warn: true });
    expect(labels(enrollCard({ kind: 'installing', job: 'install', step: 'confirm' }, 'u'))).toEqual([
      'done:启动安装程序',
      'now:正在等待 Windows 中的确认…',
      'todo:安装',
      'todo:切换到高性能模式',
    ]);
    // 装完以后探测、验证、切换都算最后一步
    for (const kind of ['probing', 'switching'] as const) {
      expect(labels(enrollCard({ kind, after: 'install' }, 'u'))?.at(-1)).toBe('now:正在切换到高性能模式…');
    }
    expect(labels(enrollCard({ kind: 'enrolling', account: 'u', after: 'update' }, 'u'))?.at(-1)).toBe('now:正在切换到高性能模式…');
    expect(enrollCard({ kind: 'installing', job: 'update', step: null }, 'u')?.title).toBe('正在更新高性能组件');
    // 卸载没有切换那一步
    expect(labels(enrollCard({ kind: 'installing', job: 'uninstall', step: 'install' }, 'u'))).toEqual(['done:启动卸载程序', 'done:在 Windows 中确认', 'now:正在卸载…']);
    expect(enrollCard({ kind: 'waitingChannel', job: 'update' }, 'u')).toMatchObject({ steps: [], status: '正在以标准模式连接…' });
  });
});

describe('说明框', () => {
  it('尝试过多：写还要等多久，「重试」带倒数，到 0 后可用（8.3c）', () => {
    expect(waitText(100)).toBe('1 分 40 秒');
    expect(waitText(40)).toBe('40 秒');
    expect(waitText(120)).toBe('2 分钟');
    expect(retryLabel(100)).toBe('重试（1:40）');
    expect(retryLabel(5)).toBe('重试（0:05）');
    expect(retryLabel(0)).toBe('重试');
    expect(rateLimitedText(100, 'office-pc').lead).toBe('验证失败次数过多，请在 1 分 40 秒后重试。');
  });

  it('设备已满、暂时无法完成（8.3f、8.3d）照稿子写', () => {
    expect(failedText('full', 'office-pc')).toEqual({
      title: '无法开启高性能模式',
      lead: '「office-pc」已授权的设备已达上限。',
      note: '请先在该计算机上撤销不再使用的设备，再重试。',
    });
    expect(failedText('unavailable', 'office-pc').note).toContain('可能禁止了这种验证方式');
  });

  it('版本不一致（8.3e）：知道版本时写出来；在高性能模式里时先切回标准模式', () => {
    expect(mismatchText({ host: '0.5.0', ours: '0.5.1' }, 'office-pc', false).note).toBe(
      '当前版本 0.5.0，需要 0.5.1。EverShell 将在远程桌面中传送新版本并安装，Windows 将弹出「用户账户控制」窗口，请在画面中单击「是」。',
    );
    expect(mismatchText(null, 'office-pc', true).note).toMatch(/^EverShell 将先切换到标准模式，再在远程桌面中传送/);
  });

  it('界面上不出现被控端、中继、配对、控制码、指纹这些词', () => {
    const all = [
      ...(['full', 'unavailable', 'timeout', 'unverified', 'unreachable', 'other'] as const).flatMap((r) => Object.values(failedText(r, 'pc'))),
      ...Object.values(mismatchText({ host: '1', ours: '2' }, 'pc', true)),
    ].join('');
    expect(all).not.toMatch(/被控端|中继|配对|控制码|指纹/);
  });

  it('授权时间、撤销以后的说明', () => {
    expect(enrolledAtText(new Date(2026, 11, 19, 21, 40).getTime())).toBe('2026-12-19 21:40 验证');
    expect(enrolledAtText(0)).toBeNull();
    expect(revokedText('host')).toBe('已撤销授权。');
    expect(revokedText('local')).toContain('未能同步删除');
  });
});
