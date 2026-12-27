import importlib.util
import json
import os
import pathlib
import subprocess
import tempfile
import unittest

path = pathlib.Path(__file__).parent.parent / "src" / "remote" / "helper.py"
spec = importlib.util.spec_from_file_location("helper", path)
helper = importlib.util.module_from_spec(spec)
spec.loader.exec_module(helper)


class HelperTests(unittest.TestCase):
    def test_log_tail_hides_tokens(self):
        with tempfile.NamedTemporaryFile("w", delete=False) as f:
            f.write("http://127.0.0.1:6969/?token=abc123\nhttp://x/lab?token=zzz&a=1\n")
        text = helper.log_tail(f.name)
        os.unlink(f.name)
        self.assertNotIn("abc123", text)
        self.assertNotIn("zzz", text)

    def test_only_the_process_we_started_counts_as_ours(self):
        with tempfile.TemporaryDirectory() as folder:
            helper.STATE_DIR = folder
            child = subprocess.Popen(["sleep", "30"])
            try:
                def write(started):
                    with open(helper.state_file(1), "w") as f:
                        json.dump({"pid": child.pid, "startedAt": started}, f)
                self.assertFalse(helper.is_ours(1, child.pid))
                write(helper.started_at(child.pid))
                self.assertTrue(helper.is_ours(1, child.pid))
                self.assertFalse(helper.is_ours(1, os.getpid()))
                write("1")  # same pid, different process start: a recycled pid
                self.assertFalse(helper.is_ours(1, child.pid))
            finally:
                child.kill()
                child.wait()

    def test_flavours_follow_what_is_installed(self):
        real = helper.installed
        try:
            helper.installed = lambda m: m == "notebook"
            self.assertEqual(helper.flavours("auto"), ["notebook"])
            self.assertEqual(helper.flavours("lab"), [])
            helper.installed = lambda m: True
            self.assertEqual(helper.flavours("auto"), ["lab", "notebook"])
        finally:
            helper.installed = real

    def test_idle_kernels_expire_only_after_vs_code_is_gone(self):
        def k(state="idle", connections=0):
            return [{"id": "a", "execution_state": state, "connections": connections}]
        t = helper.IdleTracker()
        self.assertEqual(t.expired(k(connections=1), 0, 60), [])
        self.assertEqual(t.expired(k(), 1000, 60), [])  # idle for long, but only just alone
        self.assertEqual(t.expired(k(connections=1), 1050, 60), [])  # came back
        self.assertEqual(t.expired(k(), 1100, 60), [])
        self.assertEqual(t.expired(k(), 1160, 60), ["a"])

    def test_running_work_is_never_stopped_and_its_results_are_kept(self):
        def k(state="idle", connections=0):
            return [{"id": "a", "execution_state": state, "connections": connections}]
        for connections in (0, 1):  # still running after the drop, or finished in the moment of it
            t = helper.IdleTracker()
            t.expired(k("busy", connections), 0, 60)
            self.assertEqual(t.expired(k("busy"), 10 ** 6, 60) if not connections else [], [])
            now = 10 ** 6 + 30
            self.assertEqual(t.expired(k(), now, 60), [])
            self.assertEqual(t.expired(k(), now + 3600, 60), [])
            self.assertEqual(t.expired(k(), now + helper.KEEP_RESULTS_SECONDS, 60), ["a"])

    def test_unknown_connection_count_means_in_use(self):
        t = helper.IdleTracker()
        for now in (0, 10 ** 6):
            self.assertEqual(t.expired([{"id": "a", "execution_state": "idle"}], now, 60), [])


if __name__ == "__main__":
    unittest.main()
