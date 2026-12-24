"""Creating a dev branch must be reviewable, idempotent and keep CI off."""

from __future__ import annotations

import base64
import json
from pathlib import Path
from tempfile import TemporaryDirectory
import unittest

from fl_dashboard.monitoring.branch_monitor import MonitorError
from fl_dashboard.monitoring import dev_branches as dev
from fl_dashboard.monitoring.dev_branches import DevBranchManager, GitHubError, enable_ci_text, generate, suggest

SCRIPT = '''"use strict";

const SOURCE = "0.4.0-dev";
const TARGET = "0.5.0-dev";
const SYNC_PREFIX = "codex/sync-0.4-to-0.5-";
const STATE_PATH = ".github/forward-sync-baseline.json";
module.exports = async function forwardSync() {
  const build = project || require("./forward-sync-projection.cjs");
  const projectionSha = projected.projectionSha;
''' + dev.SEED_FROM + '  let state = await jsonAt(STATE_PATH, targetSha, true);\n' + dev.PROJECTION_FROM + '''  "preserve the target's 0.32 behavior";
};
'''
WORKFLOW = '''name: Forward sync 0.4 to 0.5
on:
  push:
    branches: [0.4.0-dev]
  pull_request:
    branches: [0.4.0-dev, 0.5.0-dev]
    paths:
      - .github/workflows/forward-sync.yml
      - .github/scripts/forward-sync.cjs
      - .github/scripts/tests/forward-sync.test.cjs
jobs:
  test:
    steps:
      - run: node --test .github/scripts/tests/forward-sync.test.cjs
  sync:
    if: github.ref == 'refs/heads/0.4.0-dev'
    concurrency:
      group: forward-sync-0.4-to-0.5
'''
TEST = 'const forwardSync = require("../forward-sync.cjs");\n'
CI = 'name: CI\n\non:\n  pull_request:\n    branches: [main, 0.5.0-dev]\n    types: [opened]\n'
HEX = lambda c: c * 40


class FakeGitHub:
    def __init__(self):
        self.refs = {"0.5.0-dev": HEX("a"), "main": HEX("b")}
        self.files = {(HEX("a"), dev.TEMPLATE["script"]): SCRIPT, (HEX("a"), dev.TEMPLATE["workflow"]): WORKFLOW,
                      (HEX("a"), dev.TEMPLATE["test"]): TEST, (HEX("a"), dev.CI_PATH): CI,
                      (HEX('a'), '.github/scripts/forward-sync-projection.cjs'): 'module.exports = project;'}
        self.trees = {HEX("a"): {}}
        self.commits = {}
        self.pulls = []
        self.workflows = [{"id": 7, "path": ".github/workflows/forward-sync.yml", "state": "active"},
                          {"id": 8, "path": ".github/workflows/ci.yml", "state": "active"}]
        self.calls = []
        self.counter = 0

    def _sha(self):
        self.counter += 1
        return f"{self.counter:040x}"

    def __call__(self, method, path, body=None):
        self.calls.append((method, path, body))
        path = path.split("repos/flagos-ai/vllm-plugin-FL/", 1)[1]
        route, _, query = path.partition("?")
        params = dict(part.split("=", 1) for part in query.split("&") if part)
        if method == "GET" and route.startswith("git/ref/heads/"):
            name = route[len("git/ref/heads/"):]
            if name not in self.refs:
                raise GitHubError("Not Found", 404)
            return {"object": {"sha": self.refs[name]}}
        if method == "GET" and route == "contents/.github":
            names = {p.split("/")[1] for (sha, p) in self.files if sha == params["ref"] and p.count("/") == 1}
            return [{"name": name, "type": "file"} for name in sorted(names)]
        if method == "GET" and route.startswith("contents/"):
            key = (params["ref"], route[len("contents/"):])
            if key not in self.files:
                raise GitHubError("Not Found", 404)
            return {"encoding": "base64", "content": base64.b64encode(self.files[key].encode()).decode()}
        if method == "GET" and route.startswith("git/commits/"):
            sha = route.rsplit('/', 1)[1]
            return self.commits.get(sha, {"tree": {"sha": "tree-" + sha}})
        if method == "POST" and route == "git/trees":
            tree = (body['base_tree'], {item['path']: item['content'] for item in body['tree']})
            for sha, existing in self.trees.items():
                if existing == tree:
                    return {'sha': sha}
            sha = self._sha()
            self.trees[sha] = tree
            return {"sha": sha}
        if method == "POST" and route == "git/commits":
            sha = self._sha()
            parent = body["parents"][0]
            self.commits[sha] = {'parents': [{'sha': parent}], 'tree': {'sha': body['tree']}, 'message': body['message']}
            for (owner, path), text in list(self.files.items()):
                if owner == parent:
                    self.files[(sha, path)] = text
            for path, text in self.trees[body["tree"]][1].items():
                self.files[(sha, path)] = text
            return {"sha": sha}
        if method == "POST" and route == "git/refs":
            name = body["ref"][len("refs/heads/"):]
            assert name not in self.refs, "existing branches are never recreated"
            self.refs[name] = body["sha"]
            return {}
        if method == "GET" and route == "pulls":
            head = params.get("head", "").split(":", 1)[-1]
            return [pr for pr in self.pulls if params['state'] in ('all', pr['state']) and (not params.get('base') or pr['base']['ref'] == params['base'])
                    and (not head or pr["head"]["ref"] == head)]
        if method == "POST" and route == "pulls":
            pr = {"number": 900 + len(self.pulls), "html_url": "u", "title": body["title"], "state": "open",
                  "draft": body["draft"], "base": {"ref": body["base"]},
                  "head": {"ref": body["head"], "repo": {"full_name": "flagos-ai/vllm-plugin-FL"}}, "body": body["body"]}
            self.pulls.append(pr)
            return pr
        if method == "GET" and route == "actions/workflows":
            return {"workflows": self.workflows}
        if method == "PUT" and route.startswith("actions/workflows/"):
            wid = int(route.split("/")[2])
            next(w for w in self.workflows if w["id"] == wid)["state"] = "disabled_manually"
            return None
        raise AssertionError(f"unexpected call {method} {path}")


class DevBranchTests(unittest.TestCase):
    def setUp(self):
        self.gh = FakeGitHub()
        self.fetched = []
        self.manager = DevBranchManager("flagos-ai/vllm-plugin-FL", transport=self.gh, fetch=self.fetched.append)

    def test_suggest_picks_latest_dev_and_next_minor(self):
        self.assertEqual(suggest(["main", "0.4.0-dev", "0.10.0-dev", "0.5.0-dev"]),
                         {"source": "0.10.0-dev", "target": "0.11.0-dev"})
        self.assertEqual(suggest(["0.5.0-dev", "0.6.0-dev"])["target"], "0.7.0-dev")
        self.assertEqual(suggest(["main"]), {"source": None, "target": None})

    def test_generate_renames_the_pair_and_patches_the_seeded_start(self):
        files = generate({"script": SCRIPT, "workflow": WORKFLOW, "test": TEST}, "0.5.0-dev", "0.6.0-dev", HEX('a'))
        script = files[".github/scripts/forward-sync-0.5-to-0.6.cjs"]
        self.assertIn('const SOURCE = "0.5.0-dev";', script)
        self.assertIn('const TARGET = "0.6.0-dev";', script)
        self.assertIn('const STATE_PATH = ".github/forward-sync-0.5-to-0.6.json";', script)
        self.assertIn('const cut = await jsonAt(STATE_PATH, sourceSha, true)', script)
        self.assertIn('require("./forward-sync-projection-0.5-to-0.6.cjs")', script)
        self.assertIn('.github/scripts/forward-sync-projection-0.5-to-0.6.cjs', files)
        self.assertNotIn("0.32", script)
        workflow = files[".github/workflows/forward-sync-0.5-to-0.6.yml"]
        self.assertIn("branches: [0.5.0-dev]\n", workflow)
        self.assertIn("refs/heads/0.5.0-dev", workflow)
        self.assertIn("forward-sync-0.5-to-0.6\n", workflow)
        self.assertNotIn("0.4", "".join(files.values()))
        self.assertIn('require("../forward-sync-0.5-to-0.6.cjs")', files[".github/scripts/tests/forward-sync-0.5-to-0.6.test.cjs"])

    def test_generate_refuses_a_changed_template(self):
        with self.assertRaisesRegex(MonitorError, "changed shape"):
            generate({"script": SCRIPT.replace("let ", "var ").replace("const reviewedSource", "var x"),
                      "workflow": WORKFLOW, "test": TEST}, "0.5.0-dev", "0.6.0-dev", HEX('a'))

    def test_create_cuts_exact_branch_and_opens_source_owned_setup_pr(self):
        result = self.manager.create("0.5.0-dev", "0.6.0-dev")
        self.assertEqual(result["steps"], ["branch-created", "setup-pr"])
        new = self.gh.refs["0.6.0-dev"]
        self.assertEqual(new, HEX('a'))
        self.assertNotIn((new, '.github/forward-sync-0.5-to-0.6.json'), self.gh.files)
        # CI stays off: ci.yml is copied unchanged, so the new branch is not in its list.
        self.assertEqual(self.gh.files[(new, dev.CI_PATH)], CI)
        # The source branch only changes through the setup PR.
        self.assertEqual(self.gh.refs["0.5.0-dev"], HEX("a"))
        pr = self.gh.pulls[0]
        self.assertEqual((pr["base"]["ref"], pr["head"]["ref"]), ("0.5.0-dev", "codex/forward-sync-setup-0.6.0-dev"))
        self.assertNotIn("0.4.0-dev", pr["body"])
        setup_head = self.gh.refs["codex/forward-sync-setup-0.6.0-dev"]
        state = json.loads(self.gh.files[(setup_head, '.github/forward-sync-0.5-to-0.6.json')])
        self.assertEqual(state, {'version': 1, 'source': '0.5.0-dev', 'target': '0.6.0-dev',
                                 'sourceCheckpoint': new, 'projectionCheckpoint': new})
        self.assertIn((setup_head, ".github/workflows/forward-sync-0.5-to-0.6.yml"), self.gh.files)
        self.assertEqual(result["retired"], [".github/workflows/forward-sync.yml"])
        self.assertEqual(self.gh.workflows[1]["state"], "active")
        self.assertEqual(self.fetched, ["0.6.0-dev"])

    def test_create_is_idempotent_and_never_recreates(self):
        self.manager.create("0.5.0-dev", "0.6.0-dev")
        again = self.manager.create("0.5.0-dev", "0.6.0-dev")
        self.assertEqual(again["steps"], ["branch-exists", "setup-pr"])
        self.assertEqual(len(self.gh.pulls), 1)

    def test_create_refuses_foreign_existing_branch_and_backwards_versions(self):
        self.gh.refs["0.6.0-dev"] = HEX("a")  # Equal SHA alone does not prove ownership.
        with self.assertRaisesRegex(MonitorError, "already exists"):
            self.manager.create("0.5.0-dev", "0.6.0-dev")
        with self.assertRaisesRegex(MonitorError, "later version"):
            self.manager.create("0.5.0-dev", "0.4.0-dev")
        with self.assertRaisesRegex(MonitorError, "look like"):
            self.manager.create("0.5.0-dev", "feature")

    def test_create_without_sync_only_cuts_the_branch(self):
        result = self.manager.create("0.5.0-dev", "0.6.0-dev", sync=False)
        self.assertEqual(result["steps"], ["branch-created"])
        self.assertEqual(self.gh.refs["0.6.0-dev"], HEX("a"))
        self.assertEqual(self.gh.pulls, [])
        self.assertEqual(self.gh.workflows[0]["state"], "active")

    def test_missing_template_returns_recovery_and_persistent_receipt_allows_retry(self):
        src, target = '0.5.0-dev', '0.6.0-dev'
        with TemporaryDirectory() as directory:
            def manager():
                return DevBranchManager(self.manager.repo, transport=self.gh, receipt_dir=Path(directory))
            key = HEX('a'), dev.TEMPLATE['script']
            del self.gh.files[key]
            result = manager().create(src, target)
            self.assertEqual(result['steps'], ['branch-created'])
            self.assertEqual(result['recovery']['kind'], 'forward-sync-setup')
            self.assertEqual(result['recovery']['source_sha'], self.gh.refs[target])
            self.assertEqual(result['retired'], [])
            self.gh.files[key] = SCRIPT
            self.assertEqual(manager().create(src, target)['steps'], ['branch-exists', 'setup-pr'])

    def test_retry_of_failed_pr_post_reuses_verified_setup_tree(self):
        src, target = '0.5.0-dev', '0.6.0-dev'
        def fail_post(method, path, body):
            if method == 'POST' and path.endswith('/pulls'):
                raise GitHubError('no PR permission', 403)
            return self.gh(method, path, body)
        self.manager.call = fail_post
        result = self.manager.create(src, target)
        self.assertIsNone(result['setup_pr'])
        self.assertIn('permission', result['recovery']['reason'])
        self.manager.call = self.gh
        self.assertEqual(self.manager.create(src, target)['setup_pr']['number'], 900)
        self.assertEqual(len(self.gh.commits), 1)

    def test_foreign_setup_ref_is_never_opened_or_updated(self):
        target = '0.6.0-dev'
        self.gh.refs[dev.setup_branch(target)] = HEX('f')
        result = self.manager.create('0.5.0-dev', target)
        self.assertIn('left untouched', result['recovery']['reason'])
        self.assertEqual(self.gh.refs[dev.setup_branch(target)], HEX('f'))
        self.assertEqual(self.gh.pulls, [])
        self.assertEqual(result['retired'], [])

    def test_source_owned_files_must_be_new(self):
        src, target = '0.5.0-dev', '0.6.0-dev'
        for name, path in dev.pair_files(src, target).items():
            with self.subTest(name=name):
                gh = FakeGitHub()
                gh.files[(HEX('a'), path)] = 'existing file'
                result = DevBranchManager(self.manager.repo, transport=gh).create(src, target)
                self.assertIn('left untouched', result['recovery']['reason'])
                self.assertEqual(result['retired'], [])
                self.assertEqual(gh.pulls, [])
                self.assertEqual(gh.commits, {})

    def test_other_dashboard_discovers_open_and_merged_setup_without_target_marker(self):
        src, target = '0.5.0-dev', '0.6.0-dev'
        self.manager.create(src, target)
        other = DevBranchManager(self.manager.repo, transport=self.gh)
        self.assertEqual(other.status(target)['sync']['setup_pr']['number'], 900)
        self.gh.refs[src] = self.gh.refs.pop(dev.setup_branch(target))
        self.gh.pulls[0].update(state='closed', merged_at='now')
        self.assertTrue(other.status(target, force=True)['sync']['active'])

    def test_status_reports_ci_off_then_enable_ci_opens_one_pr(self):
        self.manager.create("0.5.0-dev", "0.6.0-dev", retire=False)
        status = self.manager.status("0.6.0-dev", force=True)
        self.assertEqual(status["ci"]["enabled"], False)
        self.assertEqual(status["sync"]["source"], "0.5.0-dev")
        self.assertEqual(status["sync"]["active"], False)
        self.assertEqual(status["sync"]["setup_pr"]["number"], 900)
        result = self.manager.enable_ci("0.6.0-dev")
        self.assertEqual(result["pr"]["number"], 901)
        head = self.gh.refs["codex/enable-ci-0.6.0-dev"]
        self.assertIn("branches: [main, 0.5.0-dev, 0.6.0-dev]", self.gh.files[(head, dev.CI_PATH)])
        self.assertEqual(self.manager.enable_ci("0.6.0-dev")["pr"]["number"], 901)
        status = self.manager.status("0.6.0-dev", force=True)
        self.assertEqual(status["ci"]["pr"]["number"], 901)

    def test_status_reads_the_existing_pair_and_ci_on(self):
        self.gh.files[(HEX("a"), ".github/forward-sync-baseline.json")] = json.dumps(
            {"version": 1, "source": "0.4.0-dev", "target": "0.5.0-dev"})
        self.gh.refs["0.4.0-dev"] = HEX("d")
        self.gh.files[(HEX("d"), ".github/workflows/forward-sync.yml")] = WORKFLOW
        status = self.manager.status("0.5.0-dev")
        self.assertTrue(status["ci"]["enabled"])
        self.assertEqual(status["sync"]["source"], "0.4.0-dev")
        self.assertTrue(status["sync"]["active"])

    def test_enable_ci_text_appends_once(self):
        self.assertIn("[main, 0.5.0-dev, 0.6.0-dev]", enable_ci_text(CI, "0.6.0-dev"))
        self.assertEqual(enable_ci_text(CI, "0.5.0-dev"), CI)
        with self.assertRaises(MonitorError):
            enable_ci_text("name: CI\non: push\n", "0.6.0-dev")


class FakeMonitor:
    def __init__(self, manager):
        self.manager = manager
        self.config = {}

    def _branches(self):
        return ["main", "0.4.0-dev", "0.5.0-dev"]

    @staticmethod
    def _validate_branch(branch):
        if not dev.DEV.fullmatch(branch) and branch != "main":
            raise MonitorError("bad branch")

    def dev_branches(self):
        return self.manager


class DevBranchRouteTests(unittest.TestCase):
    def setUp(self):
        import threading
        from fl_dashboard.services import flflow
        self.gh = FakeGitHub()
        manager = DevBranchManager("flagos-ai/vllm-plugin-FL", transport=self.gh, fetch=lambda branch: None)
        self.server = flflow.make_server(None, "127.0.0.1", 0, monitor=FakeMonitor(manager))
        self.thread = threading.Thread(target=self.server.serve_forever, daemon=True)
        self.thread.start()

    def tearDown(self):
        self.server.shutdown()
        self.server.server_close()

    def request(self, method, path, body=None, headers=None):
        from http.client import HTTPConnection
        port = self.server.server_port
        conn = HTTPConnection("127.0.0.1", port, timeout=10)
        base = {"Host": f"127.0.0.1:{port}"}
        if method == "POST":
            base["Content-Type"] = "application/json"
        conn.request(method, path, None if body is None else json.dumps(body), {**base, **(headers or {})})
        response = conn.getresponse()
        data = json.loads(response.read() or b"{}")
        conn.close()
        return response.status, data

    def test_get_suggests_and_reports_status(self):
        status, body = self.request("GET", "/api/dev-branch?branch=0.5.0-dev")
        self.assertEqual(status, 200)
        self.assertEqual(body["suggestion"], {"source": "0.5.0-dev", "target": "0.6.0-dev"})
        self.assertTrue(body["status"]["ci"]["enabled"])
        status, _ = self.request("GET", "/api/dev-branch?branch=x;rm")
        self.assertEqual(status, 400)

    def test_post_create_validates_and_rejects_cross_site(self):
        status, _ = self.request("POST", "/api/dev-branch/create", {"source": "0.5.0-dev", "target": "0.6.0-dev"},
                                 {"Origin": "http://evil.example"})
        self.assertEqual(status, 403)
        status, _ = self.request("POST", "/api/dev-branch/create", {"source": "0.5.0-dev", "target": "0.6.0-dev",
                                                                    "force": True})
        self.assertEqual(status, 400)
        self.assertNotIn("0.6.0-dev", self.gh.refs)
        status, body = self.request("POST", "/api/dev-branch/create", {"source": "0.5.0-dev", "target": "0.6.0-dev"})
        self.assertEqual((status, body["steps"]), (200, ["branch-created", "setup-pr"]))
        status, body = self.request("POST", "/api/dev-branch/enable-ci", {"branch": "0.6.0-dev"})
        self.assertEqual((status, body["pr"]["number"]), (200, 901))

    def test_share_gateway_never_forwards_dev_branch_routes(self):
        from fl_dashboard.services import share_gateway
        source = open(share_gateway.__file__, encoding="utf-8").read()
        self.assertNotIn("dev-branch", source)


if __name__ == "__main__":
    unittest.main()
