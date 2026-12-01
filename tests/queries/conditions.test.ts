import { describe, expect, it } from "vitest";
import { column, Model, sql } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { names, run, schema, titles, useOwnTables } from "#tests/support/helpers";
import { Comment, Country, Post, Role, Tag, User, Video, type UserQuery } from "#tests/support/models";

useDatabase();

/*
 * The rows conditions return (tests/sql/conditions.test.ts has the SQL they send): each or form adds its rows to the
 * conditions before it and never brings back a soft-deleted row; the date helpers; conditions between columns;
 * full-text search; the morph conditions, whereAttachedTo and whereExpression; and the select and join methods
 * selectExpression, rightJoin, crossJoin, orOn and havingBetween.
 */

/** A post whose published_at is cast as a datetime (the shared Post model leaves it as the driver gives it). */
class DatedPost extends Post {
    static override casts = { ...Post.casts, published_at: "datetime" } as const;
}

/** A parcel whose weight must lie between two limits; an open parcel has no upper limit. */
class Parcel extends Model.define("cond_parcels", {
    id: column.id(),
    name: column.string().fillable(),
    weight: column.integer().fillable(),
    min_weight: column.integer().fillable(),
    max_weight: column.integer().nullable().fillable()
}) {}

/** An article, found by the words in it. */
class Article extends Model.define("cond_articles", {
    id: column.id(),
    title: column.string().fillable(),
    body: column.string().nullable().fillable()
}) {}

/** A note on a post or on another note: a morphTo that can point at its own table. */
class Note extends Model.define("cond_notes", {
    id: column.id(),
    body: column.string().fillable(),
    notable_type: column.string().nullable().fillable(),
    notable_id: column.integer().nullable().fillable()
}) {
    declare notable: Post | Note | null;

    /**
     * What the note is on.
     */
    relations() {
        return { notable: this.morphTo<typeof Post | typeof Note>() };
    }
}

useOwnTables(["cond_parcels", "cond_articles", "cond_notes"], async () => {
    await schema().create("cond_notes", (table) => {
        table.id();
        table.string("body");
        table.string("notable_type").nullable();
        table.integer("notable_id").nullable();
    });

    await schema().create("cond_parcels", (table) => {
        table.id();
        table.string("name");
        table.integer("weight");
        table.integer("min_weight");
        table.integer("max_weight").nullable();
    });

    await schema().create("cond_articles", (table) => {
        table.id();
        table.string("title");
        table.text("body").nullable();
    });

    // MySQL's match … against needs a full-text index on exactly the columns it searches
    if (dialect === "mysql") {
        await run("create fulltext index cond_articles_title on cond_articles (title)");
        await run("create fulltext index cond_articles_title_body on cond_articles (title, body)");
    }
});

/**
 * Users in two countries: Anna (10 votes, GB, born 1990-05-01, English and French, a dark theme), Bella (5 votes,
 * inactive, IE, born 1985-12-24, German), Chris (no votes, country, birthday or settings), and Dora, soft-deleted (99
 * votes, GB, born 1990-05-01, English, a light theme). Anna has the posts Hello (7 votes) and Again (5), Bella has
 * Draft (1) and Dora has Old (50).
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });

    const anna = await User.create({
        name: "Anna",
        email: "anna@example.com",
        votes: 10,
        country_id: gb.id,
        born_on: "1990-05-01",
        settings: { languages: ["en", "fr"], theme: "dark" }
    });
    const bella = await User.create({
        name: "Bella",
        email: "bella@example.com",
        votes: 5,
        status: "inactive",
        country_id: ie.id,
        born_on: "1985-12-24",
        settings: { languages: ["de"] }
    });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });
    const dora = await User.create({
        name: "Dora",
        email: "dora@example.com",
        votes: 99,
        country_id: gb.id,
        born_on: "1990-05-01",
        settings: { languages: ["en"], theme: "light" }
    });

    await Post.create({ user_id: anna.id, title: "Hello", votes: 7 });
    await Post.create({ user_id: anna.id, title: "Again", votes: 5 });
    await Post.create({ user_id: bella.id, title: "Draft", votes: 1 });
    await Post.create({ user_id: dora.id, title: "Old", votes: 50 });

    await dora.delete();

    return { gb, ie, anna, bella, chris, dora };
}

/**
 * Comments on two posts (A and C), on a post since deleted, on a video, on Anna, on Dora (soft-deleted), and one on
 * nothing.
 */
async function seedComments() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const dora = await User.create({ name: "Dora", email: "dora@example.com" });

    const a = await Post.create({ user_id: anna.id, title: "A" });
    const c = await Post.create({ user_id: anna.id, title: "C" });
    const gone = await Post.create({ user_id: anna.id, title: "Gone" });
    const intro = await Video.create({ title: "Intro" });

    await a.related("comments").create({ body: "on A" });
    await c.related("comments").create({ body: "on C" });
    await gone.related("comments").create({ body: "on a deleted post" });
    await intro.related("comments").create({ body: "on the video" });
    await Comment.create({ body: "on Anna", commentable_type: "user", commentable_id: anna.id });
    await Comment.create({ body: "on Dora", commentable_type: "user", commentable_id: dora.id });
    await Comment.create({ body: "on nothing" });

    await gone.delete();
    await dora.delete();

    return { anna, a, c, intro };
}

/**
 * The bodies of some comments, sorted.
 */
function bodies(rows: readonly { body: string }[]): string[] {
    return rows.map((r) => r.body).sort();
}

describe("or forms", () => {
    it("of the basic conditions add their rows, never a soft-deleted one", async () => {
        const { gb, anna, dora } = await seed();

        expect(names(await User.where("name", "Chris").orWhereIn("votes", [10, 99]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereNotIn("votes", [0, 5]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Anna").orWhereNull("country_id").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Anna").orWhereNotNull("country_id").get())).toEqual(["Anna", "Bella"]);
        expect(names(await User.where("name", "Chris").orWhereNot("status", "inactive").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereRaw("votes > ?", [5]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereBetween("votes", [6, 100]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereNotBetween("votes", [0, 5]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Anna").orWhereColumn("votes", "<", "id").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereIntegerInRaw("id", [anna.id, dora.id]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereIntegerNotInRaw("id", [anna.id, dora.id]).get())).toEqual(["Bella", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereBelongsTo(gb).get())).toEqual(["Anna", "Chris"]);
    });

    it("with an empty list add no row (in) or every row but the soft-deleted ones (not in)", async () => {
        await seed();

        expect(names(await User.where("name", "Chris").orWhereIn("votes", []).get())).toEqual(["Chris"]);
        expect(names(await User.where("name", "Chris").orWhereNotIn("votes", []).get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereIntegerInRaw("id", []).get())).toEqual(["Chris"]);
        expect(names(await User.where("name", "Chris").orWhereIntegerNotInRaw("id", []).get())).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("of the date parts add their rows", async () => {
        await seed();

        expect(names(await User.where("name", "Chris").orWhereDate("born_on", "1990-05-01").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereDay("born_on", 24).get())).toEqual(["Bella", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereMonth("born_on", 5).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereYear("born_on", "<", 1990).get())).toEqual(["Bella", "Chris"]);
    });

    it("orWhereTime adds the rows whose time of day compares", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await DatedPost.create({ user_id: anna.id, title: "Morning", published_at: new Date("2026-03-14T09:30:00Z") });
        await DatedPost.create({ user_id: anna.id, title: "Evening", published_at: new Date("2026-11-27T21:15:00Z") });
        await DatedPost.create({ user_id: anna.id, title: "Draft" });

        expect(titles(await DatedPost.where("title", "Draft").orWhereTime("published_at", ">", "12:00:00").get())).toEqual(["Draft", "Evening"]);
    });

    it("of the text conditions add their rows", async () => {
        await seed();

        expect(names(await User.where("name", "Chris").orWhereLike("email", "ANNA%").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereNotLike("name", "b%").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereAll(["name", "email"], "like", "%nn%").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereAny(["name", "email"], "like", "%ll%").get())).toEqual(["Bella", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereNone(["name", "email"], "like", "%nn%").get())).toEqual(["Bella", "Chris"]);
    });

    it("of the subquery conditions add their rows", async () => {
        await seed();

        const popular = User.where("name", "Chris").orWhereExists(Post.query().whereColumn("posts.user_id", "=", "users.id").where("votes", ">", 5));
        expect(names(await popular.get())).toEqual(["Anna", "Chris"]);

        const silent = User.where("name", "Anna").orWhereNotExists(Post.query().whereColumn("posts.user_id", "=", "users.id"));
        expect(names(await silent.get())).toEqual(["Anna", "Chris"]);
    });

    it("of the JSON conditions add their rows", async () => {
        await seed();

        expect(names(await User.where("name", "Chris").orWhereJsonContains("settings->languages", "en").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereJsonContainsKey("settings->theme").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Bella").orWhereJsonDoesntContainKey("settings->theme").get())).toEqual(["Bella", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereJsonOverlaps("settings->languages", ["fr", "pt"]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereJsonDoesntOverlap("settings->languages", ["en"]).get())).toEqual(["Bella", "Chris"]);
    });

    it("of the relation conditions add their rows, and a soft-deleted parent or related row never counts", async () => {
        await seed();

        expect(names(await User.where("name", "Chris").orHas("posts", ">=", 2).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Bella").orDoesntHave("posts").get())).toEqual(["Bella", "Chris"]);
        expect(
            names(
                await User.where("name", "Chris")
                    .orWhereHas("posts", (q) => q.where("votes", ">", 5))
                    .get()
            )
        ).toEqual(["Anna", "Chris"]);
        expect(
            names(
                await User.where("name", "Chris")
                    .orWhereDoesntHave("posts", (q) => q.where("votes", "<", 2))
                    .get()
            )
        ).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereRelation("posts", "title", "Draft").get())).toEqual(["Bella", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereRelation("posts", "votes", ">", 5).get())).toEqual(["Anna", "Chris"]);

        // Dora is soft-deleted, so her post counts as one without an author
        expect(
            titles(
                await Post.where("title", "Draft")
                    .orWhereHas("author", (q) => q.where("votes", ">", 50))
                    .get()
            )
        ).toEqual(["Draft"]);
        expect(titles(await Post.where("title", "Hello").orDoesntHave("author").get())).toEqual(["Hello", "Old"]);
    });

    it("orWhereHas keeps an OR in its closure inside the related rows", async () => {
        await seed();

        const query = User.where("name", "Anna").orWhereHas("posts", (q) => q.where("votes", ">", 100).orWhere("title", "Draft"));

        expect(names(await query.get())).toEqual(["Anna", "Bella"]);
    });

    it("orWhereIn refuses a null in the list", async () => {
        await seed();

        await expect(
            User.where("name", "Chris")
                .orWhereIn("votes", [10, null as never])
                .get()
        ).rejects.toThrow("SQL's IN never matches NULL");
    });

    it("whereBelongsTo and orWhereBelongsTo with an empty list match no row, as whereIn([]) does", async () => {
        await seed();

        expect(await Post.query().whereBelongsTo([]).count()).toBe(0);
        expect(titles(await Post.where("title", "Draft").orWhereBelongsTo([]).get())).toEqual(["Draft"]);
        expect(
            titles(
                await Post.where("title", "Draft")
                    .orWhereBelongsTo(await User.where("name", "Nobody").get())
                    .get()
            )
        ).toEqual(["Draft"]);
    });

    it("refusals name the method called, the or forms included", async () => {
        await seed();

        const chris = () => User.where("name", "Chris");

        await expect(
            chris()
                .orWhereIn("votes", null as never)
                .get()
        ).rejects.toThrow(/^orWhereIn\(\) takes a list or a query for \[votes\]/);
        await expect(
            chris()
                .orWhereNotIn("votes", undefined as never)
                .get()
        ).rejects.toThrow(/^orWhereNotIn\(\) takes a list or a query/);
        await expect(
            chris()
                .orWhereIn("votes", [10, null as never])
                .get()
        ).rejects.toThrow(/^orWhereIn\(\) got null or undefined in the list/);
        await expect(
            chris()
                .orWhereNotIn("votes", [null as never])
                .get()
        ).rejects.toThrow(/^orWhereNotIn\(\) got null or undefined in the list/);
        await expect(
            chris()
                .orWhereIntegerInRaw("id", null as never)
                .get()
        ).rejects.toThrow(/^orWhereIntegerInRaw\(\) takes a list for \[id\]/);
        await expect(
            chris()
                .orWhereIntegerNotInRaw("id", null as never)
                .get()
        ).rejects.toThrow(/^orWhereIntegerNotInRaw\(\) takes a list/);
        await expect(
            chris()
                .orWhere("votes", undefined as never)
                .get()
        ).rejects.toThrow(/^orWhere\(\) got undefined for \[votes\]/);
        await expect(
            chris()
                .orWhere("votes", ">", null as never)
                .get()
        ).rejects.toThrow(/^orWhere\(\) compares \[votes\] > null/);
        await expect(
            chris()
                .orWhere("votes", [1] as never)
                .get()
        ).rejects.toThrow(/^orWhere\(\) got a list for \[votes\]. Use orWhereIn/);
        await expect(
            chris()
                .orWhere("votes", "nope" as never, 1)
                .get()
        ).rejects.toThrow("Unknown operator [nope] in orWhere().");
        await expect(
            chris()
                .orWhere({ votes: undefined } as never)
                .get()
        ).rejects.toThrow(/^orWhere\(\) got undefined/);
        await expect(
            chris()
                .orWhereNot("votes", undefined as never)
                .get()
        ).rejects.toThrow(/^orWhereNot\(\) got undefined/);
        await expect(
            chris()
                .whereNot("votes", undefined as never)
                .get()
        ).rejects.toThrow(/^whereNot\(\) got undefined/);
        await expect(chris().orWhereAny(["votes"], "=", undefined).get()).rejects.toThrow(/^orWhereAny\(\) got undefined/);
        await expect(chris().orWhereAll(["votes"], "=", undefined).get()).rejects.toThrow(/^orWhereAll\(\) got undefined/);
        await expect(chris().orWhereNone(["votes"], "=", undefined).get()).rejects.toThrow(/^orWhereNone\(\) got undefined/);
        await expect(chris().orWhereRelation("posts", "votes", undefined).get()).rejects.toThrow(/^orWhereRelation\(\) got undefined/);
        await expect(chris().whereDoesntHaveRelation("posts", "votes", undefined).get()).rejects.toThrow(
            /^whereDoesntHaveRelation\(\) got undefined/
        );
        await expect(
            chris()
                .orWhereJsonContainsKey("settings" as never)
                .get()
        ).rejects.toThrow(/^orWhereJsonContainsKey\(\) needs a path/);
        await expect(
            chris()
                .whereJsonDoesntContainKey("settings" as never)
                .get()
        ).rejects.toThrow(/^whereJsonDoesntContainKey\(\) needs a path/);
        await expect(
            chris()
                .orWhereJsonDoesntContainKey("settings" as never)
                .get()
        ).rejects.toThrow(/^orWhereJsonDoesntContainKey\(\) needs a path/);
        await expect(chris().firstWhere("votes", undefined as never)).rejects.toThrow(/^firstWhere\(\) got undefined/);
    });

    it("orWhereBelongsTo refuses a model the query has no belongsTo relation to", async () => {
        const video = await Video.create({ title: "Intro" });

        expect(() => Post.where("votes", 5).orWhereBelongsTo(video)).toThrow("Post has no belongsTo relation to Video; name it.");
    });
});

describe("whereDoesntHaveRelation", () => {
    it("keeps the rows without a related row that compares, leaving out soft-deleted ones", async () => {
        await seed();

        expect(names(await User.query().whereDoesntHaveRelation("posts", "votes", ">", 5).get())).toEqual(["Bella", "Chris"]);
        expect(names(await User.query().whereDoesntHaveRelation("posts", "title", "Draft").get())).toEqual(["Anna", "Chris"]);
    });
});

describe("existence through a nested path", () => {
    /**
     * Anna: post A with the comments "Nice" and "Long", post B with none. Bella: post C with none. Chris: no posts.
     * Dave: post D with the comment "Nice". Anna and Bella live in the United Kingdom, Chris and Dave in Ireland.
     */
    async function nested() {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const ie = await Country.create({ name: "Ireland", code: "IE" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: gb.id });
        await User.create({ name: "Chris", email: "chris@example.com", country_id: ie.id });
        const dave = await User.create({ name: "Dave", email: "dave@example.com", country_id: ie.id });
        const a = await Post.create({ user_id: anna.id, title: "A" });
        await Post.create({ user_id: anna.id, title: "B" });
        await Post.create({ user_id: bella.id, title: "C" });
        const d = await Post.create({ user_id: dave.id, title: "D" });
        await a.related("comments").create({ body: "Nice" });
        await a.related("comments").create({ body: "Long" });
        await d.related("comments").create({ body: "Nice" });
    }

    /** The names of the users a query keeps. */
    const kept = async (query: UserQuery) => names(await query.get());

    it("has() applies the operator and count to the last relation, except < 1, which means no such row at all", async () => {
        await nested();
        const has = (operator: string, count: number) => kept(User.query().has("posts.comments", operator as never, count));

        // hand-worked: Anna's posts have 2 and 0 comments, Bella's 0, Dave's 1, Chris has no post
        expect(await has(">=", 1)).toEqual(["Anna", "Dave"]);
        expect(await has(">", 0)).toEqual(["Anna", "Dave"]);
        expect(await has(">=", 2)).toEqual(["Anna"]);
        expect(await has(">", 1)).toEqual(["Anna"]);
        expect(await has("=", 1)).toEqual(["Dave"]);
        expect(await has("=", 0)).toEqual(["Anna", "Bella"]);
        expect(await has("<=", 0)).toEqual(["Anna", "Bella"]);
        expect(await has("<=", 1)).toEqual(["Anna", "Bella", "Dave"]);
        expect(await has("<", 2)).toEqual(["Anna", "Bella", "Dave"]);
        expect(await has("!=", 1)).toEqual(["Anna", "Bella"]);
        // no post that has a comment
        expect(await has("<", 1)).toEqual(["Bella", "Chris"]);
        expect(await kept(User.query().has("posts.comments", "<", 1, (q) => q.where("body", "Nice")))).toEqual(["Bella", "Chris"]);
        expect(await kept(User.query().has("posts.comments", "<", 1, (q) => q.where("body", "Long")))).toEqual(["Bella", "Chris", "Dave"]);
        expect((await Country.query().has("users.posts.comments", "<", 1).pluck("name")).all()).toEqual([]);
        expect((await Country.query().has("users.posts", "<", 1).pluck("name")).all()).toEqual([]);
    });

    it("doesntHave, whereDoesntHave, orDoesntHave and orWhereDoesntHave agree with has(path, '<', 1)", async () => {
        await nested();

        expect(await kept(User.query().doesntHave("posts.comments"))).toEqual(["Bella", "Chris"]);
        expect(await kept(User.query().whereDoesntHave("posts.comments", (q) => q.where("body", "Long")))).toEqual(["Bella", "Chris", "Dave"]);
        expect(await kept(User.query().where("name", "Anna").orDoesntHave("posts.comments"))).toEqual(["Anna", "Bella", "Chris"]);
        expect(
            await kept(
                User.query()
                    .where("name", "Anna")
                    .orWhereDoesntHave("posts.comments", (q) => q.where("body", "Nice"))
            )
        ).toEqual(["Anna", "Bella", "Chris"]);
        expect(await kept(User.query().where("name", "Dave").orHas("posts.comments", "<", 1))).toEqual(["Bella", "Chris", "Dave"]);
        expect(await kept(User.query().has("posts.comments", "<", 1))).toEqual(await kept(User.query().doesntHave("posts.comments")));
    });
});

describe("the current time", () => {
    it("whereFuture, wherePast and whereToday compare a datetime with now, leaving out null", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const now = Date.now();
        const startOfToday = new Date(now);
        startOfToday.setUTCHours(0, 0, 0, 0);

        await DatedPost.create({ user_id: anna.id, title: "Yesterday", published_at: new Date(now - 86_400_000) });
        await DatedPost.create({ user_id: anna.id, title: "Tomorrow", published_at: new Date(now + 86_400_000) });
        await DatedPost.create({ user_id: anna.id, title: "This morning", published_at: startOfToday });
        await DatedPost.create({ user_id: anna.id, title: "Draft" });

        expect(titles(await DatedPost.query().whereFuture("published_at").get())).toEqual(["Tomorrow"]);
        expect(titles(await DatedPost.query().wherePast("published_at").get())).toEqual(["This morning", "Yesterday"]);
        expect(titles(await DatedPost.query().whereToday("published_at").get())).toEqual(["This morning"]);
    });

    it("wherePast and whereFuture compare a date column with now: a day that began is past, on every database", async () => {
        const day = (offset: number) => new Date(Date.now() + offset * 86_400_000).toISOString().slice(0, 10);

        await User.create({ name: "Anna", email: "anna@example.com", born_on: day(-1) });
        await User.create({ name: "Bella", email: "bella@example.com", born_on: day(0) });
        await User.create({ name: "Chris", email: "chris@example.com", born_on: day(1) });
        await User.create({ name: "Dora", email: "dora@example.com" });

        expect(names(await User.query().wherePast("born_on").get())).toEqual(["Anna", "Bella"]);
        expect(names(await User.query().whereFuture("born_on").get())).toEqual(["Chris"]);
    });

    it("whereFuture with several columns needs each of them in the future", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await DatedPost.create({ user_id: anna.id, title: "Tomorrow", published_at: new Date(Date.now() + 86_400_000) });

        expect(await DatedPost.query().whereFuture("published_at").count()).toBe(1);
        expect(await DatedPost.query().whereFuture(["published_at", "created_at"]).count()).toBe(0);
    });
});

describe("between columns", () => {
    /**
     * Light (2, within 1 to 5), Heavy (9, over 1 to 5), Exact (5, within 5 to 5) and Open (3, from 1 with no upper limit).
     */
    async function parcels() {
        await Parcel.create({ name: "Light", weight: 2, min_weight: 1, max_weight: 5 });
        await Parcel.create({ name: "Heavy", weight: 9, min_weight: 1, max_weight: 5 });
        await Parcel.create({ name: "Exact", weight: 5, min_weight: 5, max_weight: 5 });
        await Parcel.create({ name: "Open", weight: 3, min_weight: 1, max_weight: null });
    }

    it("whereBetweenColumns keeps the rows within their own limits, the limits included", async () => {
        await parcels();

        expect(names(await Parcel.query().whereBetweenColumns("weight", ["min_weight", "max_weight"]).get())).toEqual(["Exact", "Light"]);
    });

    it("whereNotBetweenColumns keeps the rows outside their limits; a null limit is neither", async () => {
        await parcels();

        expect(names(await Parcel.query().whereNotBetweenColumns("weight", ["min_weight", "max_weight"]).get())).toEqual(["Heavy"]);
    });

    it("whereValueBetween keeps the rows whose limits hold the value", async () => {
        await parcels();

        expect(names(await Parcel.query().whereValueBetween(5, ["min_weight", "max_weight"]).get())).toEqual(["Exact", "Heavy", "Light"]);
        expect(names(await Parcel.query().whereValueBetween(1, ["min_weight", "max_weight"]).get())).toEqual(["Heavy", "Light"]);
    });
});

describe("full-text search", () => {
    /**
     * Three articles: two about gardening, one about cooking.
     */
    async function articles() {
        await Article.create({ title: "Gardening in London", body: "Roses and tulips" });
        await Article.create({ title: "Cooking at home", body: "Bread and soup" });
        await Article.create({ title: "Winter gardening", body: "Frost and snow" });
    }

    it.runIf(dialect === "postgres" || dialect === "mysql")("whereFullText finds the rows with the word", async () => {
        await articles();

        expect(titles(await Article.query().whereFullText("title", "gardening").get())).toEqual(["Gardening in London", "Winter gardening"]);
        expect(titles(await Article.query().whereFullText(["title", "body"], "tulips").get())).toEqual(["Gardening in London"]);
        expect(await Article.query().whereFullText("title", "fishing").count()).toBe(0);
    });

    it.runIf(dialect === "postgres" || dialect === "mysql")("whereFullText on several columns finds a row whose other column is null", async () => {
        await articles();
        await Article.create({ title: "Spring planting", body: null });

        expect(titles(await Article.query().whereFullText(["title", "body"], "planting").get())).toEqual(["Spring planting"]);
        expect(titles(await Article.query().whereFullText(["title", "body"], "frost").get())).toEqual(["Winter gardening"]);
    });

    it.runIf(dialect === "postgres" || dialect === "mysql")("orWhereFullText adds the rows with the word", async () => {
        await articles();

        expect(titles(await Article.where("title", "Cooking at home").orWhereFullText("title", "winter").get())).toEqual([
            "Cooking at home",
            "Winter gardening"
        ]);
    });

    it.runIf(dialect === "mssql" || dialect === "sqlite")(
        "whereFullText and orWhereFullText are refused where the database has no full-text search",
        async () => {
            await articles();

            await expect(Article.query().whereFullText("title", "gardening").get()).rejects.toThrow(`whereFullText() isn't supported on ${dialect}.`);
            await expect(Article.where("title", "Cooking at home").orWhereFullText("title", "winter").get()).rejects.toThrow(
                `orWhereFullText() isn't supported on ${dialect}.`
            );
        }
    );

    it.runIf(dialect === "postgres")("refuses MySQL's modes on Postgres rather than search another way", async () => {
        await articles();

        await expect(Article.query().whereFullText("title", "+winter", { mode: "boolean" }).get()).rejects.toThrow(
            'whereFullText() has no mode "boolean" on Postgres, whose modes are "plain" (the default), "phrase" and "websearch".'
        );
        await expect(Article.where("title", "Cooking at home").orWhereFullText("title", "winter", { mode: "natural" }).get()).rejects.toThrow(
            'orWhereFullText() has no mode "natural" on Postgres'
        );
        expect(titles(await Article.query().whereFullText("title", "winter -cooking", { mode: "websearch", language: "simple" }).get())).toEqual([
            "Winter gardening"
        ]);
    });

    it.runIf(dialect === "mysql")("refuses Postgres's modes and a language on MySQL rather than search another way", async () => {
        await articles();

        for (const mode of ["websearch", "phrase", "plain"] as const) {
            await expect(Article.query().whereFullText("title", "winter", { mode }).get()).rejects.toThrow(
                `whereFullText() has no mode "${mode}" on MySQL, whose modes are "natural" (the default) and "boolean".`
            );
        }

        await expect(Article.where("title", "Cooking at home").orWhereFullText("title", "winter", { language: "english" }).get()).rejects.toThrow(
            "orWhereFullText() has no language option on MySQL"
        );
        expect(titles(await Article.query().whereFullText("title", "+winter", { mode: "boolean" }).get())).toEqual(["Winter gardening"]);
        expect(titles(await Article.query().whereFullText("title", "winter", { mode: "natural" }).get())).toEqual(["Winter gardening"]);
    });
});

describe("morph conditions", () => {
    it("whereHasMorph keeps the rows whose target is of a listed type and matches the closure", async () => {
        await seedComments();

        const onA = Comment.query().whereHasMorph("commentable", [Post], (q) => q.where("title", "A"));
        expect(bodies(await onA.get())).toEqual(["on A"]);

        const intro = Comment.query().whereHasMorph("commentable", [Post, Video], (q) => q.where("title", "Intro"));
        expect(bodies(await intro.get())).toEqual(["on the video"]);

        expect(bodies(await Comment.query().whereHasMorph("commentable", ["video"]).get())).toEqual(["on the video"]);
    });

    it("whereHasMorph needs the target to exist, its soft deletes applied", async () => {
        await seedComments();

        expect(bodies(await Comment.query().whereHasMorph("commentable", [Post]).get())).toEqual(["on A", "on C"]);
        expect(bodies(await Comment.query().whereHasMorph("commentable", [User]).get())).toEqual(["on Anna"]);
    });

    it("whereHasMorph keeps an OR in its closure inside the target's rows", async () => {
        await seedComments();

        const onA = Comment.query().whereHasMorph("commentable", [Post], (q) => q.where("title", "X").orWhere("title", "A"));
        expect(bodies(await onA.get())).toEqual(["on A"]);

        const onVideo = Comment.query().whereHasMorph("commentable", [Post, Video], (q) => q.where("title", "X").orWhere("title", "Intro"));
        expect(bodies(await onVideo.get())).toEqual(["on the video"]);
    });

    it("whereHasMorph on a target of the query's own table reads the target's rows, not the outer row", async () => {
        const first = await Note.create({ body: "First" });
        await Note.create({ body: "On First", notable_type: "Note", notable_id: first.id });
        await Note.create({ body: "On nothing", notable_type: "Note", notable_id: 9999 });

        const onFirst = Note.query().whereHasMorph("notable", [Note], (q) => q.where(q.qualifyColumn("body"), "First"));
        expect(bodies(await onFirst.get())).toEqual(["On First"]);
        expect(await Note.query().whereDoesntHaveMorph("notable", [Note]).count()).toBe(1);
    });

    it("whereHasMorph with no types keeps no row", async () => {
        await seedComments();

        expect(await Comment.query().whereHasMorph("commentable", []).count()).toBe(0);
    });

    it("orWhereHasMorph adds the rows whose target matches", async () => {
        await seedComments();

        expect(bodies(await Comment.where("body", "on C").orWhereHasMorph("commentable", [Video]).get())).toEqual(["on C", "on the video"]);

        const onA = Comment.where("body", "on Anna").orWhereHasMorph("commentable", [Post], (q) => q.where("title", "A"));
        expect(bodies(await onA.get())).toEqual(["on A", "on Anna"]);

        const onAOr = Comment.where("body", "on Anna").orWhereHasMorph("commentable", [Post], (q) => q.where("title", "X").orWhere("title", "A"));
        expect(bodies(await onAOr.get())).toEqual(["on A", "on Anna"]);
    });

    it("whereDoesntHaveMorph keeps only the rows of the listed types whose target doesn't match", async () => {
        await seedComments();

        const notOnA = Comment.query().whereDoesntHaveMorph("commentable", [Post], (q) => q.where("title", "A"));
        expect(bodies(await notOnA.get())).toEqual(["on C", "on a deleted post"]);

        const notIntroOrA = Comment.query().whereDoesntHaveMorph("commentable", [Post, Video], (q) =>
            q.where("title", "Intro").orWhere("title", "A")
        );
        expect(bodies(await notIntroOrA.get())).toEqual(["on C", "on a deleted post"]);

        const usersGone = Comment.query().whereDoesntHaveMorph("commentable", [User]);
        expect(bodies(await usersGone.get())).toEqual(["on Dora"]);
    });

    it("whereDoesntHaveMorph keeps the rows of a type whose target doesn't match, or is gone", async () => {
        await seedComments();

        const notOnA = Comment.where("commentable_type", "post").whereDoesntHaveMorph("commentable", [Post], (q) => q.where("title", "A"));
        expect(bodies(await notOnA.get())).toEqual(["on C", "on a deleted post"]);

        const orphans = Comment.where("commentable_type", "post").whereDoesntHaveMorph("commentable", [Post]);
        expect(bodies(await orphans.get())).toEqual(["on a deleted post"]);
    });

    it("whereMorphedTo keeps the rows pointing at a model, a type, or nothing", async () => {
        const { a } = await seedComments();

        expect(bodies(await Comment.query().whereMorphedTo("commentable", a).get())).toEqual(["on A"]);
        expect(bodies(await Comment.query().whereMorphedTo("commentable", Video).get())).toEqual(["on the video"]);
        expect(bodies(await Comment.query().whereMorphedTo("commentable", "user").get())).toEqual(["on Anna", "on Dora"]);
        expect(bodies(await Comment.query().whereMorphedTo("commentable", null).get())).toEqual(["on nothing"]);
        expect(bodies(await Comment.where("body", "on C").whereMorphedTo("commentable", a, "or").get())).toEqual(["on A", "on C"]);
    });

    it("whereNotMorphedTo leaves out the rows pointing at a model or a type", async () => {
        const { a } = await seedComments();

        /** The comments that point at something. */
        const pointing = () => Comment.query().whereNotNull("commentable_type");

        expect(bodies(await pointing().whereNotMorphedTo("commentable", a).get())).toEqual([
            "on Anna",
            "on C",
            "on Dora",
            "on a deleted post",
            "on the video"
        ]);
        expect(bodies(await pointing().whereNotMorphedTo("commentable", Post).get())).toEqual(["on Anna", "on Dora", "on the video"]);
        expect(bodies(await pointing().whereNotMorphedTo("commentable", "video").get())).toEqual([
            "on A",
            "on Anna",
            "on C",
            "on Dora",
            "on a deleted post"
        ]);
    });

    it("whereNotMorphedTo keeps the rows whose type or key is null: they point at nothing", async () => {
        const { a } = await seedComments();
        await Comment.create({ body: "on no post", commentable_type: "post" });

        expect(bodies(await Comment.query().whereNotMorphedTo("commentable", a).get())).toEqual([
            "on Anna",
            "on C",
            "on Dora",
            "on a deleted post",
            "on no post",
            "on nothing",
            "on the video"
        ]);
        expect(bodies(await Comment.query().whereNotMorphedTo("commentable", Post).get())).toEqual([
            "on Anna",
            "on Dora",
            "on nothing",
            "on the video"
        ]);
        expect(bodies(await Comment.query().whereNotMorphedTo("commentable", "video").get())).toEqual([
            "on A",
            "on Anna",
            "on C",
            "on Dora",
            "on a deleted post",
            "on no post",
            "on nothing"
        ]);
    });
});

describe("whereAttachedTo", () => {
    /**
     * Anna is an admin, Bella an editor, Chris has no role, and Dora, an admin, is soft-deleted.
     */
    async function attached() {
        const { anna, bella, dora } = await seed();
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });

        await anna.related("roles").attach(admin);
        await bella.related("roles").attach(editor);
        await dora.related("roles").attach(admin);

        return { admin, editor };
    }

    it("keeps the rows linked to a model, or to any of several, leaving out soft-deleted ones", async () => {
        const { admin, editor } = await attached();

        expect(names(await User.query().whereAttachedTo(admin).get())).toEqual(["Anna"]);
        expect(names(await User.query().whereAttachedTo([admin, editor]).get())).toEqual(["Anna", "Bella"]);
        expect(
            names(
                await User.query()
                    .whereAttachedTo(await Role.query().get(), "roles")
                    .get()
            )
        ).toEqual(["Anna", "Bella"]);
    });

    it("works through a morphToMany", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const tagged = await Post.create({ user_id: anna.id, title: "Tagged" });
        await Post.create({ user_id: anna.id, title: "Plain" });
        const news = await Tag.create({ name: "news" });
        await tagged.related("tags").attach(news.id);

        expect(titles(await Post.query().whereAttachedTo(news).get())).toEqual(["Tagged"]);
    });

    it("refuses a model the query has no relation to", async () => {
        const news = await Tag.create({ name: "news" });

        expect(() => User.query().whereAttachedTo(news)).toThrow("User has no belongsToMany / morphToMany / morphedByMany relation to Tag; name it.");
    });

    it("with an empty list matches no row, as whereIn([]) does", async () => {
        await attached();

        expect(await User.query().whereAttachedTo([], "roles").count()).toBe(0);
        expect(
            await User.query()
                .whereAttachedTo(await Role.where("name", "owner").get(), "roles")
                .count()
        ).toBe(0);
    });
});

describe("whereExpression", () => {
    it("adds a condition built on the expression builder, joined with and or or", async () => {
        await seed();

        expect(
            titles(
                await Post.query()
                    .whereExpression((eb) => eb("votes", ">", 5))
                    .get()
            )
        ).toEqual(["Hello", "Old"]);
        expect(
            titles(
                await Post.where("title", "Draft")
                    .whereExpression((eb) => eb("votes", ">", 5), "or")
                    .get()
            )
        ).toEqual(["Draft", "Hello", "Old"]);
        expect(
            names(
                await User.where("name", "Chris")
                    .whereExpression((eb) => eb("votes", ">", 50), "or")
                    .get()
            )
        ).toEqual(["Chris"]);
    });
});

describe("selects and joins", () => {
    it("selectExpression adds a selection to the model's columns, or to the ones selected", async () => {
        await seed();

        const scored = (await Post.query()
            .selectExpression((eb) => eb.ref("votes").as("score"))
            .orderBy("id")
            .plain()
            .get()) as unknown as { title: string; score: number }[];
        expect(scored.map((r) => [r.title, r.score])).toEqual([
            ["Hello", 7],
            ["Again", 5],
            ["Draft", 1],
            ["Old", 50]
        ]);

        const doubled = (await Post.query()
            .select("title")
            .selectExpression(() => sql<number>`votes * 2`.as("doubled"))
            .orderBy("id")
            .plain()
            .get()) as unknown as { title: string; doubled: number }[];
        expect(doubled).toEqual([
            { title: "Hello", doubled: 14 },
            { title: "Again", doubled: 10 },
            { title: "Draft", doubled: 2 },
            { title: "Old", doubled: 100 }
        ]);
    });

    it("rightJoin keeps every row of the joined table, a user with no post included", async () => {
        await seed();

        const rows = await Post.query()
            .rightJoin("users", "users.id", "=", "posts.user_id")
            .select("users.name", "posts.title")
            .orderBy("users.name")
            .orderBy("posts.title")
            .plain()
            .get();

        expect(rows).toEqual([
            { name: "Anna", title: "Again" },
            { name: "Anna", title: "Hello" },
            { name: "Bella", title: "Draft" },
            { name: "Chris", title: null },
            { name: "Dora", title: "Old" }
        ]);
    });

    it("crossJoin pairs every row with every row of the other table", async () => {
        await seed();

        expect(await Post.query().crossJoin("countries").count()).toBe(8);
    });

    it("orOn joins the rows that match either condition", async () => {
        await seed();

        const rows = await Post.query()
            .join("users", (j) => j.on("users.id", "=", "posts.user_id").orOn("users.votes", "=", "posts.votes"))
            .select("posts.title", "users.name")
            .orderBy("posts.title")
            .orderBy("users.name")
            .plain()
            .get();

        expect(rows).toEqual([
            { title: "Again", name: "Anna" },
            { title: "Again", name: "Bella" },
            { title: "Draft", name: "Bella" },
            { title: "Hello", name: "Anna" },
            { title: "Old", name: "Dora" }
        ]);
    });

    it("havingBetween keeps the groups whose value lies between two values", async () => {
        const { anna, bella } = await seed();

        const twoOrThree = await Post.query()
            .select("user_id")
            .groupBy("user_id")
            .havingBetween(sql`count(*)`, [2, 3])
            .plain()
            .get();
        expect(twoOrThree.map((r) => r.user_id)).toEqual([anna.id]);

        const firstTwo = await Post.query()
            .select("user_id")
            .groupBy("user_id")
            .havingBetween("user_id", [anna.id, bella.id])
            .orderBy("user_id")
            .plain()
            .get();
        expect(firstTwo.map((r) => r.user_id)).toEqual([anna.id, bella.id]);
    });
});
