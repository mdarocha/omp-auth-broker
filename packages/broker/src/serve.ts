import type { AuthStorageOptions, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { openLocalAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import type { AuthBrokerServerHandle } from "@oh-my-pi/pi-ai/auth-broker";
import { AuthStorage } from "@oh-my-pi/pi-ai";

import { json, rejectDisallowedHost } from "./http";
import { loadProviderPolicy, withProviderPolicy } from "./provider-policy";
import { loadSettings, readManagementKey } from "./settings";
import { OPENROUTER_PROVIDER, openRouterUsageProvider } from "./openrouter-usage";
import { runAsAuthBroker, setLogFormat } from "./logging";
import { buildControlRoutes } from "./routes";
import { declineMcpUpload } from "./mcp-upload";
import { refreshBrokerOAuthCredential } from "./mcp-refresh";

import type { BrokerSettings, McpOAuthOwner, UsageApiSettings } from "./settings";
import type { ControlContext } from "./control";
import { defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import { logIncomingRequest } from "./request-log";
import type { ProviderPolicy } from "./provider-policy";
import { proxyToBroker } from "./proxy";
import { startUsageApi } from "./usage-api";
import uiIndex from "../../ui/index.html";

const LOOPBACK_HOSTNAME = "127.0.0.1";
const DEFAULT_MCP_OAUTH: McpOAuthOwner = "broker";

export interface ServeFlags {
    settings?: string;
}

export interface ServeHandle {
    url: string;
    /** Set when the read-only usage API is enabled. */
    usageUrl?: string;
    close: () => Promise<void>;
}

interface AuthState {
    policy: ProviderPolicy;
    store: SqliteAuthCredentialStore;
    storage: AuthStorage;
}

interface PublicServerOptions {
    allowedHostname?: string;
    context: ControlContext;
    mcpOAuth: McpOAuthOwner;
    port: number;
}

interface CleanupState {
    failure: unknown;
    hasFailure: boolean;
}

interface ServeResources {
    broker: AuthBrokerServerHandle;
    server: Bun.Server<undefined>;
    usageServer?: Bun.Server<undefined>;
}

interface StartServeResourcesOptions {
    allowedHostname?: string;
    mcpOAuth: McpOAuthOwner;
    policy: ProviderPolicy;
    port: number;
    storage: AuthStorage;
    store: SqliteAuthCredentialStore;
    usageApi?: UsageApiSettings;
}

async function openAuthStorage(
    { mcpOAuth, openRouter }: BrokerSettings,
    authStorageOptions?: AuthStorageOptions,
): Promise<AuthState> {
    const openRouterUsage = openRouterUsageProvider(await readManagementKey(openRouter));
    const policy = await loadProviderPolicy(mcpOAuth ?? DEFAULT_MCP_OAUTH);
    const store = await openLocalAuthCredentialStore();
    // `authStorageOptions` can override any of these defaults (e.g. the e2e screenshot suite overrides `usageProviderResolver`).
    // The mcp_oauth:* refresh override must stay the default: the headless broker never loads the MCP manager that would otherwise provide it.
    const storage = new AuthStorage(withProviderPolicy(store, policy), {
        refreshOAuthCredential: (...args) => {
            const [provider, , credential, signal, reason] = args;
            return refreshBrokerOAuthCredential(provider, credential, { reason, signal });
        },
        refreshOAuthCredentialMints: true,
        usageProviderResolver: (provider) =>
            provider === OPENROUTER_PROVIDER ? openRouterUsage : defaultUsageProvider(provider),
        ...authStorageOptions,
    });
    try {
        await storage.credentials.reload();
    } catch (error) {
        await Promise.resolve(storage.close());
        throw error;
    }
    return { policy, store, storage };
}

async function startPublicServer({
    allowedHostname,
    context,
    mcpOAuth,
    port,
}: PublicServerOptions): Promise<Bun.Server<undefined>> {
    const controlRoutes = buildControlRoutes(context);
    const routeHandler = <RequestType extends Request>(
        handler: (request: RequestType) => Response | Promise<Response>,
    ) => withRequestLogging(withHostCheck(handler, allowedHostname));
    const brokerHandler = async (request: Request): Promise<Response> => {
        const declined = mcpOAuth === "client" ? await declineMcpUpload(request) : undefined;
        return declined ?? proxyToBroker(request, context.brokerBase);
    };
    return Bun.serve({
        hostname: LOOPBACK_HOSTNAME,
        port,
        routes: {
            "/": uiIndex,
            "/api/login": {
                POST: routeHandler(controlRoutes["/api/login"].POST),
            },
            "/api/login/:id/code": {
                POST: routeHandler(controlRoutes["/api/login/:id/code"].POST),
            },
            "/api/login/:id/status": {
                GET: routeHandler(controlRoutes["/api/login/:id/status"].GET),
            },
            "/api/logout": {
                POST: routeHandler(controlRoutes["/api/logout"].POST),
            },
            "/api/providers": {
                GET: routeHandler(controlRoutes["/api/providers"].GET),
            },
            "/api/providers/disable": {
                POST: routeHandler(controlRoutes["/api/providers/disable"].POST),
            },
            "/api/providers/disabled": {
                GET: routeHandler(controlRoutes["/api/providers/disabled"].GET),
            },
            "/api/providers/enable": {
                POST: routeHandler(controlRoutes["/api/providers/enable"].POST),
            },
            "/api/snapshot": {
                GET: routeHandler(controlRoutes["/api/snapshot"].GET),
            },
            "/api/usage": {
                GET: routeHandler(controlRoutes["/api/usage"].GET),
            },
            "/api/version": {
                GET: routeHandler(controlRoutes["/api/version"].GET),
            },
            "/v1": routeHandler(brokerHandler),
            "/v1/*": routeHandler(brokerHandler),
        },
        fetch: routeHandler(dispatch),
        error(error) {
            logger.error("omp-auth-broker request failed", {
                error: error instanceof Error ? error.message : String(error),
            });
            return json({ error: "Internal Server Error" }, 500);
        },
    });
}

async function closeResources(
    { broker, server, usageServer }: Partial<ServeResources>,
    storage: AuthStorage,
): Promise<void> {
    const state: CleanupState = { failure: undefined, hasFailure: false };
    await closeResource(usageServer ? () => usageServer.stop(true) : undefined, state);
    await closeResource(server ? () => server.stop(true) : undefined, state);
    await closeResource(broker ? () => broker.close() : undefined, state);
    await closeResource(() => storage.close(), state);
    if (state.hasFailure) {
        throw state.failure;
    }
}

async function closeResource(operation: (() => unknown) | undefined, state: CleanupState): Promise<void> {
    if (!operation) {
        return;
    }
    try {
        await operation();
    } catch (error) {
        if (!state.hasFailure) {
            state.failure = error;
            state.hasFailure = true;
        }
    }
}

function startBroker(storage: AuthStorage): AuthBrokerServerHandle {
    return runAsAuthBroker(() =>
        startAuthBroker({
            storage,
            bind: "127.0.0.1:0",
            bearerTokens: [],
            version: VERSION,
        }),
    );
}

function createControlContext({ policy, store, storage }: AuthState, broker: AuthBrokerServerHandle): ControlContext {
    return {
        brokerBase: `http://127.0.0.1:${broker.port}`,
        policy,
        sessions: new Map(),
        storage,
        store,
    };
}

async function startServeResources({
    allowedHostname,
    mcpOAuth,
    policy,
    port,
    storage,
    store,
    usageApi,
}: StartServeResourcesOptions): Promise<ServeResources> {
    const resources: Partial<ServeResources> = {};
    try {
        const broker = startBroker(storage);
        resources.broker = broker;
        const server = await startPublicServer({
            allowedHostname,
            context: createControlContext({ policy, store, storage }, broker),
            mcpOAuth,
            port,
        });
        resources.server = server;
        resources.usageServer = usageApi && startUsageApi(usageApi, storage);
        return { ...resources, broker, server };
    } catch (error) {
        await closeResources(resources, storage);
        throw error;
    }
}

function createClose(resources: ServeResources, storage: AuthStorage): () => Promise<void> {
    let closePromise: Promise<void> | undefined;
    return () => (closePromise ??= closeResources(resources, storage));
}

async function watchForShutdown(close: () => Promise<void>): Promise<never> {
    let stopping = false;
    const shutdown = async (): Promise<void> => {
        if (stopping) {
            return;
        }
        stopping = true;

        try {
            await close();
        } finally {
            process.exit(0);
        }
    };

    process.once("SIGINT", () => {
        void shutdown();
    });
    process.once("SIGTERM", () => {
        void shutdown();
    });

    return await new Promise<never>(() => {});
}

// `authStorageOptions` is not part of `BrokerSettings` and is never read from `--settings=<path>`.
// It exists so embedders (e.g. the e2e screenshot suite) can seed `AuthStorage` hooks like `usageProviderResolver`.
export async function startServe(
    settings: BrokerSettings,
    authStorageOptions?: AuthStorageOptions,
): Promise<ServeHandle> {
    const { mcpOAuth = DEFAULT_MCP_OAUTH } = settings;
    const { policy, store, storage } = await openAuthStorage(settings, authStorageOptions);
    const resources = await startServeResources({
        allowedHostname: settings.hostname,
        mcpOAuth,
        policy,
        port: settings.port,
        storage,
        store,
        usageApi: settings.usageApi,
    });
    const usageUrl = resources.usageServer?.url.origin;
    const url = `http://${LOOPBACK_HOSTNAME}:${resources.server.port}`;
    logger.info("omp-auth-broker listening", {
        auth: "none (network-gated)",
        ui: "/",
        url,
        ...(usageUrl ? { usageUrl } : {}),
    });
    return { url, usageUrl, close: createClose(resources, storage) };
}

export async function runServe(flags: ServeFlags): Promise<never> {
    const settings = await loadSettings(flags.settings);
    setLogFormat(settings.logJson ? "json" : "pretty");
    const serve = await startServe(settings);
    return await watchForShutdown(serve.close);
}

function withHostCheck<RequestType extends Request, ResponseType>(
    handler: (request: RequestType) => ResponseType,
    allowedHostname?: string,
): (request: RequestType) => Response | ResponseType {
    return (request) => rejectDisallowedHost(request, allowedHostname) ?? handler(request);
}

function withRequestLogging<RequestType extends Request>(
    handler: (request: RequestType) => Response | Promise<Response>,
): (request: RequestType) => Promise<Response> {
    return async (request) => {
        const startedAt = performance.now();
        const { pathname } = new URL(request.url);
        try {
            const response = await handler(request);
            logIncomingRequest({ method: request.method, path: pathname, startedAt, status: response.status });
            return response;
        } catch (error) {
            logIncomingRequest({ error, method: request.method, path: pathname, startedAt });
            throw error;
        }
    };
}

function dispatch(request: Request): Response {
    const { pathname } = new URL(request.url);
    if (pathname === "/api" || pathname.startsWith("/api/")) {
        return json({ error: "Not found" }, 404);
    }

    return new Response("Not Found", { status: 404 });
}
