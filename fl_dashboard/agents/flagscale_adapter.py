"""FlagScale Agent provider: private worker processes and explicit fresh follow-ups."""
from __future__ import annotations

import http.client
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import sys
import threading
import time
import uuid
from urllib.parse import urlsplit

from fl_dashboard.agents.agent_settings import FlagScaleSettingsStore, validate_flagscale_settings, FLAGSCALE_DEFAULTS
from fl_dashboard.agents.claude_agent import process_environment
from fl_dashboard.agents.codex_sessions import CodexSessionManager, SessionError, now

KEY_ENV = "FLFLOW_FLAGSCALE_API_KEY"
CAPABILITIES = {"supports_resume": False, "supports_mid_turn_steer": True,
                "follow_up_mode": "fresh_turn_with_context"}
SAFE_REASONS = {"native_error", "missing_kernel_result", "llm_error", "task_complete",
                "need_user_input", "unverified_completion_signal", "max_continuations",
                "context_pressure", "completion_gate_livelock", "blocked_by_guard_at_max_iter",
                "empty_output_max_retries", "iteration_limit", "unrecognized_stop", "worker_unavailable", "interrupted"}
MODEL_ERRORS = {
    "llm_auth": "模型服务拒绝了 API Key（401）。请更新密钥并验证连接。",
    "llm_forbidden": "模型服务拒绝访问（403）。请检查模型和账户权限。",
    "llm_limit": "模型服务限流或额度不足（429）。请核对额度或稍后重试。",
    "llm_model": "找不到模型或接口。请核对模型名称、协议和服务地址。",
    "llm_request": "模型服务不接受当前请求。请核对模型、协议和参数。",
    "llm_network": "连接模型服务超时或失败，请检查网络和服务地址。",
    "llm_error": "模型调用失败。请先验证当前 API Key、服务地址和模型。",
}
SAFE_REASONS.update(MODEL_ERRORS)
SENDABLE = {"completed", "waiting_input", "failed", "interrupted", "disconnected", "prepared"}
# Live activity is a display hint only: it is validated, kept in memory and
# never written to the session event log or session.json.
ACTIVITY_PHASES = {"starting", "thinking", "answering", "tools", "finishing"}
ACTIVITY_TOOL_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,79}")
# Keys sent to the worker subprocess (local path config stays out of the agent payload).
FLAGSCALE_AGENT_KEYS = {k for k in FLAGSCALE_DEFAULTS if k not in ("python_path", "agent_path")}


def _model_id(value):
    return validate_flagscale_settings({"model": value})["model"]


def _discover_models(settings, key):
    """Read only the configured provider's catalog. Never follow redirects with credentials."""
    url = urlsplit(settings["base_url"])
    anthropic = settings["llm_provider"] == "anthropic"
    path = url.path.rstrip("/")
    if not path or (anthropic and not path.endswith("/v1")):
        path += "/v1"
    headers = ({"x-api-key": key, "anthropic-version": "2023-06-01"} if anthropic
               else {"Authorization": "Bearer " + key})
    connection = http.client.HTTPSConnection if url.scheme == "https" else http.client.HTTPConnection
    conn = connection(url.hostname, url.port, timeout=8)
    limit = 2 * 1024 * 1024
    try:
        conn.request("GET", path + "/models", headers=headers)
        response = conn.getresponse()
        if response.status != 200:
            reason = {401: "llm_auth", 403: "llm_forbidden", 429: "llm_limit"}.get(response.status)
            raise SessionError(MODEL_ERRORS.get(reason, "服务未提供可用的模型列表"))
        raw = response.read(limit + 1)
        if len(raw) > limit:
            raise SessionError("模型列表过大")
        data = json.loads(raw)
    except SessionError:
        raise
    except (OSError, http.client.HTTPException, ValueError, RecursionError):
        raise SessionError("无法读取模型列表，请检查服务地址和网络") from None
    finally:
        conn.close()
    if isinstance(data, dict):
        data = data.get("data", data.get("models"))
    models = {}
    for item in data if isinstance(data, list) else []:
        try:
            model = _model_id(item.get("id") if isinstance(item, dict) else item)
        except SessionError:
            continue
        if key in model or model in models:
            continue
        models[model] = {"id": model}
        if len(models) >= 1000:
            break
    if not models:
        raise SessionError("服务未返回可选模型")
    return list(models.values())


def find_flagscale_python(config=None, settings_python=""):
    """Resolve the Python interpreter for the FlagScale worker.

    Priority: settings-panel path → monitor config flagscale_python → sys.executable.
    """
    candidate = (settings_python.strip()
                 or (config or {}).get("flagscale_python")
                 or sys.executable)
    return shutil.which(str(candidate)) or (str(candidate) if Path(str(candidate)).is_file() else None)


def worker_environment(agent_path=""):
    env = process_environment()
    # Only trust the explicit checkout. Never add a task's worktree or
    # inherit arbitrary PYTHONPATH entries in the private worker.
    configured = agent_path or os.environ.get("FL_FLAGSCALE_AGENT_PATH", "").strip()
    if configured:
        root = Path(configured).expanduser()
        if not root.is_absolute():
            raise SessionError("FlagScale Agent path must be absolute")
        env["FL_FLAGSCALE_AGENT_PATH"] = str(root.resolve())
    return env


def flagscale_availability(python, executable=None, *, runner=subprocess.run, agent_path=""):
    """Import/version probes only: no credential loading, agent construction or API calls."""
    result = {"provider": "flagscale", "available": False, "version": None, "error": None, **CAPABILITIES}
    if not python:
        result["error"] = "FlagScale Python executable was not found"
        return result
    worker = Path(__file__).with_name("flagscale_worker.py").resolve()
    flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
    try:
        if executable:
            cli = runner([str(executable), "--version"], capture_output=True, text=True,
                         encoding="utf-8", errors="replace", timeout=25, creationflags=flags, env=process_environment())
            if cli.returncode != 0:
                raise ValueError()
        checked = runner([python, "-B", str(worker), "--check"], capture_output=True, text=True,
                         encoding="utf-8", errors="replace", timeout=25, creationflags=flags, env=worker_environment(agent_path))
        value = json.loads(checked.stdout or "")
        result["available"] = checked.returncode == 0 and value.get("compatible") is True
        version = value.get("version")
        result["version"] = version if isinstance(version, str) and re.fullmatch(r"[A-Za-z0-9.+-]{1,80}", version) else None
        if not result["available"]:
            raise ValueError()
    except (OSError, subprocess.TimeoutExpired, ValueError, TypeError, AttributeError):
        result["available"] = False
        result["error"] = "The configured Python must have a compatible FlagScale Agent installation"
    return result


class _ConnectionProcess:
    def __init__(self, client):
        self.client = client

    def poll(self):
        return 0 if self.client.closed else None


class FlagScaleClient:
    """Dashboard logical thread; every turn launches a new native FlagScale session."""
    def __init__(self, python, cwd, callback, *, settings, state_dir,
                 popen=subprocess.Popen, stop_process=None, worker_path=None):
        self.python, self.cwd, self.callback = python, str(cwd), callback
        self.state_dir = Path(state_dir)
        self.worker_path = Path(worker_path or Path(__file__).with_name("flagscale_worker.py"))
        self._settings = {**validate_flagscale_settings(settings), "api_key": settings["api_key"]}
        self._popen, self._stop_process = popen, stop_process
        self._lock = threading.RLock()
        self._thread_id = self._turn_id = self._child = self._reader = None
        self._live = None
        self._turn_started = None
        self._interrupted, self.closed = False, False
        self.process, self.stderr = _ConnectionProcess(self), []
        self.info = {"userAgent": "FlagScale Agent private single-shot worker", **CAPABILITIES}

    @property
    def active(self):
        return bool(self._reader and self._reader.is_alive())

    def _safe(self, value):
        key = self._settings["api_key"]
        if isinstance(value, str):
            return value.replace(key, "[redacted]")[:24000] if key else value[:24000]
        if isinstance(value, dict):
            return {self._safe(str(k)): self._safe(v) for k, v in list(value.items())[:100]
                    if str(k).lower() not in {"api_key", "apikey", "authorization", "headers", "env"}}
        if isinstance(value, list):
            return [self._safe(item) for item in value[:100]]
        return value if value is None or isinstance(value, (bool, int, float)) else None

    def _track(self, value):
        """Validate one live-activity record and keep the newest in memory only."""
        phase, iteration, beat = value.get("phase"), value.get("iteration"), value.get("heartbeat", False)
        names = value.get("names")
        if (phase not in ACTIVITY_PHASES or type(iteration) is not int or iteration < 0
                or type(beat) is not bool or (names is not None and not isinstance(names, list))):
            raise ValueError()
        with self._lock:
            previous = self._live
            # A heartbeat carries no tool names; keep the ones already announced
            # for the same phase so a long tool call stays visible.
            same = bool(beat) and previous and previous.get("turn_id") == self._turn_id and previous["phase"] == phase
            if phase != "tools":
                kept = []
            elif same:
                kept = previous["names"]
            else:
                kept = [name for name in (names or [])[:100]
                        if isinstance(name, str) and ACTIVITY_TOOL_NAME.fullmatch(name)]
            self._live = {"phase": phase, "iteration": iteration, "turn_id": self._turn_id,
                          "at": time.time(), "names": kept}

    def live(self):
        """Newest validated activity of the running turn, or None when no turn is active."""
        with self._lock:
            value = self._live
            if not value or not self.active:
                return None
            now = time.time()
            started = self._turn_started if self._turn_started is not None else value["at"]
            return {**value, "age_sec": int(max(0.0, now - value["at"])),
                    "elapsed_sec": int(max(0.0, now - started))}

    def _emit(self, method, params):
        try:
            self.callback({"method": method, "params": self._safe({"threadId": self._thread_id, **params})})
        except Exception:
            pass

    def request(self, method, params):
        with self._lock:
            if self.closed:
                raise SessionError("FlagScale connection is closed")
            if method in {"thread/start", "thread/resume"}:
                if self.active:
                    raise SessionError("FlagScale already has an active turn")
                # Restore only the dashboard context identity, never native --resume.
                try:
                    self._thread_id = str(uuid.UUID(params["threadId"])) if method == "thread/resume" else str(uuid.uuid4())
                except (KeyError, TypeError, ValueError, AttributeError):
                    raise SessionError("Invalid stored FlagScale dashboard thread ID") from None
                return {"thread": {"id": self._thread_id}, "model": self._settings["model"], **CAPABILITIES}
            if method == "turn/start":
                return self._start(params)
            if method == "turn/steer":
                return self._steer(params)
            if method != "turn/interrupt":
                raise SessionError("Unsupported FlagScale operation")
            if params.get("threadId") != self._thread_id or params.get("turnId") != self._turn_id:
                raise SessionError("FlagScale interruption identity mismatch")
            self._interrupted = True
            child = self._child
        if child is not None:
            self._stop(child)
        return {}

    def _steer(self, params):
        """Write one steering line to the running worker's stdin pipe."""
        if not self.active or self._child is None or self._child.poll() is not None:
            raise SessionError("FlagScale is not running a turn to steer")
        if params.get("threadId") != self._thread_id or params.get("expectedTurnId") != self._turn_id:
            raise SessionError("FlagScale turn identity mismatch")
        parts = params.get("input", [])
        if (not isinstance(parts, list) or not parts
                or any(not isinstance(item, dict) or item.get("type") != "text"
                       or not isinstance(item.get("text"), str) for item in parts)):
            raise SessionError("FlagScale input must contain text")
        text = "\n".join(item["text"] for item in parts)
        if not text.strip() or len(text) > 12000:
            raise SessionError("FlagScale message is empty or too large")
        if self._settings["api_key"] and self._settings["api_key"] in text:
            raise SessionError("API key must not be included in task text")
        record = {"type": "steer", "turn_id": self._turn_id, "text": text}
        try:
            self._child.stdin.write(json.dumps(record, ensure_ascii=False) + "\n")
            self._child.stdin.flush()
        except (OSError, ValueError):
            raise SessionError("FlagScale worker is no longer accepting input") from None
        return {}

    def _start(self, params):
        if self.active or self._child is not None and self._child.poll() is None:
            raise SessionError("FlagScale already has an active turn")
        if not self._thread_id or params.get("threadId") != self._thread_id:
            raise SessionError("FlagScale dashboard thread identity mismatch")
        parts = params.get("input", [])
        if not isinstance(parts, list) or any(not isinstance(item, dict) or item.get("type") != "text"
                                             or not isinstance(item.get("text"), str) for item in parts):
            raise SessionError("FlagScale input must contain text")
        prompt = "\n".join(item["text"] for item in parts)
        if not prompt.strip() or len(prompt.encode("utf-8")) > 900000:
            raise SessionError("FlagScale prompt is empty or too large")
        if self._settings["api_key"] and self._settings["api_key"] in prompt:
            raise SessionError("API key must not be included in task text")
        state = self.state_dir.resolve()
        cwd = Path(self.cwd).resolve()
        if state == cwd or state.is_relative_to(cwd):
            raise SessionError("FlagScale private state must be outside the task worktree")
        state.mkdir(parents=True, exist_ok=True)
        env = worker_environment(self._settings.get("agent_path"))
        env[KEY_ENV] = self._settings["api_key"]
        # Windows pipe defaults can differ from the dashboard's UTF-8 writer.
        env.update(PYTHONUTF8="1", PYTHONIOENCODING="utf-8")
        turn_id = uuid.uuid4().hex
        payload = {"schema_version": 1, "thread_id": self._thread_id, "turn_id": turn_id,
                   "prompt": prompt, "settings": {name: self._settings[name] for name in FLAGSCALE_AGENT_KEYS}, "state_dir": str(state)}
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        try:
            child = self._popen([self.python, "-B", str(self.worker_path.resolve())], cwd=self.cwd, env=env,
                                stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                text=True, encoding="utf-8", errors="replace", bufsize=1, creationflags=flags)
        except OSError:
            raise SessionError("Could not start the private FlagScale worker") from None
        self._child, self._turn_id, self._interrupted = child, turn_id, False
        self._live = None
        self._turn_started = time.time()
        self._emit("turn/started", {"turn": {"id": turn_id}})
        self._reader = threading.Thread(target=self._read, args=(child, turn_id), daemon=True)
        threading.Thread(target=self._read_stderr, args=(child,), daemon=True).start()
        try:
            # One JSON record per line; the pipe stays open for steering.
            child.stdin.write(json.dumps(payload, ensure_ascii=False) + "\n")
            child.stdin.flush()
        except (OSError, ValueError):
            pass
        self._reader.start()
        return {"turn": {"id": turn_id, "status": "inProgress"}}

    def _read_stderr(self, child):
        while child.stderr.readline(16385):
            self.stderr.append("FlagScale worker emitted diagnostic output")
            self.stderr[:] = self.stderr[-20:]
        child.stderr.close()

    def _read(self, child, turn_id):
        result, invalid, initialized, native_id = None, False, False, None
        try:
            while True:
                line = child.stdout.readline(1024 * 1024 + 1)
                if not line:
                    break
                if len(line) > 1024 * 1024:
                    raise ValueError()
                value = json.loads(line)
                if (not isinstance(value, dict) or value.get("thread_id") != self._thread_id
                        or value.get("turn_id") != turn_id or result is not None):
                    raise ValueError()
                kind = value.get("type")
                if kind == "init":
                    if initialized or not re.fullmatch(r"[0-9a-fA-F-]{8,64}", str(value.get("native_session_id", ""))):
                        raise ValueError()
                    native_id, initialized = value["native_session_id"], True
                    self._emit("flagscale/init", {"native_session_id": native_id, **CAPABILITIES})
                elif kind == "result":
                    if (value.get("status") not in {"completed", "waiting_input", "failed", "interrupted"}
                            or value.get("stop_reason") not in SAFE_REASONS):
                        raise ValueError()
                    if value.get("status") != "failed" and (not initialized or value.get("native_session_id") != native_id):
                        raise ValueError()
                    if value.get("status") == "completed" and value.get("stop_reason") != "task_complete":
                        raise ValueError()
                    result = self._safe(value)
                elif initialized and kind == "assistant" and isinstance(value.get("text"), str):
                    self._emit("item/completed", {"item": {"type": "agentMessage", "text": value["text"]}})
                elif initialized and kind == "tools" and isinstance(value.get("names"), list):
                    names = [name for name in value["names"][:100] if isinstance(name, str) and re.fullmatch(r"[A-Za-z][A-Za-z0-9_]{0,79}", name)]
                    self._emit("flagscale/tools", {"names": names})
                elif initialized and kind == "activity":
                    self._track(value)
                else:
                    raise ValueError()
            code = child.wait()
        except (OSError, ValueError, TypeError):
            invalid = True
            self._stop(child)
            code = child.poll()
        if self._interrupted or self.closed:
            status, reason, error = "interrupted", "interrupted", None
        elif invalid or result is None or code != 0:
            status, reason, error = "failed", "worker_unavailable", "FlagScale worker exited without a verified final result"
        else:
            status, reason = result["status"], result["stop_reason"]
            error = MODEL_ERRORS.get(reason, "FlagScale execution failed (" + reason + ")") if status == "failed" else None
        try:
            child.stdout.close()
        except OSError:
            pass
        try:
            child.stdin.close()
        except (OSError, ValueError):
            pass
        with self._lock:
            self._live = None
            self._turn_started = None
        if result and isinstance(result.get("text"), str):
            self._emit("item/completed", {"item": {"type": "agentMessage", "text": result["text"]}})
        self._emit("flagscale/result", {"status": status, "stop_reason": reason, "native_session_id": native_id,
                    **({name: result[name] for name in ("iterations", "input_tokens", "output_tokens") if type(result.get(name)) is int} if result else {})})
        # Shared lifecycle accepts three terminal states. The manager projects
        # native waiting-input after this event; it cannot become completed.
        self._emit("turn/completed", {"turn": {"id": turn_id, "status": "failed" if status == "waiting_input" else status, "error": error}})

    def _stop(self, child):
        if child.poll() is not None:
            return
        if self._stop_process:
            self._stop_process(child)
            return
        try:
            if os.name == "nt":
                subprocess.run(["taskkill", "/PID", str(child.pid), "/T", "/F"], stdout=subprocess.DEVNULL,
                               stderr=subprocess.DEVNULL, timeout=10, creationflags=subprocess.CREATE_NO_WINDOW)
            else:
                child.terminate()
            child.wait(timeout=5)
        except (OSError, subprocess.TimeoutExpired):
            child.kill()

    def respond(self, request_id, response):
        raise SessionError("FlagScale single-shot execution does not support dashboard interactive approvals")

    def close(self):
        with self._lock:
            self.closed, self._interrupted = True, True
            self._live = None
            self._turn_started = None
            child = self._child
        if child is not None:
            self._stop(child)


class FlagScaleSessionManager(CodexSessionManager):
    def __init__(self, config, base_dir, settings_store=None, *, flagscale_client_factory=FlagScaleClient,
                 availability_checker=flagscale_availability):
        if config.get("sessions_api_url"):
            raise SessionError("FlagScale sessions require a separate local sessions directory")
        self.agent_settings = settings_store or FlagScaleSettingsStore(Path(base_dir) / "runs" / "agent-settings")
        self.flagscale_client_factory, self.availability_checker = flagscale_client_factory, availability_checker
        self.flagscale_executable = config.get("flagscale_executable")
        super().__init__(config, base_dir)
        settings_python = self.agent_settings.snapshot().get("python_path", "")
        self.executable = find_flagscale_python(config, settings_python=settings_python)
        for session in self._sessions.values():
            if session.get("status") == "disconnected":
                session["error"] = "Dashboard restarted; follow up starts a fresh FlagScale run with stored task context."
            session.update(provider="flagscale", **CAPABILITIES)

    def _machine(self, payload, require_ready=True):
        if payload.get("local_only") is not True:
            return super()._machine(payload, require_ready)
        if any(payload.get(k) for k in ("profile_id", "ssh_alias", "ssh_connection", "remote_workspace",
                                        "require_preflight", "automatic", "model_paths")):
            raise SessionError("Local workflows cannot include a remote machine")
        backend = payload.get("backend") or "local"
        if backend == "nvidia":
            backend = "cuda"
        if not isinstance(backend, str) or (backend != "local" and backend not in self.backends):
            raise SessionError("Choose a configured backend")
        return dict(local_only=True, machine_reserved=False, backend=backend, role="development",
                    ssh_alias="", ssh_connection=None, remote_workspace="", model_paths={})

    def _require_free_machine(self, machine, excluding=None, message=None):
        if not machine.get("local_only"):
            super()._require_free_machine(machine, excluding, message)

    def _prompt(self, session):
        if session.get("local_only"):
            return ("本次为 FlagScale Agent 本地工作流，仅使用当前项目的独立 worktree。"
                    "没有分配远程机器，禁止 SSH、GPU 和远程执行。需要设备时记录未测项并停止。"
                    "不得读取或输出密钥。\n" + session["goal"])
        return super()._prompt(session) + (
            "\n本任务由 FlagScale Agent single-shot API 执行。主动读取 worktree 中的 AGENTS.md 和相关技能，持续写 .flflow-progress.json。"
            "不得读取或输出 API Key、其他 agent 认证文件或本机密钥。不得把执行轮次结束当作 Gate 验收通过，必须保存实际测试证据。"
            "遇到权限拒绝或缺少必要输入时报告阻塞；长时间远程任务遵循已有 tmux 约定。"
        )

    def _reject_secret(self, value):
        key = self.agent_settings.runtime()["api_key"]
        if key in json.dumps(value, ensure_ascii=False):
            raise SessionError("API key must not be included in task text or public task fields")

    def create(self, payload):
        if payload.get("provider") != "flagscale":
            raise SessionError("FlagScale manager accepts provider=flagscale only")
        if any(name in payload for name in set(FLAGSCALE_DEFAULTS) | {"api_key", "authorization", "env", "headers"}):
            raise SessionError("Save FlagScale API settings through local agent settings")
        public = self.agent_settings.snapshot()
        if not public["configured"]:
            raise SessionError("Configure the local FlagScale API key before creating a FlagScale task")
        self._reject_secret(payload)
        override = payload.get("session_model", "")
        if override != "":
            override = _model_id(override)
        result = super().create({key: value for key, value in payload.items() if key not in ("provider", "session_model")})
        with self._lock:
            session = self._sessions[result["id"]]
            session.update(provider="flagscale", model=override or public["model"], session_model=override, **CAPABILITIES)
            self._save(session)
            return self._session_view(session)

    def set_session_model(self, session_id, model):
        if model != "":
            model = _model_id(model)
            self._reject_secret(model)
        with self._lock:
            row = self._get(session_id)
            if row.get("provider") != "flagscale" or row["status"] not in SENDABLE:
                raise SessionError("请在当前执行结束后切换模型")
            row["session_model"] = model
            self._save(row)

    def _connection_settings(self, changes):
        """Never send a stored key to a client-supplied endpoint or return provider text."""
        if set(changes) - {"api_key", "model", "base_url", "llm_provider"}:
            raise SessionError("不支持的模型配置")
        saved = self.agent_settings.snapshot()
        if not isinstance(changes.get("llm_provider", ""), str):
            raise SessionError("不支持的接口协议")
        proposed = validate_flagscale_settings({**saved, **changes})
        key = changes.get("api_key", "")
        if not isinstance(key, str) or (key and (not 12 <= len(key) <= 4096 or any(ord(c) <= 32 for c in key))):
            raise SessionError("请填写有效的 API Key")
        if not key:
            current = self.agent_settings.runtime()
            if proposed["base_url"] != current["base_url"]:
                raise SessionError("变更服务地址时必须重新填写 API Key")
            key = current["api_key"]
        return proposed, key

    def list_models(self, changes):
        if set(changes) - {"api_key", "base_url", "llm_provider"}:
            raise SessionError("不支持的模型列表参数")
        proposed, key = self._connection_settings(changes)
        return {"models": _discover_models(proposed, key), "default_model": proposed["model"]}

    def check_connection(self, changes):
        proposed, key = self._connection_settings(changes)
        python = find_flagscale_python(self.config, settings_python=proposed.get("python_path", ""))
        if not python:
            raise SessionError("找不到 FlagScale Python 解释器")
        env = worker_environment(proposed["agent_path"])
        env.update({KEY_ENV: key, "PYTHONUTF8": "1"})
        probe = {k: proposed[k] for k in ("llm_provider", "base_url", "model")}
        try:
            response = subprocess.run([python, "-B", str(Path(__file__).with_name("flagscale_worker.py").resolve()), "--check-api"],
                                      input=json.dumps(probe), capture_output=True, text=True, encoding="utf-8",
                                      errors="replace", timeout=35, env=env,
                                      creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        except subprocess.TimeoutExpired:
            raise SessionError(MODEL_ERRORS["llm_network"]) from None
        except OSError:
            raise SessionError("无法启动 FlagScale 模型连接检查") from None
        outcome = response.stdout.strip()
        if response.returncode or outcome != "ok":
            raise SessionError(MODEL_ERRORS.get(outcome, MODEL_ERRORS["llm_error"]))
        if changes:
            self.agent_settings.update(changes)
        return {"ok": True, "saved": bool(changes)}

    def workflow_statuses(self):
        with self._lock:
            return [{"id": row["id"], "status": row["status"],
                     "archived": bool(row.get("archived_at") or row.get("deleted_at"))}
                    for row in self._sessions.values()]

    def _can_archive(self, row):
        worker = self._workers.get(row["id"])
        client = self._clients.get(row["id"])
        return (not row.get("archived_at") and row["status"] in SENDABLE
                and not row.get("pending_requests") and not (worker and worker.is_alive())
                and not (client and client.active))

    def _can_delete(self, row):
        worker = self._workers.get(row["id"])
        client = self._clients.get(row["id"])
        return (not row.get("deleted_at") and row["status"] in SENDABLE
                and not row.get("pending_requests") and not (worker and worker.is_alive())
                and not (client and client.active))

    def _summary(self, row):
        item = {k: row.get(k) for k in ("id", "branch", "status", "model", "session_model",
                                         "created_at", "updated_at", "archived_at")}
        item.update(title=row.get("title", ""), archived=bool(row.get("archived_at") or row.get("deleted_at")),
                    can_send=not row.get("archived_at") and row["status"] in SENDABLE,
                    can_steer=bool(not row.get("archived_at") and row["status"] == "running"
                                   and (self._clients.get(row["id"]) is not None)
                                   and self._clients[row["id"]].active),
                    can_archive=self._can_archive(row), can_delete=self._can_delete(row))
        return item

    def conversations(self):
        """A lightweight index, excluding deleted tasks, prompts, messages and machine details."""
        with self._lock:
            return [self._summary(row) for row in self._sessions.values()
                    if row.get("provider") == "flagscale" and not row.get("deleted_at")]

    def manage_conversation(self, session_id, action, body):
        if action not in ("archive", "restore", "rename", "delete") or set(body) != ({"title"} if action == "rename" else set()):
            raise SessionError("无效的会话操作")
        if action == "rename":
            title = self._text(body["title"], "title", 80, required=True)
            if any(ord(c) < 32 for c in title):
                raise SessionError("会话名称不能包含控制字符")
            if self.agent_settings.snapshot()["configured"]:
                self._reject_secret(title)
        with self.machine_lock, self._lock:
            row = self._get(session_id, include_archived=True, include_deleted=(action == "delete"))
            if row.get("provider") != "flagscale":
                raise SessionError("Unknown FlagScale session")
            previous = row.copy()
            if action == "rename":
                if row.get("archived_at"):
                    raise SessionError("请先恢复会话")
                row["title"] = title
            elif action == "archive" and not row.get("archived_at"):
                if not self._can_archive(row):
                    raise SessionError("会话还在执行或收尾，请等待结束后归档")
                row["archived_at"] = now()
            elif action == "restore" and row.get("archived_at"):
                if row["status"] in self.ACTIVE | {"prepared"}:
                    self._require_free_machine(row, excluding=session_id)
                row.pop("archived_at")
            elif action == "delete" and not row.get("deleted_at"):
                if not self._can_delete(row):
                    raise SessionError("会话还在执行或收尾，请等待结束后删除")
                row["deleted_at"] = now()
            else:
                return self._summary(row)
            try:
                self._save(row)
            except OSError as exc:
                # The scheduled persistence retry must not apply a rejected change.
                row.clear()
                row.update(previous)
                raise SessionError("会话变更保存失败，请重试") from exc
            return self._summary(row)

    def conversation(self, session_id):
        """Project one task onto its conversation, without machine inventory or raw worker logs."""
        with self._lock:
            row = self._session_view(self._get(session_id, include_archived=True))
            result = self._summary(row)
            client = self._clients.get(session_id)
        # Ask the client outside the manager lock: a starting turn holds the
        # client lock while emitting into this manager, so the reverse order
        # would deadlock.
        live = client.live() if client else None
        if row.get("provider") != "flagscale":
            raise SessionError("Unknown FlagScale session")
        result.update(local_only=row.get("local_only"), flagscale_session_id=row.get("flagscale_session_id"),
                      session_model=row.get("session_model", ""))
        result["default_model"] = self.agent_settings.snapshot()["model"]
        # The assembled workflow prompt, so the conversation can show exactly
        # what the agent was asked to do (the first message only keeps its goal).
        result["prompt"] = row.get("prompt", "")
        messages = []
        goal = row.get("goal", "")
        if goal.startswith("本次任务："):
            goal = goal.split("\n项目 ", 1)[0].removeprefix("本次任务：")
        if goal:
            messages.append({"role": "user", "text": goal, "at": row.get("created_at")})
        for event in row.get("events", []):
            method, params = event.get("method"), event.get("params", {})
            item = params.get("item") or {}
            if method == "dashboard/message":
                role, text = "user", params.get("text")
            elif method == "item/completed" and item.get("type") == "agentMessage":
                role, text = "assistant", item.get("text")
            elif method == "flagscale/tools":
                role, text = "tools", " · ".join(params.get("names") or [])
            elif method == "flagscale/result" and params.get("status") == "failed":
                role, text = "error", MODEL_ERRORS.get(params.get("stop_reason"), "该轮执行失败")
            else:
                continue
            if not isinstance(text, str) or not text.strip():
                continue
            if role == "assistant" and messages and messages[-1]["role"] == role and messages[-1]["text"] == text:
                continue
            messages.append({"role": role, "text": text, "at": event.get("at")})
        if row["status"] == "failed" and (not messages or messages[-1]["role"] != "error"):
            messages.append({"role": "error", "text": "执行未完成，请检查本机运行环境和模型连接。"})
        result["messages"] = messages
        # Derive a live activity hint from the most recent in-progress event so the
        # UI can show what the agent is doing without waiting for a full message.
        activity = None
        if row["status"] in ("running", "starting"):
            for event in reversed(row.get("events", [])):
                method, params = event.get("method"), event.get("params", {})
                if method == "flagscale/tools":
                    names = params.get("names") or []
                    activity = "调用工具：" + " · ".join(names) if names else "正在调用工具…"
                    break
                if method == "item/completed" and (params.get("item") or {}).get("type") == "agentMessage":
                    text = (params.get("item") or {}).get("text", "")
                    activity = text[:120] + ("…" if len(text) > 120 else "") if text else None
                    break
        result["activity"] = activity
        # In-memory worker activity (phase, tool names, iteration, staleness). It
        # is never persisted, so a restarted dashboard simply reports no live state.
        if live and row["status"] in ("running", "starting"):
            result["live"] = {name: live[name] for name in ("phase", "iteration", "names", "age_sec", "elapsed_sec")}
        return result

    def _availability(self, public):
        self.executable = find_flagscale_python(self.config, settings_python=public.get("python_path", ""))
        options = {"agent_path": public.get("agent_path", "")} if self.availability_checker is flagscale_availability else {}
        return self.availability_checker(self.executable, self.flagscale_executable, **options)

    def health(self):
        public = self.agent_settings.snapshot()
        result = self._availability(public)
        result.update(configured=public["configured"], authenticated=None, account_type="api_key")
        if not result.get("error") and not public["configured"]:
            result["error"] = "Configure a local FlagScale API key; no API request has been made"
        with self._lock:
            self._health = result
        return result

    def snapshot(self, compact=False):
        result = super().snapshot(compact=compact)
        result.update(provider="flagscale", agent_settings=self.agent_settings.snapshot(), **CAPABILITIES)
        for session in result["sessions"] + result["deleted_sessions"]:
            session.update(provider="flagscale", **CAPABILITIES)
        return result

    def _client(self, session):
        prior = self._clients.get(session["id"])
        if prior and prior.active:
            return prior
        runtime = self.agent_settings.runtime()
        if session.get("session_model"):
            runtime = {**runtime, "model": _model_id(session["session_model"])}
        if not self._availability(runtime)["available"]:
            raise SessionError("The configured Python must have a compatible FlagScale Agent installation")
        if prior:
            prior.close()
        client = self.flagscale_client_factory(self.executable, session["worktree"],
                   lambda value: self._event(session["id"], value), settings=runtime,
                   state_dir=self.root / "native" / session["id"])
        self._clients[session["id"]] = client
        method = "thread/resume" if session.get("thread_id") else "thread/start"
        result = client.request(method, {"threadId": session.get("thread_id")})
        with self._lock:
            session.update(thread_id=result["thread"]["id"], model=runtime["model"], **CAPABILITIES)
            session.pop("flagscale_result", None)
            self._save(session)
        return client

    def _prepare_followup(self, session_id):
        with self.machine_lock, self._lock:
            session = self._get(session_id)
            client = self._clients.get(session_id)
            if session["status"] == "waiting_input" and not (client and client.active):
                session.update(status="interrupted", turn_id=None)
                self._save(session)

    def start(self, session_id):
        self._prepare_followup(session_id)
        return super().start(session_id)

    def message(self, session_id, text):
        self._reject_secret(text)
        self._prepare_followup(session_id)
        with self._lock:
            before = {id(event) for event in self._get(session_id).get("events", [])}
        result = super().message(session_id, text)
        # The shared manager records a mid-turn steer itself; idle follow-ups
        # are only kept here, for the next fresh FlagScale execution.
        with self._lock:
            thread_id = self._get(session_id).get("thread_id")
            recorded = any(id(event) not in before and event.get("method") == "dashboard/message"
                           and event.get("params", {}).get("text") == text
                           for event in self._get(session_id).get("events", []))
        if not recorded:
            self._event(session_id, {"method": "dashboard/message", "params": {"threadId": thread_id, "text": text}})
        return result

    def _launch(self, session_id, text):
        with self._lock:
            session = self._get(session_id)
            if session.get("initial_prompt_sent"):
                history = [event.get("params", {}).get("text", "") for event in session.get("events", [])
                           if event.get("method") == "dashboard/message"][-8:]
                prior = str(session.get("last_agent_message", ""))[:12000]
                checks = ("仅核对本地进展，不使用远程机器或 GPU。" if session.get("local_only") else
                          "先核对工作目录、进展文件、远程 tmux 状态和证据，避免重复执行已完成工作。")
                text = (session["prompt"] + "\n\nFlagScale 跟进说明：以下是已有任务上下文，本轮为新的原生执行，不是原生会话续接。" + checks
                        + "\n此前用户补充：\n" + "\n".join(history)[:12000]
                        + "\n上一轮结果：\n" + prior + "\n本轮用户要求：\n" + text)
        return super()._launch(session_id, text)

    def _event(self, session_id, message):
        with self._lock:
            # Project native waiting-input and the shared terminal state under
            # one lock, so another provider cannot observe a freed machine lease.
            super()._event(session_id, message)
            params = message.get("params", {})
            session = self._sessions.get(session_id)
            if not session or session.get("deleted_at") or params.get("threadId") != session.get("thread_id"):
                return
            if message.get("method") == "flagscale/init":
                session["flagscale_session_id"] = params.get("native_session_id")
                self._save(session)
            elif message.get("method") == "flagscale/result":
                session["flagscale_result"] = {key: params.get(key) for key in ("status", "stop_reason", "native_session_id", "iterations", "input_tokens", "output_tokens")}
                self._save(session)
            elif message.get("method") == "turn/completed":
                result = session.get("flagscale_result", {})
                if session["status"] == "failed" and result.get("status") == "waiting_input":
                    session.update(status="waiting_input", error="FlagScale 本轮需要后续输入或达到运行限制（" + str(result.get("stop_reason")) + "）。跟进会在同一工作目录启动新一轮执行。")
                    self._save(session)
