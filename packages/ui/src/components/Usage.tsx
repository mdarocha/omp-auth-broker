import { AsyncSection } from "./AsyncSection";
import { EmptyState } from "./EmptyState";
import { relativeTime } from "../lib/format";
import { Section } from "./Section";
import { UsageReportTable } from "./UsageReportTable";
import { useNow } from "../lib/useNow";
import { useVault } from "../state/VaultContext";

export function Usage() {
    const { usage, reloadUsage } = useVault();
    const now = useNow();
    const data = usage.phase === "ready" ? usage.data : undefined;

    return (
        <Section
            id="usage"
            title="Usage"
            aside={data?.generatedAt && <p className="updated">Updated {relativeTime(data.generatedAt - now)}</p>}
        >
            <div className="table-frame">
                <AsyncSection
                    state={usage}
                    loading="Fetching provider usage…"
                    failure="Usage could not be loaded"
                    onRetry={reloadUsage}
                    empty={({ reports }) => reports.every(({ limits }) => limits.length === 0)}
                    emptyContent={
                        <EmptyState
                            title="No provider limits have been reported yet."
                            hint="Usage appears after a connected provider exposes quota data."
                        />
                    }
                >
                    {({ reports }) => <UsageReportTable reports={reports} />}
                </AsyncSection>
            </div>
        </Section>
    );
}
