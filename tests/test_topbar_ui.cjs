const test = require('node:test');
const assert = require('node:assert/strict');
const { dashboard, until } = require('./dashboard_fixture.cjs');
const styles = require('../web/react/topbar-styles.cjs');

const pages = [
  'devices', 'sessions', 'vllm', 'sglang', 'index', 'overview', 'access_shares',
  'workflow', 'runs', 'tasks', 'public_workflow',
];

for (const page of pages) {
  test(`${page} uses the shared topbar and navigation without template overrides`, async t => {
    const url = new URL(page, 'https://fixture.invalid/');
    if (page === 'tasks') url.searchParams.set('session', 'a'.repeat(32));
    const ui = dashboard(t, page, {
      url: url.href,
      routes: {
        'workflow-runs': () => ({ runs: [] }),
        'public-workflows': () => ({ runs: [] }),
        'access-shares': () => ({ shares: [] }),
        status: () => ({ status: 'idle' }),
      },
    });
    await until(() => ui.$('.topbar .brand .mark'));
    const count = selector => ui.document.querySelectorAll(selector).length;
    assert.equal(count('.topbar'), 1);
    assert.equal(count('.sitenav'), 1);
    assert.equal(count('.sitenav a'), 4);
    const actions = ['devices', 'sessions', 'vllm', 'sglang'].includes(page);
    assert.equal(count('.topbar .tb-btn'), actions ? 2 : 0);
    const sheets = [...ui.document.querySelectorAll('style')].map(node => node.textContent);
    assert.deepEqual(sheets.filter(sheet => /\.(topbar|brand|mark|topright|tb-btn|sitenav)\b/.test(sheet)), [styles]);
  });
}
