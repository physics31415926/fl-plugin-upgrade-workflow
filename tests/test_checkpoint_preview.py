import json
from pathlib import Path
from tempfile import TemporaryDirectory
from types import SimpleNamespace
import unittest

from scripts.preview_checkpoints import preview


class CheckpointPreviewTests(unittest.TestCase):
    def test_legacy_evidence_is_read_only_and_only_latest_attempts_are_shown(self):
        project = SimpleNamespace(id='demo', workflow=None, monitor=None)
        with TemporaryDirectory() as directory:
            path = Path(directory) / 'workflow-receipts.json'
            reports = [dict(label='环境准备', step=1, attempt=i, status='reported', source='agent',
                            summary='completed', evidence='historical conversation', at='2025-01-02T12:00:00Z')
                       for i in (1, 2)]
            initial = dict(run_id='run', project_id='demo', executor='harness', kind='version_upgrade',
                           steps=['环境准备'], status='idle', started_at='2025-01-01T12:00:00Z', checkpoints=reports)
            path.write_text(json.dumps({'run': initial}), encoding='utf-8')
            original = path.read_bytes()
            result, = preview(project, path.parent, 'run')
            self.assertEqual((result['step'], result['attempt'], result['status']), (1, 2, 'reported'))
            self.assertTrue(result['reason'])
            with self.assertRaises(ValueError):
                preview(SimpleNamespace(id='other'), path.parent, 'run')
            self.assertEqual(path.read_bytes(), original)
