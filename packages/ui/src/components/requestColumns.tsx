import { formatCount, formatDuration, formatShortDate, formatSmallDollars } from "../lib/format";
import type { Column } from "./DataTable";
import { ProviderName } from "./ProviderName";
import type { RecordedRequest } from "../api/types";

const STATUS_KINDS: Record<number, string> = { 2: "ok", 4: "warning", 5: "exhausted" };

function optional<T>(value: T | null, format: (value: T) => string): string {
    return value === null ? "—" : format(value);
}

function RequestName({ request: { count = 1, method, path } }: { request: RecordedRequest }) {
    return (
        <>
            {method} {path}
            {count > 1 && <span className="repeat-count">×{formatCount(count)}</span>}
        </>
    );
}

/** Keys match the sort names of `GET /api/requests`. */
export const requestColumns: Column<RecordedRequest>[] = [
    {
        key: "time",
        header: "Time",
        className: "numeric",
        cell: ({ at }) => formatShortDate(at),
        sortValue: ({ at }) => at,
    },
    {
        key: "request",
        header: "Request",
        className: "mono",
        cell: (request) => <RequestName request={request} />,
        sortValue: ({ path }) => path,
    },
    {
        key: "model",
        header: "Model",
        className: "model",
        cell: ({ model, provider }) => (model && provider ? <ProviderName providerId={provider} label={model} /> : "—"),
        sortValue: ({ model }) => model,
    },
    {
        key: "provider",
        header: "Provider",
        cell: ({ provider }) => provider ?? "—",
        sortValue: ({ provider }) => provider,
    },
    {
        key: "caller",
        header: "Caller",
        cell: ({ caller, node }) => <span title={node ?? undefined}>{caller}</span>,
        sortValue: ({ caller }) => caller,
    },
    {
        key: "input",
        header: "Input",
        className: "numeric",
        cell: ({ inputTokens }) => optional(inputTokens, formatCount),
        sortValue: ({ inputTokens }) => inputTokens,
    },
    {
        key: "output",
        header: "Output",
        className: "numeric",
        cell: ({ outputTokens }) => optional(outputTokens, formatCount),
        sortValue: ({ outputTokens }) => outputTokens,
    },
    {
        key: "cost",
        header: "Cost",
        className: "numeric",
        cell: ({ costUsd }) => optional(costUsd, formatSmallDollars),
        sortValue: ({ costUsd }) => costUsd,
    },
    {
        key: "duration",
        header: "Duration",
        className: "numeric",
        cell: ({ durationMs }) => formatDuration(durationMs),
        sortValue: ({ durationMs }) => durationMs,
    },
    {
        key: "status",
        header: "Status",
        cell: ({ status }) => (
            <span className={`status status--${STATUS_KINDS[Math.floor(status / 100)] ?? "neutral"}`}>{status}</span>
        ),
        sortValue: ({ status }) => status,
    },
];

const DETAIL_COLUMNS = new Set(["provider", "cost", "duration"]);
export const recentRequestColumns = requestColumns.filter(({ key }) => !DETAIL_COLUMNS.has(key));
