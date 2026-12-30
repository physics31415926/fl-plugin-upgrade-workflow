import React, { memo, useEffect, useState } from 'react';
import { Topbar } from './topbar';
import { Settings, post, request } from './sessions-common';
import { safeUrl } from './project-model.mjs';

const styles = `
    .fs-settings .fs-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
    .fs-settings .btn{min-height:36px;padding:6px 13px;border:1px solid var(--line);border-radius:var(--rs,8px);background:var(--panel);color:var(--ink);cursor:pointer;font-size:13px;font-weight:650;white-space:nowrap}
    .fs-settings .btn:disabled{opacity:.5;cursor:not-allowed}
    .fs-settings .btn.small{min-height:28px;padding:3px 10px}
    .fs-settings .fs-head{justify-content:space-between}
    .fs-settings .field label{display:block;font-size:12px;font-weight:600;margin-bottom:4px}
    .fs-settings .fs-meta,.fs-settings .hint{font-size:12px;color:var(--muted)}
    .fs-settings .btn.primary{background:var(--accent,#315bdb);color:white}
    .fs-settings .notice{margin:10px 0;padding:10px 12px;border-radius:8px;font-size:12px;white-space:pre-wrap}
    .fs-settings .notice:not(.error){background:var(--soft);color:var(--ink);border-color:var(--line)}
    .fs-settings{padding:22px;max-width:min(490px,94vw);width:100%;border:1px solid var(--line);border-radius:14px;background:var(--panel);color:var(--ink);box-shadow:var(--shadow,0 8px 32px #0002)}
    .fs-settings::backdrop{background:#14203b66}
    .fs-settings h2{margin:0;font-size:17px}
    .fs-settings .field{margin:14px 0}
    .fs-settings .field input,.fs-settings .field select{width:100%;border:1px solid var(--line);border-radius:var(--rs,8px);padding:8px 10px;background:var(--soft);color:var(--ink);font-size:13px}
    .btn.model-trigger{justify-content:space-between;max-width:100%;white-space:normal;overflow-wrap:anywhere;text-align:left}
    .model-trigger::after{content:'▾';color:var(--muted);margin-left:8px}
    .model-list{display:grid;gap:3px;max-height:min(45vh,360px);overflow:auto;margin-top:10px}
    .model-option{display:flex;align-items:center;justify-content:space-between;gap:10px;text-align:left;overflow-wrap:anywhere;cursor:pointer;padding:10px;border:0;border-radius:var(--rs,8px);font:inherit;font-size:13px;background:transparent;color:var(--ink)}
    .model-option:hover,.model-option:focus-visible{background:var(--soft)}
    .model-option[aria-pressed=true]{color:var(--accent,#315bdb);background:var(--a-soft,#edf3ff);font-weight:650}
    .model-option[aria-pressed=true]::after{content:'✓'}
    #model-status{font-size:12px;color:var(--muted)}
    #model-status.error{color:var(--err)}
`;

// The server may be briefly unreachable between stopping and restarting.
function useRestartPoll(pid, setResult) {
  useEffect(() => {
    if (!pid) return;
    let timer, disposed = false, attempts = 0;
    async function poll() {
      const state = await request('/api/code-version').catch(() => null);
      if (disposed) return;
      if (state?.pid && state.pid !== pid) location.reload();
      else if (++attempts >= 30) setResult({ message: '看板尚未就绪，请稍后刷新。' });
      else timer = setTimeout(poll, 1000);
    }
    timer = setTimeout(poll, 1000);
    return () => {
      disposed = true;
      clearTimeout(timer);
    };
  }, [pid, setResult]);
}

export const DashboardTopbar = memo(function DashboardTopbar({ onSettings, ...navigation }) {
  const [settings, setSettings] = useState(false);
  const [result, setResult] = useState(null);
  const [pending, setPending] = useState(false);
  const busy = pending || !!result?.pid;
  useRestartPoll(result?.pid, setResult);

  async function check() {
    setPending(true);
    setResult({ message: '正在检查网页版更新…' });
    let version;
    try {
      version = await request('/api/code-version');
      const info = await post('/api/dashboard-update', '', {});
      setResult({
        message: '本地看板 v' + info.current + (info.available ? '，可更新至 v' + info.latest : '，暂无更新版本'),
        url: safeUrl(info.url),
        install: info.available && info.latest,
        stale: !info.available && version.stale,
        restart: !info.available && version.stale,
      });
    } catch (error) {
      version ??= await request('/api/code-version').catch(() => null);
      setResult({ message: error.message, error: true, restart: version?.stale });
    } finally {
      setPending(false);
    }
  }

  async function apply() {
    const latest = result.install;
    if (!window.confirm(latest
      ? `将本地看板仓库快进到正式版 v${latest}。请先结束运行中的任务。确认？`
      : '重启会中断正在执行的看板任务。确认？')) return;
    setPending(true);
    try {
      if (latest) {
        const info = await post('/api/dashboard-update', '', { install: latest });
        if (!info.installed) throw Error('更新未完成，请重新检查。');
        setResult({ message: `已更新到 v${latest}，重启看板后生效。`, restart: true });
      } else {
        const { pid } = await post('/api/restart', '', {});
        setResult({ message: '正在重启看板…', pid });
      }
    } catch (error) {
      setResult({ message: error.message, error: true });
    } finally {
      setPending(false);
    }
  }

  const actions = (
    <>
      <button type="button" className="tb-btn" id="fs-settings-open" onClick={onSettings || (() => setSettings(true))}>
        FlagScale 设置
      </button>
      <button type="button" className="tb-btn" id="check-update" disabled={busy} onClick={check}>
        检查更新
      </button>
    </>
  );
  const notice = (
    <div id="update-info" className={result?.error ? 'notice error' : 'notice'} role="status" hidden={!result}>
      {result?.message}
      {result?.url && <> · <a href={result.url} target="_blank" rel="noopener noreferrer">发布说明</a></>}
      {result?.stale && ' · 本地代码已变化，重启后生效。'}
      {(result?.install || result?.restart) && (
        <button type="button" disabled={busy} onClick={apply}>
          {result.install ? '更新网页版' : '重启看板'}
        </button>
      )}
    </div>
  );
  return (
    <>
      <style>{styles}</style>
      <Topbar {...navigation} actions={actions} notice={notice} />
      {settings && <Settings onClose={() => setSettings(false)} />}
    </>
  );
});
