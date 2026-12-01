import { spawn } from "node:child_process";
import { mkdtemp, rm } from "node:fs/promises";
import { DatabaseSync } from "node:sqlite";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Kysely, SqliteDialect } from "kysely";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
    addConnection,
    column,
    connection,
    ConnectionTimeoutException,
    db,
    Model,
    NodeSqliteDatabase,
    outsideTransaction,
    Schema,
    sql,
    transaction,
    type ConnectionConfig,
    Collection
} from "folio-orm";
import { Connection, registerConnection } from "#src/database/connection";
import { connectionConfig, dialect, useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";
import { sleep } from "#tests/support/helpers";

useDatabase();

/*
 * Connections and pools on each database: a pool after acquire timeouts and while it closes, a pool of one connection,
 * connections the server ends, processes that exit once their connections close, per-connection settings, connection
 * URLs and replicas, related models on another connection, SQLite files shared by two connections, and several queries
 * at once on one transaction's connection. SQLite has one in-process connection, so many of these are for the servers.
 */

const servers = dialect !== "sqlite";

/** The test database's name. */
const database = process.env.DB_NAME ?? "folio_orm_test";

const temporary: string[] = [];

afterAll(async () => {
    for (const dir of temporary) {
        await rm(dir, { recursive: true, force: true });
    }
});

/**
 * Register a connection to the test database under another name, with some settings changed.
 */
function addTestConnection(name: string, settings: Record<string, unknown> = {}): void {
    addConnection({ ...connectionConfig(), ...settings } as ConnectionConfig, name);
}

/**
 * What a promise gives, or "timeout" when it takes longer than `ms` milliseconds.
 */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clock = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
    });

    try {
        return await Promise.race([promise, clock]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * A promise to wait on and the function that resolves it, for code that must wait until another task reached a point.
 */
function signal(): { reached: Promise<void>; reach: () => void } {
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => {
        reach = resolve;
    });

    return { reached, reach };
}

/**
 * A promise that rejects after `ms` milliseconds, to tell a hang from a slow answer.
 */
function hangsFor(ms: number): Promise<never> {
    return new Promise((_, reject) => setTimeout(() => reject(new Error(`still waiting after ${ms} ms`)), ms));
}

/**
 * Wait until `done` holds (polling), or fail after five seconds.
 */
async function until(done: () => boolean): Promise<void> {
    const end = Date.now() + 5000;

    while (!done()) {
        if (Date.now() > end) {
            throw new Error("timed out waiting");
        }

        await sleep(10);
    }
}

/**
 * Run a query: "ok", or "error" when it fails.
 */
async function attempt(fn: () => Promise<unknown>): Promise<"ok" | "error"> {
    return Promise.resolve()
        .then(fn)
        .then(
            () => "ok" as const,
            () => "error" as const
        );
}

/**
 * The server's id for the session a connection's next query runs on (Postgres pid, MySQL connection id, SQL Server
 * spid): the current transaction's, inside one.
 */
async function sessionId(name: string): Promise<number> {
    const text =
        dialect === "postgres" ? "select pg_backend_pid() as id" : dialect === "mysql" ? "select connection_id() as id" : "select @@spid as id";
    const { rows } = await sql<{ id: number }>`${sql.raw(text)}`.execute(db(name));

    return Number(rows[0]!.id);
}

/**
 * End a server session from the default connection, the way an admin or a failover would.
 */
async function killSession(id: number): Promise<void> {
    if (dialect === "postgres") {
        await sql`select pg_terminate_backend(${id})`.execute(db());
    } else {
        await sql.raw(`kill ${Math.trunc(id)}`).execute(db());
    }
}

/**
 * Run a script in a new Node process that imports folio-orm from source: its exit code and output, or "hung" when it
 * is still running after `ms` milliseconds.
 */
function runNode(script: string, ms: number): Promise<{ code: number | "hung"; out: string }> {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ["--conditions=folio-orm-source", "--no-warnings", "--input-type=module", "-e", script], {
            cwd: process.cwd(),
            env: { ...process.env },
            stdio: ["ignore", "pipe", "pipe"]
        });
        let out = "";

        child.stdout.on("data", (chunk) => (out += String(chunk)));
        child.stderr.on("data", (chunk) => (out += String(chunk)));

        const timer = setTimeout(() => {
            child.kill("SIGKILL");
            resolve({ code: "hung", out });
        }, ms);

        child.on("close", (code) => {
            clearTimeout(timer);
            resolve({ code: code ?? -1, out });
        });
    });
}

describe("pools", () => {
    class SmallUser extends Model.table("users") {
        static override connection = "small";

        declare posts: Collection<SmallPost>;

        /**
         * The user's posts.
         */
        relations() {
            return { posts: this.hasMany(() => SmallPost, "user_id") };
        }
    }

    class SmallPost extends Model.table("posts") {
        static override connection = "small";
    }

    /**
     * A query that holds its connection for half a second.
     */
    function slowQuery(name: string) {
        const kysely = connection(name).kysely;

        if (dialect === "postgres") {
            return sql`select pg_sleep(0.5)`.execute(kysely);
        }

        if (dialect === "mysql") {
            return sql`select sleep(0.5)`.execute(kysely);
        }

        return sql`waitfor delay '00:00:00.500'`.execute(kysely);
    }

    it.runIf(servers)("after some queries time out waiting, the next eager query works and the pool is idle", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "P" });
        addTestConnection("small", { pool: { max: 2, acquireTimeout: 200 } });

        try {
            const results = await Promise.allSettled(Array.from({ length: 10 }, () => slowQuery("small")));
            expect(results.filter((r) => r.status === "rejected").length).toBeGreaterThan(0);

            const users = await SmallUser.with("posts").get();
            expect(users.map((u) => u.posts.length)).toEqual([1]);

            // a connection that came after its query gave up goes straight back
            await until(() => connection("small").stats()[0]!.inUse === 0);
            expect(connection("small").stats()[0]).toMatchObject({ inUse: 0, waiting: 0 });
        } finally {
            await connection("small").close();
        }
    });

    it.runIf(servers)("closing a pool while queries wait for a connection finishes, and every waiting query settles", async () => {
        addTestConnection("busy", { pool: { max: 1, acquireTimeout: 0 } });
        const freed = signal();

        const holding = transaction(
            async () => {
                await sql`select 1`.execute(connection("busy").current());
                await freed.reached;
            },
            { connection: "busy" }
        ).catch(() => undefined);

        await until(() => connection("busy").stats()[0]!.inUse === 1);

        const pending = Array.from({ length: 20 }, () =>
            User.on("busy")
                .count()
                .catch((err: unknown) => err)
        );

        await until(() => connection("busy").stats()[0]!.waiting === 20);

        const closing = connection("busy").close();
        freed.reach();
        await holding;

        expect(
            await within(
                5_000,
                closing.then(() => "closed")
            )
        ).toBe("closed");
        expect(
            await within(
                5_000,
                Promise.all(pending).then(() => "settled")
            )
        ).toBe("settled");
    });

    // a second SQLite ":memory:" connection is another, empty database
    it.runIf(servers)("closing a connection resolves with an open cursor on it", async () => {
        addTestConnection("closing");
        await User.create({ name: "Anna", email: "anna@example.com" });
        await User.create({ name: "Bella", email: "bella@example.com" });

        const iterator = User.on("closing").cursor()[Symbol.asyncIterator]();
        await iterator.next();

        expect(
            await within(
                5000,
                connection("closing")
                    .close()
                    .then(() => "closed")
            )
        ).toBe("closed");
    });

    // registering a name again leaves the replaced connection open (code may still hold it, to put it back), so a
    // connection made again closes the old one first
    it.runIf(dialect === "postgres")("a connection name registered again after closing the old one leaves no pool behind", async () => {
        /** The sessions the replaced connections left open. */
        const count = async () => {
            const result = await sql<{
                n: number;
            }>`select count(*)::int as n from pg_stat_activity where application_name = 'folio-replaced'`.execute(db());

            return result.rows[0]!.n;
        };

        for (let i = 0; i < 3; i++) {
            if (i > 0) {
                await connection("replaced").close();
            }

            addTestConnection("replaced", { applicationName: "folio-replaced" });
            await sql`select 1`.execute(db("replaced"));
        }

        await sleep(300);

        try {
            expect(await count()).toBeLessThanOrEqual(1);
        } finally {
            await connection("replaced").close();
        }
    });
});

describe("a pool of one connection", () => {
    it.runIf(servers)("outsideTransaction() inside a transaction fails after acquireTimeout instead of hanging", async () => {
        addTestConnection("one", { pool: { max: 1, acquireTimeout: 2000 } });

        try {
            const work = transaction(
                async () => {
                    await db("one").selectFrom("users").select("id").execute();
                    await outsideTransaction(() => db("one").selectFrom("users").select("id").execute(), "one");
                },
                { connection: "one" }
            );

            await expect(Promise.race([work, hangsFor(8000)])).rejects.toBeInstanceOf(ConnectionTimeoutException);
        } finally {
            await connection("one").close();
        }
    });

    it.runIf(dialect === "sqlite")("SQLite: outsideTransaction() inside a transaction fails at once instead of hanging", async () => {
        // a connection of its own, so a hang here can't hold the main one
        addConnection({ driver: "sqlite", filename: ":memory:" }, "lite");

        const work = transaction(
            async () => {
                await sql`select 1`.execute(db("lite"));
                await outsideTransaction(() => sql`select 1`.execute(db("lite")), "lite");
            },
            { connection: "lite" }
        );

        await expect(Promise.race([work, hangsFor(3000)])).rejects.toThrow(/needs a second connection/);
    });

    it.runIf(servers)("loading a relation while a cursor streams finishes or fails fast", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "a" });
        addTestConnection("one", { pool: { max: 1, acquireTimeout: 1000 } });

        try {
            const outcome = await within(
                5000,
                (async () => {
                    for await (const user of User.on("one").cursor()) {
                        await user.load("posts");
                    }

                    return "done";
                })().catch((err: unknown) => (err instanceof ConnectionTimeoutException ? "error" : String(err)))
            );

            expect(["done", "error"]).toContain(outcome);
        } finally {
            await connection("one").close();
        }
    });
});

describe.runIf(servers)("connections the server ends", () => {
    it("an idle pooled connection killed by the server is replaced; the next query works and nothing crashes", async () => {
        const uncaught: string[] = [];
        /** Write down an error nothing caught. */
        const collect = (err: Error) => void uncaught.push(err.message);
        process.on("uncaughtException", collect);
        addTestConnection("victim", { pool: { max: 1, acquireTimeout: 3_000 } });

        try {
            await User.create({ name: "Anna", email: "anna@example.com" });
            await killSession(await sessionId("victim"));
            await sleep(300);

            const outcome = await within(
                10_000,
                User.on("victim")
                    .count()
                    .catch((err: Error) => `first query failed: ${err.message}`)
            );

            // one failed query is acceptable (the driver learns of the drop then); after it, the pool must work
            const next = await within(10_000, User.on("victim").count());

            expect([outcome === 1 || String(outcome).startsWith("first query failed"), next]).toEqual([true, 1]);
            expect(uncaught).toEqual([]);
        } finally {
            process.off("uncaughtException", collect);
            await connection("victim").close();
        }
    });

    it("a process whose idle connection the server ends stays up, and the next query opens a new connection", async () => {
        const id =
            dialect === "postgres" ? "select pg_backend_pid() as id" : dialect === "mysql" ? "select connection_id() as id" : "select @@spid as id";
        const kill = dialect === "postgres" ? "select pg_terminate_backend(ID)" : "kill ID";

        // in a child process: an unhandled 'error' event from the pool would end the process, not this test run
        const script = `
            import { addConnection, closeConnections, db, sql } from "folio-orm";
            const config = ${JSON.stringify(connectionConfig())};
            addConnection({ ...config, pool: { max: 1 } }, "victim");
            addConnection(config, "killer");
            const { rows } = await sql.raw(${JSON.stringify(id)}).execute(db("victim"));
            await sql.raw(${JSON.stringify(kill)}.replace("ID", String(rows[0].id))).execute(db("killer"));
            await new Promise((resolve) => setTimeout(resolve, 500));
            // SQL Server may give the new session the same id, so only check that the query ran
            const again = await sql.raw(${JSON.stringify(id)}).execute(db("victim"));
            console.log("alive", again.rows.length === 1);
            await closeConnections();
        `;

        const { code, out } = await runNode(script, 20_000);

        expect(out).toContain("alive true");
        expect(code).toBe(0);
    });

    it("a transaction whose connection the server ends rejects within seconds, keeps nothing, and the pool's next query works", async () => {
        addTestConnection("victim", { pool: { max: 1, acquireTimeout: 3_000 } });

        try {
            const run = transaction(
                async () => {
                    await Country.on("victim").create({ name: "Dropped", code: "DR" });
                    await killSession(await sessionId("victim"));
                    await sleep(200);
                    await Country.on("victim").count();
                },
                { connection: "victim" }
            ).then(
                () => "committed",
                () => "rejected"
            );

            expect(await within(15_000, run)).toBe("rejected");
            expect(await Country.where("code", "DR").count()).toBe(0);
            expect(await attempt(() => sql`select 1 as one`.execute(db("victim")))).toBe("ok");
        } finally {
            await connection("victim").close();
        }
    });
});

describe("closing connections lets the process exit", () => {
    it("a process with a read replica that closes its connections exits by itself", async () => {
        const config = { ...connectionConfig(), ...(servers ? { read: [{}] } : {}) };
        const script = `
            import { addConnection, closeConnections, connection, sql } from "folio-orm";
            addConnection(${JSON.stringify(config)});
            await sql\`select 1 as one\`.execute(connection().kysely);
            for (const reader of connection().readers) {
                await sql\`select 1 as one\`.execute(reader);
            }
            await closeConnections();
        `;

        expect((await runNode(script, 8000)).code).toBe(0);
    });

    it("a process that runs the migrate command and closes its connections exits by itself", async () => {
        const config = { ...connectionConfig(), ...(servers ? { read: [{}] } : {}) };
        const script = `
            import { mkdtempSync, rmSync } from "node:fs";
            import { tmpdir } from "node:os";
            import { join } from "node:path";
            import { addConnection, closeConnections, runCommand } from "folio-orm";
            addConnection(${JSON.stringify(config)});
            const directory = mkdtempSync(join(tmpdir(), "folio-exit-"));
            await runCommand(["migrate"], { migrations: { directory, table: "exit_migrations" } }, () => undefined);
            await closeConnections();
            rmSync(directory, { recursive: true, force: true });
        `;

        try {
            expect((await runNode(script, 8000)).code).toBe(0);
        } finally {
            if (servers) {
                await new Schema(connection().kysely, dialect).dropIfExists("exit_migrations");
            }
        }
    });
});

describe("connection settings", () => {
    it.runIf(servers)("a statement that runs past statementTimeout fails, and the connection works afterwards", async () => {
        addTestConnection("short", { statementTimeout: 200 });

        try {
            const slow =
                dialect === "postgres"
                    ? sql`select pg_sleep(2)`
                    : dialect === "mysql"
                      ? sql`select count(*) from information_schema.columns a, information_schema.columns b, information_schema.columns c`
                      : sql`waitfor delay '00:00:02'`;
            const started = Date.now();

            expect(await attempt(() => slow.execute(db("short")))).toBe("error");
            expect(Date.now() - started).toBeLessThan(1500);
            expect(await attempt(() => sql`select 1 as one`.execute(db("short")))).toBe("ok");
        } finally {
            await connection("short").close();
        }
    });

    it.runIf(dialect === "postgres")("pg's own type parsers are left as they were: numeric is still text for other pg clients", async () => {
        await User.query().count();
        const pg = (await import("pg")).default;
        const client = new pg.Client({ database: process.env.DB_NAME ?? "folio_orm_test" });
        await client.connect();

        try {
            const result = await client.query("select 1.5::numeric as n, 9007199254740993::bigint as b");

            expect(typeof result.rows[0].n).toBe("string");
            expect(result.rows[0].b).toBe("9007199254740993");
        } finally {
            await client.end();
        }
    });

    it.runIf(dialect === "mysql")("two MySQL connections with different time zones each convert with their own", async () => {
        addTestConnection("plus_one", { timezone: "+01:00" });

        try {
            const when = new Date("2026-06-01T12:00:00Z");
            await User.on("plus_one").create({ name: "Anna", email: "anna@example.com", born_on: null });
            await sql`update users set deleted_at = ${when} where email = 'anna@example.com'`.execute(db("plus_one"));

            const text = await sql<{ t: string }>`select cast(deleted_at as char) as t from users`.execute(db());
            expect(text.rows[0]!.t).toMatch(/^2026-06-01 13:00:00/);

            const read = await User.on("plus_one").withTrashed().firstOrFail();
            expect(read.deleted_at!.getTime()).toBe(when.getTime());
        } finally {
            await connection("plus_one").close();
        }
    });
});

describe.runIf(servers)("connection URLs", () => {
    /**
     * A URL for the test database on this host, with the database name and password percent-encoded.
     */
    function url(host: string): string {
        const name = database.replace(/_/g, "%5F");

        if (dialect === "postgres") {
            return `postgres://${host}:5432/${name}`;
        }

        if (dialect === "mysql") {
            return `mysql://root@${host}:3306/${name}`;
        }

        const password = (process.env.MSSQL_PASSWORD ?? "Folio-test-Passw0rd").replace(/-/g, "%2D");

        return `mssql://sa:${password}@${host}:1433/${name}`;
    }

    /**
     * The database the server reports for a query on this Kysely.
     */
    async function databaseOn(kysely: Kysely<unknown>): Promise<string> {
        const text =
            dialect === "postgres" ? "select current_database() as db" : dialect === "mysql" ? "select database() as db" : "select db_name() as db";
        const { rows } = await sql<{ db: string }>`${sql.raw(text)}`.execute(kysely);

        return rows[0]!.db;
    }

    /**
     * The database a connection made from this URL is on.
     */
    async function databaseOf(address: string, name: string): Promise<string> {
        const extra = dialect === "mssql" ? { ssl: false } : {};
        addConnection({ driver: dialect, url: address, pool: { max: 1, acquireTimeout: 5_000 }, ...extra } as ConnectionConfig, name);

        return databaseOn(connection(name).kysely);
    }

    it("a percent-encoded database name and password connect to the right database", async () => {
        expect(await databaseOf(url("127.0.0.1"), "encoded")).toBe(database);
    });

    // the local MySQL server doesn't listen on ::1
    it.skipIf(dialect === "mysql")("an IPv6 host in brackets connects", async () => {
        expect(await databaseOf(url("[::1]"), "ipv6")).toBe(database);
    });

    it("a replica given as a URL connects to the URL's database, not the primary's", async () => {
        const other = dialect === "postgres" ? "postgres" : dialect === "mysql" ? "mysql" : "master";
        const base = connectionConfig() as { user?: string; password?: string };

        // the login the main connection uses: its own, or the PGUSER and PGPASSWORD the Postgres driver reads
        const user = base.user ?? process.env.PGUSER ?? process.env.USER ?? "postgres";
        const password = base.password ?? process.env.PGPASSWORD;
        const auth = password ? `${encodeURIComponent(user)}:${encodeURIComponent(password)}` : encodeURIComponent(user);
        addTestConnection("replica_url", { read: [{ url: `${dialect}://${auth}@127.0.0.1/${other}` }] });

        expect(await databaseOn(connection("replica_url").reader())).toBe(other);
        expect(await databaseOn(connection("replica_url").kysely)).toBe(database);
    });
});

describe("reads that feed a write stay on the main server", () => {
    /**
     * A SQLite database with one person, named after the server it stands for, and an empty archive.
     */
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- tables made by hand, untyped
    async function split(label: string): Promise<Kysely<any>> {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- as above
        const kysely = new Kysely<any>({ dialect: new SqliteDialect({ database: new NodeSqliteDatabase(new DatabaseSync(":memory:")) }) });
        await sql`create table people (id integer primary key, name text not null, status text)`.execute(kysely);
        await sql`create table archived_people (id integer primary key, name text not null)`.execute(kysely);
        await sql`insert into people (id, name) values (1, ${`${label} person`})`.execute(kysely);

        return kysely;
    }

    class Person extends Model.define("people", { id: column.id(), name: column.string(), status: column.string().nullable() }) {
        static override timestamps = false;
        static override connection = "split";
    }

    class ArchivedPerson extends Model.define("archived_people", { id: column.id(), name: column.string() }) {
        static override timestamps = false;
        static override connection = "split";
    }

    it("insertUsing, a write's subquery and a transaction read on the main server", async () => {
        registerConnection(new Connection("split", await split("main"), [await split("replica")]));

        // the replica is there: a plain fromReplica() read uses it
        expect((await Person.query().fromReplica().firstOrFail()).name).toBe("replica person");

        await ArchivedPerson.query().insertUsing(["name"], Person.query().select("name").fromReplica());
        expect((await ArchivedPerson.query().pluck("name")).all()).toEqual(["main person"]);

        expect(await Person.whereIn("id", Person.query().select("id").fromReplica()).update({ status: "x" })).toBe(1);

        await transaction(
            async () => {
                expect((await Person.query().fromReplica().firstOrFail()).name).toBe("main person");
            },
            { connection: "split" }
        );
    });
});

describe("a related model on another connection", () => {
    class AuditEntry extends Model.define("audit_entries", {
        id: column.id(),
        user_id: column.integer().fillable(),
        message: column.string().fillable()
    }) {
        static override connection = "audit";
    }

    /** Users over the users table with a hasMany on the audit connection. */
    class AuditedUser extends Model.table("users") {
        declare auditEntries: Collection<AuditEntry>;

        /**
         * The user's audit entries, kept on another connection.
         */
        relations() {
            return { auditEntries: this.hasMany(() => AuditEntry, "user_id") };
        }
    }

    /**
     * The schema builder of the audit connection.
     */
    function auditSchema(): Schema {
        const conn = connection("audit");

        return new Schema(conn.kysely, conn.grammar.dialect);
    }

    beforeAll(async () => {
        // the audit connection: its own in-memory database on SQLite, the same database elsewhere
        addConnection(connectionConfig(), "audit");
        await auditSchema().dropIfExists("audit_entries");
        await auditSchema().create("audit_entries", (t) => {
            t.id();
            t.integer("user_id");
            t.string("message");
        });
    });

    beforeEach(async () => {
        await db("audit")
            .deleteFrom("audit_entries" as never)
            .execute();
    });

    afterAll(async () => {
        await auditSchema().dropIfExists("audit_entries");
    });

    it("a relation create writes through the related model's connection, outside the default transaction", async () => {
        const anna = await AuditedUser.findOrFail((await User.create({ name: "Anna", email: "anna@example.com" })).id);
        await anna.related("auditEntries").create({ message: "x" });

        await transaction(async () => {
            await anna.related("auditEntries").create({ message: "y" });
            throw new Error("roll back the default connection");
        }).catch(() => undefined);

        // the audit write isn't part of the default connection's transaction
        expect(await AuditEntry.where("message", "y").count()).toBe(1);

        const rows = await db("audit")
            .selectFrom("audit_entries" as never)
            .selectAll()
            .execute();
        expect(rows.length).toBe(2);
    });

    it("an eager load reads the related model from its own connection", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await AuditEntry.create({ user_id: anna.id, message: "x" });

        const loaded = await AuditedUser.with("auditEntries").findOrFail(anna.id);

        expect(loaded.auditEntries.map((e) => e.message)).toEqual(["x"]);
    });

    it("whereHas across connections works on one database, or fails clearly on two", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await AuditEntry.create({ user_id: anna.id, message: "x" });

        const found = await AuditedUser.whereHas("auditEntries")
            .count()
            .catch((err: Error) => err);

        if (dialect === "sqlite") {
            expect(found).toBeInstanceOf(Error);
        } else {
            expect(found).toBe(1);
        }
    });
});

// node:sqlite waits for a locked file synchronously, so a connection in the same process can't finish its transaction
// meanwhile: the write waits busyTimeout, then fails. Another process holding the file is waited for.
describe.runIf(dialect === "sqlite")("SQLite files with two connections", () => {
    it("a write waits busyTimeout for another connection's transaction, then fails with 'database is locked'; once it commits, the write goes through", async () => {
        const dir = await mkdtemp(join(tmpdir(), "folio-sqlite-"));
        temporary.push(dir);
        const file = join(dir, "shared.db");
        addConnection({ driver: "sqlite", filename: file }, "file_a");
        addConnection({ driver: "sqlite", filename: file, busyTimeout: 200 }, "file_b");
        await sql`create table counters (id integer primary key, n integer not null)`.execute(db("file_a"));
        await sql`insert into counters (id, n) values (1, 0)`.execute(db("file_a"));

        const locked = signal();
        const freed = signal();
        const holding = transaction(
            async () => {
                await sql`update counters set n = 1`.execute(db("file_a"));
                locked.reach();
                await freed.reached;
            },
            { connection: "file_a" }
        );

        await locked.reached;

        const started = Date.now();
        await expect(sql`update counters set n = 2`.execute(db("file_b"))).rejects.toThrow(/database is locked/);
        expect(Date.now() - started).toBeGreaterThanOrEqual(150);

        freed.reach();
        await holding;
        await sql`update counters set n = 2`.execute(db("file_b"));

        const row = await sql<{ n: number }>`select n from counters`.execute(db("file_b"));
        expect(row.rows[0]!.n).toBe(2);
    });
});

describe("several queries at once on one transaction's connection", () => {
    it("Promise.all of eager loads, counts and a paginate inside a transaction", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "a" });

        const results = await transaction(() =>
            Promise.all([User.with("posts", "roles").get(), Post.query().count(), anna.load("roles"), User.query().paginate(5)])
        );

        expect(results[1]).toBe(1);
    });

    it("a cursor and queries made while it streams, inside a transaction", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await User.create({ name: "Bella", email: "bella@example.com" });
        await Post.create({ user_id: anna.id, title: "a" });
        let session: number | null = null;

        const counts = await within(
            10_000,
            transaction(async () => {
                if (servers) {
                    session = await sessionId("default");
                }

                const seen: number[] = [];

                for await (const user of User.query().orderBy("id").cursor()) {
                    await user.loadCount("posts");
                    seen.push(user.getAttribute("posts_count" as never) as number);
                }

                return seen;
            }).catch((err: unknown) => String(err))
        );

        // a stuck transaction would hold its connection and table locks for the rest of the file: end its session
        if (counts === "timeout" && session !== null) {
            await killSession(session);
        }

        expect(counts).toEqual([1, 0]);
    });
});
