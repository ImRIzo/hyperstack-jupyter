// @ts-check
(() => {
    // @ts-ignore
    const vscode = acquireVsCodeApi();
    const $ = id => document.getElementById(id);
    const form = $("settings").querySelector("form");
    let model;
    let dirty = false;
    const drawn = {};

    /** Builds an element. Text is always set as text, never as HTML. */
    function el(tag, props = {}, ...children) {
        const node = document.createElement(tag);
        for (const [key, value] of Object.entries(props)) {
            if (key === "onclick") node.addEventListener("click", value);
            else if (value !== undefined) node.setAttribute(key, value);
        }
        node.append(...children.filter(c => c !== undefined && c !== false && c !== null));
        return node;
    }
    const command = name => () => vscode.postMessage({ type: "command", name });
    const button = (label, act, kind) => el("button", { type: "button", class: kind, onclick: act }, label);

    /** Redraws a section only when its data changed, so focus and scrolling survive GPU updates. */
    function draw(id, data, build) {
        const key = JSON.stringify(data);
        if (drawn[id] === key) return;
        drawn[id] = key;
        const target = id === "checks" ? $("checks").querySelector(".body") : $(id);
        const focused = target.contains(document.activeElement) ? document.activeElement.textContent : undefined;
        target.replaceChildren(...build().filter(Boolean));
        if (focused) [...target.querySelectorAll("button")].find(b => b.textContent === focused)?.focus();
    }

    function codeBlock(commands) {
        const copy = button("Copy", () => {
            vscode.postMessage({ type: "copy", text: commands });
            copy.textContent = "Copied";
            setTimeout(() => copy.textContent = "Copy", 1500);
        }, "link");
        return el("div", {}, el("pre", {}, commands), copy);
    }

    // ---------------------------------------------------------------- status

    const HEADLINE = {
        disconnected: "Not connected", connecting: "Connecting", connected: "Connected",
        reconnecting: "Reconnecting", disconnecting: "Disconnecting", error: "Could not connect"
    };

    function statusSection({ phase, host, step, note, problem, localPort, remotePort, reused, exposed, released }, steps, settings, asleep) {
        const parts = [
            el("div", { class: "headline" }, el("span", { class: `dot ${phase}` }), HEADLINE[phase]),
            el("p", { class: "hint" }, host)
        ];
        if (phase === "connecting") {
            const at = steps.findIndex(s => s.id === step);
            parts.push(el("ul", { class: "steps" }, ...steps.map((s, i) => el("li",
                { class: i < at ? "done" : i === at ? "current" : undefined, "aria-current": i === at ? "step" : undefined },
                el("span", { class: "mark", "aria-hidden": "true" }, i < at ? "✓" : i === at ? "●" : "○"), s.label))));
            if (note) parts.push(el("p", { role: "status" }, note));
            parts.push(button("Cancel", command("disconnect"), "secondary"));
        } else if (phase === "reconnecting") {
            parts.push(el("p", {}, "The connection dropped. Your kernels keep running on the GPU machine."));
            parts.push(button("Stop trying", command("disconnect"), "secondary"));
        } else if (phase === "connected") {
            parts.push(el("p", { class: "hint" },
                `${reused ? "Using the Jupyter already running" : "Started Jupyter"} on port ${remotePort}. Private tunnel on this computer's port ${localPort}.`));
            if (exposed) parts.push(el("p", { class: "error" }, "This Jupyter also accepts connections from outside the machine. Restart it with --ip=127.0.0.1."));
            parts.push(button("Disconnect", command("disconnect"), "secondary"));
            parts.push(el("p", { class: "hint after" }, settings.onDisconnect === "keepRunning"
                ? "Notebooks keep running and keep their GPU memory after you disconnect."
                : "Disconnecting stops your notebooks and frees their GPU memory. Variables are lost."));
        } else if (phase === "disconnecting") {
            parts.push(el("p", { role: "status" }, "Stopping notebooks and checking the GPU memory."));
        } else {
            if (problem) parts.push(problemBlock(problem));
            if (released) parts.push(...releasedBlock(released, settings));
            parts.push(button(problem ? "Try again" : asleep ? "Wake up and connect" : "Connect", command("connect")));
            if (problem) parts.push(el("div", { class: "links" },
                button("Run setup check", command("diagnose"), "link"), button("Show log", command("showLog"), "link")));
        }
        return parts;
    }

    /** Says what Disconnect really did, from what nvidia-smi showed afterwards. */
    function releasedBlock(r, settings) {
        const automatic = settings.freeGpuAfterMinutes > 0;
        if (r.unreachable) return [el("p", { class: "error" }, "The GPU machine could not be reached to free its memory."
            + (automatic ? ` Idle notebooks stop by themselves ${settings.freeGpuAfterMinutes} minutes after VS Code is gone.` : ""))];
        const gb = mib => `${(mib / 1024).toFixed(1)} GB`;
        const lines = [];
        if (r.after) lines.push(el("p", {}, r.stopped && r.before && r.before.used > r.after.used
            ? `GPU memory freed. ${gb(r.before.used)} was in use, now ${gb(r.after.used)}.` : `GPU memory in use: ${gb(r.after.used)}.`));
        else if (r.stopped) lines.push(el("p", {}, `${count(r.stopped, "notebook")} stopped.`));
        if (r.stillBusy) lines.push(el("p", {}, `${count(r.stillBusy, "notebook")} still running, as you chose.`));
        if (r.inUse) lines.push(el("p", {}, `${count(r.inUse, "notebook")} left alone, because another window is using ${r.inUse === 1 ? "it" : "them"}.`));
        if (r.notOurs) lines.push(el("p", {}, "This Jupyter was not started by the extension, so its notebooks were left running."));
        const holders = r.after?.holders ?? [];
        if (holders.length && !r.stillBusy && !r.inUse) lines.push(el("p", { class: "hint" }, "Still using the GPU: "
            + holders.map(h => `${h.name} (process ${h.pid}${h.mib === null ? "" : `, ${gb(h.mib)}`})`).join(", ") + "."));
        return lines;
    }

    function problemBlock({ title, detail, commands, fix }) {
        const fixes = {
            useSystemPython: ["Use system Python", () => save({ pythonEnvironment: "" }, true)],
            allowStart: ["Turn on automatic start", () => save({ startJupyterIfNeeded: true }, true)],
            setUp: ["Add API key", command("setApiKey")],
            setApiKey: ["Enter another API key", command("setApiKey")],
            chooseMachine: ["Choose another machine", command("chooseMachine")],
            chooseKey: ["Choose key file", command("chooseKey")],
            keepTrying: ["Keep trying for an hour", command("keepTrying")],
            hardReboot: ["Hard reboot", command("hardReboot")],
            editSettings: ["Edit settings", () => openSection("settings")]
        };
        return el("div", { class: "problem" },
            el("p", { class: "error" }, title),
            detail && el("p", { class: "detail hint", tabindex: "0" }, detail),
            commands && codeBlock(commands),
            fix && el("div", { class: "links" }, button(fixes[fix][0], fixes[fix][1], "link")));
    }

    // ------------------------------------------------------ setup and machine

    function setupSection({ hasKey, vm }, { missingKey, newKey }, settings) {
        const link = (label, name) => button(label, command(name), "link");
        const links = (...items) => el("div", { class: "links" }, ...items);
        if (newKey) return [
            el("h2", {}, "Your SSH key"),
            el("p", {}, "This is the public half. It is safe to share."),
            codeBlock(newKey.publicKey),
            el("p", { class: "hint after" }, `The private half stays in ${newKey.file}. Never share that file.`),
            newKey.added ? el("p", {}, `Added to Hyperstack as ${newKey.added}. Select it when you create a machine.`)
                : el("p", {}, "For a new machine, add the key to Hyperstack and select it when you create the machine."),
            !newKey.added && hasKey && button("Add key to Hyperstack", command("addKeyToHyperstack")),
            missingKey && el("p", { class: "after" }, `${vm?.name ?? "Your machine"} already exists, so Hyperstack cannot add the key to it. Paste the line above into ~/.ssh/authorized_keys on that machine from a computer that can already log in.`),
            links(link("Open Hyperstack", "openConsole"), link("Done", "closeKey"))
        ];
        if (!hasKey && !settings.sshHost && !settings.vmId) return [
            el("h2", {}, "Set up"),
            el("p", {}, "Add your Hyperstack API key to choose a machine, wake it up and hibernate it from here."),
            button("Add API key", command("setApiKey")),
            links(link("Get an API key", "openApiKeys"), link("Create SSH key", "createKey"), button("Use an SSH host instead", () => openSection("settings"), "link"))
        ];
        if (hasKey && !settings.vmId) return [
            el("h2", {}, "Set up"),
            el("p", {}, "Choose the Hyperstack machine to use."),
            button("Choose machine", command("chooseMachine")),
            links(link("Create SSH key", "createKey"), link("Open Hyperstack", "openConsole"))
        ];
        if (missingKey && !settings.sshKey) return [
            el("h2", {}, "SSH key needed"),
            el("p", {}, `This machine was created with the SSH key "${missingKey.name}", which was not found in the .ssh folder on this computer.`),
            button("Choose key file", command("chooseKey")),
            button("Create a new key", command("createKey"), "secondary")
        ];
        if (!hasKey) return [
            el("h2", {}, "Machine"),
            el("p", { class: "hint" }, settings.vmId ? "The API key is missing, so this machine cannot be woken up or hibernated from here."
                : "Add your Hyperstack API key to wake this machine up when you connect, and to hibernate it when you are done."),
            button("Add API key", command("setApiKey"), "secondary"),
            links(link("Get an API key", "openApiKeys"))
        ];
        return [];
    }

    const VM_STATUS = {
        ACTIVE: ["Running", "Hyperstack charges for it until you hibernate it."],
        SHUTOFF: ["Stopped", "Hyperstack still charges for a stopped machine. Connect to start it, then hibernate it when you are done."],
        HIBERNATED: ["Hibernated", "Only storage is charged. Connecting wakes it up."],
        ERROR: ["Error", "Hyperstack reports a problem with this machine."]
    };

    /** Rounded down to whole cents, so the color always fits the amount shown. */
    function creditRow(credit) {
        const cents = Math.floor(credit * 100 + 1e-6);
        const level = cents >= 100 ? "good" : cents >= 50 ? "low" : "critical";
        const amount = (Math.abs(cents) / 100).toLocaleString("en-US", { minimumFractionDigits: 2 });
        return el("div", { class: "row" }, el("span", {}, "Credit left"),
            el("span", { class: `credit ${level}` }, `${cents < 0 ? "-" : ""}$${amount}`));
    }

    function machineSection({ hasKey, vm, busy, error, credit }, phase) {
        if (!hasKey || !vm) return error ? [el("h2", {}, "Machine"), el("p", { class: "error" }, error)] : [];
        const [status, hint] = VM_STATUS[vm.status] ?? [vm.status.charAt(0) + vm.status.slice(1).toLowerCase().replace(/_/g, " "), ""];
        const moving = phase === "connecting" || phase === "disconnecting";
        const row = (label, value) => el("div", { class: "row" }, el("span", {}, label), el("span", {}, value));
        return [
            el("h2", {}, vm.name),
            row("Status", busy === "hibernating" ? "Hibernating" : busy === "rebooting" ? "Rebooting" : status),
            vm.gpu && row("GPU", vm.gpu),
            vm.region && row("Region", vm.region),
            credit === null ? row("Credit left", "Not available to this API key") : credit !== undefined && creditRow(credit),
            error && el("p", { class: "error after" }, `${error} This may be out of date.`),
            el("p", { class: "hint after", role: "status" }, busy === "hibernating" ? "Saving the machine. This can take several minutes, and you can close VS Code."
                : busy === "rebooting" ? "This can take a few minutes." : hint),
            !busy && !moving && vm.status === "ACTIVE" && button("Hibernate", command("hibernate"), "secondary"),
            !busy && !moving && el("div", { class: "links" },
                /^(ACTIVE|ERROR)$/.test(vm.status) && button("Hard reboot", command("hardReboot"), "link"),
                button("Open Hyperstack", command("openConsole"), "link"))
        ];
    }

    function accountSection(hasKey) {
        const link = (label, name) => button(label, command(name), "link");
        return [el("div", { class: "links below" }, link(hasKey ? "Change API key" : "Add API key", "setApiKey"),
            hasKey && link("Change machine", "chooseMachine"), link("Choose SSH key", "chooseKey"), link("Create SSH key", "createKey"),
            hasKey && link("Remove API key", "removeApiKey"))];
    }

    // -------------------------------------------------------------- notebook

    function notebookSection(phase, notebook, jupyterInstalled) {
        const parts = [el("h2", {}, "Notebook")];
        if (!jupyterInstalled) {
            parts.push(el("p", {}, "Notebooks need the Jupyter extension from Microsoft."), button("Find Jupyter extension", command("installJupyter"), "secondary"));
        } else if (!notebook) {
            parts.push(el("p", { class: "hint" }, "Open a notebook to run it on the GPU."),
                button("Open notebook", command("openNotebook"), "secondary"), button("New notebook", command("newNotebook"), "secondary"));
        } else {
            parts.push(el("p", {}, notebook));
            if (phase === "connected") parts.push(button("Choose GPU kernel", command("selectKernel")),
                el("p", { class: "hint after" }, "In the list that opens, pick Hyperstack GPU, then the Python kernel."));
            else parts.push(el("p", { class: "hint" }, "Connect to run this notebook on the GPU."));
        }
        return parts;
    }

    // ------------------------------------------------------------------- GPU

    function gpuSection(gpu, sample) {
        if (gpu === null) return [el("h2", {}, "GPU"), el("p", { class: "error" }, "nvidia-smi did not find a GPU on this machine.")];
        if (!gpu) return [el("h2", {}, "GPU"), el("p", { class: "hint" }, "Reading GPU information")];
        const gb = mib => (mib / 1024).toFixed(1);
        const { utilization, memoryUsed, memoryTotal, temperature } = sample ?? {};
        const row = (label, value) => el("div", { class: "row" }, el("span", {}, label), el("span", {}, value));
        const meter = (label, value, percent) => {
            const fill = el("div", { class: "fill" });
            fill.style.width = `${percent ?? 0}%`;
            return el("div", { class: "meter" }, row(label, value), el("div", { class: "track", "aria-hidden": "true" }, fill));
        };
        return [
            el("h2", {}, gpu.count > 1 ? `${gpu.name} (first of ${gpu.count})` : gpu.name),
            meter("Utilization", utilization == null ? "–" : `${utilization}%`, utilization),
            meter("Memory", memoryUsed == null || !memoryTotal ? "–" : `${gb(memoryUsed)} of ${gb(memoryTotal)} GB`, memoryTotal ? 100 * memoryUsed / memoryTotal : 0),
            row("Temperature", temperature == null ? "–" : `${temperature} °C`),
            row("Driver", gpu.driver),
            row("CUDA", gpu.cuda ?? "–")
        ];
    }

    // ---------------------------------------------------------------- upload

    const size = bytes => {
        const units = ["bytes", "KB", "MB", "GB", "TB"];
        let i = 0;
        while (bytes >= 1000 && i < units.length - 1) { bytes /= 1000; i++; }
        return `${i > 1 && bytes < 100 ? bytes.toFixed(1) : Math.round(bytes)} ${units[i]}`;
    };
    const timeLeft = s => s < 60 ? "less than a minute left" : s < 5400 ? `about ${Math.round(s / 60)} min left` : `about ${Math.round(s / 3600)} hours left`;
    const count = (n, word) => `${n.toLocaleString()} ${word}${n === 1 ? "" : "s"}`;

    function storage({ free, total }) {
        const used = 100 * (1 - free / total);
        const fill = el("div", { class: used >= 90 ? "fill low" : "fill" });
        fill.style.width = `${used}%`;
        return el("div", { class: "meter" }, el("div", { class: "row" }, el("span", {}, "Storage"), el("span", {}, `${size(free)} free of ${size(total)}`)),
            el("div", { class: "track", "aria-hidden": "true" }, fill));
    }

    const ICONS = {
        copy: "M5.5 5.5h8v8h-8z M10.5 5.5v-3h-8v8h3",
        done: "M3 8.5l3.5 3.5L13 4.5"
    };
    function icon(name) {
        const svg = document.createElementNS("http://www.w3.org/2000/svg", "svg");
        svg.setAttribute("viewBox", "0 0 16 16");
        svg.setAttribute("aria-hidden", "true");
        const shape = document.createElementNS(svg.namespaceURI, "path");
        shape.setAttribute("d", ICONS[name]);
        svg.append(shape);
        return svg;
    }

    function copyButton({ name, path }) {
        const label = `Copy path of ${name}`;
        const node = el("button", { type: "button", class: "icon", title: "Copy path", "aria-label": label, onclick: () => {
            vscode.postMessage({ type: "copy", text: path });
            node.replaceChildren(icon("done"));
            node.title = "Copied";
            node.setAttribute("aria-label", "Copied");
            setTimeout(() => {
                node.replaceChildren(icon("copy"));
                node.title = "Copy path";
                node.setAttribute("aria-label", label);
            }, 1500);
        } }, icon("copy"));
        return node;
    }

    function datasetList({ loading, items, failed }, uploadFolder) {
        const refresh = button("Refresh", () => vscode.postMessage({ type: "refreshDatasets" }), "link");
        if (failed) return [el("p", { class: "error" }, "Could not list the datasets."), el("div", { class: "links below" }, refresh)];
        if (!items) return [el("p", { class: "hint", role: "status" }, "Looking for datasets")];
        if (!items.length) return [el("p", { class: "hint" }, `${uploadFolder} on the GPU machine is empty. Upload a folder, or right-click one in the Explorer.`)];
        return [
            el("p", { class: "hint" }, "Click a dataset to add its path to your notebook, or use the icon to copy it."),
            el("ul", { class: "datasets" }, ...items.map(d => {
                const row = el("button", { type: "button", class: "dataset", title: d.path, onclick: () => vscode.postMessage({ type: "dataset", path: d.path }) },
                    el("span", { class: "title" }, d.name),
                    d.bytes !== undefined && el("span", { class: "hint" }, d.folder ? `${count(d.files, "file")}, ${size(d.bytes)}` : size(d.bytes)));
                return el("li", {}, row, copyButton(d));
            })),
            el("div", { class: "links below" }, loading ? el("span", { class: "hint" }, "Refreshing") : refresh)
        ];
    }

    function uploadSection(u, uploadFolder, datasets) {
        const parts = [el("h2", {}, "Datasets")];
        const list = datasets && datasetList(datasets, uploadFolder);
        if (datasets?.disk) parts.push(storage(datasets.disk));
        const start = () => [button("Upload folder", command("uploadFolder"), "secondary"), button("Upload files", command("uploadFiles"), "secondary")];
        if (u.phase === "scanning" || (u.phase === "resuming" && u.totalFiles === undefined)) {
            parts.push(el("p", {}, u.name), el("p", { class: "hint" }, "Looking through the files"), button("Cancel upload", command("cancelUpload"), "secondary"));
        } else if (u.phase === "uploading" || u.phase === "resuming") {
            const percent = u.totalBytes ? 100 * u.bytes / u.totalBytes : 0;
            const fill = el("div", { class: "fill" });
            fill.style.width = `${percent}%`;
            parts.push(
                el("div", { class: "meter" }, el("div", { class: "row name" }, el("span", {}, u.name), el("span", {}, `${Math.floor(percent)}%`)),
                    el("div", { class: "track", role: "progressbar", "aria-label": "Upload", "aria-valuenow": String(Math.floor(percent)) }, fill)),
                el("p", { class: "hint" }, `${u.files.toLocaleString()} of ${count(u.totalFiles, "file")}, ${size(u.bytes)} of ${size(u.totalBytes)}`),
                el("p", { class: "hint" }, u.phase === "resuming" ? "The connection dropped. Continuing soon."
                    : u.secondsLeft === undefined ? "Uploading" : timeLeft(u.secondsLeft)),
                button("Cancel upload", command("cancelUpload"), "secondary"));
        } else if (u.phase === "done") {
            parts.push(
                el("p", {}, `${u.name} is on the GPU machine: ${count(u.totalFiles, "file")}, ${size(u.totalBytes)}.`,
                    u.alreadyThere > 0 && ` ${u.alreadyThere.toLocaleString()} ${u.alreadyThere === 1 ? "was" : "were"} already there.`),
                u.failed > 0 && el("p", { class: "error" }, `${count(u.failed, "item")} could not be uploaded. See the log.`),
                !list && button("Add path to notebook", command("insertDataPath")),
                u.failed > 0 && el("div", { class: "links" }, button("Show log", command("showLog"), "link")));
            if (list) parts.push(...list);
            parts.push(...start());
        } else {
            if (u.phase === "error") parts.push(el("div", { class: "problem" }, el("p", { class: "error" }, u.problem.title),
                u.problem.detail && el("p", { class: "detail hint" }, u.problem.detail), el("p", { class: "hint" }, "When you upload it again, files that already arrived are not sent twice.")));
            else if (list) parts.push(...list);
            else parts.push(el("p", { class: "hint" }, `Copies to ${uploadFolder} on the GPU machine. You can also right-click a folder in the Explorer.`));
            parts.push(...start());
        }
        return parts;
    }

    // ---------------------------------------------------------------- checks

    function checksSection({ running, results }) {
        const marks = { ok: ["✓", "OK"], warn: ["!", "Warning"], fail: ["✕", "Problem"] };
        return [
            running ? el("p", { role: "status" }, "Checking the GPU machine. This can take a minute.")
                : !results && el("p", { class: "hint" }, "Checks SSH, Python, Jupyter, PyTorch and the GPU. It changes nothing."),
            results && el("ul", { class: "checks" }, ...results.map(c => el("li", { class: c.status },
                el("span", { class: "mark", role: "img", "aria-label": marks[c.status][1] }, marks[c.status][0]),
                el("div", { class: "text" }, el("div", {}, c.label), el("div", { class: "value" }, c.value), c.commands && codeBlock(c.commands))))),
            !running && button(results ? "Check again" : "Check setup", command("diagnose"), "secondary")
        ];
    }

    // -------------------------------------------------------------- settings

    function fillForm(settings, hosts) {
        $("hosts").replaceChildren(...hosts.map(h => el("option", { value: h })));
        if (dirty) return;
        for (const field of form.elements) {
            if (!(field.name in settings)) continue;
            if (field.type === "checkbox") field.checked = settings[field.name];
            else field.value = settings[field.name];
        }
        $("pythonChoice").value = settings.pythonEnvironment.trim() ? "environment" : "system";
        showEnvironmentField();
    }
    function showEnvironmentField() { $("environmentField").hidden = $("pythonChoice").value === "system"; }
    $("pythonChoice").addEventListener("change", showEnvironmentField);
    let reconnectAfterSave = false;
    function save(values, thenConnect = false) {
        reconnectAfterSave = thenConnect;
        vscode.postMessage({ type: "save", values });
    }
    form.addEventListener("input", () => { dirty = true; $("saveNote").textContent = ""; });
    form.addEventListener("submit", event => {
        event.preventDefault();
        const values = {};
        for (const field of form.elements) if (field.name) values[field.name] = field.type === "checkbox" ? field.checked : field.value;
        if ($("pythonChoice").value === "system") values.pythonEnvironment = "";
        else if (!values.pythonEnvironment.trim()) return saved({ field: "pythonEnvironment", message: "Enter the environment's folder, or choose System Python." });
        save(values);
    });
    function saved(error) {
        $("formError").textContent = error ? error.message : "";
        for (const field of form.elements) field.removeAttribute("aria-invalid");
        if (error) {
            form.elements[error.field].setAttribute("aria-invalid", "true");
            form.elements[error.field].focus();
            return;
        }
        dirty = false;
        const live = ["connected", "reconnecting", "connecting"].includes(model?.state.phase);
        $("saveNote").textContent = live ? "Saved. Disconnect and connect again to use the new settings." : "Saved.";
        if (reconnectAfterSave) command("connect")();
    }

    function openSection(id) {
        const section = $(id);
        section.open = true;
        section.scrollIntoView({ block: "start" });
    }

    window.addEventListener("message", ({ data }) => {
        if (data.type === "open") return openSection(data.section);
        if (data.type === "saved") return saved(data.error);
        if (data.type !== "state") return;
        model = data;
        const { state, steps, checks, notebook, jupyterInstalled, machine, setup } = data;
        // Before anything is chosen, the setup steps take the place of Connect.
        const ready = !!(data.settings.sshHost || data.settings.vmId);
        const asleep = !!machine.hasKey && /^(HIBERNATED|SHUTOFF|HIBERNATING|STOPPING)$/.test(machine.vm?.status ?? "");
        const { gpu, sample, ...status } = state;
        draw("status", [status, ready, asleep, data.settings.onDisconnect, data.settings.freeGpuAfterMinutes], () => ready ? statusSection(status, steps, data.settings, asleep) : []);
        draw("setup", [machine, setup, data.settings], () => setupSection(machine, setup, data.settings));
        draw("machine", [machine, state.phase], () => machineSection(machine, state.phase));
        draw("account", machine.hasKey, () => accountSection(machine.hasKey));
        draw("notebook", [ready, state.phase, notebook, jupyterInstalled], () => ready ? notebookSection(state.phase, notebook, jupyterInstalled) : []);
        draw("gpu", [state.phase === "connected", gpu, sample], () => state.phase === "connected" ? gpuSection(gpu, sample) : []);
        const datasets = state.phase === "connected" ? data.datasets : undefined;
        draw("upload", [ready, data.upload, data.settings.uploadFolder, datasets], () => ready ? uploadSection(data.upload, data.settings.uploadFolder, datasets) : []);
        draw("checks", checks, () => checksSection(checks));
        fillForm(data.settings, data.hosts);
    });
    vscode.postMessage({ type: "ready" });
})();
