import { describe, expect, it } from "vitest";
import { addConnection, Builder, column, connection, db, Model, Collection, type QueryOf } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Country, Employee, Post, Role, User } from "#tests/support/models";
import { names } from "#tests/support/helpers";

useDatabase();

/*
 * Subqueries: a relation's query used as a subquery, an OR inside a relation's subquery or a scope, ordered and limited
 * subqueries, joined subqueries and their bindings, selectSub, unions, aggregates around subqueries, writes filtered
 * through the same table, a self relation's subquery, insertUsing, and a subquery of a model on another connection.
 */

/** Posts with scopes that use OR. */
class ScopedPost extends Model.table("posts") {
    static override fillable = ["user_id", "title", "body", "published_at", "votes"];

    /**
     * Scopes with an OR in them.
     */
    static override scopes() {
        return this.scope({
            visible: (q) => q.whereNotNull("published_at").orWhere("votes", ">", 100),
            popular: (q) => q.where("votes", ">", 5).orWhere("title", "Pinned"),
            popularRaw: (q) => q.whereRaw("votes > ? or title = ?", [5, "Pinned"])
        });
    }
}

/** Users whose posts have scopes with an OR, and whose visible posts sit behind a global scope with a raw OR. */
class Author extends Model.table("users") {
    static override readonly softDeletes = true;
    static override fillable = ["name", "email", "votes", "status", "country_id"];

    declare posts: Collection<ScopedPost>;
    declare visiblePosts: Collection<VisiblePost>;

    /**
     * The user's scoped posts, and the posts behind a global scope.
     */
    relations() {
        return { posts: this.hasMany(() => ScopedPost, "user_id"), visiblePosts: this.hasMany(() => VisiblePost, "user_id") };
    }
}

/** A builder with a method that uses OR. */
class PopularPostQuery extends Builder<typeof BuiltPost> {
    /**
     * Popular or pinned posts.
     */
    popularOrPinned() {
        return this.where("votes", ">", 5).orWhere("title", "Pinned");
    }
}

/** Posts with their own builder class. */
class BuiltPost extends Model.table("posts") {
    static override builder = PopularPostQuery;
}

/** Posts behind a global scope made of one raw condition with an OR. */
class VisiblePost extends Model.table("posts") {
    /**
     * Registers the scope.
     */
    static override booted(): void {
        this.addGlobalScope("visible", (q) => q.whereRaw("votes > ? or title = ?", [5, "Pinned"]));
    }
}

/** A user whose posts relation is defined with an order. */
class Writer extends User {
    declare postsNewestFirst: Collection<Post>;

    /**
     * The user's relations, with posts newest first.
     */
    override relations() {
        return { ...super.relations(), postsNewestFirst: this.hasMany(() => Post, "user_id").latest() };
    }
}

/**
 * Anna (10 votes, United Kingdom) with the post "Hello" (10 votes); Bella (5 votes, inactive, Ireland) with none;
 * Chris (0 votes, no country) with the post "Pinned" (0 votes); Dave (10 votes) is soft-deleted.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10, country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5, status: "inactive", country_id: ie.id });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });
    const dave = await User.create({ name: "Dave", email: "dave@example.com", votes: 10 });
    await dave.delete();

    const hello = await Post.create({ user_id: anna.id, title: "Hello", votes: 10 });
    const pinned = await Post.create({ user_id: chris.id, title: "Pinned", votes: 0 });

    return { gb, ie, anna, bella, chris, dave, hello, pinned };
}

/**
 * A row's columns by name, for computed columns the row's type doesn't list.
 */
function cols(row: object): Record<string, unknown> {
    return row as Record<string, unknown>;
}

/**
 * The concatenation of a column and a bound value in this database's SQL.
 */
function concat(column: string): string {
    if (dialect === "mysql") {
        return `concat(${column}, ?)`;
    }

    if (dialect === "mssql") {
        return `${column} + ?`;
    }

    return `${column} || ?`;
}

describe("a relation's query as a whereIn subquery keeps its parent's key", () => {
    it("a hasMany relation's select gives only the parent's rows", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Second", votes: 1 });

        const posts = await Post.query().whereIn("id", anna.related("posts").select("id")).get();

        expect(posts.map((p) => p.user_id)).toEqual([anna.id, anna.id]);
    });

    it("a belongsToMany relation's select gives only the parent's linked rows", async () => {
        const { anna, bella } = await seed();
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });
        await anna.related("roles").attach([admin.id, editor.id]);
        await bella.related("roles").attach(editor.id);

        const roles = await Role.query()
            .whereIn("id", bella.related("roles").select("roles.id" as never))
            .get();

        expect(roles.map((r) => r.id)).toEqual([editor.id]);
    });
});

describe("an OR inside a relation's subquery stays inside it", () => {
    it("has with a count and a closure with orWhere() compares each user's own posts", async () => {
        await seed();

        const q = User.query().has("posts", "=", 1, (p) => p.where("votes", ">", 5).orWhere("title", "Pinned"));

        expect(names(await q.get())).toEqual(["Anna", "Chris"]);
    });

    it("whereHas with a raw condition holding an OR matches only users whose own posts match", async () => {
        await seed();

        const q = User.query().whereHas("posts", (p) => p.whereRaw("votes > ? or title = ?", [5, "Pinned"]));

        expect(names(await q.get())).toEqual(["Anna", "Chris"]);
    });

    it("withCount with a raw condition holding an OR counts each user's own posts", async () => {
        await seed();

        const counted = await User.query()
            .withCount({ posts: (p) => p.whereRaw("votes > ? or title = ?", [5, "Pinned"]) })
            .orderBy("id")
            .get();

        expect(counted.map((u) => u.getAttribute("posts_count"))).toEqual([1, 0, 1]);
    });

    it("withSum with an orWhere() sums each user's own posts", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Pinned", votes: 1 });

        const summed = await User.query()
            .withSum({ posts: (p) => p.where("votes", ">", 5).orWhere("title", "Pinned") }, "votes")
            .orderBy("id")
            .get();

        expect(summed.map((u) => Number(u.getAttribute("posts_sum_votes") ?? 0))).toEqual([11, 0, 0]);
    });

    it("a nested whereHas path keeps an OR in its closure inside the innermost subquery", async () => {
        const { gb } = await seed();

        // countries → users → posts: only the United Kingdom has a user (Anna) with a matching post
        const q = Country.query().whereHas("users.posts", (p) => p.where("votes", ">", 5).orWhere("title", "Pinned"));

        expect((await q.get()).map((c) => c.id)).toEqual([gb.id]);
    });

    it("the related model's global scope with a raw OR stays inside whereHas and withCount", async () => {
        await seed();

        expect(names(await Author.whereHas("visiblePosts").get())).toEqual(["Anna", "Chris"]);

        const counted = await Author.query().withCount("visiblePosts").orderBy("id").get();
        expect(counted.map((u) => u.getAttribute("visiblePosts_count"))).toEqual([1, 0, 1]);
    });

    it("a whereIn subquery whose raw condition has an OR keeps the subquery's soft-delete scope", async () => {
        const { dave } = await seed();
        await Post.create({ user_id: dave.id, title: "Ghost" });

        const voters = User.query().select("id").whereRaw("votes = ? or votes = ?", [10, 5]);

        expect((await Post.whereIn("user_id", voters).get()).map((p) => p.title)).toEqual(["Hello"]);
    });

    it("a selectSub with a raw OR condition counts only each user's own posts", async () => {
        await seed();

        const own = Post.query().selectRaw("count(*)").whereColumn("posts.user_id", "users.id").whereRaw("votes > ? or title = ?", [5, "Pinned"]);
        const rows = await User.query().select("name").selectSub(own, "n").orderBy("id").plain().get();

        expect(rows.map((r) => Number(cols(r).n))).toEqual([1, 0, 1]);
    });
});

describe("a scope with an OR keeps its condition grouped", () => {
    it("on a relation query, a scope's orWhere doesn't reach other users' posts", async () => {
        const { anna, bella } = await seed();
        await ScopedPost.create({ user_id: anna.id, title: "Published", published_at: new Date() });
        await ScopedPost.create({ user_id: bella.id, title: "Viral", votes: 500 });

        const scoped = (await Author.findOrFail(anna.id)).related("posts");
        const posts = await scoped.visible().get();

        expect(posts.map((p) => p.title)).toEqual(["Published"]);
        expect(posts.every((p) => p.user_id === anna.id)).toBe(true);
    });

    it("after a where(), a scope's orWhere stays inside its own brackets", async () => {
        const { anna, bella } = await seed();
        await ScopedPost.create({ user_id: anna.id, title: "Published", published_at: new Date() });
        await ScopedPost.create({ user_id: bella.id, title: "Viral", votes: 500 });

        const posts = await ScopedPost.where("user_id", anna.id).visible().get();

        expect(posts.map((p) => p.title)).toEqual(["Published"]);
    });

    it("a scope with an OR used inside whereHas stays inside the correlated subquery", async () => {
        await seed();

        expect(names(await Author.whereHas("posts", (p: QueryOf<typeof ScopedPost>) => p.popular()).get())).toEqual(["Anna", "Chris"]);
        expect(names(await Author.whereHas("posts", (p: QueryOf<typeof ScopedPost>) => p.popularRaw()).get())).toEqual(["Anna", "Chris"]);
    });

    it("a scope with an OR used inside withCount counts each user's own posts", async () => {
        await seed();

        const counted = await Author.query()
            .withCount({ posts: (p: QueryOf<typeof ScopedPost>) => p.popular() })
            .orderBy("id")
            .get();

        expect(counted.map((u) => u.getAttribute("posts_count"))).toEqual([1, 0, 1]);
    });

    // A builder-class method is a plain method: only scopes() scopes are grouped, so an OR in a builder method is
    // grouped by wrapping the call in where().
    it("a builder-class method with an OR stays grouped when the call is wrapped in where()", async () => {
        const { anna } = await seed();

        const posts = await BuiltPost.where("user_id", anna.id)
            .where((q) => q.popularOrPinned())
            .get();

        expect(posts.map((p) => p.title)).toEqual(["Hello"]);
    });

    it("a global scope made of one whereRaw with an OR doesn't widen the query", async () => {
        const { hello } = await seed();
        const other = await Post.create({ user_id: hello.user_id, title: "Other", votes: 0 });

        expect((await VisiblePost.where("id", other.id).get()).length).toBe(0);
        expect((await VisiblePost.where("id", hello.id).get()).length).toBe(1);
    });
});

describe("ordered and limited subqueries", () => {
    it("joinSub with an ordered subquery without a limit works on every database", async () => {
        await seed();
        const ordered = Post.query().select("user_id").orderBy("votes");

        const rows = await User.query().joinSub(ordered, "p", "p.user_id", "=", "users.id").select("users.name").get();

        expect(names(rows)).toEqual(["Anna", "Chris"]);
    });

    it("aggregates over a relation defined with an order", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Second", votes: 1 });
        const writer = await Writer.findOrFail(anna.id);

        expect(await writer.related("postsNewestFirst").max("votes")).toBe(10);
        expect(await writer.related("postsNewestFirst").count()).toBe(2);
        expect(await writer.related("postsNewestFirst").sum("votes")).toBe(11);

        const counted = await Writer.query()
            .withCount("postsNewestFirst" as never)
            .withMax("postsNewestFirst" as never, "votes")
            .orderBy("name")
            .get();

        expect(
            counted.map((w) => [w.getAttribute("postsNewestFirst_count" as never), w.getAttribute("postsNewestFirst_max_votes" as never)])
        ).toEqual([
            [2, 10],
            [0, null],
            [1, 0]
        ]);
    });
});

describe("joined subqueries", () => {
    it("a selectRaw alias survives joinSub on every database", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Second", votes: 1 });

        const totals = Post.query().select("user_id").selectRaw("count(*) as total, ? as tag", ["x"]).groupBy("user_id");
        const rows = await User.query()
            .joinSub(totals, "totals", "totals.user_id", "=", "users.id")
            .select("users.id", "users.name")
            .addSelect("totals.total as total" as never, "totals.tag as tag" as never)
            .where("users.id", anna.id)
            .plain()
            .get();

        const row = cols(rows[0]!);
        expect(Object.keys(row).sort()).toEqual(["id", "name", "tag", "total"]);
        expect([row.id, row.name, Number(row.total), row.tag]).toEqual([anna.id, "Anna", 2, "x"]);
    });

    it("a joined subquery's bindings come before the outer query's", async () => {
        const { anna, bella } = await seed();
        await Post.create({ user_id: anna.id, title: "Second", votes: 3 });
        await Post.create({ user_id: bella.id, title: "Third", votes: 2 });
        await Post.create({ user_id: bella.id, title: "Fourth", votes: 2 });

        const totals = Post.query().select("user_id").selectRaw("count(*) as total").where("votes", ">=", 2).groupBy("user_id");
        const rows = await User.query()
            .joinSub(totals, "t", "t.user_id", "=", "users.id")
            .where("users.status", "active")
            .whereRaw("t.total > ?", [1])
            .select("users.name")
            .selectRaw("t.total")
            .get();

        // by hand: Anna and Bella each have two posts with 2 or more votes, but Bella is inactive; Chris has none
        expect(rows.map((r) => [r.name, Number(r.getAttribute("total" as never))])).toEqual([["Anna", 2]]);
    });

    it("bindings stay in order across a raw select, a joined subquery, where, exists and a raw order", async () => {
        const { bella } = await seed();
        await Post.create({ user_id: bella.id, title: "Viral", votes: 60 });
        await Post.create({ user_id: bella.id, title: "skip", votes: 1000 });

        const sub = Post.query().select("user_id").selectRaw("sum(votes) * ? as score", [2]).where("title", "!=", "skip").groupBy("user_id");
        const q = User.query()
            .select("users.name")
            .selectRaw("? as marker", ["m"])
            .joinSub(sub, "s", "s.user_id", "=", "users.id")
            .addSelect("s.score as score" as never)
            .where("users.votes", ">=", 0)
            .whereExists(Post.query().whereColumn("posts.user_id", "users.id").where("votes", ">", 3))
            .orderByRaw("case when users.name = ? then 0 else 1 end", ["Bella"]);
        const rows = await q.plain().get();

        expect(rows.map((r) => [r.name, cols(r).marker, Number(cols(r).score)])).toEqual([
            ["Bella", "m", 120],
            ["Anna", "m", 20]
        ]);
    });

    it("a delete through a joined subquery removes only the intended rows", async () => {
        const { bella } = await seed();
        await Post.create({ user_id: bella.id, title: "Hello" });
        const recent = Post.query().select("user_id").where("title", "Hello").groupBy("user_id");

        const deleted = await User.query().joinSub(recent, "r", "r.user_id", "=", "users.id").where("users.status", "inactive").forceDelete();

        expect(deleted).toBe(1);
        expect(names(await User.withTrashed().get())).toEqual(["Anna", "Chris", "Dave"]);
    });

    it("an update through a joined subquery changes only the intended rows", async () => {
        const { bella } = await seed();
        await Post.create({ user_id: bella.id, title: "Hello" });
        const recent = Post.query().select("user_id").where("title", "Hello").groupBy("user_id");

        const changed = await User.query().joinSub(recent, "r", "r.user_id", "=", "users.id").where("users.status", "inactive").update({ votes: 99 });

        expect(changed).toBe(1);
        expect(names(await User.where("votes", 99).get())).toEqual(["Bella"]);
    });
});

describe("selectSub", () => {
    it("an ordered, limited scalar subquery gives the value, or null when there are no rows", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Second", votes: 20 });

        const top = Post.query().select("title").whereColumn("posts.user_id", "users.id").orderByDesc("votes").limit(1);
        const users = await User.query().select("name").selectSub(top, "top_title").orderBy("id").plain().get();

        expect(users.map((u) => cols(u).top_title)).toEqual(["Second", null, "Pinned"]);
    });

    it("a subquery of two columns is refused", async () => {
        await seed();

        await expect(User.query().selectSub(Post.query().select("id", "title").limit(1), "x").get()).rejects.toThrow();
    });
});

describe("unions", () => {
    it("a union member's own orderBy and limit apply to that member only", async () => {
        await seed();
        const lowest = User.query().select("name").orderBy("votes").limit(1);

        const rows = await User.query().select("name").where("votes", 10).union(lowest).get();

        expect(names(rows)).toEqual(["Anna", "Chris"]);
    });

    it("the outer query's order and limit apply to the whole union on every database", async () => {
        await seed();

        const two = await User.query()
            .select("name")
            .where("votes", ">", 0)
            .union(User.query().select("name").where("votes", 0))
            .orderBy("name")
            .limit(2)
            .get();

        expect(two.map((u) => u.name)).toEqual(["Anna", "Bella"]);
    });

    it("members keep their own groupBy and having; get, count and paginate agree", async () => {
        const { anna, bella } = await seed();
        await Post.create({ user_id: anna.id, title: "Second", votes: 1 });
        await Post.create({ user_id: bella.id, title: "Viral", votes: 60 });

        const busy = Post.query().select("user_id").groupBy("user_id").havingRaw("count(*) > ?", [1]);
        const voted = Post.query().select("user_id").groupBy("user_id").havingRaw("sum(votes) > ?", [50]);
        const q = busy.clone().union(voted);

        expect((await q.get()).length).toBe(2);
        expect(await q.count()).toBe(2);

        const page = await q.paginate(1, 1);
        expect(page.total).toBe(2);
        expect(page.items().length).toBe(1);
    });
});

describe("aggregates of a query that eager-loads, counts and orders by an alias", () => {
    /**
     * Users with their posts loaded and counted, most posts first.
     */
    const loaded = () => User.query().with("posts").withCount("posts").orderBy("posts_count", "desc");

    it("sum() and count() ignore the eager load, the count and the order", async () => {
        await seed();

        expect(Number(await loaded().sum("votes"))).toBe(15);
        expect(await loaded().count()).toBe(3);
    });

    it("max() and paginate() ignore them too", async () => {
        await seed();

        expect(await loaded().max("created_at")).toBeInstanceOf(Date);
        expect((await loaded().paginate(2, 1)).total).toBe(3);
    });
});

describe("mass updates and deletes filtered through the same table", () => {
    /**
     * Ann manages Ben and Cat; Ben manages Dan; Eve has no manager.
     */
    async function staff() {
        const ann = await Employee.create({ name: "Ann" });
        const ben = await Employee.create({ name: "Ben", manager_id: ann.id });
        await Employee.create({ name: "Cat", manager_id: ann.id });
        await Employee.create({ name: "Dan", manager_id: ben.id });
        await Employee.create({ name: "Eve" });
    }

    it("update() filtered by whereHas on a self relation", async () => {
        await staff();

        expect(await Employee.whereHas("manager", (q) => q.where("name", "Ann")).update({ name: "Reports to Ann" })).toBe(2);
        expect(await Employee.where("name", "Reports to Ann").count()).toBe(2);
    });

    it("delete() filtered by whereIn on a subquery of the same table", async () => {
        await staff();

        expect(await Employee.whereIn("manager_id", Employee.query().select("id").where("name", "Ann")).delete()).toBe(2);
        expect(names(await Employee.query().get())).toEqual(["Ann", "Dan", "Eve"]);
    });

    it("delete() with whereDoesntHave and a limit, through the keys", async () => {
        await staff();

        expect(await Employee.whereDoesntHave("reports").orderBy("name").limit(2).delete()).toBe(2);
        expect(names(await Employee.query().get())).toEqual(["Ann", "Ben", "Eve"]);
    });
});

describe("a column named with the table inside a self relation's subquery", () => {
    /**
     * Nora manages Tom, who manages Amy and Fred.
     */
    async function team() {
        const nora = await Employee.create({ name: "Nora" });
        const tom = await Employee.create({ name: "Tom", manager_id: nora.id });
        await Employee.create({ name: "Amy", manager_id: tom.id });
        await Employee.create({ name: "Fred", manager_id: tom.id });
    }

    it("employees.name means the outer row, as SQL reads it; qualifyColumn() names the related row", async () => {
        await team();

        expect(names(await Employee.whereHas("reports", (q) => q.where("employees.name", "Amy")).get())).toEqual([]);
        expect(names(await Employee.whereHas("reports", (q) => q.where("employees.name", "Tom")).get())).toEqual(["Tom"]);
        expect(names(await Employee.whereHas("reports", (q) => q.where(q.qualifyColumn("name") as "name", "Amy")).get())).toEqual(["Tom"]);
    });

    it("raw SQL naming the table means the outer row too; qualifyColumn() names the related row", async () => {
        await team();

        expect(names(await Employee.whereHas("reports", (q) => q.whereRaw("employees.name like ?", ["A%"])).get())).toEqual([]);
        expect(names(await Employee.whereHas("reports", (q) => q.whereRaw("employees.name like ?", ["T%"])).get())).toEqual(["Tom"]);
        expect(names(await Employee.whereHas("reports", (q) => q.whereRaw(`${q.qualifyColumn("name")} like ?`, ["A%"])).get())).toEqual(["Tom"]);
    });
});

describe("insertUsing", () => {
    it("copies rows chosen from the same table, with a raw column", async () => {
        await seed();

        const n = await Country.query().insertUsing(
            ["name", "code"],
            Country.query().selectRaw(concat("name"), [" copy"]).addSelect("code").where("code", "GB")
        );

        expect(n).toBe(1);
        expect(await Country.where("name", "United Kingdom copy").count()).toBe(1);
        expect(await Country.count()).toBe(3);
    });
});

describe("a subquery of a model on another connection", () => {
    /** Reports on another database: a SQLite database in memory. */
    class Report extends Model.define("reports", { id: column.id(), user_id: column.integer().fillable() }) {
        static override timestamps = false;
        static override connection = "reporting";
    }

    it("is refused instead of reading the outer query's database", async () => {
        const { anna, bella } = await seed();
        addConnection({ driver: "sqlite", filename: ":memory:" }, "reporting");
        await db("reporting")
            .schema.createTable("reports")
            .addColumn("id", "integer", (c) => c.primaryKey().autoIncrement())
            .addColumn("user_id", "integer")
            .execute();
        await Report.create({ user_id: anna.id });

        // a table of the same name on the main database holds other rows
        const main = connection().kysely;
        await main.schema.dropTable("reports").ifExists().execute();
        await main.schema.createTable("reports").addColumn("user_id", "integer").execute();
        await main.insertInto("reports").values({ user_id: bella.id }).execute();

        try {
            await expect(User.whereIn("id", Report.query().select("user_id")).get()).rejects.toThrow(/connection/);
        } finally {
            await main.schema.dropTable("reports").ifExists().execute();
        }
    });
});
