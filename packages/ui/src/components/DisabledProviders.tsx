import { AsyncSection } from "./AsyncSection";
import { ProviderIcon } from "./ProviderIcon";
import { useVault } from "../state/VaultContext";

export function DisabledProviders() {
    const { changing, disabledProviders, setProviderDisabled } = useVault();
    return (
        <AsyncSection
            state={disabledProviders}
            loading={null}
            error={
                <p className="notice notice--error" role="alert">
                    Disabled providers could not be loaded:{" "}
                    {disabledProviders.phase === "error" ? disabledProviders.message : ""}
                </p>
            }
            empty={(data) => data.length === 0}
            emptyContent={null}
        >
            {(data) => (
                <section className="disabled-providers" aria-labelledby="disabled-providers-heading">
                    <h3 id="disabled-providers-heading">Disabled providers</h3>
                    <p className="notice">Clients cannot use these. Their credentials stay in the vault.</p>
                    <ul>
                        {data.map((provider) => (
                            <li key={provider}>
                                <ProviderIcon providerId={provider} />
                                <span>{provider}</span>
                                <button
                                    className="button button--secondary"
                                    type="button"
                                    disabled={changing === provider}
                                    aria-label={`Enable ${provider}`}
                                    onClick={() => void setProviderDisabled(provider, false)}
                                >
                                    Enable
                                </button>
                            </li>
                        ))}
                    </ul>
                </section>
            )}
        </AsyncSection>
    );
}
