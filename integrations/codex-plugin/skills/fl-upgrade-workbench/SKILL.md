---
name: fl-upgrade-workbench
description: Read vLLM-Plugin-FL and SGLang-Plugin-FL adaptation progress, PR and CI status, acceptance results, GPU fleet state, and task progress through the local FL workbench. Use also to open or manage its dashboard service. Model migration and GPU environment setup use their own workflows.
---

# FL adaptation workbench

Use the `fl_upgrade_dashboard` tool from MCP server `fl_upgrade_workflow`.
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
| Task progress | `/api/adaptation-tasks` |
| Agent connection health | `/api/codex-health` |
| Available agent providers | `/api/agent-providers` |

Responses are redacted summaries. There is no raw response mode, arbitrary URL,
task execution, or credential write tool. Check reported collection times,
errors, and stale or unknown states before describing results as current.
Distinguish a running server from successful collection, and CI results from
acceptance or gate evidence. An empty task or device list is not proof of a
successful collection round.

For the full interface, present or open the `dashboardUrl` returned by `status`.
Task creation, task execution, credentials, and other changes belong in that
browser workbench. The Harness sidebar remains a separate client of the same
service.
