import React from 'react';

export const workspaceTabs = { workflow: 'Workflow 运行', 'new-workflow': '新建 Workflow', flagscale: 'FlagScale 会话' };

export function WorkspaceTabs({ active, onSelect }) {
  return (
    <div className="tabs-nav" role="tablist" aria-label="工作区">
      {Object.entries(workspaceTabs).map(([key, label]) => (
        <button
          id={'tab-' + key}
          className="tab-btn"
          role="tab"
          type="button"
          key={key}
          aria-selected={active === key}
          aria-controls={'panel-' + key}
          onClick={() => onSelect(key)}
        >
          {label}
        </button>
      ))}
    </div>
  );
}
