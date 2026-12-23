"""First-use contracts at the existing entry points; only local Git transport is allowed."""
import io
import json
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile
import time
import unittest
from unittest.mock import patch

from fl_dashboard.monitoring import branch_monitor
from fl_dashboard.resources.jumpserver import JumpServerInventory


ROOT = Path(__file__).resolve().parents[1]


class NewUserOfflineTests(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name).resolve()
        env = {k: os.environ[k] for k in ('PATH', 'SYSTEMROOT', 'COMSPEC', 'PATHEXT') if k in os.environ}
        env.update(HOME=str(self.home), USERPROFILE=str(self.home), APPDATA=str(self.home),
                   LOCALAPPDATA=str(self.home), DSH_HOME=str(self.home / '.dsh'),
                   XDG_CONFIG_HOME=str(self.home / '.config'), GH_CONFIG_DIR=str(self.home / 'gh'),
                   GIT_CONFIG_NOSYSTEM='1', GIT_CONFIG_GLOBAL=str(self.home / '.gitconfig'),
                   GIT_ALLOW_PROTOCOL='file', GIT_TERMINAL_PROMPT='0', PYTHONNOUSERSITE='1')
        sandbox = patch.dict(os.environ, env, clear=True)
        sandbox.start()
        self.addCleanup(sandbox.stop)

    def command(self, *args):
        proc = subprocess.run([str(a) for a in args], cwd=self.home, text=True, capture_output=True,
                              stdin=subprocess.DEVNULL, timeout=30)
        self.assertEqual(0, proc.returncode, proc.stdout + proc.stderr)
        return proc.stdout

    def repo(self, name):
        path = self.home / name
        self.command('git', 'init', '-q', '-b', 'main', path)
        return path

    def commit(self, repo):
        self.command('git', '-C', repo, 'add', '.')
        self.command('git', '-C', repo, '-c', 'user.name=Fixture', '-c', 'user.email=test@example.invalid',
                     'commit', '-qm', 'fixture', '--allow-empty')

    @unittest.skipUnless(shutil.which('git'), 'requires Git')
    def test_configured_plugins_use_logged_in_gh_or_environment_token(self):
        repos = []
        for engine in ('vllm', 'sglang'):
            repo = self.repo(engine + '-plugin-FL')
            self.commit(repo)
            self.command('git', '-C', repo, 'remote', 'add', 'origin', 'https://github.com/fixture/' + repo.name)
            self.command('git', '-C', repo, 'update-ref', 'refs/remotes/origin/main', 'HEAD')
            repos.append(repo)
        agent = self.repo('existing agent checkout')
        self.commit(agent)
        output = self.home / 'settings'
        self.command(sys.executable, '-B', ROOT / 'dashboard.py', 'configure', '--non-interactive',
                     '--workspace', self.home / 'unused default workspace', '--vllm-repo', repos[0],
                     '--sglang-repo', repos[1], '--flagscale-repo', agent, '--output-dir', output)
        self.assertFalse((self.home / 'unused default workspace').exists())
        projects = json.loads((output / 'projects.json').read_text(encoding='utf-8'))['projects']
        self.assertEqual(['vllm', 'sglang'], [p['id'] for p in projects])
        for row, repo in zip(projects, repos):
            monitor = branch_monitor.BranchMonitor(output / row['monitor_config'])
            self.assertEqual(repo, monitor.repo)
            self.assertEqual(agent, Path(monitor.config['flagscale_repo']))
            url = f'https://api.github.com/repos/fixture/{repo.name}/pulls'
            # A signed-in gh serves the request without ever exporting its token.
            with patch.object(shutil, 'which', return_value='fixture-gh'), patch.object(
                    subprocess, 'run', return_value=subprocess.CompletedProcess([], 0, '[1]', '')) as gh, patch.object(
                    branch_monitor, 'urlopen', side_effect=AssertionError('unexpected HTTP fallback')):
                self.assertEqual([1], monitor._api_json('pulls', force=True))
                self.assertEqual(['fixture-gh', 'api', url], gh.call_args.args[0])
            for key in ('GITHUB_TOKEN', 'GH_TOKEN'):
                with self.subTest(engine=row['id'], token_env=key), patch.dict(os.environ, {key: 'fixture-token'}), patch.object(
                        shutil, 'which', return_value=None), patch.object(branch_monitor, 'urlopen', return_value=io.BytesIO(b'[2]')) as http:
                    self.assertEqual([2], monitor._api_json('pulls', force=True))
                    request = http.call_args.args[0]
                    self.assertEqual(url, request.full_url)
                    self.assertEqual('Bearer fixture-token', request.get_header('Authorization'))

    @unittest.skipUnless(shutil.which('git'), 'requires Git')
    def test_workspace_clones_missing_only_with_opt_in(self):
        names = ('vllm-plugin-FL', 'sglang-plugin-FL', 'FlagScale-Agent')
        remotes = {}
        for name in names:
            source = self.repo('origin ' + name)
            (source / 'upstream.txt').write_text(name, encoding='utf-8')
            self.commit(source)
            self.command('git', 'config', '--global', f'url.{source.as_uri()}.insteadOf',
                         f'https://github.com/flagos-ai/{name}.git')
            remotes[name] = source
        workspace, output = self.home / 'workspace', self.home / 'configs'
        configure = [sys.executable, '-B', ROOT / 'dashboard.py', 'configure', '--non-interactive',
                     '--workspace', workspace, '--output-dir', output, '--flagscale-python', sys.executable]
        denied = subprocess.run(configure, cwd=self.home, capture_output=True, stdin=subprocess.DEVNULL, timeout=30)
        self.assertNotEqual(0, denied.returncode)
        self.assertFalse(workspace.exists())
        self.assertFalse(output.exists())

        self.command(*configure, '--clone-missing')
        for name in names:
            self.assertEqual(name, (workspace / name / 'upstream.txt').read_text(encoding='utf-8'))
        for row in json.loads((output / 'projects.json').read_text(encoding='utf-8'))['projects']:
            cfg = json.loads((output / row['monitor_config']).read_text(encoding='utf-8'))
            self.assertEqual(workspace / (row['id'] + '-plugin-FL'), Path(cfg['repo']))
            self.assertEqual(workspace / 'FlagScale-Agent', Path(cfg['flagscale_repo']))
            self.assertEqual(Path(sys.executable).resolve(), Path(cfg['flagscale_python']))

        # A rerun must neither reset local edits nor fast-forward clean checkouts.
        for source in remotes.values():
            (source / 'new.txt').write_text('upstream update', encoding='utf-8')
            self.commit(source)
        dirty = workspace / names[0] / 'upstream.txt'
        dirty.write_text('local edit', encoding='utf-8')
        self.command(*configure, '--clone-missing', '--overwrite')
        self.assertEqual('local edit', dirty.read_text(encoding='utf-8'))
        for name in names:
            self.assertFalse((workspace / name / 'new.txt').exists())

    @unittest.skipUnless(shutil.which('git'), 'requires Git')
    def test_flagscale_auto_clone_and_local_checkout(self):
        source = self.repo('offline origin')
        skill = Path('flagscale_agent/skills/fixture/SKILL.md')
        (source / skill).parent.mkdir(parents=True)
        (source / skill).write_text('fixture', encoding='utf-8')
        knowledge = source / 'flagscale_agent/knowledge/knowledge_config.yaml'
        knowledge.parent.mkdir()
        knowledge.write_text('know-fixture:\n  docs:\n    - fixture.md\n', encoding='utf-8')
        self.commit(source)
        # Rewrite the production clone URL in the disposable Git config. Even an
        # incorrect rewrite cannot contact GitHub (GIT_ALLOW_PROTOCOL=file).
        self.command('git', 'config', '--global', f'url.{source.as_uri()}.insteadOf',
                     'https://github.com/flagos-ai/FlagScale-Agent.git')
        setup = [sys.executable, '-B', ROOT / 'scripts/setup_flagscale_agent.py']
        self.command(*setup)
        clone = self.home / '.dsh/FlagScale-Agent'
        self.assertTrue((clone / '.git').is_dir())
        for checkout, root in [(clone, self.home / '.dsh/flagscale-preset/skills'),
                               (source, self.home / 'local skills')]:
            if checkout == source:
                self.command(*setup, '--no-pull', '--checkout', source, '--skills-root', root)
            self.assertTrue((root / 'fixture/SKILL.md').samefile(checkout / skill))
            self.assertIn('know-fixture', (root / 'flagscale-knowledge/SKILL.md').read_text(encoding='utf-8'))

    def test_remembered_jumpserver_login_resumes_after_restart_with_expired_token(self):
        identity = {'base_url': 'https://inventory.example.test', 'username': 'fixture', 'password': 'test-only-password'}
        logins = []
        def request(method, url, *, headers, json_body, **kwargs):
            if method == 'POST' and url.endswith('/authentication/auth/'):
                logins.append(json_body)
                return 200, {'token': 'test-only-token-' + str(len(logins))}
            if method == 'GET' and url.partition('?')[0].endswith('/perms/users/my/assets/'):
                if expired and headers['Authorization'] == 'Bearer test-only-token-1':
                    return 401, {}
                return 200, {'count': 0, 'results': [], 'next': None}
            raise AssertionError((method, url))

        def settled(store):
            deadline = time.monotonic() + 5
            while time.monotonic() < deadline:
                state = store.snapshot()
                if not state['refreshing']:
                    self.assertTrue(state['authenticated'], state)
                    return state
                time.sleep(.01)
            self.fail('inventory did not settle')

        expired = False
        for first in (True, False):
            store = JumpServerInventory(self.home / 'inventory', requester=request,
                                        encrypt=lambda b: b[::-1], decrypt=lambda b: b[::-1])
            try:
                if first:
                    store.login({**identity, 'remember_password': True})
                else:
                    expired = True
                    store.resume()
                state = settled(store)
                self.assertTrue(state['password_saved'])
                self.assertEqual(1 if first else 2, len(logins))
                for secret in (identity['password'], 'test-only-token-'):
                    self.assertNotIn(secret, json.dumps(state))
                    self.assertNotIn(secret, store.path.read_text(encoding='utf-8'))
            finally:
                store.close()
        for body in logins:
            self.assertEqual((identity['username'], identity['password']), (body['username'], body['password']))
