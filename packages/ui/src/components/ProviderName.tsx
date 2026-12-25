import { ProviderIcon } from "./ProviderIcon";

/** A provider's icon next to its name, or next to `label`. */
export function ProviderName({ providerId, label = providerId }: { providerId: string; label?: string }) {
    return (
        <span className="provider-cell__inner">
            <ProviderIcon providerId={providerId} />
            {label}
        </span>
    );
}
