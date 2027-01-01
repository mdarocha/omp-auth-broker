import type { CallerUsage } from "../api/types";

export interface UsageGroup {
    key: string;
    costUsd: number;
    lastSeen: number;
    requests: number;
    /** Most tokens first. Never empty. */
    rows: CallerUsage[];
    tokens: number;
}

/** The device of a user, or whatever else identifies the caller: tags, or a login without a known device. */
export function clientName({ caller, node }: CallerUsage): string {
    return node?.split(".", 1)[0] ?? caller;
}

function sum(rows: CallerUsage[], count: (row: CallerUsage) => number): number {
    return rows.reduce((total, row) => total + count(row), 0);
}

/** Adds up the rows that share a key. Groups with the most tokens come first. */
export function groupUsage(usage: CallerUsage[], keyOf: (row: CallerUsage) => string): UsageGroup[] {
    return [...Map.groupBy(usage, keyOf)]
        .map(([key, rows]) => ({
            key,
            costUsd: sum(rows, ({ costUsd }) => costUsd),
            lastSeen: Math.max(...rows.map(({ lastSeen }) => lastSeen)),
            requests: sum(rows, ({ requests }) => requests),
            rows: rows.toSorted((a, b) => b.tokens - a.tokens),
            tokens: sum(rows, ({ tokens }) => tokens),
        }))
        .toSorted((a, b) => b.tokens - a.tokens || a.key.localeCompare(b.key));
}
