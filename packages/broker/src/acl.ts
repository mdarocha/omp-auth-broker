import { isManagedMcpOAuthCredentialId, mcpOAuthServerUrlFromCredentialId } from "./mcp-refresh";
import type { Caller } from "./identity";
import { isRecord } from "./http";
import { ACTIVITY_RETENTION_MS as MAX_WINDOW_MS } from "./activity";

const ADMIN_TARGET = "broker:admin";
const PROVIDER_PREFIX = "provider:";
const MCP_PREFIX = "mcp:";
const GROUP_PREFIX = "group:";
const TAG_PREFIX = "tag:";
const WINDOW_PATTERN = /^([1-9]\d*)([mhd])$/;
const WINDOW_UNIT_MS: Record<string, number> = { d: 86_400_000, h: 3_600_000, m: 60_000 };
const LIMIT_METRICS = ["tokens", "requests", "costUsd"] as const;

export type LimitMetric = (typeof LIMIT_METRICS)[number];

/** Budget of each caller over a sliding window. At least one metric is set. */
export type Limit = Partial<Record<LimitMetric, number>> & { window: string; windowMs: number };

/** Like a Tailscale grant: every caller in `src` may use everything in `dst`. Grants only ever add access. */
export interface Grant {
    dst: string[];
    limits: Limit[];
    src: string[];
}

export interface Acl {
    grants: Grant[];
    groups: Record<string, string[]>;
}

function invalid(key: string, expected: string): Error {
    return new Error(`Invalid settings key "${key}": expected ${expected}`);
}

/** Refuses unknown keys, because a misspelt `limits` would otherwise grant unlimited access. */
function readObject(key: string, value: unknown, allowedKeys: readonly string[]): Record<string, unknown> {
    if (!isRecord(value) || Array.isArray(value)) {
        throw invalid(key, "an object");
    }
    const unknownKey = Object.keys(value).find((name) => !allowedKeys.includes(name));
    if (unknownKey !== undefined) {
        throw invalid(`${key}.${unknownKey}`, `only the keys ${allowedKeys.join(", ")}`);
    }
    return value;
}

function readStrings(key: string, value: unknown): string[] {
    if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string")) {
        throw invalid(key, "a non-empty array of strings");
    }
    return value;
}

function isUserSelector(selector: string): boolean {
    return /^[^\s@:]+@[^\s@*]+$/.test(selector) && (!selector.includes("*") || selector.startsWith("*@"));
}

function readGroups(value: unknown): Record<string, string[]> {
    if (value === undefined) {
        return {};
    }
    if (!isRecord(value) || Array.isArray(value)) {
        throw invalid("acl.groups", "an object");
    }

    return Object.fromEntries(
        Object.entries(value).map(([name, members]) => {
            const key = `acl.groups.${name}`;
            if (!name.startsWith(GROUP_PREFIX) || name === GROUP_PREFIX) {
                throw invalid(key, 'a name like "group:family"');
            }
            if (!Array.isArray(members) || !members.every((item) => typeof item === "string" && isUserSelector(item))) {
                throw invalid(key, 'an array of logins such as "alice@example.com" or "*@example.com"');
            }
            return [name, members];
        }),
    );
}

function assertSource(key: string, selector: string, groups: Record<string, string[]>): void {
    if (selector.startsWith(GROUP_PREFIX)) {
        if (!Object.hasOwn(groups, selector)) {
            throw invalid(key, `${selector} to be defined in acl.groups`);
        }
        return;
    }

    const isTag = selector.startsWith(TAG_PREFIX) && selector !== TAG_PREFIX;
    if (!isTag && !["*", "local", "autogroup:tagged"].includes(selector) && !isUserSelector(selector)) {
        throw invalid(
            key,
            `"*", "local", "autogroup:tagged", group:, tag: or a login, not ${JSON.stringify(selector)}`,
        );
    }
}

function assertTarget(key: string, target: string): void {
    const pattern = [PROVIDER_PREFIX, MCP_PREFIX]
        .filter((prefix) => target.startsWith(prefix))
        .map((prefix) => target.slice(prefix.length))[0];
    const isPattern = pattern !== undefined && pattern !== "" && !pattern.slice(0, -1).includes("*");
    if (target !== ADMIN_TARGET && !isPattern) {
        throw invalid(key, `"${ADMIN_TARGET}", provider:<id> or mcp:<url>, not ${JSON.stringify(target)}`);
    }
    if (target.startsWith(MCP_PREFIX) && !target.endsWith("*") && !URL.canParse(target.slice(MCP_PREFIX.length))) {
        throw invalid(key, `an MCP server URL in ${JSON.stringify(target)}`);
    }
}

function readWindow(key: string, value: unknown): Pick<Limit, "window" | "windowMs"> {
    const [, amount, unit] = (typeof value === "string" && WINDOW_PATTERN.exec(value)) || [];
    const windowMs = Number(amount) * (WINDOW_UNIT_MS[unit ?? ""] ?? Number.NaN);
    if (typeof value !== "string" || !(windowMs <= MAX_WINDOW_MS)) {
        throw invalid(key, 'a duration of at most 30 days, such as "5h" or "7d"');
    }
    return { window: value, windowMs };
}

function readMetric(key: string, value: unknown): number | undefined {
    // The NixOS module renders an unset option as null.
    if (value === undefined || value === null) {
        return undefined;
    }
    if (typeof value !== "number" || value < 0) {
        throw invalid(key, "a number of at least 0");
    }
    return value;
}

function readLimit(key: string, value: unknown): Limit {
    const source = readObject(key, value, ["window", ...LIMIT_METRICS]);
    const limit: Limit = readWindow(`${key}.window`, source.window);
    for (const metric of LIMIT_METRICS) {
        limit[metric] = readMetric(`${key}.${metric}`, source[metric]);
    }

    if (limitMetrics(limit).length === 0) {
        throw invalid(key, `at least one of ${LIMIT_METRICS.join(", ")}`);
    }
    return limit;
}

function readLimits(key: string, value: unknown, dst: string[]): Limit[] {
    if (value === undefined) {
        return [];
    }
    if (!Array.isArray(value)) {
        throw invalid(key, "an array");
    }
    // Clients report usage for model providers only, so a limit on anything else would silently do nothing.
    if (value.length > 0 && !dst.every((target) => target.startsWith(PROVIDER_PREFIX))) {
        throw invalid(key, "every dst of a grant with limits to be a provider:");
    }
    return value.map((limit, index) => readLimit(`${key}[${index}]`, limit));
}

function readGrant(key: string, value: unknown, groups: Record<string, string[]>): Grant {
    const source = readObject(key, value, ["src", "dst", "limits"]);
    const src = readStrings(`${key}.src`, source.src);
    const dst = readStrings(`${key}.dst`, source.dst);
    for (const selector of src) {
        assertSource(`${key}.src`, selector, groups);
    }
    for (const target of dst) {
        assertTarget(`${key}.dst`, target);
    }
    return { dst, limits: readLimits(`${key}.limits`, source.limits, dst), src };
}

/** Throws on anything it does not understand, so a typo cannot widen access. */
export function validateAcl(value: unknown): Acl | undefined {
    if (value === undefined || value === null) {
        return undefined;
    }

    const source = readObject("acl", value, ["groups", "grants"]);
    const groups = readGroups(source.groups);
    if (!Array.isArray(source.grants)) {
        throw invalid("acl.grants", "an array");
    }
    return { grants: source.grants.map((grant, index) => readGrant(`acl.grants[${index}]`, grant, groups)), groups };
}

function matchesLogin(selector: string, login: string): boolean {
    const wanted = selector.toLowerCase();
    return wanted.startsWith("*@") ? login.toLowerCase().endsWith(wanted.slice(1)) : login.toLowerCase() === wanted;
}

function matchesSource(selector: string, caller: Caller, groups: Record<string, string[]>): boolean {
    if (selector === "*") {
        return true;
    }

    switch (caller.kind) {
        case "local": {
            return selector === "local";
        }
        case "tagged": {
            return selector === "autogroup:tagged" || caller.tags.includes(selector);
        }
        case "user": {
            return (groups[selector] ?? [selector]).some((login) => matchesLogin(login, caller.id));
        }
        default: {
            return false;
        }
    }
}

export function grantsFor({ grants, groups }: Acl, caller: Caller): Grant[] {
    return grants.filter(({ src }) => src.some((selector) => matchesSource(selector, caller, groups)));
}

export function grantsAdmin({ dst }: Grant): boolean {
    return dst.includes(ADMIN_TARGET);
}

function matchesPattern(pattern: string, value: string): boolean {
    return pattern.endsWith("*") ? value.startsWith(pattern.slice(0, -1)) : value === pattern;
}

function normalizeUrl(value: string): string {
    return URL.parse(value)?.href ?? value;
}

/** Whether the grant covers a vault provider id, which is `mcp_oauth:*` for the login of an MCP server. */
export function grantsProvider({ dst }: Grant, provider: string): boolean {
    if (!isManagedMcpOAuthCredentialId(provider)) {
        return dst.some(
            (target) =>
                target.startsWith(PROVIDER_PREFIX) && matchesPattern(target.slice(PROVIDER_PREFIX.length), provider),
        );
    }

    // Legacy ids do not name their server, so only "mcp:*" covers them.
    const serverUrl = normalizeUrl(mcpOAuthServerUrlFromCredentialId(provider) ?? "");
    return dst
        .filter((target) => target.startsWith(MCP_PREFIX))
        .map((target) => target.slice(MCP_PREFIX.length))
        .some((pattern) => matchesPattern(pattern.endsWith("*") ? pattern : normalizeUrl(pattern), serverUrl));
}

export function limitMetrics(limit: Limit): { limit: number; metric: LimitMetric }[] {
    return LIMIT_METRICS.flatMap((metric) => {
        const amount = limit[metric];
        return amount === undefined ? [] : [{ limit: amount, metric }];
    });
}
