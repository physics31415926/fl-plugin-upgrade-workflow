"""End-to-end checkpoint admission over the real loopback workflow API."""
from __future__ import annotations

import json
import subprocess
import tempfile
import time
import unittest
from datetime import datetime, timedelta, timezone
from http.client import HTTPConnection
from pathlib import Path
from types import SimpleNamespace

from fl_dashboard.projects.project_registry import ProjectContext, ProjectRegistry
from fl_dashboard.services.flflow import atomic_json, make_server
from fl_dashboard.services.workflow_runs import PLANS


class CheckpointAutoWorkflowHTTP(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        root = Path(self.temp.name)
        self.repo = root / "plugin"
        self.repo.mkdir()
        self.git("init", "-q")
        self.git("config", "user.email", "test@example.invalid")
        self.git("config", "user.name", "test")
        (self.repo / "README.md").write_text("fixture\n", encoding="utf-8")
        self.git("add", ".")
        self.git("commit", "-qm", "baseline")
        self.sha = self.git("rev-parse", "HEAD")
        self.config = {"resource_state_dir": str(root / "state"), "sessions_dir": str(root / "sessions")}
        skill = root / "flagscale_agent" / "skills" / "infer-vllm-plugin-upgrade" / "SKILL.md"
        skill.parent.mkdir(parents=True)
        skill.write_text("fixture", encoding="utf-8")
        self.monitor = SimpleNamespace(
            repo=self.repo, config=self.config,
            _validate_branch=lambda _branch: None,
            _head=lambda branch: ("refs/heads/" + branch, self.sha),
        )
        settings = SimpleNamespace(snapshot=lambda: {"agent_path": str(root)})
        self.project = ProjectContext("vllm", "vLLM", monitor=self.monitor, flagscale_settings=settings)
        self.server = make_server(None, "127.0.0.1", 0,
                                  registry=ProjectRegistry([self.project], multi_project=False))
        self.addCleanup(self.close_server)
        self.worker = __import__("threading").Thread(
            target=self.server.serve_forever, kwargs={"poll_interval": 0.01}, daemon=True)
        self.worker.start()
        self.addCleanup(self.worker.join, 2)
        self.origin = f"http://127.0.0.1:{self.server.server_port}"
        self.run_id = "a" * 32
        self.session = "session-11111111-1111-1111-1111-111111111111"

    def close_server(self):
        if self.server:
            self.server.shutdown()
            self.server.server_close()

    def git(self, *args):
        return subprocess.run(["git", "-C", str(self.repo), *args], check=True,
                              text=True, capture_output=True).stdout.strip()

    def post(self, path, body):
        connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        try:
            connection.request("POST", path, json.dumps(body), {
                "Content-Type": "application/json", "Origin": self.origin,
                "X-FL-Harness": "local-client",
            })
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def get(self, path):
        connection = HTTPConnection("127.0.0.1", self.server.server_port, timeout=3)
        try:
            connection.request("GET", path)
            response = connection.getresponse()
            return response.status, json.loads(response.read())
        finally:
            connection.close()

    def test_precision_preview_and_run_share_the_same_plan(self):
        root = Path(self.temp.name)
        skill = root / "flagscale_agent/skills/infer-precision-check/SKILL.md"
        skill.parent.mkdir()
        skill.write_text("fixture", encoding="utf-8")
        url = "/api/workflow-preview?project=vllm&kind=precision_check&branch=main"
        self.assertEqual(self.get(url)[0], 400)
        status, preview = self.get(url + "&backend=ascend")
        self.assertEqual(status, 200, preview)
        self.assertEqual(preview["skill"], "infer-precision-check")
        self.assertEqual(preview["steps"], PLANS["precision_check"])
        status, created = self.post("/api/workflow-control?project=vllm", {
            "op": "create", "request_id": self.run_id, "kind": "precision_check",
            "branch": "main", "backend": "ascend", "goal": preview["prompt"], "direct": True,
        })
        self.assertEqual(status, 200, created)
        self.assertTrue(created["command"]["prompt"].startswith(preview["prompt"]))
        status, overview = self.get("/api/workflow-runs?project=vllm")
        self.assertEqual(status, 200)
        row, = overview["runs"]
        self.assertEqual(row["kind"], "precision_check")
        self.assertEqual(row["steps"], overview["plans"]["precision_check"])

    def start_and_enter_environment(self):
        status, created = self.post("/api/workflow-control?project=vllm", {
            "op": "create", "request_id": self.run_id, "kind": "version_upgrade",
            "branch": "main", "backend": "cuda", "upstream": "v0.36.0",
            "head": self.sha, "goal": "verify fixture", "direct": True,
        })
        self.assertEqual(status, 200, created)
        ticket = created["command"]["ticket"]
        for state in ("created", "accepted"):
            status, reply = self.post("/api/workflow-control?project=vllm", {
                "op": "report", "run_id": self.run_id, "ticket": ticket,
                "state": state, "session": self.session,
            })
            self.assertEqual(status, 200, reply)
        status, reply = self.post("/api/workflow-control?project=vllm", {
            "op": "report_step", "session": self.session, "step": 1,
        })
        self.assertEqual(status, 200, reply)

    def submit(self, attempt, evidence):
        return self.post("/api/workflow-control?project=vllm", {
            "op": "report_checkpoint", "session": self.session, "step": 1,
            "attempt": attempt, "summary": "checked fixture environment", "evidence": evidence,
        })

    def test_missing_probe_receipt_is_a_config_gap_and_does_not_block(self):
        self.start_and_enter_environment()
        status, reply = self.submit(1, f"env cuda-test {self.sha}")
        self.assertEqual(status, 200, reply)
        self.assertEqual(reply["verification"]["status"], "reported")
        self.assertIs(reply["verification"].get("config_missing"), True)
        self.assertIn("可信执行器收据文件", reply["verification"]["reason"])
        status, snap = self.get("/api/workflow-runs")
        self.assertEqual(status, 200)
        run = next(row for row in snap["runs"] if row["run_id"] == self.run_id)
        self.assertEqual(run["checkpoint_gate"]["step"], 2)
        self.assertEqual(run["checkpoint_gate"]["status"], "missing")
        status, allowed = self.post("/api/workflow-control?project=vllm", {
            "op": "report_step", "session": self.session, "step": 2,
        })
        self.assertEqual(status, 200, allowed)

    def test_trusted_live_probe_auto_verifies_and_opens_next_step_without_human_review(self):
        self.start_and_enter_environment()
        root = Path(self.temp.name)
        policy_file = root / "probe-receipt.json"
        self.config["checkpoint_environment"] = {"cuda": {
            "device_type": "NVIDIA", "device_model": "H20",
            "packages": {"vllm": "0.36.0", "torch": "2.7.1"},
        }}
        self.config["checkpoint_environment_file"] = str(policy_file)
        (self.repo.parent / "probe-writer-is-external.txt").write_text("outside the repository", encoding="utf-8")
        evidence = f"env cuda-live {self.sha}"
        self.config["checkpoint_bindings"] = {self.run_id: {"1:1": evidence}}
        # Read the controller-owned step start and create a fixture probe record
        # strictly inside that attempt. This is an isolated integration fixture,
        # not a claim about a real GPU probe.
        receipt_path = root / "state" / "project-vllm" / "workflow-receipts.json"
        row = json.loads(receipt_path.read_text(encoding="utf-8"))[self.run_id]
        start = datetime.fromisoformat(row["step_started_at"].replace("Z", "+00:00"))
        probe_start = start + timedelta(milliseconds=50)
        probe_finish = start + timedelta(milliseconds=250)
        now = datetime.now(timezone.utc)
        if probe_finish > now:
            time.sleep((probe_finish - now).total_seconds() + 0.01)
        atomic_json(policy_file, {
            "schema_version": 1, "probe_id": "cuda-live", "commit": self.sha,
            "project_id": "vllm", "run_id": self.run_id, "branch": "main", "backend": "cuda",
            "target_ref": "v0.36.0", "step": 1, "attempt": 1,
            "started_at": probe_start.isoformat().replace("+00:00", "Z"),
            "finished_at": probe_finish.isoformat().replace("+00:00", "Z"),
            "device_available": True, "device_type": "NVIDIA", "device_model": "H20",
            "tensor_roundtrip": True, "packages": {"vllm": "0.36.0", "torch": "2.7.1"},
        })
        # Server stamps are second-precision: the report must be stamped in a
        # second at or after the probe finished, so cross one whole boundary.
        time.sleep(1.0)
        status, reply = self.submit(1, evidence)
        self.assertEqual(status, 200, reply)
        self.assertEqual(reply["verification"]["status"], "verified")
        self.assertEqual(reply["verification"]["source"], "auto")
        self.assertNotEqual(reply["verification"].get("review_method"), "ai")
        status, next_step = self.post("/api/workflow-control?project=vllm", {
            "op": "report_step", "session": self.session, "step": 2,
        })
        self.assertEqual(status, 200, next_step)
        self.assertEqual(next_step["step_progress"]["current"], 2)
        status, snap = self.get("/api/workflow-runs")
        run = next(row for row in snap["runs"] if row["run_id"] == self.run_id)
        self.assertEqual(run["checkpoint_gate"]["step"], 2)
        self.assertEqual(run["checkpoints"][-1]["status"], "verified")

    def test_trusted_live_probe_without_policy_auto_verifies(self):
        self.start_and_enter_environment()
        root = Path(self.temp.name)
        policy_file = root / "probe-receipt.json"
        self.config["checkpoint_environment_file"] = str(policy_file)
        evidence = f"env cuda-fallback {self.sha}"
        self.config["checkpoint_bindings"] = {self.run_id: {"1:1": evidence}}
        receipt_path = root / "state" / "project-vllm" / "workflow-receipts.json"
        row = json.loads(receipt_path.read_text(encoding="utf-8"))[self.run_id]
        start = datetime.fromisoformat(row["step_started_at"].replace("Z", "+00:00"))
        probe_start = start + timedelta(milliseconds=50)
        probe_finish = start + timedelta(milliseconds=250)
        now = datetime.now(timezone.utc)
        if probe_finish > now:
            time.sleep((probe_finish - now).total_seconds() + 0.01)
        atomic_json(policy_file, {
            "schema_version": 1, "probe_id": "cuda-fallback", "commit": self.sha,
            "project_id": "vllm", "run_id": self.run_id, "branch": "main", "backend": "cuda",
            "target_ref": "v0.36.0", "step": 1, "attempt": 1,
            "started_at": probe_start.isoformat().replace("+00:00", "Z"),
            "finished_at": probe_finish.isoformat().replace("+00:00", "Z"),
            "device_available": True, "device_type": "cuda", "device_model": "measured GPU",
            "tensor_roundtrip": True, "packages": {"vllm": "0.36.0"},
        })
        time.sleep(1.0)
        status, reply = self.submit(1, evidence)
        self.assertEqual(status, 200, reply)
        self.assertEqual(reply["verification"]["status"], "verified", reply)
        self.assertEqual(reply["verification"]["source"], "auto")
        status, next_step = self.post("/api/workflow-control?project=vllm", {
            "op": "report_step", "session": self.session, "step": 2,
        })
        self.assertEqual(status, 200, next_step)
        self.assertEqual(next_step["step_progress"]["current"], 2)


if __name__ == "__main__":
    unittest.main()
