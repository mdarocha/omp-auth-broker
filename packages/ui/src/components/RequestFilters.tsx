import { useEffect, useState } from "preact/hooks";
import type { RequestFacets } from "../api/types";

const SEARCH_DELAY_MS = 250;

const RANGES = [
    { value: "1", label: "Past hour" },
    { value: "24", label: "Past 24 hours" },
    { value: "168", label: "Past 7 days" },
    { value: "720", label: "Past 30 days" },
];
const STATUSES = [
    { value: "2", label: "2xx success" },
    { value: "3", label: "3xx not modified" },
    { value: "4", label: "4xx refused" },
    { value: "5", label: "5xx failed" },
];

interface Option {
    label: string;
    value: string;
}

interface RequestFiltersProps {
    facets: RequestFacets;
    onChange: (changes: Record<string, string>) => void;
    query: URLSearchParams;
}

function toOptions(values: string[]): Option[] {
    return values.map((value) => ({ label: value, value }));
}

function SearchInput({ onSearch, value }: { onSearch: (search: string) => void; value: string }) {
    const [text, setText] = useState(value);

    useEffect(() => {
        if (text === value) {
            return undefined;
        }
        const timeout = setTimeout(() => onSearch(text), SEARCH_DELAY_MS);
        return () => clearTimeout(timeout);
    }, [onSearch, text, value]);

    return (
        <input
            className="field field--search"
            type="search"
            aria-label="Search requests"
            placeholder="Search requests"
            value={text}
            onInput={(event) => setText(event.currentTarget.value)}
        />
    );
}

export function RequestFilters({ facets, onChange, query }: RequestFiltersProps) {
    const selects = [
        { all: "Any time", key: "hours", label: "Time range", options: RANGES },
        { all: "All endpoints", key: "path", label: "Endpoint", options: toOptions(facets.paths) },
        { all: "All models", key: "model", label: "Model", options: toOptions(facets.models) },
        { all: "All callers", key: "caller", label: "Caller", options: toOptions(facets.callers) },
        { all: "Any status", key: "status", label: "Status", options: STATUSES },
    ];
    return (
        <search className="request-filters">
            <SearchInput value={query.get("search") ?? ""} onSearch={(search) => onChange({ search })} />
            {selects.map(({ all, key, label, options }) => (
                <select
                    key={key}
                    className="field"
                    aria-label={label}
                    value={query.get(key) ?? ""}
                    onChange={(event) => onChange({ [key]: event.currentTarget.value })}
                >
                    <option value="">{all}</option>
                    {options.map((option) => (
                        <option key={option.value} value={option.value}>
                            {option.label}
                        </option>
                    ))}
                </select>
            ))}
        </search>
    );
}
