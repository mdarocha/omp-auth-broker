import type { AuthStorage, Model } from "@oh-my-pi/pi-ai";
import type { FetchImpl } from "@oh-my-pi/pi-catalog/types";
import { logger } from "@oh-my-pi/pi-utils";
import type { ModelRefreshStrategy } from "@oh-my-pi/pi-catalog/model-manager";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { setCommandConfigValuesEnabled } from "@oh-my-pi/pi-coding-agent/config/resolve-config-value";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";

/** How often to look for outdated lists. omp decides when a list is outdated, usually after two hours. */
const REFRESH_INTERVAL_MS = 15 * 60 * 1000;

/** The models of the providers in the vault: the bundled ones, updated with what the providers list themselves. */
export interface ModelCatalog {
    /** Resolves once a refresh in progress has finished. */
    close: () => Promise<void>;
    model: (provider: string, id: string) => Model | undefined;
    models: (provider: string) => Model[];
}

/** Changes when an account is added, removed, disabled or enabled, but not when its token is refreshed. */
function describeAccounts(storage: AuthStorage): string {
    const { credentials } = storage.credentials.snapshot();
    return credentials
        .map(({ id, identityKey, provider }) => `${provider} ${id} ${identityKey}`)
        .toSorted()
        .join("\n");
}

/** Starts with the bundled models and asks the providers in the background, so that a slow one delays nothing. */
export function createModelCatalog(storage: AuthStorage, fetch?: FetchImpl): ModelCatalog {
    // The registry makes the vault read API keys as omp config values, which run as a command when they start with "!".
    setCommandConfigValuesEnabled(false);
    const registry = new ModelRegistry(storage, undefined, {
        fetch,
        ignoreLocalModelConfig: true,
        settings: Settings.isolated({}),
    });

    let pending = Promise.resolve();
    const refresh = (strategy: ModelRefreshStrategy): void => {
        pending = pending.then(async () => {
            // A full refresh would also ask providers without an account, and local ports.
            const providers = storage.credentials.snapshot().credentials.map(({ provider }) => provider);
            try {
                await registry.refreshDiscoverableProviders(providers, strategy);
            } catch (error) {
                logger.warn("model list refresh failed", { error: String(error) });
            }
        });
    };

    let accounts = describeAccounts(storage);
    const unsubscribe = storage.credentials.onGeneration(() => {
        const current = describeAccounts(storage);
        if (current !== accounts) {
            accounts = current;
            // Some lists cover every account of a provider, so a cached one can be wrong now.
            refresh("online");
        }
    });
    const timer = setInterval(() => refresh("online-if-uncached"), REFRESH_INTERVAL_MS);
    timer.unref();
    refresh("online-if-uncached");

    return {
        close: async () => {
            clearInterval(timer);
            unsubscribe();
            await pending;
            registry.dispose();
        },
        model: (provider, id) => registry.getProviderModels(provider).find((model) => model.id === id),
        models: (provider) => registry.getProviderModels(provider),
    };
}
