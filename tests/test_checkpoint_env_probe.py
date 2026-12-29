import argparse
from concurrent.futures import ThreadPoolExecutor
import contextlib
import io
import json
from pathlib import Path
import subprocess
import sys
import tempfile
from types import SimpleNamespace
import unittest
from unittest.mock import patch

from scripts import checkpoint_env_probe as probe


class ProbeTests(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        root = Path(temp.name).resolve()
        self.checkout = root / 'candidate'
        self.checkout.mkdir()
        self.git('init', '-q', '-b', 'release')
        self.git('-c', 'user.name=fixture', '-c', 'user.email=test@example.invalid',
                 '-c', 'commit.gpgsign=false', 'commit', '-qm', 'fixture', '--allow-empty')
        self.sha = self.git('rev-parse', 'HEAD')
        self.receipt = root / 'latest.json'
        self.monitor = root / 'monitor.json'
        self.required = {'vllm': '0.24.0', 'torch': '2.6.0'}
        self.policy = {'device_type': 'cuda', 'device_model': 'NVIDIA test GPU', 'packages': self.required}
        self.configure()
        self.args = argparse.Namespace(checkout=self.checkout, monitor=self.monitor, run_id='run-123',
                                       project_id='vllm', step=2, attempt=1, backend='cuda', target_ref='v0.24.0')

    def configure(self, backend='cuda', path=None, policy=True):
        config = {'checkpoint_environment_file': str(path or self.receipt)}
        if policy:
            config['checkpoint_environment'] = {backend: self.policy}
        self.monitor.write_text(json.dumps(config), encoding='utf-8')

    def git(self, *args):
        return subprocess.run(['git', '-C', str(self.checkout), *args], check=True,
                              capture_output=True, text=True).stdout.strip()

    def fake_torch(self, device='cuda', values=None):
        gpu = SimpleNamespace(type=device, index=0)
        class Tensor:
            def __init__(self, data):
                self.data = data
                self.device = gpu
            def __add__(self, scalar):
                return Tensor([v + scalar for v in self.data])
            def cpu(self):
                return self
            def tolist(self):
                return self.data if values is None else values
        return SimpleNamespace(version=SimpleNamespace(cuda='12.4', hip=None),
                               cuda=SimpleNamespace(is_available=lambda: True, device_count=lambda: 1,
                                                    current_device=lambda: 0, get_device_name=lambda _: 'NVIDIA test GPU'),
                               int32=1, device=lambda kind, i: SimpleNamespace(type=kind, index=i),
                               tensor=lambda data, **kwargs: Tensor(data))

    def measure(self, torch, packages=None):
        def version(name):
            versions = self.required if packages is None else packages
            if name not in versions:
                raise probe.metadata.PackageNotFoundError(name)
            return versions[name]
        out = io.StringIO()
        with patch.dict(sys.modules, {'torch': torch}), patch.object(probe.metadata, 'version', version), contextlib.redirect_stdout(out):
            code = probe.run(self.args)
        record = json.loads(self.receipt.read_text())
        self.assertRegex(out.getvalue(), '^env [0-9a-f]{32} ' + self.sha + '\n$')
        self.assertIn(record['probe_id'], out.getvalue())
        return code, record

    def test_real_checkout_bound_to_measured_facts(self):
        code, record = self.measure(self.fake_torch())
        self.assertEqual(code, 0)
        self.assertEqual(record['commit'], self.sha)
        self.assertEqual(record['branch'], 'release')
        self.assertEqual(record['packages'], self.required)
        self.assertIs(record['tensor_roundtrip'], True)
        self.assertEqual(record['device_model'], 'NVIDIA test GPU')
        for field in ('target_ref', 'project_id', 'step', 'attempt', 'run_id', 'backend'):
            self.assertEqual(record[field], getattr(self.args, field))
        self.assertLessEqual(record['started_at'], record['finished_at'])
        self.assertNotIn(str(self.checkout), json.dumps(record))

    def test_incomplete_wrong_device_and_roundtrip_do_not_pass(self):
        for torch in (self.fake_torch('cpu'), self.fake_torch(values=[17, 25]), None):
            with self.subTest(torch=torch):
                self.assertEqual(self.measure(torch)[0], 1)
        for versions in ({'torch': '2.6.0'}, {'torch': '2.7.0', 'vllm': '0.24.0'}):
            code, record = self.measure(self.fake_torch(), versions)
            self.assertEqual(code, 1)
            self.assertEqual(record['packages'], versions)
        self.policy['device_model'] = 'different expected model'
        self.configure()
        code, record = self.measure(self.fake_torch())
        self.assertEqual(code, 1)
        self.assertEqual(record['device_model'], 'NVIDIA test GPU')

    def test_hip_unavailable_or_unsupported_backend_never_pass(self):
        hip = self.fake_torch()
        hip.version.hip = '6.0'
        down = self.fake_torch()
        down.cuda.is_available = lambda: False
        for torch in (hip, down):
            code, record = self.measure(torch)
            self.assertEqual(code, 1)
            self.assertIs(record['device_available'], False)
        self.args.backend = 'ascend'
        self.configure('ascend')
        code, record = self.measure(self.fake_torch())
        self.assertEqual(code, 1)
        self.assertNotIn('device_available', record)

    def test_input_and_output_trust_boundaries(self):
        for path in ('relative.json', self.checkout / 'receipt.json', self.monitor):
            self.configure(path=path)
            with self.assertRaises(ValueError):
                probe.run(self.args)
        self.configure()
        self.git('checkout', '-q', '--detach')
        with self.assertRaises(subprocess.CalledProcessError):
            probe.run(self.args)
        self.assertFalse(self.receipt.exists())

    def test_changed_checkout_not_published(self):
        with patch.object(probe, 'checkout_identity', side_effect=[('release', self.sha), ('release', '1'*40)]), \
                patch.object(probe, 'observations', return_value={}):
            with self.assertRaisesRegex(ValueError, 'changed'):
                probe.run(self.args)
        self.assertFalse(self.receipt.exists())

    def test_engine_policy_must_match_scheduled_version(self):
        self.args.target_ref = 'v0.24.1'
        with self.assertRaisesRegex(ValueError, 'engine version'):
            probe.run(self.args)
        self.assertFalse(self.receipt.exists())

    def test_absent_policy_measures_device_and_requires_only_engine(self):
        self.configure(policy=False)
        code, record = self.measure(self.fake_torch())
        self.assertEqual(code, 0)
        self.assertEqual(record['packages'], {'vllm': '0.24.0'})
        self.assertEqual(record['device_type'], 'cuda')
        self.assertEqual(record['device_model'], 'NVIDIA test GPU')
        code, record = self.measure(self.fake_torch(), {'vllm': '0.25.0'})
        self.assertEqual(code, 1)
        self.assertEqual(record['packages'], {'vllm': '0.25.0'})
        code, record = self.measure(self.fake_torch(), {})
        self.assertEqual(code, 1)
        self.assertEqual(record['packages'], {})
        down = self.fake_torch()
        down.cuda.is_available = lambda: False
        self.assertEqual(self.measure(down)[0], 1)

    def test_absent_policy_requires_version_like_target_ref(self):
        self.configure(policy=False)
        self.args.target_ref = 'release'
        with self.assertRaisesRegex(ValueError, 'incomplete environment policy'):
            probe.run(self.args)
        self.assertFalse(self.receipt.exists())
        self.args.target_ref = 'v0.24.0+cu124'
        code, record = self.measure(self.fake_torch(), {'vllm': '0.24.0+cu124'})
        self.assertEqual(code, 0)
        self.assertEqual(record['packages'], {'vllm': '0.24.0+cu124'})

    def test_existing_partial_policy_or_other_backend_policy(self):
        self.monitor.write_text(json.dumps({'checkpoint_environment': {'cuda': {'packages': self.required}},
                                            'checkpoint_environment_file': str(self.receipt)}), encoding='utf-8')
        with self.assertRaisesRegex(ValueError, 'incomplete environment policy'):
            probe.run(self.args)
        self.assertFalse(self.receipt.exists())
        # A policy for another backend does not count as this backend's policy.
        self.monitor.write_text(json.dumps({'checkpoint_environment': {'ascend': self.policy},
                                            'checkpoint_environment_file': str(self.receipt)}), encoding='utf-8')
        code, record = self.measure(self.fake_torch())
        self.assertEqual(code, 0)
        self.assertEqual(record['packages'], {'vllm': '0.24.0'})

    def test_atomic_bounded_latest_receipt(self):
        records = [{'i': i, 'facts': str(i)*4096} for i in range(8)]
        with ThreadPoolExecutor(max_workers=4) as pool:
            list(pool.map(lambda r: probe.publish(self.receipt, r), records))
        latest = json.loads(self.receipt.read_text())
        self.assertIn(latest, records)
        with patch.object(probe.os, 'replace', side_effect=OSError('unavailable')):
            with self.assertRaises(OSError):
                probe.publish(self.receipt, {'other': True})
        self.assertEqual(json.loads(self.receipt.read_text()), latest)
        self.assertFalse(list(self.receipt.parent.glob('.checkpoint-*')))

    def test_cli_no_declared_sha_or_custom_measurement(self):
        command = [sys.executable, '-I', str(Path(probe.__file__).resolve()), '--checkout', str(self.checkout),
                   '--monitor', str(self.monitor), '--project-id', 'vllm', '--backend', 'unknown', '--run-id', 'run',
                   '--step', '1', '--attempt', '1', '--target-ref', 'v0.24.0']
        self.configure('unknown')
        for flag in ('--commit', '--device-model', '--packages', '--command', '--branch'):
            bad = subprocess.run(command + [flag, 'untrusted'], capture_output=True, text=True)
            self.assertEqual(bad.returncode, 2)
            self.assertIn('unrecognized arguments', bad.stderr)
        result = subprocess.run(command, capture_output=True, text=True)
        self.assertEqual(result.returncode, 1)
        self.assertRegex(result.stdout, '^env [0-9a-f]{32} ' + self.sha + '\n$')
