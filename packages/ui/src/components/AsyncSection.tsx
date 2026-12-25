import type { AsyncState } from "../api/types";
import type { ComponentChildren } from "preact";

interface AsyncSectionProps<T> {
    state: AsyncState<T>;
    /** Shown while loading. Without it, nothing is. */
    loading?: string;
    /** What the user is missing when loading fails, as in "Accounts could not be loaded". */
    failure: string;
    onRetry?: () => void;
    empty: (data: T) => boolean;
    emptyContent: ComponentChildren;
    children: (data: T) => ComponentChildren;
}

export function AsyncSection<T>({
    state,
    loading,
    failure,
    onRetry,
    empty,
    emptyContent,
    children,
}: AsyncSectionProps<T>) {
    if (state.phase === "loading") {
        return loading ? <output className="notice">{loading}</output> : null;
    }
    if (state.phase === "error") {
        return (
            <div className="state-block">
                <p className="notice notice--error" role="alert">
                    {failure}: {state.message}
                </p>
                {onRetry && (
                    <button className="button button--secondary" type="button" onClick={onRetry}>
                        Try again
                    </button>
                )}
            </div>
        );
    }
    return empty(state.data) ? emptyContent : children(state.data);
}
