import { describe, expect, it } from "vitest";
import { sql } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Country, Log, Post, User, Video } from "#tests/support/models";
import { names } from "#tests/support/helpers";

useDatabase();

/*
 * Raw SQL: question marks that are text rather than placeholders, Postgres's ? operators, lists and queries bound to a
 * placeholder or put in the sql tag, an OR inside raw SQL, raw columns in the select list, and the SQL toSql() and
 * toRawSql() print.
 */

/**
 * Anna (10 votes, United Kingdom, a theme in her settings) with the posts "Hello" (10 votes) and "Second" (4 votes);
 * Bella (5 votes, inactive, a language in her settings) with "Bye" (1 vote); Chris (0 votes) with none; Dave (10 votes)
 * is soft-deleted.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10, country_id: gb.id, settings: { theme: "dark" } });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5, status: "inactive", settings: { lang: "en" } });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });
    const dave = await User.create({ name: "Dave", email: "dave@example.com", votes: 10 });
    await dave.delete();

    await Post.create({ user_id: anna.id, title: "Hello", votes: 10 });
    await Post.create({ user_id: anna.id, title: "Second", votes: 4 });
    await Post.create({ user_id: bella.id, title: "Bye", votes: 1 });

    return { anna, bella, chris, dave };
}

/**
 * A row's columns by name, for computed columns the row's type doesn't list.
 */
function cols(row: object): Record<string, unknown> {
    return row as Record<string, unknown>;
}

describe("question marks that aren't placeholders", () => {
    it("whereRaw with a literal holding ? and no bindings finds the row", async () => {
        await User.forceCreate({ name: "Who?", email: "q@example.com" });

        expect(await User.query().whereRaw("name = 'Who?'").count()).toBe(1);
    });

    it("whereRaw with a literal holding ? and one binding finds the row", async () => {
        await User.forceCreate({ name: "Who?", email: "q@example.com" });

        expect(await User.query().whereRaw("name = 'Who?' and votes >= ?", [0]).count()).toBe(1);
    });

    it("paginate's count query keeps the literal too", async () => {
        await User.forceCreate({ name: "Who?", email: "q@example.com" });

        const page = await User.query().whereRaw("name = 'Who?'").paginate(10, 1);

        expect(page.toJSON().total).toBe(1);
        expect(page.items().length).toBe(1);
    });

    it("a ? inside a quoted literal after the placeholder is not a placeholder", async () => {
        await User.create({ name: "what? really?", email: "q@example.com" });

        expect(await User.query().whereRaw("name = ? and email <> 'a?b'", ["what? really?"]).count()).toBe(1);
    });

    it("a ? inside a quoted literal before the placeholder is not a placeholder", async () => {
        await User.create({ name: "what? really?", email: "q@example.com" });

        expect(await User.query().whereRaw("email <> 'a?b' and name = ?", ["what? really?"]).count()).toBe(1);
    });

    it("a bound value that holds ?, $1 and :x stays a value", async () => {
        await User.create({ name: "what? really?", email: "q@example.com" });

        expect(await User.query().whereRaw("name = ? and email = ?", ["$1 ? :x", "q@example.com"]).count()).toBe(0);
        expect(await User.query().whereRaw("name = ? and email = ?", ["what? really?", "q@example.com"]).count()).toBe(1);
    });

    it("a ? inside a quoted string in a select is text, and the real placeholders still bind", async () => {
        await seed();

        const rows = await User.query().select("name").selectRaw("'what?' as q").where("votes", ">", 5).plain().get();
        expect(rows.map((r) => [r.name, cols(r).q])).toEqual([["Anna", "what?"]]);

        expect(names(await User.query().whereRaw("name <> 'who?' and votes > ?", [5]).get())).toEqual(["Anna"]);
    });

    it.runIf(dialect === "mysql")("MySQL: a backslash-escaped quote doesn't end the literal", async () => {
        await User.create({ name: "it's", email: "q@example.com" });

        expect(await User.query().whereRaw("name <> 'it\\'s ?' and email = ?", ["q@example.com"]).count()).toBe(1);
    });
});

describe("Postgres's ? operators", () => {
    it.runIf(dialect === "postgres")("the sql tag passes ? through as the key-exists operator", async () => {
        await seed();

        expect(
            await User.query()
                .whereRaw(sql`settings::jsonb ? 'theme'`)
                .count()
        ).toBe(1);
    });

    it.runIf(dialect === "postgres")("the string form writes a literal ? as ??", async () => {
        await seed();

        expect(await User.query().whereRaw("settings::jsonb ?? 'theme'").count()).toBe(1);
        expect(await User.query().whereRaw("settings::jsonb ??| array[?]", ["theme"]).count()).toBe(1);
    });

    it.runIf(dialect === "postgres")("a ?| operator written with the sql tag works in get, count and paginate", async () => {
        await seed();
        const hasTheme = () => User.query().whereRaw(sql`settings::jsonb ?| array['theme']`);

        expect((await hasTheme().get()).length).toBe(1);
        expect(await hasTheme().count()).toBe(1);
        expect((await hasTheme().paginate(10, 1)).toJSON().total).toBe(1);
    });

    it.runIf(dialect === "postgres")("the ? operator with a bound key, through the sql tag", async () => {
        await seed();

        expect(names(await User.where(sql<boolean>`settings::jsonb ? ${"theme"}`).get())).toEqual(["Anna"]);
    });

    it("a bare ? in a whereRaw string is a placeholder, so ? and ?| without a binding are refused", () => {
        const refused = "The SQL has 1 placeholders but 0 bindings were given.";

        expect(() => User.query().whereRaw("settings ? 'theme'")).toThrow(refused);
        expect(() => User.query().whereRaw("settings ?| array['a','b']")).toThrow(refused);
    });
});

describe("lists and queries in raw SQL", () => {
    it("a list bound to one ? matches exactly its values", async () => {
        const { anna, bella } = await seed();

        const users = await User.query()
            .whereRaw("id in (?)", [[anna.id, bella.id]])
            .get();

        expect(names(users)).toEqual(["Anna", "Bella"]);
    });

    it("a query inside the sql tag, in brackets, is a subquery", async () => {
        await seed();
        const voted = Post.query().select("user_id").where("votes", ">", 5);

        expect(names(await User.where(sql<boolean>`id in (${voted})`).get())).toEqual(["Anna"]);
    });

    it("toBase() of a query inside the sql tag is a subquery", async () => {
        await seed();
        const voted = Post.query().select("user_id").where("votes", ">", 5).toBase();

        expect(names(await User.where(sql<boolean>`id in ${voted}`).get())).toEqual(["Anna"]);
    });

    it("a query put straight into the sql tag is never sent as a bound parameter", () => {
        const sub = Post.query()
            .as("p")
            .selectRaw("1")
            .whereColumn("p.user_id" as never, "users.id");

        const { parameters } = User.query()
            .select("users.*")
            .selectRaw(sql`exists (${sub}) as hot`)
            .toCompiled();

        expect(parameters.some((p) => p !== null && typeof p === "object" && !(p instanceof Date))).toBe(false);
    });

    it("a subquery embedded with toBase() in the sql tag keeps its inner alias and bindings", async () => {
        const { anna } = await seed();
        const hot = Post.query()
            .as("p")
            .selectRaw("1")
            .whereColumn("p.user_id" as never, "users.id")
            .where("p.votes" as never, ">", 4 as never)
            .toBase();

        const users = await User.query()
            .select("users.*")
            .selectRaw(sql`case when exists ${hot} then 1 else 0 end as hot`)
            .orderBy("users.id")
            .get();

        expect(users.map((u) => Number(u.getAttribute("hot" as never)))).toEqual([1, 0, 0]);
        expect(users[0]!.id).toBe(anna.id);
    });
});

describe("an OR inside raw SQL", () => {
    it("a single whereRaw with an OR doesn't bring back soft-deleted rows, in get or count", async () => {
        await seed();

        // Dave (10 votes) is soft-deleted: "votes = 10 or votes = 5 and deleted_at is null" would include him
        expect(names(await User.query().whereRaw("votes = ? or votes = ?", [10, 5]).get())).toEqual(["Anna", "Bella"]);
        expect(await User.query().whereRaw("votes = ? or votes = ?", [10, 5]).count()).toBe(2);
    });

    it("whereNot of a sql-tag condition with an OR excludes rows matching either part", async () => {
        await seed();

        const users = await User.query()
            .whereNot((w) => w.where(sql<boolean>`votes > ${7} or status = ${"inactive"}`))
            .get();

        expect(names(users)).toEqual(["Chris"]);
    });
});

describe("raw columns in the select list", () => {
    it("a selected count subquery and the key stay when two relations are loaded", async () => {
        await seed();

        const users = await User.query()
            .select("users.*")
            .selectRaw("(select count(*) from posts where posts.user_id = users.id) as post_total")
            .with("posts", "country")
            .orderBy("users.id")
            .get();

        for (const user of users) {
            expect(user.id).toBeDefined();
            expect(Number(user.getAttribute("post_total" as never))).toBe(user.posts.length);
        }

        expect(users.map((u) => u.posts.length)).toEqual([2, 1, 0]);
    });

    it("selectRaw('? as kind') in both halves of a union", async () => {
        const { anna } = await seed();
        await Video.create({ title: "v1" });

        const posts = Post.query().select("title").selectRaw("? as kind", ["post"]).where("user_id", anna.id);
        const videos = Video.query().select("title").selectRaw("? as kind", ["video"]);
        const rows = (await posts.union(videos).plain().get()) as unknown as { title: string; kind: string }[];

        expect(rows.map((r) => `${r.title}:${r.kind}`).sort()).toEqual(["Hello:post", "Second:post", "v1:video"]);
    });

    it("insertUsing with bound values in the select", async () => {
        await seed();

        await Log.query().insertUsing(
            ["message", "created_at"],
            User.query()
                .selectRaw("? as message, ? as created_at", ["copied", new Date("2026-01-01T00:00:00Z")])
                .where("name", "Anna")
        );

        expect((await Log.query().firstOrFail()).message).toBe("copied");
    });

    it.runIf(dialect === "postgres")("Postgres: one value bound in selectRaw and groupByRaw is two parameters; group by the alias", async () => {
        await seed();
        const months = () => Post.query().selectRaw("date_trunc(?, created_at) as month, count(*) as n", ["month"]);

        // Postgres doesn't count $1 in the select and $2 in the group by as the same expression
        await expect(months().groupByRaw("date_trunc(?, created_at)", ["month"]).plain().get()).rejects.toThrow(/must appear in the GROUP BY clause/);

        expect(
            await months()
                .groupBy("month" as never)
                .plain()
                .get()
        ).toHaveLength(1);
    });
});

describe("toSql() and toRawSql()", () => {
    it("give the same SQL each time, and the query runs the same afterwards", async () => {
        await seed();
        const q = User.query()
            .where("votes", ">", 1)
            .where((w) => w.where("status", "active").orWhere("is_admin", true))
            .withCount("posts");

        const first = q.toSql();
        expect(q.toSql()).toBe(first);
        expect(q.toRawSql()).toBe(q.toRawSql());

        const rows = await q.get();
        expect(rows.length).toBe((await q.clone().get()).length);
        expect(names(rows)).toEqual(["Anna"]);
        expect(q.toSql()).toBe(first);
    });

    it("toRawSql() writes values that look like placeholders as they are", () => {
        const q = User.where("email", "a$1@x.com").where("name", "who?");

        expect(q.toRawSql()).toContain("'a$1@x.com'");
        expect(q.toRawSql()).toContain("'who?'");
    });
});
