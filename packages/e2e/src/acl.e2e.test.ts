import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { connectOmpClient, hasProvider, waitForProvider } from "./omp-client";
import { UI_TEST_TIMEOUT_MS, withUi } from "./browser";
import type { BrokerSettings } from "../../broker/src/settings";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import { join } from "node:path";
import { loadSettings } from "../../broker/src/settings";
import type { MockTailscaled } from "../../broker/src/testing/mock-tailscaled";
import { readFrames } from "./stream";
import { seedVaultCredential } from "../../broker/src/testing/mock-mcp-server";
import { snapshotSchema } from "./schemas";
import { startMockTailscaled } from "../../broker/src/testing/mock-tailscaled";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";
import { tmpdir } from "node:os";
import { validateAcl } from "../../broker/src/acl";
import { z } from "zod";

const PROVIDER = "openrouter";
const OTHER_PROVIDER = "groq";
const MCP_URL = "https://mcp.example.invalid/mcp";
const MCP_PROVIDER = `mcp_oauth:profile:default:${MCP_URL}`;
const OTHER_MCP_PROVIDER = "mcp_oauth:https://other.example.invalid/mcp";
const TOKEN_LIMIT = 1000;
const TEST_TIMEOUT_MS = 30_000;
const STREAM_TIMEOUT_MS = 10_000;

const ADMIN = { "tailscale-user-login": "Admin@example.com" };
const MEMBER = { "tailscale-user-login": "kid@example.com" };
const LIMITED = { "tailscale-user-login": "limited@example.com" };
const STRANGER = { "tailscale-user-login": "stranger@example.net" };
const CI_RUNNER = { "x-forwarded-for": "100.64.0.1" };
const NEXT_CI_RUNNER = { "x-forwarded-for": "100.64.0.2" };

const ACL = validateAcl({
    grants: [
        { dst: ["provider:*", "mcp:*", "broker:admin"], src: ["group:admins"] },
        { dst: [`provider:${OTHER_PROVIDER}`, `mcp:${MCP_URL}`], src: ["kid@example.com"] },
        {
            dst: [`provider:${PROVIDER}`],
            limits: [{ tokens: TOKEN_LIMIT, window: "1d" }],
            src: ["limited@example.com", "tag:ci"],
        },
        { dst: [`provider:${OTHER_PROVIDER}`], src: ["limited@example.com"] },
    ],
    groups: { "group:admins": ["admin@example.com"] },
});

const callerSchema = z.object({ id: z.string(), kind: z.string(), node: z.string().optional() });
const limitSchema = z.object({ limit: z.number(), used: z.number() });
const requestSchema = z.object({ caller: z.string(), node: z.string().nullable(), path: z.string() });
const callerUsageSchema = z.object({ caller: z.string(), requests: z.number(), tokens: z.number() });
const errorSchema = z.object({ error: z.string() });
const activitySchema = z.object({ requests: z.array(requestSchema), usage: z.array(callerUsageSchema) });
const whoamiSchema = z.object({
    admin: z.boolean(),
    caller: callerSchema.nullable(),
    limits: z.array(limitSchema),
});

let tailscaled: MockTailscaled;

beforeAll(async () => {
    tailscaled = await startMockTailscaled();
    tailscaled.nodes.set("100.64.0.1", { login: "tagged-devices", name: "ci-1.example.ts.net", tags: ["tag:ci"] });
    tailscaled.nodes.set("100.64.0.2", { login: "tagged-devices", name: "ci-2.example.ts.net", tags: ["tag:ci"] });
});

afterAll(() => tailscaled.stop());

async function seed(): Promise<void> {
    await seedVaultCredential(PROVIDER, { key: "first-key", type: "api_key" });
    await seedVaultCredential(OTHER_PROVIDER, { key: "second-key", type: "api_key" });
    for (const provider of [MCP_PROVIDER, OTHER_MCP_PROVIDER]) {
        const expires = Date.now() + 60 * 60_000;
        await seedVaultCredential(provider, { access: "mcp-access", expires, refresh: "mcp-refresh", type: "oauth" });
    }
}

async function withApp(
    scenario: (app: TestApp) => Promise<void>,
    settings: Omit<BrokerSettings, "port"> = { acl: ACL },
): Promise<void> {
    const app = await startTestApp({ seed, settings: { tailscaleSocket: tailscaled.socket, ...settings } });
    try {
        await scenario(app);
    } finally {
        await app.close();
    }
}

function get(app: TestApp, path: string, headers: Record<string, string>): Promise<Response> {
    return fetch(new URL(path, app.baseUrl), { headers });
}

interface PostOptions {
    body: unknown;
    headers: Record<string, string>;
}

function post(app: TestApp, path: string, { body, headers }: PostOptions): Promise<Response> {
    return fetch(new URL(path, app.baseUrl), {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json", ...headers },
        method: "POST",
    });
}

async function getCredentials(app: TestApp, headers: Record<string, string>) {
    const response = await get(app, "/v1/snapshot", headers);
    return snapshotSchema.parse(await response.json()).credentials;
}

async function servedProviders(app: TestApp, headers: Record<string, string>): Promise<string[]> {
    const credentials = await getCredentials(app, headers);
    return credentials.map(({ provider }) => provider).toSorted();
}

async function reportTokens(app: TestApp, headers: Record<string, string>, inputTokens: number): Promise<void> {
    const entry = {
        at: 0,
        cacheReadTokens: 0,
        cacheWriteTokens: 0,
        costUsd: 0.5,
        inputTokens,
        model: "model",
        outputTokens: 0,
        provider: PROVIDER,
        requests: 1,
    };
    const response = await post(app, "/v1/usage/observed", {
        body: { entries: [entry], installId: "install" },
        headers,
    });
    expect(response.status).toBe(200);
}

async function getWhoami(app: TestApp, headers: Record<string, string>) {
    const response = await get(app, "/api/whoami", headers);
    return whoamiSchema.parse(await response.json());
}

async function getActivity(app: TestApp, headers: Record<string, string>) {
    const response = await get(app, "/api/activity", headers);
    return activitySchema.parse(await response.json());
}

describe("grants", () => {
    test.serial(
        "serve each caller only the granted providers and MCP servers",
        () =>
            withApp(async (app) => {
                const everything = [OTHER_PROVIDER, PROVIDER, MCP_PROVIDER, OTHER_MCP_PROVIDER].toSorted();
                expect(await servedProviders(app, ADMIN)).toEqual(everything);
                expect(await servedProviders(app, MEMBER)).toEqual([OTHER_PROVIDER, MCP_PROVIDER]);
                expect(await servedProviders(app, CI_RUNNER)).toEqual([PROVIDER]);
            }),
        TEST_TIMEOUT_MS,
    );

    test.serial(
        "refuse callers without a grant, unidentified callers, Funnel and local processes",
        () =>
            withApp(async (app) => {
                const callers: Record<string, string>[] = [
                    STRANGER,
                    { "x-forwarded-for": "100.64.0.99" },
                    { ...ADMIN, "tailscale-funnel-request": "?1" },
                    {},
                ];
                for (const headers of callers) {
                    const paths = ["/v1/snapshot", "/v1/snapshot/stream", "/v1/usage", "/api/snapshot"];
                    for (const path of paths) {
                        const response = await get(app, path, headers);
                        expect(response.status).toBe(403);
                    }
                }
                const health = await get(app, "/v1/healthz", STRANGER);
                expect(health.status).toBe(200);
            }),
        TEST_TIMEOUT_MS,
    );

    test.serial(
        "keep management and other providers' credentials from members",
        () =>
            withApp(async (app) => {
                const credentials = await getCredentials(app, ADMIN);
                const idOf = (provider: string) => credentials.find((entry) => entry.provider === provider)!.id;

                const refresh = await post(app, `/v1/credential/${idOf(PROVIDER)}/refresh`, {
                    body: {},
                    headers: MEMBER,
                });
                expect(refresh.status).toBe(404);

                const credential = { key: "mine", type: "api_key" };
                const refused = await Promise.all([
                    post(app, `/v1/credential/${idOf(OTHER_PROVIDER)}/disable`, { body: {}, headers: MEMBER }),
                    post(app, "/v1/credential", { body: { credential, provider: OTHER_PROVIDER }, headers: MEMBER }),
                    post(app, "/api/login", { body: { provider: "mock-provider" }, headers: MEMBER }),
                    post(app, "/api/logout", { body: { provider: OTHER_PROVIDER }, headers: MEMBER }),
                    post(app, "/api/providers/disable", { body: { provider: OTHER_PROVIDER }, headers: MEMBER }),
                    get(app, "/v1/usage/clients", MEMBER),
                    get(app, "/v1/unknown", MEMBER),
                    get(app, "/api/usage", MEMBER),
                ]);
                expect(refused.map(({ status }) => status)).toEqual(refused.map(() => 403));
                expect(errorSchema.parse(await refused[0].json()).error).toContain("kid@example.com");
                expect(await servedProviders(app, MEMBER)).toEqual([OTHER_PROVIDER, MCP_PROVIDER]);

                const upload = await post(app, "/v1/credential", {
                    body: { credential, provider: "mistral" },
                    headers: ADMIN,
                });
                expect(upload.status).toBe(200);
                expect(await servedProviders(app, ADMIN)).toContain("mistral");
            }),
        TEST_TIMEOUT_MS,
    );

    test.serial(
        "leave a member's MCP login on the member's machine",
        () =>
            withApp(async (app) => {
                const credential = { access: "own", expires: Date.now() + 60_000, refresh: "own", type: "oauth" };
                const response = await post(app, "/v1/credential", {
                    body: { credential, provider: MCP_PROVIDER },
                    headers: MEMBER,
                });
                expect(response.status).toBe(200);

                const credentials = await getCredentials(app, ADMIN);
                const shared = credentials.filter(({ provider }) => provider === MCP_PROVIDER);
                expect(JSON.stringify(shared)).toContain("mcp-access");
                expect(JSON.stringify(shared)).not.toContain("own");
            }),
        TEST_TIMEOUT_MS,
    );

    test.serial(
        "are open to everyone without an ACL",
        () =>
            withApp(
                async (app) => {
                    expect(await servedProviders(app, {})).toHaveLength(4);
                    expect(await getWhoami(app, STRANGER)).toMatchObject({ admin: true });
                },
                { acl: undefined },
            ),
        TEST_TIMEOUT_MS,
    );
});

describe("limits", () => {
    test.serial(
        "withhold only the limited provider, and outlive a restart",
        () =>
            withApp(async (app) => {
                await reportTokens(app, LIMITED, TOKEN_LIMIT - 1);
                expect(await servedProviders(app, LIMITED)).toEqual([OTHER_PROVIDER, PROVIDER]);
                await reportTokens(app, LIMITED, -TOKEN_LIMIT);
                await reportTokens(app, LIMITED, 1);
                expect(await servedProviders(app, LIMITED)).toEqual([OTHER_PROVIDER]);
                expect(await getWhoami(app, LIMITED)).toMatchObject({
                    limits: [{ limit: TOKEN_LIMIT, used: TOKEN_LIMIT }],
                });

                await app.restart();
                expect(await servedProviders(app, LIMITED)).toEqual([OTHER_PROVIDER]);
                expect(await servedProviders(app, ADMIN)).toContain(PROVIDER);
            }),
        TEST_TIMEOUT_MS,
    );

    test.serial(
        "are shared by nodes with the same tags, so a new ephemeral node gets no new budget",
        () =>
            withApp(async (app) => {
                await reportTokens(app, CI_RUNNER, TOKEN_LIMIT);
                expect(await servedProviders(app, NEXT_CI_RUNNER)).toEqual([]);
                expect(await getWhoami(app, NEXT_CI_RUNNER)).toMatchObject({
                    caller: { id: "tag:ci", kind: "tagged", node: "ci-2.example.ts.net" },
                });
            }),
        TEST_TIMEOUT_MS,
    );

    test.serial(
        "reach open streams and conditional polls",
        () =>
            withApp(async (app) => {
                const stream = await fetch(new URL("/v1/snapshot/stream", app.baseUrl), {
                    headers: LIMITED,
                    signal: AbortSignal.timeout(STREAM_TIMEOUT_MS),
                });
                const frames = readFrames(stream);
                const first = await frames.next();
                expect(JSON.stringify(first.value)).toContain("first-key");
                expect(JSON.stringify(first.value)).not.toContain("mcp-access");
                const before = await get(app, "/v1/snapshot", LIMITED);
                const etag = before.headers.get("etag")!;
                const unchanged = await get(app, "/v1/snapshot", { ...LIMITED, "if-none-match": etag });
                expect(unchanged.status).toBe(200);
                const polled = await get(app, "/v1/snapshot?wait=1", { ...LIMITED, "if-none-match": etag });
                expect(polled.status).toBe(304);

                await reportTokens(app, LIMITED, TOKEN_LIMIT);
                const second = await frames.next();
                expect(second.value).toMatchObject({ kind: "snapshot" });
                expect(JSON.stringify(second.value)).not.toContain("first-key");
                const changed = await get(app, "/v1/snapshot?wait=1", { ...LIMITED, "if-none-match": etag });
                expect(changed.status).toBe(200);
                await frames.return(undefined);
            }),
        TEST_TIMEOUT_MS,
    );

    test.serial(
        "withdraw the provider from a connected omp client",
        () =>
            withApp(
                async (app) => {
                    const client = await connectOmpClient(app.baseUrl);
                    try {
                        expect(hasProvider(client, PROVIDER)).toBe(true);
                        await reportTokens(app, {}, TOKEN_LIMIT);
                        await waitForProvider(client, PROVIDER, "absent");
                        expect(hasProvider(client, OTHER_PROVIDER)).toBe(true);
                    } finally {
                        await client.close();
                    }
                },
                {
                    acl: validateAcl({
                        grants: [
                            {
                                dst: [`provider:${PROVIDER}`],
                                limits: [{ tokens: TOKEN_LIMIT, window: "5h" }],
                                src: ["local"],
                            },
                            { dst: [`provider:${OTHER_PROVIDER}`], src: ["local"] },
                        ],
                    }),
                },
            ),
        TEST_TIMEOUT_MS,
    );
});

test.serial(
    "records requests and usage per caller, and shows members only their own",
    () =>
        withApp(async (app) => {
            await reportTokens(app, CI_RUNNER, 10);
            await reportTokens(app, NEXT_CI_RUNNER, 20);
            await get(app, "/v1/snapshot", MEMBER);
            await get(app, "/v1/secret-in-path", STRANGER);

            const all = await getActivity(app, ADMIN);
            expect(all.usage).toEqual([{ caller: "tag:ci", requests: 2, tokens: 30 }]);
            expect(all.requests).toEqual([
                { caller: "stranger@example.net", node: null, path: "<unrouted>" },
                { caller: "kid@example.com", node: null, path: "/v1/snapshot" },
                { caller: "tag:ci", node: "ci-2.example.ts.net", path: "/v1/usage/observed" },
                { caller: "tag:ci", node: "ci-1.example.ts.net", path: "/v1/usage/observed" },
            ]);

            const own = await getActivity(app, MEMBER);
            expect(own.usage).toEqual([]);
            expect(own.requests.map(({ caller }) => caller)).toEqual(["kid@example.com"]);
            const database = Bun.file(join(getConfigRootDir(), "auth-broker.activity.db"));
            expect(await database.exists()).toBe(true);
        }),
    TEST_TIMEOUT_MS,
);

test.serial(
    "decodes a login that Tailscale had to encode",
    () =>
        withApp(async (app) => {
            const { caller } = await getWhoami(app, { "tailscale-user-login": "=?utf-8?q?zo=C3=AB=5Fx@example.com?=" });
            expect(caller?.id).toBe("zoë_x@example.com");
        }),
    TEST_TIMEOUT_MS,
);

test.serial("refuses an ACL it does not fully understand", async () => {
    const grant = { dst: ["provider:*"], src: ["*"] };
    const invalid = [
        { grants: [{ ...grant, limit: [{ tokens: 1, window: "1d" }] }] },
        { grants: [{ ...grant, src: ["group:missing"] }] },
        { grants: [{ ...grant, src: ["autogroup:member"] }] },
        { grants: [{ ...grant, dst: ["anthropic"] }] },
        { grants: [{ ...grant, dst: ["mcp:linear"] }] },
        { grants: [{ ...grant, dst: ["provider:*", "mcp:*"], limits: [{ tokens: 1, window: "1d" }] }] },
        { grants: [{ ...grant, limits: [{ window: "1d" }] }] },
        { grants: [{ ...grant, limits: [{ tokens: 1, window: "31d" }] }] },
        { grants: [grant], groups: { "group:a": ["group:b"] } },
        { groups: {} },
    ];
    const path = join(tmpdir(), `omp-auth-broker-acl-${process.pid}.json`);
    for (const acl of invalid) {
        await Bun.write(path, JSON.stringify({ acl }));
        expect(await loadSettings(path).catch(String)).toContain('Invalid settings key "acl.');
    }

    const limits = [{ costUsd: null, tokens: 1, window: "1d" }];
    await Bun.write(path, JSON.stringify({ acl: { grants: [{ ...grant, limits }] } }));
    const { acl } = await loadSettings(path);
    expect(acl?.grants).toHaveLength(1);
    await Bun.file(path).delete();
});

test.serial(
    "shows a member their limits and activity, without the vault",
    () =>
        withUi(
            async ({ app, page }) => {
                await reportTokens(app, LIMITED, TOKEN_LIMIT);
                await page.setExtraHTTPHeaders(LIMITED);
                await page.reload();
                await page.getByRole("heading", { name: "Your access" }).waitFor();
                await page.getByRole("row", { name: /1,000 \/ 1,000 Spent/ }).waitFor();
                await page.getByRole("cell", { name: "limited@example.com" }).first().waitFor();
                expect(await page.getByRole("heading", { name: "Accounts" }).count()).toBe(0);
            },
            {
                settings: {
                    acl: { ...ACL!, grants: [...ACL!.grants, { dst: ["broker:admin"], limits: [], src: ["local"] }] },
                    tailscaleSocket: tailscaled.socket,
                },
            },
        ),
    UI_TEST_TIMEOUT_MS,
);
