import { dirname, join } from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import type { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";

import { isRecord } from "./http";
import { writeFileAtomic } from "./atomic-file";

const POLICY_FILE_NAME = "auth-broker.providers.json";

/** Provider ids the operator has switched off, persisted across restarts. */
export interface ProviderPolicy {
    assertEnabled: (provider: string) => void;
    disabledProviders: () => string[];
    isDisabled: (provider: string) => boolean;
    setDisabled: (provider: string, disabled: boolean) => Promise<void>;
}

async function readPolicyFile(path: string): Promise<string | undefined> {
    try {
        return await readFile(path, "utf8");
    } catch (error) {
        if (error instanceof Error && "code" in error && error.code === "ENOENT") {
            return undefined;
        }
        throw error;
    }
}

function parseDisabledProviders(text: string): string[] {
    const value: unknown = JSON.parse(text);
    const disabled = isRecord(value) ? value.disabledProviders : undefined;
    if (!Array.isArray(disabled) || !disabled.every((id): id is string => typeof id === "string")) {
        throw new Error('"disabledProviders" must be an array of strings');
    }
    return disabled;
}

async function readDisabledProviders(path: string): Promise<string[]> {
    const text = await readPolicyFile(path);
    if (text === undefined) {
        return [];
    }

    try {
        return parseDisabledProviders(text);
    } catch (error) {
        // Ignoring the file would serve providers the operator switched off.
        throw new Error(`Invalid provider policy file ${JSON.stringify(path)}`, { cause: error });
    }
}

export async function loadProviderPolicy(): Promise<ProviderPolicy> {
    const path = join(getConfigRootDir(), POLICY_FILE_NAME);
    let disabled = new Set(await readDisabledProviders(path));
    let lastWrite: Promise<void> = Promise.resolve();

    const write = async (provider: string, isDisabled: boolean): Promise<void> => {
        const next = new Set(disabled);
        if (isDisabled) {
            next.add(provider);
        } else {
            next.delete(provider);
        }

        await mkdir(dirname(path), { recursive: true });
        await writeFileAtomic(path, `${JSON.stringify({ disabledProviders: [...next].toSorted() })}\n`);
        disabled = next;
    };

    return {
        assertEnabled: (provider) => {
            if (disabled.has(provider)) {
                throw new Error(`Provider ${provider} is disabled on this broker`);
            }
        },
        disabledProviders: () => [...disabled].toSorted(),
        isDisabled: (provider) => disabled.has(provider),
        setDisabled: (provider, isDisabled) => {
            const written = lastWrite.then(() => write(provider, isDisabled));
            // A failed write rejects for its caller only; later ones still run.
            lastWrite = written.catch(() => {});
            return written;
        },
    };
}

/**
 * View of `store` that hides disabled providers and refuses new credentials for them.
 * Rows stay in the vault, and updates by row id still land, so a token refresh already in flight is saved.
 */
export function withProviderPolicy(
    store: SqliteAuthCredentialStore,
    policy: ProviderPolicy,
): SqliteAuthCredentialStore {
    const overrides: Partial<SqliteAuthCredentialStore> = {
        listAuthCredentials: (provider) =>
            store.listAuthCredentials(provider).filter((row) => !policy.isDisabled(row.provider)),
        replaceAuthCredentials: async (provider, credentials) => {
            policy.assertEnabled(provider);
            return store.replaceAuthCredentials(provider, credentials);
        },
        upsertAuthCredential: async (provider, credential) => {
            policy.assertEnabled(provider);
            return store.upsertAuthCredential(provider, credential);
        },
    };

    return new Proxy(store, {
        get: (target, property): unknown => {
            if (Object.hasOwn(overrides, property)) {
                return Reflect.get(overrides, property);
            }
            // The store keeps private fields, which only resolve when it is the receiver.
            const value: unknown = Reflect.get(target, property, target);
            return typeof value === "function" ? value.bind(target) : value;
        },
    });
}
