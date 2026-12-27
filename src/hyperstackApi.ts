// Client for the parts of the Hyperstack API this extension uses.
// https://docs.hyperstack.cloud/docs/api-reference/
const API_URL = "https://infrahub-api.nexgencloud.com/v1";

export type Vm = {
    id: number;
    name: string;
    /** ACTIVE, SHUTOFF, HIBERNATED, ERROR, or a state on the way to one of them. */
    status: string;
    floating_ip?: string | null;
    image?: { name?: string } | null;
    flavor?: { name?: string; gpu?: string; gpu_count?: number; ephemeral?: number } | null;
    environment?: { name?: string; region?: string } | null;
    keypair?: { name?: string } | null;
    security_rules?: { direction?: string; protocol?: string; port_range_min?: number | null; port_range_max?: number | null }[] | null;
};
export type Keypair = { id: number; name: string; public_key: string; environment?: { name?: string } | null };
type Stock = { region?: string; models?: { model?: string; available?: string }[] };

/** status is undefined when Hyperstack was not reached at all. */
export class ApiError extends Error {
    constructor(message: string, readonly status: number | undefined) { super(message); }
}

export class HyperstackApi {
    constructor(private readonly apiKey: string) {}

    async vm(id: number, signal?: AbortSignal): Promise<Vm> {
        return (await this.request<{ instance: Vm }>("GET", `/core/virtual-machines/${id}`, signal)).instance;
    }
    vms(signal?: AbortSignal): Promise<Vm[]> { return this.all<Vm>("/core/virtual-machines", "instances", signal); }
    keypairs(signal?: AbortSignal): Promise<Keypair[]> { return this.all<Keypair>("/core/keypairs", "keypairs", signal); }
    environments(): Promise<{ name: string; region?: string }[]> { return this.all("/core/environments", "environments"); }

    // Hyperstack uses GET for these too.
    async start(id: number): Promise<void> { await this.request("GET", `/core/virtual-machines/${id}/start`); }
    async restore(id: number): Promise<void> { await this.request("GET", `/core/virtual-machines/${id}/hibernate-restore`); }
    async hardReboot(id: number): Promise<void> { await this.request("GET", `/core/virtual-machines/${id}/hard-reboot`); }
    async hibernate(id: number, keepIp: boolean): Promise<void> {
        await this.request("GET", `/core/virtual-machines/${id}/hibernate${keepIp ? "?retain_ip=true" : ""}`);
    }

    /** Gives the machine a new public IP address. Hyperstack charges for it by the hour. */
    async attachIp(id: number): Promise<void> { await this.request("POST", `/core/virtual-machines/${id}/attach-floatingip`); }

    async addKeypair(name: string, environment: string, publicKey: string): Promise<void> {
        await this.request("POST", "/core/keypairs", undefined, { name, environment_name: environment, public_key: publicKey });
    }

    /** Prepaid credit left on the account, in US dollars. */
    async credit(): Promise<number> {
        const { data } = await this.request<{ data?: { credit?: number } }>("GET", "/billing/user-credit/credit");
        if (typeof data?.credit !== "number") throw new ApiError("Hyperstack did not return a credit balance.", 400);
        return data.credit;
    }

    /** How many GPUs of this model are free, in Hyperstack's words, such as "0" or "10+". */
    async stock(gpu: string, region: string): Promise<string | undefined> {
        const { stocks } = await this.request<{ stocks?: Stock[] }>("GET", "/core/stocks");
        return stocks?.find(s => s.region === region && s.models?.some(m => m.model === gpu))?.models?.find(m => m.model === gpu)?.available;
    }

    private async all<T>(path: string, field: string, signal?: AbortSignal): Promise<T[]> {
        const found: T[] = [];
        for (let page = 1; page <= 50; page++) {
            const data = await this.request<Record<string, unknown>>("GET", `${path}?page=${page}&pageSize=100`, signal);
            const items = (data[field] ?? []) as T[];
            found.push(...items);
            if (!items.length || found.length >= Number(data.count ?? 0)) break;
        }
        return found;
    }

    private async request<T>(method: string, path: string, signal?: AbortSignal, body?: object): Promise<T> {
        const timeout = AbortSignal.timeout(30000);
        let response: Response;
        let text: string;
        try {
            response = await fetch(API_URL + path, {
                method,
                headers: { Accept: "application/json", api_key: this.apiKey, ...(body ? { "Content-Type": "application/json" } : {}) },
                body: body && JSON.stringify(body),
                signal: signal ? AbortSignal.any([signal, timeout]) : timeout,
                redirect: "error" // Never carry the key to another address.
            });
            text = await response.text();
        } catch {
            throw new ApiError("Hyperstack could not be reached. Check the internet connection.", undefined);
        }
        let data: { status?: boolean; message?: string; error_reason?: string } | undefined;
        try { data = JSON.parse(text); } catch { /* an error page */ }
        if (!response.ok || !data || data.status === false) {
            const status = response.ok ? 400 : response.status;
            throw new ApiError(data?.message || data?.error_reason || `Hyperstack answered with error ${response.status}.`, status);
        }
        return data as T;
    }
}
