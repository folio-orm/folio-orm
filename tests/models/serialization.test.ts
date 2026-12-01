import { inspect } from "node:util";
import { afterEach, describe, expect, it } from "vitest";
import { AbstractPaginator, Collection, Model } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";

useDatabase();

afterEach(() => {
    AbstractPaginator.currentPageResolver(() => undefined);
    AbstractPaginator.currentPathResolver(() => "/");
});

class Dated extends Model.table("users") {
    static override readonly softDeletes = true;
    static override guarded: readonly string[] = [];
    static override dateFormat = "Y-m-d H:i";
    static override casts = { born_on: "date:Y-m-d" } as const;
}

describe("toJSON", () => {
    it("hidden / visible / appends, per class and per model; dates as ISO 8601", async () => {
        const user = await User.create({ name: "Anna", email: "anna@example.com", password: "secret" });
        const json = user.toJSON();
        expect(json).not.toHaveProperty("password");
        expect(json.created_at).toBe(user.created_at.toISOString());
        expect(JSON.parse(JSON.stringify(user)).name).toBe("Anna");
        expect(user.makeVisible("password").toJSON()).toHaveProperty("password");
        expect(user.makeHidden("email").toJSON()).not.toHaveProperty("email");
        expect(user.append("shout").toJSON().shout).toBe("ANNA");
        expect(Object.keys(user.setVisible(["name"]).toJSON())).toEqual(["name"]);
    });

    it("loaded relations serialise the same way, nested", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const user = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id, password: "x" });
        await Post.create({ user_id: user.id, title: "One" });
        const loaded = (await User.with("posts", "country").withCount("posts").find(user.id))!;
        const json = loaded.toJSON() as { posts: { title: string }[]; country: { code: string }; posts_count: number };
        expect(json.posts.map((p) => p.title)).toEqual(["One"]);
        expect(json.country.code).toBe("GB");
        expect(json.posts_count).toBe(1);
        expect(json).not.toHaveProperty("password");
    });

    it("a class dateFormat and a date cast's format", async () => {
        const user = await Dated.create({ name: "Anna", email: "anna@example.com", born_on: "1990-05-17" });
        const json = user.toJSON();
        expect(json.born_on).toBe("1990-05-17");
        expect(json.created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/);
    });
});

describe("util.inspect", () => {
    it("shows the class and the attributes, and the loaded relations when there are any", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "One" });

        const bare = inspect(await User.findOrFail(anna.id));
        const loaded = inspect(await User.with("posts").findOrFail(anna.id), { depth: 4 });

        expect(bare).toMatch(/^User \{/);
        expect(bare).toContain("name: 'Anna'");
        expect(bare).not.toContain("relations:");
        expect(loaded).toMatch(/relations: \{\s+posts: Collection\(1\)/);
        expect(loaded).toContain("Post {");
        expect(loaded).toContain("title: 'One'");
    });
});

describe("collections", () => {
    it("model-collection methods and the general helpers", async () => {
        const users = Collection.make<User>();
        for (const [name, votes] of [
            ["Anna", 10],
            ["Bella", 5],
            ["Chris", 5]
        ] as const) {
            users.push(await User.create({ name, email: `${name.toLowerCase()}@example.com`, votes }));
        }
        const all = await User.query().orderBy("id").get();
        expect(all).toBeInstanceOf(Collection);
        expect(all).toBeInstanceOf(Array);
        expect(all.modelKeys()).toEqual(users.map((u) => u.id));
        expect(all.find(users[1]!.id)?.name).toBe("Bella");
        expect(all.find((u) => u.votes === 10)?.name).toBe("Anna");
        expect(all.contains(users[2]!)).toBe(true);
        expect(all.pluck("name").all()).toEqual(["Anna", "Bella", "Chris"]);
        expect(all.pluck("votes", "name")).toEqual({ Anna: 10, Bella: 5, Chris: 5 });
        expect(Object.keys(all.keyBy("name"))).toEqual(["Anna", "Bella", "Chris"]);
        expect(Object.fromEntries(Object.entries(all.groupBy("votes")).map(([k, v]) => [k, v.length]))).toEqual({ "10": 1, "5": 2 });
        expect(all.sortBy("votes").first()?.votes).toBe(5);
        expect(all.sortByDesc("votes").first()?.name).toBe("Anna");
        expect(all.sum("votes")).toBe(20);
        expect(all.avg("votes")).toBeCloseTo(6.667, 2);
        expect(all.max("votes")).toBe(10);
        expect(all.where("votes", 5).pluck("name").all()).toEqual(["Bella", "Chris"]);
        expect(all.where("votes", ">", 5).length).toBe(1);
        expect(all.firstWhere("name", "Chris")?.votes).toBe(5);
        expect(all.except([users[0]!.id]).length).toBe(2);
        expect(all.only([users[0]!.id]).length).toBe(1);
        expect(all.map((u) => u.name)).toBeInstanceOf(Collection);
        expect(all.filter((u) => u.votes > 5)).toBeInstanceOf(Collection);
        expect(all.chunk(2).map((c) => c.length)).toEqual([2, 1]);
        const [high, low] = all.partition((u) => u.votes > 5);
        expect([high.length, low.length]).toEqual([1, 2]);
        expect(JSON.parse(JSON.stringify(all))[0]).not.toHaveProperty("password");
        expect(await all.toQuery().where("votes", 5).count()).toBe(2);
        await User.query().whereKey(users[0]!.id).update({ name: "Anna!" });
        expect((await all.fresh())[0]!.name).toBe("Anna!");
    });
});

describe("pagination", () => {
    it("the page JSON, links, a page resolver and a path", async () => {
        for (let i = 1; i <= 12; i++) await User.create({ name: `U${i}`, email: `u${i}@example.com` });
        AbstractPaginator.currentPageResolver((name) => (name === "page" ? 2 : undefined));
        AbstractPaginator.currentPathResolver(() => "https://api.test/users");
        const page = await User.query().orderBy("id").paginate(5);
        const json = page.toJSON();
        expect(json).toMatchObject({
            current_page: 2,
            per_page: 5,
            total: 12,
            last_page: 3,
            from: 6,
            to: 10,
            path: "https://api.test/users",
            first_page_url: "https://api.test/users?page=1",
            next_page_url: "https://api.test/users?page=3",
            prev_page_url: "https://api.test/users?page=1"
        });
        expect(json.links.map((l) => l.label)).toEqual(["&laquo; Previous", "1", "2", "3", "Next &raquo;"]);
        expect(page.appends({ sort: "name" }).nextPageUrl()).toBe("https://api.test/users?sort=name&page=3");
        const mapped = page.through((u) => u.name);
        expect(mapped.items()).toEqual(["U6", "U7", "U8", "U9", "U10"]);
        const fromQuery = await User.query().orderBy("id").paginate({ page: 3, per_page: 5 });
        expect(fromQuery.items().map((u) => u.name)).toEqual(["U11", "U12"]);
        const empty = await User.where("votes", 99).paginate(5, 1);
        expect(empty.toJSON()).toMatchObject({ total: 0, from: null, to: null, last_page: 1 });
    });

    it("simplePaginate: no total, one extra row says whether there's more", async () => {
        for (let i = 1; i <= 5; i++) await User.create({ name: `U${i}`, email: `u${i}@example.com` });
        const first = await User.query().orderBy("id").simplePaginate(2, 1);
        expect(first.items().map((u) => u.name)).toEqual(["U1", "U2"]);
        expect(first.hasMorePages()).toBe(true);
        const last = await User.query().orderBy("id").simplePaginate(2, 3);
        expect(last.items().map((u) => u.name)).toEqual(["U5"]);
        expect(last.hasMorePages()).toBe(false);
        expect(last.toJSON()).not.toHaveProperty("total");
    });

    it("cursorPaginate forwards and back, stable when rows are added", async () => {
        for (let i = 1; i <= 7; i++) await User.create({ name: `U${i}`, email: `u${i}@example.com`, votes: i % 3 });
        const q = () => User.query().orderBy("votes", "desc").orderBy("id");
        const p1 = await q().cursorPaginate(3);
        expect(p1.items().map((u) => u.name)).toEqual(["U2", "U5", "U1"]);
        expect(p1.previousCursor()).toBeNull();
        await User.create({ name: "New", email: "new@example.com", votes: 2 });
        const p2 = await q().cursorPaginate(3, p1.nextCursor()?.encode());
        expect(p2.items().map((u) => u.name)).toEqual(["U4", "U7", "U3"]);
        // going back sees the row added since: the three rows just before U4
        const back = await q().cursorPaginate(3, p2.previousCursor()?.encode());
        expect(back.items().map((u) => u.name)).toEqual(["U5", "New", "U1"]);
        const p3 = await q().cursorPaginate(3, p2.nextCursor()?.encode());
        expect(p3.items().map((u) => u.name)).toEqual(["U6"]);
        expect(p3.nextCursor()).toBeNull();
        expect(p3.toJSON()).toMatchObject({ per_page: 3, next_cursor: null });
    });
});
