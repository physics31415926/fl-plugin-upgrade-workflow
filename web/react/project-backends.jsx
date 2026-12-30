import React, { useEffect, useRef, useState } from "react";
import * as M from "./project-model.mjs";

export function Badge({ status, children }) {
  const name = M.normalized(status);
  return <span className={"pill " + name}>{children || M.labels[name]}</span>;
}
export function Link({ href, children, ...props }) {
  const target = M.safeUrl(href);
  return target ? (
    <a {...props} href={target} target="_blank" rel="noopener noreferrer">
      {children}
    </a>
  ) : null;
}
export function Info({ label, detail, url, linkLabel, className }) {
  return (
    <div className={className}>
      <dt>{label}</dt>
      <dd>
        {M.safe(detail)}
        {M.safeUrl(url) && (
          <>
            {" "}
            · <Link href={url}>{linkLabel}</Link>
          </>
        )}
      </dd>
    </div>
  );
}
export function PolicyNotice({ policy, pr = policy.pr }) {
  const url = M.githubPrUrl(
      policy.pr_url || (typeof pr === "string" ? pr : pr?.url || pr?.html_url),
    ),
    number = Number.isInteger(pr) ? pr : pr?.number;
  return (
    <div className="notice">
      <strong>已有 PR · 仅监控</strong>
      {url ? (
        <>
          {" "}
          ·{" "}
          <Link href={url}>
            {number ? "查看 PR #" + number + " ↗" : "查看已有 PR ↗"}
          </Link>
        </>
      ) : number ? (
        " · PR #" + number
      ) : null}
      <div>
        {policy.reason || "此 backend 由现有 PR 跟进，当前仅查看状态。"}
      </div>
    </div>
  );
}
export function AcceptanceDialog({ result, label, onClose, opener }) {
  const ref = useRef(null);
  useEffect(() => {
    const node = ref.current;
    node.showModal();
    return () => {
      if (opener?.isConnected) opener.focus();
    };
  }, [opener]);
  const rows = (Array.isArray(result.rows) ? result.rows : [])
      .filter((row) => row && typeof row === "object")
      .slice(0, 100),
    blocks = (
      result.description_blocks ||
      result.acceptance_tables ||
      []
    ).slice(0, 4000);
  return (
    <dialog
      ref={ref}
      className="acceptance-dialog"
      aria-label={label + " · 验收明细"}
      onCancel={(e) => {
        e.preventDefault();
        ref.current.close();
      }}
      onClose={onClose}
    >
      <div className="acceptance-dialog-head">
        <h2>{label} · 验收明细</h2>
        <button
          type="button"
          autoFocus
          className="dialog-close"
          onClick={() => ref.current.close()}
        >
          关闭
        </button>
      </div>
      <p>{result.summary || "尚无验收摘要"}</p>
      <p>
        {result.source === "pr_description"
          ? "来源：PR 作者报告，测试版本与覆盖范围以原 PR 为准。"
          : "来源：" +
            M.acceptanceSource(result) +
            "，测试版本与范围见原始记录。"}
      </p>
      {rows.length ? (
        <>
          <div className="acceptance-table-wrap">
            <table>
              <caption>
                {result.source === "pr_description"
                  ? "PR 作者报告的验收明细"
                  : "已有验收记录"}
              </caption>
              <thead>
                <tr>
                  <th scope="col">验收项</th>
                  <th scope="col">结果</th>
                </tr>
              </thead>
              <tbody>
                {rows.map((row, i) => (
                  <tr key={row.id ?? i}>
                    <td>
                      {row.label || "验收项"}
                      {row.configuration && <div>{row.configuration}</div>}
                    </td>
                    <td>
                      <span>{row.result || M.acceptanceText(row.status)}</span>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          {(result.rows_truncated ||
            Number(result.rows_total) > rows.length) && (
            <p>
              当前展示 {rows.length} 条
              {Number.isInteger(result.rows_total) &&
              result.rows_total > rows.length
                ? " / 共 " + result.rows_total + " 条"
                : ""}
              ；完整范围请查看原 PR。
            </p>
          )}
        </>
      ) : (
        <p className="empty">
          暂无可识别的验收表格。可查看原
          PR，或在分支详情中查看本地记录与逐项结果。
        </p>
      )}
      {!!blocks.length && (
        <details className="pr-description">
          <summary>展开 PR 补充记录</summary>
          <h3>PR 描述记录</h3>
          <p>
            按原文顺序保留环境、测试、补充验证和限制说明，不额外计入通过数量。敏感信息已隐藏，代码块请查看原
            PR。
          </p>
          {blocks.map((b, i) =>
            b.type === "heading" ? (
              <h4 key={i}>{b.text}</h4>
            ) : b.type === "paragraph" ? (
              <p key={i}>{b.text}</p>
            ) : b.type === "table" && Array.isArray(b.rows) ? (
              <div key={i} className="acceptance-table-wrap">
                <table>
                  <tbody>
                    {b.rows.slice(0, 1000).map(
                      (row, j) =>
                        Array.isArray(row) && (
                          <tr key={j}>
                            {row.slice(0, 24).map((v, k) =>
                              j === 0 ? (
                                <th key={k} scope="col">
                                  {v}
                                </th>
                              ) : (
                                <td key={k}>{v}</td>
                              ),
                            )}
                          </tr>
                        ),
                    )}
                  </tbody>
                </table>
              </div>
            ) : null,
          )}
        </details>
      )}
      <Link className="original-pr" href={M.githubPrUrl(result.pr_url)}>
        {result.pr_number
          ? "查看原 PR #" + result.pr_number + " ↗"
          : "查看原 PR ↗"}
      </Link>
    </dialog>
  );
}
function Matrix({ data, backend, project }) {
  const groups = M.expectedRows(data, backend),
    stale = M.rawGateStatus(backend, data.head) === "stale";
  if (!groups.length || !data.cases?.length)
    return <div className="empty">目标分支尚无可识别的验收用例清单。</div>;
  return groups.map(({ model, mode, rows }) => (
    <div className="matrix-group" key={JSON.stringify([model, mode])}>
      <div className="matrix-title">
        <span>
          {model} · {mode}
        </span>
        <small>
          {stale
            ? 0
            : rows.filter((r) => M.isPassed(M.normalized(r.result?.status)))
                .length}{" "}
          / {rows.length} 场景通过
        </small>
      </div>
      {rows.map(({ descriptor: d, result: r }) => {
        const raw = r ? M.normalized(r.status) : "missing",
          status = stale && M.isPassed(raw) ? "stale" : raw,
          count = Number.isInteger(d.requests)
            ? d.requests
            : Number(r?.requests) || 0,
          href =
            r?.evidence_url && M.safeUrl(M.appUrl(r.evidence_url, project));
        return (
          <div className="case-row" key={d.scenario}>
            <div className="case-title">
              {d.label || M.scenarioLabels[d.scenario] || d.scenario}
              <span className="case-path mono">
                {d.file || d.test || d.scenario}
              </span>
            </div>
            <span className="mono">{count ? count + " 请求" : "—"}</span>
            <div>
              <Badge status={status} />
            </div>
            <div className="case-reason">
              {r?.reason
                ? M.reasonText(r.reason)
                : status === "missing"
                  ? "尚无该提交的逐项结果"
                  : "—"}
            </div>
            <div className="case-evidence">
              {href ? (
                <Link href={href}>查看证据 ↗</Link>
              ) : (
                <span className="case-reason">—</span>
              )}
            </div>
          </div>
        );
      })}
    </div>
  ));
}
function AcceptanceButton({ result, label, onOpen }) {
  return (
    <button
      className="acceptance-open"
      type="button"
      aria-haspopup="dialog"
      aria-label={
        label + " 验收结果：" + M.acceptanceText(result.status) + "，查看表格"
      }
      onClick={(e) => onOpen({ result, label, opener: e.currentTarget })}
    >
      <Badge status={result.status}>{M.acceptanceText(result.status)}</Badge>
      <span>查看表格</span>
    </button>
  );
}
function Acceptance({
  data,
  backend,
  result,
  label,
  onOpen,
  readOnly,
  project,
}) {
  const g = backend.gate || {},
    gateDetail = [
      g.run_id ? "运行 " + g.run_id : "",
      g.latest_commit ? "测试提交 " + M.shortSha(g.latest_commit) : "",
      g.requests_passed != null
        ? Math.max(0, Number(g.requests_passed) || 0) +
          "/" +
          Math.max(0, Number(g.requests_total) || 0) +
          " 请求通过"
        : g.requests_total != null
          ? "覆盖 " + g.requests_total + " 请求"
          : "",
      g.detail,
    ]
      .filter(Boolean)
      .join(" · ");
  return (
    <section className="acceptance-results">
      <h3 className="matrix-heading">验收结果</h3>
      <div className="acceptance-primary">
        <div className="acceptance-heading">
          <AcceptanceButton {...{ result, label, onOpen }} />
          <span>{result.title || M.acceptanceSource(result)}</span>
        </div>
        <p>
          {result.summary || "尚无可用的验收结论，可查看 PR 或补充本地记录。"}
        </p>
        {result.source === "pr_description" && (
          <p className="matrix-help">
            PR 作者报告的测试结果；模型、执行模式、测试版本和覆盖范围以 PR
            中的说明为准。
          </p>
        )}
      </div>
      <details className="acceptance-evidence">
        <summary>本地记录与逐项结果（辅助明细）</summary>
        {(backend.acceptance_records || []).map((r, i) => {
          const url = M.acceptanceUrl(r, readOnly, project);
          return (
            <div className="record-entry" key={r.id ?? i}>
              <strong>{r.title || "本地验收记录"}</strong>
              <Badge status={r.status}>{M.acceptanceText(r.status)}</Badge>
              <p>{r.summary}</p>
              {r.scope && <p className="matrix-help">{r.scope}</p>}
              {r.tested_commit && (
                <p className="mono">
                  测试版本 {M.shortSha(r.tested_commit)}
                  {r.tree_matches_head
                    ? " · 代码树与当前分支相同；范围见记录"
                    : " · 历史测试版本"}
                </p>
              )}
              <Link href={url}>
                {url === M.githubPrUrl(r.pr_url)
                  ? r.pr_number
                    ? "PR #" + r.pr_number + " 测试明细 ↗"
                    : "查看 PR 测试明细 ↗"
                  : "查看本地验收明细 ↗"}
              </Link>
            </div>
          );
        })}
        <div className="record-entry">
          <strong>逐项 Gate</strong>
          <Badge status={M.rawGateStatus(backend, data.head)} />
          <p className="matrix-help">{gateDetail || "尚无逐项 Gate 结果"}</p>
        </div>
        <p className="matrix-help">
          逐项 Gate 仅反映以下提交与场景，不覆盖上方 PR 描述中的测试结论。
        </p>
        <Matrix {...{ backend, data, project }} />
      </details>
    </section>
  );
}
export const BackendCard = React.memo(function BackendCard({
  backend,
  data,
  index,
  readOnly,
  project,
  sessions = [],
  policies = {},
  onOpen,
}) {
  const [open, setOpen] = useState(false),
    id = backend.id || "backend-" + index,
    label = backend.label || id,
    did = "backend-detail-" + index;
  // The collector sends explicit nulls for platforms without matching evidence.
  const integration = backend.integration ?? {},
    ci = backend.ci ?? {},
    gate = backend.gate ?? {},
    pr = backend.pr ?? {},
    latest = backend.current_ci,
    merge = M.normalized(integration.status),
    ciStatus = M.effectiveCi(backend, data.head),
    result = M.acceptanceResult(backend, data.head),
    total = Math.max(0, Number(gate.total) || 0),
    passed =
      M.rawGateStatus(backend, data.head) === "stale"
        ? 0
        : Math.max(0, Number(gate.passed) || 0);
  const toggle = {
    type: "button",
    "aria-expanded": open,
    "aria-label": label + (open ? "，收起辅助详情" : "，展开辅助详情"),
    "aria-controls": did,
    onClick: () => setOpen(!open),
  };
  const policy = M.taskPolicy(policies, id, data.branch),
    session = sessions.find(
      (s) => s.branch === data.branch && s.backend === id,
    ),
    href = M.appUrl(
      "sessions?branch=" +
        encodeURIComponent(data.branch) +
        "&backend=" +
        encodeURIComponent(id) +
        (session ? "&session=" + encodeURIComponent(session.id) : ""),
      project,
    );
  return (
    <article className="backend">
      <div className="backend-row columns">
        <button className="backend-toggle" {...toggle}>
          <div>
            <div className="backend-name">
              <span className={"backend-dot " + merge} />
              <span>{label}</span>
            </div>
            <div className="backend-sub">
              {pr.number
                ? "PR #" + pr.number + " · " + M.prStatusText(pr, merge)
                : backend.ci_enabled
                  ? "CI 已接入"
                  : "CI 尚未接入"}
            </div>
          </div>
        </button>
        <div>
          <span className="cell-label">代码合入</span>
          <Badge status={merge}>{M.integrationText(merge)}</Badge>
        </div>
        <div>
          <span className="cell-label">适配 CI</span>
          <Badge status={ciStatus}>
            {!backend.ci_enabled && ["missing", "unknown"].includes(ciStatus)
              ? "未接入"
              : M.labels[ciStatus]}
          </Badge>
        </div>
        <AcceptanceButton {...{ result, label, onOpen }} />
        <div className="meter">
          <span className="cell-label">逐项场景</span>
          <span className="meter-track">
            <span
              className="meter-fill"
              style={{
                width:
                  (total ? Math.min(100, (passed / total) * 100) : 0) + "%",
              }}
            />
          </span>
          <span className="mono">
            {passed}/{total}
          </span>
        </div>
        <button {...toggle} className="backend-expand">
          ›
        </button>
      </div>
      <div className="backend-detail" id={did} hidden={!open}>
        <dl className="detail-meta">
          <Info
            label="代码合入"
            detail={[
              M.integrationText(merge),
              integration.detail,
              integration.commit && M.shortSha(integration.commit),
              pr.title,
            ]
              .filter(Boolean)
              .join(" · ")}
            url={pr.url}
            linkLabel={pr.number ? "PR #" + pr.number : ""}
          />
          <Info
            label="适配 CI"
            detail={[
              {
                "accepted-tree": "已验收代码树",
                "merged-pr": "已合入适配 PR",
                pr: "适配 PR",
              }[ci.scope] || "当前分支",
              ci.detail || M.labels[ciStatus],
              ci.commit && M.shortSha(ci.commit),
            ]
              .filter(Boolean)
              .join(" · ")}
            url={ci.url}
            linkLabel="查看 backend 测试"
          />
          {["accepted-tree", "merged-pr"].includes(ci.scope) && latest && (
            <Info
              label="后续分支 CI"
              detail={
                M.labels[M.normalized(latest.status)] +
                " · " +
                (latest.detail || "") +
                " · " +
                M.shortSha(latest.commit)
              }
              url={latest.url}
              linkLabel="查看后续运行"
            />
          )}
        </dl>
        {open && <Acceptance
          {...{ data, backend, result, label, onOpen, readOnly, project }}
        />}
        {!readOnly && (
          <>
            {session && <a href={href}>查看 {label} 任务 ↗</a>}
            {policy.mode === "monitor" ? (
              <PolicyNotice policy={policy} pr={policy.pr || pr} />
            ) : pr.number ? (
              M.githubPrUrl(pr.url) ? (
                <Link href={pr.url}>查看已有 PR #{pr.number} 的进展 ↗</Link>
              ) : (
                <p className="matrix-help">
                  已有 PR #{pr.number}，请先核对现有适配进展。
                </p>
              )
            ) : (
              !session && (
                <a href={href}>为 {label} 分配验证机器并跟进升级 ↗</a>
              )
            )}
          </>
        )}
      </div>
    </article>
  );
});
