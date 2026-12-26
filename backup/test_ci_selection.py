import json
import os
from pathlib import Path
import textwrap
import unittest
from unittest.mock import patch


class RestoreFixtureSelectionTests(unittest.TestCase):
    def test_fixture_selection_and_aggregate(self):
        workflow = (Path(__file__).resolve().parents[1] / '.github/workflows/ci.yml').read_text()
        fixtures = workflow.split('  restore-fixtures:\n', 1)[1].split('  ci-ok:\n', 1)[0]
        self.assertIn("if: github.event_name != 'pull_request' || "
                      "needs.changes.outputs.full_run == 'true' || "
                      "fromJSON(needs.changes.outputs.areas).backup", fixtures)
        script = workflow.split("          python3 -I - <<'PY'\n", 1)[1].split('\n          PY', 1)[0]
        code = compile(textwrap.dedent(script), 'ci-ok', 'exec')

        def check_aggregate(event, full_run, areas, *, restore_result, worker_result, should_fail):
            jobs = {
                'changes': {'result': 'success', 'outputs': {
                    'full_run': str(full_run).lower(),
                    'areas': json.dumps(areas),
                }},
                'unit': {'result': 'success'},
                'security': {'result': 'success'},
                'restore-fixtures': {'result': restore_result},
                'worker': {'result': worker_result},
            }
            with patch.dict(os.environ, {'NEEDS': json.dumps(jobs), 'EVENT_NAME': event}):
                if should_fail:
                    with self.assertRaises(AssertionError):
                        exec(code, {})
                else:
                    exec(code, {})

        for event, full_run, backup, selected in (
            ('push', False, False, True),
            ('schedule', False, False, True),
            ('workflow_dispatch', False, False, True),
            ('pull_request', False, False, False),
            ('pull_request', True, False, True),
            ('pull_request', False, True, True),
        ):
            for result in ('success', 'skipped', 'failure'):
                with self.subTest(event=event, full_run=full_run, backup=backup, result=result):
                    check_aggregate(
                        event, full_run, {'backup': backup},
                        restore_result=result, worker_result='success',
                        should_fail=result == 'failure' or (selected and result == 'skipped'),
                    )

        for worker, result, should_fail in (
            (False, 'skipped', False),
            (True, 'success', False),
            (True, 'skipped', True),
        ):
            with self.subTest(worker=worker, result=result):
                check_aggregate(
                    'pull_request', False, {'backup': False, 'worker': worker},
                    restore_result='skipped', worker_result=result, should_fail=should_fail,
                )
