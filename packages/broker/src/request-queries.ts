import type { Database } from "bun:sqlite";

const RECENT_COUNT = 20;
/** How many of the latest requests are searched for duplicates. */
const RECENT_WINDOW = 1000;
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 200;
const HOUR_MS = 60 * 60 * 1000;

const COLUMNS = `id, at, caller, node, method, path, status, duration_ms AS durationMs, provider, model,
    input_tokens AS inputTokens, output_tokens AS outputTokens, cost_usd AS costUsd`;

export interface RecordedRequest {
    id: number;
    at: number;
    caller: string;
    /** Until the response started, or until the model's reply ended. */
    durationMs: number;
    method: string;
    node: string | null;
    path: string;
    status: number;
    /** These are set for inference requests that reached a model. */
    provider: string | null;
    model: string | null;
    inputTokens: number | null;
    outputTokens: number | null;
    costUsd: number | null;
}

/** The latest of `count` alike requests, with their tokens and cost added up. */
export interface RequestGroup extends RecordedRequest {
    count: number;
}

export interface RequestPage {
    requests: RecordedRequest[];
    /** How many requests match, on every page. */
    total: number;
}

/** The values that requests can be filtered by. */
export interface RequestFacets {
    callers: string[];
    models: string[];
    paths: string[];
}

/** Each covers every caller unless one is named. */
export interface RequestQueries {
    /** The page that the parameters of `GET /api/requests` ask for. An unknown sort, order, page or size falls back to the default. */
    findRequests: (params: URLSearchParams, caller?: string) => RequestPage;
    /** Newest first, with repeated requests folded into one. */
    recentRequests: (caller?: string) => RequestGroup[];
    requestFacets: (caller?: string) => RequestFacets;
}

interface Filter {
    condition: string;
    parse: (value: string) => number | string;
}

const FILTERS: Record<string, Filter> = {
    caller: { condition: "caller = $caller", parse: String },
    hours: { condition: "at >= $hours", parse: (hours) => Date.now() - Number(hours) * HOUR_MS },
    model: { condition: "model = $model", parse: String },
    path: { condition: "path = $path", parse: String },
    search: {
        condition:
            "instr(lower(concat_ws(' ', method, path, status, caller, node, provider, model)), lower($search)) > 0",
        parse: String,
    },
    status: { condition: "status / 100 = $status", parse: (status) => Number.parseInt(status, 10) },
};

const DEFAULT_SORT = "id";
const SORTS = new Map([
    ["caller", "caller"],
    ["cost", "cost_usd"],
    ["duration", "duration_ms"],
    ["input", "input_tokens"],
    ["model", "model"],
    ["output", "output_tokens"],
    ["provider", "provider"],
    ["request", "path"],
    ["status", "status"],
    ["time", DEFAULT_SORT],
]);

function readCount(params: URLSearchParams, key: string, fallback: number): number {
    const value = Number(params.get(key));
    return Number.isSafeInteger(value) && value > 0 ? value : fallback;
}

function readFilters(params: URLSearchParams): Record<string, number | string> {
    return Object.fromEntries(
        Object.entries(FILTERS).flatMap(([key, { parse }]) => {
            const value = params.get(key);
            return value ? [[key, parse(value)]] : [];
        }),
    );
}

export function createRequestQueries(database: Database): RequestQueries {
    // The UI polls several endpoints, so its reads share one group. SQLite takes the bare columns from the MAX(id) row.
    const selectRecent = database.query<RequestGroup, { caller: string | null }>(
        `SELECT MAX(id) AS id, at, caller, node, method, groupPath AS path, status, duration_ms AS durationMs,
                provider, model, SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
                SUM(cost_usd) AS costUsd, COUNT(*) AS count
         FROM (SELECT *, iif(method = 'GET' AND path LIKE '/api/%', '/api/*', path) AS groupPath FROM requests
               WHERE $caller IS NULL OR caller = $caller ORDER BY id DESC LIMIT ${RECENT_WINDOW})
         GROUP BY caller, node, method, groupPath, status, provider, model
         ORDER BY MAX(id) DESC LIMIT ${RECENT_COUNT}`,
    );
    const distinct = (column: "caller" | "model" | "path", caller?: string): string[] =>
        database
            .query<{ value: string }, { caller: string | null }>(
                `SELECT DISTINCT ${column} AS value FROM requests
                 WHERE ${column} IS NOT NULL AND ($caller IS NULL OR caller = $caller) ORDER BY value`,
            )
            .all({ caller: caller ?? null })
            .map(({ value }) => value);

    return {
        findRequests: (params, caller) => {
            const filters = { ...readFilters(params), ...(caller === undefined ? {} : { caller }) };
            const where = ["TRUE", ...Object.keys(filters).map((key) => FILTERS[key].condition)].join(" AND ");
            const sort = SORTS.get(params.get("sort") ?? "") ?? DEFAULT_SORT;
            const order = params.get("order") === "asc" ? "ASC" : "DESC";
            const limit = Math.min(readCount(params, "size", DEFAULT_PAGE_SIZE), MAX_PAGE_SIZE);
            const offset = (readCount(params, "page", 1) - 1) * limit;
            const matching = database.query<{ total: number }, Record<string, number | string>>(
                `SELECT COUNT(*) AS total FROM requests WHERE ${where}`,
            );
            const page = database.query<RecordedRequest, Record<string, number | string>>(
                `SELECT ${COLUMNS} FROM requests WHERE ${where}
                 ORDER BY ${sort} ${order} NULLS LAST, id DESC LIMIT $limit OFFSET $offset`,
            );
            return {
                requests: page.all({ ...filters, limit, offset }),
                total: matching.get(filters)?.total ?? 0,
            };
        },
        recentRequests: (caller) => selectRecent.all({ caller: caller ?? null }),
        requestFacets: (caller) => ({
            callers: distinct("caller", caller),
            models: distinct("model", caller),
            paths: distinct("path", caller),
        }),
    };
}
