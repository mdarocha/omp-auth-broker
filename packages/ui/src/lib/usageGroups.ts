import type { CallerUsage } from "../api/types";

export type Totals = Pick<CallerUsage, "costUsd" | "lastSeen" | "requests" | "tokens">;

/** What one client used of one model. */
export interface Usage extends Totals, Pick<CallerUsage, "caller" | "model" | "node"> {
    /** Rows with the same key count as the same model. */
    modelKey: string;
    /** In alphabetical order. Only merged models have more than one. */
    providers: string[];
}

export interface UsageGroup {
    key: string;
    /** Most tokens first. Never empty. */
    rows: Usage[];
    total: Usage;
}

/** Aggregators such as OpenRouter put the vendor in front: `anthropic/claude-opus-5.6`. */
const VENDOR_PREFIX = /^.*\//;
/** GitHub Copilot lists the 1M-token context window of a model as a model of its own. */
const EXTENDED_CONTEXT_SUFFIX = /-1m$/;

/** The device of a user, or whatever else identifies the caller: tags, or a login without a known device. */
export function clientName({ caller, node }: Usage): string {
    return node?.split(".", 1)[0] ?? caller;
}

export function readUsage(usage: CallerUsage[]): Usage[] {
    return usage.map(({ caller, costUsd, lastSeen, model, node, provider, requests, tokens }) => ({
        caller,
        costUsd,
        lastSeen,
        model,
        modelKey: `${provider} ${model}`,
        node,
        providers: [provider],
        requests,
        tokens,
    }));
}

/** Gives the same model one key and name, whatever its provider and context window size. */
export function mergeModels(usage: Usage[]): Usage[] {
    const names = new Map<string, string>();
    const rows = usage.map((row) => {
        const name = row.model.replace(VENDOR_PREFIX, "").replace(EXTENDED_CONTEXT_SUFFIX, "");
        // Providers disagree on how to write versions: claude-opus-5-6 and claude-opus-5.6.
        const modelKey = name.replaceAll(".", "-");
        const known = names.get(modelKey);
        names.set(modelKey, known !== undefined && known < name ? known : name);
        return { ...row, modelKey };
    });
    for (const row of rows) {
        row.model = names.get(row.modelKey) ?? row.model;
    }
    return rows;
}

function sum(rows: Usage[], count: (row: Usage) => number): number {
    return rows.reduce((total, row) => total + count(row), 0);
}

function addUp(rows: Usage[]): Usage {
    return {
        ...rows[0],
        costUsd: sum(rows, ({ costUsd }) => costUsd),
        lastSeen: Math.max(...rows.map(({ lastSeen }) => lastSeen)),
        providers: [...new Set(rows.flatMap(({ providers }) => providers))].toSorted(),
        requests: sum(rows, ({ requests }) => requests),
        tokens: sum(rows, ({ tokens }) => tokens),
    };
}

/** Adds up the rows that share both keys. Groups with the most tokens come first. */
export function groupUsage(
    usage: Usage[],
    groupKey: (row: Usage) => string,
    rowKey: (row: Usage) => string,
): UsageGroup[] {
    return [...Map.groupBy(usage, groupKey)]
        .map(([key, rows]) => ({
            key,
            rows: [...Map.groupBy(rows, rowKey).values()].map(addUp).toSorted((a, b) => b.tokens - a.tokens),
            total: addUp(rows),
        }))
        .toSorted((a, b) => b.total.tokens - a.total.tokens || a.key.localeCompare(b.key));
}
