import { describe, expect, it } from "vitest";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Aggregates onto each row (withMin, withAggregate), average() of a column, and limits that apply to each group of
 * rows instead of to all of them (groupLimit, limitPerGroup).
 */

/**
 * The United Kingdom with Anna (10 votes, balance 1.50) and Chris (12 votes, balance 9.50, soft-deleted), Ireland with
 * Bella (5 votes, balance 2.50); Anna's posts "Hello" (10 votes), "Second" (3) and "Extra" (8), Bella's "Third" (7);
 * Dave (3 votes), with no country and no posts.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10, balance: "1.50", country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5, balance: "2.50", country_id: ie.id });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 12, balance: "9.50", country_id: gb.id });
    await chris.delete();
    await User.create({ name: "Dave", email: "dave@example.com", votes: 3 });
    await Post.create({ user_id: anna.id, title: "Hello", votes: 10 });
    await Post.create({ user_id: anna.id, title: "Second", votes: 3 });
    await Post.create({ user_id: anna.id, title: "Extra", votes: 8 });
    await Post.create({ user_id: bella.id, title: "Third", votes: 7 });

    return { gb, ie, anna, bella, chris };
}

/**
 * Each post's author and title, sorted, so the order across groups doesn't matter.
 */
function byAuthor(posts: readonly Post[]): string[] {
    return posts.map((post) => `${post.user_id} ${post.title}`).sort();
}

describe("withMin", () => {
    it("adds the smallest related value to each row, null when it has none", async () => {
        await seed();

        const users = await User.query().withMin("posts", "votes").orderBy("id").get();
        expect(users.map((user) => [user.name, user.getAttribute("posts_min_votes")])).toEqual([
            ["Anna", 3],
            ["Bella", 7],
            ["Dave", null]
        ]);
    });

    it("takes a condition on the related rows, and an alias", async () => {
        await seed();

        const users = await User.query()
            .withMin({ posts: (q) => q.where("votes", ">", 5) }, "votes")
            .withMin("posts as lowest", "votes")
            .orderBy("id")
            .get();
        expect(users.map((user) => [user.getAttribute("posts_min_votes"), user.getAttribute("lowest")])).toEqual([
            [8, 3],
            [7, 7],
            [null, null]
        ]);
    });

    it("refuses a JSON path before any query, as min() does, in withMin, withMax, withSum, withAvg, withAggregate and loadMin", async () => {
        await seed();
        const countries = await Country.query().get();

        const { statements } = await sqlOf(async () => {
            for (const [fn, read] of [
                ["withMin", () => Country.query().withMin("users", "settings->score").get()],
                ["withMax", () => Country.query().withMax("users as highest", "settings->score").get()],
                [
                    "withSum",
                    () =>
                        Country.query()
                            .withSum({ users: (q) => q.where("votes", ">", 0) }, "settings->score")
                            .get()
                ],
                ["withAvg", () => Country.query().withAvg("users", "settings->score").get()],
                ["withAggregate", () => Country.query().withAggregate("users", "settings->score", "max").get()],
                ["loadMin", () => countries.loadMin("users", "settings->score")],
                ["loadSum", () => countries[0]!.loadSum("users", "settings->score")]
            ] as const) {
                // the with… methods refuse as they're called, the load… methods when they run
                await expect(async () => read()).rejects.toThrow(
                    new RegExp(
                        `^${fn}\\(\\) takes a column, not the JSON path \\[settings->score\\]: write the aggregate as a subquery with selectRaw\\(\\)`
                    )
                );
            }
        });

        expect(statements).toEqual([]);
    });

    it("reads a time column as a Date", async () => {
        await seed();

        const anna = (await User.query().withMin("posts", "created_at").where("name", "Anna").first())!;
        expect(anna.getAttribute("posts_min_created_at")).toBeInstanceOf(Date);
    });

    it("leaves soft-deleted related rows out", async () => {
        await seed();

        const countries = await Country.query().withMin("users", "votes").orderBy("id").get();
        expect(countries.map((country) => [country.code, country.getAttribute("users_min_votes")])).toEqual([
            ["GB", 10],
            ["IE", 5]
        ]);
    });

    it("can order the rows", async () => {
        await seed();

        const users = await User.query().withMin("posts", "votes").whereHas("posts").orderBy("posts_min_votes").get();
        expect(users.map((user) => user.name)).toEqual(["Anna", "Bella"]);
    });
});

describe("withAggregate", () => {
    it("adds the aggregate it names to each row, under the relation, the function and the column", async () => {
        await seed();

        const users = await User.query()
            .withAggregate("posts", "votes", "max")
            .withAggregate("posts", "votes", "min")
            .withAggregate("posts", "votes", "sum")
            .withAggregate("posts", "votes", "avg")
            .orderBy("id")
            .get();
        expect(users.map((user) => [user.getAttribute("posts_max_votes"), user.getAttribute("posts_min_votes")])).toEqual([
            [10, 3],
            [7, 7],
            [null, null]
        ]);
        expect(users.slice(0, 2).map((user) => [Number(user.getAttribute("posts_sum_votes")), Number(user.getAttribute("posts_avg_votes"))])).toEqual(
            [
                [21, 7],
                [7, 7]
            ]
        );
    });

    it("names a count of a column after the relation, count and the column, as its type does", async () => {
        await seed();

        const users = await User.query().withAggregate("posts", "votes", "count").orderBy("id").get();
        expect(users.map((user) => [user.name, user.getAttribute("posts_count_votes")])).toEqual([
            ["Anna", 3],
            ["Bella", 1],
            ["Dave", 0]
        ]);
        expect("posts_count" in users[0]!.getAttributes()).toBe(false);
    });

    it("takes an alias", async () => {
        await seed();

        const users = await User.query().withAggregate("posts as best", "votes", "max").orderBy("id").get();
        expect(users.map((user) => user.getAttribute("best"))).toEqual([10, 7, null]);
    });

    it("leaves soft-deleted related rows out", async () => {
        await seed();

        const countries = await Country.query().withAggregate("users", "votes", "max").orderBy("id").get();
        expect(countries.map((country) => country.getAttribute("users_max_votes"))).toEqual([10, 5]);
    });
});

describe("average", () => {
    it("is the average of a column, as avg() gives it", async () => {
        await seed();

        expect(await Post.query().average("votes")).toBe(7);
        expect(await Post.where("user_id", (await User.firstWhere("name", "Anna"))!.id).average("votes")).toBe(7);
        expect(await Post.query().average("votes")).toBe(await Post.query().avg("votes"));
    });

    it("averages a decimal column as a number", async () => {
        await seed();

        expect(await User.where("name", "!=", "Dave").average("balance")).toBe(2);
    });

    it("leaves soft-deleted rows out", async () => {
        await seed();

        expect(await User.query().average("votes")).toBe(6);
        expect(await User.withTrashed().average("votes")).toBe(7.5);
    });

    it("is null when no rows match", async () => {
        await seed();

        expect(await Post.where("votes", ">", 100).average("votes")).toBeNull();
    });
});

describe("groupLimit with a count below 0", () => {
    it("is refused, as take(-1) is, before anything is sent", async () => {
        await seed();

        expect(() => Post.query().groupLimit(-1, "posts.user_id")).toThrow("groupLimit() takes a whole number of rows, 0 or more; it got -1.");
        expect(() => Post.query().groupLimit(Number.NaN, "posts.user_id")).toThrow(
            "groupLimit() takes a whole number of rows, 0 or more; it got NaN."
        );
        expect(() => Post.query().take(-1)).toThrow("limit() takes a whole number of rows, 0 or more; it got -1.");
    });
});

describe("groupLimit", () => {
    it("keeps at most this many rows for each value of the column, in the query's order", async () => {
        const { anna, bella } = await seed();

        const posts = await Post.query().orderByDesc("votes").groupLimit(2, "posts.user_id").get();
        expect(byAuthor(posts)).toEqual([`${anna.id} Extra`, `${anna.id} Hello`, `${bella.id} Third`]);
    });

    it("skips the query's offset in each group", async () => {
        const { anna } = await seed();

        const posts = await Post.query().orderByDesc("votes").offset(1).groupLimit(1, "posts.user_id").get();
        expect(byAuthor(posts)).toEqual([`${anna.id} Extra`]);
    });

    it("keeps no rows for a limit of 0", async () => {
        await seed();

        expect(await Post.query().orderBy("votes").groupLimit(0, "posts.user_id").get()).toHaveLength(0);
    });

    it("ranks only the rows the scopes keep", async () => {
        await seed();

        const users = await User.query().orderByDesc("votes").groupLimit(1, "users.country_id").whereNotNull("country_id").get();
        expect(users.map((user) => user.name).sort()).toEqual(["Anna", "Bella"]);
    });

    it("counts the rows it keeps", async () => {
        await seed();

        expect(await Post.query().orderByDesc("votes").groupLimit(1, "posts.user_id").count()).toBe(2);
    });
});

describe("limitPerGroup", () => {
    it("applies the query's limit to each value of the column", async () => {
        const { anna, bella } = await seed();

        const posts = await Post.query().orderBy("votes").limit(1).limitPerGroup("user_id").get();
        expect(byAuthor(posts)).toEqual([`${anna.id} Second`, `${bella.id} Third`]);
    });

    it("applies the query's offset to each value of the column too", async () => {
        const { anna } = await seed();

        const posts = await Post.query().orderBy("votes").offset(1).limit(5).limitPerGroup("user_id").get();
        expect(byAuthor(posts)).toEqual([`${anna.id} Extra`, `${anna.id} Hello`]);
    });

    it("changes nothing on a query without a limit or an offset", async () => {
        await seed();

        expect((await Post.query().orderBy("votes").limitPerGroup("user_id").get()).map((post) => post.title)).toEqual([
            "Second",
            "Third",
            "Extra",
            "Hello"
        ]);
    });
});
