import { Terminal } from '@xterm/xterm';
import { describe, expect, it } from 'vitest';
import { FakeShell, fakeShellFlavor } from '../../mock/fake-shell';
import { MockFs } from '../../mock/mock-fs';
import { AiShell, tailLines } from '../ai-shell';

// 网页版 ?mock 里看 AI 标签页用的假 shell 要能配合三档：主机名决定 bash（钩子）、fish（逐条标记）、nohook（按安静判断）

async function start(host: string) {
  const term = new Terminal({ cols: 80, rows: 24, allowProposedApi: true });
  const shell = new AiShell(term);
  const fs = new MockFs();
  const home = fs.ensureHome('root');
  const fake: FakeShell = new FakeShell(fs, 'root', 'box', home, (d) => shell.output(d, () => {}), () => {}, fakeShellFlavor(host));
  shell.attach((s) => fake.input(new TextEncoder().encode(s)));
  fake.start();
  await shell.whenReady();
  return { term, shell };
}

describe('假 shell 配合 AI 标签页', () => {
  it('三档都走得通', async () => {
    const [bash, fish, nohook] = await Promise.all([start('web-01'), start('fish-box'), start('nohook-box')]);
    expect(bash.shell.mode).toBe('hook');
    expect(fish.shell.mode).toBe('marker');
    expect(nohook.shell.mode).toBe('quiet');

    expect(await bash.shell.run('false', 5000)).toMatchObject({ kind: 'done', exitCode: 1, output: [] });
    expect(await bash.shell.run('seq 3', 5000)).toMatchObject({ kind: 'done', exitCode: 0, output: ['1', '2', '3'] });
    expect(await fish.shell.run('whoami', 5000)).toMatchObject({ kind: 'done', exitCode: 0, output: ['root'] });
    expect(await fish.shell.run('nosuch', 5000)).toMatchObject({ kind: 'done', exitCode: 127 });
    expect(await nohook.shell.run('whoami', 5000)).toMatchObject({ kind: 'done', exitCode: null, output: ['root'] });
    // 钩子模式下终端里看不到探测、安装那两行
    expect(tailLines(bash.term.buffer.active, 50).join('\n')).not.toContain('7797');
  }, 15_000);
});
