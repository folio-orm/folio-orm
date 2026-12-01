import { beforeAll, describe, it } from "vitest";
import { db, sql, transaction, type DialectName } from "folio-orm";
import { dialect } from "#tests/support/db";
import { sqlOf } from "#tests/support/sql";
import { Random, useApplicationData } from "#tests/application/support/data";
import {
    canonical,
    compareModel,
    compareTable,
    dataOf,
    generateCase,
    readTable,
    sameCell,
    SHAPES,
    shown,
    stateOf,
    WATCHED,
    type CanonicalRow,
    type Returned,
    type State,
    type Watched,
    type WriteCase
} from "#tests/application/support/writes";

/*
 * Generated writes over the application data set. Each case makes a random write, or a run of two or three, from its
 * own seed, and runs it in a transaction that is rolled back at the end, so the seeded rows stay as they are for the
 * next case. After each write the tables it may change are read back and compared, row by row and column by column,
 * with what the oracle worked out in plain JavaScript on a copy of the rows; so are the value the call returned and the
 * models it handed back. A time the write set to now must fall inside the write's window, and every time one statement
 * set must be the same instant. At the end of a case every watched table is compared again, and the other tables
 * counted.
 *
 * folio has no clock of its own to freeze (timestamps come from `new Date()`), so times are checked against the
 * window. New ids come from the database: a new row is read back by a value only it has (an email, a title, a code).
 *
 * FOLIO_FUZZ_SEED picks the seed (1 by default) and FOLIO_FUZZ_CASES the number of cases (300 by default, about 40 seconds on SQL Server). A failing
 * case prints its seed and number, the folio code of each write, the SQL it sent and what differed; `-t "case 17$"`
 * runs that case alone. The default run leaves out the shapes below that meet open bugs; FOLIO_FUZZ_ALL=1 runs them
 * too. A shape the database itself gets wrong, on the versions that do, is left out of every run.
 */

const data = useApplicationData();

/** The seed the cases are made from. */
const SEED = Number(process.env.FOLIO_FUZZ_SEED ?? 1);

/** The number of cases. */
const CASES = Number(process.env.FOLIO_FUZZ_CASES ?? 300);

/** The shapes the default run leaves out on every database, and why: folio's open bugs, each until it's fixed. */
const LEFT_OUT: Record<string, string> = {};

/** The shapes the default run leaves out on one database only, and why. */
const LEFT_OUT_ON: Partial<Record<DialectName, Record<string, string>>> = {};

/**
 * The shapes every run leaves out, FOLIO_FUZZ_ALL's included, where the database itself gives the wrong rows or
 * refuses valid SQL: found before the first case, from the database and its version.
 */
const DATABASE_BUGS: Record<string, string> = {};

/**
 * Whether a SQLite version gives the wrong rows for a top-level EXISTS with LIMIT and OFFSET (#201): 3.51.0 brought an
 * EXISTS optimisation that later releases fix, and 3.51.2, the SQLite Node 24.14.1 bundles, is the one checked.
 */
function existsOffsetBroken(version: string): boolean {
    const [major, minor, patch] = version.split(".").map(Number);

    return major === 3 && minor === 51 && (patch ?? 0) <= 2;
}

/** The shapes this run leaves out, filled in before the first case. */
const FEATURES = new Set<string>();

beforeAll(async () => {
    if (dialect === "sqlite") {
        const { rows } = await sql<{ version: string }>`select sqlite_version() as version`.execute(db());
        const version = rows[0]!.version;

        if (existsOffsetBroken(version)) {
            DATABASE_BUGS["exists-with-offset"] =
                `SQLite ${version} applies the wrong offset to a query with a top-level EXISTS (a database bug, #201)`;
        }
    }

    // seen on 8.0.45
    if (dialect === "mysql") {
        DATABASE_BUGS["empty-list-in-relation"] =
            "MySQL refuses a write (error 1093) when an always-false subquery, as an empty list makes, reads the written table (a database bug, #248)";
    }

    const known = process.env.FOLIO_FUZZ_ALL ? [] : [...Object.keys(LEFT_OUT), ...Object.keys(LEFT_OUT_ON[dialect] ?? {})];

    for (const name of [...known, ...Object.keys(DATABASE_BUGS)]) {
        FEATURES.add(name);
    }
});

/** The most differences one case reports. */
const MOST_DIFFERENCES = 15;

/** The tables writes never change, counted at the end of each case. */
const UNWATCHED = ["comments", "videos", "tags", "taggables"] as const;

/** Thrown at the end of a case to roll its transaction back. */
class Rollback extends Error {}

/**
 * The seed of one case: the run's seed and the case number, mixed.
 */
function caseSeed(seed: number, n: number): number {
    return (Math.imul(seed, 0x9e3779b1) ^ Math.imul(n, 0x85ebca6b)) >>> 0;
}

/**
 * Every key of every watched table of the state.
 */
function keysOf(state: State): Map<Watched, Set<string>> {
    return new Map(WATCHED.map((table) => [table, new Set((state[table] as object[]).map((row) => SHAPES[table].key(row)))]));
}

/**
 * Whether a state row and the row read back hold the same values.
 */
function sameRow(table: Watched, row: object, found: CanonicalRow | undefined): boolean {
    if (!found) {
        return false;
    }

    const want = canonical(table, row);

    return Object.keys(want).every((column) => sameCell(want[column], found[column]));
}

/** What ran of a case: each step's code and the SQL it sent. */
interface Ran {
    code: string;
    statements: string[] | null;
}

/**
 * Run a case in a transaction that rolls back, and list every difference between what folio did and what the
 * oracle worked out. It stops at the first step that differs, since the rows after it no longer agree.
 */
async function check(c: WriteCase, ran: Ran[]): Promise<string[]> {
    const state = stateOf(data);
    const start = keysOf(state);
    const out: string[] = [];
    let next = 0;

    for (const step of c.steps) {
        ran.push({ code: step.code, statements: null });
    }

    await transaction(async () => {
        for (const [i, step] of c.steps.entries()) {
            const label = `step ${i + 1}`;
            const before = keysOf(state);
            const expectation = step.expect(state, { dialect, data: dataOf(state, data), newId: () => --next });
            let returned: Returned | null = null;
            let error: unknown = null;
            const from = Date.now();
            const { statements } = await sqlOf(async () => {
                try {
                    // a write that should fail runs in a savepoint, as an application would run it, so the case goes on
                    returned = expectation.throws ? await transaction(() => step.run()) : await step.run();
                } catch (thrown) {
                    error = thrown;
                }
            });
            const window = { from: dialect === "mysql" ? Math.floor(from / 1000) * 1000 : from, to: Date.now() };

            ran[i]!.statements = statements;

            if (error && !expectation.throws) {
                out.push(`${label} threw ${(error as Error).stack ?? String(error)}`);

                break;
            }

            if (!error && expectation.throws) {
                out.push(`${label}: expected it to throw (and change nothing), it returned ${shown((returned as Returned | null)?.value)}`);
            }

            const tables = WATCHED.filter((table) => step.tables.includes(table));
            const actual = new Map<Watched, Map<string, CanonicalRow>>();

            for (const table of tables) {
                actual.set(table, await readTable(table, dialect));
            }

            const choice = expectation.choice;

            if (choice && !expectation.throws) {
                const read = actual.get(choice.table)!;
                const chosen = choice.candidates.filter((row) => !sameRow(choice.table, row, read.get(SHAPES[choice.table].key(row))));

                if (chosen.length !== choice.count) {
                    out.push(
                        `${label}: the write changed ${chosen.length} of the ${choice.candidates.length} rows it may pick, expected ${choice.count}`
                    );
                }

                choice.apply(chosen);
            }

            const groups = new Map<string, number>();

            for (const table of tables) {
                compareTable(out, table, state, actual.get(table)!, before.get(table)!, window, groups);
            }

            if (returned && !expectation.throws) {
                const result = returned as Returned;

                expectation.value(result.value, out);

                if (result.models.length !== expectation.models.length) {
                    out.push(`${label}: handed back ${result.models.length} models, expected ${expectation.models.length}`);
                } else {
                    expectation.models.forEach((model, j) => {
                        const found = result.models[j];

                        if (model.row === null) {
                            return;
                        }

                        const key = SHAPES[model.table].key(model.row);
                        const read = actual.get(model.table) ?? new Map<string, CanonicalRow>();

                        compareModel(out, `${label} model ${j + 1} (${model.table} ${key})`, found, model.table, read.get(key), model.complete);

                        if (model.created !== null && found?.wasRecentlyCreated !== model.created) {
                            out.push(`${label} model ${j + 1}: wasRecentlyCreated is ${shown(found?.wasRecentlyCreated)}, expected ${model.created}`);
                        }
                    });
                }
            }

            if (out.length) {
                break;
            }
        }

        // the end of the case: every watched table as the state holds it, and the others' counts
        if (!out.length) {
            for (const table of WATCHED) {
                compareTable(
                    out,
                    table,
                    state,
                    await readTable(table, dialect),
                    start.get(table)!,
                    { from: 0, to: Number.MAX_SAFE_INTEGER },
                    new Map()
                );
            }

            for (const table of UNWATCHED) {
                const { rows } = await sql<{ total: number | string }>`select count(*) as total from ${sql.table(table)}`.execute(db());
                const want = { comments: data.comments, videos: data.videos, tags: data.tags, taggables: data.taggables }[table].length;

                if (Number(rows[0]!.total) !== want) {
                    out.push(`${table}: expected ${want} rows, got ${rows[0]!.total}`);
                }
            }
        }

        throw new Rollback();
    }).catch((thrown) => {
        if (!(thrown instanceof Rollback)) {
            out.push(`the case threw ${(thrown as Error).stack ?? String(thrown)}`);
        }
    });

    return out;
}

/**
 * Everything needed to look into a failing case: where it came from, the code of each write, the SQL it sent, and
 * the differences.
 */
function report(n: number, ran: readonly Ran[], differences: readonly string[]): string {
    const listed = differences.slice(0, MOST_DIFFERENCES).map((line) => `  - ${line}`);

    if (differences.length > MOST_DIFFERENCES) {
        listed.push(`  - … and ${differences.length - MOST_DIFFERENCES} more`);
    }

    const steps = ran.flatMap((step, i) => [
        `step ${i + 1}:`,
        ...step.code.split("\n").map((line) => `    ${line}`),
        step.statements === null ? "  (not run)" : `  sql:${step.statements.length ? "" : " none"}`,
        ...(step.statements ?? []).map((statement) => `    ${statement}`)
    ]);

    return [`${dialect}, FOLIO_FUZZ_SEED=${SEED}, case ${n} (run it alone with -t "case ${n}$")`, ...steps, "differences:", ...listed].join("\n");
}

describe(`generated writes on ${dialect}, seed ${SEED}`, () => {
    for (let n = 1; n <= CASES; n++) {
        it(`case ${n}`, async () => {
            const ran: Ran[] = [];
            let differences: string[];

            try {
                differences = await check(generateCase(new Random(caseSeed(SEED, n)), data, FEATURES, dialect), ran);
            } catch (error) {
                differences = [`threw ${(error as Error).stack ?? String(error)}`];
            }

            if (differences.length) {
                throw new Error(report(n, ran, differences));
            }
        });
    }

    it("leaves the seeded rows as they were", async () => {
        const state = stateOf(data);
        const out: string[] = [];

        for (const table of WATCHED) {
            compareTable(out, table, state, await readTable(table, dialect), keysOf(state).get(table)!, { from: 0, to: 0 }, new Map());
        }

        if (out.length) {
            throw new Error(`after the cases, the seeded rows changed:\n${out.slice(0, MOST_DIFFERENCES).join("\n")}`);
        }
    });
});
