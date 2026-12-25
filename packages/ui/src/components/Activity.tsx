import type { Activity as ActivityData, AsyncState, CallerUsage } from "../api/types";
import { formatCount, formatDollars } from "../lib/format";
import { AsyncSection } from "./AsyncSection";
import type { Column } from "./DataTable";
import { DataTable } from "./DataTable";
import { DateWithAge } from "./DateWithAge";
import { EmptyState } from "./EmptyState";
import { getActivity } from "../api/client";
import { recentRequestColumns } from "./requestColumns";
import { REQUESTS_PATH } from "../lib/paths";
import { Section } from "./Section";
import { useAsyncData } from "../lib/useAsyncData";

const REFRESH_INTERVAL_MS = 30_000;

const USAGE_COLUMNS: Column<CallerUsage>[] = [
    { key: "caller", header: "Caller", cell: ({ caller }) => caller },
    {
        key: "provider",
        header: "Provider",
        cell: ({ model, provider }) => (
            <>
                <span>{provider}</span>
                <small className="mono">{model}</small>
            </>
        ),
    },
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

function UsageByCaller({ activity }: { activity: AsyncState<ActivityData> }) {
    return (
        <Section id="activity" title="Activity by caller" aside={<span className="label">Last 30 days</span>}>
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
                            columns={USAGE_COLUMNS}
                            rowKey={({ caller, model, provider }) => `${caller} ${provider} ${model}`}
                            rows={usage}
                        />
                    )}
                </AsyncSection>
            </div>
        </Section>
    );
}

function RecentRequests({ activity }: { activity: AsyncState<ActivityData> }) {
    return (
        <Section id="requests" title="Recent requests">
            <div className="table-frame table-frame--scroll">
                <AsyncSection
                    state={activity}
                    loading="Loading requests…"
                    failure="Requests could not be loaded"
                    empty={({ requests }) => requests.length === 0}
                    emptyContent={
                        <EmptyState title="No requests yet." hint="Every request to the broker will appear here." />
                    }
                >
                    {({ requests }) => (
                        <>
                            <DataTable
                                className="request-table"
                                columns={recentRequestColumns}
                                rowKey={({ id }) => id}
                                rows={requests}
                            />
                            <a className="table-link" href={REQUESTS_PATH}>
                                View all requests
                            </a>
                        </>
                    )}
                </AsyncSection>
            </div>
        </Section>
    );
}

export function Activity() {
    const [activity] = useAsyncData(getActivity, REFRESH_INTERVAL_MS);
    return (
        <>
            <UsageByCaller activity={activity} />
            <RecentRequests activity={activity} />
        </>
    );
}
