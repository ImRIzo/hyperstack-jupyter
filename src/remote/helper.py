"""Runs on the GPU machine, sent over SSH on stdin. Nothing is installed or left behind
except the Jupyter log and a small state file for servers this extension starts.

Usage: python - <action> <json-options>
Prints exactly one line starting with @@HYPERSTACK@@ followed by JSON.
"""
import csv
import glob
import http.client
import json
import os
import re
import shutil
import signal
import socket
import subprocess
import sys
import sysconfig
import time
from importlib import util as importlib_util

MARK = "@@HYPERSTACK@@"
STATE_DIR = os.path.expanduser("~/.cache/hyperstack-jupyter")


def reply(**data):
    print(MARK + json.dumps(data), flush=True)
    sys.exit(0)


def version_of(dist):
    try:
        from importlib import metadata
        return metadata.version(dist)
    except Exception:
        return None


def installed(module):
    try:
        return importlib_util.find_spec(module) is not None
    except Exception:
        return False


def python_info():
    return {
        "path": sys.executable,
        "version": "%d.%d.%d" % sys.version_info[:3],
        "isEnvironment": sys.prefix != sys.base_prefix or os.path.isdir(os.path.join(sys.prefix, "conda-meta")),
        "externallyManaged": sys.prefix == sys.base_prefix
        and os.path.exists(os.path.join(sysconfig.get_path("stdlib"), "EXTERNALLY-MANAGED")),
    }


def packages():
    found = {}
    for key, module, dist in (
        ("jupyterlab", "jupyterlab", "jupyterlab"),
        ("notebook", "notebook", "notebook"),
        ("ipykernel", "ipykernel", "ipykernel"),
    ):
        found[key] = (version_of(dist) or "installed") if installed(module) else None
    return found


# ---------------------------------------------------------------- servers

def runtime_dirs():
    dirs = [os.path.expanduser("~/.local/share/jupyter/runtime")]
    try:
        from jupyter_core.paths import jupyter_runtime_dir
        dirs.insert(0, jupyter_runtime_dir())
    except Exception:
        pass
    return list(dict.fromkeys(dirs))


def get_status(port, path, token=None, timeout=3):
    # http.client ignores proxy settings, which must not apply to loopback.
    conn = http.client.HTTPConnection("127.0.0.1", port, timeout=timeout)
    try:
        conn.request("GET", path, headers={"Authorization": "token " + token} if token else {})
        return conn.getresponse().status
    except Exception:
        return None
    finally:
        conn.close()


def interpreter_dir(pid):
    """Folder of the Python that runs the process, or None when it cannot be told."""
    try:
        with open("/proc/%d/cmdline" % pid, "rb") as f:
            exe = f.read().split(b"\0")[0].decode()
    except (OSError, UnicodeDecodeError):
        return None
    return os.path.realpath(os.path.dirname(exe)) if exe.startswith("/") else None


def same_interpreter(pid):
    theirs = interpreter_dir(pid)
    return theirs is None or theirs == os.path.realpath(os.path.dirname(sys.executable))


def servers():
    """Running Jupyter servers whose token works. Notebook 6 writes nbserver-*, newer ones jpserver-*."""
    found = {}
    for folder in runtime_dirs():
        for pattern in ("jpserver-*.json", "nbserver-*.json"):
            for name in glob.glob(os.path.join(folder, pattern)):
                try:
                    with open(name) as f:
                        info = json.load(f)
                    pid, port = int(info["pid"]), int(info["port"])
                    os.kill(pid, 0)
                except (OSError, ValueError, KeyError, TypeError):
                    continue
                if port in found:
                    continue
                base = info.get("base_url") or "/"
                token = info.get("token") or ""
                if get_status(port, base + "api/kernelspecs", token) != 200:
                    continue
                found[port] = {
                    "port": port,
                    "pid": pid,
                    "token": token,
                    "baseUrl": base,
                    "sameInterpreter": same_interpreter(pid),
                    "public": (info.get("hostname") or "") not in ("127.0.0.1", "localhost", "::1"),
                    "ours": is_ours(port, pid),
                }
    return list(found.values())


def port_free(port):
    with socket.socket() as s:
        s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
        try:
            s.bind(("127.0.0.1", port))
            return True
        except OSError:
            return False


# ------------------------------------------- tracking what we started

def started_at(pid):
    try:
        with open("/proc/%d/stat" % pid) as f:
            return f.read().rsplit(")", 1)[1].split()[19]
    except (OSError, IndexError):
        return None


def state_file(port):
    return os.path.join(STATE_DIR, "server-%d.json" % port)


def is_ours(port, pid):
    try:
        with open(state_file(port)) as f:
            state = json.load(f)
        return state["pid"] == pid and state["startedAt"] is not None and state["startedAt"] == started_at(pid)
    except (OSError, ValueError, KeyError, TypeError):
        return False


def log_tail(path):
    try:
        with open(path, errors="replace") as f:
            text = "".join(f.readlines()[-25:])
    except OSError:
        return ""
    return re.sub(r"(token=)[^\s&\"']+", r"\1[hidden]", text)


# ---------------------------------------------------------------- actions

def flavours(preferred):
    order = [preferred] if preferred in ("lab", "notebook") else ["lab", "notebook"]
    module = {"lab": "jupyterlab", "notebook": "notebook"}
    return [f for f in order if installed(module[f])]


def launch(flavour, port, deadline):
    classic = flavour == "notebook" and (version_of("notebook") or "7").split(".")[0] in ("4", "5", "6")
    app = "NotebookApp" if classic else "ServerApp"
    # "python -m jupyterlab" needs no jupyter-lab script on PATH, unlike "jupyter lab".
    args = [sys.executable, "-m", "jupyterlab" if flavour == "lab" else "notebook",
            "--no-browser", "--ip=127.0.0.1", "--port=%d" % port, "--%s.port_retries=0" % app]
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    log_path = os.path.join(STATE_DIR, "jupyter-%d.log" % port)
    env = dict(os.environ, PATH=os.path.dirname(sys.executable) + os.pathsep + os.environ.get("PATH", ""))
    fd = os.open(log_path, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    try:
        child = subprocess.Popen(args, stdin=subprocess.DEVNULL, stdout=fd, stderr=fd,
                                 cwd=os.path.expanduser("~"), env=env, start_new_session=True)
    finally:
        os.close(fd)
    with open(state_file(port), "w") as f:
        json.dump({"pid": child.pid, "startedAt": started_at(child.pid)}, f)
    while time.time() < deadline:
        if child.poll() is not None:
            break
        ready = [s for s in servers() if s["port"] == port and s["pid"] == child.pid]
        if ready:
            return ready[0], None
        time.sleep(0.4)
    timed_out = child.poll() is None
    if timed_out:
        child.terminate()
    os.unlink(state_file(port))
    return None, ("Timed out waiting for it to answer.\n" if timed_out else "") + log_tail(log_path)


def ensure(options):
    """Reuse a suitable running server, otherwise start one."""
    port = int(options["port"])
    renew_lease()
    running = [s for s in servers() if s["sameInterpreter"] and (s["port"] == port or s["ours"])]
    running.sort(key=lambda s: s["port"] != port)
    if running:
        if running[0]["ours"]:
            watch(running[0], options.get("freeAfterMinutes", 0))
        reply(ok=True, reused=True, server=running[0])
    if not options.get("start", True):
        reply(ok=False, code="not-running")
    choices = flavours(options.get("flavour"))
    if not choices:
        reply(ok=False, code="no-jupyter", python=python_info(), packages=packages())
    if not port_free(port):
        port = next((p for p in range(port + 1, min(port + 50, 65536)) if port_free(p)), None)
        if port is None:
            reply(ok=False, code="no-port")
    problems = []
    for flavour in choices:
        server, problem = launch(flavour, port, time.time() + int(options.get("timeout", 60)))
        if server:
            watch(server, options.get("freeAfterMinutes", 0))
            reply(ok=True, reused=False, flavour=flavour, server=server)
        problems.append("%s: %s" % ("JupyterLab" if flavour == "lab" else "Notebook", problem))
    reply(ok=False, code="start-failed", detail="\n".join(problems))


# ------------------------------------------------------ freeing the GPU

def api(server, method, path, timeout=20):
    conn = http.client.HTTPConnection("127.0.0.1", server["port"], timeout=timeout)
    try:
        conn.request(method, server["baseUrl"] + path, headers={"Authorization": "token " + server["token"]})
        response = conn.getresponse()
        body = response.read()
        if response.status >= 400:
            raise OSError("Jupyter answered %d" % response.status)
        return json.loads(body) if body else None
    except (http.client.HTTPException, ValueError) as e:
        raise OSError(str(e))
    finally:
        conn.close()


def connected(kernel):
    # A kernel whose connection count is unknown is treated as in use.
    return kernel.get("connections", 1) > 0


def busy(kernel):
    return kernel.get("execution_state") == "busy"


def kernels(options):
    """What Disconnect would stop. Only servers this extension started count."""
    found = [k for s in servers() if s["ours"] for k in api(s, "GET", "api/kernels")]
    reply(ok=True, total=len(found), busy=sum(map(busy, found)))


def gpu_memory():
    def query(what):
        out = subprocess.run(["nvidia-smi", what, "--format=csv,noheader,nounits"], stdout=subprocess.PIPE,
                             stderr=subprocess.DEVNULL, timeout=15, universal_newlines=True)
        return list(csv.reader(out.stdout.splitlines(), skipinitialspace=True)) if out.returncode == 0 else []
    try:
        used = sum(int(row[0]) for row in query("--query-gpu=memory.used"))
        holders = [{"pid": int(row[0]), "name": os.path.basename(row[2]), "mib": int(row[1]) if row[1].isdigit() else None}
                   for row in query("--query-compute-apps=pid,used_memory,process_name") if len(row) == 3]
        return {"used": used, "holders": holders}
    except (OSError, ValueError, IndexError, subprocess.SubprocessError):
        return None


def release(options):
    """Stop kernels nobody is connected to any more, then look at what the GPU still holds.

    Runs after the tunnel closed. A kernel that still has a connection belongs to another window.
    """
    before = gpu_memory()
    mine = [s for s in servers() if s["ours"]]
    deadline = time.time() + 8
    while time.time() < deadline and any(connected(k) for s in mine for k in api(s, "GET", "api/kernels")):
        time.sleep(0.4)
    stopped = in_use = still_busy = 0
    for server in mine:
        for kernel in api(server, "GET", "api/kernels"):
            if connected(kernel):
                in_use += 1
            elif busy(kernel) and not options.get("stopBusy"):
                still_busy += 1
            else:
                api(server, "DELETE", "api/kernels/" + kernel["id"])
                stopped += 1
    server_stopped = False
    if options.get("stopServer") and not in_use and not still_busy:
        for server in mine:
            os.kill(server["pid"], signal.SIGTERM)
            server_stopped = True
    after = gpu_memory()
    # The driver can take a moment to hand memory back after a process ends.
    deadline = time.time() + 6
    while stopped and before and after and after["used"] >= before["used"] and time.time() < deadline:
        time.sleep(0.5)
        after = gpu_memory()
    port = options.get("port")
    reply(ok=True, stopped=stopped, inUse=in_use, stillBusy=still_busy, serverStopped=server_stopped,
          notOurs=bool(port) and not any(s["port"] == port for s in mine), before=before, after=after)


WATCH_REVISION = 1
WATCH_SECONDS = 30
# Results of a cell that finished while nobody was connected are kept at least this long.
KEEP_RESULTS_SECONDS = 12 * 3600


# Touched every few seconds while any VS Code window is connected.
LEASE = os.path.join(STATE_DIR, "connected")


def renew_lease():
    os.makedirs(STATE_DIR, mode=0o700, exist_ok=True)
    with open(LEASE, "a"):
        os.utime(LEASE)


def lease_age():
    try:
        return time.time() - os.path.getmtime(LEASE)
    except OSError:
        return 0  # Unknown, so assume somebody is there.


def watch_file(port):
    return os.path.join(STATE_DIR, "watch-%d.json" % port)


def read_json(path):
    try:
        with open(path) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {}


def write_json(path, data):
    temporary = "%s.%d" % (path, os.getpid())
    with open(temporary, "w") as f:
        json.dump(data, f)
    os.replace(temporary, path)


class IdleTracker:
    """Decides which kernels to stop once VS Code is gone. Never a busy one."""

    def __init__(self):
        self.idle_since = {}
        self.worked = set()
        self.was_busy = set()

    def expired(self, kernels, now, grace):
        ids = {k["id"] for k in kernels}
        self.idle_since = {i: t for i, t in self.idle_since.items() if i in ids}
        self.worked &= ids
        out = []
        for kernel in kernels:
            i = kernel["id"]
            if connected(kernel):
                self.idle_since.pop(i, None)
                self.worked.discard(i)
            elif busy(kernel):
                self.idle_since.pop(i, None)
                self.worked.add(i)
            else:
                if i in self.was_busy:
                    self.worked.add(i)
                since = self.idle_since.setdefault(i, now)
                if now - since >= (max(grace, KEEP_RESULTS_SECONDS) if i in self.worked else grace):
                    out.append(i)
        self.was_busy = {k["id"] for k in kernels if busy(k)}
        return out


def watch(server, minutes):
    """Leave one small process beside a server we started. It ends with that server.

    It stops idle kernels, and then the server itself, once no VS Code window is connected.

    It has to run here, because the computer with VS Code may be asleep or offline.
    """
    path = watch_file(server["port"])
    old = read_json(path)
    alive = old.get("pid") and old.get("startedAt") and started_at(old["pid"]) == old["startedAt"]
    if alive and minutes and old.get("revision") == WATCH_REVISION and old.get("server") == server["pid"]:
        write_json(path, dict(old, minutes=minutes))
        return
    if alive:
        os.kill(old["pid"], signal.SIGTERM)
    if not minutes or os.fork():
        return
    try:
        os.setsid()
        null = os.open(os.devnull, os.O_RDWR)
        for fd in (0, 1, 2):
            os.dup2(null, fd)
        me = os.getpid()
        write_json(path, {"pid": me, "startedAt": started_at(me), "server": server["pid"],
                          "revision": WATCH_REVISION, "minutes": minutes})
        tracker = IdleTracker()
        while is_ours(server["port"], server["pid"]):
            state = read_json(path)
            if state.get("pid") != me:
                break
            try:
                grace = state["minutes"] * 60
                running = api(server, "GET", "api/kernels")
                for kernel in tracker.expired(running, time.time(), grace):
                    api(server, "DELETE", "api/kernels/" + kernel)
                if not running and lease_age() >= grace and is_ours(server["port"], server["pid"]):
                    os.kill(server["pid"], signal.SIGTERM)
                    break
            except OSError:
                pass  # The server can be slow to answer while the machine is under load.
            time.sleep(WATCH_SECONDS)
    finally:
        os._exit(0)


def measure(path, deadline):
    """File count and bytes, or None when it would take too long to be worth waiting for."""
    files = size = 0
    folders = [path]
    while folders:
        if time.time() > deadline:
            return None
        try:
            with os.scandir(folders.pop()) as entries:
                for entry in entries:
                    if entry.is_dir(follow_symlinks=False):
                        folders.append(entry.path)
                    elif entry.is_file():
                        files += 1
                        size += entry.stat().st_size
        except OSError:
            continue
    return {"files": files, "bytes": size}


def datasets(options):
    folder = os.path.abspath(os.path.expanduser(options["folder"]))
    deadline = time.time() + 8
    items = []
    names = sorted(os.listdir(folder), key=str.lower) if os.path.isdir(folder) else []
    for name in names:
        path = os.path.join(folder, name)
        if name.startswith("."):
            continue
        is_folder = os.path.isdir(path)
        if is_folder:
            size = measure(path, deadline)
        elif os.path.isfile(path):
            size = {"files": 1, "bytes": os.path.getsize(path)}
        else:
            continue
        items.append(dict(size or {}, name=name, path=path, folder=is_folder))
    there = folder
    while not os.path.exists(there):
        there = os.path.dirname(there)
    disk = shutil.disk_usage(there)
    # "free" leaves out what Linux reserves for root, so free and used do not add up to the total.
    reply(ok=True, items=items, disk={"free": disk.free, "total": disk.total})


def gpu():
    fields = "name,memory.total,driver_version"
    try:
        out = subprocess.run(["nvidia-smi", "--query-gpu=" + fields, "--format=csv,noheader,nounits"],
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=15,
                             universal_newlines=True)
        rows = list(csv.reader(out.stdout.splitlines(), skipinitialspace=True)) if out.returncode == 0 else []
        if not rows or len(rows[0]) != 3:
            return None
        header = subprocess.run(["nvidia-smi"], stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
                                timeout=15, universal_newlines=True).stdout
    except (OSError, subprocess.SubprocessError):
        return None
    cuda = re.search(r"CUDA Version:\s*([\d.]+)", header)
    return {"name": rows[0][0], "driver": rows[0][2], "cuda": cuda.group(1) if cuda else None, "count": len(rows)}


def torch():
    if not installed("torch"):
        return {"version": None, "cuda": None}
    # A separate process, because importing torch can be slow or crash.
    try:
        out = subprocess.run([sys.executable, "-c", "import torch;print(torch.__version__, torch.cuda.is_available())"],
                             stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=60, universal_newlines=True)
        version, cuda = out.stdout.split()[-2:]
        return {"version": version, "cuda": cuda == "True"}
    except Exception:
        return {"version": version_of("torch") or "installed", "cuda": None}


def diagnose(options):
    port = int(options["port"])
    here = [s for s in servers() if s["port"] == port]
    reply(ok=True, python=python_info(), packages=packages(), torch=torch(), gpu=gpu(),
          port={"number": port, "free": port_free(port), "jupyter": bool(here),
                "sameInterpreter": bool(here) and here[0]["sameInterpreter"],
                "public": bool(here) and here[0]["public"]})


if __name__ == "__main__":
    action, opts = sys.argv[1], json.loads(sys.argv[2])
    if action == "gpu":
        reply(ok=True, gpu=gpu())
    {"ensure": ensure, "kernels": kernels, "release": release, "datasets": datasets, "diagnose": diagnose}[action](opts)
