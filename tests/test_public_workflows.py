import unittest

from fl_dashboard.services.public_workflows import public_runs


class PublicWorkflowTests(unittest.TestCase):
    def test_precision_kind_is_public_but_its_evidence_is_private(self):
        data = {'runs': [dict(project_id='a', kind='precision_check', evidence='private', prompt='private')]}
        row, = public_runs(data, 'a')['runs']
        self.assertEqual(row['kind'], 'precision_check')
        self.assertNotIn('private', str(row))

    def test_selects_project_and_never_copies_free_text(self):
        row = dict(project_id='a', kind='version_upgrade', executor='harness', backend='cuda',
                   status='running', started_at='2026-11-10T13:12:10+00:00')
        mixed = [dict(row, project_id='b'), dict(row, ticket='private', goal='private'),
                 dict(row, backend=['private'], status='private', started_at='private')]
        first, second = public_runs({'runs': mixed}, 'a')['runs']
        self.assertEqual(first, {k: v for k, v in row.items() if k != 'project_id'})
        self.assertEqual((second['backend'], second['status'], second['started_at']), (None,) * 3)

    def test_invalid_upstream_not_empty(self):
        with self.assertRaises(ValueError):
            public_runs({'error': 'private'}, 'a')
