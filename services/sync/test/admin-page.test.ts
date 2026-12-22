// 管理后台页面自身的检查：脚本用到的元素都在 HTML 里，三段字符串守住 page.ts 开头写的规矩。

import { describe, expect, it } from 'vitest';
import { ADMIN_HTML, ADMIN_JS } from '../src/admin/page.ts';

const ids = [...ADMIN_HTML.matchAll(/\sid="([^"]+)"/g)].map((m) => m[1]);

describe('管理后台页面', () => {
  it('id 不重复，脚本、label 和 aria 引用的 id 都存在', () => {
    expect(new Set(ids).size).toBe(ids.length);
    const fromJs = [...ADMIN_JS.matchAll(/\$\('([^']+)'\)/g)].map((m) => m[1]);
    const fromHtml = [...ADMIN_HTML.matchAll(/\s(?:for|aria-controls|aria-labelledby|aria-describedby)="([^"]+)"/g)].map((m) => m[1]);
    expect(fromJs.length).toBeGreaterThan(50);
    expect([...fromJs, ...fromHtml].filter((id) => !ids.includes(id))).toEqual([]);
  });

  it('三个页签各有对应的一页', () => {
    for (const tab of ['accounts', 'settings', 'maint']) {
      expect(ADMIN_HTML).toContain(`id="tab-${tab}" type="button" role="tab" data-tab="${tab}" aria-controls="panel-${tab}"`);
      expect(ids).toContain(`panel-${tab}`);
    }
  });

  it('脚本里没有反引号和 ${', () => {
    expect(ADMIN_JS).not.toContain('`');
    expect(ADMIN_JS).not.toContain('${');
  });
});
