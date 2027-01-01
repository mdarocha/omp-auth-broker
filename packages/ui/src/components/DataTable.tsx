import type { ComponentChildren } from "preact";

export interface Column<T> {
    /** Also the name to sort by, if the column is sortable. */
    key: string;
    header: string;
    /** Hides the header from view, for columns that explain themselves. */
    isHeaderHidden?: boolean;
    isSortable?: boolean;
    className?: string;
    cell: (row: T) => ComponentChildren;
}

export interface Sort {
    key: string;
    isAscending: boolean;
}

interface Sorting {
    sort: Sort;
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
    /** Without it, no column can be sorted. */
    sorting?: Sorting;
}

function HeaderCell<T>({ column, sorting }: { column: Column<T>; sorting?: Sorting }) {
    const { header, isHeaderHidden, isSortable, key } = column;
    if (!sorting || !isSortable) {
        return <th>{isHeaderHidden ? <span className="sr-only">{header}</span> : header}</th>;
    }

    const { onSort, sort } = sorting;
    const isActive = sort.key === key;
    const direction = sort.isAscending ? "ascending" : "descending";
    return (
        <th aria-sort={isActive ? direction : "none"}>
            <button
                className="sort-button"
                type="button"
                onClick={() => onSort({ key, isAscending: isActive && !sort.isAscending })}
            >
                {header}
            </button>
        </th>
    );
}

export function DataTable<T>({ caption, className, columns, footer, rowKey, rows, sorting }: DataTableProps<T>) {
    return (
        <table className={className}>
            {caption && <caption>{caption}</caption>}
            <thead>
                <tr>
                    {columns.map((column) => (
                        <HeaderCell key={column.key} column={column} sorting={sorting} />
                    ))}
                </tr>
            </thead>
            <tbody>
                {rows.map((row) => (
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
