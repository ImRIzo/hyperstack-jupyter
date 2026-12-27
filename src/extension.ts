import * as vscode from "vscode";
import { Connection, ConnectOptions, nameOf } from "./connection";
import { JupyterServers } from "./jupyterServers";
import { Panel } from "./panel";
import { message, ProblemError } from "./problem";
import { openApiKeys, openConsole, Setup } from "./setup";
import { Uploader } from "./upload";
import { initSettings, pruneOverrides, readSettings } from "./settings";

let connection: Connection | undefined;
let uploader: Uploader | undefined;

export async function activate(context: vscode.ExtensionContext): Promise<void> {
    const output = vscode.window.createOutputChannel("Hyperstack Jupyter");
    const log = (line: string) => output.appendLine(`${new Date().toLocaleTimeString()}  ${line}`);
    await initSettings(context.globalState, log);
    const setup = new Setup(context, log);
    const { machine } = setup;
    const conn = connection = new Connection(readSettings, (...args) => setup.prepare(...args), log);
    conn.state.host = nameOf(readSettings());
    const servers = new JupyterServers(conn, log);
    const uploads = uploader = new Uploader(readSettings, signal => conn.reach(signal), confirmReplace, log);
    const panel = new Panel(context.extensionUri, conn, uploads, setup, log);

    const statusBar = vscode.window.createStatusBarItem("hyperstack.status", vscode.StatusBarAlignment.Left, 100);
    statusBar.name = "Hyperstack GPU";
    statusBar.command = "hyperstack.openPanel";
    const drawStatus = () => updateStatusBar(statusBar, conn);
    drawStatus();
    statusBar.show();

    conn.on("change", drawStatus);
    conn.on("phase", phase => void vscode.commands.executeCommand("setContext", "hyperstack.phase", phase));
    void vscode.commands.executeCommand("setContext", "hyperstack.phase", conn.state.phase);

    const command = (name: string, act: () => unknown) => vscode.commands.registerCommand(`hyperstack.${name}`, act);

    async function connect(options: ConnectOptions = {}): Promise<void> {
        await panel.open();
        if (await conn.connect({ wake: true, ...options }) && !await servers.register()) offerJupyterInstall();
    }

    async function disconnect(): Promise<void> {
        await stopAndDisconnect();
        if (conn.state.phase !== "disconnected") return;
        await machine.refresh();
        const { vm, busy } = machine.state;
        if (!vm || busy || /^(HIBERNATED|HIBERNATING|SHUTOFF|ERROR)$/.test(vm.status)) return;
        if (vm.status !== "ACTIVE") {
            // Cancelled while waking up. Hyperstack finishes that anyway.
            void vscode.window.showInformationMessage(`${vm.name} keeps waking up, and Hyperstack charges for it once it runs. To stop that, hibernate it when it is running.`);
            return;
        }
        const answer = await vscode.window.showInformationMessage(`${vm.name} is still running, and Hyperstack charges for it until it hibernates.`, "Hibernate");
        if (answer) await hibernate();
    }

    /** The machine, freshly looked up, or a word on why there is nothing to act on. */
    async function chosenMachine() {
        await machine.refresh();
        const { vm, busy, error } = machine.state;
        if (busy) void vscode.window.showInformationMessage(`The machine is still ${busy}.`);
        else if (error) void vscode.window.showErrorMessage(error);
        else if (!vm) void vscode.window.showInformationMessage("Add your Hyperstack API key and choose a machine first.");
        return busy || error ? undefined : vm;
    }

    async function hibernate(): Promise<void> {
        const vm = await chosenMachine();
        if (!vm) return;
        if (uploads.busy) {
            void vscode.window.showWarningMessage("An upload is still running. Wait for it, or cancel it, before you hibernate.");
            return;
        }
        const busy = await conn.busyCells();
        const { keepPublicIp } = readSettings();
        const answer = await vscode.window.showWarningMessage(`Hibernate ${vm.name}?`, {
            modal: true,
            detail: [
                busy ? `${busy === 1 ? "A notebook is" : `${busy} notebooks are`} still running a cell. That work will be lost.` : "",
                "Everything running on the machine ends. Files on its main disk are kept, but files in /ephemeral are lost.",
                `Hyperstack then charges only for storage${keepPublicIp ? " and the public IP address" : ""}.`,
                "Waking it up needs a free GPU of the same kind, so it can take a while when Hyperstack is busy."
            ].filter(Boolean).join("\n\n")
        }, "Hibernate");
        if (!answer) return;
        await panel.open();
        if (conn.state.phase !== "disconnected") await conn.disconnect(async () => "stop");
        conn.userDisconnected = true;
        await report(async () => {
            const name = await machine.hibernate(keepPublicIp);
            conn.forgetTarget();
            return `${name} is hibernated. Hyperstack no longer charges for the GPU.`;
        });
    }

    async function hardReboot(): Promise<void> {
        const vm = await chosenMachine();
        if (!vm) return;
        const answer = await vscode.window.showWarningMessage(`Hard reboot ${vm.name}?`, {
            modal: true, detail: "This is like pulling the plug. Everything running on the machine ends, and unsaved work is lost."
        }, "Hard Reboot");
        if (!answer) return;
        if (conn.state.phase !== "disconnected") await conn.close();
        await report(async () => `${await machine.hardReboot()} restarted. Press Connect to use it again.`);
    }

    async function report(act: () => Promise<string>): Promise<void> {
        try {
            void vscode.window.showInformationMessage(await act());
        } catch (e) {
            const { title, detail } = e instanceof ProblemError ? e.problem : { title: message(e), detail: undefined };
            log([title, detail].filter(Boolean).join("\n"));
            const answer = await vscode.window.showErrorMessage([title, detail].filter(Boolean).join(" "), "Open Hyperstack");
            if (answer) openConsole();
        }
    }

    async function chooseMachine(): Promise<void> {
        if (conn.state.phase !== "disconnected" && conn.state.phase !== "error") {
            void vscode.window.showInformationMessage("Disconnect before you choose another machine.");
            return;
        }
        await setup.chooseMachine();
        conn.forgetTarget();
        conn.clearProblem();
    }

    const stopAndDisconnect = () => conn.disconnect(async busy => {
        const answer = await vscode.window.showWarningMessage(
            busy === 1 ? "A notebook cell is still running on the GPU machine." : `${busy} notebooks are still running cells on the GPU machine.`,
            { modal: true, detail: "Stopping frees the GPU memory, but loses the running work and all variables." },
            "Stop and Disconnect", "Keep Running and Disconnect"
        );
        return answer === "Stop and Disconnect" ? "stop" : answer ? "keep" : undefined;
    });

    async function selectKernel(): Promise<void> {
        if (!await servers.register()) return offerJupyterInstall();
        // Without an argument VS Code passes null here, and its command fails on that.
        await vscode.commands.executeCommand("notebook.selectKernel", {});
    }

    async function newNotebook(): Promise<void> {
        const cell = new vscode.NotebookCellData(vscode.NotebookCellKind.Code, "!nvidia-smi", "python");
        const data = new vscode.NotebookData([cell]);
        data.metadata = { cells: [], metadata: { language_info: { name: "python" } }, nbformat: 4, nbformat_minor: 5 };
        const notebook = await vscode.workspace.openNotebookDocument("jupyter-notebook", data);
        await vscode.window.showNotebookDocument(notebook);
    }

    async function openNotebook(): Promise<void> {
        const [file] = await vscode.window.showOpenDialog({ filters: { Notebooks: ["ipynb"] }, openLabel: "Open Notebook" }) ?? [];
        if (file) await vscode.commands.executeCommand("vscode.openWith", file, "jupyter-notebook");
    }

    async function upload(items: vscode.Uri[]): Promise<void> {
        const sources = items.filter(u => u.scheme === "file").map(u => u.fsPath);
        if (!sources.length) return;
        if (uploads.busy) {
            void vscode.window.showInformationMessage("An upload is already running. Start this one when it finishes.");
            return panel.open();
        }
        await panel.open();
        await uploads.upload(sources);
        const { phase, name } = uploads.state;
        if (phase !== "done") return;
        const answer = await vscode.window.showInformationMessage(`"${name}" is on the GPU machine.`, "Add path to notebook");
        if (answer) await insertDataPath();
    }

    async function pick(folders: boolean): Promise<void> {
        const items = await vscode.window.showOpenDialog({
            canSelectFolders: folders, canSelectFiles: !folders, canSelectMany: true, openLabel: "Upload",
            defaultUri: vscode.workspace.workspaceFolders?.[0]?.uri
        });
        if (items) await upload(items);
    }

    async function insertDataPath(path?: string): Promise<void> {
        const remotePath = path ?? uploads.state.remotePath;
        if (!remotePath) return;
        const editor = vscode.window.activeNotebookEditor;
        if (!editor) {
            await vscode.env.clipboard.writeText(remotePath);
            void vscode.window.showInformationMessage("No notebook is open, so the path was copied instead.");
            return;
        }
        // JSON strings are valid Python strings, including quotes and backslashes in names.
        const cell = new vscode.NotebookCellData(vscode.NotebookCellKind.Code, `data_dir = ${JSON.stringify(remotePath)}`, "python");
        const at = editor.notebook.cellCount ? editor.selection.start : 0;
        const edit = new vscode.WorkspaceEdit();
        edit.set(editor.notebook.uri, [vscode.NotebookEdit.insertCells(at, [cell])]);
        await vscode.workspace.applyEdit(edit);
        editor.revealRange(new vscode.NotebookRange(at, at + 1));
    }

    // A notebook that used the GPU before looks for its server when it opens.
    const registerForNotebooks = (notebook: vscode.NotebookDocument) => {
        if (notebook.notebookType === "jupyter-notebook") void servers.register();
    };
    vscode.workspace.notebookDocuments.forEach(registerForNotebooks);

    context.subscriptions.push(
        output, statusBar, servers, { dispose: () => conn.dispose() }, { dispose: () => uploads.dispose() },
        vscode.window.registerWebviewViewProvider(Panel.viewId, panel),
        vscode.workspace.onDidOpenNotebookDocument(registerForNotebooks),
        vscode.window.onDidChangeActiveNotebookEditor(() => panel.refresh()),
        vscode.extensions.onDidChange(() => panel.refresh()),
        vscode.workspace.onDidChangeConfiguration(e => {
            if (!e.affectsConfiguration("hyperstack")) return;
            void pruneOverrides();
            if (e.affectsConfiguration("hyperstack.uploadFolder") && conn.state.phase === "connected") void panel.loadDatasets();
            if (conn.state.phase === "disconnected") conn.state.host = nameOf(readSettings());
            drawStatus();
            panel.refresh();
        }),
        command("openPanel", () => panel.open()),
        command("connect", () => connect()),
        command("connectNotebook", () => connect()),
        command("keepTrying", () => connect({ keepTrying: true })),
        command("hibernate", hibernate),
        command("hardReboot", hardReboot),
        command("setApiKey", async () => { await panel.open(); await setup.setApiKey(); conn.clearProblem(); }),
        command("removeApiKey", () => setup.removeApiKey()),
        command("chooseMachine", chooseMachine),
        command("chooseKey", async () => { await setup.chooseKey(); conn.forgetTarget(); conn.clearProblem(); }),
        command("createKey", () => setup.createKey()),
        command("addKeyToHyperstack", () => setup.addKeyToHyperstack()),
        command("closeKey", () => setup.closeKey()),
        command("openConsole", openConsole),
        command("openApiKeys", openApiKeys),
        command("disconnect", disconnect),
        command("selectKernel", selectKernel),
        command("newNotebook", newNotebook),
        command("openNotebook", openNotebook),
        command("status", () => panel.open()),
        command("configure", () => panel.open("settings")),
        command("diagnose", async () => { await panel.open("checks"); await panel.runChecks(); }),
        command("showLog", () => output.show()),
        vscode.commands.registerCommand("hyperstack.uploadFromExplorer", (item?: vscode.Uri, all?: vscode.Uri[]) =>
            item || all?.length ? upload(all?.length ? all : [item!]) : pick(true)),
        command("uploadFolder", () => pick(true)),
        command("uploadFiles", () => pick(false)),
        command("cancelUpload", () => uploads.cancel()),
        command("insertDataPath", insertDataPath),
        command("installJupyter", () => vscode.commands.executeCommand("workbench.extensions.search", "ms-toolsai.jupyter"))
    );
}

async function confirmReplace(count: number, folder: string): Promise<boolean> {
    const answer = await vscode.window.showWarningMessage(
        count === 1 ? "Replace 1 file on the GPU machine?" : `Replace ${count.toLocaleString()} files on the GPU machine?`,
        { modal: true, detail: `${folder} already has files with the same names but different contents or dates. Other files there are left alone.` },
        "Replace"
    );
    return answer === "Replace";
}

function offerJupyterInstall(): void {
    void vscode.window.showWarningMessage("Notebooks need the Jupyter extension from Microsoft.", "Find Extension").then(answer => {
        if (answer) void vscode.commands.executeCommand("hyperstack.installJupyter");
    });
}

function updateStatusBar(item: vscode.StatusBarItem, { state }: Connection): void {
    const use = state.sample?.utilization;
    const gpu = state.gpu ? ` | ${state.gpu.name.replace(/^NVIDIA /, "")}${use != null ? ` ${use}%` : ""}` : "";
    item.text = {
        disconnected: "$(plug) Hyperstack: Disconnected",
        connecting: "$(sync~spin) Hyperstack: Connecting",
        connected: `$(vm-active) Hyperstack: Connected${gpu}`,
        reconnecting: "$(sync~spin) Hyperstack: Reconnecting",
        disconnecting: "$(sync~spin) Hyperstack: Disconnecting",
        error: "$(error) Hyperstack: Error"
    }[state.phase];
    item.tooltip = "Open the Hyperstack GPU panel";
    item.backgroundColor = state.phase === "error" ? new vscode.ThemeColor("statusBarItem.errorBackground") : undefined;
}

export function deactivate(): void {
    connection?.dispose();
    uploader?.dispose();
}
