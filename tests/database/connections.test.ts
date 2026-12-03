import { DatabaseSync } from "node:sqlite";
import { Kysely, sql, SqliteDialect } from "kysely";
import { describe, expect, it } from "vitest";
import {
    addConnection,
    column,
    connection,
    ConnectionTimeoutException,
    getDefaultConnection,
    Grammar,
    Model,
    NodeSqliteDatabase,
    setDefaultConnection,
    transaction,
    type ConnectionConfig,
    Collection
} from "folio-orm";
import { Connection, registerConnection } from "#src/database/connection";
import { connectionConfig, dialect, useDatabase } from "#tests/support/db";
import { User } from "#tests/support/models";

useDatabase();

/*
 * Connections made from settings: the pool's limits, timeouts, read replicas, which connection is the default, and
 * the grammar a connection's Kysely adapter gets.
 */

const server = dialect !== "sqlite";

/**
 * Wait until `done` holds (polling), or fail after two seconds.
 */
async function until(done: () => boolean): Promise<void> {
    const end = Date.now() + 2000;
    while (!done()) {
        if (Date.now() > end) throw new Error("timed out waiting");
        await new Promise((resolve) => setTimeout(resolve, 10));
    }
}

/**
 * Hold one connection of `name` in a transaction until the returned release() is called.
 */
async function hold(name: string): Promise<{ release(): Promise<void> }> {
    let free!: () => void;
    const held = new Promise<void>((resolve) => (free = resolve));
    const running = transaction(
        async () => {
            await sql`select 1`.execute(connection(name).current());
            await held;
        },
        { connection: name }
    );
    await until(() => connection(name).stats()[0]!.inUse === 1);
    return {
        release: async () => {
            free();
            await running;
        }
    };
}

/**
 * The test connection's settings with other pool settings, under another name.
 */
function withPool(name: string, pool: object, extra: object = {}): void {
    addConnection({ ...connectionConfig(), ...extra, pool } as ConnectionConfig, name);
}

describe("connection settings", () => {
    it("reports how busy the pool is", async () => {
        await User.query().count();
        expect(connection().stats()[0]).toMatchObject({ max: server ? 5 : 1, inUse: 0, waiting: 0 });
        expect(connection().stats()[0]!.open).toBeGreaterThanOrEqual(1);
    });

    it("refuses an unknown driver", () => {
        expect(() => addConnection({ driver: "oracle" } as never, "unknown")).toThrow(/Unknown database driver "oracle"/);
    });

    it.skipIf(!server)("fails a query that waits longer than acquireTimeout for a connection", async () => {
        withPool("tiny", { max: 1, acquireTimeout: 300 });
        const held = await hold("tiny");
        const started = Date.now();
        await expect(sql`select 1`.execute(connection("tiny").kysely)).rejects.toThrow(ConnectionTimeoutException);
        expect(Date.now() - started).toBeGreaterThanOrEqual(250);
        await held.release();
        await sql`select 1`.execute(connection("tiny").kysely);
        expect(connection("tiny").stats()[0]).toMatchObject({ inUse: 0, waiting: 0 });
    });

    it.skipIf(!server)("fails at once past queueLimit queries waiting", async () => {
        withPool("queued", { max: 1, queueLimit: 1, acquireTimeout: 5000 });
        const held = await hold("queued");
        const waiting = sql`select 1`.execute(connection("queued").kysely);
        await until(() => connection("queued").stats()[0]!.waiting === 1);
        await expect(sql`select 1`.execute(connection("queued").kysely)).rejects.toThrow(/already waiting for a connection to \[queued\]/);
        await held.release();
        await waiting;
    });

    it.skipIf(dialect !== "postgres")("stops a statement that runs past statementTimeout (Postgres)", async () => {
        withPool("slow", { max: 1 }, { statementTimeout: 100 });
        await expect(sql`select pg_sleep(1)`.execute(connection("slow").kysely)).rejects.toThrow(/statement timeout/);
    });

    it.skipIf(dialect !== "mysql")("sets max_execution_time from statementTimeout (MySQL)", async () => {
        withPool("slow", { max: 1 }, { statementTimeout: 100 });
        const { rows } = await sql<{ t: number }>`select @@session.max_execution_time as t`.execute(connection("slow").kysely);
        expect(Number(rows[0]!.t)).toBe(100);
    });

    it.skipIf(!server)("reads from a replica only for fromReplica()", async () => {
        withPool("replicated", { max: 2 }, { read: { ...connectionConfig(), pool: { max: 2 } } });
        class ReplicaUser extends Model.table("users") {
            static override connection = "replicated";
        }
        await ReplicaUser.query().get();
        // the replica was never used: its pool doesn't exist yet (SQL Server's exists from the start, with nothing open)
        expect(connection("replicated").stats()[1]!.open ?? 0).toBe(0);
        await ReplicaUser.query().fromReplica().get();
        expect(connection("replicated").stats()[1]!.open).toBeGreaterThanOrEqual(1);
    });
});

describe("read replicas", () => {
    /**
     * A SQLite database with one user and one post, named after the server it stands for.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- tables made by hand, untyped
    async function database(label: string): Promise<Kysely<any>> {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
        const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: new NodeSqliteDatabase(new DatabaseSync(":memory:")) }) });
        await sql`create table split_users (id integer primary key, name text not null)`.execute(kysely);
        await sql`create table split_posts (id integer primary key, split_user_id integer not null, title text not null)`.execute(kysely);
        await sql`insert into split_users (id, name) values (1, ${`${label} user`})`.execute(kysely);
        await sql`insert into split_posts (id, split_user_id, title) values (1, 1, ${`${label} post`})`.execute(kysely);
        return kysely;
    }

    class SplitPost extends Model.define("split_posts", { id: column.id(), split_user_id: column.integer(), title: column.string() }) {
        static override connection = "split";
    }

    class SplitUser extends Model.define("split_users", { id: column.id(), name: column.string() }) {
        static override connection = "split";

        declare posts: Collection<SplitPost>;

        /**
         * The user's posts.
         */
        relations() {
            return { posts: this.hasMany(() => SplitPost, "split_user_id") };
        }
    }

    it("reads from the main server, and from the replica (relations included) when asked; never in a transaction or a lock", async () => {
        registerConnection(new Connection("split", await database("main"), [await database("replica")]));

        expect((await SplitUser.query().first())!.name).toBe("main user");
        const fromReplica = (await SplitUser.query().fromReplica().with("posts").first())!;
        expect(fromReplica.name).toBe("replica user");
        expect(fromReplica.posts[0]!.title).toBe("replica post");
        expect((await SplitUser.query().fromReplica().with("posts").plain().first())!.posts[0]!.title).toBe("replica post");
        expect(await SplitUser.query().fromReplica().count()).toBe(1);

        await transaction(
            async () => {
                expect((await SplitUser.query().fromReplica().first())!.name).toBe("main user");
            },
            { connection: "split" }
        );
        expect((await SplitUser.query().fromReplica().lockForUpdate().first())!.name).toBe("main user");
        await connection("split").close();
    });
});

describe("ping", () => {
    /**
     * An in-memory SQLite database, standing in for a server.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- a stand-in server, untyped
    function standIn(): Kysely<any> {
        return new Kysely({ dialect: new SqliteDialect({ database: new NodeSqliteDatabase(new DatabaseSync(":memory:")) }) });
    }

    it("answers true while the database answers, and false once the connection is closed", async () => {
        expect(await connection().ping()).toBe(true);

        withPool("pinged", { max: 1 });
        const pinged = connection("pinged");

        expect(await pinged.ping()).toBe(true);

        await pinged.close();

        expect(await pinged.ping()).toBe(false);
    });

    it.skipIf(!server)("answers false for a database it can't reach", async () => {
        withPool("unreachable", { max: 1, acquireTimeout: 1000 }, { database: "folio_missing_db" });

        expect(await connection("unreachable").ping()).toBe(false);

        await connection("unreachable").close();
    });

    it("answers false when a read replica doesn't answer, though the main server does", async () => {
        const replica = standIn();
        const replicated = new Connection("pinged_replicas", standIn(), [standIn(), replica]);

        expect(await replicated.ping()).toBe(true);

        await replica.destroy();

        expect(await replicated.ping()).toBe(false);

        await replicated.close();
    });

    it.skipIf(!server)("runs outside the current transaction, so a transaction that failed doesn't make the server look down", async () => {
        let answered: boolean | undefined;

        await transaction(async () => {
            // on Postgres, a failed statement leaves the transaction refusing every query until it ends
            await sql`select * from folio_missing_table`.execute(connection().current()).catch(() => undefined);
            answered = await connection().ping();
        }).catch(() => undefined);

        expect(answered).toBe(true);
    });
});

describe("registering and closing connections", () => {
    it("registering a name again leaves the connection it replaced open, to be put back or closed", async () => {
        withPool("replaced", { max: 2 });
        const first = connection("replaced");

        withPool("replaced", { max: 2 });
        await sql`select 1`.execute(first.kysely);

        // put back, the first one works as before; the second is closed by hand
        const second = connection("replaced");
        registerConnection(first);
        await second.close();

        await sql`select 1`.execute(connection("replaced").kysely);
        await expect(sql`select 1`.execute(second.kysely)).rejects.toThrow();
    });

    it.skipIf(!server)("close() fails the queries waiting for a connection", async () => {
        withPool("closing", { max: 1, acquireTimeout: 5000 });
        const held = await hold("closing");
        const waiting = sql`select 1`.execute(connection("closing").kysely);

        await until(() => connection("closing").stats()[0]!.waiting === 1);
        // the pool ends once the transaction holding its connection gives it back
        const closing = connection("closing").close();

        await expect(waiting).rejects.toThrow(/closed/);
        await held.release().catch(() => undefined);
        await closing;
    });

    it.skipIf(!server)("a replica given as a URL takes none of the main server's address", async () => {
        const main = connectionConfig() as ConnectionConfig & Record<string, unknown>;
        const user = main.user
            ? `${encodeURIComponent(String(main.user))}${main.password ? `:${encodeURIComponent(String(main.password))}` : ""}@`
            : "";
        const scheme = dialect === "postgres" ? "postgres" : dialect === "mysql" ? "mysql" : "mssql";
        const database = process.env.DB_NAME ?? "folio_orm_test";

        // the main server's database doesn't exist: only the replica's settings can reach the database
        addConnection(
            { ...main, database: "folio_missing_db", read: { url: `${scheme}://${user}localhost/${database}` } } as ConnectionConfig,
            "url-replica"
        );

        const { rows } = await sql<{ one: number }>`select 1 as one`.execute(connection("url-replica").readers[0]!);

        expect(Number(rows[0]!.one)).toBe(1);
    });

    it.runIf(dialect === "mssql")("a SQL Server URL's database name is percent-decoded", async () => {
        const main = connectionConfig() as ConnectionConfig & Record<string, unknown>;
        const database = encodeURIComponent(process.env.DB_NAME ?? "folio_orm_test").replace(/_/g, "%5F");

        addConnection(
            { driver: "mssql", url: `mssql://sa:${encodeURIComponent(String(main.password))}@localhost/${database}`, ssl: false } as ConnectionConfig,
            "encoded"
        );

        const { rows } = await sql<{ name: string }>`select db_name() as name`.execute(connection("encoded").kysely);

        expect(rows[0]!.name).toBe(process.env.DB_NAME ?? "folio_orm_test");
    });
});

describe("the default connection", () => {
    it("setDefaultConnection() makes another registered connection the one models and connection() use", async () => {
        // the same database under another name (SQLite's in-memory database is only this connection's)
        addConnection(connection().kysely, "reports");
        await User.create({ name: "Anna", email: "anna@example.com" });

        expect(getDefaultConnection()).toBe("default");

        setDefaultConnection("reports");

        try {
            expect(getDefaultConnection()).toBe("reports");
            expect(connection().name).toBe("reports");
            expect(User.query().getConnection().name).toBe("reports");
            expect(await User.count()).toBe(1);
        } finally {
            setDefaultConnection("default");
        }

        expect(connection().name).toBe("default");
    });

    it("a default that names no registered connection is a loud error", () => {
        setDefaultConnection("missing");

        try {
            expect(() => connection()).toThrow(
                'Database connection [missing] not configured. Call addConnection({ driver: "postgres", url: … }) first.'
            );
            expect(() => connection("other")).toThrow(
                'Database connection [other] not configured. Call addConnection({ driver: "postgres", url: … }, "other") first.'
            );
        } finally {
            setDefaultConnection("default");
        }
    });
});

describe("Grammar.for", () => {
    it("names the database of the test connection's adapter", () => {
        expect(Grammar.for(connection().kysely.getExecutor().adapter).dialect).toBe(dialect);
    });

    it("knows an adapter of another class by its class name", () => {
        /** An adapter class of a Postgres driver that doesn't extend Kysely's. */
        class PGliteAdapter {}

        /** An adapter class of a MySQL driver that doesn't extend Kysely's. */
        class PlanetScaleMysqlAdapter {}

        /** An adapter class of a SQLite driver that doesn't extend Kysely's. */
        class LibsqlSqliteAdapter {}

        expect(Grammar.for(new PGliteAdapter() as never).dialect).toBe("postgres");
        expect(Grammar.for(new PlanetScaleMysqlAdapter() as never).dialect).toBe("mysql");
        expect(Grammar.for(new LibsqlSqliteAdapter() as never).dialect).toBe("sqlite");
    });

    it("refuses an adapter of a database it doesn't know, naming it and the ones folio supports", () => {
        /** An adapter class of a database folio doesn't write SQL for. */
        class OracleAdapter {}

        expect(() => Grammar.for(new OracleAdapter() as never)).toThrow(
            "folio doesn't know the database of the Kysely adapter [OracleAdapter]. It supports Postgres, MySQL, SQL Server and SQLite: " +
                "Kysely's PostgresAdapter, MysqlAdapter, MssqlAdapter and SqliteAdapter, or an adapter whose class name holds " +
                "postgres, pglite, mysql, mssql or sqlite."
        );
    });
});

describe("NodeSqliteDatabase", () => {
    /**
     * A Kysely over a new in-memory node:sqlite database with a few rows.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- tables made by hand, untyped
    async function memory(): Promise<Kysely<any>> {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
        const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: new NodeSqliteDatabase(new DatabaseSync(":memory:")) }) });
        await sql`create table notes (id integer primary key, body text, big integer)`.execute(kysely);
        await sql`insert into notes (id, body, big) values (1, 'one', 9007199254740993), (2, 'two', 2)`.execute(kysely);

        return kysely;
    }

    it("streams rows one at a time, each read as the other drivers give it", async () => {
        const kysely = await memory();
        const rows: unknown[] = [];

        try {
            for await (const row of kysely.selectFrom("notes").selectAll().orderBy("id").stream()) {
                rows.push(row);
            }
        } finally {
            await kysely.destroy();
        }

        expect(rows).toEqual([
            { id: 1, body: "one", big: "9007199254740993" },
            { id: 2, body: "two", big: 2 }
        ]);
    });

    it.runIf(dialect === "sqlite")("folio's SQLite connection folds every letter in lower() and upper(), not only ASCII", async () => {
        const { rows } = await sql<{ low: string; high: string }>`select lower('ÄRGER Ö') as low, upper('ärger ö') as high`.execute(
            connection().kysely
        );

        expect(rows).toEqual([{ low: "ärger ö", high: "ÄRGER Ö" }]);
    });

    it("binds undefined as NULL", async () => {
        const kysely = await memory();

        try {
            await sql`insert into notes (id, body) values (3, ${undefined})`.execute(kysely);

            const { rows } = await sql<{ body: unknown }>`select body from notes where id = 3`.execute(kysely);

            expect(rows).toEqual([{ body: null }]);
        } finally {
            await kysely.destroy();
        }
    });
});
