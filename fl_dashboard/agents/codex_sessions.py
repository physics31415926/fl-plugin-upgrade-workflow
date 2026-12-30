"""Local Codex app-server sessions for backend adaptation.

Uses the documented JSONL app-server protocol. No desktop database access or
automatic approval is used. Machine profiles contain SSH aliases, never keys.
"""
from __future__ import annotations

import atexit
import base64
from collections import deque
from concurrent.futures import Future, TimeoutError as FutureTimeout
from datetime import datetime, timedelta, timezone
import json
import hashlib
import hmac
import logging
import math
import os
from pathlib import Path, PurePosixPath
import re
import secrets
import stat
import shlex
import shutil
import subprocess
import threading
import time
import uuid

from fl_dashboard.agents.codex_desktop import desktop as handoff_desktop, refresh_desktop, remember_thread, serialized_control


logger = logging.getLogger(__name__)


class SessionError(ValueError):
    pass


def now():
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def atomic_json(path, value):
    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.with_suffix("." + uuid.uuid4().hex + ".tmp")
    try:
        tmp.write_text(json.dumps(value, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        # Windows readers (including antivirus/indexing) can briefly prevent
        # replacement. Other failures, and a lock that persists, still raise.
        for attempt in range(4):
            try:
                os.replace(tmp, path)
                break
            except OSError as exc:
                if getattr(exc, "winerror", None) not in {5, 32, 33} or attempt == 3:
                    raise
                time.sleep(0.025 * (2 ** attempt))
    finally:
        tmp.unlink(missing_ok=True)


def bounded(value):
    """Keep UI/event records bounded even when a tool emits a large result."""
    if isinstance(value, str):
        return value[:24000] + ("\n[truncated]" if len(value) > 24000 else "")
    if isinstance(value, dict):
        return {str(k): bounded(v) for k, v in list(value.items())[:150]}
    if isinstance(value, list):
        return [bounded(v) for v in value[:150]]
    return value


class AppServerClient:
    """One stdio connection. Reader never blocks on user approvals."""

    def __init__(self, executable, cwd, callback, timeout=20):
        self.callback = callback
        self.timeout = timeout
        self._lock = threading.Lock()
        self._pending = {}
        self._next_id = 0
        self._closed = False
        self._reader_stopped = False
        self.last_callback_error = None
        self.stderr = deque(maxlen=20)
        flags = subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0
        self.process = subprocess.Popen(
            [executable, "app-server", "--listen", "stdio://"], cwd=str(cwd),
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            text=True, encoding="utf-8", errors="replace", bufsize=1,
            creationflags=flags,
        )
        threading.Thread(target=self._read, daemon=True).start()
        threading.Thread(target=self._read_stderr, daemon=True).start()
        try:
            self.info = self.request("initialize", {
                "clientInfo": {"name": "fl_backend_dashboard", "title": "FL Backend Dashboard", "version": "0.2.0"},
                "capabilities": {"experimentalApi": True},
            })
            self.notify("initialized", {})
        except Exception:
            self.close()
            raise

    def _write(self, value):
        with self._lock:
            if self._closed or self._reader_stopped or self.process.poll() is not None:
                raise SessionError("Codex app-server connection is closed")
            try:
                self.process.stdin.write(json.dumps(value, ensure_ascii=False) + "\n")
                self.process.stdin.flush()
            except (BrokenPipeError, OSError) as exc:
                raise SessionError("Codex app-server connection was lost") from exc

    def request(self, method, params):
        with self._lock:
            self._next_id += 1
            request_id = self._next_id
            future = Future()
            self._pending[request_id] = future
        try:
            self._write({"id": request_id, "method": method, "params": params})
            return future.result(timeout=self.timeout)
        except FutureTimeout as exc:
            raise SessionError(f"Codex app-server timed out: {method}") from exc
        finally:
            with self._lock:
                self._pending.pop(request_id, None)

    def notify(self, method, params):
        self._write({"method": method, "params": params})

    def respond(self, request_id, result):
        self._write({"id": request_id, "result": result})

    def _read_stderr(self):
        for line in self.process.stderr:
            self.stderr.append(line.rstrip()[:2000])

    def _dispatch(self, message):
        """A notification consumer must not terminate the protocol reader."""
        try:
            self.callback(message)
        except Exception as exc:
            diagnostic = {"at": now(), "method": str(message.get("method", ""))[:200],
                          "exception_type": type(exc).__name__,
                          "detail": "Notification callback failed; protocol reader continued."}
            for field in ("errno", "winerror"):
                value = getattr(exc, field, None)
                if isinstance(value, int):
                    diagnostic[field] = value
            # Exception text may include a private path or command. Keep only
            # safe error metadata, including when the diagnostic callback fails.
            self.last_callback_error = diagnostic
            self.stderr.append(diagnostic["detail"] + " " + diagnostic["exception_type"])
            logger.warning("App-server callback failed (%s); reader continued", diagnostic["exception_type"])
            try:
                self.callback({"method": "connection/callbackError", "params": diagnostic})
            except Exception as report_exc:
                logger.warning("App-server callback diagnostic could not be recorded (%s)", type(report_exc).__name__)

    def _read(self):
        failure = None
        try:
            for line in self.process.stdout:
                try:
                    message = json.loads(line)
                except json.JSONDecodeError:
                    continue
                if "method" not in message and "id" in message:
                    with self._lock:
                        future = self._pending.get(message["id"])
                    if future and not future.done():
                        if "error" in message:
                            future.set_exception(SessionError(str(message["error"].get("message", message["error"]))))
                        else:
                            future.set_result(message.get("result", {}))
                elif "method" in message:
                    self._dispatch(message)
        except Exception as exc:
            failure = {"reason": "reader_error", "exception_type": type(exc).__name__,
                       "detail": "Codex app-server reader failed (" + type(exc).__name__ + ")"}
        finally:
            with self._lock:
                self._reader_stopped = True
                pending = list(self._pending.values())
            if failure is None:
                exit_code = self.process.poll()
                if self._closed:
                    failure = {"reason": "closed", "detail": "Codex app-server connection was closed"}
                elif exit_code is not None:
                    failure = {"reason": "process_exit", "exit_code": exit_code,
                               "detail": "Codex app-server exited (code " + str(exit_code) + ")"}
                else:
                    failure = {"reason": "stdout_closed", "detail": "Codex app-server stdout closed while its process was still running"}
            for future in pending:
                if not future.done():
                    future.set_exception(SessionError(failure["detail"]))
            if not self._closed:
                self._dispatch({"method": "connection/closed", "params": failure})

    def close(self):
        self._closed = True
        if self.process.poll() is None:
            try:
                self.process.stdin.close()
                self.process.wait(timeout=3)
            except (OSError, subprocess.TimeoutExpired):
                self.process.terminate()
                try:
                    self.process.wait(timeout=3)
                except subprocess.TimeoutExpired:
                    self.process.kill()


def require_free_machine(machine, managers, *, excluding_manager=None, excluding_session=None, message=None):
    """Check live project leases while the caller holds the shared machine lock.

    Remote managers must refresh their allocation records and raise on an
    unavailable upstream, so a disconnected dashboard never permits takeover.
    """
    for manager in managers:
        allocation = getattr(manager, "allocation_sessions", None)
        if callable(allocation):
            sessions = allocation()
        else:
            with manager._lock:
                sessions = list(manager._sessions.values())
        for existing in sessions:
            if existing.get("deleted_at"):
                continue
            if manager is excluding_manager and existing["id"] == excluding_session:
                continue
            if ((existing["status"] in CodexSessionManager.ACTIVE | {"prepared"}
                  or existing.get("machine_reserved") is True)
                    and CodexSessionManager._same_machine(existing, machine)):
                raise SessionError(message or
                    "This machine already has an active or prepared session; finish or interrupt it first")


class CodexSessionManager:
    ACTIVE = {"starting", "running", "waiting_approval", "waiting_input", "interrupting"}
    BACKENDS = {"cuda", "ascend", "metax", "corex", "hygon", "musa", "enflame", "kunlunxin", "thead", "tsingmicro", "sunrise"}
    HISTORY_RECORD_LIMIT = 80
    HISTORY_BYTE_LIMIT = 256 * 1024
    HISTORY_SCAN_LIMIT = 240

    def __init__(self, config, base_dir, client_factory=AppServerClient):
        self.config = config
        self._history_cursor_key = secrets.token_bytes(32)
        self.base_dir = Path(base_dir).resolve()
        self.repo = self._path(config["repo"])
        self.engine = config.get("engine", "vllm")
        if self.engine not in ("vllm", "sglang"):
            raise SessionError("engine must be vllm or sglang")
        self.project_label = self._text(config.get("project_label", self.engine + "-plugin-FL"),
                                        "project_label", 200, True)
        self.case_dir = config.get("case_dir", "tools/adaptation-gate-cases")
        if (not isinstance(self.case_dir, str) or len(self.case_dir) > 512 or
                not all(re.fullmatch(r"[A-Za-z0-9_.-]+", part) and part not in {".", ".."}
                        for part in self.case_dir.split("/"))):
            raise SessionError("case_dir must be a relative repository directory without path escapes")
        self.case_sources = config.get("case_sources", ["examples", "tests/e2e_tests/concurrent"]
                                       if self.engine == "sglang" else [self.case_dir])
        if (not isinstance(self.case_sources, list) or not 1 <= len(self.case_sources) <= 20
                or any(not isinstance(path, str) or len(path) > 512
                       or not all(re.fullmatch(r"[A-Za-z0-9_.-]+", part) and part not in {".", ".."}
                                  for part in path.split("/")) for path in self.case_sources)):
            raise SessionError("case_sources must list relative repository directories without path escapes")
        self.remote = self._name(config.get("remote", "upstream"), "remote")
        self.default_branch = config.get("branch", "0.4.0-dev" if self.engine == "vllm" else "main")
        self.root = self._path(config.get("sessions_dir", "runs/codex-sessions"))
        self.evidence_dir = self._path(config.get("evidence_dir", "runs/gate-evidence"))
        self.executable = config.get("codex_executable") or shutil.which("codex")
        self._configured_executable = config.get("codex_executable")
        # Other providers and injected protocol clients own their own runtime.
        self._uses_codex_runtime = type(self) is CodexSessionManager and client_factory is AppServerClient
        self._runtime_revision = None
        project_id = config.get("codex_project_id")
        if project_id is not None and (not isinstance(project_id, str) or not project_id.strip()
                or len(project_id) > 200 or any(ord(c) < 32 for c in project_id)):
            raise SessionError("codex_project_id must be a bounded existing project ID")
        self.codex_project_id = project_id
        self.backends = set(config.get("session_backends", self.BACKENDS))
        self.backend_task_policies = self._task_policies(config.get("backend_task_policies", {}))
        self.client_factory = client_factory
        self._lock = threading.RLock()
        # A registry may replace these defaults with one shared lease lock and
        # its complete manager list. Single-project callers remain compatible.
        self.machine_lock = threading.RLock()
        self.peer_managers = [self]
        self._clients = {}
        self._workers = {}
        self._desktop_observers = {}
        self._sessions = {}
        self._profiles = {}
        self._saved_at = {}
        self._dirty_sessions = set()
        self._save_timers = {}
        self._event_backlogs = {}
        self._event_log_retry_at = {}
        self._closed = False
        self._health = None
        self.root.mkdir(parents=True, exist_ok=True)
        profile_file = self.root / "machines.json"
        if profile_file.exists():
            try:
                self._profiles = json.loads(profile_file.read_text(encoding="utf-8"))
            except (OSError, ValueError) as exc:
                raise SessionError(f"Cannot load machine profiles: {exc}") from exc
        for file in self.root.glob("*/session.json"):
            try:
                session = json.loads(file.read_text(encoding="utf-8"))
                if not re.fullmatch(r"[0-9a-f]{32}", session["id"]) or file.parent.name != session["id"]:
                    continue
                if session.get("status") in self.ACTIVE and session.get("execution_owner") != "codex_desktop":
                    session.update(status="disconnected", error="Dashboard restarted; resume the persisted Codex thread.")
                session["pending_requests"] = []
                self._sessions[session["id"]] = session
            except (OSError, ValueError, KeyError):
                continue
        atexit.register(self.close)

    def _path(self, value):
        path = Path(value)
        return (path if path.is_absolute() else self.base_dir / path).resolve()

    @staticmethod
    def _name(value, field):
        if not isinstance(value, str) or not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}", value):
            raise SessionError(f"Invalid {field}; use a configured SSH alias or simple identifier")
        return value

    @staticmethod
    def _text(value, field, maximum=2000, required=False):
        if not isinstance(value, str) or len(value) > maximum or "\x00" in value:
            raise SessionError(f"Invalid {field}")
        value = value.strip()
        if required and not value:
            raise SessionError(f"{field} is required")
        return value

    def _ssh_connection(self, value):
        """Validate OpenSSH config values; private keys are only referenced by path."""
        if value in (None, {}):
            return None
        if not isinstance(value, dict):
            raise SessionError("ssh_connection must be an object")
        if set(value) - {"host", "user", "port", "identity_file", "jump_alias", "jump_host", "inherit_ssh_config"}:
            raise SessionError("SSH connection accepts host, user, port, identity_file, jump_alias and inherit_ssh_config only; do not send credentials")
        host = self._text(value.get("host", ""), "SSH host", 253, True)
        user = self._text(value.get("user", ""), "SSH user", 200, True)
        if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9_.:-]*", host):
            raise SessionError("Invalid SSH hostname or IP address")
        ordinary_user = r"[A-Za-z0-9_][A-Za-z0-9_.@+-]*"
        if "#" in user:
            # KoKo direct access has exactly user#account#asset-UUID. It is not
            # an arbitrary SSH option or an untrusted asset display name.
            parts = user.split("#")
            if (len(parts) != 3 or not all(re.fullmatch(ordinary_user, part) for part in parts[:2])
                    or not re.fullmatch(r"[0-9a-fA-F]{8}(?:-[0-9a-fA-F]{4}){3}-[0-9a-fA-F]{12}", parts[2])):
                raise SessionError("Invalid JumpServer SSH username; require user#account#asset UUID")
        elif not re.fullmatch(ordinary_user, user):
            raise SessionError("Invalid SSH username")
        if "inherit_ssh_config" in value and type(value["inherit_ssh_config"]) is not bool:
            raise SessionError("inherit_ssh_config must be a boolean")
        port = value.get("port", 22)
        if isinstance(port, bool) or not re.fullmatch(r"[0-9]{1,5}", str(port)) or not 1 <= int(port) <= 65535:
            raise SessionError("SSH port must be between 1 and 65535")
        identity = self._text(value.get("identity_file", ""), "identity_file", 2000)
        if identity:
            if any(c in identity for c in '\r\n\x00"%$`'):
                raise SessionError("Invalid identity_file path")
            identity_path = Path(identity).expanduser()
            if not identity_path.is_absolute() or not identity_path.is_file():
                raise SessionError("identity_file must reference an existing absolute private-key file on this computer")
            identity = str(identity_path.resolve())
        jump = value.get("jump_alias") or value.get("jump_host") or ""
        if jump:
            jump = self._name(jump, "jump host alias")
        connection = {"host": host, "user": user, "port": int(port), "identity_file": identity, "jump_alias": jump}
        if "inherit_ssh_config" in value:
            connection["inherit_ssh_config"] = value["inherit_ssh_config"]
        return connection

    def _write_ssh_config(self, path, alias, connection):
        # The user config is included for existing jump aliases, without reading
        # it or copying any credential. All managed values precede defaults.
        user = connection["user"]
        # In ssh_config an unquoted # begins a comment. The validator above
        # permits no quote or escape characters in a KoKo login.
        user = '"' + user + '"' if "#" in user else user
        lines = [f"Host {alias}", f"  HostName {connection['host']}", f"  User {user}",
                 f"  Port {connection['port']}", "  ServerAliveInterval 60", "  ServerAliveCountMax 3"]
        if connection["identity_file"]:
            lines += ['  IdentityFile "' + Path(connection["identity_file"]).as_posix() + '"', "  IdentitiesOnly yes"]
        if connection["jump_alias"]:
            lines += ["  ProxyJump " + connection["jump_alias"]]
        # A Host block must be reset before Include, or existing alias blocks
        # would inherit the managed host's HostName/User values.
        lines += ["Host *", "  BatchMode yes", "  StrictHostKeyChecking yes"]
        if connection.get("inherit_ssh_config", True):
            lines += ['Include "' + (Path.home() / ".ssh" / "config").as_posix() + '"']
        lines.append("")
        path.parent.mkdir(parents=True, exist_ok=True)
        temporary = path.with_suffix("." + uuid.uuid4().hex + ".tmp")
        try:
            temporary.write_text("\n".join(lines), encoding="utf-8")
            if os.name != "nt":
                temporary.chmod(0o600)
            os.replace(temporary, path)
        finally:
            temporary.unlink(missing_ok=True)

    def _machine(self, payload, require_ready=True):
        role = payload.get("role", "compute")
        if role not in ("compute", "gateway", "development"):
            raise SessionError("Machine role must be compute, gateway or development")
        if require_ready and role != "compute":
            raise SessionError(f"A {role} machine cannot be used as a backend validation machine")
        backend = payload.get("backend", "")
        if role != "compute":
            backend = ""
        if backend == "nvidia":
            backend = "cuda"
        if not isinstance(backend, str) or (backend not in self.backends and (require_ready or backend != "")):
            raise SessionError("Choose a configured backend")
        connection = self._ssh_connection(payload.get("ssh_connection"))
        alias = self._name(payload.get("ssh_alias", ""), "SSH alias")
        workspace = self._text(payload.get("remote_workspace", ""), "remote_workspace", required=require_ready)
        if workspace and (not workspace.startswith("/") or any(c in workspace for c in "\r\n\x00")):
            raise SessionError("remote_workspace must be an absolute Linux path")
        models = payload.get("model_paths", {})
        if not isinstance(models, dict) or len(models) > 20:
            raise SessionError("model_paths must map model names to machine paths")
        models = {self._text(k, "model name", 200, True): self._text(v, "model path", 2000, True) for k, v in models.items()}
        return {"backend": backend, "ssh_alias": alias, "remote_workspace": workspace, "model_paths": models, "role": role,
                "ssh_connection": connection}

    def save_profile(self, payload):
        profile_id = self._name(payload.get("id") or uuid.uuid4().hex, "profile id")
        with self._lock:
            previous = self._profiles.get(profile_id, {})
            values = {**previous, **payload}
            if not values.get("ssh_alias") and values.get("ssh_connection"):
                values["ssh_alias"] = "flflow-" + profile_id[:16]
            profile = self._machine(values, require_ready=False)
            profile.update(id=profile_id, label=self._text(values.get("label") or profile["ssh_alias"], "label", 200, True))
            for field in ("hardware", "source", "backend_source", "notes"):
                profile[field] = self._text(values.get(field, ""), field, 2000)
            if profile["ssh_connection"]:
                config_path = self.root / "ssh" / (profile_id + ".conf")
                self._write_ssh_config(config_path, profile["ssh_alias"], profile["ssh_connection"])
                profile["ssh_config_path"] = str(config_path)
            same_connection = all(previous.get(field) == profile.get(field) for field in ("ssh_alias", "ssh_connection"))
            same_readiness = same_connection and all(previous.get(field) == profile.get(field)
                for field in ("backend", "role", "remote_workspace", "model_paths"))
            profile["last_check"] = previous.get("last_check") if same_readiness else None
            if "last_connection_check" in previous:
                profile["last_connection_check"] = previous["last_connection_check"] if same_connection else None
            self._profiles[profile_id] = profile
            atomic_json(self.root / "machines.json", self._profiles)
        return dict(profile)

    def _check_connection(self, machine):
        """Run a short, read-only SSH probe. Never return raw remote stderr."""
        result = {"ok": False, "checked_at": now(), "ssh_alias": machine["ssh_alias"],
                  "profile_id": machine.get("id") or machine.get("profile_id"), "checks": [], "remote": {}, "error": None}

        def check(name, status, detail):
            result["checks"].append({"name": name, "status": status, "detail": detail})

        executable = shutil.which("ssh")
        if not executable:
            result["error"] = "未找到 OpenSSH 客户端，请先安装 ssh。"
            check("ssh", "failed", result["error"])
            return result
        arguments = [executable]
        if machine.get("ssh_config_path"):
            config_path = Path(machine["ssh_config_path"]).resolve()
            if not config_path.is_relative_to(self.root) or not config_path.is_file():
                raise SessionError("Managed SSH configuration is missing; save the machine profile again")
            arguments += ["-F", str(config_path)]
        arguments += ["-o", "BatchMode=yes", "-o", "ConnectTimeout=8", "-o", "ConnectionAttempts=1",
                      "-o", "ServerAliveInterval=5", "-o", "ServerAliveCountMax=1", "-o", "StrictHostKeyChecking=yes",
                      "-o", "ClearAllForwardings=yes", "-o", "ForwardAgent=no", "-o", "ForwardX11=no", machine["ssh_alias"]]
        result["terminal_command_argv"] = [executable]
        if machine.get("ssh_config_path"):
            result["terminal_command_argv"] += ["-F", machine["ssh_config_path"]]
        result["terminal_command_argv"] += ["-o", "StrictHostKeyChecking=ask", "-o", "BatchMode=no", machine["ssh_alias"]]
        paths = [machine["remote_workspace"], *machine["model_paths"].values()]
        # SSH passes its final argument through a remote shell. Each variable
        # is quoted once for that shell; the actual probe is constant stdin.
        arguments.append("sh -s -- " + " ".join(shlex.quote(path) for path in paths))
        script = """printf 'FLFLOW_PROBE_READY=1\\n'
workspace=$1
shift
if [ ! -d "$workspace" ]; then printf 'WORKSPACE=missing\\n'; exit 0; fi
printf 'WORKSPACE=present\\n'
if ! git -C "$workspace" rev-parse --is-inside-work-tree >/dev/null 2>&1; then
  printf 'REPOSITORY=missing\\n'
else
  printf 'REPOSITORY=present\\n'
  printf 'COMMIT=%s\\n' "$(git -C "$workspace" rev-parse HEAD 2>/dev/null)"
  printf 'BRANCH=%s\\n' "$(git -C "$workspace" symbolic-ref --short -q HEAD 2>/dev/null)"
  if [ -n "$(git -C "$workspace" status --porcelain 2>/dev/null)" ]; then printf 'DIRTY=yes\\n'; else printf 'DIRTY=no\\n'; fi
fi
if [ -d "$workspace/tools/adaptation-gate-cases" ]; then printf 'GATE=present\\n'; else printf 'GATE=missing\\n'; fi
if command -v tmux >/dev/null 2>&1; then printf 'TMUX=present\\n'; else printf 'TMUX=missing\\n'; fi
index=0
for model in "$@"; do
  if [ -e "$model" ]; then printf 'MODEL_%s=present\\n' "$index"; else printf 'MODEL_%s=missing\\n' "$index"; fi
  index=$((index + 1))
done
"""
        try:
            # Windows TextIOWrapper translates LF to CRLF when communicate()
            # writes text stdin. A POSIX shell must receive the original LF
            # bytes, otherwise commands such as shift and if gain a trailing CR.
            probe = subprocess.run(arguments, input=script.encode("utf-8"), capture_output=True, timeout=20,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        except subprocess.TimeoutExpired:
            result["error"] = "SSH 连接检查超时，请检查网络、入口端口和跳板机。"
            check("ssh", "failed", result["error"])
            return result
        except OSError:
            result["error"] = "无法运行 SSH 客户端，请检查本机安装。"
            check("ssh", "failed", result["error"])
            return result
        stdout = probe.stdout.decode("utf-8", errors="replace") if isinstance(probe.stdout, bytes) else probe.stdout
        stderr = probe.stderr.decode("utf-8", errors="replace") if isinstance(probe.stderr, bytes) else probe.stderr
        remote_started = "FLFLOW_PROBE_READY=1" in stdout.splitlines()
        # Some SSH gateways emit a failed handshake on stdout and exit zero.
        # Without the remote marker, classify that transport failure directly.
        transport_error = (stdout + "\n" + stderr).lower()
        if not remote_started and any(value in transport_error for value in
                                      ("ssh: handshake failed", "connection reset by peer")):
            result["error"] = "SSH \u63e1\u624b\u5931\u8d25\u6216\u8fde\u63a5\u88ab\u91cd\u7f6e\uff0c\u8bf7\u68c0\u67e5\u7f51\u7edc\u3001\u8df3\u677f\u548c\u76ee\u6807\u673a\u5668\u540e\u91cd\u8bd5\u3002"
            check("ssh", "failed", result["error"])
            return result
        if probe.returncode and remote_started:
            check("ssh", "passed", "已通过 SSH 连接并执行远端只读预检。")
            result["error"] = "SSH 已连通，但远端只读预检执行失败（退出码 " + str(probe.returncode) + "）；请检查远端 shell 和命令执行策略。"
            check("environment_probe", "failed", result["error"])
            return result
        if probe.returncode:
            error = stderr.lower()
            if "host key verification failed" in error or "authenticity of host" in error or "no host key is known" in error:
                detail = "主机尚未信任或主机密钥已变更。请在本机终端确认主机指纹并完成一次 SSH 登录，然后重试。"
            elif any(value in error for value in ("permission denied", "authentication failed", "no more authentication methods")):
                detail = "SSH 认证失败或需要交互密码。请在本机配置可用的密钥或 ssh-agent；网页不会保存密码。"
            elif "timed out" in error or "no route to host" in error:
                detail = "SSH 网络不可达或连接超时，请检查开发机、VPN、端口和跳板机。"
            elif "could not resolve hostname" in error:
                detail = "SSH 别名或主机名无法解析，请检查本机 SSH 配置。"
            else:
                detail = "SSH 连接检查失败，请在本机终端使用同一配置检查连接。"
            result["error"] = detail
            check("ssh", "failed", detail)
            return result
        if not remote_started:
            result["error"] = "未收到远端预检启动标记。请确认 SSH 入口支持非交互命令，且没有 RemoteCommand 替换预检命令；仅支持交互终端的入口需配置可执行命令的连接。"
            check("environment_probe", "failed", result["error"])
            return result
        values = {}
        for line in stdout[:12000].splitlines():
            key, separator, value = line.partition("=")
            if separator and re.fullmatch(r"WORKSPACE|REPOSITORY|COMMIT|BRANCH|DIRTY|GATE|TMUX|MODEL_[0-9]+", key):
                values[key] = value[:200]
        check("ssh", "passed", "已通过非交互 SSH 认证。")
        workspace_ok = values.get("WORKSPACE") == "present"
        check("workspace", "passed" if workspace_ok else "failed", "远端工作目录存在。" if workspace_ok else "远端工作目录不存在，请填写已存在的绝对目录。")
        if not workspace_ok:
            result["error"] = result["checks"][-1]["detail"]
            return result
        repository_ok = values.get("REPOSITORY") == "present" and re.fullmatch(r"[0-9a-f]{40}", values.get("COMMIT", "")) is not None
        tmux_ok = values.get("TMUX") == "present"
        gate_ok = values.get("GATE") == "present"
        dirty = values.get("DIRTY") == "yes"
        result["remote"] = {"workspace": machine["remote_workspace"], "git_branch": values.get("BRANCH") or None,
                            "git_commit": values.get("COMMIT") if repository_ok else None, "git_dirty": dirty,
                            "gate_cases": gate_ok, "tmux": tmux_ok}
        check("repository", "passed" if repository_ok else "failed",
              ("Git 仓库已确认；现有未提交修改将由 agent 保留。" if dirty else "Git 仓库已确认，工作区干净。") if repository_ok else "该目录不是可读取 HEAD 的 Git 仓库。")
        check("gate_cases", "passed" if gate_ok else "warning", "原仓库验收 case 目录存在。" if gate_ok else "远端尚无验收 case，agent 需从所选基线复制原始 case 后再验收。")
        check("tmux", "passed" if tmux_ok else "failed", "tmux 可用，长任务可持续运行。" if tmux_ok else "远端缺少 tmux，请先安装后再下发长任务。")
        models_ok = True
        for index, name in enumerate(machine["model_paths"]):
            present = values.get("MODEL_" + str(index)) == "present"
            models_ok = models_ok and present
            check("model:" + name, "passed" if present else "failed", "模型路径存在。" if present else "配置的模型路径不存在，请修正后再启动。")
        result["ok"] = bool(repository_ok and tmux_ok and models_ok)
        if not result["ok"]:
            result["error"] = "；".join(c["detail"] for c in result["checks"] if c["status"] == "failed")
        return result

    def check_machine(self, payload):
        values = dict(payload)
        profile_id = values.get("profile_id")
        with self._lock:
            profile = self._profiles.get(profile_id) if profile_id else None
            if profile_id and not profile:
                raise SessionError("Unknown machine profile")
            if profile:
                values = {**profile, **values}
            machine = self._machine(values)
            if machine["ssh_connection"]:
                if not profile or machine["ssh_connection"] != profile.get("ssh_connection") or machine["ssh_alias"] != profile["ssh_alias"]:
                    raise SessionError("Save this SSH connection before checking or starting it")
                machine["ssh_config_path"] = profile["ssh_config_path"]
            machine["profile_id"] = profile_id
        result = self._check_connection(machine)
        if profile_id:
            with self._lock:
                self._profiles[profile_id]["last_check"] = result
                atomic_json(self.root / "machines.json", self._profiles)
        return result

    def _git(self, *args):
        try:
            result = subprocess.run(["git", "-c", "safe.directory=" + self.repo.as_posix(), "-C", str(self.repo), *args],
                                    capture_output=True, text=True, encoding="utf-8", errors="replace", timeout=45,
                                    creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        except (OSError, subprocess.TimeoutExpired) as exc:
            raise SessionError(f"Git failed: {exc}") from exc
        if result.returncode:
            raise SessionError(result.stderr.strip()[:3000] or "Git command failed")
        return result.stdout.strip()

    def _monitored_remote(self, names):
        """Recover a renamed remote alias only when github_repo identifies one remote.

        A fork or an unrelated clone must never supply the task baseline, so the
        configured alias wins whenever it still exists and no guess is made when
        the monitored repository is ambiguous. Remote URLs are compared without
        exposing any embedded credentials.
        """
        repository = self.config.get("github_repo")
        if not repository:
            return None
        if (not isinstance(repository, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository)
                or any(part in {".", ".."} for part in repository.split("/"))):
            raise SessionError("github_repo must be an owner/repo without URL or path escapes")
        from fl_dashboard.monitoring.branch_monitor import BranchMonitor
        wanted = repository.casefold()
        matches = []
        for name in names:
            if not re.fullmatch(r"[A-Za-z0-9][A-Za-z0-9._/-]*", name):
                continue
            try:
                url = self._git("remote", "get-url", name)
            except SessionError:
                continue
            if BranchMonitor._github_remote_repo(url) == wanted:
                matches.append(name)
        if len(matches) > 1:
            raise SessionError("多个 Git 远端指向同一监控仓库，请在配置中明确 remote。")
        return matches[0] if matches else None

    def _baseline_refs(self, branch):
        """List the refs that may supply the task baseline, most specific first."""
        try:
            names = [line.strip() for line in self._git("remote").splitlines() if line.strip()]
        except SessionError:
            # An unreadable remote list must not hide an existing local branch.
            names = []
        refs = []
        if self.remote in names:
            # An existing configured alias keeps its own tracking refs.
            refs.append(f"refs/remotes/{self.remote}/{branch}")
        elif not names:
            # A deliberately offline repository keeps read-only tracking refs.
            refs.append(f"refs/remotes/{self.remote}/{branch}")
        else:
            alias = self._monitored_remote(names)
            if alias:
                refs.append(f"refs/remotes/{alias}/{branch}")
        refs.append("refs/heads/" + branch)
        return refs, names

    def _save(self, session):
        session_id = session["id"]
        self._dirty_sessions.add(session_id)
        session["updated_at"] = now()
        previous_error = session.pop("persistence_error", None)
        try:
            atomic_json(self.root / session_id / "session.json", session)
        except OSError as exc:
            diagnostic = {"at": now(), "exception_type": type(exc).__name__,
                          "attempts": (previous_error or {}).get("attempts", 0) + 1,
                          "detail": "Session state could not be saved; retrying."}
            for field in ("errno", "winerror"):
                value = getattr(exc, field, None)
                if isinstance(value, int):
                    diagnostic[field] = value
            session["persistence_error"] = diagnostic
            if previous_error is None:
                logger.warning("Session state persistence failed (%s); save will be retried", type(exc).__name__)
            self._schedule_save(session_id, 1)
            raise
        self._saved_at[session_id] = time.monotonic()
        self._dirty_sessions.discard(session_id)
        timer = self._save_timers.pop(session_id, None)
        if timer:
            timer.cancel()
        if previous_error:
            logger.info("Session state persistence recovered")
        if self._event_backlogs.get(session_id):
            self._dirty_sessions.add(session_id)
            self._schedule_save(session_id, 1)

    def _schedule_save(self, session_id, delay):
        if self._closed or session_id in self._save_timers:
            return
        timer = threading.Timer(max(0.01, delay), lambda: self._flush_session(session_id, timer))
        timer.daemon = True
        self._save_timers[session_id] = timer
        timer.start()

    def _flush_session(self, session_id, expected_timer=None):
        with self._lock:
            if expected_timer is not None and self._save_timers.get(session_id) is not expected_timer:
                return
            timer = self._save_timers.pop(session_id, None)
            if timer:
                timer.cancel()
            if self._closed or session_id not in self._dirty_sessions:
                return
            session = self._sessions.get(session_id)
            if session:
                self._flush_event_log(session, force=True)
                try:
                    self._save(session)
                except OSError:
                    # _save records the failure and schedules another attempt.
                    pass

    def _flush_event_log(self, session, force=False):
        backlog = self._event_backlogs.get(session["id"])
        if not backlog:
            return
        if not force and time.monotonic() < self._event_log_retry_at.get(session["id"], 0):
            return
        try:
            path = self.root / session["id"] / "events.jsonl"
            path.parent.mkdir(parents=True, exist_ok=True)
            with path.open("a", encoding="utf-8") as file:
                file.write("".join(json.dumps(record, ensure_ascii=False) + "\n" for record in backlog))
        except OSError as exc:
            if not session.get("event_log_error"):
                logger.warning("Session event log persistence failed (%s); save will be retried", type(exc).__name__)
            session["event_log_error"] = {"at": now(), "exception_type": type(exc).__name__,
                                          "detail": "Event log could not be saved; retrying retained records."}
            self._event_log_retry_at[session["id"]] = time.monotonic() + 1
        else:
            backlog.clear()
            session.pop("event_log_error", None)
            self._event_log_retry_at.pop(session["id"], None)

    def _save_event(self, session, method):
        session_id = session["id"]
        self._dirty_sessions.add(session_id)
        elapsed = time.monotonic() - self._saved_at.get(session_id, 0)
        if method.endswith(("/delta", "/outputDelta")) and elapsed < 1:
            self._schedule_save(session_id, 1 - elapsed)
            return
        try:
            self._save(session)
        except OSError:
            # Keep lifecycle/approval state in memory and expose the failure;
            # retrying persistence must not close an active protocol connection.
            pass

    def _get(self, session_id, *, include_deleted=False, include_archived=False):
        if (not isinstance(session_id, str) or not re.fullmatch(r"[0-9a-f]{32}", session_id)
                or session_id not in self._sessions):
            raise SessionError("Unknown dashboard session")
        session = self._sessions[session_id]
        if session.get("deleted_at") and not include_deleted:
            raise SessionError("Task is in the recycle bin; restore it before continuing")
        if session.get("archived_at") and not include_archived:
            raise SessionError("会话已归档，请先恢复会话")
        return session

    def _save_trash_state(self, session, deleted_at):
        previous_deleted, previous_updated = session.get("deleted_at"), session.get("updated_at")
        if deleted_at:
            session["deleted_at"] = deleted_at
        else:
            session.pop("deleted_at", None)
        try:
            self._save(session)
        except OSError as exc:
            # _save retries against this same in-memory record. Roll back before
            # releasing the lock so a failed request cannot delete/restore later.
            if previous_deleted:
                session["deleted_at"] = previous_deleted
            else:
                session.pop("deleted_at", None)
            session["updated_at"] = previous_updated
            raise SessionError("Task recycle-bin change could not be saved; please retry") from exc

    def delete(self, session_id):
        """Hide an idle dashboard task without removing any execution artifacts."""
        with self.machine_lock, self._lock:
            session = self._get(session_id, include_deleted=True)
            if session.get("deleted_at"):
                return self._session_view(session, compact=True)
            refresh_desktop(self, session)
            worker, client = self._workers.get(session_id), self._clients.get(session_id)
            live_client = bool(client and client.process.poll() is None)
            if (session["status"] in self.ACTIVE or (worker and worker.is_alive())
                    or (client and getattr(client, "active", False))
                    or session.get("desktop_handoff_pending") or session.get("pending_requests")
                    or (session.get("execution_owner") == "codex_desktop"
                        and not session.get("desktop_lease_released"))
                    or (session["status"] == "disconnected" and live_client)):
                raise SessionError("Task is still active or settling; stop it and wait before deleting")
            self._save_trash_state(session, now())
            return self._session_view(session, compact=True)

    def restore(self, session_id):
        """Restore visibility only; do not launch or recreate the original task."""
        with self.machine_lock, self._lock:
            session = self._get(session_id, include_deleted=True)
            if not session.get("deleted_at"):
                return self._session_view(session, compact=True)
            refresh_desktop(self, session)
            if (session["status"] in self.ACTIVE | {"prepared"}
                    or (session.get("execution_owner") == "codex_desktop"
                        and not session.get("desktop_lease_released"))):
                self._require_free_machine(session, excluding=session_id,
                                           message="This machine is reserved by another task; restore after it is released")
            self._save_trash_state(session, None)
            return self._session_view(session, compact=True)

    def _task_policies(self, value):
        if not isinstance(value, dict):
            raise SessionError("backend_task_policies must map backend names to policies")
        policies = {}
        for backend, policy in value.items():
            backend = "cuda" if backend == "nvidia" else backend
            if backend not in self.backends or backend in policies or not isinstance(policy, dict):
                raise SessionError("Each task policy must identify one configured backend")
            if not isinstance(policy.get("mode"), str) or policy["mode"] not in {"monitor", "adapt"}:
                raise SessionError("Task policy mode must be monitor or adapt")
            branch = self._text(policy.get("branch", self.default_branch), "policy branch", 200, True)
            if branch.startswith("-") or any(c.isspace() for c in branch):
                raise SessionError("Invalid task policy branch")
            pr = policy.get("pr")
            if pr is not None and (type(pr) is not int or pr <= 0):
                raise SessionError("Task policy PR must be a positive integer")
            repository = self.config.get("github_repo")
            if pr is not None and repository:
                if (not isinstance(repository, str) or not re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", repository)
                        or any(part in {".", ".."} for part in repository.split("/"))):
                    raise SessionError("github_repo must be an owner/repo without URL or path escapes")
            policies[backend] = {"mode": policy["mode"], "branch": branch, "pr": pr,
                                 "pr_url": f"https://github.com/{repository}/pull/{pr}" if pr is not None and repository else None,
                                 "reason": self._text(policy.get("reason", ""), "policy reason", 2000)}
        return policies

    def _task_policy(self, backend, branch):
        policy = self.backend_task_policies.get(backend)
        if policy and policy["branch"] == branch:
            return dict(policy)
        return {"mode": "adapt", "branch": branch, "pr": None, "pr_url": None, "reason": ""}

    def _require_adapt(self, backend, branch):
        policy = self._task_policy(backend, branch)
        if policy["mode"] == "monitor":
            context = (f" PR #{policy['pr']}." if policy["pr"] else "")
            reason = (" " + policy["reason"]) if policy["reason"] else ""
            raise SessionError("This backend is monitor-only; active adaptation is disabled." + context + reason)

    def _require_new_session(self, backend, branch):
        for existing in self._sessions.values():
            if existing.get("deleted_at") or existing.get("archived_at"):
                continue
            if existing["backend"] == backend and existing["branch"] == branch:
                # A completed model turn does not prove the adaptation or Gate
                # finished. Keep ownership even when the machine or HEAD changes.
                raise SessionError(f"Use existing session {existing['id']} for this backend and baseline branch")

    @staticmethod
    def _require_dashboard_owner(session, *, allow_pending=False):
        if session.get("execution_owner") == "codex_desktop":
            raise SessionError("此会话已转交到 Codex 桌面端，请在原会话中继续交互。")
        if session.get("desktop_handoff_pending") and not allow_pending:
            raise SessionError("此会话正在安全转交；请稍后重试打开桌面端。")

    def desktop(self, session_id, *, launcher=None, timeout=15):
        return handoff_desktop(self, session_id, launcher=launcher, timeout=timeout)

    def _session_view(self, session, compact=False):
        view = {**session, "task_policy": self._task_policy(session["backend"], session["branch"])}
        if session.get("deleted_at"):
            view["controllable"], view["machine_reserved"] = False, False
        elif session.get("execution_owner") == "codex_desktop":
            view["controllable"] = False
            view["machine_reserved"] = not bool(session.get("desktop_lease_released"))
        elif session.get("desktop_handoff_pending"):
            view["controllable"], view["machine_reserved"] = False, True
        if compact:
            # Cards need lifecycle, progress, provenance and pending approvals,
            # but not the event history or the initial task instruction.
            view.pop("events", None)
            view.pop("prompt", None)
        return json.loads(json.dumps(view))

    def snapshot(self, compact=False):
        self._resolve_executable()
        with self._lock:
            for session in self._sessions.values():
                if session.get("deleted_at") or session.get("archived_at"):
                    continue
                if session.get("execution_owner") == "codex_desktop":
                    refresh_desktop(self, session)
                else:
                    self._refresh_progress_artifact(session)
            return json.loads(json.dumps({
                "available": bool(self.executable), "default_branch": self.default_branch,
                "runtime_revision": self._runtime_revision,
                "engine": self.engine, "project_label": self.project_label, "case_dir": self.case_dir,
                "case_sources": self.case_sources,
                "backends": sorted(self.backends), "health": self._health,
                "backend_task_policies": self.backend_task_policies,
                "machine_profiles": list(self._profiles.values()),
                "sessions": [self._session_view(s, compact=compact) for s in
                             sorted(self._sessions.values(), key=lambda s: s["created_at"], reverse=True)
                             if not s.get("deleted_at") and not s.get("archived_at")],
                "deleted_sessions": [self._session_view(s, compact=True) for s in
                                     sorted(self._sessions.values(), key=lambda s: s.get("deleted_at", ""), reverse=True)
                                     if s.get("deleted_at")],
            }))

    def _history_cursor(self, session_id, identity, offset):
        payload = json.dumps([session_id, *identity, offset], separators=(",", ":")).encode("ascii")
        token = base64.urlsafe_b64encode(payload).decode("ascii").rstrip("=")
        return token + "." + hmac.new(self._history_cursor_key, payload, hashlib.sha256).hexdigest()

    def event_history(self, session_id, cursor=None, limit=80):
        """Read one older page without touching session lifecycle or evidence."""
        with self._lock:
            if not re.fullmatch(r"[0-9a-f]{32}", session_id) or session_id not in self._sessions:
                raise SessionError("Unknown session")
        if isinstance(limit, bool) or not isinstance(limit, int) or not 1 <= limit <= self.HISTORY_RECORD_LIMIT:
            raise SessionError("History limit must be between 1 and 80")
        requested = None
        if cursor is not None:
            try:
                if not isinstance(cursor, str) or len(cursor) > 512:
                    raise ValueError
                token, signature = cursor.split(".")
                if not re.fullmatch(r"[A-Za-z0-9_-]+", token) or not re.fullmatch(r"[0-9a-f]{64}", signature):
                    raise ValueError
                payload = base64.urlsafe_b64decode(token + "=" * (-len(token) % 4))
                if not hmac.compare_digest(signature, hmac.new(self._history_cursor_key, payload, hashlib.sha256).hexdigest()):
                    raise ValueError
                requested = json.loads(payload)
                if (not isinstance(requested, list) or len(requested) != 4 or requested[0] != session_id
                        or any(type(value) is not int or value < 0 for value in requested[1:])):
                    raise ValueError
            except (ValueError, TypeError, UnicodeError):
                raise SessionError("History cursor is invalid or expired; reload history") from None
        result = {"session_id": session_id, "events": [], "has_more": False, "next_cursor": None,
                  "status": "ok", "warnings": [], "bytes_read": 0, "records_scanned": 0,
                  "byte_limit": self.HISTORY_BYTE_LIMIT, "record_limit": limit,
                  "response_byte_limit": self.HISTORY_BYTE_LIMIT, "event_bytes": 0}
        path = self.root / session_id / "events.jsonl"
        try:
            # History is private to a known session; never accept a caller path
            # or follow a log/session directory outside the configured root.
            resolved = path.resolve(strict=True)
            if path.is_symlink() or not resolved.is_relative_to(self.root.resolve() / session_id) or not resolved.is_file():
                raise OSError
            with path.open("rb") as file:
                info = os.fstat(file.fileno())
                if not stat.S_ISREG(info.st_mode):
                    raise OSError
                identity = (info.st_dev, info.st_ino)
                end = info.st_size
                if requested is not None:
                    if tuple(requested[1:3]) != identity or requested[3] > end:
                        raise SessionError("History cursor is invalid or expired; reload history")
                    end = requested[3]
                start = max(0, end - (self.HISTORY_BYTE_LIMIT - 1))
                read_start = max(0, start - 1)
                file.seek(read_start)
                raw = file.read(end - read_start)
                result["bytes_read"] = len(raw)
                if len(raw) != end - read_start:
                    raise SessionError("History changed while reading; reload history")
        except FileNotFoundError:
            return {**result, "status": "unavailable", "warnings": ["history_missing"]}
        except OSError:
            return {**result, "status": "unavailable", "warnings": ["history_unavailable"]}

        prefix = raw[:1] if read_start < start else b"\n"
        raw = raw[start - read_start:]
        lines, position = [], start
        for part in raw.splitlines(keepends=True):
            lines.append((position, part))
            position += len(part)
        # Retain the first partial record for the following page, rather than
        # misreading its suffix as a new event. Oversized records are explicit.
        older_end = start
        if lines and start and prefix != b"\n":
            partial_start, partial = lines.pop(0)
            older_end = partial_start + len(partial)
            if not lines:
                older_end = start
                result["warnings"].append("record_exceeds_window")
        if lines and not lines[-1][1].endswith(b"\n"):
            position, _ = lines.pop()
            older_end = min(older_end, position)
            result["warnings"].append("incomplete_record")
        def unique_object(pairs):
            record = {}
            for key, value in pairs:
                if key in record:
                    raise ValueError("Duplicate event field")
                record[key] = value
            return record

        def finite_float(value):
            number = float(value)
            if not math.isfinite(number):
                raise ValueError("Nonfinite event number")
            return number

        def reject_constant(value):
            raise ValueError("Nonfinite event literal")

        records = []
        for position, line in reversed(lines):
            if len(records) >= limit or result["records_scanned"] >= self.HISTORY_SCAN_LIMIT:
                break
            result["records_scanned"] += 1
            previous_end = older_end
            older_end = position
            try:
                event = json.loads(line, object_pairs_hook=unique_object,
                                   parse_float=finite_float, parse_constant=reject_constant)
                if (not isinstance(event, dict) or not isinstance(event.get("method"), str)
                        or not isinstance(event.get("params"), dict) or not isinstance(event.get("at"), str)):
                    raise ValueError
                # Account for the JSON endpoint's indentation and escaping,
                # reserving room for the fixed page metadata and signed cursor.
                encoded = json.dumps(event, indent=2)
                event_bytes = len(encoded.encode("utf-8")) + 4 * (encoded.count("\n") + 1) + 2
                if result["event_bytes"] + event_bytes > self.HISTORY_BYTE_LIMIT - 4096:
                    if records:
                        older_end = previous_end
                        break
                    if "record_exceeds_response_limit" not in result["warnings"]:
                        result["warnings"].append("record_exceeds_response_limit")
                    continue
                result["event_bytes"] += event_bytes
                records.append(event)
            except (ValueError, UnicodeError, RecursionError):
                if "corrupt_records" not in result["warnings"]:
                    result["warnings"].append("corrupt_records")
        result["events"] = list(reversed(records))
        result["has_more"] = older_end > 0
        if result["has_more"]:
            result["next_cursor"] = self._history_cursor(session_id, identity, older_end)
        result["status"] = "partial" if result["warnings"] else "ok"
        return result

    def _refresh_progress_artifact(self, session):
        """Read bounded progress from this session's isolated worktree only."""
        dirty = False

        def reject(code):
            nonlocal dirty
            # Fixed reasons only: never expose rejected content, paths or OS errors.
            warning = {"code": code}
            if session.get("progress_warning") != warning:
                session["progress_warning"] = warning
                dirty = True

        try:
            worktree = Path(session["worktree"]).resolve(strict=True)
            expected = (self.root / "worktrees" / session["id"]).resolve(strict=True)
            workspace_root = (self.root / "worktrees").resolve(strict=True)
            if worktree != expected or not worktree.is_relative_to(workspace_root):
                reject("artifact_unsafe_path")
                return
            candidate = worktree / ".flflow-progress.json"
            path = candidate.resolve(strict=True)
            if not path.is_relative_to(worktree) or not path.is_file():
                reject("artifact_unsafe_path")
                return
            before = path.stat()
            if before.st_size > 65536:
                reject("artifact_too_large")
                return
            with path.open("rb") as file:
                content = file.read(65537)
            after = path.stat()
            if len(content) > 65536:
                reject("artifact_too_large")
                return
            if (before.st_mtime_ns, before.st_size) != (after.st_mtime_ns, after.st_size):
                reject("artifact_changed")
                return
            artifact = json.loads(content.decode("utf-8"))
            if not isinstance(artifact, dict) or type(artifact.get("schema_version")) is not int or artifact["schema_version"] != 1:
                reject("artifact_invalid")
                return
            if artifact.get("session_id") != session["id"] or artifact.get("backend") != session["backend"]:
                reject("artifact_invalid")
                return
            plan = artifact.get("plan")
            if not isinstance(plan, list) or not 1 <= len(plan) <= 30:
                reject("artifact_invalid")
                return
            normalized = []
            for item in plan:
                if not isinstance(item, dict) or not isinstance(item.get("step"), str) or not 1 <= len(item["step"].strip()) <= 1000:
                    reject("artifact_invalid")
                    return
                if "\x00" in item["step"] or item.get("status") not in {"pending", "in_progress", "completed"}:
                    reject("artifact_invalid")
                    return
                item["step"].encode("utf-8")
                normalized.append({"step": item["step"].strip(), "status": item["status"]})
            summary = artifact.get("summary")
            if summary is not None and (not isinstance(summary, str) or len(summary) > 24000 or "\x00" in summary):
                reject("artifact_invalid")
                return
            if summary is not None:
                summary.encode("utf-8")
            # Reject the entire invalid progress record before accepting its
            # identity report. Valid reports keep their own observation clock,
            # independently of plan notifications or the file's mtime.
            dirty = self._refresh_reported_provenance(session, artifact.get("provenance"), worktree)
            if session.pop("progress_warning", None) is not None:
                dirty = True
            artifact_time = after.st_mtime
            current_time = session.get("plan_updated_at")
            if current_time:
                try:
                    recorded_time = datetime.fromisoformat(current_time.replace("Z", "+00:00")).timestamp()
                except (ValueError, TypeError):
                    recorded_time = 0
                if session.get("plan_source") != "artifact" and artifact_time <= recorded_time:
                    return
                if session.get("plan_source") == "artifact" and artifact_time < recorded_time:
                    return
            stamp = datetime.fromtimestamp(artifact_time, timezone.utc).isoformat(timespec="microseconds")
            changed = session.get("plan") != normalized or session.get("plan_source") != "artifact" or session.get("plan_updated_at") != stamp
            if session.get("progress_summary") != summary:
                changed = True
            if not changed:
                return
            session.update(plan=normalized, plan_source="artifact", plan_updated_at=stamp,
                           progress_artifact=".flflow-progress.json")
            session["progress_summary"] = summary
            dirty = True
        except FileNotFoundError:
            # A progress file is optional before the first artifact arrives.
            if session.get("progress_artifact") or session.get("progress_warning"):
                reject("artifact_unavailable")
        except OSError:
            reject("artifact_unavailable")
        except (ValueError, TypeError, KeyError, OverflowError, RuntimeError):
            reject("artifact_invalid")
        finally:
            if dirty:
                try:
                    self._save(session)
                except OSError:
                    # _save exposes the persistence error and schedules retry.
                    pass

    def _refresh_reported_provenance(self, session, value, worktree):
        """Accept bounded agent reports, without executing or verifying them."""
        try:
            if not isinstance(value, dict) or value.get("branch") != session["branch"]:
                return False

            def text(value, maximum):
                if (not isinstance(value, str) or not 1 <= len(value) <= maximum
                        or any(ord(c) < 32 or 127 <= ord(c) <= 159 for c in value)):
                    raise ValueError("Invalid provenance text")
                value.encode("utf-8")
                return value

            candidate = text(value.get("candidate_commit"), 40)
            if not re.fullmatch(r"[0-9a-fA-F]{40}", candidate):
                return False
            remote = text(value.get("remote_task_workspace"), 2000)
            if (not remote.startswith("/") or remote.startswith("//") or remote == "/" or "\\" in remote
                    or ".." in remote.split("/")):
                return False
            observed_at = text(value.get("observed_at"), 80)
            if not re.fullmatch(
                    r"[0-9]{4}-(0[1-9]|1[0-2])-(0[1-9]|[12][0-9]|3[01])"
                    r"T([01][0-9]|2[0-3]):[0-5][0-9]:[0-5][0-9]"
                    r"(?:\.[0-9]{1,9})?(?:Z|[+-](?:[01][0-9]|2[0-3]):[0-5][0-9])", observed_at):
                return False
            observed = datetime.fromisoformat(observed_at.replace("Z", "+00:00"))
            if observed.utcoffset() is None or observed > datetime.now(timezone.utc) + timedelta(minutes=5):
                return False
            references = value.get("evidence_paths")
            if not isinstance(references, list) or len(references) > 20:
                return False
            evidence_paths = []
            for reference in references:
                if not isinstance(reference, dict):
                    return False
                relative = text(reference.get("path"), 512)
                portable = PurePosixPath(relative)
                if (portable.is_absolute() or "\\" in relative or ":" in relative
                        or any(part in {"", ".", ".."} for part in relative.split("/"))):
                    return False
                target = (worktree / relative).resolve(strict=True)
                if not target.is_relative_to(worktree) or not target.is_file():
                    return False
                record = {"path": relative}
                if "sha256" in reference:
                    digest = text(reference["sha256"], 64)
                    if not re.fullmatch(r"[0-9a-fA-F]{64}", digest):
                        return False
                    record["sha256"] = digest.lower()
                evidence_paths.append(record)
            report = {"branch": session["branch"], "candidate_commit": candidate.lower(),
                      "remote_task_workspace": remote, "observed_at": observed_at,
                      "evidence_paths": evidence_paths, "source": "agent_report"}

            def observation_key(stamp, parsed):
                # datetime truncates fractions after six digits. Keep all nine
                # accepted digits when ordering reports within one microsecond.
                fraction = re.search(r"\.([0-9]{1,9})(?:Z|[+-][0-9]{2}:[0-9]{2})$", stamp)
                nanoseconds = int(fraction.group(1).ljust(9, "0")) if fraction else parsed.microsecond * 1000
                return parsed.replace(microsecond=0), nanoseconds

            current = session.get("reported_provenance")
            if isinstance(current, dict):
                previous = datetime.fromisoformat(current["observed_at"].replace("Z", "+00:00"))
                if previous.utcoffset() is not None and observation_key(current["observed_at"], previous) > observation_key(observed_at, observed):
                    return False
            if current == report:
                return False
            session["reported_provenance"] = report
            return True
        except (OSError, ValueError, TypeError, KeyError, OverflowError, RuntimeError):
            # Missing, partial, invalid or older reports retain the last accepted
            # record and its observation time; no turn/plan/Gate fields change.
            return False

    @staticmethod
    def _same_machine(left, right):
        if left["ssh_alias"] == right["ssh_alias"]:
            return True
        left_connection, right_connection = left.get("ssh_connection"), right.get("ssh_connection")
        if not left_connection or not right_connection:
            return False
        return (left_connection["host"].lower(), left_connection["user"], left_connection["port"]) == (
            right_connection["host"].lower(), right_connection["user"], right_connection["port"])

    def allocation_sessions(self):
        """Return only the fields needed for shared machine ownership checks."""
        with self._lock:
            for session in self._sessions.values():
                if not session.get("deleted_at") and not session.get("archived_at"):
                    refresh_desktop(self, session)
            return [{key: self._session_view(session).get(key)
                     for key in ("id", "status", "ssh_alias", "ssh_connection", "machine_reserved")}
                    for session in self._sessions.values() if not session.get("deleted_at") and not session.get("archived_at")]

    def _require_free_machine(self, machine, excluding=None, message=None):
        require_free_machine(machine, self.peer_managers, excluding_manager=self,
                             excluding_session=excluding, message=message)

    def create(self, payload):
        """Prepare only; callers explicitly invoke start to begin model work."""
        if payload.get("provider", "codex") != "codex":
            raise SessionError("This Codex manager cannot run another agent provider")
        profile = None
        if payload.get("profile_id"):
            profile = self._profiles.get(payload["profile_id"])
            if not profile:
                raise SessionError("Unknown machine profile")
            if profile.get("role", "compute") != "compute":
                raise SessionError(f"A {profile['role']} machine cannot be used as a backend validation machine")
            payload = {**profile, **payload}
        machine = self._machine(payload)
        branch = self._text(payload.get("branch", self.default_branch), "branch", 200, True)
        if branch.startswith("-") or any(c.isspace() for c in branch):
            raise SessionError("Invalid branch")
        # Only this process can issue a successful read-only bootstrap proof.
        # Consume it once, before preflight/Git, and never persist the token.
        from fl_dashboard.tasks.automatic_tasks import consume_automatic_task
        payload, automatic_context = consume_automatic_task(payload, self)
        with self._lock:
            self._require_new_session(machine["backend"], branch)
            self._require_adapt(machine["backend"], branch)
        if machine["ssh_connection"]:
            if not profile or machine["ssh_connection"] != profile.get("ssh_connection") or machine["ssh_alias"] != profile["ssh_alias"]:
                raise SessionError("Save this SSH connection before creating a task")
            machine["ssh_config_path"] = profile["ssh_config_path"]
        preflight_required = bool(payload.get("require_preflight", False) or machine["ssh_connection"])
        if automatic_context is not None:
            # This directory is intentionally future work for the agent. The
            # creation probe verified HOME and optional source, not a ready Git
            # workspace. Retain manual SSH metadata and its task-local config.
            preflight_required = False
            preflight = {"ok": True, "scope": "home_and_optional_source_only",
                         "workspace_exists": False, **automatic_context["probe"]}
        else:
            preflight = self._check_connection(machine) if preflight_required else None
        if preflight and not preflight["ok"]:
            raise SessionError("连接预检未通过：" + preflight["error"])
        for profile in self._profiles.values():
            if profile["ssh_alias"] == machine["ssh_alias"] and profile.get("role", "compute") != "compute":
                raise SessionError(f"A {profile['role']} machine cannot be used as a backend validation machine")
        self._git("check-ref-format", "refs/heads/" + branch)
        # Resolve the baseline from the tracked remote first, then a local
        # branch. A missing ref must report which refs were tried instead of
        # leaking git's bare "fatal: Needed a single revision".
        candidates, remotes = self._baseline_refs(branch)
        commit = None
        for ref in candidates:
            try:
                commit = self._git("rev-parse", "--verify", "--end-of-options", ref + "^{commit}")
                break
            except SessionError:
                continue
        if commit is None:
            hint = ""
            if remotes and self.remote not in remotes:
                hint = f"配置的远端 {self.remote} 不存在"
                hint += "，且没有远端匹配 github_repo。" if self.config.get("github_repo") else "。"
            raise SessionError(
                f"分支 {branch} 在仓库 {self.repo} 中不存在；已尝试 {'、'.join(candidates)}。"
                f"{hint}请先获取该分支，或在任务中改用已存在的分支。")
        if not re.fullmatch(r"[0-9a-f]{40}", commit):
            raise SessionError("Branch did not resolve to one Git commit")
        session_id = uuid.uuid4().hex
        worktree = self.root / "worktrees" / session_id
        worktree.parent.mkdir(parents=True, exist_ok=True)
        work_branch = f"codex/backend-{machine['backend']}-{session_id[:10]}"
        goal = self._text(payload.get("goal", ""), "goal", 6000)
        session = {
            "id": session_id, **machine, "branch": branch, "ref": ref, "commit": commit,
            "worktree": str(worktree), "work_branch": work_branch, "goal": goal,
            "status": "prepared", "created_at": now(), "updated_at": now(),
            "thread_id": None, "turn_id": None, "pending_requests": [], "events": [], "error": None,
            "preflight_required": preflight_required, "preflight": preflight, "profile_id": payload.get("profile_id"),
            "plan": [], "last_agent_message": None,
        }
        if automatic_context is not None:
            session["automatic_context"] = automatic_context
            if payload.get("workflow_kind") == "precision_check":
                session["workflow_kind"] = "precision_check"
        with self.machine_lock, self._lock:
            self._require_new_session(machine["backend"], branch)
            self._require_adapt(machine["backend"], branch)
            # This lease covers active/prepared Codex sessions in every project.
            # Remote tmux can outlive a completed/interrupted local Codex turn.
            self._require_free_machine(machine)
            if machine["ssh_connection"]:
                config_path = self.root / session_id / "ssh.conf"
                self._write_ssh_config(config_path, machine["ssh_alias"], machine["ssh_connection"])
                session["ssh_config_path"] = str(config_path)
            self._git("worktree", "add", "-b", work_branch, str(worktree), commit)
            session["prompt"] = self._prompt(session)
            self._sessions[session_id] = session
            self._save(session)
            return self._session_view(session)

    def _prompt(self, session):
        evidence_root = self.evidence_dir / session["backend"] / session["id"]
        manifest_example = {
            "schema_version": 1, "run_id": session["id"] + "-<model>-<mode>",
            "backend": session["backend"], "branch": session["branch"],
            "commit": "<actual-tested-40-hex-commit>", "model": "<configured-model-name>",
            "mode": "<eager-or-graph>", "port": 8000, "results_dir": "results",
            "created_at": "<actual-run-UTC-time>",
        }
        if self.engine == "sglang":
            manifest_example.update(engine="sglang", mode="<actual-engine-mode>")
            manifest_example.pop("port")
        progress_example = {"schema_version": 1, "session_id": session["id"], "backend": session["backend"],
                            "plan": [{"step": "环境检查", "status": "in_progress"},
                                     {"step": "版本适配", "status": "pending"},
                                     {"step": "服务启动", "status": "pending"},
                                     {"step": "Gate 验收", "status": "pending"},
                                     {"step": "结果归档", "status": "pending"}],
                            "summary": "填写当前真实进展、阻塞和下一步。"}
        if self.engine == "sglang":
            preparation = (
                "先读取仓库 AGENTS.md、README.md、pyproject.toml、tests/README.md 和 .github/workflows/ci.yml，"
                "确认实际 SGLang 版本、sglang_fl 插件入口、backend 与依赖。"
                "以所选分支真实源码和 CI 为准适配 SGLang 平台、dispatch、FlagGems/FlagCX 与服务接口。"
                "不得调用 vLLM 专用升级或安装技能，不得把 vLLM API、版本 pin 或启动命令套用于 SGLang。\n"
            )
            test_instruction = (
                "核对所选分支 tests/run.py、tests/unit_tests、tests/functional_tests、tests/e2e_tests、"
                "tests/benchmarks、tests/platforms 和 tests/models 的实际内容。"
                "依据 tests/README.md 及 .github/workflows 的真实 matrix，选择该 backend 支持的 unit、"
                "functional、e2e（inference/serving/concurrent）与 benchmark 测试。"
                "若该分支提供 tests/validate.sh 与 tests/test_precision_align.py，按实际说明进行精度对齐。"
                "SGLang 的 eager/graph 必须核对实际 disable_cuda_graph 和平台支持，不能套用 vLLM 参数。"
                "记录每条测试命令、真实退出码、通过/失败/跳过数、模型与设备、原始日志和 CI 链接；"
                "模型缺失导致 skip、dummy 权重 benchmark、CPU 单测或服务启动不能证明真实模型验收通过。\n"
            )
        else:
            preparation = (
                "先读取仓库 AGENTS.md 和相关 vllm-upgrade-flagos / vllm-plugin-fl-setup-flagos 技能，确认版本和 backend。"
            )
            test_instruction = (
                "依据所选分支真实 README、tests 和 .github/workflows 记录已有 CI 与测试要求、执行结果和未执行项。\n"
            )
        gate_available = (Path(session["worktree"]) / self.case_dir).is_dir()
        if self.engine == "sglang":
            collector_argv = ["python", "<remote-isolated-tools>/sglang_evidence.py",
                              "--repo", "<remote-isolated-clean-candidate-repo>",
                              "--branch", session["branch"], "--commit", "<actual-tested-40-hex-commit>",
                              "--backend", session["backend"], "--model-path", "<actual-model-path>",
                              "--mode", "eager", "--scenario", "all",
                              "--output-dir", "<remote-task-private-evidence>/<model>/eager"]
            gate_instruction = (
                f"SGLang 面板配置 case_sources：{json.dumps(self.case_sources, ensure_ascii=False)}。"
                "SGLang 的验收来源是所选分支 examples/ 的真实 offline inference、concurrent 等 case，"
                "以及 tests/e2e_tests/concurrent/test_concurrent_smoke.py 和 tests/models/ 中驱动并发场景的 YAML。"
                "先阅读这些原始 case 的输入、expected、插件加载与输出校验，再按其实际模型、TP、模式和平台要求运行。"
                "并发场景必须记录 text/vl/mixed 的实际选择、CONCURRENT_N、每请求输入/输出/expected/校验与失败；"
                "没有实际执行的模型或场景明确为未执行。不得把单请求服务可用视为并发验收通过。"
                "保留原始 case stdout/stderr、测试报告、逐请求校验和源 case 身份，以面板配置的 SGLang 结果解析格式归档；"
                "不得修改原始验证规则、制造 vLLM Gate、伪造 summary.passed，或假定 vLLM 的固定场景和模型数量。"
                "若所选分支缺失对应 case 或未配置可验证的结果格式，明确报告“未配置 Gate”或具体缺失项，保留原生测试证据。"
                f"\nSGLang 验收证据归档根目录（本机）：{evidence_root}\n"
                "每个模型/实际引擎模式独立归档 <model>/<mode>/<run_id>/manifest.json 与同级 results/；"
                "SGLang manifest 使用以下格式（offline/Engine 场景无需 HTTP port），所有字段必须来自真实运行：\n"
                + json.dumps(manifest_example, ensure_ascii=False, indent=2) + "\n"
                "results/<scenario>.json 必须使用独立 SGLang schema：schema_version=1、"
                "evidence_type=sglang_raw_requests；case 包含 scenario、model_path、source、source_blob、"
                "commit、backend、mode、request_count；execution 保存 completed、exit_code、"
                "plugin_loaded、plugin_active 的真实值。requests 逐项保留原始 input(kind/text prompt 或 vl image/question)、"
                "output(text/error)、checks(nonempty/expected) 和 status；summary 记录 request_count、"
                "passed_count、failed_count、skipped_count、passed，不得从 exit_code 自动合成全通过。"
                "pytest 并发场景还需 definition_files 绑定实际模型 YAML 和 plugin_utils 的 Git blob。"
                "source_blob 与 definition_files 使用 git rev-parse <actual-commit>:<source-path> 的真实 Git blob ID；"
                "面板会独立复核原场景输入次序、请求数、非空输出与 expected，不能只信 checks 或退出码。\n"
                f"本机 SGLang 采集器：{Path(__file__).resolve().parents[2] / 'scripts' / 'sglang_evidence.py'}。"
                "远端运行前将此独立采集器原样复制到本任务工具目录，保持目标插件仓库 clean；"
                "输出放在候选仓库之外的任务私有证据目录。采集器原样调用所选源码 examples 和 pytest 并发函数，保留原 assert，"
                "自动发现该候选支持的场景、执行并生成上述 manifest 与原始逐请求 JSON；不得自行合成通过结果。"
                "每个实际模型运行一次完整 --scenario all；以下 argv 为 eager 示例，需先确认原场景支持所选引擎模式：\n"
                + json.dumps(collector_argv, ensure_ascii=False) + "\n"
                "--commit 必须等于该干净候选的真实 HEAD，不能填写只读基线 SHA。"
                "可用 --run-id 保持同一轮身份，既有 case 结果禁止覆盖；失败重试创建新 run_id 并保留失败原件。"
                "将该次 run_id 下 manifest.json 与全部 results/<scenario>.json 原样复制回上述本机证据根目录，"
                "保持相对布局，不改 commit/source_blob/原始输出；没有支持场景的模型或模式明确为未执行。\n"
                "证据必须绑定实际被测试的候选完整 commit、backend、模型、设备、模式、命令、时间和原始路径；"
                "有未提交修改时先提交隔离工作分支再验证，不能冒用基线 SHA。"
                "候选 commit 与监控分支 HEAD 不同会显示证据过期，不能修改证据身份伪装成 HEAD。\n"
            )
        elif gate_available:
            gate_instruction = (
                f"验收用所选分支 {self.case_dir} 的真实 case；先核对其原始场景和结果格式。"
                "不得用 pytest 退出码代替结果 JSON 的 summary.passed 和逐请求 checks。"
                f"\nGate 归档根目录（本机）：{evidence_root}\n"
                "每个模型/模式独立创建 <model>/<mode>/manifest.json 和同级 results/ 目录；"
                "manifest 使用以下格式并填写真实运行值：\n"
                + json.dumps(manifest_example, ensure_ascii=False, indent=2) + "\n"
                f"从验证机器原样复制 {self.case_dir} 生成的各 <scenario>.json 到 results/，保留原始时间、输入、输出、checks 和 summary；"
                "保留失败结果，不得重写结果为通过。manifest 的 model 必须与面板模型名及原始 JSON 的 model_path 文件名或 served_model_name 相符；"
                "port 必须是该次验证的真实端口。results_dir 相对 manifest 且位于面板 evidence_dir 内。"
                "commit 填写实际被测试的干净代码提交；有未提交修改时先提交隔离工作分支再验证，不能冒用基线 SHA。"
                "候选工作分支 commit 与监控分支 HEAD 不同会显示证据过期，须如实报告，不能修改 manifest 伪装成 HEAD。\n"
            )
        else:
            gate_instruction = (
                f"当前固定基线 worktree 未提供配置的 Gate case 目录 {self.case_dir}，必须报告“未配置 Gate”。"
                "不得制造、复制其他仓库的 vLLM Gate 或伪造该目录和结果格式；"
                "根据本仓库实际 CI 与上述原生 tests 记录适配进展，测试通过仍不能标为 Gate 通过。"
                "Gate 验收阶段保留未完成并列明缺失配置，原始测试日志和真实 JSON 保存在本任务私有证据目录。"
                f"\n测试证据归档根目录（本机）：{evidence_root}\n"
            )
        if self.engine == "vllm":
            gate_instruction += (
                f"实际验证前再次核对远端所选候选的 {self.case_dir}；缺失或场景/格式不匹配时报告“未配置 Gate”，"
                "不能凭 CI/pytest 成功构造 Gate manifest 或宣称通过。\n"
            )
        ssh_arguments = ["ssh"]
        if session.get("ssh_config_path"):
            ssh_arguments += ["-F", session["ssh_config_path"]]
        ssh_arguments.append(session["ssh_alias"])
        ssh_instruction = ("本任务所有 SSH 连接必须使用此 argv，禁止 shell=True；远端命令中的目录和参数必须正确引用："
                           + json.dumps(ssh_arguments, ensure_ascii=False) + "。")
        precision = session.get("workflow_kind") == "precision_check"
        if precision:
            from fl_dashboard.services.workflow_runs import PLANS
            progress_example["plan"] = [
                {"step": label, "status": "pending"} for label in PLANS["precision_check"]
            ]
            preparation = "先读取 AGENTS.md 和 infer-precision-check，核对框架与后端。仅执行本次精度对齐，不做版本升级或代码适配。\n"
            test_instruction = "仅按本次精度对齐计划执行，以下仓库 Gate 说明仅在验收范围要求时适用。\n"
        task = "推理精度对齐" if precision else "backend 适配"
        plan = "工作台列出的精度对齐计划" if precision else "环境检查、版本适配、服务启动、Gate 验收、结果归档五个阶段"
        report = "按精度对齐步骤分别记录实测证据。" if precision else "每阶段报告：环境检查、版本适配、服务启动、Gate 验收、结果收集。"
        return (
            f"请跟进 {self.project_label} 的 {self.engine} {task}，持续记录实现、测试和阻塞情况。\n"
            f"Backend: {session['backend']}\nBase branch: {session['branch']}\nBase commit: {session['commit']}\n"
            f"Local isolated worktree: {session['worktree']}\nWork branch: {session['work_branch']}\n"
            f"SSH host alias: {session['ssh_alias']}\nRemote workspace: {session['remote_workspace']}\n"
            f"Model paths: {json.dumps(session['model_paths'], ensure_ascii=False)}\n"
            f"Additional user objective: {session['goal'] or '检查当前适配，完成该 backend 的升级和验收。'}\n\n"
            f"{ssh_instruction}\n"
            f"先调用 update_plan 制定{plan}，"
            "随实际执行更新每项 pending/in_progress/completed；遇到阻塞保留未完成项，并说明需要的用户操作。"
            "若当前会话没有 update_plan 工具，必须在本机隔离 worktree 根目录持续维护 .flflow-progress.json，"
            "每阶段有真实变化就原子写入；文件不得超过 64 KiB，不得链接到 worktree 外。"
            "进度 JSON 只保留当前计划、简短摘要与 provenance 引用，建议最终 UTF-8 字节数不超过 32 KiB。"
            "详细诊断、原始结果、完整元数据和历史记录单独保存于本任务私有证据文件，使用 evidence_paths 短引用。"
            "原子替换前计算包含缩进和编码后的实际 UTF-8 字节数；超限时先拆分和精简摘要，保留全部原证据。"
            "只写真实阶段，不根据轮次结束或 open PR 将验收标为完成。使用以下格式：\n"
            + json.dumps(progress_example, ensure_ascii=False, indent=2) + "\n"
            "有可复核的候选身份记录后，可在进度文件增加 provenance 对象：branch 必须等于本任务基线分支，"
            "candidate_commit 为实际候选完整40位SHA，remote_task_workspace 为实际远端独立任务绝对目录，"
            "observed_at 为真实 RFC3339 时间（T 分隔，显式 Z 或 ±HH:MM 时区），evidence_paths 为最多20项本 worktree 内已有文件的相对路径引用"
            "（每项 path 最多512字符、/分隔且无空、.或..组件，可选 sha256）。摘要更新时间不能代替证据时间；引用哈希仅上报，服务不会验证其内容或据此判定Gate。\n"
            + preparation +
            "For source byte-length/SHA pins across Windows and Linux, use the fixed commit Git blob raw bytes "
            "(git show <commit>:<path>), since working-tree copies can convert line endings. Independently verify "
            "the actual remote provider bytes and identity; never silently normalize differences to pass a guard. "
            "A single matching file does not refresh the complete source observation clock.\n"
            "先只读检查指定机器、硬件、远程目录 git 状态和模型路径；在独立工作分支/目录完成变更，保留现有修改。"
            "SSH 使用上述保存的配置和别名；不读取、复制或输出私钥内容，不在配置、命令或日志中写密码/token。"
            "不得禁用 SSH 主机密钥验证；首次信任或认证需要人工处理时暂停并在面板报告。"
            "不要更改全局代理；如已有 git 代理只用于 git，不能给 pip/curl 设置全局 HTTP(S)_PROXY。"
            "远程长任务（安装、下载、服务、测试）必须用唯一命名 tmux 会话并保存日志，避免 SSH 中断。"
            "工具返回和会话汇报只输出不超过 8 KiB UTF-8 的结构化真实事实，先计算最终序列化字节数。"
            "完整 stdout/stderr、JSON、源码和历史记录保存在本任务私有证据文件，输出只列相对路径、完整 bytes/sha256 "
            "及实际 EOF/稳定性核验状态，未知字段明确标为 unknown。"
            "面板每个事件字符串仅保留 24000 字符；遇到 [truncated] 要说明只是片段，改为选取所需字段和原件引用，"
            "不再重复整正文 dump，不得从片段声称全文已验证。"
            "分别报告传输、采集器、worker 与容器的真实退出码和失败阶段；源码准备、启动或 CPU 检查不能证明完整 Gate，"
            "通过仍须原场景和逐请求验收。\n"
            + report
            + test_instruction + gate_instruction +
            "记录实际测试的 commit、backend、模型、eager/graph、机器、命令、时间、原始结果路径；报告失败和未执行项。"
            f"\n面板配置模型：{json.dumps(self.config.get('models', ['Qwen3.6-27B', 'Qwen3.6-35B-A3B'] if self.engine == 'vllm' else []), ensure_ascii=False)}；"
            f"模式：{json.dumps(self.config.get('modes', ['eager', 'graph'] if self.engine == 'vllm' else []), ensure_ascii=False)}。"
            "未显式配置的模型和模式以所选分支原生 case/YAML 为准，不假定固定覆盖数。\n"
            "写归档目录若需要沙盒权限则提出对应审批；无法写入时先保留在本 worktree 并报告可导入路径。"
            "Codex 轮次完成只表示本轮执行结束，绝不等同于 backend 或 Gate 验收通过。\n"
            + ("保存精度对齐报告和逐用例证据，报告未完成项和仍在运行的任务。不得擅自停止共享服务。" if precision else
            "在用户指定机器及隔离工作目录持续完成常规适配、修复、测试、重试和证据归档，直到任务完成或确有阻塞；"
            "无需为已授权的常规实现步骤重复确认，审批请求由面板交给用户处理。"
            "最后检查关联 PR/CI 状态并给出候选改动、验收结果和仍待合入的内容，不能把 open PR 或轮次结束视为已通过。"
            "完成后提供修改提交和可复核的原始结果路径。提交可保留在工作分支；发布、合入或更改共用机器服务前先请求确认。"
            "若用户中断，明确哪些远程 tmux 任务仍运行；不可将中断 Codex 等同于停止远程任务。")
        )

    def _resolve_executable(self):
        """Refresh app-managed paths after an update, without running the CLI."""
        if not self._uses_codex_runtime:
            return self.executable
        from fl_dashboard.agents.codex_runtime import resolve_codex_executable
        executable = resolve_codex_executable(self._configured_executable, base_dir=self.base_dir)
        try:
            stamp = Path(executable).stat().st_mtime_ns if executable else None
        except OSError:
            executable, stamp = None, None
        signature = hashlib.sha256(json.dumps([executable, stamp]).encode()).hexdigest()[:24]
        with self._lock:
            if signature != self._runtime_revision:
                self._health = None
                self._runtime_revision = signature
            self.executable = executable
        return executable

    @staticmethod
    def _runtime_error():
        return "未找到可用的本机 Codex CLI；请检查 Codex 安装后重新检查连接，并重试原任务。"

    def health(self):
        self._resolve_executable()
        result = {"available": bool(self.executable), "authenticated": None, "account_type": None, "version": None, "error": None}
        result["runtime_revision"] = self._runtime_revision
        if not self.executable:
            result["error"] = self._runtime_error()
        else:
            client = None
            try:
                client = self.client_factory(self.executable, self.base_dir, lambda _: None, timeout=15)
                result["version"] = client.info.get("userAgent")
                account = client.request("account/read", {"refreshToken": False})
                result["authenticated"] = bool(account.get("account"))
                result["account_type"] = (account.get("account") or {}).get("type")
                if not result["authenticated"]:
                    result["error"] = "Run codex login in a local terminal before starting a session."
            except (SessionError, OSError) as exc:
                result["available"] = False
                result["error"] = str(exc)
            finally:
                if client:
                    client.close()
        with self._lock:
            self._health = result
        return result

    def _client(self, session):
        self._require_dashboard_owner(session, allow_pending=True)
        session_id = session["id"]
        client = self._clients.get(session_id)
        if client and client.process.poll() is None:
            return client
        self._resolve_executable()
        if not self.executable:
            raise SessionError(self._runtime_error())
        if self._uses_codex_runtime and not Path(session["worktree"]).is_dir():
            raise SessionError("任务的本地工作目录已不存在；请恢复该目录后重试原任务。")
        client = self.client_factory(self.executable, session["worktree"], lambda msg: self._event(session_id, msg))
        self._clients[session_id] = client
        params = {"cwd": session["worktree"], "approvalPolicy": "on-request", "approvalsReviewer": "user", "sandbox": "workspace-write"}
        if session.get("thread_id"):
            result = client.request("thread/resume", {**params, "threadId": session["thread_id"]})
        else:
            if self._uses_codex_runtime:
                params["ephemeral"] = False
            result = client.request("thread/start", params)
        remember_thread(self, session, result, client)
        return client

    def start(self, session_id):
        with self._lock:
            session = self._get(session_id)
            self._require_dashboard_owner(session)
            self._require_adapt(session["backend"], session["branch"])
            if session["status"] in self.ACTIVE:
                raise SessionError("Session already has an active turn")
            text = session["prompt"] if not session.get("initial_prompt_sent") else "继续跟进本任务，从已有进展恢复，先核对机器上仍在运行的 tmux 任务和测试。"
        return self._launch(session_id, text)

    def link_dsh_session(self, session_id, dsh_session_id):
        """Record an existing Harness session without starting another agent."""
        if not isinstance(dsh_session_id, str) or not re.fullmatch(
            r"(?:session-)?(?:[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}|[0-9a-f]{32})",
            dsh_session_id,
        ):
            raise SessionError("Invalid Harness session ID")
        with self._lock:
            session = self._get(session_id)
            if session.get("dsh_session_id") and session["dsh_session_id"] != dsh_session_id:
                raise SessionError("This task already has a linked Harness session")
            session["dsh_session_id"] = dsh_session_id
            self._save(session)
            return self._session_view(session)

    def _launch(self, session_id, text):
        with self.machine_lock, self._lock:
            session = self._get(session_id)
            self._require_dashboard_owner(session)
            self._require_adapt(session["backend"], session["branch"])
            if session["status"] in self.ACTIVE:
                raise SessionError("Session already has an active turn")
            if session_id in self._workers and self._workers[session_id].is_alive():
                raise SessionError("Previous startup is still settling; refresh before resuming")
            if self._uses_codex_runtime and not self._resolve_executable():
                session["error"] = self._runtime_error()
                self._save(session)
                raise SessionError(session["error"])
            self._require_free_machine(session, excluding=session_id,
                                       message="This machine is reserved by another session")
            previous_status = session["status"]
            # Reserve startup before releasing the lock for the SSH probe.
            # interrupt() keeps this lease until the probe acknowledges it.
            session.update(status="starting", error=None, pending_requests=[], cancel_requested=False,
                           approval_cancel_pending=False, turn_id=None)
            session.pop("approval_cancel_turn_id", None)
            self._save(session)
            machine = dict(session) if session.get("preflight_required") else None
        if machine:
            try:
                preflight = self._check_connection(machine)
            except (SessionError, OSError) as exc:
                with self._lock:
                    session = self._get(session_id)
                    session.update(status="interrupted" if session.get("cancel_requested") else previous_status,
                                   error=str(exc))
                    self._save(session)
                raise
            with self._lock:
                session = self._get(session_id)
                session["preflight"] = preflight
                if session.get("cancel_requested"):
                    session.update(status="interrupted", turn_id=None, pending_requests=[])
                    self._save(session)
                    return self._session_view(session)
                if not preflight["ok"]:
                    session.update(status=previous_status, error=preflight["error"])
                self._save(session)
            if not preflight["ok"]:
                raise SessionError("连接预检未通过，agent 尚未启动：" + preflight["error"])
        with self._lock:
            session = self._get(session_id)
            if session.get("cancel_requested"):
                session.update(status="interrupted", turn_id=None, pending_requests=[])
                self._save(session)
                return self._session_view(session)
            worker = threading.Thread(target=self._run, args=(session_id, text), daemon=True)
            self._workers[session_id] = worker
            worker.start()
            return self._session_view(session)

    def _run(self, session_id, text):
        session = self._sessions[session_id]
        try:
            client = self._client(session)
            with self._lock:
                if session.get("cancel_requested"):
                    # No turn/start has been sent. Releasing the machine lease
                    # is safe only now that startup has acknowledged cancellation.
                    session.update(status="interrupted", turn_id=None, pending_requests=[])
                    self._save(session)
                    return
            result = client.request("turn/start", {"threadId": session["thread_id"], "input": [{"type": "text", "text": text}]})
            with self._lock:
                if session["status"] in self.ACTIVE:
                    session["turn_id"] = result["turn"]["id"]
                    if session.get("desktop_handoff_pending") and session.get("desktop_handoff_turn_id") is None:
                        session["desktop_handoff_turn_id"] = result["turn"]["id"]
                if session["status"] == "starting":
                    session["status"] = "running"
                cancel_requested = session.get("cancel_requested", False) and session["status"] in self.ACTIVE
                self._save(session)
            if cancel_requested:
                client.request("turn/interrupt", {"threadId": session["thread_id"], "turnId": result["turn"]["id"]})
        except (SessionError, OSError, KeyError) as exc:
            client = self._clients.pop(session_id, None)
            if client:
                client.close()
            with self._lock:
                session.update(status="failed", error=str(exc))
                self._save(session)

    @serialized_control
    def message(self, session_id, text):
        text = self._text(text, "message", 12000, True)
        with self._lock:
            session = self._get(session_id)
            self._require_dashboard_owner(session)
            self._require_adapt(session["backend"], session["branch"])
            if session.get("approval_cancel_pending") and session["status"] in self.ACTIVE:
                raise SessionError("本轮正在结束，请等待状态更新后发送修订要求，继续原任务。")
            status, turn_id, thread_id = session["status"], session.get("turn_id"), session.get("thread_id")
            client = self._clients.get(session_id)
        if status in {"running", "waiting_approval", "waiting_input"}:
            if not client or not turn_id:
                raise SessionError("Session is still starting")
            client.request("turn/steer", {"threadId": thread_id, "expectedTurnId": turn_id, "input": [{"type": "text", "text": text}]})
            self._event(session_id, {"method": "dashboard/message", "params": {"text": text}})
            return self._copy(session_id)
        if not session.get("initial_prompt_sent"):
            text = session["prompt"] + "\nAdditional user message:\n" + text
        return self._launch(session_id, text)

    def _copy(self, session_id):
        with self._lock:
            return self._session_view(self._get(session_id))

    @serialized_control
    def interrupt(self, session_id, *, _desktop=False):
        with self._lock:
            session = self._get(session_id)
            self._require_dashboard_owner(session, allow_pending=True)
            if session["status"] == "prepared":
                session["status"] = "interrupted"
                self._save(session)
                return self._copy(session_id)
            if session["status"] not in self.ACTIVE:
                return self._copy(session_id)
            client = self._clients.get(session_id)
            thread_id, turn_id = session.get("thread_id"), session.get("turn_id")
            session["cancel_requested"] = True
            # Keep the alias leased during client/turn startup until the worker
            # confirms no turn ran, or turn/completed acknowledges interruption.
            session["status"] = "interrupting"
            self._save(session)
        if client and turn_id:
            client.request("turn/interrupt", {"threadId": thread_id, "turnId": turn_id})
        return self._copy(session_id)

    @staticmethod
    def _subset(proposed, requested):
        if isinstance(proposed, dict):
            return isinstance(requested, dict) and all(k in requested and CodexSessionManager._subset(v, requested[k]) for k, v in proposed.items())
        if isinstance(proposed, list):
            return isinstance(requested, list) and all(v in requested for v in proposed)
        return proposed == requested

    @serialized_control
    def respond(self, session_id, request_id, response):
        if not isinstance(response, dict):
            raise SessionError("Response must be a JSON object")
        with self._lock:
            session = self._get(session_id)
            self._require_dashboard_owner(session)
            request = next((r for r in session["pending_requests"] if str(r["id"]) == str(request_id)), None)
            client = self._clients.get(session_id)
            if not request or not client:
                raise SessionError("Request expired or connection lost; refresh session")
            method, params = request["method"], request["params"]
            if self._task_policy(session["backend"], session["branch"])["mode"] == "monitor":
                denied_approval = (method in {"item/commandExecution/requestApproval", "item/fileChange/requestApproval"}
                                   and response.get("decision") in ("cancel", "decline"))
                denied_permissions = method == "item/permissions/requestApproval" and response.get("permissions") == {}
                if not (denied_approval or denied_permissions):
                    raise SessionError("Monitor-only tasks allow only cancel/decline or empty permissions; interrupt to stop other requests")
            if method in {"item/commandExecution/requestApproval", "item/fileChange/requestApproval"}:
                if not isinstance(response.get("decision"), str) or response["decision"] not in {"accept", "decline", "cancel"}:
                    raise SessionError("Choose accept, decline, or cancel for this single request")
                result = {"decision": response["decision"]}
                allowed = params.get("availableDecisions")
                if allowed and result["decision"] not in allowed:
                    raise SessionError("This decision is not available for this request")
            elif method == "item/permissions/requestApproval":
                permissions = response.get("permissions")
                if not isinstance(permissions, dict) or not self._subset(permissions, params.get("permissions", {})):
                    raise SessionError("Grant only a subset of the displayed requested permissions")
                result = {"permissions": permissions, "scope": "turn"}
            elif method == "item/tool/requestUserInput":
                answers = response.get("answers")
                expected = {q["id"] for q in params.get("questions", [])}
                if not isinstance(answers, dict) or set(answers) != expected:
                    raise SessionError("Provide an answer for each displayed question")
                for value in answers.values():
                    if not isinstance(value, dict) or not isinstance(value.get("answers"), list) or not all(isinstance(s, str) and len(s) <= 12000 for s in value["answers"]):
                        raise SessionError("Invalid answer format")
                result = {"answers": answers}
            else:
                raise SessionError("Unsupported request type; interrupt the task to cancel")
            root_cancel = (request.get("source_scope", "root") == "root"
                           and result.get("decision") == "cancel")
            previous_cancel_state = {key: session[key] for key in
                                     ("status", "approval_cancel_pending", "approval_cancel_turn_id")
                                     if key in session}
            if root_cancel:
                # cancel ends this root turn; it does not interrupt a remote
                # job or authorize a replacement turn. Mark before sending so
                # even an immediate turn/completed cannot be overwritten.
                session.update(status="interrupting", approval_cancel_pending=True,
                               approval_cancel_turn_id=session.get("turn_id"))
            try:
                client.respond(request["id"], result)
            except Exception:
                if root_cancel and session.get("approval_cancel_pending") and session["status"] == "interrupting":
                    for key in ("status", "approval_cancel_pending", "approval_cancel_turn_id"):
                        if key in previous_cancel_state:
                            session[key] = previous_cancel_state[key]
                        else:
                            session.pop(key, None)
                raise
            session["pending_requests"] = [r for r in session["pending_requests"] if r is not request]
            if (not session.get("approval_cancel_pending")
                    and request.get("source_scope", "root") == "root"
                    and session["status"] in {"waiting_approval", "waiting_input"}):
                if not any(r.get("source_scope", "root") == "root" for r in session["pending_requests"]):
                    session["status"] = "running"
            self._save(session)
        return self._copy(session_id)

    @staticmethod
    def _event_thread_id(params):
        if not isinstance(params, dict):
            return None
        for key in ("threadId", "thread_id"):
            if isinstance(params.get(key), str) and params[key]:
                return params[key]
        thread = params.get("thread")
        if isinstance(thread, dict) and isinstance(thread.get("id"), str):
            return thread["id"]
        for field in ("item", "turn"):
            nested = params.get(field)
            if isinstance(nested, dict):
                for key in ("threadId", "thread_id"):
                    if isinstance(nested.get(key), str) and nested[key]:
                        return nested[key]
        return None

    def _event(self, session_id, message):
        with self._lock:
            session = self._sessions.get(session_id)
            if not session or session.get("deleted_at") or session.get("execution_owner") == "codex_desktop":
                return
            method, params = message.get("method", ""), message.get("params", {})
            event_thread = self._event_thread_id(params)
            root_thread = session.get("thread_id")
            is_root = bool(root_thread and event_thread == root_thread)
            scope = "root" if is_root else ("child" if event_thread and root_thread else "unknown")
            record = {"at": now(), "method": method, "params": bounded(params),
                      "source_thread_id": event_thread, "source_scope": scope}
            session["events"].append(record)
            session["events"] = session["events"][-80:]
            backlog = self._event_backlogs.setdefault(session_id, deque(maxlen=80))
            if len(backlog) == backlog.maxlen:
                # Bound memory during a persistent filesystem outage and make
                # any lost historical log records explicit. Pending approvals
                # and lifecycle state are retained separately in session.json.
                session["event_log_dropped_records"] = session.get("event_log_dropped_records", 0) + 1
            backlog.append(record)
            self._flush_event_log(session)
            if "id" in message:
                # Child approvals still need a human response on this same
                # app-server connection, even though child turns do not own
                # the parent session's lifecycle or progress.
                session["pending_requests"].append({"id": message["id"], "method": method, "params": params,
                    "source_thread_id": event_thread, "source_scope": scope})
                if is_root and not session.get("approval_cancel_pending"):
                    session["status"] = "waiting_input" if method == "item/tool/requestUserInput" else "waiting_approval"
            elif method == "serverRequest/resolved":
                request_id = params.get("requestId")
                session["pending_requests"] = [r for r in session["pending_requests"]
                    if not (str(r["id"]) == str(request_id) and (not event_thread or r.get("source_thread_id") == event_thread))]
                if (not session.get("approval_cancel_pending")
                        and not any(r.get("source_scope", "root") == "root" for r in session["pending_requests"])
                        and session["status"] in {"waiting_approval", "waiting_input"}):
                    session["status"] = "running"
            elif method == "connection/closed":
                if session["status"] in self.ACTIVE:
                    detail = params.get("detail", "Codex connection lost.")
                    session.update(status="disconnected", error=str(detail)[:2000] + " Resume the stored thread.", pending_requests=[])
            elif method == "connection/callbackError":
                session["last_callback_error"] = bounded(params)
            elif not is_root:
                # App-server forwards descendant-thread notifications. They
                # remain visible in logs, but cannot finish or overwrite this
                # session's parent turn, plan, message or outstanding requests.
                self._save_event(session, method)
                return
            elif method == "turn/started":
                session["turn_id"] = params["turn"]["id"]
                if session.get("desktop_handoff_pending") and session.get("desktop_handoff_turn_id") is None:
                    session["desktop_handoff_turn_id"] = session["turn_id"]
                session["initial_prompt_sent"] = True
                session["status"] = "interrupting" if session.get("cancel_requested") or session.get("approval_cancel_pending") else "running"
            elif method == "turn/completed":
                turn = params.get("turn", {})
                if session.get("desktop_handoff_pending"):
                    if (not session.get("desktop_handoff_turn_id")
                            or turn.get("id") != session["desktop_handoff_turn_id"]
                            or turn.get("status") not in {"completed", "interrupted", "failed"}):
                        self._save_event(session, method)
                        return
                    session["desktop_handoff_confirmed"] = True
                if (session.get("approval_cancel_pending") and session.get("approval_cancel_turn_id")
                        and turn.get("id") != session["approval_cancel_turn_id"]):
                    # A child/unrelated turn or incomplete notification cannot
                    # release the cancellation wait for this specific root turn.
                    self._save_event(session, method)
                    return
                session["status"] = {"completed": "completed", "interrupted": "interrupted", "failed": "failed"}.get(turn.get("status"), "failed")
                session["error"] = turn.get("error")
                session["pending_requests"] = [r for r in session["pending_requests"] if r.get("source_scope", "root") != "root"]
                session["turn_id"] = None
                session["approval_cancel_pending"] = False
                session.pop("approval_cancel_turn_id", None)
            elif method == "turn/plan/updated":
                plan = params.get("plan", [])
                if isinstance(plan, list):
                    normalized = []
                    for item in plan[:30]:
                        if not isinstance(item, dict) or not isinstance(item.get("step"), str):
                            continue
                        status = {"inProgress": "in_progress", "in-progress": "in_progress"}.get(item.get("status"), item.get("status"))
                        if status in {"pending", "in_progress", "completed"}:
                            normalized.append({"step": item["step"][:1000], "status": status})
                    session["plan"] = normalized
                    session["plan_updated_at"] = datetime.now(timezone.utc).isoformat(timespec="microseconds")
                    session["plan_source"] = "notification"
                    session["progress_summary"] = None
                    session.pop("progress_artifact", None)
                    if isinstance(params.get("explanation"), str):
                        session["plan_explanation"] = params["explanation"][:4000]
                        session["progress_summary"] = session["plan_explanation"]
            elif method == "item/completed":
                item = params.get("item", {})
                if isinstance(item, dict) and item.get("type") == "agentMessage" and isinstance(item.get("text"), str):
                    session["last_agent_message"] = bounded(item["text"])
            self._save_event(session, method)

    def close(self):
        with self._lock:
            self._closed = True
            for timer in self._save_timers.values():
                timer.cancel()
            self._save_timers.clear()
        for client in list(self._clients.values()):
            client.close()
        self._clients.clear()
        with self._lock:
            for session_id in list(self._dirty_sessions):
                self._flush_event_log(self._sessions[session_id], force=True)
                try:
                    self._save(self._sessions[session_id])
                except OSError:
                    logger.warning("Session state still could not be saved during close")
