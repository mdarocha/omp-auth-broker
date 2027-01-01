import type { Activity, AsyncState, CallerUsage } from "../api/types";
import { clientName, groupUsage } from "../lib/usageGroups";
import { formatCount, formatDollars } from "../lib/format";
import { AsyncSection } from "./AsyncSection";
import type { Column } from "./DataTable";
import type { ComponentChildren } from "preact";
import { DataTable } from "./DataTable";
import { DateWithAge } from "./DateWithAge";
import { EmptyState } from "./EmptyState";
import { ProviderName } from "./ProviderName";
import { Section } from "./Section";
import type { UsageGroup } from "../lib/usageGroups";
import { useState } from "preact/hooks";

type Totals = Pick<CallerUsage, "costUsd" | "lastSeen" | "requests" | "tokens">;

const TOTAL_COLUMNS: Column<Totals>[] = [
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

function Client(row: CallerUsage) {
    return (
        <>
            <span title={row.node ?? undefined}>{clientName(row)}</span>
            {row.node && <small>{row.caller}</small>}
        </>
    );
}

function Model({ model, provider }: CallerUsage) {
    return (
        <>
            <ProviderName providerId={provider} label={model} />
            <small>{provider}</small>
        </>
    );
}

interface Grouping {
    /** The other dimension, one row per value in each group's table. */
    column: Column<CallerUsage>;
    heading: (row: CallerUsage) => ComponentChildren;
    keyOf: (row: CallerUsage) => string;
    label: string;
    rowKey: (row: CallerUsage) => string;
}

const clientKey = ({ caller, node }: CallerUsage): string => `${caller} ${node ?? ""}`;
const modelKey = ({ model, provider }: CallerUsage): string => `${provider} ${model}`;

const BY_CLIENT: Grouping = {
    column: { key: "model", header: "Model", cell: Model },
    heading: Client,
    keyOf: clientKey,
    label: "By client",
    rowKey: modelKey,
};

const BY_MODEL: Grouping = {
    column: { key: "client", header: "Client", cell: Client },
    heading: Model,
    keyOf: modelKey,
    label: "By model",
    rowKey: clientKey,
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

function GroupTable({ group, grouping }: { group: UsageGroup; grouping: Grouping }) {
    return (
        <DataTable
            caption={grouping.heading(group.rows[0])}
            className="activity-table"
            columns={[grouping.column, ...TOTAL_COLUMNS]}
            footer={
                <tr>
                    <th scope="row">Total</th>
                    {TOTAL_COLUMNS.map(({ cell, className, header, key }) => (
                        <td key={key} className={className} data-label={header}>
                            {cell(group)}
                        </td>
                    ))}
                </tr>
            }
            rowKey={grouping.rowKey}
            rows={group.rows}
        />
    );
}

export function ClientActivity({ activity }: { activity: AsyncState<Activity> }) {
    const [grouping, setGrouping] = useState(BY_CLIENT);
    const hasGroups = activity.phase === "ready" && activity.data.usage.length > 0;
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
            <div className={hasGroups ? "activity-groups" : "table-frame"}>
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
                    {({ usage }) =>
                        groupUsage(usage, grouping.keyOf).map((group) => (
                            <div className="table-frame" key={group.key}>
                                <GroupTable group={group} grouping={grouping} />
                            </div>
                        ))
                    }
                </AsyncSection>
            </div>
        </Section>
    );
}
