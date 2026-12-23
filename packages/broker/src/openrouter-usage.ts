import { buildUsageAmount, usageStatus } from "@oh-my-pi/pi-ai/usage/shared";
import type { UsageFetchContext, UsageLimit, UsageProvider, UsageReport, UsageWindow } from "@oh-my-pi/pi-ai/usage";
import { createHash } from "node:crypto";
import { logger } from "@oh-my-pi/pi-utils";
import { ProviderHttpError } from "@oh-my-pi/pi-ai/error";

export const OPENROUTER_PROVIDER = "openrouter";

const API_BASE = "https://openrouter.ai/api/v1";
const SHORT_ID_LENGTH = 8;

const HTTP_UNAUTHORIZED = 401;
const HTTP_FORBIDDEN = 403;
const HTTP_TOO_MANY_REQUESTS = 429;

type ResetInterval = "daily" | "weekly" | "monthly";

const INTERVAL_LABELS: Record<ResetInterval, string> = { daily: "Daily", monthly: "Monthly", weekly: "Weekly" };

const SCOPE_LABELS: Record<string, string> = {
    api_key: "Key budget",
    key_limit: "Key limit",
    member: "Member budget",
    workspace: "Workspace budget",
    workspace_default_key: "Default key budget",
    workspace_default_member: "Default member budget",
};

/** Scopes whose spend is counted over all keys of a member. */
const MEMBER_SCOPES = new Set(["member", "workspace_default_member"]);

interface EnforcedBudget {
    budget_id: string | null;
    guardrail_id: string | null;
    limit_usd: number;
    remaining_usd: number;
    reset_interval: ResetInterval | null;
    resets_at: string | null;
    scope: string;
    spend_usd: number;
}

interface CurrentKey {
    budgets: EnforcedBudget[];
    creator_user_id: string | null;
    is_management_key: boolean;
    organization_id: string | null;
    workspace_id: string | null;
}

interface Credits {
    grant_credits?: number;
    grant_usage?: number;
    total_credits: number;
    total_usage: number;
}

interface Workspace {
    id: string;
    name: string;
}

interface WorkspaceBudget {
    id: string;
    limit_usd: number;
    reset_interval: ResetInterval | null;
}

interface WorkspaceBudgets {
    data: WorkspaceBudget[];
    include_byok_in_budgets?: boolean;
}

interface WorkspaceKey {
    byok_usage: number;
    byok_usage_daily: number;
    byok_usage_monthly: number;
    byok_usage_weekly: number;
    disabled: boolean;
    expires_at?: string | null;
    hash: string;
    limit: number | null;
    limit_remaining: number | null;
    limit_reset: ResetInterval | null;
    name: string;
    usage: number;
    usage_daily: number;
    usage_monthly: number;
    usage_weekly: number;
}

interface WorkspaceState {
    budgets: WorkspaceBudgets;
    keys: WorkspaceKey[];
    workspace: Workspace;
}

interface Budget {
    id: string;
    interval: ResetInterval | null;
    label: string;
    limit: number;
    remaining: number;
    resetsAt?: number;
    used: number;
}

/** Reads the OpenRouter API with one key. */
class OpenRouterClient {
    readonly #context: UsageFetchContext;
    readonly #key: string;
    readonly #signal?: AbortSignal;

    constructor(key: string, context: UsageFetchContext, signal?: AbortSignal) {
        this.#context = context;
        this.#key = key;
        this.#signal = signal;
    }

    async get<Body>(path: string): Promise<Body> {
        const response = await this.#context.fetch(`${API_BASE}${path}`, {
            headers: { accept: "application/json", authorization: `Bearer ${this.#key}` },
            signal: this.#signal,
        });
        if (response.status === HTTP_TOO_MANY_REQUESTS) {
            this.#context.onRateLimit?.(response.headers.get("retry-after"));
        }
        if (!response.ok) {
            throw new ProviderHttpError(`OpenRouter ${path} returned ${response.status}`, response.status);
        }
        const body: Body = await response.json();
        return body;
    }

    async getData<Data>(path: string): Promise<Data> {
        const { data } = await this.get<{ data: Data }>(path);
        return data;
    }

    /** OpenRouter does not document the page size of every list, so only an empty page ends one. */
    async list<Item>(path: string, query: Record<string, string> = {}, offset = 0): Promise<Item[]> {
        const parameters = new URLSearchParams({ ...query, offset: String(offset) });
        const page = await this.getData<Item[]>(`${path}?${parameters}`);
        if (page.length === 0) {
            return page;
        }
        return [...page, ...(await this.list<Item>(path, query, offset + page.length))];
    }
}

function isDenied(error: unknown): boolean {
    return (
        error instanceof ProviderHttpError && (error.status === HTTP_UNAUTHORIZED || error.status === HTTP_FORBIDDEN)
    );
}

/** `undefined` when the key may not read this resource. Other failures throw, so omp keeps the last good report. */
async function ifAllowed<Result>(read: Promise<Result>): Promise<Result | undefined> {
    try {
        return await read;
    } catch (error) {
        if (isDenied(error)) {
            return undefined;
        }
        throw error;
    }
}

/** When spend returns to zero. OpenRouter counts UTC days, weeks from Monday, and months. */
function nextReset(interval: ResetInterval | null, now: Date): number | undefined {
    if (!interval) {
        return undefined;
    }

    const [year, month, day] = [now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()];
    const daysSinceMonday = (now.getUTCDay() + 6) % 7;
    const resets: Record<ResetInterval, number> = {
        daily: Date.UTC(year, month, day + 1),
        monthly: Date.UTC(year, month + 1, 1),
        weekly: Date.UTC(year, month, day + 7 - daysSinceMonday),
    };
    return resets[interval];
}

function budgetWindow({ interval, resetsAt }: Budget): UsageWindow | undefined {
    if (!interval) {
        return undefined;
    }
    return { id: interval, label: INTERVAL_LABELS[interval] ?? interval, ...(resetsAt ? { resetsAt } : {}) };
}

function budgetLimit(budget: Budget): UsageLimit {
    const { id, label, limit, remaining, used } = budget;
    const amount = buildUsageAmount({ limit, remaining, unit: "usd", used });
    const window = budgetWindow(budget);
    return {
        amount,
        id,
        label,
        scope: { provider: OPENROUTER_PROVIDER, ...(window ? { windowId: window.id } : {}) },
        status: remaining <= 0 ? "exhausted" : usageStatus(amount.usedFraction),
        ...(window ? { window } : {}),
    };
}

/** Purchased credits have no period, so a used share would only describe the account's whole history. */
function balanceLimit(id: string, label: string, remaining: number): UsageLimit {
    return {
        amount: { remaining, unit: "usd" },
        id: `openrouter:${id}`,
        label,
        scope: { provider: OPENROUTER_PROVIDER },
        status: remaining <= 0 ? "exhausted" : "ok",
    };
}

function creditLimits(credits: Credits | undefined): UsageLimit[] {
    if (!credits) {
        return [];
    }

    const limits = [balanceLimit("credits", "Credits", credits.total_credits - credits.total_usage)];
    if (credits.grant_credits !== undefined) {
        const remaining = credits.grant_credits - (credits.grant_usage ?? 0);
        limits.push(balanceLimit("grants", "Credit grants", remaining));
    }
    return limits;
}

/** The `hash` OpenRouter lists a key under. */
function hashKey(key: string): string {
    return createHash("sha256").update(key).digest("hex");
}

/** Matches the ids of `workspaceBudgetLimits` and `keyLimits`, and lets keys of one account share common budgets. */
function enforcedBudgetId({ budget_id, guardrail_id, scope }: EnforcedBudget, keyHash: string): string {
    if (scope === "workspace") {
        return `openrouter:workspace:${budget_id}`;
    }
    if (scope === "key_limit") {
        return `openrouter:key:${keyHash}`;
    }
    const id = `openrouter:${scope}:${guardrail_id}`;
    return MEMBER_SCOPES.has(scope) ? id : `${id}:${keyHash}`;
}

/** Every budget OpenRouter enforces on this key, with the spend it enforces against. */
function enforcedLimits(current: CurrentKey, keyHash: string, workspaces: WorkspaceState[]): UsageLimit[] {
    const own = workspaces.find(({ workspace }) => workspace.id === current.workspace_id);
    const workspaceName = own?.workspace.name ?? current.workspace_id?.slice(0, SHORT_ID_LENGTH) ?? "unknown";
    const keyName = own?.keys.find(({ hash }) => hash === keyHash)?.name;
    return current.budgets.map((budget) => {
        const name = budget.scope === "key_limit" && keyName ? `${workspaceName} / ${keyName}` : workspaceName;
        return budgetLimit({
            id: enforcedBudgetId(budget, keyHash),
            interval: budget.reset_interval,
            label: `${SCOPE_LABELS[budget.scope] ?? "Budget"} (${name})`,
            limit: budget.limit_usd,
            remaining: budget.remaining_usd,
            resetsAt: budget.resets_at ? Date.parse(budget.resets_at) : undefined,
            used: budget.spend_usd,
        });
    });
}

function keySpend(key: WorkspaceKey, interval: ResetInterval | null, includeByok: boolean): number {
    const credits = interval ? key[`usage_${interval}`] : key.usage;
    const byok = interval ? key[`byok_usage_${interval}`] : key.byok_usage;
    return includeByok ? credits + byok : credits;
}

/** OpenRouter lists workspace budgets without their spend, so it is summed from the workspace's keys. */
function workspaceBudgetLimits({ budgets, keys, workspace }: WorkspaceState, now: Date): UsageLimit[] {
    const includeByok = budgets.include_byok_in_budgets === true;
    return budgets.data.map(({ id, limit_usd: limit, reset_interval: interval }) => {
        const used = keys.reduce((sum, key) => sum + keySpend(key, interval, includeByok), 0);
        return budgetLimit({
            id: `openrouter:workspace:${id}`,
            interval,
            label: `${SCOPE_LABELS.workspace} (${workspace.name})`,
            limit,
            remaining: limit - used,
            resetsAt: nextReset(interval, now),
            used,
        });
    });
}

function isUsable({ disabled, expires_at }: WorkspaceKey, now: Date): boolean {
    return !disabled && (!expires_at || Date.parse(expires_at) > now.getTime());
}

function keyLimits({ keys, workspace }: WorkspaceState, now: Date): UsageLimit[] {
    return keys.flatMap((key) => {
        const { hash, limit, limit_remaining: remaining, limit_reset: interval, name } = key;
        if (limit === null || remaining === null || !isUsable(key, now)) {
            return [];
        }
        return budgetLimit({
            id: `openrouter:key:${hash}`,
            interval,
            label: `${SCOPE_LABELS.key_limit} (${workspace.name} / ${name})`,
            limit,
            remaining,
            resetsAt: nextReset(interval, now),
            used: limit - remaining,
        });
    });
}

function accountOf({ creator_user_id, organization_id }: CurrentKey): string | undefined {
    return organization_id ?? creator_user_id ?? undefined;
}

/** Whether the client's key is a working management key of `account`. */
async function managesAccount(client: OpenRouterClient, account: string | undefined): Promise<boolean> {
    const current = await ifAllowed(client.getData<CurrentKey>("/key"));
    if (!current?.is_management_key) {
        logger.warn("the OpenRouter management key was refused or is not a management key");
        return false;
    }
    // Another account's workspaces must not be reported as this credential's.
    return account !== undefined && accountOf(current) === account;
}

async function readWorkspaces(client: OpenRouterClient): Promise<WorkspaceState[]> {
    const workspaces = await ifAllowed(client.list<Workspace>("/workspaces"));
    if (!workspaces) {
        logger.warn("the OpenRouter management key may not list workspaces; it needs organization scope");
        return [];
    }

    return Promise.all(
        workspaces.map(async (workspace) => {
            const id = encodeURIComponent(workspace.id);
            const [budgets, keys] = await Promise.all([
                ifAllowed(client.get<WorkspaceBudgets>(`/workspaces/${id}/budgets`)),
                // Spend of disabled and expired keys still counts toward the workspace budget.
                ifAllowed(
                    client.list<WorkspaceKey>("/keys", {
                        include_disabled: "true",
                        include_expired: "true",
                        workspace_id: workspace.id,
                    }),
                ),
            ]);
            if (!budgets || !keys) {
                logger.warn("the OpenRouter management key may not read a workspace's budgets and keys");
            }
            // Without the keys the spend is unknown, and reporting zero would hide a spent budget.
            return { budgets: budgets && keys ? budgets : { data: [] }, keys: keys ?? [], workspace };
        }),
    );
}

/** Later limits replace earlier ones with the same id. */
function uniqueLimits(limits: UsageLimit[]): UsageLimit[] {
    return [...new Map(limits.map((limit) => [limit.id, limit])).values()];
}

async function readReport(
    key: string,
    managementKey: string | undefined,
    openClient: (key: string) => OpenRouterClient,
): Promise<UsageReport> {
    const client = openClient(key);
    const current = await client.getData<CurrentKey>("/key");
    const accountId = accountOf(current);
    const candidate = managementKey === undefined ? undefined : openClient(managementKey);
    const management = candidate && (await managesAccount(candidate, accountId)) ? candidate : undefined;

    const [credits, workspaces] = await Promise.all([
        // Organizations let only admins' keys and organization-wide management keys read credits.
        ifAllowed(client.getData<Credits>("/credits")).then(
            (own) => own ?? (management && ifAllowed(management.getData<Credits>("/credits"))),
        ),
        management ? readWorkspaces(management) : [],
    ]);

    const now = new Date();
    return {
        fetchedAt: now.getTime(),
        limits: uniqueLimits([
            ...creditLimits(credits),
            ...workspaces.flatMap((state) => [...workspaceBudgetLimits(state, now), ...keyLimits(state, now)]),
            // Last, because these carry the spend OpenRouter enforces instead of a sum over listed keys.
            ...enforcedLimits(current, hashKey(key), workspaces),
        ]),
        metadata: accountId ? { accountId } : {},
        provider: OPENROUTER_PROVIDER,
    };
}

/**
 * Reports OpenRouter credits and budgets, which omp has no usage provider for.
 *
 * A stored key covers the account's credits and the budgets enforced on that key.
 * `managementKey` adds the budgets and key limits of every workspace in the same account.
 */
export function openRouterUsageProvider(managementKey?: string): UsageProvider {
    return {
        fetchUsage: async ({ credential, signal }, context) =>
            credential.apiKey
                ? readReport(credential.apiKey, managementKey, (key) => new OpenRouterClient(key, context, signal))
                : null,
        id: OPENROUTER_PROVIDER,
        supports: ({ credential }) => credential.type === "api_key",
        validatesCredentials: true,
    };
}
