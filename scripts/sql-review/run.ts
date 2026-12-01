import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join, relative } from "node:path";
import ts from "typescript";
import type { FileRecord, Statement, TestRecord } from "./recorder.ts";

/*
 * The SQL review: run the test suite on each database with the recorder loaded, then write review/sql/, one page per
 * test file. Each page shows every test's code, and under each line that sent SQL, the statements it sent on Postgres,
 * MySQL, SQL Server and SQLite, with their bindings.
 *
 *   node scripts/sql-review/run.ts                    every test file, on all four databases
 *   node scripts/sql-review/run.ts tests/sql          only these files or folders
 *   node scripts/sql-review/run.ts --db postgres,sqlite
 *   node scripts/sql-review/run.ts --report           only write the pages again, from the last run's records
 *
 * Only what a test's body sends is on the pages, not its beforeEach and afterEach hooks (the tables emptied before
 * each test): the review's runner (runner.ts) notes which part of a test is running. A statement goes under the line
 * of the test on its call stack, or the function of the file it came from, or the line of the statement before it.
 */

const DATABASES = ["postgres", "mysql", "mssql", "sqlite"] as const;
type Database = (typeof DATABASES)[number];

/** How each database is named on the pages. */
const NAMES: Record<Database, string> = { postgres: "Postgres", mysql: "MySQL", mssql: "SQL Server", sqlite: "SQLite" };

/** The longest SQL shown whole; a longer statement (a bulk insert) is cut, saying how long it was. */
const SQL_LENGTH = 2000;
/** How many runs of one repeated statement show their bindings. */
const RUNS_SHOWN = 3;

const root = process.cwd();
const out = join(root, "review", "sql");
const recordings = join(out, ".recordings");

/** One test, gathered across the databases. */
type Test = {
    path: string[];
    line: number | null;
    /** Each database's record of the test. */
    on: Partial<Record<Database, TestRecord>>;
};

/** A test's call in its file: the lines it spans. */
type TestNode = {
    start: number;
    end: number;
    /** An itSql() row's `run` line: what its sqlOf() runs. */
    run: number | null;
};

/** A file's test calls by their first line, and the name of the function each line of the file sits in. */
type FileOutline = { tests: Map<number, TestNode>; functions: Map<number, string> };

// ---------------------------------------------------------------- the command line

const args = process.argv.slice(2);
const option = (name: string) => {
    const at = args.indexOf(name);

    return at === -1 ? null : (args[at + 1] ?? null);
};
const databases = (option("--db")?.split(",") ?? [...DATABASES]) as Database[];
const reportOnly = args.includes("--report");
const paths = args.filter((arg, i) => !arg.startsWith("--") && args[i - 1] !== "--db");

for (const database of databases) {
    if (!DATABASES.includes(database)) {
        throw new Error(`Unknown database "${database}": use ${DATABASES.join(", ")}.`);
    }
}

if (!reportOnly) {
    for (const database of databases) {
        record(database);
    }
}

writePages();

// ---------------------------------------------------------------- running the suite

/**
 * Run the suite on one database with the recorder, its records replacing the last run's.
 */
function record(database: Database): void {
    rmSync(join(recordings, database), { recursive: true, force: true });

    const vitest = ["vitest", "run", "--config", "scripts/sql-review/vitest.config.ts", ...paths];

    process.stdout.write(`${NAMES[database].padEnd(11)} running the tests… `);

    const run = spawnSync("npx", vitest, {
        cwd: root,
        env: { ...process.env, DB: database, SQL_REVIEW_DIR: recordings },
        encoding: "utf8",
        maxBuffer: 1 << 28
    });
    const summary = `${run.stdout}${run.stderr}`.match(/^\s+Tests\s+(.*)$/m)?.[1]?.trim() ?? `vitest exited with ${run.status}`;

    console.log(summary);
}

// ---------------------------------------------------------------- reading the records

/**
 * The records of every test file, by file, from the databases that ran.
 */
function readRecords(): Map<string, Map<Database, FileRecord>> {
    const files = new Map<string, Map<Database, FileRecord>>();

    for (const database of DATABASES) {
        const folder = join(recordings, database);

        if (!existsSync(folder)) {
            continue;
        }

        for (const name of readdirSync(folder).filter((entry) => entry.endsWith(".json"))) {
            const record = JSON.parse(readFileSync(join(folder, name), "utf8")) as FileRecord;
            const byDatabase = files.get(record.file) ?? new Map<Database, FileRecord>();

            byDatabase.set(database, record);
            files.set(record.file, byDatabase);
        }
    }

    return files;
}

/**
 * A file's tests in the order they ran, each with what every database recorded of it.
 */
function testsOf(byDatabase: Map<Database, FileRecord>): Test[] {
    const tests = new Map<string, Test>();

    for (const database of DATABASES) {
        for (const record of byDatabase.get(database)?.tests ?? []) {
            const key = record.path.join(" › ");
            const test = tests.get(key) ?? { path: record.path, line: record.line, on: {} };

            test.on[database] = record;
            tests.set(key, test);
        }
    }

    return [...tests.values()].sort((a, b) => (a.line ?? 0) - (b.line ?? 0));
}

/**
 * Where each test call in a file starts and ends: it(), test(), itSql() and their forms (it.skipIf(…)(…), it.fails(…)).
 */
function outline(source: string, fileName: string): FileOutline {
    const file = ts.createSourceFile(fileName, source, ts.ScriptTarget.Latest, true);
    const nodes = new Map<number, TestNode>();
    const functions = new Map<number, string>();
    const lineOf = (position: number) => file.getLineAndCharacterOfPosition(position).line + 1;

    const isTestCallee = (callee: ts.Expression): boolean => {
        if (ts.isIdentifier(callee)) {
            return ["it", "test", "itSql"].includes(callee.text);
        }

        if (ts.isPropertyAccessExpression(callee)) {
            return isTestCallee(callee.expression);
        }

        // it.skipIf(cond)("name", fn), it.each(rows)("name", fn)
        if (ts.isCallExpression(callee)) {
            return isTestCallee(callee.expression);
        }

        return false;
    };

    // the function a line sits in: a function declaration, or a function assigned to a const
    const named = (node: ts.Node): string | null => {
        if (ts.isFunctionDeclaration(node) && node.name) {
            return node.name.text;
        }

        if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer && ts.isFunctionLike(node.initializer)) {
            return node.name.text;
        }

        return null;
    };

    const visit = (node: ts.Node) => {
        if (ts.isCallExpression(node) && isTestCallee(node.expression) && node.arguments.length >= 2) {
            const start = lineOf(node.getStart(file));
            const row = node.arguments[1];
            const run =
                row && ts.isObjectLiteralExpression(row)
                    ? row.properties.find((property) => property.name && ts.isIdentifier(property.name) && property.name.text === "run")
                    : undefined;

            if (!nodes.has(start)) {
                nodes.set(start, { start, end: lineOf(node.getEnd()), run: run ? lineOf(run.getStart(file)) : null });
            }
        }

        const name = named(node);

        if (name) {
            for (let line = lineOf(node.getStart(file)); line <= lineOf(node.getEnd()); line++) {
                functions.set(line, name);
            }
        }

        ts.forEachChild(node, visit);
    };

    visit(file);

    return { tests: nodes, functions };
}

// ---------------------------------------------------------------- the pages

/**
 * Write a page per test file and the index.
 */
function writePages(): void {
    const files = readRecords();

    if (!files.size) {
        console.log("No records: run without --report first.");
        return;
    }

    const index: { file: string; page: string; tests: number; counts: Partial<Record<Database, number>>; failed: string[] }[] = [];

    for (const file of [...files.keys()].sort()) {
        const byDatabase = files.get(file)!;
        const page = join(out, `${file}.md`);
        const { text, counts, failed, tests } = filePage(file, byDatabase, relative(dirname(page), join(out, "README.md")));

        mkdirSync(dirname(page), { recursive: true });
        writeFileSync(page, text);
        index.push({ file, page: relative(out, page), tests, counts, failed });
    }

    const ran = DATABASES.filter((database) => index.some((entry) => entry.counts[database] !== undefined));
    const lines = [
        "# SQL Review",
        "",
        `Every statement the tests sent, on ${ran.map((database) => NAMES[database]).join(", ")}, under the line of test code that sent it. Written by \`node scripts/sql-review/run.ts\` on ${new Date().toISOString().slice(0, 10)}.`,
        "",
        "The statements the suite's own setup sends, such as the tables emptied before each test, are left out. A statement marked _compiled, not run_ is one a test only compiled with `toSql()` or `toCompiled()`. Bindings show a `Date` as `Date(…)` in ISO form, bytes in hex, and a long value cut short.",
        "",
        `| File | Tests | ${ran.map((database) => NAMES[database]).join(" | ")} |`,
        `| --- | ---: | ${ran.map(() => "---:").join(" | ")} |`
    ];

    for (const entry of index) {
        lines.push(
            `| [${entry.file}](${encodeURI(entry.page)}) | ${entry.tests} | ${ran.map((database) => (entry.counts[database] ?? "–").toLocaleString()).join(" | ")} |`
        );
    }

    const failures = index.flatMap((entry) => entry.failed.map((failure) => `- ${entry.file}: ${failure}`));

    if (failures.length) {
        lines.push("", "## Tests That Failed", "", ...failures);
    }

    writeFileSync(join(out, "README.md"), `${lines.join("\n")}\n`);
    console.log(`Wrote ${index.length} pages: ${relative(root, join(out, "README.md"))}`);
}

/**
 * One test file's page.
 */
function filePage(
    file: string,
    byDatabase: Map<Database, FileRecord>,
    indexLink: string
): { text: string; counts: Partial<Record<Database, number>>; failed: string[]; tests: number } {
    const source = readFileSync(join(root, file), "utf8");
    const sourceLines = source.split("\n");
    const { tests: nodes, functions } = outline(source, file);
    const tests = testsOf(byDatabase);
    const counts: Partial<Record<Database, number>> = {};
    const failed: string[] = [];
    const lines = [`# ${file}`, "", `[All files](${indexLink})`, ""];

    for (const database of byDatabase.keys()) {
        counts[database] = 0;
    }

    for (const test of tests) {
        const node = test.line !== null ? nodes.get(test.line) : undefined;
        const byLine = new Map<number, Partial<Record<Database, Statement[]>>>();

        for (const database of DATABASES) {
            // Only what the test's body sent, not its hooks. A statement goes under the innermost line of the test on
            // its stack; one sent by a contract row's run() under the row's `run` line; one sent by a function of
            // the file outside the test (a seed() it calls) under that function's line. One with no line of the file
            // at all goes on from the statement before it: the rest of a call whose line left the stack at an await
            // (a plain arrow returning updateOrInsert(), whose insert follows its exists query).
            let line: number | undefined;

            for (const statement of test.on[database]?.statements ?? []) {
                if (statement.phase !== "test") {
                    continue;
                }

                const own = node ? statement.lines.find((at) => at >= node.start && at <= node.end) : statement.lines.at(-1);

                if (own !== undefined) {
                    line = own;
                } else if (statement.inContractRun && node?.run) {
                    line = node.run;
                } else if (statement.lines.length) {
                    line = statement.lines[0];
                }

                if (line === undefined) {
                    continue;
                }

                const forLine = byLine.get(line) ?? {};
                (forLine[database] ??= []).push(statement);
                byLine.set(line, forLine);
                counts[database] = (counts[database] ?? 0) + 1;
            }
        }

        lines.push(`## ${test.path.join(" › ")}`, "", outcome(test, [...byDatabase.keys()], failed), "");

        if (node) {
            const width = String(node.end).length;
            const body = sourceLines.slice(node.start - 1, node.end);
            // the code without the indentation all its lines share
            const indent = Math.min(...body.filter((text) => text.trim()).map((text) => text.length - text.trimStart().length));
            const code = body.map((text, i) => `${String(node.start + i).padStart(width)} │ ${text.slice(indent)}`.trimEnd());

            lines.push("````ts", ...code, "````", "");
        }

        if (!byLine.size) {
            lines.push("_No SQL._", "");
            continue;
        }

        // in the order the lines first sent SQL
        for (const line of byLine.keys()) {
            const outside = node && (line < node.start || line > node.end) ? `, in ${functions.get(line) ?? "the file"}() outside the test` : "";

            lines.push(`**Line ${line}${outside}** · \`${(sourceLines[line - 1] ?? "").trim().replace(/`/g, "'")}\``, "");
            lines.push("````sql", ...statementsBlock(byLine.get(line)!), "````", "");
        }
    }

    return { text: `${lines.join("\n")}\n`, counts, failed, tests: tests.length };
}

/**
 * How a test went on each database that ran its file: `Postgres ✓ · MySQL ✗ failed · SQLite – not run`.
 */
function outcome(test: Test, ran: Database[], failed: string[]): string {
    const parts: string[] = [];

    for (const database of DATABASES.filter((name) => ran.includes(name))) {
        const record = test.on[database];

        // a test skipped on a database (it.runIf, it.skipIf) leaves no record there
        if (!record) {
            parts.push(`${NAMES[database]} – not run`);
            continue;
        }

        if (record.state === "fail") {
            failed.push(`${test.path.join(" › ")} (${NAMES[database]})`);
        }

        parts.push(`${NAMES[database]} ${record.state === "pass" ? "✓" : record.state === "fail" ? "✗ failed" : `– ${record.state}`}`);
    }

    return parts.join(" · ");
}

/**
 * The statements one line sent, per database; databases that sent the very same statements share one list.
 */
function statementsBlock(byDatabase: Partial<Record<Database, Statement[]>>): string[] {
    const groups: { databases: Database[]; statements: Statement[]; key: string }[] = [];

    for (const database of DATABASES) {
        const statements = byDatabase[database];

        if (!statements) {
            continue;
        }

        const key = JSON.stringify(statements.map((statement) => [statement.sql, statement.bindings, statement.kind]));
        const same = groups.find((group) => group.key === key);

        if (same) {
            same.databases.push(database);
        } else {
            groups.push({ databases: [database], statements, key });
        }
    }

    const lines: string[] = [];

    for (const group of groups) {
        if (lines.length) {
            lines.push("");
        }

        lines.push(`-- ${group.databases.map((database) => NAMES[database]).join(", ")}`);

        for (const run of repeats(group.statements)) {
            const first = run[0]!;
            const kind = first.kind === "compiled" ? "  -- compiled, not run" : first.kind === "streamed" ? "  -- streamed (a cursor)" : "";
            const times = run.length > 1 ? `  -- ×${run.length}` : "";
            const text =
                first.sql.length > SQL_LENGTH ? `${first.sql.slice(0, SQL_LENGTH)} … (${first.sql.length.toLocaleString()} characters)` : first.sql;

            lines.push(`${text}${kind}${times}`);

            for (const statement of run.slice(0, RUNS_SHOWN)) {
                if (statement.bindingCount) {
                    lines.push(`--   ${bindings(statement)}`);
                }
            }

            if (run.length > RUNS_SHOWN && run.some((statement) => statement.bindingCount)) {
                lines.push(`--   … ${run.length - RUNS_SHOWN} more runs`);
            }
        }
    }

    return lines;
}

/**
 * Statements in runs of the same SQL in a row (a loop's inserts), so each SQL shows once with its count.
 */
function repeats(statements: Statement[]): Statement[][] {
    const runs: Statement[][] = [];

    for (const statement of statements) {
        const last = runs.at(-1);

        if (last && last[0]!.sql === statement.sql && last[0]!.kind === statement.kind) {
            last.push(statement);
        } else {
            runs.push([statement]);
        }
    }

    return runs;
}

/**
 * A statement's bindings as a list, saying how many were left out.
 */
function bindings(statement: Statement): string {
    const shown = statement.bindings.map((value) => JSON.stringify(value) ?? String(value)).join(", ");
    const rest = statement.bindingCount - statement.bindings.length;

    return `[${shown}${rest > 0 ? `, … ${rest.toLocaleString()} more` : ""}]`;
}
