import type { AccessControl, CallerAccess } from "./access";
import type { AuthGatewayClientScope, AuthGatewayRouter, ModelResolveOptions } from "@oh-my-pi/pi-ai/auth-gateway";
import type { AuthStorage, Model, ObservedUsageEntry, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";
import { denied, describeCaller } from "./gate";
import { getBundledModel, getBundledModels } from "@oh-my-pi/pi-catalog/models";
import { AsyncLocalStorage } from "node:async_hooks";
import { buildModelProviderPriorityRank } from "@oh-my-pi/pi-catalog/identity";
import type { Caller } from "./identity";
import type { ClientUsageIdentity } from "@oh-my-pi/pi-ai/usage";
import { createAuthGatewayRouter } from "@oh-my-pi/pi-ai/auth-gateway";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { rejectCrossSite } from "./http";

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

// The router reports usage after the response has started, without saying which request it belongs to.
const modelCallObserver = new AsyncLocalStorage<(entry: ObservedUsageEntry) => void>();

/** Runs `answer`, calling `observer` for each model call it makes, even after it has returned. */
export function observeModelCalls<T>(observer: (entry: ObservedUsageEntry) => void, answer: () => T): T {
    return modelCallObserver.run(observer, answer);
}

/** Limits a request to the providers available to the caller, and keeps callers' provider sessions apart. */
function callerScope(caller: Caller, { isAvailable }: CallerAccess): AuthGatewayClientScope {
    return {
        allows: ({ provider }) => isAvailable(provider),
        allowsProvider: isAvailable,
        credentialSessionId: (_provider, sessionId) => sessionId,
        limitsModels: true,
        name: caller.id,
        retain: () => () => {},
    };
}

export async function handleInferenceRequest(
    request: Request,
    caller: Caller | undefined,
    { access, router }: { access: AccessControl; router: AuthGatewayRouter },
): Promise<Response> {
    const callerAccess = access.evaluate(caller);
    if (!callerAccess.known) {
        return denied(caller, "use it");
    }

    const scope = caller && access.enabled ? callerScope(caller, callerAccess) : undefined;
    return rejectCrossSite(request) ?? router.route(request, describeCaller(caller), scope);
}

/** Record usage the inference router observes, which omp's local store drops, per client and per request. */
export function recordInferenceUsage(store: SqliteAuthCredentialStore): SqliteAuthCredentialStore {
    return Object.assign(store, {
        recordObservedUsage: (entries: ObservedUsageEntry[], client: ClientUsageIdentity): void => {
            store.recordClientUsage({ ...client, entries });
            const observer = modelCallObserver.getStore();
            if (observer) {
                entries.forEach((entry) => observer(entry));
            }
        },
    });
}
