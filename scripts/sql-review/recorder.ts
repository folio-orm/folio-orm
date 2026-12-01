import { mkdirSync, writeFileSync } from "node:fs";
import { join, relative } from "node:path";
import { DefaultQueryExecutor, type QueryExecutor } from "kysely";
import { afterAll, afterEach, beforeEach } from "vitest";
import { Builder } from "folio-orm";
import { PHASE, type Phase } from "./runner.ts";

/*
 * A vitest setup file that records every statement the tests send, for the SQL review (scripts/sql-review/run.ts): its
 * SQL and bindings as Kysely hands them to the driver, the test it ran in, and the lines of the test file on its call
 * stack, so each statement can be shown under the line of code that sent it. A query a test only compiles (toSql(),
 * toCompiled(), toRawSql()) is recorded too, marked as never run. It writes one file of records per test file into
 * $SQL_REVIEW_DIR/<database>/.
 */

/** One statement a test sent. */
export type Statement = {
    sql: string;
    bindings: unknown[];
    /** How many bindings there were, when the list was cut short. */
    bindingCount: number;
    /** Run (all its rows read), streamed (a cursor), or only compiled by the test and never sent. */
    kind: "run" | "streamed" | "compiled";
    /** The test file's lines on the call stack, innermost first. */
    lines: number[];
    /** The part of the test that sent it: its beforeEach hooks, its body or its afterEach hooks. */
    phase: Phase;
    /** Sent inside a contract test's sqlOf() (tests/support/sql.ts): by the `run` call of an itSql() row. */
    inContractRun: boolean;
};

/** One test and the statements it sent. */
export type TestRecord = {
    /** The test's name with the describe blocks it sits in, outermost first. */
    path: string[];
    /** Where the test was declared in its file (the line of its it(), test() or itSql() call). */
    line: number | null;
    state: string;
    statements: Statement[];
};

/** The records of one test file on one database. */
export type FileRecord = { file: string; database: string; tests: TestRecord[] };

const directory = process.env.SQL_REVIEW_DIR;
const database = process.env.DB ?? "postgres";
const root = process.cwd();
/** The most bindings kept per statement; the rest are counted. */
const BINDINGS_KEPT = 40;
/** The longest binding text kept. */
const BINDING_LENGTH = 120;

// the test file's frame may sit deep under the package's own frames
Error.stackTraceLimit = 200;

type Task = {
    name: string;
    file: { filepath: string };
    suite?: { name: string; suite?: unknown } | null;
    location?: { line: number };
    result?: { state?: string };
};

/** Marks Kysely's executor prototype once its methods are wrapped. */
const recorded = Symbol.for("folio-orm.sql-review.recorded");

let current: { task: Task; record: TestRecord } | null = null;
const tests: { task: Task; record: TestRecord }[] = [];
let file: string | null = null;

/**
 * The prototype that holds Kysely's executeQuery and stream methods, which every executor of every connection runs
 * (a transaction's too), so wrapping them there sees every statement.
 */
function executorPrototype(): QueryExecutor {
    let prototype = DefaultQueryExecutor.prototype as object;

    while (!Object.prototype.hasOwnProperty.call(prototype, "executeQuery")) {
        prototype = Object.getPrototypeOf(prototype) as object;
    }

    return prototype as QueryExecutor;
}

/**
 * A binding as the review shows it: a Date as its ISO text, bytes as hex, a long text cut short.
 */
function shown(value: unknown): unknown {
    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? "Invalid Date" : `Date(${value.toISOString()})`;
    }

    if (typeof value === "bigint") {
        return `${value}n`;
    }

    if (value instanceof Uint8Array) {
        const hex = Buffer.from(value).toString("hex");

        return `0x${hex.length > BINDING_LENGTH ? `${hex.slice(0, BINDING_LENGTH)}…` : hex}`;
    }

    if (typeof value === "string" && value.length > BINDING_LENGTH) {
        return `${value.slice(0, BINDING_LENGTH)}… (${value.length} characters)`;
    }

    if (value !== null && typeof value === "object") {
        const text = JSON.stringify(value) ?? String(value);

        return text.length > BINDING_LENGTH ? `${text.slice(0, BINDING_LENGTH)}…` : value;
    }

    return value;
}

/**
 * The lines of the current test file on a call stack, innermost first.
 */
function linesOnStack(stack: string, filepath: string): number[] {
    const lines: number[] = [];

    for (const frame of stack.split("\n")) {
        const at = frame.lastIndexOf(`${filepath}:`);

        if (at === -1) {
            continue;
        }

        const line = Number(frame.slice(at + filepath.length + 1).split(":")[0]);

        if (Number.isInteger(line)) {
            lines.push(line);
        }
    }

    return lines;
}

/**
 * Note one statement against the test running now (a statement outside any test, in beforeAll, is left out).
 */
function note(query: { sql: string; parameters: readonly unknown[] }, kind: Statement["kind"]): void {
    if (!current) {
        return;
    }

    const stack = new Error().stack ?? "";

    current.record.statements.push({
        sql: query.sql,
        bindings: query.parameters.slice(0, BINDINGS_KEPT).map(shown),
        bindingCount: query.parameters.length,
        kind,
        lines: linesOnStack(stack, current.task.file.filepath),
        phase: (globalThis as Record<symbol, Phase | undefined>)[PHASE] ?? "setup",
        inContractRun: /\bsqlOf \(.*tests[\\/]support[\\/]sql\.ts/.test(stack)
    });
}

if (directory) {
    const prototype = executorPrototype() as QueryExecutor & { [recorded]?: true };

    // a file that shares the module (isolate: false) is wrapped once
    if (!prototype[recorded]) {
        prototype[recorded] = true;

        const executeQuery = prototype.executeQuery;
        const stream = prototype.stream;

        prototype.executeQuery = function (this: QueryExecutor, query, ...rest) {
            note(query, "run");

            return executeQuery.call(this, query, ...rest);
        } as QueryExecutor["executeQuery"];

        prototype.stream = function (this: QueryExecutor, query, ...rest) {
            note(query, "streamed");

            return stream.call(this, query, ...rest);
        } as QueryExecutor["stream"];

        // a query the test only compiles: toRawSql() goes through toCompiled(), so it's noted once
        const builder = Builder.prototype as unknown as {
            toCompiled(): { sql: string; parameters: readonly unknown[] };
            toSql(): string;
        };
        const toCompiled = builder.toCompiled;
        const toSql = builder.toSql;

        builder.toCompiled = function (this: unknown) {
            const compiled = toCompiled.call(this);
            note(compiled, "compiled");

            return compiled;
        };

        builder.toSql = function (this: unknown) {
            note(toCompiled.call(this), "compiled");

            return toSql.call(this);
        };
    }

    beforeEach((context) => {
        const task = context.task as unknown as Task;
        const path = [task.name];

        for (let suite = task.suite; suite && suite.name; suite = suite.suite as Task["suite"]) {
            path.unshift(suite.name);
        }

        file ??= relative(root, task.file.filepath);
        current = { task, record: { path, line: task.location?.line ?? null, state: "run", statements: [] } };
        tests.push(current);
    });

    afterEach(() => {
        current = null;
    });

    afterAll(() => {
        if (!file) {
            return;
        }

        for (const test of tests) {
            test.record.state = test.task.result?.state ?? "run";
        }

        const out = join(directory, database);
        const record: FileRecord = { file, database, tests: tests.map((test) => test.record) };

        mkdirSync(out, { recursive: true });
        writeFileSync(join(out, `${file.replace(/[\\/]/g, "__")}.json`), JSON.stringify(record));
    });
}
