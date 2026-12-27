import { ChildProcess, spawn } from "child_process";
import { EventEmitter } from "events";
import { createReadStream, Stats } from "fs";
import * as fs from "fs/promises";
import * as path from "path";
import receiver from "./remote/receive.py";
import { describeProblem, Settings } from "./connection";
import { AsleepError, message, Problem, ProblemError, sleep } from "./problem";
import { MARK, shellQuote } from "./remote";
import { CancelledError, RemoteError, sshArgs, Target } from "./ssh";

export type LocalFile = { local: string; remote: string; size: number; mtime: number };
export type UploadState = {
    phase: "idle" | "scanning" | "uploading" | "resuming" | "done" | "error";
    name?: string;
    files?: number; totalFiles?: number;
    bytes?: number; totalBytes?: number;
    secondsLeft?: number;
    /** Full path on the GPU machine. */
    remotePath?: string;
    alreadyThere?: number;
    failed?: number;
    problems?: string[];
    problem?: Problem;
};
type Existing = Record<string, [size: number, mtime: number]>;
type Message = {
    dest?: string; free?: number; existing?: Existing;
    files?: number; bytes?: number; done?: boolean; failed?: number; problems?: string[]; fatal?: string;
};

class FatalError extends Error {}

const JUNK = /^(\.DS_Store|\._.*|Thumbs\.db|desktop\.ini)$/;
const RETRY_DELAYS_MS = [2000, 5000, 15000, 30000, 60000];
const IN_MEMORY = 4 * 1024 * 1024;
const READ_AHEAD = 16;

const PROGRAM = Buffer.from(receiver);

export function receiveCommand(dest: string, roots: string[]): string {
    // The program travels first on stdin. That avoids length limits and quoting rules, which differ on Windows.
    const start = `import sys;exec(compile(sys.stdin.buffer.read(${PROGRAM.length}),"receive","exec"))`;
    return `python3 -I -c ${shellQuote(start)} ${shellQuote(JSON.stringify({ dest, roots }))}`;
}

/** Lists files to send. Leaves out macOS and Windows clutter, and links to folders, which could loop. */
export async function scan(sources: string[], signal: AbortSignal): Promise<{ files: LocalFile[]; skipped: string[] }> {
    const files: LocalFile[] = [];
    const skipped: string[] = [];
    const add = (local: string, remote: string, st: Stats) =>
        files.push({ local, remote, size: st.size, mtime: Math.floor(st.mtimeMs / 1000) });
    const walk = async (folder: string, remote: string): Promise<void> => {
        if (signal.aborted) throw new CancelledError();
        const entries = await fs.readdir(folder, { withFileTypes: true });
        for (let i = 0; i < entries.length; i += 64) {
            await Promise.all(entries.slice(i, i + 64).map(async entry => {
                if (JUNK.test(entry.name) || entry.isDirectory()) return;
                const local = path.join(folder, entry.name);
                const st = await fs.stat(local).catch(() => undefined);
                if (st?.isFile()) add(local, `${remote}/${entry.name}`, st);
                else skipped.push(local);
            }));
        }
        for (const entry of entries) if (entry.isDirectory()) await walk(path.join(folder, entry.name), `${remote}/${entry.name}`);
    };
    for (const source of sources) {
        const st = await fs.stat(source);
        const name = path.basename(source);
        if (st.isDirectory()) await walk(source, name);
        else add(source, name, st);
    }
    return { files, skipped };
}

/** What still has to be sent, and which of those would replace a different file. */
export function compare(files: LocalFile[], existing: Existing): { send: LocalFile[]; replaces: number } {
    let replaces = 0;
    const send = files.filter(f => {
        const there = Object.prototype.hasOwnProperty.call(existing, f.remote) ? existing[f.remote] : undefined;
        if (!there) return true;
        if (there[0] === f.size && there[1] === f.mtime) return false;
        replaces++;
        return true;
    });
    return { send, replaces };
}

export class Uploader extends EventEmitter {
    state: UploadState = { phase: "idle" };
    private abort: AbortController | undefined;

    constructor(
        private readonly settings: () => Settings & { uploadFolder: string },
        private readonly reach: (signal: AbortSignal) => Promise<Target>,
        private readonly confirmReplace: (count: number, folder: string) => Promise<boolean>,
        private readonly log: (line: string) => void
    ) { super(); }

    get busy(): boolean { return !!this.abort; }

    cancel(): void { this.abort?.abort(); }

    dispose(): void { this.removeAllListeners(); this.cancel(); }

    async upload(sources: string[]): Promise<void> {
        if (this.busy || !sources.length) return;
        const cfg = this.settings();
        const names = sources.map(s => path.basename(s));
        const name = names.length === 1 ? names[0] : `${names.length} items`;
        const { signal } = this.abort = new AbortController();
        this.set({ phase: "scanning", name });
        try {
            const twice = names.find((n, i) => names.indexOf(n) !== i);
            if (twice) throw new FatalError(`Two of the selected items are called "${twice}". Upload them one at a time.`);
            const { files, skipped } = await scan(sources, signal);
            if (skipped.length) this.log(`Not uploaded, because they are links to folders or unreadable:\n${skipped.slice(0, 20).join("\n")}`);
            if (!files.length) throw new FatalError("There are no files to upload.");
            await this.sendWithRetries(cfg, name, names, files, skipped.length, signal);
        } catch (e) {
            if (signal.aborted) this.set({ phase: "idle" });
            else {
                const problem = e instanceof FatalError ? { title: e.message }
                    : e instanceof AsleepError ? { title: e.message, detail: "Press Connect to wake it up, then upload again." } : describeProblem(e, cfg);
                this.log(`Upload stopped: ${problem.title}${problem.detail ? `\n${problem.detail}` : ""}`);
                this.set({ phase: "error", name, problem });
            }
        } finally {
            this.abort = undefined;
        }
    }

    private async sendWithRetries(cfg: Settings & { uploadFolder: string }, name: string, roots: string[], files: LocalFile[], skipped: number, signal: AbortSignal): Promise<void> {
        const job: Job = { name, roots, files, skipped, confirmed: false, connected: false, best: 0 };
        for (let tries = 0; ; tries++) {
            const before = job.best;
            try {
                return await this.send(cfg, job, signal);
            } catch (e) {
                if (signal.aborted) throw new CancelledError();
                if (job.best > before) tries = 0;
                // A first connection that fails is a setup problem; a later one is worth waiting for.
                if (e instanceof FatalError || e instanceof ProblemError || e instanceof AsleepError || !job.connected || tries >= RETRY_DELAYS_MS.length) throw e;
                this.log(`The upload was interrupted: ${message(e)}`);
                this.set({ ...this.state, phase: "resuming", secondsLeft: undefined });
                await sleep(RETRY_DELAYS_MS[tries], signal);
                if (signal.aborted) throw new CancelledError();
            }
        }
    }

    private async send(cfg: Settings & { uploadFolder: string }, job: Job, signal: AbortSignal): Promise<void> {
        const target = await this.reach(signal);
        if (signal.aborted) throw new CancelledError();
        const child = spawn("ssh", sshArgs(target, receiveCommand(cfg.uploadFolder, job.roots)), { stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
        const stop = () => child.kill();
        signal.addEventListener("abort", stop);
        const remote = new Receiver(child);
        try {
            await remote.write(PROGRAM);
            const hello = await remote.next(m => m.existing);
            job.connected = true;
            const { send, replaces } = compare(job.files, hello.existing!);
            const dest = hello.dest!;
            const remotePath = job.roots.length === 1 ? path.posix.join(dest, job.roots[0]) : dest;
            const bytesOf = (list: LocalFile[]) => list.reduce((sum, f) => sum + f.size, 0);
            const totalBytes = bytesOf(job.files), sendBytes = bytesOf(send);
            const skippedFiles = job.files.length - send.length, skippedBytes = totalBytes - sendBytes;
            job.alreadyThere ??= skippedFiles;
            if (sendBytes > hello.free!) {
                throw new FatalError(`Not enough space on the GPU machine: ${size(sendBytes)} to upload, ${size(hello.free!)} free.`);
            }
            if (replaces && !job.confirmed && !await this.confirmReplace(replaces, remotePath)) {
                this.cancel();
                throw new CancelledError();
            }
            job.confirmed = true;

            const started = Date.now();
            const show = (files: number, bytes: number) => {
                const seconds = (Date.now() - started) / 1000;
                job.best = Math.max(job.best, skippedFiles + files);
                this.set({
                    phase: "uploading", name: job.name, remotePath,
                    files: skippedFiles + files, totalFiles: job.files.length,
                    bytes: skippedBytes + bytes, totalBytes,
                    secondsLeft: seconds > 4 && bytes ? Math.round((sendBytes - bytes) * seconds / bytes) : undefined
                });
            };
            show(0, 0);
            remote.onProgress = m => show(m.files!, m.bytes!);
            const unreadable = await this.stream(remote, send, signal);
            const end = await remote.next(m => m.done);
            this.log(`Uploaded ${end.files} files (${size(end.bytes!)}) to ${remotePath}. ${job.alreadyThere} were already there.`);
            const problems = [...unreadable, ...end.problems!];
            if (problems.length) this.log(`Files that failed:\n${problems.join("\n")}`);
            this.set({
                phase: "done", name: job.name, remotePath, totalFiles: job.files.length, totalBytes,
                alreadyThere: job.alreadyThere, failed: unreadable.length + end.failed! + job.skipped, problems: problems.slice(0, 5)
            });
        } finally {
            signal.removeEventListener("abort", stop);
            child.kill();
        }
    }

    /** Small files are read ahead in parallel, because waiting for each one would dominate with many images. */
    private async stream(remote: Receiver, files: LocalFile[], signal: AbortSignal): Promise<string[]> {
        const unreadable: string[] = [];
        const read = (f: LocalFile | undefined) => f && f.size <= IN_MEMORY
            ? fs.readFile(f.local).catch((e: Error) => e) : Promise.resolve(undefined);
        const queue = files.slice(0, READ_AHEAD).map(read);
        for (let i = 0; i < files.length; i++) {
            if (signal.aborted) throw new CancelledError();
            const file = files[i];
            const data = await queue.shift();
            if (i + READ_AHEAD < files.length) queue.push(read(files[i + READ_AHEAD]));
            if (data instanceof Error) {
                unreadable.push(`${file.remote}: ${data.message}`);
            } else if (data) {
                await remote.write(Buffer.concat([header(file, data.length), data]));
            } else {
                await this.streamLarge(remote, file, unreadable);
            }
        }
        await remote.write(Buffer.from('{"end": true}\n'));
        return unreadable;
    }

    private async streamLarge(remote: Receiver, file: LocalFile, unreadable: string[]): Promise<void> {
        const handle = await fs.open(file.local).catch((e: Error) => e);
        if (handle instanceof Error) { unreadable.push(`${file.remote}: ${handle.message}`); return; }
        const { size: length } = await handle.stat();
        await remote.write(header(file, length));
        let sent = 0;
        if (length) for await (const chunk of createReadStream(file.local, { fd: handle, end: length - 1, highWaterMark: 1 << 20 })) {
            sent += (chunk as Buffer).length;
            await remote.write(chunk as Buffer);
        }
        // The receiver was promised an exact length, so this upload cannot continue.
        if (sent !== length) throw new FatalError(`${file.remote} changed while it was being uploaded. Upload again when it is finished.`);
    }

    private set(state: UploadState): void {
        this.state = state;
        this.emit("change");
    }
}

type Job = {
    name: string; roots: string[]; files: LocalFile[]; skipped: number;
    confirmed: boolean; connected: boolean; best: number; alreadyThere?: number;
};

/** The far end of one SSH session. Every wait ends when the session does. */
class Receiver {
    onProgress: ((m: Message) => void) | undefined;
    private stderr = "";
    private readonly waiting: { match: (m: Message) => unknown; resolve: (m: Message) => void }[] = [];
    private readonly ended: Promise<never>;

    constructor(private readonly child: ChildProcess) {
        let buffer: string[] = [];
        let fail: (e: Error) => void;
        this.ended = new Promise<never>((_, reject) => fail = reject);
        this.ended.catch(() => undefined);
        child.stdin!.on("error", () => { /* the exit below says why */ });
        child.stderr!.setEncoding("utf8").on("data", d => this.stderr = (this.stderr + d).slice(-4000));
        child.stdout!.setEncoding("utf8").on("data", (d: string) => {
            const lines = d.split("\n");
            buffer.push(lines[0]);
            for (let i = 1; i < lines.length; i++) {
                const line = buffer.join("");
                buffer = [lines[i]];
                if (!line.startsWith(MARK)) continue;
                const m = JSON.parse(line.slice(MARK.length)) as Message;
                if (m.fatal) return fail(new FatalError(m.fatal));
                const at = this.waiting.findIndex(w => w.match(m));
                if (at >= 0) this.waiting.splice(at, 1)[0].resolve(m);
                else if (m.files !== undefined && !m.done) this.onProgress?.(m);
            }
        });
        child.on("error", e => fail(e));
        child.on("close", code => fail(new RemoteError(this.stderr.trim() || "The connection to the GPU machine ended.", code, this.stderr.trim())));
    }

    next(match: (m: Message) => unknown): Promise<Message> {
        return Promise.race([this.ended, new Promise<Message>(resolve => this.waiting.push({ match, resolve }))]);
    }

    async write(data: Buffer): Promise<void> {
        const stdin = this.child.stdin!;
        if (stdin.write(data)) return;
        let drained: () => void = () => undefined;
        const drain = new Promise<void>(resolve => stdin.once("drain", drained = resolve));
        try { await Promise.race([this.ended, drain]); } finally { stdin.removeListener("drain", drained); }
    }
}

function header(file: LocalFile, length: number): Buffer {
    return Buffer.from(JSON.stringify({ p: file.remote, s: length, m: file.mtime }) + "\n");
}

export function size(bytes: number): string {
    const units = ["bytes", "KB", "MB", "GB", "TB"];
    let i = 0;
    while (bytes >= 1000 && i < units.length - 1) { bytes /= 1000; i++; }
    return `${i > 1 && bytes < 100 ? bytes.toFixed(1) : Math.round(bytes)} ${units[i]}`;
}

