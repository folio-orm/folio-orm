import { describe, expect, it } from "vitest";
import { dialect, useDatabase } from "#tests/support/db";
import { Comment, Country, Order, Post, Role, User } from "#tests/support/models";
import { names } from "#tests/support/helpers";

useDatabase();

/*
 * Joins and aliases: the columns folio adds itself in a joined query, joined columns named like the model's own, pluck
 * and left joins, values in a join closure, writes through a join or a limit, table aliases and aliases too long for
 * Postgres, the same pivot table twice, and bare column names next to a relation's own join.
 */

const LONG_RELATION = "postsWrittenDuringTheAnnualHolidayPromotionCampaignForReaders";

/** A user with a relation whose name is long enough that its count alias passes 63 bytes. */
class Reader extends User {
    /**
     * The user's relations, plus one with a long name.
     */
    override relations() {
        return { ...super.relations(), [LONG_RELATION]: this.hasMany(() => Post, "user_id") } as ReturnType<User["relations"]> & {
            postsWrittenDuringTheAnnualHolidayPromotionCampaignForReaders: ReturnType<User["relations"]>["posts"];
        };
    }
}

/**
 * Anna (10 votes, United Kingdom) with the posts "Hello" (9 votes) and "Second" (0 votes), two orders and the roles
 * admin and editor; Bella (5 votes, inactive, Ireland) with the posts "Other" and "Last" (0 votes each), one order and
 * the role editor; Chris (0 votes, no country) with nothing; Dora, soft-deleted, with one order. Bella commented on
 * "Hello". Post ids start at 3, so a post's id is never its author's.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10, country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5, status: "inactive", country_id: ie.id });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });
    const dora = await User.create({ name: "Dora", email: "dora@example.com", votes: 0 });
    await dora.delete();

    for (const title of ["pad 1", "pad 2"]) {
        await (await Post.create({ user_id: chris.id, title })).forceDelete();
    }

    const hello = await Post.create({ user_id: anna.id, title: "Hello", votes: 9 });
    const second = await Post.create({ user_id: anna.id, title: "Second", votes: 0 });
    const other = await Post.create({ user_id: bella.id, title: "Other", votes: 0 });
    const last = await Post.create({ user_id: bella.id, title: "Last", votes: 0 });
    await Comment.create({ body: "nice", commentable_type: "post", commentable_id: hello.id, user_id: bella.id });

    await Order.create({ user_id: anna.id, total: "100.25" });
    await Order.create({ user_id: anna.id, total: "200.25" });
    await Order.create({ user_id: bella.id, total: "10.50" });
    await Order.create({ user_id: dora.id, total: "5.00" });

    const admin = await Role.create({ name: "admin" });
    const editor = await Role.create({ name: "editor" });
    await anna.related("roles").attach([admin.id, editor.id]);
    await bella.related("roles").attach(editor.id);

    return { gb, ie, anna, bella, chris, dora, hello, second, other, last, admin, editor };
}

describe("a joined query qualifies the columns folio adds itself", () => {
    /**
     * Users joined to their posts, one row per user.
     */
    const joined = () => User.query().join("posts", "posts.user_id", "=", "users.id").select("users.*").distinct();

    /**
     * Users joined to their posts, one row per post.
     */
    const perPost = () => User.query().join("posts", "posts.user_id", "=", "users.id").select("users.*");

    it("latest() orders by the model's created_at", async () => {
        await seed();

        expect(names(await joined().latest().get())).toEqual(["Anna", "Bella"]);
    });

    it("find() compares the model's key", async () => {
        const { anna } = await seed();

        expect((await joined().find(anna.id))?.name).toBe("Anna");
    });

    it("paginate() and count() count each user once", async () => {
        await seed();

        expect(await joined().count()).toBe(2);

        const page = await joined().paginate(10, 1);
        expect([page.total, page.items().length]).toEqual([2, 2]);
    });

    it("chunkById() orders and pages by the model's key", async () => {
        await seed();
        const seen: string[] = [];

        await joined().chunkById(1, (users) => {
            for (const user of users) {
                seen.push(user.name);
            }
        });

        expect(seen.sort()).toEqual(["Anna", "Bella"]);
    });

    it("cursorPaginate() orders by the model's key", async () => {
        await seed();

        const page = await joined().cursorPaginate(1);
        expect(page.items().length).toBe(1);

        const next = await joined().cursorPaginate(1, page.nextCursor());
        expect(names([...page.items(), ...next.items()])).toEqual(["Anna", "Bella"]);
    });

    it("a soft delete sets the model's deleted_at and updated_at", async () => {
        await seed();

        expect(await joined().where("users.votes", ">", 1).delete()).toBe(2);
        expect(names(await User.onlyTrashed().get())).toEqual(["Anna", "Bella", "Dora"]);
    });

    it("increment() changes the model's column", async () => {
        await seed();

        expect(await joined().where("posts.title", "Hello").increment("votes")).toBe(1);
        expect((await User.where("name", "Anna").firstOrFail()).votes).toBe(11);
    });

    it("latest() and paginate() together, with the soft-delete scope", async () => {
        await seed();

        const page = await perPost().latest().paginate(10);

        expect(page.toJSON().total).toBe(4);
    });

    it("the soft-delete scope leaves out a trashed user's joined rows in paginate()", async () => {
        await seed();

        // Dora's order joins her row, but she is soft-deleted
        const page = await User.query().join("orders", "orders.user_id", "=", "users.id").paginate(2, 1);

        expect(page.total).toBe(3);
    });

    it("whereKey(), wherePast() and withCount() in a joined query", async () => {
        const { anna } = await seed();

        expect(await perPost().whereKey([anna.id]).count()).toBe(2);
        expect(await perPost().wherePast("users.created_at").count()).toBe(4);

        const counted = await perPost().withCount("orders").orderBy("orders_count").get();
        expect(counted.map((u) => u.getAttribute("orders_count")).sort()).toEqual([1, 1, 2, 2]);
    });

    it("the soft-delete scope on a self join is qualified", async () => {
        await seed();

        const users = await User.query().join("users as twin", "twin.id", "=", "users.id").select("users.*").get();

        expect(names(users)).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("sum() of a qualified column in a joined query", async () => {
        await seed();

        expect(await perPost().sum("users.votes")).toBe(30);
    });
});

describe("joined columns named like the model's own", () => {
    it("don't overwrite the model's own id", async () => {
        const { anna, bella } = await seed();

        const users = await User.query().join("posts", "posts.user_id", "=", "users.id").get();
        expect(users.every((u) => [anna.id, bella.id].includes(u.id))).toBe(true);

        const withPost = await User.query()
            .join("posts", "posts.user_id", "=", "users.id")
            .select("users.*", "posts.id as post_id")
            .where("posts.title", "Other")
            .first();
        expect(withPost!.id).toBe(bella.id);
    });

    it("save() on a user read through a join updates that user", async () => {
        const { anna } = await seed();
        const [user] = await User.query().join("posts", "posts.user_id", "=", "users.id").where("users.name", "Anna").get();

        user!.name = "Changed";
        await user!.save();

        expect((await User.findOrFail(anna.id)).name).toBe("Changed");
        expect(names(await User.query().get())).toEqual(["Bella", "Changed", "Chris"]);
    });

    it("a join with select('*') keeps the post's own key", async () => {
        const { anna, second } = await seed();
        expect(second.id).not.toBe(anna.id);

        const post = await Post.query()
            .join("users", "users.id", "=", "posts.user_id")
            .select("*" as never)
            .where("posts.id", second.id)
            .firstOrFail();

        expect(post.id).toBe(second.id);
    });

    it("saving a post read through a join with select('*') changes that post only", async () => {
        const { second } = await seed();
        const post = await Post.query()
            .join("users", "users.id", "=", "posts.user_id")
            .select("*" as never)
            .where("posts.id", second.id)
            .firstOrFail();

        post.title = "Edited";
        await post.save();

        expect((await Post.findOrFail(second.id)).title).toBe("Edited");
        expect(await Post.where("title", "Edited").count()).toBe(1);
    });
});

describe("pluck and left joins", () => {
    it("pluck reads the qualified joined column, and keys by another", async () => {
        const { anna } = await seed();

        const titles = await User.query().join("posts", "posts.user_id", "=", "users.id").orderBy("posts.id").pluck("posts.title");
        expect(titles.all()).toEqual(["Hello", "Second", "Other", "Last"]);

        const byUser = await User.query()
            .join("posts", "posts.user_id", "=", "users.id")
            .where("users.id", anna.id)
            .orderBy("posts.id")
            .pluck("posts.title" as never, "users.name" as never);
        expect(byUser).toEqual({ Anna: "Second" });
    });

    it("a left join's missing row gives nulls, and the model's own casts are unaffected", async () => {
        await seed();

        const rows = await User.query()
            .leftJoin("countries", "countries.id", "=", "users.country_id")
            .select("users.*", "countries.code as country_code")
            .orderBy("users.id")
            .get();

        expect(rows.map((u) => [u.name, u.getAttribute("country_code")])).toEqual([
            ["Anna", "GB"],
            ["Bella", "IE"],
            ["Chris", null]
        ]);
        expect(rows[2]!.settings).toBeNull();
        expect(rows[2]!.is_admin).toBe(false);
    });
});

describe("a value in a join closure", () => {
    /**
     * Users joined to their posts titled Hello.
     */
    const hello = () => User.query().join("posts", (j) => j.on("posts.user_id", "=", "users.id").where("posts.title", "Hello"));

    it("is bound in a select, an update and a delete", async () => {
        await seed();

        expect(await hello().count()).toBe(1);

        expect(await hello().update({ status: "posted" })).toBe(1);
        expect(names(await User.where("status", "posted").get())).toEqual(["Anna"]);

        expect(await hello().forceDelete()).toBe(1);
        expect(names(await User.withTrashed().get())).toEqual(["Bella", "Chris", "Dora"]);
    });

    it("may be a subquery", async () => {
        await seed();
        const first = Post.query().selectRaw("min(id)");

        const rows = await User.query()
            .leftJoin("posts", (j) => j.on("posts.user_id", "=", "users.id").where("posts.id", first))
            .select("users.name", "posts.title")
            .orderBy("users.id")
            .get();

        expect(rows.map((r) => [r.name, r.getAttribute("title")])).toEqual([
            ["Anna", "Hello"],
            ["Bella", null],
            ["Chris", null]
        ]);
    });
});

describe("writes through a join or a limit", () => {
    it("a joined delete removes only the matching rows of the model's table", async () => {
        const { bella } = await seed();

        expect(await Post.query().join("users", "users.id", "=", "posts.user_id").where("users.status", "inactive").delete()).toBe(2);

        expect(await Post.where("user_id", bella.id).count()).toBe(0);
        expect(await Post.count()).toBe(2);
        expect(await User.withTrashed().count()).toBe(4);
    });

    it("an ordered, limited delete removes exactly the first rows", async () => {
        const { second, other } = await seed();

        expect(await Post.where("votes", 0).orderBy("id").limit(2).delete()).toBe(2);

        expect(await Post.whereKey([second.id, other.id]).count()).toBe(0);
        expect(await Post.count()).toBe(2);
    });

    it("forceDelete() with an OR deletes both", async () => {
        await seed();

        expect(await Post.query().where("title", "Hello").orWhere("title", "Second").forceDelete()).toBe(2);
    });
});

describe("aliases", () => {
    it("a table alias carries through paginate, soft deletes, eager loads and counts", async () => {
        await seed();

        const page = await User.query()
            .as("u")
            .where("u.votes" as never, ">=", 0 as never)
            .withCount("posts")
            .with("posts")
            .orderBy("u.name" as never)
            .paginate(2, 1);

        expect(page.toJSON().total).toBe(await User.count());
        expect(page.toJSON().total).toBe(3);

        for (const user of page.items()) {
            expect(user.getAttribute("posts_count")).toBe(user.posts.length);
        }

        expect(page.items().map((u) => u.name)).toEqual(["Anna", "Bella"]);
    });

    it("withCount() of a relation whose count alias passes 63 bytes: refused on Postgres, counted elsewhere", async () => {
        const { anna } = await seed();
        const counted = () =>
            Reader.query()
                .withCount(LONG_RELATION as "posts")
                .whereKey(anna.id)
                .get();

        if (dialect === "postgres") {
            await expect(counted()).rejects.toThrow(/longer than the 63 bytes Postgres keeps/);
        } else {
            expect((await counted())[0]!.getAttribute(`${LONG_RELATION}_count` as never)).toBe(2);
        }
    });

    it("withCount() under an alias of 70 characters: refused on Postgres, counted elsewhere", async () => {
        const { anna } = await seed();
        const alias = "x".repeat(70);
        const counted = () =>
            User.query()
                .withCount({ [`posts as ${alias}`]: (q: unknown) => q } as never)
                .whereKey(anna.id)
                .get();

        if (dialect === "postgres") {
            await expect(counted()).rejects.toThrow(/longer than the 63 bytes Postgres keeps/);
        } else {
            expect((await counted())[0]!.getAttribute(alias as never)).toBe(2);
        }
    });
});

describe("nested existence through the same pivot table twice", () => {
    it("users who share a role with Bella", async () => {
        await seed();

        const peers = await User.whereHas("roles.users", (q) => q.where("users.name", "Bella"))
            .orderBy("users.id")
            .get();

        expect(peers.map((u) => u.name)).toEqual(["Anna", "Bella"]);
    });

    it("roles held by someone who holds admin, with their user counts", async () => {
        await seed();

        const roles = await Role.query()
            .withCount("users")
            .whereHas("users.roles", (q) => q.where("roles.name", "admin"))
            .orderBy("roles.name")
            .get();

        expect(roles.map((r) => [r.name, r.getAttribute("users_count")])).toEqual([
            ["admin", 1],
            ["editor", 2]
        ]);
    });
});

describe("bare column names next to a relation's own join", () => {
    it("ordering a pivot relation by created_at orders by the related table's column", async () => {
        const { anna } = await seed();

        const roles = await anna.related("roles").orderBy("created_at").get();

        expect(roles.map((r) => r.name)).toEqual(["admin", "editor"]);
    });

    it("ordering an eager-loaded pivot relation by id", async () => {
        await seed();

        const users = await User.with({ roles: (q) => q.orderBy("id") })
            .orderBy("id")
            .get();

        expect(users.map((u) => u.roles.map((r) => r.name))).toEqual([["admin", "editor"], ["editor"], []]);
    });

    it("a joined query with eager loads and counts", async () => {
        const { hello } = await seed();

        const posts = await Post.query()
            .join("users", "users.id", "=", "posts.user_id")
            .with("author")
            .withCount("comments")
            .orderBy("posts.id")
            .get();

        expect(posts.length).toBe(4);
        expect(posts.find((p) => p.id === hello.id)!.getAttribute("comments_count")).toBe(1);
        expect(posts.every((p) => p.author?.id === p.user_id)).toBe(true);
    });
});
