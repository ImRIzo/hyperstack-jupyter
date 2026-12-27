/** A problem in words the person can act on. */
export type Problem = {
    title: string;
    detail?: string;
    /** Commands to run on the GPU machine. */
    commands?: string;
    fix?: "useSystemPython" | "editSettings" | "allowStart" | "setUp" | "setApiKey" | "chooseMachine" | "chooseKey" | "keepTrying" | "hardReboot";
};

export class ProblemError extends Error {
    constructor(readonly problem: Problem) { super(problem.title); }
}

/** The machine is off, and this attempt was not allowed to wake it, because running it costs money. */
export class AsleepError extends Error {}

export function sleep(ms: number, signal?: AbortSignal): Promise<void> {
    return new Promise(resolve => {
        if (signal?.aborted) return resolve();
        const done = () => { clearTimeout(timer); signal?.removeEventListener("abort", done); resolve(); };
        const timer = setTimeout(done, ms);
        signal?.addEventListener("abort", done);
    });
}

export function message(e: unknown): string { return e instanceof Error ? e.message : String(e); }
