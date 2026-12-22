"""Manual updates of the local dashboard from published workbench releases."""
import json
import os
import re
import subprocess
import threading
import urllib.request

from fl_dashboard.paths import APP_ROOT

PROJECT = "physics31415926/fl-plugin-upgrade-workflow"
REPOSITORY = "https://github.com/" + PROJECT
TAG = "dsh-plugin-v"
LOCK = threading.Lock()


def version(value):
    if not isinstance(value, str) or not re.fullmatch(r"[0-9]{1,8}(?:\.[0-9]{1,8}){2}", value):
        raise ValueError("无法识别正式发布版本")
    return tuple(map(int, value.split(".")))


def latest():
    url = f"https://api.github.com/repos/{PROJECT}/releases/latest"
    try:
        with urllib.request.urlopen(url, timeout=10) as response:
            tag = json.loads(response.read(1_000_000))["tag_name"]
    except (OSError, KeyError, ValueError, TypeError) as exc:
        raise ValueError("无法读取 GitHub 发布信息，请稍后重试") from exc
    if not isinstance(tag, str) or not tag.startswith(TAG):
        raise ValueError("未找到兼容的发布标签")
    return tag[len(TAG):]


def git(root, *args):
    try:
        result = subprocess.run(["git", "-C", str(root), *args], check=True, timeout=60,
                                env={**os.environ, "GIT_TERMINAL_PROMPT": "0"},
                                stdin=subprocess.DEVNULL, capture_output=True,
                                creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError("请检查 Git 仓库和网络。仅支持快进更新，分叉时请手动处理") from exc
    return result.stdout.decode("utf-8", errors="replace").strip()


def update(body, root=APP_ROOT):
    if set(body) not in (set(), {"install"}):
        raise ValueError("更新请求包含未知参数")
    with LOCK:
        current = json.loads((root / "integrations/dsh-plugin/package.json").read_text("utf-8"))["version"]
        target = latest()
        available = version(target) > version(current)
        result = dict(current=current, latest=target, available=available,
                      url=f"{REPOSITORY}/releases/tag/{TAG}{target}")
        if "install" not in body:
            return result
        if not available or body["install"] != target:
            raise ValueError("发布版本已变化，请重新检查更新")
        if git(root, "branch", "--show-current") != "main" or git(root, "status", "--porcelain"):
            raise ValueError("请使用干净的 main 工作副本。本地改动已保留")
        head = git(root, "rev-parse", "HEAD")
        ref = "refs/fl-dashboard/releases/" + target
        git(root, "fetch", "--no-tags", "--no-recurse-submodules", REPOSITORY + ".git",
            f"refs/tags/{TAG}{target}:{ref}")
        commit = git(root, "rev-parse", "--verify", ref + "^{commit}")
        git(root, "merge-base", "--is-ancestor", head, commit)
        if (git(root, "rev-parse", "HEAD") != head or git(root, "branch", "--show-current") != "main"
                or git(root, "status", "--porcelain")):
            raise ValueError("工作副本已变化，请重新检查更新")
        git(root, "merge", "--ff-only", "--no-overwrite-ignore", commit)
        return {**result, "installed": True}
