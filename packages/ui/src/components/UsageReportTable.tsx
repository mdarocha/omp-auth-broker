import type { UsageAmount, UsageLimit, UsageReport } from "../api/types";
import type { Column } from "./DataTable";
import { DataTable } from "./DataTable";
import { DateWithAge } from "./DateWithAge";
import { ProviderName } from "./ProviderName";
import { StatusBadge } from "./StatusBadge";

const compactNumber = new Intl.NumberFormat("en-US", { notation: "compact", maximumFractionDigits: 1 });

function reportIdentity(report: UsageReport): string {
    const metadata = report.metadata ?? {};
    const candidate = metadata.email ?? metadata.accountId ?? metadata.orgName ?? metadata.plan;
    return typeof candidate === "string" && candidate ? candidate : "Default account";
}

function usedFraction(amount: UsageAmount): number | undefined {
    if (amount.usedFraction !== undefined) {
        return amount.usedFraction;
    }
    if (amount.used !== undefined && amount.limit !== undefined && amount.limit > 0) {
        return amount.used / amount.limit;
    }
    if (amount.unit === "percent" && amount.used !== undefined) {
        return amount.used / 100;
    }
    if (amount.remainingFraction !== undefined) {
        return Math.max(0, 1 - amount.remainingFraction);
    }
    return undefined;
}

function formatAmount(value: number | undefined, unit: string): string {
    if (value === undefined) {
        return "—";
    }
    if (unit === "usd") {
        return `$${value.toFixed(2)}`;
    }
    if (unit === "percent") {
        return `${Math.round(value)}%`;
    }
    return `${compactNumber.format(value)}${unit === "unknown" ? "" : ` ${unit}`}`;
}

function formatUsage({ limit, remaining, unit, used }: UsageAmount): string {
    // Prepaid balances have no limit to compare against.
    if (used === undefined && limit === undefined && remaining !== undefined) {
        return `${formatAmount(remaining, unit)} left`;
    }
    return `${formatAmount(used, unit)} / ${formatAmount(limit, unit)}`;
}

const STATUS_EXPLANATIONS: Record<string, string> = {
    ok: "Usage is within the reported limit.",
    warning: "Usage is approaching the reported limit.",
    exhausted: "The reported limit has been used up.",
    unknown: "The provider did not report a status for this limit.",
};

const STATUSES_BY_SEVERITY = ["unknown", "ok", "warning", "exhausted"];

function UsedAmount({ amount }: { amount: UsageAmount }) {
    const fraction = usedFraction(amount);
    return (
        <>
            <span>{formatUsage(amount)}</span>
            {fraction !== undefined && (
                <progress
                    max="1"
                    value={Math.min(Math.max(fraction, 0), 1)}
                    aria-label={`${Math.round(fraction * 100)} percent used`}
                />
            )}
        </>
    );
}

interface ReportedLimit {
    limit: UsageLimit;
    report: UsageReport;
}

const COLUMNS: Column<ReportedLimit>[] = [
    {
        key: "provider",
        header: "Provider",
        className: "provider-cell",
        cell: ({ report }) => <ProviderName providerId={report.provider} />,
        sortValue: ({ report }) => report.provider,
    },
    {
        key: "identity",
        header: "Identity",
        cell: ({ report }) => reportIdentity(report),
        sortValue: ({ report }) => reportIdentity(report),
    },
    {
        key: "limit",
        header: "Limit",
        cell: ({ limit }) => (
            <>
                {limit.label}
                {limit.window?.label && <small>{limit.window.label}</small>}
            </>
        ),
        sortValue: ({ limit }) => limit.label,
    },
    {
        key: "used",
        header: "Used / limit",
        className: "numeric usage-amount",
        cell: ({ limit }) => <UsedAmount amount={limit.amount} />,
        sortValue: ({ limit }) => usedFraction(limit.amount),
    },
    {
        key: "reset",
        header: "Reset",
        className: "numeric",
        cell: ({ limit }) => <DateWithAge at={limit.window?.resetsAt} fallback="—" />,
        sortValue: ({ limit }) => limit.window?.resetsAt,
    },
    {
        key: "status",
        header: "Status",
        cell: ({ limit: { status } }) => (
            <StatusBadge
                kind={status || "unknown"}
                label={status || "Unknown"}
                explanation={STATUS_EXPLANATIONS[status || "unknown"] ?? STATUS_EXPLANATIONS.unknown}
            />
        ),
        sortValue: ({ limit: { status } }) => STATUSES_BY_SEVERITY.indexOf(status || "unknown"),
    },
];

export function UsageReportTable({ reports }: { reports: UsageReport[] }) {
    const rows = reports.flatMap((report) => report.limits.map((limit) => ({ limit, report })));
    return (
        <DataTable
            columns={COLUMNS}
            // Two accounts of one provider can be fetched in the same millisecond.
            rowKey={({ limit, report }) =>
                `${report.provider} ${reportIdentity(report)} ${report.fetchedAt} ${limit.id}`
            }
            rows={rows}
        />
    );
}
