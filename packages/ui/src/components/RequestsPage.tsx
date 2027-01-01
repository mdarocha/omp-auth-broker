import { getRequestFacets, getRequests } from "../api/client";
import { isPlainClick, navigateBack } from "../lib/router";
import arrowLeft from "lucide-static/icons/arrow-left.svg" with { type: "text" };
import { AsyncSection } from "./AsyncSection";
import { DataTable } from "./DataTable";
import { EmptyState } from "./EmptyState";
import { Icon } from "./Icon";
import { Pagination } from "./Pagination";
import { requestColumns } from "./requestColumns";
import { RequestFilters } from "./RequestFilters";
import { Section } from "./Section";
import { useAsyncData } from "../lib/useAsyncData";
import { useCallback } from "preact/hooks";
import { useRequestQuery } from "../lib/useRequestQuery";

const REFRESH_INTERVAL_MS = 30_000;
const DEFAULT_PAGE_SIZE = 50;
const NO_FACETS = { callers: [], models: [], paths: [] };

export function RequestsPage() {
    const [query, changeQuery] = useRequestQuery();
    const loadPage = useCallback(() => getRequests(query), [query]);
    const [page, reload] = useAsyncData(loadPage, REFRESH_INTERVAL_MS);
    const [facets] = useAsyncData(getRequestFacets);

    const sort = { key: query.get("sort") ?? "time", isAscending: query.get("order") === "asc" };
    return (
        <Section
            id="requests"
            title="Requests"
            lead={
                <a
                    className="icon-button"
                    href="/"
                    aria-label="Back to overview"
                    title="Back to overview"
                    onClick={(event) => {
                        if (isPlainClick(event)) {
                            event.preventDefault();
                            navigateBack("/");
                        }
                    }}
                >
                    <Icon svg={arrowLeft} />
                </a>
            }
        >
            <RequestFilters
                facets={facets.phase === "ready" ? facets.data : NO_FACETS}
                query={query}
                onChange={changeQuery}
            />
            <div className="table-frame table-frame--scroll">
                <AsyncSection
                    state={page}
                    loading="Loading requests…"
                    failure="Requests could not be loaded"
                    onRetry={() => void reload()}
                    empty={({ requests }) => requests.length === 0}
                    emptyContent={
                        <EmptyState title="No requests found." hint="Change the search or the filters to see more." />
                    }
                >
                    {({ requests }) => (
                        <DataTable
                            className="request-table"
                            columns={requestColumns}
                            rowKey={({ id }) => id}
                            rows={requests}
                            sorting={{
                                sort,
                                onSort: ({ key, isAscending }) =>
                                    changeQuery({ order: isAscending ? "asc" : "", sort: key }),
                            }}
                        />
                    )}
                </AsyncSection>
            </div>
            {page.phase === "ready" && page.data.requests.length > 0 && (
                <Pagination
                    page={Number(query.get("page") ?? 1)}
                    size={Number(query.get("size") ?? DEFAULT_PAGE_SIZE)}
                    total={page.data.total}
                    onChange={changeQuery}
                />
            )}
        </Section>
    );
}
