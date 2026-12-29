"""Re-evaluate the latest reported attempts without modifying workflow receipts."""
import argparse
import json
from pathlib import Path
import sys
from urllib.parse import urlencode

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
from fl_dashboard.projects.project_registry import ProjectRegistry
from fl_dashboard.services.flflow import Engine, WorkflowError
from fl_dashboard.services.workflow_runs import WorkflowRuns


def preview(project, directory, run_id):
    def disallow_save(*_):
        raise RuntimeError("Read-only preview cannot save a receipt")

    store = WorkflowRuns(directory, disallow_save, recover=False)
    row = store.rows.get(run_id)
    if not row or row.get('project_id') != project.id or row.get('executor') not in ('harness', 'flagscale'):
        raise ValueError('No matching Harness run in this project')
    reports = {c['step']: c for c in row.get('checkpoints', ())
               if c.get('source') == 'agent' and c.get('status') == 'reported'}
    results = []
    for step, report in sorted(reports.items()):
        audit = store.preview_checkpoint(project, run_id, step, report['attempt'])
        results.append({key: audit[key] for key in ('step', 'attempt', 'status', 'reason')})
    return results


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument('--projects', required=True, type=Path, help='Private projects configuration')
    parser.add_argument('--state-dir', required=True, type=Path, help='Directory containing workflow-receipts.json')
    parser.add_argument('--project', required=True)
    parser.add_argument('--run', required=True, help='Harness run ID (not the agent session ID)')
    args = parser.parse_args()
    registry = ProjectRegistry.from_config(args.projects, read_only=True)
    try:
        project = registry.select(urlencode({'project': args.project}))
        # The read-only registry intentionally omits engines. Attach only the
        # configured project's status reader; never start or resume a worker.
        config = json.loads(args.projects.read_text(encoding='utf-8'))
        spec = next(p for p in config['projects'] if p['id'] == project.id)
        if spec.get('workflow_config'):
            try:
                project.workflow = Engine(args.projects.resolve().parent / spec['workflow_config'])
            except (OSError, WorkflowError, ValueError):
                project.workflow = None  # Same fail-closed outcome as the controller.
        results = preview(project, args.state_dir, args.run)
        print(json.dumps({'preview_only': True, 'results': results}, ensure_ascii=False, indent=2))
    finally:
        registry.close()


if __name__ == '__main__':
    main()
