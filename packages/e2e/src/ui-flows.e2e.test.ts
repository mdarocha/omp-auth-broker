import { chooseProvider, connectMockProvider, UI_TEST_TIMEOUT_MS, withUi } from "./browser";
import { expect, test } from "bun:test";

const PASTE_CODE_PROVIDER_NAME = "GitLab Duo Agent";
const RISK_PROVIDER_NAME = "Antigravity CLI (Gemini, Claude, GPT-OSS) (at your own risk)";
const PHONE_VIEWPORT = { height: 812, width: 375 };

test.serial(
    "shows empty states for a fresh vault",
    () =>
        withUi(async ({ page }) => {
            await page.getByRole("heading", { name: "Connect your first provider" }).waitFor();
            await page.getByText("No provider limits have been reported yet.").waitFor();
            await page.getByText("No client calls in this window.").waitFor();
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
