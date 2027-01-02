import type { Activity, AsyncState } from "../api/types";
import { clientName, groupUsage, mergeModels, readUsage } from "../lib/usageGroups";
import type { Column, Sorting } from "./DataTable";
import { formatCount, formatDollars } from "../lib/format";
import type { Totals, Usage, UsageGroup } from "../lib/usageGroups";
import { AsyncSection } from "./AsyncSection";
import type { ComponentChildren } from "preact";
import { DataTable } from "./DataTable";
import { DateWithAge } from "./DateWithAge";
import { EmptyState } from "./EmptyState";
import { ProviderIcon } from "./ProviderIcon";
import { ProviderName } from "./ProviderName";
import { Section } from "./Section";
import type { Sort } from "../lib/sortRows";
import { sortRows } from "../lib/sortRows";
import { useState } from "preact/hooks";

const TOTAL_COLUMNS: Column<Totals>[] = [
    {
        key: "calls",
        header: "Calls",
        className: "numeric",
        cell: ({ requests }) => formatCount(requests),
        sortValue: ({ requests }) => requests,
    },
    {
        key: "tokens",
        header: "Tokens",
        className: "numeric numeric--strong",
        cell: ({ tokens }) => formatCount(tokens),
        sortValue: ({ tokens }) => tokens,
    },
    {
        key: "cost",
        header: "Cost",
        className: "numeric",
        cell: ({ costUsd }) => formatDollars(costUsd),
        sortValue: ({ costUsd }) => costUsd,
    },
    {
        key: "last-seen",
        header: "Last seen",
        className: "numeric",
        cell: ({ lastSeen }) => <DateWithAge at={lastSeen} fallback="Unknown" />,
        sortValue: ({ lastSeen }) => lastSeen,
    },
];

function Client(row: Usage) {
    return (
        <>
            <span title={row.node ?? undefined}>{clientName(row)}</span>
            {row.node && <small>{row.caller}</small>}
        </>
    );
}

function Model({ model, providers }: Usage) {
    return (
        <>
            <span className="provider-cell__inner">
                {providers.map((provider) => (
                    <ProviderIcon key={provider} providerId={provider} />
                ))}
                {model}
            </span>
            <small>{providers.join(", ")}</small>
        </>
    );
}

interface Grouping {
    canMergeModels: boolean;
    /** What the rows of each group's table stand for. */
    column: Column<Usage>;
    /** Gets the group's total. */
    heading: (total: Usage) => ComponentChildren;
    keyOf: (row: Usage) => string;
    label: string;
    rowKey: (row: Usage) => string;
}

const clientKey = ({ caller, node }: Usage): string => `${caller} ${node ?? ""}`;
const modelKey = (row: Usage): string => row.modelKey;
const modelName = ({ model }: Usage): string => model;

const BY_CLIENT: Grouping = {
    canMergeModels: true,
    column: { key: "model", header: "Model", cell: Model, sortValue: modelName },
    heading: Client,
    keyOf: clientKey,
    label: "By client",
    rowKey: modelKey,
};

const BY_MODEL: Grouping = {
    canMergeModels: true,
    column: { key: "client", header: "Client", cell: Client, sortValue: clientName },
    heading: Model,
    keyOf: modelKey,
    label: "By model",
    rowKey: clientKey,
};

const BY_PROVIDER: Grouping = {
    canMergeModels: false,
    column: { key: "model", header: "Model", cell: modelName, sortValue: modelName },
    heading: ({ providers }) => <ProviderName providerId={providers[0]} />,
    keyOf: ({ providers }) => providers[0],
    label: "By provider",
    rowKey: modelKey,
};

function GroupingSwitch({ current, onChange }: { current: Grouping; onChange: (grouping: Grouping) => void }) {
    return (
        <fieldset className="segmented" aria-label="Group activity">
            {[BY_CLIENT, BY_MODEL, BY_PROVIDER].map((grouping) => (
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

function MergeToggle({ isMerging, onChange }: { isMerging: boolean; onChange: (isMerging: boolean) => void }) {
    return (
        <div className="segmented">
            <button
                type="button"
                aria-pressed={isMerging}
                title="Count a model as one across providers and context window sizes"
                onClick={() => onChange(!isMerging)}
            >
                Merge models
            </button>
        </div>
    );
}

function GroupTable({ group, grouping, sorting }: { group: UsageGroup; grouping: Grouping; sorting: Sorting }) {
    const columns = [grouping.column, ...TOTAL_COLUMNS];
    return (
        <DataTable
            caption={grouping.heading(group.total)}
            className="activity-table"
            columns={columns}
            footer={
                <tr>
                    <th scope="row">Total</th>
                    {TOTAL_COLUMNS.map(({ cell, className, header, key }) => (
                        <td key={key} className={className} data-label={header}>
                            {cell(group.total)}
                        </td>
                    ))}
                </tr>
            }
            rowKey={grouping.rowKey}
            rows={sortRows(group.rows, columns, sorting.sort)}
            sorting={sorting}
        />
    );
}

export function ClientActivity({ activity }: { activity: AsyncState<Activity> }) {
    const [grouping, setGrouping] = useState(BY_CLIENT);
    const [isMerging, setMerging] = useState(false);
    // All groups share it, as their columns line up like those of one table.
    const [sort, setSort] = useState<Sort>();
    const hasGroups = activity.phase === "ready" && activity.data.usage.length > 0;
    return (
        <Section
            id="activity"
            title="Client activity"
            aside={
                <div className="section__tools">
                    <span className="label">Last 30 days</span>
                    {grouping.canMergeModels && <MergeToggle isMerging={isMerging} onChange={setMerging} />}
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
                    {({ usage }) => {
                        const rows = readUsage(usage);
                        const merged = isMerging && grouping.canMergeModels ? mergeModels(rows) : rows;
                        return groupUsage(merged, grouping.keyOf, grouping.rowKey).map((group) => (
                            <div className="table-frame" key={group.key}>
                                <GroupTable group={group} grouping={grouping} sorting={{ sort, onSort: setSort }} />
                            </div>
                        ));
                    }}
                </AsyncSection>
            </div>
        </Section>
    );
}
