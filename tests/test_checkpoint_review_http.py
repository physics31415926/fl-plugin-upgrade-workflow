"""Exercise operator authentication on an isolated loopback server/receipt store."""
import hashlib
import json
import secrets
import tempfile
import threading
import unittest
from http.client import HTTPConnection
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from fl_dashboard.projects.project_registry import ProjectContext, ProjectRegistry
from fl_dashboard.services.flflow import atomic_json, make_server


class CheckpointReviewHTTPTests(unittest.TestCase):
    def test_only_explicit_local_operator_review_can_verify(self):
        run_id, sid = 'a' * 32, 'b' * 32
        key = secrets.token_urlsafe(32)
        with tempfile.TemporaryDirectory() as temp:
            root = Path(temp)
            receipt = root / 'project-vllm' / 'workflow-receipts.json'
            atomic_json(receipt, {run_id: dict(run_id=run_id, project_id='vllm', executor='harness',
                                               steps=['准备', '适配'], kind='backend_adapt', session=sid,
                                               status='running', started_at='2026-01-01T00:00:00Z')})
            project = ProjectContext('vllm', 'vLLM', monitor=SimpleNamespace(config={'resource_state_dir': temp}))
            with patch.dict('os.environ', FL_CHECKPOINT_REVIEW_KEY_SHA256=hashlib.sha256(key.encode()).hexdigest()):
                server = make_server(None, '127.0.0.1', 0, registry=ProjectRegistry([project], multi_project=False))
            worker = threading.Thread(target=server.serve_forever, kwargs={'poll_interval': 0.02})
            worker.start()
            origin = f'http://127.0.0.1:{server.server_port}'

            def request(path, body=None, **headers):
                conn = HTTPConnection('127.0.0.1', server.server_port, timeout=4)
                try:
                    conn.request('GET' if body is None else 'POST', path, json.dumps(body) if body else None,
                                 {'Content-Type': 'application/json', **headers})
                    r = conn.getresponse()
                    return r.status, json.loads(r.read())
                finally:
                    conn.close()

            try:
                ctrl, review = '/api/workflow-control', '/api/workflow-checkpoint-review'
                report = dict(op='report_checkpoint', attempt=1, step=1, session=sid, summary='5 tests passed', evidence='CI job 42')
                self.assertEqual(request(ctrl, report)[0], 400)
                self.assertEqual(request(ctrl, report, **{'X-FL-Harness': 'local-client'})[1]['checkpoint']['status'], 'reported')
                enter_second = dict(op='report_step', session=sid, step=2)
                host = {'X-FL-Harness': 'local-client'}
                self.assertEqual(request(ctrl, enter_second, **host)[0], 400)
                preview = '/api/workflow-checkpoint-preview?project=vllm'
                checkpoint = dict(run_id=run_id, step=1, attempt=1)
                before = receipt.read_bytes()
                for headers in [{}, {'Origin': 'https://not-local.invalid'}, {'Origin': origin, **host},
                                {'Origin': origin, 'Host': 'not-local.invalid'}, {'Origin': origin, 'Sec-Fetch-Site': 'cross-site'}]:
                    self.assertEqual(request(preview, checkpoint, **headers)[0], 403)
                for bad in [dict(step=True), dict(run_id='another'), dict(attempt=2), dict(evidence='ci 10')]:
                    self.assertEqual(request(preview, {**checkpoint, **bad}, Origin=origin)[0], 400)
                code, audit = request(preview, checkpoint, Origin=origin)
                self.assertEqual(code, 200)
                self.assertEqual(set(audit), {'step', 'attempt', 'status', 'reason'})
                self.assertEqual((audit['step'], audit['attempt'], audit['status']), (1, 1, 'reported'))
                self.assertTrue(audit['reason'])
                self.assertEqual(receipt.read_bytes(), before)
                gate = request('/api/workflow-runs')[1]['runs'][0]['checkpoint_gate']
                self.assertEqual((gate['blocked'], gate['step'], gate['status']), (True, 1, 'reported'))
                user = dict(run_id=run_id, step=1, attempt=1, confirmed=True, review_key=key, status='verified')
                for extra in [{}, {'Origin': 'https://not-local.invalid'},
                              {'Origin': origin, 'X-FL-Harness': 'local-client', 'X-FL-Operator-UI': 'checkpoint'}]:
                    self.assertEqual(request(review, user, **extra)[0], 403)
                operator_ui = {'Origin': origin, 'X-FL-Operator-UI': 'checkpoint'}
                self.assertEqual(request(review, {**user, 'review_key': 'wrong'}, **operator_ui)[0], 403)
                self.assertEqual(request(review, {**user, 'confirmed': False}, **operator_ui)[0], 400)
                self.assertEqual(request(review, user, **operator_ui)[1]['checkpoint']['status'], 'verified')
                self.assertEqual(request(ctrl, enter_second, **host)[1]['step_progress']['current'], 2)
                snapshot = request('/api/workflow-runs')[1]
                self.assertTrue(snapshot['checkpoint_review_enabled'])
                self.assertTrue(snapshot['checkpoint_auto_review_enabled'])
                self.assertTrue(snapshot['checkpoint_preview_enabled'])
                history = snapshot['runs'][0]['checkpoints']
                self.assertEqual([c['source'] for c in history], ['agent', 'auto', 'operator'])
                self.assertEqual(history[1]['status'], 'reported')
                self.assertTrue(history[1]['reason'])
                self.assertNotIn(key, receipt.read_text())
                self.assertNotIn(key, str(snapshot))
            finally:
                server.shutdown()
                worker.join(2)
                server.server_close()
