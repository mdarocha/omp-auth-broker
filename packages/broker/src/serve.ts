import type { AuthStorageOptions, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { logger, VERSION } from "@oh-my-pi/pi-utils";
import { openLocalAuthCredentialStore, startAuthBroker } from "@oh-my-pi/pi-ai/auth-broker";
import type { AuthBrokerServerHandle } from "@oh-my-pi/pi-ai/auth-broker";
import type { AuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { AuthStorage } from "@oh-my-pi/pi-ai";

import { bindEndpoints, createResponder } from "./endpoint";
import type { BrokerSettings, McpOAuthOwner } from "./settings";
import { createCallerIdentifier, DEFAULT_TAILSCALE_SOCKET } from "./identity";
import { createInferenceRouter, handleInferenceRequest, recordInferenceUsage } from "./inference";
import { loadProviderPolicy, withProviderPolicy } from "./provider-policy";
import { OPENROUTER_PROVIDER, openRouterUsageProvider } from "./openrouter-usage";
import { runAsAuthBroker, setLogFormat } from "./logging";

import type { ControlContext } from "./control";
import { controlEndpoints } from "./routes";
import { createAccessControl } from "./access";
import { createModelCatalog } from "./model-catalog";
import { declineMcpUpload } from "./mcp-upload";
import { defaultUsageProvider } from "@oh-my-pi/pi-ai/usage/registry";
import type { Endpoint } from "./endpoint";
import faviconIco from "../../ui/src/icons/favicon.ico" with { type: "file" };
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { handleBrokerRequest } from "./gate";
import { json } from "./http";
import { loadSettings } from "./settings";
import type { ModelCatalog } from "./model-catalog";
import { openActivityLog } from "./activity";
import type { ProviderPolicy } from "./provider-policy";
import { refreshBrokerOAuthCredential } from "./mcp-refresh";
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

function startPublicServer(
    { hostname, mcpOAuth, port, tailscaleSocket = DEFAULT_TAILSCALE_SOCKET }: BrokerSettings,
    context: ControlContext,
    { catalog, router }: { catalog: ModelCatalog; router: AuthGatewayRouter },
): Bun.Server<undefined> {
    const { access, activity, storage } = context;
    const respond = createResponder({
        access,
        activity,
        allowedHostname: hostname,
        identify: createCallerIdentifier(tailscaleSocket),
    });
    const inference: Endpoint = {
        audience: "everyone",
        handle: (request, caller) => handleInferenceRequest(request, caller, { access, catalog, router, storage }),
    };
    const broker = respond<Request>({
        audience: "everyone",
        handle: async (request, caller) => {
            const isDeclinable = mcpOAuth === "client" && access.evaluate(caller).known;
            const declined = isDeclinable ? await declineMcpUpload(request) : undefined;
            return declined ?? handleBrokerRequest(request, caller, context);
        },
    });
    const endpoints = {
        ...controlEndpoints(context),
        "/v1/chat/completions": { POST: inference },
        "/v1/messages": { POST: inference },
        "/v1/models": { GET: inference },
        "/v1/responses": { POST: inference },
    };

    return Bun.serve({
        hostname: LOOPBACK_HOSTNAME,
        idleTimeout: IDLE_TIMEOUT_SECONDS,
        port,
        routes: {
            ...bindEndpoints(endpoints, respond),
            "/": uiIndex,
            "/favicon.ico": () =>
                new Response(Bun.file(faviconIco), {
                    headers: { "cache-control": "public, max-age=86400", "content-type": "image/x-icon" },
                }),
            "/requests": uiIndex,
            "/v1": broker,
            "/v1/*": broker,
        },
        fetch: respond<Request>({ audience: "everyone", handle: () => json({ error: "Not found" }, 404) }),
    });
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

interface Servers {
    server: Bun.Server<undefined>;
    usageServer?: Bun.Server<undefined>;
}

/** Starts everything on top of the vault. `resources` closes it again, last first. */
async function startServers(
    settings: BrokerSettings,
    { policy, store, storage }: AuthState,
    { modelFetch, resources }: { modelFetch?: FetchImpl; resources: AsyncDisposableStack },
): Promise<Servers> {
    const activity = resources.adopt(await openActivityLog(), (log) => log.close());
    const access = resources.adopt(createAccessControl(settings.acl, activity), (control) => control.close());
    const broker = resources.adopt(startBroker(storage), (handle) => handle.close());
    const catalog = resources.adopt(createModelCatalog(storage, modelFetch), (models) => models.close());
    const router = resources.adopt(createInferenceRouter({ catalog, storage }), (gateway) => gateway.close());
    const context: ControlContext = {
        access,
        activity,
        brokerBase: `http://127.0.0.1:${broker.port}`,
        policy,
        sessions: new Map(),
        storage,
        store,
    };
    const server = resources.adopt(startPublicServer(settings, context, { catalog, router }), (listener) =>
        listener.stop(true),
    );
    const usageServer = settings.usageApi && startUsageApi(settings.usageApi, storage);
    resources.defer(() => usageServer?.stop(true));
    return { server, usageServer };
}

// `authStorageOptions` is not part of `BrokerSettings` and is never read from `--settings=<path>`.
// It exists so embedders (e.g. the e2e screenshot suite) can seed `AuthStorage` hooks like `usageProviderResolver`.
// `modelFetch` asks providers for their models. omp's default one refuses to run in `bun test`.
export async function startServe(
    settings: BrokerSettings,
    authStorageOptions?: AuthStorageOptions,
    modelFetch?: FetchImpl,
): Promise<ServeHandle> {
    const auth = await openAuthStorage(settings.mcpOAuth ?? "broker", authStorageOptions);
    await using startup = new AsyncDisposableStack();
    startup.defer(() => auth.storage.close());
    const { server, usageServer } = await startServers(settings, auth, { modelFetch, resources: startup });

    const usageUrl = usageServer?.url.origin;
    const url = `http://${LOOPBACK_HOSTNAME}:${server.port}`;
    logger.info("omp-auth-broker listening", {
        auth: settings.acl ? "Tailscale identity (ACL)" : "none (network-gated)",
        ui: "/",
        url,
        ...(usageUrl ? { usageUrl } : {}),
    });

    const resources = startup.move();
    let closed: Promise<void> | undefined;
    return { url, usageUrl, close: () => (closed ??= resources.disposeAsync()) };
}

export async function runServe(flags: ServeFlags): Promise<never> {
    const settings = await loadSettings(flags.settings);
    setLogFormat(settings.logJson ? "json" : "pretty");
    const serve = await startServe(settings);
    return await watchForShutdown(serve.close);
}
