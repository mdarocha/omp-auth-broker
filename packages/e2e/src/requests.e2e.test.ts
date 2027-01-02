import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { IsolatedTestEnvironment, TestApp } from "./fixture";
import { mkdir, rm } from "node:fs/promises";
import { UI_TEST_TIMEOUT_MS, withUi } from "./browser";
import type { ActivityLog } from "../../broker/src/activity";
import { Database } from "bun:sqlite";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import { isolateTestEnvironment } from "./fixture";
import { join } from "node:path";
import { openActivityLog } from "../../broker/src/activity";

const ALICE = { id: "alice@example.com", kind: "user" } as const;
const BOB = { id: "bob@example.com", kind: "user" } as const;
const SMALL_DATABASE_BYTES = 256 * 1024;

function request(path: string, status = 200, durationMs = 1) {
    return { durationMs, method: "GET", path, status };
}

function modelCall(model: string, outputTokens: number) {
    return {
        at: 0,
        cacheReadTokens: 5,
        cacheWriteTokens: 0,
        costUsd: 0.25,
        inputTokens: 10,
        model,
        outputTokens,
        provider: "anthropic",
        requests: 1,
    };
}

function databasePath(): string {
    return join(getConfigRootDir(), "auth-broker.activity.db");
}

describe("activity log", () => {
    let environment: IsolatedTestEnvironment;
    let log: ActivityLog;

    beforeEach(async () => {
        environment = await isolateTestEnvironment();
        log = await openActivityLog();
    });

    afterEach(async () => {
        log.close();
        await rm(environment.configDir, { force: true, recursive: true });
        environment.restore();
    });

    function find(query: string, caller?: string) {
        const { requests, total } = log.findRequests(new URLSearchParams(query), caller);
        return { paths: requests.map(({ path }) => path), total };
    }

    test("folds repeated requests, keeps the latest 20 groups, and adds up their usage", () => {
        for (let index = 0; index < 25; index += 1) {
            log.recordRequest(ALICE, request(`/path/${index}`));
        }
        for (const outputTokens of [1, 2]) {
            const id = log.recordRequest(ALICE, request("/v1/messages"));
            log.recordModelCall(id!, modelCall("claude", outputTokens), 1234);
            log.recordRequest(BOB, request("/v1/messages", 403));
        }
        log.recordRequest(ALICE, request("/api/usage"));
        log.recordRequest(ALICE, request("/api/snapshot"));

        const recent = log.recentRequests();
        expect(recent).toHaveLength(20);
        expect(recent.slice(0, 4)).toMatchObject([
            { count: 2, path: "/api/*" },
            { caller: BOB.id, count: 2, model: null, path: "/v1/messages", status: 403 },
            { costUsd: 0.5, count: 2, durationMs: 1234, inputTokens: 30, model: "claude", outputTokens: 3 },
            { count: 1, path: "/path/24" },
        ]);
    });

    test("searches, filters, sorts and pages", () => {
        log.recordRequest(ALICE, request("/slow", 200, 900));
        log.recordRequest(BOB, request("/refused", 403, 5));
        const id = log.recordRequest(ALICE, request("/v1/messages", 200, 50));
        log.recordModelCall(id!, modelCall("claude", 7), 60);

        expect(find("").paths).toEqual(["/v1/messages", "/refused", "/slow"]);
        expect(find("search=CLAUDE").paths).toEqual(["/v1/messages"]);
        expect(find("search=get /slow").paths).toEqual(["/slow"]);
        expect(find("search=%25").paths).toEqual([]);
        expect(find("status=4").paths).toEqual(["/refused"]);
        expect(find("model=claude&path=/v1/messages&caller=alice@example.com&hours=1").total).toBe(1);
        expect(find("sort=duration").paths).toEqual(["/slow", "/v1/messages", "/refused"]);
        expect(find("sort=duration&order=asc").paths).toEqual(["/refused", "/v1/messages", "/slow"]);
        expect(find("sort=output&order=asc").paths[0]).toBe("/v1/messages");
        expect(find("size=2&page=2")).toEqual({ paths: ["/slow"], total: 3 });
        expect(find("sort=nonsense&page=-1&size=x").paths).toEqual(["/v1/messages", "/refused", "/slow"]);
        expect(log.requestFacets()).toEqual({
            callers: [ALICE.id, BOB.id],
            models: ["claude"],
            paths: ["/refused", "/slow", "/v1/messages"],
        });
    });

    test("does not let a filter widen what a caller may see", () => {
        log.recordRequest(ALICE, request("/private"));
        log.recordRequest(BOB, request("/own"));

        expect(find(`caller=${ALICE.id}`, BOB.id)).toEqual({ paths: ["/own"], total: 1 });
        expect(log.requestFacets(BOB.id)).toEqual({ callers: [BOB.id], models: [], paths: ["/own"] });
        expect(log.recentRequests("")).toEqual([]);
    });

    test("counts nodes with the same tags as one client, and a user's devices separately", () => {
        for (const node of ["runner-1.example.ts.net", "runner-2.example.ts.net"]) {
            log.recordUsage({ id: "tag:ci", kind: "tagged", node, tags: ["tag:ci"] }, [modelCall("claude", 10)]);
        }
        log.recordUsage({ ...ALICE, node: "desktop.example.ts.net" }, [modelCall("claude", 5)]);
        log.recordUsage({ ...ALICE, node: "laptop.example.ts.net" }, [modelCall("claude", 1)]);

        expect(log.usageByCaller()).toMatchObject([
            { caller: "tag:ci", node: null, requests: 2, tokens: 50 },
            { caller: ALICE.id, node: "desktop.example.ts.net", requests: 1, tokens: 20 },
            { caller: ALICE.id, node: "laptop.example.ts.net", requests: 1, tokens: 16 },
        ]);
    });

    test("adds up the tokens of each provider per day, most used provider first", () => {
        const openai = { ...modelCall("gpt", 1), provider: "openai" };
        log.recordUsage(ALICE, [modelCall("claude", 5), modelCall("claude-haiku", 10), openai]);
        log.recordUsage(BOB, [openai, openai]);
        const old = new Database(databasePath());
        old.run("UPDATE usage SET at = at - 2 * 86400000 WHERE model = 'claude-haiku'");
        old.run("UPDATE usage SET at = at - 31 * 86400000 WHERE caller = ? AND model = 'gpt'", [ALICE.id]);
        old.close();

        const { days, providers } = log.dailyUsage();
        expect(days).toHaveLength(30);
        expect(days.toSorted()).toEqual(days);
        expect(providers.map(({ id, tokens }) => [id, tokens.length, tokens.slice(-3)])).toEqual([
            ["anthropic", 30, [25, 0, 20]],
            ["openai", 30, [0, 0, 32]],
        ]);
        expect(log.dailyUsage(ALICE.id).providers.map(({ id }) => id)).toEqual(["anthropic"]);
        expect(log.dailyUsage("").providers).toEqual([]);
    });

    test("drops the oldest requests only once the database is too big, and never usage in its window", async () => {
        log.recordUsage(ALICE, [modelCall("claude", 1)]);
        for (let index = 0; index < 10_000; index += 1) {
            log.recordRequest(ALICE, request(`/path/${index}`));
        }
        log.close();
        log = await openActivityLog();
        expect(find("").total).toBe(10_000);
        log.close();
        const { size } = Bun.file(databasePath());

        log = await openActivityLog(SMALL_DATABASE_BYTES);
        const { paths, total } = find("");
        expect(total).toBeGreaterThan(1000);
        expect(total).toBeLessThan(10_000);
        expect(paths[0]).toBe("/path/9999");
        expect(log.usageByCaller()).toMatchObject([{ caller: ALICE.id, tokens: 16 }]);
        expect(Bun.file(databasePath()).size).toBeLessThanOrEqual(SMALL_DATABASE_BYTES);
        expect(size).toBeGreaterThan(SMALL_DATABASE_BYTES);
    });

    test("keeps the requests and usage of a database from before model calls were recorded", async () => {
        log.close();
        await rm(environment.configDir, { force: true, recursive: true });
        await mkdir(getConfigRootDir(), { recursive: true });
        const old = new Database(databasePath(), { create: true });
        old.run(`
            CREATE TABLE requests (
                at INTEGER NOT NULL, caller TEXT NOT NULL, node TEXT, method TEXT NOT NULL, path TEXT NOT NULL,
                status INTEGER NOT NULL, duration_ms INTEGER NOT NULL
            );
            CREATE INDEX requests_at ON requests (at);
            CREATE INDEX requests_caller ON requests (caller, at);
            CREATE TABLE usage (
                at INTEGER NOT NULL, caller TEXT NOT NULL, node TEXT, provider TEXT NOT NULL, model TEXT NOT NULL,
                requests INTEGER NOT NULL, tokens INTEGER NOT NULL, cost_usd REAL NOT NULL
            );
            INSERT INTO requests VALUES (1, 'local', NULL, 'GET', '/first', 200, 3), (2, 'local', NULL, 'GET', '/second', 200, 4);
            INSERT INTO usage VALUES (${Date.now()}, 'local', NULL, 'anthropic', 'claude', 1, 42, 0.5);
        `);
        old.close();

        log = await openActivityLog();
        log.recordRequest(ALICE, request("/third"));
        expect(find("").paths).toEqual(["/third", "/second", "/first"]);
        expect(log.usageByCaller()).toMatchObject([{ caller: "local", tokens: 42 }]);
    });
});

async function sendRequests(app: TestApp, path: string, count: number): Promise<void> {
    for (let index = 0; index < count; index += 1) {
        const response = await fetch(new URL(path, app.baseUrl));
        await response.body?.cancel();
    }
}

test.serial(
    "moves between the overview and the requests page without reloading, with browser history",
    () =>
        withUi(async ({ app, page }) => {
            const overview = page.getByRole("heading", { name: "Recent requests" });
            const requests = page.getByRole("heading", { exact: true, name: "Requests" });
            const back = page.getByRole("link", { name: "Back to overview" });
            await sendRequests(app, "/v1/usage", 1);
            await page.reload();
            await page.evaluate(() => Object.assign(globalThis, { loadedOnce: true }));

            await page.getByRole("link", { name: "View all requests" }).click();
            await requests.waitFor();
            expect(new URL(page.url()).pathname).toBe("/requests");
            await page.goBack();
            await overview.waitFor();
            expect(new URL(page.url()).pathname).toBe("/");
            await page.goForward();
            await requests.waitFor();
            await back.click();
            await overview.waitFor();
            expect(new URL(page.url()).pathname).toBe("/");
            await page.goForward();
            await requests.waitFor();
            expect(await page.evaluate(() => "loadedOnce" in globalThis)).toBe(true);

            await page.goto(`${app.baseUrl}/requests`);
            await back.click();
            await overview.waitFor();
            expect(new URL(page.url()).pathname).toBe("/");
        }),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "shows recent requests on the overview and lists all of them on their own page",
    () =>
        withUi(async ({ app, page }) => {
            await sendRequests(app, "/v1/usage", 30);
            await sendRequests(app, "/v1/no-such-route", 3);
            await page.reload();

            const recent = page.getByRole("region", { name: "Recent requests" });
            await recent.getByRole("row", { name: /GET \/v1\/usage\s*×30/ }).waitFor();
            await recent.getByRole("row", { name: /GET \/api\/\*\s*×/ }).waitFor();
            await recent.getByRole("link", { name: "View all requests" }).click();
            await page.getByRole("heading", { exact: true, name: "Requests" }).waitFor();

            await page.getByLabel("Search requests").fill("v1/usage");
            await page.getByText("1–30 of 30").waitFor();
            await page.getByLabel("Rows per page").selectOption("25");
            await page.getByText("1–25 of 30").waitFor();
            await page.getByRole("button", { name: "Next" }).click();
            await page.getByText("26–30 of 30").waitFor();
            await page.reload();
            await page.getByText("26–30 of 30").waitFor();

            await page.getByLabel("Search requests").fill("");
            await page.getByLabel("Status").selectOption("4");
            await page.getByText("1–3 of 3").waitFor();
            const duration = page.getByRole("columnheader", { name: "Duration" });
            await duration.getByRole("button").click();
            expect(await duration.getAttribute("aria-sort")).toBe("descending");
            await duration.getByRole("button").click();
            await page.waitForURL(/order=asc/);
            expect(await duration.getAttribute("aria-sort")).toBe("ascending");

            await page.getByLabel("Search requests").fill("nothing has this name");
            await page.getByText("No requests found.").waitFor();
        }),
    UI_TEST_TIMEOUT_MS,
);
