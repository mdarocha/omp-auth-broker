import { afterAll, beforeAll, expect, test } from "bun:test";
import { join } from "node:path";
import { loadSettings } from "../../broker/src/settings";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";
import { tmpdir } from "node:os";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";

const PROVIDER = "mock-provider";
const RESETS_AT = Date.UTC(2100, 0, 1);
const EMAILS = ["first@example.invalid", "second@example.invalid"];
const CLIENT_HOSTNAME = "private-laptop";

let app: TestApp;

function usageReport(email: string): UsageReport {
    return {
        fetchedAt: Date.now(),
        limits: [
            {
                amount: { limit: 300, unit: "tokens", used: 100 },
                id: "5h",
                label: "5 Hour Limit",
                scope: { provider: PROVIDER },
                status: "ok",
                window: { id: "5h", label: "5 Hour", resetsAt: RESETS_AT },
            },
        ],
        metadata: { email },
        provider: PROVIDER,
    };
}

async function postToBroker(path: string, body: unknown): Promise<void> {
    const response = await fetch(new URL(path, app.baseUrl), {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
    });
    expect(response.status).toBe(200);
}

function observedUsage(installId: string) {
    return {
        entries: [
            {
                at: Date.now(),
                cacheReadTokens: 3,
                cacheWriteTokens: 4,
                costUsd: 0.5,
                inputTokens: 1,
                model: "mock-large",
                outputTokens: 2,
                provider: PROVIDER,
                requests: 5,
            },
        ],
        hostname: CLIENT_HOSTNAME,
        installId,
    };
}

beforeAll(async () => {
    app = await startTestApp({
        authStorageOptions: {
            usageProviderResolver: (provider) =>
                provider === PROVIDER
                    ? { fetchUsage: async ({ credential }) => usageReport(credential.email!), id: provider }
                    : undefined,
        },
        settings: { usageApi: { address: "127.0.0.1", port: 0 } },
    });
    for (const email of EMAILS) {
        const tokens = { access: `access-${email}`, expires: Date.now() + 60 * 60_000, refresh: `refresh-${email}` };
        await postToBroker("/v1/credential", { credential: { ...tokens, email, type: "oauth" }, provider: PROVIDER });
    }
    await postToBroker("/v1/usage/observed", observedUsage("install-a"));
    await postToBroker("/v1/usage/observed", observedUsage("install-b"));
});

afterAll(() => app.close());

function request(path: string, init?: RequestInit): Promise<Response> {
    return fetch(new URL(path, app.usageUrl), init);
}

test("summarizes limits without credentials or identities", async () => {
    const response = await request("/usage");
    expect(response.status).toBe(200);
    const text = await response.text();
    for (const secret of [...EMAILS, "access-", "refresh-", CLIENT_HOSTNAME, "install-"]) {
        expect(text).not.toContain(secret);
    }

    const { last30Days, limits } = JSON.parse(text);
    expect(last30Days).toEqual({ [PROVIDER]: { costUsd: 1, requests: 10, tokens: 20 } });
    expect(limits).toHaveLength(2);
    expect(limits[0]).toEqual({
        account: expect.stringMatching(/^[0-9a-f]{8}$/),
        label: "5 Hour Limit",
        limit: 300,
        provider: PROVIDER,
        remaining: null,
        resetsAt: "2100-01-01T00:00:00.000Z",
        status: "ok",
        unit: "tokens",
        used: 100,
        usedPercent: 33.3,
        window: "5h",
    });
    expect(limits[0].account).not.toBe(limits[1].account);
});

test("returns the SVG icon of each provider it names", async () => {
    const usage = observedUsage("install-c");
    await postToBroker("/v1/usage/observed", { ...usage, entries: [{ ...usage.entries[0], provider: "anthropic" }] });

    const response = await request("/usage");
    const { providers } = await response.json();
    expect(Object.keys(providers).toSorted()).toEqual(["anthropic", PROVIDER]);
    expect(providers.anthropic.icon).toMatch(/^<svg [^>]*fill="currentColor"[\s\S]*<\/svg>$/);
    expect(providers[PROVIDER]).toEqual({ icon: null });
});

test.each(["/", "/v1/snapshot", "/v1/usage", "/api/snapshot", "/api/providers", "/usage/"])(
    "does not serve %s",
    async (path) => {
        const response = await request(path);
        expect(response.status).toBe(404);
    },
);

test("refuses writes and foreign Host headers", async () => {
    const write = await request("/usage", { method: "POST" });
    expect(write.status).toBe(405);

    const rebound = await request("/usage", { headers: { host: "attacker.example" } });
    expect(rebound.status).toBe(421);
});

async function load(settings: unknown): Promise<unknown> {
    const path = join(tmpdir(), `omp-auth-broker-settings-${crypto.randomUUID()}.json`);
    await Bun.write(path, JSON.stringify(settings));
    try {
        return await loadSettings(path).catch(String);
    } finally {
        await Bun.file(path).delete();
    }
}

test.each(["0.0.0.0", "::", "8.8.8.8", "100.64.0.1", "2001:db8::1", "router.lan", ""])(
    "refuses to listen on %p",
    async (address) => {
        expect(await load({ usageApi: { address } })).toContain("usageApi.address");
    },
);

test.each(["10.0.0.1", "172.16.0.1", "192.168.1.1", "fd00::1"])("accepts the private address %s", async (address) => {
    expect(await load({ usageApi: { address } })).toEqual({ port: 8765, usageApi: { address, port: 8766 } });
});
