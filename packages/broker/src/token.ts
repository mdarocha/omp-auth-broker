import { chmod, mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import { randomBytes } from "node:crypto";
import { withFileLock } from "@oh-my-pi/pi-utils/file-lock";

export interface TokenFlags {
    regenerate: boolean;
    json: boolean;
}

export function getTokenFilePath(): string {
    return join(getConfigRootDir(), "auth-broker.token");
}

export async function readToken(): Promise<string | undefined> {
    try {
        const tokenFile = await readFile(getTokenFilePath(), "utf8");
        const token = tokenFile.trim();
        return token || undefined;
    } catch (error) {
        if (isEnoent(error)) {
            return undefined;
        }
        throw error;
    }
}

export async function writeToken(token: string): Promise<void> {
    const tokenPath = getTokenFilePath();
    const stagedPath = `${tokenPath}.${process.pid}.tmp`;
    await writeFile(stagedPath, `${token}\n`, { mode: 0o600 });
    await chmod(stagedPath, 0o600);
    // Readers take no lock, so the token must never be visible half-written.
    await rename(stagedPath, tokenPath);
}

export function generateToken(): string {
    return randomBytes(32).toString("hex");
}

export async function ensureToken(regenerate = false): Promise<string> {
    const tokenPath = getTokenFilePath();
    await mkdir(dirname(tokenPath), { recursive: true });

    return withFileLock(tokenPath, async () => {
        const existing = regenerate ? undefined : await readToken();
        if (existing) {
            return existing;
        }

        const token = generateToken();
        await writeToken(token);
        return token;
    });
}

export async function runToken(flags: TokenFlags): Promise<void> {
    const token = await ensureToken(flags.regenerate);
    process.stdout.write(flags.json ? `${JSON.stringify({ token })}\n` : `${token}\n`);
}

function isEnoent(error: unknown): boolean {
    return typeof error === "object" && error !== null && "code" in error && error.code === "ENOENT";
}
