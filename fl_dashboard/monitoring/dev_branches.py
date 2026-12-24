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
from pathlib import Path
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

# Read the immutable cut checkpoint from source, never seed the target.
SEED_FROM = (
    '  const reviewedSource = completed ? marker(completed, SOURCE_MARKER) : null;\n'
    '  if (!reviewedSource) throw new Error("A reviewed source checkpoint is required to initialize native sync.");\n'
    '  if (!(await included(reviewedSource, sourceSha))) throw new Error("Source history was rewritten since the reviewed checkpoint.");\n'
    '  if (!(await included(completed.head.sha, targetSha))) throw new Error("The merged sync head is missing from target; preserve merge ancestry.");\n'
)
SEED_TO = (
    '  const cut = await jsonAt(STATE_PATH, sourceSha, true);\n'
    '  if (cut) {\n'
    '    validateState(cut);\n'
    '    if (cut.sourceCheckpoint !== cut.projectionCheckpoint || !(await included(cut.sourceCheckpoint, targetSha)))\n'
    '      throw new Error("The configured branch cut is not a shared checkpoint.");\n'
    '  }\n'
    '  const reviewedSource = completed ? marker(completed, SOURCE_MARKER) : cut?.sourceCheckpoint;\n'
    '  if (!reviewedSource) throw new Error("A reviewed source checkpoint is required to initialize native sync.");\n'
    '  if (!(await included(reviewedSource, sourceSha))) throw new Error("Source history was rewritten since the reviewed checkpoint.");\n'
    '  if (completed && !(await included(completed.head.sha, targetSha))) throw new Error("The merged sync head is missing from target; preserve merge ancestry.");\n'
)
PROJECTION_FROM = "  const completedProjection = marker(completed, PROJECTION_MARKER, false);\n"
PROJECTION_TO = "  const completedProjection = completed ? marker(completed, PROJECTION_MARKER, false) : null;\n"
SEED_TEST = '''

test("the source configuration bootstraps a clean target", async () => {
  const f = fixture({ prs: [], state: null, comparisons: { [T + "..." + OLD]: "behind" } });
  f.contents[S + ":" + STATE_PATH] = baseline({ projectionCheckpoint: OLD });
  const result = await f.run();
  assert.equal(result.status, "pr-created");
  assert.equal(firstProject(f).sourceCheckpoint, OLD);
  assert.equal(firstProject(f).projectionCheckpoint, OLD);
  assert.equal(f.refs["heads/" + TARGET], T);
});

test("an unseeded branch without a merged sync PR still refuses to start", async () => {
  const f = fixture({ prs: [], state: baseline() });
  await assert.rejects(f.run(), /reviewed source checkpoint is required/);
});

test("later cycles use the merged projection without a target state file", async () => {
  const completed = mergedPr({ body: [MARKER, sourceMarker(OLD), projectionMarker(P)].join("\\n") });
  const f = fixture({ state: null, prs: [completed], comparisons: { [T + "..." + INITIAL]: "behind" } });
  f.contents[S + ":" + STATE_PATH] = baseline({ sourceCheckpoint: INITIAL, projectionCheckpoint: INITIAL });
  assert.equal((await f.run()).status, "pr-created");
  assert.equal(firstProject(f).sourceCheckpoint, OLD);
  assert.equal(firstProject(f).projectionCheckpoint, P);
  assert.equal(f.refs["heads/" + TARGET], T);
});

test("a setup-only source push never opens an empty PR", async () => {
  const f = fixture({ prs: [], state: null, comparisons: { [T + "..." + OLD]: "behind" } });
  f.contents[S + ":" + STATE_PATH] = baseline({ projectionCheckpoint: OLD });
  const result = await forwardSync({ github: f.github, core: { info() {}, setOutput() {} },
    context: { repo: { owner: "org", repo: "repo" }, payload: {} },
    project: async () => ({ projectionSha: OLD, commits: [], noContentChange: true }) });
  assert.equal(result.status, "already-processed");
  assert.deepEqual(f.writes(), []);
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
        "projection": f".github/scripts/forward-sync-projection-{pair}.cjs",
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


def generate(templates: dict[str, str], source: str, target: str, cut_sha: str) -> dict[str, str]:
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
        '"./forward-sync-projection.cjs"': f'"./{files["projection"].rsplit("/", 1)[1]}"',
    }
    pattern = re.compile("|".join(re.escape(key) for key in sorted(mapping, key=len, reverse=True)))

    def apply(text: str) -> str:
        return pattern.sub(lambda match: mapping[match.group(0)], text)

    state_from = '  let state = await jsonAt(STATE_PATH, targetSha, true);'
    projected_sha = '  const projectionSha = projected.projectionSha;'
    for needle in (SEED_FROM, PROJECTION_FROM, state_from, projected_sha, 'require("./forward-sync-projection.cjs")'):
        if script.count(needle) != 1:
            raise MonitorError("The forward-sync script changed shape; the branch-cut patch no longer applies")
    script = script.replace(SEED_FROM, SEED_TO).replace(PROJECTION_FROM, PROJECTION_TO).replace(
        state_from, '  let state = cut || await jsonAt(STATE_PATH, targetSha, true);')
    script = script.replace(projected_sha, '  if (!open && projected.noContentChange) return result("already-processed");\n' + projected_sha)
    script = re.sub(r"the target's [0-9.]+ behavior", "the target's behavior", script)
    if script.count(f'const STATE_PATH = "{TEMPLATE_STATE}";') != 1:
        raise MonitorError("The forward-sync script no longer keeps its state in the expected file")
    out = {files["script"]: apply(script), files["test"]: apply(templates["test"]).rstrip("\n") + "\n" + SEED_TEST,
           files["workflow"]: apply(templates["workflow"])}
    # Keep watching the shared implementation; the adapter and checkpoint are
    # also inputs to this pair's tests/workflow.
    test_path = f"      - {files['test']}\n"
    if out[files['workflow']].count(test_path) != 1:
        raise MonitorError('The workflow test path filter changed; cannot register setup inputs')
    out[files['workflow']] = out[files['workflow']].replace(test_path, test_path +
        f"      - {files['projection']}\n      - {files['state']}\n")
    for path, text in out.items():
        if old_source in text and old_source not in (source, target):
            raise MonitorError(f"Generated {path} still names {old_source}")
    if files["script"] not in out[files["workflow"]] or files["test"] not in out[files["workflow"]]:
        raise MonitorError("The forward-sync workflow no longer references its script and test; update the generator")
    out[files['state']] = json.dumps({'version': 1, 'source': source, 'target': target,
                                      'sourceCheckpoint': cut_sha, 'projectionCheckpoint': cut_sha}, indent=2) + '\n'
    from fl_dashboard.monitoring.sync_projection import generate_projection
    out[files['projection']] = generate_projection(files)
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
                 fetch: Callable[[str], None] | None = None, receipt_dir: Path | None = None):
        if (not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", github_repo or "") or
                any(part in ('.', '..') for part in github_repo.split('/'))):
            raise MonitorError("A GitHub repository is required for dev branch management")
        self.repo = github_repo
        self.call = transport or gh_transport
        self.fetch = fetch
        self._lock = threading.Lock()
        self._cache: dict[str, tuple[float, dict[str, Any]]] = {}
        self._receipt_dir = receipt_dir / github_repo if receipt_dir else None
        self._cuts: dict[str, tuple[str, str]] = {}

    def _remember_cut(self, source: str, target: str, sha: str) -> None:
        self._cuts[target] = (source, sha)
        if self._receipt_dir:
            self._receipt_dir.mkdir(parents=True, exist_ok=True)
            path = self._receipt_dir / (target + '.json')
            tmp = path.with_suffix(f'.{os.getpid()}.{threading.get_ident()}.tmp')
            tmp.write_text(json.dumps([source, sha]), encoding='utf-8')
            tmp.replace(path)

    def _cut(self, target: str) -> tuple[str, str] | None:
        if not DEV.fullmatch(target):
            return None
        if target in self._cuts:
            return self._cuts[target]
        if self._receipt_dir:
            try:
                source, sha = json.loads((self._receipt_dir / (target + '.json')).read_text(encoding='utf-8'))
                if DEV.fullmatch(source) and re.fullmatch('[a-f0-9]{40}', sha):
                    return source, sha
            except (FileNotFoundError, TypeError, ValueError):
                pass
        return None

    def _includes(self, sha: str, head: str) -> bool:
        return sha == head or self._api('GET', f'compare/{sha}...{head}?per_page=1').get('status') in ('ahead', 'identical')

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

    def _expected_tree(self, parent: str, files: dict[str, str]) -> str:
        tree = self._api("GET", f"git/commits/{parent}")["tree"]["sha"]
        return self._api("POST", "git/trees", {"base_tree": tree, "tree": [
            {"path": path, "mode": "100644", "type": "blob", "content": text} for path, text in files.items()]})["sha"]

    def _commit_files(self, parent: str, files: dict[str, str], message: str) -> str:
        new_tree = self._expected_tree(parent, files)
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
        if not state and DEV.fullmatch(branch):
            # No marker on the target. The setup PR also identifies its source
            # on other installations, even after merging and deleting its head.
            cut = self._cut(branch)
            source = cut[0] if cut and self._includes(cut[1], head) else None
            if not source:
                owner = self.repo.split('/', 1)[0]
                prs = self._api('GET', f'pulls?state=all&head={owner}:{setup_branch(branch)}&per_page=100') or []
                source = next((pr['base']['ref'] for pr in prs if (pr.get('merged_at') or pr.get('state') == 'open')
                               and DEV.fullmatch((pr.get('base') or {}).get('ref', ''))), None)
            if source:
                state, workflow = {'source': source}, pair_files(source, branch)['workflow']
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
        steps: list[str] = []
        warnings: list[str] = []
        cut_sha = source_sha
        target_sha = self._ref(target)
        if target_sha is None:
            self._create_ref(target, cut_sha)
            if sync:
                try:
                    self._remember_cut(source, target, cut_sha)
                except OSError:
                    warnings.append('Could not persist the branch cut receipt; retry in this dashboard process.')
            steps.append("branch-created")
        elif sync:
            cut = self._cut(target)
            if not cut or cut[0] != source or not self._includes(cut[1], target_sha) or not self._includes(cut[1], source_sha):
                raise MonitorError(f"Branch {target} already exists and was not created here for {source}")
            cut_sha = cut[1]
            steps.append("branch-exists")
        else:
            raise MonitorError(f"Branch {target} already exists")
        result: dict[str, Any] = {"source": source, "target": target, "steps": steps, "setup_pr": None,
                                  "retired": [], "warnings": warnings}
        if sync:
            files = pair_files(source, target)
            try:
                if self._file(files['workflow'], source_sha) is not None:
                    if ('branch-created' in steps or not self._matches_cut(source_sha, source, target, cut_sha)):
                        raise MonitorError('A workflow already occupies the setup path; it was left untouched')
                    steps.append('setup-active')
                else:
                    result['setup_pr'] = self._setup(source, target, source_sha, cut_sha)
                    steps.append('setup-pr')
            except MonitorError as exc:
                result['recovery'] = {'kind': 'forward-sync-setup', 'repo': self.repo, 'source': source, 'target': target,
                                      'source_sha': cut_sha, 'setup_branch': setup_branch(target), 'reason': str(exc)}
            if retire and 'recovery' not in result:
                try:
                    result['retired'] = self._retire(files['workflow'], warnings)
                except MonitorError as exc:
                    warnings.append(f'Could not inspect previous workflows: {exc}')
        if self.fetch:
            try:
                self.fetch(target)
            except MonitorError as exc:
                result["warnings"].append(f"Local fetch of {target} failed: {exc}")
        with self._lock:
            self._cache.pop(target, None)
        return result

    def _matches_cut(self, ref: str, source: str, target: str, cut_sha: str) -> bool:
        try:
            state = json.loads(self._file(pair_files(source, target)['state'], ref) or 'null')
        except ValueError:
            return False
        return (isinstance(state, dict) and state.get('version') == 1 and state.get('source') == source and
                state.get('target') == target and state.get('sourceCheckpoint') == cut_sha == state.get('projectionCheckpoint'))

    def _setup(self, source: str, target: str, source_sha: str, cut_sha: str) -> dict[str, Any]:
        templates = {name: self._file(path, source_sha) for name, path in TEMPLATE.items()}
        missing = [TEMPLATE[name] for name, text in templates.items() if text is None]
        if missing:
            raise MonitorError(f"Missing forward-sync template: {', '.join(missing)}")
        generated = generate(templates, source, target, cut_sha)
        if self._file('.github/scripts/forward-sync-projection.cjs', source_sha) is None:
            raise MonitorError('Missing shared forward-sync projection implementation on the source')
        for path in generated:
            if self._file(path, source_sha) is not None or (source_sha != cut_sha and self._file(path, cut_sha) is not None):
                raise MonitorError(f'Setup path {path} already exists on the source; it was left untouched')
        head = setup_branch(target)
        tip = self._ref(head)
        title = 'ci: configure reviewed forward synchronization'
        if tip:
            # Compare the whole tree, not just the intended files: never
            # attach an unrelated or subsequently edited head to a new PR.
            existing = self._open_pr(source, head)
            if existing:
                if not self._matches_cut(tip, source, target, cut_sha):
                    raise MonitorError('Existing setup PR does not identify this branch cut; it was left untouched')
                return existing
            commit = self._api('GET', f'git/commits/{tip}')
            parents = commit.get('parents', [])
            if len(parents) != 1 or commit.get('message') != title:
                raise MonitorError('Unexpected existing setup branch; it was left untouched')
            parent = parents[0]['sha']
            if not self._includes(cut_sha, parent) or not self._includes(parent, source_sha):
                raise MonitorError('Existing setup branch has unexpected ancestry')
            if self._expected_tree(parent, generated) != commit['tree']['sha']:
                raise MonitorError('Existing setup branch differs from the expected setup; it was left untouched')
        else:
            self._create_ref(head, self._commit_files(source_sha, generated, title))
        return self._pr(self._api('POST', 'pulls', {'base': source, 'head': head, 'title': title, 'draft': False,
            'body': 'Configure a source-side workflow, reconciler, tests and a reviewed branch-cut checkpoint. '
                    'Incoming changes require a pull request. The target is not modified by this setup.'}))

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
