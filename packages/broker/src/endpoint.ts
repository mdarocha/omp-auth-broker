import type { Caller, IdentifyCaller } from "./identity";
import { elapsedMs, logIncomingRequest } from "./request-log";
import { json, rejectDisallowedHost } from "./http";
import type { AccessControl } from "./access";
import type { ActivityLog } from "./activity";
import { denied } from "./gate";
import type { ObservedUsageEntry } from "@oh-my-pi/pi-ai/usage";
import { observeModelCalls } from "./inference";
import { routeLabel } from "./route-label";

export interface Endpoint<RequestType extends Request = Bun.BunRequest> {
    /** Who may call it when the settings have an ACL: admins only, unless it checks the caller's grants itself. */
    audience?: "everyone";
    handle: (request: RequestType, caller: Caller | undefined) => Response | Promise<Response>;
}

/** Endpoints by route pattern and method. */
export type EndpointTable = Record<string, Partial<Record<"GET" | "POST", Endpoint>>>;

interface ResponderOptions {
    access: AccessControl;
    activity: ActivityLog;
    allowedHostname?: string;
    identify: IdentifyCaller;
}

export type Responder = <RequestType extends Request>(
    endpoint: Endpoint<RequestType>,
    route?: string,
) => (request: RequestType) => Promise<Response>;

/** Answers a request that failed unexpectedly, keeping the error for the log. */
async function settle(answer: () => Promise<Response>): Promise<{ error?: unknown; response: Response }> {
    try {
        return { response: await answer() };
    } catch (error) {
        return { error, response: json({ error: "Internal Server Error" }, 500) };
    }
}

/** Wraps endpoints with what every request gets: host check, caller, ACL, error response, log line, activity record. */
export function createResponder({ access, activity, allowedHostname, identify }: ResponderOptions): Responder {
    const answer = async <RequestType extends Request>(
        { audience, handle }: Endpoint<RequestType>,
        request: RequestType,
        caller: Caller | undefined,
    ): Promise<Response> => {
        const misdirected = rejectDisallowedHost(request, allowedHostname);
        if (misdirected) {
            return misdirected;
        }
        const isAllowed = audience === "everyone" || access.evaluate(caller).admin;
        return isAllowed ? handle(request, caller) : denied(caller, "manage it");
    };

    return (endpoint, route) => async (request) => {
        const startedAt = performance.now();
        const caller = await identify(request);
        const recorded = Promise.withResolvers<number | undefined>();
        const onModelCall = (entry: ObservedUsageEntry): void => {
            const durationMs = elapsedMs(startedAt);
            if (caller) {
                access.recordUsage(caller, [entry]);
            }
            // A reply that is not streamed reports its usage before the request is recorded.
            void recorded.promise.then((id) => id && activity.recordModelCall(id, entry, durationMs));
        };

        const { error, response } = await observeModelCalls(onModelCall, () =>
            settle(() => answer(endpoint, request, caller)),
        );
        const { pathname } = new URL(request.url);
        const outcome = { method: request.method, status: response.status };
        logIncomingRequest({ ...outcome, error, path: pathname, startedAt });
        recorded.resolve(
            activity.recordRequest(caller, {
                ...outcome,
                durationMs: elapsedMs(startedAt),
                path: route ?? routeLabel(pathname),
            }),
        );
        return response;
    };
}

/** The table as `routes` of `Bun.serve`. */
export function bindEndpoints(table: EndpointTable, respond: Responder) {
    return Object.fromEntries(
        Object.entries(table).map(([route, methods]) => [
            route,
            Object.fromEntries(Object.entries(methods).map(([method, endpoint]) => [method, respond(endpoint, route)])),
        ]),
    );
}
