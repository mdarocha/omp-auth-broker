import { formatCount, formatDay, formatTokens } from "../lib/format";
import { AsyncSection } from "./AsyncSection";
import type { DailyUsage } from "../api/types";
import { getDailyUsage } from "../api/client";
import { ProviderName } from "./ProviderName";
import { Section } from "./Section";
import { useAsyncData } from "../lib/useAsyncData";
import { useState } from "preact/hooks";

const REFRESH_INTERVAL_MS = 300_000;
/** The last of the `--series-*` colours in `app.css`, which all further providers share. */
const LAST_SERIES = 6;

const percent = new Intl.NumberFormat("en-US", { style: "percent" });

const seriesColor = (index: number): string => `var(--series-${Math.min(index + 1, LAST_SERIES)})`;

function sum(values: number[]): number {
    return values.reduce((total, value) => total + value, 0);
}

interface LegendProps {
    /** The index of the day to describe. Without one, all of them. */
    day?: number;
    usage: DailyUsage;
}

function Legend({ day, usage: { days, providers } }: LegendProps) {
    const used = providers.map(({ tokens }) => (day === undefined ? sum(tokens) : tokens[day]));
    const total = sum(used);
    return (
        <div className="usage-chart__legend">
            <span className="label">{day === undefined ? `Last ${days.length} days` : formatDay(days[day])}</span>
            <ul>
                {providers.map(({ id }, index) => (
                    <li key={id}>
                        <span className="usage-chart__swatch" style={{ background: seriesColor(index) }} />
                        <ProviderName providerId={id} />
                        <span className="numeric" title={`${formatCount(used[index])} tokens`}>
                            {formatTokens(used[index])}
                        </span>
                        <span className="numeric numeric--strong">
                            {percent.format(total > 0 ? used[index] / total : 0)}
                        </span>
                    </li>
                ))}
            </ul>
        </div>
    );
}

function UsageChart({ usage }: { usage: DailyUsage }) {
    const { days, providers } = usage;
    const [pointedDay, setPointedDay] = useState<number>();
    const peak = Math.max(...days.map((_, day) => sum(providers.map(({ tokens }) => tokens[day]))));
    return (
        <div className="table-frame usage-chart">
            <div>
                <figure
                    className="usage-chart__plot"
                    aria-label={`Tokens per day and provider, at most ${formatCount(peak)} a day`}
                    onPointerLeave={() => setPointedDay(undefined)}
                >
                    <span className="label usage-chart__peak">{formatTokens(peak)}</span>
                    {days.map((date, day) => (
                        <div key={date} className="usage-chart__day" onPointerEnter={() => setPointedDay(day)}>
                            {providers.map(
                                ({ id, tokens }, index) =>
                                    tokens[day] > 0 && (
                                        <span
                                            key={id}
                                            style={{
                                                background: seriesColor(index),
                                                height: `${(tokens[day] / peak) * 100}%`,
                                            }}
                                        />
                                    ),
                            )}
                        </div>
                    ))}
                </figure>
                <div className="usage-chart__axis label">
                    <span>{formatDay(days[0])}</span>
                    <span>Today</span>
                </div>
            </div>
            <Legend day={pointedDay} usage={usage} />
        </div>
    );
}

export function ProviderUsage() {
    const [usage, reload] = useAsyncData(getDailyUsage, REFRESH_INTERVAL_MS);
    // Client activity already says so when there is nothing to show.
    if (usage.phase === "loading" || (usage.phase === "ready" && usage.data.providers.length === 0)) {
        return null;
    }

    return (
        <Section id="provider-usage" title="Usage by provider">
            <AsyncSection
                state={usage}
                failure="Usage by provider could not be loaded"
                onRetry={() => void reload()}
                empty={() => false}
                emptyContent={null}
            >
                {(data) => <UsageChart usage={data} />}
            </AsyncSection>
        </Section>
    );
}
