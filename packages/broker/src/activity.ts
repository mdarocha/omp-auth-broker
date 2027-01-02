import { chmod, mkdir } from "node:fs/promises";
import { dirname, join } from "node:path";
import { getConfigRootDir, logger } from "@oh-my-pi/pi-utils";
import type { Caller } from "./identity";
import { createRequestQueries } from "./request-queries";
import { Database } from "bun:sqlite";
import { errorMessage } from "./http";
import type { ObservedUsageEntry } from "@oh-my-pi/pi-ai/usage";
import type { RequestQueries } from "./request-queries";

/** How far back usage counts, for totals and for ACL limits. */
export const USAGE_WINDOW_MS = 30 * 24 * 60 * 60 * 1000;

/** Today included, so the first day starts inside the usage window. */
const CHART_DAYS = 30;
const ACTIVITY_FILE_NAME = "auth-broker.activity.db";
const MAX_DATABASE_BYTES = 64 * 1024 * 1024;
const TRIM_INTERVAL_MS = 60 * 60 * 1000;
const OWNER_ONLY = 0o600;
const UNIDENTIFIED = "unidentified";

/** Applied in order; `user_version` counts the ones a database already has. */
const MIGRATIONS = [
    `
CREATE TABLE IF NOT EXISTS requests (
    at INTEGER NOT NULL, caller TEXT NOT NULL, node TEXT, method TEXT NOT NULL, path TEXT NOT NULL,
    status INTEGER NOT NULL, duration_ms INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS usage (
    at INTEGER NOT NULL, caller TEXT NOT NULL, node TEXT, provider TEXT NOT NULL, model TEXT NOT NULL,
    requests INTEGER NOT NULL, tokens INTEGER NOT NULL, cost_usd REAL NOT NULL
);
CREATE INDEX IF NOT EXISTS usage_at ON usage (at);
CREATE INDEX IF NOT EXISTS usage_caller ON usage (caller, at);
`,
    // VACUUM renumbers rows without an explicit key, and a streaming request is updated by its id once it ends.
    `
ALTER TABLE requests RENAME TO old_requests;
CREATE TABLE requests (
    id INTEGER PRIMARY KEY, at INTEGER NOT NULL, caller TEXT NOT NULL, node TEXT, method TEXT NOT NULL,
    path TEXT NOT NULL, status INTEGER NOT NULL, duration_ms INTEGER NOT NULL,
    provider TEXT, model TEXT, input_tokens INTEGER, output_tokens INTEGER, cost_usd REAL
);
INSERT INTO requests (at, caller, node, method, path, status, duration_ms)
    SELECT at, caller, node, method, path, status, duration_ms FROM old_requests ORDER BY at, rowid;
DROP TABLE old_requests;
CREATE INDEX requests_caller ON requests (caller);
`,
];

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
    /** The user's device. Nodes with the same tags are one client, because ephemeral ones come and go. */
    node: string | null;
}

/** Tokens per provider and day, in the time zone of the broker's host. */
export interface DailyUsage {
    /** The last 30 days as `YYYY-MM-DD`, oldest first. */
    days: string[];
    /** Most tokens first. `tokens` has one entry per day. */
    providers: { id: string; tokens: number[] }[];
}

interface AnsweredRequest {
    durationMs: number;
    method: string;
    path: string;
    status: number;
}

/** Every request the broker answered, and the usage reported to it. Never holds prompts, replies or credentials. */
export interface ActivityLog extends RequestQueries {
    close: () => void;
    /** Covers every caller unless one is named. */
    dailyUsage: (caller?: string) => DailyUsage;
    /** Adds what an inference request used, which is only known once its reply has ended. */
    recordModelCall: (requestId: number, entry: ObservedUsageEntry, durationMs: number) => void;
    /** Returns the id of the recorded request. */
    recordRequest: (caller: Caller | undefined, request: AnsweredRequest) => number | undefined;
    recordUsage: (caller: Caller, entries: ObservedUsageEntry[]) => void;
    /** Usage per client, provider and model, most tokens first. Covers every caller unless one is named. */
    usageByCaller: (caller?: string) => CallerUsage[];
    usageSince: (caller: string, sinceMs: number) => UsageTotal[];
}

/** Client-reported counts; a negative one would hand back spent budget. */
function count(value: number): number {
    return Math.max(0, value);
}

function promptTokens(entry: ObservedUsageEntry): number {
    return count(entry.inputTokens) + count(entry.cacheReadTokens) + count(entry.cacheWriteTokens);
}

function readPragma(database: Database, name: string): number {
    return Number(database.query(`PRAGMA ${name}`).values()[0]?.[0]);
}

function migrate(database: Database): void {
    const applied = readPragma(database, "user_version");
    database.transaction(() => {
        for (const migration of MIGRATIONS.slice(applied)) {
            database.run(migration);
        }
        database.run(`PRAGMA user_version = ${MIGRATIONS.length}`);
    })();
}

async function openDatabase(): Promise<Database> {
    const path = join(getConfigRootDir(), ACTIVITY_FILE_NAME);
    await mkdir(dirname(path), { recursive: true });
    const database = new Database(path, { create: true, strict: true });
    await chmod(path, OWNER_ONLY);
    database.run("PRAGMA journal_mode = WAL");
    // Writes would otherwise block every request on a disk sync. Only a power loss can cost the last records.
    database.run("PRAGMA synchronous = NORMAL");
    database.run("PRAGMA busy_timeout = 5000");
    migrate(database);
    return database;
}

/** Losing a record must not fail the request it describes, nor crash the broker from a timer. */
function attempt<T>(action: string, write: () => T): T | undefined {
    try {
        return write();
    } catch (error) {
        logger.error(`could not ${action}`, { error: errorMessage(error) });
        return undefined;
    }
}

function usedBytes(database: Database): number {
    const usedPages = readPragma(database, "page_count") - readPragma(database, "freelist_count");
    return usedPages * readPragma(database, "page_size");
}

/**
 * Once the database outgrows `maxBytes`, drops its oldest requests, a quarter at a time, and shrinks the file.
 * Usage inside the window stays whatever the size, because losing it would hand back spent budgets.
 */
function trim(database: Database, maxBytes: number): void {
    if (usedBytes(database) <= maxBytes) {
        return;
    }

    database.query("DELETE FROM usage WHERE at < $cutoff").run({ cutoff: Date.now() - USAGE_WINDOW_MS });
    const deleteOldest = database.query(
        `DELETE FROM requests WHERE id <=
         (SELECT id FROM requests ORDER BY id LIMIT 1 OFFSET (SELECT COUNT(*) / 4 FROM requests))`,
    );
    while (usedBytes(database) > maxBytes && deleteOldest.run().changes > 0) {
        // Each pass deletes; the condition measures.
    }
    database.run("VACUUM");
    database.run("PRAGMA wal_checkpoint(TRUNCATE)");
}

function createWriters(database: Database): Pick<ActivityLog, "recordModelCall" | "recordRequest" | "recordUsage"> {
    const insertRequest = database.query(
        `INSERT INTO requests (at, caller, node, method, path, status, duration_ms)
         VALUES ($at, $caller, $node, $method, $path, $status, $durationMs)`,
    );
    const updateRequest = database.query(
        // A request with web searches makes several model calls. The last one is the reply.
        `UPDATE requests SET provider = $provider, model = $model,
         input_tokens = COALESCE(input_tokens, 0) + $inputTokens,
         output_tokens = COALESCE(output_tokens, 0) + $outputTokens,
         cost_usd = COALESCE(cost_usd, 0) + $costUsd, duration_ms = $durationMs WHERE id = $id`,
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
                tokens: promptTokens(entry) + count(entry.outputTokens),
            });
        }
    });

    return {
        recordModelCall: (id, entry, durationMs) =>
            void attempt("record a model call", () =>
                updateRequest.run({
                    costUsd: entry.costUsd,
                    durationMs,
                    id,
                    inputTokens: promptTokens(entry),
                    model: entry.model,
                    outputTokens: entry.outputTokens,
                    provider: entry.provider,
                }),
            ),
        recordRequest: (caller, request) =>
            attempt("record a request", () => {
                const { lastInsertRowid } = insertRequest.run({
                    ...request,
                    at: Date.now(),
                    caller: caller?.id ?? UNIDENTIFIED,
                    node: caller?.node ?? null,
                });
                return Number(lastInsertRowid);
            }),
        recordUsage: (caller, entries) => attempt("record usage", () => insertEntries(caller, entries)),
    };
}

function sum(values: number[]): number {
    return values.reduce((total, value) => total + value, 0);
}

function createUsageQueries(database: Database): Pick<ActivityLog, "dailyUsage" | "usageByCaller" | "usageSince"> {
    const selectUsage = database.query<CallerUsage, { caller: string | null; since: number }>(
        `SELECT caller, CASE WHEN caller LIKE 'tag:%' THEN NULL ELSE node END AS node, provider, model,
                SUM(requests) AS requests, SUM(tokens) AS tokens, SUM(cost_usd) AS costUsd, MAX(at) AS lastSeen
         FROM usage WHERE at >= $since AND ($caller IS NULL OR caller = $caller)
         GROUP BY 1, 2, 3, 4 ORDER BY 6 DESC, 1, 2, 3, 4`,
    );
    const selectTotals = database.query<UsageTotal, { caller: string; since: number }>(
        `SELECT provider, SUM(requests) AS requests, SUM(tokens) AS tokens, SUM(cost_usd) AS costUsd
         FROM usage WHERE caller = $caller AND at >= $since GROUP BY provider`,
    );
    // SQLite names the days here and below, so that both use the same time zone.
    const selectDays = database.query<{ day: string }, []>(
        `WITH RECURSIVE ages(age) AS (SELECT ${CHART_DAYS - 1} UNION ALL SELECT age - 1 FROM ages WHERE age > 0)
         SELECT date('now', 'localtime', -age || ' days') AS day FROM ages`,
    );
    const selectDaily = database.query<
        { day: string; provider: string; tokens: number },
        { caller: string | null; since: number }
    >(
        `SELECT date(at / 1000, 'unixepoch', 'localtime') AS day, provider, SUM(tokens) AS tokens
         FROM usage WHERE at >= $since AND ($caller IS NULL OR caller = $caller) GROUP BY 1, 2`,
    );

    return {
        dailyUsage: (caller) => {
            const days = selectDays.all().map(({ day }) => day);
            const rows = selectDaily
                .all({ caller: caller ?? null, since: Date.now() - USAGE_WINDOW_MS })
                .filter(({ day, tokens }) => tokens > 0 && days.includes(day));
            const providers = [...Map.groupBy(rows, ({ provider }) => provider)].map(([id, used]) => ({
                id,
                tokens: days.map((day) => used.find((row) => row.day === day)?.tokens ?? 0),
            }));
            return { days, providers: providers.toSorted((a, b) => sum(b.tokens) - sum(a.tokens)) };
        },
        usageByCaller: (caller) => selectUsage.all({ caller: caller ?? null, since: Date.now() - USAGE_WINDOW_MS }),
        usageSince: (caller, since) => selectTotals.all({ caller, since }),
    };
}

export async function openActivityLog(maxBytes = MAX_DATABASE_BYTES): Promise<ActivityLog> {
    const database = await openDatabase();
    const trimNow = (): void => attempt("trim the activity log", () => trim(database, maxBytes));
    trimNow();
    const timer = setInterval(trimNow, TRIM_INTERVAL_MS);
    timer.unref();

    return {
        ...createRequestQueries(database),
        ...createUsageQueries(database),
        ...createWriters(database),
        close: () => {
            clearInterval(timer);
            database.close();
        },
    };
}
