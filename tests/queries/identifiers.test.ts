import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { column, ColumnCollisionException, Model, transaction, Collection } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";
import { emptyTable, run, schema, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Identifiers and the text around them: reserved words, capitals, spaces, dashes and digits in table and column names,
 * columns named like JavaScript members or like folio's own aliases, schema-qualified tables, mixed-case aliases, and
 * text values with quotes, emoji, null bytes and direction marks.
 */

/** The test database's name. */
const database = process.env.DB_NAME ?? "folio_orm_test";

/**
 * The schema of the audit events: a schema on Postgres and SQL Server, an attached database on SQLite, and a database of
 * the server on MySQL, named after the test database so that runs on separate databases keep apart.
 */
const AUDIT = dialect === "mysql" ? `${database}_audit` : "audit";

/** Postgres and SQL Server keep a reporting schema next to the default one; MySQL and SQLite qualify by their own. */
const separate = dialect === "postgres" || dialect === "mssql";

/** The schema of the daily totals: reporting, or the default schema where the database has no other. */
const REPORTING = dialect === "mysql" ? database : dialect === "sqlite" ? "main" : "reporting";

/** Tasks: columns named with reserved words, and one with a digit in its name. */
class Task extends Model.define("tasks", {
    id: column.id(),
    order: column.integer().fillable(),
    type: column.string().fillable(),
    group: column.string().fillable(),
    user: column.string().fillable(),
    line2: column.string().nullable().fillable(),
    plan_id: column.integer().fillable()
}) {}

/** Plans of tasks. */
class Plan extends Model.define("plans", {
    id: column.id(),
    name: column.string().fillable()
}) {
    declare tasks: Collection<Task>;

    /**
     * The plan's tasks, in their order.
     */
    relations() {
        return { tasks: this.hasMany(() => Task, "plan_id").orderBy("order") };
    }
}

/** Badges, with a column named like the pivot columns folio selects. */
class Badge extends Model.define("badges", {
    id: column.id(),
    name: column.string().fillable(),
    pivot_rank: column.integer().fillable()
}) {}

/** Notes, with columns named orm_row and aggregate. */
class Note extends Model.define("notes", {
    id: column.id(),
    writer_id: column.integer().fillable(),
    orm_row: column.integer().fillable(),
    aggregate: column.integer().fillable()
}) {}

/** Writers, with a stored notes_count: the name withCount("notes") gives its count. */
class Writer extends Model.define("writers", {
    id: column.id(),
    name: column.string().fillable(),
    notes_count: column.integer().fillable()
}) {
    declare notes: Collection<Note>;
    declare badges: Collection<Badge>;

    /**
     * The writer's notes and badges.
     */
    relations() {
        return {
            notes: this.hasMany(() => Note, "writer_id"),
            badges: this.belongsToMany(() => Badge, "badge_writer" as never, "writer_id", "badge_id").withPivot("rank" as never)
        };
    }
}

/** Events in the audit schema. */
class AuditEvent extends Model.define(`${AUDIT}.events` as "audit.events", {
    id: column.id(),
    user_id: column.integer().fillable(),
    parent_id: column.integer().nullable().fillable(),
    message: column.string().fillable()
}) {
    declare user: User | null;
    declare parent: AuditEvent | null;

    /**
     * The event's user and the event it follows up.
     */
    relations() {
        return {
            user: this.belongsTo(() => User, "user_id"),
            parent: this.belongsTo(() => AuditEvent, "parent_id")
        };
    }
}

/** Users with events in the audit schema. */
class AuditedUser extends Model.table("users") {
    declare auditEvents: Collection<AuditEvent>;

    /**
     * The user's audit events.
     */
    relations() {
        return { auditEvents: this.hasMany(() => AuditEvent, "user_id") };
    }
}

/** Rows of a table whose name and columns need quoting. */
class OrderItem extends Model.define("Order Items", {
    id: column.id(),
    order: column.integer().fillable(),
    group: column.string().fillable(),
    Total: column.decimal(2).fillable(),
    "user-id": column.integer().fillable(),
    format: column.string().fillable()
}) {
    static override timestamps = false;
}

/** Rows whose columns are named like JavaScript and Object members. */
class OddColumn extends Model.define("odd_columns", {
    id: column.id(),
    length: column.integer().fillable(),
    then: column.string().nullable().fillable(),
    country: column.string().fillable()
}) {
    static override timestamps = false;
}

/** Rows with a column named toString. */
class MethodColumn extends Model.define("method_columns", {
    id: column.id(),
    toString: column.string().nullable().fillable()
}) {
    static override timestamps = false;
}

/** Rows of text values, in a table made by the schema builder. */
class Text extends Model.define("texts", {
    id: column.id(),
    name: column.string().fillable(),
    settings: column.json<Record<string, unknown>>().nullable().fillable()
}) {
    static override timestamps = false;
}

/** Bookings, whose columns are all reserved words. */
class Booking extends Model.define("bookings", {
    id: column.id(),
    group: column.string().fillable(),
    key: column.string().fillable(),
    user: column.string().fillable(),
    limit: column.integer().fillable(),
    select: column.json<{ from?: string }>().nullable().fillable(),
    ...column.timestamps()
}) {}

/** Daily totals in the reporting schema. */
class Daily extends Model.define(`${REPORTING}.daily_totals` as "daily_totals", {
    id: column.id(),
    total: column.decimal(2).fillable()
}) {
    declare entries: Collection<DailyEntry>;

    /**
     * The day's entries.
     */
    relations() {
        return { entries: this.hasMany(() => DailyEntry, "daily_id") };
    }
}

/** An entry of a day's totals. */
class DailyEntry extends Model.define("daily_entries", {
    id: column.id(),
    daily_id: column.integer().fillable()
}) {}

/** Daily totals in the default schema: on Postgres and SQL Server another table than Daily's. */
class PublicDaily extends Model.define("daily_totals", {
    id: column.id(),
    total: column.decimal(2).fillable()
}) {}

/** Lines of a table with a dash in its name. */
class AuditLine extends Model.define("audit-log", {
    id: column.id(),
    message: column.string().fillable()
}) {}

/** Labels, with a mixed-case column. */
class Label extends Model.define("labels", {
    id: column.id(),
    displayName: column.string().fillable()
}) {}

/** Messages, in a table made by the schema builder (nvarchar on SQL Server), for emoji. */
class Message extends Model.define("messages", {
    id: column.id(),
    body: column.string().fillable(),
    meta: column.json<{ mood?: string; sep?: string }>().nullable().fillable()
}) {}

useOwnTables(
    [
        "tasks",
        "plans",
        "badges",
        "badge_writer",
        "notes",
        "writers",
        "Order Items",
        "odd_columns",
        "method_columns",
        "texts",
        "bookings",
        "daily_entries",
        "daily_totals",
        "audit-log",
        "labels",
        "messages"
    ],
    async () => {
        await schema().create("tasks", (t) => {
            t.id();
            t.integer("order").unique();
            t.string("type");
            t.string("group");
            t.string("user");
            t.string("line2").nullable();
            t.integer("plan_id");
        });
        await schema().create("plans", (t) => {
            t.id();
            t.string("name");
        });
        await schema().create("badges", (t) => {
            t.id();
            t.string("name");
            t.integer("pivot_rank");
        });
        await schema().create("badge_writer", (t) => {
            t.integer("writer_id");
            t.integer("badge_id");
            t.integer("rank");
        });
        await schema().create("notes", (t) => {
            t.id();
            t.integer("writer_id");
            t.integer("orm_row");
            t.integer("aggregate");
        });
        await schema().create("writers", (t) => {
            t.id();
            t.string("name");
            t.integer("notes_count");
        });

        await schema().create("Order Items", (t) => {
            t.id();
            t.integer("order").unique();
            t.string("group");
            t.decimal("Total", 10, 2);
            t.integer("user-id");
            t.string("format");
        });

        await schema().create("odd_columns", (t) => {
            t.id();
            t.integer("length").nullable();
            t.string("then", 20).nullable();
            t.string("country", 20).nullable();
        });
        await schema().create("method_columns", (t) => {
            t.id();
            t.string("toString", 20).nullable();
        });
        await schema().create("texts", (t) => {
            t.id();
            t.string("name", 100);
            t.json("settings").nullable();
        });

        await schema().create("bookings", (t) => {
            t.id();
            t.string("group");
            t.string("key").unique();
            t.string("user");
            t.integer("limit");
            t.json("select").nullable();
            t.timestamps();
        });
        await schema().create("daily_entries", (t) => {
            t.id();
            t.integer("daily_id");
        });
        await schema().create("daily_totals", (t) => {
            t.id();
            t.decimal("total", 10, 2);
        });
        await schema().create("audit-log", (t) => {
            t.id();
            t.string("message");
        });
        await schema().create("labels", (t) => {
            t.id();
            t.string("displayName");
        });
        await schema().create("messages", (t) => {
            t.id();
            t.string("body");
            t.json("meta").nullable();
        });
    }
);

/**
 * The SQL of an auto-increment key column on this database.
 */
function idColumn(): string {
    if (dialect === "postgres") {
        return "id serial primary key";
    }

    if (dialect === "mysql") {
        return "id integer auto_increment primary key";
    }

    if (dialect === "mssql") {
        return "id integer identity primary key";
    }

    return "id integer primary key autoincrement";
}

/**
 * Drop the audit schema and, on Postgres and SQL Server, the reporting schema, with their tables.
 */
async function dropOtherSchemas(): Promise<void> {
    if (dialect === "postgres") {
        await run(`drop schema if exists ${AUDIT} cascade`);
        await run("drop schema if exists reporting cascade");
    } else if (dialect === "mysql") {
        await run(`drop database if exists ${AUDIT}`);
    } else if (dialect === "mssql") {
        await run(`drop table if exists ${AUDIT}.events`);
        await run(`drop schema if exists ${AUDIT}`);
        await run("drop table if exists reporting.daily_totals");
        await run("drop schema if exists reporting");
    }
}

/**
 * Make the audit schema with its events table and, on Postgres and SQL Server, the reporting schema with its own
 * daily_totals table.
 */
async function createOtherSchemas(): Promise<void> {
    if (dialect === "postgres" || dialect === "mssql") {
        await run(`create schema ${AUDIT}`);
        await run("create schema reporting");
        await run(`create table reporting.daily_totals (${idColumn()}, total decimal(10, 2) not null)`);
    } else if (dialect === "mysql") {
        await run(`create database ${AUDIT}`);
    } else {
        await run(`attach database ':memory:' as ${AUDIT}`);
    }

    await run(`create table ${AUDIT}.events (${idColumn()}, user_id integer not null, parent_id integer, message varchar(100) not null)`);
}

beforeAll(async () => {
    await dropOtherSchemas();
    await createOtherSchemas();
});

beforeEach(async () => {
    await emptyTable(`${AUDIT}.events`);

    if (separate) {
        await emptyTable("reporting.daily_totals");
    }
});

afterAll(async () => {
    await dropOtherSchemas();

    if (dialect === "sqlite") {
        await run(`detach database ${AUDIT}`);
    }
});

/**
 * A plan with three tasks, in the order 3, 1, 2.
 */
async function seedPlan() {
    const plan = await Plan.create({ name: "Launch" });

    for (const n of [3, 1, 2]) {
        await Task.create({ order: n, type: `t${n}`, group: `g${n}`, user: "u", line2: `l${n}`, plan_id: plan.id });
    }

    return plan;
}

describe("reserved words as column names", () => {
    it("counts and per-parent limited loads of a relation ordered by a column named order", async () => {
        await seedPlan();

        const plans = await Plan.withCount("tasks")
            .with({ tasks: (q) => q.orderBy("group").limit(2) })
            .get();

        expect(plans[0]!.getAttribute("tasks_count")).toBe(3);
        expect(plans[0]!.tasks.map((t) => t.group)).toEqual(["g1", "g2"]);
    });

    it("upsert, update and cursorPaginate on columns named order, type, group and user", async () => {
        const plan = await seedPlan();

        await Task.upsert([{ order: 1, type: "a", group: "g", user: "u", line2: "x", plan_id: plan.id }], "order", ["type"]);
        expect((await Task.where("order", 1).firstOrFail()).type).toBe("a");

        expect(await Task.where("user", "u").update({ group: "h" })).toBe(3);

        const page1 = await Task.query().orderBy("order").cursorPaginate(1);
        const page2 = await Task.query().orderBy("order").cursorPaginate(1, page1.nextCursor());
        expect([page1.items()[0]!.order, page2.items()[0]!.order]).toEqual([1, 2]);
    });

    it("create(), update() and increment() on columns named group, key, user, limit and select", async () => {
        const booking = await Booking.create({ group: "g", key: "k", user: "u", limit: 1, select: { from: "x" } });

        await booking.update({ limit: 2 });
        await booking.increment("limit");

        expect((await Booking.findOrFail(booking.id)).limit).toBe(3);
    });

    it("orderBy, groupBy and select on reserved-word columns", async () => {
        await Booking.create({ group: "g", key: "k1", user: "u", limit: 1 });
        await Booking.create({ group: "g", key: "k2", user: "u", limit: 2 });

        const rows = await Booking.query().select("group", "key").groupBy("group", "key").orderBy("group").orderBy("key").get();

        expect(rows.map((r) => r.key)).toEqual(["k1", "k2"]);
    });

    it("a JSON path inside a column named select, and pluck() of user", async () => {
        await Booking.create({ group: "g", key: "k", user: "u", limit: 1, select: { from: "x" } });

        expect(await Booking.where("select->from", "x").pluck("user")).toEqual(["u"]);
    });

    it("upsert() keyed by a column named key", async () => {
        await Booking.create({ group: "g", key: "k", user: "u", limit: 1 });

        await Booking.upsert([{ group: "g", key: "k", user: "u2", limit: 3 }], "key", ["user"]);

        expect((await Booking.firstOrFail()).user).toBe("u2");
    });

    it("cursorPaginate() ordered by a column named limit", async () => {
        await Booking.create({ group: "g", key: "k1", user: "u", limit: 1 });
        await Booking.create({ group: "g", key: "k2", user: "u", limit: 2 });

        const first = await Booking.query().orderBy("limit").cursorPaginate(1);
        const second = await Booking.query().orderBy("limit").cursorPaginate(1, first.nextCursor());

        expect([...first.items(), ...second.items()].map((b) => b.key)).toEqual(["k1", "k2"]);
    });

    it("lockForUpdate() and delete() on a table of reserved-word columns", async () => {
        const booking = await Booking.create({ group: "g", key: "k", user: "u", limit: 1 });

        await transaction(() => Booking.query().lockForUpdate().get());
        await booking.delete();

        expect(await Booking.query().count()).toBe(0);
    });
});

describe("table and column names that need quoting", () => {
    it("a table with capitals and a space: insert, where, order, group and having", async () => {
        await OrderItem.create({ order: 1, group: "a", Total: "1.00", "user-id": 1, format: "x" });
        await OrderItem.create({ order: 2, group: "b", Total: "2.00", "user-id": 1, format: "x" });

        expect((await OrderItem.where("order", 1).firstOrFail()).group).toBe("a");
        expect((await OrderItem.query().orderByDesc("group").pluck("order")).all()).toEqual([2, 1]);

        const grouped = await OrderItem.query().select("group").groupBy("group").having("group", "!=", "z").orderBy("group").plain().get();
        expect(grouped.map((r) => r.group)).toEqual(["a", "b"]);

        expect(await OrderItem.where("user-id", 1).where("Total", ">", "1.50").count()).toBe(1);
    });

    it("a table with capitals and a space: update and upsert", async () => {
        await OrderItem.create({ order: 1, group: "a", Total: "1.00", "user-id": 1, format: "x" });

        expect(await OrderItem.query().update({ format: "y" })).toBe(1);

        await OrderItem.upsert([{ order: 1, group: "a", Total: "3.00", "user-id": 2, format: "z" }], "order", ["format", "Total"]);

        const row = await OrderItem.where("order", 1).firstOrFail();
        expect([row.format, row.Total, row["user-id"]]).toEqual(["z", "3.00", 1]);
        expect(await OrderItem.count()).toBe(1);
    });

    it("a table with a dash in its name", async () => {
        const line = await AuditLine.create({ message: "x" });

        await line.update({ message: "y" });
        expect(await AuditLine.where("message", "y").count()).toBe(1);

        await line.delete();
        expect(await AuditLine.query().count()).toBe(0);
    });

    it("where, orderBy and pluck on a mixed-case column", async () => {
        await Label.create({ displayName: "Bee" });
        await Label.create({ displayName: "Ant" });

        expect(await Label.where("displayName", "Bee").count()).toBe(1);
        expect(await Label.query().orderBy("displayName").pluck("displayName")).toEqual(["Ant", "Bee"]);
    });

    it("a column whose name has a digit is serialised", async () => {
        await seedPlan();

        expect((await Task.query().orderBy("order").firstOrFail()).toJSON()).toHaveProperty("line2", "l1");
    });
});

describe("columns named like JavaScript members", () => {
    it("columns named length and then read back, and awaiting the model still resolves", async () => {
        const row = await OddColumn.create({ length: 3, then: "x", country: "GB" });

        const back = await OddColumn.findOrFail(row.id);

        expect([back.length, back.then, back.country]).toEqual([3, "x", "GB"]);
    });

    it("a column named toString is refused with ColumnCollisionException, and nothing is saved", async () => {
        await expect(MethodColumn.create({ toString: "t" })).rejects.toBeInstanceOf(ColumnCollisionException);

        expect(await MethodColumn.query().count()).toBe(0);
    });

    it("a relation named like a column is refused when the model is first used", async () => {
        /** Rows whose country relation has the name of the country column. */
        class Clash extends Model.define("odd_columns", {
            id: column.id(),
            country: column.string().fillable()
        }) {
            static override timestamps = false;

            /**
             * A relation with the same name as the country column.
             */
            relations() {
                return { country: this.belongsTo(() => Country, "country") };
            }
        }

        await run("insert into odd_columns (country) values ('GB')");

        await expect(Clash.query().first()).rejects.toThrow(/country/);
    });
});

describe("columns named like folio's own aliases", () => {
    /**
     * Anna with a badge (pivot_rank 3, linked with rank 1), three notes, and a stored notes_count of 99.
     */
    async function seedWriter() {
        const anna = await Writer.create({ name: "Anna", notes_count: 99 });
        const badge = await Badge.create({ name: "gold", pivot_rank: 3 });
        await anna.related("badges").attach(badge.id, { rank: 1 });

        for (const n of [1, 2, 3]) {
            await Note.create({ writer_id: anna.id, orm_row: n * 10, aggregate: n });
        }

        return anna;
    }

    it("a related column named pivot_… is read as a pivot column: the loaded model goes without it, the pivot keeps its own", async () => {
        const anna = await seedWriter();

        const loaded = await Writer.with("badges").findOrFail(anna.id);
        const badge = loaded.badges[0]!;

        // folio selects the pivot's columns under the prefix pivot_, so a related column of that name is taken for one
        expect(badge.getAttributes()).not.toHaveProperty("pivot_rank");
        expect((badge.getRelation("pivot") as Record<string, unknown>).rank).toBe(1);
        expect((await Badge.findOrFail(badge.id)).pivot_rank).toBe(3);
    });

    it("a column named orm_row keeps its value through a per-parent limit", async () => {
        const anna = await seedWriter();

        const loaded = await Writer.with({ notes: (q) => q.orderBy("id").limit(1) }).findOrFail(anna.id);

        expect(loaded.notes.map((n) => n.orm_row)).toEqual([10]);
    });

    it("a column named aggregate keeps its value through a relation count", async () => {
        const anna = await seedWriter();

        expect(await anna.related("notes").count()).toBe(3);
        expect([...(await Note.query().orderBy("id").pluck("aggregate"))]).toEqual([1, 2, 3]);
    });

    it("withCount next to a real column of the alias's name gives the count", async () => {
        const anna = await seedWriter();

        expect((await Writer.withCount("notes").findOrFail(anna.id)).notes_count).toBe(3);
    });
});

describe("mixed-case aliases", () => {
    /**
     * Anna with one post, and Bella with none.
     */
    async function seedAuthors() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await User.create({ name: "Bella", email: "bella@example.com" });
        await Post.create({ user_id: anna.id, title: "a" });
    }

    it("withCount under a camelCase alias, ordered by it", async () => {
        await seedAuthors();

        const users = await User.query().withCount("posts as postsCount").orderByDesc("postsCount").get();

        expect(users.map((u) => [u.name, u.getAttribute("postsCount" as never)])).toEqual([
            ["Anna", 1],
            ["Bella", 0]
        ]);
    });

    it("having() on a withCount alias, snake_case and camelCase", async () => {
        await seedAuthors();

        expect((await User.query().withCount("posts").having("posts_count", ">", 0).get()).map((u) => u.name)).toEqual(["Anna"]);
        expect((await User.query().withCount("posts as postsCount").having("postsCount", ">", 0).get()).map((u) => u.name)).toEqual(["Anna"]);
    });

    it("joinSub under a camelCase alias", async () => {
        await seedAuthors();
        const totals = Post.query().select("user_id").selectRaw("count(*) as n").groupBy("user_id");

        const users = await User.query().joinSub(totals, "postTotals", "postTotals.user_id", "=", "users.id").select("users.*").get();

        expect(users.map((u) => u.name)).toEqual(["Anna"]);
    });
});

describe("schema-qualified table names", () => {
    /**
     * Anna with three events, the last following up the first.
     */
    async function seedEvents() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const first = await AuditEvent.create({ user_id: anna.id, message: "one" });
        await AuditEvent.create({ user_id: anna.id, message: "two" });
        await AuditEvent.create({ user_id: anna.id, message: "three", parent_id: first.id });

        return anna;
    }

    it("eager loads with a per-parent limit, counts and existence of a relation in another schema", async () => {
        await seedEvents();

        const users = await AuditedUser.with({ auditEvents: (q) => q.orderByDesc("id").limit(2) })
            .withCount("auditEvents")
            .whereHas("auditEvents")
            .get();

        expect(users.map((u) => [u.auditEvents.map((e) => e.message), u.getAttribute("auditEvents_count")])).toEqual([[["three", "two"], 3]]);
    });

    it("an aliased query of a schema-qualified model paginates with its relation", async () => {
        await seedEvents();

        const page = await AuditEvent.query().as("e").with("user").paginate(5, 1);

        expect(page.toJSON().total).toBe(3);
        expect(page.items().every((e) => e.user?.name === "Anna")).toBe(true);
    });

    it("a self relation on a schema-qualified table", async () => {
        await seedEvents();

        const followUps = await AuditEvent.whereHas("parent").with("parent").get();

        expect(followUps.map((e) => [e.message, e.parent?.message])).toEqual([["three", "one"]]);
    });

    it("a model on a schema-qualified table creates, counts and filters by a relation to the default schema", async () => {
        const day = await Daily.create({ total: "1.00" });
        await DailyEntry.create({ daily_id: day.id });

        const days = await Daily.query().withCount("entries").whereHas("entries").get();
        expect(days.map((d) => d.getAttribute("entries_count"))).toEqual([1]);

        expect((await Daily.with("entries").firstOrFail()).entries).toHaveLength(1);
    });

    it.runIf(separate)("same-named tables in two schemas: each model reads its own", async () => {
        await Daily.create({ total: "1.00" });
        await PublicDaily.create({ total: "2.00" });
        await PublicDaily.create({ total: "3.00" });

        expect(await Daily.query().count()).toBe(1);
        expect(await PublicDaily.query().count()).toBe(2);
    });
});

describe("text values", () => {
    for (const name of ["O'Brien", "😀 émoji", "‮evil", "COMMIT TRANSACTION", "a.b.c"]) {
        it(`${JSON.stringify(name)} round-trips, with a quoted JSON document`, async () => {
            const row = await Text.create({ name, settings: { quote: 'it\'s "q"' } });

            const back = await Text.findOrFail(row.id);

            expect([back.name, back.settings]).toEqual([name, { quote: 'it\'s "q"' }]);
        });
    }

    it("a null byte round-trips on MySQL and SQL Server, is refused on Postgres and SQLite, and the connection stays usable", async () => {
        const name = "x\u0000y";

        if (dialect === "postgres") {
            await expect(Text.create({ name })).rejects.toThrow(/0x00/);
        } else if (dialect === "sqlite") {
            await expect(Text.create({ name })).rejects.toThrow(/null byte/);
        } else {
            const row = await Text.create({ name });

            expect((await Text.findOrFail(row.id)).name).toBe(name);
        }

        await expect(Text.create({ name: "after" })).resolves.toBeDefined();
    });

    it("emoji and a line separator round-trip in a string column and inside JSON", async () => {
        const message = await Message.create({ body: "Zoë 😀", meta: { mood: "😀", sep: " " } });

        expect((await message.fresh())!).toMatchObject({ body: "Zoë 😀", meta: { mood: "😀", sep: " " } });
    });

    it("whereLike and a JSON path comparison with emoji", async () => {
        await Message.create({ body: "Zoë 😀", meta: { mood: "😀" } });
        await Message.create({ body: "plain", meta: { mood: "ok" } });

        // SQL Server's default collation can't compare characters past the Basic Multilingual Plane, so LIKE matches both
        expect(await Message.query().whereLike("body", "%😀%").count()).toBe(dialect === "mssql" ? 2 : 1);
        expect(await Message.where("meta->mood", "😀").count()).toBe(1);
    });

    it("upsert() keyed by the id writes emoji over a row's text", async () => {
        const { id } = await Message.create({ body: "plain", meta: { mood: "ok" } });

        await Message.upsert([{ id, body: "Zoë 😀😀" }], "id", ["body"]);

        expect((await Message.findOrFail(id)).body).toBe("Zoë 😀😀");
    });
});
