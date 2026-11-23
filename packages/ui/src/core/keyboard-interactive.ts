import type { KeyboardInteractiveRequest } from '../types';

// 键盘交互认证（二次验证）的提问：服务器给的文字是不可信输入（docs/specs/keyboard-interactive.md）。
// 内核已经清理过一遍，这里再清一遍，防的是别的后端（假后端、以后的平台）没清；显示时只当纯文本。

/** 一轮最多几个提示，和内核一致 */
export const MAX_PROMPTS = 10;

// C0、DEL、C1 控制字符（换行另外处理），改变文字方向的、零宽的格式字符
const DROP = /[\u0000-\u0008\u000b-\u001f\u007f-\u009f​-‏‪-‮⁠-⁩؜﻿]/g;

/** 换行留着（\r\n、单独的 \r 都换成 \n），制表符换成空格，其他控制字符删掉；超过 max 个字符截断 */
export function cleanServerText(s: string, max: number): string {
  const cleaned = s.replace(/\r\n?/g, '\n').replace(/\t/g, ' ').replace(DROP, '');
  const chars = Array.from(cleaned);
  return chars.length > max ? `${chars.slice(0, max).join('')}…` : cleaned;
}

export function cleanRequest(req: KeyboardInteractiveRequest): KeyboardInteractiveRequest {
  return {
    name: cleanServerText(req.name, 200),
    instructions: cleanServerText(req.instructions, 2000),
    prompts: req.prompts.slice(0, MAX_PROMPTS).map((p) => ({ prompt: cleanServerText(p.prompt, 300), echo: !!p.echo })),
  };
}

/** 弹框灰框里的那段：名称、说明、各个提示，各占一段，空的不要 */
export function serverTextBlock(req: KeyboardInteractiveRequest): string {
  return [req.name, req.instructions, ...req.prompts.map((p) => p.prompt)]
    .map((s) => s.trim())
    .filter(Boolean)
    .join('\n');
}
