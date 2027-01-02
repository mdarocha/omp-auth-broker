export type SortValue = number | string | null | undefined;

export interface Sort {
    /** The key of the column to sort by. */
    key: string;
    isAscending: boolean;
}

interface SortableColumn<T> {
    key: string;
    sortValue?: (row: T) => SortValue;
}

const textOrder = new Intl.Collator("en", { numeric: true });

function compare(a: number | string, b: number | string): number {
    return typeof a === "number" && typeof b === "number" ? a - b : textOrder.compare(String(a), String(b));
}

/** Rows without a value come last in either direction, like in `GET /api/requests`. Equal rows keep their order. */
export function sortRows<T>(rows: T[], columns: SortableColumn<T>[], sort: Sort | undefined): T[] {
    const sortValue = columns.find(({ key }) => key === sort?.key)?.sortValue;
    if (!sort || !sortValue) {
        return rows;
    }

    const direction = sort.isAscending ? 1 : -1;
    return rows.toSorted((first, second) => {
        const a = sortValue(first) ?? null;
        const b = sortValue(second) ?? null;
        if (a === null || b === null) {
            return Number(a === null) - Number(b === null);
        }
        return direction * compare(a, b);
    });
}
