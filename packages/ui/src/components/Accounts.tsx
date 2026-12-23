import { AccountsTable } from "./AccountsTable";
import { AsyncSection } from "./AsyncSection";
import { DisabledProviders } from "./DisabledProviders";
import { useVault } from "../state/VaultContext";

export function Accounts() {
    const { disabledProviders, snapshot, changeError, reloadSnapshot } = useVault();
    const hasDisabled = disabledProviders.phase === "ready" && disabledProviders.data.length > 0;
    return (
        <>
            {changeError && (
                <p className="notice notice--error" role="alert">
                    Change failed: {changeError}
                </p>
            )}
            <div className="table-frame">
                <AsyncSection
                    state={snapshot}
                    loading={<output className="notice">Reading the shared vault…</output>}
                    error={
                        <div className="state-block">
                            <p className="notice notice--error" role="alert">
                                Accounts could not be loaded: {snapshot.phase === "error" ? snapshot.message : ""}
                            </p>
                            <button className="button button--secondary" type="button" onClick={reloadSnapshot}>
                                Try again
                            </button>
                        </div>
                    }
                    empty={(data) => data.credentials.length === 0}
                    emptyContent={
                        <div className="empty-state">
                            <p className="label">{hasDisabled ? "No enabled accounts" : "Vault empty"}</p>
                            <h3>{hasDisabled ? "Connect or enable a provider" : "Connect your first provider"}</h3>
                            <p>Credentials added here are available to omp clients using this broker.</p>
                        </div>
                    }
                >
                    {(data) => <AccountsTable snapshot={data} />}
                </AsyncSection>
            </div>
            <DisabledProviders />
        </>
    );
}
