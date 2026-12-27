import json
import os
import pathlib
import subprocess
import sys
import tempfile
import unittest

SOURCE = (pathlib.Path(__file__).parent.parent / "src" / "remote" / "receive.py").read_text()


def frame(path, data, size=None):
    return json.dumps({"p": path, "s": len(data) if size is None else size, "m": 1000}).encode() + b"\n" + data


END = b'{"end": true}\n'


class ReceiveTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.dest = os.path.join(self.tmp.name, "data sets")

    def receive(self, stream):
        out = subprocess.run([sys.executable, "-I", "-c", SOURCE, json.dumps({"dest": self.dest, "roots": ["d"]})],
                             input=stream, stdout=subprocess.PIPE, check=True).stdout.decode()
        return [json.loads(line.split("@@", 2)[2]) for line in out.splitlines()]

    def files(self):
        return sorted(os.path.relpath(os.path.join(f, n), self.dest) for f, _, ns in os.walk(self.dest) for n in ns)

    def test_files_arrive_and_are_recognised_next_time(self):
        replies = self.receive(frame("d/a b.txt", b"hello\n{") + frame("d/empty", b"") + END)
        self.assertEqual((replies[-1]["files"], replies[-1]["failed"]), (2, 0))
        self.assertEqual(self.receive(END)[0]["existing"], {"d/a b.txt": [7, 1000], "d/empty": [0, 1000]})

    def test_a_cut_stream_keeps_whole_files_only(self):
        self.receive(frame("d/whole", b"1234") + frame("d/half", b"12", size=4))
        self.assertEqual(self.files(), ["d/whole"])

    def test_paths_cannot_leave_the_folder(self):
        replies = self.receive(frame("../out", b"x") + frame("/tmp/out", b"x") + frame("d/ok", b"x") + END)
        self.assertEqual((replies[-1]["files"], replies[-1]["failed"]), (1, 2))
        self.assertEqual(self.files(), ["d/ok"])
        self.assertEqual(os.listdir(self.tmp.name), ["data sets"])


if __name__ == "__main__":
    unittest.main()
