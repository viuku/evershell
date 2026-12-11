import { describe, expect, it } from 'vitest';
import { backupFileName, charCount, MIN_PASSPHRASE_CHARS, normalizePassphrase, passphraseIssue } from '../format';

describe('备份文件名', () => {
  it('evershell-backup-年月日-时分，用本地时间，补零', () => {
    expect(backupFileName(new Date(2026, 11, 9, 8, 5))).toBe('evershell-backup-20261209-0805.evershell-backup');
    expect(backupFileName(new Date(2027, 0, 1, 23, 59))).toBe('evershell-backup-20270101-2359.evershell-backup');
  });
});

describe('口令', () => {
  it('字符数按码点算：汉字、emoji 都是一个', () => {
    expect(charCount('周三下午去海边喝咖啡')).toBe(10);
    expect(charCount('😀😀')).toBe(2);
    expect('😀😀'.length).toBe(4);
    expect(charCount('')).toBe(0);
  });

  it('NFC 规范化：分开写的重音合成一个字符，空格原样保留', () => {
    expect(normalizePassphrase('é')).toBe('é');
    expect(normalizePassphrase('  a b  ')).toBe('  a b  ');
  });

  it('什么都没输入是 empty', () => {
    expect(passphraseIssue('', '')).toEqual({ kind: 'empty' });
    expect(passphraseIssue('', '随便')).toEqual({ kind: 'empty' });
  });

  it('不足 12 个字符是 short，带上已输入的字符数', () => {
    expect(MIN_PASSPHRASE_CHARS).toBe(12);
    expect(passphraseIssue('短口令', '')).toEqual({ kind: 'short', count: 3 });
    // 11 个汉字
    expect(passphraseIssue('周三下午去海边喝咖啡吧', '周三下午去海边喝咖啡吧')).toEqual({ kind: 'short', count: 11 });
    // 11 个 emoji：UTF-16 是 22 个单元，仍算 11 个字符
    expect(passphraseIssue('😀'.repeat(11), '')).toEqual({ kind: 'short', count: 11 });
    // 12 个分开写的 é 规范化以后是 12 个字符，不是 24 个
    expect(passphraseIssue('é'.repeat(11), '')).toEqual({ kind: 'short', count: 11 });
  });

  it('第一遍够长、第二遍还空是 retype', () => {
    expect(passphraseIssue('周三下午去海边喝咖啡好吗', '')).toEqual({ kind: 'retype' });
    expect(passphraseIssue('😀'.repeat(12), '')).toEqual({ kind: 'retype' });
  });

  it('两遍不一致是 mismatch；规范化以后一样的算一致', () => {
    expect(passphraseIssue('周三下午去海边喝咖啡好吗', '周三下午去海边喝咖啡好吧')).toEqual({ kind: 'mismatch' });
    expect(passphraseIssue('周三下午去海边喝咖啡好吗', '周三下午去海边喝咖啡好吗 ')).toEqual({ kind: 'mismatch' });
    expect(passphraseIssue('é'.repeat(12), 'é'.repeat(12))).toBeNull();
    expect(passphraseIssue('周三下午去海边喝咖啡好吗', '周三下午去海边喝咖啡好吗')).toBeNull();
  });
});
