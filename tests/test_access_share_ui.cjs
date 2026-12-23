const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');
const test = require('node:test');
const web = path.join(__dirname, '..', 'web');
const webRequire = require('node:module').createRequire(path.join(web, 'package.json'));
const {JSDOM} = webRequire('jsdom');
const {buildSync} = webRequire('esbuild');
const token = 'a'.repeat(43), publicUrl = 'https://dashboard.example.test', sharedUrl = publicUrl + '/access#token=' + token;
const share = {id:'example-id', label:'Review', active:true, expires_at:'2030-01-01T00:00:00Z'};
const list = {available:true, public_url:publicUrl, shares:[]};
const template = name => fs.readFileSync(path.join(web, 'templates', name + '.html'), 'utf8');
const bundle = name => buildSync({absWorkingDir:web, entryPoints:[`react/${name}.jsx`], write:false, bundle:true, format:'iife', jsx:'automatic', define:{'process.env.NODE_ENV':'"production"'}}).outputFiles[0].text;
const managerJS = bundle('access_shares'), recipientJS = bundle('access');
async function until(condition) {
  const deadline = Date.now() + 3000;
  while (!condition()) {
    if (Date.now() > deadline) assert.fail('Timed out waiting for DOM update');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}
async function manager(t, responseFn) {
  const dom = new JSDOM(template('access_shares'), {url:publicUrl + '/access-shares', runScripts:'outside-only'});
  t.after(() => dom.window.close());
  const window = dom.window, calls = [], copies = [], node = id => window.document.getElementById(id);
  window.navigator.clipboard = {writeText:async text => copies.push(text)};
  window.fetch = async (url, options) => {
    calls.push({url, options}); const result = await responseFn(url, options);
    return {ok:result.ok !== false, json:async () => result};
  };
  window.eval(managerJS);
  await until(() => calls.length && node('share-list') &&
    (node('share-list').rows.length || node('empty-shares')?.textContent === '暂无分享链接') && !node('refresh-shares').disabled);
  function submit() { node('share-form').dispatchEvent(new window.Event('submit', {bubbles:true, cancelable:true})); }
  return {window, node, calls, copies, submit};
}

test('pages load only their own local bundle and suppress referrers', () => {
  for (const name of ['access_shares', 'access']) {
    const dom = new JSDOM(template(name)), doc = dom.window.document;
    assert.deepEqual([...doc.querySelectorAll('script[src], link[href]')].map(el => el.getAttribute('src')), [`/assets/react/${name}.js`]);
    assert.equal(doc.querySelector('meta[name="referrer"]').content, 'no-referrer'); dom.window.close();
  }
});

test('management stays disabled when sharing is not configured', async t => {
  const ui = await manager(t, () => ({...list, available:false}));
  assert.equal(ui.node('create-share').disabled, true); assert.match(ui.node('notice').textContent, /尚未启用/);
  ui.submit(); assert.equal(ui.calls.length, 1);
});

test('creating shows the credential once and copies only on request', async t => {
  const ui = await manager(t, (_, opt) => opt.method ? {url:sharedUrl, share} : list);
  assert.equal(ui.node('share-duration').value, '24'); ui.node('share-label').value = ' Review '; ui.submit();
  await until(() => ui.node('share-url') && !ui.node('create-share').disabled);
  const {url, options} = ui.calls[1]; assert.equal(url, '/api/access-shares');
  assert.deepEqual(JSON.parse(options.body), {label:'Review', expires_in_hours:24});
  assert.equal(options.credentials, 'same-origin'); assert.equal(options.redirect, 'error'); assert.equal(options.cache, 'no-store'); assert.equal(options.referrerPolicy, 'no-referrer');
  assert.equal(ui.node('share-url').value, sharedUrl); assert.equal(ui.node('share-label').value, ''); assert.deepEqual(ui.copies, []);
  ui.node('copy-share').click(); await until(() => ui.node('notice').textContent === '链接已复制。'); assert.deepEqual(ui.copies, [sharedUrl]);
  ui.node('dismiss-share').click(); await until(() => !ui.node('share-url')); assert.equal(ui.node('fresh-share'), null);
});

test('permanent links send an explicit lifetime and revocation clears fresh link', async t => {
  const permanent = {...share, label:'Ongoing', permanent:true, expires_at:null};
  let revoked = false;
  const ui = await manager(t, (url, opt) => {
    if (url.endsWith('/revoke')) { revoked = true; return {}; }
    if (opt.method) return {share:permanent, url:sharedUrl};
    return {...list, shares:[{...permanent, active:!revoked, revoked_at:revoked ? 'now' : null}]};
  });
  ui.node('share-duration').value = 'permanent'; ui.node('share-label').value = 'Ongoing'; ui.submit();
  await until(() => ui.node('fresh-expires') && !ui.node('create-share').disabled);
  assert.deepEqual(JSON.parse(ui.calls[1].options.body), {label:'Ongoing', permanent:true}); assert.match(ui.node('fresh-expires').textContent, /永久有效.*撤销/);
  const row = ui.node('share-list').rows[0]; assert.equal(row.cells[2].textContent, '永久有效（可撤销）'); assert.equal(row.cells[2].children.length, 0);
  row.querySelector('button').click(); await until(() => !ui.node('fresh-share') && !row.querySelector('button'));
  assert.equal(ui.calls[3].url, '/api/access-shares/example-id/revoke'); assert.deepEqual(JSON.parse(ui.calls[3].options.body), {});
  assert.match(row.textContent, /已撤销/); assert.match(ui.node('notice').textContent, /权限已撤销/);
});

test('creation never reveals an invalid or foreign credential URL', async t => {
  for (const url of ['https://unrelated.example/access#token=' + token, 'http://dashboard.example.test/access#token=' + token, publicUrl + '/wrong#token=' + token, publicUrl + '/access?q=x#token=' + token]) {
    const ui = await manager(t, (_, opt) => opt.method ? {url, share} : list);
    ui.submit(); await until(() => /分享链接无效/.test(ui.node('notice').textContent)); assert.equal(ui.node('share-url'), null); assert.deepEqual(ui.copies, []);
  }
});

test('clipboard denial selects the link for manual copying', async t => {
  const ui = await manager(t, (_, opt) => opt.method ? {share, url:sharedUrl} : list);
  ui.submit(); await until(() => ui.node('share-url'));
  ui.window.navigator.clipboard.writeText = async () => { throw Error('denied'); };
  ui.node('copy-share').click(); await until(() => /手动复制/.test(ui.node('notice').textContent));
  const input = ui.node('share-url'); assert.equal(ui.window.document.activeElement, input); assert.equal(input.selectionStart, 0); assert.equal(input.selectionEnd, sharedUrl.length);
});

test('untrusted record labels remain text, not elements', async t => {
  const label = '<img src=x onerror=alert(1)>';
  const ui = await manager(t, () => ({...list, shares:[{...share, label}]}));
  const cell = ui.node('share-list').rows[0].cells[0]; assert.equal(cell.textContent, label); assert.equal(cell.children.length, 0);
});

// Run the synchronous history scrub and exchange separately: jsdom cannot perform full navigation.
async function recipient(t, fragment, {ok=true, offline=false}={}) {
  const dom = new JSDOM(template('access'), {url:publicUrl + '/access', runScripts:'outside-only'}); t.after(() => dom.window.close());
  const {window} = dom, events = [];
  const context = {window, URL, URLSearchParams,
    location:{href:publicUrl + '/access' + fragment, pathname:'/access', search:'', hash:fragment, replace:url => events.push({kind:'redirect', url})},
    history:{replaceState:(_a,_b,url) => events.push({kind:'clear', url})},
    fetch:async (url, options) => { events.push({kind:'fetch', url:String(url), options}); if (offline) throw Error('offline'); return {ok}; }};
  vm.runInNewContext(window.document.querySelector('script:not([src])').textContent, context); await window.shareLoginResult;
  window.eval(recipientJS);
  const node = id => window.document.getElementById(id); await until(() => node('title'));
  return {node, events};
}

test('recipient clears history before same-origin POST, then replaces location', async t => {
  const {events} = await recipient(t, '#token=' + token); assert.deepEqual(events.map(event => event.kind), ['clear','fetch','redirect']);
  assert.equal(events[0].url, '/access'); assert.equal(events[1].url, publicUrl + '/api/share-login'); assert.equal(events[2].url, publicUrl + '/devices');
  const opt = events[1].options; assert.equal(opt.method, 'POST'); assert.equal(opt.credentials, 'same-origin'); assert.equal(opt.redirect, 'error'); assert.equal(opt.cache, 'no-store'); assert.equal(opt.referrerPolicy, 'no-referrer'); assert.deepEqual(JSON.parse(opt.body), {token});
});

test('invalid fragments never cause a login request', async t => {
  for (const fragment of ['', '#token=short', '#token=' + token + '%3A']) {
    const {events, node} = await recipient(t, fragment); assert.deepEqual(events.map(e => e.kind), ['clear']); await until(() => /到期、被撤销或不完整/.test(node('message').textContent));
  }
});

test('expired shares and connection failures never redirect or echo credentials', async t => {
  for (const [options, message] of [[{ok:false}, /到期、被撤销或不完整/], [{offline:true}, /重新打开.*完整链接/]]) {
    const {events, node} = await recipient(t, '#token=' + token, options); assert.deepEqual(events.map(e => e.kind), ['clear','fetch']);
    await until(() => message.test(node('message').textContent)); assert.doesNotMatch(node('message').textContent, new RegExp(token));
  }
});
