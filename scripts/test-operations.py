#!/usr/bin/env python3
"""Local-only checks: no cloud requests, SSH, Docker, or service mutations."""
import contextlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from types import SimpleNamespace
from unittest.mock import patch


spec = importlib.util.spec_from_file_location("lifecycle", Path(__file__).with_name("hetzner-lifecycle.py"))
lifecycle = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lifecycle)


class LifecycleTests(unittest.TestCase):
    def setUp(self):
        self.temp = tempfile.TemporaryDirectory()
        self.addCleanup(self.temp.cleanup)
        self.receipt = str(Path(self.temp.name) / "receipt.json")
        Path(self.receipt).write_text(json.dumps({"server_id": 12, "snapshot_id": 34, "primary_ip_ids": [56]}))
        self.args = SimpleNamespace(receipt=self.receipt, restoration_tested=True, confirm="DELETE:12:SNAPSHOT:34")

    def test_confirmation_precedes_cloud_mutation(self):
        self.args.confirm = "yes"
        with patch.object(lifecycle, "api") as api:
            with self.assertRaises(RuntimeError):
                lifecycle.down(self.args)
            api.assert_not_called()

    def test_unfinished_snapshot_never_deletes_server(self):
        with patch.object(lifecycle, "api", return_value={"image": {"status": "creating", "type": "snapshot"}}) as api:
            with self.assertRaises(RuntimeError):
                lifecycle.down(self.args)
            self.assertEqual([call.args[0] for call in api.call_args_list], ["GET"])

    def test_running_server_never_deleted(self):
        with patch.object(lifecycle, "api", side_effect=[
            {"image": {"status": "available", "type": "snapshot", "created_from": {"id": 12}}},
            {"server": {"status": "running"}},
        ]) as api:
            with self.assertRaises(RuntimeError):
                lifecycle.down(self.args)
            self.assertTrue(all(call.args[0] == "GET" for call in api.call_args_list))

    def test_only_recorded_unassigned_ip_is_deleted(self):
        with patch.object(lifecycle, "api", side_effect=[
            {"image": {"status": "available", "type": "snapshot", "created_from": {"id": 12}}},
            {"server": {"status": "off"}}, {},
            {"primary_ip": {"assignee_id": None}}, {},
        ]) as api, contextlib.redirect_stdout(io.StringIO()):
            lifecycle.down(self.args)
            deletes = [call.args[1] for call in api.call_args_list if call.args[0] == "DELETE"]
            self.assertEqual(deletes, ["/servers/12", "/primary_ips/56"])


class ReportingTests(unittest.TestCase):
    def test_report_has_shared_run_id_bounded_output_and_exit_status(self):
        reports = []

        report_spec = importlib.util.spec_from_file_location("report_job", Path(__file__).with_name("report-job.py"))
        report_job = importlib.util.module_from_spec(report_spec)
        report_spec.loader.exec_module(report_job)

        def fake_urlopen(request, timeout):
            reports.append((request.get_header("Authorization"), json.loads(request.data)))
            return io.BytesIO(b"{}")

        args = [
            "report-job.py", "--url", "http://127.0.0.1:3000", "--monitor", "test-monitor",
            "--max-output-bytes", "100", "--", sys.executable, "-c",
            "import os,sys; assert 'WORKSPACE_REPORT_TOKEN' not in os.environ; print('x'*10000); sys.exit(7)",
        ]
        stdout = io.TextIOWrapper(io.BytesIO())
        stderr = io.TextIOWrapper(io.BytesIO())
        with patch.object(sys, "argv", args), patch.dict(os.environ, {"WORKSPACE_REPORT_TOKEN": "local-test-token"}), \
             patch.object(report_job.urllib.request, "urlopen", side_effect=fake_urlopen), \
             patch.object(sys, "stdout", stdout), patch.object(sys, "stderr", stderr):
            exit_code = report_job.main()
        self.assertEqual(exit_code, 7)
        self.assertEqual([value[1]["event"] for value in reports], ["start", "failure"])
        self.assertEqual(reports[0][1]["runId"], reports[1][1]["runId"])
        self.assertLess(len(reports[1][1]["output"]), 200)
        self.assertEqual(reports[0][0], "Bearer local-test-token")



if __name__ == "__main__":
    unittest.main()
