import type { CallerUsage, RecordedRequest } from "../api/types";
import { formatCount, formatDate, formatDollars, relativeTime } from "../lib/format";
import { AsyncSection } from "./AsyncSection";
import { getActivity } from "../api/client";
import { useAsyncData } from "../lib/useAsyncData";
import { useEffect } from "preact/hooks";
import { useNow } from "../lib/useNow";

const REFRESH_INTERVAL_MS = 30_000;

function UsageByCaller({ usage }: { usage: CallerUsage[] }) {
    const now = useNow();
    return (
        <table>
            <thead>
                <tr>
                    <th>Caller</th>
                    <th>Provider</th>
                    <th>Calls</th>
                    <th>Tokens</th>
                    <th>Cost</th>
                    <th>Last seen</th>
                </tr>
            </thead>
            <tbody>
                {usage.map(({ caller, costUsd, lastSeen, model, provider, requests, tokens }) => (
                    <tr key={`${caller} ${provider} ${model}`}>
                        <td data-label="Caller">{caller}</td>
                        <td data-label="Provider">
                            <span>{provider}</span>
                            <small className="mono">{model}</small>
                        </td>
                        <td className="numeric" data-label="Calls">
                            {formatCount(requests)}
                        </td>
                        <td className="numeric numeric--strong" data-label="Tokens">
                            {formatCount(tokens)}
                        </td>
                        <td className="numeric" data-label="Cost">
                            {formatDollars(costUsd)}
                        </td>
                        <td className="numeric" data-label="Last seen">
                            <span>{formatDate(lastSeen, "Unknown")}</span>
                            <small>{relativeTime(lastSeen - now)}</small>
                        </td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

function RecentRequests({ requests }: { requests: RecordedRequest[] }) {
    return (
        <table>
            <thead>
                <tr>
                    <th>Time</th>
                    <th>Caller</th>
                    <th>Request</th>
                    <th>Status</th>
                    <th>Duration</th>
                </tr>
            </thead>
            <tbody>
                {requests.map(({ at, caller, durationMs, id, method, node, path, status }) => (
                    <tr key={id}>
                        <td className="numeric" data-label="Time">
                            {formatDate(at, "Unknown")}
                        </td>
                        <td data-label="Caller">
                            <span>{caller}</span>
                            {node && <small className="mono">{node}</small>}
                        </td>
                        <td className="mono" data-label="Request">
                            {method} {path}
                        </td>
                        <td className="numeric" data-label="Status">
                            {status}
                        </td>
                        <td className="numeric" data-label="Duration">
                            {formatCount(durationMs)} ms
                        </td>
                    </tr>
                ))}
            </tbody>
        </table>
    );
}

export function Activity() {
    const [activity, reload] = useAsyncData(getActivity);

    useEffect(() => {
        void reload();
        const interval = setInterval(() => {
            if (document.visibilityState === "visible") {
                void reload();
            }
        }, REFRESH_INTERVAL_MS);
        return () => clearInterval(interval);
    }, [reload]);

    return (
        <section className="section" aria-labelledby="activity-heading">
            <div className="section__head">
                <h2 id="activity-heading">Activity by caller</h2>
                <span className="label">Last 30 days</span>
            </div>
            <AsyncSection
                state={activity}
                loading={<output className="notice">Loading activity…</output>}
                error={
                    <p className="notice notice--error" role="alert">
                        Activity is unavailable.
                    </p>
                }
                empty={({ requests, usage }) => requests.length === 0 && usage.length === 0}
                emptyContent={<p className="notice">No activity has been recorded yet.</p>}
            >
                {({ requests, usage }) => (
                    <>
                        {usage.length > 0 && (
                            <div className="table-frame">
                                <UsageByCaller usage={usage} />
                            </div>
                        )}
                        <details className="recent-requests">
                            <summary>Recent requests</summary>
                            <div className="table-frame">
                                <RecentRequests requests={requests} />
                            </div>
                        </details>
                    </>
                )}
            </AsyncSection>
        </section>
    );
}
