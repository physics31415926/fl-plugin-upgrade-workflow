---
name: fl-upgrade-workbench
description: Open the interactive FL workbench inside Codex or read vLLM-Plugin-FL and SGLang-Plugin-FL adaptation progress, PR and CI status, acceptance results, GPU fleet state, and task progress. Use also to refresh monitoring or manage its dashboard service. Model migration and GPU environment setup use their own workflows.
---

# FL adaptation workbench

When the user asks to open the workbench, see its page, or interact visually,
call `fl_upgrade_open` with an empty object. It renders the packaged MCP App
inside Codex with the shared dashboard header, project navigation,
device status, workflow runs, and per-project adaptation progress.
Devices are shared. Workflow runs and FlagScale sessions list unarchived records
across projects and branches. Choose the target project and branch in New Workflow.
For handoffs, use the needs-attention filter to locate the first blocking
checkpoint, authorization request or interrupted session. A missing report on an
active step is expected. A completed session alone does not prove acceptance.
Inspect evidence and resume the original session from the local workbench.
Adaptation tasks are under the project's Tasks tab. Never substitute task rows for workflow runs.
The header's refresh control reads snapshots. Reload reopens the installed UI and
preserves the current selection. Check for updates queries GitHub only on click.
The separate Update button downloads, verifies and installs the checked version
through the Codex CLI for local marketplace installs. The workbench switches to
the installed service and reloads automatically on the same connection. Retry a
failed UI reload with Reload. Restart Codex only when prompted by an older or
incompatible service. This does not update the dashboard checkout.
Do not substitute a plain URL for the requested plugin page. Hosts supporting
entrypoints can also open it from the plugin's global or conversation entry.

Use the `fl_upgrade_dashboard` tool from MCP server `fl_upgrade_workflow`
for direct status and data queries.
It reads the existing local dashboard and manages a dashboard process when needed;
installation itself does not clone repositories or start the service.

Call `status` to discover `configured`, `configReason`, `running`, `managed`,
`adopted`, and `dashboardUrl`. If the requested work needs a stopped, configured
service, use `start`. A running dashboard started by Harness or another instance
is reused. `stop` can stop only the process started by this MCP instance; ending
the chat leaves the shared service running.

If configuration is missing, explain `configReason`. The user can run
`python -B scripts/configure.py` in the dashboard checkout to create its local
configuration. Checkout and interpreter settings come from the installed local
settings or `FL_WORKFLOW_*` environment variables; do not guess a checkout or
clone one as a side effect of checking status.

For `read`, use one of these paths and supply `project` and `branch` when relevant:

| Need | Path |
| --- | --- |
| Discover project IDs | `/api/projects` |
| Cross-project progress | `/api/projects-status` |
| Available features | `/api/capabilities` |
| Tracked branches | `/api/branches` |
| Branch PR, CI, acceptance and gates | `/api/branch-status` |
| GPU fleet and availability | `/api/devices` |
| Workflow runs, including precision alignment | `/api/workflow-runs` (requires project, optional branch) |
| Unarchived FlagScale session summaries | `/api/flagscale-sessions` (requires project, optional branch) |
| Task progress | `/api/adaptation-tasks` |
| Agent connection health | `/api/codex-health` |
| Available agent providers | `/api/agent-providers` |

For an explicit request to collect new monitoring data, use `fl_upgrade_refresh`
with `target: branch` or `target: devices`, plus the selected project and optional
branch. Collection runs in the background; poll the relevant read endpoint,
honor `collection.refreshing`/`throttled`, and keep the last successful timestamp.
Reading or opening the page alone should not trigger a new collection round.

Responses are redacted summaries. There is no raw response mode, arbitrary URL,
task execution, or credential write tool. Check reported collection times,
errors, and stale or unknown states before describing results as current.
Distinguish a running server from successful collection, and CI results from
acceptance or gate evidence. An empty task or device list is not proof of a
successful collection round.

For precision alignment (`precision_check`), use the Workflow view to check
progress or open the scoped creation form. The user chooses a target backend
and confirms launch in the browser. Both projects use `infer-precision-check`
from FlagScale-Agent. A completed session or recorded step does not establish
precision. Review the final evidence for generated behavior, fixed-prefix
numerical consistency, task quality and serving functionality independently.

For task management beyond the embedded page, present or open the
`dashboardUrl` returned by `status`.
Task creation, task execution, credentials, and other changes belong in that
browser workbench. The Harness sidebar remains a separate client of the same
service.
