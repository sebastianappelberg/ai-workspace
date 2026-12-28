"""scripts/hetzner-lifecycle.py."""
import contextlib
import io
import json
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest.mock import patch

from operations_tests.helpers import lifecycle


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
