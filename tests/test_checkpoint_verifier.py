"""Verifier rule tests: never consult a live workflow, GitHub, or GPU."""
import json
import subprocess
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace as NS
from unittest.mock import Mock, patch

from fl_dashboard.monitoring.branch_monitor import BranchMonitor
from fl_dashboard.services.checkpoint_verifier import evaluate_checkpoint
from fl_dashboard.services.flflow import canonical_config_sha256
from fl_dashboard.services.workflow_runs import PLANS, checkpoint_text

BASE, SHA, RUN = 'a' * 40, 'b' * 40, '20261201T120000Z-abcdef12'
START, EXEC, END, REPORT = [f'2026-12-01T12:00:0{n}+00:00' for n in range(4)]


class VerifierTest(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.root = Path(self.temp.name).resolve()
        self.repo = self.root / 'repo'
        self.repo.mkdir()
        self.m = Mock(spec=BranchMonitor)
        self.m.repo = self.repo
        self.m.config = {}
        self.m.github_repo = 'org/project'
        self.m._head.return_value = ('refs/remotes/upstream/main', BASE)
        self.m._git.return_value = NS(stdout=SHA)
        self.m._ancestor.return_value = True
        self.project = NS(id='vllm', engine_name='vllm', monitor=self.m, workflow=None)
        self.row = dict(run_id='c'*32, executor='harness', project_id='vllm', kind='version_upgrade',
                        branch='main', plugin_base_sha=BASE, target_vllm_ref='v1.0', backend='cuda',
                        steps=PLANS['version_upgrade'], approval={'confirmed': True})

    def report(self, n, evidence):
        return dict(source='agent', status='reported', attempt=1, step=n, label=self.row['steps'][n-1],
                    at=REPORT, attempt_started_at=START, summary='All tests passed', evidence=evidence)

    def expect(self, status, report):
        result = evaluate_checkpoint(self.project, self.row, report)
        self.assertEqual(result['status'], status, result)
        self.assertEqual(result['reason'], checkpoint_text(result, 'reason'))

    def bound(self, report):
        key = f"{report['step']}:{report['attempt']}"
        self.m.config['checkpoint_bindings'] = {self.row['run_id']: {key: report['evidence']}}

    def workflow(self):
        path = self.root / 'config.json'
        path.write_text('{}')
        platform = dict(name='cuda', test_commands=[dict(scope='unit', argv=['python', '{tool_dir}/scripts/strict_test.py', '--scope', 'unit'])])
        cfg = dict(repo=self.repo, upstream_repo=self.root/'upstream', plugin_base_sha=BASE,
                   target_vllm_ref='v1.0', target_vllm_commit='e'*40, platforms=[platform])
        self.project.workflow = NS(cfg=cfg, config_path=path, config_sha256=canonical_config_sha256({}), work_dir=self.root/'work', status=Mock())
        return self.project.workflow

    def artifacts(self, e, case, index):
        folder = self.root/'work'/'out'/(f'{index:03d}-' + '-'.join(filter(None,(case['task'],case['model'],case['case']))))
        folder.mkdir(parents=True, exist_ok=True)
        for key, name, text in [('junit','pytest-junit.xml','<testsuite><testcase/><testcase/></testsuite>'),
                                ('runner_report','test-results-cuda.xml','<testsuite><testcase/></testsuite>'),
                                ('log','console.log','[run] Cases: 1\n[run] Command: python -m pytest test.py\n')]:
            path = folder/name
            path.write_text(text); case[key] = str(path)
        e['artifacts_dir'] = str(folder.parent)

    def test_real_git_preflight_short_pin_and_dirty_tree(self):
        engine = self.workflow()
        def git(path, *args):
            return subprocess.run(['git', '-C', str(path), *args], capture_output=True, check=True, text=True)
        for path in (self.repo, engine.cfg['upstream_repo']):
            path.mkdir(exist_ok=True)
            git(path, 'init', '-q')
            git(path, '-c', 'user.name=Test', '-c', 'user.email=t@example.invalid', 'commit', '-qm', 'base', '--allow-empty')
        base = git(self.repo, 'rev-parse', 'HEAD').stdout.strip()
        engine.cfg['plugin_base_sha'] = base
        git(engine.cfg['upstream_repo'], 'tag', 'v1.0')
        engine.cfg['target_vllm_commit'] = git(engine.cfg['upstream_repo'], 'rev-parse', 'HEAD').stdout.strip()
        git(self.repo, 'update-ref', 'refs/remotes/upstream/main', base)
        self.project.monitor = BranchMonitor({'repo': str(self.repo), 'branch':'main'})
        self.row['plugin_base_sha'] = base[:12]
        r = self.report(2, 'git ' + base)
        self.expect('verified', r)
        (self.repo/'untracked').touch()
        self.expect('failed', r)
        self.expect('reported', self.report(2, 'looks good'))

    def test_environment_requires_exact_target_and_fresh_probe(self):
        r = self.report(1, 'env probe-1 ' + BASE)
        path = self.root/'probe.json'
        self.m.config.update(checkpoint_environment_file=str(path), checkpoint_environment={'cuda':
                dict(device_type='cuda', device_model='GPU', packages={'vllm':'1.0', 'torch':'2.0'})})
        probe = dict(self.row, target_ref='v1.0', commit=BASE, step=1, attempt=1, probe_id='probe-1', schema_version=1,
                     started_at=EXEC, finished_at=END, device_available=True, tensor_roundtrip=True, device_type='cuda', device_model='GPU',
                     packages={'vllm':'1.0', 'torch':'2.0'})
        for diff, status in [({}, 'verified'), ({'run_id':'another'}, 'reported'), ({'attempt':2}, 'reported'),
                             ({'started_at':START}, 'reported'), ({'device_available':False}, 'failed'), ({'tensor_roundtrip':False}, 'failed'),
                             ({'packages':{'torch':'2.0'}}, 'reported'), ({'packages':{'vllm':'0.9','torch':'2.0'}}, 'failed')]:
            with self.subTest(diff=diff):
                path.write_text(json.dumps({**probe, **diff}))
                self.expect(status, r)

    def environment_probe(self, **diff):
        probe = dict(self.row, target_ref='v1.0', commit=BASE, step=1, attempt=1, probe_id='probe-1', schema_version=1,
                     started_at=EXEC, finished_at=END, device_available=True, tensor_roundtrip=True, device_type='cuda',
                     device_model='GPU', packages={'vllm': '1.0', 'torch': '2.0'})
        probe.update(diff)
        return probe

    def test_environment_falls_back_to_measured_facts_without_policy(self):
        r = self.report(1, 'env probe-1 ' + BASE)
        path = self.root/'probe-fallback.json'
        self.m.config.update(checkpoint_environment_file=str(path))
        probe = self.environment_probe()
        for diff, status in [({}, 'verified'),
                             ({'device_model': 'any measured GPU'}, 'verified'),
                             ({'packages': {'vllm': '1.0'}}, 'verified'),
                             ({'packages': {'vllm': '1.0+cu121'}}, 'verified'),
                             ({'packages': {'vllm': '0.9'}}, 'failed'),
                             ({'packages': {'torch': '2.0'}}, 'reported'),
                             ({'packages': {}}, 'reported'),
                             ({'device_type': ''}, 'reported'),
                             ({'device_model': ''}, 'reported')]:
            with self.subTest(diff=diff):
                path.write_text(json.dumps({**probe, **diff}))
                self.expect(status, r)

    def test_environment_fallback_derives_engine_version_from_target_ref(self):
        self.row['target_vllm_ref'] = 'v1.0+cu121'
        r = self.report(1, 'env probe-1 ' + BASE)
        path = self.root/'probe-fallback-plus.json'
        self.m.config.update(checkpoint_environment_file=str(path))
        probe = self.environment_probe(target_ref='v1.0+cu121', packages={'vllm': '1.0+cu121'})
        path.write_text(json.dumps(probe))
        self.expect('verified', r)
        # An explicit local version in the target must match the full measured version.
        path.write_text(json.dumps({**probe, 'packages': {'vllm': '1.0'}}))
        self.expect('failed', r)

    def test_environment_partial_policy_keeps_declared_constraints(self):
        r = self.report(1, 'env probe-1 ' + BASE)
        path = self.root/'probe-partial.json'
        self.m.config.update(checkpoint_environment_file=str(path))
        probe = self.environment_probe()
        # Valid packages without device expectations: device facts come from the receipt.
        self.m.config['checkpoint_environment'] = {'cuda': {'packages': {'vllm': '1.0', 'torch': '2.0'}}}
        path.write_text(json.dumps({**probe, 'device_type': 'npu', 'device_model': 'other GPU'}))
        self.expect('verified', r)
        path.write_text(json.dumps({**probe, 'packages': {'vllm': '1.0', 'torch': '2.1'}}))
        self.expect('failed', r)
        # Device expectations without package rules: only the engine is checked.
        self.m.config['checkpoint_environment'] = {'cuda': {'device_type': 'cuda', 'device_model': 'GPU'}}
        path.write_text(json.dumps({**probe, 'packages': {'vllm': '1.0', 'torch': '9.9'}}))
        self.expect('verified', r)
        path.write_text(json.dumps({**probe, 'device_model': 'other GPU'}))
        self.expect('failed', r)
        # A single declared device field is still enforced exactly.
        self.m.config['checkpoint_environment'] = {'cuda': {'device_type': 'cuda'}}
        path.write_text(json.dumps({**probe, 'device_model': 'other GPU'}))
        self.expect('verified', r)
        path.write_text(json.dumps({**probe, 'device_type': 'cpu'}))
        self.expect('failed', r)

    def test_environment_non_release_ref_still_needs_policy_binding(self):
        self.row['target_vllm_ref'] = 'main-nightly'
        r = self.report(1, 'env probe-1 ' + BASE)
        path = self.root/'probe-branch.json'
        self.m.config.update(checkpoint_environment_file=str(path))
        probe = self.environment_probe(target_ref='main-nightly', packages={'vllm': '1.0'})
        path.write_text(json.dumps(probe))
        result = evaluate_checkpoint(self.project, self.row, r)
        self.assertEqual(result['status'], 'reported')
        self.assertIn('项目没有为该非发布版本引用绑定目标引擎软件包。', result['reason'])
        self.m.config['checkpoint_environment'] = {'cuda': {'target_ref': 'main-nightly',
                                                            'packages': {'vllm': '1.0', 'torch': '2.0'}}}
        path.write_text(json.dumps({**probe, 'packages': {'vllm': '1.0', 'torch': '2.0'}}))
        self.expect('verified', r)
        # A matching ref still cannot fall back to the engine version for a non-release target.
        self.m.config['checkpoint_environment'] = {'cuda': {'target_ref': 'main-nightly'}}
        path.write_text(json.dumps(probe))
        self.expect('reported', r)

    def runner(self):
        e = self.workflow()
        r = self.report(5, f'flflow {RUN} {SHA}')
        self.bound(r)
        case = dict(task='unit', model='', case='', executed=2, passed=2, collected=2, failed=0, skipped=0,
                    errors=0, exit_code=0, issues=[], pytest_invocations_verified=True)
        evidence = dict(cases=[case], platform='cuda', scope='unit', target_vllm_commit=e.cfg['target_vllm_commit'],
                        target_vllm_ref='v1.0', plugin_head=SHA, plugin_commit=SHA, plugin_commit_verified=True,
                        status='passed', expected_installed_version='1.0', installed_vllm_version='1.0', issues=[],
                        executed=2, passed=2, failed=0, skipped=0)
        command = dict(label='test-unit', started_at=EXEC, finished_at=END, status='passed', exit_code=0)
        att = dict(number=1, started_at=EXEC, finished_at=END, status='passed', plugin_commit=SHA,
                   tests={'unit':dict(status='passed', evidence=evidence)}, commands=[command], config_sha256=e.config_sha256)
        state = dict(e.cfg, run_id=RUN, dry_run=False, config_sha256=e.config_sha256, latest_config_sha256=e.config_sha256,
                     platforms={'cuda': dict(attempts=[att], status='passed')})
        e.status.return_value = state
        self.artifacts(evidence, case, 1)
        return r, state, att, evidence, case

    def test_strict_runner_rejects_old_or_partial_success(self):
        r, state, att, evidence, case = self.runner()
        self.expect('verified', r)
        for obj, key, wrong in [(state, 'dry_run', True), (att, 'number', 2), (att, 'started_at', START),
                                (att, 'plugin_commit', BASE), (att, 'commands', []), (evidence, 'platform', 'other'),
                                (evidence, 'passed', 1), (case, 'pytest_invocations_verified', False), (case,'skipped',1),
                                (case,'case','unrelated'), (case,'executed',0), (case,'executed', True)]:
            with self.subTest(key=key, wrong=wrong):
                orig = obj[key]; obj[key] = wrong
                self.expect('reported', r)
                obj[key] = orig
        att['tests']['unit']['status'] = att['commands'][0]['status'] = 'failed'
        self.expect('failed', r)
        self.m.config.clear()
        self.expect('reported', r)

    def test_runner_requires_full_e2e_case_set(self):
        r, state, att, e, case = self.runner()
        import hashlib
        path = self.root/'cases.json'
        path.write_text(json.dumps([dict(task='infer',model='M',case='one'), dict(task='infer',model='M',case='two')]))
        engine = self.project.workflow
        engine.protected_tool_hashes = {path: hashlib.sha256(path.read_bytes()).hexdigest()}
        cmd = engine.cfg['platforms'][0]['test_commands'][0]
        cmd.update(scope='e2e', argv=['python','{tool_dir}/scripts/strict_test.py','--cases-json',str(path)])
        att['tests']['e2e'] = att['tests'].pop('unit'); att['commands'][0]['label']='test-e2e'
        e['scope']='e2e'; case.update(task='infer',model='M',case='one')
        self.expect('reported', r)
        e['cases'].append(dict(case,case='two')); e.update(executed=4,passed=4)
        for index, one in enumerate(e['cases'], 1):
            self.artifacts(e, one, index)
        self.expect('verified', r)
        Path(case['junit']).write_text('<testsuite><testcase><skipped/></testcase></testsuite>')
        self.expect('reported', r)

    def test_ci_only_complete_latest_backend_jobs(self):
        r = self.report(7, f'ci 42 {SHA}')
        self.bound(r)
        jobname = 'test-cuda / unit'
        self.m.config['checkpoint_ci']={'cuda':dict(workflow_id=11, required_jobs=[jobname])}
        self.m._ci_job_kind.side_effect=lambda be,job: 'test' if job['name'].startswith('test-cuda / ') else None
        self.m.pins.return_value = {'cuda':3}
        self.m._pr_ci_run_matches.side_effect=lambda run,pr,sha: run['head_sha']==sha
        run=dict(id=42, run_attempt=2, head_sha=SHA,workflow_id=11, status='completed', conclusion='failure',run_started_at=EXEC,updated_at=END)
        job=dict(name=jobname,run_id=42,run_attempt=2,head_sha=SHA,status='completed',conclusion='success',started_at=EXEC,completed_at=END)
        replies={'pulls/3':dict(number=3,state='open',base=dict(ref='main',sha=BASE),head=dict(sha=SHA)),
                 f'actions/workflows/11/runs?head_sha={SHA}&event=pull_request&per_page=100':dict(workflow_runs=[run],total_count=1),
                 'actions/runs/42/attempts/2/jobs?per_page=100':dict(jobs=[job],total_count=1)}
        def api(path,force):
            self.assertIs(force,True)
            return replies[path]
        self.m._api.side_effect=api
        self.expect('verified',r)
        for k,v,status in [('head_sha',BASE,'reported'), ('run_attempt',1,'reported'), ('conclusion','skipped','reported'),
                           ('conclusion','failure','failed'),('started_at',START,'reported')]:
            orig=job[k]; job[k]=v
            self.expect(status,r); job[k]=orig
        self.m.config['checkpoint_ci']['cuda']['required_jobs'].append('test-other / unit')
        self.expect('reported',r)
        self.m.config['checkpoint_ci']['cuda']['required_jobs'].pop()
        page=replies[f'actions/workflows/11/runs?head_sha={SHA}&event=pull_request&per_page=100']
        page['total_count']=2
        self.expect('reported',r)
        page['workflow_runs'].append(dict(run,id=43))
        self.expect('reported',r)

    def test_unprovable_stages_and_private_errors_stay_reported(self):
        for n in range(1,8):
            self.expect('reported',self.report(n,'passed'))
        self.row.pop('approval')
        self.expect('reported',self.report(6,'already confirmed'))
        self.row['kind']='backend_adapt'; self.row['steps']=PLANS['backend_adapt']
        for n in range(1,7):
            self.expect('reported',self.report(n,'all OK'))
        self.project.monitor=None
        self.expect('reported',self.report(1,'any'))

    def test_configuration_gaps_are_reported_with_config_missing(self):
        self.project.monitor = None
        gap = evaluate_checkpoint(self.project, self.row, self.report(1, 'env probe-1 ' + BASE))
        self.assertEqual(gap['status'], 'reported')
        self.assertIs(gap.get('config_missing'), True)
        self.project.monitor = self.m
        plain = evaluate_checkpoint(self.project, self.row, self.report(1, 'not an env probe'))
        self.assertEqual(plain['status'], 'reported')
        self.assertNotIn('config_missing', plain)
        ai_gap = evaluate_checkpoint(self.project, self.row, self.report(3, 'review ' + BASE + ' ' + SHA), allow_ai=True)
        self.assertEqual(ai_gap['status'], 'reported')
        self.assertIs(ai_gap.get('config_missing'), True)
        manual = evaluate_checkpoint(self.project, self.row, self.report(6, 'passed'))
        self.assertEqual(manual['status'], 'reported')
        self.assertNotIn('config_missing', manual)

    @patch('fl_dashboard.services.ai_checkpoint_review.evaluate_ai_checkpoint')
    def test_ai_routing_allowlist_requires_real_decision(self, ai):
        for kind, plan in PLANS.items():
            self.row.update(kind=kind, steps=plan)
            for n, label in enumerate(plan, 1):
                with self.subTest(label=label):
                    ai.reset_mock()
                    r = self.report(n, 'review ' + BASE + ' ' + SHA)
                    ai.return_value = dict(status='verified', reason='AI checked evidence', review_method='ai')
                    self.expect('reported', r)  # Default is safe for preview and offline tools.
                    ai.assert_not_called()
                    actual = evaluate_checkpoint(self.project, self.row, r, allow_ai=True)
                    if label in ('差异分析', '兼容适配', '复现定位', '后端适配'):
                        ai.assert_called_once_with(self.project, self.row, r)
                        self.assertEqual(actual, ai.return_value)
                        ai.return_value = dict(status='verified', reason='No model decision')
                        self.assertEqual(evaluate_checkpoint(self.project, self.row, r, allow_ai=True)['status'], 'reported')
                    else:
                        ai.assert_not_called()
                        self.assertEqual(actual['status'], 'reported')
