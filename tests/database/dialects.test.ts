import { describe, expect, it } from "vitest";
import { addConnection, column, connection, db, Model, sql, uuidv7, Collection } from "folio-orm";
import { connectionConfig, dialect, useDatabase } from "#tests/support/db";
import { Post, User } from "#tests/support/models";
import { run, schema, sleep, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Behaviour particular to one database: SQLite's text datetimes, MySQL's session time zone and whole-second datetimes,
 * decimals past 15 digits on SQLite and SQL Server, and SQL Server's tables with triggers and uniqueidentifier keys.
 */

/** A log entry whose created_at the database fills with CURRENT_TIMESTAMP. */
class Entry extends Model.define("entries", {
    id: column.id(),
    message: column.string().fillable(),
    created_at: column.datetime().fillable()
}) {}

/** The same entries, read through the connection named "zoned". */
class ZonedEntry extends Model.define("entries", {
    id: column.id(),
    message: column.string().fillable(),
    created_at: column.datetime().fillable()
}) {
    static override connection = "zoned";
}

/** A row on a table with an audit trigger on insert and update. */
class Audited extends Model.define("audited", {
    id: column.id(),
    code: column.string().fillable(),
    title: column.string().fillable(),
    ...column.timestamps()
}) {}

/** A client keyed by a uniqueidentifier. */
class Client extends Model.define("clients", {
    id: column.uuid(),
    name: column.string().fillable()
}) {
    declare accounts: Collection<ClientAccount>;

    /**
     * The client's accounts, through a varchar(36) foreign key.
     */
    relations() {
        return { accounts: this.hasMany(() => ClientAccount, "client_id") };
    }
}

/** An account whose client_id is varchar(36). */
class ClientAccount extends Model.define("client_accounts", {
    id: column.id(),
    client_id: column.string().fillable()
}) {
    declare client: Client | null;

    /**
     * The account's client.
     */
    relations() {
        return { client: this.belongsTo(() => Client, "client_id") };
    }
}

useOwnTables(["entries"], async () => {
    await schema().create("entries", (t) => {
        t.id();
        t.string("message");
        t.timestamp("created_at").useCurrent();
    });
});

/**
 * Wait until the clock's milliseconds are past 600, so a datetime that keeps whole seconds rounds up.
 */
async function lateInTheSecond(): Promise<void> {
    while (Date.now() % 1000 < 600) {
        await sleep(20);
    }
}

describe("SQLite: datetimes written by folio and by CURRENT_TIMESTAMP", () => {
    it.runIf(dialect === "sqlite")("compare and sort by time, not as text", async () => {
        // CURRENT_TIMESTAMP's format, 20:00 UTC; the model writes 19:00 UTC
        await db()
            .insertInto("entries" as never)
            .values({ message: "db", created_at: "2026-11-26 20:00:00" } as never)
            .execute();
        await Entry.create({ message: "orm", created_at: new Date("2026-11-26T19:00:00Z") });

        expect([...(await Entry.query().orderBy("created_at").pluck("message"))]).toEqual(["orm", "db"]);
        expect([...(await Entry.where("created_at", ">", new Date("2026-11-26T19:30:00Z")).pluck("message"))]).toEqual(["db"]);
        expect(await Entry.where("created_at", "<", new Date("2026-11-26T21:00:00Z")).count()).toBe(2);
        expect(await Entry.query().wherePast("created_at").count()).toBe(2);
    });

    it.runIf(dialect === "sqlite")("a row stamped by the database default reads back as now", async () => {
        await db()
            .insertInto("entries" as never)
            .values({ message: "db" } as never)
            .execute();

        const entry = await Entry.where("message", "db").firstOrFail();

        expect(Math.abs(entry.created_at.getTime() - Date.now())).toBeLessThan(60_000);
    });
});

describe("MySQL: the session time zone", () => {
    it.runIf(dialect === "mysql")("with the session folio sets up, a CURRENT_TIMESTAMP default reads back as now", async () => {
        await db()
            .insertInto("entries" as never)
            .values({ message: "db default" } as never)
            .execute();

        const entry = await Entry.where("message", "db default").firstOrFail();

        expect(Math.abs(entry.created_at.getTime() - Date.now())).toBeLessThan(60_000);
    });

    it.runIf(dialect === "mysql")("a session moved to +05:30 stamps that zone's wall time, read back 5.5 hours ahead", async () => {
        const zoned = addConnection({ ...connectionConfig(), pool: { max: 1 } } as never, "zoned");

        try {
            await sql`set session time_zone = '+05:30'`.execute(zoned.kysely);
            await sql`insert into entries (message) values ('db default')`.execute(zoned.kysely);

            const entry = await ZonedEntry.where("message", "db default").firstOrFail();
            const ahead = entry.created_at.getTime() - Date.now();

            expect(Math.abs(ahead - 5.5 * 3_600_000)).toBeLessThan(60_000);
        } finally {
            await zoned.close();
        }
    });
});

describe("datetimes that keep whole seconds (MySQL), on every database", () => {
    it("the model's timestamp finds its own row and equals the stored one", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await lateInTheSecond();

        const p = await Post.create({ user_id: anna.id, title: "ms" });

        expect(await Post.where("created_at", p.created_at).exists()).toBe(true);
        expect((await Post.findOrFail(p.id)).created_at.getTime()).toBe(p.created_at.getTime());
    });

    it("cursorPaginate on created_at neither repeats nor skips the row at the boundary", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await lateInTheSecond();
        await Post.create({ user_id: anna.id, title: "one" });
        await Post.create({ user_id: anna.id, title: "two" });

        const one = await Post.orderBy("created_at").orderBy("id").cursorPaginate(1);
        const two = await Post.orderBy("created_at").orderBy("id").cursorPaginate(1, one.nextCursor());

        expect([one.items()[0]!.title, two.items()[0]?.title]).toEqual(["one", "two"]);
    });
});

describe("decimals past 15 digits", () => {
    const rich = { name: "Rich", email: "rich@example.com", balance: "123456789012345678.91" };

    it.skipIf(dialect === "sqlite")("a 20-digit decimal sums and increments exactly; SQL Server reads it as a rounded number", async () => {
        await User.forceCreate(rich);

        const read = (await User.where("email", rich.email).firstOrFail()).balance;

        // the SQL Server driver reads every decimal as a JavaScript number
        expect(read).toBe(dialect === "mssql" ? "123456789012345660.00" : "123456789012345678.91");
        expect(await User.where("email", rich.email).sum("balance")).toBe("123456789012345678.91");

        await User.where("email", rich.email).increment("balance", "0.01");

        expect(await User.where("email", rich.email).sum("balance")).toBe("123456789012345678.92");
    });

    it.runIf(dialect === "sqlite")("SQLite refuses a 20-digit decimal it would store as a float, and writes nothing", async () => {
        await expect(User.forceCreate(rich)).rejects.toThrow(/SQLite keeps a decimal as a float/);

        expect(await User.where("email", rich.email).count()).toBe(0);
    });
});

describe.runIf(dialect === "mssql")("SQL Server tables with triggers", () => {
    useOwnTables(["audited", "audit_log"], async () => {
        await schema().create("audited", (t) => {
            t.id();
            t.string("code", 20).unique();
            t.string("title", 100);
            t.timestamps();
        });
        await schema().create("audit_log", (t) => {
            t.id();
            t.string("message", 100);
        });
        await sql`create trigger audited_audit on audited after insert, update as begin
            set nocount on;
            insert into audit_log (message) select 'audited ' + code from inserted;
        end`.execute(connection().kysely);
    });

    it("create() on a table with a trigger inserts the row and reads its key back", async () => {
        const row = await Audited.create({ code: "a", title: "t" });

        expect(row.id).toBeGreaterThan(0);
        expect((await Audited.findOrFail(row.id)).title).toBe("t");
    });

    it("insertGetId() on a table with a trigger returns the new key", async () => {
        const now = new Date();

        const id = await Audited.query().insertGetId({ code: "b", title: "u", created_at: now, updated_at: now });

        expect(Number(id)).toBeGreaterThan(0);
    });

    it("update() and upsert() on a table with a trigger write the row", async () => {
        const now = new Date();
        await Audited.insert({ code: "c", title: "u", created_at: now, updated_at: now });
        const row = await Audited.where("code", "c").firstOrFail();

        await row.update({ title: "v" });
        expect((await Audited.findOrFail(row.id)).title).toBe("v");

        await Audited.upsert([{ code: "c", title: "w" }], "code", ["title"]);
        expect((await Audited.findOrFail(row.id)).title).toBe("w");
    });
});

describe.runIf(dialect === "mssql")("SQL Server uniqueidentifier keys in an existing database", () => {
    // folio's own uuid() column is char(36), so these tables are made by hand
    useOwnTables(["client_accounts", "clients"], async () => {
        await run("create table clients (id uniqueidentifier primary key, name nvarchar(50) not null)");
        await run("create table client_accounts (id integer identity primary key, client_id varchar(36) not null)");
    });

    it("a key folio makes stays lowercase after the insert reads the row back", async () => {
        const client = await Client.create({ name: "Anna" });

        expect(client.id).toBe(client.id.toLowerCase());
        expect((await Client.findOrFail(client.id)).id).toBe(client.id);
    });

    it("hasMany and belongsTo load between a uniqueidentifier key and a varchar(36) foreign key", async () => {
        const id = uuidv7();
        await Client.forceCreate({ id, name: "Anna" });
        await ClientAccount.create({ client_id: id });

        expect(await ClientAccount.whereHas("client").count()).toBe(1);
        expect((await Client.with("accounts").firstOrFail()).accounts).toHaveLength(1);
        expect((await ClientAccount.with("client").firstOrFail()).client?.name).toBe("Anna");
    });

    it("chunkById() and cursorPaginate() over uniqueidentifier keys visit each row once", async () => {
        for (let i = 0; i < 7; i++) {
            await Client.create({ name: `c${i}` });
        }

        const chunked: string[] = [];
        await Client.query().chunkById(2, (clients) => {
            chunked.push(...clients.map((c) => c.name));
        });
        expect(chunked.sort()).toEqual(["c0", "c1", "c2", "c3", "c4", "c5", "c6"]);

        const paged: string[] = [];
        let page = await Client.query().cursorPaginate(2);

        for (let guard = 0; guard < 10; guard++) {
            paged.push(...page.items().map((c) => c.name));

            const next = page.nextCursor();

            if (!next) {
                break;
            }

            page = await Client.query().cursorPaginate(2, next);
        }

        expect(paged.sort()).toEqual(["c0", "c1", "c2", "c3", "c4", "c5", "c6"]);
    });
});
