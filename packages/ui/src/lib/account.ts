import type { Credential } from "../api/types";

const KEY_PREFIX_LENGTH = 12;
const KEY_SUFFIX_LENGTH = 3;
const MIN_MASKED_KEY_LENGTH = 24;

/** Tells keys apart without showing them. Short keys would be mostly revealed, so they have no name. */
function maskKey(key: string | undefined): string | undefined {
    if (!key || key.length < MIN_MASKED_KEY_LENGTH) {
        return undefined;
    }
    return `${key.slice(0, KEY_PREFIX_LENGTH)}...${key.slice(-KEY_SUFFIX_LENGTH)}`;
}

export function accountName({ credential, identityKey }: Credential): string {
    return (
        credential.email ||
        credential.orgName ||
        credential.accountId ||
        identityKey ||
        maskKey(credential.key) ||
        "Default account"
    );
}
