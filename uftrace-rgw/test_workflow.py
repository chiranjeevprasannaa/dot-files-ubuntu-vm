"""Offline checks. Destructive cases always use an isolated temporary HOME."""

import json
import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

BIN = Path(__file__).resolve().parents[1] / "bin"
sys.path.insert(0, str(BIN))
import rgw_analysis as analysis
import rgw_store as store


class Storage(unittest.TestCase):
    def setUp(self):
        tmp = tempfile.TemporaryDirectory()
        self.addCleanup(tmp.cleanup)
        self.home = Path(tmp.name)
        self.root = self.home / "uftrace-rgw-traces"
        self.root.mkdir(mode=0o700)
        self.outside = self.home / "protected"
        self.outside.mkdir()
        (self.outside / "important").write_text("protected")
        self.run_dir = self.root / "managed"
        self.run_dir.mkdir()
        (self.run_dir / "metadata.json").write_text(
            json.dumps(dict(name="managed", state="complete", id="a" * 32))
        )
        (self.run_dir / "external").symlink_to(self.outside)
        (self.root / "link").symlink_to(self.outside)

    def cli(self, *args, reply=""):
        return subprocess.run(
            [BIN / "uftrace-rgw", *args],
            env=dict(os.environ, HOME=str(self.home)),
            text=True,
            capture_output=True,
            input=reply,
        )

    def test_clean(self):
        response = self.cli("clean", reply="n\n")
        self.assertIn("Delete these", response.stdout)
        self.assertTrue(self.run_dir.exists())
        state = self.root / ".active"
        state.write_text('{"active":true}')
        self.assertNotEqual(self.cli("clean", "--yes").returncode, 0)
        self.assertTrue(self.run_dir.exists())
        state.unlink()
        self.assertEqual(self.cli("clean", "--yes").returncode, 0)
        self.assertFalse(self.run_dir.exists())
        self.assertEqual((self.outside / "important").read_text(), "protected")
        self.assertTrue((self.root / "link").is_symlink())

    def test_root(self):
        self.root.rename(self.home / "saved")
        self.root.symlink_to(self.home / "saved")
        self.assertNotEqual(self.cli("clean", "--yes").returncode, 0)
        self.assertTrue(self.run_dir.exists())

    def test_bad_names(self):
        for s in ("..", "../ceph", "/tmp/x", "a/b", "-option", "", "x" * 81):
            with self.assertRaises(ValueError):
                store.path_for(s)

    def test_log(self):
        save = store.LOG
        try:
            store.LOG = self.home / "log"
            store.LOG.touch()
            cursor = store.log_cursor()
            store.LOG.write_text(
                '2026-12-23T00:01:00.010+0530 beast "PUT /bucket/key?uploadId=private&partNumber=3&X-Amz-Signature=private HTTP/1.1" 200 1\n'
            )
            result = store.access(cursor)
            self.assertEqual(result[0]["query"], ["uploadId", "partNumber=3"])
            self.assertNotIn("private", json.dumps(result))
        finally:
            store.LOG = save


class Analysis(unittest.TestCase):
    def test_threads_and_recursion(self):
        rows = [
            (1, 0, 10, "process_request", {}),
            (2, 1, 9, "foo", {}),
            (3, 2, 5, "foo", {}),
            (11, 3, 12, "process_request", {}),
        ]
        rs = list(analysis.requests(42, rows))
        self.assertEqual(len(rs), 2)
        self.assertEqual([c["parent"] for c in rs[0]["calls"]], [None, 0, 1])
        self.assertEqual([c["self"] for c in rs[0]["calls"]], [2, 5, 2])

    def test_ambiguous(self):
        spans = [
            (0, 0, 100, "RGWHandler_REST_Obj_S3::op_get", {}),
            (1, 1, 90, "RGWHandler_REST_Obj_S3::get_obj_op", {}),
        ]
        rs = [next(analysis.requests(t, spans)) for t in [1, 2]]
        analysis.classify(rs, dict(access=[dict(method="GET", end=0.0001)], wall_offset=0))
        self.assertTrue(all(r["label"] == "GetObject" and "http" not in r for r in rs))


if __name__ == "__main__":
    unittest.main()
