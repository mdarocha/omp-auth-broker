import { formatDate, relativeTime } from "../lib/format";
import { useNow } from "../lib/useNow";

/** A date with how far away it is below. */
export function DateWithAge({ at, fallback }: { at: number | undefined; fallback: string }) {
    const now = useNow();
    return (
        <>
            <span>{formatDate(at, fallback)}</span>
            {at ? <small>{relativeTime(at - now)}</small> : null}
        </>
    );
}
