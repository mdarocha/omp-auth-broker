import { errorMessage, json, rejectDisallowedHost } from "./http";
import type { AuthStorage } from "@oh-my-pi/pi-ai";
import { createHash } from "node:crypto";
import { logger } from "@oh-my-pi/pi-utils";
import { logIncomingRequest } from "./request-log";
import { PROVIDER_ICONS } from "../../ui/src/lib/providerIcons";
import { resolveUsedFraction } from "@oh-my-pi/pi-ai/usage";
import { USAGE_WINDOW_MS } from "./activity";
import type { UsageApiSettings } from "./settings";
import type { UsageReport } from "@oh-my-pi/pi-ai/usage";

const ACCOUNT_KEY_LENGTH = 8;

function toIsoTime(epochMs: number | undefined): string | null {
    return epochMs === undefined ? null : new Date(epochMs).toISOString();
}

/** Tells accounts of one provider apart without naming them. Stable across restarts. */
function accountKey({ metadata = {}, provider }: UsageReport): string {
    const identity = [metadata.email, metadata.accountId, metadata.orgId, metadata.orgName].find(
        (value) => typeof value === "string" && value !== "",
    );
    return createHash("sha256")
        .update(JSON.stringify([provider, identity ?? null]))
        .digest("hex")
        .slice(0, ACCOUNT_KEY_LENGTH);
}

/** Drops the binary fraction noise of summed dollar amounts. */
function roundAmount(amount: number | undefined): number | null {
    return amount === undefined ? null : Math.round(amount * 10_000) / 10_000;
}

function describeLimits(report: UsageReport) {
    const account = accountKey(report);
    return report.limits.map((limit) => {
        const fraction = resolveUsedFraction(limit);
        return {
            account,
            label: limit.label,
            limit: roundAmount(limit.amount.limit),
            provider: report.provider,
            remaining: roundAmount(limit.amount.remaining),
            resetsAt: toIsoTime(limit.window?.resetsAt),
            status: limit.status ?? "unknown",
            unit: limit.amount.unit,
            used: roundAmount(limit.amount.used),
            usedPercent: fraction === undefined ? null : Math.round(fraction * 1000) / 10,
            window: limit.window?.id ?? null,
        };
    });
}

function summarizeClients(storage: AuthStorage) {
    const totals = new Map<string, { costUsd: number; requests: number; tokens: number }>();
    const { clients } = storage.usage.clientSummary(Date.now() - USAGE_WINDOW_MS);
    for (const usage of clients.flatMap(({ providers }) => providers)) {
        const total = totals.get(usage.provider) ?? { costUsd: 0, requests: 0, tokens: 0 };
        total.costUsd += usage.costUsd;
        total.requests += usage.requests;
        total.tokens += usage.inputTokens + usage.outputTokens + usage.cacheReadTokens + usage.cacheWriteTokens;
        totals.set(usage.provider, total);
    }
    return Object.fromEntries(totals);
}

async function usageResponse(request: Request, storage: AuthStorage): Promise<Response> {
    const reports = (await storage.usage.reports({ background: true, signal: request.signal })) ?? [];
    const last30Days = summarizeClients(storage);
    const limits = reports.flatMap(describeLimits);
    const providers = new Set([...Object.keys(last30Days), ...limits.map(({ provider }) => provider)]);
    return json({
        generatedAt: toIsoTime(Date.now()),
        last30Days,
        limits,
        providers: Object.fromEntries([...providers].map((id) => [id, { icon: PROVIDER_ICONS[id] ?? null }])),
    });
}

async function respond(request: Request, storage: AuthStorage): Promise<Response> {
    if (new URL(request.url).pathname !== "/usage") {
        return json({ error: "Not found" }, 404);
    }
    if (request.method !== "GET") {
        return json({ error: "Method not allowed" }, 405);
    }

    try {
        return await usageResponse(request, storage);
    } catch (error) {
        logger.warn("usage API could not read usage", { error: errorMessage(error) });
        return json({ error: "Usage data is unavailable" }, 502);
    }
}

/**
 * Serve `GET /usage`, and nothing else, on a private LAN address.
 * The body names providers and quotas only: no credentials, account names, or client host names.
 */
export function startUsageApi({ address, port }: UsageApiSettings, storage: AuthStorage): Bun.Server<undefined> {
    return Bun.serve({
        hostname: address,
        port,
        fetch: async (request) => {
            const startedAt = performance.now();
            // Without the Host check, DNS rebinding would let a web page read this through a LAN browser.
            const response = rejectDisallowedHost(request, address) ?? (await respond(request, storage));
            const path = new URL(request.url).pathname;
            logIncomingRequest({ method: request.method, path, startedAt, status: response.status });
            return response;
        },
    });
}
