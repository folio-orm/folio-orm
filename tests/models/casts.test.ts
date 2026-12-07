import { beforeEach, describe, expect, it } from "vitest";
import { column, db, Hash, Model, sql, Collection } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Address, Country, Item, Order, Post, Role, Shipment, User, Vault } from "#tests/support/models";
import { kysely, run, schema, sleep, useOwnTables, useQueryLog } from "#tests/support/helpers";

useDatabase();
const queries = useQueryLog();

/*
 * Casts on save and read: JSON documents written by every kind of query, hashed and encrypted columns, decimals and
 * bigints past what a JavaScript number holds, saves that change nothing, undefined and null values, keys set before
 * the insert, attributes a query computes, enum values, the mass-assignment guard and the type each read path gives.
 */

/** A note with a JSON body, an encrypted secret and a hashed pin. */
class Note extends Model.define("notes", {
    id: column.id(),
    title: column.string().fillable(),
    body: column.json<unknown>().nullable().fillable(),
    secret: column.string().nullable().fillable().encrypted(),
    pin: column.string().nullable().fillable().hashed()
}) {}

/** A child row of a parent with a bigint key. */
class BigChild extends Model.define("big_children", {
    id: column.id(),
    big_parent_id: column.integer().fillable(),
    name: column.string().fillable()
}) {}

/** A row with an auto-incrementing bigint key. */
class BigParent extends Model.define("big_parents", {
    id: column.id(),
    name: column.string().fillable()
}) {
    declare children: Collection<BigChild>;

    /**
     * The parent's children.
     */
    relations() {
        return { children: this.hasMany(() => BigChild, "big_parent_id") };
    }
}

/** A coupon whose string key a listener sets. */
class Coupon extends Model.define("coupons", {
    code: column.string().primary(),
    title: column.string().fillable()
}) {
    /**
     * New coupons get a code from a listener.
     */
    static override booted(): void {
        this.creating((coupon) => {
            coupon.code ??= `CPN-${crypto.randomUUID()}`;
        });
    }
}

/** A ledger line with bigint keys and amounts, under a parent line. */
class LedgerLine extends Model.define("ledger_lines", {
    id: column.integer().primary(),
    amount: column.integer().fillable(),
    parent_id: column.integer().nullable().fillable()
}) {
    static override timestamps = false;
    static override incrementing = false;

    declare children: Collection<LedgerLine>;

    /**
     * The lines below this one.
     */
    relations() {
        return { children: this.hasMany(() => LedgerLine, "parent_id") };
    }
}

/** A ledger keyed by a bigint id that the application makes. */
class Ledger extends Model.define("ledgers", {
    id: column.integer().primary(),
    name: column.string().fillable()
}) {
    static override incrementing = false;

    declare entries: Collection<LedgerEntry>;

    /**
     * The ledger's entries.
     */
    relations() {
        return { entries: this.hasMany(() => LedgerEntry, "ledger_id") };
    }
}

/** An entry of a ledger, through a bigint foreign key, with a decimal(30, 2) amount. */
class LedgerEntry extends Model.define("ledger_entries", {
    id: column.id(),
    ledger_id: column.integer().fillable(),
    amount: column.decimal(2).fillable()
}) {
    declare ledger: Ledger | null;

    /**
     * The entry's ledger.
     */
    relations() {
        return { ledger: this.belongsTo(() => Ledger, "ledger_id") };
    }
}

/** A rate stored in the schema builder's float() column. */
class Rate extends Model.define("rates", {
    id: column.id(),
    rate: column.float().fillable()
}) {}

/** A tally whose numbers get their type from `casts` alone: units as "integer", ratio as "float". */
class Tally extends Model.define("tallies", {
    id: column.id(),
    units: column.integer().nullable().fillable(),
    ratio: column.float().nullable().fillable()
}) {
    static override casts = { units: "integer", ratio: "float" } as const;
}

/** A task whose state is an enum with a space and apostrophes in its values. */
class Task extends Model.define("tasks", {
    id: column.id(),
    state: column.enum(["on hold", "it's done", "o'clock's"]).fillable()
}) {}

/** A bank account (the shared bank_accounts table) with an enum array column. */
class Account extends Model.define("bank_accounts", {
    id: column.id(),
    customer_id: column.string().fillable(),
    number: column.string().fillable(),
    type: column.string().fillable(),
    status: column.string().default("active"),
    balance: column.decimal(2).default("0.00"),
    is_dormant: column.boolean().default(false),
    roles: column.enum(["teller", "auditor"]).array().nullable().fillable(),
    ...column.timestamps()
}) {}

const mutated: unknown[] = [];

/** Users over the users table whose email mutator writes down what it was called with. */
class TrackedUser extends Model.table("users") {
    static override fillable = ["name", "email", "country_id"];
    static override mutators = {
        email: (value: string) => {
            mutated.push(value);

            return value.trim().toLowerCase();
        }
    };
}

useOwnTables(["notes", "big_parents", "big_children", "coupons", "ledger_lines", "ledgers", "ledger_entries", "rates", "tasks"], async () => {
    await schema().create("notes", (t) => {
        t.id();
        t.string("title").unique();
        t.json("body").nullable();
        t.text("secret").nullable();
        t.string("pin").nullable();
    });
    await schema().create("big_parents", (t) => {
        t.bigIncrements("id");
        t.string("name");
    });
    await schema().create("big_children", (t) => {
        t.id();
        t.bigInteger("big_parent_id");
        t.string("name");
    });
    await schema().create("coupons", (t) => {
        t.string("code", 100).primary();
        t.string("title");
    });
    await run("create table ledger_lines (id bigint primary key, amount bigint not null, parent_id bigint null)");
    await schema().create("ledgers", (t) => {
        t.bigInteger("id").primary();
        t.string("name");
    });
    await schema().create("ledger_entries", (t) => {
        t.id();
        t.bigInteger("ledger_id");
        t.decimal("amount", 30, 2).default("0.00");
    });
    await schema().create("rates", (t) => {
        t.id();
        t.float("rate");
    });
    await schema().create("tasks", (t) => {
        t.id();
        t.enum("state", ["on hold", "it's done", "o'clock's"]);
    });
});

useOwnTables(["tallies"], async () => {
    await schema().create("tallies", (t) => {
        t.id();
        t.integer("units").nullable();
        t.double("ratio").nullable();
    });
});

beforeEach(() => {
    mutated.length = 0;
});

/** 2^53 + 1: a double can't hold it. */
const BIG = "9007199254740993";

/**
 * The refusal SQLite gives for a decimal it would store as another number.
 */
function sqliteRefusal(exact: string, kept: string, columnName: string): RegExp {
    const message = `SQLite keeps a decimal as a float, so ${exact} would be stored as ${kept} in [${columnName}]`;

    return new RegExp(message.replace(/[.[\]]/g, "\\$&"));
}

/**
 * The stored value of one note column, as the database holds it.
 */
async function stored(id: number, columnName: "body" | "secret" | "pin"): Promise<unknown> {
    const { rows } = await sql<Record<string, unknown>>`select ${sql.ref(columnName)} from notes where id = ${id}`.execute(kysely());

    return rows[0]![columnName];
}

/**
 * A parent with the id 2^53 + 1 and a child pointing at it, written as SQL literals so no digit is lost on the way in.
 */
async function seedBigParent(): Promise<void> {
    const insert = `insert into big_parents (id, name) values (${BIG}, 'big')`;

    if (dialect === "mssql") {
        await run(`set identity_insert big_parents on; ${insert}; set identity_insert big_parents off`);
    } else {
        await run(insert);
    }

    await run(`insert into big_children (big_parent_id, name) values (${BIG}, 'child')`);
}

/**
 * A decimal rounded half away from zero to 2 places, from its text (no floats).
 */
function round2(text: string): string {
    const negative = text.startsWith("-");
    const [whole, fraction = ""] = text.replace("-", "").split(".");
    const cents = BigInt(whole! + fraction.padEnd(3, "0").slice(0, 3));
    const rounded = (cents + 5n) / 10n;
    const digits = rounded.toString().padStart(3, "0");

    return `${negative && rounded !== 0n ? "-" : ""}${digits.slice(0, -2)}.${digits.slice(-2)}`;
}

/**
 * Anna's order of 123456789012345678.91: 20 significant digits.
 */
async function bigOrder() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });

    return Order.create({ user_id: anna.id, total: "123456789012345678.91" });
}

describe("JSON values written by query methods", () => {
    it("update() of a JSON column with an object reads back the same object", async () => {
        const note = await Note.create({ title: "A", body: null });

        await Note.where("id", note.id).update({ body: { theme: "dark", tags: ["a"] } });

        expect((await Note.findOrFail(note.id)).body).toEqual({ theme: "dark", tags: ["a"] });
    });

    it("update() of a JSON column with an array reads back the same array", async () => {
        const note = await Note.create({ title: "A", body: null });

        await Note.where("id", note.id).update({ body: ["a", "b"] });

        expect((await Note.findOrFail(note.id)).body).toEqual(["a", "b"]);
    });

    it("insert() of a JSON column with an array of objects reads back the same", async () => {
        await Note.insert([{ title: "J", body: [{ x: 1 }] }]);

        expect((await Note.where("title", "J").firstOrFail()).body).toEqual([{ x: 1 }]);
    });

    it("upsert() of a JSON column inserts and then updates the document", async () => {
        await Note.upsert([{ title: "K", body: { theme: "x" } }], "title", ["body"]);
        await Note.upsert([{ title: "K", body: { theme: "y" } }], "title", ["body"]);

        expect((await Note.where("title", "K").firstOrFail()).body).toEqual({ theme: "y" });
    });

    it("insertOrIgnore() of a JSON column reads back the same document", async () => {
        await Note.query().insertOrIgnore([{ title: "L", body: { a: 1 } }]);

        expect((await Note.where("title", "L").firstOrFail()).body).toEqual({ a: 1 });
    });

    it("updateOrInsert() of a JSON column reads back the same document", async () => {
        await Note.query().updateOrInsert({ title: "M" }, { body: { a: 1 } });
        await Note.query().updateOrInsert({ title: "M" }, { body: { a: 2 } });

        expect((await Note.where("title", "M").firstOrFail()).body).toEqual({ a: 2 });
    });

    it("a model update() with JSON keys leaves no `column->key` attribute and keeps the other keys", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", settings: { lang: "fr" } });

        await anna.update({ "settings->theme": "light", "settings->size": 2 } as never);

        expect(Object.keys(anna.getAttributes())).not.toContain("settings->theme");
        expect(anna.settings).toMatchObject({ theme: "light", size: 2, lang: "fr" });
        expect((await User.findOrFail(anna.id)).settings).toMatchObject({ theme: "light", size: 2, lang: "fr" });
    });
});

describe("JSON documents", () => {
    for (const value of ["123", "hello", "true", "null", 123, true, [1], { a: "1" }]) {
        it(`${JSON.stringify(value)} in a defined model's JSON column reads back as the same value`, async () => {
            const note = await Note.create({ title: `v ${JSON.stringify(value)}`, body: value });

            expect((await Note.findOrFail(note.id)).body).toEqual(value);
        });
    }

    it("setting a JSON column to null stores SQL NULL", async () => {
        const nia = await User.create({ name: "Nia", email: "nia@example.com", settings: { a: 1 } });

        await nia.update({ settings: null });

        expect(await db().selectFrom("users").select("settings").where("id", "=", nia.id).executeTakeFirst()).toEqual({ settings: null });
        expect(await User.whereNull("settings").count()).toBe(1);
    });

    it("an empty array and an empty object round-trip", async () => {
        const nia = await User.create({ name: "Nia", email: "nia@example.com", settings: { a: 1 } });

        await nia.update({ settings: [] });

        expect((await nia.fresh())!.settings).toEqual([]);
        expect(await User.query().whereJsonLength("settings", 0).count()).toBe(1);
        expect(await User.whereNotNull("settings").count()).toBe(1);

        await nia.update({ settings: {} });

        expect((await nia.fresh())!.settings).toEqual({});
    });

    it("after create() and after a read, the model holds what JSON stores: a date string, nulls for undefined and NaN", async () => {
        const settings = { since: new Date("2026-01-01T00:00:00Z"), list: [1, undefined], ratio: NaN, x: 1.1 };
        const anna = await User.create({ name: "Anna", email: "anna@example.com", settings: settings as never });

        expect(anna.isDirty()).toBe(false);

        await anna.refresh();

        expect(anna.settings).toEqual({ since: "2026-01-01T00:00:00.000Z", list: [1, null], ratio: null, x: 1.1 });

        anna.settings = { ...(anna.settings as object) } as never;

        expect(anna.isDirty("settings")).toBe(false);
    });

    it("a bigint inside JSON is refused on save with a clear error", async () => {
        await expect(User.create({ name: "Bella", email: "bella@example.com", settings: { big: 10n } as never })).rejects.toThrow();
        expect(await User.query().count()).toBe(0);
    });
});

describe("hashed and encrypted columns", () => {
    it("update() of a hashed column never stores the clear text", async () => {
        const note = await Note.create({ title: "A", pin: "1234" });

        await Note.where("id", note.id).update({ pin: "5678" });

        expect(await stored(note.id, "pin")).not.toBe("5678");
    });

    it("update() of an encrypted column never stores the clear text", async () => {
        const note = await Note.create({ title: "A", secret: "first" });

        await Note.where("id", note.id).update({ secret: "second" });

        expect(await stored(note.id, "secret")).not.toBe("second");
        expect((await Note.findOrFail(note.id)).secret).toBe("second");
    });

    it("update() of a user's hashed password and a vault's encrypted secret never stores the clear text", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", password: "first" });

        await User.where("id", anna.id).update({ password: "secret" });

        const row = await db().selectFrom("users").select("password").where("id", "=", anna.id).executeTakeFirstOrThrow();
        expect(row.password).not.toBe("secret");

        const vault = await Vault.create({ secret: "a" });

        await Vault.where("id", vault.id).update({ secret: "b" });

        const kept = await db().selectFrom("vaults").select("secret").where("id", "=", vault.id).executeTakeFirstOrThrow();
        expect(kept.secret).not.toBe("b");
    });

    it("saving other columns keeps the hash; an existing hash is stored as it is", async () => {
        const harry = await User.create({ name: "Harry", email: "harry@example.com", password: "pw" });
        const hash = (await User.findOrFail(harry.id)).getAttributes().password as string;

        expect(hash).not.toBe("pw");

        harry.name = "Harry 2";
        await harry.save();

        expect((await User.findOrFail(harry.id)).getAttributes().password).toBe(hash);

        const copy = await User.create({ name: "Vera", email: "vera@example.com", password: hash });

        expect(Hash.check("pw", (await User.findOrFail(copy.id)).getAttributes().password as string)).toBe(true);
    });
});

describe("decimals", () => {
    it("decimals round half away from zero and keep their sign: 0.005, -0.005, -0.01", async () => {
        for (const value of ["-0.01", "0.005", "-0.005", "12.345"]) {
            const user = await User.create({ name: value, email: `${value}@example.com`, balance: value });

            expect((await user.fresh())!.balance).toBe(round2(value));
        }
    });

    it("a decimal reads back as the text it was saved with: 97.43", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        await Order.create({ user_id: anna.id, total: "97.43" });

        expect((await Order.query().latest("id").firstOrFail()).total).toBe("97.43");
    });

    it("a negative balance compares below the text '0'", async () => {
        await User.create({ name: "Owing", email: "owing@example.com", balance: "-0.01" });
        await User.create({ name: "Even", email: "even@example.com", balance: "0" });

        expect(await User.where("balance", "<", "0").count()).toBe(1);
        expect(await User.where("balance", "0").count()).toBe(1);
        expect(await User.where("balance", "0.00").count()).toBe(1);
    });

    it.each(["", " ", "-", "+", ".", "-."])("a value with no digits (%j) is refused however it's written, never saved as zero", async (value) => {
        const refusal = `"${value.trim()}" is not a decimal number.`;
        const anna = await User.create({ name: "Anna", email: "anna@example.com", balance: "5.00" });
        const bella = { name: "Bella", email: "bella@example.com", balance: value };

        expect(() => new User(bella)).toThrow(refusal);
        expect(() => anna.setAttribute("balance", value)).toThrow(refusal);
        await expect(User.create(bella)).rejects.toThrow(refusal);
        await expect(User.query().insert(bella)).rejects.toThrow(refusal);
        await expect(User.query().upsert([bella], ["email"], ["balance"])).rejects.toThrow(refusal);
        await expect((async () => (await User.findOrFail(anna.id)).update({ balance: value }))()).rejects.toThrow(refusal);
        await expect(User.where("id", anna.id).update({ balance: value })).rejects.toThrow(refusal);

        expect((await User.query().get()).map((user) => [user.name, user.balance])).toEqual([["Anna", "5.00"]]);
    });

    it("a number with no whole part or no decimals, a sign or spaces around it is still a number", async () => {
        const numbers = { ".5": "0.50", "-.5": "-0.50", "5.": "5.00", "+5": "5.00", "0": "0.00", "-0": "0.00", " 12.5 ": "12.50" };

        for (const [value, kept] of Object.entries(numbers)) {
            expect(new User({ balance: value }).balance).toBe(kept);
        }

        expect(new User({ balance: null }).balance).toBeNull();
        expect(new User({ balance: 0 }).balance).toBe("0.00");
    });

    it("a float() column finds the row it stored 0.1 into, by its single-precision value on MySQL and SQL Server", async () => {
        await Rate.create({ rate: 0.1 });

        if (dialect === "mysql" || dialect === "mssql") {
            // float() is single precision there, as the column types table says: the column keeps the float32 nearest
            // 0.1, which the double 0.1 isn't equal to
            expect(await Rate.where("rate", 0.1).count()).toBe(0);
            expect(await Rate.where("rate", Math.fround(0.1)).count()).toBe(1);
        } else {
            expect(await Rate.where("rate", 0.1).count()).toBe(1);
        }

        // SQL Server's driver reads the float32 as it is; MySQL sends it as the text 0.1
        expect((await Rate.query().firstOrFail()).rate).toBe(dialect === "mssql" ? Math.fround(0.1) : 0.1);
    });
});

describe("integer and float casts", () => {
    it.each(["", " ", "-", "abc"])("a value with no number in it (%j) is refused, never saved as 0", async (value) => {
        const kept = await Tally.create({ units: 5, ratio: 1.5 });
        const refusals = { units: `"${value.trim()}" is not an integer.`, ratio: `"${value.trim()}" is not a number.` };

        for (const [key, refusal] of Object.entries(refusals)) {
            const bad = { [key]: value };

            expect(() => new Tally(bad)).toThrow(refusal);
            expect(() => kept.setAttribute(key, value)).toThrow(refusal);
            await expect(Tally.create(bad)).rejects.toThrow(refusal);
            await expect(Tally.query().insert(bad)).rejects.toThrow(refusal);
            await expect((async () => (await Tally.findOrFail(kept.id)).update(bad))()).rejects.toThrow(refusal);
            await expect(Tally.where("id", kept.id).update(bad)).rejects.toThrow(refusal);
        }

        expect((await Tally.query().get()).map((tally) => [tally.units, tally.ratio])).toEqual([[5, 1.5]]);
    });

    it("numbers, numeric text with a sign or spaces, and the float spellings still work", async () => {
        const units = { "7": 7, " -3 ": -3, "+4": 4, "0": 0 };

        for (const [value, kept] of Object.entries(units)) {
            expect(new Tally({ units: value }).units).toBe(kept);
        }

        expect(new Tally({ units: 7.9 }).units).toBe(7);
        expect(new Tally({ units: null }).units).toBeNull();

        const ratios = { "1.5": 1.5, " -2 ": -2, ".5": 0.5, Infinity: Infinity, "-Infinity": -Infinity };

        for (const [value, kept] of Object.entries(ratios)) {
            expect(new Tally({ ratio: value }).ratio).toBe(kept);
        }

        expect(new Tally({ ratio: "NaN" }).ratio).toBeNaN();
        expect(new Tally({ ratio: 0 }).ratio).toBe(0);
        expect(new Tally({ ratio: null }).ratio).toBeNull();
    });
});

describe("decimals past 15 significant digits", () => {
    it("a decimal(20,2) reads back exactly", async () => {
        if (dialect === "sqlite") {
            await expect(bigOrder()).rejects.toThrow(sqliteRefusal("123456789012345678.91", "123456789012345680.00", "total"));
            expect(await Order.query().count()).toBe(0);

            return;
        }

        const order = await bigOrder();
        const read = (await Order.findOrFail(order.id)).total;

        if (dialect === "mssql") {
            // SQL Server's driver reads a decimal as a JavaScript number, exact to 15 significant digits
            expect(read.slice(0, 15)).toBe("123456789012345");
        } else {
            expect(read).toBe("123456789012345678.91");
        }

        expect(await Order.query().max("total")).toBe("123456789012345678.91");
    });

    it("a large decimal keeps every digit through a model read and a plain read", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        if (dialect === "sqlite") {
            await expect(Order.create({ user_id: anna.id, total: "123456789012345678.10" })).rejects.toThrow(
                sqliteRefusal("123456789012345678.10", "123456789012345680.00", "total")
            );

            return;
        }

        const order = await Order.create({ user_id: anna.id, total: "123456789012345678.10" });
        const model = (await Order.findOrFail(order.id)).total;
        const plain = (await Order.query().whereKey(order.id).plain().first())!.total;

        if (dialect === "mssql") {
            // SQL Server's driver reads a decimal as a JavaScript number, exact to 15 significant digits
            expect([model.slice(0, 15), plain.slice(0, 15)]).toEqual(["123456789012345", "123456789012345"]);
        } else {
            expect([model, plain]).toEqual(["123456789012345678.10", "123456789012345678.10"]);
        }
    });

    it("increment() of a decimal(20,2) is exact (checked with sum(), exact text on every database)", async () => {
        if (dialect === "sqlite") {
            await expect(bigOrder()).rejects.toThrow(sqliteRefusal("123456789012345678.91", "123456789012345680.00", "total"));

            return;
        }

        const order = await bigOrder();

        await order.increment("total", "0.10");

        expect(await Order.query().sum("total")).toBe("123456789012345679.01");
    });

    it("increment() of a large decimal by 0.10 is exact in the database and on the model", async () => {
        if (dialect === "sqlite") {
            await expect(LedgerEntry.create({ ledger_id: 1, amount: "99999999999999999.95" })).rejects.toThrow(
                sqliteRefusal("99999999999999999.95", "100000000000000000.00", "amount")
            );

            return;
        }

        const entry = await LedgerEntry.create({ ledger_id: 1, amount: "99999999999999999.95" });

        await entry.increment("amount", "0.10");

        // SQL Server's driver reads the inserted decimal back as a number, so the model starts inexact there
        if (dialect !== "mssql") {
            expect(entry.amount).toBe("100000000000000000.05");
        }

        const text =
            dialect === "mysql" ? sql`cast(amount as char)` : dialect === "mssql" ? sql`cast(amount as varchar(50))` : sql`cast(amount as text)`;
        const { rows } = await sql<{ t: unknown }>`select ${text} as t from ledger_entries`.execute(kysely());

        expect(String(rows[0]!.t)).toBe("100000000000000000.05");
    });

    it("where() compares a decimal(20,2) exactly", async () => {
        if (dialect === "sqlite") {
            await expect(bigOrder()).rejects.toThrow(sqliteRefusal("123456789012345678.91", "123456789012345680.00", "total"));

            return;
        }

        await bigOrder();

        expect(await Order.where("total", "123456789012345678.91").count()).toBe(1);
        expect(await Order.where("total", "123456789012345678.90").count()).toBe(0);
    });
});

describe("bigint values past 2^53", () => {
    it("the key of a row past 2^53 reads back exactly", async () => {
        await seedBigParent();

        const parent = await BigParent.query().firstOrFail();

        expect(String(parent.getKey())).toBe(BIG);
    });

    it("a key past 2^53 finds its row with findOrFail() and whereKey()", async () => {
        await seedBigParent();

        const parent = await BigParent.findOrFail(BIG as never);

        expect(String(parent.id)).toBe(BIG);
        expect(await BigParent.whereKey([BIG as never]).count()).toBe(1);
    });

    it("a hasMany from a key past 2^53 loads its child", async () => {
        await seedBigParent();

        const parent = await BigParent.with("children").firstOrFail();

        expect(parent.children.length).toBe(1);
    });

    it("paginate's total is a number", async () => {
        await seedBigParent();

        expect(typeof (await BigParent.query().paginate(10, 1)).toJSON().total).toBe("number");
    });

    it("keys and amounts past 2^53 read back exactly, and find their rows", async () => {
        await run("insert into ledger_lines (id, amount) values (9007199254740993, 9007199254740995)");
        await run("insert into ledger_lines (id, amount, parent_id) values (9007199254740997, 1, 9007199254740993)");

        const line = await LedgerLine.findOrFail(BIG as never);

        expect(String(line.id)).toBe(BIG);
        expect(String(line.amount)).toBe("9007199254740995");
        expect(
            await LedgerLine.query()
                .whereKey([BIG as never])
                .count()
        ).toBe(1);
        expect((await LedgerLine.query().with("children").findOrFail(line.id)).children).toHaveLength(1);
    });

    it("increment() of a bigint past 2^53 is exact", async () => {
        await run("insert into ledger_lines (id, amount) values (1, 9007199254740995)");

        const line = await LedgerLine.findOrFail(1);
        await line.increment("amount", 2);

        expect(String((await line.fresh())!.amount)).toBe("9007199254740997");
    });

    it("a number past int32 binds as a bigint", async () => {
        await run("insert into ledger_lines (id, amount) values (1, 5000000000)");

        expect(await LedgerLine.where("amount", ">", 3_000_000_000).count()).toBe(1);
    });

    it("a bigint key past 2^53 that the application makes reads back with every digit", async () => {
        await Ledger.forceCreate({ id: BIG as never, name: "big" });

        const ledger = await Ledger.findOrFail(BIG as never);

        expect(String(ledger.id)).toBe(BIG);
        expect((await Ledger.query().pluck("id")).map(String)).toEqual([BIG]);
    });

    it("belongsTo and hasMany load through a bigint key past 2^53", async () => {
        await Ledger.forceCreate({ id: BIG as never, name: "big" });
        await Ledger.forceCreate({ id: "9007199254740992" as never, name: "neighbour" });
        await LedgerEntry.create({ ledger_id: BIG as never, amount: "1.00" });

        expect((await LedgerEntry.with("ledger").firstOrFail()).ledger?.name).toBe("big");

        const ledgers = await Ledger.with("entries").orderBy("name").get();

        expect(ledgers.map((l) => [l.name, l.entries.length])).toEqual([
            ["big", 1],
            ["neighbour", 0]
        ]);
        expect((await Ledger.whereHas("entries").get()).map((l) => l.name)).toEqual(["big"]);
    });

    it("a model read with a bigint key past 2^53 updates its own row", async () => {
        await Ledger.forceCreate({ id: BIG as never, name: "big" });
        await Ledger.forceCreate({ id: "9007199254740992" as never, name: "neighbour" });

        const ledger = await Ledger.where("name", "big").firstOrFail();
        await ledger.update({ name: "renamed" });

        expect((await Ledger.query().orderBy("id").pluck("name")).sort()).toEqual(["neighbour", "renamed"]);
    });

    it("cursorPaginate pages through bigint keys past 2^53", async () => {
        for (const id of ["9007199254740993", "9007199254740995", "9007199254740997"]) {
            await Ledger.forceCreate({ id: id as never, name: id });
        }

        const seen: string[] = [];
        let page = await Ledger.query().orderBy("id").cursorPaginate(1);

        for (let guard = 0; guard < 6; guard++) {
            seen.push(...page.items().map((l) => l.name));

            const next = page.nextCursor();

            if (!next) {
                break;
            }

            page = await Ledger.query().orderBy("id").cursorPaginate(1, next);
        }

        expect(seen).toEqual(["9007199254740993", "9007199254740995", "9007199254740997"]);
    });
});

describe("saving a model that hasn't changed", () => {
    it("the same null, JSON, decimal and date are not changes", async () => {
        const anna = await User.create({
            name: "Anna",
            email: "anna@example.com",
            settings: { b: 1, a: [1, 2] },
            balance: "10.50",
            born_on: "1990-05-17"
        });
        await Post.create({ user_id: anna.id, title: "a" });

        const user = await User.query().with("posts").findOrFail(anna.id);
        user.country_id = null;
        user.settings = { b: 1, a: [1, 2] };
        user.balance = "10.5";
        user.born_on = new Date(user.born_on!.getTime());

        expect(user.getDirty()).toEqual({});

        // MySQL and SQLite keep whole seconds: wait past one, so a write would move updated_at
        const stamp = user.updated_at;
        await sleep(1100);
        await user.save();
        await user.push();

        expect((await user.fresh())!.updated_at).toEqual(stamp);
    });

    it("the same boolean, decimal, date and JSON assigned again are not changes, and save() runs no UPDATE", async () => {
        const created = await User.create({
            name: "Anna",
            email: "anna@example.com",
            is_admin: true,
            balance: "10.50",
            born_on: "1990-05-17",
            settings: { b: 1, a: { d: 2, c: [1, 2] }, n: 1.5 }
        });

        const user = await User.findOrFail(created.id);
        user.is_admin = Boolean(user.is_admin);
        user.balance = "10.5";
        user.born_on = new Date(user.born_on!.getTime());
        user.settings = JSON.parse(JSON.stringify({ a: { c: [1, 2], d: 2 }, n: 1.5, b: 1 }));

        expect(user.getDirty()).toEqual({});

        const before = user.updated_at;
        await user.save();

        expect(user.updated_at).toEqual(before);
        expect((await User.findOrFail(user.id)).updated_at).toEqual(before);
    });

    it("a bigint read as text and given again as a number is not a change", async () => {
        await run("insert into ledger_lines (id, amount) values (1, 5)");

        const line = await LedgerLine.findOrFail(1);
        line.amount = 5;

        expect(line.getDirty()).toEqual({});
    });

    it("a value object of a multi-column cast, equal to the one read, is not a change", async () => {
        const item = await Item.create({ name: "box" });
        const made = new Shipment({ item_id: item.id });
        made.address = new Address("1 High Street", "London");
        await made.save();

        const shipment = await Shipment.firstOrFail();
        shipment.address = new Address(shipment.address!.line, shipment.address!.city);

        expect(shipment.isDirty()).toBe(false);
    });
});

describe("undefined in fill(), update() and create()", () => {
    it("fill() with an undefined mutated attribute never calls the mutator with undefined", async () => {
        const anna = await TrackedUser.create({ name: "Anna", email: "anna@example.com" });
        mutated.length = 0;

        anna.fill({ name: "Anna B", email: undefined } as never);

        expect(mutated).not.toContain(undefined);
        expect(anna.email).toBe("anna@example.com");
    });

    it("after saving an undefined attribute, the model and the row agree", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: 7 });

        anna.fill({ name: "Anna B", country_id: undefined } as never);
        await anna.save();

        expect(anna.country_id).toBe((await User.findOrFail(anna.id)).country_id);
    });

    it("updateOrCreate() with an undefined value gives null, as stored", async () => {
        const zoe = await User.updateOrCreate({ email: "zoe@example.com" }, { name: "Zoe", country_id: undefined } as never);

        expect((await User.findOrFail(zoe.id)).country_id).toBeNull();

        // MySQL holds what it sent after an insert, so only the stored row is checked there
        if (dialect !== "mysql") {
            expect(zoe.country_id).toBeNull();
        }
    });

    it("update() on a model with undefined values leaves those columns as they are", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" }, born_on: "1990-05-17" });

        await anna.update({ name: undefined, settings: undefined, born_on: undefined } as never);

        const back = await User.findOrFail(anna.id);
        expect([back.name, back.settings, back.born_on?.toISOString().slice(0, 10)]).toEqual(["Anna", { theme: "dark" }, "1990-05-17"]);
        expect(anna.isDirty()).toBe(false);
    });

    it("update() on a query with undefined values only changes the others", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" } });

        await User.where("id", anna.id).update({ name: undefined, settings: undefined, votes: 2 } as never);

        const back = await User.findOrFail(anna.id);
        expect([back.name, back.settings, back.votes]).toEqual(["Anna", { theme: "dark" }, 2]);
    });

    it("a mass update whose only value is undefined sends no UPDATE and changes nothing", async () => {
        await Country.create({ name: "United Kingdom", code: "GB" });
        queries.length = 0;

        expect(await Country.where("code", "GB").update({ name: undefined } as never)).toBe(0);
        expect(queries.filter((q) => /^update/i.test(q.sql))).toEqual([]);
        expect((await Country.where("code", "GB").firstOrFail()).name).toBe("United Kingdom");
    });

    it("create() with an undefined value stores NULL for a nullable column", async () => {
        const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: undefined });

        expect((await bella.fresh())!.country_id).toBeNull();
    });
});

describe("updating to null", () => {
    it("a nullable foreign key and a timestamp can be set to null", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        const post = await Post.create({ user_id: anna.id, title: "Out", published_at: new Date() });

        await anna.update({ country_id: null });

        expect((await User.findOrFail(anna.id)).country_id).toBeNull();

        await post.update({ published_at: null });

        expect((await Post.findOrFail(post.id)).published_at).toBeNull();
    });
});

describe("keys and defaults after the insert", () => {
    it("a column with only a database default is on the model after create (MySQL: documented as not sent back)", async () => {
        const nina = await User.create({ name: "Nina", email: "nina@example.com" });
        const oscar = await User.updateOrCreate({ email: "oscar@example.com" }, { name: "Oscar" });

        if (dialect === "mysql") {
            expect(nina.status).toBeUndefined();
            expect(oscar.status).toBeUndefined();
        } else {
            expect(nina.status).toBe("active");
            expect(oscar.status).toBe("active");
        }
    });

    it("a string key set in a creating listener is kept", async () => {
        const coupon = await Coupon.create({ title: "x" });

        expect(coupon.code).toMatch(/^CPN-/);
        expect((await Coupon.findOrFail(coupon.code)).title).toBe("x");
    });

    it("changing the primary key in save() updates the row under its old key, and the next save uses the new key (SQL Server: a clear error)", async () => {
        const country = await Country.create({ name: "X", code: "XX" });
        const old = country.id;
        country.id = old + 1000;

        if (dialect === "mssql") {
            await expect(country.save()).rejects.toThrow(/identity/i);

            return;
        }

        await country.save();

        expect(await Country.find(old)).toBeNull();
        expect((await Country.findOrFail(old + 1000)).code).toBe("XX");

        country.name = "Y";
        await country.save();

        expect((await Country.findOrFail(old + 1000)).name).toBe("Y");
    });
});

describe("attributes from counts, joins and raw selects are never written back", () => {
    /**
     * Anna with a post and a role.
     */
    async function seedAnna() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "P" });

        const role = await Role.create({ name: "admin" });
        await anna.related("roles").attach(role.id);

        return anna;
    }

    it("loadCount() leaves the model clean and save() writes only what changed", async () => {
        const seeded = await seedAnna();
        const user = await User.withCount("posts").select("users.*").selectRaw("1 as extra").findOrFail(seeded.id);
        await user.loadCount("roles");

        expect(user.isDirty()).toBe(false);

        user.name = "x";
        queries.length = 0;
        await user.save();

        const update = queries.find((q) => /^update/i.test(q.sql))!;
        expect(update.sql).not.toMatch(/posts_count|roles_count|extra/);
    });

    it("replicate() of a model with counts and raw selects saves a copy without those columns", async () => {
        const seeded = await seedAnna();
        const user = await User.withCount("posts").select("users.*").selectRaw("1 as extra").findOrFail(seeded.id);
        await user.loadCount("roles");

        const copy = user.replicate();
        copy.email = "copy@example.com";
        await copy.save();

        expect(await User.where("email", "copy@example.com").exists()).toBe(true);
    });

    it("push() of a model with counts writes no count columns", async () => {
        const seeded = await seedAnna();
        const user = await User.withCount("posts").with("posts").findOrFail(seeded.id);

        user.name = "y";
        user.posts[0]!.title = "Q";
        await user.push();

        expect((await Post.where("user_id", seeded.id).firstOrFail()).title).toBe("Q");
    });
});

describe("booleans and dates have one type in every read path", () => {
    /**
     * Anna, an admin with a post.
     */
    async function seedAdmin() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", is_admin: true });
        await Post.create({ user_id: anna.id, title: "P" });

        return anna;
    }

    it("value() of a boolean column is a boolean", async () => {
        const anna = await seedAdmin();

        expect(await User.where("id", anna.id).value("is_admin")).toBe(true);
    });

    it("paginate and a plain simplePaginate give dates as Dates", async () => {
        await seedAdmin();

        expect((await User.query().paginate(5, 1)).items()[0]!.created_at).toBeInstanceOf(Date);
        expect((await User.query().plain().simplePaginate(5, 1)).items()[0]!.created_at).toBeInstanceOf(Date);
    });

    it("a created listener sees a boolean", async () => {
        const seen: string[] = [];
        User.created((user) => void seen.push(typeof user.is_admin));

        try {
            await seedAdmin();
        } finally {
            User.flushEventListeners();
        }

        expect(seen).toEqual(["boolean"]);
    });
});

describe("enum values with spaces and quotes, and empty enum arrays", () => {
    it("an empty enum array reads back as []", async () => {
        const account = await Account.forceCreate({
            customer_id: "0b2f4a3e-5b7c-4d1e-9f00-1a2b3c4d5e6f",
            number: "1000000001",
            type: "savings",
            roles: []
        });

        expect((await account.fresh())!.roles).toEqual([]);
    });

    it("enum values with a space and apostrophes save and match in where() and whereIn()", async () => {
        await Task.create({ state: "it's done" });
        await Task.create({ state: "o'clock's" });

        expect(await Task.where("state", "it's done").count()).toBe(1);
        expect(await Task.query().whereIn("state", ["on hold", "it's done"]).count()).toBe(1);
        expect((await Task.query().orderBy("id").pluck("state")).sort()).toEqual(["it's done", "o'clock's"]);
    });
});

describe("the mass-assignment guard", () => {
    it("a JSON path on a non-JSON column, a qualified name and an own __proto__ key don't get past the guard", async () => {
        const body = JSON.parse('{"name":"x","email":"x@example.com","balance->x":1,"users.balance":"9","__proto__":{"is_admin":true}}');
        const user = await User.create(body);

        // MySQL sends back only the new key after an insert, so the model doesn't hold the database's defaults there
        if (dialect === "mysql") {
            expect([user.balance, user.is_admin]).toEqual([undefined, undefined]);
        } else {
            expect([user.balance, user.is_admin]).toEqual(["0.00", false]);
        }

        const back = await User.findOrFail(user.id);
        expect([back.balance, back.is_admin]).toEqual(["0.00", false]);
    });

    it("create() leaves the caller's object as it was", async () => {
        const attrs = { name: "y", email: " Y@example.com " };

        await User.create(attrs);

        expect(attrs).toEqual({ name: "y", email: " Y@example.com " });
    });
});

describe("a number written into a text column", () => {
    it("is found by the number, and reads back without a decimal point", async () => {
        await Country.create({ name: "UK", code: "44" });

        expect(await Country.where("code", 44 as never).count()).toBe(1);

        await db()
            .insertInto("countries")
            .values({ name: "x", code: 7 as never })
            .execute();

        expect((await Country.where("name", "x").firstOrFail()).code).toBe("7");
    });
});
