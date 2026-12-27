import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { test } from "node:test";
import { summarize } from "../src/checks";
import { describeProblem, Settings } from "../src/connection";
import * as r from "../src/remote";
import { findFreePort, RemoteError, sshArgs, tunnelArgs } from "../src/ssh";
import * as net from "node:net";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { compare, scan } from "../src/upload";
import { createKey, findPrivateKey, usePrivateKey } from "../src/keys";
import { loginFor, Machine } from "../src/machine";
import { AsleepError, ProblemError } from "../src/problem";

const cfg: Settings = {
    sshHost: "gpu", sshUser: "", sshKey: "", vmId: 0, vmName: "", keepPublicIp: false, remotePort: 6969, localPort: 6969, pythonEnvironment: "", jupyterServer: "auto",
    startJupyterIfNeeded: true, onDisconnect: "freeMemory", freeGpuAfterMinutes: 30, startupTimeoutSeconds: 60, gpuRefreshSeconds: 5
};
const gpu = { label: "gpu", destination: "gpu", options: [] };
const sh = (script: string, env = {}) =>
    execFileSync("bash", ["-c", script], { encoding: "utf8", env: { ...process.env, ...env }, stdio: ["ignore", "pipe", "pipe"] }).trim();

test("blank environment resolves to python3 on PATH", () => {
    assert.equal(sh(`${r.resolvePython("  ")}; echo "$PY"`), sh("command -v python3"));
});

test("environment paths expand ~ and survive spaces and quotes", () => {
    const home = sh("mktemp -d");
    for (const dir of ["ml", "my env's"]) {
        execFileSync("mkdir", ["-p", `${home}/${dir}/bin`]);
        execFileSync("cp", ["/bin/true", `${home}/${dir}/bin/python`]);
        assert.equal(sh(`${r.resolvePython(`~/${dir}/`)}; echo "$PY"`, { HOME: home }), `${home}/${dir}/bin/python`);
        assert.equal(sh(`${r.resolvePython(`${home}/${dir}`)}; echo "$PY"`), `${home}/${dir}/bin/python`);
    }
});

test("an environment path cannot run shell code", () => {
    assert.throws(() => sh(`${r.resolvePython('~/$(touch /tmp/hs-pwned)"; touch /tmp/hs-pwned; "')}; echo "$PY"`), /HYPERSTACK_NO_PYTHON/);
    assert.throws(() => sh("ls /tmp/hs-pwned"));
});

test("a missing environment becomes a clear problem with a fix", () => {
    const p = describeProblem(new RemoteError("x", 21, "HYPERSTACK_NO_PYTHON /home/u/ml/bin/python"), { ...cfg, pythonEnvironment: "~/ml" });
    assert.equal(p.fix, "useSystemPython");
    assert.match(p.detail!, /\/home\/u\/ml\/bin\/python/);
});

test("replies are found among login banner text", () => {
    assert.deepEqual(r.parseReply(`Welcome!\n${r.MARK}{"ok":true}\nbye`), { ok: true });
    assert.throws(() => r.parseReply("Welcome!"));
});

test("SSH commands never prompt, and the tunnel binds to loopback on both sides", () => {
    assert.ok(sshArgs(gpu, "true").includes("BatchMode=yes"));
    const args = tunnelArgs(gpu, 7000, 6969);
    assert.ok(args.includes("127.0.0.1:7000:127.0.0.1:6969"));
    assert.ok(args.includes("ExitOnForwardFailure=yes"));
});

test("a host that looks like an ssh option is refused", () => {
    assert.ok(r.isValidHost("ubuntu@94.0.0.1"));
    for (const bad of ["", "-oProxyCommand=x", "a b"]) assert.ok(!r.isValidHost(bad));
});

test("a busy local port falls back to another", async () => {
    const server = net.createServer();
    const port = await new Promise<number>(ok => server.listen(0, "127.0.0.1", () => ok((server.address() as net.AddressInfo).port)));
    const chosen = await findFreePort(port);
    assert.notEqual(chosen, port);
    server.close();
});

test("ssh config hosts, without patterns", () => {
    assert.deepEqual(r.parseSshHosts("Host hyperstack-gpu other # note\n  HostName 1.2.3.4\nHost *\nhost=third\nHost *.x !y"), ["hyperstack-gpu", "other", "third"]);
});

test("GPU readings tolerate missing values", () => {
    assert.deepEqual(r.parseGpuSample("35, 5321, 16376, 54"), { utilization: 35, memoryUsed: 5321, memoryTotal: 16376, temperature: 54 });
    assert.equal(r.parseGpuSample("[N/A], 1, 2, 3")!.utilization, null);
    assert.equal(r.parseGpuSample("error"), undefined);
});

test("missing Jupyter gives instructions that leave system Python alone", () => {
    const checks = summarize({
        python: { path: "/usr/bin/python3", version: "3.12.3", isEnvironment: false, externallyManaged: true },
        packages: { jupyterlab: null, notebook: null, ipykernel: null }, torch: { version: null, cuda: null }, gpu: null,
        port: { number: 6969, free: true, jupyter: false, sameInterpreter: false, public: false }
    }, cfg);
    const jupyter = checks.find(c => c.label === "Jupyter")!;
    assert.equal(jupyter.status, "fail");
    assert.doesNotMatch(jupyter.commands!, /sudo pip|break-system-packages/);
    assert.match(jupyter.commands!, /venv/);
});

test("scan finds nested files, and leaves out clutter and folder links", async () => {
    const root = path.join(await fs.mkdtemp(path.join(os.tmpdir(), "hs-")), "plant village");
    await fs.mkdir(path.join(root, "color", "Äpple"), { recursive: true });
    for (const f of ["color/Äpple/1 (a).JPG", "color/.DS_Store", "color/._x.jpg", "labels.csv"]) await fs.writeFile(path.join(root, f), "x");
    await fs.symlink(root, path.join(root, "loop"));
    const { files, skipped } = await scan([root], new AbortController().signal);
    assert.deepEqual(files.map(f => f.remote).sort(), ["plant village/color/Äpple/1 (a).JPG", "plant village/labels.csv"]);
    assert.equal(skipped.length, 1);
});

test("only new or changed files are sent", () => {
    const f = (remote: string, size = 1, mtime = 5) => ({ local: "", remote, size, mtime });
    const { send, replaces } = compare([f("same"), f("bigger", 2), f("newer", 1, 9), f("new"), f("constructor")],
        { same: [1, 5], bigger: [1, 5], newer: [1, 5] });
    assert.deepEqual(send.map(s => s.remote), ["bigger", "newer", "new", "constructor"]);
    assert.equal(replaces, 2);
});

test("the monitor ends with its SSH session, with or without a GPU", () => {
    const home = sh("mktemp -d; ") ;
    execFileSync("mkdir", ["-p", `${home}/.cache/hyperstack-jupyter`]);
    // head closes the pipe after one line, as a dropped session does.
    const out = execFileSync("bash", ["-c", `timeout 10 ${r.monitorCommand(2)} | head -1; echo "\${PIPESTATUS[0]}"`],
        { encoding: "utf8", env: { ...process.env, HOME: home, PATH: "/usr/bin:/bin" } }).trim().split("\n");
    assert.notEqual(out[1], "124");
    assert.ok(sh(`ls ${home}/.cache/hyperstack-jupyter/connected`));
});

// ------------------------------------------------------------ Hyperstack API

type Call = { path: string; key: string };
/** Stands in for Hyperstack. Each look at the machine takes the next status; the last one stays. */
function fakeHyperstack(statuses: (string | number)[], actions: Record<string, (number | string)[]> = {}, stock = "0", address = true) {
    const calls: Call[] = [];
    const reply = (status: number, body: object) => new Response(JSON.stringify(body), { status });
    globalThis.fetch = (async (url: string, init: RequestInit) => {
        const path = new URL(url).pathname.replace("/v1/core/", "") + new URL(url).search;
        calls.push({ path, key: (init.headers as Record<string, string>).api_key });
        assert.equal(init.redirect, "error");
        const action = /^virtual-machines\/7\/([a-z-]+)/.exec(path)?.[1];
        if (action) {
            const next = actions[action]?.shift();
            if (action === "attach-floatingip") { assert.equal(init.method, "POST"); address = next === undefined; }
            return typeof next === "string" ? reply(400, { status: false, message: next }) : reply(next ?? 200, { status: !next, message: "said no" });
        }
        if (path === "stocks") return reply(200, { status: true, stocks: [{ region: "NORWAY-1", models: [{ model: "A100", available: stock }] }] });
        const status = statuses.length > 1 ? statuses.shift()! : statuses[0];
        if (typeof status === "number") return reply(status, { status: false, message: "broken" });
        return reply(200, { status: true, instance: {
            id: 7, name: "ada", status, floating_ip: status === "ACTIVE" && address ? "9.9.9.9" : null,
            flavor: { gpu: "A100", gpu_count: 1 }, environment: { region: "NORWAY-1" }
        } });
    }) as typeof fetch;
    return calls;
}
const quick = { poll: 1, retry: 1, keepTrying: 5000, transition: 5000, lag: 40, boot: 5000, ownAddress: 20, newAddress: 200 };
const machine = (key: string | undefined = "k") => new Machine(async () => key, () => 7, () => undefined, quick);
const wake = (m: Machine, options = {}, notes: string[] = [], signal = new AbortController().signal) =>
    m.ensureRunning(signal, { wake: true, note: t => notes.push(t), ...options });
const asked = (calls: Call[], what: string) => calls.filter(c => c.path.includes(`/${what}`)).length;

test("a running machine is used as it is", async () => {
    const calls = fakeHyperstack(["ACTIVE"]);
    const { vm, woke } = await wake(machine());
    assert.deepEqual([vm.floating_ip, woke, calls.length, calls[0].key], ["9.9.9.9", false, 1, "k"]);
});

test("a hibernated machine is restored once, a stopped one is started", async () => {
    let calls = fakeHyperstack(["HIBERNATED", "HIBERNATED", "RESTORING", 503, "RESTORING", "ACTIVE"]);
    assert.equal((await wake(machine())).woke, true);
    assert.equal(asked(calls, "hibernate-restore"), 1);
    calls = fakeHyperstack(["SHUTOFF", "STARTING", "ACTIVE"]);
    await wake(machine());
    assert.deepEqual([asked(calls, "start"), asked(calls, "hibernate-restore")], [1, 0]);
});

test("a public IP address is attached when the machine has none", async () => {
    const calls = fakeHyperstack(["HIBERNATED", "RESTORING", "ACTIVE"], {}, "0", false);
    assert.equal((await wake(machine())).vm.floating_ip, "9.9.9.9");
    assert.equal(asked(calls, "attach-floatingip"), 1);
    const running = fakeHyperstack(["ACTIVE"], {}, "0", false);
    assert.equal((await wake(machine())).woke, true, "SSH gets time to answer on the new address");
    assert.equal(asked(running, "attach-floatingip"), 1);
});

test("the credit balance is shown, survives a failed look, and never blocks the machine", async () => {
    let answer: { credit?: number; status?: number } = {};
    globalThis.fetch = (async (url: string) => new Response(
        JSON.stringify({ status: true, data: { credit: answer.credit }, instance: { id: 7, name: "ada", status: "ACTIVE" } }),
        { status: url.includes("credit") ? answer.status ?? 200 : 200 })) as typeof fetch;
    const m = machine();
    const look = async (next: typeof answer) => { answer = next; await m.refresh(); return [m.state.credit, m.state.vm?.status]; };
    assert.deepEqual(await look({ credit: 3.38 }), [3.38, "ACTIVE"]);
    assert.deepEqual(await look({ status: 503 }), [3.38, "ACTIVE"]);
    assert.deepEqual(await look({ credit: 0 }), [0, "ACTIVE"]);
    assert.deepEqual(await look({ status: 403 }), [null, "ACTIVE"]);
});

test("no address is attached behind the person's back, and a refusal is shown", async () => {
    const calls = fakeHyperstack(["ACTIVE"], {}, "0", false);
    await assert.rejects(wake(machine(), { wake: false }), /no public IP/);
    assert.equal(asked(calls, "attach-floatingip"), 0);
    fakeHyperstack(["ACTIVE"], { "attach-floatingip": ["Quota exceeded"] }, "0", false);
    await assert.rejects(wake(machine()), (e: ProblemError) => /Quota exceeded[^]*Networking/.test(e.problem.detail!));
});

test("a machine is never woken up without permission", async () => {
    for (const status of ["HIBERNATED", "SHUTOFF", "HIBERNATING"]) {
        const calls = fakeHyperstack([status]);
        await assert.rejects(wake(machine(), { wake: false }), AsleepError);
        assert.equal(calls.length, 1);
    }
});

test("no free GPU is explained, and keep trying goes on until one is free", async () => {
    fakeHyperstack(["HIBERNATED"], { "hibernate-restore": ["Not enough stock"] });
    await assert.rejects(wake(machine()), (e: ProblemError) => {
        assert.equal(e.problem.fix, "keepTrying");
        assert.match(e.problem.detail!, /Not enough stock[^]*No A100 is free in NORWAY-1/);
        return true;
    });
    const notes: string[] = [];
    const calls = fakeHyperstack(["HIBERNATED", "HIBERNATED", "HIBERNATED", "RESTORING", "ACTIVE"], { "hibernate-restore": ["Not enough stock", "Not enough stock"] });
    assert.equal((await wake(machine(), { keepTrying: true }, notes)).woke, true);
    assert.equal(asked(calls, "hibernate-restore"), 3);
    assert.ok(notes.some(n => /every minute/.test(n)));
});

test("a restore that falls back to hibernated is reported", async () => {
    fakeHyperstack(["HIBERNATED", "RESTORING", "HIBERNATED"]);
    await assert.rejects(wake(machine()), (e: ProblemError) => e.problem.fix === "keepTrying");
});

test("a refused API key asks for another, and cancelling stops the wait", async () => {
    fakeHyperstack([401]);
    await assert.rejects(wake(machine()), (e: ProblemError) => e.problem.fix === "setApiKey");
    fakeHyperstack(["HIBERNATED", "RESTORING"]);
    const abort = new AbortController();
    setTimeout(() => abort.abort(), 20);
    await assert.rejects(wake(machine(), {}, [], abort.signal), /Cancelled/);
});

test("hibernating ends only when Hyperstack says so", async () => {
    let calls = fakeHyperstack(["ACTIVE", "ACTIVE", "HIBERNATING", "HIBERNATED"]);
    assert.equal(await machine().hibernate(false), "ada");
    assert.ok(calls.some(c => c.path === "virtual-machines/7/hibernate"));
    calls = fakeHyperstack(["ACTIVE", "HIBERNATING", "HIBERNATED"]);
    await machine().hibernate(true);
    assert.ok(calls.some(c => c.path === "virtual-machines/7/hibernate?retain_ip=true"));
    fakeHyperstack(["ACTIVE", "HIBERNATING", "ACTIVE"]);
    await assert.rejects(machine().hibernate(false), (e: ProblemError) => /may still be charged/.test(e.problem.detail!));
    fakeHyperstack(["ACTIVE"]);
    await assert.rejects(machine().hibernate(false), ProblemError);
});

test("connecting while it hibernates waits for that, then wakes it up", async () => {
    const calls = fakeHyperstack(["ACTIVE", "HIBERNATING", "HIBERNATING", "HIBERNATED", "HIBERNATED", "RESTORING", "ACTIVE"]);
    const m = machine();
    const down = m.hibernate(false);
    await new Promise<void>(ok => m.on("change", () => m.state.busy && ok()));
    assert.equal((await wake(m)).woke, true);
    assert.equal(await down, "ada");
    assert.equal(asked(calls, "hibernate-restore"), 1);
});

test("a hard reboot waits until the machine is back", async () => {
    fakeHyperstack(["ACTIVE", "REBOOTING", "ACTIVE"]);
    const m = machine();
    assert.equal(await m.hardReboot(), "ada");
    assert.equal((await wake(m)).woke, true, "SSH gets time to start");
});

test("login names follow the image", () => {
    const vm = (name: string) => ({ id: 1, name: "", status: "", image: { name } });
    assert.deepEqual(["Ubuntu Server 24.04", "Debian 12", "AlmaLinux 9", ""].map(n => loginFor(vm(n))), ["ubuntu", "debian", "almalinux", "ubuntu"]);
});

test("SSH keys are created without overwriting, and found by their public half", async () => {
    const home = await fs.mkdtemp(path.join(os.tmpdir(), "hs home-"));
    const before = process.env.HOME;
    process.env.HOME = home;
    try {
        const one = await createKey(), two = await createKey();
        assert.notEqual(one.file, two.file);
        assert.match(one.publicKey, /^ssh-ed25519 /);
        assert.equal((await fs.stat(one.file)).mode & 0o777, 0o600);
        await fs.rm(`${two.file}.pub`);
        assert.equal(await findPrivateKey(two.publicKey.replace(/ \S+$/, " other-comment")), two.file);
        assert.equal(await findPrivateKey("ssh-ed25519 AAAA nobody"), undefined);
        await fs.chmod(one.file, 0o644);
        assert.equal((await usePrivateKey(`${one.file}.pub`)).file, one.file);
        assert.equal((await fs.stat(one.file)).mode & 0o777, 0o600);
        await assert.rejects(usePrivateKey(path.join(home, "nothing")));
    } finally { process.env.HOME = before; }
});
