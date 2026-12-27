import type { Jupyter, JupyterServer, JupyterServerCollection } from "@vscode/jupyter-extension";
import * as vscode from "vscode";
import { Connection } from "./connection";

const JUPYTER = "ms-toolsai.jupyter";
// Stays the same across reconnects and port changes, so Jupyter can recognise the server again.
const SERVER_ID = "hyperstack-gpu";

/** Lists the GPU machine in the notebook kernel picker through the public Jupyter extension API. */
export class JupyterServers implements vscode.Disposable {
    private readonly changed = new vscode.EventEmitter<void>();
    private collection: JupyterServerCollection | undefined;
    private registering: Promise<boolean> | undefined;

    constructor(private readonly connection: Connection, private readonly log: (line: string) => void) {
        connection.on("phase", phase => {
            if (phase === "connected") void this.register();
            this.changed.fire();
        });
    }

    static installed(): boolean { return !!vscode.extensions.getExtension(JUPYTER); }

    register(): Promise<boolean> {
        return this.registering ??= this.doRegister().then(ok => { if (!ok) this.registering = undefined; return ok; });
    }

    private async doRegister(): Promise<boolean> {
        const extension = vscode.extensions.getExtension<Jupyter>(JUPYTER);
        if (!extension) return false;
        try {
            const api = await extension.activate();
            this.collection = api.createJupyterServerCollection("hyperstack", "Hyperstack GPU", {
                onDidChangeServers: this.changed.event,
                // After Disconnect the server is really gone. Jupyter checks this list before it starts
                // retrying a lost kernel, and otherwise shows "Reconnecting to the kernel" for good.
                provideJupyterServers: () => this.connection.userDisconnected ? [] : [this.server()],
                resolveJupyterServer: () => this.resolve()
            });
            this.collection.commandProvider = {
                provideCommands: () => this.connection.state.phase === "connected" ? [] :
                    [{ label: "Connect to Hyperstack GPU" }],
                handleCommand: async () => {
                    if (!await this.connection.connect({ wake: true })) throw new vscode.CancellationError();
                    return this.server();
                }
            };
            return true;
        } catch (e) {
            this.log(`Could not add the GPU machine to the kernel picker: ${e instanceof Error ? e.message : e}`);
            return false;
        }
    }

    /** Without connection details; Jupyter asks for them when a notebook needs the server. */
    private server(): JupyterServer {
        return { id: SERVER_ID, label: this.connection.state.host || "Hyperstack GPU" };
    }

    private async resolve(): Promise<JupyterServer> {
        const automatic = vscode.workspace.getConfiguration("hyperstack").get("connectWhenNotebookNeedsIt", true);
        if (!this.connection.endpoint && !this.connection.userDisconnected && automatic) await this.connection.connect({ wake: false });
        const endpoint = this.connection.endpoint;
        if (!endpoint) throw new Error("The GPU is not connected. Press Connect in the Hyperstack GPU panel.");
        return {
            ...this.server(),
            connectionInformation: { baseUrl: vscode.Uri.parse(endpoint.baseUrl), token: endpoint.token }
        };
    }

    dispose(): void {
        this.collection?.dispose();
        this.changed.dispose();
    }
}
