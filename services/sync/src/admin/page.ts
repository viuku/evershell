// 管理后台的页面：HTML、CSS、JS 三段字符串（docs/specs/sync-admin.md「管理后台」，样子照设计稿）。
// 写成字符串是为了 Workers 和 Node 都能直接 import，不用打包规则、不用读文件。
//
// 规矩：
// - 三段都用 String.raw，里面的反斜杠原样保留（正则里的 \d 之类）；JS 里不写反引号和美元符加花括号，
//   免得和外面的模板字符串打架。
// - 纯原生脚本，不引第三方库。CSP 只许同源的脚本和样式，所以 HTML 里没有内联脚本、内联样式。
// - 账号名、设备名是用户填的，一律 textContent / createElement，不拼 HTML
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
          <span id="mode-hint" class="mode-hint"></span>
        </div>
        <div id="invite-row" class="row">
          <label for="invite-code" class="row-label">邀请码</label>
          <input id="invite-code" class="field mono w-invite" autocomplete="off" spellcheck="false">
          <button id="copy-invite" type="button" class="btn">复制</button>
          <button id="new-invite" type="button" class="btn">生成新邀请码</button>
          <span class="muted">修改邀请码不影响已注册的账号。</span>
        </div>
        <div class="row">
          <label for="quota" class="row-label">每个账号的空间上限</label>
          <span class="quota"><input id="quota" class="field w-quota" inputmode="numeric" autocomplete="off">MB</span>
          <span id="quota-hint" class="muted"></span>
        </div>
        <div class="row">
          <span class="row-label"></span>
          <button id="save-reg" type="button" class="btn btn-primary w-save" disabled>保存</button>
          <span id="reg-note" class="note" role="status"></span>
        </div>
      </div>
    </section>

    <section aria-labelledby="h-acct" class="sec">
      <div class="sec-head">
        <h2 id="h-acct">账号</h2>
        <span class="muted small">单击账号查看其设备</span>
      </div>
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
        <button id="ask-delete" type="button" class="btn danger-text push">删除账号…</button>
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

    <section aria-labelledby="h-bak" class="sec">
      <h2 id="h-bak">备份</h2>
      <div class="box bak">
        <div class="bak-text">
          <span>备份文件包含全部账号的数据，可用于恢复本服务。数据保持加密状态，服务器无法读取内容。</span>
          <span id="bak-cf" class="muted" hidden>Cloudflare 另外自动保留最近 30 天的恢复点，可恢复到其中任一时间。恢复方法见部署文档。</span>
          <span class="warn">备份文件中有账号名、设备名和同步时间，请妥善保管。</span>
        </div>
        <div class="bak-side">
          <button id="download" type="button" class="btn btn-primary w-download">
            <span id="download-spin" class="spin-box" hidden><svg class="spin" width="11" height="11" viewBox="0 0 24 24" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-linecap="round" aria-hidden="true"><path d="M12 3a9 9 0 1 1-9 9"></path></svg></span>
            <span id="download-label">下载备份</span>
          </button>
          <span id="download-note" class="small muted" role="status"></span>
        </div>
      </div>
    </section>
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
      <button id="confirm-ok" type="button" class="btn btn-danger"></button>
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
.btn:focus-visible, .seg button:focus-visible, .acct:focus-visible { outline: 2px solid var(--accent); outline-offset: 1px; }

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
.box { border: 1px solid var(--line); border-radius: 8px; }
/* relative：表头里只给读屏用的隐藏文字是绝对定位的，不然它会跑出滚动框、把整页撑宽 */
.scroll { overflow-x: auto; position: relative; }

/* 概况 */
.ov { display: grid; grid-template-columns: repeat(auto-fit, minmax(150px, 1fr)); gap: 6px; }
.card { display: flex; flex-direction: column; gap: 2px; padding: 8px 11px; border-radius: 6px; background: var(--hover); }
.card-v { font-size: 14px; font-weight: 600; }
.card-l { color: var(--muted); font-size: 12px; }

/* 注册与空间 */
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
.mode-hint { color: var(--muted); }
.mode-hint.warn { color: var(--warn); }
.w-invite { width: 200px; }
.quota { display: inline-flex; align-items: center; gap: 6px; }
.w-quota { width: 72px; text-align: right; }
.w-save { min-width: 64px; }
.note { color: var(--muted); }
.note.ok { color: var(--ok); }
.note.err { color: var(--danger); }

/* 账号、设备表格 */
.table-acct { min-width: 640px; }
.table-dev { min-width: 560px; }
.acct {
  display: grid; grid-template-columns: minmax(110px, 1.3fr) 104px 150px 84px 60px 104px; align-items: center;
  width: 100%; height: 30px; box-sizing: border-box; padding: 0 12px; border: 0; border-top: 1px solid var(--line2);
  background: var(--content); color: var(--text); text-align: left; font-size: 13px; cursor: default;
}
#acct-rows .acct:nth-child(even) { background: var(--zebra); }
#acct-rows .acct[aria-pressed="true"] { background: var(--soft); }
#acct-rows .acct:hover { filter: brightness(0.98); }
.acct-head { border-top: 0; background: var(--bar); color: var(--muted); font-size: 12px; height: 26px; border-radius: 8px 8px 0 0; }
.acct span, .dev span { min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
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
.empty { padding: 18px 12px; color: var(--muted); text-align: center; border-top: 1px solid var(--line2); }

/* 备份 */
.bak { display: flex; flex-wrap: wrap; align-items: center; gap: 12px 20px; padding: 12px 14px; }
.bak-text { flex: 1 1 420px; min-width: 0; display: flex; flex-direction: column; gap: 4px; line-height: 1.6; }
.bak-side { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; }
.w-download { min-width: 96px; }
.spin-box { display: inline-flex; }
#download-note.err { color: var(--danger); }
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
.dialog-field { display: flex; flex-direction: column; gap: 6px; padding: 12px 20px 0; overflow-wrap: anywhere; }
.dialog-actions { display: flex; justify-content: flex-end; gap: 8px; padding: 16px 20px; }

/* 窄屏：两边留 16px，标签放到输入框上面 */
@media (max-width: 640px) {
  .top { padding: 10px 16px; }
  .main { padding: 16px 16px 40px; }
  .row-label { flex-basis: 100%; text-align: left; }
  .row > .row-label:empty { display: none; }
  .scrim { padding-top: 80px; }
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
  var MODE_HINT = {
    invite: { text: '注册时需填写邀请码。', warn: false },
    open: { text: '任何知道服务器地址的人均可注册账号。', warn: true },
    closed: { text: '已有账号照常同步，无法注册新账号。', warn: false }
  };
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
    noClipboard: '无法复制：浏览器不允许访问剪贴板，请手动复制'
  };

  var state = {
    data: null,
    selected: null,
    saved: null,
    mode: 'invite',
    saving: false,
    loggingIn: false,
    confirm: null,
    confirmBusy: false,
    returnFocus: null
  };
  var flashTimer = 0;

  function $(id) { return document.getElementById(id); }

  function el(tag, cls, text) {
    var node = document.createElement(tag);
    if (cls) node.className = cls;
    if (text !== undefined) node.textContent = text;
    return node;
  }

  function failure(message, status) {
    var err = new Error(message);
    err.status = status;
    return err;
  }

  // 出错时抛出带 status 的 Error，message 是服务器给的中文说明
  function api(method, path, body) {
    var init = { method: method, headers: { 'x-evershell-admin': '1' }, credentials: 'same-origin', cache: 'no-store' };
    if (body !== undefined) {
      init.headers['content-type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    return fetch(API + path, init).then(function (res) {
      if (res.ok) return res;
      return res.json().catch(function () { return null; }).then(function (json) {
        var message = json && typeof json.message === 'string' ? json.message : '请求失败：服务器返回 HTTP ' + res.status;
        throw failure(message, res.status);
      });
    }, function () {
      throw failure(MSG.network, 0);
    });
  }

  // ---- 显示格式 ----

  function pad(n) { return (n < 10 ? '0' : '') + n; }

  function day(ms) {
    if (typeof ms !== 'number') return '—';
    var d = new Date(ms);
    return d.getFullYear() + '-' + pad(d.getMonth() + 1) + '-' + pad(d.getDate());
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
    return api('GET', 'overview').then(function (res) { return res.json(); });
  }

  function load() {
    return overview().then(function (data) {
      render(data, true);
      show('admin');
    });
  }

  function refresh() {
    return overview().then(function (data) { render(data, false); });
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
    var hint = MODE_HINT[state.mode];
    $('mode-hint').textContent = hint.text;
    $('mode-hint').classList.toggle('warn', hint.warn);
    $('invite-row').hidden = state.mode !== 'invite';
    var list = accounts();
    var max = 0;
    list.forEach(function (a) { if (a.usedBytes > max) max = a.usedBytes; });
    $('quota-hint').textContent = list.length ? '当前用量最多的账号为 ' + size(max) + '。' : '暂无账号。';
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
      btn.addEventListener('click', function () {
        openConfirm({ kind: 'device', accountId: a.id, id: d.id, name: d.name }, btn);
      });
      action.appendChild(btn);
      row.appendChild(action);
      rows.appendChild(row);
    });
  }

  // ---- 确认框 ----

  function openConfirm(c, from) {
    state.confirm = c;
    state.confirmBusy = false;
    state.returnFocus = from || null;
    var isAccount = c.kind === 'account';
    $('confirm-title').textContent = isAccount ? '确定要删除账号「' + c.name + '」吗？' : '确定要移除「' + c.name + '」吗？';
    $('confirm-body').textContent = isAccount
      ? '该账号在云端的 ' + c.records + ' 条数据将被删除，' + c.devices + ' 台设备将退出云同步。各设备本机的数据保留。该操作无法撤销，如需留存，请先下载备份。'
      : '该设备将退出云同步，重新登录后才能继续同步。该设备上已有的数据不会被删除。';
    $('confirm-name-row').hidden = !isAccount;
    $('confirm-name-label').textContent = '请输入账号名「' + c.name + '」以确认';
    $('confirm-name').value = '';
    $('confirm-ok').textContent = isAccount ? '删除账号' : '移除';
    $('confirm').hidden = false;
    syncConfirm();
    (isAccount ? $('confirm-name') : $('confirm-cancel')).focus();
  }

  function syncConfirm() {
    var c = state.confirm;
    if (!c) return;
    var blocked = c.kind === 'account' && $('confirm-name').value.trim().toLowerCase() !== c.name;
    $('confirm-ok').disabled = state.confirmBusy || blocked;
    $('confirm-cancel').disabled = state.confirmBusy;
  }

  function closeConfirm() {
    if (!state.confirm) return;
    state.confirm = null;
    state.confirmBusy = false;
    $('confirm').hidden = true;
    var back = state.returnFocus;
    state.returnFocus = null;
    if (back && document.body.contains(back)) back.focus();
  }

  function doConfirm() {
    var c = state.confirm;
    if (!c || $('confirm-ok').disabled) return;
    state.confirmBusy = true;
    syncConfirm();
    var path = 'accounts/' + encodeURIComponent(String(c.accountId));
    if (c.kind === 'device') path += '/devices/' + encodeURIComponent(c.id);
    api('DELETE', path).then(function () {
      closeConfirm();
      flash(c.kind === 'account' ? '已删除账号「' + c.name + '」' : '已移除「' + c.name + '」');
      return refresh();
    }).catch(function (err) {
      closeConfirm();
      oops(err);
    });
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

  // ---- 备份 ----

  function setDownloading(on) {
    $('download').disabled = on;
    $('download-spin').hidden = !on;
    $('download-label').textContent = on ? '正在生成备份…' : '下载备份';
  }

  function downloadNote(text, isError) {
    var node = $('download-note');
    node.textContent = text;
    node.classList.toggle('err', !!isError);
  }

  function backupName(d) {
    return 'evershell-sync-' + d.getFullYear() + pad(d.getMonth() + 1) + pad(d.getDate()) + '-' +
      pad(d.getHours()) + pad(d.getMinutes()) + '.sql';
  }

  function download() {
    setDownloading(true);
    downloadNote('');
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
      downloadNote('已下载 ' + name + '（' + size(blob.size) + '）');
    }).catch(function (err) {
      if (err.status === 401) toLogin(MSG.expired);
      else downloadNote(err.message, true);
    }).then(function () { setDownloading(false); });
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

  $('ask-delete').addEventListener('click', function () {
    var a = selectedAccount();
    if (a) openConfirm({ kind: 'account', accountId: a.id, name: a.name, records: a.records, devices: a.devices.length }, $('ask-delete'));
  });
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

  // ---- 打开页面：有效的登录 Cookie 直接进后台，否则显示登录页 ----

  $('host').textContent = location.host;
  load().catch(function (err) {
    show('login');
    setLoginError(err.status === 401 ? '' : err.message);
    $('admin-pwd').focus();
  });
})();
`;
