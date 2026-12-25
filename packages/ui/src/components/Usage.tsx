import { AsyncSection } from "./AsyncSection";
import { ClientUsageTable } from "./ClientUsageTable";
import type { ComponentChildren } from "preact";
import { EmptyState } from "./EmptyState";
import { relativeTime } from "../lib/format";
import { Section } from "./Section";
import { UsageReportTable } from "./UsageReportTable";
import { useNow } from "../lib/useNow";
import { useVault } from "../state/VaultContext";

function UsageBlock({ title, aside, children }: { title: string; aside: string; children: ComponentChildren }) {
    return (
        <div className="usage-block">
            <div className="subhead">
                <h3>{title}</h3>
                <span>{aside}</span>
            </div>
            <div className="table-frame">{children}</div>
        </div>
    );
}

export function Usage() {
    const { usage, reloadUsage } = useVault();
    const now = useNow();
    const data = usage.phase === "ready" ? usage.data : undefined;
    const limitCount = data?.reports.flatMap(({ limits }) => limits).length ?? 0;

    return (
        <Section
            id="usage"
            title="Usage"
            aside={data?.generatedAt && <p className="updated">Updated {relativeTime(data.generatedAt - now)}</p>}
        >
            <UsageBlock title="Credential limits" aside={`${limitCount} ${limitCount === 1 ? "window" : "windows"}`}>
                <AsyncSection
                    state={usage}
                    loading="Fetching provider usage…"
                    failure="Usage could not be loaded"
                    onRetry={reloadUsage}
                    empty={() => limitCount === 0}
                    emptyContent={
                        <EmptyState
                            title="No provider limits have been reported yet."
                            hint="Usage appears after a connected provider exposes quota data."
                        />
                    }
                >
                    {({ reports }) => <UsageReportTable reports={reports} />}
                </AsyncSection>
            </UsageBlock>

            <UsageBlock title="Client activity" aside="Last 30 days">
                <AsyncSection
                    state={usage}
                    loading="Aggregating client calls…"
                    failure="Client activity could not be loaded"
                    empty={({ clients }) => clients.length === 0}
                    emptyContent={
                        <EmptyState
                            title="No client calls in this window."
                            hint="Requests made through the broker will appear here."
                        />
                    }
                >
                    {({ clients }) => <ClientUsageTable clients={clients} />}
                </AsyncSection>
            </UsageBlock>
        </Section>
    );
}
