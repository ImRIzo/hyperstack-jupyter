import { Connection, describeProblem, nameOf, Settings } from "./connection";
import { DiagnoseReply, installHelp } from "./remote";

export type Check = { label: string; status: "ok" | "warn" | "fail"; value: string; commands?: string };

/** Read-only look at the GPU machine, with the same Python choice Connect uses. */
export async function diagnosticChecks(connection: Connection, cfg: Settings): Promise<Check[]> {
    const checks: Check[] = [];
    const failed = (label: string, e: unknown) => {
        const p = describeProblem(e, cfg);
        checks.push({ label, status: "fail", value: [p.title, p.detail].filter(Boolean).join(" ") });
        return checks;
    };
    try { await connection.reach().then(() => connection.checkSsh()); } catch (e) { return failed("SSH", e); }
    checks.push({ label: "SSH", status: "ok", value: `Connected to ${nameOf(cfg)}` });
    try { return [...checks, ...summarize(await connection.diagnose(cfg), cfg)]; } catch (e) { return failed("Python", e); }
}

export function summarize(r: DiagnoseReply, cfg: Settings): Check[] {
    const { python, packages, torch, gpu, port } = r;
    const hasJupyter = !!(packages.jupyterlab || packages.notebook);
    const optional = (label: string, version: string | null): Check => ({
        label, status: version ? "ok" : hasJupyter ? "warn" : "fail", value: version ?? "Not installed"
    });
    const portCheck: Check = port.free ? { label: "Port", status: "ok", value: `${port.number} is free` }
        : !port.jupyter ? { label: "Port", status: "warn", value: `${port.number} is used by another program. Connect will pick the next free one.` }
        : port.public ? { label: "Port", status: "warn", value: `Jupyter is running on ${port.number} and accepts connections from outside the machine. Restart it with --ip=127.0.0.1.` }
        : !port.sameInterpreter ? { label: "Port", status: "warn", value: `${port.number} is used by a Jupyter from a different Python. Connect will start its own.` }
        : { label: "Port", status: "ok", value: `Jupyter is already running on ${port.number}` };
    return [
        { label: "Python", status: "ok", value: `${python.version} at ${python.path}` },
        { label: "Environment", status: "ok", value: cfg.pythonEnvironment.trim() || "System Python" },
        {
            label: "Jupyter", status: hasJupyter ? "ok" : "fail",
            value: hasJupyter ? "Installed" : "Not installed. Run this on the GPU machine:",
            commands: hasJupyter ? undefined : installHelp(cfg.pythonEnvironment)
        },
        optional("JupyterLab", packages.jupyterlab),
        optional("Notebook", packages.notebook),
        packages.ipykernel ? { label: "Python kernel", status: "ok", value: `ipykernel ${packages.ipykernel}` }
            : { label: "Python kernel", status: hasJupyter ? "fail" : "warn", value: "ipykernel is not installed" },
        { label: "PyTorch", status: torch.version ? "ok" : "warn", value: torch.version ?? "Not installed" },
        torch.cuda ? { label: "CUDA", status: "ok", value: "Available to PyTorch" }
            : torch.version ? { label: "CUDA", status: "warn", value: "PyTorch cannot use the GPU" }
            : { label: "CUDA", status: gpu?.cuda ? "ok" : "warn", value: gpu?.cuda ? `Driver supports ${gpu.cuda}` : "Unavailable" },
        { label: "GPU", status: gpu ? "ok" : "fail", value: gpu ? `${gpu.name}, driver ${gpu.driver}` : "No NVIDIA GPU found" },
        portCheck
    ];
}
