"""Static SGLang example discovery; never import examples to inspect defaults."""
import unittest
from unittest.mock import patch

from fl_dashboard.monitoring.sglang_evidence import discover_cases


def discover(engine, concurrent=False):
    source = 'examples/model_' + ('concurrent' if concurrent else 'offline_inference') + '.py'
    text = '''import os
raise RuntimeError("source must not be executed")
MODEL_PATH = os.environ.get("MODEL_PATH", "/models/model-a")
TEXT_PROMPTS = ["Hello"]
VL_CASES = [{"image": "x.png", "question": "color?", "expected": ["red"]}]
ALL_MODES = ["text", "vl", "mixed"]
CONCURRENT_N = int(os.environ.get("CONCURRENT_N", "4"))
''' + engine
    return discover_cases(lambda sha, path: text, lambda sha, prefix: [source],
                          lambda sha, path: 'blob', 'sha', ['model-a'], ['examples'])


class SourceModeTest(unittest.TestCase):
    def test_environment_comparison_is_pinned_in_every_case(self):
        for default, mode in [('0', 'graph'), ('1', 'eager')]:
            for concurrent in (True, False):
                with self.subTest(default=default, concurrent=concurrent), patch.dict(
                    'os.environ', {'DISABLE_CUDA_GRAPH': '1' if default == '0' else '0'}
                ):
                    cases, warnings = discover('Engine(disable_cuda_graph=os.environ.get('
                                               f'"DISABLE_CUDA_GRAPH", "{default}") != "0", **extras)', concurrent)
                    self.assertEqual(warnings, [])
                    self.assertEqual(len(cases), 3 if concurrent else 2)
                    for case in cases:
                        self.assertEqual(case['modes'], [mode])
                        env = {'MODEL_PATH': '<model-path>', 'DISABLE_CUDA_GRAPH': default}
                        if concurrent:
                            env['CONCURRENT_N'] = '4'
                        self.assertEqual(case['environment'], env)

    def test_dynamic_or_conflicting_calls_reject_whole_source(self):
        for other in ('get_switch()', 'False', 'other.get("DISABLE_CUDA_GRAPH", "1") != "0"',
                      'os.environ.get("UNRELATED", "1") != "0"'):
            with self.subTest(other=other):
                cases, warnings = discover('Engine(disable_cuda_graph=True)\nEngine(disable_cuda_graph=' + other + ')')
                self.assertEqual(cases, [])
                self.assertTrue(any(w['source'].endswith('_offline_inference.py') for w in warnings))

    def test_missing_switch_not_ignored_alongside_an_explicit_switch(self):
        cases, warnings = discover('Engine(disable_cuda_graph=True)\nEngine(**unknown)')
        self.assertEqual(cases, [])
        self.assertTrue(warnings)
