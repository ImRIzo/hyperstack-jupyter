import { randomBytes } from "crypto";
import * as path from "path";
import * as vscode from "vscode";
import { Connection, STEPS } from "./connection";
import { diagnosticChecks, Check } from "./checks";
import { JupyterServers } from "./jupyterServers";
import { Dataset, Disk, isValidHost } from "./remote";
import { Setup } from "./setup";
import { readSettings, saveSettings, sshHosts } from "./settings";
import { Uploader } from "./upload";

type Datasets = { loading: boolean; items?: Dataset[]; disk?: Disk; failed?: boolean };
type Checks = { running: boolean; results?: Check[] };

/** The Hyperstack GPU sidebar. It only draws state and sends button presses back as commands. */
export class Panel implements vscode.WebviewViewProvider {
    static readonly viewId = "hyperstack.panel";
    private view: vscode.WebviewView | undefined;
    private checks: Checks = { running: false };
    private hosts: string[] = [];
    private datasets: Datasets = { loading: false };
    private datasetsRequest = 0;

    constructor(private readonly extensionUri: vscode.Uri, private readonly connection: Connection,
        private readonly uploader: Uploader,
        private readonly setup: Setup,
        private readonly log: (line: string) => void) {
        connection.on("change", () => this.refresh());
        setup.on("change", () => this.refresh());
        setup.machine.on("change", () => this.refresh());
        uploader.on("change", () => {
            this.refresh();
            if (uploader.state.phase === "done") void this.loadDatasets();
        });
        connection.on("phase", phase => {
            if (phase === "connected") void this.loadDatasets();
        });
    }

    async resolveWebviewView(view: vscode.WebviewView): Promise<void> {
        this.view = view;
        const media = vscode.Uri.joinPath(this.extensionUri, "media");
        view.webview.options = { enableScripts: true, localResourceRoots: [media] };
        const look = () => {
            if (view.visible && !setupBusy(this.setup, this.connection)) void this.setup.machine.refresh();
        };
        // The machine can also be changed elsewhere, such as in the Hyperstack console.
        const timer = setInterval(look, 60000);
        view.onDidChangeVisibility(look);
        view.onDidDispose(() => { clearInterval(timer); this.view = undefined; });
        look();
        view.webview.onDidReceiveMessage(m => this.receive(m));
        view.webview.html = html(view.webview, media);
        this.hosts = await sshHosts();
        this.refresh();
    }

    async open(section?: "settings" | "checks"): Promise<void> {
        await vscode.commands.executeCommand(`${Panel.viewId}.focus`);
        if (section) void this.view?.webview.postMessage({ type: "open", section });
    }

    refresh(): void {
        const editor = vscode.window.activeNotebookEditor;
        void this.view?.webview.postMessage({
            type: "state",
            state: this.connection.state,
            steps: STEPS,
            checks: this.checks,
            upload: this.uploader.state,
            datasets: this.datasets,
            hosts: this.hosts,
            machine: this.setup.machine.state,
            setup: this.setup.state,
            settings: readSettings(),
            jupyterInstalled: JupyterServers.installed(),
            notebook: editor?.notebook.notebookType === "jupyter-notebook"
                ? path.posix.basename(editor.notebook.uri.path) : undefined
        });
    }

    async loadDatasets(): Promise<void> {
        const request = ++this.datasetsRequest;
        this.datasets = { ...this.datasets, loading: true };
        this.refresh();
        const cfg = readSettings();
        let next: Datasets;
        try {
            const { items, disk } = await this.connection.datasets(cfg, cfg.uploadFolder);
            next = { loading: false, items, disk };
        } catch (e) {
            this.log(`Could not list the datasets: ${e instanceof Error ? e.message : e}`);
            next = { loading: false, failed: true };
        }
        if (request !== this.datasetsRequest) return;
        this.datasets = next;
        this.refresh();
    }

    async runChecks(): Promise<void> {
        if (this.checks.running) return;
        this.checks = { running: true };
        this.refresh();
        const results = await diagnosticChecks(this.connection, readSettings());
        this.checks = { running: false, results };
        this.refresh();
    }

    private reportUnsaved(problem: string): void {
        this.log(`VS Code could not update its settings file: ${problem}`);
        void vscode.window.showWarningMessage(
            "Your change is in use, but VS Code could not write it to settings.json. The file may have a syntax error or unsaved changes.",
            "Open settings.json"
        ).then(answer => {
            if (answer) void vscode.commands.executeCommand("workbench.action.openSettingsJson");
        });
    }

    private async receive(m: { type: string; [key: string]: unknown }): Promise<void> {
        switch (m.type) {
            case "ready": return this.refresh();
            case "command": {
                const allowed = ["connect", "disconnect", "diagnose", "selectKernel", "newNotebook", "openNotebook", "showLog", "installJupyter",
                    "uploadFolder", "uploadFiles", "cancelUpload", "insertDataPath",
                    "keepTrying", "hibernate", "hardReboot", "setApiKey", "removeApiKey", "chooseMachine", "chooseKey", "createKey",
                    "addKeyToHyperstack", "closeKey", "openConsole", "openApiKeys"];
                if (allowed.includes(String(m.name))) await vscode.commands.executeCommand(`hyperstack.${m.name}`);
                return;
            }
            case "dataset": {
                const item = this.datasets.items?.find(d => d.path === m.path);
                if (item) await vscode.commands.executeCommand("hyperstack.insertDataPath", item.path);
                return;
            }
            case "refreshDatasets": return this.loadDatasets();
            case "copy": return vscode.env.clipboard.writeText(String(m.text));
            case "save": {
                const values = m.values as Record<string, unknown>;
                const error = validate(values);
                const problem = error ? undefined : await saveSettings(values);
                if (problem) this.reportUnsaved(problem);
                void this.view?.webview.postMessage({ type: "saved", error });
                return this.refresh();
            }
        }
    }
}

function setupBusy(setup: Setup, connection: Connection): boolean {
    return !!setup.machine.state.busy || ["connecting", "reconnecting"].includes(connection.state.phase);
}

function validate(values: Record<string, unknown>): { field: string; message: string } | undefined {
    if (values.sshUser && !/^[A-Za-z_][\w.-]*$/.test(String(values.sshUser).trim())) {
        return { field: "sshUser", message: "Enter a login name such as ubuntu, or leave it blank." };
    }
    if (values.sshHost && !isValidHost(String(values.sshHost))) {
        return { field: "sshHost", message: "Enter the name you use after ssh, or leave it blank." };
    }
    if ("uploadFolder" in values && !/^(~|\/)/.test(String(values.uploadFolder).trim())) {
        return { field: "uploadFolder", message: "Enter an upload folder that starts with ~/ or /." };
    }
    const minutes = Number(values.freeGpuAfterMinutes);
    if ("freeGpuAfterMinutes" in values && !(String(values.freeGpuAfterMinutes).trim() && Number.isInteger(minutes) && minutes >= 0 && minutes <= 10080)) {
        return { field: "freeGpuAfterMinutes", message: "Enter whole minutes from 0 to 10080." };
    }
    for (const field of ["remotePort", "localPort"]) {
        const port = Number(values[field]);
        if (field in values && !(Number.isInteger(port) && port >= 1024 && port <= 65535)) {
            return { field, message: "Enter a port from 1024 to 65535." };
        }
    }
    return undefined;
}

function html(webview: vscode.Webview, media: vscode.Uri): string {
    const nonce = randomBytes(16).toString("hex");
    const uri = (file: string) => webview.asWebviewUri(vscode.Uri.joinPath(media, file));
    return `<!DOCTYPE html>
<html lang="en">
<head>
<meta charset="UTF-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${webview.cspSource}; script-src 'nonce-${nonce}';">
<meta name="viewport" content="width=device-width, initial-scale=1">
<link rel="stylesheet" href="${uri("panel.css")}">
</head>
<body>
<main>
  <section id="status" aria-live="polite"></section>
  <section id="setup"></section>
  <section id="machine"></section>
  <section id="notebook"></section>
  <section id="gpu"></section>
  <section id="upload"></section>
  <details id="checks"><summary>Setup check</summary><div class="body"></div></details>
  <details id="settings"><summary>Connection settings</summary>
    <form class="body" novalidate>
      <div id="account"></div>
      <label for="sshHost">SSH host</label>
      <input id="sshHost" name="sshHost" list="hosts" autocomplete="off" spellcheck="false">
      <datalist id="hosts"></datalist>
      <p class="hint">Optional. A name from your ~/.ssh/config, if you use one.</p>

      <label for="sshKey">SSH key file</label>
      <input id="sshKey" name="sshKey" placeholder="Automatic" autocomplete="off" spellcheck="false">

      <label for="sshUser">Login name</label>
      <input id="sshUser" name="sshUser" placeholder="Automatic" autocomplete="off" spellcheck="false">

      <label for="pythonChoice">Python</label>
      <select id="pythonChoice">
        <option value="system">System Python (default)</option>
        <option value="environment">A virtual or Conda environment</option>
      </select>
      <div id="environmentField" hidden>
        <label for="pythonEnvironment">Environment folder</label>
        <input id="pythonEnvironment" name="pythonEnvironment" autocomplete="off" spellcheck="false">
        <p class="hint">Its path on the GPU machine, such as ~/projects/demo/.venv.</p>
      </div>

      <label for="uploadFolder">Upload folder</label>
      <input id="uploadFolder" name="uploadFolder" autocomplete="off" spellcheck="false">
      <p class="hint">Where uploads go on the GPU machine.</p>

      <label for="jupyterServer">Jupyter server</label>
      <select id="jupyterServer" name="jupyterServer">
        <option value="auto">Use whichever is installed</option>
        <option value="lab">JupyterLab only</option>
        <option value="notebook">Notebook only</option>
      </select>

      <div class="pair">
        <div><label for="remotePort">Port on GPU machine</label><input id="remotePort" name="remotePort" inputmode="numeric"></div>
        <div><label for="localPort">Port on this computer</label><input id="localPort" name="localPort" inputmode="numeric"></div>
      </div>

      <label class="check"><input type="checkbox" name="startJupyterIfNeeded"> Start Jupyter if it is not running</label>
      <label class="check"><input type="checkbox" name="keepPublicIp"> Keep the IP address while hibernated (Hyperstack charges for it)</label>
      <label class="check"><input type="checkbox" name="connectWhenNotebookNeedsIt"> Connect when a GPU notebook needs it</label>

      <label for="onDisconnect">When you disconnect</label>
      <select id="onDisconnect" name="onDisconnect">
        <option value="freeMemory">Stop notebooks and free GPU memory</option>
        <option value="stopJupyter">Also stop Jupyter</option>
        <option value="keepRunning">Keep notebooks running</option>
      </select>
      <label for="freeGpuAfterMinutes">Free GPU memory after VS Code is gone</label>
      <input id="freeGpuAfterMinutes" name="freeGpuAfterMinutes" inputmode="numeric">
      <p class="hint">Minutes to wait before stopping idle notebooks and Jupyter. 0 turns this off. A running cell is never stopped, and its results are kept for 12 hours after it finishes.</p>
      <p class="error" id="formError" role="alert"></p>
      <button type="submit" class="secondary" id="save">Save</button>
      <p class="hint" id="saveNote" role="status"></p>
    </form>
  </details>
</main>
<script nonce="${nonce}" src="${uri("panel.js")}"></script>
</body>
</html>`;
}
