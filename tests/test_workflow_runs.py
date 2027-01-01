"""Local workflow bridge tests. No model, remote host or GPU required."""
import json
import tempfile
import threading
import unittest
from pathlib import Path
from unittest.mock import Mock, patch
from types import SimpleNamespace

from fl_dashboard.projects.project_registry import ProjectContext
from fl_dashboard.services.flflow import atomic_json
from fl_dashboard.services.workflow_runs import PLANS, PR_FORMAT, WorkflowRuns, specification


class WorkflowTests(unittest.TestCase):
    def test_offline_creation_plans_match_the_dashboard(self):
        guide = Path(__file__).resolve().parents[1] / "web/react/workflow-guide.js"
        plans = guide.read_text(encoding="utf-8").split("const creationPlans = ", 1)[1].split(";", 1)[0]
        self.assertEqual(json.loads(plans), PLANS)

    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        # Keep the fixture local to the two projects. Restoring all of
        # os.environ drops empty Git configuration values on Windows.
        settings = SimpleNamespace(snapshot=lambda: {"agent_path": str(self.root)})
        self.project = ProjectContext("vllm", "vLLM", flagscale_settings=settings)
        self.other = ProjectContext("sglang", "SGLang", engine_name="sglang", flagscale_settings=settings)
        self.runs = WorkflowRuns(self.root, atomic_json)
        self.key = "d" * 32
        self.session = "session-12345678-1234-1234-1234-123456789abc"
        self.precision_skill = self.root / "flagscale_agent/skills/infer-precision-check/SKILL.md"
        self.precision_skill.parent.mkdir(parents=True)
        self.precision_skill.write_text("test", encoding="utf-8")
        for engine in ("vllm", "sglang"):
            for task in ("plugin-upgrade", "hw-adapt"):
                path = self.root / "flagscale_agent" / "skills" / f"infer-{engine}-{task}" / "SKILL.md"
                path.parent.mkdir(parents=True)
                path.write_text("test", encoding="utf-8")

    def send(self, op, **opts):
        return self.runs.control(self.project, {"op": op, "run_id": self.key, **opts})

    def create(self, **opts):
        return self.send("create", request_id=self.key, branch="dev/test", goal="Dry check", **opts)

    def test_preview_returns_structured_prompt(self):
        """specification() builds the same prompt that workflow-preview exposes."""
        for project in [self.project, self.other]:
            for kind in PLANS:
                spec = specification(project, dict(branch="main", kind=kind, backend="ascend", upstream="v0.8.5"))
                prompt = spec["prompt"]
                self.assertIn("main", prompt)
                self.assertIn(spec["skill"], prompt)
                self.assertEqual(spec["steps"], PLANS[kind])
                # prompt begins with the goal line
                self.assertTrue(prompt.startswith("本次任务："))
                # the structured prompt carries the plan steps
                for step in PLANS[kind]:
                    self.assertIn(step, prompt)

    def test_only_upgrades_default_to_cuda(self):
        for project in (self.project, self.other):
            for extra in ({}, {"kind": "version_upgrade", "backend": " "}):
                spec = specification(project, {"branch": "main", **extra})
                self.assertEqual(spec["backend"], "cuda")
                self.assertIn("后端 cuda", spec["prompt"])
            with self.assertRaisesRegex(ValueError, "Missing backend"):
                specification(project, {"branch": "main", "kind": "backend_adapt"})
            self.assertEqual(specification(project, {"branch": "main", "backend": "ascend"})["backend"], "ascend")

    def test_precision_uses_shared_skill_and_same_framework_baseline(self):
        data = dict(kind="precision_check", branch="main", backend="ascend")
        for project in (self.project, self.other):
            with self.assertRaisesRegex(ValueError, "Missing backend"):
                specification(project, dict(data, backend=" "))
            spec = specification(project, data)
            self.assertEqual(spec["skill"], "infer-precision-check")
            self.assertEqual(spec["steps"][-1], "精度对齐报告")
            for term in (str(self.precision_skill.resolve()), "同框架同版本", "固定前缀", "验收范围与阈值",
                         "acceptance-evidence.md", "fixed-prefix-consistency.md", "INCOMPLETE", "STALE"):
                self.assertIn(term, spec["prompt"])
            self.assertNotIn("PR 与 CI", spec["prompt"])
            self.assertEqual(specification(project, dict(data, goal=spec["prompt"])), spec)
        self.precision_skill.unlink()
        with self.assertRaisesRegex(ValueError, "infer-precision-check"):
            specification(self.other, data)

    def test_precision_records_measurements_without_granting_acceptance(self):
        cmd = self.create(kind="precision_check", backend="ascend", direct=True)["command"]
        self.assertIn("record_only", cmd["prompt"])
        self.report(cmd, "created", session=self.session)
        self.report(cmd, "accepted", session=self.session)
        self.verify(1)
        row = self.runs.rows[self.key]
        last = len(row["steps"])
        with self.assertRaisesRegex(ValueError, "Checkpoint gate"):
            self.send("report_step", session=self.session, step=last)
        for n in range(2, last + 1):
            self.send("report_step", session=self.session, step=n)
            reply = self.send("report_checkpoint", session=self.session, step=n, attempt=1,
                              summary="Measurement collected", evidence=f"precision case {n}")
            self.assertEqual(reply["verification"]["status"], "reported")
            self.assertEqual(bool(reply["verification"].get("record_only")), n < last)
        self.assertEqual(self.runs.checkpoint_gate(row)["step"], last)
        self.assertEqual(self.runs.idle_state(row), "idle")
        self.runs.review(self.project, dict(run_id=self.key, step=last, attempt=1, confirmed=True, status="verified"))
        self.assertIsNone(self.runs.checkpoint_gate(row))
        self.send("report_checkpoint", session=self.session, step=3, attempt=2,
                  summary="Reference changed", evidence="precision case 3b")
        self.assertEqual(self.runs.checkpoint_gate(row)["status"], "stale")

    def test_precision_flagscale_device_receives_its_own_plan(self):
        create = Mock(return_value={"id": "task"})
        self.runs.flagscale(self.other, dict(request_id=self.key, kind="precision_check", backend="ascend"),
                            dict(branch="main", profile_id="fixture", goal="test model"),
                            create, lambda key: {"id": key, "status": "running"}, prepare=lambda p: dict(p))
        payload = create.call_args.args[0]
        self.assertEqual(payload["workflow_kind"], "precision_check")
        self.assertIn("infer-precision-check", payload["goal"])
        self.assertIn("record_only", payload["goal"])
        self.assertIn("8. 精度对齐报告", payload["goal"])

    def test_skills_and_steps(self):
        for project in [self.project, self.other]:
            for kind, suffix in [("version_upgrade", "plugin-upgrade"), ("backend_adapt", "hw-adapt")]:
                spec = specification(project, dict(branch="main", kind=kind, backend="test"))
                self.assertEqual(spec["steps"], PLANS[kind])
                self.assertEqual(spec["steps"][0], "环境准备")
                self.assertEqual(spec["steps"][-1], "PR 与 CI 核查")
                self.assertEqual("新版本支持模型测试" in spec["steps"], kind == "version_upgrade")
                skill = f"infer-{project.engine_name}-{suffix}"
                path = self.root / "flagscale_agent" / "skills" / skill / "SKILL.md"
                self.assertIn(str(path.resolve()), spec["prompt"])
                path.unlink()
                with self.assertRaisesRegex(ValueError, skill):
                    specification(project, dict(branch="main", kind=kind, backend="test"))
        for heading in ("PR Category", "PR Type", "Description", "Related Issues", "Changes", "Testing", "Checklist"):
            self.assertIn("### " + heading, PR_FORMAT)

    def report(self, cmd, state, **body):
        return self.send("report", ticket=cmd["ticket"], state=state, **body)

    def verify(self, n, attempt=1):
        self.send("report_checkpoint", session=self.session, step=n, attempt=attempt, summary="Test passed", evidence="CI job 42")
        return self.runs.review(self.project, dict(run_id=self.key, step=n, attempt=attempt, confirmed=True, status="verified"))

    def test_steps_are_explicit_session_scoped_and_persisted(self):
        cmd = self.create(direct=True)["command"]
        self.assertIn("action=report_step", cmd["prompt"])
        self.assertIn("project=vllm", cmd["prompt"])
        self.assertIsNone(self.runs.view([self.project])[0]["step_progress"])
        with self.assertRaises(ValueError):
            self.send("report_step", session=self.session, step=1)
        self.report(cmd, "created", session=self.session)
        self.report(cmd, "accepted", session=self.session)
        for step in (0, 8, True, 1.0, "1", 6):
            with self.subTest(step=step), self.assertRaises(ValueError):
                self.send("report_step", session=self.session, step=step)
        with self.assertRaises(ValueError):
            self.runs.control(self.other, dict(op="report_step", session=self.session, step=2))
        with self.assertRaises(ValueError):
            self.send("report_step", session="wrong", step=2)
        self.verify(1)
        self.verify(2)
        self.send("report_step", session=self.session, step=3)
        self.assertEqual(self.runs.rows[self.key]["status"], "accepted")
        self.report(cmd, "idle", session=self.session)
        restored = WorkflowRuns(self.root, atomic_json).view([self.project])[0]
        self.assertEqual(restored["step_progress"], {"current": 3, "total": 7, "label": "差异分析"})
        self.assertEqual(restored["status"], "idle")
        with self.assertRaises(ValueError):
            self.send("report_step", session=self.session, step=4)
        self.send("poll")
        for n in [3, 4, 5]:
            self.verify(n)
        self.send("confirm", confirmed=True, scope="test")
        confirm = self.send("poll")["command"]
        self.assertIn("action=report_step", confirm["prompt"])
        self.report(confirm, "accepted", session=self.session)
        self.send("report_step", session=self.session, step=6)
        self.assertEqual(self.runs.rows[self.key]["step_progress"]["label"], "新版本支持模型测试")

    def test_operator_continue_uses_original_session_once_and_stops_before_scope(self):
        self.send('poll')
        cmd = self.create(direct=True)['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        self.report(cmd, 'idle', session=self.session)
        def review(step):
            return self.runs.review(self.project, dict(run_id=self.key, step=step, attempt=1,
                                    status='verified', confirmed=True, continue_after=True))['continuation']
        self.send('report_checkpoint', session=self.session, step=1, attempt=1, summary='checked', evidence='ref 1')
        self.assertEqual(review(1), {'state':'queued', 'step':2})
        self.assertEqual(review(1)['state'], 'already_requested')
        cmd = self.send('poll')['command']
        self.assertEqual((cmd['action'], cmd['session']), ('continue',self.session))
        self.assertIn('第 2 步', cmd['prompt'])
        self.assertIsNone(self.send('poll')['command'])
        self.report(cmd, 'accepted', session=self.session)
        self.report(cmd, 'idle', session=self.session)
        for n in (2,3,4,5):
            self.verify(n)
        self.assertEqual(review(5)['state'], 'awaiting_scope')
        self.assertIsNone(self.send('poll')['command'])
        self.assertFalse(self.runs.rows[self.key].get('approval'))

    @patch('fl_dashboard.services.checkpoint_verifier.evaluate_checkpoint')
    def test_retry_step_asks_the_same_session_to_redo_only_the_blocked_step(self, evaluate):
        cmd = self.create(direct=True)['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        self.report(cmd, 'idle', session=self.session)
        self.assertEqual(self.runs.view([self.project])[0]['retry_step'], 1)  # Idle before any checkpoint.
        evaluate.return_value = dict(status='failed', reason='Independent CI failure')
        self.send('report_checkpoint', session=self.session, step=1, attempt=1, summary='Checked',
                  evidence='ci 42 ' + 'a' * 40)
        row, = self.runs.view([self.project])
        self.assertEqual((row['checkpoint_gate']['status'], row['retry_step']), ('failed', 1))
        self.runs.last_seen = 0
        with self.assertRaisesRegex(ValueError, '未连接'):
            self.send('retry_step')
        self.send('poll')
        self.assertEqual(self.send('retry_step'), {'ok': True, 'run_id': self.key, 'step': 1})
        row, = self.runs.view([self.project])
        self.assertEqual((row['retry_step'], row['status']), (None, 'queued'))
        with self.assertRaisesRegex(ValueError, '待处理'):
            self.send('retry_step')
        retry = self.send('poll')['command']
        self.assertEqual((retry['action'], retry['session']), ('retry', self.session))
        self.assertIn('第 1 步「环境准备」', retry['prompt'])
        self.assertIn('attempt=2', retry['prompt'])
        self.assertIn('Independent CI failure', retry['prompt'])
        self.assertIsNone(self.send('poll')['command'])
        self.report(retry, 'accepted', session=self.session)
        with self.assertRaisesRegex(ValueError, '正在运行'):
            self.send('retry_step')
        self.report(retry, 'idle', session=self.session)
        self.assertEqual(self.runs.view([self.project])[0]['retry_step'], 1)
        evaluate.return_value = dict(status='verified', reason='Independent checks passed')
        self.send('report_checkpoint', session=self.session, step=1, attempt=2, summary='Fixed',
                  evidence='ci 43 ' + 'b' * 40)
        self.assertEqual(self.runs.view([self.project])[0]['retry_step'], 2)
        self.send('report_step', session=self.session, step=2)

    @patch('fl_dashboard.services.checkpoint_verifier.evaluate_checkpoint')
    def test_retry_is_not_offered_while_awaiting_review_scope_or_flagscale(self, evaluate):
        self.send('poll')
        cmd = self.create(direct=True)['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        self.report(cmd, 'idle', session=self.session)
        evaluate.return_value = dict(status='reported', reason='Awaiting review')
        self.send('report_checkpoint', session=self.session, step=1, attempt=1, summary='Checked',
                  evidence='ci 42 ' + 'a' * 40)
        self.assertEqual(self.runs.view([self.project])[0]['checkpoint_gate']['status'], 'reported')
        self.assertIsNone(self.runs.view([self.project])[0]['retry_step'])
        with self.assertRaisesRegex(ValueError, '没有可恢复的步骤'):
            self.send('retry_step')
        self.runs.review(self.project, dict(run_id=self.key, step=1, attempt=1, confirmed=True, status='verified'))
        for n in (2, 3, 4, 5):
            self.verify(n)
        self.assertEqual(self.runs.rows[self.key]['status'], 'waiting_approval')
        self.assertIsNone(self.runs.view([self.project])[0]['retry_step'])
        with self.assertRaisesRegex(ValueError, '等待范围确认'):
            self.send('retry_step')
        self.assertIsNone(self.runs.retry_target(dict(self.runs.rows[self.key], executor='flagscale')))

    def test_one_delivery_reopen_and_approval(self):
        with self.assertRaisesRegex(ValueError, "未连接"):
            self.create()
        self.send("poll")
        self.assertNotIn("command", self.create())
        cmd = self.send("poll")["command"]
        self.assertIsNone(self.send("poll")["command"])
        with self.assertRaises(ValueError):
            self.create()
        with self.assertRaises(ValueError):
            self.report(cmd, "created", session="bad")
        self.report(cmd, "created", session=self.session)
        self.report(cmd, "accepted", session=self.session)
        self.assertEqual(self.send("poll")["watch"][0]["session"], self.session)
        with self.assertRaises(ValueError):
            self.report(cmd, "idle", session="another")
        self.report(cmd, "running", session=self.session)
        self.report(cmd, "idle", session=self.session)
        row, = self.runs.view([self.project])
        self.assertEqual(row["status"], "idle")
        self.assertNotIn("ticket", str(row))
        self.assertNotIn(str(self.root), str({k: v for k, v in row.items() if k != "prompt"}))
        # The run view carries the assembled prompt so the detail drawer can show it.
        self.assertIn("本次任务：", row["prompt"])
        self.assertFalse(self.runs.view([self.other]))
        with self.assertRaises(ValueError):
            self.runs.control(self.other, dict(op="open", run_id=self.key))
        self.send("open")
        reopen = self.send("poll")["command"]
        self.assertEqual(reopen["prompt"], "")
        self.assertEqual(reopen["session"], self.session)
        self.report(reopen, "opened")
        for n in range(1, 6):
            self.verify(n)
        for opts in (dict(confirmed=True, scope=" "), dict(scope="test")):
            with self.assertRaises(ValueError):
                self.send("confirm", **opts)
        self.send("confirm", confirmed=True, scope="test")
        confirm = self.send("poll")["command"]
        self.assertEqual(confirm["session"], self.session)
        self.assertIn(PR_FORMAT, confirm["prompt"])
        with self.assertRaises(ValueError):
            self.report(cmd, "accepted", session=self.session)
        self.report(confirm, "accepted", session=self.session)
        self.report(confirm, "idle", session=self.session)
        with self.assertRaises(ValueError):
            self.send("confirm", confirmed=True, scope="test")
        restored = WorkflowRuns(self.root, atomic_json)
        self.assertEqual(restored.view([self.project])[0]["status"], "idle")
        self.assertIsNone(restored.poll()["command"])

    def test_checkpoint_history_and_review_are_scoped_immutable_and_durable(self):
        cmd = self.create(direct=True)["command"]
        self.assertIn("report_checkpoint", cmd["prompt"])
        self.report(cmd, "created", session=self.session)
        self.report(cmd, "accepted", session=self.session)
        self.verify(1)
        args = dict(session=self.session, step=2, summary="Baseline passed 8 tests", evidence="CI job 112", attempt=1)
        submit = lambda **opts: self.send("report_checkpoint", **(args | opts))
        review = lambda **opts: self.runs.review(self.project, dict(run_id=self.key, step=2, attempt=1,
                                                                   confirmed=True, status="verified") | opts)
        for extra in [dict(summary=""), dict(evidence=""), dict(summary="token=secret"), dict(evidence="/home/user"),
                      dict(evidence="C:\\temp\\report"), dict(evidence="https://internal.invalid/report"),
                      dict(session="other"), dict(step=6), dict(attempt=2), dict(attempt=True)]:
            with self.subTest(extra=extra), self.assertRaises(ValueError):
                submit(**extra)
        first = submit(status="verified", source="operator")["checkpoint"]
        self.assertEqual((first["status"], first["source"]), ("reported", "agent"))
        self.assertEqual(first, submit()["checkpoint"])
        with self.assertRaises(ValueError):
            submit(evidence="CI job 113")
        with self.assertRaises(ValueError):
            review(confirmed=False)
        reviewed = review()["checkpoint"]
        self.assertEqual(reviewed["status"], "verified")
        self.assertEqual(reviewed, review()["checkpoint"])
        self.assertEqual(first, submit()["checkpoint"])
        submit(attempt=2, evidence="CI job 113")
        with self.assertRaises(ValueError):
            review()
        review(attempt=2, status="failed")
        with self.assertRaises(ValueError):
            review(attempt=2)
        with self.assertRaises(ValueError):
            self.runs.review(self.other, dict(run_id=self.key, step=2, attempt=2, confirmed=True, status="failed"))
        self.report(cmd, "idle", session=self.session)
        submit(step=1, attempt=2)  # Existing native session, independent step and attempt.
        restored = WorkflowRuns(self.root, atomic_json).view([self.project])[0]
        self.assertEqual([c["status"] for c in restored["checkpoints"] if c["source"] != "auto"],
                         ["reported", "verified", "reported", "verified", "reported", "failed", "reported"])
        self.assertEqual(restored["status"], "idle")
        self.assertIsNone(restored["step_progress"])

    @patch('fl_dashboard.services.checkpoint_verifier.evaluate_checkpoint')
    def test_automatic_audit_pass_failure_and_retry_keep_manual_model_approval(self, evaluate):
        cmd = self.create(direct=True)['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        self.report(cmd, 'idle', session=self.session)
        report = lambda n, a=1: self.send('report_checkpoint', session=self.session, step=n, attempt=a,
                                           summary='Completed', evidence='case 12', status='verified', source='operator',
                                           reason='forged', attempt_started_at='2099-01-01')
        evaluate.return_value = dict(status='failed', reason='Independent CI failure')
        first = report(1)
        self.assertEqual(first['checkpoint']['status'], 'reported')
        self.assertNotEqual(first['checkpoint']['attempt_started_at'], '2099-01-01')
        self.assertNotIn('reason', first['checkpoint'])
        self.assertEqual(first['verification']['source'], 'auto')
        self.assertEqual(first['verification']['status'], 'failed')
        self.assertEqual(report(1), first)
        evaluate.assert_called_once()
        with self.assertRaisesRegex(ValueError, 'failed'):
            report(2)
        evaluate.return_value = dict(status='verified', reason='Independent checks passed')
        report(1, 2)
        report(2)
        report(1, 3)
        self.assertEqual(self.runs.view([self.project])[0]['stale_checkpoint_steps'], [2])
        report(2, 2)
        for n in (3, 4, 5):
            report(n)
        with self.assertRaisesRegex(ValueError, '人工确认'):
            report(6)
        self.assertEqual(self.runs.rows[self.key]['status'], 'waiting_approval')
        self.assertNotIn('approval', self.runs.rows[self.key])
        before = self.runs.path.read_bytes()
        # Explicit historical preview may reach a different conclusion; never write it back.
        preview = self.runs.preview_checkpoint(self.project, self.key, 1, 1)
        self.assertEqual(preview['status'], 'verified')
        self.assertEqual(report(1), first)
        with self.assertRaises(ValueError):
            self.runs.preview_checkpoint(self.other, self.key, 1, 1)
        self.assertEqual(self.runs.path.read_bytes(), before)

    @patch('fl_dashboard.services.checkpoint_verifier.evaluate_checkpoint')
    def test_consumed_evidence_is_bound_to_workflow_and_attempt(self, evaluate):
        evaluate.return_value = dict(status='verified', reason='Matched CI run')
        cmd = self.create(direct=True)['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        def report(step, attempt):
            return self.send('report_checkpoint', step=step, attempt=attempt, session=self.session,
                             summary='Tests completed', evidence='ci 1234 ' + 'a'*40)['verification']['status']
        self.assertEqual(report(1, 1), 'verified')
        self.assertEqual(report(2, 1), 'verified')
        self.assertEqual(report(2, 2), 'reported')
        self.key = 'c'*32
        self.session = 'session-12345678-1234-1234-1234-123456789aba'
        cmd = self.create(direct=True)['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        self.assertEqual(report(1, 1), 'reported')

    @patch('fl_dashboard.services.ai_checkpoint_review.evaluate_ai_checkpoint')
    def test_ai_review_releases_gate_once_and_never_runs_on_read(self, ai):
        cmd = self.create(direct=True, kind='backend_adapt', backend='cuda')['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        self.verify(1)
        self.verify(2)  # Scope still needs an operator.
        ai.assert_not_called()
        report = lambda step, attempt: self.send('report_checkpoint', step=step, session=self.session,
                attempt=attempt, evidence='review ' + 'a'*40 + ' ' + 'b'*40, summary='Reviewed changes')
        ai.return_value = dict(status='verified', reason='Matched evidence', review_method='ai')
        first = report(3, 1)
        audit = first['verification']
        self.assertEqual((audit['source'], audit['review_method'], audit['status']), ('auto', 'ai', 'verified'))
        self.send('report_step', step=4, session=self.session)
        self.assertEqual(report(3, 1), first)
        self.send('poll')
        self.runs.view([self.project])
        preview = self.runs.preview_checkpoint(self.project, self.key, 3, 1)
        self.assertEqual(preview['status'], 'reported')
        self.assertNotIn('review_method', preview)
        ai.assert_called_once()
        ai.return_value = dict(status='reported', reason='Insufficient evidence', review_method='ai')
        self.assertEqual(report(4, 1)['verification']['status'], 'reported')
        with self.assertRaisesRegex(ValueError, 'reported'):
            self.send('report_step', step=5, session=self.session)
        decision = self.runs.review(self.project, dict(run_id=self.key, step=4, attempt=1, status='verified', confirmed=True))['checkpoint']
        self.assertEqual(decision['source'], 'operator')
        self.assertNotIn('review_method', decision)

    @patch('fl_dashboard.services.checkpoint_verifier.evaluate_checkpoint')
    def test_stale_inflight_check_does_not_write_or_hold_the_global_lock(self, evaluate):
        cmd = self.create(direct=True)['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        self.verify(1)
        entered, release = threading.Event(), threading.Event()
        def check(*_, **kwargs):
            entered.set()
            release.wait(5)
            return dict(status='verified', reason='Checks passed')
        evaluate.side_effect = check
        errors = []
        def second():
            try:
                self.send('report_checkpoint', session=self.session, step=2, attempt=1,
                          summary='Completed', evidence='case 42')
            except ValueError as exc:
                errors.append(str(exc))
        worker = threading.Thread(target=second)
        worker.start()
        try:
            self.assertTrue(entered.wait(2))
            with self.assertRaisesRegex(ValueError, 'in progress'):
                self.send('report_checkpoint', session=self.session, step=2, attempt=1,
                          summary='Completed', evidence='case 42')
            evaluate.side_effect = None
            evaluate.return_value = dict(status='reported', reason='Evidence missing')
            self.send('report_checkpoint', session=self.session, step=1, attempt=2,
                      summary='Revised', evidence='case 43')
        finally:
            release.set()
            worker.join(5)
        self.assertTrue(errors)
        self.assertFalse(any(c['step'] == 2 for c in self.runs.rows[self.key]['checkpoints']))

    @patch('fl_dashboard.services.checkpoint_verifier.evaluate_checkpoint')
    def test_bad_provider_or_save_never_grants_admission(self, evaluate):
        cmd = self.create(direct=True)['command']
        self.report(cmd, 'created', session=self.session)
        self.report(cmd, 'accepted', session=self.session)
        submit = lambda a: self.send('report_checkpoint', step=1, attempt=a, session=self.session,
                                     summary='Completed', evidence='case 45')
        evaluate.side_effect = RuntimeError('private/path')
        self.assertEqual(submit(1)['verification']['status'], 'reported')
        evaluate.side_effect = None
        evaluate.return_value = dict(status='verified', reason='private/path')
        self.assertEqual(submit(2)['verification']['status'], 'reported')
        self.assertNotIn('private/path', self.runs.path.read_text())
        before = self.runs.path.read_bytes()
        evaluate.return_value = dict(status='verified', reason='Trusted checks passed')
        with patch.object(self.runs, 'save', side_effect=OSError('disk full')), self.assertRaises(OSError):
            submit(3)
        self.assertEqual(self.runs.path.read_bytes(), before)
        self.assertEqual(self.runs.checkpoint_gate(self.runs.rows[self.key])['status'], 'reported')
        self.assertEqual(submit(3)['verification']['status'], 'verified')

    def test_archiving_idle_session_hides_and_restores_without_resending(self):
        cmd = self.create(direct=True)["command"]
        self.report(cmd, "created", session=self.session)
        self.report(cmd, "accepted", session=self.session)
        self.report(cmd, "idle", session=self.session)
        poll = self.send("poll")
        self.assertFalse(poll["watch"])
        self.assertEqual(poll["tracked"][0]["session"], self.session)
        with self.assertRaises(ValueError):
            self.report(cmd, "archived", session="other")
        self.report(cmd, "archived", session=self.session)
        self.assertFalse(self.runs.view([self.project]))
        with self.assertRaises(ValueError):
            self.send("open")
        self.runs = WorkflowRuns(self.root, atomic_json)
        self.assertTrue(self.send("poll")["tracked"][0]["archived"])
        self.report(cmd, "restored", session=self.session)
        row, = self.runs.view([self.project])
        self.assertEqual(row["status"], "idle")
        self.assertIsNone(self.send("poll")["command"])

    def test_direct_and_interrupted(self):
        for kind in ([], "invalid", "backend_adapt"):
            with self.assertRaises(ValueError):
                self.create(kind=kind, direct=True)
        result = self.create(kind="backend_adapt", backend="test", direct=True)
        self.assertEqual(result["command"]["action"], "start")
        self.assertIsNone(self.send("poll")["command"])
        restored = WorkflowRuns(self.root, atomic_json)
        self.assertIsNone(restored.poll()["command"])
        self.assertEqual(restored.view([self.project])[0]["status"], "interrupted")

    def test_checkpoint_gate_ignores_configuration_gaps(self):
        row = dict(executor='harness', steps=['A', 'B'], checkpoints=[
            dict(step=1, attempt=1, source='agent', status='reported', label='A'),
            dict(step=1, attempt=1, source='auto', status='reported', label='A', config_missing=True),
        ])
        self.assertEqual(WorkflowRuns.checkpoint_admission(row),
                         (dict(blocked=True, step=2, label='B', status='missing'), []))
        row['checkpoints'][-1].pop('config_missing')
        self.assertEqual(WorkflowRuns.checkpoint_admission(row)[0],
                         dict(blocked=True, step=1, label='A', status='reported'))

    def test_gate_blocks_skips_but_allows_current_step_and_fresh_rework(self):
        # No verifier configuration: steps without a project rule are treated as a
        # configuration gap and do not block, so only the environment report below
        # (a plain Missing, not MissingConfig) actually gates the workflow.
        self.project.monitor = SimpleNamespace(config={})
        cmd = self.create(direct=True)["command"]
        self.report(cmd, "created", session=self.session)
        self.report(cmd, "accepted", session=self.session)
        self.report(cmd, "idle", session=self.session)
        self.send("poll")
        row = self.runs.rows[self.key]
        report = lambda n, a: self.send("report_checkpoint", session=self.session, step=n, attempt=a,
                                        summary="Run completed", evidence="CI job 123")
        step = lambda n: self.send("report_step", step=n, session=self.session)
        review = lambda n, a, status: self.runs.review(self.project, dict(run_id=self.key, step=n,
                                                     attempt=a, status=status, confirmed=True))
        gate = lambda: self.runs.view([self.project])[0]["checkpoint_gate"]
        for state in ("missing", "reported", "failed"):
            self.assertEqual(gate(), dict(blocked=True, step=1, label="环境准备", status=state))
            before = self.runs.path.read_bytes()
            for forbidden in (lambda: step(2), lambda: report(2, 1), lambda: self.send("confirm", confirmed=True, scope="demo")):
                with self.assertRaisesRegex(ValueError, f"step 1 \\({state}\\)"):
                    forbidden()
            self.assertEqual(before, self.runs.path.read_bytes())
            self.assertNotIn("approval", row)
            self.assertIsNone(self.send("poll")["command"])
            step(1)
            if state == "missing":
                report(1, 1)
            elif state == "reported":
                review(1, 1, "failed")
        self.verify(1, 2)
        self.verify(2)
        report(3, 1)
        report(1, 3)
        self.assertEqual(self.runs.view([self.project])[0]["stale_checkpoint_steps"], [2, 3])
        review(1, 3, "verified")
        self.assertEqual(gate()["status"], "stale")
        step(2)
        self.verify(2, 2)
        with self.assertRaisesRegex(ValueError, "superseded"):
            review(3, 1, "verified")
        self.verify(3, 2)
        self.verify(4)
        self.verify(5)
        self.assertEqual(row["status"], "waiting_approval")
        self.assertEqual(gate()["step"], 6)
        with self.assertRaisesRegex(ValueError, "人工确认"):
            step(6)
        self.send("confirm", confirmed=True, scope="demo")
        # Simulate receipt rework between enqueuing and claiming the delivery.
        revised, _ = self.runs.prepare_checkpoint(row, dict(attempt=2, summary="Revised", evidence="CI job 125"), 4)
        self.runs.append_checkpoints(row, revised)
        self.assertIsNone(self.send("poll")["command"])
        self.assertNotIn("approval", row)
        self.assertEqual(row["status"], "idle")

    def test_flagscale_only_sends_to_original_task(self):
        sessions = self.project.sessions = Mock()
        sessions.create.return_value = {"id": "task"}
        sessions.start.return_value = {"id": "task", "status": "running"}
        sessions.message.return_value = {"status": "running"}
        self.runs.flagscale(self.project, dict(request_id=self.key), dict(branch="main", goal="", start=True),
                            sessions.create, sessions.start)
        sessions.start.assert_called_once_with("task")
        self.assertNotIn("start", sessions.create.call_args.args[0])
        self.runs.observe_tasks(self.project, [{"id": "task", "status": "completed"}])
        self.assertEqual(self.runs.view([self.project])[0]["status"], "waiting_approval")
        self.send("confirm", confirmed=True, scope="test")
        sessions.message.assert_called_once()
        self.assertEqual(sessions.message.call_args.args[0], "task")
        self.assertIsNone(self.send("poll")["command"])

    def test_flagscale_reports_checkpoints_with_the_ticket_from_its_prompt(self):
        sessions = self.project.sessions = Mock()
        sessions.create.return_value = {"id": "task"}
        sessions.start.return_value = {"id": "task", "status": "running"}
        self.runs.flagscale(self.project, dict(request_id=self.key), dict(branch="main", goal="Dry check", start=True),
                            sessions.create, sessions.start, control_url="http://127.0.0.1:9911")
        row = self.runs.rows[self.key]
        ticket = row["ticket"]
        goal = sessions.create.call_args.args[0]["goal"]
        self.assertIn("http://127.0.0.1:9911/api/workflow-control?project=vllm", goal)
        self.assertIn(f'"ticket":"{ticket}"', goal)
        self.assertIn("report_step", goal)
        self.assertIn("report_checkpoint", goal)
        view = self.runs.view([self.project])[0]
        self.assertNotIn("ticket", view)
        self.assertIsNone(view["checkpoint_gate"])  # A fresh FlagScale run reports nothing yet.
        self.runs.observe_tasks(self.project, [{"id": "task", "status": "running"}])
        with self.assertRaisesRegex(ValueError, "No matching"):
            self.runs.control(self.project, dict(op="report_step", ticket="f" * 32, step=1))
        self.runs.control(self.project, dict(op="report_step", ticket=ticket, step=1))
        self.assertEqual(self.runs.view([self.project])[0]["checkpoint_gate"],
                         dict(blocked=True, step=1, label="环境准备", status="missing"))
        reported = self.runs.control(self.project, dict(op="report_checkpoint", ticket=ticket, step=1, attempt=1,
                                                         summary="Prepared", evidence="flflow 7 " + "a" * 40))
        self.assertEqual(reported["verification"]["status"], "reported")
        self.assertIs(reported["verification"].get("config_missing"), True)
        view = self.runs.view([self.project])[0]
        # A configuration gap is reported but does not block the next step.
        self.assertEqual(view["checkpoint_gate"]["step"], 2)
        self.assertEqual(view["checkpoint_gate"]["status"], "missing")
        self.assertEqual(self.runs.control(self.project, dict(op="report_step", ticket=ticket, step=2))
                         ["step_progress"]["current"], 2)
        self.assertTrue(any(c["source"] == "agent" and c["summary"] == "Prepared" for c in view["checkpoints"]))
        with self.assertRaisesRegex(ValueError, "No matching"):
            self.runs.control(self.other, dict(op="report_step", ticket=ticket, step=1))
        # FlagScale never gets a Harness delivery command.
        self.assertIsNone(self.send("poll")["command"])
