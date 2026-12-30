import React, { useState } from "react";
import * as M from "./project-model.mjs";
import { Info, PolicyNotice } from "./project-backends.jsx";

function Machines({ profiles = [] }) {
  const compute = profiles.filter((p) => (p.role || "compute") === "compute"),
    states = compute.map(M.machineHealth),
    passed = states.filter((h) => h.ssh.status === "passed").length,
    failed = states.filter((h) => h.ssh.status === "failed").length,
    checked = passed + failed;
  const groups = new Map();
  for (const p of profiles) {
    const group =
      p.role && p.role !== "compute"
        ? p.role
        : M.machineLabels[p.backend]
          ? p.backend
          : "unknown";
    if (!groups.has(group)) groups.set(group, []);
    groups.get(group).push(p);
  }
  return (
    <details id="machines-panel" className="machines-panel">
      <summary>
        验证机器 / 最近检查{" "}
        <span id="machines-summary">
          · SSH {passed}/{checked} 已检查机器可连接
          {failed ? " · " + failed + " 台连接失败" : ""}
          {compute.length > checked
            ? " · " + (compute.length - checked) + " 台未检查"
            : ""}
        </span>
      </summary>
      <p className="task-note">
        SSH
        连通性与完整环境预检分别显示；连接成功后还需确认项目目录、模型和验收环境。检查时间仅代表该次记录。
      </p>
      <div id="machine-status-list">
        {[
          ...Object.keys(M.machineLabels).sort((a, b) =>
            M.backendOrder(
              { id: a, label: M.machineLabels[a] },
              { id: b, label: M.machineLabels[b] },
            ),
          ),
          "unknown",
          "development",
          "gateway",
        ].map((group) => {
          const members = groups.get(group);
          if (!members?.length) return null;
          const failures = members.filter(
            (p) => M.machineHealth(p).ssh.status === "failed",
          ).length;
          return (
            <details
              key={group}
              className="machine-group"
              data-backend={group}
              open={failures > 0}
            >
              <summary>
                {M.machineLabels[group] ||
                  {
                    unknown: "待确认 backend",
                    development: "开发机 / 看板部署节点",
                    gateway: "跳板机",
                  }[group]}{" "}
                · {members.length} 台
                {failures ? " · " + failures + " 台连接失败" : ""}
              </summary>
              <div className="machine-grid">
                {members.map((p, i) => {
                  const { ssh, environment } = M.machineHealth(p),
                    detail = [ssh.detail, environment.detail]
                      .filter(Boolean)
                      .join("\n");
                  return (
                    <article key={p.id || i} className="machine-entry">
                      <strong>{p.label || p.ssh_alias || p.id}</strong>
                      <div className="machine-alias">{p.ssh_alias || "—"}</div>
                      <div className="machine-checks">
                        {[ssh, environment].map((h, n) => (
                          <p key={n}>
                            <span className={"pill " + h.status}>
                              {h.label}
                            </span>
                            <time>
                              {h.at ? M.dateText(h.at) : "尚无检查时间"}
                            </time>
                          </p>
                        ))}
                        {detail && (
                          <details
                            open={
                              ssh.status === "failed" ||
                              environment.status === "failed"
                            }
                          >
                            <summary>检查详情</summary>
                            <p className="check-detail">{detail}</p>
                          </details>
                        )}
                      </div>
                    </article>
                  );
                })}
              </div>
            </details>
          );
        })}
        {!profiles.length && (
          <p className="task-note">
            尚无验证机器。可先配置 SSH 连接并检查环境。
          </p>
        )}
      </div>
    </details>
  );
}
function Action({ children, run, notice, disabled }) {
  const [busy, setBusy] = useState(false);
  return (
    <button
      type="button"
      className="button"
      disabled={disabled || busy}
      onClick={async () => {
        setBusy(true);
        try {
          await run();
        } catch (e) {
          notice(e.message);
        } finally {
          setBusy(false);
        }
      }}
    >
      {children}
    </button>
  );
}
function Request({ session, pending, monitor, post, notice }) {
  const { params = {}, method } = pending,
    questionMode = method === "item/tool/requestUserInput",
    permission = method === "item/permissions/requestApproval",
    approval = [
      "item/commandExecution/requestApproval",
      "item/fileChange/requestApproval",
    ].includes(method),
    [answers, setAnswers] = useState({});
  function respond(response) {
    return post(session, "respond", { request_id: pending.id, response });
  }
  function set(id, values) {
    setAnswers((a) => ({ ...a, [id]: { ...a[id], ...values } }));
  }
  const questions = params.questions || [];
  return (
    <div className="task-request">
      <h4>{questionMode ? "需要你的回答" : "需要你的授权"}</h4>
      <details open={!questionMode}>
        <summary>请求内容</summary>
        <pre>{JSON.stringify(params, null, 2)}</pre>
      </details>
      {monitor ? (
        <p className="task-note">
          已有 PR · 仅监控，请拒绝待执行操作或中断当前执行。
        </p>
      ) : questionMode ? (
        questions.map((q) => {
          const multi = q.isMultiSelect || q.is_multiple_choice;
          return (
            <fieldset key={q.id}>
              <legend>{q.question || q.header || q.id}</legend>
              {(q.options || []).map((opt, i) => {
                const label =
                    typeof opt === "string" ? opt : opt.label || String(i),
                  choices = answers[q.id]?.choices || [];
                return (
                  <label key={opt.id ?? label}>
                    <input
                      type={multi ? "checkbox" : "radio"}
                      name={
                        "monitor-" + session.id + "-" + pending.id + "-" + q.id
                      }
                      value={label}
                      checked={choices.includes(label)}
                      onChange={(e) =>
                        set(q.id, {
                          choices: multi
                            ? e.target.checked
                              ? [...choices, label]
                              : choices.filter((x) => x !== label)
                            : [label],
                        })
                      }
                    />{" "}
                    {label}
                    {opt.description ? " · " + opt.description : ""}
                  </label>
                );
              })}
              <input
                type={q.isSecret ? "password" : "text"}
                placeholder="填写或补充回答"
                aria-label={q.question || q.id || "回答"}
                value={answers[q.id]?.text || ""}
                onChange={(e) => set(q.id, { text: e.target.value })}
              />
            </fieldset>
          );
        })
      ) : (
        <p className="task-note">
          {permission
            ? "核对请求后决定；授权仅作用于当前轮次。"
            : approval
              ? "请核对命令、变更内容及路径。"
              : "请打开任务详情处理此请求。"}
        </p>
      )}
      <div className="task-actions">
        {questionMode && !monitor && (
          <Action
            notice={notice}
            run={() => {
              const result = {};
              for (const q of questions) {
                const answer = answers[q.id] || {},
                  values = [
                    ...(answer.choices || []),
                    answer.text?.trim(),
                  ].filter(Boolean);
                if (!values.length) throw Error("请回答所有问题后提交。");
                result[q.id] = { answers: values };
              }
              return respond({ answers: result });
            }}
          >
            提交回答
          </Action>
        )}
        {permission && (
          <>
            {!monitor && (
              <Action
                notice={notice}
                run={() =>
                  respond({
                    permissions: params.permissions || {},
                    scope: "turn",
                  })
                }
              >
                允许本轮请求的权限
              </Action>
            )}
            <Action
              notice={notice}
              run={() => respond({ permissions: {}, scope: "turn" })}
            >
              拒绝权限
            </Action>
          </>
        )}
        {approval &&
          M.approvalDecisions(params, monitor).map((d) => (
            <Action
              key={d}
              notice={notice}
              run={() => respond({ decision: d })}
            >
              {M.decisionLabel(d)}
            </Action>
          ))}
      </div>
    </div>
  );
}
function Provenance({ s }) {
  const r = M.reportedProvenance(s);
  return (
    <details className="task-goal">
      <summary>基线、候选与工作目录</summary>
      <dl className="detail-meta">
        {[
          [
            "基线分支 · 创建时提交",
            (s.branch || "待核对") + " · " + (s.commit || "待核对"),
          ],
          ["任务工作分支", s.work_branch || "待核对"],
          [
            "上报候选 SHA",
            r?.candidate_commit || "待核对 · 尚无有效的结构化提交记录",
          ],
          ["本地独立 worktree", s.worktree || "准备中"],
          ["远端源仓库目录（机器配置）", s.remote_workspace || "待配置"],
          [
            "上报远端独立任务目录",
            r?.remote_task_workspace || "待上报 · 尚无有效的结构化目录记录",
          ],
          ["证据观察时间", r?.observed_at || "待上报"],
          [
            "记录性质",
            r
              ? "来源：agent 上报 · 尚未作为 Gate 验收证据"
              : "待核对 · 尚无匹配此基线的有效上报",
          ],
          ["上报证据（相对路径）", r?.evidence_text || "待上报"],
        ].map(([label, detail], i) => (
          <Info
            key={label}
            className={i === 8 ? "provenance-evidence" : undefined}
            {...{ label, detail }}
          />
        ))}
      </dl>
    </details>
  );
}
function Message({ label, text, limit, summary }) {
  return (
    <>
      <p className="task-note">{label}</p>
      <div className="task-message">
        {text.length > limit ? text.slice(0, limit) + "…" : text}
      </div>
      {text.length > limit && (
        <details className="task-full-message">
          <summary>{summary}</summary>
          <div className="task-message">{text}</div>
        </details>
      )}
    </>
  );
}
function TaskCard({ s, policy, project, post, notice }) {
  const [draft, setDraft] = useState(""),
    [sending, setSending] = useState(false),
    monitor = policy.mode === "monitor",
    denied =
      s.provider === "claude" &&
      s.status === "waiting_input" &&
      s.claude_permission_denials?.length,
    waiting =
      (s.status === "waiting_input" && !denied) ||
      s.status === "waiting_approval",
    running =
      ["claude", "flagscale"].includes(s.provider) && s.status === "running",
    ending = s.approval_cancel_pending && M.activeTasks.has(s.status),
    note = monitor
      ? "历史任务计划 · " + (M.planMeta(s) || "记录时间未知")
      : M.planMeta(s),
    warn = M.progressWarningText(s),
    latest = M.latestSessionMessage(s),
    progress =
      M.sessionProgress(s) ||
      (monitor
        ? "尚无历史任务消息。"
        : s.status === "prepared"
          ? "机器配置完成后，可启动 agent。"
          : "等待 agent 的进展消息…");
  const provider =
      { claude: "Claude", flagscale: "FlagScale Agent" }[s.provider] || "Codex",
    messageDisabled =
      monitor ||
      ending ||
      sending ||
      waiting ||
      running ||
      ["prepared", "starting", "interrupting"].includes(s.status);
  return (
    <article
      className={
        "task-card" +
        (new URLSearchParams(location.search).get("session") === s.id
          ? " focused"
          : "")
      }
    >
      <div className="task-head">
        <h3>
          {M.machineLabels[s.backend] || s.backend || "Backend"} · {provider}{" "}
          适配任务
        </h3>
        <span
          className={
            "pill " +
            (waiting
              ? "partial"
              : s.status === "failed"
                ? "failed"
                : M.activeTasks.has(s.status)
                  ? "running"
                  : "unknown")
          }
        >
          {ending ? "本轮结束处理中" : M.taskLabels[s.status] || s.status}
        </span>
      </div>
      <p className="task-meta">
        任务 {s.id.slice(0, 8)} · {s.ssh_alias || "机器待配置"} · 更新{" "}
        {M.dateText(s.updated_at)}
      </p>
      <p className="task-meta mono">
        任务工作分支：{s.work_branch || "待核对"}
      </p>
      {monitor && (
        <div>
          <PolicyNotice policy={policy} />
          <p className="task-note">
            仅监控已有 PR；下方为停止主动适配时的历史记录。历史阶段记录不代表
            Gate 验收通过。
          </p>
        </div>
      )}
      <Provenance s={s} />
      {s.goal && (
        <details className="task-goal">
          <summary>任务目标与要求</summary>
          <p>{s.goal}</p>
        </details>
      )}
      {warn && (
        <div className="notice" role="status">
          {warn}
        </div>
      )}
      {note && <p className="task-note">{note}</p>}
      <ol className="task-plan">
        {s.plan?.length ? (
          s.plan.map((step, i) => (
            <li key={i} className={monitor ? "history" : step.status}>
              {M.planStepText(step.status, monitor)} · {step.step}
            </li>
          ))
        ) : (
          <li>
            {monitor ? "尚无历史任务计划。" : "等待 agent 报告执行计划。"}
          </li>
        )}
      </ol>
      <Message
        label={
          monitor
            ? "历史阶段进度摘要"
            : s.progress_summary?.trim()
              ? "阶段进度摘要"
              : "Agent 消息"
        }
        text={progress}
        limit={600}
        summary="展开完整进度消息"
      />
      {latest && (
        <section>
          <Message
            label="Agent 消息"
            text={latest}
            limit={350}
            summary="展开完整 Agent 消息"
          />
        </section>
      )}
      {s.error && <div className="notice">{M.errorMessage(s.error)}</div>}
      <div>
        {(s.pending_requests || []).map((p) => (
          <Request
            key={JSON.stringify([p, monitor])}
            session={s}
            pending={p}
            {...{ monitor, post, notice }}
          />
        ))}
      </div>
      <div className="task-actions">
        <a
          className="button"
          href={M.appUrl(
            "tasks?branch=" +
              encodeURIComponent(s.branch) +
              "&session=" +
              encodeURIComponent(s.id),
            project,
          )}
        >
          任务详情 · 日志 ↗
        </a>
        {(M.activeTasks.has(s.status) || s.status === "prepared") &&
          s.status !== "interrupting" && (
            <Action notice={notice} run={() => post(s, "interrupt")}>
              {s.status === "prepared" ? "取消待启动任务" : "中断执行"}
            </Action>
          )}
        {(!M.activeTasks.has(s.status) || !!denied) && (
          <Action
            disabled={monitor}
            notice={notice}
            run={() => post(s, "start")}
          >
            {monitor ? "仅监控" : s.thread_id ? "继续跟进" : "检查连接并启动"}
          </Action>
        )}
      </div>
      <details className="task-followup">
        <summary>补充指令</summary>
        <textarea
          placeholder="需要调整目标或继续跟进时填写"
          aria-label="补充任务指令"
          disabled={monitor}
          value={draft}
          onChange={(e) => setDraft(e.target.value)}
        />
        <button
          type="button"
          className="button"
          disabled={messageDisabled}
          title={
            monitor
              ? "已有 PR · 仅监控"
              : running
                ? "Agent 执行中；请等待本轮结束或先中断再跟进。"
                : denied
                  ? "请在任务详情核对 Claude 工具规则，随后继续原任务。"
                  : ending
                    ? "本轮正在结束；状态更新后可发送修订要求，继续原任务。远端 tmux 不会自动停止。"
                    : ""
          }
          onClick={async () => {
            if (!draft.trim()) return;
            setSending(true);
            try {
              await post(s, "message", { text: draft.trim() });
              setDraft("");
            } catch (e) {
              notice(e.message);
            } finally {
              setSending(false);
            }
          }}
        >
          发送补充指令
        </button>
      </details>
    </article>
  );
}
export function TaskPanel({
  cap,
  project,
  branch,
  tasks,
  post,
  notice,
  error,
}) {
  const sessionsEnabled = !cap.read_only && cap.sessions === true;
  if (!sessionsEnabled && !cap.adaptation_tasks) return null;
  const observed = (tasks.observed || []).filter((t) => t.branch === branch),
    replaced = new Set(
      observed.filter((t) => t.source === "codex_native").map((t) => t.backend),
    );
  const active = (tasks.sessions || [])
    .filter(
      (s) =>
        s.branch === branch &&
        M.isActiveTask(s) &&
        (["claude", "flagscale"].includes(s.provider) ||
          !replaced.has(s.backend)),
    )
    .map((s) => ({
      s,
      policy: M.taskPolicy(tasks.policies || {}, s.backend, branch, s),
    }))
    .sort(
      (a, b) => (a.policy.mode === "monitor") - (b.policy.mode === "monitor"),
    );
  return (
    <section id="tasks-panel" aria-labelledby="tasks-title">
      <div className="section-heading">
        <div>
          <h2 id="tasks-title">适配任务</h2>
          <p>
            {cap.read_only
              ? "原生子会话的状态与更新时间；任务控制由维护者在本机管理。"
              : "显示 agent 的实际计划和最新进展；需要回答或授权时可在这里处理。"}
          </p>
        </div>
      </div>
      <div id="tasks-notice" className="notice" role="alert" hidden={!error}>
        {error}
      </div>
      {sessionsEnabled && <Machines profiles={tasks.profiles} />}
      <div id="observed-task-list" className="task-list">
        {observed
          .filter(
            (t) =>
              M.isActiveTask(t) &&
              (cap.read_only || t.source === "codex_native"),
          )
          .map((t, i) => (
            <article className="task-card" key={t.id || i}>
              <h3>
                {M.machineLabels[t.backend] || t.backend} ·{" "}
                {M.taskLabels[t.status] || "状态未知"}
              </h3>
              <p className="task-note">
                {t.source === "codex_native"
                  ? "Codex 原生子会话 · 只读跟踪"
                  : ({ claude: "Claude", flagscale: "FlagScale Agent" }[
                      t.provider
                    ] || "Codex") + " 看板任务 · 只读状态"}
              </p>
              {t.updated_at && (
                <p className="task-note">任务更新 {M.dateText(t.updated_at)}</p>
              )}
              {t.stale && <p className="task-note">等待新的会话状态</p>}
              {!cap.read_only && (
                <>
                  <p className="task-progress">
                    {t.progress_summary ||
                      t.last_agent_message ||
                      "等待任务进展记录"}
                  </p>
                  {!!t.plan?.length && (
                    <ol className="task-plan">
                      {t.plan.map((s, j) => (
                        <li key={j}>
                          {M.planStepText(s.status)} · {s.step || s.text}
                        </li>
                      ))}
                    </ol>
                  )}
                </>
              )}
            </article>
          ))}
      </div>
      {sessionsEnabled && (
        <div className="task-list" id="task-list">
          {active.map(({ s, policy }) => (
            <TaskCard key={s.id} {...{ s, policy, project, post, notice }} />
          ))}
          {!active.length && !replaced.size && (
            <div className="empty">
              {tasks.sessions
                ? "此分支暂无活跃任务。可在任务页新建任务或查看历史记录。"
                : "正在读取任务…"}
            </div>
          )}
        </div>
      )}
    </section>
  );
}
