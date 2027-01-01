import type { Activity, AsyncState, CallerUsage } from "../api/types";
import { clientName, groupUsage } from "../lib/usageGroups";
import { formatCount, formatDollars } from "../lib/format";
import { AsyncSection } from "./AsyncSection";
import type { Column } from "./DataTable";
import { DataTable } from "./DataTable";
import { DateWithAge } from "./DateWithAge";
import { EmptyState } from "./EmptyState";
import { ProviderName } from "./ProviderName";
import { Section } from "./Section";
import type { UsageGroup } from "../lib/usageGroups";
import { useState } from "preact/hooks";

const MAX_NAMES = 3;

/** The names with the most tokens, and how many more there are. All of them are in the tooltip. */
function Names({ rows, nameOf }: { rows: CallerUsage[]; nameOf: (row: CallerUsage) => string }) {
    const names = [...new Set(rows.map(nameOf))];
    const hiddenCount = names.length - MAX_NAMES;
    return (
        <span title={names.join("\n")}>
            {names.slice(0, MAX_NAMES).join(", ")}
            {hiddenCount > 0 && ` +${hiddenCount} more`}
        </span>
    );
}

const TOTAL_COLUMNS: Column<UsageGroup>[] = [
    { key: "calls", header: "Calls", className: "numeric", cell: ({ requests }) => formatCount(requests) },
    {
        key: "tokens",
        header: "Tokens",
        className: "numeric numeric--strong",
        cell: ({ tokens }) => formatCount(tokens),
    },
    { key: "cost", header: "Cost", className: "numeric", cell: ({ costUsd }) => formatDollars(costUsd) },
    {
        key: "last-seen",
        header: "Last seen",
        className: "numeric",
        cell: ({ lastSeen }) => <DateWithAge at={lastSeen} fallback="Unknown" />,
    },
];

interface Grouping {
    columns: Column<UsageGroup>[];
    keyOf: (row: CallerUsage) => string;
    label: string;
}

const BY_CLIENT: Grouping = {
    columns: [
        {
            key: "client",
            header: "Client",
            cell: ({ rows: [row] }) => (
                <>
                    <span title={row.node ?? undefined}>{clientName(row)}</span>
                    {row.node && <small>{row.caller}</small>}
                </>
            ),
        },
        {
            key: "models",
            header: "Models",
            cell: ({ rows }) => <Names rows={rows} nameOf={({ model }) => model} />,
        },
        ...TOTAL_COLUMNS,
    ],
    keyOf: ({ caller, node }) => `${caller} ${node ?? ""}`,
    label: "By client",
};

const BY_MODEL: Grouping = {
    columns: [
        {
            key: "model",
            header: "Model",
            cell: ({ rows: [{ model, provider }] }) => (
                <>
                    <ProviderName providerId={provider} label={model} />
                    <small>{provider}</small>
                </>
            ),
        },
        { key: "clients", header: "Clients", cell: ({ rows }) => <Names rows={rows} nameOf={clientName} /> },
        ...TOTAL_COLUMNS,
    ],
    keyOf: ({ model, provider }) => `${provider} ${model}`,
    label: "By model",
};

function GroupingSwitch({ current, onChange }: { current: Grouping; onChange: (grouping: Grouping) => void }) {
    return (
        <fieldset className="segmented" aria-label="Group activity">
            {[BY_CLIENT, BY_MODEL].map((grouping) => (
                <button
                    key={grouping.label}
                    type="button"
                    aria-pressed={grouping === current}
                    onClick={() => onChange(grouping)}
                >
                    {grouping.label}
                </button>
            ))}
        </fieldset>
    );
}

export function ClientActivity({ activity }: { activity: AsyncState<Activity> }) {
    const [grouping, setGrouping] = useState(BY_CLIENT);
    return (
        <Section
            id="activity"
            title="Client activity"
            aside={
                <div className="section__tools">
                    <span className="label">Last 30 days</span>
                    <GroupingSwitch current={grouping} onChange={setGrouping} />
                </div>
            }
        >
            <div className="table-frame">
                <AsyncSection
                    state={activity}
                    loading="Loading activity…"
                    failure="Activity could not be loaded"
                    empty={({ usage }) => usage.length === 0}
                    emptyContent={
                        <EmptyState
                            title="No usage has been reported yet."
                            hint="Model calls through the broker, and those omp clients report, are counted here."
                        />
                    }
                >
                    {({ usage }) => (
                        <DataTable
                            columns={grouping.columns}
                            rowKey={({ key }) => key}
                            rows={groupUsage(usage, grouping.keyOf)}
                        />
                    )}
                </AsyncSection>
            </div>
        </Section>
    );
}
