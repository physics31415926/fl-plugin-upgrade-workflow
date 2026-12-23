import { useEffect, useRef, useState } from "react";
import { appUrl, errorMessage, taskPolicy } from "./project-model.mjs";

const emptyCap = {
  read_only: true,
  sessions: false,
  adaptation_tasks: false,
  refresh: false,
};
async function request(url, options = {}) {
  const res = await fetch(url, {
    cache: "no-store",
    credentials: "same-origin",
    ...options,
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok)
    throw Error(errorMessage(data.error) || "接口返回 " + res.status);
  return data;
}
function post(body) {
  return {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
  };
}
function updateURL(branch) {
  const u = new URL(location.href);
  u.searchParams.set("branch", branch);
  history.replaceState(null, "", u);
}
export function useDashboard(page) {
  const [query] = useState(() => new URLSearchParams(location.search)),
    requested = query.get("branch"),
    pinned = page === "index" ? query.get("project") : page;
  const [project, setProject] = useState(pinned),
    [cap, setCap] = useState(emptyCap),
    [ready, setReady] = useState(false),
    [branch, setBranch] = useState(requested || "0.4.0-dev");
  const [snapshot, setSnapshot] = useState(null),
    [options, setOptions] = useState([branch]),
    [notice, setNotice] = useState(""),
    [feedback, setFeedback] = useState(""),
    [busy, setBusy] = useState(false),
    [stamp, setStamp] = useState("");
  const [tasks, setTasks] = useState({}),
    [taskError, setTaskError] = useState(""),
    [devices, setDevices] = useState(null);
  const controller = useRef(null);
  useEffect(() => {
    const abort = new AbortController();
    (async () => {
      try {
        const data = await request(appUrl("api/capabilities", pinned), {
          signal: abort.signal,
        });
        if (abort.signal.aborted) return;
        setCap(data);
        if (data.multi_project) setProject(pinned || data.project_id);
        if (!requested && data.default_branch) {
          setBranch(data.default_branch);
          setOptions([data.default_branch]);
        }
        if (data.project_label || data.label)
          document.title =
            "分支适配监控 · " + (data.project_label || data.label);
      } catch {
        /* Unavailable capabilities: display status, never assume write access. */
      } finally {
        if (!abort.signal.aborted) setReady(true);
      }
    })();
    return () => abort.abort();
  }, [pinned, requested]);
  // One controller per selected branch. No outstanding request may update another branch.
  useEffect(() => {
    if (!ready) return;
    const abort = new AbortController(),
      signal = abort.signal;
    let branchPending = false,
      tasksPending = false,
      last = null;
    const url = (path) => appUrl(path, project),
      alive = () => !signal.aborted,
      sessionsEnabled = cap.sessions === true && !cap.read_only,
      native = cap.adaptation_tasks === true;
    let policyMap = {};
    async function loadTasks() {
      if (tasksPending || (!sessionsEnabled && !native) || !alive()) return;
      tasksPending = true;
      try {
        const outcomes = await Promise.allSettled([
          sessionsEnabled
            ? request(url("api/codex-sessions?view=cards"), { signal }).then(cards => {
                if (!alive()) return;
                policyMap = cards.backend_task_policies || {};
                setTasks(prior => ({...prior, sessions: cards.sessions || [], profiles: cards.machine_profiles || [], policies: policyMap}));
              })
            : null,
          native ? request(url("api/adaptation-tasks"), { signal }).then(observed => {
            if (alive()) setTasks(prior => ({...prior, observed: observed.tasks || []}));
          }) : null,
        ]);
        if (alive()) {
          const failure = outcomes.find(item => item.status === "rejected");
          setTaskError(failure ? "读取任务失败：" + failure.reason.message : "");
        }
      } catch (e) {
        if (alive()) setTaskError("读取任务失败：" + e.message);
      } finally {
        tasksPending = false;
      }
    }
    async function loadBranch(remote = false) {
      if (branchPending || !alive() || (remote && cap.refresh === false))
        return;
      branchPending = true;
      if (remote) {
        setBusy(true);
        setFeedback("正在采集最新 PR、CI 和验收结果…");
      }
      try {
        let data = remote
          ? await request(url("api/branch-refresh"), {
              ...post({ branch }),
              signal,
            })
          : await request(
              url("api/branch-status?branch=" + encodeURIComponent(branch)),
              { signal },
            );
        if (!alive()) return;
        if (data.branch && data.branch !== branch)
          throw Error("返回的分支与所选分支不一致，请重试");
        if (data.collection?.has_snapshot === false && last)
          data = {
            ...last,
            collection: {
              ...data.collection,
              has_snapshot: true,
              cached: true,
              stale: true,
            },
          };
        if (data.collection?.has_snapshot !== false) last = data;
        const errors = [
          ...(data.errors || []),
          data.collection?.error,
          ...(data.case_discovery?.warnings || []).map(
            (w) =>
              "逐项场景来源提示（不影响 PR 验收记录）：" +
              (w.detail || w.source || w.model || "待核对"),
          ),
        ].filter(Boolean);
        setNotice(errors.map(errorMessage).join("\n"));
        setSnapshot(data);
        const time = new Date().toLocaleTimeString("zh-CN", { hour12: false });
        setFeedback(remote && !data.collection ? "已刷新 · " + time : "");
        setStamp("页面更新 " + time);
        setOptions((prev) => [
          ...new Set([
            branch,
            ...(data.collection?.has_snapshot === false ? prev : []),
            ...(data.branches || []),
          ]),
        ]);
        updateURL(branch);
      } catch (e) {
        if (alive()) {
          setNotice(
            (remote ? "读取最新状态失败：" : "无法读取分支状态：") +
              e.message +
              (last ? "；保留此分支上次采集结果。" : ""),
          );
          if (remote) setFeedback("刷新未完成，可重试");
        }
      } finally {
        branchPending = false;
        if (alive()) setBusy(false);
      }
    }
    async function taskPost(s, action, body = {}) {
      if (!sessionsEnabled || !alive()) throw Error("当前看板不允许任务操作。");
      if (
        ["start", "message"].includes(action) &&
        taskPolicy(policyMap, s.backend, s.branch, s).mode === "monitor"
      )
        throw Error("已有 PR · 仅监控，无法启动或发送适配指令。");
      await request(
        url("api/codex-sessions/" + encodeURIComponent(s.id) + "/" + action),
        { ...post(body), signal },
      );
      if (alive()) {
        setTaskError("");
        await loadTasks();
      }
    }
    controller.current = { refresh: () => loadBranch(true), taskPost, abort };
    loadBranch();
    if (!document.hidden) loadTasks();
    const onVisible = () => {
      if (!document.hidden) {
        loadBranch();
        loadTasks();
      }
    };
    document.addEventListener("visibilitychange", onVisible);
    const pulse = setInterval(() => {
        if (!document.hidden) loadBranch();
      }, 15000),
      taskPulse =
        sessionsEnabled || native
          ? setInterval(() => {
              if (!document.hidden) loadTasks();
            }, 3000)
          : null;
    return () => {
      abort.abort();
      controller.current = null;
      clearInterval(pulse);
      clearInterval(taskPulse);
      document.removeEventListener("visibilitychange", onVisible);
    };
  }, [ready, project, cap, branch]);
  async function loadDevices(signal) {
    try {
      const d = await request(appUrl("api/devices", project), { signal });
      if (!signal?.aborted) setDevices(d.devices || d.profiles || []);
    } catch {
      /* Keep the last device list on failure. */
    }
  }
  useEffect(() => {
    if (!ready || page !== "index") return;
    const a = new AbortController();
    loadDevices(a.signal);
    return () => a.abort();
  }, [ready, project, page]);
  function selectBranch(value) {
    controller.current?.abort.abort();
    setSnapshot(null);
    setTasks({});
    setNotice("");
    setTaskError("");
    setStamp("");
    setFeedback("");
    setBusy(false);
    updateURL(value);
    setBranch(value);
  }
  return {
    cap,
    ready,
    project,
    branch,
    selectBranch,
    options,
    snapshot,
    notice,
    feedback,
    busy,
    stamp,
    tasks,
    taskError,
    setTaskError,
    devices,
    loadDevices,
    refresh: () => controller.current?.refresh(),
    taskPost: (...args) => controller.current.taskPost(...args),
  };
}
