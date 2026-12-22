// 管理后台的页面：HTML、CSS、JS 三段字符串（docs/specs/sync-admin.md「管理后台」和「2026-12-23 补充」，样子照设计稿）。
// 写成字符串是为了 Workers 和 Node 都能直接 import，不用打包规则、不用读文件。
//
// 规矩：
// - 三段都用 String.raw，里面的反斜杠原样保留（正则里的 \d 之类）；JS 里不写反引号和美元符加花括号，
//   免得和外面的模板字符串打架。
// - 纯原生脚本，不引第三方库。CSP 只许同源的脚本和样式，所以 HTML 里没有内联脚本、内联样式。
// - 账号名、设备名、网络地址、备份文件名都是外来的，一律 textContent / createElement，不拼 HTML
//   （scripts/check-guards.sh 查这个目录不出现那个属性名）。

export const ADMIN_HTML = String.raw`<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<meta name="robots" content="noindex, nofollow">
<title>EverShell 同步服务管理后台</title>
<link rel="stylesheet" href="/admin/admin.css">
<script src="/admin/admin.js" defer></script>
</head>
<body>

<div id="boot" class="boot" role="status">正在加载…</div>

<div id="login" class="login" hidden>
  <form id="login-form" class="login-card" novalidate>
    <div class="login-title">
      <span class="login-name">EverShell 同步服务</span>
      <span class="muted">管理后台</span>
    </div>
    <label for="admin-pwd">管理密码</label>
    <input id="admin-pwd" class="field" type="password" autocomplete="current-password">
    <span id="login-error" class="login-error" role="alert"></span>
    <button id="login-btn" type="submit" class="btn btn-primary btn-wide">登录</button>
    <span class="login-note">管理密码在部署同步服务时设置，与各账号的同步密码无关。</span>
  </form>
</div>

<div id="admin" hidden>
  <header class="top">
    <span class="top-name">EverShell 同步服务</span>
    <span class="muted">管理后台</span>
    <span id="host" class="mono muted small"></span>
    <span id="flash" class="flash" role="status"></span>
    <button id="logout" type="button" class="btn">退出登录</button>
  </header>

  <main class="main">
    <section aria-labelledby="h-ov" class="sec">
      <h2 id="h-ov">概况</h2>
      <div id="ov" class="ov"></div>
    </section>

    <div id="tabs" class="tabs" role="tablist" aria-label="管理内容">
      <button id="tab-accounts" type="button" role="tab" data-tab="accounts" aria-controls="panel-accounts" aria-selected="true">账号</button>
      <button id="tab-settings" type="button" role="tab" data-tab="settings" aria-controls="panel-settings" aria-selected="false" tabindex="-1">设置</button>
      <button id="tab-maint" type="button" role="tab" data-tab="maint" aria-controls="panel-maint" aria-selected="false" tabindex="-1">维护</button>
    </div>

    <div id="panel-accounts" class="panel" role="tabpanel" aria-labelledby="tab-accounts">
    <section aria-labelledby="h-acct" class="sec">
      <h2 id="h-acct">账号</h2>
      <div class="box scroll">
        <div class="table-acct">
          <div class="acct acct-head" aria-hidden="true">
            <span>账号</span><span>注册时间</span><span>已用空间</span><span class="num">数据条数</span><span class="num">设备</span><span>最后在线</span>
          </div>
          <div id="no-accounts" class="empty" hidden>暂无账号</div>
          <div id="acct-rows"></div>
        </div>
      </div>
    </section>

    <section id="dev-sec" aria-labelledby="h-dev" class="sec" hidden>
      <div class="sec-head">
        <h2 id="h-dev"></h2>
        <span id="dev-sum" class="muted small"></span>
        <span class="push actions">
          <button id="ask-clear" type="button" class="btn danger-text">清空云端数据…</button>
          <button id="ask-delete" type="button" class="btn danger-text">删除账号…</button>
        </span>
      </div>
      <div class="box scroll">
        <div class="table-dev" role="table" aria-label="已登录的设备">
          <div class="dev dev-head" role="row">
            <span role="columnheader">设备</span><span role="columnheader">平台</span><span role="columnheader">登录时间</span><span role="columnheader">最后在线</span><span role="columnheader"><span class="sr-only">操作</span></span>
          </div>
          <div id="no-devices" class="empty" hidden>该账号暂无已登录的设备</div>
          <div id="dev-rows" role="rowgroup"></div>
        </div>
      </div>
    </section>

    </div>

    <div id="panel-settings" class="panel" role="tabpanel" aria-labelledby="tab-settings" hidden>
    <section aria-labelledby="h-reg" class="sec">
      <h2 id="h-reg">注册与空间</h2>
      <div class="box reg">
        <div class="row">
          <span class="row-label">注册方式</span>
          <div id="modes" class="seg" role="radiogroup" aria-label="注册方式">
            <button type="button" role="radio" data-mode="invite" aria-checked="false">需要邀请码</button>
            <button type="button" role="radio" data-mode="open" aria-checked="false">开放注册</button>
            <button type="button" role="radio" data-mode="closed" aria-checked="false">关闭注册</button>
          </div>
          <span id="mode-hint" class="warn"></span>
        </div>
        <div id="invite-row" class="row">
          <label for="invite-code" class="row-label">邀请码</label>
          <input id="invite-code" class="field mono w-invite" autocomplete="off" spellcheck="false">
          <button id="copy-invite" type="button" class="btn">复制</button>
          <button id="new-invite" type="button" class="btn">生成新邀请码</button>
        </div>
        <div class="row">
          <label for="quota" class="row-label">每个账号的空间上限</label>
          <span class="quota"><input id="quota" class="field w-quota" inputmode="numeric" autocomplete="off">MB</span>
        </div>
        <div class="row">
          <span class="row-label"></span>
          <button id="save-reg" type="button" class="btn btn-primary w-save" disabled>保存</button>
          <span id="reg-note" class="note" role="status"></span>
        </div>
      </div>
    </section>

    <section aria-labelledby="h-pw" class="sec">
      <h2 id="h-pw">管理密码</h2>
      <form id="pw-form" class="box reg" novalidate>
        <div class="row">
          <label for="pw-current" class="row-label">当前密码</label>
          <input id="pw-current" class="field w-pw" type="password" autocomplete="current-password">
        </div>
        <div class="row">
          <label for="pw-next" class="row-label">新密码</label>
          <input id="pw-next" class="field w-pw" type="password" autocomplete="new-password" placeholder="至少 8 个字符">
        </div>
        <div class="row">
          <label for="pw-again" class="row-label">确认新密码</label>
          <input id="pw-again" class="field w-pw" type="password" autocomplete="new-password" aria-describedby="pw-hint">
        </div>
        <div id="pw-hint-row" class="row" hidden>
          <span class="row-label"></span>
          <span id="pw-hint" class="note err" role="status"></span>
        </div>
        <div class="row">
          <span class="row-label"></span>
          <button id="pw-save" type="submit" class="btn btn-primary" disabled>修改密码</button>
          <span id="pw-note" class="note" role="status"></span>
        </div>
      </form>
    </section>
    </div>

    <div id="panel-maint" class="panel" role="tabpanel" aria-labelledby="tab-maint" hidden>
    <section aria-labelledby="h-lock" class="sec">
      <h2 id="h-lock">登录锁定</h2>
      <div class="box scroll">
        <div class="table-lock" role="table" aria-labelledby="h-lock">
          <div class="lock lock-head" role="row">
            <span role="columnheader">对象</span><span role="columnheader">网络</span><span role="columnheader" class="num">最近 15 分钟失败次数</span><span role="columnheader">最近一次</span><span role="columnheader"><span class="sr-only">操作</span></span>
          </div>
          <div id="no-failures" class="empty" hidden>暂无登录失败记录</div>
          <div id="lock-rows" role="rowgroup"></div>
        </div>
      </div>
    </section>

    <section aria-labelledby="h-bak" class="sec">
      <h2 id="h-bak">备份与恢复</h2>
      <div class="box bak">
        <div class="bak-text">
          <span>备份文件包含全部账号的数据，可用于恢复本服务。数据保持加密状态，服务器无法读取内容。</span>
          <span id="bak-cf" class="muted" hidden>Cloudflare 另外自动保留最近 30 天的恢复点，可恢复到其中任一时间。恢复方法见部署文档。</span>
          <span class="warn">备份文件中有账号名、设备名和同步时间，请妥善保管。</span>
        </div>
        <div class="bak-side">
          <span class="actions">
            <button id="restore" type="button" class="btn">恢复备份…</button>
            <button id="download" type="button" class="btn btn-primary w-download">
              <span id="download-spin" class="spin-box" hidden><svg class="spin" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 1-9 9"></path></svg></span>
              <span id="download-label">下载备份</span>
            </button>
          </span>
          <input id="restore-file" type="file" accept=".sql" aria-label="备份文件" hidden>
          <span id="bak-note" class="small muted bak-note" role="status"></span>
        </div>
      </div>
    </section>

    <section aria-labelledby="h-svc" class="sec">
      <h2 id="h-svc">服务</h2>
      <div class="box reg">
        <div class="row"><span class="row-label">版本</span><span id="svc-build">—</span></div>
        <div class="row"><span class="row-label">运行环境</span><span id="svc-runtime">—</span></div>
        <div class="row">
          <span class="row-label">数据库结构</span>
          <span id="svc-schema">—</span>
          <span id="svc-newer" class="warn" hidden></span>
          <button id="svc-upgrade" type="button" class="btn" hidden>升级数据库…</button>
        </div>
      </div>
    </section>
    </div>
  </main>
</div>

<div id="confirm" class="scrim" hidden>
  <div class="dialog" role="alertdialog" aria-modal="true" aria-labelledby="confirm-title" aria-describedby="confirm-body">
    <div id="confirm-title" class="dialog-title"></div>
    <div id="confirm-body" class="dialog-body"></div>
    <div id="confirm-name-row" class="dialog-field" hidden>
      <label id="confirm-name-label" for="confirm-name"></label>
      <input id="confirm-name" class="field" autocomplete="off" spellcheck="false">
    </div>
    <div class="dialog-actions">
      <button id="confirm-cancel" type="button" class="btn">取消</button>
      <button id="confirm-ok" type="button" class="btn btn-danger">
        <span id="confirm-spin" class="spin-box" hidden><svg class="spin" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 1-9 9"></path></svg></span>
        <span id="confirm-ok-label"></span>
      </button>
    </div>
  </div>
</div>

</body>
</html>
`;

// 颜色照设计稿的 .ap-light / .ap-dark 两套，跟随系统深浅色
export const ADMIN_CSS = String.raw`:root {
  --bar: #F6F6F7; --content: #FFFFFF; --line: #D4D4D8; --line2: #E5E5E8; --text: #1D1D1F; --muted: #5C5C63;
  --field: #FFFFFF; --fieldline: #C8C8CD; --hover: rgba(0, 0, 0, 0.05); --zebra: #F7F7F8;
  --ok: #1A7F37; --warn: #B25E00; --danger: #C62828; --accent: #0068D6; --soft: rgba(0, 104, 214, 0.12);
  --shadow: 0 14px 36px rgba(0, 0, 0, 0.18); --scrim: rgba(0, 0, 0, 0.16);
  color-scheme: light;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bar: #28282B; --content: #1C1C1E; --line: #3A3A3F; --line2: #2F2F33; --text: #ECECEE; --muted: #A3A3AA;
    --field: #2C2C2F; --fieldline: #4A4A50; --hover: rgba(255, 255, 255, 0.07); --zebra: #212124;
    --ok: #32D74B; --warn: #FF9F0A; --danger: #FF6B6B; --accent: #2F8CFF; --soft: rgba(47, 140, 255, 0.22);
    --shadow: 0 14px 36px rgba(0, 0, 0, 0.5); --scrim: rgba(0, 0, 0, 0.4);
    color-scheme: dark;
  }
}

[hidden] { display: none !important; }
html { -webkit-text-size-adjust: 100%; }
body {
  margin: 0; min-height: 100vh; background: var(--content); color: var(--text);
  font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', 'PingFang SC', 'Microsoft YaHei', sans-serif; font-size: 13px;
}
button, input { font: inherit; color: inherit; }
h2 { margin: 0; font-size: 13px; font-weight: 600; }
.muted { color: var(--muted); }
.warn { color: var(--warn); }
.small { font-size: 12px; }
.mono { font-family: 'SF Mono', Menlo, Consolas, monospace; }
.sr-only { position: absolute; width: 1px; height: 1px; overflow: hidden; clip: rect(0 0 0 0); white-space: nowrap; }

.btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 5px; height: 24px; box-sizing: border-box;
  padding: 0 11px; border: 1px solid var(--fieldline); border-radius: 5px; background: var(--field); color: var(--text);
  font-size: 13px; cursor: default; white-space: nowrap;
}
.btn:hover { background: var(--hover); }
.btn:disabled { opacity: 0.45; }
.btn:disabled:hover { background: var(--field); }
.btn-primary { border-color: transparent; background: var(--accent); color: #FFFFFF; }
.btn-primary:hover, .btn-primary:disabled:hover { background: var(--accent); }
.btn-primary:hover:not(:disabled) { filter: brightness(1.1); }
.btn-danger { border-color: transparent; background: var(--danger); color: #FFFFFF; }
.btn-danger:hover, .btn-danger:disabled:hover { background: var(--danger); }
.btn-danger:hover:not(:disabled) { filter: brightness(1.1); }
.btn-xs { height: 20px; padding: 0 8px; font-size: 12px; }
.btn-wide { width: 100%; height: 28px; }
.danger-text { color: var(--danger); }
.field {
  width: 100%; height: 26px; box-sizing: border-box; padding: 0 8px; border: 1px solid var(--fieldline); border-radius: 5px;
  background: var(--field); color: var(--text); font-size: 13px; outline: none;
}
.field:focus { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 25%, transparent); }
.btn:focus-visible, .seg button:focus-visible, .tabs button:focus-visible, .acct:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

.boot { padding: 140px 16px; text-align: center; color: var(--muted); }

/* 登录页 */
.login { display: flex; justify-content: center; padding: 140px 16px 40px; }
.login-card {
  width: 100%; max-width: 340px; box-sizing: border-box; padding: 24px 24px 20px; background: var(--bar);
  border: 1px solid var(--line); border-radius: 10px; display: flex; flex-direction: column; gap: 10px;
}
.login-title { display: flex; flex-direction: column; gap: 3px; margin-bottom: 4px; }
.login-name { font-size: 15px; font-weight: 600; }
.login-error { min-height: 18px; color: var(--danger); }
.login-note { color: var(--muted); font-size: 12px; line-height: 1.6; }

/* 顶栏 */
.top {
  display: flex; flex-wrap: wrap; align-items: center; gap: 8px 14px; padding: 10px 24px; background: var(--bar);
  border-bottom: 1px solid var(--line);
}
.top-name { font-size: 14px; font-weight: 600; }
.flash { flex: 1 1 auto; text-align: right; color: var(--ok); }
.flash.err { color: var(--danger); }

.main {
  max-width: 1080px; margin: 0 auto; box-sizing: border-box; padding: 20px 24px 48px;
  display: flex; flex-direction: column; gap: 24px;
}
.sec { display: flex; flex-direction: column; gap: 8px; }
.sec-head { display: flex; flex-wrap: wrap; align-items: center; gap: 4px 10px; }
.push { margin-left: auto; }
.actions { display: inline-flex; flex-wrap: wrap; gap: 8px; }
.box { border: 1px solid var(--line); border-radius: 8px; }
/* relative：表头里只给读屏用的隐藏文字是绝对定位的，不然它会跑出滚动框、把整页撑宽 */
.scroll { overflow-x: auto; position: relative; }

/* 概况 */
.ov { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 6px; }
.card { display: flex; flex-direction: column; gap: 2px; padding: 8px 11px; border-radius: 6px; background: var(--hover); }
.card-v { font-size: 14px; font-weight: 600; }
.card-l { color: var(--muted); font-size: 12px; }

/* 页签 */
.tabs { display: flex; gap: 4px; border-bottom: 1px solid var(--line); }
.tabs button {
  height: 30px; padding: 0 14px; border: 0; background: transparent; color: var(--muted); font-size: 13px; font-weight: 600;
  cursor: default;
}
.tabs button:hover { color: var(--text); }
.tabs button[aria-selected="true"] { color: var(--text); box-shadow: inset 0 -2px 0 var(--accent); }
.panel { display: flex; flex-direction: column; gap: 24px; }

/* 注册与空间、管理密码、服务 */
.reg { display: flex; flex-direction: column; gap: 12px; padding: 14px; }
.row { display: flex; flex-wrap: wrap; align-items: center; gap: 6px 14px; }
.row-label { flex: 0 0 120px; text-align: right; color: var(--muted); }
.seg { display: inline-flex; border: 1px solid var(--fieldline); border-radius: 6px; overflow: hidden; }
.seg button {
  height: 24px; padding: 0 12px; border: 0; border-left: 1px solid var(--fieldline); background: var(--field);
  color: var(--text); font-size: 13px; cursor: default;
}
.seg button:first-child { border-left: 0; }
.seg button[aria-checked="true"] { background: var(--accent); color: #FFFFFF; }
.w-invite { width: 200px; }
.quota { display: inline-flex; align-items: center; gap: 6px; }
.w-quota { width: 72px; text-align: right; }
.w-save { min-width: 64px; }
.w-pw { width: 240px; }
/* 显示密码的按钮：自己画，各浏览器一个样；Edge 自带的那个眼睛关掉，免得出现两个 */
.pw-wrap { position: relative; display: inline-flex; }
.login-card .pw-wrap { display: flex; }
.pw-wrap .field { width: 100%; padding-right: 30px; }
.pw-eye {
  position: absolute; top: 1px; right: 1px; bottom: 1px; width: 28px; padding: 0; border: 0; border-radius: 4px;
  display: flex; align-items: center; justify-content: center; background: transparent; color: var(--muted); cursor: default;
}
.pw-eye:hover { color: var(--text); }
.pw-eye:focus-visible { outline: 2px solid var(--accent); outline-offset: -2px; }
.pw-eye .slash { display: none; }
.pw-eye.on .slash { display: inline; }
input::-ms-reveal, input::-ms-clear { display: none; }
.note { color: var(--muted); }
.note.ok { color: var(--ok); }
.note.err { color: var(--danger); }

/* 账号、设备、登录锁定表格 */
.table-acct { min-width: 640px; }
.table-dev { min-width: 560px; }
.table-lock { min-width: 756px; }
.acct {
  display: grid; grid-template-columns: minmax(110px, 1.3fr) 104px 150px 84px 60px 104px; align-items: center;
  width: 100%; height: 30px; box-sizing: border-box; padding: 0 12px; border: 0; border-top: 1px solid var(--line2);
  background: var(--content); color: var(--text); text-align: left; font-size: 13px; cursor: default;
}
#acct-rows .acct:nth-child(even) { background: var(--zebra); }
#acct-rows .acct[aria-pressed="true"] { background: var(--soft); }
#acct-rows .acct:hover { filter: brightness(0.98); }
.acct-head { border-top: 0; background: var(--bar); color: var(--muted); font-size: 12px; height: 26px; border-radius: 8px 8px 0 0; }
.acct span, .dev span, .lock span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
.acct-name { font-weight: 600; }
.num { text-align: right; padding-right: 16px; }
.dev {
  display: grid; grid-template-columns: minmax(140px, 1.4fr) 100px 120px 120px 70px; align-items: center;
  height: 30px; padding: 0 12px; border-top: 1px solid var(--line2); background: var(--content);
}
#dev-rows .dev:nth-child(even) { background: var(--zebra); }
.dev-head { height: 26px; border-top: 0; background: var(--bar); color: var(--muted); font-size: 12px; border-radius: 8px 8px 0 0; }
.dev .dev-name { display: flex; align-items: center; gap: 7px; }
.dev-icon { color: var(--muted); flex: 0 0 auto; }
.right { text-align: right; }
.lock {
  display: grid; grid-template-columns: minmax(110px, 1.4fr) minmax(190px, 1.4fr) 170px 110px 150px; align-items: center;
  height: 30px; padding: 0 12px; border-top: 1px solid var(--line2); background: var(--content);
}
#lock-rows .lock:nth-child(even) { background: var(--zebra); }
.lock-head { height: 26px; border-top: 0; background: var(--bar); color: var(--muted); font-size: 12px; border-radius: 8px 8px 0 0; }
.lock .lock-action { display: flex; align-items: center; justify-content: flex-end; gap: 10px; }
.empty { padding: 18px 12px; color: var(--muted); text-align: center; border-top: 1px solid var(--line2); }

/* 备份与恢复 */
.bak { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 20px; padding: 12px 14px; }
.bak-text { flex: 1 1 420px; min-width: 0; display: flex; flex-direction: column; gap: 4px; line-height: 1.6; }
.bak-side { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.w-download { min-width: 96px; }
.spin-box { display: inline-flex; }
.bak-note { max-width: 420px; text-align: right; overflow-wrap: anywhere; }
.bak-note.err { color: var(--danger); }
@keyframes spin { to { transform: rotate(360deg); } }
.spin { animation: spin 0.9s linear infinite; }
@media (prefers-reduced-motion: reduce) { .spin { animation-duration: 2.4s; } }

/* 确认框 */
.scrim {
  position: fixed; inset: 0; z-index: 40; background: var(--scrim); display: flex; justify-content: center;
  align-items: flex-start; padding: 180px 16px 0;
}
.dialog {
  width: 100%; max-width: 420px; box-sizing: border-box; background: var(--bar); border: 1px solid var(--line);
  border-radius: 10px; box-shadow: var(--shadow);
}
.dialog-title { padding: 16px 20px 6px; font-size: 14px; font-weight: 600; overflow-wrap: anywhere; }
.dialog-body { padding: 0 20px; color: var(--muted); line-height: 1.6; }
.dialog-file { color: var(--text); font-family: 'SF Mono', Menlo, Consolas, monospace; font-size: 12px; overflow-wrap: anywhere; }
.dialog-actions .busy:disabled { opacity: 0.75; font-variant-numeric: tabular-nums; }
.dialog-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 20px 0; overflow-wrap: anywhere; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 16px 20px; }

/* 窄屏：两边留 16px，标签放到输入框上面 */
@media (max-width: 640px) {
  .top { padding: 10px 16px; }
  .main { padding: 16px 16px 40px; }
  .row-label { flex-basis: 100%; text-align: left; }
  .row > .row-label:empty { display: none; }
  .scrim { padding-top: 80px; }
  .bak-side { align-items: flex-start; }
  .bak-note { text-align: left; }
}
`;

export const ADMIN_JS = String.raw`(function () {
  'use strict';

  var API = '/admin/api/';
  var MIB = 1024 * 1024;
  var INVITE_MAX = 64;
  var QUOTA_MAX = 10240;
  // 32 个字符，正好整除 256，取余没有偏差
  var INVITE_CHARS = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  var MODE_NAME = { invite: '需要邀请码', open: '开放注册', closed: '已关闭注册' };
  var OPEN_WARNING = '任何知道服务器地址的人均可注册账号。';
  var TABS = ['accounts', 'settings', 'maint'];
  var PASSWORD_MIN = 8;
  // 恢复备份：文件上限和每次上传的上限。服务器每次最多收 512 KB、1000 行，这里留了余量
  var RESTORE_MAX = 64 * MIB;
  var CHUNK_BYTES = 400 * 1024;
  var CHUNK_LINES = 800;
  var PLATFORM = { macos: 'macOS', windows: 'Windows', linux: 'Linux', web: '网页版' };
  var ICON = { laptop: 'M5 5h14v10H5zM3 19h18', desktop: 'M3 4h18v12H3zM9 20h6M12 16v4' };
  var MSG = {
    expired: '登录已失效，请重新登录',
    network: '无法连接同步服务，请检查网络后重试',
    needHttps: '无法保持登录状态：请通过 https 访问管理后台',
    needPassword: '请输入管理密码',
    needInvite: '请输入邀请码',
    inviteTooLong: '邀请码最多 64 个字符',
    badQuota: '空间上限必须是 1 到 10240 之间的整数',
    noClipboard: '无法复制：浏览器不允许访问剪贴板，请手动复制',
    passwordShort: '新密码过短：至少需要 8 个字符',
    passwordDiffers: '两次输入的新密码不一致',
    notBackup: '该文件不是本服务生成的备份',
    backupCut: '备份文件不完整，请重新下载或选择其他备份',
    backupTooLarge: '备份过大，无法在网页中恢复，请使用命令行恢复（见部署文档）',
    unreadable: '无法读取备份文件，请重新选择',
    commitUnknown: '无法确认恢复结果，请刷新页面后查看概况'
  };

  var state = {
    data: null,
    selected: null,
    saved: null,
    mode: 'invite',
    saving: false,
    savingPassword: false,
    loggingIn: false,
    confirm: null,
    confirmBusy: false,
    returnFocus: null
  };
  var flashTimer = 0;

  function $(id) { return document.getElementById(id); }

  // ---- 显示密码 ----
  var SVG_NS = 'http://www.w3.org/2000/svg';
  var PASSWORD_IDS = ['admin-pwd', 'pw-current', 'pw-next', 'pw-again'];

  function svgEl(name, attrs) {
    var el = document.createElementNS(SVG_NS, name);
    Object.keys(attrs).forEach(function (k) { el.setAttribute(k, attrs[k]); });
    return el;
  }

  function setRevealed(input, on) {
    var btn = input.parentNode.querySelector('.pw-eye');
    input.type = on ? 'text' : 'password';
    btn.classList.toggle('on', on);
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
    btn.setAttribute('aria-label', on ? '隐藏密码' : '显示密码');
    btn.title = on ? '隐藏密码' : '显示密码';
  }

  function addReveal(input) {
    var wrap = document.createElement('span');
    wrap.className = 'pw-wrap';
    if (input.classList.contains('w-pw')) {
      input.classList.remove('w-pw');
      wrap.classList.add('w-pw');
    }
    input.parentNode.insertBefore(wrap, input);
    wrap.appendChild(input);
    var btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'pw-eye';
    var svg = svgEl('svg', { width: '15', height: '15', viewBox: '0 0 24 24', fill: 'none', stroke: 'currentColor', 'stroke-width': '2', 'stroke-linecap': 'round', 'stroke-linejoin': 'round', 'aria-hidden': 'true' });
    svg.appendChild(svgEl('path', { d: 'M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12z' }));
    svg.appendChild(svgEl('circle', { cx: '12', cy: '12', r: '3' }));
    svg.appendChild(svgEl('path', { 'class': 'slash', d: 'M4 4l16 16' }));
    btn.appendChild(svg);
    wrap.appendChild(btn);
    setRevealed(input, false);
    btn.addEventListener('click', function () {
      setRevealed(input, input.type === 'password');
      input.focus();
    });
  }

  function hidePasswords() {
    PASSWORD_IDS.forEach(function (id) { setRevealed($(id), false); });
  }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function failure(message, status, code) {
    var err = new Error(message);
    err.status = status;
    err.code = code || '';
    return err;
  }

  // 出错时抛出带 status、code 的 Error，message 是服务器给的中文说明。
  // body 是字符串时按纯文本发（恢复备份的分块），其他按 JSON 发
  function api(method, path, body) {
    var init = { method: method, headers: { 'x-evershell-admin': '1' }, credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) {
      var isText = typeof body === 'string';
      init.headers['content-type'] = isText ? 'text/plain; charset=utf-8' : 'application/json';
      init.body = isText ? body : JSON.stringify(body);
    }
    return fetch(API + path, init).then(function (res) {
      if (res.ok) return res;
      return res.json().catch(function () { return null; }).then(function (json) {
        var message = json && typeof json.message === 'string' ? json.message : '请求失败：服务器返回 HTTP ' + res.status;
        throw failure(message, res.status, json && json.error);
      });
    }, function () {
      throw failure(MSG.network, 0);
    });
  }

  // ---- 显示格式 ----

  function toJson(res) { return res.json(); }

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function day(ms) {
    if (typeof ms !== 'number') return '—';
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
  }

  function minute(ms) {
    var d = new Date(ms);
    return day(ms) + ' ' + pad(d.getHours()) + ':' + pad(d.getMinutes());
  }

  function ago(ms) {
    if (typeof ms !== 'number') return '—';
    var s = Math.max(0, Date.now() - ms) / 1000;
    if (s < 60) return '刚刚';
    if (s < 3600) return Math.floor(s / 60) + ' 分钟前';
    if (s < 86400) return Math.floor(s / 3600) + ' 小时前';
    return Math.floor(s / 86400) + ' 天前';
  }

  function size(bytes) {
    if (typeof bytes !== 'number') return '—';
    if (bytes <= 0) return '0 MB';
    var mb = bytes / MIB;
    if (mb >= 1024) return (mb / 1024).toFixed(1) + ' GB';
    return (mb < 0.1 ? '0.1' : mb.toFixed(1)) + ' MB';
  }

  function platformName(p) {
    return Object.prototype.hasOwnProperty.call(PLATFORM, p) ? PLATFORM[p] : String(p);
  }

  function icon(d) {
    var ns = 'http://www.w3.org/2000/svg';
    var svg = document.createElementNS(ns, 'svg');
    var attrs = [['width', '15'], ['height', '15'], ['viewBox', '0 0 24 24'], ['fill', 'none'], ['stroke', 'currentColor'],
      ['stroke-width', '1.7'], ['stroke-linecap', 'round'], ['stroke-linejoin', 'round'], ['aria-hidden', 'true'], ['class', 'dev-icon']];
    attrs.forEach(function (a) { svg.setAttribute(a[0], a[1]); });
    var path = document.createElementNS(ns, 'path');
    path.setAttribute('d', d);
    svg.appendChild(path);
    return svg;
  }

  // ---- 页面切换 ----

  function show(view) {
    $('boot').hidden = true;
    $('login').hidden = view !== 'login';
    $('admin').hidden = view !== 'admin';
  }

  function setLoginError(text) { $('login-error').textContent = text; }

  function toLogin(message) {
    closeConfirm();
    clearPasswords();
    state.data = null;
    show('login');
    setLoginError(message || '');
    $('admin-pwd').focus();
  }

  function flash(text, isError) {
    var node = $('flash');
    node.textContent = text;
    node.classList.toggle('err', !!isError);
    clearTimeout(flashTimer);
    flashTimer = setTimeout(function () { node.textContent = ''; }, isError ? 6000 : 2800);
  }

  // 后台里的操作出错：登录失效回登录页，其他在顶栏写红字
  function oops(err) {
    if (err.status === 401) toLogin(MSG.expired);
    else flash(err.message, true);
  }

  function overview() {
    return api('GET', 'overview').then(toJson);
  }

  function load() {
    return overview().then(function (data) {
      render(data, true);
      show('admin');
    });
  }

  function refresh(resetForm) {
    return overview().then(function (data) { render(data, !!resetForm); });
  }

  // ---- 页签：当前页签记在地址的 # 后面，刷新后留在原处 ----

  function tabFromHash() {
    var id = location.hash.slice(1);
    return TABS.indexOf(id) >= 0 ? id : TABS[0];
  }

  function showTab(id) {
    TABS.forEach(function (t) {
      var on = t === id;
      $('tab-' + t).setAttribute('aria-selected', on ? 'true' : 'false');
      $('tab-' + t).tabIndex = on ? 0 : -1;
      $('panel-' + t).hidden = !on;
    });
  }

  function pickTab(id) {
    history.replaceState(null, '', '#' + id);
    showTab(id);
  }

  // ---- 渲染 ----

  function accounts() {
    return state.data && Array.isArray(state.data.accounts) ? state.data.accounts : [];
  }

  function selectedAccount() {
    var list = accounts();
    for (var i = 0; i < list.length; i++) if (list[i].id === state.selected) return list[i];
    return null;
  }

  function render(data, resetForm) {
    state.data = data;
    if (!selectedAccount()) state.selected = accounts().length ? accounts()[0].id : null;
    $('bak-cf').hidden = data.runtime !== 'cloudflare';
    renderSettings(data.settings, resetForm);
    renderOverview();
    renderAccounts();
    renderDevices();
    renderFailures();
    renderService();
  }

  function renderOverview() {
    var data = state.data;
    var list = accounts();
    var used = 0;
    var devices = 0;
    list.forEach(function (a) { used += a.usedBytes; devices += a.devices.length; });
    var db = size(data.dbBytes);
    var cards = [
      [String(list.length), '个账号'],
      [String(devices), '台已登录的设备'],
      [size(used), '已用空间'],
      [data.settings.quotaMb + ' MB', '每个账号的空间上限'],
      [MODE_NAME[data.settings.registration] || '—', '注册方式'],
      // D1 免费版单个数据库最大 500 MB（整个账号合计 5 GB），2026-11-23 查的官网限制页
      data.runtime === 'cloudflare' ? [db + ' / 500 MB', '数据库大小 / 免费额度'] : [db, '数据库大小']
    ];
    var box = $('ov');
    box.replaceChildren();
    cards.forEach(function (c) {
      var card = el('div', 'card');
      card.appendChild(el('span', 'card-v', c[0]));
      card.appendChild(el('span', 'card-l', c[1]));
      box.appendChild(card);
    });
  }

  function renderSettings(s, reset) {
    var saved = { mode: s.registration, invite: s.inviteCode || '', quota: String(s.quotaMb) };
    // 刷新概况时不冲掉还没保存的修改
    var keep = !reset && isDirty();
    state.saved = saved;
    if (!keep) {
      state.mode = saved.mode;
      $('invite-code').value = saved.invite;
      $('quota').value = saved.quota;
    }
    syncForm();
  }

  function isDirty() {
    var s = state.saved;
    if (!s) return false;
    return state.mode !== s.mode || $('quota').value !== s.quota ||
      (state.mode === 'invite' && $('invite-code').value !== s.invite);
  }

  function syncForm() {
    var buttons = $('modes').querySelectorAll('[data-mode]');
    for (var i = 0; i < buttons.length; i++) {
      var on = buttons[i].getAttribute('data-mode') === state.mode;
      buttons[i].setAttribute('aria-checked', on ? 'true' : 'false');
      buttons[i].tabIndex = on ? 0 : -1;
    }
    $('mode-hint').textContent = state.mode === 'open' ? OPEN_WARNING : '';
    $('invite-row').hidden = state.mode !== 'invite';
    $('save-reg').disabled = state.saving || !isDirty();
  }

  function regNote(text, kind) {
    var node = $('reg-note');
    node.textContent = text;
    node.className = kind ? 'note ' + kind : 'note';
  }

  function renderAccounts() {
    var list = accounts();
    var quota = state.data.settings.quotaMb + ' MB';
    var rows = $('acct-rows');
    rows.replaceChildren();
    $('no-accounts').hidden = list.length > 0;
    list.forEach(function (a) {
      var row = el('button', 'acct');
      row.type = 'button';
      row.setAttribute('data-id', String(a.id));
      row.setAttribute('aria-pressed', a.id === state.selected ? 'true' : 'false');
      row.appendChild(el('span', 'acct-name', a.name));
      row.appendChild(el('span', '', day(a.createdAt)));
      row.appendChild(el('span', '', size(a.usedBytes) + ' / ' + quota));
      row.appendChild(el('span', 'num', String(a.records)));
      row.appendChild(el('span', 'num', String(a.devices.length)));
      row.appendChild(el('span', 'muted', ago(a.lastSeenAt)));
      row.addEventListener('click', function () { select(a.id); });
      rows.appendChild(row);
    });
  }

  function select(id) {
    state.selected = id;
    var rows = $('acct-rows').children;
    for (var i = 0; i < rows.length; i++) {
      rows[i].setAttribute('aria-pressed', rows[i].getAttribute('data-id') === String(id) ? 'true' : 'false');
    }
    renderDevices();
  }

  function cell(text, cls) {
    var node = el('span', cls, text);
    node.setAttribute('role', 'cell');
    return node;
  }

  function renderDevices() {
    var a = selectedAccount();
    $('dev-sec').hidden = !a;
    if (!a) return;
    $('h-dev').textContent = '「' + a.name + '」的设备';
    $('dev-sum').textContent = '共 ' + a.records + ' 条数据，已用 ' + size(a.usedBytes);
    var rows = $('dev-rows');
    rows.replaceChildren();
    $('no-devices').hidden = a.devices.length > 0;
    a.devices.forEach(function (d) {
      var row = el('div', 'dev');
      row.setAttribute('role', 'row');
      var name = cell('', 'dev-name');
      // 服务器不知道设备是哪种机器，按名称猜一个图标
      name.appendChild(icon(/book|laptop|笔记本/i.test(d.name) ? ICON.laptop : ICON.desktop));
      name.appendChild(el('span', '', d.name));
      row.appendChild(name);
      row.appendChild(cell(platformName(d.platform)));
      row.appendChild(cell(day(d.loginAt)));
      row.appendChild(cell(ago(d.lastSeenAt), 'muted'));
      var action = cell('', 'right');
      var btn = el('button', 'btn btn-xs', '移除');
      btn.type = 'button';
      btn.setAttribute('aria-label', '移除「' + d.name + '」');
      btn.addEventListener('click', function () { askRemoveDevice(a, d, btn); });
      action.appendChild(btn);
      row.appendChild(action);
      rows.appendChild(row);
    });
  }

  // ---- 登录锁定 ----

  function scopeName(scope) {
    return scope === 'INVITE' ? '邀请码' : scope === 'ADMIN' ? '管理后台' : scope;
  }

  function renderFailures() {
    var list = Array.isArray(state.data.failures) ? state.data.failures : [];
    var rows = $('lock-rows');
    rows.replaceChildren();
    $('no-failures').hidden = list.length > 0;
    list.forEach(function (f) {
      var isAccount = f.scope !== 'INVITE' && f.scope !== 'ADMIN';
      var row = el('div', 'lock');
      row.setAttribute('role', 'row');
      row.appendChild(cell(scopeName(f.scope), isAccount ? 'acct-name' : ''));
      row.appendChild(cell(f.network || '—', 'mono small'));
      row.appendChild(cell(String(f.count), 'num'));
      row.appendChild(cell(ago(f.lastAt)));
      var action = cell('', 'lock-action');
      if (f.locked) {
        action.appendChild(el('span', 'danger-text', '已锁定'));
        var btn = el('button', 'btn btn-xs', '解除锁定');
        btn.type = 'button';
        btn.setAttribute('aria-label', '解除「' + scopeName(f.scope) + '」的锁定');
        btn.addEventListener('click', function () { unlock(f, btn); });
        action.appendChild(btn);
      }
      row.appendChild(action);
      rows.appendChild(row);
    });
  }

  function unlock(f, btn) {
    btn.disabled = true;
    api('POST', 'failures/clear', { scope: f.scope, network: f.network }).then(function () {
      flash('已解除「' + scopeName(f.scope) + '」的锁定');
      return refresh();
    }).catch(function (err) {
      btn.disabled = false;
      oops(err);
    });
  }

  // ---- 服务 ----

  // 版本号可能是数字，也可能是迁移文件的编号（0004）；查不到时为 null
  function schemaNumber(v) {
    var n = v === null || v === undefined || v === '' ? NaN : Number(v);
    return isFinite(n) ? n : null;
  }

  function schemaVersions() {
    var schema = (state.data && state.data.service && state.data.service.schema) || {};
    var current = schemaNumber(schema.current);
    var latest = schemaNumber(schema.latest);
    return { current: current, latest: latest, behind: current !== null && latest !== null && current < latest };
  }

  function renderService() {
    var v = schemaVersions();
    $('svc-build').textContent = (state.data.service && state.data.service.build) || '—';
    $('svc-runtime').textContent = state.data.runtime === 'cloudflare' ? 'Cloudflare Workers' : '自建';
    $('svc-schema').textContent = v.current === null ? '—' : '第 ' + v.current + ' 版';
    $('svc-newer').hidden = !v.behind;
    $('svc-newer').textContent = v.behind ? '可升级到第 ' + v.latest + ' 版' : '';
    $('svc-upgrade').hidden = !v.behind;
  }

  function askUpgrade() {
    var v = schemaVersions();
    if (!v.behind) return;
    openConfirm({
      title: '确定要升级数据库吗？',
      body: '数据库结构将从第 ' + v.current + ' 版升级到第 ' + v.latest + ' 版。该操作无法撤销，如需留存，请先下载备份。',
      ok: '升级数据库',
      primary: true,
      run: function () { return api('POST', 'migrate').then(toJson); },
      done: function (result) {
        var now = schemaNumber(result.current);
        return '数据库已升级到第 ' + (now === null ? v.latest : now) + ' 版';
      }
    }, $('svc-upgrade'));
  }

  // ---- 确认框 ----
  //
  // c 的各项：title；body（一段文字，或一组节点）；ok（确认按钮的文字）；primary（确认按钮用蓝色，默认红色）；
  // expect、expectLabel（要输入什么才能确认，可不给）；run（执行，返回 Promise）；done（成功后顶栏的提示）；
  // fail（失败时怎么提示，不给就写在顶栏）；resetForm（成功后设置页的表单也换成服务器上的）

  function openConfirm(c, from) {
    state.confirm = c;
    state.confirmBusy = false;
    state.returnFocus = from || null;
    $('confirm-title').textContent = c.title;
    var body = $('confirm-body');
    if (typeof c.body === 'string') body.textContent = c.body;
    else body.replaceChildren.apply(body, c.body);
    $('confirm-name-row').hidden = !c.expect;
    $('confirm-name-label').textContent = c.expectLabel || '';
    $('confirm-name').value = '';
    $('confirm-ok').className = c.primary ? 'btn btn-primary' : 'btn btn-danger';
    $('confirm-ok-label').textContent = c.ok;
    $('confirm').hidden = false;
    // 后面的页面整个停用，执行期间也点不到、按 Tab 也到不了
    $('admin').inert = true;
    syncConfirm();
    (c.expect ? $('confirm-name') : $('confirm-cancel')).focus();
  }

  function syncConfirm() {
    var c = state.confirm;
    if (!c) return;
    var blocked = !!c.expect && $('confirm-name').value.trim().toLowerCase() !== c.expect;
    $('confirm-ok').disabled = state.confirmBusy || blocked;
    $('confirm-ok').classList.toggle('busy', state.confirmBusy);
    $('confirm-spin').hidden = !state.confirmBusy;
    $('confirm-name').disabled = state.confirmBusy;
    $('confirm-cancel').disabled = state.confirmBusy;
  }

  function closeConfirm() {
    if (!state.confirm) return;
    state.confirm = null;
    state.confirmBusy = false;
    $('confirm').hidden = true;
    $('admin').inert = false;
    var back = state.returnFocus;
    state.returnFocus = null;
    if (back && document.body.contains(back)) back.focus();
  }

  function doConfirm() {
    var c = state.confirm;
    if (!c || $('confirm-ok').disabled) return;
    state.confirmBusy = true;
    syncConfirm();
    c.run().then(function (result) {
      closeConfirm();
      flash(c.done(result));
      return refresh(c.resetForm).catch(oops);
    }, function (err) {
      closeConfirm();
      if (c.fail && err.status !== 401) c.fail(err);
      else oops(err);
    });
  }

  function accountPath(id) { return 'accounts/' + encodeURIComponent(String(id)); }

  function askRemoveDevice(a, d, from) {
    openConfirm({
      title: '确定要移除「' + d.name + '」吗？',
      body: '该设备将退出云同步，重新登录后才能继续同步。该设备上已有的数据不会被删除。',
      ok: '移除',
      run: function () { return api('DELETE', accountPath(a.id) + '/devices/' + encodeURIComponent(d.id)); },
      done: function () { return '已移除「' + d.name + '」'; }
    }, from);
  }

  function askClear() {
    var a = selectedAccount();
    if (!a) return;
    openConfirm({
      title: '确定要清空「' + a.name + '」的云端数据吗？',
      body: '该账号在云端的 ' + a.records + ' 条数据将被删除，账号保留，' + a.devices.length +
        ' 台设备需重新登录。各设备本机的数据保留。该操作无法撤销，如需留存，请先下载备份。',
      expect: a.name,
      expectLabel: '请输入账号名「' + a.name + '」以确认',
      ok: '清空云端数据',
      run: function () { return api('POST', accountPath(a.id) + '/clear'); },
      done: function () { return '已清空「' + a.name + '」的云端数据'; }
    }, $('ask-clear'));
  }

  function askDelete() {
    var a = selectedAccount();
    if (!a) return;
    openConfirm({
      title: '确定要删除账号「' + a.name + '」吗？',
      body: '该账号在云端的 ' + a.records + ' 条数据将被删除，' + a.devices.length +
        ' 台设备将退出云同步。各设备本机的数据保留。该操作无法撤销，如需留存，请先下载备份。',
      expect: a.name,
      expectLabel: '请输入账号名「' + a.name + '」以确认',
      ok: '删除账号',
      run: function () { return api('DELETE', accountPath(a.id)); },
      done: function () { return '已删除账号「' + a.name + '」'; }
    }, $('ask-delete'));
  }

  // ---- 注册与空间 ----

  function pickMode(mode) {
    state.mode = mode;
    regNote('');
    syncForm();
  }

  function newInvite() {
    var bytes = new Uint8Array(12);
    crypto.getRandomValues(bytes);
    var out = '';
    for (var i = 0; i < bytes.length; i++) {
      if (i > 0 && i % 4 === 0) out += '-';
      out += INVITE_CHARS.charAt(bytes[i] % INVITE_CHARS.length);
    }
    return out;
  }

  function copyInvite() {
    var input = $('invite-code');
    var value = input.value.trim();
    if (!value) { regNote(MSG.needInvite, 'err'); return; }
    var fallback = function () {
      input.focus();
      input.select();
      regNote(MSG.noClipboard, 'err');
    };
    if (!navigator.clipboard || !navigator.clipboard.writeText) { fallback(); return; }
    navigator.clipboard.writeText(value).then(function () { regNote('已复制邀请码', 'ok'); }, fallback);
  }

  function saveSettings() {
    var mode = state.mode;
    var invite = $('invite-code').value.trim();
    var quota = $('quota').value.trim();
    if (mode === 'invite') {
      if (!invite) { regNote(MSG.needInvite, 'err'); return; }
      if (Array.from(invite).length > INVITE_MAX) { regNote(MSG.inviteTooLong, 'err'); return; }
    }
    if (!/^\d{1,5}$/.test(quota) || Number(quota) < 1 || Number(quota) > QUOTA_MAX) { regNote(MSG.badQuota, 'err'); return; }
    state.saving = true;
    syncForm();
    regNote('正在保存…');
    api('PUT', 'settings', { registration: mode, inviteCode: invite, quotaMb: Number(quota) })
      .then(overview)
      .then(function (data) {
        state.saving = false;
        render(data, true);
        regNote('已保存', 'ok');
      }, function (err) {
        state.saving = false;
        syncForm();
        if (err.status === 401) toLogin(MSG.expired);
        else regNote(err.message, 'err');
      });
  }

  // ---- 管理密码 ----

  // 按字符数算，和服务器一样（一个表情符号算一个）
  function passwordShort() { return Array.from($('pw-next').value).length < PASSWORD_MIN; }

  // left：刚离开输入框。还在输入时，只要目前输入的和新密码的开头一致就先不提示
  function syncPassword(left) {
    var next = $('pw-next').value;
    var again = $('pw-again').value;
    var hint = '';
    if (left && next && passwordShort()) hint = MSG.passwordShort;
    else if (again && again !== next && (left || next.indexOf(again) !== 0)) hint = MSG.passwordDiffers;
    $('pw-hint').textContent = hint;
    $('pw-hint-row').hidden = !hint;
    $('pw-save').disabled = state.savingPassword || !$('pw-current').value || passwordShort() || again !== next;
  }

  function passwordNote(text, isError) {
    $('pw-note').textContent = text;
    $('pw-note').classList.toggle('err', !!isError);
  }

  function clearPasswords() {
    ['pw-current', 'pw-next', 'pw-again'].forEach(function (id) { $(id).value = ''; });
    hidePasswords();
    passwordNote('');
    syncPassword(false);
  }

  function savePassword(e) {
    e.preventDefault();
    if ($('pw-save').disabled) return;
    state.savingPassword = true;
    syncPassword(false);
    passwordNote('正在修改…');
    api('PUT', 'password', { current: $('pw-current').value, next: $('pw-next').value }).then(function () {
      state.savingPassword = false;
      clearPasswords();
      flash('管理密码已修改');
    }, function (err) {
      state.savingPassword = false;
      syncPassword(false);
      if (err.status === 401) { toLogin(MSG.expired); return; }
      passwordNote(err.message, true);
      if (err.code === 'bad_password') $('pw-current').focus();
    });
  }

  // ---- 备份 ----

  function setDownloading(on) {
    $('download').disabled = on;
    $('download-spin').hidden = !on;
    $('download-label').textContent = on ? '正在生成备份…' : '下载备份';
  }

  // 下载和恢复共用按钮下面这一行
  function backupNote(text, isError) {
    var node = $('bak-note');
    node.textContent = text;
    node.classList.toggle('err', !!isError);
  }

  function backupName(d) {
    return 'evershell-sync-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes()) + '.sql';
  }

  function download() {
    setDownloading(true);
    backupNote('');
    api('GET', 'backup').then(function (res) { return res.text(); }).then(function (text) {
      var name = backupName(new Date());
      var blob = new Blob([text], { type: 'text/plain;charset=utf-8' });
      var url = URL.createObjectURL(blob);
      var link = document.createElement('a');
      link.href = url;
      link.download = name;
      document.body.appendChild(link);
      link.click();
      link.remove();
      setTimeout(function () { URL.revokeObjectURL(url); }, 60000);
      backupNote('已下载 ' + name + '（' + size(blob.size) + '）');
    }).catch(function (err) {
      if (err.status === 401) toLogin(MSG.expired);
      else backupNote(err.message, true);
    }).then(function () { setDownloading(false); });
  }

  // ---- 恢复备份 ----
  //
  // 文件先在浏览器里检查一遍，确认后按整行切块上传到服务器的暂存表，全部传完才一次换上；
  // 中途失败时线上数据不变。确认框在整个过程中不关，页面其他操作因此都不可用。

  // 不是本服务的备份时抛错；返回给确认框用的信息和全部的行
  function readBackup(text) {
    var lines = text.split('\n').map(function (l) { return l.charAt(l.length - 1) === '\r' ? l.slice(0, -1) : l; });
    while (lines.length && !lines[lines.length - 1].trim()) lines.pop();
    if (lines[0] !== '-- EverShell 同步服务备份') throw failure(MSG.notBackup, 0);
    var madeAt = null;
    var accountCount = 0;
    var recordCount = 0;
    lines.forEach(function (l) {
      if (l.indexOf('INSERT INTO records ') === 0) recordCount++;
      else if (l.indexOf('INSERT INTO accounts ') === 0) accountCount++;
      else if (madeAt === null) {
        var m = /^-- 生成时间：(\d{4})-(\d\d)-(\d\d) (\d\d):(\d\d):(\d\d) UTC$/.exec(l);
        if (m) madeAt = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]), Number(m[5]), Number(m[6]));
      }
    });
    if (madeAt === null) throw failure(MSG.notBackup, 0);
    // 备份的最后一句固定是校正序号；没有它就是文件被截断了，恢复会丢数据
    if (lines[lines.length - 1].indexOf('  seq = MAX(') !== 0) throw failure(MSG.backupCut, 0);
    return { lines: lines, madeAt: madeAt, accounts: accountCount, records: recordCount };
  }

  // 从第 start 行起取一块，返回这一块之后的行号。缩进的行是上一行语句的后半截，不拆到两块里
  function chunkEnd(lines, start) {
    var encoder = new TextEncoder();
    var bytes = 0;
    var end = start;
    while (end < lines.length) {
      var next = end + 1;
      while (next < lines.length && next - end < 4 && lines[next].indexOf('  ') === 0) next++;
      var unit = 0;
      for (var i = end; i < next; i++) unit += encoder.encode(lines[i]).length + 1;
      if (end > start && (bytes + unit > CHUNK_BYTES || next - start > CHUNK_LINES)) break;
      bytes += unit;
      end = next;
    }
    return end;
  }

  function runRestore(lines, onProgress) {
    var id = null;
    var committing = false;
    function send(start) {
      if (start >= lines.length) return Promise.resolve();
      var end = chunkEnd(lines, start);
      var path = 'restore/chunk?id=' + encodeURIComponent(id) + '&first=' + (start + 1);
      return api('POST', path, lines.slice(start, end).join('\n')).then(function () {
        onProgress(Math.floor(end / lines.length * 100));
        return send(end);
      });
    }
    onProgress(0);
    return api('POST', 'restore/begin').then(toJson).then(function (r) {
      id = r.id;
      return send(0);
    }).then(function () {
      committing = true;
      return api('POST', 'restore/commit', { id: id });
    }).then(toJson).catch(function (err) {
      // 提交时断线，服务器可能已经换上了，不能说成失败。连接断开时浏览器还可能自动重发一次提交，
      // 头一次已经成功的话，第二次会得到“已被取代”，同样说不准
      var unsure = committing && (err.status === 0 || err.code === 'restore_replaced');
      var out = unsure ? failure(MSG.commitUnknown, 0, 'commit_unknown') : err;
      // 没开始成，或者已被另一次恢复取代：暂存的不是这一次的数据，不去清
      if (id === null || err.code === 'restore_replaced') throw out;
      return api('POST', 'restore/cancel').catch(function () { return null; }).then(function () { throw out; });
    });
  }

  function askRestore(name, plan) {
    var c = {
      title: '确定要恢复该备份吗？',
      body: [
        el('div', 'dialog-file', name),
        el('div', '', '生成于 ' + minute(plan.madeAt) + '，含 ' + plan.accounts + ' 个账号、' + plan.records + ' 条数据。'),
        el('div', '', '现有的全部账号、设备和同步数据将被该备份替换，该操作无法撤销。')
      ],
      expect: '恢复',
      expectLabel: '请输入「恢复」以确认',
      ok: '恢复备份',
      resetForm: true,
      run: function () {
        return runRestore(plan.lines, function (percent) {
          if (state.confirm === c) $('confirm-ok-label').textContent = '正在恢复… ' + percent + '%';
        });
      },
      done: function (result) { return '已恢复备份：' + result.accounts + ' 个账号，' + result.records + ' 条数据'; },
      fail: function (err) {
        backupNote(err.code === 'commit_unknown' ? err.message : '无法恢复备份：' + err.message, true);
      }
    };
    openConfirm(c, $('restore'));
  }

  function pickBackup() {
    var input = $('restore-file');
    var file = input.files && input.files[0];
    if (!file) return;
    if (file.size > RESTORE_MAX) { input.value = ''; backupNote(MSG.backupTooLarge, true); return; }
    $('restore').disabled = true;
    backupNote('正在读取备份文件…');
    file.text().catch(function () { throw failure(MSG.unreadable, 0); }).then(readBackup).then(function (plan) {
      backupNote('');
      $('restore').disabled = false;
      // 读文件期间登录失效、回了登录页，或者又打开了别的确认框，就不再弹
      if (state.data && !state.confirm) askRestore(file.name, plan);
    }).catch(function (err) {
      $('restore').disabled = false;
      backupNote(err.message, true);
    }).then(function () { input.value = ''; });
  }

  // ---- 登录、退出 ----

  function setLoggingIn(on) {
    state.loggingIn = on;
    $('login-btn').disabled = on;
    $('login-btn').textContent = on ? '正在登录…' : '登录';
  }

  function login(e) {
    e.preventDefault();
    if (state.loggingIn) return;
    var input = $('admin-pwd');
    if (!input.value) { setLoginError(MSG.needPassword); input.focus(); return; }
    setLoggingIn(true);
    setLoginError('');
    api('POST', 'login', { password: input.value }).then(function () {
      input.value = '';
      setRevealed(input, false);
      return load().catch(function (err) {
        // 刚登录成功就失效：浏览器没有存下 Cookie，多半是用 http 打开的
        throw err.status === 401 ? failure(MSG.needHttps, 0) : err;
      });
    }).catch(function (err) {
      show('login');
      setLoginError(err.message);
      input.focus();
    }).then(function () { setLoggingIn(false); });
  }

  function logout() {
    api('POST', 'logout').catch(function () { return null; }).then(function () {
      clearTimeout(flashTimer);
      $('flash').textContent = '';
      toLogin('');
    });
  }

  // ---- 事件 ----

  $('login-form').addEventListener('submit', login);
  $('admin-pwd').addEventListener('input', function () { setLoginError(''); });
  $('logout').addEventListener('click', logout);

  $('tabs').addEventListener('click', function (e) {
    var b = e.target.closest('[data-tab]');
    if (b) pickTab(b.getAttribute('data-tab'));
  });
  $('tabs').addEventListener('keydown', function (e) {
    var at = TABS.indexOf(tabFromHash());
    var to = e.key === 'ArrowRight' ? at + 1 : e.key === 'ArrowLeft' ? at - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? TABS.length - 1 : null;
    if (to === null) return;
    e.preventDefault();
    var next = TABS[(to + TABS.length) % TABS.length];
    pickTab(next);
    $('tab-' + next).focus();
  });
  window.addEventListener('hashchange', function () { showTab(tabFromHash()); });

  $('modes').addEventListener('click', function (e) {
    var b = e.target.closest('[data-mode]');
    if (b) pickMode(b.getAttribute('data-mode'));
  });
  $('modes').addEventListener('keydown', function (e) {
    var order = ['invite', 'open', 'closed'];
    var step = e.key === 'ArrowRight' || e.key === 'ArrowDown' ? 1 : e.key === 'ArrowLeft' || e.key === 'ArrowUp' ? -1 : 0;
    if (!step) return;
    e.preventDefault();
    var next = order[(order.indexOf(state.mode) + step + order.length) % order.length];
    pickMode(next);
    $('modes').querySelector('[data-mode="' + next + '"]').focus();
  });
  $('invite-code').addEventListener('input', function () { regNote(''); syncForm(); });
  $('quota').addEventListener('input', function () { regNote(''); syncForm(); });
  $('new-invite').addEventListener('click', function () {
    $('invite-code').value = newInvite();
    regNote('');
    syncForm();
  });
  $('copy-invite').addEventListener('click', copyInvite);
  $('save-reg').addEventListener('click', saveSettings);

  $('pw-form').addEventListener('submit', savePassword);
  ['pw-current', 'pw-next', 'pw-again'].forEach(function (id) {
    $(id).addEventListener('input', function () { passwordNote(''); syncPassword(false); });
    $(id).addEventListener('blur', function () { syncPassword(true); });
  });

  $('ask-clear').addEventListener('click', askClear);
  $('ask-delete').addEventListener('click', askDelete);
  $('confirm-name').addEventListener('input', syncConfirm);
  $('confirm-name').addEventListener('keydown', function (e) {
    if (e.key === 'Enter') { e.preventDefault(); doConfirm(); }
  });
  $('confirm-ok').addEventListener('click', doConfirm);
  $('confirm-cancel').addEventListener('click', function () { if (!state.confirmBusy) closeConfirm(); });
  $('confirm').addEventListener('keydown', function (e) {
    if (e.key === 'Escape' && !state.confirmBusy) { e.preventDefault(); closeConfirm(); return; }
    if (e.key !== 'Tab') return;
    // 焦点留在确认框里
    var items = Array.prototype.filter.call($('confirm').querySelectorAll('input, button'), function (n) {
      return !n.disabled && n.offsetParent !== null;
    });
    if (!items.length) return;
    var first = items[0];
    var last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  });

  $('download').addEventListener('click', download);
  $('restore').addEventListener('click', function () { $('restore-file').click(); });
  $('restore-file').addEventListener('change', pickBackup);
  $('svc-upgrade').addEventListener('click', askUpgrade);

  // ---- 打开页面：有效的登录 Cookie 直接进后台，否则显示登录页 ----

  $('host').textContent = location.host;
  PASSWORD_IDS.forEach(function (id) { addReveal($(id)); });
  showTab(tabFromHash());
  load().catch(function (err) {
    show('login');
    setLoginError(err.status === 401 ? '' : err.message);
    $('admin-pwd').focus();
  });
})();
`;
