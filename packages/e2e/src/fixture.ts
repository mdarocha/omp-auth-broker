import type { AuthStorageOptions, FetchImpl } from "@oh-my-pi/pi-ai";
import { homedir, tmpdir } from "node:os";
import { join, relative } from "node:path";
import { mkdtemp, rm } from "node:fs/promises";
import type { BrokerSettings } from "../../broker/src/settings";
import type { MockProviderServer } from "../../broker/src/testing/mock-provider-server";
import { refreshDirsFromEnv } from "@oh-my-pi/pi-utils";
import { registerMockProvider } from "../../broker/src/testing/mock-provider";
import type { ServeHandle } from "../../broker/src/serve";
import { startMockProviderServer } from "../../broker/src/testing/mock-provider-server";
import { startServe } from "../../broker/src/serve";

export interface TestApp {
    baseUrl: string;
    /** Origin of the usage API, when `settings.usageApi` enables it. */
    usageUrl?: string;
    mockProvider: MockProviderServer;
    close: () => Promise<void>;
    /** Stop the broker and start it again on the same vault. `baseUrl` changes. */
    restart: () => Promise<void>;
}

export interface IsolatedTestEnvironment {
    configDir: string;
    restore: () => void;
}

interface TestAppResources extends IsolatedTestEnvironment {
    mockProvider?: MockProviderServer;
    serve?: ServeHandle;
    unregister?: () => void;
}

function restoreConfigDir(previousConfigDir: string | undefined): void {
    if (previousConfigDir === undefined) {
        delete process.env.PI_CONFIG_DIR;
    } else {
        process.env.PI_CONFIG_DIR = previousConfigDir;
    }
    refreshDirsFromEnv();
}

/** Points omp at an empty config directory until `restore`. */
export async function isolateTestEnvironment(): Promise<IsolatedTestEnvironment> {
    const previousConfigDir = process.env.PI_CONFIG_DIR;
    const configDir = await mkdtemp(join(tmpdir(), "omp-auth-broker-e2e-"));
    // The path is resolved against the home directory even when it is absolute.
    process.env.PI_CONFIG_DIR = relative(homedir(), configDir);
    refreshDirsFromEnv();
    return { configDir, restore: () => restoreConfigDir(previousConfigDir) };
}

function setupMockProvider(resources: TestAppResources): MockProviderServer {
    const mockProvider = startMockProviderServer();
    resources.mockProvider = mockProvider;
    resources.unregister = registerMockProvider({ serverUrl: mockProvider.url }).unregister;
    return mockProvider;
}

async function cleanupTestAppResources(resources: TestAppResources): Promise<void> {
    try {
        await resources.serve?.close();
    } finally {
        try {
            resources.unregister?.();
        } finally {
            try {
                resources.mockProvider?.stop();
            } finally {
                try {
                    await rm(resources.configDir, { force: true, recursive: true });
                } finally {
                    resources.restore();
                }
            }
        }
    }
}

function createClose(resources: TestAppResources): () => Promise<void> {
    let closePromise: Promise<void> | undefined;
    return () => (closePromise ??= cleanupTestAppResources(resources));
}

export interface StartTestAppOptions {
    /** Runs after the mock provider is registered but before the broker starts, to seed the vault DB directly. */
    seed?: () => Promise<void>;
    /** Broker settings other than the port, which is always ephemeral. */
    settings?: Omit<BrokerSettings, "port">;
    /** Forwarded to `AuthStorage` for tests that need to seed usage/credential hooks. */
    authStorageOptions?: AuthStorageOptions;
    /** Answers the broker when it asks providers for their models. Without it, the broker has only the bundled ones. */
    modelFetch?: FetchImpl;
}

export async function startTestApp(options: StartTestAppOptions = {}): Promise<TestApp> {
    const resources: TestAppResources = await isolateTestEnvironment();
    const close = createClose(resources);
    try {
        const mockProvider = setupMockProvider(resources);
        if (options.seed) {
            await options.seed();
        }
        resources.serve = await startServe(
            { ...options.settings, port: 0 },
            options.authStorageOptions,
            options.modelFetch,
        );
        const app: TestApp = {
            baseUrl: resources.serve.url,
            usageUrl: resources.serve.usageUrl,
            close,
            mockProvider,
            restart: async () => {
                await resources.serve?.close();
                resources.serve = await startServe(
                    { ...options.settings, port: 0 },
                    options.authStorageOptions,
                    options.modelFetch,
                );
                app.baseUrl = resources.serve.url;
                app.usageUrl = resources.serve.usageUrl;
            },
        };
        return app;
    } catch (error) {
        await close();
        throw error;
    }
}
