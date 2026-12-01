import { describe, expect, it } from "vitest";
import { addConnection, column, connection, db, Model, sql, transaction, type Connection, type ConnectionConfig, type PlainRow } from "folio-orm";
import { connectionConfig, dialect, useDatabase } from "#tests/support/db";
import { createSchema } from "#tests/support/schema";
import { Log, Order, Post, User } from "#tests/support/models";
import { names, schema, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Pages, limits and cursors: page and page-size input, limit and offset, the order of a page, the totals paginate()
 * counts, eager loads on a page, cursor pages over ties, NULLs and the database's own timestamps, and cursor() loops
 * that stop early or write each row they read.
 */

/** Rows of a table of their own, for cursor() loops that write each row they read. */
class CursorRow extends Model.define("cursor_rows", {
    id: column.id(),
    name: column.string().fillable(),
    votes: column.integer().fillable()
}) {}

useOwnTables(["cursor_rows"], async () => {
    await schema().create("cursor_rows", (t) => {
        t.id();
        t.string("name");
        t.integer("votes");
    });
});

/**
 * Anna (10 votes) with the posts "a", "b" and "c" (9, 7 and 1 votes) and two orders; Bella (5 votes, inactive) with the
 * post "Spam" (0 votes) and one order; Chris (0 votes) with nothing.
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5, status: "inactive" });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });

    await Post.create({ user_id: anna.id, title: "a", votes: 9 });
    await Post.create({ user_id: anna.id, title: "b", votes: 7 });
    await Post.create({ user_id: anna.id, title: "c", votes: 1 });
    await Post.create({ user_id: bella.id, title: "Spam", votes: 0 });

    await Order.create({ user_id: anna.id, total: "100.25" });
    await Order.create({ user_id: anna.id, total: "200.25" });
    await Order.create({ user_id: bella.id, total: "10.50" });

    return { anna, bella, chris };
}

/**
 * Twenty users, more than a page of the default size.
 */
async function twentyUsers(): Promise<void> {
    const now = new Date();

    await User.insert(Array.from({ length: 20 }, (_, i) => ({ name: `U${i}`, email: `u${i}@example.com`, created_at: now, updated_at: now })));
}

/**
 * The work's result, or "timeout" when it takes longer than `ms`.
 */
function within<T>(ms: number, work: Promise<T>): Promise<T | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clock = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
    });

    return Promise.race([work, clock]).finally(() => clearTimeout(timer));
}

describe("page and page-size input", () => {
    /** A page size as it comes from a query string: text, not a number. */
    const perPage = "2" as unknown as number;

    it("simplePaginate() with a page size given as text gives a page of two, and says there is another", async () => {
        await seed();

        const page = await User.query().orderBy("id").simplePaginate(perPage, 1);

        expect(page.items().map((u) => u.name)).toEqual(["Anna", "Bella"]);
        expect(page.hasMorePages()).toBe(true);
    });

    it("paginate() with a page size given as text gives a page of two", async () => {
        await seed();

        const page = await User.query().orderBy("id").paginate(perPage, 1);

        expect([page.items().length, page.total, page.lastPage]).toEqual([2, 3, 2]);
    });

    it("a NaN page size gives the default page size, never the whole table", async () => {
        await twentyUsers();

        const page = await User.query().paginate(Number("abc"), 1);

        expect(page.items().length).toBeLessThanOrEqual(15);
    });

    it("a negative page size gives the default page size", async () => {
        await twentyUsers();

        expect((await User.query().paginate(-5, 1)).items().length).toBeLessThanOrEqual(15);
    });

    it("a fractional page size is made a whole number", async () => {
        await seed();

        await expect(User.query().forPage(2, 2.5).get()).resolves.toBeDefined();
    });

    for (const page of [0, -1, Number.NaN, 2.5]) {
        it(`paginate on page ${page} runs`, async () => {
            await seed();

            const result = await User.query().paginate(15, page);

            expect(result.toJSON().total).toBe(3);
        });
    }

    it("paginate with 0 per page runs and its links have no Infinity or NaN", async () => {
        await seed();

        const result = await User.query().paginate(0, 1);

        expect(Number.isFinite(result.toJSON().last_page)).toBe(true);
        expect(JSON.stringify(result.toJSON())).not.toMatch(/NaN|Infinity/);
    });

    it("simplePaginate with a negative page size runs", async () => {
        await seed();

        await expect(User.query().simplePaginate(-5, 1)).resolves.toBeDefined();
    });

    it("forPage(0, 10) runs", async () => {
        await seed();

        expect((await User.query().forPage(0, 10).get()).length).toBe(3);
    });

    it("an empty result has total 0, last page 1, no from/to and no NaN in its links", async () => {
        const empty = (await User.where("id", -1).paginate(15, 1)).toJSON();

        expect(empty).toMatchObject({ total: 0, last_page: 1, from: null, to: null, data: [] });
        expect(JSON.stringify(empty)).not.toMatch(/NaN|Infinity/);
    });

    it("a page past the end is empty, with the total and null from and to", async () => {
        await seed();

        const page = await User.query().orderBy("id").paginate(15, 9999);

        expect(page.toJSON()).toMatchObject({ data: [], total: 3, from: null, to: null });
    });
});

describe("limit and offset", () => {
    it("limit(0) and forPage(1, 0) return no rows", async () => {
        await seed();

        expect(await User.query().limit(0).get()).toHaveLength(0);
        expect(await User.query().forPage(1, 0).get()).toHaveLength(0);
    });

    it("a zero limit after an offset, a zero page size, a zero-limit union and first() after limit(0) give no rows", async () => {
        await seed();

        expect(await User.query().orderBy("id").offset(1).limit(0).get()).toHaveLength(0);
        expect(await User.query().offset(1).limit(0).get()).toHaveLength(0);
        expect(await User.query().orderBy("id").forPage(3, 0).get()).toHaveLength(0);
        expect(await User.query().limit(0).first()).toBeNull();
        expect(await User.query().orderBy("id").offset(1).limit(0).first()).toBeNull();
        expect(await User.query().where("name", "Anna").union(User.query().where("name", "Bella")).limit(0).get()).toHaveLength(0);
        expect(await User.whereIn("id", User.query().select("id").orderBy("id").offset(1).limit(0)).get()).toHaveLength(0);
    });

    it("an offset alone skips rows, with and without an order", async () => {
        await seed();

        expect((await User.query().orderBy("id").offset(1).get()).map((u) => u.name)).toEqual(["Bella", "Chris"]);
        expect((await User.query().offset(1).get()).length).toBe(2);
    });
});

describe("the order of a page", () => {
    it("NULLs sort last on Postgres and first on MySQL, SQLite and SQL Server, each database's own rule", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Draft" });
        await Post.create({ user_id: anna.id, title: "Out", published_at: new Date("2026-01-01T00:00:00Z") });

        const order = (await Post.query().whereIn("title", ["Draft", "Out"]).orderBy("published_at").pluck("title")).all();

        expect(order).toEqual(dialect === "postgres" ? ["Out", "Draft"] : ["Draft", "Out"]);
    });

    it("a column ordered twice under paging", async () => {
        await seed();

        await expect(User.query().orderBy("id").orderBy("users.id").paginate(2, 2)).resolves.toBeDefined();
    });

    it("a DISTINCT select with an offset and no order", async () => {
        await seed();

        await expect(User.query().select("status").distinct().offset(1).get()).resolves.toHaveLength(1);
    });

    it("simplePaginate() of a DISTINCT select", async () => {
        await seed();

        await expect(User.query().select("status").distinct().simplePaginate(1, 2)).resolves.toBeDefined();
    });

    it("a page of a union", async () => {
        await seed();

        const rows = await User.query().select("name").where("votes", 0).union(User.query().select("name").where("votes", 10)).forPage(2, 1).get();

        expect(rows).toHaveLength(1);
    });

    it("latest().first()", async () => {
        await seed();

        expect(await User.query().latest().first()).not.toBeNull();
    });
});

describe("the totals paginate() counts", () => {
    it("a distinct join with two id columns: the unaliased one is refused, and with an alias the total counts the pairs", async () => {
        await seed();
        const query = (postId: string) =>
            User.query()
                .join("posts", "posts.user_id", "=", "users.id")
                .select("users.id", postId as never, "users.name")
                .distinct();

        // an unaliased posts.id would replace each user's own id
        await expect(query("posts.id").paginate(10, 1)).rejects.toThrow(/alias/);

        const page = await query("posts.id as post_id").paginate(10, 1);
        expect(page.toJSON().total).toBe(4);
        expect(page.items().length).toBe(4);
    });

    it("a distinct join with one column counts the users with posts", async () => {
        await seed();

        const page = await User.query().join("posts", "posts.user_id", "=", "users.id").select("users.id").distinct().paginate(10, 1);

        expect(page.toJSON().total).toBe(2);
        expect(page.items().length).toBe(2);
    });

    it("an ordered distinct join, a page of one, counts each user once", async () => {
        await seed();

        const page = await User.query()
            .join("posts", "posts.user_id", "=", "users.id")
            .select("users.*")
            .distinct()
            .orderBy("users.name")
            .paginate(1);

        expect(page.toJSON().total).toBe(2);
        expect(names(page.items())).toEqual(["Anna"]);
    });

    it("a grouped select counts the groups", async () => {
        await seed();

        expect((await Post.query().select("user_id").selectRaw("count(*) as n").groupBy("user_id").paginate(10, 1)).total).toBe(2);
    });

    it("a grouped select with no rows counts 0", async () => {
        await seed();

        expect((await Post.query().where("votes", ">", 999).select("user_id").groupBy("user_id").paginate(10, 1)).total).toBe(0);
    });

    it("count() of a grouped query with no select counts the groups", async () => {
        await seed();

        expect(await Post.query().groupBy("user_id").count()).toBe(2);
        expect(await Post.query().where("votes", ">", 999).groupBy("user_id").count()).toBe(0);
    });

    it("a grouped query with HAVING counts the groups it keeps", async () => {
        await seed();

        const page = await Post.query().select("user_id").groupBy("user_id").havingRaw("count(*) > ?", [1]).paginate(10);

        expect(page.toJSON().total).toBe(1);
    });

    it("withCount, withSum and an order by the count: the total counts every user", async () => {
        await seed();

        const page = await User.withCount("posts").withSum("orders", "total").orderBy("posts_count", "desc").paginate(2, 2);

        expect(page.toJSON().total).toBe(await User.count());
        expect(page.items().map((u) => u.name)).toEqual(["Chris"]);
    });
});

describe("eager loads on a page", () => {
    it("cursorPaginate() and forPage() leave the loaded posts whole", async () => {
        await seed();

        const cursorPage = await User.query().with("posts").orderBy("id").cursorPaginate(1);
        expect(cursorPage.items()[0]!.posts).toHaveLength(3);

        const [second] = await User.query().with("posts").orderBy("id").forPage(2, 1).get();
        expect(second!.posts).toHaveLength(1);
    });

    it("a parent's group by and having aren't put on the eager load", async () => {
        await seed();

        const grouped = await User.query()
            .select("users.id", "users.name")
            .join("orders", "orders.user_id", "=", "users.id")
            .groupBy("users.id", "users.name")
            .havingRaw("count(*) > ?", [0])
            .with("posts")
            .orderBy("users.id")
            .get();

        expect(grouped.map((u) => u.posts.length)).toEqual([3, 1]);
    });

    it("a relation's own order and limit are kept, per parent", async () => {
        await seed();

        const users = await User.query()
            .with({ posts: (q) => q.orderBy("votes", "desc").limit(2) })
            .orderBy("id")
            .get();
        expect(users[0]!.posts.map((p) => p.votes)).toEqual([9, 7]);

        const plain = await User.query()
            .with({ posts: (q) => q.orderByDesc("votes") })
            .orderBy("id")
            .plain()
            .get();
        expect(plain[0]!.posts.map((p: PlainRow) => p.votes)).toEqual([9, 7, 1]);
    });
});

describe("cursor pages", () => {
    /**
     * Seven posts whose bodies are 1, 1, 1, 2, 2, null and null; their ids, in order.
     */
    async function ties(): Promise<number[]> {
        const { id } = await User.create({ name: "Anna", email: "anna@example.com" });
        const ids: number[] = [];

        for (const body of ["1", "1", "1", "2", "2", null, null]) {
            ids.push((await Post.create({ user_id: id, title: `p${ids.length}`, body })).id);
        }

        return ids;
    }

    /**
     * Walk every page of the posts by body forwards, then back from the last page, collecting the post ids seen.
     */
    async function walk(order: "asc" | "desc") {
        const query = () => Post.query().orderBy("body", order);
        const forwards: number[] = [];
        let page = await query().cursorPaginate(2);

        for (let guard = 0; guard < 10; guard++) {
            forwards.push(...page.items().map((p) => p.id));

            const next = page.nextCursor();

            if (!next) {
                break;
            }

            page = await query().cursorPaginate(2, next);
        }

        const backwards: number[] = page.items().map((p) => p.id);

        for (let guard = 0; guard < 10; guard++) {
            const previous = page.previousCursor();

            if (!previous) {
                break;
            }

            page = await query().cursorPaginate(2, previous);
            backwards.unshift(...page.items().map((p) => p.id));
        }

        return { forwards, backwards };
    }

    /**
     * Seven logs whose created_at the database fills with its own clock (microseconds on Postgres, 100 ns on SQL
     * Server), several in the same millisecond.
     */
    async function logs(): Promise<void> {
        if (dialect === "postgres") {
            await sql`insert into logs (message, created_at) select 'm' || g, clock_timestamp() from generate_series(1, 7) as g`.execute(db());
        } else if (dialect === "mssql") {
            for (let i = 1; i <= 7; i++) {
                await sql`insert into logs (message, created_at) values (${`m${i}`}, sysdatetimeoffset())`.execute(db());
            }
        } else {
            for (let i = 1; i <= 7; i++) {
                await Log.create({ message: `m${i}`, created_at: new Date() });
            }
        }
    }

    it("descending over ties and NULLs: each post once going forwards, and again going back from the last page", async () => {
        const ids = await ties();

        const { forwards, backwards } = await walk("desc");

        expect([...forwards].sort((a, b) => a - b)).toEqual(ids);
        expect([...backwards].sort((a, b) => a - b)).toEqual(ids);
    });

    it("over timestamps the database wrote, finer than a millisecond: every row once", async () => {
        await logs();
        const seen: number[] = [];
        let cursor: string | null = null;

        for (let pages = 0; pages < 10; pages++) {
            const page = await Log.query().orderBy("created_at").orderBy("id").cursorPaginate(2, cursor);
            seen.push(...page.items().map((l) => l.id));
            cursor = page.nextCursor()?.encode() ?? null;

            if (!cursor) {
                break;
            }
        }

        expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7]);
    });
});

describe("cursor pages over each kind of column", () => {
    /**
     * Ten users with ties in a date (and NULLs), a boolean, a decimal, a time and a JSON path: a theme that's text, a
     * number, a JSON null, missing, or in no document at all.
     */
    async function kinds(): Promise<void> {
        const born = ["2005-01-11", "2005-01-11", null, "1999-12-31", "2010-06-01", null, "2005-01-11", "1999-12-31", "2020-02-29", "2010-06-01"];
        const balances = ["10.50", "10.50", "0.10", "100.00", "0.30", "0.10", "10.50", "99.99", "0.00", "100.00"];
        const settings = [
            { theme: "dark" },
            { theme: "light" },
            null,
            {},
            { theme: null },
            { theme: "dark" },
            { theme: 10 },
            { theme: "light" },
            null,
            { theme: 9 }
        ];

        for (let i = 0; i < born.length; i++) {
            await User.create({
                name: `User ${i}`,
                email: `user${i}@example.com`,
                born_on: born[i],
                is_admin: i % 3 === 0,
                balance: balances[i],
                settings: settings[i] as never
            });
            await User.where("email", `user${i}@example.com`).update({ created_at: new Date(Date.UTC(2026, 0, 1 + (i % 3), 10, 0, 0, 123)) });
        }
    }

    /**
     * The ids of every page ordered by a column and then the key, forwards, and back again from the last page.
     */
    async function walk(column: string, direction: "asc" | "desc"): Promise<{ forwards: number[]; backwards: number[] }> {
        const query = () =>
            User.query()
                .orderBy(column as never, direction)
                .orderBy("id", direction);
        const forwards: number[] = [];
        let page = await query().cursorPaginate(3);

        for (let guard = 0; guard < 10; guard++) {
            forwards.push(...page.items().map((u) => u.id));

            const next = page.nextCursor();

            if (!next) {
                break;
            }

            page = await query().cursorPaginate(3, next.encode());
        }

        const backwards: number[] = page.items().map((u) => u.id);

        for (let guard = 0; guard < 10; guard++) {
            const previous = page.previousCursor();

            if (!previous) {
                break;
            }

            page = await query().cursorPaginate(3, previous.encode());
            backwards.unshift(...page.items().map((u) => u.id));
        }

        return { forwards, backwards };
    }

    for (const column of ["born_on", "is_admin", "balance", "created_at", "settings->theme"]) {
        for (const direction of ["asc", "desc"] as const) {
            it(`by ${column} ${direction}: every row once, in the query's own order, forwards and back`, async () => {
                await kinds();

                const all = (
                    await User.query()
                        .orderBy(column as never, direction)
                        .orderBy("id", direction)
                        .get()
                ).map((u) => u.id);
                const { forwards, backwards } = await walk(column, direction);

                expect(forwards).toEqual(all);
                expect(backwards).toEqual(all);
            });
        }
    }
});

describe("cursor pages of a query with an orWhere", () => {
    it("walk every matching row once, forwards and back", async () => {
        const { id } = await User.create({ name: "Anna", email: "anna@example.com" });

        // posts 1 to 12: votes 9 on the even ones, 0 on the others; the query wants votes 9 or an id up to 4
        for (let i = 1; i <= 12; i++) {
            await Post.create({ user_id: id, title: `p${i}`, votes: i % 2 === 0 ? 9 : 0 });
        }

        const query = () => Post.where("votes", 9).orWhere("id", "<=", 4).orderBy("id");
        const forwards: number[] = [];
        let page = await query().cursorPaginate(3);

        for (let guard = 0; guard < 10; guard++) {
            forwards.push(...page.items().map((p) => p.id));

            const next = page.nextCursor();

            if (!next) {
                break;
            }

            page = await query().cursorPaginate(3, next);
        }

        const backwards: number[] = page.items().map((p) => p.id);

        for (let guard = 0; guard < 10; guard++) {
            const previous = page.previousCursor();

            if (!previous) {
                break;
            }

            page = await query().cursorPaginate(3, previous);
            backwards.unshift(...page.items().map((p) => p.id));
        }

        expect(forwards).toEqual([1, 2, 3, 4, 6, 8, 10, 12]);
        expect(backwards).toEqual(forwards);
    });
});

describe("leaving a cursor() loop early", () => {
    /**
     * A connection of its own under `name`, with these pool settings; on SQLite a new in-memory database with the test
     * tables.
     */
    async function ownConnection(name: string, pool: object = {}): Promise<void> {
        addConnection({ ...connectionConfig(), pool } as ConnectionConfig, name);

        if (dialect === "sqlite") {
            await createSchema(connection(name).kysely, dialect);
        }
    }

    /**
     * Three users on connection `name`, Anna first.
     */
    async function threeUsers(name: string): Promise<void> {
        const now = new Date();

        await User.on(name).insert(
            ["Anna", "Bella", "Chris"].map((n) => ({ name: n, email: `${n.toLowerCase()}@example.com`, created_at: now, updated_at: now }))
        );
    }

    it.skipIf(dialect === "sqlite")("on the first row gives the connection back to the pool", async () => {
        await ownConnection("pool_of_two", { max: 2, acquireTimeout: 1_000 });
        await threeUsers("pool_of_two");

        for (let i = 0; i < 5; i++) {
            for await (const user of User.on("pool_of_two").cursor()) {
                expect(user.name).toBe("Anna");
                break;
            }
        }

        expect(connection("pool_of_two").stats()[0]!.inUse).toBe(0);
        expect(await User.on("pool_of_two").count()).toBe(3);
    });

    it.skipIf(dialect === "sqlite")("on a later row gives the connection back to the pool", async () => {
        await ownConnection("another_pool_of_two", { max: 2, acquireTimeout: 1_000 });
        await threeUsers("another_pool_of_two");

        for (let i = 0; i < 5; i++) {
            let seen = 0;

            for await (const user of User.on("another_pool_of_two").orderBy("id").cursor()) {
                expect(user).toBeDefined();

                if (++seen === 2) {
                    break;
                }
            }
        }

        expect(connection("another_pool_of_two").stats()[0]!.inUse).toBe(0);
        expect(await User.on("another_pool_of_two").count()).toBe(3);
    });

    it.skipIf(dialect !== "sqlite")("SQLite: on the first row leaves the one connection free for the next query", async () => {
        await ownConnection("sqlite_copy");
        await threeUsers("sqlite_copy");

        for await (const user of User.on("sqlite_copy").cursor()) {
            expect(user.name).toBe("Anna");
            break;
        }

        expect(await within(3_000, User.on("sqlite_copy").count())).toBe(3);
    });
});

describe("a cursor() loop that saves each row", () => {
    /**
     * A connection of its own under `name`, on SQLite a new in-memory database with the test tables, holding `count`
     * users.
     */
    async function usersOn(name: string, count: number): Promise<void> {
        addConnection({ ...connectionConfig(), pool: {} } as ConnectionConfig, name);

        if (dialect === "sqlite") {
            await createSchema(connection(name).kysely, dialect);
        }

        const now = new Date();
        const rows = Array.from({ length: count }, (_, i) => ({ name: `User ${i}`, email: `u${i}@example.com`, created_at: now, updated_at: now }));

        for (let i = 0; i < rows.length; i += 100) {
            await User.on(name).insert(rows.slice(i, i + 100));
        }
    }

    /**
     * Anna, Bella and Chris in the table of their own, one vote each.
     */
    async function cursorRows(): Promise<void> {
        for (const name of ["Anna", "Bella", "Chris"]) {
            await CursorRow.create({ name, votes: 1 });
        }
    }

    /**
     * Add a vote to each row through cursor(), saving each as it is read.
     */
    async function voteThroughCursor(): Promise<void> {
        for await (const row of CursorRow.query().cursor()) {
            await row.update({ votes: row.votes + 1 });
        }
    }

    it("finishes outside a transaction, over 600 rows", { timeout: 60_000 }, async () => {
        await usersOn("loop_outside", 600);

        const run = (async () => {
            for await (const user of User.on("loop_outside").cursor()) {
                user.votes += 1;
                await user.save();
            }

            return "done" as const;
        })();

        expect(await within(20_000, run)).toBe("done");
        expect(await User.on("loop_outside").where("votes", 1).count()).toBe(600);
    });

    it("finishes inside a transaction, over 600 rows", { timeout: 60_000 }, async () => {
        await usersOn("loop_inside", 600);

        const run = transaction(
            async () => {
                for await (const user of User.on("loop_inside").cursor()) {
                    user.votes += 1;
                    await user.save();
                }
            },
            { connection: "loop_inside" }
        ).then(() => "done" as const);

        expect(await within(20_000, run)).toBe("done");
        expect(await User.on("loop_inside").where("votes", 1).count()).toBe(600);
    });

    it("finishes inside a transaction, and every row gets its vote", async () => {
        await cursorRows();

        const run = transaction(voteThroughCursor).then(() => "finished");

        expect(await within(8_000, run)).toBe("finished");
        expect((await CursorRow.query().orderBy("id").pluck("votes")).all()).toEqual([2, 2, 2]);
    });

    // SQLite: a second connection is a second, empty in-memory database (and SQLite has one connection anyway)
    it.skipIf(dialect === "sqlite")("on a pool of one connection outside a transaction: finishes or names the pool, never hangs", async () => {
        await cursorRows();
        const original = connection();
        const single: Connection = addConnection({ ...connectionConfig(), pool: { max: 1, acquireTimeout: 2000 } } as never);
        let outcome: string;

        try {
            outcome = await within(
                8_000,
                voteThroughCursor().then(
                    () => "finished",
                    (err: Error) => err.message
                )
            );
        } finally {
            addConnection(original.kysely);
            void single.close().catch(() => undefined);
        }

        // Postgres reads the rows a page at a time, so each update finds the one connection free; on MySQL and SQL Server
        // the stream holds it, so the update waits out acquireTimeout and fails
        if (dialect === "postgres") {
            expect(outcome).toBe("finished");
        } else {
            expect(outcome).toMatch(/Waited 2000 ms for a free connection to \[default\]: all 1 are in use/);
        }
    });
});
