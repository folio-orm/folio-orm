/*
 * Pages of results: with a total (LengthAwarePaginator), without one (Paginator), or after a cursor (CursorPaginator).
 * Each serialises to the common page JSON: the items under `data`, the page numbers and the URLs of the next and
 * previous pages.
 */

import { databaseText, PreciseDate } from "#src/database/precise-date";

type Resolver = (pageName: string) => number | undefined;
type PathResolver = () => string;
type CursorResolver = (cursorName: string) => string | null | undefined;

let currentPage: Resolver = () => undefined;
let currentPath: PathResolver = () => "/";
let currentCursor: CursorResolver = () => undefined;

/** Options every paginator takes. */
export type PaginatorOptions = { path?: string; pageName?: string; query?: Record<string, string | number> };

/**
 * A page number as a paginator keeps it: a whole number of 1 or more, and page 1 for anything else (0, a negative or
 * fractional number, NaN).
 */
function validPage(page: number): number {
    return Number.isInteger(page) && page >= 1 ? page : 1;
}

/**
 * The page numbers from `from` to `to`, both included.
 */
function pageRange(from: number, to: number): number[] {
    const pages: number[] = [];

    for (let page = from; page <= to; page++) {
        pages.push(page);
    }

    return pages;
}

export abstract class AbstractPaginator<T> {
    readonly data: T[];
    readonly perPage: number;
    path: string;
    readonly pageName: string;
    protected query: Record<string, string | number>;
    protected fragmentValue: string | null = null;

    /**
     * The items of one page and how to link to others. A page size below 1 is refused: no page could hold an item,
     * and the page count would be endless.
     */
    constructor(items: T[], perPage: number, options: PaginatorOptions = {}) {
        if (!Number.isInteger(perPage) || perPage < 1) {
            throw new Error(`${new.target.name} needs a page size (perPage) of 1 or more, as a whole number; it was given ${perPage}.`);
        }

        this.data = items;
        this.perPage = perPage;
        this.path = options.path ?? currentPath();
        this.pageName = options.pageName ?? "page";
        this.query = { ...(options.query ?? {}) };
    }

    /**
     * Read the current page from the application (e.g. the request's `?page=`) when a query doesn't give one.
     */
    static currentPageResolver(resolver: Resolver): void {
        currentPage = resolver;
    }

    /**
     * Read the current path from the application (the request URL without its query string).
     */
    static currentPathResolver(resolver: PathResolver): void {
        currentPath = resolver;
    }

    /**
     * Read the current cursor from the application (the request's `?cursor=`).
     */
    static currentCursorResolver(resolver: CursorResolver): void {
        currentCursor = resolver;
    }

    /**
     * The current page number for a page parameter, 1 when the resolver has none or a bad one.
     */
    static resolveCurrentPage(pageName = "page"): number {
        return validPage(Number(currentPage(pageName)));
    }

    /**
     * The current cursor for a cursor parameter, if any.
     */
    static resolveCurrentCursor(cursorName = "cursor"): string | null {
        return currentCursor(cursorName) ?? null;
    }

    /**
     * The items of this page.
     */
    items(): T[] {
        return this.data;
    }

    /**
     * How many items this page has.
     */
    count(): number {
        return this.data.length;
    }

    /**
     * Whether this page has no items.
     */
    isEmpty(): boolean {
        return this.data.length === 0;
    }

    /**
     * Whether this page has items.
     */
    isNotEmpty(): boolean {
        return this.data.length > 0;
    }

    /**
     * Use another base path for the links.
     */
    withPath(path: string): this {
        this.path = path;
        return this;
    }

    /**
     * Add query-string values to every link.
     */
    appends(values: Record<string, string | number>): this;
    appends(key: string, value: string | number): this;
    appends(key: string | Record<string, string | number>, value?: string | number): this {
        if (typeof key === "string") this.query[key] = value!;
        else Object.assign(this.query, key);
        return this;
    }

    /**
     * Add a `#fragment` to every link.
     */
    fragment(fragment: string): this {
        this.fragmentValue = fragment;
        return this;
    }

    /**
     * A link with these extra query-string values.
     */
    protected link(values: Record<string, string | number>): string {
        const params = new URLSearchParams();
        for (const [k, v] of Object.entries({ ...this.query, ...values })) params.set(k, String(v));
        const separator = this.path.includes("?") ? "&" : "?";
        return `${this.path}${separator}${params.toString()}${this.fragmentValue ? `#${this.fragmentValue}` : ""}`;
    }

    /**
     * Each item as it serialises (models through their toJSON()).
     */
    protected serializedItems(): unknown[] {
        return this.data.map((item) =>
            item && typeof (item as { toJSON?: unknown }).toJSON === "function" ? (item as unknown as { toJSON(): unknown }).toJSON() : item
        );
    }

    /**
     * Run fn over the items in place and return the page itself; fn may change their type.
     */
    abstract through<U>(fn: (item: T, index: number) => U): AbstractPaginator<U>;

    /**
     * Replace each item with fn's result, in the page's own list: a list read from items() before sees the new items.
     */
    protected mapInPlace<U>(fn: (item: T, index: number) => U): void {
        const mapped = this.data.map(fn);
        const list = this.data as unknown as U[];

        for (let index = 0; index < mapped.length; index++) {
            list[index] = mapped[index]!;
        }
    }

    /**
     * The page as JSON (see toJSON).
     */
    abstract toJSON(): object;
}

export class LengthAwarePaginator<T> extends AbstractPaginator<T> {
    readonly total: number;
    readonly currentPage: number;
    readonly lastPage: number;
    /** Pages either side of the current one in links. */
    protected eachSide = 3;

    /**
     * A page of `items` out of `total`. A current page below 1 (or not a whole number) is page 1.
     */
    constructor(items: T[], total: number, perPage: number, currentPage = 1, options: PaginatorOptions = {}) {
        super(items, perPage, options);
        this.total = total;
        this.currentPage = validPage(currentPage);
        this.lastPage = Math.max(1, Math.ceil(total / perPage));
    }

    /**
     * The number of the first item on this page (1-based), null when empty.
     */
    firstItem(): number | null {
        return this.data.length ? (this.currentPage - 1) * this.perPage + 1 : null;
    }

    /**
     * The number of the last item on this page, null when empty.
     */
    lastItem(): number | null {
        const first = this.firstItem();
        return first === null ? null : first + this.data.length - 1;
    }

    /**
     * Whether there are pages after this one.
     */
    hasMorePages(): boolean {
        return this.currentPage < this.lastPage;
    }

    /**
     * Whether there is more than this one page to link to: true on any page but the first, and on a first page with
     * pages after it.
     */
    hasPages(): boolean {
        return this.currentPage !== 1 || this.hasMorePages();
    }

    /**
     * Whether this is the first page.
     */
    onFirstPage(): boolean {
        return this.currentPage <= 1;
    }

    /**
     * Whether this is the last page.
     */
    onLastPage(): boolean {
        return !this.hasMorePages();
    }

    /**
     * The link to a page.
     */
    url(page: number): string {
        return this.link({ [this.pageName]: Math.max(1, page) });
    }

    /**
     * The link to the next page, null on the last.
     */
    nextPageUrl(): string | null {
        return this.hasMorePages() ? this.url(this.currentPage + 1) : null;
    }

    /**
     * The link to the previous page, null on the first.
     */
    previousPageUrl(): string | null {
        return this.currentPage > 1 ? this.url(this.currentPage - 1) : null;
    }

    /**
     * How many page links to show either side of the current page.
     */
    onEachSide(count: number): this {
        this.eachSide = count;
        return this;
    }

    /**
     * The `links` array of the JSON: previous, the page numbers (with "..." gaps), next.
     */
    linkCollection(): { url: string | null; label: string; page: number | null; active: boolean }[] {
        const pages = this.#window();

        return [
            { url: this.previousPageUrl(), label: "&laquo; Previous", page: this.currentPage > 1 ? this.currentPage - 1 : null, active: false },
            ...pages.map((p) =>
                p === "..."
                    ? { url: null, label: "...", page: null, active: false }
                    : { url: this.url(p), label: String(p), page: p, active: p === this.currentPage }
            ),
            { url: this.nextPageUrl(), label: "Next &raquo;", page: this.hasMorePages() ? this.currentPage + 1 : null, active: false }
        ];
    }

    /**
     * The page numbers the links show, with "..." for a gap. While there are fewer pages than twice onEachSide plus
     * eight, every page. Otherwise the first two and the last two pages always show, and the window of onEachSide + 4
     * pages decides the rest: a current page within that many of the start shows the first window + onEachSide pages,
     * one within that many of the end the last window + onEachSide pages, and any other page the onEachSide pages
     * either side of it.
     */
    #window(): (number | "...")[] {
        const eachSide = this.eachSide;
        const last = this.lastPage;
        const current = this.currentPage;

        if (last < eachSide * 2 + 8) {
            return pageRange(1, last);
        }

        const window = eachSide + 4;

        if (current <= window) {
            return [...pageRange(1, window + eachSide), "...", last - 1, last];
        }

        if (current > last - window) {
            return [1, 2, "...", ...pageRange(last - (window + eachSide - 1), last)];
        }

        return [1, 2, "...", ...pageRange(current - eachSide, current + eachSide), "...", last - 1, last];
    }

    /**
     * Replace each item with fn's result, in place, and return this page, its numbers and links as they were.
     */
    through<U>(fn: (item: T, index: number) => U): LengthAwarePaginator<U> {
        this.mapInPlace(fn);

        return this as unknown as LengthAwarePaginator<U>;
    }

    /**
     * The page as JSON: data, current_page, per_page, total, last_page, from, to, and the links.
     */
    toJSON() {
        return {
            current_page: this.currentPage,
            data: this.serializedItems(),
            first_page_url: this.url(1),
            from: this.firstItem(),
            last_page: this.lastPage,
            last_page_url: this.url(this.lastPage),
            links: this.linkCollection(),
            next_page_url: this.nextPageUrl(),
            path: this.path,
            per_page: this.perPage,
            prev_page_url: this.previousPageUrl(),
            to: this.lastItem(),
            total: this.total
        };
    }
}

export class Paginator<T> extends AbstractPaginator<T> {
    readonly currentPage: number;
    readonly hasMore: boolean;

    /**
     * A page of `items` without a total (simplePaginate): `items` may hold one more than perPage, which says there is
     * a next page and is dropped. A current page below 1 (or not a whole number) is page 1.
     */
    constructor(items: T[], perPage: number, currentPage = 1, options: PaginatorOptions = {}) {
        super(items.slice(0, perPage), perPage, options);
        this.currentPage = validPage(currentPage);
        this.hasMore = items.length > perPage;
    }

    /**
     * Whether there is a next page.
     */
    hasMorePages(): boolean {
        return this.hasMore;
    }

    /**
     * Whether there is more than this one page to link to: true on any page but the first, and on a first page with a
     * next page.
     */
    hasPages(): boolean {
        return this.currentPage !== 1 || this.hasMorePages();
    }

    /**
     * Whether this is the first page.
     */
    onFirstPage(): boolean {
        return this.currentPage <= 1;
    }

    /**
     * Whether this is the last page: there is no next page.
     */
    onLastPage(): boolean {
        return !this.hasMorePages();
    }

    /**
     * The link to a page.
     */
    url(page: number): string {
        return this.link({ [this.pageName]: Math.max(1, page) });
    }

    /**
     * The link to the next page, null when there is none.
     */
    nextPageUrl(): string | null {
        return this.hasMore ? this.url(this.currentPage + 1) : null;
    }

    /**
     * The link to the previous page, null on the first.
     */
    previousPageUrl(): string | null {
        return this.currentPage > 1 ? this.url(this.currentPage - 1) : null;
    }

    /**
     * The number of the first item on this page, null when empty.
     */
    firstItem(): number | null {
        return this.data.length ? (this.currentPage - 1) * this.perPage + 1 : null;
    }

    /**
     * The number of the last item on this page, null when empty.
     */
    lastItem(): number | null {
        const first = this.firstItem();
        return first === null ? null : first + this.data.length - 1;
    }

    /**
     * Replace each item with fn's result, in place, and return this page, its numbers and links as they were.
     */
    through<U>(fn: (item: T, index: number) => U): Paginator<U> {
        this.mapInPlace(fn);

        return this as unknown as Paginator<U>;
    }

    /**
     * The page as JSON: data, current_page, per_page, from, to, and the next and previous page URLs.
     */
    toJSON() {
        return {
            current_page: this.currentPage,
            data: this.serializedItems(),
            first_page_url: this.url(1),
            from: this.firstItem(),
            next_page_url: this.nextPageUrl(),
            path: this.path,
            per_page: this.perPage,
            prev_page_url: this.previousPageUrl(),
            to: this.lastItem()
        };
    }
}

/** A position in an ordered result: the order columns' values of one row, and which way it points. */
export class Cursor {
    /**
     * A cursor at these column values; `pointsToNextItems` false means it pages backwards.
     */
    constructor(parameters: Record<string, unknown>, pointsToNextItems = true) {
        this.parameters = parameters;
        this.pointsToNextItems = pointsToNextItems;
    }

    readonly parameters: Record<string, unknown>;
    readonly pointsToNextItems: boolean;

    /**
     * The value of one order column.
     */
    parameter(column: string): unknown {
        if (!(column in this.parameters)) throw new Error(`Unable to find parameter [${column}] in pagination item.`);
        return this.parameters[column];
    }

    /**
     * Whether this cursor pages backwards.
     */
    pointsToPreviousItems(): boolean {
        return !this.pointsToNextItems;
    }

    /**
     * The cursor as URL-safe text: base64url of its JSON.
     */
    encode(): string {
        const parameters = Object.fromEntries(Object.entries(this.parameters).map(([k, v]) => [k, v instanceof Date ? encodeDate(v) : v]));
        return Buffer.from(JSON.stringify({ ...parameters, _pointsToNextItems: this.pointsToNextItems })).toString("base64url");
    }

    /**
     * A cursor from its encoded text, or null for anything that isn't one. A cursor is the JSON of an object whose
     * `_pointsToNextItems` is true or false; other text, other JSON (a number, a list) and an object without that
     * direction are no cursor, so a page asked for with one starts at the beginning.
     */
    static fromEncoded(encoded: string | null | undefined): Cursor | null {
        if (!encoded) {
            return null;
        }

        let decoded: unknown;

        try {
            decoded = JSON.parse(Buffer.from(encoded, "base64url").toString("utf8"));
        } catch {
            return null;
        }

        if (!decoded || typeof decoded !== "object" || Array.isArray(decoded)) {
            return null;
        }

        const { _pointsToNextItems, ...parameters } = decoded as Record<string, unknown>;

        if (typeof _pointsToNextItems !== "boolean") {
            return null;
        }

        const revived = Object.fromEntries(
            Object.entries(parameters).map(([k, v]) => [k, v && typeof v === "object" && "$date" in v ? decodeDate(v as EncodedDate) : v])
        );

        return new Cursor(revived, _pointsToNextItems);
    }
}

/** A Date in a cursor: its instant, and what a Date can't hold (the database's text, SQL Server's time past the millisecond). */
type EncodedDate = { $date: string; $text?: string; $nanos?: number };

/**
 * A Date as a cursor holds it, keeping what it was read with past the millisecond, so the next page starts right after
 * it.
 */
function encodeDate(date: Date): EncodedDate {
    const text = databaseText(date);
    const nanos =
        (date as Date & { nanosecondsDelta?: number; nanosecondDelta?: number }).nanosecondsDelta ??
        (date as Date & { nanosecondDelta?: number }).nanosecondDelta;

    return { $date: date.toISOString(), ...(text !== null ? { $text: text } : {}), ...(nanos ? { $nanos: nanos } : {}) };
}

/**
 * A Date from a cursor, as encodeDate wrote it.
 */
function decodeDate(encoded: EncodedDate): Date {
    const time = new Date(encoded.$date).getTime();

    if (typeof encoded.$text === "string") {
        return new PreciseDate(time, encoded.$text);
    }

    const date = new Date(time) as Date & { nanosecondDelta?: number };

    if (typeof encoded.$nanos === "number") {
        date.nanosecondDelta = encoded.$nanos;
    }

    return date;
}

export class CursorPaginator<T> extends AbstractPaginator<T> {
    readonly cursor: Cursor | null;
    readonly hasMore: boolean;
    readonly nextCursorValue: Cursor | null;
    readonly previousCursorValue: Cursor | null;
    readonly cursorName: string;

    /**
     * A page of `items` after (or before) `cursor`; the next and previous cursors are worked out by the query.
     */
    constructor(
        items: T[],
        perPage: number,
        cursor: Cursor | null,
        cursors: { next: Cursor | null; previous: Cursor | null; hasMore: boolean },
        options: PaginatorOptions & { cursorName?: string } = {}
    ) {
        super(items, perPage, options);
        this.cursor = cursor;
        this.hasMore = cursors.hasMore;
        this.nextCursorValue = cursors.next;
        this.previousCursorValue = cursors.previous;
        this.cursorName = options.cursorName ?? "cursor";
    }

    /**
     * The cursor of the next page, null on the last.
     */
    nextCursor(): Cursor | null {
        return this.nextCursorValue;
    }

    /**
     * The cursor of the previous page, null on the first.
     */
    previousCursor(): Cursor | null {
        return this.previousCursorValue;
    }

    /**
     * Whether there is a next page.
     */
    hasMorePages(): boolean {
        return this.nextCursorValue !== null;
    }

    /**
     * Whether there is more than this one page to link to: a page before this one or a page after it.
     */
    hasPages(): boolean {
        return !this.onFirstPage() || this.hasMorePages();
    }

    /**
     * Whether this is the first page.
     */
    onFirstPage(): boolean {
        return this.previousCursorValue === null;
    }

    /**
     * Whether this is the last page: there is no next page.
     */
    onLastPage(): boolean {
        return !this.hasMorePages();
    }

    /**
     * The link for a cursor, null for none.
     */
    url(cursor: Cursor | null): string | null {
        return cursor ? this.link({ [this.cursorName]: cursor.encode() }) : null;
    }

    /**
     * The link to the next page, null on the last.
     */
    nextPageUrl(): string | null {
        return this.url(this.nextCursorValue);
    }

    /**
     * The link to the previous page, null on the first.
     */
    previousPageUrl(): string | null {
        return this.url(this.previousCursorValue);
    }

    /**
     * Replace each item with fn's result, in place, and return this page, its cursors and links as they were.
     */
    through<U>(fn: (item: T, index: number) => U): CursorPaginator<U> {
        this.mapInPlace(fn);

        return this as unknown as CursorPaginator<U>;
    }

    /**
     * The page as JSON: data, per_page, the next and previous cursors and their URLs.
     */
    toJSON() {
        return {
            data: this.serializedItems(),
            path: this.path,
            per_page: this.perPage,
            next_cursor: this.nextCursorValue?.encode() ?? null,
            next_page_url: this.nextPageUrl(),
            prev_cursor: this.previousCursorValue?.encode() ?? null,
            prev_page_url: this.previousPageUrl()
        };
    }
}
