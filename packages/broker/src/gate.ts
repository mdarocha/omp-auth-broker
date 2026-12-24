import type { AccessControl, CallerAccess } from "./access";
import { isRecord, json } from "./http";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import type { Caller } from "./identity";
import { clientUsageReportRequestSchema } from "@oh-my-pi/pi-ai/auth-broker/wire-schemas";
import { declineMcpUpload } from "./mcp-upload";
import { filterSnapshot } from "./snapshot-filter";
import { filterSnapshotStream } from "./snapshot-stream";
import { parseGenerationTag } from "@oh-my-pi/pi-ai/auth-broker/protocol";
import { proxyToBroker } from "./proxy";

const CREDENTIAL_ROUTE = /^\/v1\/credential\/(\d+)\/(refresh|block|blocks|disable|disable-if-matches)$/;
const HEALTH_PATH = "/v1/healthz";
const FORBIDDEN = 403;

interface GateContext {
    access: AccessControl;
    brokerBase: string;
    storage: AuthStorage;
}

interface GatedRequest extends GateContext {
    caller: Caller | undefined;
    callerAccess: CallerAccess;
    pathname: string;
    request: Request;
}

export function describeCaller(caller: Caller | undefined): string {
    return caller?.id ?? "an unidentified caller";
}

export function denied(caller: Caller | undefined, action: string): Response {
    return json({ error: `The ACL of this broker does not let ${describeCaller(caller)} ${action}` }, FORBIDDEN);
}

/** `response` with another JSON body. The headers that described the old body are dropped. */
function withBody(response: Response, body: unknown): Response {
    const headers = new Headers(response.headers);
    headers.delete("content-length");
    return Response.json(body, { headers, status: response.status });
}

/** Keeps the items of the list `key` whose provider is granted. */
async function proxyFilteredList({ brokerBase, callerAccess, request }: GatedRequest, key: string): Promise<Response> {
    const response = await proxyToBroker(request, brokerBase);
    if (!response.ok) {
        return response;
    }

    const body: unknown = await response.json();
    const items = isRecord(body) ? body[key] : undefined;
    if (!isRecord(body) || !Array.isArray(items)) {
        throw new TypeError(`The internal broker sent no ${key}`);
    }
    const granted = items.filter(
        (item) => isRecord(item) && typeof item.provider === "string" && callerAccess.isGranted(item.provider),
    );
    return withBody(response, { ...body, [key]: granted });
}

/** Request headers with the client's generation translated back to the internal broker's. */
function unshiftGeneration(source: Headers, revision: number): Headers {
    const headers = new Headers(source);
    const generation = parseGenerationTag(headers.get("if-none-match"));
    headers.delete("if-none-match");
    if (generation !== undefined && generation >= revision) {
        headers.set("if-none-match", `"${generation - revision}"`);
    }
    return headers;
}

/**
 * Serve the credentials that are available to the caller.
 * Generations are shifted by the access revision, so a client's conditional poll also notices a spent budget.
 */
async function serveSnapshot({ access, brokerBase, callerAccess, request }: GatedRequest): Promise<Response> {
    const revision = access.revision();
    const headers = unshiftGeneration(request.headers, revision);
    const response = await proxyToBroker(new Request(request, { headers }), brokerBase);
    const generation = parseGenerationTag(response.headers.get("etag"));
    if (generation !== undefined) {
        response.headers.set("etag", `"${generation + revision}"`);
    }
    return response.ok ? withBody(response, filterSnapshot(await response.json(), callerAccess, revision)) : response;
}

function useCredential(gated: GatedRequest, id: number, action: string | undefined): Response | Promise<Response> {
    const { brokerBase, caller, callerAccess, request, storage } = gated;
    const entry = storage.credentials.snapshot().credentials.find((candidate) => candidate.id === id);
    if (!entry || !callerAccess.isAvailable(entry.provider)) {
        return json({ error: `No credential with id=${id}` }, 404);
    }
    if (action?.startsWith("disable") && !callerAccess.admin) {
        return denied(caller, "disable shared credentials");
    }
    return proxyToBroker(request, brokerBase);
}

async function uploadCredential({ brokerBase, caller, callerAccess, request }: GatedRequest): Promise<Response> {
    if (callerAccess.admin) {
        return proxyToBroker(request, brokerBase);
    }

    // Declined, an MCP login stays in the caller's own agent.db instead of replacing the shared one.
    return (await declineMcpUpload(request)) ?? denied(caller, "add shared credentials");
}

type GatedHandler = (gated: GatedRequest) => Response | Promise<Response>;

const forward: GatedHandler = ({ brokerBase, request }) => proxyToBroker(request, brokerBase);

const GATED_ROUTES: Record<string, GatedHandler> = {
    "GET /v1/credentials/disabled": (gated) => proxyFilteredList(gated, "disabled"),
    "GET /v1/snapshot": serveSnapshot,
    "GET /v1/snapshot/stream": filterSnapshotStream,
    "GET /v1/usage": (gated) => proxyFilteredList(gated, "reports"),
    "GET /v1/usage/history": (gated) => proxyFilteredList(gated, "entries"),
    "POST /v1/credential": uploadCredential,
    "POST /v1/usage/observed": forward,
    "POST /v1/usage/stale": forward,
};

/** Answer a `/v1/*` request within the caller's grants. Routes this does not know are for admins only. */
function gateBrokerRequest(gated: GatedRequest): Response | Promise<Response> {
    const { caller, callerAccess, pathname, request } = gated;
    const [, id, action] = CREDENTIAL_ROUTE.exec(pathname) ?? [];
    if (id !== undefined) {
        return useCredential(gated, Number(id), action);
    }

    const route = `${request.method} ${pathname}`;
    const handler = Object.hasOwn(GATED_ROUTES, route) ? GATED_ROUTES[route] : undefined;
    if (handler) {
        return handler(gated);
    }
    return callerAccess.admin ? forward(gated) : denied(caller, `use ${pathname}`);
}

async function readObservedUsage(request: Request, pathname: string) {
    if (request.method !== "POST" || pathname !== "/v1/usage/observed") {
        return undefined;
    }
    const body: unknown = await request
        .clone()
        .json()
        .catch(() => undefined);
    return clientUsageReportRequestSchema.allows(body) ? body.entries : undefined;
}

/** Proxy a `/v1/*` request to the internal broker, enforcing the ACL and recording the usage it reports. */
export async function handleBrokerRequest(
    request: Request,
    caller: Caller | undefined,
    context: GateContext,
): Promise<Response> {
    const { access, brokerBase } = context;
    const { pathname } = new URL(request.url);
    const callerAccess = access.evaluate(caller);
    if (!callerAccess.known && pathname !== HEALTH_PATH) {
        return denied(caller, "use it");
    }

    const usage = await readObservedUsage(request, pathname);
    const response =
        access.enabled && pathname !== HEALTH_PATH
            ? await gateBrokerRequest({ ...context, caller, callerAccess, pathname, request })
            : await proxyToBroker(request, brokerBase);
    if (caller && usage && response.ok) {
        access.recordUsage(caller, usage);
    }
    return response;
}
