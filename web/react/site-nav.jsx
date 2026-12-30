import React from 'react';
import {appUrl} from './project-model.mjs';

export function SiteNav({page, project, publicWorkflow = false}) {
  const links = [
    ['devices', './', '设备'],
    ['workflow', publicWorkflow ? 'workflow' : 'sessions', publicWorkflow ? '工作流（只读）' : '工作流'],
    ['vllm', 'vllm', 'vLLM-Plugin-FL'],
    ['sglang', 'sglang', 'SGLang-Plugin-FL'],
  ];
  return <nav className={publicWorkflow ? 'sitenav public' : 'sitenav'} aria-label="全站导航">{links.map(([key, path, label]) =>
    <a key={key} href={appUrl(path, ['workflow', 'devices'].includes(key) ? project : null)}
       className={page === key ? 'current' : undefined} aria-current={page === key ? 'page' : undefined}>{label}</a>
  )}</nav>;
}
