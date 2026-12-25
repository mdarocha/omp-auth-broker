import { AsyncSection } from "./AsyncSection";
import { ProviderIcon } from "./ProviderIcon";
import { useLogin } from "../state/LoginContext";
import { useVault } from "../state/VaultContext";

export function ProviderPicker() {
    const { disabledProviders, providers, reloadProviders } = useVault();
    const disabledIds = disabledProviders.phase === "ready" ? disabledProviders.data : [];
    const { beginLogin } = useLogin();

    return (
        <div className="provider-picker" id="provider-picker">
            <h3>Choose a provider</h3>
            <AsyncSection
                state={providers}
                loading="Loading providers…"
                failure="Providers could not be loaded"
                onRetry={reloadProviders}
                empty={(data) => data.length === 0}
                emptyContent={<output className="notice">No login providers are available.</output>}
            >
                {(data) => (
                    <ul className="provider-list">
                        {data.map((provider) => (
                            <li key={provider.id}>
                                <button
                                    type="button"
                                    disabled={disabledIds.includes(provider.id)}
                                    onClick={() => void beginLogin(provider)}
                                >
                                    <ProviderIcon providerId={provider.id} />
                                    <span>{provider.name}</span>
                                </button>
                            </li>
                        ))}
                    </ul>
                )}
            </AsyncSection>
        </div>
    );
}
