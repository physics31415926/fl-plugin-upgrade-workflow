"""Headless UI parity probe. No dashboard backend, credentials or task execution.

Requires Python playwright and a Chromium browser. See README.md.
"""
import argparse
import json
import socket
import subprocess
from pathlib import Path
from urllib.parse import urlsplit, parse_qs

from playwright.sync_api import sync_playwright

ROOT = Path(__file__).resolve().parents[2]
SESSION = '1' * 32
NOW = '2025-01-02T03:04:05Z'
PAGES = {'overview': ('/', 'overview'), 'monitor': ('/monitor', 'index'),
         **{p: ('/' + p, p) for p in ('devices', 'tasks', 'runs', 'sessions', 'workflow', 'vllm', 'sglang', 'access')},
         'shares': ('/access-shares', 'access_shares'),
         'chat': ('/sessions?project=vllm&session=' + SESSION, 'sessions'),
         'public-devices': ('/devices', 'devices'), 'public-overview': ('/', 'overview'),
         'public-monitor': ('/monitor', 'index'), 'public-tasks': ('/tasks', 'tasks')}


def fixture(path, project, public):
    projects = [{'id': key, 'label': key.upper() + ' Demo', 'default_branch': 'demo', 'branches': ['demo'],
                 'sessions': not public} for key in ('vllm', 'sglang')]
    session = dict(id=SESSION, project_id='vllm', branch='demo', status='prepared', title='Example conversation',
                   archived=False, can_archive=True, can_send=True, can_delete=True, updated_at=NOW,
                   messages=[dict(role='assistant', text='Synthetic conversation message')])
    status = dict(branch='demo', branches=['demo'], head='abcd1234', backends=[dict(id='demo', label='GPU Demo',
                  integration={'status': 'passed'}, ci={'status': 'pending'})], collected_at=NOW)
    machine = dict(id='gpu-demo', label='Demo machine', backend='cuda', available=True, reachable=True,
                   updated_at=NOW, verdict='free', accel={'free': 1, 'total': 1, 'cards': []})
    run = dict(project_id='vllm', label='Example workflow', configured=True, run_id='example-run',
               status='passed', phase='gate', branch='demo', platforms={})
    return {'capabilities': dict(multi_project=True, project_id=project, project_label=project.upper() + ' Demo',
            read_only=public, devices=True, device_refresh=not public, workflow=not public, refresh=not public,
            sessions=not public, adaptation_tasks=True, access_shares=not public, default_branch='demo'),
            'projects': dict(projects=projects, read_only=public), 'projects-status': dict(projects=[dict(p, status=status, sessions=[], adaptation_tasks=[]) for p in projects]),
            'branch-status': status, 'branches': {'branches': ['demo']}, 'adaptation-tasks': {'tasks': []},
            'devices': {'devices': [machine], 'hosts': [machine]},
            'flagscale-sessions': {'sessions': [session]}, 'flagscale-sessions/' + SESSION: session,
            'workflow-runs': {'runs': [run]}, 'codex-sessions': {'sessions': [], 'profiles': [], 'backends': []},
            'status': {'status': 'idle'}, 'agent-settings': {'settings': {}}, 'access-shares': {'available': True, 'shares': []},
            'code-version': {'version': 'demo'}, 'dashboard-update': {'available': False}, 'upstream-tags': {'tags': []}
            }.get(path)


def capture(browser, args, name, origin):
    page_path, template = PAGES[name]
    requests, errors, writes = [], [], []
    context = browser.new_context(viewport={'width': args.width, 'height': 900}, locale='zh-CN', timezone_id='UTC', service_workers='block')
    page = context.new_page()
    page.clock.set_fixed_time(NOW)
    page.on('pageerror', lambda e: errors.append(str(e)))

    def asset(path):
        if args.ref:
            return subprocess.check_output(['git', 'show', args.ref + ':web/' + path], cwd=ROOT)
        return (args.web / path).read_bytes()

    def respond(route):
        url = urlsplit(route.request.url)
        path = url.path
        if url.netloc != urlsplit(origin).netloc:
            return route.abort()
        if route.request.method != 'GET':
            writes.append(path)
            return route.fulfill(status=405, json={'error': 'writes disabled by test fixture'})
        if path.startswith('/api/'):
            requests.append(path)
            project = parse_qs(url.query).get('project', ['sglang' if name == 'sglang' else 'vllm'])[0]
            value = fixture(path[5:], project, name.startswith('public-'))
            if path == '/api/branch-status':
                value['branch'] = parse_qs(url.query).get('branch', ['demo'])[0]
            return route.fulfill(status=200 if value is not None else 404, json=value or {})
        if path == urlsplit(page_path).path:
            return route.fulfill(content_type='text/html; charset=utf-8', body=asset('templates/' + template + '.html'))
        if name in {'tasks', 'public-tasks'} and path in {'/sessions', '/devices'}:
            return route.fulfill(content_type='text/html; charset=utf-8', body=asset('templates' + path + '.html'))
        if path.startswith('/assets/') and '..' not in path and '\\' not in path and path.endswith(('.js', '.css')):
            return route.fulfill(content_type=('text/css' if path.endswith('.css') else 'text/javascript'), body=asset(path.lstrip('/')))
        return route.fulfill(status=404, body='')

    context.route('**/*', respond)
    try:
        page.goto(origin + page_path, wait_until='networkidle')
        # React effects may start their first fetch after the load event.
        page.wait_for_timeout(900)
        page.wait_for_load_state('networkidle')
        text = page.locator('body').inner_text()
        if name == 'chat':
            assert 'Synthetic conversation message' in text, text
            assert not {'/api/devices', '/api/workflow-runs', '/api/flagscale-sessions'}.intersection(requests), requests
            page.locator('#fs-text').fill('Unsent example')
            assert page.locator('#fs-send').is_enabled()
        if name == 'public-devices':
            assert '只读' in text and not page.get_by_role('button', name='立即刷新资源').is_visible(), text
            assert not page.get_by_text('新建任务 →').is_visible()
        if name in {'devices', 'public-devices'}:
            if not args.ref:
                assert not page.get_by_text('新建任务 →').is_visible(), text
            machine = page.get_by_role('button', name='Demo machine')
            machine.click()
            assert machine.get_attribute('aria-expanded') == 'true'
            machine.click()
        if name == 'runs':
            assert 'example-run' in text, text
        if name == 'public-tasks':
            assert not page.locator('#new-task').is_visible(), text
        if name in {'tasks', 'public-tasks'} and not args.ref:
            assert '任务工作台' not in text and urlsplit(page.url).path in {'/sessions', '/devices'}, page.url
        if name == 'sessions':
            page.get_by_role('tab', name='FlagScale 会话').click()
            page.get_by_text('Example conversation', exact=False).first.wait_for()
            text = page.locator('body').inner_text()
            assert 'Example conversation' in text, text
            page.locator('#fs-search').fill('does not match')
            assert not page.get_by_text('Example conversation', exact=False).is_visible()
            page.locator('#fs-search').fill('')
        assert text.strip(), 'Blank page: ' + name
        assert not writes, writes
        page.screenshot(path=args.out / (name + '.png'), animations='disabled')
        return dict(title=page.title(), text=text, requests=sorted(set(requests)), errors=errors)
    finally:
        context.close()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--ref', help='Read original web assets directly from the given git revision')
    parser.add_argument('--web', type=Path, default=ROOT / 'web')
    parser.add_argument('--browser', help='Path to Chromium executable; default: Playwright Chromium')
    parser.add_argument('--out', type=Path, required=True)
    parser.add_argument('--pages', nargs='+', choices=PAGES, default=PAGES)
    parser.add_argument('--width', type=int, default=1440)
    args = parser.parse_args()
    args.out.mkdir(exist_ok=True, parents=True)
    report = {}
    with socket.socket() as reserved, sync_playwright() as pw:
        # This port never listens. Every document, asset and API response is intercepted.
        reserved.bind(('127.0.0.1', 0))
        browser = pw.chromium.launch(executable_path=args.browser)
        try:
            for name in args.pages:
                try:
                    report[name] = capture(browser, args, name, 'http://127.0.0.1:' + str(reserved.getsockname()[1]))
                except Exception as exc:
                    report[name] = dict(errors=[str(exc)])
                print(name, report[name]['errors'], flush=True)
        finally:
            browser.close()
    (args.out / 'report.json').write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding='utf-8')
    raise SystemExit(any(row['errors'] for row in report.values()))


if __name__ == '__main__':
    main()
