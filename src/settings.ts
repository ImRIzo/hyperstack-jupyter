import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { parseSshHosts } from "./remote";
import type { Settings } from "./connection";

const DEFAULTS: Settings & { connectWhenNotebookNeedsIt: boolean; uploadFolder: string } = {
    sshHost: "",
    sshUser: "",
    sshKey: "",
    vmId: 0,
    vmName: "",
    keepPublicIp: false,
    remotePort: 6969,
    localPort: 6969,
    pythonEnvironment: "",
    jupyterServer: "auto",
    startJupyterIfNeeded: true,
    onDisconnect: "freeMemory",
    freeGpuAfterMinutes: 30,
    connectWhenNotebookNeedsIt: true,
    uploadFolder: "~/datasets",
    startupTimeoutSeconds: 60,
    gpuRefreshSeconds: 5
};

/** Names from the person's own SSH config. */
export async function sshHosts(): Promise<string[]> {
    return parseSshHosts(await fs.readFile(path.join(os.homedir(), ".ssh", "config"), "utf8").catch(() => ""));
}

// VS Code refuses to write settings.json when, for example, it has a syntax error. A choice made in the
// panel must still count, so it is kept here for as long as the setting shows the value it replaced.
type Override = { value: unknown; replaces: unknown };
const STORE_KEY = "settingOverrides";
let store: vscode.Memento | undefined;

const configured = (key: string) =>
    vscode.workspace.getConfiguration("hyperstack").get(key, (DEFAULTS as Record<string, unknown>)[key]);
const overrides = () => store?.get<Record<string, Override>>(STORE_KEY) ?? {};

export function readSettings(): typeof DEFAULTS {
    const held = overrides();
    return Object.fromEntries(Object.keys(DEFAULTS).map(key => {
        const value = configured(key);
        return [key, held[key] && held[key].replaces === value ? held[key].value : value];
    })) as typeof DEFAULTS;
}

/** Drops choices that VS Code has saved, or that a later edit of the settings replaced. */
export async function pruneOverrides(): Promise<void> {
    const held = Object.entries(overrides());
    const needed = held.filter(([key, o]) => o.replaces === configured(key));
    if (needed.length !== held.length) await store?.update(STORE_KEY, Object.fromEntries(needed));
}

/** Takes effect at once. Returns why VS Code could not write its settings file, if it could not. */
export async function saveSettings(values: Record<string, unknown>): Promise<string | undefined> {
    const current = readSettings() as Record<string, unknown>;
    const changes: [string, unknown][] = [];
    for (const key of Object.keys(DEFAULTS)) {
        if (!(key in values)) continue;
        const kind = typeof current[key];
        const value = kind === "number" ? Number(values[key]) : kind === "string" ? String(values[key]).trim() : values[key];
        if (value !== current[key]) changes.push([key, value]);
    }
    if (!changes.length) return undefined;
    const held = { ...overrides() };
    for (const [key, value] of changes) held[key] = { value, replaces: configured(key) };
    await store?.update(STORE_KEY, held);

    const write = async () => {
        const c = vscode.workspace.getConfiguration("hyperstack");
        for (const [key, value] of changes) await c.update(key, value, vscode.ConfigurationTarget.Global);
    };
    let timer: NodeJS.Timeout | undefined;
    const slow = new Promise<never>((_, reject) => timer = setTimeout(() => reject(new Error("VS Code did not answer.")), 3000));
    try {
        await Promise.race([write(), slow]);
        await pruneOverrides();
        return undefined;
    } catch (e) {
        return e instanceof Error ? e.message : String(e);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * 0.1.0 used ~/ml by default and its Configure command saved that value, so it outlives the new blank default.
 * Replaces it once; a ~/ml chosen after that is kept.
 */
export async function initSettings(state: vscode.Memento, log: (line: string) => void): Promise<void> {
    store = state;
    await pruneOverrides();
    // Up to 0.4 this name was the default, so it was never saved. Keep it for people who rely on it.
    const usedBefore = !!state.get("replacedOldPythonDefault");
    if (!state.get("keptOldHostDefault")) {
        const old = "hyperstack-gpu";
        if (usedBefore && !readSettings().sshHost && (await sshHosts()).includes(old)) {
            void saveSettings({ sshHost: old }).then(problem => problem && log(`VS Code could not update its settings file: ${problem}`));
        }
        await state.update("keptOldHostDefault", true);
    }
    const done = "replacedOldPythonDefault";
    if (state.get(done)) return;
    if (readSettings().pythonEnvironment.trim().replace(/\/+$/, "") === "~/ml") {
        log("Using system Python. The ~/ml setting came from version 0.1.0.");
        // Not awaited: the choice already counts, and a slow write must not hold up the panel.
        void saveSettings({ pythonEnvironment: "" }).then(problem => {
            if (problem) log(`VS Code could not update its settings file: ${problem}`);
        });
    }
    await state.update(done, true);
}
