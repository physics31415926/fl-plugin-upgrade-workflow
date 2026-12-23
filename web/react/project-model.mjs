export const backendOrder = (a, b) =>
  (a.id !== "cuda") - (b.id !== "cuda") ||
  String(a.label || a.id).localeCompare(String(b.label || b.id), "en", {
    sensitivity: "base",
  });

export const labels = {
  merged: "已合入",
  open: "打开",
  draft: "草稿",
  closed: "已关闭",
  pending: "待合入",
  unknown: "未知",
  passed: "通过",
  recorded_pass: "通过 · 验收记录",
  failed: "失败",
  running: "运行中",
  missing: "无证据",
  stale: "证据过期",
  partial: "部分通过",
  cancelled: "已取消",
  skipped: "跳过",
  reference: "PR 记录",
};
export const scenarioLabels = {
  text_single: "长文本单请求",
  text_concurrent_8: "文本并发 8 请求",
  image_single: "图片单请求",
  image_concurrent_8: "图片并发 8 请求",
  mixed_concurrent_8: "图文混合并发 8 请求",
};
export const reasonLabels = {
  "No evidence manifest": "尚无运行清单",
  "Case JSON is missing": "缺少场景结果 JSON",
  "All requests passed": "所有请求通过",
  "One or more requests or summary checks failed": "请求或汇总检查失败",
  "Case JSON is invalid": "场景结果 JSON 无效",
  "Incomplete case result": "场景结果不完整",
};
export const reasonText = (value) => {
  if (!value) return "—";
  if (String(value).startsWith("Evidence belongs to "))
    return "证据属于旧提交 " + String(value).slice(20);
  return reasonLabels[value] || value;
};
export const safe = (value) =>
  value == null || value === "" ? "—" : String(value);
export const shortSha = (value) => (value ? String(value).slice(0, 10) : "—");
export function errorMessage(value) {
  if (value == null || value === "") return "";
  const message =
    typeof value === "string"
      ? value
      : typeof value.message === "string"
        ? value.message
        : "";
  if (
    value.codexErrorInfo === "serverOverloaded" ||
    value.code === "serverOverloaded" ||
    /selected model is at capacity|server overloaded/i.test(message)
  )
    return "模型服务暂忙，可稍后在原任务重试；此提示不代表硬件或 Gate 验收失败。";
  const text = message.trim();
  return text
    ? text.slice(0, 800) + (text.length > 800 ? "…" : "")
    : "本轮发生异常，请查看最近消息并在原任务继续处理。";
}
export function reportedProvenance(session) {
  const report = session.reported_provenance;
  if (
    !report ||
    report.source !== "agent_report" ||
    typeof report.branch !== "string" ||
    report.branch !== session.branch
  )
    return null;
  if (
    typeof report.candidate_commit !== "string" ||
    !/^[0-9a-f]{40}$/i.test(report.candidate_commit)
  )
    return null;
  const workspace = report.remote_task_workspace;
  if (
    typeof workspace !== "string" ||
    workspace.length < 2 ||
    workspace.length > 2048 ||
    !workspace.startsWith("/") ||
    workspace.startsWith("//") ||
    /[\\\u0000-\u001f\u007f]/.test(workspace) ||
    workspace.split("/").includes("..")
  )
    return null;
  const observed = report.observed_at;
  if (
    typeof observed !== "string" ||
    observed.length > 80 ||
    !/^\d{4}-(0[1-9]|1[0-2])-(0[1-9]|[12]\d|3[01])T([01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d{1,9})?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/.test(
      observed,
    ) ||
    !Number.isFinite(Date.parse(observed))
  )
    return null;
  const [year, month, day] = observed.slice(0, 10).split("-").map(Number);
  if (day > new Date(Date.UTC(year, month, 0)).getUTCDate()) return null;
  const paths = Array.isArray(report.evidence_paths)
      ? report.evidence_paths
      : [],
    evidence = [];
  for (const item of paths.slice(0, 12)) {
    const path = item?.path;
    if (
      typeof path !== "string" ||
      !path ||
      path.length > 512 ||
      /^[\\/]|[:\u0000-\u001f\u007f]/.test(path) ||
      path.split(/[\\/]/).some((part) => part === ".." || part === "")
    )
      continue;
    const sha =
      typeof item.sha256 === "string" && /^[0-9a-f]{64}$/i.test(item.sha256)
        ? item.sha256.toLowerCase()
        : null;
    evidence.push(path + (sha ? " · 上报 SHA256 " + sha : ""));
  }
  if (paths.length > 12)
    evidence.push("仅显示前 12 条上报条目中的有效相对路径。");
  return {
    candidate_commit: report.candidate_commit.toLowerCase(),
    remote_task_workspace: workspace,
    observed_at: observed,
    evidence_text: evidence.join("\n") || "未上报有效的相对证据路径",
  };
}

export const isPassed = (status) =>
  status === "passed" || status === "recorded_pass";
export const normalized = (value) => {
  const name = String(value || "unknown").toLowerCase();
  if (name === "success") return "passed";
  if (name === "failure" || name === "error") return "failed";
  if (name === "queued" || name === "in_progress") return "running";
  if (name === "not_run" || name === "no_evidence") return "missing";
  return Object.prototype.hasOwnProperty.call(labels, name) ? name : "unknown";
};
export function prStatusText(pr, integrationStatus) {
  const state = String(pr.state || "").toLowerCase();
  if (pr.merged === true || state === "merged") return "已合入";
  if (state === "closed") return "已关闭";
  if (state === "open") return pr.draft ? "草稿" : "打开";
  if (["merged", "closed", "draft", "open"].includes(integrationStatus))
    return labels[integrationStatus];
  return "状态未知";
}
export function integrationText(status) {
  if (status === "merged") return "已合入";
  if (status === "closed") return "已关闭 · 未合入";
  if (status === "open" || status === "draft" || status === "pending")
    return "未合入";
  return "未知";
}

export const dateText = (value) => {
  if (!value) return "—";
  const date = new Date(value);
  return Number.isNaN(date.getTime())
    ? String(value)
    : date.toLocaleString("zh-CN", { hour12: false });
};

export function approvalDecisions(params, monitor = false) {
  const available = Array.isArray(params.availableDecisions)
    ? params.availableDecisions
    : ["accept", "decline", "cancel"];
  return [
    ...new Set(
      available.filter(
        (value) =>
          typeof value === "string" &&
          ["accept", "decline", "cancel"].includes(value) &&
          (!monitor || value !== "accept"),
      ),
    ),
  ];
}
export function decisionLabel(decision) {
  return {
    accept: "允许本次操作",
    decline: "拒绝本次操作",
    cancel: "拒绝并结束本轮",
  }[decision];
}
export function githubPrUrl(url) {
  try {
    const u = new URL(url);
    if (
      u.protocol === "https:" &&
      u.hostname === "github.com" &&
      !u.username &&
      !u.password &&
      /^\/[^/]+\/[^/]+\/pull\/\d+\/?$/.test(u.pathname)
    )
      return u.href;
  } catch {
    /* Not a PR URL. */
  }
  return null;
}
export function appUrl(path, project, base = location.href) {
  const url = new URL(path.replace(/^\/+/, ""), base);
  if (project) url.searchParams.set("project", project);
  return url.href;
}
export function safeUrl(value, base = location.href) {
  if (!value) return null;
  try {
    const u = new URL(value, base);
    return ["https:", "http:"].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}
export function acceptanceUrl(result, readOnly, project, base = location.href) {
  if (!readOnly && result.archive_available && result.archive_url) {
    try {
      const u = new URL(appUrl(result.archive_url, project, base));
      if (
        u.origin === new URL(base).origin &&
        !u.username &&
        !u.password &&
        u.pathname.endsWith("/api/acceptance-record")
      )
        return u.href;
    } catch {
      /* Use the validated PR link. */
    }
  }
  return githubPrUrl(result.pr_url);
}
export function taskPolicy(policies, backend, branch, session) {
  const policy = session?.task_policy || policies[backend];
  return policy?.branch === branch && policy.mode === "monitor"
    ? policy
    : { mode: "adapt" };
}

export function effectiveCi(backend, head) {
  const ci = backend.ci || {};
  const status = normalized(ci.status);
  if (
    status === "passed" &&
    ci.scope === "branch" &&
    ci.commit &&
    head &&
    ci.commit !== head
  )
    return "stale";
  return status;
}
export function hasAcceptanceRecord(backend) {
  return (
    Array.isArray(backend.acceptance_records) &&
    backend.acceptance_records.some((record) =>
      ["passed", "partial"].includes(record?.status),
    )
  );
}
export function rawGateStatus(backend, head) {
  const gate = backend.gate || {},
    status = normalized(gate.status);
  if (
    isPassed(status) &&
    !gate.tree_matches_head &&
    backend.integration?.status === "merged" &&
    gate.latest_commit &&
    head &&
    gate.latest_commit !== head
  )
    return "stale";
  return status;
}
export function effectiveGate(backend, head) {
  const primary = backend.acceptance;
  if (
    primary &&
    [
      "passed",
      "partial",
      "failed",
      "pending",
      "missing",
      "reference",
      "unknown",
    ].includes(primary.status)
  )
    return primary.status;
  if (hasAcceptanceRecord(backend)) return "passed";
  return rawGateStatus(backend, head);
}
export function acceptanceResult(backend, head) {
  const primary = backend.acceptance;
  if (
    primary &&
    [
      "passed",
      "partial",
      "failed",
      "pending",
      "missing",
      "reference",
      "unknown",
    ].includes(primary.status)
  )
    return primary;
  const record = (backend.acceptance_records || []).find((item) =>
    ["passed", "partial"].includes(item?.status),
  );
  if (record)
    return {
      ...record,
      status: "passed",
      source: "local_record",
      summary: [record.summary, record.scope].filter(Boolean).join(" · "),
    };
  return {
    status: rawGateStatus(backend, head),
    source: "current_gate",
    summary: backend.gate?.detail || "尚无逐项验收结果",
    pr_number: backend.pr?.number,
    pr_url: backend.pr?.url,
  };
}
export function acceptanceText(status) {
  return (
    {
      passed: "通过",
      recorded_pass: "通过 · 验收记录",
      partial: "部分通过",
      failed: "未通过",
      pending: "待验收",
      missing: "暂无结果",
      reference: "PR 记录",
      unknown: "待确认",
      stale: "证据过期",
    }[status] || "待确认"
  );
}
export function acceptanceSource(result) {
  return (
    {
      pr_description: "PR 测试说明",
      local_record: "本地验收记录",
      current_gate: "逐项 Gate",
      pr_reference: "PR 记录",
    }[result.source] || "验收记录"
  );
}

export function collectionMessage(data) {
  const state = data.collection;
  if (!state) return "每 15 秒自动更新 · 可手动刷新最新状态";
  if (state.has_snapshot === false)
    return state.error
      ? "首次采集未完成，可重试"
      : "首次采集中，完成后自动显示适配进展…";
  if (state.refreshing) return "显示上次采集结果 · 后台更新中";
  if (state.error) return "后台更新未完成 · 保留上次采集结果";
  if (state.stale) return "显示上次采集结果 · 等待后台更新";
  return state.cached
    ? "已显示缓存结果 · 每 15 秒读取"
    : "每 15 秒自动更新 · 可手动刷新最新状态";
}

export function expectedRows(data, backend) {
  const cases = Array.isArray(data.cases) ? data.cases : [];
  const results = Array.isArray(backend.results) ? backend.results : [];
  const models = Array.isArray(data.models) ? data.models : [];
  const modes = Array.isArray(data.modes) ? data.modes : [];
  const groups = [];
  for (const model of models) {
    for (const mode of modes) {
      const rows = cases
        .filter(
          (descriptor) =>
            (!descriptor.model || descriptor.model === model) &&
            (!descriptor.mode || descriptor.mode === mode) &&
            (!Array.isArray(descriptor.models) ||
              descriptor.models.includes(model)) &&
            (!Array.isArray(descriptor.modes) ||
              descriptor.modes.includes(mode)),
        )
        .map((descriptor) => {
          const result = results.find(
            (r) =>
              r.model === model &&
              r.mode === mode &&
              r.scenario === descriptor.scenario,
          );
          return { descriptor, result: result || null };
        });
      groups.push({ model, mode, rows });
    }
  }
  return groups;
}

export const taskLabels = {
  prepared: "待启动",
  starting: "连接并启动中",
  running: "执行中",
  waiting_input: "等待回答",
  waiting_approval: "等待授权",
  interrupting: "正在中断",
  interrupted: "已中断",
  completed: "本轮结束",
  failed: "本轮异常",
  disconnected: "连接中断",
};
export function sessionProgress(session) {
  return typeof session.progress_summary === "string" &&
    session.progress_summary.trim()
    ? session.progress_summary.trim()
    : session.last_agent_message || "";
}
export function latestSessionMessage(session) {
  const latest =
    typeof session.last_agent_message === "string"
      ? session.last_agent_message.trim()
      : "";
  return latest && latest !== sessionProgress(session).trim() ? latest : "";
}
export function planMeta(session) {
  const source = { artifact: "进度记录", notification: "实时计划" }[
    session.plan_source
  ];
  return source
    ? "计划来源：" +
        source +
        (session.plan_updated_at
          ? " · 更新 " + dateText(session.plan_updated_at)
          : " · 更新时间未知")
    : "";
}
export function progressWarningText(session) {
  if (!session.progress_warning) return "";
  const reasons = {
    artifact_too_large: "记录超过 64 KiB 读取上限",
    artifact_unavailable: "记录暂时无法读取",
    artifact_changed: "读取时记录发生变化",
    artifact_invalid: "记录格式或任务标识无法校验",
    artifact_unsafe_path: "记录位置无法校验",
  };
  const prior = session.plan_source || session.progress_summary;
  return (
    "最新进度未载入，" +
    (prior ? "显示上次有效记录" : "等待有效进度记录") +
    "。" +
    (reasons[session.progress_warning.code] || "记录无法校验") +
    "；记录恢复有效后会自动更新。"
  );
}
export function planStepText(status, monitor = false) {
  const labels = monitor
    ? {
        pending: "待执行（历史记录）",
        in_progress: "未完成（历史记录）",
        completed: "已结束（历史记录）",
      }
    : { pending: "待执行", in_progress: "进行中", completed: "已完成" };
  return labels[status] || (monitor ? "待确认（历史记录）" : "待确认");
}
export const activeTasks = new Set([
  "starting",
  "running",
  "waiting_input",
  "waiting_approval",
  "interrupting",
]);
export const machineLabels = {
  cuda: "NVIDIA / 英伟达",
  ascend: "Ascend / 昇腾",
  metax: "MetaX / 沐曦",
  corex: "iluvatar / 天数智芯",
  hygon: "Hygon / 海光",
  musa: "Moore Threads / 摩尔线程",
  enflame: "Enflame / 燧原",
  kunlunxin: "Kunlunxin / 昆仑芯",
  thead: "T-Head / 平头哥",
  tsingmicro: "Tsingmicro / 清微",
  sunrise: "Sunrise / 曦望",
};

export function machineHealth(profile) {
  const full = profile.last_check,
    connection = profile.last_connection_check,
    time = (record) => {
      const value = Date.parse(record?.checked_at);
      return Number.isNaN(value) ? -Infinity : value;
    };
  const candidates = [connection, full].filter(
    (record) =>
      record &&
      Array.isArray(record.checks) &&
      record.checks.some((check) => check.name === "ssh"),
  );
  const latest = candidates.reduce(
      (best, record) => (!best || time(record) > time(best) ? record : best),
      null,
    ),
    check = latest?.checks.find((item) => item.name === "ssh");
  const ssh = {
    status: "unknown",
    label: "SSH 未检查",
    at: latest?.checked_at,
    detail: check?.detail || errorMessage(latest?.error) || "",
  };
  if (check?.status === "passed") {
    ssh.status = time(latest) === -Infinity ? "unknown" : "passed";
    ssh.label =
      ssh.status === "passed" ? "SSH 可连接" : "SSH 曾连接 · 时间未知";
  } else if (check?.status === "failed" || check?.status === "blocked") {
    ssh.status = "failed";
    ssh.label = "SSH 连接失败";
  }
  const environment = {
    status: "unknown",
    label: "环境未预检",
    at: full?.checked_at,
    detail: errorMessage(full?.error) || "",
  };
  if ((profile.role || "compute") !== "compute") {
    environment.label = "不用于 backend 验收";
    environment.at = null;
  } else if (!machineLabels[profile.backend] || !profile.remote_workspace) {
    environment.label = "环境待配置";
    environment.detail = [
      !machineLabels[profile.backend] ? "待确认 backend" : "",
      !profile.remote_workspace ? "待填写远端项目目录" : "",
    ]
      .filter(Boolean)
      .join("；");
  } else if (full) {
    const superseded =
        ssh.status === "failed" &&
        latest !== full &&
        time(latest) >= time(full),
      changed =
        full.remote?.workspace &&
        full.remote.workspace !== profile.remote_workspace;
    if (superseded || changed) {
      environment.status = "stale";
      environment.label = "环境需重检";
      environment.detail = superseded
        ? "完整预检之后 SSH 检查失败，请重新确认验证环境。"
        : "远端项目目录已改变，请重新进行完整预检。";
    } else if (full.ok === true) {
      environment.status = time(full) === -Infinity ? "stale" : "passed";
      environment.label =
        environment.status === "passed"
          ? "环境预检通过"
          : "预检时间未知 · 需重检";
      environment.detail = (full.checks || [])
        .filter((item) => item.status === "warning")
        .map((item) => item.detail)
        .join("；");
    } else if (full.ok === false) {
      environment.status = "failed";
      environment.label = "环境预检失败";
      environment.detail =
        errorMessage(full.error) ||
        (full.checks || [])
          .filter(
            (item) => item.status === "failed" || item.status === "blocked",
          )
          .map((item) => item.detail)
          .join("；");
    }
  }
  return { ssh, environment };
}

export function isActiveTask(task) {
  return (
    !!task &&
    !task.historical &&
    [
      "prepared",
      "starting",
      "running",
      "waiting_approval",
      "waiting_input",
      "interrupting",
    ].includes(task.status)
  );
}
