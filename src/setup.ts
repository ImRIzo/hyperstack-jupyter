import { EventEmitter } from "events";
import { isIP } from "net";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { hostKeyAlias, Prepare } from "./connection";
import { ApiError, HyperstackApi, Vm } from "./hyperstackApi";
import { createKey, findPrivateKey, publicKeyOf, sameKey, usePrivateKey } from "./keys";
import { apiProblem, loginFor, Machine } from "./machine";
import { message, ProblemError } from "./problem";
import { readSettings, saveSettings } from "./settings";
import { run, Target } from "./ssh";

const SECRET = "hyperstack.apiKey";
const LAST_SEEN = "lastSeenMachine";
type LastSeen = { vmId: number; ip: string; login: string };

export type SetupState = {
    /** The machine was made with a key whose private half was not found on this computer. */
    missingKey?: { name: string };
    /** A key made here, to show and hand to Hyperstack. */
    newKey?: { file: string; publicKey: string; added?: string };
};

/** API key, choice of machine and SSH key. */
export class Setup extends EventEmitter {
    state: SetupState = {};
    readonly machine: Machine;

    constructor(private readonly context: vscode.ExtensionContext, private readonly log: (line: string) => void) {
        super();
        this.machine = new Machine(() => context.secrets.get(SECRET), () => readSettings().vmId, log);
    }

    // ------------------------------------------------------------ connecting

    readonly prepare: Prepare = async (signal = new AbortController().signal, options, note) => {
        const { vmId, sshHost } = readSettings();
        if (!vmId) {
            if (sshHost) return { target: this.target(), woke: false };
            throw new ProblemError({ title: "Choose a machine first.", detail: "Add your Hyperstack API key, or enter an SSH host in the settings.", fix: "setUp" });
        }
        try {
            const { vm, woke } = await this.machine.ensureRunning(signal, { ...options, wake: !!options.wake, note });
            const seen: LastSeen = { vmId, ip: vm.floating_ip!, login: loginFor(vm) };
            await this.context.globalState.update(LAST_SEEN, seen);
            return { target: this.target(seen), woke };
        } catch (e) {
            // Hyperstack's API being down must not stop people from using a machine that runs.
            const seen = this.context.globalState.get<LastSeen>(LAST_SEEN);
            const unreachable = e instanceof ApiError && e.status === undefined;
            if (!unreachable) throw e;
            if (seen?.vmId !== vmId) throw apiProblem(e);
            this.log("Hyperstack's API could not be reached. Trying the machine's last known address.");
            return { target: this.target(seen), woke: false };
        }
    };

    private target(seen?: LastSeen): Target {
        const { sshHost, sshUser, sshKey, vmName } = readSettings();
        const options = sshKey ? ["-i", fullPath(sshKey), "-o", "IdentitiesOnly=yes"] : [];
        if (!seen) {
            if (sshUser) options.push("-l", sshUser);
            return { label: sshHost, destination: sshHost, options };
        }
        if (!isIP(seen.ip)) throw new ProblemError({ title: "Hyperstack returned an address that is not valid." });
        // Goes on the command line, where it wins over an outdated HostName in ~/.ssh/config.
        options.push("-o", `HostName=${seen.ip}`, "-o", `HostKeyAlias=${hostKeyAlias(seen.vmId)}`, "-o", "StrictHostKeyChecking=accept-new");
        if (sshUser || !sshHost) options.push("-l", sshUser || seen.login);
        return { label: vmName, destination: sshHost || seen.ip, options };
    }

    // ----------------------------------------------------------------- steps

    async setApiKey(): Promise<void> {
        const key = (await vscode.window.showInputBox({
            title: "Hyperstack API key", password: true, ignoreFocusOut: true,
            prompt: "Create one at console.hyperstack.cloud/api-keys. It is kept in this computer's secure storage.",
            validateInput: v => /^\S+$/.test(v.trim()) ? undefined : "Paste the API key."
        }))?.trim();
        if (!key) return;
        try {
            await new HyperstackApi(key).vms();
        } catch (e) {
            const { problem } = apiProblem(e);
            void vscode.window.showErrorMessage([problem.title, problem.detail].filter(Boolean).join(" "));
            return;
        }
        await this.context.secrets.store(SECRET, key);
        await this.machine.refresh();
        if (!readSettings().vmId) await this.chooseMachine();
    }

    async removeApiKey(): Promise<void> {
        await this.context.secrets.delete(SECRET);
        await this.machine.refresh();
        void vscode.window.showInformationMessage("The Hyperstack API key was removed from this computer.");
    }

    async chooseMachine(): Promise<void> {
        const vms = await this.guard(async () => (await this.machine.api()).vms());
        if (!vms) return;
        if (!vms.length) {
            const answer = await vscode.window.showInformationMessage("Your Hyperstack account has no machines yet. Create one in the console, then choose it here.", "Open Hyperstack");
            if (answer) openConsole();
            return;
        }
        const alias = readSettings().sshHost;
        const aliasIp = alias ? (await lookUp(alias)).ip : undefined;
        let vm = vms.length === 1 ? vms[0] : undefined;
        if (!vm) {
            const items = vms.map(v => ({
                label: v.name, vm: v,
                description: [v.status.toLowerCase(), v.flavor?.gpu, v.environment?.region].filter(Boolean).join(", "),
                detail: aliasIp && v.floating_ip === aliasIp ? `This is ${alias} in your SSH config` : undefined
            }));
            vm = (await vscode.window.showQuickPick(items, { title: "Choose your Hyperstack machine", matchOnDescription: true, ignoreFocusOut: true }))?.vm;
        }
        if (!vm) return;
        await saveSettings({ vmId: vm.id, vmName: vm.name });
        this.log(`Using the Hyperstack machine ${vm.name}.`);
        await this.machine.refresh();
        await this.matchKey(vm, !!aliasIp && vm.floating_ip === aliasIp);
    }

    /** Finds the private key that belongs to the machine, so nobody has to know which one it is. */
    private async matchKey(vm: Vm, aliasIsThisMachine: boolean): Promise<void> {
        this.set({ ...this.state, missingKey: undefined });
        if (aliasIsThisMachine) return; // The SSH config already has the right key.
        const name = vm.keypair?.name;
        const registered = await this.registeredKey(vm).catch(() => undefined);
        const file = registered && await findPrivateKey(registered);
        const { sshHost } = readSettings();
        if (file) {
            // The address may be from before it hibernated. The same key means it is the same machine,
            // so keep the name, with any login, jump host or keychain option it has.
            if (sshHost && (await lookUp(sshHost)).keys.includes(path.normalize(file))) return;
            this.log(`Found the SSH key for ${vm.name}: ${file}`);
            await saveSettings({ sshKey: file, sshHost: "", sshUser: "" });
        } else if (!sshHost) {
            await saveSettings({ sshKey: "" });
            this.set({ ...this.state, missingKey: { name: name ?? "unknown" } });
        }
    }

    private async registeredKey(vm: Vm): Promise<string | undefined> {
        const keys = (await (await this.machine.api()).keypairs()).filter(k => k.name === vm.keypair?.name);
        return (keys.find(k => k.environment?.name === vm.environment?.name) ?? keys[0])?.public_key;
    }

    async chooseKey(): Promise<void> {
        const picked = await vscode.window.showOpenDialog({
            title: "Choose the private SSH key for this machine", openLabel: "Use Key", canSelectMany: false,
            defaultUri: vscode.Uri.file(path.join(os.homedir(), ".ssh"))
        });
        if (!picked?.length) return;
        await this.guard(async () => {
            const { file, publicKey } = await usePrivateKey(picked[0].fsPath);
            const { vmId, vmName } = readSettings();
            if (vmId && publicKey) {
                const registered = await (async () => this.registeredKey(await (await this.machine.api()).vm(vmId)))().catch(() => undefined);
                if (registered && !sameKey(registered, publicKey)) {
                    const answer = await vscode.window.showWarningMessage(`This is not the key ${vmName} was created with.`,
                        { modal: true, detail: "Use it only if you added it to the machine yourself." }, "Use Anyway");
                    if (!answer) return;
                }
            }
            await saveSettings({ sshKey: file });
            this.set({ ...this.state, missingKey: undefined });
        });
    }

    /** Reuses the key from last time, so pressing the button twice does not leave spare keys behind. */
    async createKey(): Promise<void> {
        await this.guard(async () => {
            const { sshKey } = readSettings();
            const known = sshKey ? await publicKeyOf(fullPath(sshKey)) : undefined;
            const key = known ? { file: sshKey, publicKey: known } : await createKey();
            if (!known) {
                this.log(`Created an SSH key: ${key.file}`);
                await saveSettings({ sshKey: key.file });
            }
            this.set({ ...this.state, newKey: key });
        });
    }

    async addKeyToHyperstack(): Promise<void> {
        const key = this.state.newKey;
        if (!key) return;
        await this.guard(async () => {
            const api = await this.machine.api();
            const environments = await api.environments();
            if (!environments.length) throw new Error("Your Hyperstack account has no environment yet. Create one in the console first.");
            const environment = environments.length === 1 ? environments[0].name : await vscode.window.showQuickPick(
                environments.map(e => ({ label: e.name, description: e.region })), { title: "Which environment will the machine be in?" }).then(e => e?.label);
            if (!environment) return;
            const name = path.basename(key.file).replace(/_/g, "-");
            await api.addKeypair(name, environment, key.publicKey);
            this.set({ ...this.state, newKey: { ...key, added: `${name} in ${environment}` } });
        });
    }

    closeKey(): void { this.set({ ...this.state, newKey: undefined }); }

    private async guard<T>(act: () => Promise<T>): Promise<T | undefined> {
        try {
            return await act();
        } catch (e) {
            const problem = e instanceof ApiError || e instanceof ProblemError ? apiProblem(e).problem : { title: message(e), detail: undefined };
            this.log([problem.title, problem.detail].filter(Boolean).join("\n"));
            void vscode.window.showErrorMessage([problem.title, problem.detail].filter(Boolean).join(" "));
            return undefined;
        }
    }

    private set(state: SetupState): void {
        this.state = state;
        this.emit("change");
    }
}

export function openConsole(): void { void vscode.env.openExternal(vscode.Uri.parse("https://console.hyperstack.cloud/virtual-machines")); }
export function openApiKeys(): void { void vscode.env.openExternal(vscode.Uri.parse("https://console.hyperstack.cloud/api-keys")); }

/** What the person's SSH config says about a name. */
async function lookUp(alias: string): Promise<{ ip?: string; keys: string[] }> {
    const out = await run("ssh", ["-G", alias], { timeoutMs: 5000 }).catch(() => "");
    const all = (field: string) => [...out.matchAll(new RegExp(`^${field} (.+)$`, "gim"))].map(m => m[1].trim());
    return { ip: all("hostname")[0], keys: all("identityfile").map(f => path.normalize(fullPath(f))) };
}

/** ssh only expands ~ in its config file, not on the command line. */
function fullPath(file: string): string { return file.replace(/^~(?=[\\/])/, os.homedir()); }
