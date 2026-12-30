"""Durable run receipts and one-shot delivery to a local Harness client."""
from __future__ import annotations

import json
import os
import re
import secrets
import threading
import time
from copy import deepcopy
from datetime import datetime, timezone
from pathlib import Path

from fl_dashboard.paths import APP_ROOT

PR_FORMAT = Path(__file__).with_name("workflow_pr.md").read_text(encoding="utf-8")
PLANS = {
    "version_upgrade": ["环境准备", "版本基线", "差异分析", "兼容适配", "回归验收", "新版本支持模型测试", "PR 与 CI 核查"],
    "backend_adapt": ["环境准备", "范围确认", "复现定位", "后端适配", "定向验收", "PR 与 CI 核查"],
    "precision_check": ["环境准备", "验收范围与阈值", "基线与输入核对", "生成行为比对", "固定前缀数值比对",
                        "任务质量评估", "服务功能验证", "精度对齐报告"],
}
PRECISION_GUIDE = """在功能推理可用后执行精度对齐。先读技能目录下的 references/acceptance-evidence.md 和 references/fixed-prefix-consistency.md。
依据仓库门禁与用户范围，先锁定模型、用例 ID、部署模式、必测项及阈值，再看候选结果。仅用已授权设备，缺少条件时记录阻塞，不自行扩大范围。
基线使用同框架同版本的可信原生部署，显式禁用 FL 并验证实际加载路径。核对两端代码、权重修订、分词器、模板、媒体、输入 token ID、精度、量化、TP、采样和停止规则。基线或输入不一致时不能判定精度通过。
按唯一用例 ID 比对完整贪心 token 序列、长度、终止原因和首个差异。两端在相同固定前缀上对齐位置并比较 logits 或 logprobs，不在生成分叉后直接比较不同历史。不得用语义相似、Top-K 命中或 HTTP 成功替代数值证据。
按需验证批次、缓存、图模式及部署拓扑的实际路径。任务质量使用相同数据与评测设置，服务功能检查请求、流式重建与并发。出现差异时一次只改变一个变量，定位最早可复现偏差。
按用例保存本次运行的原始证据。生成行为、数值一致性、任务质量、服务功能分别报告 PASS、FAIL 或 INCOMPLETE，另标 CURRENT、STALE 或 UNKNOWN。列出指标、阈值、未覆盖项和预先约定的不适用原因。缺证据不得判通过，诊断实验不替代发布验收。"""
PRECISION_REPORTING = (
    "环境准备的 evidence 使用 env <probe_id> <40位提交SHA>，其余步骤使用脱敏证据编号。"
    "禁止上报路径、日志、主机或凭据，上报不授予权限。"
    "核对 verification.status 和 reason。verified 表示本步通过，config_missing 为 true 时说明缺项后继续。"
    "record_only 为 true 仅表示已记录，可继续收集后续证据，不代表精度通过。"
    "其他 reported 等待人工复核，failed 修复后以新 attempt 重报。"
    "report_step 被拒绝时立即停止。最终报告上报后停下等待人工复核，不要自行放宽阈值或重复提交。"
)
SESSION_ID = re.compile(r"(?:session-)?(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32})")

# Keep short result descriptions and neutral references, not raw logs, paths,
# commands or URLs. Reject rather than persisting or echoing sensitive input.
CHECKPOINT_TEXT = re.compile(r"[\w \-.,:;()#%+，。；：（）【】、]+")
PRIVATE_TEXT = re.compile(r"password|passwd|credential|private[ _-]?key|secret|api[ _-]?key|"
                          r"(?:access[ _-]?)?token\s*[:：]|access[ _-]?token|authorization|bearer|令牌|密钥|密码|gh[pousr]_|github_pat_|sk-|AKIA|"
                          r"\b(?:\d{1,3}\.){3}\d{1,3}\b", re.I)


def checkpoint_text(body, name):
    value = field(body, name, 240, required=True)
    if not CHECKPOINT_TEXT.fullmatch(value) or PRIVATE_TEXT.search(value):
        raise ValueError(f"Use a short non-sensitive {name}; omit paths, URLs, credentials and logs")
    return value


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
    skill = {
        "version_upgrade": f"infer-{engine}-plugin-upgrade",
        "backend_adapt": f"infer-{engine}-hw-adapt",
        "precision_check": "infer-precision-check",
    }[kind]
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
    backend = field(body, "backend", required=kind != "version_upgrade")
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
    precision = kind == "precision_check"
    default_goal = "按指定技能完成推理精度对齐并汇报各项证据。" if precision else "按指定技能完成适配并汇报验收结果。"
    lines = [f"本次任务：{goal or default_goal}",
             f"项目 {project.label}，目标分支 {branch}。技能文件 {skill}",
             "下面是完整工作流的参考步骤，只执行本次任务要求的部分。执行前在本机读取上面的技能文件，引用按技能目录解析。",
             "禁止把本机路径、主机信息、分支名或凭据带入 PR。" if not precision else "",
             " → ".join(PLANS[kind]), f"上游 {upstream or '按项目配置'}，后端 {backend or '按任务范围'}。",
             f"机器提示 {machine}" if machine else "",
             "改动前先读 AGENTS.md，保护已有改动并使用独立 worktree。按指定技能和分支测试规范执行，缺少技能时说明，禁止跨框架套用。",
             "版本升级先列目标版本新增支持的模型、用例、设备和校验办法。停在模型测试前，等待人工确认。"
             "收到明确确认前不得测试新增模型或进入最后一步。" if kind == "version_upgrade" else "",
             PRECISION_GUIDE if precision else "PR 只起草不提交，按仓库模板填写，区分当前 HEAD 与历史、未测项。仅在用户要求的任务范围内操作。",
             PR_FORMAT if kind == "backend_adapt" else ""]
    return dict(spec, prompt="\n".join(filter(None, lines)))


class WorkflowRuns:
    """One local dashboard owns its private state. Never replay a claimed prompt."""

    def __init__(self, state, save, *, recover=True):
        self.path = state / "workflow-receipts.json"
        self.save = save
        self.lock = threading.RLock()
        self.rows = json.loads(self.path.read_text(encoding="utf-8")) if self.path.exists() else {}
        self.last_seen = 0
        self.pending = {}
        self.reviewing = set()  # In-flight attempts, not persisted workflow state.
        if not recover:  # Offline maintenance does not own any queued deliveries.
            return
        for row in self.rows.values():
            if row["status"] in ("queued", "starting"):
                row["status"] = "interrupted"
            if row.get("open_result") == "pending":
                row["open_result"] = "expired"

    def online(self):
        return bool(self.last_seen and time.monotonic() - self.last_seen < 18)

    def persist(self):
        self.save(self.path, self.rows)

    @staticmethod
    def checkpoint_admission(row):
        """Derive admission from append order, not clocks, cursor or delivery state."""
        if row.get("executor") not in ("harness", "flagscale"):
            return None, []
        if (row.get("executor") == "flagscale" and row.get("kind") != "precision_check"
                and not row.get("checkpoints") and not row.get("step_progress")):
            return None, []  # Legacy FlagScale runs predate checkpoint reporting.
        latest, reported_at, report_attempt, retry_at = {}, {}, {}, {}
        for i, c in enumerate(row.get("checkpoints", [])):
            n = c["step"]
            latest[n] = c
            if c["source"] == "agent" and c["status"] == "reported":
                reported_at[n] = i
                report_attempt[n] = c["attempt"]
                if c["attempt"] > 1:
                    retry_at[n] = i
        last_retry, gate, stale = -1, None, []
        for n, label in enumerate(row["steps"], 1):
            c = latest.get(n, {})
            state = c.get("status", "missing")
            if n in reported_at and reported_at[n] < last_retry:
                state = "stale"  # Earlier-stage rework supersedes downstream evidence.
                stale.append(n)
            # A checkpoint that could not be auto-verified only because the
            # project lacks configuration stays visible as reported but does
            # not block the next step.
            # Precision measurements are collected together for final review.
            record_only = (row.get("kind") == "precision_check" and 1 < n < len(row["steps"])
                           and c.get("record_only") is True)
            nonblocking = (state == "reported" and c.get("source") == "auto" and (c.get("config_missing") is True or record_only)
                           and n in report_attempt and c.get("attempt") == report_attempt[n])
            if gate is None and not nonblocking and (state != "verified" or c.get("source") not in ("operator", "auto") or n not in reported_at
                                 or c.get("attempt") != report_attempt[n]):
                gate = dict(blocked=True, step=n, label=label, status=state if state in ("reported", "failed", "stale") else "missing")
            last_retry = max(last_retry, retry_at.get(n, -1))
        return gate, stale

    @classmethod
    def checkpoint_gate(cls, row):
        return cls.checkpoint_admission(row)[0]

    @classmethod
    def require_predecessors(cls, row, target):
        gate = cls.checkpoint_gate(row)
        if gate and gate["step"] < target:
            raise ValueError(f"Checkpoint gate: step {gate['step']} ({gate['status']}). "
                             "Stop; resolve the checkpoint in the local operator dashboard before continuing.")

    @classmethod
    def idle_state(cls, row):
        if row["kind"] == "version_upgrade" and not row.get("approval"):
            gate = cls.checkpoint_gate(row)
            if not gate or gate["step"] >= row["steps"].index("新版本支持模型测试") + 1:
                return "waiting_approval"
        return "idle"

    def view(self, projects):
        with self.lock:
            labels = {p.id: p.label for p in projects}
            result = []
            for row in self.rows.values():
                if row["project_id"] not in labels:
                    continue
                if row.get("archived") or (row["executor"] == "harness" and row["status"] == "missing"):
                    continue
                item = {k: v for k, v in row.items() if k != "ticket"}
                item.update(label=labels[row["project_id"]], platforms={}, step_progress=row.get("step_progress"),
                            checkpoints=list(row.get("checkpoints", [])))
                if row["executor"] in ("harness", "flagscale"):
                    item["checkpoint_gate"], item["stale_checkpoint_steps"] = self.checkpoint_admission(row)
                    if row["status"] in ("idle", "waiting_approval"):
                        item["status"] = self.idle_state(row)  # Normalize legacy idle receipts for display.
                if row["executor"] == "harness" and not self.online() and row["status"] in ("running", "accepted"):
                    item["status"] = "disconnected"
                if row["executor"] == "harness":
                    item["retry_step"] = self.retry_state(row)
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
                   started_at=stamp(), updated_at=stamp(), phase="queued", checkpoints=[])
        self.rows[key] = row
        return row

    def enqueue(self, row, action, prompt="", direct=False, *, continuation=None):
        key = row["run_id"]
        if key in self.pending:
            raise ValueError("该运行已有待处理请求")
        ticket = secrets.token_hex(16)
        cmd = dict(action=action, project=row["project_id"], run_id=key, ticket=ticket,
                   session=row.get("session"), branch=row["branch"], prompt=prompt)
        if continuation:
            cmd['continuation'] = continuation
        if action != "open":
            row.pop("step_progress", None)  # A resumed turn hasn't reported its own step yet.
            plan = "；".join(f"{n}. {label}" for n, label in enumerate(row["steps"], 1))
            cmd["prompt"] += (f"\n工作台步骤编号：{plan}。每一步开始工作前先调用 fl_upgrade_dashboard，"
                              f"action=report_step，project={row['project_id']}，step=该步骤编号。"
                              "只报告实际执行的步骤，不报告计划、跳过或待确认的步骤。完成该阶段后调用 action=report_checkpoint，"
                              "提供相同 project 和 step、attempt（每步从1起，重试加1）、summary（实际结果）与 evidence"
                              + ("。" + PRECISION_REPORTING if row["kind"] == "precision_check" else
                              "（GitHub Actions 使用 ci <run_id> <40位提交SHA>，本机验收用 flflow <run_id> <40位提交SHA>，"
                              "环境探针用 env <probe_id> <40位提交SHA>，Git 基线用 git <40位提交SHA>。"
                              "差异分析、兼容适配、复现定位、后端适配使用 review <40位基线SHA> <40位候选SHA>，由独立 AI 审核证据。"
                              "范围确认仍须人工核验）。"
                              "不含日志、路径、凭据。上报本身不授予权限。"
                              "服务端返回 verification.status 和 reason。verified 表示本步通过，无需重复人工核验；开始下一步前仍须 report_step。"
                              "reported 读 reason：config_missing 为 true 表示项目缺配置，本步不阻塞，下一步前简要告知操作员缺项后继续；否则先补证并提交新 attempt（可请独立只读子任务协查，但不得冒充操作员），仍无法自动核验时再申请人工核验；"
                              "failed 请解决问题并上报新 attempt。report_step 被拒绝时立即停止，不得执行后续步骤或外部命令。"
                              "自动核验不代替新版本模型测试的人工范围授权。"))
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
                if cmd['action'] == 'continue' and (row.get('archived') or row['status'] != 'queued' or
                        cmd['session'] != row.get('session') or self.continuation_target(row, *cmd['continuation'][:2]) != cmd['continuation'][2]):
                    del self.pending[key]
                    if row['status'] == 'queued':
                        row.update(status=self.idle_state(row), updated_at=stamp())
                    dirty = True
                    continue
                if cmd['action'] == 'retry' and (row.get('archived') or row['status'] != 'queued' or
                        cmd['session'] != row.get('session') or
                        (self.retry_target(row) or {}).get('step') != cmd['continuation'][0]):
                    del self.pending[key]
                    if row['status'] == 'queued':
                        row.update(status=self.idle_state(row), updated_at=stamp())
                    dirty = True
                    continue
                if cmd["action"] == "confirm":
                    gate = self.checkpoint_gate(row)
                    if gate and gate["step"] < row["steps"].index("新版本支持模型测试") + 1:
                        del self.pending[key]
                        row.pop("approval", None)
                        row.update(status=self.idle_state(row), updated_at=stamp())
                        dirty = True
                        continue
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
            if state == "idle":
                state = self.idle_state(row)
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

    def append_checkpoints(self, row, *entries):
        # Publish in memory only once the atomic save has succeeded, including
        # across a disk-full retry. Caller owns self.lock.
        updated = dict(row, checkpoints=[*row.get("checkpoints", []), *entries], updated_at=entries[-1]["at"])
        if row["status"] in ("idle", "waiting_approval"):
            updated["status"] = self.idle_state(updated)
        self.save(self.path, {**self.rows, row["run_id"]: updated})
        row.update(updated)
        return {"ok": True, "checkpoint": entries[0]}

    @staticmethod
    def automatic_review(project, row, report, *, allow_ai=False):
        metadata = {}
        try:
            from fl_dashboard.services.checkpoint_verifier import evaluate_checkpoint

            result = evaluate_checkpoint(project, row, report, allow_ai=allow_ai)
            if result.get("review_method") == "ai":
                metadata["review_method"] = "ai"
            if result.get("config_missing") is True:
                metadata["config_missing"] = True
            if result.get("record_only") is True:
                metadata["record_only"] = True
            status = result["status"]
            if status not in ("verified", "failed", "reported"):
                raise ValueError("Invalid verifier status")
            reason = checkpoint_text(result, "reason")
        except Exception:
            # A provider exception may contain private paths, URLs or credentials.
            status, reason = "reported", "自动核验不可用或返回无效结果，请人工复核。"
        return dict(report, source="auto", status=status, reason=reason, at=stamp(), **metadata)

    def reject_reused_result(self, row, audit):
        """Bind a consumed runner/CI run to its workflow; caller holds self.lock."""
        if audit['status'] == 'reported':
            return audit
        locator = audit['evidence'].lower().split()[:2]
        if len(locator) != 2 or locator[0] not in ('ci', 'flflow', 'env'):
            return audit
        for other in self.rows.values():
            if other.get('project_id') != row['project_id']:
                continue
            for c in other.get('checkpoints', []):
                if c.get('source') != 'auto' or c.get('status') not in ('verified', 'failed'):
                    continue
                if other['run_id'] == row['run_id'] and (c['step'] != audit['step'] or c['attempt'] == audit['attempt']):
                    continue
                if c['evidence'].lower().split()[:2] == locator:
                    return dict(audit, status='reported', reason='该运行证据已用于其他任务或同一步骤的其他尝试，请提供新运行证据。')
        return audit

    def preview_checkpoint(self, project, run_id, step, attempt):
        """Explicit read-only comparison with today's evidence, not a historical decision."""
        with self.lock:
            row = self.rows.get(run_id)
            if not row or row["project_id"] != project.id or row["executor"] not in ("harness", "flagscale"):
                raise ValueError("Workflow unavailable")
            snapshot = deepcopy(row)
        report = next((c for c in snapshot.get("checkpoints", []) if c["step"] == step and c["attempt"] == attempt
                       and c["source"] == "agent" and c["status"] == "reported"), None)
        if not report:
            raise ValueError("Checkpoint report unavailable")
        audit = self.automatic_review(project, snapshot, report)
        with self.lock:
            return self.reject_reused_result(snapshot, audit)

    @staticmethod
    def prepare_checkpoint(row, body, n):
        attempt = body.get("attempt")
        if type(attempt) is not int or not 1 <= attempt <= 100:
            raise ValueError("Invalid checkpoint attempt (1–100 per step)")
        summary, evidence = (checkpoint_text(body, name) for name in ("summary", "evidence"))
        reports = [c for c in row.get("checkpoints", []) if c["step"] == n and c["source"] == "agent"]
        prior = next((c for c in reports if c["attempt"] == attempt), None)
        if prior and (prior["summary"], prior["evidence"]) == (summary, evidence):
            result = {"ok": True, "checkpoint": prior}
            audit = next((c for c in row["checkpoints"] if c["step"] == n and c["attempt"] == attempt and c["source"] == "auto"), None)
            if audit:
                result["verification"] = audit
            return prior, result
        if attempt != len(reports) + 1:
            raise ValueError(f"Use attempt {len(reports) + 1} for a new result")
        since = row["started_at"]
        if (row.get("step_progress") or {}).get("current") == n:
            since = max(since, row.get("step_started_at", since))
        if reports:
            since = max(since, reports[-1]["at"])
        # Never use an old downstream result after upstream rework, even if
        # the client skipped reporting a new step cursor.
        for c in row.get("checkpoints", []):
            if c["step"] < n and c["attempt"] > 1 and c["status"] == "verified":
                since = max(since, c["at"])
        return dict(step=n, label=row["steps"][n - 1], status="reported", summary=summary, evidence=evidence,
                    at=stamp(), attempt=attempt, attempt_started_at=since, source="agent"), None

    def checkpoint(self, project, body):
        with self.lock:
            row, n = self.admit_report(project, body)
            report, duplicate = self.prepare_checkpoint(row, body, n)
            if duplicate:
                return duplicate
            snapshot = deepcopy(row)
            key = (row['run_id'], n, report['attempt'])
            if key in self.reviewing:
                raise ValueError("Checkpoint review in progress; retry the same attempt after it finishes")
            self.reviewing.add(key)
        try:
            # Never hold the store lock during a model or CI provider call.
            audit = self.automatic_review(project, snapshot, report, allow_ai=True)
            with self.lock:
                row, n = self.admit_report(project, body)
                _, duplicate = self.prepare_checkpoint(row, body, n)
                if duplicate:
                    return duplicate
                if any(row.get(k) != snapshot.get(k) for k in ("checkpoints", "approval", "step_progress", "step_started_at")):
                    raise ValueError("Workflow changed during verification; retry the checkpoint")
                audit = self.reject_reused_result(row, audit)
                return {**self.append_checkpoints(row, report, audit), "verification": audit}
        finally:
            with self.lock:
                self.reviewing.discard(key)

    @classmethod
    def continuation_target(cls, row, n, attempt):
        """Never dispatch on an outdated review or across an authorization boundary."""
        c = next((c for c in reversed(row['checkpoints']) if c['step'] == n), {})
        if (c.get('source'), c.get('status'), c.get('attempt')) != ('operator', 'verified', attempt):
            return None
        gate = cls.checkpoint_gate(row)
        if not gate or gate['step'] <= n or cls.idle_state(row) == 'waiting_approval':
            return None
        return gate['step']

    def continue_reviewed(self, row, n, attempt):
        if row['executor'] != 'harness' or not SESSION_ID.fullmatch(row.get('session') or '') or row.get('archived'):
            return {'state': 'unavailable'}
        if sum(r.get('executor') == 'harness' and r.get('session') == row['session'] for r in self.rows.values()) != 1:
            return {'state': 'unavailable'}
        if row.get('continued_review') == [n, attempt]:
            return {'state': 'already_requested'}
        if row['status'] in ('running', 'accepted', 'starting'):
            return {'state': 'already_active'}
        if row['status'] not in ('idle', 'waiting_approval') or row['run_id'] in self.pending:
            return {'state': 'unavailable'}
        target = self.continuation_target(row, n, attempt)
        if not target:
            return {'state': ('finished' if not self.checkpoint_gate(row) else
                              'awaiting_scope' if self.idle_state(row) == 'waiting_approval' else 'review_only')}
        if not self.online():
            return {'state': 'offline'}
        prompt = (f"操作员已核验第 {n} 步（尝试 {attempt}）。请在本会话从第 {target} 步「{row['steps'][target-1]}」继续。"
                  "先报告该步，不重复已核验工作。本次继续不扩大范围，不代替模型测试授权。")
        previous = row.copy()
        row['continued_review'] = [n, attempt]
        try:
            self.enqueue(row, 'continue', prompt, continuation=[n, attempt, target])
        except OSError:
            row.clear()
            row.update(previous)
            return {'state': 'unavailable'}  # Review was already durably saved.
        return {'state': 'queued', 'step': target}

    @classmethod
    def retry_target(cls, row):
        """The blocked step an operator may ask the original Harness session to redo."""
        if row.get('executor') != 'harness' or row.get('archived') or not SESSION_ID.fullmatch(row.get('session') or ''):
            return None
        if cls.idle_state(row) == 'waiting_approval':
            return None  # The model/test scope is an operator authorization, not a retry.
        gate = cls.checkpoint_gate(row)
        if not gate or gate['status'] == 'reported':
            return None  # A report is still awaiting review; do not run ahead of it.
        return gate

    def retry_state(self, row):
        if row['run_id'] in self.pending or row['status'] not in ('idle', 'waiting_approval', 'interrupted', 'failed'):
            return None
        gate = self.retry_target(row)
        return gate['step'] if gate else None

    def retry_step(self, row):
        """Operator: ask the original session to redo only the step the gate is on."""
        with self.lock:
            if row['run_id'] in self.pending:
                raise ValueError("该运行已有待处理请求")
            if row['status'] in ('running', 'accepted', 'starting'):
                raise ValueError("会话正在运行，不能恢复步骤")
            if row['status'] not in ('idle', 'waiting_approval', 'interrupted', 'failed'):
                raise ValueError("当前状态不能恢复步骤")
            if not self.online():
                raise ValueError("Harness 未连接")
            gate = self.retry_target(row)
            if not gate:
                raise ValueError("当前没有可恢复的步骤：已上报的检查点请先审核，等待范围确认时请确认范围")
            n = gate['step']
            attempt = 1 + sum(c['step'] == n and c['source'] == 'agent' for c in row.get('checkpoints', []))
            latest = next((c for c in reversed(row.get('checkpoints', [])) if c['step'] == n), {})
            reason = next((c['reason'] for c in reversed(row.get('checkpoints', []))
                           if c['step'] == n and c.get('attempt') == latest.get('attempt') and c.get('reason')), '')
            prompt = (f"操作员要求从第 {n} 步「{gate['label']}」恢复：该步尚未通过核验。"
                      "请在本会话只重做这一步骤，不重复已完成或已核验的步骤。"
                      f"先调用 report_step 报告第 {n} 步，再以 attempt={attempt} 调用 report_checkpoint 提交新结果。")
            if reason:
                prompt += f"上次核验原因：{reason}。"
            result = self.enqueue(row, 'retry', prompt, continuation=[n])
            return {**result, 'step': n}

    def review(self, project, body):
        """Called only by the separately authenticated operator endpoint."""
        with self.lock:
            row = self.rows.get(field(body, "run_id", required=True))
            if not row or row["project_id"] != project.id or row.get("archived") or row["status"] == "missing":
                raise ValueError("Workflow unavailable")
            n, attempt, status = body.get("step"), body.get("attempt"), body.get("status")
            resume = body.get('continue_after', False)
            if type(resume) is not bool or (resume and status != 'verified'):
                raise ValueError('Only a verified checkpoint may request continuation')
            if (type(n) is not int or type(attempt) is not int or status not in ("verified", "failed")
                    or body.get("confirmed") is not True):
                raise ValueError("Explicit review of a specific checkpoint is required")
            previous = next((c for c in reversed(row.get("checkpoints", [])) if c["step"] == n), None)
            if not previous or previous["attempt"] != attempt:
                raise ValueError("Checkpoint is missing or superseded; refresh before reviewing")
            if previous["status"] == status:
                result = {"ok": True, "checkpoint": previous}
                if resume:
                    result['continuation'] = self.continue_reviewed(row, n, attempt) if previous['source'] == 'operator' else {'state': 'review_only'}
                return result
            if previous["status"] != "reported":
                raise ValueError("This attempt was already reviewed")
            if status == "verified":
                self.require_predecessors(row, n)
                gate = self.checkpoint_gate(row)
                if gate and gate["step"] == n and gate["status"] == "stale":
                    raise ValueError("Checkpoint superseded by earlier-stage rework; report a new attempt")
            decision = dict(previous, status=status, at=stamp(), source="operator")
            decision.pop("reason", None)  # The automatic rationale belongs to its own audit event.
            decision.pop("review_method", None)
            decision.pop("record_only", None)
            result = self.append_checkpoints(row, decision)
            if resume:
                result['continuation'] = self.continue_reviewed(row, n, attempt)
            return result

    def admit_report(self, project, body):
        # Host-only operation: session comes from ToolRunContext, never the model's arguments.
        ticket = body.get("ticket")
        if isinstance(ticket, str) and ticket:
            # FlagScale runs report through the local HTTP control endpoint; the
            # one-use ticket is issued with the prompt they were started with.
            matches = [r for r in self.rows.values() if r.get("executor") == "flagscale"
                       and r.get("ticket") and secrets.compare_digest(str(r["ticket"]), ticket)]
        else:
            session = field(body, "session", required=True)
            matches = [r for r in self.rows.values() if r["executor"] == "harness" and r.get("session") == session]
        if len(matches) != 1 or matches[0]["project_id"] != project.id:
            raise ValueError("No matching Harness workflow")
        row = matches[0]
        if row.get("archived") or row["status"] not in ("starting", "accepted", "running", "idle", "waiting_approval"):
            raise ValueError("Workflow is not active")
        n, steps = body.get("step"), row["steps"]
        if type(n) is not int or not 1 <= n <= len(steps):
            raise ValueError("Invalid workflow step")
        self.require_predecessors(row, n)
        if row["kind"] == "version_upgrade" and not row.get("approval") and n >= steps.index("新版本支持模型测试") + 1:
            raise ValueError("模型测试和最后一步需要人工确认")
        return row, n

    def control(self, project, body):
        op = body.get("op")
        if op == "report_checkpoint":
            return self.checkpoint(project, body)
        with self.lock:
            if op == "report_step":
                row, n = self.admit_report(project, body)
                steps = row["steps"]
                progress = {"current": n, "total": len(steps), "label": steps[n - 1]}
                if row.get("step_progress") != progress:
                    row.update(step_progress=progress, updated_at=stamp(), step_started_at=stamp())
                    self.persist()
                return {"ok": True, "step_progress": progress}
            if op == "poll":
                return self.poll()
            if op == "create":
                row = self.create(project, body)
                # Keep the assembled prompt on the receipt so the run detail can show it.
                return self.enqueue(row, "start", row["prompt"], body.get("direct") is True)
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
            if op == "retry_step":
                return self.retry_step(row)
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
        if row["kind"] == "version_upgrade" and row["executor"] == "harness":
            WorkflowRuns.require_predecessors(row, row["steps"].index("新版本支持模型测试") + 1)
        if row["kind"] != "version_upgrade" or row["status"] != "waiting_approval" or row.get("approval"):
            raise ValueError("无效操作或已确认")
        scope = field(body, "scope", 500, required=True)
        if body.get("confirmed") is not True:
            raise ValueError("需要人工确认模型和测试范围")
        row["approval"] = {"scope": scope, "at": stamp()}
        return ("人工确认的新版本模型及测试范围：" + scope +
                "。只按此范围继续，未明确授权不得使用设备。保留每个模型的结果，最后按以下格式起草 PR。\n" + PR_FORMAT)

    @staticmethod
    def flagscale_prompt(row, control_url):
        """Checkpoint reporting instructions for a FlagScale task prompt."""
        ticket = row["ticket"]
        url = control_url.rstrip("/") + "/api/workflow-control?project=" + row["project_id"]
        plan = "；".join(f"{n}. {label}" for n, label in enumerate(row["steps"], 1))
        return (f"\n工作台步骤编号：{plan}。每步开始前先 POST {url}，头 X-FL-Harness: local-client，"
                f'JSON {{"op":"report_step","ticket":"{ticket}","step":N}}；完成后 POST 同一地址 '
                f'{{"op":"report_checkpoint","ticket":"{ticket}","step":N,"attempt":A,"summary":"实际结果","evidence":"证据"}}。'
                + (PRECISION_REPORTING if row["kind"] == "precision_check" else
                "evidence：ci <run_id> <40位SHA>、flflow <run_id> <40位SHA>、env <probe_id> <40位SHA>、git <40位SHA>，"
                "差异分析、兼容适配、复现定位、后端适配用 review <40位基线SHA> <40位候选SHA>。不含日志、路径、凭据；上报不授权。"
                "按返回的 verification.status 处理：verified 通过，下一步前仍须 report_step；"
                "reported 读 reason：config_missing 为 true 表示项目缺配置，本步不阻塞，下一步前向操作员说明缺项后继续；否则补证后提交新 attempt，不反复重试；"
                "failed 修复后上报新 attempt。report_step 被拒绝立即停止。新版本模型测试与范围确认仍须人工授权。"))

    def flagscale(self, project, meta, payload, create, start, *, prepare=None, control_url="http://127.0.0.1:8766"):
        """Reserve before starting. Never retry a provider call after an ambiguous failure."""
        with self.lock:
            row = self.create(project, {**meta, "branch": payload.get("branch"), "goal": payload.get("goal", "")}, "flagscale")
            row["ticket"] = secrets.token_hex(16)
            row["prompt"] += self.flagscale_prompt(row, control_url)
            # 8000 is the receipt limit. A device task wraps this prompt in the
            # probe facts and must stay under the 6000-character session limit.
            if len(row["prompt"]) > (4800 if payload.get("profile_id") else 8000):
                del self.rows[row["run_id"]]
                raise ValueError("任务说明过长（已选设备时上限 4800 字符）；请缩短任务目标后重试")
            row["status"] = "starting"
            payload = {**payload, "goal": row["prompt"]}
            payload.pop("start", None)
            if not payload.get("profile_id"):
                payload.update(local_only=True, backend=row["backend"])
            self.persist()
        try:
            # The receipt prompt is frozen above. A device task signs a one-use
            # proof over this exact goal, so it can only be prepared once the
            # prompt exists and before the session is created.
            prepared = prepare(payload) if prepare is not None else payload
            if row["kind"] == "precision_check" and payload.get("profile_id"):
                prepared = {**prepared, "workflow_kind": row["kind"]}
            result = create(prepared)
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
