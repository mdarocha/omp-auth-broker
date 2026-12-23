import { buildUsageAmount, usageStatus } from "@oh-my-pi/pi-ai/usage/shared";
import type { UsageFetchContext, UsageLimit, UsageProvider, UsageReport, UsageWindow } from "@oh-my-pi/pi-ai/usage";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";

export const OPENROUTER_PROVIDER = "openrouter";

const API_BASE = "https://openrouter.ai/api/v1";
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY_REQUESTS = 429;

const KEY_PREFIX_LENGTH = 12;
const KEY_SUFFIX_LENGTH = 3;

const INTERVAL_LABELS = { daily: "Daily", monthly: "Monthly", weekly: "Weekly" };

const SCOPE_LABELS: Record<string, string> = {
    api_key: "Key budget",
    key_limit: "Key limit",
    member: "Member budget",
    workspace: "Workspace budget",
    workspace_default_key: "Default key budget",
    workspace_default_member: "Default member budget",
};

interface Budget {
    budget_id: string | null;
    guardrail_id: string | null;
    limit_usd: number;
    remaining_usd: number;
    reset_interval: keyof typeof INTERVAL_LABELS | null;
    resets_at: string | null;
    scope: string;
    spend_usd: number;
}

interface Credits {
    total_credits: number;
    total_usage: number;
}

interface OpenRouterRequest {
    context: UsageFetchContext;
    key: string;
    signal?: AbortSignal;
}

async function getData<Data>(path: string, { context, key, signal }: OpenRouterRequest): Promise<Data> {
    const response = await context.fetch(`${API_BASE}${path}`, {
        headers: { accept: "application/json", authorization: `Bearer ${key}` },
        signal,
    });
    if (response.status === HTTP_TOO_MANY_REQUESTS) {
        context.onRateLimit?.(response.headers.get("retry-after"));
    }
    if (!response.ok) {
        throw new ProviderHttpError(`OpenRouter ${path} returned ${response.status}`, response.status);
    }
    const { data }: { data: Data } = await response.json();
    return data;
}

/** In an organization only admins' keys may read credits, and omp would take a thrown 403 for a revoked key. */
async function readCredits(request: OpenRouterRequest): Promise<Credits | undefined> {
    try {
        return await getData<Credits>("/credits", request);
    } catch (error) {
        if (error instanceof ProviderHttpError && error.status === HTTP_FORBIDDEN) {
            return undefined;
        }
        throw error;
    }
}

/** Has no used share, which would describe the account's whole history. */
function creditLimit({ total_credits, total_usage }: Credits): UsageLimit {
    const remaining = total_credits - total_usage;
    return {
        amount: { remaining, unit: "usd" },
        id: "openrouter:credits",
        label: "Credits",
        scope: { provider: OPENROUTER_PROVIDER },
        status: remaining <= 0 ? "exhausted" : "ok",
    };
}

function budgetWindow({ reset_interval, resets_at }: Budget): UsageWindow | undefined {
    if (!reset_interval) {
        return undefined;
    }
    return {
        id: reset_interval,
        label: INTERVAL_LABELS[reset_interval] ?? reset_interval,
        ...(resets_at ? { resetsAt: Date.parse(resets_at) } : {}),
    };
}

function budgetLimit(budget: Budget): UsageLimit {
    const { budget_id, guardrail_id, limit_usd: limit, remaining_usd: remaining, scope, spend_usd: used } = budget;
    const amount = buildUsageAmount({ limit, remaining, unit: "usd", used });
    const window = budgetWindow(budget);
    return {
        amount,
        id: `openrouter:${scope}:${budget_id ?? guardrail_id ?? "key"}`,
        label: SCOPE_LABELS[scope] ?? "Budget",
        scope: { provider: OPENROUTER_PROVIDER, ...(window ? { windowId: window.id } : {}) },
        status: remaining <= 0 ? "exhausted" : usageStatus(amount.usedFraction),
        ...(window ? { window } : {}),
    };
}

/** The form in which OpenRouter's dashboard shows a key. */
function maskKey(key: string): string {
    return `${key.slice(0, KEY_PREFIX_LENGTH)}...${key.slice(-KEY_SUFFIX_LENGTH)}`;
}

async function readReport(request: OpenRouterRequest): Promise<UsageReport> {
    const [{ budgets }, credits] = await Promise.all([
        getData<{ budgets: Budget[] }>("/key", request),
        readCredits(request),
    ]);
    return {
        fetchedAt: Date.now(),
        limits: [...(credits ? [creditLimit(credits)] : []), ...budgets.map(budgetLimit)],
        // Must differ per key: reports with equal account ids are merged, but keys can belong to different workspaces.
        metadata: { accountId: maskKey(request.key) },
        provider: OPENROUTER_PROVIDER,
    };
}

/** Reports, per stored key, the account's remaining credits and every budget OpenRouter enforces on that key. */
export const openRouterUsageProvider: UsageProvider = {
    fetchUsage: async ({ credential, signal }, context) =>
        credential.apiKey ? readReport({ context, key: credential.apiKey, signal }) : null,
    id: OPENROUTER_PROVIDER,
    supports: ({ credential }) => credential.type === "api_key",
    validatesCredentials: true,
};
