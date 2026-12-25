import type { ClientProviderUsage, ClientUsage } from "../api/types";
import type { Column } from "./DataTable";
import { DataTable } from "./DataTable";
import { DateWithAge } from "./DateWithAge";
import { formatCount } from "../lib/format";

function total({ providers }: ClientUsage, count: (usage: ClientProviderUsage) => number): string {
    return formatCount(providers.reduce((sum, usage) => sum + count(usage), 0));
}

function cacheTokens({ cacheReadTokens, cacheWriteTokens }: ClientProviderUsage): number {
    return cacheReadTokens + cacheWriteTokens;
}

function allTokens(usage: ClientProviderUsage): number {
    return usage.inputTokens + usage.outputTokens + cacheTokens(usage);
}

const COLUMNS: Column<ClientUsage>[] = [
    {
        key: "client",
        header: "Client",
        cell: ({ hostname, installId }) => (
            <>
                <span>{hostname || "Unnamed client"}</span>
                <small className="mono">{installId}</small>
            </>
        ),
    },
    {
        key: "providers",
        header: "Providers",
        cell: ({ providers }) => providers.map(({ provider }) => provider).join(", ") || "—",
    },
    {
        key: "calls",
        header: "Calls",
        className: "numeric",
        cell: (client) => total(client, ({ requests }) => requests),
    },
    {
        key: "input",
        header: "Input",
        className: "numeric",
        cell: (client) => total(client, ({ inputTokens }) => inputTokens),
    },
    {
        key: "output",
        header: "Output",
        className: "numeric",
        cell: (client) => total(client, ({ outputTokens }) => outputTokens),
    },
    { key: "cache", header: "Cache", className: "numeric", cell: (client) => total(client, cacheTokens) },
    {
        key: "total",
        header: "Total tokens",
        className: "numeric numeric--strong",
        cell: (client) => total(client, allTokens),
    },
    {
        key: "last-seen",
        header: "Last seen",
        className: "numeric",
        cell: ({ lastSeen }) => <DateWithAge at={lastSeen} fallback="Unknown" />,
    },
];

export function ClientUsageTable({ clients }: { clients: ClientUsage[] }) {
    return <DataTable columns={COLUMNS} rowKey={({ installId }) => installId} rows={clients} />;
}
