const BROKER_ROUTE =
    /^\/v1\/(?:snapshot(?:\/stream)?|usage(?:\/(?:history|observed|clients|stale))?|credentials\/disabled|credential(?:\/\d+\/(?:refresh|disable|disable-if-matches|blocks?))?)$/;
const INFERENCE_ROUTE = /^\/v1\/(?:chat\/completions|messages|models|responses)$/;
const LOGIN_CODE_ROUTE = /^\/api\/login\/[^/]+\/code$/;

/**
 * Path to keep in the activity log, or `undefined` for health checks and the UI's own polling.
 * Unknown paths are not kept verbatim, because they can carry a caller's secrets.
 */
export function routeLabel({ method, url }: Request): string | undefined {
    const { pathname } = new URL(url);
    if (pathname === "/v1/healthz" || (method === "GET" && !pathname.startsWith("/v1"))) {
        return undefined;
    }
    if (LOGIN_CODE_ROUTE.test(pathname)) {
        return "/api/login/:id/code";
    }
    const isKnown = pathname.startsWith("/api/") || BROKER_ROUTE.test(pathname) || INFERENCE_ROUTE.test(pathname);
    return isKnown ? pathname : "<unrouted>";
}
