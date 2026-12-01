import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { db, ModelNotFoundException, MultipleRecordsFoundException, transaction, type JoinClause, Collection } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Country, Post, User, type UserQuery } from "#tests/support/models";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/**
 * Three users: Anna (10 votes, admin, United Kingdom), Bella (5 votes, inactive, Ireland), Chris (0 votes, no country).
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({
        name: "Anna",
        email: "anna@example.com",
        votes: 10,
        is_admin: true,
        country_id: gb.id,
        settings: { theme: "dark", languages: ["en", "yo"] },
        born_on: "1990-05-17"
    });
    const bella = await User.create({
        name: "Bella",
        email: "bella@example.com",
        votes: 5,
        status: "inactive",
        country_id: ie.id,
        settings: { theme: "light", languages: ["en"] }
    });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });
    return { gb, ie, anna, bella, chris };
}

const names = (users: { name: string }[]) => users.map((u) => u.name).sort();

describe("where", () => {
    it("compares, with and without an operator, and by object", async () => {
        await seed();
        expect(names(await User.where("votes", 10).get())).toEqual(["Anna"]);
        expect(names(await User.where("votes", ">=", 5).get())).toEqual(["Anna", "Bella"]);
        expect(names(await User.where({ status: "active", votes: 0 }).get())).toEqual(["Chris"]);
        expect(names(await User.where("votes", "!=", 10).get())).toEqual(["Bella", "Chris"]);
    });

    it("keeps SQL precedence: a and b or c", async () => {
        await seed();
        const q = User.where("status", "active").where("votes", ">", 5).orWhere("name", "Chris");
        expect(names(await q.get())).toEqual(["Anna", "Chris"]);
    });

    it("groups nested conditions, and negates them", async () => {
        await seed();
        const q = User.where("status", "active").where((q) => q.where("votes", ">", 5).orWhere("name", "Bella"));
        expect(names(await q.get())).toEqual(["Anna"]);
        expect(
            names(
                await User.query()
                    .whereNot((q) => q.where("votes", ">", 5).orWhere("name", "Bella"))
                    .get()
            )
        ).toEqual(["Chris"]);
        // a closure gets the model's own builder, its scopes included
        expect(names(await User.where((q) => q.active().withVotes(1)).get())).toEqual(["Anna"]);
    });

    it("compares with null as IS NULL", async () => {
        await seed();
        expect(names(await User.where("country_id", null).get())).toEqual(["Chris"]);
        expect(names(await User.where("country_id", "!=", null).get())).toEqual(["Anna", "Bella"]);
        expect(names(await User.whereNull("country_id").get())).toEqual(["Chris"]);
        expect(names(await User.whereNotNull("country_id").get())).toEqual(["Anna", "Bella"]);
    });

    it("whereIn, whereNotIn, an empty list, a subquery", async () => {
        const { gb } = await seed();
        expect(names(await User.whereIn("votes", [0, 10]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.whereNotIn("votes", [0, 10]).get())).toEqual(["Bella"]);
        expect(await User.whereIn("votes", []).count()).toBe(0);
        expect(await User.whereNotIn("votes", []).count()).toBe(3);
        const britons = Country.query().select("id").where("code", "GB");
        expect(names(await User.whereIn("country_id", britons).get())).toEqual(["Anna"]);
        expect(gb.id).toBeTypeOf("number");
    });

    it("between, columns, any / all / none, like", async () => {
        await seed();
        expect(names(await User.whereBetween("votes", [1, 10]).get())).toEqual(["Anna", "Bella"]);
        expect(names(await User.query().whereNotBetween("votes", [1, 10]).get())).toEqual(["Chris"]);
        expect(names(await User.query().whereColumn("created_at", "=", "updated_at").get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(names(await User.query().whereAny(["name", "email"], "like", "b%").get())).toEqual(["Bella"]);
        expect(names(await User.query().whereAll(["name", "status"], "like", "%i%").get())).toEqual(["Chris"]);
        expect(names(await User.query().whereNone(["name", "email"], "like", "a%").get())).toEqual(["Bella", "Chris"]);
        expect(names(await User.query().whereLike("name", "a%").get())).toEqual(["Anna"]);
        expect(names(await User.query().whereLike("name", "a%", true).get())).toEqual([]);
        expect(names(await User.query().whereNotLike("name", "%a").get())).toEqual(["Chris"]);
    });

    it("dates: whereDate, whereYear, whereMonth, whereDay", async () => {
        await seed();
        expect(names(await User.query().whereDate("born_on", "1990-05-17").get())).toEqual(["Anna"]);
        expect(names(await User.query().whereYear("born_on", 1990).get())).toEqual(["Anna"]);
        expect(names(await User.query().whereMonth("born_on", 5).get())).toEqual(["Anna"]);
        expect(names(await User.query().whereDay("born_on", ">", 10).get())).toEqual(["Anna"]);
        expect(await User.query().whereToday("created_at").count()).toBe(3);
    });

    it("JSON paths, containment and length", async () => {
        await seed();
        expect(names(await User.where("settings->theme", "dark").get())).toEqual(["Anna"]);
        expect(names(await User.query().whereJsonContains("settings->languages", "yo").get())).toEqual(["Anna"]);
        expect(names(await User.query().whereJsonDoesntContain("settings->languages", "yo").get())).toEqual(["Bella"]);
        expect(names(await User.query().whereJsonLength("settings->languages", ">", 1).get())).toEqual(["Anna"]);
    });

    it("raw SQL with bindings, and Kysely expressions", async () => {
        await seed();
        expect(names(await User.query().whereRaw("votes > ? and name <> ?", [1, "Bella"]).get())).toEqual(["Anna"]);
        expect(names(await User.where(sql<boolean>`votes = ${5}`).get())).toEqual(["Bella"]);
        expect(() => User.query().whereRaw("votes > ?", [])).toThrow(/placeholders/);
    });

    it("keeps an OR inside raw SQL together: after where(), with soft deletes, and under whereNot", async () => {
        await seed();
        const dave = await User.create({ name: "Dave", email: "dave@example.com", votes: 10 });
        await dave.delete();

        const inactive = await User.query().whereRaw("votes = ? or votes = ?", [10, 5]).where("status", "inactive").get();
        expect(names(inactive)).toEqual(["Bella"]);

        const tagged = await User.where(sql<boolean>`votes = ${10} or votes = ${5}`)
            .where("status", "inactive")
            .get();
        expect(names(tagged)).toEqual(["Bella"]);

        // Dave has 10 votes but is soft-deleted
        expect(names(await User.query().whereRaw("votes = ? or votes = ?", [10, 5]).get())).toEqual(["Anna", "Bella"]);

        const others = await User.query()
            .whereNot((q) => q.whereRaw("votes > ? or status = ?", [7, "inactive"]))
            .get();
        expect(names(others)).toEqual(["Chris"]);
    });

    it("keeps an OR inside havingRaw together", async () => {
        const { anna, bella, chris } = await seed();
        await Post.create({ user_id: anna.id, title: "One", votes: 10 });
        await Post.create({ user_id: anna.id, title: "Two", votes: 1 });
        await Post.create({ user_id: bella.id, title: "Three", votes: 60 });
        await Post.create({ user_id: chris.id, title: "Four", votes: 0 });

        // Anna has two posts but none over 20 votes; Bella's one post has 60
        const rows = await Post.query()
            .select("user_id")
            .groupBy("user_id")
            .havingRaw("count(*) > ? or sum(votes) > ?", [1, 50])
            .havingRaw("max(votes) > ?", [20])
            .plain()
            .get();
        expect(rows.map((r) => r.user_id)).toEqual([bella.id]);
    });

    it("runs raw SQL that ends with a line comment", async () => {
        await seed();

        const commented = await User.query().whereRaw("votes > ? -- more than a few", [7]).where("status", "active").get();
        expect(names(commented)).toEqual(["Anna"]);

        const tagged = await User.where(sql<boolean>`votes > ${7} -- more than a few`)
            .where("status", "active")
            .get();
        expect(names(tagged)).toEqual(["Anna"]);
    });

    it.skipIf(dialect !== "postgres")("full-text search", async () => {
        await seed();
        await User.query().where("name", "Anna").update({ status: "loves databases" });
        expect((await User.query().whereFullText("status", "database").get()).map((u) => u.name)).toEqual(["Anna"]);
    });

    it("whereExists with another model's query", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Hello" });
        const q = User.query().whereExists(Post.query().whereColumn("posts.user_id", "=", "users.id"));
        expect(names(await q.get())).toEqual(["Anna"]);
    });
});

describe("shape and order", () => {
    it("orders, limits, offsets and pages", async () => {
        await seed();
        expect((await User.orderBy("votes", "desc").get()).map((u) => u.name)).toEqual(["Anna", "Bella", "Chris"]);
        expect((await User.query().orderBy("votes").limit(1).get()).map((u) => u.name)).toEqual(["Chris"]);
        expect((await User.query().orderBy("votes").offset(1).get()).map((u) => u.name)).toEqual(["Bella", "Anna"]);
        expect((await User.query().orderBy("votes").forPage(2, 2).get()).map((u) => u.name)).toEqual(["Anna"]);
        expect((await User.query().latest("votes").get())[0]!.name).toBe("Anna");
        expect((await User.query().orderBy("votes").reorder("name", "desc").get())[0]!.name).toBe("Chris");
        expect(await User.query().inRandomOrder().count()).toBe(3);
    });

    it("selects columns and aliases", async () => {
        await seed();
        const user = await User.select("name", "votes as score").where("name", "Anna").first();
        expect(user!.getAttributes()).toEqual({ name: "Anna", score: 10 });
    });

    it("joins, groups and having", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "One" });
        await Post.create({ user_id: anna.id, title: "Two" });
        const rows = await User.query()
            .join("posts", "posts.user_id", "=", "users.id")
            .select("users.name")
            .selectRaw("count(*) as total")
            .groupBy("users.name")
            .having(sql`count(*)`, ">", 1)
            .get();
        expect(rows.map((r) => [r.name, Number(r.getAttribute("total"))])).toEqual([["Anna", 2]]);
        const left = await User.query()
            .leftJoin("posts", (j) => j.on("posts.user_id", "=", "users.id").where("posts.title", "One"))
            .select("users.name", "posts.title")
            .orderBy("users.name")
            .get();
        expect(left.map((r) => [r.name, r.getAttribute("title")])).toEqual([
            ["Anna", "One"],
            ["Bella", null],
            ["Chris", null]
        ]);
    });

    it("a join's own conditions: orWhere, whereIn, whereNull and whereNotNull", async () => {
        const { anna, bella } = await seed();
        await Post.create({ user_id: anna.id, title: "One", votes: 3, published_at: new Date() });
        await Post.create({ user_id: anna.id, title: "Two", votes: 9 });
        await Post.create({ user_id: bella.id, title: "Three", votes: 1 });

        /**
         * Each user's name and the title of each post the left join keeps, by name then title.
         */
        const joined = async (on: (join: JoinClause) => unknown) =>
            (await User.query().leftJoin("posts", on).select("users.name", "posts.title").orderBy("users.name").orderBy("posts.title").get()).map(
                (row) => [row.name, row.getAttribute("title") ?? null]
            );

        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").whereIn("posts.title", ["One", "Three"]))).toEqual([
            ["Anna", "One"],
            ["Bella", "Three"],
            ["Chris", null]
        ]);
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").whereIn("posts.title", []))).toEqual([
            ["Anna", null],
            ["Bella", null],
            ["Chris", null]
        ]);
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").whereNull("posts.published_at"))).toEqual([
            ["Anna", "Two"],
            ["Bella", "Three"],
            ["Chris", null]
        ]);
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").whereNotNull("posts.published_at"))).toEqual([
            ["Anna", "One"],
            ["Bella", null],
            ["Chris", null]
        ]);
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.votes", ">", 5).orWhere("posts.title", "Three"))).toEqual([
            ["Anna", "Three"],
            ["Anna", "Two"],
            ["Bella", "Three"],
            ["Chris", "Three"]
        ]);
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.title", "One").orWhere("posts.title", "=", "Two"))).toEqual([
            ["Anna", "One"],
            ["Anna", "Two"],
            ["Bella", "Two"],
            ["Chris", "Two"]
        ]);
    });

    it("a join's where forms read a null value as whereNull or whereNotNull, and refuse one no row can match", async () => {
        const { anna, bella } = await seed();
        await Post.create({ user_id: anna.id, title: "One", votes: 3, published_at: new Date() });
        await Post.create({ user_id: anna.id, title: "Two", votes: 9 });
        await Post.create({ user_id: bella.id, title: "Three", votes: 1 });

        /**
         * Each user's name and the title of each post the left join keeps, by name then title.
         */
        const joined = async (on: (join: JoinClause) => unknown) =>
            (await User.query().leftJoin("posts", on).select("users.name", "posts.title").orderBy("users.name").orderBy("posts.title").get()).map(
                (row) => [row.name, row.getAttribute("title") ?? null]
            );
        const published = [
            ["Anna", "One"],
            ["Bella", null],
            ["Chris", null]
        ];
        const unpublished = [
            ["Anna", "Two"],
            ["Bella", "Three"],
            ["Chris", null]
        ];

        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.published_at", null))).toEqual(unpublished);
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.published_at", "!=", null))).toEqual(published);
        // SQL's and binds tighter than its or: each OR form below joins every user to the posts it matches
        const everyUnpublished = ["Anna", "Bella", "Chris"].flatMap((name) => [
            [name, "Three"],
            [name, "Two"]
        ]);
        const everyPublished = ["Anna", "Bella", "Chris"].map((name) => [name, "One"]);

        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.id", 0).orWhere("posts.published_at", null))).toEqual(
            everyUnpublished
        );
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.id", 0).orWhere("posts.published_at", "<>", null))).toEqual(
            everyPublished
        );
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.title", "None").orWhereNull("posts.published_at"))).toEqual(
            everyUnpublished
        );
        expect(await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.title", "None").orWhereNotNull("posts.published_at"))).toEqual(
            everyPublished
        );
        expect(
            await joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.title", "None").orWhereIn("posts.title", ["Two", "Three"]))
        ).toEqual(everyUnpublished);

        const { statements } = await sqlOf(async () => {
            await expect(joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.votes", ">", null))).rejects.toThrow(
                "where() compares [posts.votes] > null, which matches no row."
            );
            await expect(joined((j) => j.on("posts.user_id", "=", "users.id").orWhere("posts.votes", "<", null))).rejects.toThrow(
                "orWhere() compares [posts.votes] < null, which matches no row."
            );
            await expect(joined((j) => j.on("posts.user_id", "=", "users.id").where("posts.votes", "~~", 1))).rejects.toThrow(
                "Unknown operator [~~] in where()."
            );
        });

        expect(statements).toEqual([]);
    });

    it("unions and distinct", async () => {
        await seed();
        const rows = await User.query().select("name").where("votes", 10).union(User.query().select("name").where("votes", 0)).get();
        expect(names(rows)).toEqual(["Anna", "Chris"]);
        expect(await User.query().select("status").distinct().count()).toBe(2);
    });

    it("reads among a union's rows: find, findMany, firstWhere, find-or-new, pluck and value wrap the union, as you'd write it", async () => {
        const { anna, bella, chris } = await seed();
        const union = () => User.where("name", "Anna").union(User.where("name", "Bella"));
        const users = (members: string) => `select "users".* from (${members}) as "users"`;
        const members =
            'select "users".* from "users" where "name" = ? and "users"."deleted_at" is null union select "users".* from "users" where "name" = ? and "users"."deleted_at" is null';

        expect(
            await expectSql(() => union().find(chris.id), {
                all: `${users(members)} where "users"."id" = ? limit ?`,
                mssql: `${users(members).replace(/^select /, "select top(1) ")} where "users"."id" = ?`
            })
        ).toBeNull();
        expect((await union().find(bella.id))?.name).toBe("Bella");
        expect(names(await union().findMany([anna.id, chris.id]))).toEqual(["Anna"]);
        await expect(union().findOrFail(chris.id)).rejects.toThrow(ModelNotFoundException);
        expect(await union().firstWhere("name", "Chris")).toBeNull();
        expect((await union().firstWhere("votes", "<", 10))?.name).toBe("Bella");
        expect((await union().firstOrNew({ name: "Chris" }, { email: "chris.2@example.com" })).exists).toBe(false);
        expect((await union().firstOrNew({ name: "Bella" })).id).toBe(bella.id);
        expect((await union().pluck("name")).all().sort()).toEqual(["Anna", "Bella"]);
        expect(await union().orderBy("votes").value("name")).toBe("Bella");
        expect(await User.where("name", "Nobody").union(User.where("name", "Bella")).valueOrFail("email")).toBe("bella@example.com");
    });

    it("counts, exists() and the aggregates of a union read every member", async () => {
        await seed();
        const union = () => User.where("name", "Anna").union(User.where("name", "Bella"));
        const nobody = () => User.where("name", "Nobody").union(User.where("name", "Bella"));

        expect(await union().count()).toBe(2);
        expect([await nobody().exists(), await nobody().doesntExist()]).toEqual([true, false]);
        expect(await User.where("name", "Nobody").union(User.where("name", "Nemo")).exists()).toBe(false);
        expect([await union().sum("votes"), await union().max("votes"), await union().min("votes")]).toEqual([15, 10, 5]);
        expect(await union().avg("votes")).toBeCloseTo(7.5);
        expect(await union().count("votes")).toBe(2);
        expect((await nobody().paginate(1)).total).toBe(1);
    });

    it("pages a union by its key and by a cursor among the union's rows, and refuses forPageAfterId() on one", async () => {
        await seed();
        const union = () => User.where("name", "Anna").union(User.where("name", "Bella")).union(User.where("name", "Chris"));
        const pages: string[][] = [];

        await union().chunkById(2, (models) => void pages.push(models.map((user) => user.name)));
        expect(pages).toEqual([["Anna", "Bella"], ["Chris"]]);

        const first = await union().orderByDesc("votes").cursorPaginate(2);
        const second = await union().orderByDesc("votes").cursorPaginate(2, first.nextCursor());
        expect([first.items().map((user) => user.name), second.items().map((user) => user.name)]).toEqual([["Anna", "Bella"], ["Chris"]]);

        expect(() => union().forPageAfterId(2, 1)).toThrow(/^forPageAfterId\(\) can't page a union in place/);
    });

    it("when / unless / tap / pipe", async () => {
        await seed();
        const search = "An";
        const q = User.query()
            .when(search, (q, s) => q.whereLike("name", `${s}%`))
            .unless(false, (q) => q.where("votes", ">", 0));
        expect(names(await q.get())).toEqual(["Anna"]);
        const recent = (q: UserQuery) => q.where("votes", ">", 1);
        expect(names(await User.query().pipe(recent).get())).toEqual(["Anna", "Bella"]);
    });

    it("the builder is mutable, clone() copies it", async () => {
        await seed();
        const q = User.query();
        q.where("votes", ">", 0);
        const copy = q.clone().where("name", "Anna");
        expect(await q.count()).toBe(2);
        expect(await copy.count()).toBe(1);
    });

    it("shows its SQL", () => {
        const text = User.where("votes", ">", 3).toSql();
        expect(text).toMatch(/select .*from .users./i);
        expect(text).toMatch(/deleted_at.* is null/i);
        expect(User.where("name", "O'Neil").toRawSql()).toContain("'O''Neil'");
    });
});

describe("reading", () => {
    it("find, findMany, findOrFail, findOr, first, firstOrFail, sole, firstWhere", async () => {
        const { anna, bella } = await seed();
        expect((await User.find(anna.id))?.name).toBe("Anna");
        expect(await User.find(999)).toBeNull();
        expect(names(await User.find([anna.id, bella.id]))).toEqual(["Anna", "Bella"]);
        expect(names(await User.findMany([anna.id, 999]))).toEqual(["Anna"]);
        await expect(User.findOrFail(999)).rejects.toBeInstanceOf(ModelNotFoundException);
        await expect(User.findOrFail([anna.id, 999])).rejects.toThrow(/999/);
        expect(await User.findOr(999, () => "none")).toBe("none");
        expect((await User.query().orderBy("name").first())?.name).toBe("Anna");
        await expect(User.where("votes", 99).firstOrFail()).rejects.toBeInstanceOf(ModelNotFoundException);
        expect((await User.where("votes", 5).sole()).name).toBe("Bella");
        await expect(User.where("votes", ">", 0).sole()).rejects.toBeInstanceOf(MultipleRecordsFoundException);
        expect((await User.firstWhere("votes", ">", 5))?.name).toBe("Anna");
    });

    it("value, pluck, exists, aggregates", async () => {
        await seed();
        expect(await User.where("name", "Anna").value("votes")).toBe(10);
        expect([...(await User.query().orderBy("name").pluck("name"))]).toEqual(["Anna", "Bella", "Chris"]);
        expect(await User.query().orderBy("name").pluck("votes", "name")).toEqual({ Anna: 10, Bella: 5, Chris: 0 });
        // pluck casts like the model
        expect([...(await User.query().orderBy("name").pluck("is_admin"))]).toEqual([true, false, false]);
        expect(await User.where("votes", 99).exists()).toBe(false);
        expect(await User.where("votes", 10).exists()).toBe(true);
        expect(await User.query().doesntExist()).toBe(false);
        expect(await User.count()).toBe(3);
        expect(await User.query().sum("votes")).toBe(15);
        expect(await User.query().avg("votes")).toBe(5);
        expect(await User.query().min("votes")).toBe(0);
        expect(await User.query().max("votes")).toBe(10);
        expect(await User.where("votes", 99).sum("votes")).toBe(0);
    });

    it("sums decimals exactly", async () => {
        await seed();
        await User.query().update({ balance: "0.10" });
        const sum = await User.query().sum("balance");
        expect(Number(sum)).toBeCloseTo(0.3, 10);
        if (dialect !== "sqlite") expect(sum).toBe("0.30");
    });

    it("counts a grouped query as a subquery", async () => {
        await seed();
        expect(await User.query().select("status").groupBy("status").count()).toBe(2);
    });

    it("chunks, chunkById, each, lazy, lazyById, cursor", async () => {
        for (let i = 1; i <= 7; i++) await User.create({ name: `U${i}`, email: `u${i}@example.com` });
        const pages: number[] = [];
        await User.query().chunk(3, (users) => {
            pages.push(users.length);
        });
        expect(pages).toEqual([3, 3, 1]);
        const stopped: number[] = [];
        expect(await User.query().chunk(3, (users, page) => (stopped.push(page), false))).toBe(false);
        expect(stopped).toEqual([1]);
        const byId: string[] = [];
        await User.query().chunkById(2, async (users) => {
            for (const user of users) {
                byId.push(user.name);
                await user.update({ name: `${user.name}!` });
            }
        });
        expect(byId).toHaveLength(7);
        let seen = 0;
        await User.query().each(() => {
            seen++;
        }, 2);
        expect(seen).toBe(7);
        const lazy: string[] = [];
        for await (const user of User.query().orderBy("id").lazy(3)) lazy.push(user.name);
        expect(lazy).toHaveLength(7);
        const lazyById: number[] = [];
        for await (const user of User.query().lazyById(3)) lazyById.push(user.id);
        expect(lazyById).toEqual([...lazyById].sort((a, b) => a - b));
        const cursor: string[] = [];
        for await (const user of User.query().orderBy("id").cursor()) cursor.push(user.name);
        expect(cursor).toEqual(lazy);
    });

    it("locks rows inside a transaction", async () => {
        const { anna } = await seed();
        await transaction(async () => {
            const locked = await User.query().whereKey(anna.id).lockForUpdate().first();
            expect(locked?.name).toBe("Anna");
            const shared = await User.query().sharedLock().count();
            expect(shared).toBe(3);
        });
    });

    it("toBase gives Kysely's plain rows; db() is Kysely", async () => {
        await seed();
        const rows = await User.where("votes", 10).toBase().select(["name"]).execute();
        expect(rows).toEqual([expect.objectContaining({ name: "Anna" })]);
        const count = await db()
            .selectFrom("users")
            .select((eb) => eb.fn.countAll().as("n"))
            .executeTakeFirstOrThrow();
        expect(Number(count.n)).toBe(3);
    });
});

describe("subqueries and keyed pages", () => {
    it("joinSub and leftJoinSub join a grouped query under an alias", async () => {
        const { anna, bella } = await seed();
        for (const [user_id, title] of [
            [anna.id, "A1"],
            [anna.id, "A2"],
            [bella.id, "B1"]
        ] as const)
            await Post.create({ user_id, title });
        const totals = Post.query().select("user_id").selectRaw("count(*) as total").groupBy("user_id");
        const joined = await User.query()
            .joinSub(totals, "totals", "totals.user_id", "=", "users.id")
            .select("users.name")
            .selectRaw("totals.total")
            .orderBy("users.name")
            .get();
        expect(joined.map((u) => [u.name, Number(u.getAttribute("total"))])).toEqual([
            ["Anna", 2],
            ["Bella", 1]
        ]);
        const without = await User.query()
            .leftJoinSub(totals, "totals", "totals.user_id", "=", "users.id")
            .whereRaw("totals.user_id is null")
            .pluck("name");
        expect(without.all()).toEqual(["Chris"]);
    });

    it("insertUsing inserts another query's rows", async () => {
        await seed();
        expect(await Country.query().insertUsing(["name", "code"], User.query().select("name", "status").where("votes", "<", 10))).toBe(2);
        expect((await Country.where("name", "Bella").first())?.code).toBe("inactive");
        expect(await Country.count()).toBe(4);
    });

    it("forPageAfterId and forPageBeforeId page by the key", async () => {
        const { anna, bella, chris } = await seed();
        expect((await User.query().forPageAfterId(1, anna.id).get()).map((u) => u.name)).toEqual(["Bella"]);
        expect((await User.query().forPageAfterId(5, bella.id).get()).map((u) => u.name)).toEqual(["Chris"]);
        expect((await User.query().forPageBeforeId(2, chris.id).get()).map((u) => u.name)).toEqual(["Bella", "Anna"]);
        expect((await User.query().forPageAfterId(2).get()).map((u) => u.name)).toEqual(["Anna", "Bella"]);
    });

    it("db() inside a transaction is the transaction's Kysely", async () => {
        await seed();
        await expect(
            transaction(async () => {
                await db().insertInto("countries").values({ name: "Kenya", code: "KE" }).execute();
                await Country.create({ name: "Togo", code: "TG" });
                expect(await Country.count()).toBe(4);
                throw new Error("roll back");
            })
        ).rejects.toThrow("roll back");
        expect(await Country.count()).toBe(2);
    });
});

describe("updateOrInsert", () => {
    it("updates the first matching row, or inserts one; the values may depend on whether it exists", async () => {
        await seed();
        expect(await Country.query().updateOrInsert({ code: "GB" }, { name: "Britain" })).toBe(true);
        expect((await Country.where("code", "GB").first())?.name).toBe("Britain");
        expect(await Country.query().updateOrInsert({ code: "KE" }, { name: "Kenya" })).toBe(true);
        expect((await Country.where("code", "KE").first())?.name).toBe("Kenya");
        expect(await Country.count()).toBe(3);
        const togo = (exists: boolean) => (exists ? { name: "Togo again" } : { name: "Togo" });
        await Country.query().updateOrInsert({ code: "TG" }, togo);
        expect((await Country.where("code", "TG").first())?.name).toBe("Togo");
        await Country.query().updateOrInsert({ code: "TG" }, togo);
        expect((await Country.where("code", "TG").first())?.name).toBe("Togo again");
        expect(await Country.query().updateOrInsert({ code: "TG" })).toBe(true);
        expect(await Country.count()).toBe(4);
    });

    it("writes rows as they are: timestamps are left to the caller", async () => {
        const at = new Date("2026-01-02T03:04:05Z");
        await User.query().updateOrInsert({ email: "dave@example.com" }, { name: "Dave", created_at: at, updated_at: at });
        await User.query().updateOrInsert({ email: "dave@example.com" }, { name: "Dave Jones" });
        const dave = (await User.where("email", "dave@example.com").first())!;
        expect([dave.name, dave.updated_at.getTime()]).toEqual(["Dave Jones", at.getTime()]);
    });
});

describe("writing through the builder", () => {
    it("update, increment, decrement (scopes applied, updated_at moved)", async () => {
        const { anna } = await seed();
        const before = (await User.find(anna.id))!.updated_at;
        await new Promise((r) => setTimeout(r, dialect === "mysql" ? 1100 : 10));
        expect(await User.where("votes", ">", 0).update({ status: "busy" })).toBe(2);
        expect(await User.where("name", "Anna").increment("votes", 5)).toBe(1);
        expect(await User.where("name", "Anna").decrement("votes", 2, { status: "calm" })).toBe(1);
        const fresh = (await User.find(anna.id))!;
        expect(fresh.votes).toBe(13);
        expect(fresh.status).toBe("calm");
        expect(fresh.updated_at.getTime()).toBeGreaterThan(before.getTime());
        await expect(User.query().increment("votes", "1; drop table users" as never)).rejects.toThrow(/Non-numeric/);
    });

    it("update with a join or a limit goes through the keys", async () => {
        await seed();
        expect(await User.query().orderBy("votes", "desc").limit(1).update({ status: "top" })).toBe(1);
        expect((await User.where("status", "top").first())?.name).toBe("Anna");
        const changed = await User.query()
            .join("countries", "countries.id", "=", "users.country_id")
            .where("countries.code", "IE")
            .update({ status: "ghana" });
        expect(changed).toBe(1);
        expect((await User.where("status", "ghana").first())?.name).toBe("Bella");
    });

    it("an ordered write with a limit or an offset changes the rows the order picks", async () => {
        const { anna } = await seed();

        // Chris has the fewest votes but was inserted last
        expect(await User.query().orderBy("votes").limit(1).update({ status: "lowest" })).toBe(1);
        expect((await User.where("status", "lowest").firstOrFail()).name).toBe("Chris");

        expect(await User.query().orderBy("votes").limit(2).increment("votes")).toBe(2);
        expect(await User.query().orderBy("name").pluck("votes", "name")).toEqual({ Anna: 10, Bella: 6, Chris: 1 });

        expect(await User.query().orderBy("votes").limit(1).delete()).toBe(1);
        expect((await User.onlyTrashed().pluck("name")).all()).toEqual(["Chris"]);

        for (let i = 1; i <= 5; i++) {
            await Post.create({ user_id: anna.id, title: `P${i}`, votes: i });
        }

        expect(await Post.query().orderByDesc("votes").offset(1).limit(2).update({ body: "middle" })).toBe(2);
        expect((await Post.where("body", "middle").orderBy("id").pluck("title")).all()).toEqual(["P3", "P4"]);

        expect(await Post.query().orderByDesc("id").limit(1).delete()).toBe(1);
        expect((await Post.query().orderBy("id").pluck("title")).all()).toEqual(["P1", "P2", "P3", "P4"]);
    });

    it("refuses an update or delete through groupBy() or having(), and changes nothing", async () => {
        const { anna, bella } = await seed();
        for (const votes of [1, 2, 3]) {
            await Post.create({ user_id: anna.id, title: `A${votes}`, votes });
        }
        await Post.create({ user_id: bella.id, title: "B4", votes: 4 });

        const refused = /groupBy\(\) or having\(\) can't update or delete/;
        await expect(Post.query().havingRaw("max(votes) > ?", [1000]).forceDelete()).rejects.toThrow(refused);
        await expect(Post.query().having("votes", ">", 1000).update({ body: "changed" })).rejects.toThrow(refused);
        await expect(Post.query().groupBy("user_id").delete()).rejects.toThrow(refused);
        await expect(User.query().groupBy("status").increment("votes")).rejects.toThrow(refused);

        expect(await Post.query().count()).toBe(4);
        expect(await Post.whereNotNull("body").count()).toBe(0);
        expect(await User.query().orderBy("name").pluck("votes", "name")).toEqual({ Anna: 10, Bella: 5, Chris: 0 });
    });

    it("insert, insertGetId, insertOrIgnore, upsert", async () => {
        const now = new Date();
        expect(await Country.insert([{ name: "Kenya", code: "KE" }])).toBe(true);
        const id = await Country.query().insertGetId({ name: "Togo", code: "TG" });
        expect((await Country.find(id))?.name).toBe("Togo");
        await User.insert({ name: "Dave", email: "dave@example.com", created_at: now, updated_at: now });
        expect(await User.query().insertOrIgnore([{ name: "Dave", email: "dave@example.com", created_at: now, updated_at: now }])).toBe(0);
        await User.upsert(
            [
                { name: "Dave Updated", email: "dave@example.com", votes: 3 },
                { name: "Efe", email: "efe@example.com", votes: 1 }
            ],
            "email",
            ["name", "votes"]
        );
        expect((await User.where("email", "dave@example.com").first())?.name).toBe("Dave Updated");
        expect((await User.where("email", "efe@example.com").first())?.created_at).toBeInstanceOf(Date);
    });

    it("rows with different columns: each gets the database's default for what it leaves out", async () => {
        const now = new Date();
        await User.insert([
            { name: "Anna", email: "anna@example.com", created_at: now, updated_at: now },
            { name: "Bella", email: "bella@example.com", votes: 7, created_at: now, updated_at: now }
        ]);
        expect(await User.query().orderBy("name").pluck("votes", "name")).toEqual({ Anna: 0, Bella: 7 });

        // an upsert row that leaves a column out keeps the existing value there
        await User.upsert(
            [
                { name: "Anna Smith", email: "anna@example.com", votes: 3 },
                { name: "Bella Jones", email: "bella@example.com" }
            ],
            "email"
        );
        expect(await User.query().orderBy("email").pluck("votes", "name")).toEqual({ "Anna Smith": 3, "Bella Jones": 7 });
    });

    it("writes and lists past each database's limit of bound values", async () => {
        const now = new Date();
        const rows = Array.from({ length: 3000 }, (_, i) => ({ name: `User ${i}`, email: `u${i}@example.com`, created_at: now, updated_at: now }));

        await User.insert(rows);
        expect(await User.count()).toBe(3000);

        const emails = Array.from({ length: 12000 }, (_, i) => `u${i}@example.com`);
        expect(await User.whereIn("email", emails).count()).toBe(3000);
        expect(await User.whereNotIn("email", emails.slice(0, 1500)).count()).toBe(1500);
    });
});

describe("values a condition or a write can't use", () => {
    /** Anna (country 1) and Bella (no country). */
    async function people() {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        await User.create({ name: "Bella", email: "bella@example.com" });
    }

    it("where() refuses undefined, and null with an operator other than =, != and <>", async () => {
        await people();

        await expect(User.where("country_id", undefined as never).get()).rejects.toThrow(/undefined/);
        await expect(User.where({ country_id: undefined } as never).get()).rejects.toThrow(/undefined/);
        expect(() => User.where("votes", ">", null as never).toSql()).toThrow(/whereNull/);

        expect((await User.where("country_id", null as never).get()).map((u) => u.name)).toEqual(["Bella"]);
        expect((await User.where("country_id", "!=", null as never).get()).map((u) => u.name)).toEqual(["Anna"]);
    });

    it("an undefined value in fill(), update() or a query update leaves its column as it is", async () => {
        await people();
        const anna = await User.where("name", "Anna").firstOrFail();

        anna.fill({ name: "Anna Smith", country_id: undefined } as never);
        await anna.save();
        expect((await User.findOrFail(anna.id)).country_id).toBe(anna.country_id);

        expect(await User.where("name", "Bella").update({ name: undefined } as never)).toBe(0);
        expect(await User.where("name", "Bella").update({ name: "Bella Jones", votes: undefined } as never)).toBe(1);
        expect((await User.query().orderBy("name").pluck("name")).all()).toEqual(["Anna Smith", "Bella Jones"]);
    });

    it("a list, an object or an invalid Date where one value belongs is refused, and so is a null in a list", async () => {
        await people();

        await expect(User.where("id", [1, 2] as never).get()).rejects.toThrow(/whereIn/);
        await expect(User.where("email", { "1": 1 } as never).get()).rejects.toThrow(/object/);
        await expect(User.where({ email: { "1": 1 } } as never).first()).rejects.toThrow(/object/);
        await expect(User.where("created_at", ">", new Date("not a date")).get()).rejects.toThrow(/invalid Date/);
        await expect(User.where("name", "Anna").update({ born_on: new Date("not a date") })).rejects.toThrow(/invalid Date/);
        await expect(User.whereIn("country_id", [1, null] as never).get()).rejects.toThrow(/orWhereNull/);
        await expect(User.whereNotIn("country_id", [1, null] as never).get()).rejects.toThrow(/whereNotNull/);

        expect(await User.where("created_at", "<", new Date(Date.now() + 60_000)).count()).toBe(2);
    });

    it("a key that can't be one finds nothing, rather than another key", async () => {
        await people();

        expect(await User.find(undefined as never)).toBeNull();
        expect(await User.find("abc" as never)).toBeNull();
        expect([...(await User.findMany(["1.5", "abc", "1e3"] as never))]).toEqual([]);
        expect(await User.whereKey(["1abc"] as never).count()).toBe(0);
        expect(
            await User.query()
                .whereKeyNot(["abc"] as never)
                .count()
        ).toBe(2);
        expect(await User.destroy(["1.9", "abc"] as never)).toBe(0);
        expect(await User.count()).toBe(2);
    });
});

describe("reads and writes that went wrong quietly", () => {
    it("updateOrCreate calls racing for one row each apply their own values", async () => {
        const results = await Promise.all(
            Array.from({ length: 4 }, (_, i) => User.updateOrCreate({ email: "race@example.com" }, { name: "Racer", votes: i }))
        );

        expect(await User.where("email", "race@example.com").count()).toBe(1);
        expect(results.map((u) => u.votes)).toEqual([0, 1, 2, 3]);
    });

    it("a joined column named like the model's key is refused unless it has an alias", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "Hello" });
        const joined = () => User.query().join("posts", "posts.user_id", "=", "users.id");

        await expect(joined().addSelect("posts.id").first()).rejects.toThrow(/alias/);

        const user = (await joined().addSelect("posts.id as post_id").firstOrFail()) as User & { post_id: number };
        expect(user.id).toBe(anna.id);
        expect(user.post_id).toBeGreaterThan(0);
    });

    it("breaking out of cursor() gives its connection back", async () => {
        for (let i = 0; i < 3; i++) {
            await User.create({ name: `U${i}`, email: `u${i}@example.com` });
        }

        // more loops than the pool has connections: a kept connection would make a later loop wait for ever
        for (let loop = 0; loop < 8; loop++) {
            for await (const user of User.query().orderBy("id").cursor()) {
                expect(user.name).toBe("U0");
                break;
            }
        }

        expect(await User.count()).toBe(3);
    });

    it("cursor() runs one query on Postgres, MySQL and SQL Server, inside a transaction too on Postgres, and reads pages where a stream would hold the one connection", async () => {
        for (let i = 0; i < 3; i++) {
            await User.create({ name: `U${i}`, email: `u${i}@example.com` });
        }

        const read = async () => {
            const names: string[] = [];
            const { statements } = await sqlOf(async () => {
                for await (const user of User.query().orderBy("id").cursor()) {
                    names.push(user.name);
                }
            });

            return { names, statements };
        };
        const one = ['select "users".* from "users" where "users"."deleted_at" is null order by "id" asc'];
        const pages = (statements: string[]) => statements.every((statement) => / limit | offset | fetch next |select top\(/.test(statement));

        const outside = await read();
        const inside = await transaction(() => read());

        expect(outside.names).toEqual(["U0", "U1", "U2"]);
        expect(inside.names).toEqual(["U0", "U1", "U2"]);

        if (dialect === "sqlite") {
            expect(pages(outside.statements) && pages(inside.statements)).toBe(true);
        } else {
            expect(outside.statements).toEqual(one);
            expect(dialect === "postgres" ? inside.statements : pages(inside.statements)).toEqual(dialect === "postgres" ? one : true);
        }
    });
});

describe("raw SQL and subqueries", () => {
    /** Anna (10 votes) with the post "Hello" (10 votes); Bella (5 votes) with "Bye" (1 vote). */
    async function people() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
        await Post.create({ user_id: anna.id, title: "Hello", votes: 10 });
        await Post.create({ user_id: bella.id, title: "Bye", votes: 1 });

        return { anna, bella };
    }

    const names = async (query: Promise<ArrayLike<User> & Iterable<User>>) => [...(await query)].map((u) => u.name).sort();

    it("a query bound to a ? or put in the sql tag is a subquery", async () => {
        await people();
        const voted = Post.query().select("user_id").where("votes", ">", 5);

        expect(await names(User.query().whereRaw("id in (?)", [voted]).get())).toEqual(["Anna"]);
        expect(await names(User.where(sql<boolean>`id in ${voted}`).get())).toEqual(["Anna"]);
    });

    it("a list bound to one ? is one placeholder per value", async () => {
        const { anna, bella } = await people();

        expect(
            await User.query()
                .whereRaw("id in (?)", [[anna.id, bella.id]])
                .count()
        ).toBe(2);
        expect(() => User.query().whereRaw("id in (?)", [[]]).toSql()).toThrow(/empty list/);
    });

    it("?? is a literal ?, and a ? in a comment or a string is no placeholder", async () => {
        await people();

        expect(await User.query().whereRaw("votes > ? /* why? */", [5]).count()).toBe(1);
        expect(await User.query().whereRaw("votes > ? -- more than this?\n", [4]).count()).toBe(2);
        expect(await User.query().whereRaw("name <> 'what?' and votes > ?", [5]).count()).toBe(1);
        expect(User.query().whereRaw("name ?? 'x'").toSql()).toContain("name ? 'x'");
    });

    it("toRawSql() leaves the text inside quotes alone", () => {
        const raw = User.where(sql<boolean>`name <> 'cost $1 or ? or @1'`)
            .where("votes", ">", 5)
            .toRawSql();

        expect(raw).toContain("name <> 'cost $1 or ? or @1'");
        expect(raw).toMatch(/> 5/);
    });

    it("an ordered subquery without a limit, and a limited one inside IN, run on every database", async () => {
        await people();

        const ordered = Post.query().select("user_id").orderBy("votes");
        expect(await User.whereIn("id", ordered).count()).toBe(2);

        const top = Post.query().select("user_id").orderByDesc("votes").limit(1);
        expect(await names(User.whereIn("id", top).get())).toEqual(["Anna"]);
    });
});

describe("page input and aggregate aliases", () => {
    it("page numbers and sizes from a query string become whole numbers; a negative limit is refused", async () => {
        for (let i = 0; i < 3; i++) {
            await User.create({ name: `U${i}`, email: `u${i}@example.com` });
        }

        const page = await User.query()
            .orderBy("id")
            .paginate("2" as never, Number("x"));
        expect([page.currentPage, page.items().length]).toEqual([1, 2]);
        expect((await User.query().paginate(0, -3)).currentPage).toBe(1);
        expect(Number.isFinite((await User.query().paginate(0, 1)).toJSON().last_page)).toBe(true);
        expect(
            (
                await User.query()
                    .limit("2" as never)
                    .get()
            ).length
        ).toBe(2);
        expect((await User.query().limit(Infinity).get()).length).toBe(3);
        expect(await User.query().forPage(1, 0).get()).toHaveLength(0);
        expect(() => User.query().limit(-1)).toThrow(/limit/);
        expect(() => User.query().offset(Number.NaN)).toThrow(/offset/);
    });

    it("a where, a having or a cursor page on a withCount alias names its subquery", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        await User.create({ name: "Chris", email: "chris@example.com" });
        await Post.create({ user_id: anna.id, title: "a" });
        await Post.create({ user_id: anna.id, title: "b" });
        await Post.create({ user_id: bella.id, title: "c" });

        const names = (users: Iterable<User>) => [...users].map((u) => u.name);

        expect(names(await User.withCount("posts").having("posts_count", ">", 1).get())).toEqual(["Anna"]);
        expect(
            names(
                await User.withCount("posts")
                    .where("posts_count" as never, ">", 0 as never)
                    .orderBy("name")
                    .get()
            )
        ).toEqual(["Anna", "Bella"]);
        expect((await User.withCount("posts").having("posts_count", ">", 0).paginate(10, 1)).total).toBe(2);

        const query = () => User.withCount("posts").orderBy("posts_count", "desc").orderBy("id");
        const first = await query().cursorPaginate(2);
        const second = await query().cursorPaginate(2, first.nextCursor());
        expect([...names(first.items()), ...names(second.items())]).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("a withCount alias inside a where group, a nested group, an orWhere group or whereNot names its subquery", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        await User.create({ name: "Chris", email: "chris@example.com" });

        for (const title of ["a", "b", "c"]) {
            await Post.create({ user_id: anna.id, title });
        }

        await Post.create({ user_id: bella.id, title: "d" });

        const names = (users: Iterable<User>) => [...users].map((u) => u.name);
        const counted = () => User.withCount("posts").orderBy("id");

        expect(
            names(
                await counted()
                    .where((q) => q.where("posts_count", ">=", 3))
                    .get()
            )
        ).toEqual(["Anna"]);
        expect(
            names(
                await counted()
                    .where((q) => q.where("name", "Chris").orWhere((inner) => inner.where("posts_count", 1)))
                    .get()
            )
        ).toEqual(["Bella", "Chris"]);
        expect(
            names(
                await counted()
                    .where("name", "Chris")
                    .orWhere((q) => q.where("posts_count", ">", 2))
                    .get()
            )
        ).toEqual(["Anna", "Chris"]);
        expect(names(await counted().whereNot("posts_count", 0).get())).toEqual(["Anna", "Bella"]);
        expect(
            names(
                await counted()
                    .whereNot((q) => q.whereBetween("posts_count", [1, 3]))
                    .get()
            )
        ).toEqual(["Chris"]);

        // an alias the query adds after the group is named there too
        expect(
            names(
                await User.where((q) => q.whereIn("posts_count" as never, [1, 3] as never))
                    .withCount("posts")
                    .orderBy("id")
                    .get()
            )
        ).toEqual(["Anna", "Bella"]);
    });

    it.runIf(dialect === "postgres")("an alias longer than Postgres keeps is refused, not read as null", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });

        await expect(
            User.query()
                .withCount(`posts as ${"x".repeat(70)}` as never)
                .get()
        ).rejects.toThrow(/63 bytes/);
    });
});

describe("keys and rows a write is given", () => {
    it("a null auto-increment key is left out; a key given by hand goes in, and the next insert counts past it", async () => {
        const nina = new User();
        nina.forceFill({ id: null, name: "Nina", email: "nina@example.com" } as never);
        await nina.save();
        expect(nina.id).toBeGreaterThan(0);

        const given = await User.forceCreate({ id: 1000, name: "Anna", email: "anna@example.com" });
        expect(given.id).toBe(1000);

        const next = await User.create({ name: "Bella", email: "bella@example.com" });
        expect(next.id).not.toBe(1000);
        expect(await User.count()).toBe(3);
    });

    it("the same key twice in one upsert is the last row", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });
        await User.upsert(
            [
                { name: "Anna 1", email: "anna@example.com" },
                { name: "Anna 2", email: "anna@example.com" }
            ],
            "email",
            ["name"]
        );

        expect((await User.query().pluck("name")).all()).toEqual(["Anna 2"]);
    });

    it("sync() of the same id twice links it once", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const { Role } = await import("#tests/support/models");
        const admin = await Role.create({ name: "admin" });

        const changes = await anna.related("roles").sync([admin.id, admin.id]);

        expect(changes.attached).toEqual([admin.id]);
        expect(await anna.related("roles").count()).toBe(1);
    });
});

describe("what a query says about itself", () => {
    it("hasOrders, getAggregates, getPendingAttributes and getRelationContext", async () => {
        const { anna } = await seed();
        const relation = anna.related("posts");

        expect(User.query().hasOrders()).toBe(false);
        expect(User.query().orderBy("name").hasOrders()).toBe(true);
        expect(User.query().getAggregates()).toEqual([]);
        expect(User.query().withCount("posts").getAggregates()).toHaveLength(1);
        expect(Post.query().withAttributes({ votes: 4 }).getPendingAttributes()).toEqual({ votes: 4 });
        expect(User.query().getRelationContext()).toBeNull();
        expect(relation.getRelationContext()?.parent).toBe(anna);
        expect(relation.getRelationContext()?.relation).toBe(User.relation("posts"));
    });

    it("applyScopes gives a copy with the scopes applied once, and the same copy when asked again", () => {
        const scoped = User.query().applyScopes();

        expect(scoped.applyScopes()).toBe(scoped);
        expect(scoped.toSql()).toBe(User.query().toSql());
        expect(scoped.toSql().match(/deleted_at/g)).toHaveLength(1);
    });
});

describe("values and subqueries the builder takes", () => {
    it("a model as a condition's value stands for its key, in where, whereKey, find and whereIn", async () => {
        const { anna, bella } = await seed();
        await Post.create({ user_id: anna.id, title: "One" });
        await Post.create({ user_id: bella.id, title: "Two" });

        expect((await Post.where("user_id", anna as never).pluck("title")).all()).toEqual(["One"]);
        expect(names(await User.whereKey(bella as never).get())).toEqual(["Bella"]);
        expect((await User.find(anna as never))?.name).toBe("Anna");
        expect(names(await User.whereIn("id", [anna, bella] as never).get())).toEqual(["Anna", "Bella"]);
    });

    it("a bigint key finds its row", async () => {
        const { anna } = await seed();

        expect((await User.find(BigInt(anna.id) as never))?.name).toBe("Anna");
        expect(names(await User.whereKey([BigInt(anna.id)] as never).get())).toEqual(["Anna"]);
    });

    it("an invalid Date compared with a date column is refused", async () => {
        await seed();

        await expect(User.where("born_on", new Date("not a date")).get()).rejects.toThrow(/invalid Date/);
    });

    it("whereExists and selectSub take a function of the expression builder; whereIn takes a Kysely select", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "One" });
        await Post.create({ user_id: anna.id, title: "Two" });

        const writers = await User.query()
            .whereExists((eb) => eb.selectFrom("posts").select("posts.id").whereRef("posts.user_id", "=", "users.id"))
            .get();
        const counted = await User.query()
            .select("name")
            .selectSub((eb) => eb.selectFrom("posts").select(eb.fn.countAll().as("n")).whereRef("posts.user_id", "=", "users.id"), "written")
            .orderBy("name")
            .get();
        const listed = await User.whereIn("id", db().selectFrom("posts").select("posts.user_id") as never).get();

        expect(names(writers)).toEqual(["Anna"]);
        expect(counted.map((user) => [user.name, Number(user.getAttribute("written"))])).toEqual([
            ["Anna", 2],
            ["Bella", 0],
            ["Chris", 0]
        ]);
        expect(names(listed)).toEqual(["Anna"]);
    });

    it("select() of a JSON path names the attribute after the path's last key", async () => {
        await seed();

        const users = await User.query().select("name", "settings->theme").orderBy("name").get();

        expect(users.map((user) => [user.name, user.getAttribute("theme")])).toEqual([
            ["Anna", "dark"],
            ["Bella", "light"],
            ["Chris", null]
        ]);
    });
});

describe("cursor reads and cursor pages at their edges", () => {
    it("cursor() over no rows yields nothing", async () => {
        await seed();
        const seen: string[] = [];

        for await (const user of User.where("votes", ">", 100).cursor()) {
            seen.push(user.name);
        }

        expect(seen).toEqual([]);
    });

    it("cursor() passes on the database's error for a query it can't run", async () => {
        await seed();

        /**
         * Read every user of a query the database refuses.
         */
        const read = async () => {
            for await (const user of User.query().whereRaw("no_such_column = 1").cursor()) {
                void user;
            }
        };

        await expect(read()).rejects.toThrow();
    });

    it("cursorPaginate refuses an order that isn't a column", async () => {
        await seed();

        await expect(User.query().orderByRaw("votes desc").cursorPaginate(2)).rejects.toThrow(
            "cursorPaginate() needs every order to be a column (orderBy(column, direction))."
        );
    });
});

describe("aggregates of limited and grouped queries", () => {
    it("withCount and withSum of a relation that keeps a top few read only the rows it keeps", async () => {
        class Picky extends User {
            declare topTwo: Collection<Post>;

            /**
             * The user's relations, and the user's two posts with the most votes.
             */
            override relations() {
                return { ...super.relations(), topTwo: this.hasMany(() => Post, "user_id").tap((q) => q.orderByDesc("votes").limit(2)) };
            }
        }

        const { anna, bella } = await seed();

        for (const votes of [1, 2, 3]) {
            await Post.create({ user_id: anna.id, title: `A${votes}`, votes });
        }

        await Post.create({ user_id: bella.id, title: "B1", votes: 1 });

        const counted = await Picky.withCount("topTwo" as never)
            .withSum("topTwo" as never, "votes")
            .orderBy("name")
            .get();

        expect(counted.map((user) => [user.name, user.getAttribute("topTwo_count"), Number(user.getAttribute("topTwo_sum_votes") ?? 0)])).toEqual([
            ["Anna", 2, 5],
            ["Bella", 1, 1],
            ["Chris", 0, 0]
        ]);
    });

    it("count() of a grouped query with a having counts the groups it keeps", async () => {
        const { anna, bella } = await seed();
        await Post.create({ user_id: anna.id, title: "One" });
        await Post.create({ user_id: anna.id, title: "Two" });
        await Post.create({ user_id: bella.id, title: "Three" });

        expect(
            await Post.query()
                .groupBy("user_id")
                .having(sql`count(*)`, ">", 1)
                .count()
        ).toBe(1);
        expect(
            await Post.query()
                .groupBy("user_id")
                .having(sql`count(*)`, ">=", 1)
                .count()
        ).toBe(2);
    });
});

describe("toRawSql", () => {
    it("writes null, dates and text with a doubled quote into the SQL", () => {
        const when = new Date("2026-01-02T03:04:05.000Z");
        const text = User.where("name", "O'Neil")
            .where("born_on", "<", when)
            .where("created_at", "<", when)
            .whereNull("password")
            .whereRaw("email <> 'it''s ? not a placeholder'")
            .toRawSql();

        expect(text).toContain("'O''Neil'");
        expect(text).toContain("'2026-01-02'");
        expect(text).toMatch(/'2026-01-02[ T]03:04:05/);
        expect(text).toContain("'it''s ? not a placeholder'");
    });

    it("writes a null binding as null", () => {
        const text = User.query().whereRaw("coalesce(password, ?) is null", [null]).toRawSql();

        expect(text).toContain("coalesce(password, null) is null");
    });
});
