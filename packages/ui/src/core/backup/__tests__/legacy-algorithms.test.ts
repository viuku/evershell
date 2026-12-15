import { describe, expect, it } from 'vitest';
import { planRestore } from '../merge';
import { exported, localState, server } from './helpers';

// 完整备份里连接的「允许旧加密算法」（docs/specs/legacy-algorithms.md）：导出带着，导回不丢，只认 true / false

const NOW = 1_800_000_000_000;
const on = () => server('srv_sw', { name: '老交换机', host: '192.0.2.1', advanced: { ...server('x').advanced, legacyAlgorithms: true } });

describe('完整备份：允许旧加密算法', () => {
  it('导出带着这一项，导回到空电脑原样回来', () => {
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [on(), server('srv_web')] } });
    const data = JSON.parse(raw) as { hosts: { servers: { id: string; advanced: { legacyAlgorithms: unknown } }[] } };
    expect(data.hosts.servers.map((s) => [s.id, s.advanced.legacyAlgorithms])).toEqual([
      ['srv_sw', true],
      ['srv_web', false],
    ]);
    const r = planRestore(localState(), raw, [], { vault: true, now: NOW }).resolve('backup');
    expect(r.hosts.servers.map((s) => [s.id, s.advanced.legacyAlgorithms])).toEqual([
      ['srv_sw', true],
      ['srv_web', false],
    ]);
  });

  it('本机同一台的开关和备份里不同：算作冲突，选备份时用备份里的', () => {
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [on()] } });
    const local = localState({ hosts: { version: 1, folders: [], servers: [server('srv_sw', { name: '老交换机', host: '192.0.2.1' })] } });
    const plan = planRestore(local, raw, [], { vault: true, now: NOW });
    expect(plan.conflicts).toEqual([{ kind: 'servers', id: 'srv_sw', label: '老交换机' }]);
    expect(plan.rows.find((x) => x.kind === 'servers')).toMatchObject({ added: 0, existing: 0, different: 1 });
    expect(plan.resolve('backup').hosts.servers[0]!.advanced.legacyAlgorithms).toBe(true);
    expect(plan.resolve('local').hosts.servers[0]!.advanced.legacyAlgorithms).toBe(false);
  });

  it('备份文件里是别的类型（被改过、别的版本写坏的）：不认，按不允许', () => {
    const { raw } = exported({ hosts: { version: 1, folders: [], servers: [on(), server('srv_b'), server('srv_c'), server('srv_d')] } });
    const data = JSON.parse(raw) as { hosts: { servers: { advanced: Record<string, unknown> }[] } };
    data.hosts.servers[0]!.advanced.legacyAlgorithms = 'true';
    data.hosts.servers[1]!.advanced.legacyAlgorithms = 1;
    data.hosts.servers[2]!.advanced.legacyAlgorithms = null;
    delete data.hosts.servers[3]!.advanced.legacyAlgorithms;
    const r = planRestore(localState(), JSON.stringify(data), [], { vault: true, now: NOW }).resolve('backup');
    expect(r.hosts.servers.map((s) => s.advanced.legacyAlgorithms)).toEqual([false, false, false, false]);
  });
});
