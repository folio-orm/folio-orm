import { describe, expect, it } from "vitest";
import { useDatabase } from "#tests/support/db";
import { Address, Country, Item, Post, Role, RoleUser, Shipment, User } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Writes through a query: incrementEach and decrementEach, which add to or take from several columns of every matching
 * row in one update, withoutWriteCasts, which writes values as given instead of through the model's casts, and what
 * insertOrIgnore skips.
 */

const longAgo = new Date("2020-01-01T00:00:00Z");

/**
 * Anna (10 votes, a balance of 5.00), Bella (5 votes) and Chris (3 votes, soft-deleted), each last updated long ago;
 * Anna's posts "Hello" (10 votes) and "Second" (3).
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10, balance: "5.00", settings: { theme: "dark" } });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 3 });
    await chris.delete();
    await User.withTrashed().update({ updated_at: longAgo });
    await Post.create({ user_id: anna.id, title: "Hello", votes: 10 });
    await Post.create({ user_id: anna.id, title: "Second", votes: 3 });

    return { anna, bella, chris };
}

/**
 * A user read again, trashed or not.
 */
async function reload(user: User): Promise<User> {
    return User.withTrashed().findOrFail(user.id);
}

describe("a limited write of a query that holds an orWhere", () => {
    it("update() and delete() with a limit change only the rows the limit picks", async () => {
        await seed();
        await Post.create({ user_id: (await User.firstOrFail()).id, title: "Third", votes: 3 });

        expect(await Post.where("votes", 10).orWhere("votes", 3).orderBy("id").limit(1).update({ title: "Picked" })).toBe(1);
        expect((await Post.orderBy("id").pluck("title")).all()).toEqual(["Picked", "Second", "Third"]);

        expect(await Post.where("votes", 10).orWhere("votes", 3).orderBy("id").limit(2).delete()).toBe(2);
        expect((await Post.orderBy("id").pluck("title")).all()).toEqual(["Third"]);
    });
});

describe("incrementEach", () => {
    it("adds to several columns of the matching rows and moves updated_at", async () => {
        const { anna, bella } = await seed();

        expect(await User.where("id", anna.id).incrementEach({ votes: 2, balance: "1.25" })).toBe(1);

        const row = await reload(anna);
        expect([row.votes, row.balance]).toEqual([12, "6.25"]);
        expect(row.updated_at.getTime()).toBeGreaterThan(longAgo.getTime());
        expect((await reload(bella)).votes).toBe(5);
    });

    it("sets the extra columns in the same update", async () => {
        const { anna } = await seed();

        await User.where("id", anna.id).incrementEach({ votes: 1 }, { status: "busy" });

        const row = await reload(anna);
        expect([row.votes, row.status]).toEqual([11, "busy"]);
    });

    it("returns how many rows it changed", async () => {
        const { anna } = await seed();

        expect(await Post.where("user_id", anna.id).incrementEach({ votes: 1 })).toBe(2);
        expect(await Post.where("votes", ">", 100).incrementEach({ votes: 1 })).toBe(0);
        expect((await Post.query().orderBy("id").pluck("votes")).toArray()).toEqual([11, 4]);
    });

    it("leaves soft-deleted rows out", async () => {
        const { chris } = await seed();

        expect(await User.query().incrementEach({ votes: 1 })).toBe(2);
        expect((await reload(chris)).votes).toBe(3);
    });

    it("adds decimal text exactly, and a negative amount takes away", async () => {
        const { anna } = await seed();

        for (let i = 0; i < 3; i++) {
            await User.where("id", anna.id).incrementEach({ balance: "0.10", votes: -3 });
        }

        const row = await reload(anna);
        expect([row.balance, row.votes]).toEqual(["5.30", 1]);
    });

    it("refuses an amount that isn't a number before any SQL is sent", async () => {
        const { anna } = await seed();

        const { result, statements } = await sqlOf(() =>
            User.where("id", anna.id)
                .incrementEach({ votes: 1, balance: "lots" })
                .catch((error: Error) => error.message)
        );

        expect(result).toBe("Non-numeric value passed to incrementEach() for column [balance]: give a finite number or numeric text, not lots.");
        expect(statements).toEqual([]);
    });
});

describe("decrementEach", () => {
    it("takes from several columns of the matching rows and moves updated_at", async () => {
        const { anna } = await seed();

        expect(await User.where("id", anna.id).decrementEach({ votes: 4, balance: "0.75" })).toBe(1);

        const row = await reload(anna);
        expect([row.votes, row.balance]).toEqual([6, "4.25"]);
        expect(row.updated_at.getTime()).toBeGreaterThan(longAgo.getTime());
    });

    it("sets the extra columns in the same update", async () => {
        const { bella } = await seed();

        await User.where("id", bella.id).decrementEach({ votes: 5 }, { status: "inactive" });

        const row = await reload(bella);
        expect([row.votes, row.status]).toEqual([0, "inactive"]);
    });

    it("leaves soft-deleted rows out and returns how many rows it changed", async () => {
        const { chris } = await seed();

        expect(await User.query().decrementEach({ votes: 1 })).toBe(2);
        expect((await reload(chris)).votes).toBe(3);
    });

    it("refuses an amount that isn't a number before any SQL is sent", async () => {
        const { anna } = await seed();

        const { result, statements } = await sqlOf(() =>
            Post.where("user_id", anna.id)
                .decrementEach({ votes: "1e3" })
                .catch((error: Error) => error.message)
        );

        expect(result).toBe("Non-numeric value passed to decrementEach() for column [votes]: give a finite number or numeric text, not 1e3.");
        expect(statements).toEqual([]);
    });
});

describe("a step that isn't a finite number", () => {
    it("is refused by increment, decrement, incrementEach and decrementEach before any SQL is sent", async () => {
        const { anna } = await seed();
        const query = () => User.where("id", anna.id);

        const { result, statements } = await sqlOf(async () => [
            await query()
                .increment("votes", Number.NaN)
                .catch((error: Error) => error.message),
            await query()
                .decrement("votes", Infinity)
                .catch((error: Error) => error.message),
            await query()
                .incrementEach({ votes: -Infinity })
                .catch((error: Error) => error.message),
            await query()
                .decrementEach({ votes: { many: 1 } as never })
                .catch((error: Error) => error.message)
        ]);

        expect(result).toEqual([
            "Non-numeric value passed to increment() for column [votes]: give a finite number or numeric text, not NaN.",
            "Non-numeric value passed to decrement() for column [votes]: give a finite number or numeric text, not Infinity.",
            "Non-numeric value passed to incrementEach() for column [votes]: give a finite number or numeric text, not -Infinity.",
            "Non-numeric value passed to decrementEach() for column [votes]: give a finite number or numeric text, not [object Object]."
        ]);
        expect(statements).toEqual([]);
        expect((await reload(anna)).votes).toBe(10);
    });
});

describe("withoutWriteCasts", () => {
    it("writes a mass update's values as given, where the casts would change them", async () => {
        const { anna, bella } = await seed();

        await User.where("id", anna.id).withoutWriteCasts().update({ password: "plain" });
        await User.where("id", bella.id).update({ password: "plain" });

        expect(await User.where("id", anna.id).value("password")).toBe("plain");
        expect(await User.where("id", bella.id).value("password")).not.toBe("plain");
    });

    it("takes JSON text already in the column's form, which the casts would store as a string", async () => {
        const { anna, bella } = await seed();
        const text = '{"theme":"light"}' as never;

        await User.where("id", anna.id).withoutWriteCasts().update({ settings: text });
        await User.where("id", bella.id).update({ settings: text });

        expect((await reload(anna)).settings).toEqual({ theme: "light" });
        expect((await reload(bella)).settings).toBe('{"theme":"light"}');
    });

    it("writes an insert's values as given too", async () => {
        await seed();

        await User.query()
            .withoutWriteCasts()
            .insert({ name: "Dan", email: "dan@example.com", password: "plain", created_at: new Date(), updated_at: new Date() });

        expect(await User.where("email", "dan@example.com").value("password")).toBe("plain");
    });

    it("keeps the query's conditions, soft deletes included", async () => {
        const { chris } = await seed();

        expect(await User.query().withoutWriteCasts().update({ password: "plain" })).toBe(2);
        expect(await User.withTrashed().where("id", chris.id).value("password")).toBeNull();
    });
});

describe("a write through a union", () => {
    it("is refused before anything is sent, naming the method, for every write that picks rows by the query", async () => {
        await seed();
        const union = () => User.where("name", "Anna").union(User.where("name", "Bella"));
        const refused = (method: string) => new RegExp(`^${method}\\(\\) can't write through a union`);

        const { statements } = await sqlOf(async () => {
            await expect(union().update({ votes: 1 })).rejects.toThrow(refused("update"));
            await expect(union().delete()).rejects.toThrow(refused("delete"));
            await expect(union().forceDelete()).rejects.toThrow(refused("forceDelete"));
            await expect(union().restore()).rejects.toThrow(refused("restore"));
            await expect(union().increment("votes")).rejects.toThrow(refused("increment"));
            await expect(union().decrement("votes")).rejects.toThrow(refused("decrement"));
            await expect(union().incrementEach({ votes: 1 })).rejects.toThrow(refused("incrementEach"));
            await expect(union().decrementEach({ votes: 1 })).rejects.toThrow(refused("decrementEach"));
            await expect(union().updateOrInsert({ email: "anna@example.com" }, { votes: 1 })).rejects.toThrow(refused("updateOrInsert"));
            await expect(User.where("name", "Anna").unionAll(User.where("name", "Bella")).update({ votes: 1 })).rejects.toThrow(refused("update"));
        });

        expect(statements).toEqual([]);
        expect((await User.withTrashed().orderBy("id").pluck("votes")).all()).toEqual([10, 5, 3]);
    });

    it("picks its rows with whereIn() and a union of keys, and insertUsing() takes a union's rows", async () => {
        const { anna, bella } = await seed();
        const keys = User.query().select("id").where("name", "Anna").union(User.query().select("id").where("name", "Bella"));

        expect(await User.whereIn("id", keys).update({ votes: 1 })).toBe(2);
        expect((await User.whereKey([anna.id, bella.id]).pluck("votes")).all()).toEqual([1, 1]);

        const names = User.query().select("name", "status").where("name", "Anna").union(User.query().select("name", "status").where("name", "Bella"));
        expect(await Country.query().insertUsing(["name", "code"], names)).toBe(2);
        expect((await Country.query().orderBy("name").pluck("name")).all()).toEqual(["Anna", "Bella"]);
    });
});

describe("a cast of several columns in a query write", () => {
    /**
     * A box, and a shipment of it to 1 High Street, London.
     */
    async function shipped() {
        const item = await Item.create({ name: "Box" });
        const shipment = await Shipment.create({ item_id: item.id, address: new Address("1 High Street", "London") } as never);

        return { item, shipment };
    }

    it("update() stores the value in the columns its cast writes, as a save would", async () => {
        const { shipment } = await shipped();

        const { result, statements } = await sqlOf(() =>
            Shipment.where("id", shipment.id).update({ address: new Address("2 Low Road", "Leeds") } as never)
        );

        expect(result).toBe(1);
        expect(statements).toEqual(['update "shipments" set "address_line" = ?, "address_city" = ?, "updated_at" = ? where "id" = ?']);
        expect((await Shipment.findOrFail(shipment.id)).address).toEqual(new Address("2 Low Road", "Leeds"));

        await Shipment.where("id", shipment.id).update({ address: null } as never);
        expect((await Shipment.findOrFail(shipment.id)).getAttributes()).toMatchObject({ address_line: null, address_city: null });
    });

    it("updateOrInsert() and upsert() store it the same way, on their update and their insert", async () => {
        const { item, shipment } = await shipped();
        const at = new Date("2030-01-02T03:04:05.000Z");

        await Shipment.query().updateOrInsert({ id: shipment.id } as never, { address: new Address("3 Mill Lane", "York") } as never);
        expect((await Shipment.findOrFail(shipment.id)).address).toEqual(new Address("3 Mill Lane", "York"));

        const fresh = "01j0000000000000000000000a";
        await Shipment.query().updateOrInsert(
            { id: fresh } as never,
            {
                item_id: item.id,
                address: new Address("4 Bank Street", "Bath"),
                created_at: at,
                updated_at: at
            } as never
        );
        expect((await Shipment.findOrFail(fresh)).address).toEqual(new Address("4 Bank Street", "Bath"));

        await Shipment.query().upsert([{ id: shipment.id, item_id: item.id, address: new Address("5 Quay", "Bristol") }] as never, ["id"], [
            "address"
        ] as never);
        expect((await Shipment.findOrFail(shipment.id)).address).toEqual(new Address("5 Quay", "Bristol"));
    });
});

describe("insertOrIgnore", () => {
    it("skips the rows whose unique key is taken, and counts the rows it inserted (the rows go in as given, timestamps too)", async () => {
        await seed();

        const inserted = await User.query().insertOrIgnore([
            { name: "Anna again", email: "anna@example.com", created_at: longAgo, updated_at: longAgo },
            { name: "Dave", email: "dave@example.com", created_at: longAgo, updated_at: longAgo }
        ]);

        expect(inserted).toBe(1);
        expect((await User.withTrashed().orderBy("id").pluck("name")).all()).toEqual(["Anna", "Bella", "Chris", "Dave"]);
    });

    it("refuses a row that breaks another rule, on every database, and inserts none of the rows", async () => {
        await seed();

        const nobody = { name: null as never, email: "nobody@example.com", created_at: longAgo, updated_at: longAgo };

        await expect(User.query().insertOrIgnore([nobody])).rejects.toThrow();
        await expect(
            User.query().insertOrIgnore([{ name: "Dave", email: "dave@example.com", created_at: longAgo, updated_at: longAgo }, nobody])
        ).rejects.toThrow();

        expect(await User.withTrashed().count()).toBe(3);
    });
});

describe("insertOrIgnore and upsert with nothing to update, on any table and any rows", () => {
    it("skip a row that meets an existing one on a table with no key of its own, one row or several, and count the rest", async () => {
        const { anna, bella } = await seed();
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });
        await anna.related("roles").attach(admin.id);
        const link = (user: User, role: Role) => ({ user_id: user.id, role_id: role.id });

        expect(await RoleUser.query().insertOrIgnore([link(anna, admin)] as never)).toBe(0);
        expect(await RoleUser.query().insertOrIgnore([link(anna, editor)] as never)).toBe(1);
        expect(await RoleUser.query().insertOrIgnore([link(anna, admin), link(bella, admin)] as never)).toBe(1);
        expect(await RoleUser.query().upsert([link(bella, editor), link(bella, admin)] as never, ["user_id", "role_id"] as never, [])).toBe(1);
        expect(await RoleUser.query().upsert([link(bella, editor)] as never, ["user_id", "role_id"] as never, [])).toBe(0);
        expect(await RoleUser.query().count()).toBe(4);
    });

    it("insert one of two rows that share a unique key in one call, as every database does", async () => {
        await seed();
        const tess = { name: "Tess", email: "tess@example.com", created_at: longAgo, updated_at: longAgo };

        expect(await User.query().insertOrIgnore([tess, { ...tess, name: "Tess again" }])).toBe(1);
        expect(await User.query().insertOrIgnore([tess])).toBe(0);
        expect(
            await User.query().upsert(
                [
                    { name: "Uma", email: "uma@example.com" },
                    { name: "Uma again", email: "uma@example.com" }
                ],
                "email",
                []
            )
        ).toBe(1);
        // upsert() keeps the last of two rows with the same key, as it says
        expect((await User.where("email", "like", "%a@example.com").orderBy("email").pluck("name")).all()).toEqual(["Anna", "Bella", "Uma again"]);
        expect(await User.where("email", "tess@example.com").value("name")).toBe("Tess");
    });

    it("still throw for an error other than a repeated key, inserting none of the rows", async () => {
        await seed();
        const admin = await Role.create({ name: "admin" });

        await expect(RoleUser.query().insertOrIgnore([{ user_id: null, role_id: admin.id }] as never)).rejects.toThrow();
        await expect(
            RoleUser.query().insertOrIgnore([
                { user_id: 1, role_id: admin.id },
                { user_id: null, role_id: admin.id }
            ] as never)
        ).rejects.toThrow();
        expect(await RoleUser.query().count()).toBe(0);
    });
});

describe("writes through an aliased query", () => {
    it("update and delete pick the rows by their keys, so the alias keeps its meaning", async () => {
        await seed();

        const updated = await User.query()
            .as("u")
            .where("u.votes" as never, ">=", 5 as never)
            .update({ status: "inactive" });
        const deleted = await User.query()
            .as("u")
            .where("u.name" as never, "Anna" as never)
            .delete();

        expect([updated, deleted]).toEqual([2, 1]);
        expect((await User.withTrashed().orderBy("id").get()).map((user) => [user.name, user.status, user.trashed()])).toEqual([
            ["Anna", "inactive", true],
            ["Bella", "inactive", false],
            ["Chris", "active", true]
        ]);
    });
});
