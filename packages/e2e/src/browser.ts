import type { StartTestAppOptions, TestApp } from "./fixture";
import { chromium } from "@playwright/test";
import { LOOPBACK_HOSTNAMES } from "./loopback";
import type { Page } from "@playwright/test";
import { startTestApp } from "./fixture";

export const UI_TIMEOUT_MS = 30_000;
export const UI_TEST_TIMEOUT_MS = 120_000;

interface UiTestContext {
    app: TestApp;
    page: Page;
}

/** Run `scenario` against a fresh broker and browser page that can only reach loopback hosts. */
export async function withUi(
    scenario: (context: UiTestContext) => Promise<void>,
    options?: StartTestAppOptions,
): Promise<void> {
    const executablePath = process.env.CHROME_BIN;
    if (!executablePath) {
        throw new Error("CHROME_BIN is required for UI E2E tests. Enter the Nix development shell.");
    }

    const app = await startTestApp(options);
    try {
        const browser = await chromium.launch({ executablePath, headless: true });
        try {
            const context = await browser.newContext();
            context.setDefaultTimeout(UI_TIMEOUT_MS);
            await context.route("**/*", async (route) => {
                const { hostname } = new URL(route.request().url());
                await (Object.hasOwn(LOOPBACK_HOSTNAMES, hostname) ? route.continue() : route.abort());
            });
            const page = await context.newPage();
            await page.goto(app.baseUrl, { waitUntil: "domcontentloaded" });
            await page.getByRole("heading", { name: "Accounts" }).waitFor();
            await scenario({ app, page });
        } finally {
            await browser.close();
        }
    } finally {
        await app.close();
    }
}

export async function chooseProvider(page: Page, name: string): Promise<void> {
    await page.getByRole("button", { name: "Add provider" }).click();
    await page.locator("#provider-picker").getByRole("button", { exact: true, name }).click();
}

export async function connectMockProvider(page: Page): Promise<void> {
    await chooseProvider(page, "Mock Provider");
    await page.getByText("Mock Provider is connected.").waitFor();
    await page.getByRole("row", { name: /mock-provider/ }).waitFor();
}
