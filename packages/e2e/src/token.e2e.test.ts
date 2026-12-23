import { expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { ensureToken } from "../../broker/src/token";
import { join } from "node:path";
import { refreshDirsFromEnv } from "@oh-my-pi/pi-utils";
import { tmpdir } from "node:os";

const CONCURRENT_STARTS = 8;

test.serial("concurrent first runs agree on one token", async () => {
    const previousConfigDir = process.env.PI_CONFIG_DIR;
    const configDir = await mkdtemp(join(tmpdir(), "omp-auth-broker-token-e2e-"));
    process.env.PI_CONFIG_DIR = configDir;
    refreshDirsFromEnv();
    try {
        const tokens = await Promise.all(Array.from({ length: CONCURRENT_STARTS }, () => ensureToken()));
        expect(new Set(tokens).size).toBe(1);

        const regenerated = await ensureToken(true);
        expect(regenerated).not.toBe(tokens[0]);
        expect(await ensureToken()).toBe(regenerated);
    } finally {
        if (previousConfigDir === undefined) {
            delete process.env.PI_CONFIG_DIR;
        } else {
            process.env.PI_CONFIG_DIR = previousConfigDir;
        }
        refreshDirsFromEnv();
        await rm(configDir, { force: true, recursive: true });
    }
});
