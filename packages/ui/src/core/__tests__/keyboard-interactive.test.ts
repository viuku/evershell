import { describe, expect, it } from 'vitest';
import { cleanRequest, cleanServerText, MAX_PROMPTS, serverTextBlock } from '../keyboard-interactive';

describe('二次验证：服务器给的文字', () => {
  it('换行留着，控制字符、改变文字方向的字符删掉', () => {
    expect(cleanServerText('Duo login\r\n\r\n 1. Push\r 2. Call', 100)).toBe('Duo login\n\n 1. Push\n 2. Call');
    expect(cleanServerText('\x1b[31mPass\x07code:\tx', 100)).toBe('[31mPasscode: x');
    expect(cleanServerText('abc‮gpj​\u0085', 100)).toBe('abcgpj');
    expect(cleanServerText('验证码：', 100)).toBe('验证码：');
  });

  it('过长的截断，按字符数（汉字、emoji 不会被切成半个）', () => {
    expect(cleanServerText('abcdef', 3)).toBe('abc…');
    expect(cleanServerText('😀😀😀', 2)).toBe('😀😀…');
  });

  it('整理一轮提问：每项都清理，提示最多 10 个，echo 只认 true', () => {
    const req = cleanRequest({
      name: '\x1b]0;x\x07Login',
      instructions: 'line1\r\nline2',
      prompts: Array.from({ length: 12 }, (_, i) => ({ prompt: `Code ${i}:\x07 `, echo: (i === 0 ? 1 : 0) as unknown as boolean })),
    });
    expect(req.name).toBe(']0;xLogin');
    expect(req.instructions).toBe('line1\nline2');
    expect(req.prompts).toHaveLength(MAX_PROMPTS);
    expect(req.prompts[0]).toEqual({ prompt: 'Code 0: ', echo: true });
    expect(req.prompts[1]!.echo).toBe(false);
  });

  it('灰框里的文字：名称、说明、提示各占一段，空的不要', () => {
    expect(serverTextBlock({ name: '', instructions: 'Open the app.', prompts: [{ prompt: 'Verification code: ', echo: false }] })).toBe(
      'Open the app.\nVerification code:',
    );
    expect(serverTextBlock({ name: '', instructions: '', prompts: [] })).toBe('');
  });
});
