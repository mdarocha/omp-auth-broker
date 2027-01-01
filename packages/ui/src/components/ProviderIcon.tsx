import { Icon } from "./Icon";
import { PROVIDER_ICONS } from "../lib/providerIcons";

interface ProviderIconProps {
    providerId: string;
}

/** Providers with no dedicated icon fall back to a plain initial. */
export function ProviderIcon({ providerId }: ProviderIconProps) {
    const svg = PROVIDER_ICONS[providerId];
    if (!svg) {
        return (
            <span className="provider-icon provider-icon--fallback" aria-hidden="true">
                {providerId.slice(0, 1).toUpperCase()}
            </span>
        );
    }
    return <Icon svg={svg} className="provider-icon" />;
}
