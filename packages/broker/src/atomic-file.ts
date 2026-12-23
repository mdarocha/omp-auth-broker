import { chmod, rename, writeFile } from "node:fs/promises";

const OWNER_ONLY = 0o600;

/** Replace `path` so readers see either the old text or the new one. Concurrent writers must hold a lock. */
export async function writeFileAtomic(path: string, text: string): Promise<void> {
    const stagedPath = `${path}.${process.pid}.tmp`;
    await writeFile(stagedPath, text, { mode: OWNER_ONLY });
    await chmod(stagedPath, OWNER_ONLY);
    await rename(stagedPath, path);
}
