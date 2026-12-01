import type { CursorPaginator, LengthAwarePaginator, Paginator } from "folio-orm";
import { dialect } from "#tests/support/db";
import { centsToText, EXPIRY_LINE, textToCents, type ApplicationData, type RoleUserRow, type UserRow } from "#tests/application/support/data";
import { instant, lastPage, pageOf } from "#tests/application/support/oracle";

/*
 * The shared helpers of the screen tests: how a check notes what differed and reports it, the oracle's answers a
 * screen needs again and again (a user who is still there, the roles a user still holds, a sum of order totals, an
 * email's place in each database's order), and the walks through every page of the three kinds of paginator.
 */

/** The most differences one failure lists. */
const MOST_DIFFERENCES = 15;

/** A model as the checks read it: anything with an integer key. */
export interface Identified {
    id: number;
}

/** A check of the models one page shows: it notes each difference in `out`, saying `where` it found it. */
export type PageCheck<T> = (out: string[], models: readonly T[], where: string) => void;

/**
 * Two values compared as a screen shows them: Dates as instants, lists item by item, objects key by key, and
 * everything else exactly.
 */
export function same(actual: unknown, expected: unknown): boolean {
    if (expected instanceof Date || actual instanceof Date) {
        return actual instanceof Date && expected instanceof Date && actual.getTime() === expected.getTime();
    }

    if (Array.isArray(expected)) {
        return Array.isArray(actual) && actual.length === expected.length && expected.every((item, i) => same(actual[i], item));
    }

    if (expected !== null && typeof expected === "object") {
        if (actual === null || typeof actual !== "object") {
            return false;
        }

        const keys = Object.keys(expected);

        return (
            keys.length === Object.keys(actual).length &&
            keys.every((key) => same((actual as Record<string, unknown>)[key], (expected as Record<string, unknown>)[key]))
        );
    }

    return actual === expected;
}

/**
 * A value as a difference prints it.
 */
export function shown(value: unknown): string {
    if (value instanceof Date) {
        return value.toISOString();
    }

    return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * Note how two lists of ids differ: their sizes, the ids missing, extra and repeated, and the first place their order
 * parts.
 */
export function compareIds(out: string[], what: string, actual: readonly number[], expected: readonly number[]): void {
    if (actual.length === expected.length && actual.every((id, i) => id === expected[i])) {
        return;
    }

    const got = new Set(actual);
    const want = new Set(expected);
    const missing = expected.filter((id) => !got.has(id));
    const extra = actual.filter((id) => !want.has(id));
    const repeated = actual.filter((id, i) => actual.indexOf(id) !== i);
    const at = actual.findIndex((id, i) => id !== expected[i]);
    const parts = [`${what}: expected ${expected.length} ids, got ${actual.length}`];

    if (missing.length) {
        parts.push(`missing [${missing.slice(0, 20).join(", ")}${missing.length > 20 ? ", …" : ""}]`);
    }

    if (extra.length) {
        parts.push(`extra [${extra.slice(0, 20).join(", ")}${extra.length > 20 ? ", …" : ""}]`);
    }

    if (repeated.length) {
        parts.push(`repeated [${repeated.slice(0, 20).join(", ")}]`);
    }

    if (!missing.length && !extra.length && at >= 0) {
        parts.push(
            `order differs from position ${at}: expected ${expected.slice(at, at + 5).join(", ")}, got ${actual.slice(at, at + 5).join(", ")}`
        );
    }

    out.push(parts.join("; "));
}

/**
 * Note a difference between a value and the one expected.
 */
export function compareValue(out: string[], what: string, actual: unknown, expected: unknown): void {
    if (!same(actual, expected)) {
        out.push(`${what}: expected ${shown(expected)}, got ${shown(actual)}`);
    }
}

/**
 * Note a difference between a time and the instant expected. The time may come as a Date or, from a column no cast
 * reads, as the database's text.
 */
export function compareInstant(out: string[], what: string, actual: unknown, expected: Date | null): void {
    const want = expected === null ? null : expected.getTime();

    if (instant(actual) !== want) {
        out.push(`${what}: expected ${shown(expected)}, got ${shown(actual)}`);
    }
}

/**
 * The ids of some models, in their order.
 */
export function idsOf(models: readonly Identified[]): number[] {
    return models.map((model) => model.id);
}

/**
 * Throw when a check noted differences: the database, the case, the SQL it ran and every difference, up to a limit.
 */
export function expectNoDifferences(out: readonly string[], what: string, sql: string | (() => string)): void {
    if (!out.length) {
        return;
    }

    const listed = out.slice(0, MOST_DIFFERENCES).map((line) => `  - ${line}`);

    if (out.length > MOST_DIFFERENCES) {
        listed.push(`  - … and ${out.length - MOST_DIFFERENCES} more`);
    }

    let text: string;

    try {
        text = typeof sql === "string" ? sql : sql();
    } catch (error) {
        text = `(no SQL: ${(error as Error).message})`;
    }

    throw new Error([`${dialect}: ${what}`, `sql: ${text}`, "differences:", ...listed].join("\n"));
}

/**
 * Throw when a filter keeps every row of its pool or none of them: such a case tests nothing, so the test picked its
 * value badly.
 */
export function expectSelective(what: string, kept: number, pool: number): void {
    if (kept === 0 || kept === pool) {
        throw new Error(`${what} keeps ${kept} of ${pool} rows, so it tests nothing: pick another value from the data.`);
    }
}

// ------------------------------------------------------------------ the oracle's answers

/**
 * Whether a role link still holds: it never expires, or it expires after the expiry line.
 */
export function stillHeld(link: RoleUserRow): boolean {
    return link.expires_at === null || link.expires_at.getTime() > EXPIRY_LINE.getTime();
}

/**
 * The user a foreign key points at as a relation loads it: the user, or null when there is none or the user is
 * soft-deleted (the User model's queries leave those out).
 */
export function liveUser(data: ApplicationData, id: number | null): UserRow | null {
    if (id === null) {
        return null;
    }

    const user = data.user(id);

    return user.deleted_at === null ? user : null;
}

/**
 * The sum of a user's order totals as exact decimal text, or null for a user with no orders.
 */
export function orderTotal(data: ApplicationData, userId: number): string | null {
    const orders = data.ordersOf(userId);

    if (!orders.length) {
        return null;
    }

    return centsToText(orders.reduce((sum, order) => sum + textToCents(order.total), 0));
}

/**
 * An email as this database orders it. Postgres, MySQL and SQL Server put `@` before the digits, so anna1@… comes
 * before anna12@…; SQLite compares the bytes, and `@` comes after them.
 */
export function emailKey(email: string): string {
    return dialect === "sqlite" ? email : email.replace("@", "\u0001");
}

// ------------------------------------------------------------------ walking the pages

/**
 * Walk every page of a `paginate()` list, from the first to the last, and check each page's items, numbers and
 * place against the expected ids.
 */
export async function walkLengthAware<T extends Identified>(
    out: string[],
    fetch: (page: number) => Promise<LengthAwarePaginator<T>>,
    expected: readonly number[],
    perPage: number,
    check: PageCheck<T>
): Promise<void> {
    const pages = lastPage(expected.length, perPage);
    const seen: number[] = [];

    for (let number = 1; number <= pages; number++) {
        const page = await fetch(number);
        const models = [...page.items()];
        const want = pageOf(expected, number, perPage);
        const where = `paginate() page ${number}`;

        compareIds(out, `${where} items`, idsOf(models), want);
        compareValue(out, `${where} total`, page.total, expected.length);
        compareValue(out, `${where} lastPage`, page.lastPage, pages);
        compareValue(out, `${where} currentPage`, page.currentPage, number);
        compareValue(out, `${where} from`, page.firstItem(), want.length ? (number - 1) * perPage + 1 : null);
        compareValue(out, `${where} to`, page.lastItem(), want.length ? (number - 1) * perPage + want.length : null);
        compareValue(out, `${where} hasMorePages`, page.hasMorePages(), number < pages);
        compareValue(out, `${where} onFirstPage`, page.onFirstPage(), number === 1);
        compareValue(out, `${where} onLastPage`, page.onLastPage(), number === pages);
        checkPageJson(out, where, page.toJSON(), { current_page: number, last_page: pages, total: expected.length, per_page: perPage }, want);
        check(out, models, where);
        seen.push(...idsOf(models));
    }

    compareIds(out, "paginate() every page", seen, expected);
}

/**
 * Walk every page of a `simplePaginate()` list, following hasMorePages() as a "next" link does, and check each page's
 * items and place against the expected ids.
 */
export async function walkSimple<T extends Identified>(
    out: string[],
    fetch: (page: number) => Promise<Paginator<T>>,
    expected: readonly number[],
    perPage: number,
    check: PageCheck<T>
): Promise<void> {
    const pages = lastPage(expected.length, perPage);
    const seen: number[] = [];
    let number = 1;
    let more = true;

    while (more && number <= pages + 1) {
        const page = await fetch(number);
        const models = [...page.items()];
        const want = pageOf(expected, number, perPage);
        const where = `simplePaginate() page ${number}`;

        compareIds(out, `${where} items`, idsOf(models), want);
        compareValue(out, `${where} hasMorePages`, page.hasMorePages(), number < pages);
        compareValue(out, `${where} from`, page.firstItem(), want.length ? (number - 1) * perPage + 1 : null);
        compareValue(out, `${where} onFirstPage`, page.onFirstPage(), number === 1);
        checkPageJson(out, where, page.toJSON(), { current_page: number, per_page: perPage }, want);
        check(out, models, where);
        seen.push(...idsOf(models));
        more = page.hasMorePages();
        number++;
    }

    if (more) {
        out.push(`simplePaginate() still had a next page after ${number - 1} pages`);
    }

    compareIds(out, "simplePaginate() every page", seen, expected);
}

/**
 * Walk every page of a `cursorPaginate()` list forwards, passing each page's encoded next cursor to the next request
 * as an infinite scroll does, and, when asked, back again from the last page. Check each page's items, its place, and
 * that its cursors point at its last and first rows.
 */
export async function walkCursor<T extends Identified>(
    out: string[],
    fetch: (cursor: string | null) => Promise<CursorPaginator<T>>,
    expected: readonly number[],
    perPage: number,
    check: PageCheck<T>,
    backwards = false
): Promise<void> {
    const pages = lastPage(expected.length, perPage);
    const seen: number[] = [];
    let cursor: string | null = null;
    let last: CursorPaginator<T> | null = null;
    let number = 0;

    do {
        const page: CursorPaginator<T> = await fetch(cursor);
        const models = [...page.items()];

        number++;

        const where = `cursorPaginate() page ${number}`;

        compareIds(out, `${where} items`, idsOf(models), pageOf(expected, number, perPage));
        compareValue(out, `${where} hasMorePages`, page.hasMorePages(), number < pages);
        compareValue(out, `${where} onFirstPage`, page.onFirstPage(), number === 1);
        checkCursors(out, where, page, models);
        check(out, models, where);
        seen.push(...idsOf(models));
        cursor = page.nextCursor()?.encode() ?? null;
        checkCursorJson(out, where, page, models);
        last = page;
    } while (cursor !== null && number <= pages + 1);

    if (cursor !== null) {
        out.push(`cursorPaginate() was still giving pages after ${number}`);
    }

    compareIds(out, "cursorPaginate() every page forwards", seen, expected);

    if (!backwards || !last) {
        return;
    }

    const before: number[][] = [];
    let back = last.previousCursor()?.encode() ?? null;
    let steps = 0;

    while (back !== null && steps <= pages + 1) {
        const page: CursorPaginator<T> = await fetch(back);
        const models = [...page.items()];
        const where = `cursorPaginate() page ${number - steps - 1} going back`;

        steps++;
        checkCursors(out, where, page, models);
        check(out, models, where);
        before.unshift(idsOf(models));
        back = page.previousCursor()?.encode() ?? null;
    }

    compareIds(out, "cursorPaginate() every page backwards", [...before.flat(), ...idsOf([...last.items()])], expected);
}

/** The page JSON an API sends for a paginate() or simplePaginate() page: its numbers and the ids of its data. */
interface PageJson {
    current_page: number;
    per_page: number;
    from: number | null;
    to: number | null;
    next_page_url: string | null;
    prev_page_url: string | null;
    data: unknown;
    last_page?: number;
    total?: number;
}

/**
 * Note when a page's JSON doesn't say what the page holds: its numbers, its first and last item, its links to the
 * next and previous pages, and the ids of its data.
 */
function checkPageJson(out: string[], where: string, json: PageJson, numbers: Record<string, number>, want: readonly number[]): void {
    const first = (json.current_page - 1) * json.per_page + 1;
    const more = json.last_page === undefined ? want.length === json.per_page && json.next_page_url !== null : json.current_page < json.last_page;

    for (const [key, value] of Object.entries(numbers)) {
        compareValue(out, `${where} JSON ${key}`, (json as unknown as Record<string, unknown>)[key], value);
    }

    compareValue(out, `${where} JSON from`, json.from, want.length ? first : null);
    compareValue(out, `${where} JSON to`, json.to, want.length ? first + want.length - 1 : null);
    compareValue(out, `${where} JSON has a previous page link`, json.prev_page_url !== null, json.current_page > 1);
    compareValue(out, `${where} JSON has a next page link`, json.next_page_url !== null, more);
    compareIds(out, `${where} JSON data`, idsOf(json.data as Identified[]), want);
}

/**
 * Note when a cursor page's JSON doesn't say what the page holds: its cursors as the encoded text the next request
 * sends, and the ids of its data.
 */
function checkCursorJson<T extends Identified>(out: string[], where: string, page: CursorPaginator<T>, models: readonly T[]): void {
    const json = page.toJSON();

    compareValue(out, `${where} JSON next_cursor`, json.next_cursor, page.nextCursor()?.encode() ?? null);
    compareValue(out, `${where} JSON prev_cursor`, json.prev_cursor, page.previousCursor()?.encode() ?? null);
    compareIds(out, `${where} JSON data`, idsOf(json.data as Identified[]), idsOf(models));
}

/**
 * Note when a cursor page's cursors don't point at its rows: the next cursor at the last row, the previous cursor at
 * the first, each in its direction.
 */
function checkCursors<T extends Identified>(out: string[], where: string, page: CursorPaginator<T>, models: readonly T[]): void {
    const next = page.nextCursor();
    const previous = page.previousCursor();

    if (next) {
        compareValue(out, `${where} next cursor id`, next.parameter("id"), models.at(-1)?.id);
        compareValue(out, `${where} next cursor points forwards`, next.pointsToNextItems, true);
    }

    if (previous) {
        compareValue(out, `${where} previous cursor id`, previous.parameter("id"), models[0]?.id);
        compareValue(out, `${where} previous cursor points back`, previous.pointsToPreviousItems(), true);
    }
}
