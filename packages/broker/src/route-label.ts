const KNOWN_ROUTE =
    /^\/v1\/(?:healthz|snapshot(?:\/stream)?|usage(?:\/(?:history|observed|clients|stale))?|credentials\/disabled|credential(?:\/\d+\/(?:refresh|disable|disable-if-matches|blocks?))?|chat\/completions|messages|models|responses)$/;

/** Path to keep in the activity log. An unknown one is not kept verbatim, because it can carry a caller's secrets. */
export function routeLabel(pathname: string): string {
    return KNOWN_ROUTE.test(pathname) ? pathname : "<unrouted>";
}
