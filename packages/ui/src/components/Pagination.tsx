import { formatCount } from "../lib/format";

const PAGE_SIZES = [25, 50, 100, 200];

interface PaginationProps {
    onChange: (changes: { page?: number; size?: number }) => void;
    page: number;
    size: number;
    total: number;
}

export function Pagination({ onChange, page, size, total }: PaginationProps) {
    const first = (page - 1) * size + 1;
    const last = Math.min(page * size, total);
    return (
        <nav className="pagination" aria-label="Pages">
            <span>
                {formatCount(first)}–{formatCount(last)} of {formatCount(total)}
            </span>
            <select
                className="field"
                aria-label="Rows per page"
                value={String(size)}
                onChange={(event) => onChange({ size: Number(event.currentTarget.value) })}
            >
                {PAGE_SIZES.map((option) => (
                    <option key={option} value={String(option)}>
                        {option} per page
                    </option>
                ))}
            </select>
            <button
                className="button button--secondary"
                type="button"
                disabled={page <= 1}
                onClick={() => onChange({ page: page - 1 })}
            >
                Previous
            </button>
            <button
                className="button button--secondary"
                type="button"
                disabled={last >= total}
                onClick={() => onChange({ page: page + 1 })}
            >
                Next
            </button>
        </nav>
    );
}
