import { useCallback, useState } from "preact/hooks";

type QueryChanges = Record<string, number | string>;

/**
 * The parameters of `GET /api/requests`, kept in the page's own URL so that a view can be bookmarked and shared.
 * A change returns to the first page unless it names one. An empty value removes a parameter.
 */
export function useRequestQuery(): [query: URLSearchParams, change: (changes: QueryChanges) => void] {
    const [query, setQuery] = useState(() => new URLSearchParams(location.search));

    const change = useCallback((changes: QueryChanges) => {
        // The URL holds the newest query even while a render is pending.
        const next = new URLSearchParams(location.search);
        for (const [key, value] of Object.entries({ page: "", ...changes })) {
            if (value === "") {
                next.delete(key);
            } else {
                next.set(key, value);
            }
        }
        history.replaceState(history.state, "", `?${next.toString()}`);
        setQuery(next);
    }, []);

    return [query, change];
}
