import { errorMessage, isRecord } from "./http";
import { logger } from "@oh-my-pi/pi-utils";

export const DEFAULT_TAILSCALE_SOCKET = "/var/run/tailscale/tailscaled.sock";

const WHOIS_TIMEOUT_MS = 2000;
const WHOIS_CACHE_MS = 60_000;
const WHOIS_CACHE_LIMIT = 1000;
const ENCODED_WORD = /=\?utf-8\?q\?([^?]*)\?=/gi;

interface CallerBase {
    /**
     * What limits and activity are counted against: the login, or the sorted tags of a tagged node.
     * It never names the node, so an ephemeral node cannot reset its budget by joining again.
     */
    id: string;
    /** MagicDNS name of the device, when tailscaled knows it. */
    node?: string;
}

export type Caller =
    | (CallerBase & { kind: "local" })
    | (CallerBase & { kind: "tagged"; tags: string[] })
    | (CallerBase & { kind: "user" });

interface Whois {
    login?: string;
    node?: string;
    tags: string[];
}

export type IdentifyCaller = (request: Request) => Promise<Caller | undefined>;

/** Tailscale Q-encodes header values that are not plain ASCII (RFC 2047). */
function decodeHeader(value: string): string {
    return value.replaceAll(/(\?=)\s+(=\?)/g, "$1$2").replaceAll(ENCODED_WORD, (_word, text: string) => {
        const bytes = text
            .replaceAll("_", " ")
            .replaceAll(/=([\dA-F]{2})/gi, (_escape, hex: string) => String.fromCodePoint(Number.parseInt(hex, 16)));
        return Buffer.from(bytes, "latin1").toString("utf8");
    });
}

function parseWhois(value: unknown): Whois {
    const node = isRecord(value) && isRecord(value.Node) ? value.Node : {};
    const profile = isRecord(value) && isRecord(value.UserProfile) ? value.UserProfile : {};
    const tags = Array.isArray(node.Tags) ? node.Tags.filter((tag) => typeof tag === "string") : [];
    return {
        ...(typeof node.Name === "string" && node.Name ? { node: node.Name.replace(/\.$/, "") } : {}),
        ...(typeof profile.LoginName === "string" && profile.LoginName ? { login: profile.LoginName } : {}),
        tags: tags.toSorted(),
    };
}

function createWhois(socket: string): (address: string) => Promise<Whois | undefined> {
    const cache = new Map<string, { expiresAt: number; whois: Whois }>();

    const query = async (address: string): Promise<Whois | undefined> => {
        try {
            const response = await fetch(
                `http://local-tailscaled.sock/localapi/v0/whois?addr=${encodeURIComponent(address)}`,
                { signal: AbortSignal.timeout(WHOIS_TIMEOUT_MS), unix: socket },
            );
            if (response.ok) {
                return parseWhois(await response.json());
            }
            logger.warn("tailscaled does not know a caller", { address, status: response.status });
        } catch (error) {
            logger.warn("could not ask tailscaled about a caller", { address, error: errorMessage(error), socket });
        }
        return undefined;
    };

    return async (address) => {
        const cached = cache.get(address);
        if (cached && cached.expiresAt > Date.now()) {
            return cached.whois;
        }

        const whois = await query(address);
        if (whois) {
            if (cache.size >= WHOIS_CACHE_LIMIT) {
                cache.clear();
            }
            cache.set(address, { expiresAt: Date.now() + WHOIS_CACHE_MS, whois });
        }
        return whois;
    };
}

function userCaller(login: string, whois: Whois | undefined): Caller {
    return { id: login.toLowerCase(), kind: "user", node: whois?.node };
}

/** Serve sends no login for tagged nodes, so tailscaled has to name their tags. */
function callerFromWhois(whois: Whois | undefined): Caller | undefined {
    if (whois && whois.tags.length > 0) {
        return { id: whois.tags.join(","), kind: "tagged", node: whois.node, tags: whois.tags };
    }
    return whois?.login ? userCaller(whois.login, whois) : undefined;
}

/**
 * Identify callers from what Tailscale Serve adds to a request, or return `undefined` when it cannot tell.
 * Serve strips these headers from client requests, so only a process on this host can forge them.
 */
export function createCallerIdentifier(socket: string): IdentifyCaller {
    const lookUp = createWhois(socket);

    return async ({ headers }) => {
        if (headers.has("tailscale-funnel-request")) {
            return undefined;
        }

        const login = headers.get("tailscale-user-login");
        const address = headers.get("x-forwarded-for");
        if (!login && !address) {
            return { id: "local", kind: "local" };
        }

        const whois = address ? await lookUp(address) : undefined;
        return login ? userCaller(decodeHeader(login), whois) : callerFromWhois(whois);
    };
}
