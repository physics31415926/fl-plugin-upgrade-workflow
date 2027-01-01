import { DashboardTopbar } from './dashboard-topbar';
import React, { useEffect, useState } from 'react';
import { createRoot } from 'react-dom/client';
import { Conversation, SessionIndex } from './sessions-chat';
import { Settings, scoped, useResource } from './sessions-common';
import { CreateWorkflow } from './sessions-create';
import { WorkflowRuns } from './sessions-runs';

import { WorkspaceTabs, workspaceTabs as tabs } from './workspace-tabs';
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
      <WorkspaceTabs active={tab} onSelect={navigate} />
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
              <WorkflowRuns resource={runs} project={project} onCreate={() => navigate('new-workflow')} />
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
  }, [id]);
  return (
    <main className="shell">
      <DashboardTopbar page="workflow" onSettings={() => setSettings(true)} />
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
