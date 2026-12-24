"""Cached, bounded, read-only device telemetry using existing SSH profiles."""
from __future__ import annotations

from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack
from datetime import datetime, timezone
import copy
import hashlib
import json
import os
from pathlib import Path
import re
import shutil
import subprocess
import threading
import time
from types import SimpleNamespace
from tempfile import TemporaryDirectory

from fl_dashboard.agents.codex_sessions import CodexSessionManager
from fl_dashboard.monitoring.branch_monitor import LABELS
from fl_dashboard.tasks.automatic_tasks import _ssh_argv
from fl_dashboard.resources.telemetry import parse_telemetry, probe_script, reached
from fl_dashboard.resources.probe_failures import classify_failure
from fl_dashboard.resources.task_devices import monitor_profile, observation, profile_context, supported_backends

MAX_HOSTS = 512
MAX_OUTPUT = 128 * 1024
PROBE_TIMEOUT = 45
CONNECT_TIMEOUT = 15
STALE_SECONDS = 600
REFRESH_INTERVAL = 300
PERIODIC_CHECK_SECONDS = 5
MIN_REFRESH_SECONDS = 5
DEFAULT_PROBE_WORKERS = 12
MAX_PROBE_WORKERS = 32
_ACTIVE = {"starting", "running", "waiting_input", "waiting_approval", "interrupting"}
_ID = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,99}\Z")


class _InventoryLimit(ValueError):
    pass


class _ProbeOutputLimit(ValueError):
    pass


def _iso(value):
    return datetime.fromtimestamp(value, timezone.utc).isoformat(timespec="seconds")


def _blank_accel():
    return {"family": "unknown", "label": "无法识别", "card_name": "", "total": 0,
            "free": 0, "busy": 0, "unknown": 0, "residual": 0, "cards": []}


def _unknown_counts(accel):
    result = copy.deepcopy(accel)
    result.update(free=0, busy=0, residual=0, unknown=max(0, int(result.get("total") or 0)))
    for card in result.get("cards", []):
        if isinstance(card, dict):
            card.update(state="unknown", busy=None, residual=False)
    return result


class DeviceFleet:
    """One collector per control server; no network activity in snapshot()."""

    def __init__(self, registry, ssh_syncs, *, runner=None, ssh_executable=None,
                 clock=time.time, monotonic=time.monotonic, max_workers=None,
                 inventory=None, profile_source=None, cache_path=None):
        limits = ([max_workers] if max_workers is not None else [
            getattr(project.monitor, "config", {})["device_probe_workers"]
            for project in registry.projects
            if "device_probe_workers" in getattr(project.monitor, "config", {})])
        if any(type(limit) is not int or not 1 <= limit <= MAX_PROBE_WORKERS for limit in limits):
            raise ValueError(f"device_probe_workers must be an integer from 1 to {MAX_PROBE_WORKERS}")
        # All projects use one pool. Respect the smallest explicitly configured
        # gateway limit instead of multiplying connections by project count.
        self.max_workers = min(limits) if limits else DEFAULT_PROBE_WORKERS
        self.registry = registry
        self.ssh_syncs = ssh_syncs
        self.inventory = inventory
        self.profile_source = profile_source
        self._source_signature = None
        self._source_epoch = 0
        self._runner = runner or self._run_probe
        self._ssh_executable = ssh_executable
        self._clock, self._monotonic = clock, monotonic
        self._lock = threading.RLock()
        self._closed = False
        self._processes = set()
        self._cache = {}
        self._inflight = {}
        self._states = {project.id: {"profiles": [], "refreshing": False, "pending": set(),
                                    "total": 0, "done": 0, "updated_at": None, "error": None,
                                    "inventory_error": False, "generation": 0, "metadata_future": None,
                                    "requested_at": float("-inf")}
                        for project in registry.projects}
        self._projects = {project.id: project for project in registry.projects}
        self._metadata = ThreadPoolExecutor(max_workers=1, thread_name_prefix="device-inventory")
        self._workers = ThreadPoolExecutor(max_workers=self.max_workers, thread_name_prefix="device-probe")
        self._disk_cache = None
        self._cache_writer = None
        self._cache_write_future = None
        self._cache_dirty = False
        self._cache_guard = threading.Lock()
        self._stop = threading.Event()
        self._periodic_thread = None
        if cache_path is not None:
            from fl_dashboard.resources.device_cache import DeviceTelemetryCache
            self._disk_cache = DeviceTelemetryCache(cache_path)
            self._cache_writer = ThreadPoolExecutor(max_workers=1, thread_name_prefix="device-cache")
            self._restore_cache()

    def _restore_cache(self):
        source = self._reconcile_source()
        source_type = "jumpserver" if source["enabled"] else "ssh"
        try:
            records = self._disk_cache.load()
        except Exception:
            return
        seen = set()
        for record in records.values():
            state = self._states.get(record["project_id"])
            identity = record["project_id"], record["id"]
            if state is None or record["source_type"] != source_type or identity in seen:
                continue
            if source["enabled"] and (not source["scope"] or record.get("source_scope") != source["scope"]):
                continue
            seen.add(identity)
            view = copy.deepcopy(record["view"])
            view["accel"] = _unknown_counts(view.get("accel") or _blank_accel())
            view.update(verdict="unknown", reachable=None, stale=True)
            age = STALE_SECONDS + 1
            updated_at = record.get("updated_at")
            try:
                observed = datetime.fromisoformat(updated_at)
                if observed.tzinfo is None:
                    observed = observed.replace(tzinfo=timezone.utc)
                age = max(0, self._clock() - observed.timestamp())
            except (ValueError, TypeError):
                pass
            key = record["fingerprint"]
            self._cache[key] = {"view": view, "sample": None, "observed": self._monotonic() - age,
                                "attempted": float("-inf"), "updated_at": updated_at,
                                "error": True, "retained": True}
            state["profiles"].append({"id": record["id"], "alias": record["ssh_alias"],
                                       "label": record["label"], "backend": record["backend"],
                                       "backend_label": record.get("backend_label") or record["backend"],
                                       "task_count": 0, "key": key, "source_epoch": source["epoch"]})
            state["inventory_error"] = True
            state["updated_at"] = updated_at or state["updated_at"]
        for state in self._states.values():
            if len(state["profiles"]) > MAX_HOSTS:
                state.update(profiles=[], error="历史设备快照超过监控上限，请重新刷新设备列表。")

    def _cache_records(self):
        records = {}
        source_type = "jumpserver" if self._source_signature and self._source_signature[0] else "ssh"
        for project_id, state in self._states.items():
            for profile in state["profiles"]:
                entry = self._cache.get(profile["key"])
                if entry is None:
                    continue
                identity = hashlib.sha256((project_id + ":" + profile["key"]).encode("utf-8")).hexdigest()
                records[identity] = {"fingerprint": profile["key"], "project_id": project_id,
                                     "source_type": source_type,
                                     "source_scope": self._source_signature[3] if source_type == "jumpserver" else None,
                                     "id": profile["id"],
                                     "ssh_alias": profile["alias"], "label": profile["label"],
                                     "backend": profile["backend"], "backend_label": profile["backend_label"],
                                     "updated_at": entry.get("updated_at"), "view": copy.deepcopy(entry["view"])}
        return records

    def _queue_cache(self):
        if self._cache_writer is None or self._closed:
            return
        self._cache_dirty = True
        if self._cache_write_future is None or self._cache_write_future.done():
            self._cache_write_future = self._cache_writer.submit(self._write_cache)

    def _write_cache(self):
        # Coalesce a completed batch so a large fleet does not rewrite the snapshot
        # once per device. Only display metadata and readings reach the cache helper.
        while not self._stop.wait(.15):
            with self._cache_guard:
                with self._lock:
                    if self._closed:
                        return
                    records = self._cache_records()
                    self._cache_dirty = False
                try:
                    self._disk_cache.save(records)
                except Exception:
                    pass  # Persistence is optional; live telemetry stays available.
            with self._lock:
                if not self._cache_dirty:
                    self._cache_write_future = None
                    return

    def _source_state(self):
        # catalog is a pure cached view; never discover, read SSH config, or probe here.
        if self.inventory is None:
            return {"enabled": False, "generation": 0, "valid": True, "scope": None}
        try:
            catalog = self.inventory.catalog()
        except Exception:
            # A temporary catalog read failure may retain this identity's display
            # history, but never authorizes a probe or a fallback to local aliases.
            previous = self._source_signature
            return {"enabled": previous[0] if previous else True, "generation": -1,
                    "valid": False, "scope": previous[3] if previous else None}
        try:
            enabled = catalog["enabled"]
            if type(enabled) is not bool or (not enabled and catalog.get("error")):
                raise ValueError("Invalid inventory source")
            generation = catalog.get("generation", 0)
            if type(generation) is not int:
                raise ValueError("Invalid inventory generation")
            scope = None
            if enabled:
                identity = [catalog.get("base_url"), catalog.get("username")]
                if all(isinstance(value, str) and value.strip() for value in identity):
                    scope = hashlib.sha256(json.dumps(identity, ensure_ascii=False,
                                                       separators=(",", ":")).encode("utf-8")).hexdigest()
            refreshing = bool(catalog.get("refreshing"))
            valid = not enabled or bool(scope and catalog.get("authenticated") and not catalog.get("error"))
            return {"enabled": enabled, "generation": generation, "valid": valid, "scope": scope,
                    "refreshing": refreshing,
                    "can_resume": bool(enabled and scope and catalog.get("can_refresh") and not refreshing)}
        except Exception:
            # Malformed identity data cannot inherit another account's history.
            return {"enabled": True, "generation": -1, "valid": False, "scope": None}

    def _reconcile_source(self):
        source = self._source_state()
        signature = source["enabled"], source["generation"], source["valid"], source["scope"]
        previous = self._source_signature
        if signature != previous:
            self._source_signature = signature
            if previous is not None:
                self._source_epoch += 1
                switched = previous[0] != signature[0] or previous[3] != signature[3]
                for state in self._states.values():
                    state["generation"] += 1
                    state.update(refreshing=False, pending=set(), total=0, done=0,
                                 inventory_error=True, error=None)
                    if switched:
                        state.update(profiles=[], updated_at=None)
                    pending = state.get("metadata_future")
                    if pending is not None:
                        pending.cancel()
                # Keep display history across catalog revisions, but require a new
                # observation before advertising availability under the new source.
                for entry in self._cache.values():
                    entry.update(retained=True, sample=None, attempted=float("-inf"), completed=float("-inf"))
                # Stable connection keys can be reused by the next generation.
                # Detach old jobs before canceling so they cannot block that refresh;
                # epoch checks below discard any running old job's eventual result.
                previous_jobs = list(self._inflight.values())
                self._inflight.clear()
                for future in previous_jobs:
                    future.cancel()
            if not source["valid"]:
                for state in self._states.values():
                    state.update(inventory_error=True,
                                 error=("JumpServer 授权或资产列表已失效，请在本机重新登录或刷新。"
                                        if source["enabled"] else "设备来源暂不可用，请检查本机设备配置。"))
        return {**source, "epoch": self._source_epoch}

    def snapshot(self, project_id):
        with self._lock:
            if project_id not in self._states:
                raise ValueError("Unknown device-monitor project")
            source = self._reconcile_source()
            state = self._states[project_id]
            now = self._monotonic()
            hosts = []
            for profile in state["profiles"]:
                entry = self._cache.get(profile["key"])
                view = copy.deepcopy(entry["view"]) if entry else {
                    "reachable": None, "verdict": "unknown", "error": None, "accel": _blank_accel(), "node": {}}
                age = max(0, now - entry["observed"]) if entry else None
                stale = bool(entry and (age > STALE_SECONDS or state["inventory_error"] or entry.get("retained")))
                view["accel"] = view.get("accel") or _blank_accel()
                if stale or entry and entry.get("error"):
                    view["last_known_accel"] = copy.deepcopy(view["accel"])
                    view["accel"] = _unknown_counts(view["accel"])
                    view["verdict"] = "down" if view.get("reachable") is False else "unknown"
                view.update(id=profile["id"], label=profile["label"], ssh_alias=profile["alias"],
                            backend=view.get("backend") or profile["backend"],
                            backend_label=view.get("backend_label") if view.get("backend") else profile["backend_label"],
                            updated_at=entry.get("updated_at") if entry else None,
                            checked_at=entry.get("checked_at") if entry else None,
                            age_seconds=round(age, 1) if age is not None else None,
                            stale=stale, task_count=profile["task_count"],
                            refreshing=profile["key"] in state["pending"])
                # Only telemetry and intentional display identifiers leave this module.
                view.pop("host", None)
                hosts.append(view)
            summary = {"hosts": len(hosts), "online": 0, "free_hosts": 0,
                       "total_cards": 0, "free_cards": 0, "busy_cards": 0,
                       "unknown_cards": 0, "residual_cards": 0}
            for host in hosts:
                if host.get("reachable") is True and not host["stale"]:
                    summary["online"] += 1
                if host.get("verdict") == "free" and not host["stale"]:
                    summary["free_hosts"] += 1
                for metric, target in (("total", "total_cards"), ("free", "free_cards"),
                                       ("busy", "busy_cards"), ("unknown", "unknown_cards"), ("residual", "residual_cards")):
                    summary[target] += max(0, int(host["accel"].get(metric) or 0))
            running = sum(1 for key in state["pending"]
                          if key in self._inflight and self._inflight[key].running())
            return {"project_id": project_id, "refreshing": state["refreshing"],
                    "periodic_enabled": self._periodic_enabled(project_id, source),
                    "progress": {"done": state["done"], "total": state["total"]},
                    "concurrency": {"limit": self.max_workers, "running": running,
                                    "queued": len(state["pending"]) - running},
                    "updated_at": state["updated_at"], "refresh_interval": REFRESH_INTERVAL,
                    "error": state["error"], "summary": summary, "hosts": hosts}

    def cached_task_profiles(self, project_id):
        """Display options from the device page's inventory, not a task readiness check."""
        with self._lock:
            source = self._reconcile_source()
            state = self._states[project_id]
            result = []
            now = self._monotonic()
            for collected in state["profiles"]:
                profile = collected.get("profile") or {}  # absent on disk-restored history
                entry = self._cache.get(collected["key"])
                stale = bool(not entry or entry.get("retained") or state["inventory_error"]
                             or now - entry["observed"] > STALE_SECONDS)
                view = (entry or {}).get("view") or {}
                verified = not stale and view.get("reachable") is True and view.get("collection_complete") is True
                detail = observation(entry, stale=stale, verified=verified) if entry else {}
                backend = detail.get("backend") or collected["backend"]
                invalid = (profile.get("task_configuration_invalid") if source["enabled"] else
                           collected.get("configuration_error"))
                result.append({"id": collected["id"], "label": collected["label"], "role": "compute",
                               "backend": backend, "backend_verified": bool(detail.get("verified")),
                               "backend_source": "设备资源采集实测" if detail.get("backend") else "配置或名称提示",
                               "has_workspace": bool((profile.get("remote_workspace") or "").strip()),
                               "configuration_error": ("任务连接配置不可用，请检查设备设置。"
                                                       if invalid or not source["valid"] else None),
                               "stale": stale})
            return result

    def task_devices(self, project_id, profiles):
        """Project current profiles onto collected hardware without changing owners."""
        from fl_dashboard.tasks.ssh_profile_sync import SOURCE as SSH_SOURCE, read_config
        if not isinstance(profiles, list):
            return []
        with self._lock:
            if project_id not in self._states:
                raise ValueError("Unknown device-monitor project")
            if self._closed:
                return []
            source = self._reconcile_source()
            project, state = self._projects[project_id], self._states[project_id]
            current = {row["id"]: row for row in state["profiles"]}
            manager = project.sessions
            roots = [Path(item.root).resolve() for item in getattr(manager, "managers", [manager])
                     if getattr(item, "root", None)]
            catalog, import_path, fingerprint, sync_status, aliases = None, None, "", None, None
            if source["enabled"]:
                try:
                    catalog = self.inventory.catalog()
                except Exception:
                    return []
            else:
                sync = self.ssh_syncs.get(project_id)
                if sync is not None:
                    import_path = getattr(sync, "path", None)
                    try:
                        aliases, fingerprint = read_config(import_path)
                        sync_status = "synced"
                    except (OSError, ValueError, TypeError, UnicodeError):
                        return []
            now, result, seen = self._monotonic(), [], set()
            available = supported_backends(project)
            for profile in profiles:
                if (not isinstance(profile, dict) or profile.get("role", "compute") != "compute"
                        or not isinstance(profile.get("id"), str) or profile["id"] in seen):
                    continue
                collected = current.get(profile["id"])
                if collected is None:
                    continue
                seen.add(profile["id"])
                entry = self._cache.get(collected["key"])
                if not entry or not entry.get("updated_at"):
                    continue
                try:
                    if source["enabled"]:
                        candidate = monitor_profile(profile, catalog)
                        if candidate is None:
                            continue
                    else:
                        if profile.get("source") == "jumpserver":
                            continue
                        if (profile.get("source") == SSH_SOURCE and not profile.get("ssh_connection")
                                and (aliases is None or profile.get("ssh_alias") not in aliases)):
                            continue
                        candidate = profile
                    # Authorization affects freshness, not connection identity.
                    # Historical display still requires an exact current fingerprint.
                    context = profile_context(candidate, {**source, "valid": True}, roots=roots,
                                              import_path=import_path, fingerprint=fingerprint,
                                              sync_status=sync_status, max_output=MAX_OUTPUT)
                except (OSError, ValueError, TypeError):
                    continue
                if context["key"] != collected["key"]:
                    continue
                stale = bool(entry.get("retained") or state["inventory_error"] or not source["valid"]
                             or collected.get("source_epoch") != source["epoch"]
                             or now - entry["observed"] > STALE_SECONDS)
                view = entry.get("view") or {}
                verified = (not stale and entry.get("completed", float("-inf")) > float("-inf")
                            and view.get("reachable") is True and view.get("collection_complete") is True
                            and not context["configuration_error"])
                detail = observation(entry, stale=stale, verified=verified)
                row = copy.deepcopy(profile)
                row["device_observation"] = detail
                if detail["backend"]:
                    row.update(backend=detail["backend"], backend_label=detail["backend_label"],
                               hardware=detail["hardware"], backend_source="设备资源采集实测")
                backend = detail["backend"] or row.get("backend")
                row["task_supported"] = not backend or backend in available
                result.append(row)
            # A catalog revision while resolving connections invalidates this view.
            if self._reconcile_source()["epoch"] != source["epoch"]:
                return []
            return result

    def task_backend(self, project_id, profile):
        """A server-only hint; the caller must enforce project backend support."""
        if not isinstance(profile, dict) or profile.get("configuration_error"):
            return None
        rows = self.task_devices(project_id, [profile])
        if rows and rows[0]["device_observation"]["verified"]:
            return rows[0]["device_observation"]["backend"]
        return None

    def start_periodic(self):
        """Start controller-owned collection after binding and resuming the catalog."""
        with self._lock:
            if not self._closed and self._periodic_thread is None:
                self._periodic_thread = threading.Thread(target=self._periodic_loop,
                                                         name="device-refresh", daemon=True)
                self._periodic_thread.start()

    def _periodic_enabled(self, project_id, source):
        project = self._projects[project_id]
        if self._periodic_thread is None or self._closed or project.sessions is None:
            return False
        # A new controller has a default ~/.ssh/config even before its operator
        # selects a source. Enrol local SSH only via explicit config or telemetry
        # from a manual inventory (including restored display-only history).
        state = self._states[project_id]
        return bool(source["enabled"] or getattr(project.monitor, "config", {}).get("ssh_import_config")
                    or state["updated_at"] or state["profiles"])

    def _periodic_loop(self):
        # Startup has already attempted catalog restoration. A network outage
        # may need another attempt, while an expired login still requires input.
        retry_at = self._monotonic() + REFRESH_INTERVAL
        while not self._stop.is_set():
            delay = PERIODIC_CHECK_SECONDS
            with self._lock:
                if self._closed:
                    return
                source = self._reconcile_source()
                projects = [key for key in self._states if self._periodic_enabled(key, source)]
                if projects:
                    now = self._monotonic()
                    if source["valid"] and not source.get("refreshing"):
                        # Wait out an overlong or manual round without accumulating
                        # ticks. Every project in this round shares a request time
                        # so later inventories also reuse completed endpoint probes.
                        if not any(self._states[key]["refreshing"] for key in projects):
                            for key in projects:
                                self._queue_refresh(key, None, source, now, periodic=True)
                            delay = REFRESH_INTERVAL
                    elif source.get("can_resume") and now >= retry_at:
                        retry_at = now + REFRESH_INTERVAL
                        # resume only queues asynchronous work; serialize it with close.
                        try:
                            self.inventory.resume()
                        except Exception:
                            pass  # The inventory retains the login/connection error.
            self._stop.wait(delay)

    def _queue_refresh(self, project_id, profile_id, source, requested_at, *, periodic=False):
        state = self._states[project_id]
        state.update(refreshing=True, pending=set(), total=0, done=0, error=None,
                     requested_at=requested_at)
        state["generation"] += 1
        state["metadata_future"] = self._metadata.submit(
            self._schedule, project_id, profile_id, state["generation"], source, periodic=periodic)

    def refresh(self, project_id, profile_id=None):
        if profile_id is not None and (not isinstance(profile_id, str) or not _ID.fullmatch(profile_id)):
            raise ValueError("Invalid device profile ID")
        with self._lock:
            if project_id not in self._states:
                raise ValueError("Unknown device-monitor project")
            if self._closed:
                raise ValueError("Device monitor has stopped")
            source = self._reconcile_source()
            if not self._states[project_id]["refreshing"]:
                self._queue_refresh(project_id, profile_id, source, self._monotonic())
        return self.snapshot(project_id)

    def _inventory(self, project_id, source):
        project = self._projects[project_id]
        manager = project.sessions
        if manager is None:
            raise ValueError("设备列表不可用，请检查本机任务服务。")
        if source["enabled"]:
            if self.profile_source is None:
                raise ValueError("JumpServer profile source unavailable")
            profiles = self.profile_source.profiles(project_id, manager, purpose="monitor")
            snapshot = manager.snapshot(compact=True)
            sync, sync_status = None, None
        else:
            snapshot = manager.snapshot(compact=True)
            sync = self.ssh_syncs.get(project_id)
            if sync is not None:
                snapshot = sync.synchronize(manager, snapshot)
            sync_status = snapshot.get("ssh_config_sync", {}).get("status")
            profiles = snapshot.get("machine_profiles")
        if not isinstance(profiles, list):
            raise ValueError("设备列表格式无效，请检查本机任务服务。")
        managers = getattr(manager, "managers", [manager])
        roots = [Path(item.root).resolve() for item in managers if getattr(item, "root", None)]
        fingerprint = getattr(sync, "state", {}).get("file_fingerprint", "")
        import_path = getattr(sync, "path", None)
        tasks = snapshot.get("sessions", [])
        config = getattr(project.monitor, "config", {}) if project.monitor is not None else {}
        labels = {**LABELS, **config.get("backend_labels", {})}
        result, seen = [], set()
        for profile in profiles:
            if not isinstance(profile, dict) or profile.get("role", "compute") != "compute":
                continue
            # Owner archives retain JumpServer profiles for task history. They
            # are never active local-SSH devices after that source is disabled.
            if not source["enabled"] and profile.get("source") == "jumpserver":
                continue
            identity, alias = profile.get("id"), profile.get("ssh_alias")
            if (not isinstance(identity, str) or not _ID.fullmatch(identity) or identity in seen
                    or not isinstance(alias, str) or not _ID.fullmatch(alias)):
                continue
            seen.add(identity)
            if len(result) >= MAX_HOSTS:
                raise _InventoryLimit("计算设备超过监控上限（512 台），请缩小设备范围。")
            context = profile_context(profile, source, roots=roots, import_path=import_path,
                                      fingerprint=fingerprint, sync_status=sync_status, max_output=MAX_OUTPUT)
            result.append({"id": identity, "alias": alias, "label": str(profile.get("label") or alias)[:200],
                           "backend": profile.get("backend") or "", "backend_label": labels.get(profile.get("backend"), profile.get("backend") or "无法识别"),
                           "task_count": sum(1 for task in tasks if isinstance(task, dict) and task.get("ssh_alias") == alias and task.get("status") in _ACTIVE),
                           **context, "source_epoch": source["epoch"],
                           "monitor_connection": source["enabled"]})
        return sorted(result, key=lambda row: (row["backend"] != "cuda", row["backend_label"].split("/")[0].strip().casefold(), row["label"].casefold()))

    def _schedule(self, project_id, profile_id, generation, source, *, periodic):
        try:
            with self._lock:
                current = self._reconcile_source()
                if self._closed or generation != self._states[project_id]["generation"] or current["epoch"] != source["epoch"]:
                    return
            if not source["valid"]:
                # No trustworthy replacement inventory is available. Preserve the
                # historical rows (already marked stale) until access is restored.
                raise ValueError("Inventory authorization is unavailable")
            profiles = self._inventory(project_id, source)
            selected = [profile for profile in profiles if profile_id is None or profile["id"] == profile_id]
            if profile_id is not None and not selected:
                raise ValueError("所选设备已不存在，请同步 SSH 配置后重试。")
            with self._lock:
                current = self._reconcile_source()
                state = self._states[project_id]
                if self._closed or state["generation"] != generation or current["epoch"] != source["epoch"]:
                    return
                state.update(profiles=profiles, inventory_error=not source["valid"],
                             error=None if source["valid"] else "JumpServer 授权或资产列表已失效，请在本机重新登录或刷新。")
                keys = {row["key"] for row in selected}
                state.update(pending=set(keys), total=len(keys), done=0)
                now = self._monotonic()
                for profile in selected:
                    key = profile["key"]
                    if profile["configuration_error"]:
                        self._cache[key] = self._failure(profile["configuration_error"], now, reachable=None)
                        state["pending"].discard(key)
                        continue
                    cached = self._cache.get(key)
                    # A second project's metadata may arrive after a slow shared
                    # probe finished. Reuse completions from this round. Manual
                    # requests also have a short cooldown; a new automatic round
                    # must still sample the last endpoints of an overlong round.
                    completed = cached.get("completed", float("-inf")) if cached else float("-inf")
                    if cached and (completed >= state["requested_at"]
                                   or (not periodic and now - completed < MIN_REFRESH_SECONDS)):
                        state["pending"].discard(key)
                        continue
                    if key in self._inflight:
                        continue
                    future = self._workers.submit(self._collect, profile)
                    self._inflight[key] = future
                    future.add_done_callback(lambda completed, target=key, epoch=source["epoch"]:
                                             self._completed(target, completed, epoch))
                state["done"] = state["total"] - len(state["pending"])
                if not state["pending"]:
                    state.update(refreshing=False, updated_at=_iso(self._clock()))
                self._queue_cache()
        except Exception as exc:
            with self._lock:
                state = self._states[project_id]
                if state["generation"] == generation:
                    message = (str(exc) if isinstance(exc, _InventoryLimit) else
                               "无法更新 JumpServer 设备列表，请检查资产授权和本机任务服务。" if source["enabled"] else
                               "无法更新设备列表，请检查 SSH 配置和本机任务服务。")
                    state.update(refreshing=False, pending=set(), error=message, inventory_error=True)

    def _collect(self, profile):
        attempted = self._monotonic()
        try:
            with self._lock:
                current = self._reconcile_source()
                if self._closed or current["epoch"] != profile["source_epoch"] or not current["valid"]:
                    raise ValueError("closed or outdated inventory")
                previous = self._cache.get(profile["key"], {}).get("sample")
            executable = self._ssh_executable or shutil.which("ssh")
            if not executable:
                return self._failure("未找到 OpenSSH 客户端。", attempted)
            with ExitStack() as stack:
                connection_profile = profile["profile"]
                if profile["monitor_connection"]:
                    # Never share a mutable task config with telemetry. Each
                    # probe gets its own validated config and removes it after use.
                    config_root = (profile["source_root"] / "device-probes").resolve()
                    if not config_root.is_relative_to(profile["source_root"]):
                        raise ValueError("Device configuration is outside its owner")
                    config_root.mkdir(parents=True, exist_ok=True)
                    temporary = Path(stack.enter_context(TemporaryDirectory(prefix="probe-", dir=config_root)))
                    config_path = temporary / "ssh.conf"
                    writer = object.__new__(CodexSessionManager)
                    writer._write_ssh_config(config_path, profile["alias"], connection_profile["ssh_connection"])
                    connection_profile = {**connection_profile, "ssh_config_path": str(config_path)}
                # Shared gateways can reply slowly. Allow multiple keepalive
                # intervals; the outer probe still enforces its 45-second deadline.
                argv = _ssh_argv(SimpleNamespace(root=profile["source_root"]), connection_profile, executable,
                                 connect_timeout=CONNECT_TIMEOUT, server_alive_interval=15, server_alive_count_max=3)
                if not connection_profile.get("ssh_connection") and profile["import_path"] is not None:
                    if not profile["import_path"].is_file():
                        return self._failure("SSH 配置已不存在，请重新同步。", attempted)
                    argv[1:1] = ["-F", str(profile["import_path"])]
                argv[1:1] = ["-T", "-o", "ControlMaster=no", "-o", "ControlPath=none", "-o", "PermitLocalCommand=no"]
                return self._probe_device(profile, argv, previous, attempted)
        except Exception:
            return self._failure("设备统计暂时不可用，请检查本机连接配置。", attempted, kind="configuration")

    def _retry_pause(self, key):
        # Spread reconnects instead of creating another simultaneous gateway burst.
        return self._stop.wait(1.0 + (int(key[:2], 16) % 21) / 10)

    def _probe_device(self, profile, argv, previous, attempted):
        """Retry only transient failures once; never infer SSH failure from exit alone."""
        for attempt in range(2):
            with self._lock:
                current = self._reconcile_source()
                if self._closed or current["epoch"] != profile["source_epoch"] or not current["valid"]:
                    return self._failure("设备授权或连接已变化，本轮采集已取消。", attempted, kind="cancelled")
            try:
                result = self._runner(argv + ["bash -s"], input=probe_script().encode("utf-8"),
                                      timeout=PROBE_TIMEOUT, output_limit=MAX_OUTPUT)
                stdout = result.stdout if isinstance(result.stdout, bytes) else str(result.stdout or "").encode("utf-8")
                stderr = result.stderr if isinstance(result.stderr, bytes) else str(result.stderr or "").encode("utf-8")
                if len(stdout) + len(stderr) > MAX_OUTPUT:
                    raise _ProbeOutputLimit()
                failure = classify_failure(result.returncode, stdout, stderr) if result.returncode else None
                if failure is None:
                    try:
                        view, sample = parse_telemetry(profile["alias"], stdout.decode("utf-8", "replace"), previous)
                    except Exception:
                        connected = reached(stdout.decode("utf-8", "replace"))
                        return self._failure("无法解析设备统计，当前可用性未知。", attempted,
                                             reachable=True if connected else None, kind="parsing")
                    if view.get("reachable") is False:
                        failure = classify_failure(0, stdout, stderr) or {
                            "message": "设备采集数据无效，本轮可用性待确认。", "reachable": None,
                            "retryable": False, "kind": "parsing"}
                    else:
                        checked_at = _iso(self._clock())
                        return {"view": view, "sample": sample, "observed": self._monotonic(),
                                "attempted": attempted, "updated_at": checked_at, "checked_at": checked_at,
                                "error": bool(view.get("error")) or view.get("verdict") in ("unknown", "down")}
            except subprocess.TimeoutExpired as exc:
                raw = exc.output or b""
                connected = reached(raw.decode("utf-8", "replace") if isinstance(raw, bytes) else str(raw))
                failure = {"message": ("已连接设备，但资源采集超时。" if connected else
                                       "设备采集等待超时，暂时无法确认 SSH 连接状态。"),
                           "reachable": True if connected else None, "retryable": True, "kind": "timeout"}
            except _ProbeOutputLimit:
                return self._failure("设备统计输出超过上限，未采用结果。", attempted, kind="output_limit")
            if attempt == 0 and failure["retryable"]:
                if self._retry_pause(profile["key"]):
                    return self._failure("设备统计已取消。", attempted, kind="cancelled")
                continue
            message = failure["message"]
            if attempt:
                message += " 已自动重试一次。"
            return self._failure(message, attempted, reachable=failure["reachable"], kind=failure["kind"])

    def _failure(self, message, attempted, reachable=None, *, kind=None):
        view = {"reachable": reachable, "verdict": "down" if reachable is False else "unknown", "error": message,
                "accel": _blank_accel(), "node": {}}
        if kind:
            view["error_kind"] = kind
        checked_at = _iso(self._clock())
        return {"view": view, "sample": None, "observed": self._monotonic(),
                "attempted": attempted, "updated_at": checked_at, "checked_at": checked_at, "error": True}

    def _completed(self, key, future, source_epoch):
        with self._lock:
            if self._inflight.get(key) is future:
                self._inflight.pop(key, None)
            self._reconcile_source()
            if self._closed or source_epoch != self._source_epoch or future.cancelled():
                return
            try:
                entry = future.result()
            except Exception:
                entry = self._failure("设备统计已中断，请稍后重试。", self._monotonic())
            previous = self._cache.get(key)
            # A complete probe can still have unknown availability (for example,
            # a vendor omits per-card process ownership). Keep its fresh metrics
            # and timestamp; only failed/incomplete collection retains history.
            if (entry["error"] and not entry["view"].get("collection_complete", False)
                    and previous and (previous["view"].get("accel", {}).get("total")
                                      or previous["view"].get("node"))):
                for field in ("accel", "node", "backend", "backend_label", "supported"):
                    if field in previous["view"]:
                        entry["view"][field] = copy.deepcopy(previous["view"][field])
                entry["observed"] = previous["observed"]
                entry["updated_at"] = previous["updated_at"]
                entry["retained"] = True
            entry["completed"] = self._monotonic()
            self._cache[key] = entry
            for state in self._states.values():
                if key in state["pending"]:
                    state["pending"].discard(key)
                    state["done"] = state["total"] - len(state["pending"])
                    if not state["pending"]:
                        state.update(refreshing=False, updated_at=_iso(self._clock()))
            if len(self._cache) > MAX_HOSTS * 4:
                retained = {row["key"] for state in self._states.values() for row in state["profiles"]}
                for old in sorted(self._cache, key=lambda item: self._cache[item]["attempted"]):
                    if old not in retained and old not in self._inflight:
                        self._cache.pop(old, None)
                    if len(self._cache) <= MAX_HOSTS * 4:
                        break
            self._queue_cache()

    @staticmethod
    def _stop_process(process):
        if process.poll() is None:
            try:
                process.terminate()
                process.wait(timeout=1)
            except subprocess.TimeoutExpired:
                process.kill()
                process.wait(timeout=1)
            except OSError:
                pass

    def _run_probe(self, argv, *, input, timeout, output_limit):
        """Bound memory while reading stdout/stderr, and stop only our SSH process."""
        with self._lock:
            if self._closed:
                raise ValueError("closed")
        process = subprocess.Popen(argv, stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                                   creationflags=subprocess.CREATE_NO_WINDOW if os.name == "nt" else 0)
        with self._lock:
            self._processes.add(process)
            closed = self._closed
        if closed:
            self._stop_process(process)
        output, errors = bytearray(), bytearray()
        byte_lock, overflow = threading.Lock(), threading.Event()
        def read(stream, target):
            try:
                while True:
                    chunk = stream.read(4096)
                    if not chunk:
                        break
                    with byte_lock:
                        remaining = max(0, output_limit - len(output) - len(errors))
                        target.extend(chunk[:remaining])
                        if len(chunk) > remaining:
                            overflow.set()
                            self._stop_process(process)
                            break
            except (OSError, ValueError):
                pass
            finally:
                stream.close()
        readers = [threading.Thread(target=read, args=(process.stdout, output), daemon=True),
                   threading.Thread(target=read, args=(process.stderr, errors), daemon=True)]
        for reader in readers:
            reader.start()
        def write():
            try:
                process.stdin.write(input)
            except (BrokenPipeError, OSError):
                pass
            finally:
                try:
                    process.stdin.close()
                except OSError:
                    pass
        writer = threading.Thread(target=write, daemon=True)
        writer.start()
        try:
            process.wait(timeout=timeout)
            for reader in readers:
                reader.join(timeout=2)
            if overflow.is_set():
                raise _ProbeOutputLimit("Probe output limit exceeded")
            return subprocess.CompletedProcess(argv, process.returncode, bytes(output), bytes(errors))
        except subprocess.TimeoutExpired:
            self._stop_process(process)
            for reader in readers:
                reader.join(timeout=2)
            # Preserve only bounded output so the caller can identify whether the
            # target shell was reached before its sampling command timed out.
            raise subprocess.TimeoutExpired(argv, timeout, output=bytes(output), stderr=bytes(errors)) from None
        finally:
            with self._lock:
                self._processes.discard(process)
            writer.join(timeout=1)

    def close(self):
        with self._lock:
            if self._closed:
                return
            self._reconcile_source()
            records = self._cache_records() if self._disk_cache is not None else None
            self._closed = True
            self._stop.set()
            processes = list(self._processes)
            for state in self._states.values():
                state.update(refreshing=False, pending=set())
        for process in processes:
            self._stop_process(process)
        self._metadata.shutdown(wait=False, cancel_futures=True)
        self._workers.shutdown(wait=False, cancel_futures=True)
        if self._cache_writer is not None:
            self._cache_writer.shutdown(wait=False, cancel_futures=True)
        if self._disk_cache is not None:
            with self._cache_guard:
                try:
                    self._disk_cache.save(records)
                except Exception:
                    pass
