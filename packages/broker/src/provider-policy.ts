import { dirname, join } from "node:path";
import { mkdir, readFile } from "node:fs/promises";
import { getConfigRootDir } from "@oh-my-pi/pi-utils";
import type { SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";

import { isManagedMcpOAuthCredentialId } from "./mcp-refresh";
import { isRecord } from "./http";
import type { McpOAuthOwner } from "./settings";
import { writeFileAtomic } from "./atomic-file";

const POLICY_FILE_NAME = "auth-broker.providers.json";

/** Which providers the broker serves. Disabled ids persist across restarts. */
export interface ProviderPolicy {
    /** Throws when the vault must not take a credential for `provider`. */
    assertAccepted: (provider: string) => void;
    disabledProviders: () => string[];
    isDisabled: (provider: string) => boolean;
    /** Whether clients may see credentials for `provider`. */
    isServed: (provider: string) => boolean;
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

export async function loadProviderPolicy(mcpOAuth: McpOAuthOwner): Promise<ProviderPolicy> {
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

    const isKeptOnClient = (provider: string): boolean =>
        mcpOAuth === "client" && isManagedMcpOAuthCredentialId(provider);

    return {
        assertAccepted: (provider) => {
            if (disabled.has(provider)) {
                throw new Error(`Provider ${provider} is disabled on this broker`);
            }
            if (isKeptOnClient(provider)) {
                throw new Error(`This broker leaves ${provider} to its clients`);
            }
        },
        disabledProviders: () => [...disabled].toSorted(),
        isDisabled: (provider) => disabled.has(provider),
        isServed: (provider) => !disabled.has(provider) && !isKeptOnClient(provider),
        setDisabled: (provider, isDisabled) => {
            const written = lastWrite.then(() => write(provider, isDisabled));
            // A failed write rejects for its caller only; later ones still run.
            lastWrite = written.catch(() => {});
            return written;
        },
    };
}

/**
 * View of `store` that hides providers the policy does not serve and refuses new credentials for them.
 * Rows stay in the vault, and updates by row id still land, so a token refresh already in flight is saved.
 */
export function withProviderPolicy(
    store: SqliteAuthCredentialStore,
    policy: ProviderPolicy,
): SqliteAuthCredentialStore {
    const overrides: Partial<SqliteAuthCredentialStore> = {
        listAuthCredentials: (provider) =>
            store.listAuthCredentials(provider).filter((row) => policy.isServed(row.provider)),
        replaceAuthCredentials: async (provider, credentials) => {
            policy.assertAccepted(provider);
            return store.replaceAuthCredentials(provider, credentials);
        },
        upsertAuthCredential: async (provider, credential) => {
            policy.assertAccepted(provider);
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
