import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { db, MassAssignmentException, Model, Collection } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Address, AddressCast, Item, Post, Shipment, User } from "#tests/support/models";

useDatabase();

/*
 * Models that point back at each other, copies of computed attributes, guarded search keys, class fields that hide
 * accessors, and the values each driver reads in its own way.
 */

/** A user whose posts point back at it once loaded. */
class Chaperoned extends User {
    declare posts: Collection<Post>;

    /**
     * The user's relations, with posts chaperoned back to the user.
     */
    override relations() {
        return { ...super.relations(), posts: this.hasMany(() => Post, "user_id").chaperone("author") };
    }
}

/** A shipment whose cast attribute is a class field without `declare`, hiding the cast's accessor. */
class Parcel extends Model.table("shipments") {
    static override casts = { address: AddressCast };
    static override fillable = ["item_id", "address"];
    address?: Address | null;
}

describe("models that point back at each other", () => {
    it("serialise to JSON and push() without going round forever", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "one" });

        const users = await Chaperoned.query().with("posts").get();
        const user = users[0]!;
        user.posts[0]!.title = "changed";

        expect(user.posts[0]!.getRelation("author")).toBe(user);
        expect(JSON.parse(JSON.stringify(users))[0].posts[0].title).toBe("changed");
        expect(await user.push()).toBe(true);
        expect((await Post.firstOrFail()).title).toBe("changed");
    });
});

describe("attributes a query computes", () => {
    it("replicate() leaves out counts and raw selects, so the copy saves", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "one" });

        const counted = await User.query().withCount("posts").selectRaw("1 as one").findOrFail(anna.id);
        const copy = counted.replicate().fill({ email: "copy@example.com" });

        await copy.save();

        expect(await User.count()).toBe(2);
    });
});

describe("search keys", () => {
    it("firstOrCreate() with a search key that isn't fillable throws, and creates nothing", async () => {
        class NameOnly extends User {
            static override fillable = ["name"];
        }

        await expect(NameOnly.firstOrCreate({ email: "anna@example.com" }, { name: "Anna" })).rejects.toThrow(MassAssignmentException);
        expect(await User.count()).toBe(0);
    });
});

describe("class fields", () => {
    it("one that hides a cast's accessor is refused at first use, and saves nothing", async () => {
        const item = await Item.create({ name: "box" });
        await Shipment.create({ item_id: item.id, address: new Address("1 High Street", "London") } as never);

        await expect(Parcel.firstOrFail()).rejects.toThrow(/declare/);
        expect((await Shipment.firstOrFail()).address).toEqual(new Address("1 High Street", "London"));
    });
});

describe("values each driver reads its own way", () => {
    it.runIf(dialect === "mysql")("a bit(1) boolean reads false and true", async () => {
        await sql`create temporary table bits (id int primary key, flag bit(1))`.execute(db());

        try {
            await sql`insert into bits values (1, b'0'), (2, b'1')`.execute(db());

            class Bit extends Model.table("bits" as never) {
                static override casts = { flag: "boolean" } as const;
            }

            const rows = await Bit.query()
                .orderBy("id" as never)
                .get();

            expect(rows.map((row) => (row as unknown as { flag: boolean }).flag)).toEqual([false, true]);
        } finally {
            await sql`drop temporary table bits`.execute(db());
        }
    });

    it.runIf(dialect === "mssql")("a uniqueidentifier reads in lowercase", async () => {
        const { rows } = await sql<{ id: string }>`select cast('01A21BEB-AE7A-75F7-8D2E-CCA8AE50C889' as uniqueidentifier) as id`.execute(db());

        expect(rows[0]!.id).toBe("01a21beb-ae7a-75f7-8d2e-cca8ae50c889");
    });

    it.runIf(dialect === "sqlite")("a null byte in text throws on SQLite, and the connection stays usable", async () => {
        await expect(User.create({ name: "An\u0000na", email: "anna@example.com" })).rejects.toThrow(/null byte/i);
        expect(await User.count()).toBe(0);
    });
});
