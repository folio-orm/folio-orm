import { dialect } from "#tests/support/db";
import { centsToText, textToCents } from "#tests/application/support/data";
import { instant, near, sortRows, type SortKey } from "#tests/application/support/oracle";

/*
 * Helpers for the report, dashboard and export tests: a list of what differed between folio's answer and the one
 * worked out in JavaScript, printed with the query's SQL when a test fails; sums and extremes of decimal text; groups of
 * rows; and the SQL an application writes for a date part on each database, for the reports that group by one.
 */

/** The most differences one failure lists. */
const MOST_DIFFERENCES = 12;

/** An expected number that a database works out in floating point, such as an average: compared within a tolerance. */
export class Approximately {
    readonly value: number;

    /**
     * A number to compare within near()'s tolerance.
     */
    constructor(value: number) {
        this.value = value;
    }
}

/**
 * An expected number compared within a tolerance, or null when there is none.
 */
export function approximately(value: number | null): Approximately | null {
    return value === null ? null : new Approximately(value);
}

/**
 * Two values compared as a report shows them: Dates as instants, an expected Approximately within near()'s tolerance,
 * lists item by item, objects key by key (with the same keys), and everything else exactly.
 */
export function same(actual: unknown, expected: unknown): boolean {
    if (expected instanceof Approximately) {
        return typeof actual === "number" && near(actual, expected.value);
    }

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

    if (value instanceof Approximately) {
        return `about ${value.value}`;
    }

    if (value === undefined) {
        return "undefined";
    }

    return JSON.stringify(value, (_key, item: unknown) => (item instanceof Approximately ? `about ${item.value}` : item));
}

/**
 * What differed between folio's answer and the expected one. Each check notes its differences; `check()` throws one
 * error listing them all, with the SQL of the query, so a failure shows everything at once.
 */
export class Differences {
    readonly lines: string[] = [];

    /**
     * Note how two lists of ids differ: their sizes, the ids missing, extra and repeated, and the first place their
     * order parts.
     */
    ids(what: string, actual: readonly unknown[], expected: readonly unknown[]): this {
        if (actual.length === expected.length && actual.every((id, i) => id === expected[i])) {
            return this;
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
            parts.push(`repeated [${repeated.slice(0, 20).join(", ")}${repeated.length > 20 ? ", …" : ""}]`);
        }

        if (!missing.length && !extra.length && at >= 0) {
            parts.push(
                `order differs from position ${at}: expected ${expected.slice(at, at + 5).join(", ")}, got ${actual.slice(at, at + 5).join(", ")}`
            );
        }

        this.lines.push(parts.join("; "));

        return this;
    }

    /**
     * Note a difference between a value and the one expected.
     */
    value(what: string, actual: unknown, expected: unknown): this {
        if (!same(actual, expected)) {
            this.lines.push(`${what}: expected ${shown(expected)}, got ${shown(actual)}`);
        }

        return this;
    }

    /**
     * Note how two lists of rows differ: their number, then each row's keys and values, in order. `label` names a row
     * in the message, such as its id or its group.
     */
    rows(
        what: string,
        actual: readonly object[],
        expected: readonly Record<string, unknown>[],
        label: (row: Record<string, unknown>) => unknown
    ): this {
        if (actual.length !== expected.length) {
            this.lines.push(
                `${what}: expected ${expected.length} rows, got ${actual.length}; expected ${shown(expected.map(label))}, got ${shown(
                    actual.map((row) => label(row as Record<string, unknown>))
                )}`
            );
        }

        const length = Math.min(actual.length, expected.length);

        for (let i = 0; i < length; i++) {
            const got = actual[i] as Record<string, unknown>;
            const want = expected[i]!;
            const keys = Object.keys(want).sort();
            const have = Object.keys(got).sort();

            if (!same(have, keys)) {
                this.lines.push(`${what} row ${i} (${shown(label(want))}): expected the keys ${shown(keys)}, got ${shown(have)}`);
            }

            for (const key of keys) {
                if (!same(got[key], want[key])) {
                    this.lines.push(`${what} row ${i} (${shown(label(want))}) ${key}: expected ${shown(want[key])}, got ${shown(got[key])}`);
                }
            }
        }

        return this;
    }

    /**
     * Throw one error listing every difference, with the database, what was checked and its SQL; do nothing when
     * nothing differed.
     */
    check(title: string, sql?: string): void {
        if (!this.lines.length) {
            return;
        }

        const listed = this.lines.slice(0, MOST_DIFFERENCES).map((line) => `  - ${line}`);

        if (this.lines.length > MOST_DIFFERENCES) {
            listed.push(`  - … and ${this.lines.length - MOST_DIFFERENCES} more`);
        }

        throw new Error([`${dialect}: ${title}`, ...(sql ? [`sql: ${sql}`] : []), "differences:", ...listed].join("\n"));
    }
}

/**
 * A field of a plain row or a model, by name: for the columns a select names under an alias, which the row's type
 * doesn't list.
 */
export function field(row: object, name: string): unknown {
    const getAttribute = (row as { getAttribute?: (key: string) => unknown }).getAttribute;

    if (typeof getAttribute === "function") {
        return getAttribute.call(row, name);
    }

    return (row as Record<string, unknown>)[name];
}

/**
 * A count as a raw select gives it, as a number: Postgres sends count(*) as text.
 */
export function counted(value: unknown): number {
    return Number(value);
}

/**
 * The rows grouped by a key, each group in the rows' order, the groups in the order their keys first appear.
 */
export function groupRows<T, K>(rows: readonly T[], key: (row: T) => K): Map<K, T[]> {
    const groups = new Map<K, T[]>();

    for (const row of rows) {
        const k = key(row);
        const group = groups.get(k);

        if (group) {
            group.push(row);
        } else {
            groups.set(k, [row]);
        }
    }

    return groups;
}

/**
 * The exact sum of decimal texts, as decimal text with two places: "0.00" for none.
 */
export function sumText(values: readonly string[]): string {
    return centsToText(values.reduce((total, value) => total + textToCents(value), 0));
}

/**
 * The average of decimal texts as a number, or null for none.
 */
export function averageOf(values: readonly string[]): number | null {
    if (!values.length) {
        return null;
    }

    return values.reduce((total, value) => total + textToCents(value), 0) / values.length / 100;
}

/**
 * The smallest decimal text, or null for none.
 */
export function minText(values: readonly string[]): string | null {
    if (!values.length) {
        return null;
    }

    return centsToText(Math.min(...values.map(textToCents)));
}

/**
 * The largest decimal text, or null for none.
 */
export function maxText(values: readonly string[]): string | null {
    if (!values.length) {
        return null;
    }

    return centsToText(Math.max(...values.map(textToCents)));
}

/**
 * The latest of some instants, or null for none.
 */
export function latestOf(dates: readonly Date[]): Date | null {
    if (!dates.length) {
        return null;
    }

    return new Date(Math.max(...dates.map((date) => date.getTime())));
}

/**
 * Rows sorted by several keys with this database's NULL order (the oracle's sortRows on the test's database).
 */
export function sorted<T>(rows: readonly T[], keys: readonly SortKey<T>[]): T[] {
    return sortRows(rows, keys, dialect);
}

/**
 * The SQL for a time column's UTC year, as an application writes it for this database.
 */
export function yearSql(column: string): string {
    switch (dialect) {
        case "postgres":
            return `extract(year from ${column})`;
        case "sqlite":
            return `cast(strftime('%Y', ${column}) as integer)`;
        default:
            return `year(${column})`;
    }
}

/**
 * The SQL for a time column's UTC month number, as an application writes it for this database.
 */
export function monthSql(column: string): string {
    switch (dialect) {
        case "postgres":
            return `extract(month from ${column})`;
        case "sqlite":
            return `cast(strftime('%m', ${column}) as integer)`;
        default:
            return `month(${column})`;
    }
}

/**
 * The SQL for a time column's UTC month as YYYY-MM text, as an application writes it for this database.
 */
export function yearMonthSql(column: string): string {
    switch (dialect) {
        case "postgres":
            return `to_char(${column}, 'YYYY-MM')`;
        case "mysql":
            return `date_format(${column}, '%Y-%m')`;
        case "mssql":
            return `convert(char(7), ${column}, 23)`;
        case "sqlite":
            return `strftime('%Y-%m', ${column})`;
    }
}

/**
 * The SQL for a time column's UTC day as YYYY-MM-DD text, as an application writes it for this database.
 */
export function daySql(column: string): string {
    switch (dialect) {
        case "postgres":
            return `to_char(${column}, 'YYYY-MM-DD')`;
        case "mysql":
            return `date_format(${column}, '%Y-%m-%d')`;
        case "mssql":
            return `convert(char(10), ${column}, 23)`;
        case "sqlite":
            return `strftime('%Y-%m-%d', ${column})`;
    }
}

/**
 * The UTC month of an instant as YYYY-MM.
 */
export function utcMonth(date: Date): string {
    return date.toISOString().slice(0, 7);
}

/**
 * The instant of a time a raw select gives (a Date, or text on SQLite), as a Date; null stays null.
 */
export function asDate(value: unknown): Date | null {
    const ms = instant(value);

    return ms === null ? null : new Date(ms);
}

/**
 * The sizes of the pages a chunked read of `total` rows should give, `size` at a time: full pages, then the rest.
 */
export function chunkSizes(total: number, size: number): number[] {
    const sizes: number[] = [];

    for (let left = total; left > 0; left -= size) {
        sizes.push(Math.min(size, left));
    }

    return sizes;
}
