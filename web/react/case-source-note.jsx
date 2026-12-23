import React from 'react';

// Case discovery describes coverage; it is not the CI result for a PR.
export function CaseSourceNote({ discovery }) {
  const details = [...new Set((discovery?.warnings || []).map(w =>
    [w.source || w.model, w.detail].filter(Boolean).join('：')).filter(Boolean))];
  if (!details.length) return null;
  return <details className="ci-history"><summary>逐项场景清单可能不完整 · 查看来源说明</summary>
    <p>适配 CI 单独按 PR 和 backend 核对；未解析的场景不计为已通过。</p>
    <ul>{details.map(text => <li key={text}>{text}</li>)}</ul>
  </details>;
}
