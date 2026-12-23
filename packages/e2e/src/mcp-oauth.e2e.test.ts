import { afterAll, afterEach, expect, test } from "bun:test";
import { connectOmpClient, hasProvider, waitForProvider } from "./omp-client";
import { seedVaultCredential, startMockMcpTokenServer } from "../../broker/src/testing/mock-mcp-server";
import { UI_TEST_TIMEOUT_MS, withUi } from "./browser";
import { Database } from "bun:sqlite";
import { getAgentDbPath } from "@oh-my-pi/pi-utils";
import type { McpStoredOAuthCredential } from "../../broker/src/mcp-refresh";
import { snapshotSchema } from "./schemas";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";

const MCP_PROVIDER = "mcp_oauth:profile:default:https://example.invalid/mcp";
const OTHER_MCP_PROVIDER = "mcp_oauth:profile:default:https://other.invalid/mcp";
const tokenServer = startMockMcpTokenServer();

afterEach(() => {
    tokenServer.requests.length = 0;
});

afterAll(() => tokenServer.stop());

function mcpCredential(): McpStoredOAuthCredential {
    return {
        access: "login-access",
        clientId: "mcp-client",
        clientSecret: "mcp-secret",
        expires: Date.now() + 60 * 60_000,
        refresh: "login-refresh",
        tokenUrl: tokenServer.tokenUrl,
        type: "oauth",
    };
}

test.serial(
    "removes MCP and API key accounts in the UI",
    () =>
        withUi(
            async ({ page }) => {
                page.on("dialog", (dialog) => void dialog.accept());
                for (const name of [/mcp_oauth/, /custom-gateway/]) {
                    const account = page.getByRole("row", { name });
                    await account.getByRole("button", { name: "Remove" }).click();
                    await account.waitFor({ state: "detached", timeout: 5000 });
                }
                expect(await page.getByRole("alert").count()).toBe(0);
            },
            {
                seed: async () => {
                    await seedVaultCredential(MCP_PROVIDER, mcpCredential());
                    await seedVaultCredential("custom-gateway", { key: "key", type: "api_key" });
                },
            },
        ),
    UI_TEST_TIMEOUT_MS,
);

async function brokerProviders(app: TestApp): Promise<string[]> {
    const response = await fetch(new URL("/v1/snapshot", app.baseUrl));
    return snapshotSchema.parse(await response.json()).credentials.map(({ provider }) => provider);
}

function vaultHolds(text: string): boolean {
    const database = new Database(getAgentDbPath(), { readonly: true });
    try {
        return JSON.stringify(database.query("SELECT * FROM auth_credentials").all()).includes(text);
    } finally {
        database.close();
    }
}

test.serial(
    "stores a client's MCP login in the broker and refreshes it there",
    async () => {
        const app = await startTestApp();
        const client = await connectOmpClient(app.baseUrl);
        const otherClient = await connectOmpClient(app.baseUrl);
        try {
            // `/mcp login` ends in this call.
            await client.storage.credentials.set(MCP_PROVIDER, mcpCredential());
            expect(await brokerProviders(app)).toEqual([MCP_PROVIDER]);
            expect(vaultHolds("login-refresh")).toBe(true);

            await waitForProvider(otherClient, MCP_PROVIDER, "present");
            const row = otherClient.storage.credentials
                .snapshot()
                .credentials.find(({ provider }) => provider === MCP_PROVIDER);
            const refresh = await fetch(new URL(`/v1/credential/${row!.id}/refresh`, app.baseUrl), { method: "POST" });
            expect(refresh.status).toBe(200);
            expect(tokenServer.requests.map((request) => request.get("refresh_token"))).toEqual(["login-refresh"]);
            expect(vaultHolds("rotated-mcp-refresh")).toBe(true);
        } finally {
            await otherClient.close();
            await client.close();
            await app.close();
        }
    },
    30_000,
);

test.serial(
    "leaves MCP logins on the client when mcpOAuth is client",
    async () => {
        const app = await startTestApp({
            seed: () => seedVaultCredential(OTHER_MCP_PROVIDER, mcpCredential()),
            settings: { mcpOAuth: "client" },
        });
        const client = await connectOmpClient(app.baseUrl);
        try {
            expect(await brokerProviders(app)).toEqual([]);

            await client.storage.credentials.set(MCP_PROVIDER, { ...mcpCredential(), access: "client-only" });
            await client.storage.credentials.set("custom-gateway", { key: "shared-key", type: "api_key" });
            expect(await brokerProviders(app)).toEqual(["custom-gateway"]);
            expect(vaultHolds("client-only")).toBe(false);

            await client.restart();
            expect(hasProvider(client, MCP_PROVIDER)).toBe(true);
            await waitForProvider(client, "custom-gateway", "present");

            const malformed = await fetch(new URL("/v1/credential", app.baseUrl), { body: "{", method: "POST" });
            expect(malformed.status).toBe(400);
        } finally {
            await client.close();
            await app.close();
        }
    },
    30_000,
);
