import { sql } from "kysely";
import type { KyselyPlugin, PluginTransformQueryArgs, PluginTransformResultArgs, QueryResult, RootOperationNode, UnknownRow } from "kysely";
import { afterAll, beforeAll, beforeEach } from "vitest";
import { addConnection, connection, Schema, type ModelEvent } from "folio-orm";
import { dialect } from "#tests/support/db";

/*
 * Helpers the test files share: a log of the SQL each test sends, the schema builder on the test connection, tables a
 * file makes for itself, and small helpers for reading results.
 */

/** One query as the database received it. */
export type LoggedQuery = { sql: string; parameters: readonly unknown[] };

/** A Kysely plugin that writes down every query it sees, compiled. */
class QueryLog implements KyselyPlugin {
    readonly queries: LoggedQuery[] = [];
    compile: ((args: PluginTransformQueryArgs) => LoggedQuery) | null = null;

    /**
     * Write the query down and pass it on unchanged.
     */
    transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
        if (this.compile) {
            this.queries.push(this.compile(args));
        }

        return args.node;
    }

    /**
     * Pass the result on unchanged.
     */
    async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
        return args.result;
    }
}

/**
 * Log every query of the default connection from now on (call it at the top of a file, after useDatabase()): the
 * returned list is emptied before each test.
 */
export function useQueryLog(): LoggedQuery[] {
    const log = new QueryLog();

    beforeAll(() => {
        const logged = connection().kysely.withPlugin(log);

        log.compile = (args) => {
            const compiled = logged.getExecutor().compileQuery(args.node, args.queryId);

            return { sql: compiled.sql, parameters: compiled.parameters };
        };

        addConnection(logged);
    });

    beforeEach(() => {
        log.queries.length = 0;
    });

    return log.queries;
}

/**
 * The schema builder on the test connection.
 */
export function schema(): Schema {
    const conn = connection();

    return new Schema(conn.kysely, conn.grammar.dialect);
}

/**
 * The test connection's Kysely, untyped, for SQL the models don't write.
 */
export function kysely() {
    return connection().kysely;
}

/**
 * Run one SQL statement written as text on the test connection.
 */
export async function run(statement: string): Promise<void> {
    await sql.raw(statement).execute(kysely());
}

/**
 * Tables a file makes for itself: `create` builds them once, after the shared schema; each test starts with them
 * empty and their ids restarted; they are dropped when the file is done.
 */
export function useOwnTables(tables: readonly string[], create: () => Promise<void>): void {
    beforeAll(async () => {
        for (const table of [...tables].reverse()) {
            await schema().dropIfExists(table);
        }

        await create();
    });

    beforeEach(async () => {
        for (const table of tables) {
            await emptyTable(table);
        }
    });

    afterAll(async () => {
        for (const table of [...tables].reverse()) {
            await schema().dropIfExists(table);
        }
    });
}

/**
 * Remove every row of a table and restart its ids.
 */
export async function emptyTable(table: string): Promise<void> {
    const name = sql.table(table);

    if (dialect === "postgres") {
        await sql`truncate ${name} restart identity`.execute(kysely());

        return;
    }

    if (dialect === "mysql" || dialect === "mssql") {
        await sql`truncate table ${name}`.execute(kysely());

        return;
    }

    await sql`delete from ${name}`.execute(kysely());
    await sql`delete from sqlite_sequence where name = ${table.split(".").pop()}`.execute(kysely()).catch(() => undefined);
}

/**
 * The names of some models (or rows), sorted.
 */
export function names(rows: readonly { name: string }[]): string[] {
    return rows.map((r) => r.name).sort();
}

/**
 * The titles of some posts, sorted.
 */
export function titles(rows: readonly { title: string }[]): string[] {
    return rows.map((r) => r.title).sort();
}

/**
 * Run `fn` with the process in another time zone, then put the zone back.
 */
export async function inTimeZone<T>(zone: string, fn: () => Promise<T>): Promise<T> {
    const before = process.env.TZ;
    process.env.TZ = zone;

    try {
        return await fn();
    } finally {
        if (before === undefined) {
            delete process.env.TZ;
        } else {
            process.env.TZ = before;
        }
    }
}

/**
 * A promise that resolves after `ms` milliseconds.
 */
export function sleep(ms: number): Promise<void> {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

const EVENTS: ModelEvent[] = [
    "retrieved",
    "creating",
    "created",
    "updating",
    "updated",
    "saving",
    "saved",
    "deleting",
    "deleted",
    "trashed",
    "restoring",
    "restored"
];

/**
 * Listen for every event of a model class and count how often each fires.
 */
export function recordEvents(Class: { [E in ModelEvent]?: unknown }): { count(event: ModelEvent): number } {
    const counts = new Map<ModelEvent, number>();

    for (const event of EVENTS) {
        const listen = Class[event] as ((fn: () => void) => void) | undefined;

        listen?.call(Class, () => {
            counts.set(event, (counts.get(event) ?? 0) + 1);
        });
    }

    return { count: (event) => counts.get(event) ?? 0 };
}
