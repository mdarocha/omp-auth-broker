import { mkdtemp, rm } from "node:fs/promises";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { discoverAuthStorage } from "@oh-my-pi/pi-ai/auth-broker";
import { join } from "node:path";
import { tmpdir } from "node:os";

const SYNC_TIMEOUT_MS = 10_000;

export interface OmpClient {
    /** The storage an omp install pointed at the broker uses. */
    storage: AuthStorage;
    /** Stop the client and start it again on the same agent directory and snapshot cache. */
    restart: () => Promise<void>;
    close: () => Promise<void>;
}

/** Connect omp's own broker client, with a private agent directory, to the broker at `url`. */
export async function connectOmpClient(url: string): Promise<OmpClient> {
    const agentDir = await mkdtemp(join(tmpdir(), "omp-auth-broker-client-"));
    const connect = async (): Promise<AuthStorage> => {
        const storage = await discoverAuthStorage({
            agentDir,
            cachePath: join(agentDir, "snapshot-cache"),
            persistedSettings: { token: "unchecked", url },
            retryUnreachableBroker: false,
        });
        await storage.credentials.reload();
        return storage;
    };

    const client: OmpClient = {
        close: async () => {
            client.storage.close();
            await rm(agentDir, { force: true, recursive: true });
        },
        restart: async () => {
            client.storage.close();
            client.storage = await connect();
        },
        storage: await connect(),
    };
    return client;
}

export function hasProvider({ storage }: OmpClient, provider: string): boolean {
    return storage.credentials.snapshot().credentials.some((entry) => entry.provider === provider);
}

/** Poll the client the way omp's auth-gateway does until a broker change arrives. */
export async function waitForProvider(
    client: OmpClient,
    provider: string,
    expected: "present" | "absent",
): Promise<void> {
    const deadline = Date.now() + SYNC_TIMEOUT_MS;
    while (hasProvider(client, provider) !== (expected === "present")) {
        if (Date.now() > deadline) {
            throw new Error(`${provider} was not ${expected} on the client within ${SYNC_TIMEOUT_MS} ms`);
        }
        await Bun.sleep(50);
        await client.storage.credentials.poll();
    }
}
