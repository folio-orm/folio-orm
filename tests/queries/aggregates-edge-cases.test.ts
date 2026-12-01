import { describe, expect, it } from "vitest";
import { Model, type Builder, Collection } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Comment, Order, Post, Role, User, Video } from "#tests/support/models";
import { sleep } from "#tests/support/helpers";

useDatabase();

/*
 * Aggregates, group by and having: sum / count / min / max / avg of ordered, limited and offset queries, the type and
 * value each returns with rows and without, exact decimal sums, relation aggregates and their definitions' constraints,
 * aggregates through a relation query, HAVING, and grouped selects read as models.
 */

/** Users over the users table with ordered and limited relation definitions. */
class RankedUser extends Model.table("users") {
    declare latestPosts: Collection<Post>;
    declare topThree: Collection<Post>;

    /**
     * Posts newest first, and the three posts with the most votes.
     */
    relations() {
        return {
            latestPosts: this.hasMany(() => Post, "user_id").latest(),
            topThree: this.hasMany(() => Post, "user_id").tap((q) => q.orderByDesc("votes").limit(3))
        };
    }
}

/**
 * Anna (10 votes), Bella (5), Chris (0), inserted in that order.
 */
async function users() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });

    return { anna, bella, chris };
}

/**
 * Anna's five posts with votes 1, 2, 3, 50 and 100, inserted in that order.
 */
async function fivePosts() {
    const { anna } = await users();

    for (const votes of [1, 2, 3, 50, 100]) {
        await Post.create({ user_id: anna.id, title: `P${votes}`, votes });
    }

    return anna;
}

/**
 * Anna with two posts (votes 2 and 3), Bella with one post (votes 4) and Chris with none.
 */
async function threePosts() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    const chris = await User.create({ name: "Chris", email: "chris@example.com" });

    await Post.create({ user_id: anna.id, title: "one", votes: 2 });
    await Post.create({ user_id: anna.id, title: "two", votes: 3 });
    await Post.create({ user_id: bella.id, title: "three", votes: 4 });

    return { anna, bella, chris };
}

/**
 * Anna (orders of 100.25 and 200.25, three posts), Bella (an order of 10.50, one post), Chris (nothing).
 */
async function ordersAndPosts() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    const chris = await User.create({ name: "Chris", email: "chris@example.com" });

    await Order.create({ user_id: anna.id, total: "100.25" });
    await Order.create({ user_id: anna.id, total: "200.25" });
    await Order.create({ user_id: bella.id, total: "10.50" });

    for (const title of ["a", "b", "c"]) {
        await Post.create({ user_id: anna.id, title });
    }

    await Post.create({ user_id: bella.id, title: "d" });

    return { anna, bella, chris };
}

/**
 * Anna with two posts (one published, 1 and 2 votes) and the roles admin and editor; Bella with five posts and the
 * role editor; Chris with nothing.
 */
async function postsAndRoles() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    const chris = await User.create({ name: "Chris", email: "chris@example.com" });

    await Post.create({ user_id: anna.id, title: "A1", votes: 1, published_at: new Date() });
    await Post.create({ user_id: anna.id, title: "A2", votes: 2 });

    for (const n of [1, 2, 3, 4, 5]) {
        await Post.create({ user_id: bella.id, title: `B${n}`, votes: n * 10 });
    }

    const admin = await Role.create({ name: "admin" });
    const editor = await Role.create({ name: "editor" });
    await anna.related("roles").attach([admin.id, editor.id]);
    await bella.related("roles").attach(editor.id);

    return { anna, bella, chris, admin, editor };
}

/**
 * Anna with three orders: 0.10, 0.20 and 12345678901234.56.
 */
async function annaWithOrders() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });

    for (const total of ["0.10", "0.20", "12345678901234.56"]) {
        await Order.create({ user_id: anna.id, total });
    }

    return anna;
}

describe("aggregates of an ordered, limited or offset query use the rows the query picks", () => {
    it("sum of the top two by votes adds the two highest", async () => {
        await fivePosts();

        expect(await Post.query().orderByDesc("votes").limit(2).sum("votes")).toBe(150);
    });

    it("min and avg of the top two by votes", async () => {
        await fivePosts();

        expect(await Post.query().orderByDesc("votes").limit(2).min("votes")).toBe(50);
        expect(await Post.query().orderByDesc("votes").limit(2).avg("votes")).toBe(75);
    });

    it("sum of the rows after an offset in the query's order", async () => {
        await fivePosts();

        expect(await Post.query().orderBy("votes").offset(3).sum("votes")).toBe(150);
        expect(await Post.query().orderBy("votes").offset(3).count()).toBe(2);
    });

    it("sum of one page in the query's order", async () => {
        await fivePosts();

        expect(await Post.query().orderByDesc("votes").forPage(2, 2).sum("votes")).toBe(5);
    });

    it("count of a page, with no order (SQL Server needs an ORDER BY for OFFSET)", async () => {
        await users();

        expect(await User.query().forPage(2, 2).count()).toBe(1);
    });

    it("count and sum after skip()", async () => {
        await users();

        expect(await User.query().skip(1).count()).toBe(2);
        expect(await User.query().orderBy("votes").skip(1).sum("votes")).toBe(15);
    });
});

describe("the type and value each aggregate returns", () => {
    it("avg() of an integer column keeps its fraction, and is null with no rows", async () => {
        const { anna } = await threePosts();

        expect(await Post.where("user_id", anna.id).avg("votes")).toBe(2.5);
        expect(await Post.query().avg("votes")).toBe(3);
        expect(await Post.where("user_id", 0).avg("votes")).toBeNull();
    });

    it("sum() and count() of integers are numbers, and 0 with no rows", async () => {
        await threePosts();

        expect(await Post.query().sum("votes")).toBe(9);
        expect(await Post.query().count()).toBe(3);
        expect(await Post.where("user_id", 0).sum("votes")).toBe(0);
        expect(await Post.where("user_id", 0).count()).toBe(0);
    });

    it("max() and avg() of no rows are null", async () => {
        await ordersAndPosts();

        expect(await Order.where("id", 0).max("total")).toBeNull();
        expect(await Order.where("id", 0).avg("total")).toBeNull();
    });

    it("max() of a text column is the text, and of a timestamp a Date", async () => {
        await ordersAndPosts();

        expect(await User.query().max("name")).toBe("Chris");
        expect(await User.query().max("created_at")).toBeInstanceOf(Date);
    });

    it("max() and min() of a timestamp are Dates, and of a decimal its exact text", async () => {
        const { anna } = await threePosts();

        await Order.create({ user_id: anna.id, total: "10.50" });
        await Order.create({ user_id: anna.id, total: "2.25" });

        expect(await Post.query().max("created_at")).toBeInstanceOf(Date);
        expect(await Post.query().min("created_at")).toBeInstanceOf(Date);
        expect(await Order.query().max("total")).toBe("10.50");
        expect(await Order.query().min("total")).toBe("2.25");
    });

    it("min and max of a datetime column are Dates holding the oldest and newest instants", async () => {
        const { anna } = await users();

        const first = await Post.create({ user_id: anna.id, title: "Old" });
        // MySQL's datetime keeps whole seconds: wait past one, so the two instants differ
        await sleep(dialect === "mysql" ? 1100 : 20);
        const newest = await Post.create({ user_id: anna.id, title: "New" });

        const latest = await Post.query().max("created_at");
        const earliest = await Post.query().min("created_at");

        expect(latest).toBeInstanceOf(Date);
        expect(earliest).toBeInstanceOf(Date);
        expect((latest as Date).getTime()).toBe(newest.created_at.getTime());
        expect((earliest as Date).getTime()).toBe(first.created_at.getTime());
    });

    it("a raw count is a number with withCasts({ total: 'integer' }) on every database", async () => {
        const { anna } = await users();

        await Post.create({ user_id: anna.id, title: "A1" });
        await Post.create({ user_id: anna.id, title: "A2" });

        const grouped = () => Post.query().select("user_id").selectRaw("count(*) as total").groupBy("user_id");

        const cast = await grouped().withCasts({ total: "integer" }).first();
        expect(cast!.getAttribute("total")).toBe(2);

        const plain = await grouped().withCasts({ total: "integer" }).plain().get();
        expect((plain[0] as Record<string, unknown>).total).toBe(2);

        // without a cast the driver decides: Postgres sends a bigint count as text
        const raw = (await grouped().plain().get())[0] as Record<string, unknown>;
        expect(raw.total).toBe(dialect === "postgres" ? "2" : 2);
    });

    it("count() over a union counts the union's rows", async () => {
        await threePosts();

        expect(await Post.query().union(Post.query()).count()).toBe(3);
        expect(await Post.query().unionAll(Post.query()).count()).toBe(6);
    });
});

describe("exact decimal sums", () => {
    it("sum() of decimals is exact decimal text", async () => {
        const { anna } = await threePosts();

        for (const total of ["0.10", "0.20", "0.70"]) {
            await Order.create({ user_id: anna.id, total });
        }

        expect(await Order.query().sum("total")).toBe("1.00");
    });

    it("withSum() of decimals is the exact total", async () => {
        const { anna } = await threePosts();

        for (const total of ["0.10", "0.20", "0.70"]) {
            await Order.create({ user_id: anna.id, total });
        }

        const user = await User.query().withSum("orders", "total").whereKey(anna.id).firstOrFail();

        expect(String(user.getAttribute("orders_sum_total"))).toMatch(/^1(\.0+)?$/);
    });

    it("sum() gives the exact text of a 14-digit total", async () => {
        const anna = await annaWithOrders();

        expect(await Order.where("user_id", anna.id).sum("total")).toBe("12345678901234.86");
    });

    it("withSum gives the exact text of a 14-digit total, like sum()", async () => {
        const anna = await annaWithOrders();

        const user = await User.withSum("orders", "total").findOrFail(anna.id);

        expect(user.getAttribute("orders_sum_total")).toBe("12345678901234.86");
    });

    it("a grouped raw sum cast with withCasts gives the exact text", async () => {
        await annaWithOrders();

        const grouped = await Order.query()
            .select("user_id")
            .selectRaw("sum(total) as total")
            .groupBy("user_id")
            .withCasts({ total: "decimal:2" })
            .get();

        expect(grouped[0]!.total).toBe("12345678901234.86");
    });

    it("sum and max of 14-digit decimals keep every digit", async () => {
        const { anna } = await users();

        await Order.create({ user_id: anna.id, total: "12345678901234.10" });
        await Order.create({ user_id: anna.id, total: "0.20" });

        expect(await Order.query().max("total")).toBe("12345678901234.10");

        expect(await Order.query().sum("total")).toBe("12345678901234.30");
    });

    it("sum and max of decimals past 15 significant digits keep every digit (SQLite refuses to store them)", async () => {
        const { anna } = await users();

        if (dialect === "sqlite") {
            await expect(Order.create({ user_id: anna.id, total: "123456789012345678.10" })).rejects.toThrow(
                /SQLite keeps a decimal as a float, so 123456789012345678\.10 would be stored as 123456789012345680\.00 in \[total\]/
            );

            return;
        }

        await Order.create({ user_id: anna.id, total: "123456789012345678.10" });
        await Order.create({ user_id: anna.id, total: "0.20" });

        expect(await Order.query().sum("total")).toBe("123456789012345678.30");
        expect(await Order.query().max("total")).toBe("123456789012345678.10");
    });

    it("sum() of decimals past 15 significant digits keeps every digit (SQLite refuses to store them)", async () => {
        const { anna } = await threePosts();

        // SQLite keeps a decimal as a float, so a value it can't keep is refused on save
        if (dialect === "sqlite") {
            await expect(Order.create({ user_id: anna.id, total: "1234567890123456.78" })).rejects.toThrow(/SQLite keeps a decimal as a float/);

            return;
        }

        for (const total of ["1234567890123456.78", "0.01"]) {
            await Order.create({ user_id: anna.id, total });
        }

        expect(await Order.query().sum("total")).toBe("1234567890123456.79");
    });

    it("withSum() of decimals past 15 significant digits keeps every digit (SQLite refuses to store them)", async () => {
        const { anna } = await threePosts();

        // SQLite keeps a decimal as a float, so a value it can't keep is refused on save
        if (dialect === "sqlite") {
            await expect(Order.create({ user_id: anna.id, total: "1234567890123456.78" })).rejects.toThrow(/SQLite keeps a decimal as a float/);

            return;
        }

        for (const total of ["1234567890123456.78", "0.01"]) {
            await Order.create({ user_id: anna.id, total });
        }

        const user = await User.query().withSum("orders", "total").whereKey(anna.id).firstOrFail();

        expect(String(user.getAttribute("orders_sum_total"))).toBe("1234567890123456.79");
    });
});

describe("relation aggregates", () => {
    it("withSum() and withAvg() of a decimal column", async () => {
        const { anna } = await ordersAndPosts();

        const user = await User.query().withSum("orders", "total").withAvg("orders", "total").findOrFail(anna.id);

        expect(user.getAttribute("orders_sum_total")).toBe("300.50");
        expect(Number(user.getAttribute("orders_avg_total"))).toBe(150.25);
    });

    it("loadSum() of a decimal column", async () => {
        const { anna } = await ordersAndPosts();

        const loaded = await anna.loadSum("orders", "total");

        expect(loaded.getAttribute("orders_sum_total")).toBe("300.50");
    });

    it("withCount, has and withSum of a relation ordered newest first run", async () => {
        const { anna, bella } = await postsAndRoles();

        const counted = await RankedUser.withCount("latestPosts").orderBy("id").get();
        expect(counted.map((u) => u.getAttribute("latestPosts_count"))).toEqual([2, 5, 0]);

        expect((await RankedUser.has("latestPosts", ">=", 2).orderBy("id").get()).map((u) => u.id)).toEqual([anna.id, bella.id]);

        const summed = await RankedUser.withSum("latestPosts", "votes").orderBy("id").get();
        expect(summed.map((u) => Number(u.getAttribute("latestPosts_sum_votes") ?? 0))).toEqual([3, 150, 0]);
    });

    it("withCount of a relation limited to three agrees with the relation's own count and its load", async () => {
        const { bella } = await postsAndRoles();

        const ranked = await RankedUser.findOrFail(bella.id);
        const own = await ranked.related("topThree").count();
        const loaded = (await RankedUser.with("topThree").findOrFail(bella.id)).topThree.length;
        const counted = (await RankedUser.withCount("topThree").findOrFail(bella.id)).getAttribute("topThree_count");

        expect(loaded).toBe(3);
        expect(own).toBe(loaded);
        expect(counted).toBe(loaded);
    });

    it("withCount and withExists of a constrained relation agree with the relation's own count", async () => {
        const { anna } = await postsAndRoles();

        const user = await User.withCount("publishedPosts").withExists("publishedPosts").findOrFail(anna.id);

        expect(user.getAttribute("publishedPosts_count")).toBe(await anna.related("publishedPosts").count());
        expect(user.getAttribute("publishedPosts_count")).toBe(1);
        expect(user.getAttribute("publishedPosts_exists")).toBe(true);
    });

    it("withCount of a morphMany counts only the comments of that type", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const post = await Post.create({ user_id: anna.id, title: "P" });
        const video = await Video.create({ title: "V" });

        expect(post.id).toBe(video.id);

        for (const body of ["p1", "p2"]) {
            await post.related("comments").create({ body });
        }

        for (const body of ["v1", "v2"]) {
            await video.related("comments").create({ body });
        }

        expect((await Post.withCount("comments").findOrFail(post.id)).getAttribute("comments_count")).toBe(2);
        expect(await post.related("comments").count()).toBe(2);
    });

    it("has() through a belongsTo leaves out soft-deleted parents", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });

        for (const body of ["a1", "a2", "a3"]) {
            await Comment.create({ body, user_id: anna.id });
        }

        await Comment.create({ body: "b1", user_id: bella.id });
        await bella.delete();

        expect(await Comment.has("user").count()).toBe(3);
    });
});

describe("aggregates and reads on a relation query stay inside the relation", () => {
    it("pluck, count, paginate, max, value and exists through a hasMany and a belongsToMany", async () => {
        const { anna } = await postsAndRoles();

        // both relation queries read as a posts query, so one loop body types for both
        const relations = [() => anna.related("posts"), () => anna.related("roles") as unknown as Builder<typeof Post>];

        for (const rel of relations) {
            const ids = [...(await rel().pluck(rel().qualifyColumn("id") as never))];

            expect(ids.length).toBe(2);
            expect(await rel().count()).toBe(ids.length);
            expect((await rel().paginate(1, 1)).toJSON().total).toBe(ids.length);
            expect(Number(await rel().max(rel().qualifyColumn("id") as never))).toBe(Math.max(...ids.map(Number)));
            expect(ids.map(Number)).toContain(Number(await rel().value("id" as never)));
            expect(await rel().exists()).toBe(true);
        }
    });

    it("sum through a hasMany adds only the parent's rows", async () => {
        const { anna } = await postsAndRoles();

        expect(Number(await anna.related("posts").sum("votes"))).toBe(3);
    });

    it("a grouped count through a belongsToMany runs", async () => {
        const { anna } = await postsAndRoles();

        expect(await anna.related("roles").groupBy("roles.id").count()).toBe(2);
    });
});

describe("HAVING and ordering by aggregates", () => {
    it("having() on a selectRaw alias works where the database allows it; Postgres and SQL Server refuse it", async () => {
        const { anna, bella } = await users();

        await Post.create({ user_id: anna.id, title: "A1" });
        await Post.create({ user_id: anna.id, title: "A2" });
        await Post.create({ user_id: bella.id, title: "B1" });

        // folio can't see into a selectRaw alias, so it names it as it is: havingRaw() is the way on every database
        const rows = Post.query().select("user_id").selectRaw("count(*) as total").groupBy("user_id").having("total", ">", 1).plain().get();

        if (dialect === "postgres") {
            await expect(rows).rejects.toThrow(/column "total" does not exist/);
        } else if (dialect === "mssql") {
            await expect(rows).rejects.toThrow(/Invalid column name 'total'/);
        } else {
            expect((await rows).map((r) => r.user_id)).toEqual([anna.id]);
        }
    });

    it("having, havingRaw and orHaving make one HAVING with (a and b) or c", async () => {
        const { anna } = await threePosts();

        const query = Post.query()
            .select("user_id")
            .selectRaw("count(*) as total")
            .groupBy("user_id")
            .having("user_id", ">", 0)
            .havingRaw("count(*) > ?", [1])
            .orHaving("user_id", "=", 99);

        expect(query.toSql()).not.toMatch(/having.*having/i);
        expect((await query.get()).map((r) => r.user_id)).toEqual([anna.id]);
    });

    it("users without orders sort first when ordered by withSum, except on Postgres, which sorts NULLs last", async () => {
        const { anna, bella } = await threePosts();

        await Order.create({ user_id: anna.id, total: "5.00" });
        await Order.create({ user_id: bella.id, total: "1.00" });

        const ordered = await User.query().withSum("orders", "total").orderBy("orders_sum_total").orderBy("name").get();

        expect(ordered.map((u) => u.name)).toEqual(dialect === "postgres" ? ["Bella", "Anna", "Chris"] : ["Chris", "Bella", "Anna"]);
    });
});

describe("ordering, conditions and cursor pages on a decimal withSum", () => {
    /**
     * Five users whose orders total 922.82, 99.10, 1000.00, 99.10 and 5.25, in that order of keys.
     */
    async function totals(): Promise<number[]> {
        const ids: number[] = [];

        for (const [i, total] of ["922.82", "99.10", "1000.00", "99.10", "5.25"].entries()) {
            const user = await User.create({ name: `User ${i}`, email: `user${i}@example.com` });

            await Order.create({ user_id: user.id, total });
            ids.push(user.id);
        }

        return ids;
    }

    it("orders by the sum as a number, and keeps the sum's exact text", async () => {
        const ids = await totals();

        const ordered = await User.query().withSum("orders", "total").orderBy("orders_sum_total").orderBy("id").get();

        expect(ordered.map((u) => u.id)).toEqual([ids[4], ids[1], ids[3], ids[0], ids[2]]);
        expect(ordered.map((u) => u.getAttribute("orders_sum_total"))).toEqual(["5.25", "99.10", "99.10", "922.82", "1000.00"]);
    });

    it("compares the sum as a number in where() and having()", async () => {
        const ids = await totals();

        const above = await User.query().withSum("orders", "total").where("orders_sum_total", ">", 100).orderBy("id").get();
        const atMost = await User.query().withSum("orders", "total").having("orders_sum_total", "<=", "99.10").orderBy("id").get();

        expect(above.map((u) => u.id)).toEqual([ids[0], ids[2]]);
        expect(atMost.map((u) => u.id)).toEqual([ids[1], ids[3], ids[4]]);
    });

    it("walks cursor pages ordered by the sum, every row once, forwards and back", async () => {
        const ids = await totals();
        const query = () => User.query().withSum("orders", "total").orderBy("orders_sum_total", "desc");
        const forwards: number[] = [];
        let page = await query().cursorPaginate(2);

        for (let guard = 0; guard < 10; guard++) {
            forwards.push(...page.items().map((u) => u.id));

            const next = page.nextCursor();

            if (!next) {
                break;
            }

            page = await query().cursorPaginate(2, next.encode());
        }

        const backwards: number[] = page.items().map((u) => u.id);

        for (let guard = 0; guard < 10; guard++) {
            const previous = page.previousCursor();

            if (!previous) {
                break;
            }

            page = await query().cursorPaginate(2, previous.encode());
            backwards.unshift(...page.items().map((u) => u.id));
        }

        // ties (the two 99.10) come by key, in the order's direction
        expect(forwards).toEqual([ids[2], ids[0], ids[3], ids[1], ids[4]]);
        expect(backwards).toEqual(forwards);
    });
});

describe("grouped selects read as models", () => {
    it("a grouped select with an eager load", async () => {
        const { anna, bella } = await ordersAndPosts();

        const rows = await Post.query()
            .select("user_id")
            .selectRaw("count(*) as total")
            .groupBy("user_id")
            .orderBy("total" as never, "desc")
            .with("author")
            .get();

        expect(rows.map((r) => [r.user_id, Number((r as unknown as { total: unknown }).total), r.author?.name])).toEqual([
            [anna.id, 3, "Anna"],
            [bella.id, 1, "Bella"]
        ]);
    });

    it("first() of a grouped select", async () => {
        await ordersAndPosts();

        await expect(Post.query().select("user_id").groupBy("user_id").first()).resolves.not.toBeNull();
    });

    it("chunk() of a grouped select", async () => {
        await ordersAndPosts();

        let seen = 0;

        await Post.query()
            .select("user_id")
            .groupBy("user_id")
            .chunk(1, (rows) => {
                seen += rows.length;
            });

        expect(seen).toBe(2);
    });
});
