import unittest
from fl_dashboard.monitoring.branch_monitor import BranchMonitor

class BackendScopeTests(unittest.TestCase):
    def monitor(self):
        monitor = object.__new__(BranchMonitor)
        monitor.backend_ci_platforms = {"corex": "iluvatar"}
        monitor.github_repo = "example/plugin"
        monitor.branch = "dev/test"
        return monitor

    def test_only_target_backend_decides_ci(self):
        monitor = self.monitor()
        jobs = [{"name": name, "status": "completed", "conclusion": result} for name, result in (
            ("test-ascend / unit / Unit (ascend)", "success"),
            ("test-ascend / functional / Functional (ascend)", "success"),
            ("test-ascend / notify / Notify (ascend)", "failure"),
            ("test-musa / unit / Unit (musa)", "failure"),
            ("test-cuda / unit / Unit (cuda)", "cancelled"))]
        self.assertEqual(monitor._ci_status(monitor._ci_test_jobs("ascend", jobs)), "passed")
        self.assertEqual(monitor._ci_status(monitor._ci_test_jobs("corex", jobs)), "unknown")
        self.assertEqual(monitor._ci_status(monitor._ci_test_jobs("musa", jobs)), "failed")

    @staticmethod
    def job(name, run, conclusion, started, status="completed"):
        return {"name": name, "status": status, "conclusion": conclusion, "started_at": started,
                "details_url": f"https://github.com/o/r/actions/runs/{run}/job/{run}1"}

    def status_of(self, backend, jobs):
        monitor = self.monitor()
        return monitor._ci_status(monitor._ci_test_jobs(backend, jobs))

    def test_lowercase_setup_and_notify_are_not_tests(self):
        jobs = [self.job("test-thead / setup", 1, "failure", "t1"),
                self.job("test-thead / test", 1, "success", "t1"),
                self.job("TEST-THEAD / Notify / notify (thead)", 1, "failure", "t1")]
        self.assertEqual(self.status_of("thead", jobs), "passed")

    def test_newer_run_failure_is_not_hidden_by_older_pass(self):
        jobs = [self.job("test-ascend / unit / Unit (ascend)", 10, "success", "2026-01-01T00:00:00Z"),
                self.job("test-ascend / unit / Unit (ascend)", 20, "failure", "2026-01-02T00:00:00Z")]
        self.assertEqual(self.status_of("ascend", jobs), "failed")

    def test_newer_run_pass_supersedes_older_failure(self):
        jobs = [self.job("test-ascend / unit / Unit (ascend)", 10, "failure", "2026-01-01T00:00:00Z"),
                self.job("test-ascend / unit / Unit (ascend)", 20, "success", "2026-01-02T00:00:00Z"),
                self.job("test-musa / unit / Unit (musa)", 20, "failure", "2026-01-02T00:00:00Z")]
        self.assertEqual(self.status_of("ascend", jobs), "passed")

    def test_old_pending_then_new_pass(self):
        jobs = [self.job("test-ascend / e2e / E2E", 10, None, "2026-01-01T00:00:00Z", "queued"),
                self.job("test-ascend / e2e / E2E", 20, "success", "2026-01-02T00:00:00Z")]
        self.assertEqual(self.status_of("ascend", jobs), "passed")

    def test_old_pass_then_new_pending(self):
        jobs = [self.job("test-ascend / e2e / E2E", 10, "success", "2026-01-01T00:00:00Z"),
                self.job("test-ascend / e2e / E2E", 20, None, None, "queued")]
        # A queued job has no start time yet; its creation time ranks it.
        jobs[1]["created_at"] = "2026-01-02T00:00:00Z"
        self.assertEqual(self.status_of("ascend", jobs), "running")

    def test_later_all_skipped_run_keeps_real_earlier_result(self):
        jobs = [self.job("test-ascend / unit / Unit (ascend)", 10, "success", "2026-01-01T00:00:00Z"),
                self.job("test-ascend / benchmark", 20, "skipped", "2026-01-02T00:00:00Z"),
                self.job("test-ascend / Setup (ascend)", 20, "success", "2026-01-02T00:00:00Z"),
                self.job("test-ascend", 30, "skipped", "2026-01-03T00:00:00Z")]
        self.assertEqual(self.status_of("ascend", jobs), "passed")

    def test_newer_setup_failure_blocks_older_pass(self):
        jobs = [self.job("test-ascend / unit / Unit (ascend)", 10, "success", "2026-01-01T00:00:00Z"),
                self.job("test-ascend / Setup (ascend)", 20, "failure", "2026-01-02T00:00:00Z")]
        self.assertEqual(self.status_of("ascend", jobs), "failed")

    def test_setup_failure_with_skipped_tests_is_not_hidden(self):
        jobs = [self.job("test-ascend / unit / Unit (ascend)", 10, "success", "2026-01-01T00:00:00Z"),
                self.job("test-ascend / Setup (ascend)", 20, "failure", "2026-01-02T00:00:00Z"),
                self.job("test-ascend / unit / Unit (ascend)", 20, "skipped", "2026-01-02T00:00:00Z")]
        self.assertEqual(self.status_of("ascend", jobs), "failed")

    def test_rerun_attempt_of_older_run_becomes_current(self):
        jobs = [self.job("test-ascend / unit / Unit (ascend)", 20, "failure", "2026-01-02T00:00:00Z"),
                self.job("test-ascend / unit / Unit (ascend)", 10, "success", "2026-01-03T00:00:00Z")]
        self.assertEqual(self.status_of("ascend", jobs), "passed")

    def test_bare_caller_success_is_not_a_pass(self):
        monitor = self.monitor()
        result = monitor._branch_backend_ci("ascend", [{"name": "test-ascend", "status": "completed",
                                                         "conclusion": "success"}], {})
        self.assertEqual(result["status"], "unknown")

    def test_branch_ci_reads_earlier_runs_for_backends_skipped_later(self):
        monitor = self.monitor()
        sha = "a" * 40
        runs = [{"id": 2, "name": "CI", "head_sha": sha, "status": "completed", "conclusion": "success",
                 "created_at": "2026-01-02T00:00:00Z"},
                {"id": 1, "name": "CI", "head_sha": sha, "status": "completed", "conclusion": "failure",
                 "created_at": "2026-01-01T00:00:00Z"}]
        jobs = {1: [{"name": "test-ascend / unit / Unit (ascend)", "status": "completed",
                     "conclusion": "success", "started_at": "2026-01-01T00:00:00Z"}],
                2: [{"name": "test-ascend", "status": "completed", "conclusion": "skipped",
                     "started_at": "2026-01-02T00:00:00Z"}]}
        def api(path, force):
            if path.startswith("actions/runs?"):
                return {"workflow_runs": runs}
            return {"jobs": jobs[int(path.split("/")[2])]}
        monitor._api = api
        errors = []
        result, branch_jobs = monitor._branch_ci("dev/test", sha, False, errors)
        self.assertFalse(errors)
        self.assertEqual(result["detail"], "CI run #2: success")
        self.assertEqual(monitor._branch_backend_ci("ascend", branch_jobs, result)["status"], "passed")

    def test_backend_checks_after_first_page_are_not_lost(self):
        monitor = self.monitor()
        calls = []
        def api(path, force):
            calls.append(path)
            if "head_sha=" in path:
                return {"workflow_runs": [{"id": 7, "name": "CI", "head_sha": "a" * 40,
                                           "event": "pull_request", "pull_requests": [{"number": 17}],
                                           "status": "completed", "conclusion": "success",
                                           "created_at": "2026-01-01T00:00:00Z"}]}
            return {"jobs": [
                {"name": "test-ascend / unit / Unit (ascend)", "status": "completed", "conclusion": "success"},
                {"name": "test-cuda / unit", "status": "completed", "conclusion": "failure"}]}
        monitor._api = api
        errors = []
        pr = {"number": 17, "head": {"sha": "a" * 40}, "base": {"ref": monitor.branch}}
        result = monitor._backend_ci("ascend", {"status": "open"}, [], {}, pr, False, errors)
        self.assertEqual(result["status"], "passed")
        self.assertEqual(len(calls), 2)
        self.assertFalse(errors)

    def test_fork_run_with_empty_pr_links_requires_matching_repository_and_merge_ref(self):
        monitor = self.monitor()
        sha = "a" * 40
        pr = {"number": 17, "base": {"ref": monitor.branch}, "head": {"sha": sha, "ref": "adapt"}}
        wf = {"path": "example/plugin/.github/workflows/_unit.yml@abc", "ref": "refs/pull/17/merge"}
        run = {"id": 7, "name": "CI", "event": "pull_request", "head_branch": "adapt", "head_sha": sha,
               "pull_requests": [], "referenced_workflows": [wf]}
        self.assertTrue(monitor._pr_ci_run_matches(run, pr, sha))
        for changed in ({"pull_requests": [{"number": 16}]}, {"event": "push"}, {"head_sha": "b" * 40},
                        {"head_branch": "other"}, {"repository": {"full_name": "other/plugin"}},
                        {"referenced_workflows": []}, {"referenced_workflows": [{**wf, "ref": "refs/pull/16/merge"}]},
                        {"referenced_workflows": [{**wf, "path": "other/plugin/.github/workflows/_unit.yml@abc"}]}):
            with self.subTest(changed=changed):
                self.assertFalse(monitor._pr_ci_run_matches({**run, **changed}, pr, sha))

    def test_pr_job_from_wrong_run_or_revision_cannot_supply_pass(self):
        monitor = self.monitor()
        sha = "a" * 40
        pr = {"number": 17, "base": {"ref": monitor.branch}, "head": {"sha": sha}}
        job = {"name": "test-ascend / unit", "status": "completed", "conclusion": "success"}
        monitor._api = lambda path, force: ({"jobs": [{**job, "head_sha": "b"*40}, {**job, "run_id": 8}]}
            if "/jobs" in path else {"workflow_runs": [{"id": 7, "name": "CI", "head_sha": sha,
                             "event": "pull_request", "pull_requests": [{"number": 17}]}]})
        self.assertEqual("unknown", monitor._backend_ci("ascend", {"status": "open"}, [], {}, pr, False, [])["status"])

    def test_polling_refreshes_expired_remote_state(self):
        import threading
        import time
        monitor = self.monitor()
        monitor._auto_refresh_lock = threading.Lock()
        monitor._auto_refresh_times = {monitor.branch: time.monotonic()-61}
        calls = []
        monitor.refresh_branch = lambda branch=None: calls.append(branch) or {"fresh": True}
        self.assertEqual(monitor.status(), {"fresh": True})
        self.assertEqual(calls, [None])
        self.assertLess(time.monotonic()-monitor._auto_refresh_times[monitor.branch], 1)
        self.assertFalse(monitor._auto_refresh_lock.locked())

    def test_polling_refresh_failure_releases_lock_and_backs_off(self):
        import threading
        import time
        monitor = self.monitor()
        monitor._auto_refresh_lock = threading.Lock()
        monitor._auto_refresh_times = {}
        def fail(branch=None):
            raise OSError("offline")
        monitor.refresh_branch = fail
        with self.assertRaises(OSError):
            monitor.status()
        self.assertFalse(monitor._auto_refresh_lock.locked())
        self.assertLess(time.monotonic()-monitor._auto_refresh_times[monitor.branch], 1)
