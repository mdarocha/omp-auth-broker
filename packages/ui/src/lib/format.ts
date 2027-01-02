const absoluteDate = new Intl.DateTimeFormat(undefined, {
    year: "numeric",
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
});

function relativeTimeParts(value: number): [amount: number, unit: string] {
    if (value < 60_000) {
        return [Math.max(1, Math.round(value / 1_000)), "sec"];
    }
    if (value < 3_600_000) {
        return [Math.round(value / 60_000), "min"];
    }
    if (value < 86_400_000) {
        return [Math.round(value / 3_600_000), "hr"];
    }
    return [Math.round(value / 86_400_000), "day"];
}

function formatRelativeTime(amount: number, unit: string, future: boolean): string {
    const suffix = amount === 1 ? "" : "s";
    return future ? `in ${amount} ${unit}${suffix}` : `${amount} ${unit}${suffix} ago`;
}

export function relativeTime(ms: number): string {
    if (!Number.isFinite(ms)) {
        return "Unknown";
    }
    const [amount, unit] = relativeTimeParts(Math.abs(ms));
    return formatRelativeTime(amount, unit, ms >= 0);
}

export function formatDate(value: number | undefined, fallback: string): string {
    if (value && Number.isFinite(value)) {
        return absoluteDate.format(value);
    }
    return fallback;
}

const wholeNumber = new Intl.NumberFormat("en-US");
const dollars = new Intl.NumberFormat("en-US", { currency: "USD", style: "currency" });

export function formatCount(value: number): string {
    return wholeNumber.format(value);
}

export function formatDollars(value: number): string {
    return dollars.format(value);
}

const shortDate = new Intl.DateTimeFormat(undefined, {
    month: "short",
    day: "numeric",
    hour: "2-digit",
    minute: "2-digit",
});

export function formatShortDate(value: number): string {
    return shortDate.format(value);
}

const compactNumber = new Intl.NumberFormat("en-US", { maximumFractionDigits: 1, notation: "compact" });

export function formatTokens(value: number): string {
    return compactNumber.format(value);
}

const monthDay = new Intl.DateTimeFormat(undefined, { day: "numeric", month: "short", timeZone: "UTC" });

/** Takes a day without a time zone, as `YYYY-MM-DD`. */
export function formatDay(day: string): string {
    return monthDay.format(Date.parse(day));
}

const smallDollars = new Intl.NumberFormat("en-US", {
    currency: "USD",
    maximumFractionDigits: 6,
    minimumFractionDigits: 2,
    style: "currency",
});

/** For the cost of single requests, which is often a fraction of a cent. */
export function formatSmallDollars(value: number): string {
    return smallDollars.format(value);
}

export function formatDuration(ms: number): string {
    return ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`;
}
