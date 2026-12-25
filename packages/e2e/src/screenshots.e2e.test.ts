import type { Browser, BrowserContext, Locator, Page } from "@playwright/test";
import { expect, test } from "bun:test";
import type { Caller } from "../../broker/src/identity";
import { chromium } from "@playwright/test";
import { mkdir } from "node:fs/promises";
import { openActivityLog } from "../../broker/src/activity";
import { resolve } from "node:path";
import { startTestApp } from "./fixture";
import type { TestApp } from "./fixture";
import type { UsageReport } from "@oh-my-pi/pi-ai";

const INITIAL_RENDER_TIMEOUT_MS = 60_000;
const LOGIN_TIMEOUT_MS = 30_000;
const MOCK_ACCOUNT_COUNT = 2;
const LIMITS_PER_MOCK_ACCOUNT = 2;
// Leaves out the UI's own polling, whose number of requests differs between runs.
const REQUESTS_VIEW = "/requests?search=%2Fv1%2F";

const LOOPBACK_HOSTNAMES: Record<string, true> = {
    "127.0.0.1": true,
    "::1": true,
    localhost: true,
};

const SCREENSHOTS_DIR = resolve(import.meta.dir, "../../../docs/screenshots");

interface SeedClientUsageEntry {
    at: number;
    provider: string;
    model: string;
    requests: number;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    cacheWriteTokens: number;
    costUsd: number;
}

interface SeedClientUsageReport {
    installId: string;
    hostname: string;
    entries: SeedClientUsageEntry[];
}

function buildSeedClientUsageReports(): SeedClientUsageReport[] {
    const now = Date.now();
    return [
        {
            installId: "a1b2c3d4-workstation",
            hostname: "workstation",
            entries: [
                {
                    at: now - 2 * 60 * 60 * 1000,
                    provider: "mock-provider",
                    model: "mock-large",
                    requests: 128,
                    inputTokens: 482_000,
                    outputTokens: 96_400,
                    cacheReadTokens: 210_000,
                    cacheWriteTokens: 18_500,
                    costUsd: 6.42,
                },
            ],
        },
        {
            installId: "e5f6a7b8-ci-runner",
            hostname: "ci-runner-01",
            entries: [
                {
                    at: now - 26 * 60 * 60 * 1000,
                    provider: "mock-provider",
                    model: "mock-small",
                    requests: 954,
                    inputTokens: 1_240_000,
                    outputTokens: 310_000,
                    cacheReadTokens: 640_000,
                    cacheWriteTokens: 42_000,
                    costUsd: 14.87,
                },
            ],
        },
    ];
}

// `mock-provider` has no real quota endpoint; it only implements login (see mock-provider.ts).
// The `usageProviderResolver` option replaces the usage provider, so this seeds two mock accounts' limits directly.
function buildSeedUsageReports(): UsageReport[] {
    const now = Date.now();
    return [
        {
            provider: "mock-provider",
            fetchedAt: now,
            metadata: { email: "mock-user@localhost" },
            limits: [
                {
                    id: "mock-5h-1",
                    label: "5 Hour Limit",
                    scope: { provider: "mock-provider", modelId: "mock-large", windowId: "5h" },
                    window: { id: "5h", label: "5 Hour", resetsAt: now + 45 * 60 * 1000 },
                    amount: { used: 62, limit: 100, unit: "percent" },
                    status: "warning",
                },
                {
                    id: "mock-7d-1",
                    label: "Weekly Tokens",
                    scope: { provider: "mock-provider", modelId: "mock-large", windowId: "7d" },
                    window: { id: "7d", label: "7 Day", resetsAt: now + 4 * 24 * 60 * 60 * 1000 },
                    amount: { used: 1_200_000, limit: 5_000_000, unit: "tokens" },
                    status: "ok",
                },
            ],
        },
        {
            provider: "mock-provider",
            fetchedAt: now,
            metadata: { email: "mock-user-2@localhost" },
            limits: [
                {
                    id: "mock-5h-2",
                    label: "5 Hour Limit",
                    scope: { provider: "mock-provider", modelId: "mock-small", windowId: "5h" },
                    window: { id: "5h", label: "5 Hour", resetsAt: now + 45 * 60 * 1000 },
                    amount: { used: 97, limit: 100, unit: "percent" },
                    status: "exhausted",
                },
                {
                    id: "mock-7d-2",
                    label: "Weekly Tokens",
                    scope: { provider: "mock-provider", modelId: "mock-small", windowId: "7d" },
                    window: { id: "7d", label: "7 Day", resetsAt: now + 2 * 24 * 60 * 60 * 1000 },
                    amount: { used: 3_400_000, limit: 4_000_000, unit: "tokens" },
                    status: "warning",
                },
            ],
        },
    ];
}

// Seeds two synthetic clients via the generic `/v1/usage/observed` endpoint so "Client activity" has data.
async function seedClientUsage(baseUrl: string): Promise<void> {
    for (const report of buildSeedClientUsageReports()) {
        const response = await fetch(new URL("/v1/usage/observed", baseUrl), {
            method: "POST",
            headers: { "content-type": "application/json" },
            body: JSON.stringify(report),
        });
        if (!response.ok) {
            throw new Error(`Seeding client usage failed with status ${response.status}: ${await response.text()}`);
        }
        // Clients sort by a Date.now() `last_seen`; a same-millisecond tie would swap the screenshot's rows.
        const stamped = Date.now();
        while (Date.now() <= stamped) {
            await Bun.sleep(1);
        }
    }
}

// Accounts and Usage render live, time-dependent text such as absolute timestamps and short relative subtitles.
// This pins that text to fixed placeholders right before each capture so screenshot bytes stay stable across runs.
// That keeps CI's byte-diff commit gate quiet when the UI itself has not changed.
function normalizeVolatileTimestamps(): void {
    const FIXED_ABSOLUTE = "Jan 5, 2026, 9:00 AM";
    const FIXED_RELATIVE = "in 45 mins";

    const setAbsoluteRelative = (cell: Element | null | undefined) => {
        if (!cell) {
            return;
        }
        const span = cell.querySelector("span");
        const small = cell.querySelector("small");
        if (span) {
            span.textContent = FIXED_ABSOLUTE;
        }
        if (small) {
            small.textContent = FIXED_RELATIVE;
        }
    };

    document.querySelectorAll("p.updated").forEach((element) => {
        element.textContent = "Updated moments ago";
    });

    document.querySelectorAll('section[aria-labelledby="accounts-heading"] table tbody tr').forEach((row) => {
        const cells = row.querySelectorAll("td.numeric");
        setAbsoluteRelative(cells[0]); // Expires
        const refreshCell = cells[1]; // Refresh in
        if (refreshCell && refreshCell.textContent !== "—") {
            refreshCell.textContent = FIXED_RELATIVE;
        }
    });

    const usageBlocks = document.querySelectorAll('section[aria-labelledby="usage-heading"] .usage-block');
    usageBlocks[0]?.querySelectorAll("table tbody tr").forEach((row) => {
        setAbsoluteRelative(row.querySelector("td.numeric:not(.usage-amount)")); // Reset
    });
    usageBlocks[1]?.querySelectorAll("table tbody tr").forEach((row) => {
        const cells = row.querySelectorAll("td.numeric");
        setAbsoluteRelative(cells[cells.length - 1]); // Last seen
    });
    document.querySelectorAll('section[aria-labelledby="activity-heading"] table tbody tr').forEach((row) => {
        setAbsoluteRelative(row.querySelector("td:last-child"));
    });
    // How often the UI polled during the login, and how long the broker took to answer, differs between runs.
    document.querySelectorAll('section[aria-labelledby="requests-heading"] table tbody tr').forEach((row) => {
        const time = row.querySelector('td[data-label="Time"]');
        if (time) {
            time.textContent = "Jan 5, 9:00 AM";
        }
        const duration = row.querySelector('td[data-label="Duration"]');
        if (duration?.textContent?.endsWith(" ms")) {
            duration.textContent = "2 ms";
        }
        const repeats = row.querySelector(".repeat-count");
        if (repeats) {
            repeats.textContent = "×20";
        }
    });
}

const SEED_MODELS = [
    { costUsd: 0.0482, model: "claude-sonnet-5", provider: "anthropic" },
    { costUsd: 0.0316, model: "gpt-5.5", provider: "openai-codex" },
    { costUsd: 0.0009, model: "deepseek/deepseek-v4", provider: "openrouter" },
];
const SEED_CALLERS: Caller[] = [
    { id: "ada@example.com", kind: "user" },
    { id: "tag:ci", kind: "tagged", tags: ["tag:ci"] },
];
const SEED_REQUEST_ROUNDS = 6;

async function seedRequests(): Promise<void> {
    const log = await openActivityLog();
    for (let round = 0; round < SEED_REQUEST_ROUNDS; round += 1) {
        const caller = SEED_CALLERS[round % SEED_CALLERS.length];
        const { costUsd, model, provider } = SEED_MODELS[round % SEED_MODELS.length];
        const path = round % 2 === 0 ? "/v1/messages" : "/v1/chat/completions";
        const id = log.recordRequest(caller, { durationMs: 1, method: "POST", path, status: 200 });
        const usage = { cacheReadTokens: 8200 * round, cacheWriteTokens: 0, inputTokens: 1840, outputTokens: 512 };
        log.recordModelCall(id!, { ...usage, at: 0, costUsd, model, provider, requests: 1 }, 2400 + 700 * round);
        log.recordRequest(caller, { durationMs: 1, method: "GET", path: "/v1/snapshot", status: 200 });
        log.recordRequest(undefined, { durationMs: 1, method: "GET", path: "/v1/snapshot", status: 403 });
    }
    log.close();
}

async function openProviderPicker(page: Page, addProviderButton: Locator): Promise<Locator> {
    await addProviderButton.click();
    const mockProviderButton = page.getByRole("button", { name: "Mock Provider" });
    await mockProviderButton
        .waitFor({ state: "visible", timeout: INITIAL_RENDER_TIMEOUT_MS })
        .catch((error: unknown) => {
            throw new Error("Mock Provider entry never appeared in the Add provider list", { cause: error });
        });
    return mockProviderButton;
}

async function completeMockLogin(page: Page, mockProviderButton: Locator, app: TestApp): Promise<void> {
    await mockProviderButton.click();

    const authorizationLink = page.getByRole("link", { name: "Open authorization" });
    await authorizationLink
        .waitFor({ state: "visible", timeout: INITIAL_RENDER_TIMEOUT_MS })
        .catch((error: unknown) => {
            throw new Error("Authorization link never appeared after selecting Mock Provider", { cause: error });
        });
    const authorizationHref = await authorizationLink.getAttribute("href");
    expect(authorizationHref).not.toBeNull();
    const authorizationUrl = new URL(authorizationHref!);
    expect(authorizationUrl.origin).toBe(new URL(app.mockProvider.url).origin);
    expect(authorizationUrl.pathname).toBe("/authorize");

    const success = page.locator("output", {
        hasText: "Mock Provider is connected. The vault has been refreshed.",
    });
    await success.waitFor({ state: "visible", timeout: LOGIN_TIMEOUT_MS }).catch((error: unknown) => {
        throw new Error("OAuth success message never appeared after opening the mock authorization flow", {
            cause: error,
        });
    });
}

test("refreshes README screenshots from the live UI", async () => {
    const chromiumPath = process.env.CHROME_BIN;
    if (!chromiumPath) {
        throw new Error("CHROME_BIN is required for screenshot E2E tests. Enter the Nix development shell.");
    }
    if (!(await Bun.file(chromiumPath).exists())) {
        throw new Error("CHROME_BIN does not point to a Chromium binary. Enter the Nix development shell.");
    }

    let app: TestApp | undefined;
    let browser: Browser | undefined;
    let context: BrowserContext | undefined;
    let page: Page | undefined;

    try {
        app = await startTestApp({
            seed: seedRequests,
            authStorageOptions: {
                usageProviderResolver: (provider) =>
                    provider === "mock-provider"
                        ? {
                              id: provider,
                              fetchUsage: async ({ credential }) =>
                                  buildSeedUsageReports().find(
                                      (report) => report.metadata?.email === credential.email,
                                  ) ?? null,
                          }
                        : undefined,
            },
        });
        await seedClientUsage(app.baseUrl);

        browser = await chromium.launch({ executablePath: chromiumPath, headless: true });
        context = await browser.newContext({ deviceScaleFactor: 2, viewport: { height: 1300, width: 1440 } });
        await context.route("**/*", async (route) => {
            const hostname = new URL(route.request().url()).hostname;
            await (Object.hasOwn(LOOPBACK_HOSTNAMES, hostname) ? route.continue() : route.abort());
        });
        const screenshotPage = await context.newPage();
        page = screenshotPage;

        await page.goto(app.baseUrl, { waitUntil: "domcontentloaded" });
        expect(await page.title()).toBe("omp auth broker");

        const usageHeading = page.getByRole("heading", { name: "Usage" });
        const usageSection = page.locator('section.section[aria-labelledby="usage-heading"]');
        const addProvider = page.locator('button[aria-controls="provider-picker"]');
        await page.waitForFunction(
            () => {
                const heading = document.querySelector("#accounts-heading");
                if (!heading) {
                    return false;
                }
                const style = getComputedStyle(heading);
                const rect = heading.getBoundingClientRect();
                return rect.width > 0 && rect.height > 0 && style.visibility !== "hidden" && style.display !== "none";
            },
            undefined,
            { timeout: INITIAL_RENDER_TIMEOUT_MS },
        );
        await Promise.all([
            page
                .getByRole("region", { name: "Accounts" })
                .waitFor({ state: "visible", timeout: INITIAL_RENDER_TIMEOUT_MS }),
            usageHeading.waitFor({ state: "visible", timeout: INITIAL_RENDER_TIMEOUT_MS }),
            usageSection.waitFor({ state: "visible", timeout: INITIAL_RENDER_TIMEOUT_MS }),
            addProvider.waitFor({ state: "visible", timeout: INITIAL_RENDER_TIMEOUT_MS }),
        ]);

        // First screenshot: state right after "Add provider" is clicked, showing every registered provider.
        let mockProviderButton = await openProviderPicker(page, addProvider);
        await mkdir(SCREENSHOTS_DIR, { recursive: true });
        await page.evaluate(normalizeVolatileTimestamps);
        // `animations: "disabled"` settles the 160ms button transitions; otherwise the capture races them and the PNG differs per run.
        await page.screenshot({
            animations: "disabled",
            fullPage: true,
            path: resolve(SCREENSHOTS_DIR, "add-provider.png"),
        });

        // Connect a couple of mock accounts so the second screenshot shows a filled-out app, not an empty vault.
        for (let account = 1; account <= MOCK_ACCOUNT_COUNT; account += 1) {
            if (account > 1) {
                mockProviderButton = await openProviderPicker(page, addProvider);
            }
            await completeMockLogin(page, mockProviderButton, app);
        }

        // Loads the requests made so far, and drops the last login's success banner from the overview screenshot.
        await page.reload({ waitUntil: "domcontentloaded" });
        await page.waitForFunction(
            (expected) =>
                document.querySelectorAll('section[aria-labelledby="accounts-heading"] table tbody tr').length ===
                expected,
            MOCK_ACCOUNT_COUNT,
            { timeout: LOGIN_TIMEOUT_MS },
        );

        const accountsTable = page.getByRole("table").first();
        await accountsTable
            .getByRole("columnheader", { name: "Provider" })
            .waitFor({ state: "visible", timeout: 15_000 });

        const credentialLimits = usageSection.locator(".usage-block").nth(0);
        const clientActivity = usageSection.locator(".usage-block").nth(1);
        await Promise.all([
            credentialLimits.locator(".table-frame").locator("table, .empty-state").waitFor({
                state: "visible",
                timeout: 30_000,
            }),
            clientActivity.locator(".table-frame").locator("table, .empty-state").waitFor({
                state: "visible",
                timeout: 30_000,
            }),
        ]);
        await page.waitForFunction(
            (expected) => {
                const blocks = document.querySelectorAll('section[aria-labelledby="usage-heading"] .usage-block');
                return blocks[0]?.querySelectorAll("table tbody tr").length === expected;
            },
            MOCK_ACCOUNT_COUNT * LIMITS_PER_MOCK_ACCOUNT,
            { timeout: 30_000 },
        );
        await page.waitForFunction(
            (expected) => {
                const blocks = document.querySelectorAll('section[aria-labelledby="usage-heading"] .usage-block');
                return blocks[1]?.querySelectorAll("table tbody tr").length === expected;
            },
            buildSeedClientUsageReports().length,
            { timeout: 30_000 },
        );

        await page.getByRole("link", { name: "View all requests" }).waitFor();

        await usageHeading.scrollIntoViewIfNeeded();
        await page.evaluate(normalizeVolatileTimestamps);
        await page.screenshot({
            animations: "disabled",
            fullPage: true,
            path: resolve(SCREENSHOTS_DIR, "overview.png"),
        });

        await page.goto(new URL(REQUESTS_VIEW, app.baseUrl).href, { waitUntil: "domcontentloaded" });
        await page.getByRole("navigation", { name: "Pages" }).waitFor();
        await page.evaluate(() => document.fonts.ready);
        await page.evaluate(normalizeVolatileTimestamps);
        await page.screenshot({
            animations: "disabled",
            fullPage: true,
            path: resolve(SCREENSHOTS_DIR, "requests.png"),
        });
    } finally {
        try {
            await page?.close();
        } finally {
            try {
                await context?.close();
            } finally {
                try {
                    await browser?.close();
                } finally {
                    await app?.close();
                }
            }
        }
    }
}, 175_000);
