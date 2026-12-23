import { afterEach, beforeEach, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { UI_TEST_TIMEOUT_MS, withUi } from "./browser";
import { createHash } from "node:crypto";
import { join } from "node:path";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";
import { tmpdir } from "node:os";

const KEY = "sk-or-test-inference";
const SECOND_KEY = "sk-or-test-second";
const MANAGEMENT_KEY = "sk-or-test-management";
const RESETS_AT = "2100-01-01T00:00:00.000Z";
const PAGE_SIZE = 2;

type Json = Record<string, unknown>;

let directory: string;
let app: TestApp | undefined;
/** Response body or error status by `path@key`. Anything missing is refused with 403. */
let api: Map<string, unknown>;
let requests: string[];

function hashKey(key: string): string {
    return createHash("sha256").update(key).digest("hex");
}

function budget(scope: string, fields: Json = {}): Json {
    return {
        budget_id: null,
        guardrail_id: null,
        limit_usd: 50,
        remaining_usd: 20,
        reset_interval: "monthly",
        resets_at: RESETS_AT,
        scope,
        spend_usd: 30,
        ...fields,
    };
}

function currentKey(fields: Json = {}): Json {
    return {
        budgets: [],
        creator_user_id: "user_private",
        is_management_key: false,
        organization_id: null,
        workspace_id: "ws-research",
        ...fields,
    };
}

function listedKey(name: string, fields: Json = {}): Json {
    return {
        byok_usage: 100,
        byok_usage_daily: 100,
        byok_usage_monthly: 100,
        byok_usage_weekly: 100,
        disabled: false,
        expires_at: null,
        hash: hashKey(name),
        limit: null,
        limit_remaining: null,
        limit_reset: null,
        name,
        usage: 40,
        usage_daily: 1,
        usage_monthly: 10,
        usage_weekly: 5,
        ...fields,
    };
}

function answer(url: URL, key: string): Response {
    const workspace = url.searchParams.get("workspace_id");
    const path = url.pathname.replace("/api/v1", "") + (workspace ? `?${workspace}` : "");
    requests.push(`${path}@${key}`);
    const body = api.get(`${path}@${key}`) ?? 403;
    if (typeof body === "number") {
        return Response.json({ error: { message: "refused" } }, { status: body });
    }
    if (Array.isArray(body)) {
        const offset = Number(url.searchParams.get("offset"));
        return Response.json({ data: body.slice(offset, offset + PAGE_SIZE) });
    }
    return Response.json(path.endsWith("/budgets") ? body : { data: body });
}

const mockFetch = Object.assign(
    async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input);
        expect(url.origin).toBe("https://openrouter.ai");
        return answer(url, new Headers(init?.headers).get("authorization")!.replace("Bearer ", ""));
    },
    { preconnect: () => {} },
);

async function start(options: { management?: boolean } = {}): Promise<TestApp> {
    const managementKeyFile = join(directory, "management-key");
    await Bun.write(managementKeyFile, `${MANAGEMENT_KEY}\n`);
    app = await startTestApp({
        authStorageOptions: { usageFetch: mockFetch },
        settings: {
            usageApi: { address: "127.0.0.1", port: 0 },
            ...(options.management ? { openRouter: { managementKeyFile } } : {}),
        },
    });
    await connect(app, KEY);
    return app;
}

async function connect({ baseUrl }: Pick<TestApp, "baseUrl">, key: string): Promise<void> {
    const response = await fetch(new URL("/v1/credential", baseUrl), {
        body: JSON.stringify({ credential: { key, type: "api_key" }, provider: "openrouter" }),
        headers: { "content-type": "application/json" },
        method: "POST",
    });
    expect(response.status).toBe(200);
}

interface LanLimit {
    label: string;
    [field: string]: unknown;
}

async function readUsage(): Promise<{ limits: LanLimit[]; text: string }> {
    const response = await fetch(new URL("/usage", app!.usageUrl));
    expect(response.status).toBe(200);
    const text = await response.text();
    return { limits: JSON.parse(text).limits, text };
}

/** Two workspaces, one of them with more keys than fit on a page. */
function mockWorkspaces(): void {
    api.set(`/key@${MANAGEMENT_KEY}`, currentKey({ is_management_key: true, workspace_id: null }));
    api.set(`/workspaces@${MANAGEMENT_KEY}`, [
        { id: "ws-research", name: "Research" },
        { id: "ws-home", name: "Home" },
        { id: "ws-empty", name: "Empty" },
    ]);
    api.set(`/workspaces/ws-research/budgets@${MANAGEMENT_KEY}`, {
        data: [{ id: "budget-research", limit_usd: 50, reset_interval: "monthly" }],
        include_byok_in_budgets: false,
    });
    api.set(`/workspaces/ws-home/budgets@${MANAGEMENT_KEY}`, {
        data: [
            { id: "budget-home-week", limit_usd: 400, reset_interval: "weekly" },
            { id: "budget-home-total", limit_usd: 500, reset_interval: null },
        ],
        include_byok_in_budgets: true,
    });
    api.set(`/workspaces/ws-empty/budgets@${MANAGEMENT_KEY}`, { data: [] });
    api.set(`/keys?ws-research@${MANAGEMENT_KEY}`, [
        listedKey("laptop", { hash: hashKey(KEY), limit: 25, limit_remaining: 24, limit_reset: "daily" }),
    ]);
    api.set(`/keys?ws-home@${MANAGEMENT_KEY}`, [
        listedKey("assistant", { limit: 10, limit_remaining: 0, limit_reset: "weekly" }),
        listedKey("retired", { disabled: true, limit: 10, limit_remaining: 5 }),
        listedKey("expired", { expires_at: "2020-01-01T00:00:00Z", limit: 10, limit_remaining: 5 }),
    ]);
    api.set(`/keys?ws-empty@${MANAGEMENT_KEY}`, []);
}

beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), "omp-auth-broker-openrouter-"));
    requests = [];
    api = new Map<string, unknown>([
        [
            `/key@${KEY}`,
            currentKey({
                budgets: [
                    budget("member", {
                        guardrail_id: "guardrail-1",
                        limit_usd: 10,
                        remaining_usd: 0.5,
                        spend_usd: 9.5,
                    }),
                    budget("workspace", { budget_id: "budget-research" }),
                    budget("key_limit", {
                        limit_usd: 25,
                        remaining_usd: 22,
                        reset_interval: null,
                        resets_at: null,
                        spend_usd: 3,
                    }),
                ],
            }),
        ],
        [`/credits@${KEY}`, { total_credits: 100.1, total_usage: 87.6 }],
    ]);
});

afterEach(async () => {
    await app?.close();
    app = undefined;
    await rm(directory, { force: true, recursive: true });
});

test("a connected key reports credits and the budgets enforced on it", async () => {
    await start();
    const { limits, text } = await readUsage();

    const account = expect.stringMatching(/^[0-9a-f]{8}$/);
    const common = { account, provider: "openrouter", unit: "usd" };
    const monthly = { resetsAt: RESETS_AT, window: "monthly" };
    const none = { resetsAt: null, window: null };
    expect(limits).toEqual([
        {
            ...common,
            ...none,
            label: "Credits",
            limit: null,
            remaining: 12.5,
            status: "ok",
            used: null,
            usedPercent: null,
        },
        {
            ...common,
            ...monthly,
            label: "Member budget (ws-resea)",
            limit: 10,
            remaining: 0.5,
            status: "warning",
            used: 9.5,
            usedPercent: 95,
        },
        {
            ...common,
            ...monthly,
            label: "Workspace budget (ws-resea)",
            limit: 50,
            remaining: 20,
            status: "ok",
            used: 30,
            usedPercent: 60,
        },
        {
            ...common,
            ...none,
            label: "Key limit (ws-resea)",
            limit: 25,
            remaining: 22,
            status: "ok",
            used: 3,
            usedPercent: 12,
        },
    ]);
    expect(text).not.toContain("user_private");
    expect(text).not.toContain("sk-or-");
});

test("a management key adds every workspace's budgets and key limits", async () => {
    mockWorkspaces();
    await start({ management: true });
    const { limits, text } = await readUsage();

    const summary = Object.fromEntries(
        limits.map(({ label, limit, status, used, window }) => [`${label} ${String(window)}`, [used, limit, status]]),
    );
    expect(summary).toEqual({
        "Credits null": [null, null, "ok"],
        // Spend of all three keys, BYOK included, counts even though two of them are unusable.
        "Key limit (Home / assistant) weekly": [10, 10, "exhausted"],
        "Key limit (Research / laptop) null": [3, 25, "ok"],
        "Member budget (Research) monthly": [9.5, 10, "warning"],
        "Workspace budget (Home) null": [420, 500, "ok"],
        "Workspace budget (Home) weekly": [315, 400, "ok"],
        // The connected key's own report says 30; the sum over listed keys would be 10.
        "Workspace budget (Research) monthly": [30, 50, "ok"],
    });

    const weekly = limits.find(({ label, window }) => label === "Workspace budget (Home)" && window === "weekly");
    const reset = new Date(String(weekly?.resetsAt));
    expect(reset.getUTCDay()).toBe(1);
    expect(reset.getTime() - Date.now()).toBeWithin(0, 7 * 24 * 60 * 60_000 + 1);
    expect(text).not.toContain("sk-or-");
});

test("the management key stays out of the vault and of the reports clients read", async () => {
    mockWorkspaces();
    const { baseUrl } = await start({ management: true });
    for (const path of ["/v1/usage", "/v1/snapshot", "/api/snapshot", "/api/usage"]) {
        const response = await fetch(new URL(path, baseUrl));
        expect(await response.text()).not.toContain(MANAGEMENT_KEY);
    }
});

test("two keys of one account share its credits and keep their own limits", async () => {
    const limit = { limit_usd: 5, remaining_usd: 4, reset_interval: "daily", spend_usd: 1 };
    api.set(
        `/key@${SECOND_KEY}`,
        currentKey({ budgets: [budget("key_limit", limit)], workspace_id: "home-workspace" }),
    );
    api.set(`/credits@${SECOND_KEY}`, { total_credits: 100.1, total_usage: 87.6 });
    await connect(await start(), SECOND_KEY);

    const { limits } = await readUsage();
    expect(limits.map(({ label }) => label).toSorted()).toEqual([
        "Credits",
        "Key limit (home-wor)",
        "Key limit (ws-resea)",
        "Member budget (ws-resea)",
        "Workspace budget (ws-resea)",
    ]);
});

test("an organization member's key falls back to the management key for credits", async () => {
    mockWorkspaces();
    api.set(`/credits@${KEY}`, 403);
    api.set(`/credits@${MANAGEMENT_KEY}`, { grant_credits: 5, grant_usage: 5, total_credits: 9, total_usage: 2 });
    await start({ management: true });

    const { limits } = await readUsage();
    const balances = limits.slice(0, 2).map(({ label, remaining, status }) => [label, remaining, status]);
    expect(balances).toEqual([
        ["Credits", 7, "ok"],
        ["Credit grants", 0, "exhausted"],
    ]);
});

test.each([
    ["is revoked", () => api.set(`/key@${MANAGEMENT_KEY}`, 401)],
    ["is an ordinary key", () => api.set(`/key@${MANAGEMENT_KEY}`, currentKey())],
    [
        "belongs to another account",
        () => api.set(`/key@${MANAGEMENT_KEY}`, currentKey({ creator_user_id: "user_other", is_management_key: true })),
    ],
    ["may not list workspaces", () => api.set(`/workspaces@${MANAGEMENT_KEY}`, 403)],
])("the connected key is still reported when the management key %s", async (_, change) => {
    mockWorkspaces();
    change();
    await start({ management: true });

    const { limits } = await readUsage();
    expect(limits).toHaveLength(4);
    expect(requests.some((request) => request.startsWith("/keys"))).toBe(false);
});

test("a workspace whose keys are unreadable is left out instead of shown as unspent", async () => {
    mockWorkspaces();
    api.set(`/keys?ws-home@${MANAGEMENT_KEY}`, 403);
    await start({ management: true });

    const { text } = await readUsage();
    expect(text).toContain("Workspace budget (Research)");
    expect(text).not.toContain("(Home)");
});

test("a missing or empty management key file stops the start", async () => {
    const managementKeyFile = join(directory, "empty");
    await Bun.write(managementKeyFile, "\n");
    expect(startTestApp({ settings: { openRouter: { managementKeyFile } } })).rejects.toThrow("is empty");
    expect(
        startTestApp({ settings: { openRouter: { managementKeyFile: join(directory, "missing") } } }),
    ).rejects.toThrow("ENOENT");
});

test(
    "the UI shows the remaining credits and the budgets",
    () =>
        withUi(
            async ({ app: uiApp, page }) => {
                await connect(uiApp, KEY);
                await page.reload();
                await page.getByRole("row", { name: /Credits \$12\.50 left/ }).waitFor();
                await page.getByRole("row", { name: /Workspace budget \(ws-resea\).*\$30\.00 \/ \$50\.00/ }).waitFor();
            },
            { authStorageOptions: { usageFetch: mockFetch } },
        ),
    UI_TEST_TIMEOUT_MS,
);
