import type { Activity as ActivityData, AsyncState } from "../api/types";
import { isPlainClick, navigate } from "../lib/router";
import { AsyncSection } from "./AsyncSection";
import { ClientActivity } from "./ClientActivity";
import { DataTable } from "./DataTable";
import { EmptyState } from "./EmptyState";
import { getActivity } from "../api/client";
import { ProviderUsage } from "./ProviderUsage";
import { recentRequestColumns } from "./requestColumns";
import { REQUESTS_PATH } from "../lib/paths";
import { Section } from "./Section";
import { useAsyncData } from "../lib/useAsyncData";

const REFRESH_INTERVAL_MS = 30_000;

function RecentRequests({ activity }: { activity: AsyncState<ActivityData> }) {
    return (
        <Section id="requests" title="Recent requests">
            <div className="table-frame">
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
                                className="request-table request-table--fit"
                                columns={recentRequestColumns}
                                rowKey={({ id }) => id}
                                rows={requests}
                            />
                            <a
                                className="table-link"
                                href={REQUESTS_PATH}
                                onClick={(event) => {
                                    if (isPlainClick(event)) {
                                        event.preventDefault();
                                        navigate(REQUESTS_PATH);
                                    }
                                }}
                            >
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
            <ProviderUsage />
            <ClientActivity activity={activity} />
            <RecentRequests activity={activity} />
        </>
    );
}
