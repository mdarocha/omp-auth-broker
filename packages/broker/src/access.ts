import type { Acl, Grant, Limit, LimitMetric } from "./acl";
import type { ActivityLog, UsageTotal } from "./activity";
import { grantsAdmin, grantsFor, grantsProvider, limitMetrics } from "./acl";
import type { Caller } from "./identity";
import type { ObservedUsageEntry } from "@oh-my-pi/pi-ai/usage";

// Budgets come back as usage slides out of their window, which no request announces.
const RECHECK_INTERVAL_MS = 30_000;

export interface LimitStatus {
    limit: number;
    metric: LimitMetric;
    providers: string[];
    used: number;
    window: string;
}

export interface CallerAccess {
    /** May manage the vault through the UI and `/api/*`. */
    admin: boolean;
    /** Changes whenever `isAvailable` may answer differently. */
    key: string;
    /** Whether a grant covers the provider, even if its budget is spent. */
    isGranted: (provider: string) => boolean;
    /** Whether the caller may have the provider's credentials now. */
    isAvailable: (provider: string) => boolean;
    limits: LimitStatus[];
    /** Every `dst` granted to the caller. */
    targets: string[];
    /** Whether any grant applies at all. */
    known: boolean;
}

export interface AccessControl {
    close: () => void;
    enabled: boolean;
    evaluate: (caller: Caller | undefined) => CallerAccess;
    /** Calls back after a caller ran out of budget or got it back. Returns the unsubscribe function. */
    onChange: (listener: () => void) => () => void;
    recordUsage: (caller: Caller, entries: ObservedUsageEntry[]) => void;
    /** Counts budget changes. Added to snapshot generations so that clients notice them. */
    revision: () => number;
}

const UNRESTRICTED: CallerAccess = {
    admin: true,
    isAvailable: () => true,
    isGranted: () => true,
    key: "",
    known: true,
    limits: [],
    targets: ["*"],
};

function limitStatus(grant: Grant, limit: Limit, usageSince: (sinceMs: number) => UsageTotal[]): LimitStatus[] {
    const totals = usageSince(Date.now() - limit.windowMs).filter(({ provider }) => grantsProvider(grant, provider));
    return limitMetrics(limit).map(({ limit: amount, metric }) => ({
        limit: amount,
        metric,
        providers: grant.dst,
        used: totals.reduce((sum, total) => sum + total[metric], 0),
        window: limit.window,
    }));
}

function evaluateGrants(grants: Grant[], caller: Caller, activity: ActivityLog): CallerAccess {
    const usageSince = (sinceMs: number): UsageTotal[] => activity.usageSince(caller.id, sinceMs);
    const evaluated = grants.map((grant) => {
        const limits = grant.limits.flatMap((limit) => limitStatus(grant, limit, usageSince));
        return { grant, limits, spent: limits.some(({ limit, used }) => used >= limit) };
    });
    const available = evaluated.filter(({ spent }) => !spent).map(({ grant }) => grant);
    return {
        admin: grants.some(grantsAdmin),
        isAvailable: (provider) => available.some((grant) => grantsProvider(grant, provider)),
        isGranted: (provider) => grants.some((grant) => grantsProvider(grant, provider)),
        key: evaluated.map(({ spent }) => (spent ? "0" : "1")).join(""),
        known: grants.length > 0,
        limits: evaluated.flatMap(({ limits }) => limits),
        targets: [...new Set(grants.flatMap(({ dst }) => dst))],
    };
}

const NO_ACCESS: CallerAccess = {
    ...UNRESTRICTED,
    admin: false,
    isAvailable: () => false,
    isGranted: () => false,
    known: false,
    targets: [],
};

/** Remembers which budgets each caller has left and announces changes. */
class BudgetWatch {
    readonly #callers = new Map<string, { caller: Caller; key: string }>();
    readonly #listeners = new Set<() => void>();
    revision = 0;

    note(caller: Caller, key: string): void {
        const previous = this.#callers.get(caller.id);
        this.#callers.set(caller.id, { caller, key });
        if (!previous || previous.key === key) {
            return;
        }

        this.revision += 1;
        for (const listener of this.#listeners) {
            listener();
        }
    }

    callers(): Caller[] {
        return [...this.#callers.values()].map(({ caller }) => caller);
    }

    subscribe(listener: () => void): () => void {
        this.#listeners.add(listener);
        return () => this.#listeners.delete(listener);
    }
}

function createOpenAccess(activity: ActivityLog): AccessControl {
    return {
        close: () => {},
        enabled: false,
        evaluate: () => UNRESTRICTED,
        onChange: () => () => {},
        recordUsage: activity.recordUsage,
        revision: () => 0,
    };
}

export function createAccessControl(acl: Acl | undefined, activity: ActivityLog): AccessControl {
    if (!acl) {
        return createOpenAccess(activity);
    }

    const watch = new BudgetWatch();
    const evaluate = (caller: Caller | undefined): CallerAccess => {
        const grants = caller ? grantsFor(acl, caller) : [];
        if (!caller || grants.length === 0) {
            return NO_ACCESS;
        }

        const access = evaluateGrants(grants, caller, activity);
        if (access.limits.length > 0) {
            watch.note(caller, access.key);
        }
        return access;
    };

    const recheckTimer = setInterval(() => watch.callers().forEach(evaluate), RECHECK_INTERVAL_MS);
    recheckTimer.unref();

    return {
        close: () => clearInterval(recheckTimer),
        enabled: true,
        evaluate,
        onChange: (listener) => watch.subscribe(listener),
        recordUsage: (caller, entries) => {
            activity.recordUsage(caller, entries);
            evaluate(caller);
        },
        revision: () => watch.revision,
    };
}
