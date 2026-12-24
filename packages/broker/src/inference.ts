import type { AuthGatewayRouter, ModelResolveOptions } from "@oh-my-pi/pi-ai/auth-gateway";
import type { AuthStorage, Model, ObservedUsageEntry, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import type { ClientUsageIdentity } from "@oh-my-pi/pi-ai/usage";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { modelKind } from "@oh-my-pi/pi-catalog/types";

const PROVIDER_RANK = buildModelProviderPriorityRank();

function rankOf(provider: string): number {
    return PROVIDER_RANK.get(provider) ?? PROVIDER_RANK.size;
}

/** Providers with a credential the broker serves, best first. */
function servedProviders(storage: AuthStorage): string[] {
    const providers = new Set(storage.credentials.snapshot().credentials.map(({ provider }) => provider));
    return [...providers].toSorted((a, b) => rankOf(a) - rankOf(b) || a.localeCompare(b));
}

// Upstream types a model the catalog lacks as present.
function findModel(provider: string, id: string): Model | undefined {
    return getBundledModel(provider, id);
}

/** Resolve `provider/id`, or a bare `id` to the best served provider that has it. */
function resolveModel(
    storage: AuthStorage,
    id: string,
    { accepts = () => true, api }: ModelResolveOptions = {},
): Model | undefined {
    const providers = servedProviders(storage);

    const named = providers.find((provider) => id.startsWith(`${provider}/`));
    const exact = named && findModel(named, id.slice(named.length + 1));
    if (exact) {
        return accepts(exact) ? exact : undefined;
    }

    const candidates = providers
        .map((provider) => findModel(provider, id))
        .filter((model) => model !== undefined)
        .filter(accepts);
    const [best] = candidates;
    return (
        best &&
        (candidates.find((model) => model.api === api && rankOf(model.provider) === rankOf(best.provider)) ?? best)
    );
}

export function createInferenceRouter(storage: AuthStorage): AuthGatewayRouter {
    return createAuthGatewayRouter({
        listModels: () =>
            servedProviders(storage)
                .flatMap(getBundledModels)
                .filter((model) => modelKind(model) === "chat"),
        resolveModel: (id, options) => resolveModel(storage, id, options),
        storage,
    });
}

/** Write usage the inference router observes to the client usage table; omp's local store drops it. */
export function recordInferenceUsage(store: SqliteAuthCredentialStore): SqliteAuthCredentialStore {
    return Object.assign(store, {
        recordObservedUsage: (entries: ObservedUsageEntry[], client: ClientUsageIdentity): void => {
            store.recordClientUsage({ ...client, entries });
        },
    });
}
