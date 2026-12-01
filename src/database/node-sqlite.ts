import type { SqliteDatabase, SqliteStatement } from "kysely";
import { databaseText } from "#src/database/precise-date";

/*
 * Kysely's SqliteDialect over Node's built-in `node:sqlite` (Node 22.13+), so SQLite needs no native module:
 *
 *   import { DatabaseSync } from "node:sqlite";
 *   new Kysely<DB>({ dialect: new SqliteDialect({ database: new NodeSqliteDatabase(new DatabaseSync("app.db")) }) });
 */

/** The parts of `node:sqlite`'s DatabaseSync this adapter uses. */
type DatabaseSyncLike = {
    prepare(sql: string): StatementSyncLike;
    close(): void;
};

type StatementSyncLike = {
    all(...params: unknown[]): unknown[];
    run(...params: unknown[]): { changes: number | bigint; lastInsertRowid: number | bigint };
    iterate(...params: unknown[]): IterableIterator<unknown>;
    columns(): unknown[];
    setReadBigInts?(enabled: boolean): void;
};

export class NodeSqliteDatabase implements SqliteDatabase {
    /**
     * Wrap an open `node:sqlite` database.
     */
    constructor(database: DatabaseSyncLike) {
        this.database = database;
    }

    readonly database: DatabaseSyncLike;

    /**
     * Prepare a statement the way Kysely's SQLite driver expects one.
     */
    prepare(sql: string): SqliteStatement {
        const statement = this.database.prepare(sql);
        const bind = (params: ReadonlyArray<unknown>) => params.map(toSqlite);
        const reader = statement.columns().length > 0;

        // integers are read as BigInts, then numbers while a number holds them exactly and text past 2^53 (as pg gives
        // int8): node:sqlite would throw on a row with an integer past 2^53, so it couldn't be read at all
        if (reader) {
            statement.setReadBigInts?.(true);
        }

        return {
            reader,
            all: (params) => statement.all(...bind(params)).map(readRow),
            run: (params) => statement.run(...bind(params)),
            iterate: (params) => mapRows(statement.iterate(...bind(params)))
        };
    }

    /**
     * Close the database.
     */
    close(): void {
        this.database.close();
    }
}

/**
 * A row with its values as the other databases' drivers give them: each BigInt a number while it's exact and its text
 * past 2^53, and each blob a Buffer (node:sqlite gives a plain Uint8Array).
 */
function readRow(row: unknown): unknown {
    if (!row || typeof row !== "object") {
        return row;
    }

    for (const [key, value] of Object.entries(row)) {
        if (typeof value === "bigint") {
            const exact = value <= BigInt(Number.MAX_SAFE_INTEGER) && value >= BigInt(Number.MIN_SAFE_INTEGER);

            (row as Record<string, unknown>)[key] = exact ? Number(value) : value.toString();
        }

        // the same bytes, without a copy
        if (value instanceof Uint8Array && !Buffer.isBuffer(value)) {
            (row as Record<string, unknown>)[key] = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
        }
    }

    return row;
}

/**
 * Rows of an iterator, each through readRow.
 */
function* mapRows(rows: IterableIterator<unknown>): IterableIterator<unknown> {
    for (const row of rows) {
        yield readRow(row);
    }
}

/**
 * A parameter as node:sqlite binds it: booleans as 1 / 0 and whole numbers as integers, dates as SQLite's own UTC text,
 * undefined as NULL.
 */
function toSqlite(value: unknown): unknown {
    if (typeof value === "boolean") {
        return value ? 1n : 0n;
    }

    // node:sqlite binds every number as REAL: a whole number goes as an INTEGER, so `amount + 2` stays exact past 2^53
    // and a text column stores "7", not "7.0"
    if (typeof value === "number" && Number.isSafeInteger(value)) {
        return BigInt(value);
    }

    if (value instanceof Date) {
        return sqliteDateTime(value);
    }

    // node:sqlite would cut the text at a null byte and store the rest quietly
    if (typeof value === "string" && value.includes("\u0000")) {
        throw new Error(
            "SQLite can't store text with a null byte (\\u0000): it would cut the text there. Remove the null byte, or store the value as binary data."
        );
    }

    if (value === undefined) {
        return null;
    }

    return value;
}

/**
 * A Date as SQLite writes times itself (CURRENT_TIMESTAMP, datetime()): `2026-11-26 10:00:00` in UTC, and its
 * milliseconds only when it has some. Text in one form sorts and compares the way the instants do.
 */
export function sqliteDateTime(date: Date): string {
    // a Date read finer than a millisecond goes back as the text it was read from
    const own = databaseText(date);

    if (own !== null) {
        return own;
    }

    const text = date.toISOString().replace("T", " ").replace("Z", "");

    return text.endsWith(".000") ? text.slice(0, -4) : text;
}
