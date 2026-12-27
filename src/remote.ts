// Everything sent to the GPU machine is built here. No VS Code imports, so it can be unit tested.
import helper from "./remote/helper.py";

export const MARK = "@@HYPERSTACK@@";
export const helperSource: string = helper;

export type PythonInfo = { path: string; version: string; isEnvironment: boolean; externallyManaged: boolean };
export type Packages = { jupyterlab: string | null; notebook: string | null; ipykernel: string | null };
export type GpuInfo = { name: string; driver: string; cuda: string | null; count: number };
export type JupyterServerInfo = { port: number; pid: number; token: string; baseUrl: string; public: boolean; ours: boolean };
export type EnsureReply =
    | { ok: true; reused: boolean; flavour?: "lab" | "notebook"; server: JupyterServerInfo }
    | { ok: false; code: "not-running" | "no-port" }
    | { ok: false; code: "no-jupyter"; python: PythonInfo; packages: Packages }
    | { ok: false; code: "start-failed"; detail: string };
export type DiagnoseReply = {
    python: PythonInfo; packages: Packages;
    torch: { version: string | null; cuda: boolean | null };
    gpu: GpuInfo | null;
    port: { number: number; free: boolean; jupyter: boolean; sameInterpreter: boolean; public: boolean };
};
export type GpuMemory = { used: number; holders: { pid: number; name: string; mib: number | null }[] };
export type ReleaseReply = {
    stopped: number; inUse: number; stillBusy: number; serverStopped: boolean; notOurs: boolean;
    before: GpuMemory | null; after: GpuMemory | null;
};
export type Dataset = { name: string; path: string; folder: boolean; files?: number; bytes?: number };
export type Disk = { free: number; total: number };
export type GpuSample = { utilization: number | null; memoryUsed: number | null; memoryTotal: number | null; temperature: number | null };

export function shellQuote(value: string): string {
    return "'" + value.replace(/'/g, "'\\''") + "'";
}

/** Blank means system Python. A path means that environment's own interpreter. No activation needed. */
export function resolvePython(environment: string): string {
    const env = environment.trim().replace(/\/+$/, "");
    if (!env) {
        return `PY="$(command -v python3)" || { echo "HYPERSTACK_NO_PYTHON python3" >&2; exit 21; }`;
    }
    const base = env === "~" ? `"$HOME"` : env.startsWith("~/") ? `"$HOME"/${shellQuote(env.slice(2))}` : shellQuote(env);
    return `PY=${base}/bin/python; [ -x "$PY" ] || { echo "HYPERSTACK_NO_PYTHON $PY" >&2; exit 21; }`;
}

/** The remote command line for one helper action. The helper itself travels on stdin. */
export function helperCommand(environment: string, action: string, options: object): string {
    const script = `cd "$HOME"; ${resolvePython(environment)}; exec "$PY" - ${action} ${shellQuote(JSON.stringify(options))}`;
    return `bash -lc ${shellQuote(script)}`;
}

/** Login scripts can print their own text, so only the marked line counts. */
export function parseReply<T>(stdout: string): T {
    const line = stdout.split(/\r?\n/).find(l => l.startsWith(MARK));
    if (!line) throw new Error("The GPU machine sent an unexpected answer.");
    return JSON.parse(line.slice(MARK.length)) as T;
}

export function monitorCommand(seconds: number): string {
    const query = "utilization.gpu,memory.used,memory.total,temperature.gpu";
    // Also tells the watcher on that machine that a window is connected. It must end when SSH does:
    // writing to the closed session fails, which stops the loop.
    const loop = `while :; do touch "$HOME/.cache/hyperstack-jupyter/connected" 2>/dev/null; `
        + `nvidia-smi --query-gpu=${query} --format=csv,noheader,nounits -i 0 2>/dev/null || echo none || exit; `
        + `sleep ${Math.max(2, Math.round(seconds))}; done`;
    return `bash -lc ${shellQuote(loop)}`;
}

export function parseGpuSample(line: string): GpuSample | undefined {
    const cells = line.split(",").map(c => c.trim());
    if (cells.length !== 4) return undefined;
    const [utilization, memoryUsed, memoryTotal, temperature] = cells.map(c => /^\d+(\.\d+)?$/.test(c) ? Number(c) : null);
    return { utilization, memoryUsed, memoryTotal, temperature };
}

/** An alias starting with "-" would be read by ssh as an option. */
export function isValidHost(host: string): boolean {
    return /^[^\s-][^\s]*$/.test(host);
}

export function parseSshHosts(config: string): string[] {
    const hosts = config.split(/\r?\n/)
        .map(l => /^\s*Host[\s=]+(.+)$/i.exec(l)?.[1])
        .flatMap(h => h ? h.replace(/#.*$/, "").trim().split(/\s+/) : [])
        .filter(h => h && !/[*?!]/.test(h) && isValidHost(h));
    return [...new Set(hosts)];
}

/** What to type on the GPU machine when Jupyter is missing. Never touches system Python packages. */
export function installHelp(environment: string): string {
    const env = environment.trim().replace(/\/+$/, "");
    if (env) {
        const python = env.startsWith("~/") ? `~/${quoteIfNeeded(env.slice(2))}/bin/python` : `${quoteIfNeeded(env)}/bin/python`;
        return `${python} -m pip install jupyterlab ipykernel`;
    }
    return [
        "sudo apt install -y python3-venv",
        "python3 -m venv --system-site-packages ~/ml",
        "~/ml/bin/python -m pip install jupyterlab ipykernel"
    ].join("\n");
}

function quoteIfNeeded(value: string): string {
    return /^[\w./-]+$/.test(value) ? value : shellQuote(value);
}
