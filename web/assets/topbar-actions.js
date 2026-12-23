/**
 * topbar-actions.js — shared topbar: check-update + FlagScale settings dialog.
 *
 * Usage: call initTopbarActions() once after the page script runs.
 *   - On pages with their own settings dialog (sessions.html), pass
 *     initTopbarActions({ onSettingsOpen: openModelSettings }) to override
 *     the open handler; this module only wires check-update in that case.
 *   - On all other pages this module injects and wires a self-contained
 *     settings dialog.
 *
 * Required DOM ids already in the page:
 *   #check-update       the "检查更新" button in the topbar
 *   #fs-settings-open   the "FlagScale 设置" button in the topbar
 *   #update-info        the notice div below the topbar
 */
(function (global) {
  'use strict';

  /* ── inline styles for the injected dialog ─────────────────────────────── */
  var DLG_STYLE = [
    '._tba-dlg{padding:22px;max-width:min(490px,94vw);width:100%',
    ';border:1px solid var(--line,#e0e7ef);border-radius:14px',
    ';background:var(--panel,#fff);color:var(--ink,#1c2a40)',
    ';box-shadow:0 8px 32px rgba(0,0,0,.13)}',
    '._tba-dlg::backdrop{background:rgba(20,32,59,.4)}',
    '._tba-head{display:flex;justify-content:space-between;align-items:center;margin-bottom:14px}',
    '._tba-head h2{margin:0;font-size:17px}',
    '._tba-meta{margin:0 0 14px;font-size:12px;color:var(--muted,#687890)}',
    '._tba-field{margin:10px 0}',
    '._tba-field label{display:block;font-size:12px;font-weight:600;margin-bottom:4px}',
    '._tba-field input,._tba-field select{width:100%;border:1px solid var(--line,#e0e7ef)',
    ';border-radius:7px;padding:8px 10px;background:var(--soft,#f7f9fc)',
    ';color:var(--ink,#1c2a40);font-size:13px;box-sizing:border-box}',
    '._tba-notice{margin:10px 0;padding:10px 12px;border-radius:8px;font-size:12px;white-space:pre-wrap}',
    '._tba-notice[hidden]{display:none}',
    '._tba-notice.ok{border:1px solid #b3d4a0;background:#f4fff0;color:#2d6a2d}',
    '._tba-notice.err{border:1px solid #f1c9cd;background:#fff4f4;color:#9c3542}',
    '._tba-controls{display:flex;gap:8px;align-items:center;margin-top:14px}',
    '._tba-hint{font-size:12px;color:var(--muted,#687890)}',
    /* action buttons injected into update-info */
    '._tba-act{min-height:28px;padding:3px 10px;border:1px solid var(--line,#e0e7ef)',
    ';border-radius:6px;background:var(--panel,#fff);color:var(--ink,#1c2a40)',
    ';font:inherit;font-size:12px;font-weight:650;cursor:pointer',
    ';white-space:nowrap;margin-left:6px;vertical-align:middle}',
    '._tba-act:disabled{opacity:.5;cursor:not-allowed}',
    /* topbar button — identical on every page */
    '.topbar .tb-btn{min-height:36px;padding:6px 13px',
    ';border:1px solid var(--line,#e0e7ef);border-radius:var(--rs,8px)',
    ';background:var(--panel,#fff);color:var(--ink,#1c2a40)',
    ';cursor:pointer;font-size:13px;font-weight:650',
    ';display:inline-flex;align-items:center;gap:5px;white-space:nowrap}',
    '.topbar .tb-btn:hover:not(:disabled){background:var(--a-soft,#edf3ff)}',
    '.topbar .tb-btn:disabled{opacity:.5;cursor:not-allowed}',
    /* primary variant used in the dialog */
    '._tba-primary{background:var(--accent,#315bdb);border-color:var(--accent,#315bdb);color:#fff}',
    '._tba-primary:hover:not(:disabled){background:#244bc3}',
  ].join('');

  /* ── inject styles once ─────────────────────────────────────────────────── */
  function ensureStyles() {
    if (document.getElementById('_tba-styles')) return;
    var s = document.createElement('style');
    s.id = '_tba-styles';
    s.textContent = DLG_STYLE;
    document.head.appendChild(s);
  }

  /* ── API helpers ────────────────────────────────────────────────────────── */
  function apiReq(url) {
    return fetch(url, {credentials: 'same-origin', cache: 'no-store'})
      .then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (j) {
          if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
          return j;
        });
      });
  }
  function apiPost(path, body) {
    return fetch(path, {
      method: 'POST', credentials: 'same-origin', cache: 'no-store',
      headers: {'Content-Type': 'application/json'},
      body: JSON.stringify(body),
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) throw new Error(j.error || 'HTTP ' + r.status);
        return j;
      });
    });
  }

  /* ── check-update wiring ────────────────────────────────────────────────── */
  function wireCheckUpdate(updateBox, checkBtn) {
    function addAction(label, fn) {
      var b = document.createElement('button');
      b.type = 'button';
      b.className = '_tba-act';
      b.textContent = label;
      b.onclick = function () {
        b.disabled = true;
        checkBtn.disabled = true;
        fn().catch(function (e) { updateBox.textContent = e.message; })
          .finally(function () { checkBtn.disabled = false; b.disabled = false; });
      };
      updateBox.appendChild(b);
    }
    function offerRestart() {
      addAction('重启看板', function () {
        if (!confirm('重启会中断正在执行的看板任务。确认？')) return Promise.resolve();
        return apiPost('/api/restart', {}).then(function (d) {
          var pid = d.pid;
          updateBox.textContent = '正在重启看板…';
          var i = 0;
          function poll() {
            if (i++ >= 30) { updateBox.textContent = '看板尚未就绪，请稍后刷新。'; return; }
            return new Promise(function (res) { setTimeout(res, 1000); })
              .then(function () { return apiReq('/api/code-version'); })
              .then(function (f) { if (f.pid && f.pid !== pid) { location.reload(); } else return poll(); })
              .catch(function () { return poll(); });
          }
          return poll();
        });
      });
    }
    checkBtn.onclick = function () {
      checkBtn.disabled = true;
      updateBox.hidden = false;
      updateBox.textContent = '正在检查网页版更新…';
      apiReq('/api/code-version').then(function (state) {
        return apiPost('/api/dashboard-update', {}).then(function (info) {
          updateBox.textContent = '本地看板 v' + info.current +
            (info.available ? '，可更新至 v' + info.latest : '，暂无更新版本') + ' · ';
          var lnk = document.createElement('a');
          lnk.href = info.url; lnk.target = '_blank'; lnk.rel = 'noopener noreferrer';
          lnk.textContent = '发布说明';
          updateBox.appendChild(lnk);
          if (info.available) {
            addAction('更新网页版', function () {
              if (!confirm('将本地看板仓库快进到正式版 v' + info.latest +
                  '。请先结束运行中的任务。确认？')) return Promise.resolve();
              return apiPost('/api/dashboard-update', {install: info.latest}).then(function (res) {
                if (!res.installed) throw new Error('更新未完成，请重新检查。');
                updateBox.textContent = '已更新到 v' + info.latest + '，重启看板后生效。';
                offerRestart();
              });
            });
          } else if (state.stale) {
            updateBox.appendChild(document.createTextNode(' · 本地代码已变化，重启后生效。'));
            offerRestart();
          }
        });
      }).catch(function (e) {
        updateBox.textContent = e.message;
        apiReq('/api/code-version').then(function (s) { if (s.stale) offerRestart(); }).catch(function () {});
      }).finally(function () { checkBtn.disabled = false; });
    };
  }

  /* ── settings dialog injection + wiring ────────────────────────────────── */
  function wireSettingsDialog() {
    if (document.getElementById('_tba-dlg')) return;

    var dlg = document.createElement('dialog');
    dlg.id = '_tba-dlg';
    dlg.className = '_tba-dlg';
    dlg.setAttribute('aria-labelledby', '_tba-dlg-title');
    dlg.innerHTML =
      '<div class="_tba-head">' +
        '<h2 id="_tba-dlg-title">FlagScale 模型连接</h2>' +
        '<button type="button" class="tb-btn" id="_tba-close">关闭</button>' +
      '</div>' +
      '<p class="_tba-meta">本机项目共用此配置。验证时仅向下方服务发送一条简短测试消息，不包含项目内容，不执行工具。可能产生少量模型费用。</p>' +
      '<div class="_tba-field"><label for="_tba-provider">接口协议</label>' +
        '<select id="_tba-provider"><option value="anthropic">Anthropic</option><option value="openai">OpenAI</option></select></div>' +
      '<div class="_tba-field"><label for="_tba-url">服务地址</label>' +
        '<input type="url" id="_tba-url" autocomplete="off"></div>' +
      '<div class="_tba-field"><label for="_tba-key">API Key</label>' +
        '<input type="password" id="_tba-key" autocomplete="new-password" maxlength="4096" spellcheck="false"></div>' +
      '<div id="_tba-result" class="_tba-notice" role="status" hidden></div>' +
      '<div class="_tba-controls">' +
        '<button type="button" class="tb-btn _tba-primary" id="_tba-verify">验证并保存</button>' +
        '<span class="_tba-hint">验证失败时保留原配置</span>' +
      '</div>';
    document.body.appendChild(dlg);

    var saved = null;

    function showResult(msg, isErr) {
      var el = document.getElementById('_tba-result');
      if (!msg) { el.hidden = true; return; }
      el.hidden = false;
      el.className = '_tba-notice ' + (isErr ? 'err' : 'ok');
      el.textContent = msg;
    }

    var openBtn = document.getElementById('fs-settings-open');
    if (openBtn) {
      openBtn.onclick = function () {
        saved = null;
        document.getElementById('_tba-verify').disabled = true;
        document.getElementById('_tba-key').value = '';
        dlg.showModal();
        showResult('正在读取本机配置…', false);
        apiReq('/api/agent-settings?provider=flagscale').then(function (s) {
          s = s.settings || s;
          saved = s;
          document.getElementById('_tba-provider').value = s.llm_provider || 'anthropic';
          document.getElementById('_tba-url').value = s.base_url || '';
          document.getElementById('_tba-key').placeholder =
            s.configured ? '留空使用已保存的密钥' : '填入此服务的 API Key';
          showResult('', false);
          document.getElementById('_tba-verify').disabled = false;
        }).catch(function (e) { showResult(e.message, true); });
      };
    }

    document.getElementById('_tba-close').onclick = function () {
      dlg.close();
      document.getElementById('_tba-key').value = '';
    };
    dlg.onclose = function () { document.getElementById('_tba-key').value = ''; };

    document.getElementById('_tba-verify').onclick = function () {
      if (!saved || document.getElementById('_tba-verify').disabled) return;
      var changes = {};
      [['llm_provider', '_tba-provider'], ['base_url', '_tba-url']].forEach(function (pair) {
        var v = document.getElementById(pair[1]).value.trim();
        if (v !== saved[pair[0]]) changes[pair[0]] = v;
      });
      var k = document.getElementById('_tba-key').value.trim();
      if (k) changes.api_key = k;
      if (!k && (changes.base_url !== undefined || !saved.configured)) {
        showResult('请为该服务填写 API Key。', true); return;
      }
      document.getElementById('_tba-key').value = '';
      dlg.querySelectorAll('button,input,select').forEach(function (e) { e.disabled = true; });
      dlg.oncancel = function (e) { e.preventDefault(); };
      showResult('正在通过 FlagScale 验证模型连接…', false);
      apiPost('/api/flagscale/check', changes).then(function () {
        showResult('连接成功，已保存到本机。', false);
      }).catch(function (e) {
        showResult(e.message, true);
      }).finally(function () {
        dlg.oncancel = null;
        dlg.querySelectorAll('button,input,select').forEach(function (e) { e.disabled = false; });
      });
    };
  }

  /* ── public entry point ─────────────────────────────────────────────────── */
  function initTopbarActions(opts) {
    opts = opts || {};
    ensureStyles();

    var updateBox = document.getElementById('update-info');
    var checkBtn = document.getElementById('check-update');
    if (updateBox && checkBtn) wireCheckUpdate(updateBox, checkBtn);

    if (opts.onSettingsOpen) {
      /* sessions.html: its own richer dialog handles everything; just wire the button */
      var ob = document.getElementById('fs-settings-open');
      if (ob) ob.onclick = opts.onSettingsOpen;
    } else {
      wireSettingsDialog();
    }
  }

  global.initTopbarActions = initTopbarActions;
}(window));
