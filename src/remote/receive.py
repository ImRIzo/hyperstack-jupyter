"""Receives an upload over SSH. Only ever adds or replaces the files it is sent; never deletes.

Usage: python3 -c <this file> <json: {"dest": folder, "roots": [names]}>
First prints what is already there, then reads files from stdin. Each file is one JSON line
{"p": path, "s": size, "m": mtime} followed by exactly s bytes. {"end": true} finishes.
"""
import errno
import json
import os
import shutil
import sys
import time

MARK = "@@HYPERSTACK@@"


def say(**data):
    print(MARK + json.dumps(data), flush=True)


def existing(dest, roots):
    found = {}
    for root in roots:
        top = os.path.join(dest, root)
        if os.path.isfile(top):
            st = os.stat(top)
            found[root] = [st.st_size, int(st.st_mtime)]
        for folder, _, names in os.walk(top):
            for name in names:
                path = os.path.join(folder, name)
                try:
                    st = os.stat(path)
                except OSError:
                    continue
                found[os.path.relpath(path, dest)] = [st.st_size, int(st.st_mtime)]
    return found


def free_bytes(path):
    while not os.path.exists(path):
        path = os.path.dirname(path)
    return shutil.disk_usage(path).free


def safe(relative):
    parts = relative.split("/")
    return bool(relative) and not relative.startswith("/") and not any(p in ("", ".", "..") for p in parts)


def main():
    options = json.loads(sys.argv[1])
    dest = os.path.abspath(os.path.expanduser(options["dest"]))
    say(dest=dest, free=free_bytes(dest), existing=existing(dest, options["roots"]))

    source = sys.stdin.buffer
    part = os.path.join(dest, ".hyperstack-upload-%d.part" % os.getpid())
    made = set()
    files = received = failed = 0
    problems = []
    last = time.time()
    try:
        while True:
            line = source.readline()
            if not line.endswith(b"\n"):
                return  # The connection ended. Whole files stay; the next upload continues from here.
            head = json.loads(line)
            if head.get("end"):
                say(done=True, files=files, bytes=received, failed=failed, problems=problems)
                return
            left = head["s"]
            out = None
            try:
                if not safe(head["p"]):
                    raise OSError("unsafe path")
                target = os.path.join(dest, head["p"])
                folder = os.path.dirname(target)
                if folder not in made:
                    os.makedirs(folder, exist_ok=True)
                    made.add(folder)
                out = open(part, "wb")
                while left:
                    chunk = source.read(min(left, 1 << 20))
                    if not chunk:
                        return
                    left -= len(chunk)
                    received += len(chunk)
                    out.write(chunk)
                    if time.time() - last > 0.5:
                        last = time.time()
                        say(files=files, bytes=received)
                out.close()
                os.utime(part, (head["m"], head["m"]))
                # Renamed only when complete, so a cut upload never leaves half a file under its real name.
                os.replace(part, target)
                files += 1
            except OSError as e:
                if e.errno in (errno.ENOSPC, errno.EDQUOT):
                    say(fatal="The GPU machine's disk is full.")
                    return
                failed += 1
                if len(problems) < 5:
                    problems.append("%s: %s" % (head["p"], e.strerror or e))
                while left:
                    chunk = source.read(min(left, 1 << 20))
                    if not chunk:
                        return
                    left -= len(chunk)
            finally:
                if out:
                    out.close()
            if time.time() - last > 0.5:
                last = time.time()
                say(files=files, bytes=received)
    finally:
        try:
            os.unlink(part)
        except OSError:
            pass


main()
