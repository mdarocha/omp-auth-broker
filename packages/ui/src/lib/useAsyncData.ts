import { useCallback, useEffect, useRef, useState } from "preact/hooks";
import type { AsyncState } from "../api/types";
import { errorMessage } from "../api/client";

/** Loads data now, whenever `load` changes, and, with an interval, while the page is visible. */
export function useAsyncData<T>(
    load: () => Promise<T>,
    pollIntervalMs?: number,
): [state: AsyncState<T>, reload: () => Promise<void>] {
    const [state, setState] = useState<AsyncState<T>>({ phase: "loading" });
    const latestLoadRef = useRef(0);

    const reload = useCallback(async () => {
        latestLoadRef.current += 1;
        const current = latestLoadRef.current;
        const next = await load().then(
            (data): AsyncState<T> => ({ phase: "ready", data }),
            (error: unknown): AsyncState<T> => ({ phase: "error", message: errorMessage(error) }),
        );
        // A slow answer must not replace the answer to a newer question.
        if (current === latestLoadRef.current) {
            setState(next);
        }
    }, [load]);

    useEffect(() => void reload(), [reload]);

    useEffect(() => {
        if (pollIntervalMs === undefined) {
            return undefined;
        }
        const interval = setInterval(() => {
            if (document.visibilityState === "visible") {
                void reload();
            }
        }, pollIntervalMs);
        return () => clearInterval(interval);
    }, [pollIntervalMs, reload]);

    return [state, reload];
}
