import { chooseProvider, connectMockProvider, UI_TEST_TIMEOUT_MS, withUi } from "./browser";
import { expect, test } from "bun:test";
import { openActivityLog } from "../../broker/src/activity";

const PASTE_CODE_PROVIDER_NAME = "GitLab Duo Agent";
const RISK_PROVIDER_NAME = "Antigravity CLI (Gemini, Claude, GPT-OSS) (at your own risk)";
const PHONE_VIEWPORT = { height: 812, width: 375 };
const DESKTOP_WIDTHS = [1440, 1024, 768, 560];
const LONG_MODEL = "~deepseek/deepseek-v4-flash-with-a-long-name-latest";

async function seedActivity(): Promise<void> {
    const log = await openActivityLog();
    const entry = { at: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1, outputTokens: 0, requests: 1 };
    const large = { ...entry, inputTokens: 1_234_567, model: LONG_MODEL, provider: "openrouter" };
    const small = { ...entry, inputTokens: 1000, model: "claude-sonnet-5", provider: "anthropic" };
    const ada = { id: "ada.with.a.long.name@example.com", kind: "user", node: "desktop.example.ts.net" } as const;
    const ci = { id: "tag:ci", kind: "tagged", node: "runner.example.ts.net", tags: ["tag:ci"] } as const;
    log.recordUsage(ada, [large, small]);
    log.recordUsage({ ...ci, tags: [...ci.tags] }, [small]);

    const path = "/v1/credential/:id/disable-if-matches";
    const id = log.recordRequest(ada, { durationMs: 1, method: "POST", path, status: 200 });
    log.recordModelCall(id!, large, 1);
    log.close();
}

async function seedSharedModels(): Promise<void> {
    const log = await openActivityLog();
    const entry = { at: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costUsd: 1, outputTokens: 0, requests: 1 };
    log.recordUsage({ id: "ada@example.com", kind: "user", node: "desktop.example.ts.net" }, [
        { ...entry, inputTokens: 3000, model: "claude-opus-5-6", provider: "anthropic" },
        { ...entry, inputTokens: 500, model: "claude-opus-5.6", provider: "github-copilot" },
        { ...entry, inputTokens: 1000, model: "claude-opus-5.6-1m", provider: "github-copilot" },
        { ...entry, inputTokens: 200, model: "claude-opus-5.5", provider: "github-copilot" },
    ]);
    log.recordUsage({ id: "tag:ci", kind: "tagged", node: "runner.example.ts.net", tags: ["tag:ci"] }, [
        { ...entry, inputTokens: 40, model: "anthropic/claude-opus-5.6", provider: "openrouter" },
        { ...entry, inputTokens: 7, model: "claude-opus-5.6-1m", provider: "github-copilot" },
    ]);
    log.close();
}

test.serial(
    "shows empty states for a fresh vault",
    () =>
        withUi(async ({ page }) => {
            await page.getByRole("heading", { name: "Connect your first provider" }).waitFor();
            await page.getByText("No provider limits have been reported yet.").waitFor();
            await page.getByText("No usage has been reported yet.").waitFor();
        }),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "reports a failed login and lets the user dismiss it",
    () =>
        withUi(async ({ app, page }) => {
            app.mockProvider.stop();
            await chooseProvider(page, "Mock Provider");

            await page.getByRole("alert").filter({ hasText: "Login failed:" }).waitFor();
            await page.getByRole("button", { name: "Dismiss authorization panel" }).click();
            await page.getByRole("heading", { name: "Connect Mock Provider" }).waitFor({ state: "detached" });
            await page.getByRole("heading", { name: "Connect your first provider" }).waitFor();
        }),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "keeps asking for a pasted code until the callback matches",
    () =>
        withUi(async ({ page }) => {
            await chooseProvider(page, PASTE_CODE_PROVIDER_NAME);

            const codeInput = page.getByLabel("Authorization code");
            await codeInput.waitFor();
            await codeInput.fill("vscode://gitlab.gitlab-workflow/authentication?code=code&state=wrong-state");
            const submitted = page.waitForResponse((response) => response.url().endsWith("/code"));
            await page.getByRole("button", { name: "Send code" }).click();
            const submission = await submitted;
            expect(submission.status()).toBe(200);

            await page.waitForFunction(
                () => document.querySelector<HTMLInputElement>("#authorization-code")?.value === "",
            );
            await page.getByText(`Waiting for ${PASTE_CODE_PROVIDER_NAME}`).waitFor();
        }),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "starts a login with an account risk only after the user accepts it",
    () =>
        withUi(async ({ page }) => {
            const loginRequests: string[] = [];
            page.on("request", (request) => {
                if (request.url().endsWith("/api/login")) {
                    loginRequests.push(request.postData() ?? "");
                }
            });
            // The real login needs Google's CLI on the host, so only the request is under test.
            await page.route("**/api/login", (route) => route.fulfill({ json: { error: "stubbed" }, status: 500 }));

            const dismissed = page.waitForEvent("dialog").then(async (dialog) => {
                await dialog.dismiss();
                return dialog.message();
            });
            await chooseProvider(page, RISK_PROVIDER_NAME);
            expect(await dismissed).toContain("third-party coding agents");
            expect(loginRequests).toEqual([]);

            page.once("dialog", (dialog) => void dialog.accept());
            await page.locator("#provider-picker").getByRole("button", { name: RISK_PROVIDER_NAME }).click();
            await page.getByRole("alert").filter({ hasText: "stubbed" }).waitFor();
            expect(loginRequests.map((body) => JSON.parse(body) as unknown)).toEqual([
                { acceptRisk: true, provider: "antigravity-cli" },
            ]);
        }),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "charts each provider's share of the tokens, and of a single day's",
    () =>
        withUi(
            async ({ page }) => {
                const card = page.getByRole("region", { name: "Usage by provider" });
                await card.getByText("Last 30 days").waitFor();
                const shares = card.getByRole("listitem");
                expect(await shares.allInnerTexts()).toEqual([
                    expect.stringMatching(/openrouter\s+1\.2M\s+100%/),
                    expect.stringMatching(/anthropic\s+2K\s+0%/),
                ]);

                const days = card.locator(".usage-chart__day");
                expect(await days.count()).toBe(30);
                await days.first().hover();
                await card.getByText("Last 30 days").waitFor({ state: "detached" });
                expect(await shares.allInnerTexts()).toEqual([
                    expect.stringMatching(/openrouter\s+0\s+0%/),
                    expect.stringMatching(/anthropic\s+0\s+0%/),
                ]);
            },
            { seed: seedActivity },
        ),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "keeps an account when its removal is not confirmed",
    () =>
        withUi(async ({ page }) => {
            await connectMockProvider(page);

            const dismissed = page.waitForEvent("dialog").then((dialog) => dialog.dismiss());
            await page.getByRole("button", { name: "Remove" }).click();
            await dismissed;

            await page.reload();
            await page.getByRole("row", { name: /mock-provider/ }).waitFor();
        }),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "recovers when the vault becomes readable again",
    () =>
        withUi(async ({ page }) => {
            await page.route("**/api/snapshot", (route) =>
                route.fulfill({ json: { error: "vault offline" }, status: 502 }),
            );
            await page.reload();
            await page.getByText("Accounts could not be loaded: vault offline").waitFor();

            await page.unroute("**/api/snapshot");
            await page.getByRole("button", { name: "Try again" }).click();
            await page.getByRole("heading", { name: "Connect your first provider" }).waitFor();
        }),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "groups activity by client, or by model on request",
    () =>
        withUi(
            async ({ page }) => {
                const activity = page.getByRole("region", { name: "Client activity" });
                const desktop = activity.getByRole("table", { name: /^desktop ada/ });
                await desktop.getByRole("row", { name: /^Total 2 1,235,567 \$2\.00/ }).waitFor();
                await desktop.getByRole("row", { name: /^claude-sonnet-5 anthropic 1 1,000 \$1\.00/ }).waitFor();
                const ci = activity.getByRole("table", { name: "tag:ci" });
                await ci.getByRole("row", { name: /^Total 1 1,000 \$1\.00/ }).waitFor();

                await activity.getByRole("button", { name: "By model" }).click();
                const sonnet = activity.getByRole("table", { name: "claude-sonnet-5 anthropic" });
                await sonnet.getByRole("row", { name: /^Total 2 2,000 \$2\.00/ }).waitFor();
                await sonnet.getByRole("row", { name: /^tag:ci 1 1,000/ }).waitFor();
                expect(await activity.getByRole("table").count()).toBe(2);
            },
            { seed: seedActivity },
        ),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "merges a model's providers and context sizes on request, except when grouping by provider",
    () =>
        withUi(
            async ({ page }) => {
                const activity = page.getByRole("region", { name: "Client activity" });
                const merge = activity.getByRole("button", { name: "Merge models" });
                const desktop = activity.getByRole("table", { name: /^desktop ada/ });
                await desktop.getByRole("row", { name: /^claude-opus-5\.6-1m github-copilot 1 1,000/ }).waitFor();

                await merge.click();
                expect(await merge.getAttribute("aria-pressed")).toBe("true");
                await desktop
                    .getByRole("row", { name: /^claude-opus-5-6 anthropic, github-copilot 3 4,500 \$3\.00/ })
                    .waitFor();
                await desktop.getByRole("row", { name: /^claude-opus-5\.5 github-copilot 1 200/ }).waitFor();
                expect(await desktop.locator("tbody tr").count()).toBe(2);
                const ci = activity.getByRole("table", { name: "tag:ci" });
                await ci.getByRole("row", { name: /^claude-opus-5-6 github-copilot, openrouter 2 47/ }).waitFor();

                await activity.getByRole("button", { name: "By model" }).click();
                const opus = activity.getByRole("table", {
                    name: "claude-opus-5-6 anthropic, github-copilot, openrouter",
                });
                await opus.getByRole("row", { name: /^desktop ada@example\.com 3 4,500/ }).waitFor();
                await opus.getByRole("row", { name: /^tag:ci 2 47/ }).waitFor();
                await opus.getByRole("row", { name: /^Total 5 4,547 \$5\.00/ }).waitFor();
                expect(await activity.getByRole("table").count()).toBe(2);

                await activity.getByRole("button", { name: "By provider" }).click();
                await merge.waitFor({ state: "detached" });
                const copilot = activity.getByRole("table", { name: "github-copilot" });
                await copilot.getByRole("row", { name: /^claude-opus-5\.6-1m 2 1,007/ }).waitFor();
                await copilot.getByRole("row", { name: /^claude-opus-5\.6 1 500/ }).waitFor();
                await copilot.getByRole("row", { name: /^Total 4 1,707/ }).waitFor();
                expect(await activity.getByRole("table").count()).toBe(3);
            },
            { seed: seedSharedModels },
        ),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "sorts every column of every table by its header",
    () =>
        withUi(
            async ({ page }) => {
                await connectMockProvider(page);
                const activity = page.getByRole("region", { name: "Client activity" });
                const desktop = activity.getByRole("table", { name: /^desktop ada/ });
                const models = () => desktop.locator("tbody td:first-child .provider-cell__inner").allInnerTexts();
                const sortBy = (name: string) =>
                    desktop.getByRole("columnheader", { name }).getByRole("button").click();

                await sortBy("Tokens");
                expect(await models()).toEqual([
                    "claude-opus-5-6",
                    "claude-opus-5.6-1m",
                    "claude-opus-5.6",
                    "claude-opus-5.5",
                ]);
                await sortBy("Tokens");
                expect(await models()).toEqual([
                    "claude-opus-5.5",
                    "claude-opus-5.6",
                    "claude-opus-5.6-1m",
                    "claude-opus-5-6",
                ]);
                await sortBy("Model");
                expect(await models()).toEqual([
                    "claude-opus-5-6",
                    "claude-opus-5.5",
                    "claude-opus-5.6",
                    "claude-opus-5.6-1m",
                ]);
                const ciModel = activity.getByRole("table", { name: "tag:ci" }).getByRole("columnheader", {
                    name: "Model",
                });
                expect(await ciModel.getAttribute("aria-sort")).toBe("ascending");

                const headers = page.getByRole("columnheader");
                const unsortable = await headers.filter({ hasNot: page.getByRole("button") }).allTextContents();
                expect(new Set(unsortable)).toEqual(new Set(["Actions"]));
                for (const header of await headers.filter({ has: page.getByRole("button") }).all()) {
                    await header.getByRole("button").click();
                    expect(await header.getAttribute("aria-sort")).not.toBe("none");
                }
            },
            { seed: seedSharedModels },
        ),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "fits recent requests into their frame at every width",
    () =>
        withUi(
            async ({ page }) => {
                const frame = page.getByRole("region", { name: "Recent requests" }).locator(".table-frame");
                await frame.getByText(LONG_MODEL).waitFor();
                for (const width of DESKTOP_WIDTHS) {
                    await page.setViewportSize({ height: 900, width });
                    const overflow = await frame.evaluate((element) => element.scrollWidth - element.clientWidth);
                    expect(overflow, `overflow at ${width}px`).toBe(0);
                }
            },
            { seed: seedActivity },
        ),
    UI_TEST_TIMEOUT_MS,
);

test.serial(
    "fits a phone viewport without horizontal scrolling",
    () =>
        withUi(async ({ page }) => {
            await page.setViewportSize(PHONE_VIEWPORT);
            await connectMockProvider(page);

            const { scrollWidth, clientWidth } = await page.evaluate(() => ({
                clientWidth: document.documentElement.clientWidth,
                scrollWidth: document.documentElement.scrollWidth,
            }));
            expect(scrollWidth).toBeLessThanOrEqual(clientWidth);
        }),
    UI_TEST_TIMEOUT_MS,
);
