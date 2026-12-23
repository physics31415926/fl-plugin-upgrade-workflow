import React, {useEffect, useState} from 'react';
import {mountTaskController} from './task-controller.js';

function TaskCards({list}) {
  return list.rows.map(row=><button key={row.id} type="button" className={'session-card'+(row.selected?' selected':'')} aria-pressed={row.selected} onClick={()=>list.onSelect(row.id)}>
    <div className="session-top"><strong>{row.title}</strong><span className={'pill '+row.statusClass}>{row.statusLabel}</span></div>
    <div className="session-sub" title={row.subtitle}>{row.subtitle}</div>
    <div className="session-sub session-summary">{row.summary}</div><div className="session-time">{row.time}</div>
  </button>);
}

function Workspace({list}) {
  return (
<section className="workspace" aria-label="任务监控">
      <div hidden>
        <div className="section-title"><h2>任务 <span id="session-count">0</span></h2><div className="task-list-options"><span id="sync-status" role="status">准备读取…</span></div><a className="button primary" id="new-task-link" href="#new-task">＋ 新建任务</a></div>
        <div className="task-toolbar" aria-label="筛选任务">
          <div className="task-views" role="group" aria-label="任务范围"><button id="view-active" type="button" aria-pressed="true">活跃<span id="count-active">0</span></button><button id="view-all" type="button" aria-pressed="false">全部<span id="count-all">0</span></button><button id="view-trash" type="button" aria-pressed="false">回收站<span id="count-trash">0</span></button></div>
          <label className="task-search"><span className="sr-only">搜索任务</span><input id="task-search" type="search" placeholder="搜索任务、分支或设备" autoComplete="off" /></label>
          <label className="task-filter"><span className="sr-only">按状态筛选</span><select id="task-status"><option value="">所有状态</option><option value="prepared">待启动</option><option value="running">执行中</option><option value="waiting">待处理</option><option value="completed">本轮完成</option><option value="failed">失败</option><option value="interrupted">已中断</option><option value="disconnected">已断开</option></select></label>
          <label className="task-filter"><span className="sr-only">按 Agent 筛选</span><select id="task-agent"><option value="">所有 Agent</option><option value="codex">Codex</option><option value="claude">Claude</option><option value="flagscale">FlagScale</option></select></label>
        </div>
        <div id="session-list" className="session-list" aria-label="任务列表"><TaskCards list={list} /></div><div id="no-sessions" className="empty"><strong id="no-sessions-title">创建第一个升级任务</strong><span id="no-sessions-note">选择设备和 Agent 后，即可在这里查看任务进度和输出。</span></div>
        <div id="no-selection" className="empty"><strong>选择一个任务</strong>从列表查看进展、继续对话或管理任务。</div>
      </div>
        <article className="panel" id="deleted-task-detail" hidden><div className="panel-head"><h2 id="deleted-title">已删除任务</h2><p id="deleted-meta"></p></div><div className="detail-body"><p className="management-note">任务已移入回收站。工作目录、日志、验收记录和客户端会话均保留；恢复后可继续查看和管理。</p><div className="actions" style={{"marginTop": "18px"}}><button className="button primary" id="restore-session" type="button">恢复任务</button></div><div id="trash-notice" className="notice" role="status"></div></div></article>
        <div id="selection-notice" className="notice" role="status" hidden></div>
        <article className="panel" id="session-detail" hidden><div className="panel-head detail-head"><div><div className="detail-title"><h2 id="detail-title">升级任务</h2><span id="detail-status" className="pill"></span></div><p id="detail-subtitle"></p></div><div className="actions detail-actions"><button className="button small" id="desktop-session" type="button" hidden>在 Codex 中继续</button><button className="button primary small" id="start-session" type="button">启动任务</button><button className="button stop small" id="interrupt-session" type="button">中断当前执行</button><button className="button danger small" id="delete-session" type="button" title="移入回收站，可恢复">删除任务</button></div></div>
          <dl className="task-context"><div><dt>验证机器</dt><dd id="detail-machine" className="mono"></dd></div><div><dt>基线分支 · 创建时提交</dt><dd id="detail-branch" className="mono"></dd></div><div><dt>执行 Agent</dt><dd id="detail-provider"></dd></div></dl>
          <div id="detail-policy" className="notice" role="status" hidden></div>
          <div className="detail-body"><p id="desktop-note" className="hint" role="status" hidden></p><div id="detail-task-notice" className="notice">本轮对话结束后仍可继续任务。验收结果请在「分支验收监控」中查看，任务状态本身不代表 Gate 通过。</div><div id="detail-progress-warning" className="notice" role="status" hidden></div><div id="pending-requests" aria-label="等待你的处理"></div><section id="detail-progress" style={{"marginBottom": "16px"}} hidden><div className="tabs-head"><h3 id="detail-progress-title">当前进度摘要</h3></div><p id="detail-progress-summary" className="event-text"></p><small id="detail-plan-meta" className="hint"></small><ol id="detail-plan" className="event-text"></ol></section><details id="prompt-preview" className="subtle-details" style={{"marginBottom": "16px"}} hidden><summary>查看任务指令</summary><pre id="detail-prompt" className="event-text mono"></pre></details><details className="technical-info" id="task-info"><summary>工作目录、提交与验收证据</summary><dl className="detail-meta"><div><dt>任务工作分支</dt><dd id="detail-work-branch" className="mono"></dd></div><div><dt>上报候选 SHA</dt><dd id="detail-candidate">待核对 · 尚无结构化提交记录</dd></div><div><dt>本地独立 worktree</dt><dd id="detail-worktree" className="mono"></dd></div><div><dt>远端源仓库目录（机器配置）</dt><dd id="detail-seed" className="mono"></dd></div><div><dt>上报远端独立任务目录</dt><dd id="detail-remote-root">待上报 · 尚无结构化目录记录</dd></div><div><dt>Agent 会话 ID</dt><dd id="detail-thread" className="mono"></dd></div><div><dt>证据观察时间</dt><dd id="detail-observed-at" className="mono">待上报</dd></div><div><dt>记录性质</dt><dd id="detail-provenance-source">待核对 · 尚无有效上报</dd></div><div className="provenance-evidence"><dt>上报证据（相对路径）</dt><dd id="detail-provenance-evidence" className="mono">待上报</dd></div></dl></details><div id="session-error" className="notice error" role="alert" hidden></div><div className="tabs-head"><h3>实时进展</h3><span id="event-count"></span></div><div id="events" className="events" aria-label="Codex 任务事件"></div><details className="subtle-details" style={{"marginTop": "14px"}}><summary>查看较早事件</summary><div className="tabs-head"><button className="button small" id="older-events" type="button">读取历史事件</button><span id="history-count"></span></div><p className="hint" id="history-note" role="status"></p><div id="history-events" className="events" aria-label="Codex 历史事件"></div></details>
            <form id="message-form" className="followup"><label className="field-label" htmlFor="message">给 Codex 补充指令</label><textarea id="message" placeholder="例如：先检查已有 Gate 结果；本轮只处理 graph 模式失败。" required></textarea><div className="actions"><small className="hint" id="message-hint">执行中可补充指令；本轮结束后可继续任务。</small><button className="button primary" id="send-message" type="submit">发送指令</button></div></form><div id="session-notice" className="notice" role="status"></div>
          </div></article><p className="footnote">页面可恢复本机保存的 Codex 会话。同一 SSH 别名限制一个活动会话；中断或结束对话后，远端 tmux 可能仍在运行。再次分配机器前请核对远端任务。</p>
      </section>
  );
}

function CreateTask() {
  return (
<details className="panel create-panel" id="new-task" aria-labelledby="create-title"><summary className="panel-head create-toggle"><span id="create-title">新建任务</span></summary><form id="create-form" className="form"><p className="create-intro">选择设备和 Agent，确认基线分支；补充说明可选。</p>
        <div className="field"><label htmlFor="branch-choice">基线分支</label><div className="profile-row"><select id="branch-choice" required aria-describedby="branch-hint"><option value="">请选择基线分支</option><option value="__custom__">输入其他分支…</option></select><button id="reload-branches" type="button" className="button small">读取分支列表</button></div><div id="custom-branch-field" hidden><label htmlFor="branch">自定义基线分支</label><input id="branch" type="hidden" required autoComplete="off" spellCheck="false" placeholder="例如：dev/next" aria-describedby="branch-hint" /></div><small id="branch-hint" className="hint" role="status">默认沿用监控页的分支；可从列表选择，或选择“输入其他分支…”。</small></div>
        <div className="field"><label htmlFor="profile">验证设备</label><select id="profile" required><option value="">请选择设备</option></select><small id="profile-guidance" className="hint profile-guidance"></small></div>
        <div className="field" id="profile-backend-summary" aria-live="polite"><span className="hint">设备 Backend · 自动匹配</span><strong id="profile-backend">请先选择设备</strong><small id="profile-observation" className="hint"></small><a id="profile-resources-link" className="hint" href="/devices">缺少设备？前往设备资源页刷新采集</a></div><div className="actions"><button id="sync-ssh" type="button" className="button small">同步 SSH 配置</button></div><small id="ssh-sync-status" className="hint" role="status" aria-live="polite">读取本机 SSH 别名；同步后保留正在编辑的连接。</small>
        <details className="subtle-details machine-inventory"><summary>当前设备列表 <span id="machine-count">0</span></summary><div id="machine-inventory"></div><small className="hint">开发机用于承载看板，跳板机用于连接入口。选择计算节点后，系统会自动识别设备并准备任务目录。</small></details>
<div className="health"><strong id="health-status">正在检查本机 agent…</strong><button className="button small" id="health-check" type="button">检查 agent 连接</button><small id="health-note">任务保存在本机，可在此页面继续。</small></div>
        <div className="field"><label htmlFor="agent-provider">执行 Agent</label><select id="agent-provider"><option value="codex">Codex（默认）</option><option value="claude">Claude Code · API</option><option value="flagscale">FlagScale Agent · API</option></select><small id="provider-hint" className="hint">已有任务继续使用创建时选择的 agent。</small></div><div className="agent-toolbar"><small id="agent-config-state" className="hint"></small><button id="configure-agent" className="button small" type="button" hidden>配置 Agent</button></div>
        <details id="claude-settings-panel" className="subtle-details" hidden><summary>Claude 本机 API 配置</summary>
          <div className="field"><label htmlFor="claude-base-url">API Base URL</label><input id="claude-base-url" defaultValue="https://api.anthropic.com" autoComplete="off" spellCheck="false" /><small className="hint">需兼容 Anthropic API 协议。远端地址使用 HTTPS；HTTP 只允许本机 loopback。</small></div>
          <div className="field"><label htmlFor="claude-api-key">API Key</label><input id="claude-api-key" type="password" autoComplete="new-password" spellCheck="false" placeholder="留空保留已有 Key" /><small id="claude-key-state" className="hint">Key 仅在本机使用 Windows DPAPI 加密保存，不会回填。</small></div>
          <div className="field"><label htmlFor="claude-model">模型</label><input id="claude-model" defaultValue="sonnet" maxLength="200" autoComplete="off" spellCheck="false" /></div>
          <div className="field"><label htmlFor="claude-permission-mode">工具权限模式</label><select id="claude-permission-mode"><option value="acceptEdits">acceptEdits · 允许文件编辑</option><option value="dontAsk">dontAsk · 拒绝未明确允许的操作</option></select></div>
          <div className="field"><label htmlFor="claude-allowed-tools">明确允许的工具（每行一项）</label><textarea id="claude-allowed-tools" className="mono" spellCheck="false" defaultValue={"Read\nEdit\nWrite\nGlob\nGrep"} /><small className="hint">SSH 命令可显式配置 Bash(ssh *)。未获许可的操作会记录为拒绝，需要调整权限后跟进原任务。此模式不提供 Codex 的逐次审批。</small></div>
          <div className="field"><label htmlFor="claude-max-turns">每轮最大 Agent 步数</label><input id="claude-max-turns" type="number" defaultValue="80" min="1" max="500" /></div>
          <div className="actions"><button id="save-claude-settings" type="button" className="button small">保存本机配置</button><button id="delete-claude-key" type="button" className="button small danger">移除 Key</button></div>
          <div id="claude-settings-notice" className="notice" role="status"></div>
        </details>
        <details id="flagscale-settings-panel" className="subtle-details" hidden><summary>FlagScale Agent 本机 API 配置</summary>
          <div className="field"><label htmlFor="flagscale-llm-provider">API 协议</label><select id="flagscale-llm-provider"><option value="anthropic">Anthropic</option><option value="openai">OpenAI 兼容</option></select></div>
          <div className="field"><label htmlFor="flagscale-base-url">API Base URL</label><input id="flagscale-base-url" autoComplete="off" spellCheck="false" placeholder="与所选 API 协议匹配的地址" /><small className="hint">远端使用 HTTPS；HTTP 仅限本机 loopback。</small></div>
          <div className="field"><label htmlFor="flagscale-api-key">API Key</label><input id="flagscale-api-key" type="password" autoComplete="new-password" spellCheck="false" placeholder="留空保留已有 Key" /><small id="flagscale-key-state" className="hint">Key 仅在本机加密保存，不会回填。</small></div>
          <div className="field"><label htmlFor="flagscale-model">模型</label><input id="flagscale-model" maxLength="200" autoComplete="off" spellCheck="false" /></div>
          <details className="subtle-details"><summary>每轮执行预算</summary>
            <div className="field"><label htmlFor="flagscale-max-iterations">最大执行步数</label><input id="flagscale-max-iterations" type="number" min="1" /></div>
            <div className="field"><label htmlFor="flagscale-max-continuations">最大续写次数</label><input id="flagscale-max-continuations" type="number" min="0" /></div>
            <div className="field"><label htmlFor="flagscale-max-output-tokens">最大输出 tokens</label><input id="flagscale-max-output-tokens" type="number" min="1" /></div>
            <div className="field"><label htmlFor="flagscale-thinking-budget">思考 tokens 预算</label><input id="flagscale-thinking-budget" type="number" min="0" /></div>
            <div className="field"><label htmlFor="flagscale-time-budget-sec">每轮时间预算（秒，0 表示不设预算）</label><input id="flagscale-time-budget-sec" type="number" min="0" /></div>
          </details>
          <details className="subtle-details"><summary>本地路径（独立部署 / 仅 API 模式）</summary>
            <div className="field"><label htmlFor="flagscale-python-path">Python 解释器路径 <span style={{"fontWeight": "400", "color": "var(--muted)"}}>（可选）</span></label><input id="flagscale-python-path" autoComplete="off" spellCheck="false" placeholder="留空自动检测，或填绝对路径，例如 /usr/bin/python3" /><small className="hint">指向安装了 flagscale-agent 的 Python 解释器。留空时优先使用运行时配置，再退回 sys.executable。</small></div>
            <div className="field"><label htmlFor="flagscale-agent-path">FlagScale-Agent 仓库路径 <span style={{"fontWeight": "400", "color": "var(--muted)"}}>（可选）</span></label><input id="flagscale-agent-path" autoComplete="off" spellCheck="false" placeholder="留空自动检测，或填 FlagScale-Agent 的绝对路径" /><small className="hint">包含 flagscale_agent/skills/ 的本地 checkout 根目录。留空时依次在兄弟目录、HOME/GitHub 和 HOME/.agents/skills 下搜索。</small></div>
          </details>
          <p className="hint">跟进继续使用同一工作目录。执行中请等待本轮结束或先中断。</p>
          <div className="actions"><button id="save-flagscale-settings" type="button" className="button small">保存本机配置</button><button id="delete-flagscale-key" type="button" className="button small danger">移除 Key</button></div>
          <div id="flagscale-settings-notice" className="notice" role="status"></div>
        </details>
        <div className="field"><label htmlFor="goal">补充说明（可选）</label><textarea id="goal" placeholder="例如：优先处理 graph 模式的问题。留空时按默认适配与验收流程执行。"></textarea></div>
        <div id="create-policy" className="notice" role="status" hidden></div>
        <small id="automatic-hint" className="hint">将自动识别所选设备，准备远端工作目录和验收环境。无需填写 backend、远端目录或模型路径。</small>
        <details id="advanced-settings" className="subtle-details" style={{"margin": "16px 0"}}><summary>高级设置（可选）</summary><label className="return-option" htmlFor="custom-settings"><input id="custom-settings" type="checkbox" />使用自定义连接与验收配置</label><small className="hint">仅展开不改变自动配置。启用自定义模式后，可填写连接、backend 和模型路径，并手动预检。</small><fieldset id="custom-fields" disabled hidden style={{"border": "0", "margin": "12px 0 0", "padding": "0"}}>
        <div className="field"><label htmlFor="connection-mode">SSH 连接方式</label><select id="connection-mode"><option value="alias">已有 SSH 别名</option><option value="direct">填写新连接</option></select></div>
        <div id="alias-connection" className="connection-box"><div className="field"><label htmlFor="ssh-alias">SSH 别名</label><input id="ssh-alias" placeholder="例如：gpu_demo" autoComplete="off" spellCheck="false" /><small className="hint">使用本机 SSH 配置中的别名；认证由 SSH 配置提供。</small></div></div>
        <div id="direct-connection" className="connection-box" hidden>
          <div className="field"><label htmlFor="ssh-host">主机地址</label><input id="ssh-host" placeholder="开发平台提供的主机名或 IP" autoComplete="off" spellCheck="false" /></div>
          <div className="form-grid"><div className="field"><label htmlFor="ssh-user">登录用户</label><input id="ssh-user" placeholder="SSH 用户名" autoComplete="off" spellCheck="false" /></div><div className="field"><label htmlFor="ssh-port">端口</label><input id="ssh-port" type="number" defaultValue="22" min="1" max="65535" inputMode="numeric" /></div></div>
          <div className="field"><label htmlFor="identity-file">密钥文件路径 <span style={{"fontWeight": "400", "color": "var(--muted)"}}>（可选）</span></label><input id="identity-file" placeholder="本机已有私钥文件的路径" autoComplete="off" spellCheck="false" /><small className="hint">留空时使用 SSH agent 或已有认证配置。只填写文件路径。</small></div>
          <div className="field"><label htmlFor="jump-alias">跳板机别名 <span style={{"fontWeight": "400", "color": "var(--muted)"}}>（可选）</span></label><input id="jump-alias" placeholder="本机 SSH config 中的跳板机别名" autoComplete="off" spellCheck="false" /></div>
          <small className="hint">连接配置仅保存在本机，不保存密码。只填写密钥文件路径；首次连接请先在本机终端 SSH 登录并核对主机指纹。</small>
        </div>
        <div className="form-grid"><div className="field"><label htmlFor="backend">Backend</label><select id="backend"><option value="">请选择 backend</option><option value="cuda">NVIDIA / 英伟达</option><option value="ascend">Ascend / 昇腾</option><option value="enflame">Enflame / 燧原</option><option value="hygon">Hygon / 海光</option><option value="corex">iluvatar / 天数智芯</option><option value="kunlunxin">Kunlunxin / 昆仑芯</option><option value="metax">MetaX / 沐曦</option><option value="musa">Moore Threads / 摩尔线程</option><option value="sunrise">Sunrise / 曦望</option><option value="thead">T-Head / 平头哥</option><option value="tsingmicro">Tsingmicro / 清微</option></select></div></div>
        <div className="field"><label htmlFor="remote-workspace">远端源仓库目录（机器配置）</label><input id="remote-workspace" placeholder="例如：/workspace/vllm-plugin-FL" autoComplete="off" spellCheck="false" /><small className="hint">填写该机器上已存在的源仓库绝对路径。实际适配应使用独立任务目录，创建后由 agent 报告。</small></div>
        <div className="field"><label htmlFor="model-paths">模型路径 <span style={{"fontWeight": "400", "color": "var(--muted)"}}>（可选，JSON）</span></label><textarea id="model-paths" className="mono" spellCheck="false" placeholder='{"Qwen3.6-27B": "/models/Qwen3.6-27B"}'></textarea><small className="hint">模型名称对应验证机器上的路径，可填写多个模型。</small></div>
        <details className="subtle-details"><summary>机器配置名称 <span style={{"fontWeight": "400"}}>（可选）</span></summary><div className="field"><label htmlFor="profile-label">配置名称</label><div className="profile-row"><input id="profile-label" placeholder="例如：沐曦 C550 验证机" maxLength="120" /><button className="button small" id="save-profile" type="button">仅保存配置</button></div></div></details>
        <hr className="rule" /><div className="form-actions"><button className="button" id="check-machine" type="button">保存连接并检查</button></div><div id="connection-check" className="check-summary" aria-live="polite" hidden><h3 id="check-title">连接检查结果</h3><div id="check-items"></div><small id="check-note" className="hint"></small><details id="check-terminal" className="subtle-details" hidden><summary>在本机终端检查 SSH 登录</summary><pre id="check-terminal-command" className="event-text mono"></pre><small className="hint">在 PowerShell 中运行此命令，核对主机指纹并完成登录后，返回页面重新检查。</small></details></div></fieldset></details>
        <div className="form-actions"><button className="button primary" id="create-start" aria-describedby="create-readiness" type="submit">创建并启动任务</button><button className="button" id="create-only" type="button">仅创建，稍后启动</button></div><p id="create-readiness" className="readiness" role="status" aria-live="polite"></p><label className="return-option"><input id="auto-monitor" type="checkbox" />启动后进入监控页</label><small className="hint">agent 会跟进适配、运行 tools/adaptation-gate-cases 并归档结果。进展、授权和提问可在监控页处理；验收是否通过以真实证据为准。</small><div id="form-notice" className="notice" role="status"></div><a id="monitor-after-start" className="monitor-after-start" href="/" hidden>任务已下发，前往分支监控页 ↗</a>
      </form></details>
  );
}

function DeleteDialog() {
  return (
<dialog id="delete-dialog" className="delete-dialog" aria-labelledby="delete-title" aria-describedby="delete-description"><h2 id="delete-title">将任务移入回收站？</h2><p id="delete-task-name"></p><p className="management-note" id="delete-description">任务会从列表和监控中隐藏，可在回收站恢复。工作目录、日志、验收记录和 Codex 会话会保留；此操作不会停止远端任务。</p><div className="actions"><button className="button" id="cancel-delete" type="button">取消</button><button className="button danger" id="confirm-delete" type="button">移入回收站</button></div></dialog>
  );
}

export function Tasks() {
  const [list,setTaskList]=useState({rows:[]});
  useEffect(()=>mountTaskController(setTaskList),[]);
  return (<>
<div className="shell">
  <header className="topbar"><div className="brand"><span className="mark" aria-hidden="true">FL</span><span>Plugin-Workflow</span></div></header>
  <nav className="sitenav" aria-label="全站导航"><a href="/">设备</a><a href="/sessions">工作流</a><a href="/vllm">vLLM-Plugin-FL</a><a href="/sglang">SGLang-Plugin-FL</a></nav>
  <main>
    <h1>会话详情</h1>
    <div id="global-notice" className="notice" role="status" aria-live="polite"></div>
    <div className="session-detail-layout">

      <Workspace list={list} />
      <div hidden><CreateTask /></div>
    </div>
  </main>
</div>
<DeleteDialog />


  <div hidden aria-hidden="true"><a id="access-shares-link"></a><a id="devices-link"></a><a id="monitor-link"></a><a id="overview-link"></a><span id="shared-access-mode"></span><span id="share-logout"></span><label id="project-picker"></label><select id="project-select" aria-hidden="true"></select></div>
</>);
}
