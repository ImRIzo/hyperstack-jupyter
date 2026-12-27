# Hyperstack Jupyter Connector

Run local notebooks on a remote Hyperstack GPU machine, from a sidebar in VS Code.

<img width="2400" height="2282" alt="hyperstack-jupyter-readme" src="https://github.com/user-attachments/assets/7ba0c441-594d-4956-afe4-bbcd116eef36" />

## Install

In VS Code, open Extensions, choose `...`, then **Install from VSIX**, and pick `hyperstack-jupyter-0.5.2.vsix`. It replaces older versions. Microsoft's **Jupyter** extension is also needed.

The same file works on macOS, Linux and Windows. It uses the `ssh` program of your computer. macOS and Windows 10 or later normally have it. If it is missing on Windows, add **OpenSSH Client** under Optional features. The GPU machine must run Linux.

## Set up

1. Click the chip icon in the activity bar and press **Add API key**. Create a key at [console.hyperstack.cloud/api-keys](https://console.hyperstack.cloud/api-keys). It needs permission for virtual machines and billing.
2. Choose your machine. With only one, it is chosen for you.
3. The extension looks in your `.ssh` folder for the key the machine was created with. If it is not there, choose the key file, or press **Create a new key**. The panel then shows the public key to copy, and can add it to Hyperstack for new machines.

Hyperstack only puts a key on a machine when the machine is created. For an existing machine, add the public key to `~/.ssh/authorized_keys` there yourself. The machine also needs SSH access turned on in its Firewall tab.

You can use the extension without an API key: enter a name from `~/.ssh/config` as the SSH host. Waking up and hibernating then stay unavailable.

## Use

1. Click the chip icon in the activity bar, or **Hyperstack** in the status bar.
2. Press **Connect**. If the machine is hibernated or stopped, this wakes it up and waits. The panel shows each step, and what to do if one fails.
3. Open a notebook and press **Choose GPU kernel**. Pick **Hyperstack GPU**, then the Python kernel.

The notebook toolbar has the same Connect and GPU Kernel buttons. Every action is also in the Command Palette under **Hyperstack**.

While connected, the panel shows GPU use, memory, temperature and free storage. If the connection drops, it reconnects by itself. **Setup check** inspects the GPU machine without changing it.

## Hibernate

Hyperstack charges for a machine while it is running, and also while it is stopped. A hibernated machine is [charged only for storage](https://docs.hyperstack.cloud/docs/billing/states-and-billing/), and for its IP address if you keep that.

After **Disconnect**, the extension offers to hibernate the machine. The panel also has a **Hibernate** button. It always asks first, and nothing hibernates by itself.

- Everything running on the machine ends. Its main disk is kept, but `/ephemeral` is lost.
- Waking up needs a free GPU of the same kind. If there is none, press **Keep trying for an hour**.
- The machine loses its public IP address and needs a new one each time. If Hyperstack does not give it one, **Connect** attaches it, the same as the switch on the Networking tab. Hyperstack charges for a public IP address by the hour. The extension follows the new address, but `ssh` in a terminal still uses the old one. To keep the address, turn that on under **Connection settings**. Hyperstack charges for it.
- Only the Connect button wakes a machine. Opening or running a notebook never does.

The panel also shows the credit left on your Hyperstack account, and looks again every minute while it is open. It is green from $1.00, yellow from $0.50, and red below that.

**Hard reboot** is for a machine that no longer answers.

## Disconnect and GPU memory

**Disconnect** stops your notebooks, then shows how much GPU memory is still in use. Variables are lost, so save models to disk first. It asks before stopping a running cell. Connect again and press **Choose GPU kernel** to continue.

If VS Code is closed or the connection is lost, the GPU machine cleans up by itself after 30 minutes: it stops idle notebooks, then Jupyter. A running cell is never stopped, and its results are kept for 12 hours after it finishes. The virtual machine itself keeps running, and is charged, until you hibernate it.

This only affects a Jupyter server this extension started.

## Datasets

Right-click a folder or file in the Explorer and choose **Upload to Hyperstack GPU**, or press **Upload folder** in the panel. It goes to `~/datasets` on the GPU machine. While connected, the panel lists what is there. Click a dataset to add a cell with `data_dir` set to its path, or press its copy icon.

If the connection drops, the upload continues by itself. Uploading the same folder again sends only new or changed files. It asks before replacing files that differ, and never deletes anything. Closing VS Code stops the upload. macOS files such as `.DS_Store` are left out.

## Python

System Python is the default. To use an environment instead, choose it under **Connection settings** and enter its folder. The extension starts JupyterLab if that Python has it, otherwise Notebook. It never installs packages. If Jupyter is missing, the panel shows the commands to run.

## Settings

Edit these in the panel under **Connection settings**, or in VS Code settings.

| Setting | Default | |
|---|---|---|
| `hyperstack.vmId`, `hyperstack.vmName` | none | The chosen machine. Set by **Choose Machine** |
| `hyperstack.sshHost` | blank | Name from `~/.ssh/config`. Optional once a machine is chosen |
| `hyperstack.sshKey` | blank | Private key file. Blank uses your SSH config or defaults |
| `hyperstack.sshUser` | blank | Blank uses the usual login of the machine's image |
| `hyperstack.keepPublicIp` | `false` | Keep the IP address while hibernated, for a charge |
| `hyperstack.pythonEnvironment` | blank | Blank means system Python |
| `hyperstack.uploadFolder` | `~/datasets` | Where uploads go on the GPU machine |
| `hyperstack.jupyterServer` | `auto` | `auto`, `lab` or `notebook` |
| `hyperstack.remotePort` | `6969` | The next free port is used if another program has it |
| `hyperstack.localPort` | `6969` | Another port is used if this one is busy |
| `hyperstack.startJupyterIfNeeded` | `true` | |
| `hyperstack.onDisconnect` | `freeMemory` | `freeMemory`, `stopJupyter` or `keepRunning` |
| `hyperstack.freeGpuAfterMinutes` | `30` | Automatic cleanup once VS Code is gone. `0` turns it off |
| `hyperstack.connectWhenNotebookNeedsIt` | `true` | Never happens after you press Disconnect |
| `hyperstack.startupTimeoutSeconds` | `60` | |
| `hyperstack.gpuRefreshSeconds` | `5` | |

`hyperstack.jupyterCommand` from 0.1.0 is no longer used. If 0.1.0 saved `~/ml` as the Python environment, it is replaced once by system Python, the first time this version runs.

## Security

- The Hyperstack API key is kept in VS Code's secret storage, which uses the keychain of your computer. It is sent only to Hyperstack and never written to settings or the log.
- A key made here has no passphrase, because the extension connects in the background. Anyone who copies the private file can log in, so never share it.
- Jupyter listens on `127.0.0.1` on the GPU machine and is reached only through an SSH tunnel. Keep port 6969 closed in the Hyperstack firewall.
- The Jupyter token is kept in memory and is never written to the extension log.
- Jupyter's own log is on the GPU machine in `~/.cache/hyperstack-jupyter/`, readable only by you.

## Develop

```bash
npm install
npm test          # unit tests, needs python3
npm run package   # type check, build and create the VSIX
```

Press F5 in VS Code to try changes in a new window.
