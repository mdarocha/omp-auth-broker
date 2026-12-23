import { connectMockProvider, UI_TEST_TIMEOUT_MS, withUi } from "./browser";
import { connectOmpClient, hasProvider, waitForProvider } from "./omp-client";
import { expect, test } from "bun:test";
import { okSchema, snapshotSchema } from "./schemas";
import { seedVaultCredential, startMockMcpTokenServer } from "../../broker/src/testing/mock-mcp-server";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import { join } from "node:path";
import { readFrames } from "./stream";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";
import { z } from "zod";

const PROVIDER = "openrouter";
const OTHER_PROVIDER = "groq";
const MCP_PROVIDER = "mcp_oauth:profile:default:https://example.invalid/mcp";
const STREAM_TIMEOUT_MS = 10_000;
const TEST_TIMEOUT_MS = 30_000;

async function seedProviders(): Promise<void> {
    await seedVaultCredential(PROVIDER, { key: "first-key", type: "api_key" });
    await seedVaultCredential(OTHER_PROVIDER, { key: "second-key", type: "api_key" });
}

async function withApp(scenario: (app: TestApp) => Promise<void>, seed = seedProviders): Promise<void> {
    const app = await startTestApp({ seed });
    try {
        await scenario(app);
    } finally {
        await app.close();
    }
}

function post(app: TestApp, path: string, body: unknown): Promise<Response> {
    return fetch(new URL(path, app.baseUrl), {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
    });
}

async function setProvider(app: TestApp, action: "disable" | "enable", provider = PROVIDER): Promise<void> {
    const response = await post(app, `/api/providers/${action}`, { provider });
    expect(okSchema.parse(await response.json()).ok).toBe(true);
}

async function getSnapshot(app: TestApp) {
    const response = await fetch(new URL("/v1/snapshot", app.baseUrl));
    return snapshotSchema.parse(await response.json());
}

async function storedCredentials(app: TestApp) {
    const { credentials } = await getSnapshot(app);
    return credentials.map(({ credential, id }) => ({ credential, id })).toSorted((a, b) => a.id - b.id);
}

async function servedProviders(app: TestApp): Promise<string[]> {
    const { credentials } = await getSnapshot(app);
    return credentials.map(({ provider }) => provider).toSorted();
}

async function disabledProviders(app: TestApp): Promise<unknown> {
    const response = await fetch(new URL("/api/providers/disabled", app.baseUrl));
    return response.json();
}

test.serial(
    "hides a disabled provider across restarts and restores the same credential",
    () =>
        withApp(async (app) => {
            const before = await storedCredentials(app);
            await setProvider(app, "disable");
            expect(await servedProviders(app)).toEqual([OTHER_PROVIDER]);
            expect(await disabledProviders(app)).toEqual([PROVIDER]);

            await app.restart();
            expect(await servedProviders(app)).toEqual([OTHER_PROVIDER]);
            expect(await disabledProviders(app)).toEqual([PROVIDER]);

            await setProvider(app, "enable");
            expect(await storedCredentials(app)).toEqual(before);
            expect(await disabledProviders(app)).toEqual([]);
        }),
    TEST_TIMEOUT_MS,
);

test.serial(
    "keeps every change when several providers are switched at once",
    () =>
        withApp(async (app) => {
            await Promise.all([PROVIDER, OTHER_PROVIDER].map((provider) => setProvider(app, "disable", provider)));
            expect(await disabledProviders(app)).toEqual([OTHER_PROVIDER, PROVIDER]);

            await app.restart();
            expect(await disabledProviders(app)).toEqual([OTHER_PROVIDER, PROVIDER]);
        }),
    TEST_TIMEOUT_MS,
);

test.serial(
    "pushes the change to open streams and long-polls",
    () =>
        withApp(async (app) => {
            const stream = await fetch(new URL("/v1/snapshot/stream", app.baseUrl), {
                signal: AbortSignal.timeout(STREAM_TIMEOUT_MS),
            });
            const frames = readFrames(stream);
            await frames.next();
            const initial = await fetch(new URL("/v1/snapshot", app.baseUrl));
            const longPoll = fetch(new URL("/v1/snapshot?wait=10000", app.baseUrl), {
                headers: { "if-none-match": initial.headers.get("etag")! },
            });

            await setProvider(app, "disable");
            const removed = await frames.next();
            expect(removed.value).toMatchObject({ kind: "removed" });
            const changed = await longPoll;
            expect(changed.status).toBe(200);
            expect(await changed.text()).not.toContain(PROVIDER);

            await setProvider(app, "enable");
            const restored = await frames.next();
            expect(restored.value).toMatchObject({ entry: { provider: PROVIDER }, kind: "entry" });
            await frames.return(undefined);
        }),
    TEST_TIMEOUT_MS,
);

test.serial(
    "refuses new credentials and logins for a disabled provider",
    () =>
        withApp(async (app) => {
            await setProvider(app, "disable");

            const upload = await post(app, "/v1/credential", {
                credential: { key: "new-key", type: "api_key" },
                provider: PROVIDER,
            });
            expect(upload.ok).toBe(false);
            expect(await upload.text()).toContain("is disabled on this broker");

            const login = await post(app, "/api/login", { provider: PROVIDER });
            expect(login.status).toBe(409);

            await setProvider(app, "enable");
            const { credentials } = await getSnapshot(app);
            expect(credentials.filter(({ provider }) => provider === PROVIDER)).toHaveLength(1);
        }),
    TEST_TIMEOUT_MS,
);

test.serial(
    "saves a token refresh that was in flight when its provider was disabled",
    async () => {
        const reached = Promise.withResolvers<void>();
        const release = Promise.withResolvers<void>();
        const tokenServer = startMockMcpTokenServer({
            beforeResponse: () => {
                reached.resolve();
                return release.promise;
            },
        });
        try {
            await withApp(
                async (app) => {
                    const { credentials } = await getSnapshot(app);
                    const refreshPath = `/v1/credential/${credentials[0].id}/refresh`;
                    const refresh = post(app, refreshPath, {});
                    await reached.promise;
                    await setProvider(app, "disable", MCP_PROVIDER);
                    release.resolve();
                    await refresh;

                    await setProvider(app, "enable", MCP_PROVIDER);
                    const repeated = await post(app, refreshPath, {});
                    expect(repeated.status).toBe(200);
                    expect(tokenServer.requests.map((request) => request.get("refresh_token"))).toEqual([
                        "first-refresh",
                        "rotated-mcp-refresh",
                    ]);
                },
                () =>
                    seedVaultCredential(MCP_PROVIDER, {
                        access: "first-access",
                        expires: Date.now() + 60 * 60_000,
                        refresh: "first-refresh",
                        tokenUrl: tokenServer.tokenUrl,
                        type: "oauth",
                    }),
            );
        } finally {
            tokenServer.stop();
        }
    },
    TEST_TIMEOUT_MS,
);

test.serial(
    "refuses to start on an unreadable policy file",
    () =>
        withApp(async (app) => {
            await Bun.write(join(getConfigRootDir(), "auth-broker.providers.json"), "{");
            const failure = await app.restart().catch(String);
            expect(failure).toContain("Invalid provider policy file");
        }),
    TEST_TIMEOUT_MS,
);

test.serial(
    "stops and restores the provider on a connected omp client",
    () =>
        withApp(async (app) => {
            const client = await connectOmpClient(app.baseUrl);
            try {
                expect(hasProvider(client, PROVIDER)).toBe(true);

                await setProvider(app, "disable");
                await waitForProvider(client, PROVIDER, "absent");
                expect(hasProvider(client, OTHER_PROVIDER)).toBe(true);
                expect(await client.storage.keys.get(PROVIDER)).toBeUndefined();

                await setProvider(app, "enable");
                await waitForProvider(client, PROVIDER, "present");
                expect(await client.storage.keys.get(PROVIDER)).toBe("first-key");

                client.storage.close();
                await setProvider(app, "disable");
                await client.restart();
                await waitForProvider(client, PROVIDER, "absent");
            } finally {
                await client.close();
            }
        }),
    TEST_TIMEOUT_MS,
);

test.serial(
    "disables and enables a provider in the UI",
    () =>
        withUi(async ({ app, page }) => {
            await connectMockProvider(page);
            await page.getByRole("button", { name: "Dismiss authorization panel" }).click();
            const account = page.getByRole("row", { name: /mock-provider/ });
            await account.getByRole("button", { name: "Disable provider" }).click();
            await account.waitFor({ state: "detached" });
            await page.getByRole("heading", { name: "Disabled providers" }).waitFor();
            await page.getByRole("heading", { name: "Connect or enable a provider" }).waitFor();
            expect(await servedProviders(app)).toEqual([]);

            await page.getByRole("button", { name: "Add provider" }).click();
            const choice = page.locator("#provider-picker").getByRole("button", { exact: true, name: "Mock Provider" });
            await choice.waitFor();
            expect(await choice.isDisabled()).toBe(true);

            await page.getByRole("button", { name: "Enable mock-provider" }).click();
            await account.waitFor();
            expect(await servedProviders(app)).toEqual(["mock-provider"]);
            expect(await choice.isEnabled()).toBe(true);
            expect(z.array(z.string()).parse(await disabledProviders(app))).toEqual([]);
        }),
    UI_TEST_TIMEOUT_MS,
);
