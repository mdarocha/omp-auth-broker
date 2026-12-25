import { expect, test } from "bun:test";
import { ensureToken } from "../../broker/src/token";
import { isolateTestEnvironment } from "./fixture";
import { rm } from "node:fs/promises";

const CONCURRENT_STARTS = 8;

test.serial("concurrent first runs agree on one token", async () => {
    const { configDir, restore } = await isolateTestEnvironment();
    try {
        const tokens = await Promise.all(Array.from({ length: CONCURRENT_STARTS }, () => ensureToken()));
        expect(new Set(tokens).size).toBe(1);

        const regenerated = await ensureToken(true);
        expect(regenerated).not.toBe(tokens[0]);
        expect(await ensureToken()).toBe(regenerated);
    } finally {
        restore();
        await rm(configDir, { force: true, recursive: true });
    }
});
