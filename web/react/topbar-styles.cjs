// All dashboard entry points share the same gutters, including the public view.
// The Harness stylesheet sync also consumes this file without a JSX build.
module.exports = `
  .shell {
    box-sizing: border-box;
    max-width: 1480px;
    margin-inline: auto;
    padding-inline: 28px;
  }
  .site-header {
    position: relative;
    isolation: isolate;
    color-scheme: light dark;
    margin-bottom: 20px;
  }
  /* Cover page-specific gradients out to both viewport edges without
     introducing horizontal scroll or clipping keyboard focus rings. */
  .site-header::before {
    content: "";
    position: absolute;
    z-index: -1;
    inset: 0;
    background: light-dark(#f4f7fb, #101827);
    box-shadow: 0 0 0 100vmax light-dark(#f4f7fb, #101827);
    clip-path: inset(0 -100vmax);
  }
  .topbar, .sitenav, #update-info {
    --bar-ink: light-dark(#18243a, #edf2f9);
    --bar-muted: light-dark(#64748b, #a0aec2);
    --bar-line: light-dark(#e1e8f0, #334257);
    --bar-panel: light-dark(#fff, #1b2637);
    --bar-accent: light-dark(#315bdb, #9bb8ff);
    --bar-hover: light-dark(#e8eeff, #1d395f);
    font: 400 13px/1.5 system-ui, -apple-system, "Segoe UI", sans-serif;
    color: var(--bar-ink);
    letter-spacing: normal;
  }
  .topbar {
    display: flex;
    flex-wrap: wrap;
    justify-content: space-between;
    align-items: center;
    gap: 18px;
    min-height: 72px;
    padding: 10px 0;
    border-bottom: 1px solid var(--bar-line);
  }
  .topbar .brand {
    display: flex;
    align-items: center;
    gap: 11px;
    font-size: 15px;
    font-weight: 700;
    letter-spacing: -.02em;
  }
  .topbar .mark {
    display: grid;
    place-items: center;
    flex: none;
    width: 34px;
    height: 34px;
    border-radius: 10px;
    background: linear-gradient(145deg, #204cbd, #6c8ef3);
    box-shadow: 0 5px 13px #305bd339;
    color: white;
  }
  .topbar .topright { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; }
  .topbar .tb-btn, #update-info button {
    display: inline-flex;
    justify-content: center;
    align-items: center;
    min-height: 36px;
    padding: 6px 13px;
    margin: 0;
    border: 1px solid var(--bar-line);
    border-radius: 8px;
    background: var(--bar-panel);
    color: var(--bar-ink);
    font: inherit;
    font-weight: 650;
    white-space: nowrap;
    cursor: pointer;
  }
  .topbar .tb-btn:hover:not(:disabled), #update-info button:hover:not(:disabled) { background: var(--bar-hover); }
  .topbar .tb-btn:disabled, #update-info button:disabled { opacity: .5; cursor: not-allowed; }
  .topbar button:focus-visible, .sitenav a:focus-visible, #update-info :focus-visible {
    outline: 3px solid #95b5ff;
    outline-offset: 2px;
  }
  #update-info {
    margin: 12px 0;
    padding: 10px 14px;
    border: 1px solid var(--bar-line);
    border-radius: 10px;
    background: var(--bar-panel);
    overflow-wrap: anywhere;
  }
  #update-info.error { color: light-dark(#9c3542, #ffbcc3); border-color: light-dark(#f1c9cd, #704148); }
  #update-info a { color: var(--bar-accent); }
  #update-info button { min-height: 28px; padding: 3px 10px; margin-left: 6px; }
  .sitenav { display: flex; align-items: center; gap: 4px; flex-wrap: wrap; margin: 0; padding-block: 6px; }
  .sitenav a {
    display: inline-flex;
    align-items: center;
    min-height: 34px;
    padding: 6px 11px;
    border-radius: 7px;
    color: var(--bar-muted);
    text-decoration: none;
    white-space: nowrap;
  }
  .sitenav a:hover { color: var(--bar-ink); background: var(--bar-hover); text-decoration: none; }
  .sitenav a.current { color: var(--bar-accent); background: var(--bar-hover); font-weight: 650; }
  @media (max-width: 1060px) {
    .shell { padding-inline: 20px; }
  }
  @media (max-width: 640px) {
    .shell { padding-inline: 14px; }
    .topbar { gap: 6px; }
    .sitenav a { padding: 5px 8px; font-size: 12px; }
    .sitenav.public a { padding-inline: 5px; }
  }
`;
