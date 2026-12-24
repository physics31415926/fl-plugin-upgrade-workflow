"""Private task-picker projection. Nothing here may discover or probe a resource."""
from fl_dashboard.agents.composite_sessions import CompositeSessionManager
from fl_dashboard.resources.task_devices import supported_backends


def task_options(project, fleet):
    sessions = project.sessions
    if isinstance(sessions, CompositeSessionManager):
        owners = sessions._provider_managers()
    else:
        owners = (("codex", sessions),)

    # Manager configuration and last-known health are advisory. Creation still
    # validates the provider, profile id, allocation and connection at launch.
    providers = {}
    for name, owner in owners:
        health = getattr(owner, "_health", None) or {}
        configured = owner is not None and bool(getattr(owner, "executable", True))
        providers[name] = {"available": configured and health.get("available", True) is True,
                           "error": None if configured else "任务执行器未配置"}

    policies = next((owner.backend_task_policies for _, owner in owners
                     if hasattr(owner, "backend_task_policies")), {})
    return {"project_id": project.id, "available": sessions is not None,
            "default_branch": getattr(sessions, "default_branch", None) or project.default_branch,
            "backends": sorted(supported_backends(project)) if sessions is not None else [],
            "backend_task_policies": {backend: {key: policy.get(key) for key in
                                      ("mode", "branch", "reason", "pr", "pr_url")}
                                      for backend, policy in policies.items()},
            "providers": providers,
            "machine_profiles": fleet.cached_task_profiles(project.id) if sessions is not None else []}
