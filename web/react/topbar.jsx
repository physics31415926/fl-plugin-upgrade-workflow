import React, { memo } from 'react';
import { SiteNav } from './site-nav';
import styles from './topbar-styles.cjs';

// Optional actions keep management code out of the public workflow bundle.
export const Topbar = memo(function Topbar({ page, project, publicWorkflow, actions, notice }) {
  return (
    <div className="site-header">
      <style>{styles}</style>
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden="true">FL</span>
          <span>Plugin-Workflow</span>
        </div>
        {actions && <div className="topright">{actions}</div>}
      </header>
      {notice}
      <SiteNav page={page} project={project} publicWorkflow={publicWorkflow} />
    </div>
  );
});
