"""Private stdin bridge to the installed FlagScale Agent single-shot API.

This file is executed by the configured Python, never imported as flagscale_agent.
Only framed, scrubbed records are written to stdout; native terminal output is
suppressed. It neither reads agent.yaml nor performs native session resumption.
The stdin pipe stays open after the first request line so the dashboard can
inject follow-up user messages on the same turn; each line is one JSON record.
"""
from __future__ import annotations

import contextlib
import io
import json
import logging
import os
from pathlib import Path
import queue
import re
import sys
import threading
import time

KEY_ENV = "FLFLOW_FLAGSCALE_API_KEY"
RECORD_LIMIT = 1024 * 1024
HEARTBEAT_SEC = 2.0
TOOL_NAME = re.compile(r"[A-Za-z][A-Za-z0-9_]{0,79}")


def scrub(value, key):
    if isinstance(value, str):
        return value.replace(key, "[redacted]") if key else value
    if isinstance(value, dict):
        return {scrub(str(k), key): scrub(v, key) for k, v in value.items()
                if str(k).lower() not in {"api_key", "apikey", "authorization", "headers", "env"}}
    if isinstance(value, list):
        return [scrub(item, key) for item in value]
    return value if value is None or isinstance(value, (bool, int, float)) else None


class NullOutput(io.TextIOBase):
    def write(self, value):
        return len(value)

    def flush(self):
        pass


def prepare_native_runtime():
    """Bridge upstream's flock-only session lock on Windows, in this process only.

    Do not disable locking or modify the installed package. Windows byte-range
    locks are kernel-owned and released on process exit, like upstream flock.
    Only the exclusive/nonblocking/unlock operations used upstream are exposed.
    """
    if os.name != "nt":
        return
    import importlib.util
    if "fcntl" in sys.modules or importlib.util.find_spec("fcntl") is not None:
        return
    import msvcrt
    import types

    module = types.ModuleType("fcntl")
    module.LOCK_EX, module.LOCK_NB, module.LOCK_UN = 2, 4, 8

    def flock(fd, operation):
        if operation not in (module.LOCK_EX | module.LOCK_NB, module.LOCK_UN):
            raise ValueError("Unsupported FlagScale session lock operation")
        position = os.lseek(fd, 0, os.SEEK_CUR)
        try:
            os.lseek(fd, 0, os.SEEK_SET)
            msvcrt.locking(fd, msvcrt.LK_UNLCK if operation == module.LOCK_UN else msvcrt.LK_NBLCK, 1)
        finally:
            os.lseek(fd, position, os.SEEK_SET)

    module.flock = flock
    sys.modules["fcntl"] = module


def check_installation():
    """Use the same import bootstrap as execution, without constructing an agent."""
    import importlib.metadata
    import inspect
    with contextlib.redirect_stdout(NullOutput()), contextlib.redirect_stderr(NullOutput()):
        prepare_native_runtime()
        from flagscale_agent.react.config import AgentConfig
        from flagscale_agent.react.agent import WorkerAgent
        from flagscale_agent.react.kernel import AgentKernel
        # Only the fields execution actually requires must be present; newer
        # releases may rename or drop optional knobs so we check only the core
        # ones that execute() cannot work without.
        dc_fields = getattr(AgentConfig, "__dataclass_fields__", None) or {}
        core = ("provider", "model", "api_key", "base_url", "session_dir")
        try:
            accepts_query = "single_shot_query" in inspect.signature(WorkerAgent.run).parameters
        except (TypeError, ValueError):
            accepts_query = False
        compatible = ((not dc_fields or all(name in dc_fields for name in core))
                      and all(callable(getattr(WorkerAgent, name, None)) for name in
                              ("run", "_save_conversation", "_get_last_assistant_text"))
                      and accepts_query
                      and callable(getattr(AgentKernel, "run_turn", None)))
        version = importlib.metadata.version("flagscale-agent")
    return {"compatible": compatible, "version": version}


def llm_failure(error):
    """Only return known classifications. Provider exceptions can contain secrets."""
    message = str(error).lower()
    match = re.search(r"(?:error code:|http(?: status)?[: ]|status code:?)\s*([45]\d\d)\b", message)
    code = getattr(error, "status_code", None) or (int(match[1]) if match else None)
    if code == 401 or "invalid token" in message or "无效的令牌" in message:
        return "llm_auth"
    if code == 403:
        return "llm_forbidden"
    if code == 429:
        return "llm_limit"
    if code == 404 or "model_not_found" in message:
        return "llm_model"
    if code in (400, 422):
        return "llm_request"
    if "timeout" in message or "timed out" in message or "connection error" in message:
        return "llm_network"
    return "llm_error"


def check_api():
    """Probe the same streaming provider without creating an agent or loading tools."""
    key = os.environ.pop(KEY_ENV, "")
    try:
        settings = json.loads(sys.stdin.readline(16384))
        with contextlib.redirect_stdout(NullOutput()), contextlib.redirect_stderr(NullOutput()):
            prepare_native_runtime()
            from flagscale_agent.react.providers import get_provider
            provider = get_provider(settings["llm_provider"], settings["model"], key, settings["base_url"], 16)
            received = False
            for event in provider.chat_stream([{"role": "user", "content": "Reply OK."}], []):
                if event.get("type") == "text" and event.get("content"):
                    received = True
        return "ok" if received else "llm_error"
    except Exception as exc:
        return llm_failure(exc)


def outcome(result, text, failed=False):
    """An exit code or saved conversation is not proof of task completion."""
    if failed or result is None:
        return "failed", "native_error" if failed else "missing_kernel_result"
    if getattr(result, "interrupted", False):
        return "interrupted", "interrupted"
    reason = str(getattr(result, "stop_reason", ""))
    if reason.startswith("llm_error"):
        return "failed", llm_failure(reason)
    if reason == "explicit_signal":
        sentinels = ["[TASK_COMPLETE]", "[NEED_USER_INPUT]"]
        last = max(sentinels, key=text.rfind)
        if (text.rstrip().endswith(last)
                or last == sentinels[0] and re.search(r"\[TASK_COMPLETE\]\s*\n?_override_reason\s*[:=]", text.rstrip())):
            return ("completed", "task_complete") if last == sentinels[0] else ("waiting_input", "need_user_input")
        return "failed", "unverified_completion_signal"
    for prefix in ("max_continuations", "context_pressure", "completion_gate_livelock",
                   "blocked_by_guard_at_max_iter", "empty_output_max_retries"):
        if reason.startswith(prefix):
            return "waiting_input", prefix
    return "waiting_input", "iteration_limit" if not reason else "unrecognized_stop"


def execute(request, key, output, incoming=None):
    thread_id, turn_id = request["thread_id"], request["turn_id"]
    write_lock = threading.Lock()
    sealed = False

    def emit(kind, **fields):
        nonlocal sealed
        value = scrub({"type": kind, "thread_id": thread_id, "turn_id": turn_id, **fields}, key)
        encoded = json.dumps(value, ensure_ascii=False)
        if len(encoded.encode("utf-8")) > RECORD_LIMIT:
            raise ValueError("record size")
        with write_lock:
            # A late heartbeat must never follow the final result record.
            if sealed and kind != "result":
                return
            if kind == "result":
                sealed = True
            output.write(encoded + "\n")
            output.flush()

    def tool_names(calls):
        # Arguments/results may carry raw credentials; show tool names only.
        return [item.get("name") for item in calls if isinstance(item, dict)
                and isinstance(item.get("name"), str) and TOOL_NAME.fullmatch(item["name"])]

    steering = queue.Queue()

    def read_steering():
        # Reads {"type": "steer", "turn_id": ..., "text": ...} lines while the
        # turn runs. Invalid or foreign records are ignored, never fatal.
        stream = incoming
        while True:
            try:
                line = stream.readline(RECORD_LIMIT + 1)
            except (OSError, ValueError, AttributeError):
                return
            if not line:
                return
            try:
                if len(line.encode("utf-8")) > RECORD_LIMIT:
                    continue
                message = json.loads(line)
            except (ValueError, UnicodeError):
                continue
            if (not isinstance(message, dict) or message.get("type") != "steer"
                    or message.get("turn_id") != turn_id):
                continue
            text = message.get("text")
            if not isinstance(text, str) or not text.strip() or len(text) > 12000:
                continue
            steering.put(text)

    if incoming is not None:
        threading.Thread(target=read_steering, daemon=True).start()

    # Pop the credential before importing the agent or creating its Shell tool.
    os.environ.pop(KEY_ENV, None)
    state = Path(request["state_dir"]).resolve()
    cwd = Path.cwd().resolve()
    if state == cwd or state.is_relative_to(cwd):
        raise ValueError("state must be outside task checkout")
    state.mkdir(parents=True, exist_ok=True)
    if os.name != "nt":
        state.chmod(0o700)
    os.environ["FLAGSCALE_HOME"] = str(state)
    logging.disable(logging.CRITICAL)
    prepare_native_runtime()
    from flagscale_agent.react.config import AgentConfig
    from flagscale_agent.react.agent import WorkerAgent

    settings = request["settings"]
    dc_fields = getattr(AgentConfig, "__dataclass_fields__", None)
    base_kwargs = {"provider": settings["llm_provider"], "api_key": key,
                   "session_dir": str(state / "sessions"), "shell_env": {}}
    extra_kwargs = {name: settings[name] for name in (
        "model", "base_url", "max_iterations", "max_continuations",
        "max_context_tokens", "max_output_tokens", "thinking_budget", "time_budget_sec")}
    if dc_fields:
        base_kwargs = {k: v for k, v in base_kwargs.items() if k in dc_fields}
        extra_kwargs = {k: v for k, v in extra_kwargs.items() if k in dc_fields}
    config = AgentConfig(**base_kwargs, **extra_kwargs)
    agent = WorkerAgent(config)
    kernel = getattr(agent, "_kernel", None) or getattr(agent, "kernel", None)
    if kernel is None or not callable(getattr(kernel, "run_turn", None)) or not hasattr(kernel, "deps"):
        raise ValueError("unsupported agent API")
    native_id = getattr(agent, "_session_id", None) or getattr(agent, "session_id", None)
    if not isinstance(native_id, str) or not re.fullmatch(r"[0-9a-fA-F-]{8,64}", native_id):
        raise ValueError("invalid native session identity")
    captured = {"result": None, "failed": False}
    live = {"phase": "starting", "iteration": 0}

    def activity(phase, **fields):
        live["phase"] = phase
        emit("activity", phase=phase, iteration=live["iteration"], **fields)

    heartbeat_stop = threading.Event()

    def heartbeat():
        # Keeps the pipe alive during long silent LLM or tool calls so the
        # dashboard can tell "still working" from "worker died".
        while not heartbeat_stop.wait(HEARTBEAT_SEC):
            try:
                emit("activity", phase=live["phase"], iteration=live["iteration"], heartbeat=True)
            except Exception:
                return

    original_turn = kernel.run_turn

    def run_turn(*args, **kwargs):
        try:
            captured["result"] = original_turn(*args, **kwargs)
            return captured["result"]
        except BaseException:
            captured["failed"] = True
            raise

    kernel.run_turn = run_turn
    original_loop = getattr(agent, "_react_loop", None)
    if callable(original_loop):
        def react_loop(*args, **kwargs):
            try:
                return original_loop(*args, **kwargs)
            except BaseException:
                captured["failed"] = True
                raise
        agent._react_loop = react_loop
    original_append = agent.history.append

    def append(message):
        return original_append(scrub(message, key))

    agent.history.append = append
    original_save = agent._save_conversation

    def clean_history():
        for name in ("_messages", "_full_log"):
            if hasattr(agent.history, name):
                setattr(agent.history, name, scrub(getattr(agent.history, name), key))
        if hasattr(agent, "_session_input_history"):
            agent._session_input_history = scrub(agent._session_input_history, key)

    def save(*args, **kwargs):
        clean_history()
        return original_save(*(scrub(value, key) for value in args), **scrub(kwargs, key))

    agent._save_conversation = save
    original_full_save = getattr(agent, "_save_conversation_full", None)
    if callable(original_full_save):
        def save_full(*args, **kwargs):
            clean_history()
            return original_full_save(*(scrub(value, key) for value in args), **scrub(kwargs, key))
        agent._save_conversation_full = save_full
    # Context compaction writes history directly rather than calling append,
    # and native hard-reset immediately saves its full conversation.
    original_reset = getattr(agent.history, "hard_reset", None)
    if callable(original_reset):
        def hard_reset(*args, **kwargs):
            return original_reset(*(scrub(value, key) for value in args), **scrub(kwargs, key))
        agent.history.hard_reset = hard_reset
    original_response = getattr(kernel.deps, "on_response_fn", None)
    original_tools = getattr(kernel.deps, "on_tool_results_fn", None)

    def response(value):
        if original_response:
            original_response(value)
        content = value.get("content", "") if isinstance(value, dict) else ""
        if isinstance(content, list):
            content = "\n".join(item.get("text", "") for item in content if isinstance(item, dict) and item.get("type") == "text")
        if isinstance(content, str) and content:
            emit("assistant", text=scrub(content, key)[:24000])

    def tools(calls, results):
        if original_tools:
            original_tools(calls, results)
        names = tool_names(calls)
        emit("tools", names=names[:100])

    def inject_steering(messages):
        # The dashboard sends no approval requests; mid-turn input is inserted
        # as an ordinary user message before the next model call.
        changed = False
        while True:
            try:
                text = steering.get_nowait()
            except queue.Empty:
                break
            message = scrub({"role": "user", "content": "【用户补充】" + text}, key)
            agent.history.append(message)
            if isinstance(messages, list):
                messages.append(message)
            changed = True
        return changed

    original_call = getattr(kernel.deps, "call_llm_fn", None)
    if callable(original_call):
        def call_llm(*args, **kwargs):
            live["iteration"] += 1
            activity("thinking")
            if args and isinstance(args[0], list):
                inject_steering(args[0])
            value = original_call(*args, **kwargs)
            activity("answering")
            return value
        kernel.deps.call_llm_fn = call_llm
    original_execute = getattr(kernel.deps, "execute_tools_fn", None)
    if callable(original_execute):
        def execute_tools(calls, *args, **kwargs):
            # Announce the tool before it runs; the results callback only
            # reports what already finished.
            activity("tools", names=tool_names(calls)[:100])
            return original_execute(calls, *args, **kwargs)
        kernel.deps.execute_tools_fn = execute_tools

    kernel.deps.on_response_fn = response
    kernel.deps.on_tool_results_fn = tools
    emit("init", native_session_id=native_id)
    activity("starting")
    beat = threading.Thread(target=heartbeat, daemon=True)
    beat.start()
    try:
        try:
            agent.run(single_shot_query=request["prompt"])
        except TypeError:
            agent.run(request["prompt"])
    except BaseException:
        captured["failed"] = True
    heartbeat_stop.set()
    beat.join(1)
    activity("finishing")
    text = agent._get_last_assistant_text()
    text = text if isinstance(text, str) else ""
    status, reason = outcome(captured["result"], text, captured["failed"])
    counts = {}
    for name in ("iterations", "input_tokens", "output_tokens"):
        number = getattr(captured["result"], name, None)
        if type(number) is int and number >= 0:
            counts[name] = number
    emit("result", status=status, stop_reason=reason, native_session_id=native_id,
         text=scrub(text, key)[:24000], **counts)


def main():
    key = os.environ.pop(KEY_ENV, "")
    output = sys.stdout
    request = None
    try:
        raw = sys.stdin.readline(RECORD_LIMIT + 1)
        if len(raw.encode("utf-8")) > RECORD_LIMIT or not key:
            raise ValueError("invalid worker input")
        request = json.loads(raw)
        if (request.get("schema_version") != 1 or not isinstance(request.get("prompt"), str)
                or not request["prompt"].strip()
                or not re.fullmatch(r"[0-9a-f-]{36}", request.get("thread_id", ""))
                or not re.fullmatch(r"[0-9a-f]{32}", request.get("turn_id", ""))):
            raise ValueError("invalid worker request")
        with contextlib.redirect_stdout(NullOutput()), contextlib.redirect_stderr(NullOutput()):
            execute(request, key, output, sys.stdin)
        return 0
    except BaseException:
        # Never forward exception text, native stderr, or configuration.
        if isinstance(request, dict):
            output.write(json.dumps({"type": "result", "thread_id": request.get("thread_id"),
                                    "turn_id": request.get("turn_id"), "status": "failed",
                                    "stop_reason": "worker_unavailable"}) + "\n")
            output.flush()
        return 1


if __name__ == "__main__":
    checkout = os.environ.pop("FL_FLAGSCALE_AGENT_PATH", "")
    if checkout and Path(checkout).is_absolute() and (Path(checkout) / "flagscale_agent/react/agent.py").is_file():
        sys.path.insert(0, checkout)
    if sys.argv[1:] == ["--check-api"]:
        print(check_api())
    elif sys.argv[1:] == ["--check"]:
        try:
            print(json.dumps(check_installation()))
        except Exception:
            print(json.dumps({"compatible": False, "version": None}))
            raise SystemExit(1)
    else:
        raise SystemExit(main())
