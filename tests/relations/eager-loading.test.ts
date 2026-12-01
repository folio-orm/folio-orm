import { describe, expect, expectTypeOf, it } from "vitest";
import type { Collection } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Address, Comment, Country, Item, Post, Role, Shipment, User } from "#tests/support/models";

useDatabase();

/**
 * Anna (United Kingdom) with three posts and three roles; Bella (Ireland) with one post and one role; Chris with nothing.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: ie.id });
    await User.create({ name: "Chris", email: "chris@example.com" });
    const p1 = await Post.create({ user_id: anna.id, title: "One", votes: 3 });
    await Post.create({ user_id: anna.id, title: "Two", votes: 9 });
    await Post.create({ user_id: anna.id, title: "Three", votes: 1 });
    const p4 = await Post.create({ user_id: bella.id, title: "Four", votes: 4 });
    const [admin, editor, viewer] = [
        await Role.create({ name: "admin" }),
        await Role.create({ name: "editor" }),
        await Role.create({ name: "viewer" })
    ];
    await anna.related("roles").attach([viewer!.id, admin!.id, editor!.id]);
    await bella.related("roles").attach(editor!.id);
    return { anna, bella, p1, p4 };
}

describe("a limit inside an eager load applies to each parent", () => {
    it("hasMany: limit, offset, offset alone; no row number left on the models", async () => {
        await seed();
        const top = await User.with({ posts: (q) => q.orderByDesc("votes").limit(2) })
            .orderBy("name")
            .get();
        expect(top.map((u) => u.posts.map((p) => p.title))).toEqual([["Two", "One"], ["Four"], []]);
        expect(top[0]!.posts[0]!.getAttributes()).not.toHaveProperty("orm_row");

        const second = await User.with({ posts: (q) => q.orderBy("votes").offset(1).limit(1) })
            .orderBy("name")
            .get();
        expect(second.map((u) => u.posts.map((p) => p.title))).toEqual([["One"], [], []]);

        const rest = await User.with({ posts: (q) => q.orderBy("votes").offset(1) })
            .orderBy("name")
            .get();
        expect(rest.map((u) => u.posts.map((p) => p.title))).toEqual([["One", "Two"], [], []]);
    });

    it("a parent's own relation query keeps an ordinary limit", async () => {
        const { anna } = await seed();
        expect((await anna.related("posts").orderBy("id").limit(2).get()).map((p) => p.title)).toEqual(["One", "Two"]);
    });

    it("belongsToMany (pivot kept), hasManyThrough, morphMany", async () => {
        const { anna, p1, p4 } = await seed();
        const users = await User.with({ roles: (q) => q.orderBy("roles.name").limit(1) })
            .orderBy("name")
            .get();
        expect(users.map((u) => u.roles.map((r) => r.name))).toEqual([["admin"], ["editor"], []]);
        expect(users[0]!.roles[0]!.pivot.user_id).toBe(anna.id);

        const countries = await Country.with({ posts: (q) => q.orderByDesc("posts.votes").limit(1) })
            .orderBy("name")
            .get();
        expect(countries.map((c) => c.posts.map((p) => p.title))).toEqual([["Four"], ["Two"]]);
        expect(countries[0]!.posts[0]!.getAttributes()).not.toHaveProperty("orm_through_key");

        for (const body of ["a", "b", "c"]) await p1.related("comments").create({ body });
        await p4.related("comments").create({ body: "d" });
        const posts = await Post.with({ comments: (q) => q.orderByDesc("id").limit(2) })
            .whereIn("id", [p1.id, p4.id])
            .orderBy("id")
            .get();
        expect(posts.map((p) => p.comments.map((c: Comment) => c.body))).toEqual([["c", "b"], ["d"]]);
    });

    it("groupLimit on any query; counting it counts the kept rows", async () => {
        await seed();
        const best = await Post.query().orderByDesc("votes").groupLimit(1, "posts.user_id").get();
        expect(best.map((p) => p.title).sort()).toEqual(["Four", "Two"]);
        expect(await Post.query().groupLimit(1, "posts.user_id").count()).toBe(2);
    });
});

describe("nested lists in eager loads", () => {
    it('with({ author: ["country", { posts: (q) => … }] }) loads the relation and those inside it, typed', async () => {
        await seed();
        const posts = await Post.with({ author: ["country", { posts: (q) => q.orderByDesc("votes").limit(1) }] })
            .orderBy("id")
            .get();
        const author = posts[0]!.author!;
        expect(author.country?.code).toBe("GB");
        expect(author.posts.map((p) => p.title)).toEqual(["Two"]);
        expect(posts.at(-1)!.author!.country?.code).toBe("IE");
        expectTypeOf(author.country).toEqualTypeOf<Country | null>();
        expectTypeOf(author.posts).toEqualTypeOf<Collection<Post>>();

        const slim = (await Post.with({ author: ["country:id,code"] })
            .orderBy("id")
            .first())!;
        expect(Object.keys(slim.author!.country!.getAttributes()).sort()).toEqual(["code", "id"]);

        const users = await User.query().orderBy("name").get();
        const loaded = await users.load({ posts: ["author", "author.country"] });
        expect(loaded[0]!.posts[0]!.author?.country?.code).toBe("GB");
        expectTypeOf(loaded[0]!.posts[0]!.author).toMatchTypeOf<(User & { country: Country | null }) | null>();
    });
});

describe("long key lists", () => {
    it("integer keys are written into the SQL, so any number of parents loads in one query", async () => {
        const { anna, bella } = await seed();
        const strangers = Array.from({ length: 70_000 }, (_, i) => ({ id: 100_000 + i, name: `U${i}` }));
        const users = User.hydrate([...strangers, { id: anna.id, name: "Anna" }, { id: bella.id, name: "Bella" }]);
        const loaded = await users.load("posts");
        expect(loaded.at(-2)!.posts).toHaveLength(3);
        expect(loaded.at(-1)!.posts).toHaveLength(1);
        expect(loaded[0]!.posts).toHaveLength(0);
        const counted = await users.loadCount("posts");
        expect(counted.at(-2)!.getAttribute("posts_count")).toBe(3);
    });

    it("whereIntegerInRaw makes every value an integer; whereKey uses it for integer keys", async () => {
        const { anna, bella } = await seed();
        const sql = User.query().whereIntegerInRaw("id", ["4", 5.9, "1; drop table users", 10n]).toSql();
        expect(sql).toMatch(/in \(4, 5, 0, 10\)/);
        expect(User.query().whereKey([anna.id, bella.id]).toSql()).toMatch(new RegExp(`in \\(${anna.id}, ${bella.id}\\)`));
        expect(
            (
                await User.query()
                    .whereIntegerInRaw("id", [String(bella.id)])
                    .pluck("name")
            ).all()
        ).toEqual(["Bella"]);
        expect(await User.query().whereIntegerNotInRaw("id", [anna.id]).count()).toBe(2);
        expect(await User.query().whereIntegerInRaw("id", []).count()).toBe(0);
        expect(await User.query().where("name", "Chris").orWhereIntegerInRaw("id", [anna.id]).count()).toBe(2);
    });

    it("other keys load in batches, under the databases' bound-parameter limits", async () => {
        const item = await Item.create({ name: "Kettle" });
        const shipment = new Shipment({ item_id: item.id });
        shipment.address = new Address("1 High Street", "London");
        await shipment.save();
        await Shipment.create({ item_id: item.id });
        const strangers = Array.from({ length: 70_000 }, (_, i) => ({ id: `missing-${i}`, name: "x" }));
        const items = await Item.hydrate([...strangers, { id: item.id, name: "Kettle" }]).load("shipments");
        expect(items.at(-1)!.shipments).toHaveLength(2);
        expect(items[0]!.shipments).toHaveLength(0);

        const rows = Array.from({ length: 40_000 }, (_, i) => ({ id: `s${i}`, item_id: i === 39_999 ? item.id : `missing-${i}` }));
        const shipments = await Shipment.hydrate(rows).load("item");
        expect(shipments.at(-1)!.item?.name).toBe("Kettle");
        expect(shipments[0]!.item).toBeNull();
    });
});
