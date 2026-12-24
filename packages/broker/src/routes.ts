import { getOAuthProviders, PASTE_CODE_LOGIN_PROVIDERS } from "@oh-my-pi/pi-ai";
import { loginRiskWarning } from "@oh-my-pi/pi-ai/oauth";
import type { OAuthProviderId } from "@oh-my-pi/pi-ai";

import {
    buildLoginController,
    createLoginSession,
    createStartSignal,
    PASTE_KEY_LOGIN_PROVIDERS,
    resolveLoginCode,
    runLoginFlow,
} from "./login-session";
import { fetchBroker, forwardUpstream } from "./proxy";
import { isRecord, json, readJsonBody } from "./http";
import type { LoginSession, LoginStartResult } from "./login-session";
import type { Caller } from "./identity";
import type { ControlContext } from "./control";
import { getBuildCommit } from "./build-info";

const REMOVED_CAUSE = "removed via web ui";

export function buildControlRoutes(context: ControlContext) {
    return {
        "/api/activity": {
            GET: (_request: Request, caller?: Caller) => activityRoute(context, caller),
        },
        "/api/login": {
            POST: (request: Request) => loginRoute(request, context),
        },
        "/api/login/:id/code": {
            POST: (request: Bun.BunRequest<"/api/login/:id/code">) => loginCodeRoute(request, context),
        },
        "/api/login/:id/status": {
            GET: (request: Bun.BunRequest<"/api/login/:id/status">) => loginStatusRoute(request, context),
        },
        "/api/logout": {
            POST: (request: Request) => logoutRoute(request, context),
        },
        "/api/providers": {
            GET: providersRoute,
        },
        "/api/providers/disable": {
            POST: (request: Request) => setProviderDisabledRoute(request, context, true),
        },
        "/api/providers/disabled": {
            GET: () => json(context.policy.disabledProviders()),
        },
        "/api/providers/enable": {
            POST: (request: Request) => setProviderDisabledRoute(request, context, false),
        },
        "/api/snapshot": {
            GET: () => snapshotRoute(context),
        },
        "/api/usage": {
            GET: () => usageRoute(context),
        },
        "/api/version": {
            GET: versionRoute,
        },
        "/api/whoami": {
            GET: (_request: Request, caller?: Caller) => whoamiRoute(context, caller),
        },
    };
}

/** Admins see every caller; anyone else sees only their own activity. */
function activityRoute({ access, activity }: ControlContext, caller?: Caller): Response {
    const { admin } = access.evaluate(caller);
    if (!admin && !caller) {
        return json({ requests: [], usage: [] });
    }

    const id = admin ? undefined : caller?.id;
    return json({ requests: activity.recentRequests(id), usage: activity.usageByCaller(id) });
}

function whoamiRoute({ access }: ControlContext, caller?: Caller): Response {
    const { admin, limits, targets } = access.evaluate(caller);
    return json({ acl: access.enabled, admin, caller: caller ?? null, limits, targets });
}

async function versionRoute(): Promise<Response> {
    return json({ commit: await getBuildCommit() });
}

function providersRoute(): Response {
    return json(
        getOAuthProviders().map((provider) => ({
            id: provider.id,
            name: provider.name,
            pasteCode: PASTE_CODE_LOGIN_PROVIDERS.has(provider.id),
            pasteKey: PASTE_KEY_LOGIN_PROVIDERS.has(provider.id),
            riskWarning: loginRiskWarning(provider.id),
        })),
    );
}

async function setProviderDisabledRoute(
    request: Request,
    context: ControlContext,
    disabled: boolean,
): Promise<Response> {
    const submission = await readProviderId(request);
    if (submission instanceof Response) {
        return submission;
    }

    await context.policy.setDisabled(submission.providerId, disabled);
    await context.storage.credentials.reload();
    return json({ ok: true });
}

async function snapshotRoute(context: ControlContext): Promise<Response> {
    return forwardUpstream(await fetchBroker(context.brokerBase, "/v1/snapshot"));
}

interface UsagePayload {
    generatedAt: unknown;
    reports: unknown;
}

interface ClientsPayload {
    clients: unknown;
}

function isUsagePayload(value: unknown): value is UsagePayload {
    return isRecord(value) && "generatedAt" in value && "reports" in value;
}

function isClientsPayload(value: unknown): value is ClientsPayload {
    return isRecord(value) && "clients" in value;
}

async function fetchUsageSnapshot(context: ControlContext): Promise<Response> {
    const sinceMs = Date.now() - 30 * 24 * 60 * 60 * 1000;
    const [usageResponse, clientsResponse] = await Promise.all([
        fetchBroker(context.brokerBase, "/v1/usage"),
        fetchBroker(context.brokerBase, `/v1/usage/clients?sinceMs=${sinceMs}`),
    ]);

    if (!usageResponse.ok || !clientsResponse.ok) {
        return json({ error: "The internal broker could not provide usage data" }, 502);
    }

    const [usagePayload, clientsPayload] = await Promise.all([usageResponse.json(), clientsResponse.json()]);
    if (!isUsagePayload(usagePayload) || !isClientsPayload(clientsPayload)) {
        return json({ error: "The internal broker could not provide usage data" }, 502);
    }

    return json({
        clients: clientsPayload.clients,
        generatedAt: usagePayload.generatedAt,
        reports: usagePayload.reports,
    });
}

async function usageRoute(context: ControlContext): Promise<Response> {
    return fetchUsageSnapshot(context);
}

function startLoginFlow(context: ControlContext, provider: OAuthProviderId): Promise<LoginStartResult> {
    const { sessionId, session } = createLoginSession(context.sessions);
    const { started, resolveStart, failStart } = createStartSignal();

    const completeStart = (): void => {
        if (!session.url) {
            const error = new Error("OAuth provider did not provide an authorization URL");
            session.state = "error";
            session.message = error.message;
            failStart(error);
            return;
        }
        const result: LoginStartResult = {
            sessionId,
            url: session.url,
            ...(session.instructions ? { instructions: session.instructions } : {}),
            needsCode: session.needsCode,
        };
        resolveStart(result);
    };

    const controller = buildLoginController({ completeStart, provider, session });
    runLoginFlow({ completeStart, controller, failStart, provider, session, storage: context.storage });

    return started;
}

async function loginRoute(request: Request, context: ControlContext): Promise<Response> {
    const submission = await readProviderRequest(request);
    if (submission instanceof Response) {
        return submission;
    }

    const { body, provider } = submission;
    if (context.policy.isDisabled(provider)) {
        return json({ error: "This provider is disabled. Enable it before connecting an account." }, 409);
    }

    const riskWarning = loginRiskWarning(provider);
    if (riskWarning !== undefined && body.acceptRisk !== true) {
        return json({ error: riskWarning }, 400);
    }

    return json(await startLoginFlow(context, provider));
}

function loginStatusRoute(request: Bun.BunRequest<"/api/login/:id/status">, context: ControlContext): Response {
    const session = context.sessions.get(request.params.id);
    if (!session) {
        return json({ error: "Login session not found" }, 404);
    }

    return json({
        ...(session.message ? { message: session.message } : {}),
        needsCode: session.needsCode,
        state: session.state,
    });
}

async function readLoginCodeSubmission(
    request: Bun.BunRequest<"/api/login/:id/code">,
    context: ControlContext,
): Promise<{ code: string; session: LoginSession } | Response> {
    const session = context.sessions.get(request.params.id);
    if (!session || !session.resolveInput) {
        return json({ error: "No code input is pending for this login session" }, 404);
    }

    const body = await readJsonBody(request);
    if (body instanceof Response) {
        return body;
    }
    if (!isRecord(body) || typeof body.code !== "string" || !body.code.trim()) {
        return json({ error: "A non-empty code is required" }, 400);
    }

    return { code: body.code.trim(), session };
}

async function loginCodeRoute(
    request: Bun.BunRequest<"/api/login/:id/code">,
    context: ControlContext,
): Promise<Response> {
    const submission = await readLoginCodeSubmission(request, context);
    if (submission instanceof Response) {
        return submission;
    }

    resolveLoginCode(submission.session, submission.code);
    return json({ ok: true });
}

/** Removes the account with the submitted id, or every account of the provider without one. */
async function removeAccounts({ store }: ControlContext, { body, providerId }: ProviderSubmission): Promise<boolean> {
    if (body.id === undefined) {
        await store.deleteAuthCredentials(providerId, REMOVED_CAUSE);
        return true;
    }

    const account = store.listAuthCredentials(providerId).find(({ id }) => id === body.id);
    return account !== undefined && store.deleteAuthCredential(account.id, REMOVED_CAUSE);
}

async function logoutRoute(request: Request, context: ControlContext): Promise<Response> {
    // API key and `mcp_oauth:*` accounts have ids that are not OAuth login providers.
    const submission = await readProviderId(request);
    if (submission instanceof Response) {
        return submission;
    }

    if (!(await removeAccounts(context, submission))) {
        return json({ error: "Account not found" }, 404);
    }
    await context.storage.credentials.reload();
    return json({ ok: true });
}

interface ProviderRequest {
    body: Record<string, unknown>;
    provider: OAuthProviderId;
}

interface ProviderSubmission {
    body: Record<string, unknown>;
    providerId: string;
}

async function readProviderId(request: Request): Promise<ProviderSubmission | Response> {
    const body = await readJsonBody(request);
    if (body instanceof Response) {
        return body;
    }

    if (!isRecord(body) || typeof body.provider !== "string" || !body.provider) {
        return json({ error: "A provider is required" }, 400);
    }

    return { body, providerId: body.provider };
}

async function readProviderRequest(request: Request): Promise<ProviderRequest | Response> {
    const submission = await readProviderId(request);
    if (submission instanceof Response) {
        return submission;
    }

    const { body, providerId } = submission;
    const provider = getOAuthProviders().find((candidate) => candidate.id === providerId);
    if (!provider) {
        return json({ error: "Unknown OAuth provider" }, 400);
    }

    return { body, provider: provider.id };
}
