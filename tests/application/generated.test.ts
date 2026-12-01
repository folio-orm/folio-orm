import { beforeAll, describe, it } from "vitest";
import { db, sql, type DialectName } from "folio-orm";
import { dialect } from "#tests/support/db";
import { centsToText, Random, useApplicationData, type UserRole } from "#tests/application/support/data";
import { instant, lastPage, near, pageOf } from "#tests/application/support/oracle";
import {
    aliasOf,
    buildQuery,
    columnOf,
    expectedAggregate,
    expectedEager,
    expectedRows,
    generateCase,
    idOf,
    relationOf,
    TABLES,
    writtenCase,
    type AnyQuery,
    type Column,
    type Expected,
    type QueryCase
} from "#tests/application/support/queries";

/*
 * Generated queries over the application data set. Each case makes a random query tree from its own seed, builds the
 * folio query from it and works out the answer from the in-memory rows, then holds the two up against each other: the
 * ids and their order, each row's counts, sums and loaded relations, the page numbers, every cursor page, and the
 * aggregates.
 *
 * FOLIO_FUZZ_SEED picks the seed (1 by default) and FOLIO_FUZZ_CASES the number of cases (300 by default, about a
 * minute on SQL Server). A failing case prints its seed and number, the folio code it ran, its SQL, its tree and what
 * differed; `-t "case 17$"` runs that case alone. The default run leaves out the features below that are known to
 * fail; FOLIO_FUZZ_ALL=1 runs them too. A feature the database itself gets wrong, on the versions that do, is left out
 * of every run.
 */

const data = useApplicationData();

/** The seed the cases are made from. */
const SEED = Number(process.env.FOLIO_FUZZ_SEED ?? 1);

/** The number of cases. */
const CASES = Number(process.env.FOLIO_FUZZ_CASES ?? 300);

/**
 * The features the default run leaves out on every database, and why: folio's known bugs, each until it's fixed. None
 * are open now.
 */
const LEFT_OUT: Record<string, string> = {};

/** The features the default run leaves out on one database only, and why: none are open now. */
const LEFT_OUT_ON: Partial<Record<DialectName, Record<string, string>>> = {};

/**
 * The features every run leaves out, FOLIO_FUZZ_ALL's included, where the database itself gives the wrong rows: found
 * before the first case, from the database's version.
 */
const DATABASE_BUGS: Record<string, string> = {};

/**
 * Whether a SQLite version gives the wrong rows for a top-level EXISTS with LIMIT and OFFSET: 3.51.0 brought an EXISTS
 * optimisation that later releases fix, and 3.51.2, the SQLite Node 24.14.1 bundles, is the one checked.
 */
function existsOffsetBroken(version: string): boolean {
    const [major, minor, patch] = version.split(".").map(Number);

    return major === 3 && minor === 51 && (patch ?? 0) <= 2;
}

/** The features this run leaves out, filled in before the first case. */
const FEATURES = new Set<string>();

beforeAll(async () => {
    if (dialect === "sqlite") {
        const { rows } = await sql<{ version: string }>`select sqlite_version() as version`.execute(db());
        const version = rows[0]!.version;

        if (existsOffsetBroken(version)) {
            DATABASE_BUGS["exists-with-offset"] = `SQLite ${version} applies the wrong offset to a query with a top-level EXISTS (a database bug)`;
        }
    }

    const known = process.env.FOLIO_FUZZ_ALL ? [] : [...Object.keys(LEFT_OUT), ...Object.keys(LEFT_OUT_ON[dialect] ?? {})];

    for (const name of [...known, ...Object.keys(DATABASE_BUGS)]) {
        FEATURES.add(name);
    }
});

/** The most differences one case reports. */
const MOST_DIFFERENCES = 12;

/**
 * The seed of one case: the run's seed and the case number, mixed.
 */
function caseSeed(seed: number, n: number): number {
    return (Math.imul(seed, 0x9e3779b1) ^ Math.imul(n, 0x85ebca6b)) >>> 0;
}

/**
 * The ids of some models, in their order.
 */
function ids(models: readonly AnyQuery[]): number[] {
    return models.map((model) => model.id as number);
}

/**
 * Numbers in ascending order.
 */
function ascending(values: readonly number[]): number[] {
    return [...values].sort((a, b) => a - b);
}

/**
 * Two values compared as the model should give them: Dates as instants, an uncast time column as an instant whatever
 * form it comes in, documents key by key, and everything else exactly.
 */
function same(actual: unknown, expected: unknown, col: Column | null = null): boolean {
    if (col?.uncast) {
        return instant(actual) === instant(expected);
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
function shown(value: unknown): string {
    if (value instanceof Date) {
        return value.toISOString();
    }

    return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * Note how two lists of ids differ: their sizes, the ids missing and extra, and the first place their order parts.
 */
function compareIds(out: string[], what: string, actual: readonly number[], expected: readonly number[]): void {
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
function compareValue(out: string[], what: string, actual: unknown, expected: unknown, col: Column | null = null): void {
    if (!same(actual, expected, col)) {
        out.push(`${what}: expected ${shown(expected)}, got ${shown(actual)}`);
    }
}

/**
 * Check each model's counts, sums and loaded relations against the oracle's row with the same id.
 */
function checkModels(out: string[], c: QueryCase, models: readonly AnyQuery[], expected: Expected): void {
    const table = TABLES[c.root];
    const rows = new Map(expected.rows.map((row) => [idOf(row), row]));

    for (const model of models) {
        const row = rows.get(model.id);

        // a model that shouldn't be there is reported with the ids
        if (!row) {
            continue;
        }

        for (const aggregate of c.aggregates) {
            const alias = aliasOf(aggregate);

            compareValue(out, `${c.root} ${model.id} ${alias}`, model[alias], expectedAggregate(aggregate, table, row, expected.context));
        }

        for (const load of c.eager) {
            const relation = relationOf(table, load.relation);
            const want = expectedEager(load, table, row, expected.context);

            if (!relation.many) {
                const related = model[load.relation];

                compareValue(out, `${c.root} ${model.id} ${load.relation}`, related ? related.id : null, want.length ? idOf(want[0]!) : null);

                continue;
            }

            const related = [...model[load.relation]];
            const got = related.map((item: AnyQuery) => item.id as number);
            const wanted = want.map((item) => (load.relation === "roles" ? (item as UserRole).role.id : idOf(item)));

            compareIds(
                out,
                `${c.root} ${model.id} ${load.relation}`,
                load.orders.length ? got : ascending(got),
                load.orders.length ? wanted : ascending(wanted)
            );

            if (load.relation === "roles") {
                for (const item of related) {
                    const link = (want as UserRole[]).find((entry) => entry.role.id === item.id)?.link;

                    if (link) {
                        compareValue(out, `user ${model.id} role ${item.id} pivot expires_at`, item.pivot.expires_at, link.expires_at);
                    }
                }
            }
        }
    }
}

/**
 * Run a case's read against the database and the oracle, and list every difference.
 */
async function check(c: QueryCase): Promise<string[]> {
    const expected = expectedRows(c, data, dialect);
    const table = TABLES[c.root];
    const rows = expected.rows;
    const all = rows.map(idOf);
    const out: string[] = [];
    const read = c.read;

    switch (read.type) {
        case "get": {
            const models = [...(await buildQuery(c).get())];

            compareIds(out, "get()", c.orders.length ? ids(models) : ascending(ids(models)), all);
            checkModels(out, c, models, expected);

            break;
        }
        case "limit": {
            const query = buildQuery(c);

            if (read.offset !== null) {
                query.offset(read.offset);
            }

            const models = [...(await query.limit(read.limit).get())];
            const start = read.offset ?? 0;

            compareIds(out, "limit()", ids(models), all.slice(start, start + read.limit));
            checkModels(out, c, models, expected);

            break;
        }
        case "forPage": {
            const models = [...(await buildQuery(c).forPage(read.page, read.perPage).get())];

            compareIds(out, "forPage()", ids(models), pageOf(all, read.page, read.perPage));
            checkModels(out, c, models, expected);

            break;
        }
        case "paginate": {
            const page = await buildQuery(c).paginate(read.perPage, read.page);
            const models = [...page.items()];

            compareValue(out, "paginate() total", page.total, all.length);
            compareValue(out, "paginate() lastPage", page.lastPage, lastPage(all.length, read.perPage));
            compareValue(out, "paginate() currentPage", page.currentPage, read.page);
            compareIds(out, "paginate() items", ids(models), pageOf(all, read.page, read.perPage));
            checkModels(out, c, models, expected);

            break;
        }
        case "simplePaginate": {
            const page = await buildQuery(c).simplePaginate(read.perPage, read.page);
            const models = [...page.items()];

            compareIds(out, "simplePaginate() items", ids(models), pageOf(all, read.page, read.perPage));
            compareValue(out, "simplePaginate() hasMorePages", page.hasMorePages(), all.length > read.page * read.perPage);
            checkModels(out, c, models, expected);

            break;
        }
        case "cursor":
            await walkCursors(out, c, expected, read.perPage, read.backwards);

            break;
        case "count":
            compareValue(out, "count()", await buildQuery(c).count(), all.length);

            break;
        case "exists":
            compareValue(out, "exists()", await buildQuery(c).exists(), all.length > 0);

            break;
        case "aggregate": {
            const col = columnOf(table, read.column);
            const actual = await buildQuery(c)[read.fn](read.column);

            if (read.fn === "avg") {
                const values = rows.map(col.read).filter((value): value is number => value !== null);
                const average = values.length
                    ? values.reduce((sum, value) => sum + value, 0) / values.length / (col.kind === "decimal" ? 100 : 1)
                    : null;

                if (average === null || actual === null || typeof actual !== "number" || !near(actual, average)) {
                    compareValue(out, `avg(${read.column})`, actual, average);
                }
            } else {
                compareValue(out, `${read.fn}(${read.column})`, actual, expectedAggregateRead(read.fn, col, rows), col);
            }

            break;
        }
        case "pluck": {
            const col = columnOf(table, read.column);
            const actual = [...(await buildQuery(c).pluck(read.column))];
            const wanted = rows.map((row) => col.model!(row));

            if (actual.length !== wanted.length || actual.some((value, i) => !same(value, wanted[i], col))) {
                const at = actual.findIndex((value, i) => !same(value, wanted[i], col));

                out.push(
                    `pluck(${read.column}): expected ${wanted.length} values, got ${actual.length}; first difference at ${at}: expected ${shown(wanted[at])}, got ${shown(actual[at])}`
                );
            }

            break;
        }
        case "first": {
            const model = await buildQuery(c).first();

            compareValue(out, "first() id", model ? model.id : null, all.length ? all[0] : null);

            if (model) {
                checkModels(out, c, [model], expected);
            }

            break;
        }
        case "value": {
            const col = columnOf(table, read.column);

            compareValue(out, `value(${read.column})`, await buildQuery(c).value(read.column), rows.length ? col.model!(rows[0]!) : null, col);

            break;
        }
    }

    return out;
}

/**
 * The sum, smallest or largest value of a column as the query should give it: a number, exact decimal text, a Date,
 * or null (a sum of no rows is 0, or "0.00" for a decimal).
 */
function expectedAggregateRead(fn: "sum" | "min" | "max", col: Column, rows: readonly object[]): unknown {
    const present = rows.filter((row) => col.read(row) !== null);

    if (fn === "sum") {
        const sum = present.reduce((total, row) => total + (col.read(row) as number), 0);

        return col.kind === "decimal" ? centsToText(sum) : sum;
    }

    if (!present.length) {
        return null;
    }

    const best = present.reduce((chosen, row) => {
        const value = col.read(row)!;
        const current = col.read(chosen)!;

        return (fn === "min" ? value < current : value > current) ? row : chosen;
    });

    return col.model!(best);
}

/**
 * Walk every cursor page forwards, then (when asked) back again from the last page, and check that the pages hold
 * every row once, in order.
 */
async function walkCursors(out: string[], c: QueryCase, expected: Expected, perPage: number, backwards: boolean): Promise<void> {
    const all = expected.rows.map(idOf);
    const most = Math.ceil(all.length / perPage) + 2;
    const seen: number[] = [];
    let cursor: string | null = null;
    let last: AnyQuery = null;
    let pages = 0;

    do {
        const page: AnyQuery = await buildQuery(c).cursorPaginate(perPage, cursor);
        const models = [...page.items()];

        seen.push(...ids(models));
        checkModels(out, c, models, expected);

        if (page.nextCursor() && models.length !== perPage) {
            out.push(`cursorPaginate() page ${pages + 1} holds ${models.length} rows but has a next page`);
        }

        cursor = page.nextCursor()?.encode() ?? null;
        last = page;
        pages++;
    } while (cursor !== null && pages <= most);

    if (cursor !== null) {
        out.push(`cursorPaginate() was still giving pages after ${pages}`);
    }

    compareIds(out, "cursorPaginate() pages forwards", seen, all);

    if (!backwards || !last) {
        return;
    }

    const before: number[][] = [];
    let back: string | null = last.previousCursor()?.encode() ?? null;

    pages = 0;

    while (back !== null && pages <= most) {
        const page: AnyQuery = await buildQuery(c).cursorPaginate(perPage, back);

        before.unshift(ids([...page.items()]));
        back = page.previousCursor()?.encode() ?? null;
        pages++;
    }

    compareIds(out, "cursorPaginate() pages backwards", [...before.flat(), ...ids([...last.items()])], all);
}

/**
 * The SQL of a case's query, or why it couldn't be built.
 */
function sqlOf(c: QueryCase): string {
    try {
        return buildQuery(c).toSql();
    } catch (error) {
        return `(no SQL: ${(error as Error).message})`;
    }
}

/**
 * Everything needed to look into a failing case: where it came from, the code it ran, its SQL, its tree and the
 * differences.
 */
function report(n: number, c: QueryCase, differences: readonly string[]): string {
    const listed = differences.slice(0, MOST_DIFFERENCES).map((line) => `  - ${line}`);

    if (differences.length > MOST_DIFFERENCES) {
        listed.push(`  - … and ${differences.length - MOST_DIFFERENCES} more`);
    }

    return [
        `${dialect}, FOLIO_FUZZ_SEED=${SEED}, case ${n} (run it alone with -t "case ${n}$")`,
        `code: ${writtenCase(c)}`,
        `sql: ${sqlOf(c)}`,
        `tree: ${JSON.stringify(c)}`,
        "differences:",
        ...listed
    ].join("\n");
}

describe(`generated queries on ${dialect}, seed ${SEED}`, () => {
    for (let n = 1; n <= CASES; n++) {
        it(`case ${n}`, async () => {
            const c = generateCase(new Random(caseSeed(SEED, n)), data, FEATURES);
            let differences: string[];

            try {
                differences = await check(c);
            } catch (error) {
                differences = [`threw ${(error as Error).stack ?? String(error)}`];
            }

            if (differences.length) {
                throw new Error(report(n, c, differences));
            }
        });
    }
});
