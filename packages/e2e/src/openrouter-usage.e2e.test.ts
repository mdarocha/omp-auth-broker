import { afterAll, beforeAll, beforeEach, expect, test } from "bun:test";
import { chooseProvider, UI_TEST_TIMEOUT_MS, withUi } from "./browser";
import type { StartTestAppOptions, TestApp } from "./fixture";
import type { Page } from "@playwright/test";
import { startTestApp } from "./fixture";

const RESEARCH_KEY = "sk-or-v1-aaa-research-workspace-key-111";
const HOME_KEY = "sk-or-v1-bbb-home-workspace-key-222";
const RESETS_AT = "2100-01-01T00:00:00.000Z";
const OPTIONS: StartTestAppOptions = { settings: { usageApi: { address: "127.0.0.1", port: 0 } } };

type Json = Record<string, unknown>;

interface MockKey {
    budgets: Json[] | number;
    credits: Json | number;
}

const realFetch = globalThis.fetch;
let keys: Record<string, MockKey>;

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

function reply(body: unknown): Response {
    return typeof body === "number" ? new Response("refused", { status: body }) : Response.json({ data: body });
}

function mockOpenRouter(path: string, key: string): Response {
    const mock = keys[key];
    if (!mock) {
        return reply(401);
    }
    if (path === "/api/v1/credits") {
        return reply(mock.credits);
    }
    // Pasted keys are validated against `/auth/key`.
    expect(["/api/v1/key", "/api/v1/auth/key"]).toContain(path);
    return reply(typeof mock.budgets === "number" ? mock.budgets : { budgets: mock.budgets });
}

// The broker runs in this process, so this covers its login and its usage requests.
beforeAll(() => {
    const mockFetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
        const url = new URL(input instanceof Request ? input.url : input);
        if (url.origin !== "https://openrouter.ai") {
            return realFetch(input, init);
        }
        const authorization = new Headers(init?.headers).get("authorization") ?? "";
        return mockOpenRouter(url.pathname, authorization.replace("Bearer ", ""));
    };
    globalThis.fetch = Object.assign(mockFetch, { preconnect: realFetch.preconnect });
});

afterAll(() => {
    globalThis.fetch = realFetch;
});

beforeEach(() => {
    keys = {
        [HOME_KEY]: {
            budgets: [
                budget("workspace", { budget_id: "home", reset_interval: "daily", spend_usd: 50, remaining_usd: 0 }),
            ],
            credits: { total_credits: 5, total_usage: 1 },
        },
        [RESEARCH_KEY]: {
            budgets: [
                budget("member", { guardrail_id: "guardrail", limit_usd: 10, remaining_usd: 0.5, spend_usd: 9.5 }),
                budget("workspace", { budget_id: "month" }),
                budget("workspace", {
                    budget_id: "total",
                    limit_usd: 90,
                    remaining_usd: 60,
                    reset_interval: null,
                    resets_at: null,
                }),
                budget("key_limit", {
                    limit_usd: 25,
                    remaining_usd: 22,
                    reset_interval: null,
                    resets_at: null,
                    spend_usd: 3,
                }),
            ],
            credits: { total_credits: 100.1, total_usage: 87.6 },
        },
    };
});

async function withApp(run: (app: TestApp) => Promise<void>): Promise<void> {
    const app = await startTestApp(OPTIONS);
    try {
        await run(app);
    } finally {
        await app.close();
    }
}

function postJson(url: URL, body: unknown): Promise<Response> {
    return fetch(url, {
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
        method: "POST",
    });
}

async function connect({ baseUrl }: TestApp, key: string): Promise<void> {
    const response = await postJson(new URL("/v1/credential", baseUrl), {
        credential: { key, type: "api_key" },
        provider: "openrouter",
    });
    expect(response.status).toBe(200);
}

interface LanLimit {
    account: string;
    label: string;
    remaining: number;
    [field: string]: unknown;
}

async function readUsage({ usageUrl }: TestApp): Promise<{ limits: LanLimit[]; text: string }> {
    const response = await fetch(new URL("/usage", usageUrl));
    expect(response.status).toBe(200);
    const text = await response.text();
    return { limits: JSON.parse(text).limits, text };
}

test("a key reports its credits and every budget enforced on it", () =>
    withApp(async (app) => {
        await connect(app, RESEARCH_KEY);
        const { limits, text } = await readUsage(app);

        const common = { account: expect.stringMatching(/^[0-9a-f]{8}$/), provider: "openrouter", unit: "usd" };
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
                label: "Member budget",
                limit: 10,
                remaining: 0.5,
                status: "warning",
                used: 9.5,
                usedPercent: 95,
            },
            {
                ...common,
                ...monthly,
                label: "Workspace budget",
                limit: 50,
                remaining: 20,
                status: "ok",
                used: 30,
                usedPercent: 60,
            },
            {
                ...common,
                ...none,
                label: "Workspace budget",
                limit: 90,
                remaining: 60,
                status: "ok",
                used: 30,
                usedPercent: 33.3,
            },
            {
                ...common,
                ...none,
                label: "Key limit",
                limit: 25,
                remaining: 22,
                status: "ok",
                used: 3,
                usedPercent: 12,
            },
        ]);
        expect(text).not.toContain("sk-or-");
    }));

test("each key reports for itself", () =>
    withApp(async (app) => {
        await connect(app, RESEARCH_KEY);
        await connect(app, HOME_KEY);

        const { limits } = await readUsage(app);
        const accounts = Map.groupBy(limits, ({ account }) => account);
        const summary = [...accounts.values()].map((own) => own.map(({ label, remaining }) => [label, remaining]));
        expect(summary.toSorted((left, right) => left.length - right.length)).toEqual([
            [
                ["Credits", 4],
                ["Workspace budget", 0],
            ],
            [
                ["Credits", 12.5],
                ["Member budget", 0.5],
                ["Workspace budget", 20],
                ["Workspace budget", 60],
                ["Key limit", 22],
            ],
        ]);
    }));

test("a key that may not read credits still reports its budgets", () =>
    withApp(async (app) => {
        keys[HOME_KEY].credits = 403;
        await connect(app, HOME_KEY);

        const { limits } = await readUsage(app);
        expect(limits.map(({ label }) => label)).toEqual(["Workspace budget"]);
    }));

test("a revoked key does not hide the other one", () =>
    withApp(async (app) => {
        keys[HOME_KEY].budgets = 401;
        await connect(app, HOME_KEY);
        await connect(app, RESEARCH_KEY);

        const { limits } = await readUsage(app);
        expect(new Set(limits.map(({ account }) => account)).size).toBe(1);
        expect(limits[0].remaining).toBe(12.5);
    }));

test("removing an account that is not in the vault is refused", () =>
    withApp(async (app) => {
        await connect(app, HOME_KEY);
        const response = await postJson(new URL("/api/logout", app.baseUrl), { id: 12_345, provider: "openrouter" });
        expect(response.status).toBe(404);
        const { limits } = await readUsage(app);
        expect(limits).toHaveLength(2);
    }));

async function pasteKey(page: Page, key: string): Promise<void> {
    await chooseProvider(page, "OpenRouter");
    await page.getByLabel("API key").fill(key);
    await page.getByRole("button", { name: "Send key" }).click();
}

test(
    "keys are added, shown and removed one by one in the UI",
    () =>
        withUi(async ({ page }) => {
            const accounts = page.getByRole("region", { name: "Accounts" });
            const usage = page.getByRole("region", { name: "Usage" });
            const research = /sk-or-v1-aaa\.\.\.111/;
            const home = /sk-or-v1-bbb\.\.\.222/;

            await pasteKey(page, RESEARCH_KEY);
            await accounts.getByRole("row", { name: research }).waitFor();
            await page.getByRole("button", { name: "Dismiss authorization panel" }).click();
            await pasteKey(page, HOME_KEY);
            await accounts.getByRole("row", { name: home }).waitFor();
            await accounts.getByRole("row", { name: research }).waitFor();

            await usage.getByRole("row", { name: /aaa\.\.\.111 Credits \$12\.50 left/ }).waitFor();
            await usage.getByRole("row", { name: /bbb\.\.\.222 Credits \$4\.00 left/ }).waitFor();
            await usage.getByRole("row", { name: /bbb\.\.\.222 Workspace budget.*\$50\.00 \/ \$50\.00/ }).waitFor();

            const question = page.waitForEvent("dialog").then(async (dialog) => {
                await dialog.accept();
                return dialog.message();
            });
            await accounts.getByRole("row", { name: home }).getByRole("button", { name: "Remove" }).click();
            expect(await question).toBe("Remove openrouter account sk-or-v1-bbb...222 from the shared vault?");
            await accounts.getByRole("row", { name: home }).waitFor({ state: "detached" });
            await accounts.getByRole("row", { name: research }).waitFor();
        }, OPTIONS),
    UI_TEST_TIMEOUT_MS,
);

test(
    "a rejected key is not stored",
    () =>
        withUi(async ({ page }) => {
            await pasteKey(page, "sk-or-v1-unknown-key-that-was-revoked");
            await page.getByRole("alert").filter({ hasText: "Login failed:" }).waitFor();
            await page.getByRole("heading", { name: "Connect your first provider" }).waitFor();
        }, OPTIONS),
    UI_TEST_TIMEOUT_MS,
);
