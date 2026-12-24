import { useCallback, useState } from "preact/hooks";
import type { AsyncState } from "../api/types";
import { errorMessage } from "../api/client";

export function useAsyncData<T>(load: () => Promise<T>): [AsyncState<T>, () => Promise<void>] {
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
