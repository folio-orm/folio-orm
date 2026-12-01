import { DatabaseSync } from "node:sqlite";
import { Kysely, sql, SqliteDialect } from "kysely";
import { describe, expect, it } from "vitest";
import { addConnection, connection, Connection, NodeSqliteDatabase, transaction, type ConnectionConfig } from "folio-orm";
import { registerConnection } from "#src/database/connection";
import { connectionConfig, dialect, useDatabase } from "#tests/support/db";
import { User } from "#tests/support/models";

useDatabase();

/*
 * Where a connection's reads go: reader() gives the main server's query builder when there are no read replicas, the
 * replicas in turn when there are, and the transaction inside transaction(), on the main server.
 */

/**
 * An in-memory SQLite database with one row naming it, standing in for a server.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a table made by hand, untyped
async function server(label: string): Promise<Kysely<any>> {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
    const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: new NodeSqliteDatabase(new DatabaseSync(":memory:")) }) });

    await sql`create table servers (label text not null)`.execute(kysely);
    await sql`insert into servers (label) values (${label})`.execute(kysely);

    return kysely;
}

/**
 * The label of the server a query builder reads from.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the stand-in servers are untyped
async function labelOf(kysely: Kysely<any>): Promise<string> {
    const { rows } = await sql<{ label: string }>`select label from servers`.execute(kysely);

    return rows[0]!.label;
}

describe("without read replicas", () => {
    it("reader() is the main server's query builder, every time", async () => {
        const conn = connection();

        expect(conn.readers).toEqual([]);
        expect(conn.stats()).toHaveLength(1);
        expect(conn.reader()).toBe(conn.kysely);
        expect(conn.reader()).toBe(conn.kysely);

        const { rows } = await sql<{ one: number }>`select 1 as one`.execute(conn.reader());

        expect(Number(rows[0]!.one)).toBe(1);
    });

    it("fromReplica() reads from the main server", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });

        expect((await User.query().fromReplica().pluck("name")).all()).toEqual(["Anna"]);
    });
});

describe("with read replicas", () => {
    it("reader() gives the replicas in turn, never the main server", async () => {
        const conn = new Connection("rw_turns", await server("main"), [await server("replica 1"), await server("replica 2")]);

        const labels: string[] = [];

        for (let i = 0; i < 5; i++) {
            labels.push(await labelOf(conn.reader()));
        }

        expect(labels).toEqual(["replica 1", "replica 2", "replica 1", "replica 2", "replica 1"]);
        expect(await labelOf(conn.kysely)).toBe("main");
        expect(await labelOf(conn.current())).toBe("main");

        await conn.close();
    });

    it("inside transaction(), reader() is the transaction on the main server; after it, the replicas again", async () => {
        const conn = registerConnection(new Connection("rw_transaction", await server("main"), [await server("replica")]));

        const inside = await transaction(
            async () => {
                const reader = conn.reader();

                expect(reader).toBe(conn.current());
                expect(reader).not.toBe(conn.kysely);

                await sql`insert into servers (label) values ('written in the transaction')`.execute(conn.current());

                const { rows } = await sql<{ label: string }>`select label from servers order by label`.execute(reader);

                return rows.map((row) => row.label);
            },
            { connection: "rw_transaction" }
        );

        expect(inside).toEqual(["main", "written in the transaction"]);
        expect(await labelOf(conn.reader())).toBe("replica");
    });

    it("inside transaction() on the test connection, reader() reads what the transaction wrote", async () => {
        const count = await transaction(async () => {
            await User.create({ name: "Bella", email: "bella@example.com" });

            expect(connection().reader()).toBe(connection().current());

            const { rows } = await sql<{ n: number | string }>`select count(*) as n from users`.execute(connection().reader());

            return Number(rows[0]!.n);
        });

        expect(count).toBe(1);
        expect(connection().reader()).toBe(connection().kysely);
    });

    it.skipIf(dialect === "sqlite")("made from read settings: a pool per replica, given out in turn", async () => {
        const one = addConnection({ ...connectionConfig(), read: { pool: { max: 2 } } } as ConnectionConfig, "rw_one_replica");
        const two = addConnection(
            { ...connectionConfig(), read: [{ pool: { max: 2 } }, { pool: { max: 2 } }] } as ConnectionConfig,
            "rw_two_replicas"
        );

        expect(one.readers).toHaveLength(1);
        expect(one.reader()).toBe(one.readers[0]);
        expect(one.reader()).not.toBe(one.kysely);

        expect(two.readers).toHaveLength(2);
        expect(two.stats()).toHaveLength(3);
        const handed = [two.reader(), two.reader(), two.reader()];

        expect(handed[0]).toBe(two.readers[0]);
        expect(handed[1]).toBe(two.readers[1]);
        expect(handed[2]).toBe(two.readers[0]);

        for (const reader of two.readers) {
            const { rows } = await sql<{ one: number }>`select 1 as one`.execute(reader);

            expect(Number(rows[0]!.one)).toBe(1);
        }
    });
});
