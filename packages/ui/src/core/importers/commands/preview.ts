import { tidyCommand } from '../../snippets-store';

// 导入快捷命令的预览里命令那一格显示什么（components/panels/CommandImportDialog.tsx）。

export interface CommandPreviewText {
  /** 导入后存下来的文字（mergeCommands 用的也是 tidyCommand）：去掉首尾多出来的空行，空格原样 */
  text: string;
  /** 收起时显示的第一行 */
  first: string;
  /** 总行数；大于 1 的那一格可以单击展开看全文 */
  lines: number;
}

/** 预览按导入后的样子显示，开头末尾的空行不算行数，免得一行的命令标成「共 2 行」 */
export function commandPreviewText(cmd: string): CommandPreviewText {
  const text = tidyCommand(cmd);
  const all = text.split('\n');
  return { text, first: all[0] ?? '', lines: all.length };
}
