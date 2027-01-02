import { formatCount, formatDollars } from "../lib/format";
import type { LimitStatus, Whoami } from "../api/types";
import type { Column } from "./DataTable";
import { DataTable } from "./DataTable";
import { Section } from "./Section";
import { StatusBadge } from "./StatusBadge";

const METRIC_LABELS: Record<LimitStatus["metric"], string> = {
    costUsd: "Cost",
    requests: "Calls",
    tokens: "Tokens",
};

const providerNames = ({ providers }: LimitStatus): string =>
    providers.map((name) => name.replace("provider:", "")).join(", ");
const limitName = ({ metric, window }: LimitStatus): string => `${METRIC_LABELS[metric]} per ${window}`;

const COLUMNS: Column<LimitStatus>[] = [
    { key: "providers", header: "Providers", cell: providerNames, sortValue: providerNames },
    { key: "limit", header: "Limit", cell: limitName, sortValue: limitName },
    {
        key: "used",
        header: "Used",
        className: "numeric",
        cell: ({ limit, metric, used }) => {
            const format = metric === "costUsd" ? formatDollars : formatCount;
            return `${format(used)} / ${format(limit)}`;
        },
        sortValue: ({ limit, used }) => used / limit,
    },
    {
        key: "status",
        header: "Status",
        cell: ({ limit, used }) =>
            used >= limit ? (
                <StatusBadge
                    kind="exhausted"
                    label="Spent"
                    explanation="The broker withholds these credentials until older usage leaves the window."
                />
            ) : (
                <StatusBadge kind="ok" label="OK" explanation="Within the limit." />
            ),
        sortValue: ({ limit, used }) => Number(used >= limit),
    },
];

export function YourAccess({ access: { admin, caller, limits, targets } }: { access: Whoami }) {
    return (
        <Section
            id="access"
            title="Your access"
            aside={<span className="mono">{caller?.id ?? "Unidentified caller"}</span>}
        >
            <p className="access-grants">
                {admin ? "You can manage this broker. " : ""}
                {targets.length > 0 ? `Granted: ${targets.join(", ")}` : "No grant applies to you."}
            </p>
            {limits.length > 0 && (
                <div className="table-frame">
                    <DataTable
                        columns={COLUMNS}
                        rowKey={({ metric, providers, window }) => `${providers.join(" ")} ${metric} ${window}`}
                        rows={limits}
                    />
                </div>
            )}
        </Section>
    );
}
