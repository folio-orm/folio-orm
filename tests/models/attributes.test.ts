import { afterEach, describe, expect, it, vi } from "vitest";
import { randomBytes, scryptSync } from "node:crypto";
import {
    ColumnCollisionException,
    connection,
    Encrypter,
    EnumArrayCast,
    Hash,
    InvalidCastException,
    MassAssignmentException,
    Model,
    ulid,
    type CastsAttributes,
    type Hasher
} from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Address, Item, Log, Order, Post, Role, Shipment, User, Vault } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

afterEach(() => {
    Model.preventSilentlyDiscardingAttributes(false);
    Model.preventAccessingMissingAttributes(false);
    User.flushEventListeners();
    Post.flushEventListeners();
});

const Status = { Active: "active", Inactive: "inactive" } as const;

/**
 * A users row as the database holds it, read without the model.
 */
async function kyselyRow(id: number): Promise<Record<string, unknown>> {
    return (await connection().kysely.selectFrom("users").selectAll().where("id", "=", id).executeTakeFirstOrThrow()) as Record<string, unknown>;
}

/** A hasher that writes the package's own scrypt hashes, to put back after a test swaps the hasher with Hash.use. */
const scryptHasher: Hasher = {
    make(value) {
        const salt = randomBytes(16);
        const hash = scryptSync(value, salt, 64, { N: 16384, r: 8, p: 1 });

        return ["", "scrypt", "n=16384,r=8,p=1", salt.toString("base64"), hash.toString("base64")].join("$");
    },
    check(value, hashed) {
        const [, , , salt, hash] = hashed.split("$");

        if (salt === undefined || hash === undefined) {
            return false;
        }

        return scryptSync(value, Buffer.from(salt, "base64"), 64, { N: 16384, r: 8, p: 1 }).toString("base64") === hash;
    },
    isHashed(value) {
        return /^\$(scrypt|2[aby]|argon2(id|i|d))\$/.test(value);
    }
};

class Money implements CastsAttributes<{ amount: string; currency: string }> {
    /**
     * `"12.50"` → `{ amount, currency }`.
     */
    get(_model: object, _key: string, value: unknown) {
        return { amount: Number(value).toFixed(2), currency: "GBP" };
    }

    /**
     * `{ amount }` → its decimal text.
     */
    set(_model: object, _key: string, value: { amount: string }) {
        return value.amount;
    }

    /**
     * How it appears in JSON.
     */
    serialize(_model: object, _key: string, value: { amount: string; currency: string }) {
        return `${value.currency} ${value.amount}`;
    }
}

class Account extends Model.table("users") {
    static override readonly softDeletes = true;
    static override guarded: readonly string[] = [];
    static override casts = { status: Status, balance: Money, settings: EnumArrayCast.of({ A: "a", B: "b" }) };
}

class Locked extends Model.table("countries") {
    static override timestamps = false;
}

describe("mass assignment", () => {
    it("fills only fillable attributes; a totally guarded model throws", async () => {
        const user = new User({ name: "Anna", email: "anna@example.com", id: 99 } as never);
        expect(user.name).toBe("Anna");
        expect(user.getAttributes()).not.toHaveProperty("id");
        expect(() => new Locked({ name: "United Kingdom", code: "GB" })).toThrow(MassAssignmentException);
        expect(() => new Locked({ name: "United Kingdom" })).toThrow(/Add \[name\] to fillable property/);
        const forced = new Locked().forceFill({ name: "United Kingdom", code: "GB" });
        await forced.save();
        expect(forced.exists).toBe(true);
        const unguarded = Model.unguarded(() => new Locked({ name: "Ireland", code: "IE" }));
        expect(unguarded.code).toBe("IE");
        expect((await Locked.query().forceCreate({ name: "Togo", code: "TG" })).exists).toBe(true);
    });

    it("throws for dropped keys under preventSilentlyDiscardingAttributes", () => {
        Model.preventSilentlyDiscardingAttributes();
        expect(() => new User({ name: "Anna", id: 1 } as never)).toThrow(/Add fillable property \[id\]/);
    });
});

describe("saving and change tracking", () => {
    it("inserts, then updates only what changed", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com", votes: 1 });
        expect(user.isDirty()).toBe(false);
        user.votes = 2;
        user.name = "Anna";
        expect(user.isDirty()).toBe(true);
        expect(user.isDirty("votes")).toBe(true);
        expect(user.isDirty("name")).toBe(false);
        expect(user.getDirty()).toEqual({ votes: 2 });
        expect(user.getOriginal("votes")).toBe(1);
        expect(await user.save()).toBe(true);
        expect(user.wasChanged("votes")).toBe(true);
        expect(user.wasChanged("name")).toBe(false);
        expect(user.getChanges()).toMatchObject({ votes: 2 });
        expect(user.getPrevious()).toMatchObject({ votes: 1 });
        expect(user.isClean()).toBe(true);
        user.votes = 3;
        user.discardChanges();
        expect(user.votes).toBe(2);
    });

    it("sees in-place changes to JSON and dates", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" } });
        (user.settings as { theme: string }).theme = "light";
        expect(user.isDirty("settings")).toBe(true);
        await user.save();
        expect((await User.find(user.id))?.settings).toEqual({ theme: "light" });
        user.updated_at.setFullYear(2000);
        expect(user.isDirty("updated_at")).toBe(true);
    });

    it("a loaded model keeps its originals: in-place changes seen, originals given back as real values", async () => {
        const now = new Date();
        await User.insert({
            name: "Anna",
            email: "MiXeD@Example.com",
            settings: { b: 1, a: { c: [1, 2] } },
            created_at: now,
            updated_at: now
        });
        const user = (await User.query().first())!;
        expect(user.isDirty()).toBe(false);
        // the same document with its keys in another order isn't a change
        user.settings = { a: { c: [1, 2] }, b: 1 };
        expect(user.isDirty("settings")).toBe(false);
        (user.settings as { a: { c: number[] } }).a.c.push(3);
        expect(user.getDirty()).toEqual({ settings: { a: { c: [1, 2, 3] }, b: 1 } });
        const original = user.getOriginal("settings") as { a: { c: number[] } };
        expect(original).toEqual({ b: 1, a: { c: [1, 2] } });
        original.a.c.push(9);
        expect(user.getOriginal("settings")).toEqual({ b: 1, a: { c: [1, 2] } });
        expect(JSON.parse(user.getRawOriginal("settings") as string)).toEqual({ b: 1, a: { c: [1, 2] } });
        user.created_at.setFullYear(2001);
        expect(user.isDirty("created_at")).toBe(true);
        user.discardChanges();
        expect([user.isDirty(), user.settings, user.created_at.getTime()]).toEqual([
            false,
            { b: 1, a: { c: [1, 2] } },
            (await User.query().first())!.created_at.getTime()
        ]);
        // the mutator doesn't run again on the value as it was read, only on a value assigned since
        const created = user.created_at.getTime();
        user.votes = 3;
        user.created_at = new Date("2020-01-02T03:04:05Z");
        await user.save();
        expect(user.getPrevious()).toMatchObject({ votes: 0 });
        expect((user.getPrevious().created_at as Date | undefined)?.getTime()).toBe(created);
        expect((await User.query().first())!.email).toBe("MiXeD@Example.com");
        user.email = "  New@Example.COM ";
        await user.save();
        expect((await User.query().first())!.email).toBe("new@example.com");
    });

    it("hydrate() takes rows that differ in their columns; a query's withCasts table isn't shared once changed", async () => {
        const [a, b] = User.hydrate([{ id: 1, name: "Anna" }, { id: 2 }]);
        expect(a!.getAttributes()).toEqual({ id: 1, name: "Anna" });
        expect(b!.getAttributes()).toEqual({ id: 2 });
        await User.create({ name: "Anna", email: "anna@example.com", votes: 4 });
        await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
        const [x, y] = await User.query().withCasts({ votes: "string" }).orderBy("id").get();
        expect([x!.votes, y!.votes]).toEqual(["4", "5"]);
        x!.mergeCasts({ name: "integer" });
        expect([x!.hasCast("name"), y!.hasCast("name")]).toEqual([true, false]);
    });

    it("update(), delete(), destroy(), refresh(), fresh(), replicate(), is()", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        expect(await anna.update({ votes: 5 })).toBe(true);
        expect(await new User().update({ votes: 1 })).toBe(false);
        await User.query().whereKey(anna.id).update({ votes: 9 });
        expect(anna.votes).toBe(5);
        await anna.refresh();
        expect(anna.votes).toBe(9);
        const fresh = (await anna.fresh())!;
        expect(fresh).not.toBe(anna);
        expect(fresh.is(anna)).toBe(true);
        expect(fresh.isNot(bella)).toBe(true);
        const copy = anna.replicate();
        expect(copy.exists).toBe(false);
        expect(copy.getAttributes()).not.toHaveProperty("id");
        expect(copy.getAttributes()).not.toHaveProperty("created_at");
        copy.email = "copy@example.com";
        await copy.save();
        expect(await User.count()).toBe(3);
        expect(await User.destroy(bella.id, copy.id)).toBe(2);
        expect(await User.count()).toBe(1);
        expect(await new User().delete()).toBeNull();
    });

    it("timestamps: set on insert, updated_at moved on update, turned off for a while", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        expect(user.created_at).toBeInstanceOf(Date);
        expect(user.updated_at.getTime()).toBe(user.created_at.getTime());
        await new Promise((r) => setTimeout(r, dialect === "mysql" ? 1100 : 20));
        user.votes = 1;
        await user.save();
        expect(user.updated_at.getTime()).toBeGreaterThan(user.created_at.getTime());
        const before = user.updated_at.getTime();
        await User.withoutTimestamps(async () => {
            user.votes = 2;
            await user.save();
        });
        expect(user.updated_at.getTime()).toBe(before);
        await new Promise((r) => setTimeout(r, dialect === "mysql" ? 1100 : 20));
        await user.touch();
        expect(user.updated_at.getTime()).toBeGreaterThan(before);
        const log = await Log.create({ message: "booted" });
        expect(log.created_at).toBeInstanceOf(Date);
        expect(log.getAttributes()).not.toHaveProperty("updated_at");
    });

    it("unique ids: UUIDv7 keys, time-ordered", async () => {
        const a = await Item.create({ name: "a" });
        const b = await Item.create({ name: "b" });
        expect(a.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(a.id < b.id).toBe(true);
        expect(a.getIncrementing()).toBe(false);
        expect(a.getKeyType()).toBe("string");
        expect((await Item.find(b.id))?.name).toBe("b");
    });

    it("unique ids: ULID keys from newUniqueId(), time-ordered, related by string keys", async () => {
        const item = await Item.create({ name: "Kettle" });
        const a = await Shipment.create({ item_id: item.id });
        await new Promise((r) => setTimeout(r, 2));
        const b = await Shipment.create({ item_id: item.id });
        expect(a.id).toMatch(/^[0-9a-hjkmnp-tv-z]{26}$/);
        expect(a.id < b.id).toBe(true);
        expect([a.getKeyType(), a.getIncrementing()]).toEqual(["string", false]);
        expect((await Shipment.find(b.id))?.id).toBe(b.id);
        expect((await item.related("shipments").orderBy("id").pluck("id")).all()).toEqual([a.id, b.id]);
        expect((await Shipment.with("item").find(a.id))?.item?.name).toBe("Kettle");
    });

    it("increment / decrement keep exact decimals and fire update events", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com", balance: "0.10" });
        const events: string[] = [];
        User.updating(() => void events.push("updating"));
        User.updated(() => void events.push("updated"));
        await user.increment("balance", "0.20");
        expect(user.balance).toBe("0.30");
        expect((await User.find(user.id))?.balance).toBe("0.30");
        await user.decrement("votes", 2, { status: "debtor" });
        expect(user.votes).toBe(-2);
        expect((await User.find(user.id))?.status).toBe("debtor");
        expect(events).toEqual(["updating", "updated", "updating", "updated"]);
        expect(user.isDirty()).toBe(false);
    });

    it("increment / decrement refuse a model that isn't in the database, and send nothing", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", votes: 1 });
        const events: string[] = [];
        User.updating(() => void events.push("updating"));

        for (const user of [new User({ name: "Bella" }), new User({ name: "Chris" }).forceFill({ id: 1 })]) {
            const { statements } = await sqlOf(async () => {
                await expect(user.increment("votes")).rejects.toThrow(
                    "increment() needs a User that is in the database, and this one isn't: save it first, or change rows with User.query().increment()."
                );
                await expect(user.decrement("votes", 2)).rejects.toThrow(
                    "decrement() needs a User that is in the database, and this one isn't: save it first, or change rows with User.query().decrement()."
                );
            });

            expect(statements).toEqual([]);
            expect(user.votes).toBeUndefined();
        }

        expect(events).toEqual([]);
        expect((await User.findOrFail(1)).votes).toBe(1);
    });

    it("increment / decrement refuse an amount that isn't a finite number or numeric text, and send nothing", async () => {
        const user = await User.findOrFail((await User.create({ name: "Anna", email: "anna@example.com", votes: 1 })).id);

        const { statements } = await sqlOf(async () => {
            for (const amount of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY, "ten", "", "1e3", null, {}]) {
                await expect(user.increment("votes", amount as never)).rejects.toThrow(
                    'increment() takes a finite number or numeric text (5, "2.50") as the amount for [votes]'
                );
                await expect(user.decrement("votes", amount as never)).rejects.toThrow("decrement() takes a finite number or numeric text");
            }
        });

        expect(statements).toEqual([]);
        expect(user.votes).toBe(1);
        expect(user.isDirty()).toBe(false);
    });

    it("each write reads the clock once: the row and the model hold the same updated_at, and one write's stamps are one time", async () => {
        const user = await User.findOrFail((await User.create({ name: "Anna", email: "anna@example.com", votes: 1 })).id);
        const editor = await Role.create({ name: "editor" });
        const admin = await Role.create({ name: "admin" });
        // a clock a second further on at every read, so two reads in one write can't give the same time
        let tick = 0;
        const clock = vi.spyOn(User, "freshTimestamp").mockImplementation(() => new Date(Date.UTC(2030, 0, 1, 0, 0, ++tick)));
        /** The user's row as the database holds it now. */
        const row = () => User.withTrashed().findOrFail(user.id);

        try {
            await user.increment("votes");
            expect(user.updated_at.getTime()).toBe((await row()).updated_at.getTime());

            await user.decrement("votes", 1, { status: "quiet" });
            expect(user.updated_at.getTime()).toBe((await row()).updated_at.getTime());

            const bumped = await User.query().incrementOrCreate({ email: "anna@example.com" }, "votes");
            expect(bumped.updated_at.getTime()).toBe((await row()).updated_at.getTime());

            await user.touch("born_on" as never);
            expect((await row()).updated_at.getTime()).toBe(user.updated_at.getTime());

            await User.whereKey(user.id).delete();
            const trashed = await row();
            expect(trashed.deleted_at!.getTime()).toBe(trashed.updated_at.getTime());

            await User.withTrashed().whereKey(user.id).restore();
            const fresh = await User.findOrFail(user.id);
            const linked = await fresh.related("roles").create({ name: "owner" });
            await fresh.related("roles").attach([editor.id, admin.id]);
            const pivots = (await fresh.related("roles").get()).map((role) => role.pivot);
            const stamps = (pivot: { getAttribute(key: string): unknown }) => [pivot.getAttribute("created_at"), pivot.getAttribute("updated_at")];

            expect(stamps(linked.pivot)).toEqual(stamps(pivots.find((pivot) => pivot.getAttribute("role_id") === linked.id)!));
            expect(
                new Set(
                    pivots
                        .filter((pivot) => pivot.getAttribute("role_id") !== linked.id)
                        .flatMap(stamps)
                        .map((at) => (at as Date).getTime())
                ).size
            ).toBe(1);
        } finally {
            clock.mockRestore();
        }
    });

    it("firstOrNew, firstOrCreate, createOrFirst, updateOrCreate, incrementOrCreate", async () => {
        const made = await User.firstOrNew({ email: "anna@example.com" }, { name: "Anna" });
        expect(made.exists).toBe(false);
        const created = await User.firstOrCreate({ email: "anna@example.com" }, { name: "Anna" });
        expect(created.exists).toBe(true);
        expect((await User.firstOrCreate({ email: "anna@example.com" }, { name: "Other" })).id).toBe(created.id);
        // a unique violation returns the existing row instead
        expect((await User.createOrFirst({ email: "anna@example.com" }, { name: "Dup" })).id).toBe(created.id);
        const updated = await User.updateOrCreate({ email: "anna@example.com" }, { votes: 7 });
        expect(updated.votes).toBe(7);
        const counted = await User.incrementOrCreate({ email: "anna@example.com" }, "votes");
        expect(counted.votes).toBe(8);
        expect(await User.count()).toBe(1);
    });

    it("push() saves loaded relations too", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: user.id, title: "One" });
        const loaded = (await User.with("posts").find(user.id))!;
        loaded.name = "Anna O.";
        loaded.posts[0]!.title = "One!";
        await loaded.push();
        expect((await Post.first())?.title).toBe("One!");
        expect((await User.find(user.id))?.name).toBe("Anna O.");
    });

    it("push() gives false and stops when a save is cancelled, the model's own or a loaded relation's", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: user.id, title: "One" });
        await Post.create({ user_id: user.id, title: "Two" });
        const loaded = (await User.with("posts").find(user.id))!;
        loaded.name = "Anna O.";
        loaded.posts.forEach((post) => (post.title = `${post.title}!`));
        Post.saving(() => false);

        expect(await loaded.push()).toBe(false);
        expect((await User.find(user.id))?.name).toBe("Anna O.");
        expect((await Post.query().orderBy("id").pluck("title")).all()).toEqual(["One", "Two"]);

        User.saving(() => false);
        loaded.name = "Anna P.";

        expect(await loaded.push()).toBe(false);
        expect((await User.find(user.id))?.name).toBe("Anna O.");
    });

    it("increment of a whole number held as text gives a number back", async () => {
        const created = await User.create({ name: "Anna", email: "anna@example.com", votes: 5 });
        const user = (await User.query().withCasts({ votes: "string" }).find(created.id))!;

        expect(user.getAttribute("votes")).toBe("5");

        await user.increment("votes", 2);

        expect(user.getAttribute("votes")).toBe(7);
        expect((await User.find(created.id))?.votes).toBe(7);
    });

    it("a column named like a method is a loud error", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });
        await expect(User.query().select("name as save").get()).rejects.toBeInstanceOf(ColumnCollisionException);
    });

    it("preventAccessingMissingAttributes", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });
        const user = (await User.select("id", "name").first())!;
        expect(user.getAttribute("email")).toBeNull();
        Model.preventAccessingMissingAttributes();
        expect(() => user.getAttribute("email")).toThrow(/was not retrieved/);
    });
});

describe("casts and mutators", () => {
    it("boolean, decimal, date, json and the default datetimes, on every database", async () => {
        const user = await User.create({
            name: "Anna",
            email: "anna@example.com",
            is_admin: true,
            balance: "1234.5",
            born_on: "1990-05-17",
            settings: { a: [1, 2] }
        });
        const read = (await User.find(user.id))!;
        expect(read.is_admin).toBe(true);
        expect(read.balance).toBe("1234.50");
        expect(read.born_on).toBeInstanceOf(Date);
        expect(read.born_on?.toISOString()).toBe("1990-05-17T00:00:00.000Z");
        expect(read.settings).toEqual({ a: [1, 2] });
        expect(read.created_at).toBeInstanceOf(Date);
        expect(read.isDirty()).toBe(false);
        read.balance = "1234.50";
        expect(read.isDirty("balance")).toBe(false);
    });

    it("decimals round half up on their digits, never through a float", async () => {
        const order = await Order.create({ user_id: 1, total: "0.105" });
        expect(order.total).toBe("0.11");
        order.total = "2.675";
        expect(order.total).toBe("2.675");
        await order.save();
        expect(order.total).toBe("2.68");
    });

    it("a decimal compares with a number JavaScript prints in exponent form by the number's digits", () => {
        const order = new Order().setRawAttributes({ user_id: 1, total: "1000000000000000000000.00" }, true);

        order.total = 1e21 as never;
        expect(order.isDirty("total")).toBe(false);

        order.setRawAttributes({ user_id: 1, total: "0.00" }, true);
        order.total = 4e-7 as never;
        expect(order.isDirty("total")).toBe(false);

        order.total = 5e-3 as never;
        expect(order.isDirty("total")).toBe(true);
    });

    it("a cast the package doesn't know, or a decimal scale that isn't a number, is refused naming the model and column", () => {
        // a class of its own for each check, so each check is the class's first use
        class Priced extends Model.table("users") {
            static override casts = { name: "money" } as never;
        }

        class Valued extends Model.table("users") {
            static override casts = { name: "money" } as never;
        }

        class Scaled extends Model.table("users") {
            static override casts = { balance: "decimal:two" } as never;
        }

        expect(() => new Priced().setAttribute("name", "Anna")).toThrow(InvalidCastException);
        expect(() => new Valued().setAttribute("name", "Anna")).toThrow("Call to undefined cast [money] on column [name] in model [Valued].");
        expect(() => new Scaled().setAttribute("balance", "1.5")).toThrow(
            "Call to undefined cast [decimal:two] on column [balance] in model [Scaled]."
        );
    });

    it("a decimal cast without its scale is refused before any query, naming the model, the column and decimal:2", async () => {
        // without a scale, "12.50" would read back as "1"
        class Unscaled extends Model.table("orders") {
            static override casts = { total: "decimal" } as never;
        }

        class Written extends Model.table("orders") {
            static override casts = { total: "decimal" } as never;
        }

        const message = (model: string) => `The decimal cast on [total] in model [${model}] needs its scale: write "decimal:2" for 2 decimal places.`;

        const { statements } = await sqlOf(async () => {
            await expect(async () => Unscaled.query().get()).rejects.toThrow(message("Unscaled"));
        });

        expect(statements).toEqual([]);
        expect(() => new Written().setAttribute("total", "12.50")).toThrow(message("Written"));
    });

    it("withCasts() checks its casts when it's called, before any query and whether rows come back or not", async () => {
        const message = 'The decimal cast on [total] in model [Order] needs its scale: write "decimal:2" for 2 decimal places.';

        const { statements } = await sqlOf(async () => {
            expect(() => Order.query().withCasts({ total: "decimal" } as never)).toThrow(message);
            expect(() =>
                Order.query()
                    .where("id", 0)
                    .withCasts({ total: "decimal" } as never)
            ).toThrow(message);
            expect(() => Order.query().withCasts({ created_at: "datetime:" } as never)).toThrow(/created_at/);
            expect(() => Order.query().withCasts({ total: "integer:5" } as never)).toThrow(/total/);
        });

        expect(statements).toEqual([]);
        expect(await Order.query().where("id", 0).withCasts({ total: "decimal:2" }).get()).toHaveLength(0);
    });

    it("a date format left empty, or an argument on a cast that takes none, is refused naming the model and column", () => {
        class Formatless extends Model.table("users") {
            static override casts = { created_at: "datetime:" } as never;
        }

        class Counted extends Model.table("users") {
            static override casts = { votes: "integer:5" } as never;
        }

        class Sealed extends Model.table("users") {
            static override casts = { name: "encrypted:text" } as never;
        }

        expect(() => new Formatless().setAttribute("name", "Anna")).toThrow(
            "Call to undefined cast [datetime:] on column [created_at] in model [Formatless]."
        );
        expect(() => new Counted().setAttribute("votes", 5)).toThrow("Call to undefined cast [integer:5] on column [votes] in model [Counted].");
        expect(() => new Sealed().setAttribute("name", "Anna")).toThrow(
            "Call to undefined cast [encrypted:text] on column [name] in model [Sealed]."
        );
    });

    it("Encrypter.generateKey gives a new 32-byte key as base64, which setKey takes", async () => {
        const key = Encrypter.generateKey();
        const other = Encrypter.generateKey();

        expect(key).toMatch(/^base64:[A-Za-z0-9+/]{43}=$/);
        expect(Buffer.from(key.slice("base64:".length), "base64")).toHaveLength(32);
        expect(key).not.toBe(other);

        Encrypter.setKey(key);

        try {
            const vault = await Vault.create({ secret: "under a new key" });

            expect((await Vault.findOrFail(vault.id)).secret).toBe("under a new key");
        } finally {
            Encrypter.setKey(Buffer.alloc(32, 7));
        }
    });

    it("Hash.use swaps the hasher that the hashed cast, Hash.make, Hash.check and Hash.isHashed use", async () => {
        const reversed: Hasher = {
            make: (value) => `rev:${[...value].reverse().join("")}`,
            check: (value, hash) => hash === `rev:${[...value].reverse().join("")}`,
            isHashed: (value) => value.startsWith("rev:")
        };

        Hash.use(reversed);

        try {
            const vault = await Vault.create({ pin: "1234" });

            expect(vault.getAttribute("pin")).toBe("rev:4321");
            expect(Hash.check("1234", "rev:4321")).toBe(true);
            expect(Hash.isHashed("rev:4321")).toBe(true);
            expect(Hash.make("ab")).toBe("rev:ba");
        } finally {
            Hash.use(scryptHasher);
        }

        expect(Hash.check("1234", Hash.make("1234"))).toBe(true);
        expect(Hash.make("x").startsWith("$scrypt$")).toBe(true);
    });

    it("encrypted and hashed", async () => {
        const vault = await Vault.create({ secret: "s3cret", payload: { pin: 1234 } as never, pin: "1234" });
        const row = await Vault.query().toBase().select(["secret", "payload", "pin"]).executeTakeFirstOrThrow();
        expect(row.secret).not.toBe("s3cret");
        expect(row.pin).toMatch(/^\$scrypt\$/);
        const read = (await Vault.find(vault.id))!;
        expect(read.secret).toBe("s3cret");
        expect(read.payload).toEqual({ pin: 1234 });
        expect(Hash.check("1234", read.pin!)).toBe(true);
        read.secret = "other";
        await read.save();
        const pinBefore = (await Vault.query().toBase().select(["pin"]).executeTakeFirstOrThrow()).pin;
        expect((await Vault.find(vault.id))?.secret).toBe("other");
        expect((await Vault.query().toBase().select(["pin"]).executeTakeFirstOrThrow()).pin).toBe(pinBefore);
    });

    it("encrypted values written under an old key still read after the key changes", async () => {
        const [oldKey, newKey] = [randomBytes(32), randomBytes(32)];
        try {
            Encrypter.setKey(oldKey);
            const vault = await Vault.create({ secret: "before", payload: { n: 1 } as never });
            Encrypter.setKey(newKey, [oldKey]);
            const read = (await Vault.find(vault.id))!;
            expect([read.secret, read.payload]).toEqual(["before", { n: 1 }]);
            read.secret = "after";
            await read.save();
            // without the old key, the payload (still under it) can't be read; the re-saved secret can
            Encrypter.setKey(newKey);
            await expect(Vault.find(vault.id)).rejects.toThrow();
            const fresh = await Vault.query().select("id", "secret").find(vault.id);
            expect(fresh?.secret).toBe("after");
        } finally {
            Encrypter.setKey(Buffer.alloc(32, 7));
        }
    });

    it("a cast over several columns (a value object): read from its columns, assigning it sets them", async () => {
        const item = await Item.create({ name: "Kettle" });
        const shipment = new Shipment({ item_id: item.id });
        shipment.address = new Address("1 High Street", "London");
        expect([shipment.address_line, shipment.address_city]).toEqual(["1 High Street", "London"]);
        expect(shipment.getAttributes()).not.toHaveProperty("address");
        await shipment.save();
        const read = (await Shipment.find(shipment.id))!;
        expect(read.address).toBeInstanceOf(Address);
        expect(read.address).toEqual(new Address("1 High Street", "London"));
        expect(read.getAttribute("address")).toEqual(new Address("1 High Street", "London"));
        read.address = new Address("2 Broad Street", "London");
        expect(read.getDirty()).toEqual({ address_line: "2 Broad Street" });
        await read.save();
        expect((await Shipment.find(shipment.id))?.address?.line).toBe("2 Broad Street");
        read.fill({ address: null } as never);
        expect([read.address_line, read.address_city, read.address]).toEqual([null, null, null]);
        expect(read.toJSON()).not.toHaveProperty("address");
        expect(read.toJSON()).toMatchObject({ address_line: null, address_city: null });
    });

    it("a query insert writes a cast over several columns into its columns", async () => {
        const item = await Item.create({ name: "Kettle" });
        const now = new Date();

        await Shipment.query().insert([
            { id: ulid(), item_id: item.id, address: new Address("3 Mill Lane", "London"), created_at: now, updated_at: now } as never
        ]);

        const read = (await Shipment.query().firstOrFail())!;

        expect([read.address_line, read.address_city]).toEqual(["3 Mill Lane", "London"]);
        expect(read.address).toEqual(new Address("3 Mill Lane", "London"));
    });

    it("values set on a cast attribute take the cast's type: booleans from text and bytes, dates from Unix seconds, integers from a bigint, decimals from a tiny float", () => {
        class Converted extends Model.table("users") {
            static override casts = {
                is_admin: "boolean",
                created_at: "datetime",
                updated_at: "datetime",
                votes: "integer",
                balance: "decimal:8"
            } as const;
        }

        const model = new Converted();

        model.setAttribute("is_admin", "false" as never);
        expect(model.getAttribute("is_admin")).toBe(false);

        model.setAttribute("is_admin", "f" as never);
        expect(model.getAttribute("is_admin")).toBe(false);

        model.setAttribute("is_admin", "yes" as never);
        expect(model.getAttribute("is_admin")).toBe(true);

        model.setAttribute("is_admin", new Uint8Array([0, 1]) as never);
        expect(model.getAttribute("is_admin")).toBe(true);

        model.setAttribute("is_admin", new Uint8Array([0]) as never);
        expect(model.getAttribute("is_admin")).toBe(false);

        model.setAttribute("created_at", 1_700_000_000 as never);
        model.setAttribute("updated_at", "1700000000" as never);
        expect(model.getAttribute("created_at")).toEqual(new Date(1_700_000_000_000));
        expect(model.getAttribute("updated_at")).toEqual(new Date(1_700_000_000_000));

        model.setAttribute("votes", 9007199254740993n as never);
        expect(model.getAttribute("votes")).toBe("9007199254740993");

        model.setAttribute("votes", 12n as never);
        expect(model.getAttribute("votes")).toBe(12);

        model.setAttribute("balance", 1e-7 as never);
        expect(model.getAttribute("balance")).toBe("0.00000010");
    });

    it("enum, enum arrays and custom cast classes", async () => {
        const account = await Account.create({
            name: "Anna",
            email: "anna@example.com",
            status: "active",
            balance: { amount: "5.00" } as never,
            settings: ["a", "b"] as never
        });
        const read = (await Account.find(account.id))!;
        expect(read.status).toBe("active");
        expect(read.balance).toEqual({ amount: "5.00", currency: "GBP" });
        expect(read.settings).toEqual(["a", "b"]);
        expect(read.toJSON().balance).toBe("GBP 5.00");
        await expect(Account.create({ name: "B", email: "b@example.com", status: "banned" })).rejects.toThrow(/not a valid value/);
    });

    it("withCasts on one query", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", votes: 3 });
        const user = (await User.query().withCasts({ votes: "boolean" }).first())!;
        expect(user.votes as unknown).toBe(true);
    });

    it("float, double, real, string, integer and timestamp casts read a column's value as that type", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 3, balance: "12.25" });
        const stamp = new Date("2026-03-04T05:06:07.000Z");
        await User.where("id", anna.id).update({ created_at: stamp });

        const user = (await User.query()
            .withCasts({ votes: "string", balance: "float", name: "integer", email: "real", created_at: "timestamp", is_admin: "double" })
            .find(anna.id))!;

        expect(user.getAttribute("votes")).toBe("3");
        expect(user.getAttribute("balance")).toBe(12.25);
        expect(user.getAttribute("name")).toBeNaN();
        expect(user.getAttribute("email")).toBeNaN();
        expect(user.getAttribute("created_at")).toBe(stamp.getTime() / 1000);
        expect(user.getAttribute("is_admin")).toBe(0);
    });

    it("float, integer, string and timestamp casts write the value the column takes", async () => {
        class Scored extends Model.table("users") {
            static override timestamps = false;
            static override guarded: readonly string[] = [];
            static override casts = {
                votes: "integer",
                balance: "double",
                name: "string",
                created_at: "timestamp",
                updated_at: "timestamp"
            } as const;
        }

        const written = new Date("2026-03-04T05:06:07.000Z");
        const scored = await Scored.create({
            name: 42 as never,
            email: "anna@example.com",
            votes: "7" as never,
            balance: "1.5" as never,
            created_at: (written.getTime() / 1000) as never,
            updated_at: written
        });
        const read = await kyselyRow(scored.id);

        expect([scored.getAttribute("votes"), scored.getAttribute("balance"), scored.getAttribute("name")]).toEqual([7, 1.5, "42"]);
        expect([Number(read.votes), Number(read.balance), read.name]).toEqual([7, 1.5, "42"]);
        expect((await Scored.findOrFail(scored.id)).getAttribute("created_at")).toBe(written.getTime() / 1000);
        expect((await Scored.findOrFail(scored.id)).getAttribute("updated_at")).toBe(written.getTime() / 1000);
    });

    it("float casts read Infinity, -Infinity and NaN from their spellings", async () => {
        class Measured extends Model.table("users") {
            static override casts = { name: "float", email: "float", status: "float" } as const;
        }

        const model = new Measured().setRawAttributes({ name: "Infinity", email: "-Infinity", status: "NaN" });

        expect([model.getAttribute("name"), model.getAttribute("email"), model.getAttribute("status")]).toEqual([Infinity, -Infinity, NaN]);
    });

    it("hasCast says whether an attribute is cast, and to one of the kinds given", () => {
        const user = new User();

        expect(user.hasCast("is_admin")).toBe(true);
        expect(user.hasCast("is_admin", "boolean")).toBe(true);
        expect(user.hasCast("is_admin", ["date", "boolean"])).toBe(true);
        expect(user.hasCast("is_admin", ["date", "datetime"])).toBe(false);
        expect(user.hasCast("name")).toBe(false);
        expect(user.hasCast("born_on", "date")).toBe(true);
    });

    it("a value set on a float, string, integer or timestamp cast takes the cast's type at once", () => {
        class Typed extends Model.table("users") {
            static override casts = { balance: "float", name: "string", votes: "integer", created_at: "timestamp", updated_at: "timestamp" } as const;
        }

        const model = new Typed();
        const when = new Date("2026-03-04T05:06:07.000Z");

        model.setAttribute("balance", "1.25" as never);
        model.setAttribute("name", 42 as never);
        model.setAttribute("votes", "7" as never);
        model.setAttribute("created_at", when as never);
        model.setAttribute("updated_at", 1_700_000_000 as never);

        expect(model.getAttributes()).toMatchObject({
            balance: 1.25,
            name: "42",
            votes: 7,
            created_at: when.getTime() / 1000,
            updated_at: 1_700_000_000
        });
    });

    it("a datetime cast reads an ISO 8601 text with its zone as that instant", async () => {
        await User.create({ name: "2026-03-04T05:06:07.089Z", email: "anna@example.com" });

        const user = (await User.query().withCasts({ name: "datetime" }).first())!;

        expect(user.getAttribute("name")).toEqual(new Date("2026-03-04T05:06:07.089Z"));
    });

    it("a cast over several columns whose set() gives no object of columns is a loud error", () => {
        const Broken: CastsAttributes<string, string> = {
            multiple: true,
            get: () => "x",
            set: () => "not columns" as never
        };

        class Boxed extends Model.table("shipments") {
            static override casts = { address: Broken };
        }

        expect(() => new Boxed().setAttribute("address" as never, "London" as never)).toThrow(
            "The cast of [address] on [Boxed] is marked multiple, so its set() must return an object of columns."
        );
    });

    it("a date cast's format writes every letter it knows, and a backslash keeps a letter as it is", async () => {
        class Formatted extends Model.table("users") {
            static override casts = {
                created_at: "datetime:Y y m n d j \\a\\t G:i:s",
                updated_at: "datetime:h g A a v u",
                born_on: "date:D, \\d j"
            } as const;
        }

        const model = new Formatted().setRawAttributes({
            created_at: new Date("2026-03-04T05:06:07.089Z"),
            updated_at: new Date("2026-03-04T17:06:07.089Z"),
            born_on: "1990-05-07"
        });
        const json = model.toJSON() as Record<string, unknown>;

        expect(json.created_at).toBe("2026 26 03 3 04 4 at 5:06:07");
        expect(json.updated_at).toBe("05 5 PM pm 089 089000");
        expect(json.born_on).toBe("D, d 7");
    });

    it("mutators run once on every value written: on fill, or on save when assigned directly", async () => {
        const user = await User.create({ name: "Anna", email: "  ANNA@Example.COM " });
        expect(user.email).toBe("anna@example.com");
        user.email = " NEW@Example.com";
        expect(user.email).toBe(" NEW@Example.com");
        await user.save();
        expect(user.email).toBe("new@example.com");
        expect((await User.find(user.id))?.email).toBe("new@example.com");
    });

    it("password is hashed on set (the hashed cast)", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com", password: "secret" });
        expect(user.password).toMatch(/^\$scrypt\$/);
        expect(Hash.check("secret", user.password!)).toBe(true);
    });
});
