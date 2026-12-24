import type { AuthStorageOptions, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { openLocalAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import type { AuthBrokerServerHandle } from "@oh-my-pi/pi-ai/auth-broker";
import type { AuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai";

import { createCallerIdentifier, DEFAULT_TAILSCALE_SOCKET } from "./identity";
import { createInferenceRouter, handleInferenceRequest, recordInferenceUsage } from "./inference";
import { denied, handleBrokerRequest } from "./gate";
import { json, rejectDisallowedHost } from "./http";
import { loadProviderPolicy, withProviderPolicy } from "./provider-policy";
import { OPENROUTER_PROVIDER, openRouterUsageProvider } from "./openrouter-usage";
import { runAsAuthBroker, setLogFormat } from "./logging";
import { buildControlRoutes } from "./routes";
import { createAccessControl } from "./access";
import { declineMcpUpload } from "./mcp-upload";
import { defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import { refreshBrokerOAuthCredential } from "./mcp-refresh";

import type { BrokerSettings, McpOAuthOwner, UsageApiSettings } from "./settings";
import type { Caller, IdentifyCaller } from "./identity";
import type { AccessControl } from "./access";
import type { Acl } from "./acl";
import type { ActivityLog } from "./activity";
import type { ControlContext } from "./control";
import { loadSettings } from "./settings";
import { logIncomingRequest } from "./request-log";
import { openActivityLog } from "./activity";
import type { ProviderPolicy } from "./provider-policy";
import { routeLabel } from "./route-label";
import { startUsageApi } from "./usage-api";
import uiIndex from "../../ui/index.html";

const LOOPBACK_HOSTNAME = "127.0.0.1";
// Bun's maximum. A model can think for minutes before its first token; the default closes the connection after 10 seconds.
const IDLE_TIMEOUT_SECONDS = 255;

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

/** Who may call a route when the settings have an ACL. The `/v1/*` routes check the caller's grants themselves. */
type RouteAudience = "admins" | "everyone";

type CallerHandler<RequestType extends Request> = (
    request: RequestType,
    caller: Caller | undefined,
) => Response | Promise<Response>;

interface PublicServerOptions {
    allowedHostname?: string;
    context: ControlContext;
    identify: IdentifyCaller;
    inference: AuthGatewayRouter;
    mcpOAuth: McpOAuthOwner;
    port: number;
}

interface CleanupState {
    failure: unknown;
    hasFailure: boolean;
}

interface ServeResources {
    access: AccessControl;
    activity: ActivityLog;
    broker: AuthBrokerServerHandle;
    inference: AuthGatewayRouter;
    server: Bun.Server<undefined>;
    usageServer?: Bun.Server<undefined>;
}

interface StartServeResourcesOptions {
    acl?: Acl;
    allowedHostname?: string;
    identify: IdentifyCaller;
    mcpOAuth: McpOAuthOwner;
    policy: ProviderPolicy;
    port: number;
    storage: AuthStorage;
    store: SqliteAuthCredentialStore;
    usageApi?: UsageApiSettings;
}

async function openAuthStorage(mcpOAuth: McpOAuthOwner, authStorageOptions?: AuthStorageOptions): Promise<AuthState> {
    const policy = await loadProviderPolicy(mcpOAuth);
    const store = recordInferenceUsage(await openLocalAuthCredentialStore());
    // `authStorageOptions` can override any of these defaults (e.g. the e2e screenshot suite overrides `usageProviderResolver`).
    // The mcp_oauth:* refresh override must stay the default: the headless broker never loads the MCP manager that would otherwise provide it.
    const storage = new AuthStorage(withProviderPolicy(store, policy), {
        refreshOAuthCredential: (...args) => {
            const [provider, , credential, signal, reason] = args;
            return refreshBrokerOAuthCredential(provider, credential, { reason, signal });
        },
        refreshOAuthCredentialMints: true,
        usageProviderResolver: (provider) =>
            provider === OPENROUTER_PROVIDER ? openRouterUsageProvider : defaultUsageProvider(provider),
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
    identify,
    inference,
    mcpOAuth,
    port,
}: PublicServerOptions): Promise<Bun.Server<undefined>> {
    const controlRoutes = buildControlRoutes(context);
    const routeHandler = <RequestType extends Request>(
        handler: CallerHandler<RequestType>,
        audience: RouteAudience = "admins",
    ) => withRequestLogging(withHostCheck(withCaller(handler, audience, { context, identify }), allowedHostname));
    const brokerHandler: CallerHandler<Request> = async (request, caller) => {
        const isDeclinable = mcpOAuth === "client" && context.access.evaluate(caller).known;
        const declined = isDeclinable ? await declineMcpUpload(request) : undefined;
        return declined ?? handleBrokerRequest(request, caller, context);
    };
    const inferenceHandler = routeHandler<Request>(
        (request, caller) => handleInferenceRequest(request, caller, { access: context.access, router: inference }),
        "everyone",
    );
    return Bun.serve({
        hostname: LOOPBACK_HOSTNAME,
        idleTimeout: IDLE_TIMEOUT_SECONDS,
        port,
        routes: {
            "/": uiIndex,
            "/api/activity": {
                GET: routeHandler(controlRoutes["/api/activity"].GET, "everyone"),
            },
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
                GET: routeHandler(controlRoutes["/api/version"].GET, "everyone"),
            },
            "/api/whoami": {
                GET: routeHandler(controlRoutes["/api/whoami"].GET, "everyone"),
            },
            "/v1": routeHandler(brokerHandler, "everyone"),
            "/v1/*": routeHandler(brokerHandler, "everyone"),
            "/v1/chat/completions": { POST: inferenceHandler },
            "/v1/messages": { POST: inferenceHandler },
            "/v1/models": { GET: inferenceHandler },
            "/v1/responses": { POST: inferenceHandler },
        },
        fetch: routeHandler(dispatch, "everyone"),
        error(error) {
            logger.error("omp-auth-broker request failed", {
                error: error instanceof Error ? error.message : String(error),
            });
            return json({ error: "Internal Server Error" }, 500);
        },
    });
}

async function closeResources(
    { access, activity, broker, inference, server, usageServer }: Partial<ServeResources>,
    storage: AuthStorage,
): Promise<void> {
    const state: CleanupState = { failure: undefined, hasFailure: false };
    await closeResource(usageServer ? () => usageServer.stop(true) : undefined, state);
    await closeResource(server ? () => server.stop(true) : undefined, state);
    await closeResource(inference ? () => inference.close() : undefined, state);
    await closeResource(broker ? () => broker.close() : undefined, state);
    await closeResource(access?.close, state);
    await closeResource(activity?.close, state);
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

function createControlContext(
    { access, activity, policy, store, storage }: AuthState & Pick<ControlContext, "access" | "activity">,
    broker: AuthBrokerServerHandle,
): ControlContext {
    return {
        access,
        activity,
        brokerBase: `http://127.0.0.1:${broker.port}`,
        policy,
        sessions: new Map(),
        storage,
        store,
    };
}

async function startGuardedBroker(
    acl: Acl | undefined,
    storage: AuthStorage,
    resources: Partial<ServeResources>,
): Promise<Pick<ServeResources, "access" | "activity" | "broker">> {
    const activity = await openActivityLog();
    resources.activity = activity;
    const access = createAccessControl(acl, activity);
    resources.access = access;
    const broker = startBroker(storage);
    resources.broker = broker;
    return { access, activity, broker };
}

async function startServeResources({
    acl,
    allowedHostname,
    identify,
    mcpOAuth,
    policy,
    port,
    storage,
    store,
    usageApi,
}: StartServeResourcesOptions): Promise<ServeResources> {
    const resources: Partial<ServeResources> & Pick<ServeResources, "inference"> = {
        inference: createInferenceRouter(storage),
    };
    try {
        const { access, activity, broker } = await startGuardedBroker(acl, storage, resources);
        const server = await startPublicServer({
            allowedHostname,
            context: createControlContext({ access, activity, policy, store, storage }, broker),
            identify,
            inference: resources.inference,
            mcpOAuth,
            port,
        });
        resources.server = server;
        resources.usageServer = usageApi && startUsageApi(usageApi, storage);
        return { ...resources, access, activity, broker, server };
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
    const { mcpOAuth = "broker" } = settings;
    const { policy, store, storage } = await openAuthStorage(mcpOAuth, authStorageOptions);
    const resources = await startServeResources({
        acl: settings.acl,
        allowedHostname: settings.hostname,
        identify: createCallerIdentifier(settings.tailscaleSocket ?? DEFAULT_TAILSCALE_SOCKET),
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
        auth: settings.acl ? "Tailscale identity (ACL)" : "none (network-gated)",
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

function withCaller<RequestType extends Request>(
    handler: CallerHandler<RequestType>,
    audience: RouteAudience,
    { context: { access, activity }, identify }: Pick<PublicServerOptions, "context" | "identify">,
): (request: RequestType) => Promise<Response> {
    return async (request) => {
        const startedAt = performance.now();
        const caller = await identify(request);
        const isAllowed = audience === "everyone" || access.evaluate(caller).admin;
        const response = isAllowed ? await handler(request, caller) : denied(caller, "manage it");
        const path = routeLabel(request);
        if (path !== undefined) {
            const durationMs = Math.round(performance.now() - startedAt);
            activity.recordRequest(caller, { durationMs, method: request.method, path, status: response.status });
        }
        return response;
    };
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
