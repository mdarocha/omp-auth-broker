import { chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getConfigRootDir, logger } from "@oh-my-pi/pi-utils";
import type { Caller } from "./identity";
import { Database } from "bun:sqlite";
import { errorMessage } from "./http";
import type { ObservedUsageEntry } from "@oh-my-pi/pi-ai/usage";

export const ACTIVITY_RETENTION_MS = 30 * 24 * 60 * 60 * 1000;

const ACTIVITY_FILE_NAME = "auth-broker.activity.db";
const PRUNE_INTERVAL_MS = 60 * 60 * 1000;
const RECENT_REQUEST_COUNT = 100;
const OWNER_ONLY = 0o600;
const UNIDENTIFIED = "unidentified";

const SCHEMA = `
CREATE TABLE IF NOT EXISTS requests (
    at INTEGER NOT NULL, caller TEXT NOT NULL, node TEXT, method TEXT NOT NULL, path TEXT NOT NULL,
    status INTEGER NOT NULL, duration_ms INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS requests_at ON requests (at);
CREATE INDEX IF NOT EXISTS requests_caller ON requests (caller, at);
CREATE TABLE IF NOT EXISTS usage (
    at INTEGER NOT NULL, caller TEXT NOT NULL, node TEXT, provider TEXT NOT NULL, model TEXT NOT NULL,
    requests INTEGER NOT NULL, tokens INTEGER NOT NULL, cost_usd REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_at ON usage (at);
CREATE INDEX IF NOT EXISTS usage_caller ON usage (caller, at);
`;

export interface UsageTotal {
    costUsd: number;
    provider: string;
    requests: number;
    tokens: number;
}

export interface CallerUsage extends UsageTotal {
    caller: string;
    lastSeen: number;
    model: string;
}

export interface RecordedRequest {
    id: number;
    at: number;
    caller: string;
    durationMs: number;
    method: string;
    node: string | null;
    path: string;
    status: number;
}

/** What each caller did in the last 30 days. */
export interface ActivityLog {
    close: () => void;
    /** Newest first. Covers every caller unless one is named. */
    recentRequests: (caller?: string) => RecordedRequest[];
    recordRequest: (
        caller: Caller | undefined,
        request: Pick<RecordedRequest, "durationMs" | "method" | "path" | "status">,
    ) => void;
    recordUsage: (caller: Caller, entries: ObservedUsageEntry[]) => void;
    /** Usage per provider and model, most tokens first. Covers every caller unless one is named. */
    usageByCaller: (caller?: string) => CallerUsage[];
    usageSince: (caller: string, sinceMs: number) => UsageTotal[];
}

/** Client-reported counts; a negative one would hand back spent budget. */
function count(value: number): number {
    return Math.max(0, value);
}

async function openDatabase(): Promise<Database> {
    const path = join(getConfigRootDir(), ACTIVITY_FILE_NAME);
    await mkdir(dirname(path), { recursive: true });
    const database = new Database(path, { create: true, strict: true });
    await chmod(path, OWNER_ONLY);
    database.run("PRAGMA journal_mode = WAL");
    database.run("PRAGMA busy_timeout = 5000");
    database.run(SCHEMA);
    return database;
}

/** Losing a record must not fail the request it describes, nor crash the broker from a timer. */
function attempt(action: string, write: () => unknown): void {
    try {
        write();
    } catch (error) {
        logger.error(`could not ${action}`, { error: errorMessage(error) });
    }
}

function schedulePruning(database: Database): () => void {
    const prune = (): void => {
        const cutoff = Date.now() - ACTIVITY_RETENTION_MS;
        database.query("DELETE FROM requests WHERE at < $cutoff").run({ cutoff });
        database.query("DELETE FROM usage WHERE at < $cutoff").run({ cutoff });
    };
    prune();
    const timer = setInterval(() => attempt("prune old activity", prune), PRUNE_INTERVAL_MS);
    timer.unref();
    return () => clearInterval(timer);
}

function createWriters(database: Database): Pick<ActivityLog, "recordRequest" | "recordUsage"> {
    const insertRequest = database.query(
        "INSERT INTO requests VALUES ($at, $caller, $node, $method, $path, $status, $durationMs)",
    );
    const insertUsage = database.query(
        "INSERT INTO usage VALUES ($at, $caller, $node, $provider, $model, $requests, $tokens, $costUsd)",
    );
    const insertEntries = database.transaction((caller: Caller, entries: ObservedUsageEntry[]) => {
        for (const entry of entries) {
            insertUsage.run({
                // The client's own timestamp could move usage out of a limit's window.
                at: Date.now(),
                caller: caller.id,
                costUsd: count(entry.costUsd),
                model: entry.model,
                node: caller.node ?? null,
                provider: entry.provider,
                requests: count(entry.requests),
                tokens:
                    count(entry.inputTokens) +
                    count(entry.outputTokens) +
                    count(entry.cacheReadTokens) +
                    count(entry.cacheWriteTokens),
            });
        }
    });

    return {
        recordRequest: (caller, request) =>
            attempt("record a request", () =>
                insertRequest.run({
                    ...request,
                    at: Date.now(),
                    caller: caller?.id ?? UNIDENTIFIED,
                    node: caller?.node ?? null,
                }),
            ),
        recordUsage: (caller, entries) => attempt("record usage", () => insertEntries(caller, entries)),
    };
}

function createReaders(database: Database): Pick<ActivityLog, "recentRequests" | "usageByCaller" | "usageSince"> {
    const selectRequests = database.query<RecordedRequest, { caller: string | null; limit: number }>(
        `SELECT rowid AS id, at, caller, node, method, path, status, duration_ms AS durationMs FROM requests
         WHERE $caller IS NULL OR caller = $caller ORDER BY at DESC, rowid DESC LIMIT $limit`,
    );
    const selectUsage = database.query<CallerUsage, { caller: string | null; since: number }>(
        `SELECT caller, provider, model, SUM(requests) AS requests, SUM(tokens) AS tokens,
                SUM(cost_usd) AS costUsd, MAX(at) AS lastSeen
         FROM usage WHERE at >= $since AND ($caller IS NULL OR caller = $caller)
         GROUP BY caller, provider, model ORDER BY tokens DESC, caller, provider, model`,
    );
    const selectTotals = database.query<UsageTotal, { caller: string; since: number }>(
        `SELECT provider, SUM(requests) AS requests, SUM(tokens) AS tokens, SUM(cost_usd) AS costUsd
         FROM usage WHERE caller = $caller AND at >= $since GROUP BY provider`,
    );

    return {
        recentRequests: (caller) => selectRequests.all({ caller: caller ?? null, limit: RECENT_REQUEST_COUNT }),
        usageByCaller: (caller) =>
            selectUsage.all({ caller: caller ?? null, since: Date.now() - ACTIVITY_RETENTION_MS }),
        usageSince: (caller, since) => selectTotals.all({ caller, since }),
    };
}

export async function openActivityLog(): Promise<ActivityLog> {
    const database = await openDatabase();
    const stopPruning = schedulePruning(database);
    return {
        ...createReaders(database),
        ...createWriters(database),
        close: () => {
            stopPruning();
            database.close();
        },
    };
}
