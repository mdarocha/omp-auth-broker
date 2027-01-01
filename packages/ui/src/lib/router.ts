import { useEffect, useState } from "preact/hooks";

const NAVIGATE_EVENT = "app:navigate";
/** Set on history entries this app pushed, so a back link knows the previous entry is one of its pages. */
const IN_APP_STATE = { inApp: true };

export function navigate(href: string): void {
    history.pushState(IN_APP_STATE, "", href);
    scrollTo(0, 0);
    dispatchEvent(new Event(NAVIGATE_EVENT));
}

/** Returns to the previous page when this app opened the current one, else opens `fallback`. */
export function navigateBack(fallback: string): void {
    if (history.state?.inApp) {
        history.back();
    } else {
        navigate(fallback);
    }
}

export function usePath(): string {
    const [path, setPath] = useState(location.pathname);

    useEffect(() => {
        const update = () => setPath(location.pathname);
        addEventListener("popstate", update);
        addEventListener(NAVIGATE_EVENT, update);
        return () => {
            removeEventListener("popstate", update);
            removeEventListener(NAVIGATE_EVENT, update);
        };
    }, []);

    return path;
}

/** A plain left click stays in the app; modified and middle clicks keep the browser's own behaviour. */
export function isPlainClick(event: MouseEvent): boolean {
    return event.button === 0 && !event.metaKey && !event.ctrlKey && !event.shiftKey && !event.altKey;
}
