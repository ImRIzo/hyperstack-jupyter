import * as fs from "fs/promises";
import * as os from "os";
import * as path from "path";
import { run } from "./ssh";

const folder = () => path.join(os.homedir(), ".ssh");
/** Type and key, without the comment, which can differ between copies. */
const body = (publicKey: string) => publicKey.trim().split(/\s+/).slice(0, 2).join(" ");

/** The public half of a private key file. Undefined if it needs a passphrase and has no .pub beside it. */
export async function publicKeyOf(file: string): Promise<string | undefined> {
    try {
        return (await run("ssh-keygen", ["-y", "-P", "", "-f", file], { timeoutMs: 10000 })).trim();
    } catch {
        const pub = await fs.readFile(`${file}.pub`, "utf8").catch(() => undefined);
        return pub?.trim();
    }
}

async function isPrivateKey(file: string): Promise<boolean> {
    try {
        const st = await fs.stat(file);
        return st.isFile() && st.size < 20000 && /^-----BEGIN [A-Z ]*PRIVATE KEY-----/.test(await fs.readFile(file, "utf8"));
    } catch { return false; }
}

/** Finds the private key in ~/.ssh that belongs to a public key registered with Hyperstack. */
export async function findPrivateKey(publicKey: string): Promise<string | undefined> {
    const wanted = body(publicKey);
    const names = await fs.readdir(folder()).catch(() => [] as string[]);
    for (const name of names) {
        const file = path.join(folder(), name);
        if (name.endsWith(".pub") || !await isPrivateKey(file)) continue;
        const pub = await fs.readFile(`${file}.pub`, "utf8").catch(() => undefined) ?? await publicKeyOf(file);
        if (pub && body(pub) === wanted) return file;
    }
    return undefined;
}

export function sameKey(a: string, b: string): boolean { return body(a) === body(b); }

/** Checks a file the person picked, and makes it private, because ssh refuses keys others can read. */
export async function usePrivateKey(file: string): Promise<{ file: string; publicKey?: string }> {
    const chosen = file.endsWith(".pub") ? file.slice(0, -4) : file;
    if (!await isPrivateKey(chosen)) throw new Error("That file is not a private SSH key.");
    if (process.platform !== "win32") await fs.chmod(chosen, 0o600);
    return { file: chosen, publicKey: await publicKeyOf(chosen) };
}

/** Makes a new key. Never overwrites one. */
export async function createKey(): Promise<{ file: string; publicKey: string }> {
    await fs.mkdir(folder(), { recursive: true, mode: 0o700 });
    const taken = new Set(await fs.readdir(folder()));
    let name = "hyperstack_ed25519";
    for (let i = 2; taken.has(name) || taken.has(`${name}.pub`); i++) name = `hyperstack_ed25519_${i}`;
    const file = path.join(folder(), name);
    // No passphrase: the extension connects in the background, where nobody could type one.
    await run("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "hyperstack-vscode", "-f", file], { timeoutMs: 20000 });
    return { file, publicKey: (await fs.readFile(`${file}.pub`, "utf8")).trim() };
}
