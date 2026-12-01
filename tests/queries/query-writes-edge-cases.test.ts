import { afterAll, describe, expect, it } from "vitest";
import { column, connection, Model, sql, transaction } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Country, Item, Post, Role, User } from "#tests/support/models";
import { kysely, names, run, schema, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Inserts, updates and deletes: rows that give different columns or none at all, the database's defaults and the keys
 * folio reads back, tables with triggers, mass updates and deletes, empty inputs, JSON values in query writes, and
 * writes and key lists past each database's limit of bound values.
 */

/** Counters: every column but the key has a default. */
class Counter extends Model.define("counters", { id: column.id(), hits: column.integer().default(0) }) {
    static override timestamps = false;
}

/** Tallies: every column has a database default, and the model knows none of them. */
class Tally extends Model.define("tallies", {
    id: column.id(),
    hits: column.integer(),
    label: column.string()
}) {}

/** A table with a trigger on insert and update: an audit row on SQL Server, a lower-cased name on Postgres. */
class Audited extends Model.define("audited", {
    id: column.id(),
    name: column.string().fillable(),
    ...column.timestamps()
}) {}

/** Tokens: a uuid key the database makes, not an auto-increment one. */
class Token extends Model.define("tokens", {
    id: column.uuid(),
    name: column.string().fillable()
}) {}

useOwnTables(["counters", "tallies", "audited", "audit_log", "tokens"], async () => {
    const id = {
        postgres: "id serial primary key",
        mysql: "id integer primary key auto_increment",
        mssql: "id integer identity primary key",
        sqlite: "id integer primary key autoincrement"
    }[dialect];
    const stamp = { postgres: "timestamptz", mysql: "datetime", mssql: "datetimeoffset", sqlite: "text" }[dialect];
    const tokenId = {
        postgres: "id uuid primary key default gen_random_uuid()",
        mysql: "id varchar(36) primary key default (uuid())",
        mssql: "id uniqueidentifier primary key default newid()",
        sqlite: "id text primary key default (lower(hex(randomblob(16))))"
    }[dialect];

    await schema().create("counters", (t) => {
        t.id();
        t.integer("hits").default(0);
    });
    await run(`create table tallies (${id}, hits integer default 0 not null, label varchar(20) default 'none' not null)`);
    await run(`create table audited (${id}, name varchar(50) not null, created_at ${stamp} null, updated_at ${stamp} null)`);
    await run(`create table audit_log (${id}, note varchar(100) not null)`);
    await run(`create table tokens (${tokenId}, name varchar(100) not null)`);

    if (dialect === "mssql") {
        await run("create trigger audited_trigger on audited after insert, update as insert into audit_log (note) select name from inserted");
    }

    if (dialect === "postgres") {
        await run(
            "create or replace function lower_audited_name() returns trigger as $$ begin new.name := lower(new.name); return new; end $$ language plpgsql"
        );
        await run("create trigger audited_trigger before insert or update on audited for each row execute function lower_audited_name()");
    }
});

afterAll(async () => {
    if (dialect === "postgres") {
        await run("drop function if exists lower_audited_name() cascade");
    }
});

/**
 * created_at and updated_at for a row written with insert(), which doesn't set them.
 */
function stamps() {
    const now = new Date();

    return { created_at: now, updated_at: now };
}

/**
 * User number `i` as a row for insert(), with the timestamps the table requires.
 */
function userRow(i: number, extra: Record<string, unknown> = {}) {
    return { name: `User ${i}`, email: `user${i}@example.com`, ...stamps(), ...extra };
}

/**
 * Insert many rows through Kysely in small batches, to set up a test without reaching the limits it checks.
 */
async function seedRows(table: string, rows: Record<string, unknown>[]): Promise<void> {
    for (let i = 0; i < rows.length; i += 300) {
        await kysely()
            .insertInto(table)
            .values(rows.slice(i, i + 300))
            .execute();
    }
}

/**
 * Anna (10 votes), Bella (5) and Chris (0), inserted in that order: the row first on disk is not the lowest.
 */
async function users() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });

    return { anna, bella, chris };
}

/**
 * Anna, Bella and Chris, and Anna's five posts "P1" to "P5" with votes 1 to 5.
 */
async function posts() {
    const { anna } = await users();

    for (let i = 1; i <= 5; i++) {
        await Post.create({ user_id: anna.id, title: `P${i}`, votes: i });
    }

    return anna;
}

describe("rows that give different columns in one insert", () => {
    it("insert() gives a column a row leaves out its database default", async () => {
        await User.insert([
            { name: "Anna", email: "anna@example.com", ...stamps() },
            { name: "Bella", email: "bella@example.com", votes: 5, status: "inactive", ...stamps() }
        ]);

        const anna = await User.where("email", "anna@example.com").firstOrFail();
        expect([anna.votes, anna.status]).toEqual([0, "active"]);

        const bella = await User.where("email", "bella@example.com").firstOrFail();
        expect([bella.votes, bella.status]).toEqual([5, "inactive"]);
    });
});

describe("rows of defaults only", () => {
    it("create({}) inserts a row of defaults and reads its key", async () => {
        const counter = await Counter.create({});

        expect(counter.id).toBeGreaterThan(0);
        expect((await Counter.findOrFail(counter.id)).hits).toBe(0);
    });

    it("insert([{}, {}]) inserts two rows of defaults", async () => {
        await Counter.insert([{}, {}]);

        expect(await Counter.count()).toBe(2);
    });

    it("create({}) on a table whose columns all have database defaults inserts a row", async () => {
        const tally = await Tally.create({});

        expect(tally.id).toBe(1);
        expect((await Tally.findOrFail(1)).label).toBe("none");
    });
});

describe("what a model holds after create()", () => {
    it("the database's defaults, at once (on MySQL after fresh(), as documented)", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        const fresh = (await user.fresh())!;

        expect([fresh.status, fresh.is_admin, fresh.votes]).toEqual(["active", false, 0]);

        if (dialect !== "mysql") {
            expect([user.status, user.is_admin, user.votes]).toEqual(["active", false, 0]);
        }
    });

    it("a string key folio makes is kept after the insert on every database", async () => {
        const item = await Item.create({ name: "x" });

        expect(item.id).toMatch(/^[0-9a-f-]{36}$/);
        expect((await Item.findOrFail(item.id)).name).toBe("x");
    });
});

describe("keys given by hand, null keys and the keys folio reads back", () => {
    it("forceCreate() with an explicit id inserts that id", async () => {
        const user = await User.forceCreate({ id: 100, name: "Anna", email: "anna@example.com" });

        expect(user.id).toBe(100);
        expect((await User.findOrFail(100)).name).toBe("Anna");
    });

    it("forceCreate() with an id, then create(), works on every database", async () => {
        const first = await User.forceCreate({ id: 1, name: "Anna", email: "anna@example.com" });
        expect(first.id).toBe(1);

        const next = await User.create({ name: "Bella", email: "bella@example.com" });
        expect(next.id).not.toBe(1);
        expect(await User.query().count()).toBe(2);
    });

    it("a null key is left out of the insert, and the new key is read back", async () => {
        const user = new User();
        user.forceFill({ id: null, name: "Anna", email: "anna@example.com" } as never);
        await user.save();

        expect(user.id).toBeGreaterThan(0);

        await user.update({ name: "Anna Smith" });
        expect((await User.findOrFail(user.id)).name).toBe("Anna Smith");
    });

    it("createMany() and insertGetId() read back the keys of the rows they wrote", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const made = await anna.related("posts").createMany([{ title: "a" }, { title: "b" }, { title: "c" }]);

        for (const post of made) {
            expect((await Post.findOrFail(post.id)).title).toBe(post.title);
        }

        const id = await Post.query().insertGetId({ user_id: anna.id, title: "d", ...stamps() });
        expect((await Post.findOrFail(id)).title).toBe("d");
    });

    it.runIf(dialect === "mysql")("MySQL: keys read back are right when auto_increment_increment is 2", async () => {
        await transaction(async () => {
            await sql`set session auto_increment_increment = 2`.execute(connection().current());

            try {
                const anna = await User.create({ name: "Anna", email: "anna@example.com" });
                const made = await anna.related("posts").createMany([{ title: "a" }, { title: "b" }]);

                for (const post of made) {
                    expect((await Post.findOrFail(post.id)).title).toBe(post.title);
                }
            } finally {
                await sql`set session auto_increment_increment = 1`.execute(connection().current());
            }
        });
    });

    it("insertGetId() on a uuid key the database makes returns that key (MySQL, which reads back only an auto-increment key, refuses)", async () => {
        if (dialect === "mysql") {
            await expect(Token.query().insertGetId({ name: "t" } as never)).rejects.toThrow(
                /insertGetId\(\) reads the new key from MySQL's auto-increment/
            );

            return;
        }

        const id = await Token.query().insertGetId({ name: "t" } as never);

        expect(String(id)).toMatch(/^[0-9a-f-]{32,36}$/i);
        expect(
            await Token.query()
                .whereKey(id as never)
                .exists()
        ).toBe(true);
    });
});

describe("tables with triggers", () => {
    it("create(), update() and delete() work on a table with a trigger", async () => {
        const row = await Audited.create({ name: "Anna" });
        await row.update({ name: "Bella" });
        await row.delete();

        expect(await Audited.query().count()).toBe(0);
    });

    it.runIf(dialect === "postgres")("create() reads back the value a BEFORE trigger wrote; update() keeps the value it sent", async () => {
        const row = await Audited.create({ name: "ANNA" });
        expect(row.name).toBe("anna");

        // an update doesn't read the row back, so the model holds what it sent and the database what the trigger wrote
        await row.update({ name: "BELLA" });
        expect(row.name).toBe("BELLA");
        expect((await row.fresh())!.name).toBe("bella");
    });
});

describe("a mass write whose subquery reads the same table", () => {
    it("update() with whereIn over the same table works (MySQL can't otherwise: error 1093)", async () => {
        await users();
        const low = User.query().select("id").where("votes", "<", 5);

        expect(await User.whereIn("id", low).update({ status: "low" })).toBe(1);
        expect(names(await User.where("status", "low").get())).toEqual(["Chris"]);
    });

    it("forceDelete() with whereIn over the same table works", async () => {
        await users();
        const low = User.query().select("id").where("votes", "<", 5);

        expect(await User.whereIn("id", low).forceDelete()).toBe(1);
        expect(names(await User.withTrashed().get())).toEqual(["Anna", "Bella"]);
    });

    it("update() with whereExists over the same table under an alias works", async () => {
        await users();
        const higher = User.query()
            .as("others")
            .whereColumn("others.votes" as never, ">", "users.votes");

        expect(await User.query().whereNotExists(higher).update({ status: "top" })).toBe(1);
        expect(names(await User.where("status", "top").get())).toEqual(["Anna"]);
    });
});

describe("mass updates and deletes", () => {
    it("qualified column names in update() values are refused the same way on every database, and change nothing", async () => {
        const { anna } = await users();

        await expect(User.where("users.id", anna.id).update({ "users.status": "x" } as never)).rejects.toThrow(/users\.status/);
        expect((await User.findOrFail(anna.id)).status).toBe("active");
    });

    it("the counts are 0 for no match, the matched rows for an unchanged value, and every deleted row", async () => {
        await posts();
        await Country.create({ name: "United Kingdom", code: "GB" });

        expect(await User.whereKey(999).update({ status: "x" })).toBe(0);

        await Country.where("code", "GB").update({ name: "Britain" });
        expect(await Country.where("code", "GB").update({ name: "Britain" })).toBe(1);

        expect(await Post.where("votes", ">", 1).forceDelete()).toBe(4);
    });
});

describe("empty inputs", () => {
    it("empty inserts, upserts, deletes and key lists write nothing", async () => {
        await users();

        expect(await User.insert([])).toBe(true);
        expect(await User.upsert([], "email")).toBe(0);
        expect(await User.query().insertOrIgnore([])).toBe(0);
        expect(await User.destroy([])).toBe(0);
        expect(await User.whereKey([]).forceDelete()).toBe(0);
        expect(await Post.whereIn("id", []).update({ votes: 1 })).toBe(0);
        expect(await User.whereNotIn("id", []).count()).toBe(3);
        expect(await User.count()).toBe(3);
    });
});

describe("JSON values in bulk and query writes", () => {
    it("insert() writes an object and an array into a JSON column", async () => {
        await User.insert([
            { name: "Anna", email: "anna@example.com", settings: { theme: "dark" }, ...stamps() },
            { name: "Bella", email: "bella@example.com", settings: ["x", "y"], ...stamps() }
        ]);

        expect((await User.where("email", "anna@example.com").firstOrFail()).settings).toEqual({ theme: "dark" });
        expect((await User.where("email", "bella@example.com").firstOrFail()).settings).toEqual(["x", "y"]);
    });

    it("upsert() writes an object into a JSON column", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" } });
        await User.upsert([{ name: "Anna", email: "anna@example.com", settings: { theme: "light" } }], "email", ["settings"]);

        expect((await User.where("email", "anna@example.com").firstOrFail()).settings).toEqual({ theme: "light" });
    });

    it("a query's update() writes an array into a JSON column", async () => {
        await User.create({ name: "Bella", email: "bella@example.com", settings: ["x"] });
        await User.where("email", "bella@example.com").update({ settings: ["z"] });

        expect((await User.where("email", "bella@example.com").firstOrFail()).settings).toEqual(["z"]);
    });

    it("updateOrInsert() writes an object into a JSON column", async () => {
        await User.query().updateOrInsert({ email: "chris@example.com" }, { name: "Chris", settings: { n: 1 }, ...stamps() });

        expect((await User.where("email", "chris@example.com").firstOrFail()).settings).toEqual({ n: 1 });
    });
});

describe("writes and key lists past each database's limit of bound values", () => {
    /**
     * 14,000 users of five values each: 70,000 bound values, past SQL Server's 2,100, SQLite's 32,766 and Postgres's
     * 65,535.
     */
    function manyUsers() {
        return Array.from({ length: 14_000 }, (_, i) => ({ name: `User ${i}`, email: `user${i}@example.com`, votes: i, ...stamps() }));
    }

    it("insert() writes 14,000 rows", { timeout: 180_000 }, async () => {
        expect(await User.insert(manyUsers())).toBe(true);
        expect(await User.count()).toBe(14_000);
    });

    it("upsert() writes 14,000 rows", { timeout: 180_000 }, async () => {
        const rows = manyUsers().map(({ name, email, votes }) => ({ name, email, votes }));

        expect(await User.upsert(rows, "email", ["votes"])).toBe(14_000);
        expect(await User.count()).toBe(14_000);
    });

    it("insertOrIgnore() writes 14,000 rows", { timeout: 300_000 }, async () => {
        expect(await User.query().insertOrIgnore(manyUsers())).toBe(14_000);
    });

    it("a large insert in a transaction rolls back whole when a row fails", { timeout: 120_000 }, async () => {
        const rows = [...manyUsers().slice(0, 3_000), { name: "bad", email: null as never, ...stamps() }];

        await expect(transaction(() => User.insert(rows))).rejects.toThrow();
        expect(await User.count()).toBe(0);
    });

    it("insert() of 1,000 rows of four columns runs (4,000 bound values)", async () => {
        await User.insert(Array.from({ length: 1000 }, (_, i) => userRow(i)));

        expect(await User.query().count()).toBe(1000);
    });

    it("insert() of 9,000 rows of four columns runs (36,000 bound values: past SQLite's 32,766)", async () => {
        await User.insert(Array.from({ length: 9000 }, (_, i) => userRow(i)));

        expect(await User.query().count()).toBe(9000);
    });

    it("insert() of 17,000 rows of four columns runs (68,000 bound values: past Postgres's 65,535)", async () => {
        await User.insert(Array.from({ length: 17_000 }, (_, i) => userRow(i)));

        expect(await User.query().count()).toBe(17_000);
    });

    it("upsert() of 1,000 rows runs", async () => {
        await User.upsert(
            Array.from({ length: 1000 }, (_, i) => ({ name: `User ${i}`, email: `user${i}@example.com` })),
            "email",
            ["name"]
        );

        expect(await User.query().count()).toBe(1000);
    });

    it("whereIn() takes 3,000 text values (past SQL Server's 2,100)", async () => {
        await User.create({ name: "Anna", email: "user5@example.com" });
        const emails = Array.from({ length: 3000 }, (_, i) => `user${i}@example.com`);

        expect(await User.query().whereIn("email", emails).count()).toBe(1);
    });

    it("whereIn() takes 70,000 text values (past SQLite's 32,766 and Postgres's 65,535)", { timeout: 120_000 }, async () => {
        await User.create({ name: "Anna", email: "user1@example.com" });
        const emails = Array.from({ length: 70_000 }, (_, i) => `user${i}@example.com`);

        expect(await User.whereIn("email", emails).count()).toBe(1);
    });

    it("whereIntegerInRaw() with 300,000 integers runs without overflowing the stack", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });
        const ids = Array.from({ length: 300_000 }, (_, i) => i + 1);

        expect(await User.query().whereIntegerInRaw("id", ids).count()).toBe(1);
    });

    // SQL Server deletes the models one at a time, so this takes about half a minute there
    it("findMany() and destroy() with 3,000 string keys run", { timeout: 120_000 }, async () => {
        const ids = Array.from({ length: 3000 }, (_, i) => `item-${String(i).padStart(5, "0")}`);
        await seedRows(
            "items",
            ids.map((id) => ({ id, name: id, ...stamps() }))
        );

        expect(await Item.findMany(ids)).toHaveLength(3000);
        expect(await Item.destroy(ids)).toBe(3000);
    });

    it("sync() of 2,500 roles attaches them and sync([]) detaches them", { timeout: 120_000 }, async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await seedRows(
            "roles",
            Array.from({ length: 2500 }, (_, i) => ({ name: `role-${i}` }))
        );
        const ids = (await Role.query().pluck("id")) as number[];

        await anna.related("roles").sync(ids);
        expect(await anna.related("roles").count()).toBe(2500);

        await anna.related("roles").sync([]);
        expect(await anna.related("roles").count()).toBe(0);
    });

    it("attach() and detach() of 2,500 ids on a relation without a pivot model run", async () => {
        const admin = await Role.create({ name: "admin" });
        await seedRows(
            "users",
            Array.from({ length: 2500 }, (_, i) => userRow(i))
        );
        const ids = (await User.query().pluck("id")) as number[];

        await admin.related("users").attach(ids);
        expect(await admin.related("users").count()).toBe(2500);
        expect(await admin.related("users").detach(ids)).toBe(2500);
    });
});
