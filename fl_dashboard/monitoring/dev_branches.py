"""Create a new release dev branch with forward sync and CI switched off.

A new upstream version is adapted on a fresh ``X.Y.0-dev`` branch cut from the
latest dev branch. Fixes keep landing on the older branch, so a GitHub Actions
forward-sync from the old branch into the new one opens reviewable PRs, the
same mechanism the repository already runs between its two previous lines.

The branch itself is pushed directly. Everything that changes an existing
branch goes through a PR: the forward-sync workflow is added to the source
branch by a setup PR, and turning CI on for the new branch is a separate PR
against it. CI starts off because the copied ``ci.yml`` only triggers for the
branches it names, and the new branch is not one of them.
"""

from __future__ import annotations

import base64
import json
import os
import re
import shutil
import subprocess
import threading
import time
from typing import Any, Callable

from fl_dashboard.monitoring.branch_monitor import MonitorError

DEV = re.compile(r"^(\d{1,3})\.(\d{1,3})\.(\d{1,3})-dev$")
TEMPLATE_STATE = ".github/forward-sync-baseline.json"
CI_PATH = ".github/workflows/ci.yml"
TEMPLATE = {
    "script": ".github/scripts/forward-sync.cjs",
    "test": ".github/scripts/tests/forward-sync.test.cjs",
    "workflow": ".github/workflows/forward-sync.yml",
}
FORWARD_WORKFLOW = re.compile(r"^\.github/workflows/forward-sync(?:-\d+\.\d+-to-\d+\.\d+)?\.yml$")
CI_BRANCHES = re.compile(r"(\non:\n  pull_request:\n    branches: \[)([^\]\n]*)(\])")

# The upstream script requires a merged sync PR before it will run. A brand
# new branch has none, so a seeded state file written at creation stands in
# for it until the first sync PR merges.
SEED_FROM = (
    '  const reviewedSource = completed ? marker(completed, SOURCE_MARKER) : null;\n'
    '  if (!reviewedSource) throw new Error("A reviewed source checkpoint is required to initialize native sync.");\n'
    '  if (!(await included(reviewedSource, sourceSha))) throw new Error("Source history was rewritten since the reviewed checkpoint.");\n'
    '  if (!(await included(completed.head.sha, targetSha))) throw new Error("The merged sync head is missing from target; preserve merge ancestry.");\n'
)
SEED_TO = (
    '  let reviewedSource = completed ? marker(completed, SOURCE_MARKER) : null;\n'
    '  if (!reviewedSource) {\n'
    '    // A newly cut branch has no merged sync PR yet; its creation seeded the state.\n'
    '    const seeded = await jsonAt(STATE_PATH, targetSha, true);\n'
    '    if (!seeded || seeded.seeded !== true) throw new Error("A reviewed source checkpoint is required to initialize native sync.");\n'
    '    reviewedSource = validateState(seeded).sourceCheckpoint;\n'
    '  }\n'
    '  if (!(await included(reviewedSource, sourceSha))) throw new Error("Source history was rewritten since the reviewed checkpoint.");\n'
    '  if (completed && !(await included(completed.head.sha, targetSha))) throw new Error("The merged sync head is missing from target; preserve merge ancestry.");\n'
)
PROJECTION_FROM = "  const completedProjection = marker(completed, PROJECTION_MARKER, false);\n"
PROJECTION_TO = "  const completedProjection = completed ? marker(completed, PROJECTION_MARKER, false) : null;\n"
SEED_TEST = '''

test("a freshly cut branch syncs from its seeded state before any sync PR merged", async () => {
  const f = fixture({ prs: [], state: baseline({ seeded: true }) });
  const result = await f.run();
  assert.equal(result.status, "pr-created");
  assert.equal(firstProject(f).sourceCheckpoint, OLD);
  assert.equal(firstProject(f).projectionCheckpoint, P);
  assert.equal(f.refs["heads/" + TARGET], T);
});

test("an unseeded branch without a merged sync PR still refuses to start", async () => {
  const f = fixture({ prs: [], state: baseline() });
  await assert.rejects(f.run(), /reviewed source checkpoint is required/);
});
'''


def short(branch: str) -> str:
    match = DEV.fullmatch(branch or "")
    if not match:
        raise MonitorError("Dev branches must look like 0.6.0-dev")
    return f"{match.group(1)}.{match.group(2)}"


def _key(branch: str) -> tuple[int, int, int]:
    match = DEV.fullmatch(branch)
    return tuple(int(part) for part in match.groups()) if match else (-1, -1, -1)


def suggest(branches: list[str]) -> dict[str, str | None]:
    """The latest dev branch and the next minor after it."""
    dev = sorted((name for name in branches if DEV.fullmatch(name)), key=_key)
    if not dev:
        return {"source": None, "target": None}
    major, minor, _ = _key(dev[-1])
    target = f"{major}.{minor + 1}.0-dev"
    while target in branches:
        minor += 1
        target = f"{major}.{minor + 1}.0-dev"
    return {"source": dev[-1], "target": target}


def pair_files(source: str, target: str) -> dict[str, str]:
    pair = f"{short(source)}-to-{short(target)}"
    return {
        "script": f".github/scripts/forward-sync-{pair}.cjs",
        "test": f".github/scripts/tests/forward-sync-{pair}.test.cjs",
        "workflow": f".github/workflows/forward-sync-{pair}.yml",
        "state": f".github/forward-sync-{pair}.json",
    }


def setup_branch(target: str) -> str:
    return f"codex/forward-sync-setup-{target}"


def ci_branch(target: str) -> str:
    return f"codex/enable-ci-{target}"


def sync_prefix(source: str, target: str) -> str:
    return f"codex/sync-{short(source)}-to-{short(target)}-"


def generate(templates: dict[str, str], source: str, target: str) -> dict[str, str]:
    """Derive the new pair's workflow, script and test from the existing pair.

    Every edit is an exact replacement that must match, so an upstream rewrite
    of the template fails here, before anything is written to GitHub.
    """
    script = templates["script"]
    found = {name: re.search(rf'^const {name} = "([^"]+)";$', script, re.M) for name in ("SOURCE", "TARGET")}
    if not all(found.values()):
        raise MonitorError("The forward-sync script no longer declares SOURCE/TARGET; update the generator")
    old_source, old_target = found["SOURCE"].group(1), found["TARGET"].group(1)
    old_pair, new_pair = (short(old_source), short(old_target)), (short(source), short(target))
    files = pair_files(source, target)
    mapping = {
        old_source: source, old_target: target,
        f"{old_pair[0]}-to-{old_pair[1]}": f"{new_pair[0]}-to-{new_pair[1]}",
        f"{old_pair[0]} to {old_pair[1]}": f"{new_pair[0]} to {new_pair[1]}",
        TEMPLATE["workflow"]: files["workflow"], TEMPLATE["script"]: files["script"],
        TEMPLATE["test"]: files["test"], TEMPLATE_STATE: files["state"], '"../forward-sync.cjs"': f'"../{files["script"].rsplit("/", 1)[1]}"',
    }
    pattern = re.compile("|".join(re.escape(key) for key in sorted(mapping, key=len, reverse=True)))

    def apply(text: str) -> str:
        return pattern.sub(lambda match: mapping[match.group(0)], text)

    for needle in (SEED_FROM, PROJECTION_FROM):
        if script.count(needle) != 1:
            raise MonitorError("The forward-sync script changed shape; the seeded-start patch no longer applies")
    script = script.replace(SEED_FROM, SEED_TO).replace(PROJECTION_FROM, PROJECTION_TO)
    script = re.sub(r"the target's [0-9.]+ behavior", "the target's behavior", script)
    if script.count(f'const STATE_PATH = "{TEMPLATE_STATE}";') != 1:
        raise MonitorError("The forward-sync script no longer keeps its state in the expected file")
    out = {files["script"]: apply(script), files["test"]: apply(templates["test"]).rstrip("\n") + "\n" + SEED_TEST,
           files["workflow"]: apply(templates["workflow"])}
    for path, text in out.items():
        if old_source in text and old_source not in (source, target):
            raise MonitorError(f"Generated {path} still names {old_source}")
    if files["script"] not in out[files["workflow"]] or files["test"] not in out[files["workflow"]]:
        raise MonitorError("The forward-sync workflow no longer references its script and test; update the generator")
    return out


def ci_branches(text: str) -> list[str] | None:
    match = CI_BRANCHES.search(text)
    if not match:
        return None
    return [part.strip().strip("'\"") for part in match.group(2).split(",") if part.strip()]


def enable_ci_text(text: str, branch: str) -> str:
    match = CI_BRANCHES.search(text)
    if not match:
        raise MonitorError("ci.yml has no pull_request branch list to extend")
    names = ci_branches(text) or []
    if branch in names:
        return text
    return text[:match.start(2)] + ", ".join([*names, branch]) + text[match.end(2):]


class GitHubError(MonitorError):
    def __init__(self, message: str, status: int | None = None):
        super().__init__(message)
        self.status = status


def gh_transport(method: str, path: str, body: dict[str, Any] | None = None) -> Any:
    """Call the GitHub REST API through the signed-in ``gh`` CLI."""
    gh = shutil.which("gh")
    if not gh:
        raise GitHubError("GitHub CLI (gh) is required to create branches")
    argv = [gh, "api", "-X", method, path, "-H", "Accept: application/vnd.github+json"]
    if body is not None:
        argv += ["--input", "-"]
    try:
        done = subprocess.run(argv, input=json.dumps(body) if body is not None else None, capture_output=True,
                              text=True, encoding="utf-8", errors="replace", timeout=40,
                              creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    except (OSError, subprocess.TimeoutExpired) as exc:
        raise GitHubError(f"GitHub request failed: {exc}") from exc
    text = done.stdout.strip()
    try:
        data = json.loads(text) if text else None
    except ValueError:
        data = None
    if done.returncode:
        status = None
        if isinstance(data, dict):
            try:
                status = int(data.get("status"))
            except (TypeError, ValueError):
                status = None
        detail = data.get("message") if isinstance(data, dict) else (done.stderr or text).strip()[:300]
        if status is None and "HTTP 404" in (done.stderr or ""):
            status = 404
        raise GitHubError(f"GitHub {method} {path.split('?', 1)[0]} failed: {detail}", status)
    return data


class DevBranchManager:
    def __init__(self, github_repo: str, transport: Callable[..., Any] | None = None,
                 fetch: Callable[[str], None] | None = None):
        if not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", github_repo or ""):
            raise MonitorError("A GitHub repository is required for dev branch management")
        self.repo = github_repo
        self.call = transport or gh_transport
        self.fetch = fetch
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, dict[str, Any]]] = {}

    # -- small GitHub helpers -------------------------------------------------
    def _api(self, method: str, path: str, body: dict[str, Any] | None = None) -> Any:
        return self.call(method, f"repos/{self.repo}/{path}", body)

    def _ref(self, branch: str) -> str | None:
        try:
            data = self._api("GET", f"git/ref/heads/{branch}")
        except GitHubError as exc:
            if exc.status == 404:
                return None
            raise
        sha = (data or {}).get("object", {}).get("sha")
        if not isinstance(sha, str) or not re.fullmatch(r"[0-9a-f]{40}", sha):
            raise MonitorError(f"Unexpected ref answer for {branch}")
        return sha

    def _file(self, path: str, ref: str) -> str | None:
        try:
            data = self._api("GET", f"contents/{path}?ref={ref}")
        except GitHubError as exc:
            if exc.status == 404:
                return None
            raise
        if not isinstance(data, dict) or data.get("encoding") != "base64":
            raise MonitorError(f"Unexpected content answer for {path}")
        return base64.b64decode(data["content"]).decode("utf-8")

    def _commit_files(self, parent: str, files: dict[str, str], message: str) -> str:
        tree = self._api("GET", f"git/commits/{parent}")["tree"]["sha"]
        new_tree = self._api("POST", "git/trees", {"base_tree": tree, "tree": [
            {"path": path, "mode": "100644", "type": "blob", "content": text} for path, text in files.items()]})["sha"]
        return self._api("POST", "git/commits", {"message": message, "tree": new_tree, "parents": [parent]})["sha"]

    def _create_ref(self, branch: str, sha: str) -> None:
        self._api("POST", "git/refs", {"ref": f"refs/heads/{branch}", "sha": sha})

    def _open_pr(self, base: str, head: str) -> dict[str, Any] | None:
        owner = self.repo.split("/", 1)[0]
        pulls = self._api("GET", f"pulls?state=open&base={base}&head={owner}:{head}&per_page=5") or []
        return self._pr(pulls[0]) if pulls else None

    @staticmethod
    def _pr(data: dict[str, Any]) -> dict[str, Any]:
        return {"number": data.get("number"), "url": data.get("html_url"), "title": data.get("title"),
                "state": "merged" if data.get("merged_at") else data.get("state"), "draft": bool(data.get("draft"))}

    def _ensure_pr(self, base: str, head: str, base_sha: str, files: dict[str, str], message: str,
                   title: str, body: str) -> dict[str, Any]:
        existing = self._open_pr(base, head)
        if existing:
            return existing
        if self._ref(head) is None:
            self._create_ref(head, self._commit_files(base_sha, files, message))
        return self._pr(self._api("POST", "pulls", {"base": base, "head": head, "title": title, "body": body,
                                                   "draft": False}))

    # -- status ---------------------------------------------------------------
    def status(self, branch: str, *, force: bool = False) -> dict[str, Any]:
        with self._lock:
            cached = self._cache.get(branch)
            if cached and not force and time.monotonic() - cached[0] < 60:
                return cached[1]
        result = self._status(branch)
        with self._lock:
            self._cache[branch] = (time.monotonic(), result)
        return result

    def _status(self, branch: str) -> dict[str, Any]:
        head = self._ref(branch)
        result: dict[str, Any] = {"branch": branch, "exists": head is not None, "ci": None, "sync": None}
        if head is None:
            return result
        ci_text = self._file(CI_PATH, head)
        names = ci_branches(ci_text) if ci_text is not None else None
        result["ci"] = {"enabled": names is not None and branch in names, "known": names is not None,
                        "pr": self._open_pr(branch, ci_branch(branch)) if DEV.fullmatch(branch) else None}
        state, workflow = self._sync_state(branch, head)
        if state:
            source = state["source"]
            source_head = self._ref(source)
            active = bool(source_head and self._file(workflow, source_head) is not None)
            pulls = self._api("GET", f"pulls?state=open&base={branch}&per_page=50") or []
            prefix = sync_prefix(source, branch)
            sync_prs = [self._pr(pr) for pr in pulls if str((pr.get("head") or {}).get("ref", "")).startswith(prefix)
                        and ((pr.get("head") or {}).get("repo") or {}).get("full_name", "").lower() == self.repo.lower()]
            result["sync"] = {"source": source, "active": active, "seeded": state.get("seeded") is True,
                              "setup_pr": None if active else self._open_pr(source, setup_branch(branch)),
                              "prs": sync_prs}
        return result

    def _sync_state(self, branch: str, head: str) -> tuple[dict[str, Any] | None, str]:
        """Find the forward-sync state that targets this branch, if any."""
        try:
            listing = self._api("GET", f"contents/.github?ref={head}") or []
        except GitHubError as exc:
            if exc.status == 404:
                return None, ""
            raise
        names = [item.get("name", "") for item in listing if isinstance(item, dict) and item.get("type") == "file"]
        candidates = [(f".github/{name}", None) for name in names
                      if re.fullmatch(r"forward-sync-\d+\.\d+-to-\d+\.\d+\.json", name)]
        if "forward-sync-baseline.json" in names:
            candidates.append((TEMPLATE_STATE, TEMPLATE["workflow"]))
        for path, workflow in candidates:
            try:
                state = json.loads(self._file(path, head) or "null")
            except ValueError:
                continue
            if (isinstance(state, dict) and state.get("target") == branch and
                    DEV.fullmatch(str(state.get("source")))):
                return state, workflow or pair_files(state["source"], branch)["workflow"]
        return None, ""

    # -- actions --------------------------------------------------------------
    def create(self, source: str, target: str, *, sync: bool = True, retire: bool = True) -> dict[str, Any]:
        short(source), short(target)
        if _key(target) <= _key(source):
            raise MonitorError("The new branch must be a later version than its source")
        source_sha = self._ref(source)
        if source_sha is None:
            raise MonitorError(f"Source branch {source} does not exist")
        generated = None
        if sync:
            templates = {name: self._file(path, source_sha) for name, path in TEMPLATE.items()}
            missing = [TEMPLATE[name] for name, text in templates.items() if text is None]
            if missing:
                raise MonitorError(f"{source} has no forward-sync template ({', '.join(missing)}); create without sync")
            generated = generate(templates, source, target)
        steps: list[str] = []
        target_sha = self._ref(target)
        if target_sha is None:
            if sync:
                state = {"version": 1, "source": source, "target": target, "sourceCheckpoint": source_sha,
                         "projectionCheckpoint": source_sha, "seeded": True}
                head = self._commit_files(source_sha, {pair_files(source, target)["state"]: json.dumps(state, indent=2) + "\n"},
                                          f"Seed forward-sync state for {source} into {target}\n\n"
                                          "Records where the new branch was cut so the first forward sync "
                                          "projects only later source commits.")
            else:
                head = source_sha
            self._create_ref(target, head)
            steps.append("branch-created")
        elif sync:
            existing = self._file(pair_files(source, target)["state"], target_sha)
            try:
                state = json.loads(existing) if existing else {}
            except ValueError:
                state = {}
            if not (state.get("source") == source and state.get("target") == target):
                raise MonitorError(f"Branch {target} already exists and was not created here for {source}")
            steps.append("branch-exists")
        else:
            raise MonitorError(f"Branch {target} already exists")
        result: dict[str, Any] = {"source": source, "target": target, "steps": steps, "setup_pr": None,
                                  "retired": [], "warnings": []}
        if generated:
            files = pair_files(source, target)
            result["setup_pr"] = self._ensure_pr(
                source, setup_branch(target), source_sha, generated,
                f"ci: forward-sync {source} into {target}",
                f"ci: forward-sync {source} into {target}",
                "\n".join([
                    "### Purpose",
                    f"Open reviewable forward-sync PRs from `{source}` into the newly cut `{target}` "
                    "whenever the source branch moves.",
                    "",
                    "### Changes",
                    f"- `{files['workflow']}`: triggers on pushes to the source branch.",
                    f"- `{files['script']}`: the existing forward-sync reconciler for this branch pair. "
                    "It also starts from the state file seeded when the target was cut, because a new "
                    "branch has no merged sync PR yet.",
                    f"- `{files['test']}`: the existing tests for this pair, plus the seeded start.",
                    "",
                    "No runtime files change. The sync never merges automatically.",
                ]))
            steps.append("setup-pr")
            if retire:
                result["retired"] = self._retire(files["workflow"], result["warnings"])
        if self.fetch:
            try:
                self.fetch(target)
            except MonitorError as exc:
                result["warnings"].append(f"Local fetch of {target} failed: {exc}")
        with self._lock:
            self._cache.pop(target, None)
        return result

    def _retire(self, keep: str, warnings: list[str]) -> list[str]:
        retired = []
        data = self._api("GET", "actions/workflows?per_page=100") or {}
        for workflow in data.get("workflows", []):
            path = str(workflow.get("path", ""))
            if path == keep or not FORWARD_WORKFLOW.fullmatch(path) or workflow.get("state") != "active":
                continue
            try:
                self._api("PUT", f"actions/workflows/{workflow['id']}/disable")
                retired.append(path)
            except GitHubError as exc:
                warnings.append(f"Could not disable {path}: {exc}")
        return retired

    def enable_ci(self, branch: str) -> dict[str, Any]:
        short(branch)
        head = self._ref(branch)
        if head is None:
            raise MonitorError(f"Branch {branch} does not exist")
        text = self._file(CI_PATH, head)
        if text is None:
            raise MonitorError(f"{branch} has no {CI_PATH}")
        updated = enable_ci_text(text, branch)
        if updated == text:
            return {"branch": branch, "enabled": True, "pr": None}
        pr = self._ensure_pr(
            branch, ci_branch(branch), head, {CI_PATH: updated}, f"ci: run pull request CI on {branch}",
            f"ci: run pull request CI on {branch}",
            "\n".join(["### Purpose", "Turn on pull request CI for this release branch, which was created with CI "
                       "off while its adaptation was still in progress.", "",
                       f"Adds the branch to the `pull_request.branches` list in `{CI_PATH}`. Nothing else changes."]))
        with self._lock:
            self._cache.pop(branch, None)
        return {"branch": branch, "enabled": False, "pr": pr}
