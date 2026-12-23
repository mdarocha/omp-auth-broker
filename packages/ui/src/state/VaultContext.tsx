import type { AsyncState, Provider, Snapshot, Usage } from "../api/types";
import {
    disableProvider,
    enableProvider,
    errorMessage,
    getDisabledProviders,
    getProviders,
    getSnapshot,
    getUsage,
    logout,
} from "../api/client";
import { useCallback, useContext, useEffect, useMemo, useState } from "preact/hooks";
import type { ComponentChildren } from "preact";
import { createContext } from "preact";

interface VaultContextValue {
    snapshot: AsyncState<Snapshot>;
    providers: AsyncState<Provider[]>;
    usage: AsyncState<Usage>;
    reloadSnapshot: () => void;
    reloadProviders: () => void;
    reloadUsage: () => void;
    refreshVault: () => void;
    disabledProviders: AsyncState<string[]>;
    removeProvider: (provider: string) => Promise<void>;
    setProviderDisabled: (provider: string, disabled: boolean) => Promise<void>;
    /** Provider whose change is being saved. */
    changing: string | null;
    changeError: string | null;
}

const VaultContext = createContext<VaultContextValue | undefined>(undefined);
const usageRefreshIntervalMs = 30_000;

function useAsyncData<T>(load: () => Promise<T>): [AsyncState<T>, () => Promise<void>] {
    const [state, setState] = useState<AsyncState<T>>({ phase: "loading" });
    const reload = useCallback(async () => {
        try {
            setState({ phase: "ready", data: await load() });
        } catch (error) {
            setState({ phase: "error", message: errorMessage(error) });
        }
    }, [load]);
    return [state, reload];
}

function useVaultData() {
    const [snapshot, reloadSnapshot] = useAsyncData(getSnapshot);
    const [usage, reloadUsage] = useAsyncData(getUsage);
    const [providers, reloadProviders] = useAsyncData(getProviders);
    const [disabledProviders, reloadDisabledProviders] = useAsyncData(getDisabledProviders);

    const refreshVault = useCallback(() => {
        void reloadSnapshot();
        void reloadUsage();
    }, [reloadSnapshot, reloadUsage]);

    useEffect(() => {
        void reloadSnapshot();
        void reloadUsage();
        void reloadProviders();
        void reloadDisabledProviders();
    }, [reloadDisabledProviders, reloadProviders, reloadSnapshot, reloadUsage]);

    useEffect(() => {
        const interval = setInterval(() => {
            if (document.visibilityState === "visible") {
                void reloadUsage();
            }
        }, usageRefreshIntervalMs);
        return () => clearInterval(interval);
    }, [reloadUsage]);

    return {
        disabledProviders,
        snapshot,
        providers,
        usage,
        reloadDisabledProviders,
        reloadSnapshot,
        reloadProviders,
        reloadUsage,
        refreshVault,
    };
}

export function VaultProvider({ children }: { children: ComponentChildren }) {
    const { reloadDisabledProviders, ...data } = useVaultData();
    const { disabledProviders, snapshot, providers, usage } = data;
    const { reloadSnapshot, reloadProviders, reloadUsage, refreshVault } = data;
    const [changing, setChanging] = useState<string | null>(null);
    const [changeError, setChangeError] = useState<string | null>(null);

    const changeProvider = useCallback(
        async (provider: string, change: () => Promise<void>) => {
            setChanging(provider);
            setChangeError(null);
            try {
                await change();
                await Promise.all([reloadSnapshot(), reloadUsage(), reloadDisabledProviders()]);
            } catch (error) {
                setChangeError(errorMessage(error));
            } finally {
                setChanging(null);
            }
        },
        [reloadDisabledProviders, reloadSnapshot, reloadUsage],
    );

    const removeProvider = useCallback(
        async (provider: string) => {
            if (globalThis.confirm(`Remove all ${provider} credentials from the shared vault?`)) {
                await changeProvider(provider, () => logout(provider));
            }
        },
        [changeProvider],
    );

    const setProviderDisabled = useCallback(
        (provider: string, disabled: boolean) =>
            changeProvider(provider, () => (disabled ? disableProvider(provider) : enableProvider(provider))),
        [changeProvider],
    );

    const value = useMemo<VaultContextValue>(
        () => ({
            snapshot,
            providers,
            usage,
            reloadSnapshot,
            reloadProviders,
            reloadUsage,
            refreshVault,
            disabledProviders,
            removeProvider,
            setProviderDisabled,
            changing,
            changeError,
        }),
        [
            snapshot,
            providers,
            usage,
            reloadSnapshot,
            reloadProviders,
            reloadUsage,
            refreshVault,
            disabledProviders,
            removeProvider,
            setProviderDisabled,
            changing,
            changeError,
        ],
    );

    return <VaultContext.Provider value={value}>{children}</VaultContext.Provider>;
}

export function useVault(): VaultContextValue {
    const context = useContext(VaultContext);
    if (!context) {
        throw new Error("useVault must be used within a VaultProvider");
    }
    return context;
}
