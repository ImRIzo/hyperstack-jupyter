import { EventEmitter } from "events";
import { ApiError, HyperstackApi, Vm } from "./hyperstackApi";
import { AsleepError, message, ProblemError, sleep } from "./problem";
import { CancelledError } from "./ssh";

export type MachineState = {
    /** False until an API key is saved. */
    hasKey: boolean;
    vm?: { id: number; name: string; status: string; gpu?: string; region?: string; ip?: string };
    /** Something this extension asked for and is waiting on. */
    busy?: "hibernating" | "rebooting";
    error?: string;
    /** US dollars left on the account. undefined: not known yet. null: this API key cannot see it. */
    credit?: number | null;
};
export type WakeOptions = {
    /** Without this, a machine that is off stays off. */
    wake: boolean;
    /** Keep asking for up to an hour when no GPU is free. */
    keepTrying?: boolean;
    note: (text: string) => void;
};

const TIMING = {
    poll: 5000,
    retry: 60000,
    keepTrying: 60 * 60000,
    transition: 30 * 60000,
    /** How long the old status may linger after a request was accepted. */
    lag: 90000,
    /** How long to wait for the address Hyperstack may give by itself, before asking for one. */
    ownAddress: 10000,
    newAddress: 3 * 60000,
    /** How long SSH may take to answer after the machine reports as running. */
    boot: 6 * 60000
};

/** The chosen Hyperstack virtual machine: its state, waking it up and putting it to sleep. */
export class Machine extends EventEmitter {
    state: MachineState = { hasKey: false };
    /** When it was last seen in another state than running. */
    private lastOff?: { id: number; at: number };
    private credit: number | null | undefined;
    private settling: Promise<string> | undefined;

    constructor(
        private readonly apiKey: () => Thenable<string | undefined>,
        private readonly vmId: () => number,
        private readonly log: (line: string) => void,
        private readonly timing = TIMING
    ) { super(); }

    async api(): Promise<HyperstackApi> {
        const key = await this.apiKey();
        if (!key) throw new ProblemError({ title: "Add your Hyperstack API key first.", fix: "setApiKey" });
        return new HyperstackApi(key);
    }

    /** Looks once, for the panel. */
    async refresh(): Promise<void> {
        const id = this.vmId();
        const hasKey = !!await this.apiKey();
        if (!hasKey || !id) return this.set({ hasKey });
        const api = await this.api();
        const credit = this.loadCredit(api);
        try {
            const vm = await api.vm(id);
            if (id === this.vmId()) this.show(vm);
        } catch (e) {
            if (id === this.vmId()) this.set({ ...this.state, hasKey, error: apiProblem(e).problem.title });
        }
        await credit;
        this.set(this.state);
    }

    private async loadCredit(api: HyperstackApi): Promise<void> {
        try {
            this.credit = await api.credit();
        } catch (e) {
            if (e instanceof ApiError && (e.status === undefined || e.status === 429 || e.status >= 500)) return; // Passing. Keep the last amount.
            if (this.credit !== null) this.log(`The credit balance is not available: ${message(e)}`);
            this.credit = null;
        }
    }

    /** Resolves when the machine is running and has an address. woke says whether it started only just now. */
    async ensureRunning(signal: AbortSignal, options: WakeOptions): Promise<{ vm: Vm; woke: boolean }> {
        const api = await this.api();
        const id = this.vmId();
        if (this.settling) {
            // Waking a machine up halfway through would look like a failed hibernation.
            if (!options.wake) throw new AsleepError("The machine is on its way down.");
            options.note(`Waiting for the machine to finish ${this.state.busy ?? "hibernating"} first.`);
            await Promise.race([this.settling.catch(() => undefined), sleep(this.timing.transition, signal)]);
        }
        const giveUp = Date.now() + this.timing.keepTrying;
        let asked = 0;          // when the last start or restore was accepted
        let moved = false;      // whether the machine reacted to it
        let woke = false;
        let addressAsked = 0;
        let addressRefusal = "";
        let since = Date.now(); // when the current status was first seen
        let status = "";
        let misses = 0;

        for (;;) {
            if (signal.aborted) throw new CancelledError();
            let vm: Vm;
            try {
                vm = await api.vm(id, signal);
                misses = 0;
            } catch (e) {
                if (signal.aborted) throw new CancelledError();
                const passing = e instanceof ApiError && (e.status === undefined || e.status === 429 || e.status >= 500);
                // While waiting for minutes, one failed look must not end it.
                if (!passing || (!woke && !status) || ++misses > 6) throw e instanceof ApiError && e.status !== undefined ? apiProblem(e) : e;
                await sleep(this.timing.poll * misses, signal);
                continue;
            }
            this.show(vm);
            if (vm.status !== status) { status = vm.status; since = Date.now(); }
            const waited = Date.now() - since;

            if (status === "ACTIVE") {
                if (vm.floating_ip) return { vm, woke: woke || !!addressAsked || this.justStarted() };
                // Hibernating releases the address, and waking up does not always bring a new one.
                options.note(`Waiting for ${vm.name} to get a public IP address.`);
                if (options.wake && !addressAsked && waited >= this.timing.ownAddress) {
                    addressAsked = Date.now();
                    try {
                        await api.attachIp(id);
                        this.log(`Asked Hyperstack for a public IP address for ${vm.name}.`);
                    } catch (e) {
                        if (e instanceof ApiError && [401, 403].includes(e.status ?? 0)) throw apiProblem(e);
                        // It can also refuse because an address is already on its way, so look a little longer.
                        addressRefusal = message(e);
                        this.log(`Hyperstack did not attach a public IP address: ${addressRefusal}`);
                    }
                }
                const patience = addressRefusal || !options.wake ? this.timing.ownAddress : this.timing.newAddress;
                if (Date.now() - (addressAsked || since) > patience) {
                    throw new ProblemError({
                        title: `${vm.name} has no public IP address.`,
                        detail: `${addressRefusal}\nTurn on Public IP Attached in the Hyperstack console, on the machine's Networking tab.`.trim()
                    });
                }
            } else if (status === "HIBERNATED" || status === "SHUTOFF") {
                if (!options.wake) throw new AsleepError(`${vm.name} is ${status === "SHUTOFF" ? "stopped" : "hibernated"}.`);
                woke = true;
                let refusal: string | undefined;
                if (!asked) {
                    options.note(`Waking up ${vm.name}. This can take a few minutes.`);
                    try {
                        await (status === "SHUTOFF" ? api.start(id) : api.restore(id));
                        asked = Date.now();
                        moved = false;
                        this.log(`Asked Hyperstack to wake up ${vm.name}.`);
                    } catch (e) {
                        const known = apiProblem(e);
                        if (e instanceof ApiError && [401, 403, 404].includes(e.status ?? 0)) throw known;
                        refusal = message(e);
                    }
                } else if (moved || Date.now() - asked > this.timing.lag) {
                    refusal = "The machine went back to sleep.";
                }
                if (refusal) {
                    asked = 0;
                    this.log(`Hyperstack could not wake up ${vm.name}: ${refusal}`);
                    const stock = await this.stockText(api, vm);
                    if (!options.keepTrying || Date.now() > giveUp) {
                        throw new ProblemError({
                            title: `Hyperstack could not wake up ${vm.name}.`,
                            detail: `${refusal}\n${stock} It can only wake up when the same kind of machine is free.`.trim(),
                            fix: "keepTrying"
                        });
                    }
                    options.note(`${stock || `Hyperstack could not wake up ${vm.name}.`} Trying again every minute, for up to an hour.`);
                    await sleep(this.timing.retry, signal);
                    continue;
                }
            } else if (status === "ERROR") {
                throw new ProblemError({ title: `Hyperstack reports an error with ${vm.name}.`, detail: "A hard reboot can help. If it does not, contact Hyperstack support.", fix: "hardReboot" });
            } else if (/^DELET/.test(status)) {
                throw new ProblemError({ title: `${vm.name} was deleted.`, fix: "chooseMachine" });
            } else {
                // On the way somewhere: RESTORING, STARTING, HIBERNATING, STOPPING, REBOOTING, BUILD...
                if (!options.wake && /^(HIBERNATING|STOPPING)$/.test(status)) throw new AsleepError(`${vm.name} is going to sleep.`);
                moved = true;
                woke = true;
                if (waited > this.timing.transition) {
                    throw new ProblemError({ title: `${vm.name} has been ${status.toLowerCase()} for 30 minutes.`, detail: "Check it in the Hyperstack console, or contact Hyperstack support." });
                }
                options.note(/^(HIBERNATING|STOPPING)$/.test(status)
                    ? `${vm.name} is still going to sleep. It will be woken up right after.`
                    : `Waking up ${vm.name}. This can take a few minutes.`);
            }
            await sleep(this.timing.poll, signal);
        }
    }

    /** Resolves when Hyperstack reports the machine as hibernated, which is when charges for the GPU stop. */
    async hibernate(keepIp: boolean): Promise<string> {
        const api = await this.api();
        const id = this.vmId();
        try {
            const vm = await api.vm(id);
            this.show(vm);
            if (vm.status === "HIBERNATED") return vm.name;
            if (vm.status !== "HIBERNATING") {
                if (vm.status !== "ACTIVE") {
                    throw new ProblemError({ title: `${vm.name} cannot hibernate while it is ${vm.status.toLowerCase()}.`, detail: "Hyperstack only hibernates a running machine." });
                }
                await api.hibernate(id, keepIp);
                this.log(`Asked Hyperstack to hibernate ${vm.name}.`);
            }
        } catch (e) { throw apiProblem(e); }
        return this.settling = this.settle("hibernating", id, "HIBERNATED", ["ACTIVE", "HIBERNATING"]);
    }

    async hardReboot(): Promise<string> {
        const api = await this.api();
        const id = this.vmId();
        try { await api.hardReboot(id); } catch (e) { throw apiProblem(e); }
        this.log("Asked Hyperstack for a hard reboot.");
        return this.settling = this.settle("rebooting", id, "ACTIVE", ["ERROR", "REBOOTING", "HARD_REBOOT"]);
    }

    private async settle(busy: "hibernating" | "rebooting", id: number, goal: string, passing: string[]): Promise<string> {
        const started = Date.now();
        let moved = false;
        try {
            this.set({ ...this.state, busy });
            const api = await this.api();
            while (Date.now() - started < this.timing.transition) {
                await sleep(this.timing.poll);
                let vm: Vm;
                try { vm = await api.vm(id); } catch (e) {
                    if (e instanceof ApiError && [401, 403, 404].includes(e.status ?? 0)) throw apiProblem(e);
                    continue;
                }
                this.show(vm);
                const early = Date.now() - started < this.timing.lag;
                if (vm.status !== "ACTIVE" && vm.status !== "ERROR") moved = true;
                if (vm.status === goal && (goal !== "ACTIVE" || moved || !early)) return vm.name;
                const stuck = !passing.includes(vm.status) && vm.status !== goal;
                if ((moved || !early) && (stuck || (goal === "HIBERNATED" && vm.status === "ACTIVE"))) {
                    throw new ProblemError({ title: `${vm.name} is ${vm.status.toLowerCase()} instead of ${goal.toLowerCase()}.`, detail: "Check it in the Hyperstack console, because it may still be charged." });
                }
            }
            throw new ProblemError({ title: "Hyperstack is taking longer than 30 minutes.", detail: "Check the machine in the Hyperstack console, because it may still be charged." });
        } finally {
            this.settling = undefined;
            this.set({ ...this.state, busy: undefined });
        }
    }

    private async stockText(api: HyperstackApi, vm: Vm): Promise<string> {
        const gpu = vm.flavor?.gpu, region = vm.environment?.region;
        if (!gpu || !region) return "";
        const free = await api.stock(gpu, region).catch(() => undefined);
        return free === undefined ? "" : free === "0" ? `No ${gpu} is free in ${region} right now.` : `Hyperstack lists ${free} free ${gpu} in ${region}.`;
    }

    /** Also true after a hard reboot, or a wake-up that was cancelled halfway. */
    private justStarted(): boolean {
        return this.lastOff?.id === this.vmId() && Date.now() - this.lastOff.at < this.timing.boot;
    }

    private show(vm: Vm): void {
        if (vm.status !== "ACTIVE") this.lastOff = { id: vm.id, at: Date.now() };
        const gpu = vm.flavor?.gpu && `${(vm.flavor.gpu_count ?? 1) > 1 ? `${vm.flavor.gpu_count} × ` : ""}${vm.flavor.gpu}`;
        this.set({
            hasKey: true, busy: this.state.busy,
            vm: { id: vm.id, name: vm.name, status: vm.status, gpu, region: vm.environment?.region, ip: vm.floating_ip ?? undefined }
        });
    }

    private set(next: MachineState): void {
        if (!next.hasKey) this.credit = undefined;
        const state = { ...next, credit: this.credit };
        if (JSON.stringify(state) === JSON.stringify(this.state)) return;
        this.state = state;
        this.emit("change");
    }
}

export function apiProblem(e: unknown): ProblemError {
    if (e instanceof ProblemError) return e;
    if (e instanceof ApiError) {
        if (e.status === 401) return new ProblemError({ title: "Hyperstack did not accept the API key.", detail: e.message, fix: "setApiKey" });
        if (e.status === 403) return new ProblemError({ title: "This API key is not allowed to do that.", detail: `${e.message}\nHyperstack needs virtual machine and billing permissions for this.`, fix: "setApiKey" });
        if (e.status === 404) return new ProblemError({ title: "Hyperstack does not know this machine any more.", detail: e.message, fix: "chooseMachine" });
        return new ProblemError({ title: e.status === undefined ? e.message : "Hyperstack refused the request.", detail: e.status === undefined ? undefined : e.message });
    }
    return new ProblemError({ title: message(e) });
}

/** The login name Hyperstack sets up for each kind of image. */
export function loginFor(vm: Vm): string {
    const image = vm.image?.name ?? "";
    return /debian/i.test(image) ? "debian" : /alma/i.test(image) ? "almalinux" : "ubuntu";
}
