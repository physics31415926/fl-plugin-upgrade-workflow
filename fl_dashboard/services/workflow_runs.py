"""Durable run receipts and one-shot delivery to a local Harness client."""
from __future__ import annotations

import json
import os
import re
import secrets
import threading
import time
from datetime import datetime, timezone
from pathlib import Path

from fl_dashboard.paths import APP_ROOT

PR_FORMAT = Path(__file__).with_name("workflow_pr.md").read_text(encoding="utf-8")
PLANS = {
    "version_upgrade": ["环境准备", "版本基线", "差异分析", "兼容适配", "回归验收", "新版本支持模型测试", "PR 与 CI 核查"],
    "backend_adapt": ["环境准备", "范围确认", "复现定位", "后端适配", "定向验收", "PR 与 CI 核查"],
}
SESSION_ID = re.compile(r"(?:session-)?(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32})")


def stamp():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def field(data, name, limit=120, *, required=False):
    value = data.get(name, "")
    if not isinstance(value, str) or len(value) > limit or "\x00" in value:
        raise ValueError(f"Invalid {name}")
    value = value.strip()
    if required and not value:
        raise ValueError(f"Missing {name}")
    return value


def resolve_skill(project, kind, agent_path=""):
    engine = project.engine_name
    if engine not in ("vllm", "sglang"):
        raise ValueError("Unsupported workflow engine")
    skill = "infer-" + engine + ("-plugin-upgrade" if kind == "version_upgrade" else "-hw-adapt")
    # Priority: settings-panel agent_path → env var → well-known locations
    settings_root = agent_path.strip() if isinstance(agent_path, str) else ""
    explicit = settings_root or os.environ.get("FL_FLAGSCALE_AGENT_PATH", "").strip()
    roots = [Path(explicit).expanduser()] if explicit else [
        APP_ROOT.parent / "FlagScale-Agent",
        Path.home() / "Documents/GitHub/FlagScale-Agent",
        Path.home() / "GitHub/FlagScale-Agent",
    ]
    directories = [root / "flagscale_agent" / "skills" for root in roots]
    if not explicit:
        directories.append(Path.home() / ".agents" / "skills")
    for directory in directories:
        path = directory / skill / "SKILL.md"
        if path.is_file():
            return path.resolve()
    raise ValueError(f"未找到 flagscale_agent/skills/{skill}/SKILL.md，请在任务设置中填写 FlagScale-Agent 路径，或设置 FL_FLAGSCALE_AGENT_PATH")


def configured_agent_path(project):
    """FlagScale-Agent checkout chosen in the web settings panel, if any."""
    store = getattr(project, "flagscale_settings", None)
    try:
        value = store.snapshot().get("agent_path", "") if store is not None else ""
    except Exception:
        return ""
    return value if isinstance(value, str) else ""


def specification(project, body):
    kind = body.get("kind", "version_upgrade")
    branch = field(body, "branch", 200, required=True)
    if not isinstance(kind, str) or kind not in PLANS or branch.startswith("-") or re.search(r"\s", branch):
        raise ValueError("Invalid workflow type or branch")
    backend = field(body, "backend", required=kind == "backend_adapt")
    if kind == "version_upgrade" and not backend:
        backend = "cuda"
    upstream = field(body, "upstream")
    raw_goal = body.get("goal", "")
    wrapped = isinstance(raw_goal, str) and raw_goal.startswith("本次任务：")
    goal = field(body, "goal", 8000 if wrapped else 5000)
    head = field(body, "head")
    machine = field(body, "machine", 200)
    skill = resolve_skill(project, kind, configured_agent_path(project))
    spec = dict(kind=kind, skill=skill.parent.name, branch=branch, backend=backend,
                target_vllm_ref=upstream, plugin_base_sha=head, steps=PLANS[kind])
    if wrapped:
        # The form echoed back a previously generated prompt, possibly edited.
        # Use it verbatim instead of wrapping the wrapper a second time.
        spec["prompt"] = goal
        return spec
    lines = [f"本次任务：{goal}" if goal else "本次任务：按指定技能完成适配并汇报验收结果。",
             f"项目 {project.label}，目标分支 {branch}。技能文件 {skill}",
             "下面是完整工作流的参考步骤，只执行本次任务要求的部分。执行适配前在本机读取上面的技能文件，引用按技能目录解析。",
             "禁止把本机路径、主机信息、分支名或凭据带入 PR。",
             " → ".join(PLANS[kind]), f"上游 {upstream or '按项目配置'}，后端 {backend or '按任务范围'}。",
             f"机器提示 {machine}" if machine else "",
             "改动前先读 AGENTS.md，保护已有改动并使用独立 worktree。按指定技能和分支测试规范执行，缺少技能时说明，禁止跨框架套用。",
             "版本升级先列目标版本新增支持的模型、用例、设备和校验办法。停在模型测试前，等待人工确认。"
             "收到明确确认前不得测试新增模型或进入最后一步。" if kind == "version_upgrade" else "",
             "PR 只起草不提交，按仓库模板填写，区分当前 HEAD 与历史、未测项。仅在用户要求的任务范围内操作。",
             PR_FORMAT if kind == "backend_adapt" else ""]
    return dict(kind=kind, skill=skill.parent.name, branch=branch, backend=backend, target_vllm_ref=upstream, plugin_base_sha=head,
                steps=PLANS[kind], prompt="\n".join(filter(None, lines)))


class WorkflowRuns:
    """One local dashboard owns its private state. Never replay a claimed prompt."""

    def __init__(self, state, save):
        self.path = state / "workflow-receipts.json"
        self.save = save
        self.lock = threading.RLock()
        self.rows = json.loads(self.path.read_text(encoding="utf-8")) if self.path.exists() else {}
        self.last_seen = 0
        self.pending = {}
        for row in self.rows.values():
            if row["status"] in ("queued", "starting"):
                row["status"] = "interrupted"
            if row.get("open_result") == "pending":
                row["open_result"] = "expired"

    def online(self):
        return bool(self.last_seen and time.monotonic() - self.last_seen < 18)

    def persist(self):
        self.save(self.path, self.rows)

    def view(self, projects):
        with self.lock:
            labels = {p.id: p.label for p in projects}
            result = []
            for row in self.rows.values():
                if row["project_id"] not in labels:
                    continue
                if row.get("archived") or (row["executor"] == "harness" and row["status"] == "missing"):
                    continue
                item = {k: v for k, v in row.items() if k not in ("ticket", "prompt")}
                item.update(label=labels[row["project_id"]], platforms={})
                if row["executor"] == "harness" and not self.online() and row["status"] in ("running", "accepted"):
                    item["status"] = "disconnected"
                result.append(item)
            return sorted(result, key=lambda r: r["started_at"], reverse=True)

    def create(self, project, body, executor="harness"):
        spec = specification(project, body)
        key = field(body, "request_id", required=True)
        if not re.fullmatch(r"[0-9a-f]{32}", key):
            raise ValueError("Invalid request ID")
        if key in self.rows:
            raise ValueError("该请求已登记，请查看运行记录，勿重复提交")
        if executor == "harness" and not self.online() and body.get("direct") is not True:
            raise ValueError("DeepSeek Harness 未连接，请加载新版插件后再提交")
        row = dict(**spec, project_id=project.id, run_id=key, executor=executor, status="queued",
                   started_at=stamp(), updated_at=stamp(), phase="queued")
        self.rows[key] = row
        return row

    def enqueue(self, row, action, prompt="", direct=False):
        key = row["run_id"]
        if key in self.pending:
            raise ValueError("该运行已有待处理请求")
        ticket = secrets.token_hex(16)
        cmd = dict(action=action, project=row["project_id"], run_id=key, ticket=ticket,
                   session=row.get("session"), branch=row["branch"], prompt=prompt)
        if action != "open":
            row["ticket"] = ticket
            row["status"] = "starting" if direct else "queued"
        row["updated_at"] = stamp()
        self.persist()
        self.pending[key] = (time.monotonic(), cmd, direct)
        return {"ok": True, "run_id": key, **({"command": cmd} if direct else {})}

    def poll(self):
        self.last_seen = time.monotonic()
        command = None
        dirty = False
        for key, (created, cmd, claimed) in list(self.pending.items()):
            row = self.rows[key]
            if self.last_seen - created > (120 if claimed else 30):
                del self.pending[key]
                if cmd["action"] != "open":
                    row["status"] = "interrupted"
                else:
                    row["open_result"] = "expired"
                dirty = True
            elif not claimed and command is None:
                self.pending[key] = (created, cmd, True)
                command = cmd
                if cmd["action"] != "open":
                    row["status"] = "starting"
                dirty = True
        if dirty:
            self.persist()
        watch = [dict(run_id=r["run_id"], project=r["project_id"], session=r["session"], ticket=r["ticket"])
                 for r in self.rows.values() if r.get("session") and r["status"] in ("accepted", "running")]
        # Archive changes can happen long after the last turn went idle.
        tracked = [dict(run_id=r["run_id"], project=r["project_id"], session=r["session"],
                        ticket=r["ticket"], archived=bool(r.get("archived")), missing=r["status"] == "missing")
                   for r in self.rows.values() if r["executor"] == "harness" and r.get("session")]
        return {"ok": True, "command": command, "watch": watch, "tracked": tracked}

    def report(self, row, body):
        key, state = row["run_id"], body.get("state")
        expected = (self.pending[key][1]["ticket"] if key in self.pending and state in ("opened", "unavailable")
                    else row.get("ticket", ""))
        if not secrets.compare_digest(field(body, "ticket", required=True).encode(), expected.encode()):
            raise ValueError("Stale delivery")
        if state in ("archived", "restored"):
            if not row.get("session") or row["session"] != body.get("session"):
                raise ValueError("Unexpected archive state")
            row["archived"] = state == "archived"
            if state == "restored" and row["status"] == "missing":
                row["status"] = "accepted"
        elif state in ("running", "idle", "missing"):
            if row["status"] not in ("accepted", "running") or row.get("session") != body.get("session"):
                raise ValueError("Unexpected session state")
            if state == "idle" and row["kind"] == "version_upgrade" and not row.get("approval"):
                state = "waiting_approval"
            row["status"] = state
        else:
            if key not in self.pending or not self.pending[key][2]:
                raise ValueError("No claimed request")
            action = self.pending[key][1]["action"]
            if action == "open":
                if state not in ("opened", "unavailable"):
                    raise ValueError("Invalid open result")
                row["open_result"] = state
            elif state == "created" and action == "start" and not row.get("session"):
                session = field(body, "session")
                if not SESSION_ID.fullmatch(session):
                    raise ValueError("Invalid Harness session")
                row["session"] = session
            elif state == "accepted" and row.get("session") and row["session"] == body.get("session"):
                row.update(status=state, phase="models" if action == "confirm" else "session")
            elif state == "failed":
                row["status"] = "failed"
            else:
                raise ValueError("Invalid delivery result")
            if state != "created":
                del self.pending[key]
        row["updated_at"] = stamp()
        self.persist()
        return {"ok": True}

    def control(self, project, body):
        op = body.get("op")
        with self.lock:
            if op == "poll":
                return self.poll()
            if op == "create":
                row = self.create(project, body)
                return self.enqueue(row, "start", row.pop("prompt"), body.get("direct") is True)
            row = self.rows.get(field(body, "run_id"))
            if not row or row["project_id"] != project.id:
                raise ValueError("运行不属于所选项目")
            if row["executor"] == "flagscale":
                if row.get("archived"):
                    raise ValueError("会话已归档，请先恢复会话")
                if op != "confirm" or not row.get("task_id") or project.sessions is None:
                    raise ValueError("FlagScale 任务未就绪")
                prompt = self.approve(row, body)
                row.update(phase="models", status="starting", updated_at=stamp())
                self.persist()
                try:
                    result = project.sessions.message(row["task_id"], prompt)
                except Exception:
                    row["status"] = "interrupted"
                    self.persist()
                    raise
                row.update(status=result.get("status") or "running", updated_at=stamp())
                self.persist()
                return {"ok": True, "run_id": row["run_id"]}
            if op == "report":
                return self.report(row, body)
            if row.get("archived") or row["status"] == "missing":
                raise ValueError("会话已归档或不可用")
            if not row.get("session") or not self.online() or row["run_id"] in self.pending:
                raise ValueError("原会话未就绪或 Harness 未连接")
            if op == "open":
                row["open_result"] = "pending"
                return self.enqueue(row, "open")
            if op == "confirm":
                return self.enqueue(row, "confirm", self.approve(row, body))
            raise ValueError("无效操作或已确认")

    @staticmethod
    def approve(row, body):
        if row["kind"] != "version_upgrade" or row["status"] != "waiting_approval" or row.get("approval"):
            raise ValueError("无效操作或已确认")
        scope = field(body, "scope", 500, required=True)
        if body.get("confirmed") is not True:
            raise ValueError("需要人工确认模型和测试范围")
        row["approval"] = {"scope": scope, "at": stamp()}
        return ("人工确认的新版本模型及测试范围：" + scope +
                "。只按此范围继续，未明确授权不得使用设备。保留每个模型的结果，最后按以下格式起草 PR。\n" + PR_FORMAT)

    def flagscale(self, project, meta, payload, create, start):
        """Reserve before starting. Never retry a provider call after an ambiguous failure."""
        with self.lock:
            row = self.create(project, {**meta, "branch": payload.get("branch"), "goal": payload.get("goal", "")}, "flagscale")
            if len(row["prompt"]) > 8000:
                del self.rows[row["run_id"]]
                raise ValueError("请缩短 FlagScale 任务目标")
            row["status"] = "starting"
            payload = {**payload, "goal": row.pop("prompt")}
            payload.pop("start", None)
            if not payload.get("profile_id"):
                payload.update(local_only=True, backend=row["backend"])
            self.persist()
        try:
            result = create(payload)
            with self.lock:
                row["task_id"] = result["id"]
                self.persist()
            result = start(result["id"])
        except Exception:
            with self.lock:
                row["status"] = "failed"
                row["archived"] = True
                self.persist()
            raise
        with self.lock:
            row.update(status=result.get("status") or "starting", phase="task", updated_at=stamp())
            self.persist()
        return result

    def refresh(self, project):
        with self.lock:
            has_flagscale = any(r["project_id"] == project.id and r["executor"] == "flagscale"
                                for r in self.rows.values())
            if has_flagscale and project.sessions is not None:
                manager = getattr(project.sessions, "flagscale", project.sessions)
                if manager is not None and hasattr(manager, "workflow_statuses"):
                    self.observe_tasks(project, manager.workflow_statuses())

    def observe_tasks(self, project, sessions):
        with self.lock:
            by_id = {s.get("id"): s for s in sessions}
            dirty = False
            for row in self.rows.values():
                if row["project_id"] != project.id or not row.get("task_id"):
                    # Hide flagscale rows that never got a session (create/start failed).
                    if (row["project_id"] == project.id and row["executor"] == "flagscale"
                            and not row.get("task_id") and row["status"] in ("failed", "starting")
                            and not row.get("archived")):
                        row["archived"] = True
                        dirty = True
                    continue
                task = by_id.get(row["task_id"], {})
                if (row["executor"] == "flagscale" and row["task_id"] not in by_id
                        and row["status"] not in ("queued", "starting", "running")):
                    # The session was deleted or purged from the manager; hide the run.
                    if not row.get("archived"):
                        row["archived"] = True
                        dirty = True
                    continue
                if "archived" in task and bool(row.get("archived")) != task["archived"]:
                    row["archived"] = task["archived"]
                    dirty = True
                observed = task.get("status")
                if (observed in ("waiting_input", "completed", "idle") and row["kind"] == "version_upgrade"
                        and not row.get("approval")):
                    observed = "waiting_approval"
                if observed and observed != row["status"]:
                    row.update(status=observed, updated_at=stamp())
                    dirty = True
            if dirty:
                self.persist()
