import type { CallerAccess } from "./access";
import { isRecord } from "./http";

interface FilteredSnapshot extends Record<string, unknown> {
    credentials: Record<string, unknown>[];
}

/** Snapshot body with only the available credentials, and its generation shifted by `revision`. */
export function filterSnapshot(body: unknown, { isAvailable }: CallerAccess, revision: number): FilteredSnapshot {
    if (!isRecord(body) || !Array.isArray(body.credentials) || typeof body.generation !== "number") {
        throw new TypeError("The internal broker sent an invalid snapshot");
    }
    const credentials = body.credentials.filter(
        (entry): entry is Record<string, unknown> =>
            isRecord(entry) && typeof entry.provider === "string" && isAvailable(entry.provider),
    );
    return { ...body, credentials, generation: body.generation + revision };
}
