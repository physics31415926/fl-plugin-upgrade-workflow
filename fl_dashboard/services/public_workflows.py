"""Project-scoped LAN workflow summaries. Never proxy raw run records."""
import http.client
import json
import re
from urllib.parse import urlsplit

from fl_dashboard.services.share_gateway import MAX_RESPONSE, validate_control_url


_VALUES = {
    'kind': {'version_upgrade', 'backend_adapt', 'precision_check'},
    'executor': {'harness', 'flagscale', 'codex'},
    'status': set('idle pending queued prepared starting accepted running disconnected paused waiting_input waiting_approval interrupting interrupted failed error cancelled canceled completed done succeeded success stopped blocked'.split()),
    'backend': set('cuda ascend kunlunxin metax enflame musa tsingmicro thead corex hygon sunrise rocm'.split()),
}
_STAMP = re.compile(r'[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(?:\.[0-9]{1,6})?(?:Z|[+-][0-9]{2}:[0-9]{2})')


def public_runs(data, project_id):
    if not isinstance(data, dict) or not isinstance(data.get('runs'), list):
        raise ValueError('Invalid workflow response')
    rows = []
    for run in data['runs']:
        if not isinstance(run, dict) or run.get('project_id') != project_id:
            continue
        row = {}
        for key, choices in _VALUES.items():
            value = run.get(key)
            row[key] = value if isinstance(value, str) and value in choices else None
        stamp = run.get('started_at')
        row['started_at'] = stamp if isinstance(stamp, str) and _STAMP.fullmatch(stamp) else None
        rows.append(row)
    return {'runs': rows}


def read_public_workflows(control_url, project_id):
    control = urlsplit(validate_control_url(control_url))
    conn = http.client.HTTPConnection(control.hostname, control.port, timeout=6)
    try:
        conn.request('GET', '/api/workflow-runs', headers={'Connection': 'close'})
        response = conn.getresponse()
        if response.status != 200:
            raise ValueError('Invalid workflow response')
        raw = response.read(MAX_RESPONSE + 1)
        if len(raw) > MAX_RESPONSE:
            raise ValueError('Invalid workflow response')
        return public_runs(json.loads(raw), project_id)
    finally:
        conn.close()
