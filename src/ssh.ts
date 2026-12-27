import { spawn, ChildProcess } from "child_process";
import * as http from "http";
import * as net from "net";

export class RemoteError extends Error {
    constructor(message: string, readonly code: number | null, readonly stderr: string) { super(message); }
}
export class CancelledError extends Error { constructor() { super("Cancelled"); } }

// BatchMode: never hang on a password prompt nobody can see.
const COMMON = ["-o", "BatchMode=yes", "-o", "ConnectTimeout=12", "-o", "ServerAliveInterval=15", "-o", "ServerAliveCountMax=3"];

/** Where ssh connects, and the options that belong to it. */
export type Target = { label: string; destination: string; options: string[] };

export function sshArgs(target: Target, remoteCommand: string): string[] {
    return [...COMMON, ...target.options, "-T", target.destination, remoteCommand];
}

export function tunnelArgs(target: Target, localPort: number, remotePort: number): string[] {
    return [...COMMON, ...target.options, "-N", "-T", "-o", "ExitOnForwardFailure=yes",
        "-L", `127.0.0.1:${localPort}:127.0.0.1:${remotePort}`, target.destination];
}

export function run(command: string, args: string[], options: { timeoutMs?: number; input?: string; signal?: AbortSignal } = {}): Promise<string> {
    const { timeoutMs = 30000, input, signal } = options;
    return new Promise((resolve, reject) => {
        if (signal?.aborted) return reject(new CancelledError());
        const child = spawn(command, args, { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        let stdout = "";
        let stderr = "";
        const finish = (act: () => void) => { clearTimeout(timer); signal?.removeEventListener("abort", abort); act(); };
        const abort = () => { child.kill(); finish(() => reject(new CancelledError())); };
        const timer = setTimeout(() => {
            child.kill();
            finish(() => reject(new RemoteError("The GPU machine took too long to answer.", null, stderr)));
        }, timeoutMs);
        signal?.addEventListener("abort", abort);
        child.stdout.setEncoding("utf8").on("data", d => stdout += d);
        child.stderr.setEncoding("utf8").on("data", d => stderr += d);
        child.stdin.on("error", () => { /* ssh exited before reading; its exit code tells why */ });
        child.stdin.end(input ?? "");
        child.on("error", e => finish(() => reject(e)));
        child.on("close", code => finish(() => code === 0
            ? resolve(stdout)
            : reject(new RemoteError(stderr.trim() || `${command} exited with code ${code}`, code, stderr.trim()))));
    });
}

export function openTunnel(target: Target, localPort: number, remotePort: number): ChildProcess {
    return spawn("ssh", tunnelArgs(target, localPort, remotePort), { stdio: ["ignore", "ignore", "pipe"], windowsHide: true });
}

/** Resolves once Jupyter answers through the tunnel; rejects as soon as the tunnel process ends. */
export async function waitForTunnel(tunnel: ChildProcess, port: number, basePath: string, signal: AbortSignal, timeoutMs = 20000): Promise<void> {
    let stderr = "";
    let ended = false;
    tunnel.stderr?.setEncoding("utf8").on("data", d => stderr = (stderr + d).slice(-2000));
    tunnel.once("error", e => { ended = true; stderr = e.message; });
    tunnel.once("exit", () => ended = true);
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
        if (signal.aborted) throw new CancelledError();
        if (ended) throw new RemoteError("The SSH tunnel closed right away.", null, stderr.trim());
        if (await answers(port, basePath)) return;
        await new Promise(r => setTimeout(r, 300));
    }
    throw new RemoteError("Jupyter did not answer through the SSH tunnel.", null, stderr.trim());
}

function answers(port: number, basePath: string): Promise<boolean> {
    return new Promise(resolve => {
        const req = http.get({ host: "127.0.0.1", port, path: `${basePath}api`, timeout: 2000 }, res => {
            res.resume();
            resolve(res.statusCode === 200);
        });
        req.on("timeout", () => req.destroy());
        req.on("error", () => resolve(false));
    });
}

function listenOnce(port: number): Promise<number> {
    return new Promise((resolve, reject) => {
        const server = net.createServer();
        server.once("error", reject);
        server.listen(port, "127.0.0.1", () => {
            const chosen = (server.address() as net.AddressInfo).port;
            server.close(err => err ? reject(err) : resolve(chosen));
        });
    });
}

export function findFreePort(preferred: number): Promise<number> {
    return listenOnce(preferred).catch(() => listenOnce(0));
}
