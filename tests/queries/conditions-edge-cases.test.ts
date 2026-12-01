import { describe, expect, it } from "vitest";
import { column, db, Model, ModelNotFoundException, sql, transaction, Collection } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Comment, Country, Item, Post, Shipment, Tag, User, Video } from "#tests/support/models";
import { names, run, schema, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Where clauses past the everyday ones: an OR or a NOT inside a relation's filter, null and undefined as values, keys
 * that can't be keys, empty lists and groups, booleans on each driver, LIKE patterns holding wildcard characters, and
 * the rows an update reports.
 */

/** Users whose "pinned" posts are defined with an orWhere: more than 10 votes, or the title "Pinned". */
class PinUser extends Model.table("users") {
    declare pinned: Collection<Post>;

    /**
     * The user's pinned posts.
     */
    relations() {
        return {
            pinned: this.hasMany(() => Post, "user_id")
                .where("votes", ">", 10)
                .orWhere("title", "Pinned")
        };
    }
}

/** Reviews with a nullable boolean. */
class Review extends Model.define("reviews", { id: column.id(), verified: column.boolean().nullable().fillable() }) {
    static override timestamps = false;
}

/** People with a Unicode name column (nvarchar on SQL Server). */
class Person extends Model.define("people", { id: column.id(), name: column.string().fillable() }) {
    static override timestamps = false;
}

/** Flags with a boolean column: bit(1) on MySQL, bit on SQL Server, an integer on SQLite. */
class Flag extends Model.define("flags", {
    id: column.id(),
    name: column.string().fillable(),
    on: column.boolean().fillable()
}) {}

useOwnTables(["reviews", "people", "flags"], async () => {
    await schema().create("reviews", (t) => {
        t.id();
        t.boolean("verified").nullable();
    });

    await schema().create("people", (t) => {
        t.id();
        t.string("name");
    });

    if (dialect === "mysql") {
        await run("create table flags (id integer primary key auto_increment, name varchar(20) not null, `on` bit(1) not null)");
    } else if (dialect === "mssql") {
        await run("create table flags (id integer identity primary key, name varchar(20) not null, [on] bit not null)");
    } else if (dialect === "postgres") {
        await run(`create table flags (id serial primary key, name varchar(20) not null, "on" boolean not null)`);
    } else {
        await run(`create table flags (id integer primary key autoincrement, name varchar(20) not null, "on" integer not null)`);
    }
});

/**
 * Anna (10 votes, admin, United Kingdom), Bella (5 votes, inactive, Ireland) and Chris (0 votes, no country).
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10, is_admin: true, country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5, status: "inactive", country_id: ie.id });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });

    return { gb, ie, anna, bella, chris };
}

/**
 * Add Zero, a user whose key is 0, so a query that turned a bad key into 0 would find a row.
 */
async function addUserZero(): Promise<void> {
    const zero = { id: 0, name: "Zero", email: "zero@example.com" };

    if (dialect !== "mysql") {
        await User.forceCreate(zero);

        return;
    }

    // MySQL takes an explicit 0 as "the next id" unless the session says otherwise
    await transaction(async () => {
        await sql`set @saved_mode = @@session.sql_mode`.execute(db());
        await sql`set session sql_mode = concat(@@sql_mode, ',NO_AUTO_VALUE_ON_ZERO')`.execute(db());
        await User.forceCreate(zero);
        await sql`set session sql_mode = @saved_mode`.execute(db());
    });
}

describe("an OR or a NOT inside a relation's filter", () => {
    /**
     * Anna (5 votes) with the post "A" (1 vote), Bella (5 votes) with the post "Hello" (50 votes), Chris with no posts.
     */
    async function seedPosts() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 5 });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
        await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });
        await Post.create({ user_id: anna.id, title: "A", votes: 1 });
        await Post.create({ user_id: bella.id, title: "Hello", votes: 50 });

        return { anna, bella };
    }

    it("whereHas through a soft-deleting related model keeps an orWhere inside its group", async () => {
        await seedPosts();

        const posts = await Post.whereHas("author", (q) => q.where("name", "Anna").orWhere("name", "Nobody"))
            .orderBy("id")
            .get();

        expect(posts.map((p) => p.title)).toEqual(["A"]);
    });

    it("related().count() of a relation defined with orWhere counts only the parent's rows", async () => {
        const { anna } = await seedPosts();

        const pinUser = await PinUser.findOrFail(anna.id);

        expect(await pinUser.related("pinned").count()).toBe(0);
    });

    it("whereNot first in a whereHas closure negates only its own condition", async () => {
        const { anna, bella } = await seedPosts();
        await Post.create({ user_id: bella.id, title: "B2", votes: 2 });

        const posts = await Post.whereHas("author", (q) => {
            q.whereNot("name", "Bella");
            q.where("votes", ">", 1);
        })
            .orderBy("id")
            .get();

        expect(posts.map((p) => p.user_id)).toEqual([anna.id]);
    });

    it("an orWhere first in a whereHas or has closure stays inside the relation's rows", async () => {
        await seedPosts();

        const users = await User.whereHas("posts", (q) => q.orWhere("votes", ">", 49))
            .orderBy("id")
            .get();

        expect(users.map((u) => u.name)).toEqual(["Bella"]);
        expect(await User.whereHas("posts", (q) => q.orWhere("votes", ">", 49)).count()).toBe(1);
        expect(
            await User.query()
                .has("posts", ">=", 1, (q) => q.orWhere("votes", ">", 49))
                .count()
        ).toBe(1);
        expect(await User.whereDoesntHave("posts", (q) => q.orWhere("votes", ">", 49)).count()).toBe(2);
    });

    it("an orWhere first in a withCount or withSum closure counts only the row's own related rows", async () => {
        await seedPosts();

        const users = await User.query()
            .withSum({ posts: (q) => q.orWhere("votes", ">", 49) }, "votes")
            .withCount({ posts: (q) => q.orWhere("votes", ">", 49) })
            .orderBy("id")
            .get();

        expect(users.map((u) => [u.name, u.getAttribute("posts_count"), u.getAttribute("posts_sum_votes")])).toEqual([
            ["Anna", 0, null],
            ["Bella", 1, 50],
            ["Chris", 0, null]
        ]);
    });

    it("an orWhere first in an eager-load constraint loads only the parent's own related rows", async () => {
        const post = await Post.create({ title: "A", votes: 1, user_id: (await User.create({ name: "Anna", email: "anna@example.com" })).id });
        const video = await Video.create({ title: "V" });
        const news = await Tag.create({ name: "news" });
        await Tag.create({ name: "sport" });

        // the video has the post's id, and the tag "news" is the video's only
        expect(video.id).toBe(post.id);
        await video.related("tags").attach(news.id);

        const loaded = await Post.with({ tags: (q) => q.orWhere("name", "news") }).findOrFail(post.id);

        expect([...loaded.tags]).toEqual([]);
    });

    it("an orWhere first in a whereHasMorph closure stays inside the target's rows", async () => {
        const { anna } = await seedPosts();
        const [first] = await Post.where("user_id", anna.id).get();
        await Comment.create({ body: "On A", commentable_type: "post", commentable_id: first!.id });

        const found = await Comment.query()
            .whereHasMorph("commentable", [Post], (q) => q.orWhere("title", "Hello"))
            .get();

        expect(found).toHaveLength(0);
    });
});

describe("null as a value", () => {
    it("!= null and <> null mean IS NOT NULL", async () => {
        await seed();

        expect(names(await User.where("country_id", "!=", null).get())).toEqual(["Anna", "Bella"]);
        expect(names(await User.where("country_id", "<>", null).get())).toEqual(["Anna", "Bella"]);
    });

    it("null in a where object means IS NULL", async () => {
        await seed();

        expect(await User.where({ country_id: null, status: "active" }).count()).toBe(1);
    });

    it("whereNotIn leaves out the NULL rows, and refuses a null in the list, which NOT IN would match nothing with", async () => {
        const { gb } = await seed();

        expect(names(await User.whereNotIn("country_id", [gb.id]).get())).toEqual(["Bella"]);
        await expect(User.whereNotIn("country_id", [gb.id, null as never]).get()).rejects.toThrow(/whereNotNull/);
    });
});

describe("undefined as a value", () => {
    it("is refused with any operator, and in object form", async () => {
        await seed();

        await expect(User.where({ id: undefined } as never).first()).rejects.toThrow(/undefined/);
        await expect(User.where("email", undefined as never).first()).rejects.toThrow(/undefined/);
        await expect(User.where("votes", ">", undefined as never).get()).rejects.toThrow(/undefined/);
        await expect(User.where("votes", "!=", undefined as never).get()).rejects.toThrow(/undefined/);
        await expect(User.where("status", "<>", undefined as never).get()).rejects.toThrow(/undefined/);
    });

    it("firstOrCreate({ email: undefined }) is refused", async () => {
        await seed();

        await expect(User.firstOrCreate({ email: undefined } as never)).rejects.toThrow(/undefined/);
    });

    it("update(), delete() and forceDelete() filtered by an undefined value are refused, and write nothing", async () => {
        await seed();

        await expect(User.where({ id: undefined } as never).update({ votes: 9 })).rejects.toThrow(/undefined/);
        await expect(User.where({ id: undefined } as never).delete()).rejects.toThrow(/undefined/);
        await expect(User.where({ id: undefined } as never).forceDelete()).rejects.toThrow(/undefined/);

        expect(await User.query().count()).toBe(3);
        expect(await User.where("votes", 9).count()).toBe(0);
    });

    it("whereIn refuses an undefined among the values; whereKey leaves it out", async () => {
        const { anna } = await seed();

        await expect(
            User.query()
                .whereIn("id", [anna.id, undefined] as never)
                .count()
        ).rejects.toThrow(/whereIn/);
        expect(
            await User.query()
                .whereKey([anna.id, undefined] as never)
                .count()
        ).toBe(1);
    });
});

describe("keys that can't be keys", () => {
    it("find(), findOrFail() and whereKey() of undefined, null or 0 find nothing", async () => {
        await seed();

        expect(await User.find(undefined as never)).toBeNull();
        expect(await User.find(null as never)).toBeNull();
        expect(await User.find(0)).toBeNull();
        expect(await User.whereKey(undefined as never).first()).toBeNull();
        await expect(User.findOrFail(null as never)).rejects.toThrow(ModelNotFoundException);
        await expect(User.findOrFail(undefined as never)).rejects.toThrow(ModelNotFoundException);
    });

    it("find() of a non-numeric string never finds the row with id 0", async () => {
        await seed();
        await addUserZero();

        expect(await User.query().whereKey(0).count()).toBe(1);
        expect(await User.find("abc" as never)).toBeNull();
    });

    it("findMany() of fractional and non-numeric strings finds nothing, not the rows with ids 1 and 0", async () => {
        await seed();
        await addUserZero();

        expect([...(await User.findMany(["1.5", "abc"] as never))].map((u) => u.id)).toEqual([]);
    });

    it("whereKeyNot() of a non-numeric string leaves every row in, the row with id 0 too", async () => {
        await seed();
        await addUserZero();

        expect(
            await User.query()
                .whereKeyNot(["abc"] as never)
                .count()
        ).toBe(4);
    });

    it("findMany() with '1e3' and '1.9' finds no row, not the users 1000 and 1", async () => {
        const { anna } = await seed();
        await User.forceCreate({ id: 1000, name: "Thousand", email: "thousand@example.com" });

        expect(anna.id).toBe(1);
        expect(await User.findMany(["1e3"] as never)).toHaveLength(0);
        expect(await User.findMany(["1.9"] as never)).toHaveLength(0);
    });

    it("an integer key given as a string finds its row", async () => {
        const { bella } = await seed();

        expect((await User.findMany([String(bella.id)] as never)).map((u) => u.name)).toEqual(["Bella"]);
        expect((await User.find(String(bella.id) as never))?.name).toBe("Bella");
    });

    it("the string keys '0' and '' are real keys: relations load and count through them", async () => {
        for (const id of ["0", ""]) {
            const item = await Item.forceCreate({ id, name: `item '${id}'` });
            expect(item.id).toBe(id);

            await Shipment.create({ item_id: id });
            expect(await item.related("shipments").count()).toBe(1);
        }

        const shipments = await Shipment.with("item").get();
        expect(shipments.map((s) => s.item?.name).sort()).toEqual(["item ''", "item '0'"]);

        const items = await Item.with("shipments").withCount("shipments").get();
        expect(items.map((i) => [i.shipments.length, i.getAttribute("shipments_count")])).toEqual([
            [1, 1],
            [1, 1]
        ]);
    });
});

describe("dates and objects as values", () => {
    it("a Date in object form is kept as a condition", async () => {
        const { anna } = await seed();

        expect((await User.where({ created_at: anna.created_at }).first())?.name).toBe("Anna");
    });

    it("an invalid Date in an update is refused, and the column keeps its value", async () => {
        const { anna } = await seed();
        await User.where("id", anna.id).update({ born_on: "1990-05-17" });

        await expect(User.where("id", anna.id).update({ born_on: new Date("not a date") })).rejects.toThrow(/invalid Date/);
        expect((await User.findOrFail(anna.id)).born_on).not.toBeNull();
    });

    it("orWhere() with an object groups the object's own conditions", async () => {
        await seed();

        const q = User.where({ status: "active", votes: 10 }).orWhere({ status: "inactive", votes: 99 });

        expect(names(await q.get())).toEqual(["Anna"]);
    });
});

describe("empty and very long lists", () => {
    it("whereIn([]), destroy([]) and whereKey([]) write nothing", async () => {
        await seed();

        expect(await User.whereIn("id", []).delete()).toBe(0);
        expect(await User.destroy([])).toBe(0);
        expect(await User.whereKey([]).update({ status: "x" })).toBe(0);

        expect(await User.query().count()).toBe(3);
        expect(await User.where("status", "x").count()).toBe(0);
    });

    it("whereNotIn([]) keeps every row, and an empty orWhereIn adds none", async () => {
        await seed();

        expect(await User.query().whereNotIn("id", []).count()).toBe(3);
        expect(names(await User.where("name", "Anna").orWhereIn("id", []).get())).toEqual(["Anna"]);
        expect(
            await User.query()
                .whereNot((q) => q.whereIn("id", []))
                .count()
        ).toBe(3);
    });

    it("whereJsonOverlaps with [] and whereIntegerInRaw with [] match nothing", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings: { languages: ["en"] } });

        expect(await User.query().whereJsonOverlaps("settings->languages", []).count()).toBe(0);
        expect(await User.query().whereIntegerInRaw("id", []).count()).toBe(0);
    });

    it("70,000 values in whereIn stay under each database's parameter limit", async () => {
        await seed();
        const emails = Array.from({ length: 70_000 }, (_, i) => `u${i}@example.com`);

        expect(await User.whereIn("email", [...emails, "anna@example.com"]).count()).toBe(1);
    });
});

describe("empty groups", () => {
    it("an empty object or closure adds no condition, in where(), orWhere() and whereNot()", async () => {
        await seed();

        expect(await User.where({}).count()).toBe(3);
        expect(await User.where(() => {}).count()).toBe(3);
        expect(
            await User.where("status", "active")
                .where(() => {})
                .count()
        ).toBe(2);
        expect(
            await User.where("status", "active")
                .orWhere(() => {})
                .count()
        ).toBe(2);
        expect(
            await User.where("name", "Anna")
                .orWhere(() => {})
                .count()
        ).toBe(1);
        expect(
            await User.query()
                .whereNot(() => {})
                .count()
        ).toBe(3);
    });

    it("whereAny with no columns matches nothing; whereAll and whereNone with none match every row", async () => {
        await seed();

        expect(await User.query().whereAny([], "=", "x").count()).toBe(0);
        expect(await User.query().whereAny([], "=", 1).get()).toHaveLength(0);
        expect(await User.query().whereAll([], "=", 1).get()).toHaveLength(3);
        expect(await User.query().whereNone([], "=", 1).get()).toHaveLength(3);
    });

    it("groupBy() with no columns groups nothing", async () => {
        await seed();

        expect(await User.query().groupBy().get()).toHaveLength(3);
    });

    it("a NOT inside a NOT keeps both", async () => {
        await seed();

        expect(
            names(
                await User.query()
                    .whereNot((q) => q.whereNot((q2) => q2.where("votes", 0)))
                    .get()
            )
        ).toEqual(["Chris"]);
    });
});

describe("booleans on each driver", () => {
    it("compare with =, !=, whereIn, an object, an update's filter and raw SQL", async () => {
        await seed();

        expect(await User.where("is_admin", false).count()).toBe(2);
        expect(names(await User.where("is_admin", "!=", true).get())).toEqual(["Bella", "Chris"]);
        expect(await User.whereIn("is_admin", [true]).count()).toBe(1);
        expect(await User.where({ is_admin: false, status: "active" }).update({ votes: 1 })).toBe(1);
        expect(await User.query().whereRaw("is_admin = ?", [true]).count()).toBe(1);
    });

    it("where(), where({}), pluck() and value() see false as false", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", is_admin: false });
        await User.create({ name: "Bella", email: "bella@example.com", is_admin: true });

        expect(await User.where("is_admin", false).count()).toBe(1);
        expect(await User.where({ is_admin: false }).count()).toBe(1);
        expect(await User.where("is_admin", true).count()).toBe(1);
        expect(await User.query().orderBy("name").pluck("is_admin")).toEqual([false, true]);
        expect(await User.query().orderBy("name").value("is_admin")).toBe(false);
    });

    it("a nullable boolean keeps null apart from false, and both can be queried", async () => {
        await Review.create({ verified: null });
        await Review.create({ verified: false });
        await Review.create({ verified: true });

        expect((await Review.query().orderBy("id").pluck("verified")).all()).toEqual([null, false, true]);
        expect(await Review.where("verified", false).count()).toBe(1);
        expect(await Review.where("verified", true).count()).toBe(1);
        expect(await Review.whereNull("verified").count()).toBe(1);
    });

    it("a boolean column (bit(1) on MySQL) reads as true and false", async () => {
        await Flag.create({ name: "off", on: false });
        await Flag.create({ name: "on", on: true });

        expect((await Flag.query().orderBy("name").get()).map((f) => f.on)).toEqual([false, true]);
        expect(await Flag.query().orderBy("name").pluck("on")).toEqual([false, true]);
    });

    it("where() on a boolean column (bit(1) on MySQL) matches true and false", async () => {
        await Flag.create({ name: "off", on: false });
        await Flag.create({ name: "on", on: true });

        expect((await Flag.where("on", true).get()).map((f) => f.name)).toEqual(["on"]);
        expect((await Flag.where("on", false).get()).map((f) => f.name)).toEqual(["off"]);
    });
});

describe("LIKE patterns with wildcard characters in them", () => {
    /**
     * Two users: one named C:\temp\[draft]*? and one named drafty.
     */
    async function seedNames() {
        await User.create({ name: "C:\\temp\\[draft]*?", email: "path@example.com" });
        await User.create({ name: "drafty", email: "drafty@example.com" });
    }

    it("square brackets match themselves, with case or without", async () => {
        await seedNames();

        expect(await User.query().whereLike("name", "%[draft]%").pluck("email")).toEqual(["path@example.com"]);
        expect(await User.query().whereLike("name", "%[draft]%", true).pluck("email")).toEqual(["path@example.com"]);
    });

    it("a case-sensitive pattern takes * and ? as themselves, not as wildcards", async () => {
        await seedNames();

        expect(await User.query().whereLike("name", "%*?", true).count()).toBe(1);
        expect(await User.query().whereLike("name", "%x?", true).count()).toBe(0);
        expect(await User.query().whereLike("name", "C*", true).count()).toBe(0);
    });

    it("ignoring case matches accented and Cyrillic letters in either case", async () => {
        await Person.create({ name: "Ärger Ölmann" });
        await Person.create({ name: "Иван" });

        expect(await Person.query().whereLike("name", "ärger%").count()).toBe(1);
        expect(await Person.query().whereLike("name", "иван").count()).toBe(1);
    });
});

describe("the rows an update reports", () => {
    it("an update that changes nothing still counts the rows it matched, on every database", async () => {
        await Country.create({ name: "United Kingdom", code: "GB" });
        await Country.create({ name: "Ireland", code: "IE" });

        expect(await Country.where("code", "GB").update({ name: "United Kingdom" })).toBe(1);

        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        expect(await User.where("id", anna.id).increment("votes", 0)).toBe(1);
    });
});
