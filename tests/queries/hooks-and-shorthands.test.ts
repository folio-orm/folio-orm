import { describe, expect, it } from "vitest";
import { ModelNotFoundException, MultipleRecordsFoundException } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Employee, Post, User } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Hooks into how a query runs (beforeQuery, afterQuery, modify) and a few shorthands (take, oldest, qualifyColumn, and
 * the model's static methods that start a query and run it).
 */

/**
 * Anna with the posts "Hello" (10 votes, written in 2021), "Second" (3, in 2023) and "Third" (7, in 2022); Bella, with
 * no posts, and Chris (soft-deleted).
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
    await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 3 });
    await chris.delete();

    const written = { Hello: "2021-01-01T00:00:00Z", Second: "2023-01-01T00:00:00Z", Third: "2022-01-01T00:00:00Z" };
    for (const [title, votes] of [
        ["Hello", 10],
        ["Second", 3],
        ["Third", 7]
    ] as const) {
        const post = await Post.create({ user_id: anna.id, title, votes });
        await Post.where("id", post.id).update({ created_at: new Date(written[title]) });
    }

    return { anna };
}

/**
 * The titles of some posts, in their order.
 */
function titlesOf(posts: readonly Post[]): string[] {
    return posts.map((post) => post.title);
}

describe("beforeQuery", () => {
    it("changes the query just before it runs as a select", async () => {
        await seed();
        const query = Post.query()
            .beforeQuery((q) => q.where("votes", ">", 5))
            .orderBy("id");

        expect(titlesOf(await query.get())).toEqual(["Hello", "Third"]);
        expect((await query.first())?.title).toBe("Hello");
        expect((await query.pluck("title")).toArray()).toEqual(["Hello", "Third"]);
        expect(query.toSql()).toContain("where");
    });

    it("runs again on each run, without adding to the query it was given to", async () => {
        await seed();
        let runs = 0;
        const query = Post.query().beforeQuery((q) => {
            runs++;
            q.where("votes", ">", 5);
        });

        const { statements } = await sqlOf(async () => {
            await query.get();
            await query.get();
        });

        expect(runs).toBe(2);
        expect(statements[0]).toBe(statements[1]);
        expect(statements[0]!.match(/"votes" > \?/g)).toHaveLength(1);
    });

    it("runs on each page a lazy read loads", async () => {
        await seed();
        let runs = 0;
        const seen: string[] = [];

        for await (const post of Post.query()
            .beforeQuery(() => {
                runs++;
            })
            .lazy(2)) {
            seen.push(post.title);
        }

        expect(seen).toEqual(["Hello", "Second", "Third"]);
        expect(runs).toBe(2);
    });
});

describe("beforeQuery on every statement", () => {
    it("runs for every statement the query sends: reads, aggregates, exists, pages, chunks, updates and deletes", async () => {
        await seed();
        let runs = 0;

        /** Posts with more than 5 votes, the condition added just before each statement. */
        const popular = () =>
            Post.query().beforeQuery((q) => {
                runs++;
                q.where("votes", ">", 5);
            });

        const counted = async (fn: () => Promise<unknown>) => {
            runs = 0;
            const result = await fn();

            return [result, runs];
        };

        expect(await counted(async () => (await popular().get()).length)).toEqual([2, 1]);
        expect(await counted(async () => (await popular().orderBy("id").first())?.title)).toEqual(["Hello", 1]);
        expect(await counted(() => popular().count())).toEqual([2, 1]);
        expect(await counted(() => popular().sum("votes"))).toEqual([17, 1]);
        expect(await counted(() => popular().min("votes"))).toEqual([7, 1]);
        expect(await counted(() => popular().max("votes"))).toEqual([10, 1]);
        expect(await counted(() => popular().avg("votes"))).toEqual([8.5, 1]);
        expect(await counted(() => popular().where("votes", "<", 7).exists())).toEqual([false, 1]);
        expect(await counted(async () => (await popular().paginate(10, 1)).total)).toEqual([2, 2]);
        expect(await counted(async () => (await popular().simplePaginate(10, 1)).items().length)).toEqual([2, 1]);
        expect(await counted(() => popular().chunk(1, () => {}))).toEqual([true, 3]);
        expect(await counted(() => popular().chunkById(1, () => {}))).toEqual([true, 3]);
        expect(await counted(async () => (await popular().pluck("title")).toArray().sort())).toEqual([["Hello", "Third"], 1]);
        expect(await counted(() => popular().update({ body: "popular" }))).toEqual([2, 1]);
        expect(await Post.where("body", "popular").count()).toBe(2);
        expect(await counted(() => popular().delete())).toEqual([2, 1]);
        expect(titlesOf(await Post.query().get())).toEqual(["Second"]);
    });

    it("adds its conditions to the query's own, before the soft-delete scope, so an OR can't bring back a trashed row", async () => {
        await seed();

        const query = User.where("name", "Bella").beforeQuery((q) => q.orWhere("name", "Chris"));
        const { result, statements } = await sqlOf(() => query.get());

        expect(result.map((user) => user.name)).toEqual(["Bella"]);
        expect(statements).toEqual(['select "users".* from "users" where ("name" = ? or "name" = ?) and "users"."deleted_at" is null']);
        expect(await query.count()).toBe(1);
        expect(
            await User.where("name", "Bella")
                .beforeQuery((q) => q.orWhere("name", "Chris"))
                .exists()
        ).toBe(true);
        expect(
            await User.where("name", "Nobody")
                .beforeQuery((q) => q.orWhere("name", "Chris"))
                .exists()
        ).toBe(false);
    });
});

describe("afterQuery", () => {
    it("runs with the models a select returned, before their relations load", async () => {
        await seed();
        const loadedThen: boolean[] = [];

        const posts = await Post.query()
            .with("author")
            .afterQuery((models) => {
                loadedThen.push(...models.map((post) => post.relationLoaded("author")));
            })
            .get();

        expect(loadedThen).toEqual([false, false, false]);
        expect(posts.map((post) => post.relationLoaded("author"))).toEqual([true, true, true]);
    });

    it("runs once per select, with an empty list when nothing matches", async () => {
        await seed();
        const sizes: number[] = [];
        const record = (models: readonly Post[]) => void sizes.push(models.length);

        await Post.query().afterQuery(record).get();
        await Post.query().afterQuery(record).first();
        await Post.where("votes", ">", 100).afterQuery(record).get();

        expect(sizes).toEqual([3, 1, 0]);
    });

    it("keeps the changes it makes to the models, and waits for an async callback", async () => {
        await seed();

        const posts = await Post.query()
            .orderBy("id")
            .afterQuery(async (models) => {
                await new Promise((resolve) => setTimeout(resolve, 5));

                for (const post of models) {
                    post.title = post.title.toUpperCase();
                }
            })
            .get();

        expect(titlesOf(posts)).toEqual(["HELLO", "SECOND", "THIRD"]);
    });

    it("runs on each page a lazy read loads", async () => {
        await seed();
        const sizes: number[] = [];

        for await (const post of Post.query()
            .afterQuery((models) => void sizes.push(models.length))
            .lazy(2)) {
            void post;
        }

        expect(sizes).toEqual([2, 1]);
    });
    it("puts a value it returns in place of the models: the next callback gets it, and get() returns it", async () => {
        await seed();
        const passed: number[] = [];

        const posts = await Post.query()
            .orderBy("id")
            .with("author")
            .afterQuery((models) => models.filter((post) => post.votes > 5))
            .afterQuery((models) => void passed.push(models.length))
            .get();

        expect(titlesOf(posts)).toEqual(["Hello", "Third"]);
        expect(passed).toEqual([2]);
        expect(posts.map((post) => post.relationLoaded("author"))).toEqual([true, true]);
        expect(
            await Post.query()
                .orderBy("id")
                .afterQuery((models) => models.map((post) => post.title))
                .get()
        ).toEqual(["Hello", "Second", "Third"]);
        expect(
            await Post.query()
                .afterQuery((models) => models.length)
                .get()
        ).toBe(3);
    });

    it("keeps the models when it returns undefined, whatever else it returns being the result", async () => {
        await seed();

        const posts = await Post.query()
            .orderBy("id")
            .afterQuery(() => undefined)
            .get();
        expect(titlesOf(posts)).toEqual(["Hello", "Second", "Third"]);

        expect(
            await Post.query()
                .afterQuery(() => null)
                .get()
        ).toBeNull();
        expect(
            await Post.query()
                .plain()
                .orderBy("id")
                .afterQuery((rows) => rows.slice(0, 1))
                .pluck("title")
        ).toEqual(["Hello"]);
    });

    it("puts its value in place of the model a cursor reads, leaving out a model whose list it empties", async () => {
        await seed();
        const seen: string[] = [];

        for await (const post of Post.query()
            .orderBy("id")
            .afterQuery((models) => models.filter((model) => model.votes > 5))
            .cursor()) {
            seen.push(post.title);
        }

        expect(seen).toEqual(["Hello", "Third"]);
    });
});

describe("modify", () => {
    it("changes the select folio builds", async () => {
        await seed();

        const posts = await Post.query()
            .modify((qb) => qb.where("votes", ">", 5))
            .orderBy("id")
            .get();
        expect(titlesOf(posts)).toEqual(["Hello", "Third"]);
    });

    it("changes counts and existence checks too", async () => {
        await seed();

        expect(
            await Post.query()
                .modify((qb) => qb.where("votes", ">", 5))
                .count()
        ).toBe(2);
        expect(
            await Post.query()
                .modify((qb) => qb.where("votes", ">", 50))
                .exists()
        ).toBe(false);
    });

    it("joins a condition it adds to the query's with AND, an orWhere among them kept inside", async () => {
        await seed();

        const posts = await Post.where("title", "Second")
            .orWhere("title", "Hello")
            .modify((qb) => qb.where("votes", ">", 5))
            .orderBy("id")
            .get();
        expect(titlesOf(posts)).toEqual(["Hello"]);
    });

    it("may join another table", async () => {
        await seed();

        const posts = await Post.query()
            .modify((qb) => qb.innerJoin("users", "users.id", "posts.user_id").where("users.name", "=", "Anna"))
            .count();
        expect(posts).toBe(3);
    });
});

describe("take", () => {
    it("reads at most this many rows", async () => {
        await seed();

        expect(titlesOf(await Post.take(2).orderBy("id").get())).toEqual(["Hello", "Second"]);
        expect(titlesOf(await Post.query().orderBy("id").take(1).get())).toEqual(["Hello"]);
        expect(await Post.take(0).get()).toHaveLength(0);
    });

    it("refuses a negative count", () => {
        expect(() => Post.take(-1)).toThrow("limit() takes a whole number of rows, 0 or more; it got -1.");
    });
});

describe("oldest", () => {
    it("orders oldest first by created_at", async () => {
        await seed();

        expect(titlesOf(await Post.oldest().get())).toEqual(["Hello", "Third", "Second"]);
        expect(titlesOf(await Post.query().oldest().get())).toEqual(["Hello", "Third", "Second"]);
    });

    it("orders by another column when given one", async () => {
        await seed();

        expect(titlesOf(await Post.oldest("votes").get())).toEqual(["Second", "Third", "Hello"]);
        expect(titlesOf(await Post.query().oldest("votes").get())).toEqual(["Second", "Third", "Hello"]);
    });
});

describe("the model's static shorthands", () => {
    it("orderByDesc(), latest() and limit() start a query, with the model's scopes", async () => {
        await seed();

        expect((await User.orderByDesc("votes").pluck("name")).toArray()).toEqual(["Anna", "Bella"]);
        expect(titlesOf(await Post.latest().get())).toEqual(["Second", "Third", "Hello"]);
        expect(titlesOf(await Post.latest("votes").get())).toEqual(["Hello", "Third", "Second"]);
        expect(titlesOf(await Post.limit(2).orderBy("votes").get())).toEqual(["Second", "Third"]);
    });

    it("exists(), sum(), max(), min() and avg() read the whole table, soft-deleted rows left out", async () => {
        await seed();

        expect(await User.exists()).toBe(true);
        expect(await Country.exists()).toBe(false);
        expect(await User.sum("votes")).toBe(15);
        expect(await Post.max("votes")).toBe(10);
        expect(await Post.min("votes")).toBe(3);
        expect(await Post.avg("votes")).toBeCloseTo(20 / 3, 10);
    });

    it("sole() gives the only model, and refuses none or more than one", async () => {
        await seed();

        await expect(Country.sole()).rejects.toThrow(ModelNotFoundException);
        await expect(User.sole()).rejects.toThrow(MultipleRecordsFoundException);

        await Country.create({ name: "United Kingdom", code: "GB" });

        expect((await Country.sole()).code).toBe("GB");
    });

    it("pluck() gives one column, or an object of it by another; value() the first row's", async () => {
        await seed();
        await Country.create({ name: "United Kingdom", code: "GB" });

        expect((await User.pluck("name")).toArray().sort()).toEqual(["Anna", "Bella"]);
        expect(await User.pluck("name", "email")).toEqual({ "anna@example.com": "Anna", "bella@example.com": "Bella" });
        expect(await Country.value("code")).toBe("GB");
        expect(await Country.where("code", "IE").value("code")).toBeNull();
    });

    it("paginate(), simplePaginate() and cursorPaginate() read a page, ordered by the key", async () => {
        await seed();

        const page = await User.paginate(1, 2);
        const simple = await User.simplePaginate(1);
        const first = await User.cursorPaginate(1);
        const next = await User.cursorPaginate(1, first.nextCursor()!.encode());

        expect([page.total, page.lastPage, page.currentPage, page.items().map((user) => user.name)]).toEqual([2, 2, 2, ["Bella"]]);
        expect([simple.hasMorePages(), simple.items().map((user) => user.name)]).toEqual([true, ["Anna"]]);
        expect(first.items().map((user) => user.name)).toEqual(["Anna"]);
        expect([next.items().map((user) => user.name), next.hasMorePages()]).toEqual([["Bella"], false]);
    });

    it("chunk(), chunkById() and each() run a function over the models a page at a time", async () => {
        await seed();
        const chunks: string[][] = [];
        const byId: string[][] = [];
        const each: string[] = [];

        expect(await User.chunk(1, (users) => void chunks.push(users.map((user) => user.name)))).toBe(true);
        expect(await User.chunkById(1, (users) => void byId.push(users.map((user) => user.name)))).toBe(true);
        expect(await User.each((user, index) => void each.push(`${index}:${user.name}`), 1)).toBe(true);

        expect(chunks).toEqual([["Anna"], ["Bella"]]);
        expect(byId).toEqual([["Anna"], ["Bella"]]);
        expect(each).toEqual(["0:Anna", "1:Bella"]);
    });

    it("each() stops when the function returns false, and says so", async () => {
        await seed();
        const seen: string[] = [];

        const finished = await User.each((user) => {
            seen.push(user.name);

            return false;
        });

        expect(finished).toBe(false);
        expect(seen).toHaveLength(1);
    });

    it("cursor() reads every model, soft-deleted rows left out", async () => {
        await seed();
        const names: string[] = [];

        for await (const user of User.cursor()) {
            names.push(user.name);
        }

        expect(names.sort()).toEqual(["Anna", "Bella"]);
    });
});

describe("qualifyColumn", () => {
    it("names a column with the query's table, or its alias", () => {
        expect(Post.query().qualifyColumn("title")).toBe("posts.title");
        expect(Post.query().as("p").qualifyColumn("title")).toBe("p.title");
    });

    it("leaves a column that names its table as it is", () => {
        expect(Post.query().qualifyColumn("users.name")).toBe("users.name");
        expect(Post.query().as("p").qualifyColumn("posts.title")).toBe("posts.title");
    });

    it("names a column with the model's table", async () => {
        const { anna } = await seed();

        expect(anna.qualifyColumn("name")).toBe("users.name");
        expect(new Post().qualifyColumn("posts.id")).toBe("posts.id");
    });

    it("names the related row's column inside a self-relation's whereHas", async () => {
        const anna = await Employee.create({ name: "Anna" });
        await Employee.create({ name: "Bella", manager_id: anna.id });
        const chris = await Employee.create({ name: "Chris" });
        await Employee.create({ name: "Dave", manager_id: chris.id });

        const reports = await Employee.whereHas("manager", (q) => q.where(q.qualifyColumn("name") as "name", "Anna")).get();
        expect(reports.map((employee) => employee.name)).toEqual(["Bella"]);
    });
});
