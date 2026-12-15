import { describe, expect, it } from 'vitest';
import type { ExportCounts } from '../collect';
import { passphraseIssue } from '../format';
import type { RestoreSummary } from '../merge';
import { exportSummary, joinParts, passphraseHint, restoreSummary } from '../text';

const counts = (over: Partial<ExportCounts> = {}): ExportCounts => ({
  servers: 0,
  folders: 0,
  keys: 0,
  snippets: 0,
  history: 0,
  knownHosts: 0,
  appearance: false,
  ...over,
});

const none = { servers: 0, folders: 0, keys: 0, secrets: 0, snippets: 0, history: 0, knownHosts: 0, appearance: 0 };
const summary = (over: Partial<RestoreSummary> = {}): RestoreSummary => ({
  added: { ...none },
  existing: 0,
  conflicts: 0,
  choice: 'local',
  skippedSecrets: 0,
  skippedSections: [],
  ...over,
});

describe('拼句子', () => {
  it('最后一项前用「和」，紧挨数字时留空格', () => {
    expect(joinParts([])).toBe('');
    expect(joinParts(['3 台连接'])).toBe('3 台连接');
    expect(joinParts(['3 台连接', '2 项密码', '3 条快捷命令'])).toBe('3 台连接、2 项密码和 3 条快捷命令');
    expect(joinParts(['3 台连接', '外观设置'])).toBe('3 台连接和外观设置');
  });
});

describe('导出前的统计', () => {
  it('只列有的项，密码条数单独给', () => {
    expect(exportSummary(counts({ servers: 3, folders: 1, snippets: 3 }), 2)).toBe('将导出：3 台连接、1 个文件夹、2 项密码和 3 条快捷命令。');
    expect(exportSummary(counts({ servers: 1, appearance: true }), 0)).toBe('将导出：1 台连接和外观设置。');
  });

  it('什么都没有时为 null', () => {
    expect(exportSummary(counts(), 0)).toBeNull();
  });
});

describe('口令提示', () => {
  it('各种状态的文字和颜色', () => {
    expect(passphraseHint(passphraseIssue('', ''))).toEqual({ text: '至少 12 个字符，可使用一句便于记忆的话。', tone: 'muted' });
    expect(passphraseHint(passphraseIssue('周三下午', ''))).toEqual({ text: '已输入 4 个字符，至少需要 12 个', tone: 'error' });
    expect(passphraseHint(passphraseIssue('周三下午去海边喝咖啡再回', ''))).toEqual({ text: '长度符合要求，请再输入一次', tone: 'ok' });
    expect(passphraseHint(passphraseIssue('周三下午去海边喝咖啡再回', '周三'))).toEqual({ text: '两次输入的口令不一致', tone: 'error' });
    expect(passphraseHint(passphraseIssue('周三下午去海边喝咖啡再回', '周三下午去海边喝咖啡再回'))).toEqual({ text: '两次输入一致', tone: 'ok' });
  });
});

describe('导回结果', () => {
  it('新增、已存在、保留本机', () => {
    expect(restoreSummary(summary({ added: { ...none, servers: 2, secrets: 2 }, existing: 5, conflicts: 1 }))).toEqual([
      '已导入：新增 2 台连接、2 项密码和私钥。',
      '已存在的 5 项未改动。',
      '与本机不同的 1 项保持本机内容。',
    ]);
  });

  it('使用备份中的、网页版跳过机密、跳过更新版本的项', () => {
    expect(
      restoreSummary(
        summary({ added: { ...none, snippets: 3, appearance: 1 }, conflicts: 2, choice: 'backup', skippedSecrets: 4, skippedSections: ['连接'] }),
      ),
    ).toEqual([
      '已导入：新增 3 条快捷命令、外观设置。',
      '与本机不同的 2 项已替换为备份中的内容。',
      '已跳过 4 项密码和私钥：网页版暂不保存密码，连接时需重新输入。',
      '以下内容由更新版本的 EverShell 导出，已跳过：连接。',
    ]);
  });

  it('全都已存在时只说没改动', () => {
    expect(restoreSummary(summary({ existing: 12 }))).toEqual(['备份中的内容均已存在，未做改动。']);
  });
});
