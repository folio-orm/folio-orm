import { expect, it } from "vitest";
import type { QueryExecutor } from "kysely";
import { db, type DialectName } from "folio-orm";
import { dialect } from "#tests/support/db";

/*
 * SQL contract tests: the SQL a folio call sends, checked against the SQL you'd write by hand for each database. The
 * call runs for real, so the database accepts the SQL too. The files in tests/sql/ are its rows.
 */

/** The hand-written SQL of a call: one form for every database, or a form per database where they differ. */
export type HandWritten = string | string[] | ({ all?: string | string[] } & Partial<Record<DialectName, string | string[]>>);

/**
 * Where folio doesn't send the hand-written SQL yet: on which databases (all of them when `on` is left out), and why.
 */
export type Pending = { on?: DialectName[]; reason: string };

/** One row of the contract: data to set up first, the call, and the SQL it must send. */
export type ContractRow<S> = {
    setup?: () => Promise<S>;
    run: (state: S) => Promise<unknown>;
    sql: HandWritten | ((state: S) => HandWritten);
    pending?: Pending;
};

/**
 * A contract test. Where the row is pending, the test is expected to fail; once folio sends the hand-written SQL there
 * it fails instead, as a reminder to take the pending mark off.
 */
export function itSql<S = undefined>(name: string, row: ContractRow<S>): void {
    // A row may cover only some databases; on the others it waits for its hand-written form
    if (typeof row.sql === "object" && !Array.isArray(row.sql) && row.sql[dialect] === undefined && row.sql.all === undefined) {
        it.skip(`${name} (no hand-written form for ${dialect} yet)`, () => {});

        return;
    }

    const pending = row.pending && (row.pending.on ?? [dialect]).includes(dialect);
    const test = pending ? it.fails : it;
    const title = pending ? `${name} (pending: ${row.pending!.reason})` : name;

    test(title, async () => {
        const state = (row.setup ? await row.setup() : undefined) as S;
        const handWritten = typeof row.sql === "function" ? row.sql(state) : row.sql;

        await expectSql(() => row.run(state), handWritten);
    });
}

/**
 * Run a call and return the statements it sent, in the form every database shares: names in double quotes, and `?` for
 * each binding.
 */
export async function sqlOf<T>(run: () => Promise<T>): Promise<{ result: T; statements: string[] }> {
    // Every executor Kysely makes, a transaction's included, runs this one prototype method, so recording it there
    // catches the statements a call runs inside a transaction too.
    // a streamed query (cursor()) runs through stream() instead, on the same prototype
    const prototype = executorPrototype();
    const original = prototype.executeQuery;
    const originalStream = prototype.stream;
    const statements: string[] = [];

    prototype.executeQuery = function (this: unknown, query, options) {
        statements.push(shared(query.sql));

        return original.call(this, query, options);
    } as QueryExecutor["executeQuery"];

    prototype.stream = function (this: unknown, query, chunkSize, options) {
        statements.push(shared(query.sql));

        return originalStream.call(this, query, chunkSize, options);
    } as QueryExecutor["stream"];

    try {
        const result = await run();

        return { result, statements };
    } finally {
        prototype.executeQuery = original;
        prototype.stream = originalStream;
    }
}

/**
 * The prototype that holds Kysely's executeQuery and stream methods, shared by every executor of every connection.
 */
function executorPrototype(): Pick<QueryExecutor, "executeQuery" | "stream"> {
    let prototype = Object.getPrototypeOf(db().getExecutor()) as object;

    while (!Object.prototype.hasOwnProperty.call(prototype, "executeQuery")) {
        prototype = Object.getPrototypeOf(prototype) as object;
    }

    return prototype as Pick<QueryExecutor, "executeQuery" | "stream">;
}

/**
 * Run a call, check the statements it sent against the hand-written SQL for this database, and return its result.
 */
export async function expectSql<T>(run: () => Promise<T>, handWritten: HandWritten): Promise<T> {
    const { result, statements } = await sqlOf(run);
    const expected = expectedFor(handWritten);

    const listed = (list: string[]) => list.map((statement) => `    ${statement}`).join("\n");
    expect(statements, `folio sent:\n${listed(statements)}\nhand-written:\n${listed(expected)}\n`).toEqual(expected);

    return result;
}

/**
 * The hand-written statements for the database the suite runs against.
 */
function expectedFor(handWritten: HandWritten): string[] {
    if (typeof handWritten === "string") {
        return [handWritten];
    }

    if (Array.isArray(handWritten)) {
        return handWritten;
    }

    const own = handWritten[dialect] ?? handWritten.all;
    if (own === undefined) {
        throw new Error(`The hand-written SQL has no form for ${dialect}.`);
    }

    return typeof own === "string" ? [own] : own;
}

/**
 * SQL in the form every database shares: MySQL's backticks as double quotes, and each placeholder ($1, @1) as `?`.
 */
function shared(text: string): string {
    const quoted = dialect === "mysql" ? text.replace(/`/g, '"') : text;

    return quoted.replace(/\$\d+|@\d+/g, "?");
}
