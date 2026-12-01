import { describe, expect, it } from "vitest";
import { Collection, RelationNotFoundException } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Comment, Order, Post, Tag, User, Video } from "#tests/support/models";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Relation aggregates and polymorphic relations loaded onto models you already have: loadMin, loadMax, loadAvg, loadSum
 * and loadExists, on one model and on a collection (one query of the models' keys), and loadMorph and loadMorphCount
 * (per target class of a morphTo relation).
 */

/**
 * Anna with posts of 2 and 3 votes (one published) and orders of 12.30 (January) and 2.05 (February); Bella with a post
 * of 4 votes; Chris with nothing.
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    const chris = await User.create({ name: "Chris", email: "chris@example.com" });

    await Post.create({ user_id: anna.id, title: "One", votes: 2, published_at: new Date("2026-01-01T00:00:00.000Z") });
    await Post.create({ user_id: anna.id, title: "Two", votes: 3 });
    await Post.create({ user_id: bella.id, title: "Three", votes: 4 });
    await Order.create({ user_id: anna.id, total: "12.30", created_at: new Date("2026-01-10T09:00:00.000Z") });
    await Order.create({ user_id: anna.id, total: "2.05", created_at: new Date("2026-02-10T09:00:00.000Z") });

    return { anna, bella, chris };
}

/**
 * Anna's post "One" with two comments, the video "Clip" (tagged "news") with one, and a comment on nothing; the
 * comments read back with what they're on, in order.
 */
async function comments() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const post = await Post.create({ user_id: anna.id, title: "One" });
    const clip = await Video.create({ title: "Clip" });
    const news = await Tag.create({ name: "news" });
    await clip.related("tags").attach(news.id);

    await Comment.create({ body: "On the post", commentable_type: "post", commentable_id: post.id });
    await Comment.create({ body: "On the clip", commentable_type: "video", commentable_id: clip.id });
    await Comment.create({ body: "On the post again", commentable_type: "post", commentable_id: post.id });
    await Comment.create({ body: "On nothing" });

    const loaded = await Comment.with("commentable").orderBy("id").get();

    return { anna, post, clip, loaded, onPost: loaded[0]!, onClip: loaded[1]!, onNothing: loaded[3]! };
}

/**
 * The model a comment is on.
 */
function target(comment: Comment): Post | Video {
    return comment.getRelation("commentable") as Post | Video;
}

describe("loadMin() and loadMax() on a model", () => {
    it("load the smallest and largest value of a relation's column in one query of the model's key", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        const withMin = await expectSql(
            () => user.loadMin("posts", "votes"),
            `select "users"."id", (select min("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_min_votes" from "users" where "users"."id" in (${anna.id})`
        );
        const withMax = await expectSql(
            () => withMin.loadMax("posts", "votes"),
            `select "users"."id", (select max("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_max_votes" from "users" where "users"."id" in (${anna.id})`
        );

        expect(withMax).toBe(user);
        expect(withMax.getAttribute("posts_min_votes")).toBe(2);
        expect(withMax.getAttribute("posts_max_votes")).toBe(3);
    });

    it("read a decimal column's value as its text at its scale, on every database", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        const withMin = await expectSql(() => user.loadMin("orders", "total"), {
            all: `select "users"."id", (select min("orders"."total") from "orders" where "orders"."user_id" = "users"."id") as "orders_min_total" from "users" where "users"."id" in (${anna.id})`,
            mssql: `select "users"."id", (select convert(nvarchar(100), min("orders"."total"), 3) from "orders" where "orders"."user_id" = "users"."id") as "orders_min_total" from "users" where "users"."id" in (${anna.id})`
        });
        const withMax = await withMin.loadMax("orders", "total");

        expect(withMax.getAttribute("orders_min_total")).toBe("2.05");
        expect(withMax.getAttribute("orders_max_total")).toBe("12.30");
    });

    it("read a time column's value as a Date", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        const withMin = await user.loadMin("orders", "created_at");
        const withMax = await withMin.loadMax("orders", "created_at");

        expect(withMax.getAttribute("orders_min_created_at")).toEqual(new Date("2026-01-10T09:00:00.000Z"));
        expect(withMax.getAttribute("orders_max_created_at")).toEqual(new Date("2026-02-10T09:00:00.000Z"));
    });

    it("load null when there are no related rows", async () => {
        const { chris } = await seed();
        const user = await User.findOrFail(chris.id);

        const withMin = await user.loadMin("posts", "votes");
        const withMax = await withMin.loadMax("orders", "total");

        expect(withMax.getAttribute("posts_min_votes")).toBeNull();
        expect(withMax.getAttribute("orders_max_total")).toBeNull();
    });

    it("keep the relation definition's own conditions", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        const loaded = await user.loadMax("publishedPosts", "votes");

        expect(loaded.getAttribute("publishedPosts_max_votes")).toBe(2);
    });

    it("the loaded value is in the output, isn't a change, and a second load reads it again", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        const loaded = await user.loadMax("posts", "votes");

        expect(loaded.isDirty()).toBe(false);
        expect(loaded.toArray().posts_max_votes).toBe(3);

        await Post.create({ user_id: anna.id, title: "Four", votes: 9 });
        await loaded.loadMax("posts", "votes");

        expect(loaded.getAttribute("posts_max_votes")).toBe(9);
        expect(loaded.isDirty()).toBe(false);
    });
});

describe("loadAvg() on a model", () => {
    it("loads the average of a relation's column, its fraction kept", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        const loaded = await expectSql(() => user.loadAvg("posts", "votes"), {
            all: `select "users"."id", (select avg("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_avg_votes" from "users" where "users"."id" in (${anna.id})`,
            mysql: `select "users"."id", (select avg(cast("posts"."votes" as double)) from "posts" where "posts"."user_id" = "users"."id") as "posts_avg_votes" from "users" where "users"."id" in (${anna.id})`,
            mssql: `select "users"."id", (select avg(cast("posts"."votes" as float)) from "posts" where "posts"."user_id" = "users"."id") as "posts_avg_votes" from "users" where "users"."id" in (${anna.id})`
        });

        expect(loaded).toBe(user);
        // the database's own value: a number, or its decimal text (Postgres, MySQL)
        expect(Number(loaded.getAttribute("posts_avg_votes"))).toBe(2.5);
    });

    it("averages a decimal column", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        const loaded = await user.loadAvg("orders", "total");

        expect(Number(loaded.getAttribute("orders_avg_total"))).toBeCloseTo(7.175, 6);
    });

    it("loads null when there are no related rows", async () => {
        const { chris } = await seed();
        const user = await User.findOrFail(chris.id);

        const loaded = await user.loadAvg("posts", "votes");

        expect(loaded.getAttribute("posts_avg_votes")).toBeNull();
    });
});

describe("loadExists() on a model", () => {
    it("loads whether the model has related rows, as true or false on every database", async () => {
        const { anna, chris } = await seed();
        const user = await User.findOrFail(anna.id);
        const other = await User.findOrFail(chris.id);

        const loaded = await expectSql(() => user.loadExists("posts"), {
            all: `select "users"."id", exists (select 1 from "posts" where "posts"."user_id" = "users"."id") as "posts_exists" from "users" where "users"."id" in (${anna.id})`,
            mssql: `select "users"."id", case when exists (select 1 from "posts" where "posts"."user_id" = "users"."id") then 1 else 0 end as "posts_exists" from "users" where "users"."id" in (${anna.id})`
        });
        const none = await other.loadExists("posts");

        expect(loaded).toBe(user);
        expect(loaded.getAttribute("posts_exists")).toBe(true);
        expect(none.getAttribute("posts_exists")).toBe(false);
        expect(loaded.isDirty()).toBe(false);
    });

    it("loads several relations in one query", async () => {
        const { bella } = await seed();
        const user = await User.findOrFail(bella.id);

        const { result, statements } = await sqlOf(() => user.loadExists("posts", "orders"));

        expect(statements).toHaveLength(1);
        expect(result.getAttribute("posts_exists")).toBe(true);
        expect(result.getAttribute("orders_exists")).toBe(false);
    });

    it("keeps the relation definition's own conditions", async () => {
        const { bella } = await seed();
        const user = await User.findOrFail(bella.id);

        const loaded = await user.loadExists("posts", "publishedPosts");

        expect(loaded.getAttribute("posts_exists")).toBe(true);
        expect(loaded.getAttribute("publishedPosts_exists")).toBe(false);
    });

    it("reads a soft-deleted model by its key, without the model's global scopes", async () => {
        const { bella } = await seed();
        const user = await User.findOrFail(bella.id);
        await user.delete();

        const loaded = await expectSql(() => user.loadExists("posts"), {
            all: `select "users"."id", exists (select 1 from "posts" where "posts"."user_id" = "users"."id") as "posts_exists" from "users" where "users"."id" in (${bella.id})`,
            mssql: `select "users"."id", case when exists (select 1 from "posts" where "posts"."user_id" = "users"."id") then 1 else 0 end as "posts_exists" from "users" where "users"."id" in (${bella.id})`
        });

        expect(loaded.getAttribute("posts_exists")).toBe(true);
    });
});

describe("loading aggregates: errors", () => {
    it("a relation the model doesn't declare throws", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        await expect(user.loadMax("nope" as never, "votes")).rejects.toThrow(RelationNotFoundException);
        await expect(user.loadExists("nope" as never)).rejects.toThrow("Call to undefined relationship [nope] on model [User].");
    });

    it("a model read without its key throws, naming the key to add", async () => {
        await seed();
        const partial = await User.query().select("name").orderBy("name").firstOrFail();

        await expect(partial.loadMin("posts", "votes")).rejects.toThrow(
            "Loading [posts] matches the rows by users.id, which the select left out: add id to it."
        );
    });
});

describe("loadMin(), loadMax(), loadAvg() and loadExists() on a collection", () => {
    it("load onto every model in one query of their keys", async () => {
        const { anna, bella, chris } = await seed();
        const users = await User.query().orderBy("id").get();

        const withMin = await expectSql(
            () => users.loadMin("posts", "votes"),
            `select "users"."id", (select min("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_min_votes" from "users" where "users"."id" in (${anna.id}, ${bella.id}, ${chris.id})`
        );
        const withMax = await withMin.loadMax("posts", "votes");
        const withAvg = await withMax.loadAvg("posts", "votes");
        const loaded = await withAvg.loadExists("posts", "orders");

        expect(loaded).toBe(users);
        expect(loaded.map((user) => user.getAttribute("posts_min_votes"))).toEqual([2, 4, null]);
        expect(loaded.map((user) => user.getAttribute("posts_max_votes"))).toEqual([3, 4, null]);
        expect(loaded.map((user) => (user.getAttribute("posts_avg_votes") === null ? null : Number(user.getAttribute("posts_avg_votes"))))).toEqual([
            2.5,
            4,
            null
        ]);
        expect(loaded.map((user) => [user.getAttribute("posts_exists"), user.getAttribute("orders_exists")])).toEqual([
            [true, true],
            [true, false],
            [false, false]
        ]);
    });

    it("loadSum loads the total of a relation's column onto every model, 0 or null where there are no related rows", async () => {
        await seed();
        const users = await User.query().orderBy("id").get();

        const loaded = await users.loadSum("posts", "votes");

        expect(loaded).toBe(users);
        expect(loaded.map((user) => (user.getAttribute("posts_sum_votes") === null ? null : Number(user.getAttribute("posts_sum_votes"))))).toEqual([
            5,
            4,
            null
        ]);
    });

    it("an empty collection sends no query", async () => {
        const empty = Collection.make<User>();

        const { result, statements } = await sqlOf(async () => {
            await empty.loadMin("posts", "votes");
            await empty.loadMax("posts", "votes");
            await empty.loadAvg("posts", "votes");

            return empty.loadExists("posts");
        });

        expect(statements).toEqual([]);
        expect(result).toBe(empty);
    });

    it("a row that is in the collection twice is read once, and both models get the value", async () => {
        const { anna } = await seed();
        const first = await User.findOrFail(anna.id);
        const second = await User.findOrFail(anna.id);

        const loaded = await expectSql(
            () => Collection.make([first, second, first]).loadMax("posts", "votes"),
            `select "users"."id", (select max("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_max_votes" from "users" where "users"."id" in (${anna.id})`
        );

        expect(loaded.map((user) => user.getAttribute("posts_max_votes"))).toEqual([3, 3, 3]);
        expect(loaded[1]).toBe(second);
    });

    it("models of two classes get one query per class", async () => {
        const { anna } = await seed();
        const clip = await Video.create({ title: "Clip" });
        await Comment.create({ body: "Nice", commentable_type: "video", commentable_id: clip.id, user_id: null });
        const user = await User.findOrFail(anna.id);
        const video = await Video.findOrFail(clip.id);

        const { statements } = await sqlOf(() => Collection.make<User | Video>([user, video]).loadExists("comments" as never));

        expect(statements).toHaveLength(2);
        expect((user as unknown as { comments_exists: boolean }).comments_exists).toBe(false);
        expect((video as unknown as { comments_exists: boolean }).comments_exists).toBe(true);
    });
});

describe("loadMorph() on a model", () => {
    it("loads relations onto the target of a morphTo relation, by the target's alias", async () => {
        const { onPost, post } = await comments();

        const loaded = await expectSql(
            () => onPost.loadMorph("commentable", { post: ["author"], video: ["tags"] }),
            `select "users".* from "users" where "users"."id" in (${post.user_id}) and "users"."deleted_at" is null`
        );

        expect(loaded).toBe(onPost);
        expect(target(onPost).relationLoaded("author")).toBe(true);
        expect((target(onPost).getRelation("author") as User).name).toBe("Anna");
    });

    it("takes the target's class name in place of its alias", async () => {
        const { onClip } = await comments();

        await onClip.loadMorph("commentable", { Video: ["tags"] });

        expect((target(onClip).getRelation("tags") as Tag[]).map((tag) => tag.name)).toEqual(["news"]);
    });

    it("loads several and nested relations for one type", async () => {
        const { onPost } = await comments();

        await onPost.loadMorph("commentable", { post: ["author.posts", "comments"] });

        const post = target(onPost) as Post;

        expect((post.getRelation("comments") as Comment[]).length).toBe(2);
        expect(post.relationLoaded("author.posts")).toBe(true);
    });

    it("sends no query when the target's type isn't in the map, or there is no target", async () => {
        const { onClip, onNothing } = await comments();

        const { statements } = await sqlOf(async () => {
            await onClip.loadMorph("commentable", { post: ["author"] });
            await onNothing.loadMorph("commentable", { post: ["author"], video: ["tags"] });
        });

        expect(statements).toEqual([]);
        expect(target(onClip).relationLoaded("tags")).toBe(false);
        expect(onNothing.getRelation("commentable")).toBeNull();
    });

    it("loads the morphTo relation first when it isn't loaded, then its target's relations", async () => {
        await comments();
        const comment = await Comment.query().orderBy("id").firstOrFail();

        const { statements } = await sqlOf(() => comment.loadMorph("commentable", { post: ["author"] }));

        expect(statements).toHaveLength(2);
        expect(comment.relationLoaded("commentable")).toBe(true);
        expect((target(comment).getRelation("author") as User).name).toBe("Anna");
    });
});

describe("loadMorphCount() on a model", () => {
    it("counts relations onto the target of a morphTo relation", async () => {
        const { onPost, post } = await comments();

        const loaded = await expectSql(
            () => onPost.loadMorphCount("commentable", { post: ["comments"] }),
            `select "posts"."id", (select count(*) from "comments" where "comments"."commentable_id" = "posts"."id" and "comments"."commentable_type" = ?) as "comments_count" from "posts" where "posts"."id" in (${post.id})`
        );

        expect(loaded).toBe(onPost);
        expect((target(onPost) as Post & { comments_count: number }).comments_count).toBe(2);
    });

    it("counts several relations of one type, by alias or class name", async () => {
        const { onClip } = await comments();

        const { statements } = await sqlOf(() => onClip.loadMorphCount("commentable", { Video: ["comments", "tags"] }));

        const clip = target(onClip) as Video & { comments_count: number; tags_count: number };

        expect(statements).toHaveLength(1);
        expect([clip.comments_count, clip.tags_count]).toEqual([1, 1]);
    });

    it("sends no query when the target's type isn't in the map, or there is no target", async () => {
        const { onClip, onNothing } = await comments();

        const { statements } = await sqlOf(async () => {
            await onClip.loadMorphCount("commentable", { post: ["comments"] });
            await onNothing.loadMorphCount("commentable", { post: ["comments"] });
        });

        expect(statements).toEqual([]);
        expect(target(onClip)).not.toHaveProperty("comments_count");
    });

    it("loads the morphTo relation first when it isn't loaded, then counts", async () => {
        await comments();
        const comment = await Comment.query().orderBy("id").firstOrFail();

        await comment.loadMorphCount("commentable", { post: ["comments"] });

        expect(comment.relationLoaded("commentable")).toBe(true);
        expect((target(comment) as Post & { comments_count: number }).comments_count).toBe(2);
    });
});

describe("loadMorph() and loadMorphCount() on a collection", () => {
    it("loadMorph() loads each type's relations in one query per relation, skipping comments on nothing", async () => {
        const { loaded, onPost, onClip } = await comments();

        const { result, statements } = await sqlOf(() => loaded.loadMorph("commentable", { post: ["author"], video: ["tags"] }));

        expect(result).toBe(loaded);
        expect(statements).toHaveLength(2);
        expect(statements[0]).toMatch(/^select "users"\.\* from "users" where "users"\."id" in \(\d+\)/);
        expect(statements[1]).toMatch(/^select "tags"\.\*/);
        expect(target(onPost).relationLoaded("author")).toBe(true);
        expect(target(loaded[2]!).relationLoaded("author")).toBe(true);
        expect(target(onClip).relationLoaded("tags")).toBe(true);
    });

    it("loadMorphCount() counts each type's relations onto its targets", async () => {
        const { loaded, onPost, onClip } = await comments();

        const { statements } = await sqlOf(() => loaded.loadMorphCount("commentable", { post: ["comments"], Video: ["tags"] }));

        expect(statements).toHaveLength(2);
        expect((target(onPost) as Post & { comments_count: number }).comments_count).toBe(2);
        expect((target(onClip) as Video & { tags_count: number }).tags_count).toBe(1);
    });

    it("load the morphTo relation first where it isn't loaded, then the targets' relations and counts", async () => {
        await comments();
        const plain = await Comment.query().orderBy("id").get();
        const counted = await Comment.query().orderBy("id").get();

        await plain.loadMorph("commentable", { post: ["author"], video: ["tags"] });
        await counted.loadMorphCount("commentable", { post: ["comments"] });

        expect(plain.every((comment) => comment.relationLoaded("commentable"))).toBe(true);
        expect(target(plain[0]!).relationLoaded("author")).toBe(true);
        expect(target(plain[1]!).relationLoaded("tags")).toBe(true);
        expect(plain[3]!.getRelation("commentable")).toBeNull();
        expect((target(counted[0]!) as Post & { comments_count: number }).comments_count).toBe(2);
    });

    it("an empty map, or an empty collection, sends no query", async () => {
        const { loaded } = await comments();
        const empty = Collection.make<Comment>();

        const { statements } = await sqlOf(async () => {
            await loaded.loadMorph("commentable", {});
            await loaded.loadMorphCount("commentable", {});
            await empty.loadMorph("commentable", { post: ["author"] });
            await empty.loadMorphCount("commentable", { post: ["comments"] });
        });

        expect(statements).toEqual([]);
    });
});
