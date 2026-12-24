import { formatCount, formatDollars } from "../lib/format";
import type { LimitStatus, Whoami } from "../api/types";
import { StatusBadge } from "./StatusBadge";

const METRIC_LABELS: Record<LimitStatus["metric"], string> = {
    costUsd: "Cost",
    requests: "Calls",
    tokens: "Tokens",
};

function LimitRow({ status: { limit, metric, providers, used, window } }: { status: LimitStatus }) {
    const spent = used >= limit;
    const format = metric === "costUsd" ? formatDollars : formatCount;
    return (
        <tr>
            <td data-label="Providers">{providers.map((name) => name.replace("provider:", "")).join(", ")}</td>
            <td data-label="Limit">
                {METRIC_LABELS[metric]} per {window}
            </td>
            <td className="numeric" data-label="Used">
                {format(used)} / {format(limit)}
            </td>
            <td data-label="Status">
                <StatusBadge
                    kind={spent ? "exhausted" : "ok"}
                    label={spent ? "Spent" : "OK"}
                    explanation={
                        spent
                            ? "The broker withholds these credentials until older usage leaves the window."
                            : "Within the limit."
                    }
                />
            </td>
        </tr>
    );
}

export function YourAccess({ access: { admin, caller, limits, targets } }: { access: Whoami }) {
    return (
        <section className="section" aria-labelledby="access-heading">
            <div className="section__head">
                <h2 id="access-heading">Your access</h2>
                <span className="mono">{caller?.id ?? "Unidentified caller"}</span>
            </div>
            <p className="access-grants">
                {admin ? "You can manage this broker. " : ""}
                {targets.length > 0 ? `Granted: ${targets.join(", ")}` : "No grant applies to you."}
            </p>
            {limits.length > 0 && (
                <div className="table-frame">
                    <table>
                        <thead>
                            <tr>
                                <th>Providers</th>
                                <th>Limit</th>
                                <th>Used</th>
                                <th>Status</th>
                            </tr>
                        </thead>
                        <tbody>
                            {limits.map((limit) => (
                                <LimitRow
                                    key={`${limit.providers.join(" ")} ${limit.metric} ${limit.window}`}
                                    status={limit}
                                />
                            ))}
                        </tbody>
                    </table>
                </div>
            )}
        </section>
    );
}
