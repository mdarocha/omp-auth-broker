import type { Credential, Snapshot } from "../api/types";
import { accountName } from "../lib/account";
import type { Column } from "./DataTable";
import { DataTable } from "./DataTable";
import { DateWithAge } from "./DateWithAge";
import { Icon } from "./Icon";
import powerOff from "lucide-static/icons/power-off.svg" with { type: "text" };
import { ProviderName } from "./ProviderName";
import { relativeTime } from "../lib/format";
import { StatusBadge } from "./StatusBadge";
import trash from "lucide-static/icons/trash-2.svg" with { type: "text" };
import { useVault } from "../state/VaultContext";

function isDisabled({ credential, disabled }: Credential): boolean {
    return Boolean(disabled || credential.disabled);
}

function AccountStatus({ account }: { account: Credential }) {
    return isDisabled(account) ? (
        <StatusBadge
            kind="disabled"
            label="Disabled"
            explanation="This credential is disabled and will not be used to serve requests."
        />
    ) : (
        <StatusBadge
            kind="active"
            label="Active"
            explanation="This credential is healthy and available to serve requests."
        />
    );
}

function AccountActions({ account }: { account: Credential }) {
    const { changing, removeAccount, setProviderDisabled } = useVault();
    const isChanging = changing === account.provider;
    return (
        <>
            <button
                className="icon-button"
                type="button"
                disabled={isChanging}
                onClick={() => void setProviderDisabled(account.provider, true)}
                aria-label="Disable provider"
                title="Disable provider"
            >
                <Icon svg={powerOff} />
            </button>
            <button
                className="icon-button icon-button--danger"
                type="button"
                disabled={isChanging}
                onClick={() => void removeAccount(account)}
                aria-label="Remove"
                title="Remove"
            >
                <Icon svg={trash} />
            </button>
        </>
    );
}

const COLUMNS: Column<Credential>[] = [
    {
        key: "provider",
        header: "Provider",
        className: "provider-cell",
        cell: ({ provider }) => <ProviderName providerId={provider} />,
        sortValue: ({ provider }) => provider,
    },
    { key: "identity", header: "Identity", cell: accountName, sortValue: accountName },
    {
        key: "type",
        header: "Type",
        className: "mono",
        cell: ({ credential }) => credential.type.replace("_", " "),
        sortValue: ({ credential }) => credential.type,
    },
    {
        key: "status",
        header: "Status",
        cell: (account) => <AccountStatus account={account} />,
        sortValue: (account) => Number(isDisabled(account)),
    },
    {
        key: "expires",
        header: "Expires",
        className: "numeric",
        cell: ({ credential }) => <DateWithAge at={credential.expires} fallback="No expiry" />,
        sortValue: ({ credential }) => credential.expires,
    },
    {
        key: "refresh",
        header: "Refresh in",
        className: "numeric",
        cell: ({ rotatesInMs }) => (rotatesInMs === null ? "—" : relativeTime(rotatesInMs)),
        sortValue: ({ rotatesInMs }) => rotatesInMs,
    },
    {
        key: "actions",
        header: "Actions",
        isHeaderHidden: true,
        className: "action-cell",
        cell: (account) => <AccountActions account={account} />,
    },
];

export function AccountsTable({ snapshot }: { snapshot: Snapshot }) {
    return <DataTable columns={COLUMNS} rowKey={({ id }) => id} rows={snapshot.credentials} />;
}
