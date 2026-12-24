"""Local workflow bridge tests. No model, remote host or GPU required."""
import tempfile
import unittest
from pathlib import Path
from unittest.mock import Mock, patch

from fl_dashboard.projects.project_registry import ProjectContext
from fl_dashboard.services.flflow import atomic_json
from fl_dashboard.services.workflow_runs import PLANS, PR_FORMAT, WorkflowRuns, specification


class WorkflowTests(unittest.TestCase):
    def setUp(self):
        root = tempfile.TemporaryDirectory()
        self.addCleanup(root.cleanup)
        self.root = Path(root.name)
        env = patch.dict("os.environ", {"FL_FLAGSCALE_AGENT_PATH": str(self.root)})
        env.start()
        self.addCleanup(env.stop)
        self.project = ProjectContext("vllm", "vLLM")
        self.other = ProjectContext("sglang", "SGLang", engine_name="sglang")
        self.runs = WorkflowRuns(self.root, atomic_json)
        self.key = "d" * 32
        self.session = "session-12345678-1234-1234-1234-123456789abc"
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
            for kind in ("version_upgrade", "backend_adapt"):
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
        self.assertEqual(row["status"], "waiting_approval")
        for key in ("ticket", "prompt", str(self.root)):
            self.assertNotIn(key, str(row))
        self.assertFalse(self.runs.view([self.other]))
        with self.assertRaises(ValueError):
            self.runs.control(self.other, dict(op="open", run_id=self.key))
        self.send("open")
        reopen = self.send("poll")["command"]
        self.assertEqual(reopen["prompt"], "")
        self.assertEqual(reopen["session"], self.session)
        self.report(reopen, "opened")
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
        self.assertEqual(row["status"], "waiting_approval")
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
