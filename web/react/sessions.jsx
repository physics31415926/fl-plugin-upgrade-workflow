import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Conversation, SessionIndex } from './sessions-chat';
import { Settings, scoped, useResource } from './sessions-common';
import { CreateWorkflow } from './sessions-create';
import { WorkflowRuns } from './sessions-runs';

const tabs = { workflow: 'Workflow 运行', 'new-workflow': '新建 Workflow', flagscale: 'FlagScale 会话' };
function activeHash() {
  const key = location.hash.replace(/^#tab-/, '');
  return Object.hasOwn(tabs, key) ? key : 'workflow';
}
function Workspace({ initialProject, selected, setSelected, verifiedModel }) {
  const [tab, setTab] = useState(activeHash),
    [visited, setVisited] = useState(() => new Set([activeHash()]));
  function select(next) {
    setTab(next);
    setVisited((prev) => new Set([...prev, next]));
  }
  function navigate(next) {
    select(next);
    history.replaceState(null, '', location.pathname + location.search + '#tab-' + next);
  }
  useEffect(() => {
    const change = () => select(activeHash());
    window.addEventListener('hashchange', change);
    if (!location.hash) navigate('workflow');
    return () => window.removeEventListener('hashchange', change);
  }, []);
  const capabilities = useResource('/api/capabilities');
  const project = initialProject || (capabilities.data?.multi_project && capabilities.data.project_id) || '';
  const ready = initialProject || capabilities.data || capabilities.error;
  const runs = useResource(
    ready && tab !== 'flagscale' ? scoped('/api/workflow-runs', project) : null,
    tab !== 'flagscale' ? 3000 : 0,
  );
  return (
    <>
      <div className="tabs-nav" role="tablist" aria-label="工作区">
        {Object.entries(tabs).map(([key, label]) => (
          <button
            id={'tab-' + key}
            className="tab-btn"
            role="tab"
            key={key}
            aria-selected={tab === key}
            aria-controls={'panel-' + key}
            onClick={() => navigate(key)}
          >
            {label}
          </button>
        ))}
      </div>
      {Object.keys(tabs).map((key) => (
        <section
          key={key}
          id={'panel-' + key}
          role="tabpanel"
          className="tab-panel"
          aria-labelledby={'tab-' + key}
          hidden={key !== tab}
        >
          {visited.has(key) &&
            (key === 'workflow' ? (
              <WorkflowRuns resource={runs} project={project} />
            ) : key === 'flagscale' ? (
              <SessionIndex active={tab === key} />
            ) : (
              ready && (
                <CreateWorkflow
                  project={project}
                  selected={selected}
                  setSelected={setSelected}
                  plans={runs.data?.plans}
                  online={runs.data?.harness_online}
                  verifiedModel={verifiedModel}
                  onStarted={() => {
                    navigate('workflow');
                    runs.reload();
                  }}
                />
              )
            ))}
        </section>
      ))}
    </>
  );
}
export function SessionsPage() {
  const params = new URLSearchParams(location.search),
    project = params.get('project') || '',
    id = params.get('session');
  const [settings, setSettings] = useState(false),
    [selected, setSelected] = useState(''),
    [verifiedModel, setVerifiedModel] = useState(null);
  useEffect(() => {
    if (id) document.title = 'FlagScale 会话 · FL 工作流';
    window.initTopbarActions?.({ onSettingsOpen: () => setSettings(true) });
  }, [id]);
  return (
    <main className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden="true">
            FL
          </span>
          <span>Plugin-Workflow</span>
        </div>
        <div className="topright">
          <button type="button" className="tb-btn" id="fs-settings-open" onClick={() => setSettings(true)}>
            FlagScale 设置
          </button>
          <button type="button" className="tb-btn" id="check-update">
            检查更新
          </button>
        </div>
      </header>
      <div id="update-info" className="notice" role="status" hidden></div>
      <nav className="sitenav" aria-label="全站导航">
        <a href="/">设备</a>
        <a href="/sessions" className="current" aria-current="page">
          工作流
        </a>
        <a href="/vllm">vLLM-Plugin-FL</a>
        <a href="/sglang">SGLang-Plugin-FL</a>
      </nav>
      {id ? (
        <Conversation
          key={id}
          id={id}
          project={project}
          verifiedModel={verifiedModel}
          onSettings={() => setSettings(true)}
        />
      ) : (
        <Workspace
          initialProject={project}
          selected={selected}
          setSelected={setSelected}
          verifiedModel={verifiedModel}
        />
      )}
      {settings && (
        <Settings
          project={id ? project : selected || project}
          onSaved={setVerifiedModel}
          onClose={() => setSettings(false)}
        />
      )}
    </main>
  );
}
createRoot(document.getElementById('sessions-root')).render(<SessionsPage />);
