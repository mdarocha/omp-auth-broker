import type { Sort, SortValue } from "../lib/sortRows";
import type { ComponentChildren } from "preact";
import { sortRows } from "../lib/sortRows";
import { useState } from "preact/hooks";

export interface Column<T> {
    /** Also the name to sort by, if the column is sortable. */
    key: string;
    header: string;
    /** Hides the header from view, for columns that explain themselves. */
    isHeaderHidden?: boolean;
    className?: string;
    cell: (row: T) => ComponentChildren;
    /** What to sort the rows by. Without it, the column cannot be sorted. */
    sortValue?: (row: T) => SortValue;
}

export interface Sorting {
    sort: Sort | undefined;
    onSort: (sort: Sort) => void;
}

interface DataTableProps<T> {
    caption?: ComponentChildren;
    className?: string;
    columns: Column<T>[];
    /** Rows after the data, such as totals. */
    footer?: ComponentChildren;
    rowKey: (row: T) => number | string;
    rows: T[];
    /** For callers that sort `rows` themselves. Without it, the table does. */
    sorting?: Sorting;
}

interface HeaderCellProps<T> {
    column: Column<T>;
    rows: T[];
    sorting: Sorting;
}

function HeaderCell<T>({ column, rows, sorting: { onSort, sort } }: HeaderCellProps<T>) {
    const { header, isHeaderHidden, key, sortValue } = column;
    if (!sortValue) {
        return <th>{isHeaderHidden ? <span className="sr-only">{header}</span> : header}</th>;
    }

    const isActive = sort?.key === key;
    const direction = sort?.isAscending ? "ascending" : "descending";
    const toggle = () => {
        // Text starts from A, and numbers from the largest.
        const isText = rows.some((row) => typeof sortValue(row) === "string");
        onSort({ key, isAscending: isActive ? !sort.isAscending : isText });
    };
    return (
        <th aria-sort={isActive ? direction : "none"}>
            <button className="sort-button" type="button" onClick={toggle}>
                {header}
            </button>
        </th>
    );
}

export function DataTable<T>({ caption, className, columns, footer, rowKey, rows, sorting }: DataTableProps<T>) {
    const [ownSort, setOwnSort] = useState<Sort>();
    const sortedRows = sorting ? rows : sortRows(rows, columns, ownSort);
    return (
        <table className={className}>
            {caption && <caption>{caption}</caption>}
            <thead>
                <tr>
                    {columns.map((column) => (
                        <HeaderCell
                            key={column.key}
                            column={column}
                            rows={rows}
                            sorting={sorting ?? { sort: ownSort, onSort: setOwnSort }}
                        />
                    ))}
                </tr>
            </thead>
            <tbody>
                {sortedRows.map((row) => (
                    <tr key={rowKey(row)}>
                        {columns.map(({ cell, className: cellClass, header, key }) => (
                            <td key={key} className={cellClass} data-label={header}>
                                {cell(row)}
                            </td>
                        ))}
                    </tr>
                ))}
            </tbody>
            {footer && <tfoot>{footer}</tfoot>}
        </table>
    );
}
