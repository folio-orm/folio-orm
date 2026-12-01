import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { column, Model } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Item, Role, RoleUser, Shipment, User } from "#tests/support/models";
import { schema, sleep, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * upsert(), insertOrIgnore(), firstOrCreate() and updateOrCreate(): rows that give different columns, one key twice in a
 * call, upserts running at once, the unique key a row matches on, what an upsert writes and the count it returns, the
 * errors insertOrIgnore still raises, and matching on a date or a JSON document.
 */

/** People: a unique name and a unique email, for upserts that could match either. */
class Person extends Model.define("people", {
    id: column.id(),
    name: column.string().fillable(),
    email: column.string().fillable(),
    votes: column.integer().default(0).fillable()
}) {
    static override timestamps = false;
}

/** Labels: a unique code. */
class Label extends Model.define("labels", {
    id: column.id(),
    name: column.string().fillable(),
    code: column.string().fillable()
}) {}

/** A ledger day: one row per account and day, under a composite unique index. */
class LedgerDay extends Model.define("ledger_days", {
    id: column.id(),
    account: column.string().fillable(),
    day: column.string().fillable(),
    amount: column.decimal(2).fillable(),
    ...column.timestamps()
}) {}

/** A table whose columns are reserved words. */
class ReservedWords extends Model.define("reserved_words", {
    id: column.id(),
    group: column.string().fillable(),
    order: column.integer().fillable(),
    from: column.integer().fillable()
}) {
    static override timestamps = false;
}

/** Pets: an owner_id with a foreign key to pet_owners. */
class Pet extends Model.define("pets", {
    id: column.id(),
    owner_id: column.integer().fillable(),
    name: column.string().fillable()
}) {}

useOwnTables(["people", "labels", "ledger_days", "reserved_words"], async () => {
    await schema().create("people", (t) => {
        t.id();
        t.string("name").unique();
        t.string("email").unique();
        t.integer("votes").default(0);
    });
    await schema().create("labels", (t) => {
        t.id();
        t.string("name", 20);
        t.string("code", 10).unique();
    });
    await schema().create("ledger_days", (t) => {
        t.id();
        t.string("account", 20);
        t.string("day", 10);
        t.decimal("amount", 20, 2);
        t.timestamps();
        t.unique(["account", "day"]);
    });
    await schema().create("reserved_words", (t) => {
        t.id();
        t.string("group", 20);
        t.integer("order");
        t.integer("from").unique();
    });

    // items.name unique for the length of this file, so items can be upserted by name
    await schema().table("items", (t) => {
        t.unique("name");
    });
});

// pets and pet_owners are only written by a test whose insert fails, so they never need emptying
beforeAll(async () => {
    await schema().dropIfExists("pets");
    await schema().dropIfExists("pet_owners");
    await schema().create("pet_owners", (t) => {
        t.id();
        t.string("name");
    });
    await schema().create("pets", (t) => {
        t.id();
        t.foreignId("owner_id").constrained("pet_owners");
        t.string("name");
    });
});

afterAll(async () => {
    await schema().dropIfExists("pets");
    await schema().dropIfExists("pet_owners");
    await schema().table("items", (t) => {
        t.dropUnique(["name"]);
    });
});

afterEach(() => {
    vi.useRealTimers();
});

describe("rows that give different columns", () => {
    it("a row without some update columns keeps the existing values there", async () => {
        await User.create({ name: "Bella", email: "bella@example.com", votes: 7, country_id: 3 });

        await User.upsert(
            [
                { name: "Anna", email: "anna@example.com", votes: 5, country_id: 1 },
                { name: "Bella 2", email: "bella@example.com" }
            ],
            "email",
            ["name", "votes", "country_id"]
        );

        const bella = await User.where("email", "bella@example.com").firstOrFail();
        expect([bella.name, bella.votes, bella.country_id]).toEqual(["Bella 2", 7, 3]);
        expect((await User.where("email", "anna@example.com").firstOrFail()).votes).toBe(5);
    });

    it("an explicit null is written as null", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", country_id: 1 });

        await User.upsert([{ name: "Anna", email: "anna@example.com", country_id: null }], "email", ["country_id"]);

        expect((await User.where("email", "anna@example.com").firstOrFail()).country_id).toBeNull();
    });

    it("with no update list, each row updates every column it gives, not only the first row's", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });
        await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });

        await User.upsert(
            [
                { name: "Anna 2", email: "anna@example.com" },
                { name: "Bella 2", email: "bella@example.com", votes: 9 }
            ],
            "email"
        );

        const bella = await User.where("email", "bella@example.com").firstOrFail();
        expect([bella.name, bella.votes]).toEqual(["Bella 2", 9]);
    });

    it("a column that only a later row gives is updated", async () => {
        await User.create({ name: "Bella", email: "bella@example.com" });

        await User.upsert(
            [
                { name: "Anna", email: "anna@example.com" },
                { name: "Bella", email: "bella@example.com", votes: 6 }
            ],
            "email"
        );

        expect((await User.where("email", "bella@example.com").firstOrFail()).votes).toBe(6);
    });

    it("a column that only a later row gives is inserted, and a row that leaves it out gets its default", async () => {
        await Person.upsert(
            [
                { name: "Chris", email: "chris@example.com" },
                { name: "Dora", email: "dora@example.com", votes: 9 }
            ],
            "email"
        );

        expect((await Person.where("email", "dora@example.com").firstOrFail()).votes).toBe(9);
        expect((await Person.where("email", "chris@example.com").firstOrFail()).votes).toBe(0);
    });
});

describe("the same key twice in one call", () => {
    it("the last row wins, as one row, the same on every database", async () => {
        await User.upsert(
            [
                { name: "1", email: "anna@example.com" },
                { name: "2", email: "anna@example.com" }
            ],
            "email",
            ["name"]
        );

        expect((await User.where("email", "anna@example.com").firstOrFail()).name).toBe("2");
        expect(await User.query().count()).toBe(1);
    });
});

describe("upserts running at once", () => {
    it("twenty upserts of one new key leave one row and raise no unique violation", async () => {
        const results = await Promise.allSettled(
            Array.from({ length: 20 }, (_, i) => Label.upsert([{ name: `N${i}`, code: "NEW" }], "code", ["name"]))
        );

        expect(results.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
        expect(await Label.where("code", "NEW").count()).toBe(1);
    });

    it("ten upserts of one new row on a composite unique key leave one row and no duplicate-key error", async () => {
        const runs = await Promise.allSettled(
            Array.from({ length: 10 }, () => LedgerDay.upsert([{ account: "B", day: "2026-11-26", amount: "1.00" }], ["account", "day"]))
        );

        expect(runs.filter((r) => r.status === "rejected").map((r) => String((r as PromiseRejectedResult).reason))).toEqual([]);
        expect(await LedgerDay.where("account", "B").count()).toBe(1);
    });
});

describe("the key an upsert matches on", () => {
    it("a row that clashes on another unique column is refused, not merged into that row (MySQL merges it, as documented)", async () => {
        await Person.create({ name: "Anna", email: "anna@example.com", votes: 10 });

        if (dialect === "mysql") {
            // MySQL's on duplicate key update matches every unique index, so the row whose name clashes is updated
            await Person.upsert([{ name: "Anna", email: "new@example.com", votes: 1 }], "email", ["votes"]);

            expect(await Person.query().pluck("votes", "email")).toEqual({ "anna@example.com": 1 });
        } else {
            await expect(Person.upsert([{ name: "Anna", email: "new@example.com", votes: 1 }], "email", ["votes"])).rejects.toThrow(/unique/i);

            expect(await Person.query().pluck("votes", "email")).toEqual({ "anna@example.com": 10 });
        }
    });

    it("matches on a composite unique index, not on the key", async () => {
        await LedgerDay.upsert(
            [
                { account: "A", day: "2026-11-26", amount: "1.00" },
                { account: "A", day: "2026-11-27", amount: "2.00" }
            ],
            ["account", "day"],
            ["amount"]
        );
        await LedgerDay.upsert([{ account: "A", day: "2026-11-26", amount: "5.00" }], ["account", "day"], ["amount"]);

        expect(await LedgerDay.count()).toBe(2);
        expect((await LedgerDay.where({ account: "A", day: "2026-11-26" }).firstOrFail()).amount).toBe("5.00");
    });

    it("rows that carry their auto-increment id update the row they match", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        await User.upsert([{ id: anna.id, name: "Anna B", email: "anna@example.com" }], "email", ["name"]);

        expect((await User.findOrFail(anna.id)).name).toBe("Anna B");
    });

    it("matched on the auto-increment id, a row updates its match and a new row is inserted with the id it gives", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const newId = anna.id + 100;

        const count = await User.upsert(
            [
                { id: anna.id, name: "Anna B", email: "anna@example.com" },
                { id: newId, name: "Bella", email: "bella@example.com" }
            ],
            "id",
            ["name"]
        );

        expect(count).toBe(2);
        expect((await User.findOrFail(anna.id)).name).toBe("Anna B");
        expect((await User.findOrFail(newId)).name).toBe("Bella");
    });

    it("a model with generated unique ids keeps the existing row's key on conflict", async () => {
        const item = await Item.create({ name: "widget" });
        await Shipment.create({ item_id: item.id });

        // the row type asks for an id, though uniqueIds fill it in
        await Item.upsert([{ name: "widget" } as never], "name");

        expect((await Item.where("name", "widget").firstOrFail()).id).toBe(item.id);
        expect((await Shipment.query().with("item").first())!.item).not.toBeNull();
    });
});

describe("what an upsert writes and the count it returns", () => {
    it("keeps created_at, writes false, and counts one row per row written", async () => {
        expect(await User.upsert([{ name: "Anna", email: "anna@example.com", is_admin: true }], "email")).toBe(1);
        const created = (await User.where("email", "anna@example.com").firstOrFail()).created_at;

        // past a second, which MySQL's datetime holds
        await sleep(1100);
        const n = await User.upsert([{ name: "Anna 2", email: "anna@example.com", is_admin: false }], "email");

        const after = await User.where("email", "anna@example.com").firstOrFail();
        expect(after.created_at).toEqual(created);
        expect(after.is_admin).toBe(false);
        expect(after.name).toBe("Anna 2");
        expect(n).toBe(1);
    });

    it("counts one per row inserted or updated, keeps created_at and moves updated_at", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        const day1 = new Date("2026-01-01T00:00:00Z");
        const day2 = new Date("2026-01-02T00:00:00Z");

        vi.setSystemTime(day1);
        await User.create({ name: "Anna", email: "anna@example.com" });

        vi.setSystemTime(day2);
        const n = await User.upsert(
            [
                { name: "Anna 2", email: "anna@example.com" },
                { name: "Bella", email: "bella@example.com" }
            ],
            "email",
            ["name"]
        );

        expect(n).toBe(2);

        const anna = await User.where("email", "anna@example.com").firstOrFail();
        expect(anna.created_at).toEqual(day1);
        expect(anna.updated_at).toEqual(day2);
    });

    it("counts a matched row whose values don't change as one", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-01-02T00:00:00Z"));

        await User.upsert([{ name: "Anna", email: "anna@example.com" }], "email", ["name"]);

        expect(await User.upsert([{ name: "Anna", email: "anna@example.com" }], "email", ["name"])).toBe(1);
    });

    it("an upsert that updates one row returns 1", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });

        expect(await User.upsert([{ name: "A2", email: "anna@example.com" }], "email", ["name"])).toBe(1);
    });

    it("an upsert with nothing to update inserts new rows and leaves existing ones", async () => {
        await Person.create({ name: "Anna", email: "anna@example.com", votes: 10 });

        await Person.upsert(
            [
                { name: "Anna", email: "anna@example.com", votes: 99 },
                { name: "Bella", email: "bella@example.com", votes: 0 }
            ],
            "email",
            []
        );

        expect(await Person.query().orderBy("name").pluck("votes", "name")).toEqual({ Anna: 10, Bella: 0 });
    });

    it("quotes reserved words in the update list", async () => {
        await ReservedWords.create({ group: "a", order: 1, from: 1 });

        await ReservedWords.upsert([{ group: "b", order: 2, from: 1 }], "from", ["group", "order"]);

        const row = await ReservedWords.where("from", 1).firstOrFail();
        expect([row.group, row.order]).toEqual(["b", 2]);
    });

    it("an upsert on a composite key writes a Date column exactly", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const admin = await Role.create({ name: "admin" });
        await anna.related("roles").attach(admin.id);
        const expires = new Date("2027-01-01T00:00:00Z");

        await RoleUser.upsert([{ user_id: anna.id, role_id: admin.id, expires_at: expires }], ["user_id", "role_id"], ["expires_at"]);

        const row = await RoleUser.where("user_id", anna.id).firstOrFail();
        expect(row.expires_at).toEqual(expires);
        expect(await RoleUser.query().count()).toBe(1);
    });
});

describe("insertOrIgnore() skips duplicates only", () => {
    const now = new Date("2026-01-01T00:00:00Z");

    it("returns the number of rows inserted, skipping the duplicate", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });

        const inserted = await User.query().insertOrIgnore([
            { name: "dupe", email: "anna@example.com", created_at: now, updated_at: now },
            { name: "Bella", email: "bella@example.com", created_at: now, updated_at: now }
        ]);

        expect(inserted).toBe(1);
        expect(await User.query().count()).toBe(2);
    });

    it("still refuses a NULL in a NOT NULL column", async () => {
        await expect(
            User.query().insertOrIgnore({ name: null, email: "anna@example.com", created_at: now, updated_at: now } as never)
        ).rejects.toThrow();

        expect(await User.query().count()).toBe(0);
    });

    // SQLite doesn't enforce a varchar's length
    it.skipIf(dialect === "sqlite")("still refuses a value too long for its column", async () => {
        await expect(
            User.query().insertOrIgnore({ name: "x".repeat(300), email: "anna@example.com", created_at: now, updated_at: now })
        ).rejects.toThrow();

        expect(await User.query().count()).toBe(0);
    });

    // SQLite checks foreign keys only with PRAGMA foreign_keys = ON, which the connection doesn't set
    it.skipIf(dialect === "sqlite")("still refuses a row failing its foreign key", async () => {
        await expect(Pet.query().insertOrIgnore([{ owner_id: 999999, name: "orphan" }])).rejects.toThrow();
    });
});

describe("firstOrCreate() and updateOrCreate() matching on a date or a JSON document", () => {
    it("a date in the match finds the row the first call made", async () => {
        for (let i = 0; i < 2; i++) {
            await User.firstOrCreate({ email: "anna@example.com", born_on: new Date("1990-05-01T00:00:00Z") } as never, { name: "Anna" } as never);
        }

        expect(await User.where("email", "anna@example.com").count()).toBe(1);
    });

    it("a JSON document in the match is refused, since a where takes one value per column, and creates nothing", async () => {
        await expect(User.updateOrCreate({ email: "anna@example.com", settings: { a: 1 } } as never, { name: "Anna" } as never)).rejects.toThrow(
            /got an object for \[settings\], where one value belongs/
        );

        expect(await User.where("email", "anna@example.com").count()).toBe(0);
    });
});
