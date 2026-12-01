import type { DialectName } from "folio-orm";

/*
 * The oracle's plain helpers: SQL's three truth values, LIKE patterns, comparisons and orders with each database's
 * NULL order, date parts and pages, all worked out in JavaScript over the in-memory rows. Nothing here calls folio, so
 * a test can hold folio's answer up against these.
 */

/** One of SQL's three truth values: true, false, or null for unknown. */
export type Truth = boolean | null;

/** A value the oracle compares and sorts: a number, a string, or null for SQL's NULL. */
export type Sortable = number | string | null;

/** A comparison operator. */
export type Op = "=" | "!=" | "<" | "<=" | ">" | ">=";

/** An order's direction. */
export type Direction = "asc" | "desc";

/** One key of an order: how to read a row's value for it, and which way it sorts. */
export interface SortKey<T> {
    value: (row: T) => Sortable;
    direction: Direction;
}

/**
 * SQL's AND over several truth values: false if any is false, unknown if any is unknown, true otherwise.
 */
export function and(values: readonly Truth[]): Truth {
    if (values.some((value) => value === false)) {
        return false;
    }

    if (values.some((value) => value === null)) {
        return null;
    }

    return true;
}

/**
 * SQL's OR over several truth values: true if any is true, unknown if any is unknown, false otherwise.
 */
export function or(values: readonly Truth[]): Truth {
    if (values.some((value) => value === true)) {
        return true;
    }

    if (values.some((value) => value === null)) {
        return null;
    }

    return false;
}

/**
 * SQL's NOT: unknown stays unknown.
 */
export function not(value: Truth): Truth {
    return value === null ? null : !value;
}

/**
 * A comparison as SQL makes it: unknown when either side is NULL.
 */
export function compare(left: Sortable, op: Op, right: Sortable): Truth {
    if (left === null || right === null) {
        return null;
    }

    switch (op) {
        case "=":
            return left === right;
        case "!=":
            return left !== right;
        case "<":
            return left < right;
        case "<=":
            return left <= right;
        case ">":
            return left > right;
        case ">=":
            return left >= right;
    }
}

/**
 * Whether text matches a LIKE pattern: `%` matches any run of characters, `_` any one, and a backslash makes the next
 * character literal. Case is ignored unless `caseSensitive`. NULL text matches nothing (unknown).
 */
export function like(text: string | null, pattern: string, caseSensitive = false): Truth {
    if (text === null) {
        return null;
    }

    let source = "";

    for (let i = 0; i < pattern.length; i++) {
        const char = pattern[i]!;

        if (char === "\\" && i + 1 < pattern.length) {
            i++;
            source += escapeRegExp(pattern[i]!);
        } else if (char === "%") {
            source += "[\\s\\S]*";
        } else if (char === "_") {
            source += "[\\s\\S]";
        } else {
            source += escapeRegExp(char);
        }
    }

    return new RegExp(`^${source}$`, caseSensitive ? "" : "i").test(text);
}

/**
 * A character with any meaning it has in a regular expression taken away.
 */
function escapeRegExp(char: string): string {
    return char.replace(/[.*+?^${}()|[\]\\/-]/g, "\\$&");
}

/**
 * Whether NULL sorts after every value in an ascending order: on Postgres it does, and on MySQL, SQL Server and SQLite
 * it sorts before every value. A descending order puts it at the other end.
 */
export function nullsLast(dialect: DialectName): boolean {
    return dialect === "postgres";
}

/**
 * Two values in an ascending order, with NULL where this database puts it: below zero when `a` comes first.
 */
export function ascending(a: Sortable, b: Sortable, dialect: DialectName): number {
    if (a === null && b === null) {
        return 0;
    }

    if (a === null || b === null) {
        const high = nullsLast(dialect) ? 1 : -1;

        return a === null ? high : -high;
    }

    if (a < b) {
        return -1;
    }

    return a > b ? 1 : 0;
}

/**
 * Rows sorted by several keys, each in its direction, with NULLs where this database sorts them. The sort is stable,
 * but an order that should be total ends with a key that tells every row apart (the id).
 */
export function sortRows<T>(rows: readonly T[], keys: readonly SortKey<T>[], dialect: DialectName): T[] {
    return [...rows].sort((a, b) => {
        for (const key of keys) {
            const order = ascending(key.value(a), key.value(b), dialect);

            if (order !== 0) {
                return key.direction === "asc" ? order : -order;
            }
        }

        return 0;
    });
}

/**
 * The UTC calendar day of an instant, as YYYY-MM-DD.
 */
export function utcDay(date: Date): string {
    return date.toISOString().slice(0, 10);
}

/**
 * An instant in milliseconds from a Date, or from the text a database gives for an uncast time column ("2024-01-31
 * 10:00:00" is read as UTC). Null stays null.
 */
export function instant(value: unknown): number | null {
    if (value === null || value === undefined) {
        return null;
    }

    if (value instanceof Date) {
        return value.getTime();
    }

    const text = String(value);
    const zoneless = /^\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}(:\d{2}(\.\d+)?)?$/.test(text);

    return new Date(zoneless ? `${text.replace(" ", "T")}Z` : text).getTime();
}

/**
 * One part of a date or time, as whereDate, whereYear and whereMonth read it: the UTC day as YYYY-MM-DD, or the UTC
 * year or month as a number.
 */
export function datePart(date: Date, part: "date" | "year" | "month"): string | number {
    if (part === "date") {
        return utcDay(date);
    }

    return part === "year" ? date.getUTCFullYear() : date.getUTCMonth() + 1;
}

/**
 * The number of the last page for a total: at least 1.
 */
export function lastPage(total: number, perPage: number): number {
    return Math.max(1, Math.ceil(total / perPage));
}

/**
 * The rows of one page (pages count from 1).
 */
export function pageOf<T>(rows: readonly T[], page: number, perPage: number): T[] {
    return rows.slice((page - 1) * perPage, page * perPage);
}

/**
 * Whether two numbers are equal within a relative tolerance, for averages a database works out in floating point.
 */
export function near(a: number, b: number, tolerance = 1e-9): boolean {
    return Math.abs(a - b) <= tolerance * Math.max(1, Math.abs(a), Math.abs(b));
}
