import React, { useEffect, useState } from "react";
import { createRoot } from "react-dom/client";
import { CaseSourceNote } from './case-source-note.jsx';
import {
  AcceptanceDialog,
  BackendCard,
  Badge,
  Link,
} from "./project-backends.jsx";
import { TaskPanel } from "./project-tasks.jsx";
import { useDashboard } from "./project-data.jsx";
import * as M from "./project-model.mjs";

const local = (path) => new URL(path.replace(/^\/+/, ""), location.href).href;
function DeviceHero({ home, devices, onRefresh }) {
  const labels = {
    cuda: "CUDA",
    ascend: "Ascend",
    metax: "MetaX",
    musa: "MUSA",
    hpu: "HPU",
    cpu: "CPU",
    rocm: "ROCm",
    cambricon: "Cambricon",
  };
  return (
    <section id="device-hero" hidden={!home} style={{ marginBottom: 24 }}>
      <div
        style={{
          display: "flex",
          justifyContent: "space-between",
          alignItems: "center",
          flexWrap: "wrap",
          gap: 10,
          marginBottom: 14,
        }}
      >
        <div>
          <h2 style={{ margin: 0, fontSize: 18, fontWeight: 700 }}>设备状态</h2>
          <p style={{ margin: "4px 0 0", fontSize: 13, color: "var(--muted)" }}>
            当前可用的验证设备；点击"刷新"同步最新信息。
          </p>
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
          <button
            id="home-refresh-devices"
            className="button"
            type="button"
            onClick={onRefresh}
          >
            刷新设备
          </button>
          <a
            href={local("devices")}
            style={{ fontSize: 13, color: "var(--accent)" }}
          >
            完整设备页 →
          </a>
        </div>
      </div>
      <div
        id="home-device-grid"
        style={{
          display: "grid",
          gridTemplateColumns: "repeat(auto-fill,minmax(260px,1fr))",
          gap: 12,
        }}
      >
        {devices &&
          (!devices.length ? (
            <div
              style={{
                border: "1px dashed #e1e8f0",
                borderRadius: 10,
                padding: "28px 24px",
                textAlign: "center",
                color: "var(--muted)",
                gridColumn: "1/-1",
              }}
            >
              <strong
                style={{
                  display: "block",
                  color: "var(--ink)",
                  fontSize: 14,
                  marginBottom: 4,
                }}
              >
                暂无设备记录
              </strong>
              前往设备页同步 SSH 配置或刷新采集。
            </div>
          ) : (
            devices.map((d, i) => (
              <div
                key={d.id || i}
                style={{
                  background: "var(--panel)",
                  border: "1px solid var(--line)",
                  borderRadius: 10,
                  padding: "14px 16px",
                  boxShadow: "0 2px 10px rgba(25,45,76,.07)",
                }}
              >
                <div
                  style={{
                    fontSize: 13,
                    fontWeight: 650,
                    marginBottom: 5,
                    overflowWrap: "anywhere",
                  }}
                >
                  {d.label || d.ssh_alias || d.id || "未知"}
                </div>
                <div
                  style={{
                    display: "flex",
                    flexWrap: "wrap",
                    gap: 5,
                    alignItems: "center",
                    fontSize: 11,
                    color: "var(--muted)",
                    marginBottom: 8,
                  }}
                >
                  {[labels[d.backend] || d.backend, d.role, d.host]
                    .filter(Boolean)
                    .map((t, j) => (
                      <span key={j}>{t}</span>
                    ))}
                </div>
                <span
                  className={
                    "stamp " +
                    (d.available === false
                      ? "failed"
                      : d.available === true
                        ? "passed"
                        : "idle")
                  }
                  style={{ fontSize: 10, padding: "2px 7px", borderRadius: 99 }}
                >
                  {d.available === false
                    ? "不可用"
                    : d.available === true
                      ? "可用"
                      : "未知"}
                </span>
              </div>
            ))
          ))}
      </div>
    </section>
  );
}
function Hero({ view, rows, valid }) {
  const {
      snapshot: data,
      cap,
      branch,
      busy,
      refresh,
      options,
      selectBranch,
    } = view,
    integrated = rows.filter((b) => b.integration?.status === "merged"),
    outcomes = integrated.map((b) => M.effectiveCi(b, data.head)),
    passed = outcomes.filter((s) => s === "passed").length;
  const status = !outcomes.length
    ? "missing"
    : outcomes.includes("failed")
      ? "failed"
      : outcomes.every((s) => s === "passed")
        ? "passed"
        : outcomes.includes("running")
          ? "running"
          : passed
            ? "partial"
            : "unknown";
  const collecting = data?.collection?.has_snapshot === false,
    version = valid
      ? data.upstream_version || data.vllm_version || "版本未识别"
      : collecting
        ? data.collection.error
          ? "等待采集"
          : "采集中…"
        : view.notice
          ? "版本未识别"
          : "读取中…";
  return (
    <section className="hero" aria-labelledby="page-title">
      <div className="hero-content">
        <div>
          <div className="eyebrow">分支适配进展</div>
          <h1 id="page-title">{branch}</h1>
          <p>
            查看各 backend 的代码合入、CI 和验收结果，展开可查看 PR
            测试说明与本地明细。
          </p>
        </div>
        <div className="hero-actions">
          <div>
            <label className="field-label" htmlFor="branch-select">
              目标分支
            </label>
            <select
              id="branch-select"
              aria-label="目标分支"
              disabled={busy}
              value={branch}
              onChange={(e) => selectBranch(e.target.value)}
            >
              {options.map((b) => (
                <option key={b} value={b}>
                  {b}
                </option>
              ))}
            </select>
          </div>
          <button
            className="button"
            id="refresh-remote"
            type="button"
            title="读取一次最新 Git 分支、PR、CI 和验收结果，并更新本页"
            hidden={cap.refresh === false}
            disabled={busy}
            aria-busy={busy}
            onClick={refresh}
          >
            {busy ? "刷新中…" : "刷新状态"}
          </button>
        </div>
      </div>
      <div className="hero-meta">
        <span>
          Ref{" "}
          <strong id="branch-ref" className="mono">
            {valid ? M.safe(data.branch_ref) : branch}
          </strong>
        </span>
        <span>
          HEAD{" "}
          <strong id="head" className="mono" title={data?.head || ""}>
            {M.shortSha(data?.head)}
          </strong>
        </span>
        <span>
          <span id="engine-name">
            {{ sglang: "SGLang", vllm: "vLLM" }[data?.engine] ||
              data?.engine ||
              (data ? "Monitor" : "vLLM")}
          </span>{" "}
          <strong
            id="vllm-version"
            title="升级目标版本来自所选分支 pyproject.toml 的依赖声明"
          >
            {version}
          </strong>
        </span>
        <span>
          <span id="adaptation-ci-label">
            {integrated.length === 1
              ? (integrated[0].label || integrated[0].id) + " 适配 CI"
              : "已合入平台适配 CI"}
          </span>{" "}
          <strong
            id="adaptation-ci"
            title={
              valid
                ? integrated.length
                  ? integrated
                      .map(
                        (b, i) =>
                          (b.label || b.id) + ": " + M.labels[outcomes[i]],
                      )
                      .join("；")
                  : "尚无已合入平台的适配 CI"
                : ""
            }
          >
            {valid ? (
              <>
                <Badge status={status} /> {passed}/{integrated.length}
              </>
            ) : (
              "—"
            )}
          </strong>{" "}
          <Link
            id="adaptation-ci-link"
            href={integrated.length === 1 && integrated[0].ci?.url}
          >
            查看验收运行 ↗
          </Link>
        </span>
        <span>
          采集于{" "}
          <strong id="observed-at">
            {collecting ? "尚无历史采集结果" : M.dateText(data?.observed_at)}
          </strong>
        </span>
        <span id="access-mode" hidden={!view.ready || !cap.read_only}>
          局域网只读
        </span>
      </div>
    </section>
  );
}
function Summary({ rows, head, valid }) {
  const passed = rows.reduce(
      (a, b) =>
        a +
        (M.rawGateStatus(b, head) === "stale"
          ? 0
          : Math.max(0, Number(b.gate?.passed) || 0)),
      0,
    ),
    total = rows.reduce(
      (a, b) => a + Math.max(0, Number(b.gate?.total) || 0),
      0,
    ),
    stats = [
      [
        "merged-count",
        "已合入 backend",
        "代码合入目标分支",
        rows.filter((b) => b.integration?.status === "merged").length,
        rows.length,
      ],
      [
        "ci-count",
        "适配 CI 通过",
        "验收提交或候选 PR，见明细",
        rows.filter((b) => M.effectiveCi(b, head) === "passed").length,
        rows.length,
      ],
      [
        "gate-count",
        "验收通过",
        "PR 测试说明、本地记录或逐项结果",
        rows.filter((b) => M.isPassed(M.effectiveGate(b, head))).length,
        rows.length,
      ],
      ["case-count", "逐项场景覆盖", "目标分支上的场景", passed, total],
    ];
  return (
    <div className="summary" aria-label="分支概览">
      {stats.map(([id, label, note, a, b]) => (
        <div className="stat" key={id}>
          <span className="stat-label">{label}</span>
          <strong className="stat-value" id={id}>
            {valid ? a + " / " + b : "—"}
          </strong>
          <div className="stat-note">{note}</div>
        </div>
      ))}
    </div>
  );
}
function Dashboard({ page }) {
  const v = useDashboard(page),
    { snapshot: data, cap, branch, project, tasks } = v,
    home = page === "index",
    valid = !!data && data.collection?.has_snapshot !== false,
    rows = valid ? [...(data.backends || [])].sort(M.backendOrder) : [],
    ci = data?.branch_ci || {},
    [modal, open] = useState(null);
  useEffect(() => {
    if (!home) window.initTopbarActions?.();
  }, [home]);
  const hrefNav = (path) =>
    path === "/" ? new URL("./", location.href).href : local(path);
  return (
    <div className="shell">
      <header className="topbar">
        <div className="brand">
          <span className="mark" aria-hidden="true">
            FL
          </span>
          <span>Plugin-Workflow</span>
        </div>
        {!home && (
          <div style={{ display: "flex", gap: 8, alignItems: "center" }}>
            <button type="button" className="tb-btn" id="fs-settings-open">
              FlagScale 设置
            </button>
            <button type="button" className="tb-btn" id="check-update">
              检查更新
            </button>
          </div>
        )}
      </header>
      {!home && (
        <div
          id="update-info"
          className="notice"
          role="status"
          hidden
          style={{ margin: "12px 0 0" }}
        />
      )}
      <nav className="sitenav" aria-label="全站导航">
        {[
          ["/", "设备"],
          ["/sessions", "工作流"],
          ["/vllm", "vLLM-Plugin-FL"],
          ["/sglang", "SGLang-Plugin-FL"],
        ].map(([path, label]) => (
          <a
            key={path}
            href={hrefNav(path)}
            className={path === "/" + page ? "current" : undefined}
            aria-current={path === "/" + page ? "page" : undefined}
          >
            {label}
          </a>
        ))}
      </nav>
      <main>
        <DeviceHero
          home={home}
          devices={v.devices}
          onRefresh={() => v.loadDevices()}
        />
        <hr
          style={{
            border: "none",
            borderTop: "1px solid var(--line,#e1e8f0)",
            margin: "0 0 24px",
          }}
        />
        <div id="home-legacy" hidden={home}>
          <Hero view={v} {...{ rows, valid }} />
          <p
            id="monitor-status"
            className="monitor-feedback"
            role="status"
            aria-live="polite"
          >
            {v.feedback || M.collectionMessage(data || {})}
          </p>
          <Summary rows={rows} head={data?.head} valid={valid} />
          <div className="guidance">
            <span className="symbol" aria-hidden="true">
              ⓘ
            </span>
            <span>
              适配 CI 只统计对应 backend 的测试；合入后保留适配 PR
              的测试结果，后续分支 CI 在展开详情中单独显示。验收结果优先采用 PR
              测试说明。
            </span>
          </div>
          <details className="ci-history">
            <summary>最近一次分支 CI 记录</summary>
            <p>
              该次工作流结论：
              <strong id="branch-ci" title={M.safe(ci.detail)}>
                {valid ? <Badge status={ci.status || "missing"} /> : "—"}
              </strong>{" "}
              <Link id="branch-ci-link" href={ci.url}>
                查看运行 ↗
              </Link>
            </p>
            <p id="branch-ci-detail">{valid ? M.safe(ci.detail) : ""}</p>
            <p>
              此处保留最近一次工作流的实际结果。各 backend
              的适配验收来源、提交与后续运行记录可在平台明细中查看。
            </p>
          </details>
          <div id="notice" className="notice" role="alert" hidden={!v.notice}>
            {v.notice}
          </div>
          <CaseSourceNote discovery={data?.case_discovery} />
          <TaskPanel
            {...{ cap, project, branch, tasks }}
            post={v.taskPost}
            notice={v.setTaskError}
            error={v.taskError}
          />
          <div className="section-heading">
            <div>
              <h2>Backend 状态</h2>
              <p>点击平台查看验收结果与 PR 测试明细。</p>
            </div>
            <span className="stamp" id="refresh-stamp">
              {v.stamp}
            </span>
          </div>
          <div className="table-head columns" aria-hidden="true">
            {[
              "平台 / PR",
              "代码合入",
              "适配 CI",
              "验收结果",
              "逐项场景",
              "",
            ].map((t, i) => (
              <span key={i}>{t}</span>
            ))}
          </div>
          <div id="backend-list" className="backend-list" aria-live="polite">
            {rows.length ? (
              rows.map((backend, index) => (
                <BackendCard
                  key={branch + ":" + (backend.id || index)}
                  {...{ backend, data, index, project }}
                  sessions={tasks.sessions || []}
                  policies={tasks.policies || {}}
                  readOnly={cap.read_only}
                  onOpen={open}
                />
              ))
            ) : (
              <div className="empty">
                {valid
                  ? "没有发现 backend。请检查目标分支和监控服务配置。"
                  : data?.collection?.has_snapshot === false
                    ? data.collection.error
                      ? "首次采集未完成，请稍后重试。"
                      : "首次采集中，完成后自动显示适配进展。"
                    : v.notice
                      ? "此分支尚无可显示的采集结果，请刷新重试。"
                      : "正在读取 " + branch + " 的适配进展…"}
              </div>
            )}
          </div>
          <p className="footnote">
            {v.ready && cap.read_only
              ? "团队看板每 15 秒读取采集结果；点击“刷新状态”可触发一次采集（连续点击在 30 秒内合并）。任务控制、机器配置及原始私有记录由维护者在本机管理。"
              : "状态每 15 秒从监控服务读取一次。点击“刷新状态”会立即采集并更新本页。任务进展每 3 秒读取一次；验收结论与范围以 PR 测试说明或本地记录为准。"}
          </p>
        </div>
      </main>
      {modal && <AcceptanceDialog {...modal} onClose={() => open(null)} />}
    </div>
  );
}
const root = document.getElementById("root");
createRoot(root).render(<Dashboard page={root.dataset.page} />);
