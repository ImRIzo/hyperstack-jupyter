import { ChildProcess, spawn } from "child_process";
import { EventEmitter } from "events";
import * as remote from "./remote";
import { AsleepError, message, Problem, ProblemError, sleep } from "./problem";
import { CancelledError, findFreePort, openTunnel, RemoteError, run, sshArgs, Target, waitForTunnel } from "./ssh";

export type Settings = {
    /** A name from ~/.ssh/config. Optional once a Hyperstack machine is chosen. */
    sshHost: string;
    /** Blank means the usual login for the machine's image. */
    sshUser: string;
    sshKey: string;
    vmId: number;
    vmName: string;
    keepPublicIp: boolean;
    remotePort: number;
    localPort: number;
    pythonEnvironment: string;
    jupyterServer: "auto" | "lab" | "notebook";
    startJupyterIfNeeded: boolean;
    onDisconnect: "freeMemory" | "keepRunning" | "stopJupyter";
    freeGpuAfterMinutes: number;
    startupTimeoutSeconds: number;
    gpuRefreshSeconds: number;
};

export type StepId = "machine" | "ssh" | "jupyter" | "tunnel";
export const STEPS: { id: StepId; label: string }[] = [
    { id: "machine", label: "Check that the machine is running" },
    { id: "ssh", label: "Reach the machine over SSH" },
    { id: "jupyter", label: "Find or start Jupyter" },
    { id: "tunnel", label: "Open the private tunnel" }
];

export type Phase = "disconnected" | "connecting" | "connected" | "reconnecting" | "disconnecting" | "error";
export type State = {
    phase: Phase;
    host: string;
    step?: StepId;
    problem?: Problem;
    /** What is happening right now, when it takes long. */
    note?: string;
    localPort?: number;
    remotePort?: number;
    reused?: boolean;
    exposed?: boolean;
    /** undefined: not known yet. null: the machine has no usable NVIDIA GPU. */
    gpu?: remote.GpuInfo | null;
    sample?: remote.GpuSample;
    /** What the last Disconnect did on the GPU machine. */
    released?: remote.ReleaseReply | { unreachable: true };
};
/** Held in memory only. Never logged or stored. */
export type Endpoint = { baseUrl: string; token: string };

export type ConnectOptions = { wake?: boolean; keepTrying?: boolean };
/** Finds out where to connect. Wakes the machine first if that is allowed. */
export type Prepare = (signal: AbortSignal | undefined, options: ConnectOptions, note: (text: string) => void)
    => Promise<{ target: Target; woke: boolean }>;

/** A machine that just woke up reports as running before SSH answers. */
const BOOT_MS = 6 * 60000;
const RETRY_DELAYS_MS = [1000, 3000, 8000, 15000, 30000];

export class Connection extends EventEmitter {
    state: State = { phase: "disconnected", host: "" };
    endpoint: Endpoint | undefined;
    /** Set by Disconnect, so nothing reconnects behind the person's back. */
    userDisconnected = false;

    private abort: AbortController | undefined;
    private attempt: Promise<boolean> | undefined;
    private closing: Promise<void> | undefined;
    private tunnel: ChildProcess | undefined;
    private monitor: ChildProcess | undefined;
    private monitorRetry: NodeJS.Timeout | undefined;
    /** The settings in use, which can differ from the saved ones after an edit. */
    private active: Settings | undefined;

    private target: Target | undefined;

    constructor(
        private readonly settings: () => Settings,
        private readonly prepare: Prepare,
        private readonly log: (line: string) => void
    ) { super(); }

    /** What the panel calls the machine. */
    private label(): string { return nameOf(this.settings()); }

    /** The way to the machine, for work that does not need Jupyter. Never wakes it. */
    async reach(signal?: AbortSignal): Promise<Target> {
        if (this.state.phase === "connected" && this.target) return this.target;
        return this.target = (await this.prepare(signal, { wake: false }, () => undefined)).target;
    }

    /** After a new choice of machine, or once it hibernated and lost its address. */
    forgetTarget(): void { this.target = undefined; }

    /** Resolves true once connected. Calls made during an attempt share it. */
    async connect(options: ConnectOptions = {}): Promise<boolean> {
        await this.closing;
        this.userDisconnected = false;
        if (this.state.phase === "connected") return true;
        return this.attempt ??= this.connectOnce(options).finally(() => this.attempt = undefined);
    }

    /**
     * Closes the tunnel, then stops the notebooks and checks the GPU memory unless the settings say otherwise.
     * askBusy decides about cells that are still running; undefined means do not disconnect after all.
     */
    async disconnect(askBusy: (busy: number) => Promise<"stop" | "keep" | undefined>): Promise<void> {
        if (this.closing) return this.closing;
        const cfg = this.active;
        const { phase, remotePort } = this.state;
        const mode = this.settings().onDisconnect;
        if (phase !== "connected" || !cfg || mode === "keepRunning") return this.close();

        let stopBusy = false;
        try {
            const { busy } = await this.helper<{ busy: number }>(cfg, "kernels", {}, 20000);
            if (busy) {
                const answer = await askBusy(busy);
                if (!answer) return;
                stopBusy = answer === "stop";
            }
        } catch (e) {
            this.log(`Could not check for running notebooks: ${message(e)}`);
        }
        this.closing = this.closeAndRelease(cfg, { port: remotePort, stopBusy, stopServer: mode === "stopJupyter" })
            .finally(() => this.closing = undefined);
        return this.closing;
    }

    private async closeAndRelease(cfg: Settings, options: object): Promise<void> {
        this.userDisconnected = true;
        this.set({ phase: "disconnecting", host: this.label() });
        this.shutdown();
        let released: State["released"];
        try {
            released = await this.helper<remote.ReleaseReply>(cfg, "release", options, 60000);
            const { stopped, before, after } = released;
            this.log(`Stopped ${stopped} notebook kernel(s). GPU memory: ${before?.used ?? "?"} MiB before, ${after?.used ?? "?"} MiB after.`);
        } catch (e) {
            released = { unreachable: true };
            this.log(`Could not free the GPU memory: ${message(e)}`);
        }
        this.set({ phase: "disconnected", host: this.label(), released });
        this.log("Disconnected.");
    }

    /** Forgets the last problem, once its cause was changed. */
    clearProblem(): void {
        if (this.state.phase === "error" || this.state.phase === "disconnected") this.set({ phase: "disconnected", host: this.label() });
    }

    /** Notebooks running a cell right now. 0 if that cannot be told quickly. */
    async busyCells(): Promise<number> {
        try {
            const { busy } = await this.helper<{ busy: number }>(this.active ?? this.settings(), "kernels", {}, 12000);
            return busy;
        } catch { return 0; }
    }

    /** Only closes the connection. Leaves notebooks alone. */
    async close(): Promise<void> {
        this.userDisconnected = true;
        this.shutdown();
        await this.attempt?.catch(() => undefined);
        this.set({ phase: "disconnected", host: this.label() });
        this.log("Disconnected.");
    }

    diagnose(cfg: Settings): Promise<remote.DiagnoseReply> {
        return this.helper(cfg, "diagnose", { port: cfg.remotePort }, 120000);
    }

    datasets(cfg: Settings, folder: string): Promise<{ items: remote.Dataset[]; disk: remote.Disk }> {
        return this.helper(cfg, "datasets", { folder });
    }

    async checkSsh(signal?: AbortSignal): Promise<void> {
        await run("ssh", sshArgs(this.target ?? await this.reach(signal), "true"), { timeoutMs: 20000, signal });
    }

    dispose(): void {
        this.removeAllListeners();
        this.shutdown();
    }

    // ------------------------------------------------------------ connecting

    private async connectOnce(options: ConnectOptions): Promise<boolean> {
        const cfg = this.active = this.settings();
        const abort = this.abort = new AbortController();
        this.set({ phase: "connecting", host: this.label(), step: "machine" });
        this.log(`Connecting to ${this.label()}...`);
        try {
            await this.establish(cfg, cfg.localPort, abort.signal, options);
            return true;
        } catch (e) {
            this.closeTunnel();
            if (abort.signal.aborted || e instanceof AsleepError) this.set({ phase: "disconnected", host: this.label() });
            else this.fail(cfg, e);
            return false;
        }
    }

    private async establish(cfg: Settings, preferredPort: number, signal: AbortSignal, options: ConnectOptions): Promise<void> {
        const retrying = this.state.phase === "reconnecting";
        const step = (id: StepId) => { if (!retrying) this.set({ ...this.state, step: id }); };
        step("machine");
        const note = (text: string) => { if (!signal.aborted) this.set({ ...this.state, note: text }); };
        const { target, woke } = await this.prepare(signal, options, note);
        this.target = target;

        step("ssh");
        await this.waitForSsh(signal, woke, note);
        if (this.state.note) this.set({ ...this.state, note: undefined });

        step("jupyter");
        const reply = await this.helper<remote.EnsureReply>(cfg, "ensure", {
            port: cfg.remotePort,
            flavour: cfg.jupyterServer,
            start: cfg.startJupyterIfNeeded,
            timeout: cfg.startupTimeoutSeconds,
            freeAfterMinutes: cfg.freeGpuAfterMinutes
        }, (cfg.startupTimeoutSeconds * 2 + 45) * 1000, signal);
        if (!reply.ok) throw new ProblemError(ensureProblem(reply, cfg));
        const { server } = reply;
        this.log(`${reply.reused ? "Reusing" : "Started"} Jupyter on remote port ${server.port}.`);

        step("tunnel");
        const localPort = await findFreePort(preferredPort);
        if (signal.aborted) throw new CancelledError();
        const tunnel = this.tunnel = openTunnel(target, localPort, server.port);
        await waitForTunnel(tunnel, localPort, server.baseUrl, signal);
        if (signal.aborted) throw new CancelledError();
        tunnel.once("exit", () => this.tunnelLost(tunnel, cfg, localPort));
        if (tunnel.exitCode !== null || tunnel.signalCode !== null) throw new RemoteError("The SSH tunnel closed right away.", null, "");
        this.log(`Tunnel open on 127.0.0.1:${localPort}.`);

        this.endpoint = { baseUrl: `http://127.0.0.1:${localPort}${server.baseUrl}`, token: server.token };
        this.set({
            phase: "connected", host: this.label(), localPort, remotePort: server.port,
            reused: reply.reused, exposed: server.public, gpu: this.state.gpu
        });
        this.startMonitor(cfg, signal);
        void this.loadGpu(cfg, signal);
    }

    private async waitForSsh(signal: AbortSignal, booting: boolean, note: (text: string) => void): Promise<void> {
        const giveUp = Date.now() + BOOT_MS;
        let refused = 0;
        for (;;) {
            try {
                return await this.checkSsh(signal);
            } catch (e) {
                if (signal.aborted || !booting || Date.now() > giveUp) throw e;
                // The key can be refused for a moment during startup, but not for minutes.
                if (/Permission denied|Host key verification|IDENTIFICATION/i.test(message(e)) && ++refused > 4) throw e;
                note("The machine is running. Waiting for it to finish starting up.");
                await sleep(5000, signal);
            }
        }
    }

    private async helper<T>(cfg: Settings, action: string, options: object, timeoutMs = 45000, signal?: AbortSignal): Promise<T> {
        const command = remote.helperCommand(cfg.pythonEnvironment, action, options);
        const out = await run("ssh", sshArgs(this.target ?? await this.reach(signal), command), { timeoutMs, signal, input: remote.helperSource });
        return remote.parseReply<T>(out);
    }

    private fail(cfg: Settings, error: unknown): void {
        const problem = describeProblem(error, cfg);
        this.log(`Could not connect: ${problem.title}${problem.detail ? `\n${problem.detail}` : ""}`);
        this.set({ phase: "error", host: this.label(), step: this.state.step, problem });
    }

    // ---------------------------------------------------------- reconnecting

    private tunnelLost(tunnel: ChildProcess, cfg: Settings, localPort: number): void {
        if (this.tunnel !== tunnel) return; // closed on purpose
        this.tunnel = undefined;
        this.stopMonitor();
        this.log("The SSH tunnel dropped. Reconnecting...");
        this.set({ phase: "reconnecting", host: this.label(), gpu: this.state.gpu, localPort });
        this.attempt ??= this.reconnect(cfg, localPort).finally(() => this.attempt = undefined);
    }

    /** Asks for the same local port again, so open notebooks find their kernel where it was. */
    private async reconnect(cfg: Settings, localPort: number): Promise<boolean> {
        const abort = this.abort = new AbortController();
        let last: unknown;
        for (const delay of RETRY_DELAYS_MS) {
            await sleep(delay, abort.signal);
            if (abort.signal.aborted) return false;
            try {
                await this.establish(cfg, localPort, abort.signal, { wake: false });
                return true;
            } catch (e) {
                this.closeTunnel();
                if (abort.signal.aborted) return false;
                last = e;
                if (e instanceof AsleepError) break;
            }
        }
        this.endpoint = undefined;
        if (last instanceof AsleepError) this.set({ phase: "disconnected", host: this.label() });
        else this.fail(cfg, last);
        return false;
    }

    // ------------------------------------------------------------------- GPU

    private async loadGpu(cfg: Settings, signal: AbortSignal): Promise<void> {
        try {
            const { gpu } = await this.helper<{ gpu: remote.GpuInfo | null }>(cfg, "gpu", {}, 45000, signal);
            if (signal.aborted || this.state.phase !== "connected") return;
            this.set({ ...this.state, gpu });
        } catch (e) {
            if (!signal.aborted) this.log(`GPU information is not available: ${message(e)}`);
        }
    }

    /** GPU readings over their own SSH session, so they never block the notebook. */
    private startMonitor(cfg: Settings, signal: AbortSignal): void {
        this.stopMonitor();
        const stream = this.monitor = spawn("ssh", sshArgs(this.target!, remote.monitorCommand(cfg.gpuRefreshSeconds)),
            { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
        let buffer = "";
        stream.stdout?.setEncoding("utf8").on("data", d => {
            const lines = (buffer + d).split("\n");
            buffer = lines.pop() ?? "";
            const sample = lines.map(remote.parseGpuSample).filter(s => s).pop();
            if (sample && this.monitor === stream && this.state.phase === "connected") this.set({ ...this.state, sample });
        });
        stream.on("error", () => undefined);
        stream.on("exit", () => {
            if (this.monitor !== stream) return;
            this.monitor = undefined;
            if (this.state.phase !== "connected") return;
            this.set({ ...this.state, sample: undefined });
            this.monitorRetry = setTimeout(() => {
                if (!signal.aborted && this.state.phase === "connected") this.startMonitor(cfg, signal);
            }, 15000);
        });
    }

    private stopMonitor(): void {
        clearTimeout(this.monitorRetry);
        const stream = this.monitor;
        this.monitor = undefined;
        stream?.kill();
    }

    // ---------------------------------------------------------------- shared

    private closeTunnel(): void {
        const tunnel = this.tunnel;
        this.tunnel = undefined;
        tunnel?.kill();
    }

    private shutdown(): void {
        this.abort?.abort();
        this.stopMonitor();
        this.closeTunnel();
        this.endpoint = undefined;
    }

    private set(state: State): void {
        const phaseChanged = state.phase !== this.state.phase;
        this.state = state;
        this.emit("change");
        if (phaseChanged) this.emit("phase", state.phase);
    }
}

function ensureProblem(reply: Extract<remote.EnsureReply, { ok: false }>, cfg: Settings): Problem {
    switch (reply.code) {
        case "not-running":
            return { title: `Jupyter is not running on port ${cfg.remotePort}.`, detail: "Starting it automatically is turned off.", fix: "allowStart" };
        case "no-port":
            return { title: `No free port near ${cfg.remotePort} on the GPU machine.`, fix: "editSettings" };
        case "no-jupyter":
            return {
                title: `Jupyter is not installed in ${cfg.pythonEnvironment.trim() || "system Python"}.`,
                detail: cfg.pythonEnvironment.trim()
                    ? `Checked ${reply.python.path} (Python ${reply.python.version}). Run this on the GPU machine, then connect again.`
                    : `Checked ${reply.python.path} (Python ${reply.python.version}). Ubuntu protects its own Python, so create an environment on the GPU machine, then choose that environment under Connection settings below.`,
                commands: remote.installHelp(cfg.pythonEnvironment)
            };
        case "start-failed":
            return { title: "Jupyter is installed but did not start.", detail: reply.detail };
    }
}

/** Turns SSH and startup failures into something the person can act on. */
export function describeProblem(error: unknown, cfg: Settings): Problem {
    if (error instanceof ProblemError) return error.problem;
    const text = error instanceof RemoteError ? error.stderr || error.message : message(error);
    const noPython = /HYPERSTACK_NO_PYTHON (.+)/.exec(text);
    if (noPython) {
        return cfg.pythonEnvironment.trim()
            ? { title: `There is no Python environment at ${cfg.pythonEnvironment.trim()}.`, detail: `Looked for ${noPython[1]}.`, fix: "useSystemPython" }
            : { title: "Python 3 is not installed on the GPU machine." };
    }
    if (process.platform === "win32" && /UNPROTECTED PRIVATE KEY|bad permissions/i.test(text)) {
        return { title: "Windows lets other accounts read the SSH key.", detail: "Open the key file's Properties, then Security, and remove everyone except your own account. Or keep the key in the .ssh folder of your user folder.", fix: cfg.vmId ? "chooseKey" : undefined };
    }
    const name = nameOf(cfg);
    const managed = !!cfg.vmId;
    if (/ENOENT/.test(text)) return { title: "The ssh program was not found on this computer.", detail: INSTALL_SSH[process.platform] };
    if (/Could not resolve hostname/i.test(text)) return { title: `SSH does not know the host "${cfg.sshHost}".`, detail: "Check the name against ~/.ssh/config.", fix: "editSettings" };
    if (/Permission denied|UNPROTECTED PRIVATE KEY|Load key/i.test(text)) {
        return managed
            ? { title: `${name} did not accept the SSH key.`, detail: "Choose the private key that belongs to this machine. A key with a passphrase must be added with ssh-add first.", fix: "chooseKey" }
            : { title: "The GPU machine refused the SSH key.", detail: `Check that "ssh ${cfg.sshHost}" works in a terminal without asking for a password. If your key has a passphrase, add it with ssh-add first.` };
    }
    if (/Host key verification failed|REMOTE HOST IDENTIFICATION/i.test(text)) {
        return managed
            ? { title: `${name} has a different identity than before.`, detail: `This is expected only if the machine was reinstalled. If it was, run this in a terminal on this computer: ssh-keygen -R ${hostKeyAlias(cfg.vmId)}` }
            : { title: "SSH does not trust this machine's identity yet, or it changed.", detail: `Run "ssh ${cfg.sshHost}" once in a terminal and check the message it shows.` };
    }
    if (/timed out|refused|No route|unreachable|took too long/i.test(text)) {
        return { title: "The GPU machine did not answer.", detail: `${managed ? "It is running, but SSH does not answer. It may still be starting. If it never worked, turn on SSH access in its Firewall tab in Hyperstack." : "Check in Hyperstack that the machine is running and its IP address has not changed."}\n${text}` };
    }
    return { title: "Could not connect.", detail: text };
}

const INSTALL_SSH: Partial<Record<NodeJS.Platform, string>> = {
    win32: "In Windows Settings, open Optional features and add OpenSSH Client. Then restart VS Code.",
    linux: "Install the OpenSSH client, for example with: sudo apt install openssh-client"
};

export function nameOf(cfg: Settings): string { return (cfg.vmId ? cfg.vmName : "") || cfg.sshHost || "GPU machine"; }

/** One known_hosts entry per machine, because its IP address changes when it hibernates. */
export function hostKeyAlias(vmId: number): string { return `hyperstack-vm-${vmId}`; }
