import { afterEach, describe, expect, it } from "vitest";
import { ClassMorphViolationException, clearMorphMap, MorphToConstraint, Relation, type MorphTo } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Comment, Country, Image, Post, Profile, Tag, User, Video } from "#tests/support/models";
import { expectSql } from "#tests/support/sql";

useDatabase();

/*
 * The morph map and morphTo's own helpers: Relation.morphMap, enforceMorphMap and requireMorphMap (a model missing from
 * an enforced map can't be stored: ClassMorphViolationException), clearMorphMap, getMorphedModel and getMorphAlias; a morphTo's
 * knownTypes, morphAliasOf and morphClassFor; and the options of a morphTo eager load, morphWithCount and constrain
 * (MorphToConstraint). Each test puts the shared morph map back.
 */

/** A video kept under a type of its own, which the morph map doesn't list. */
class Clip extends Video {
    static override morphClass = "clip";
}

/** A video whose class the morph map doesn't list, stored under its class name. */
class Reel extends Video {}

/** A video the morph map lists, whose older rows hold its class name; no relation points at it. */
class Podcast extends Video {}

afterEach(() => {
    Relation.requireMorphMap(false);
    Relation.morphMap({ post: Post, video: Video, user: User }, false);
});

/**
 * The commentable morphTo of comments.
 */
function commentable(): MorphTo {
    return Comment.relation("commentable") as MorphTo;
}

/**
 * Anna's posts "Hello" (published) and "Draft", and the video "Intro"; two comments on Hello, one on Draft, one on
 * Intro, in that order.
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const hello = await Post.create({ user_id: anna.id, title: "Hello", published_at: new Date() });
    const draft = await Post.create({ user_id: anna.id, title: "Draft" });
    const intro = await Video.create({ title: "Intro" });

    await hello.related("comments").create({ body: "first on Hello" });
    await hello.related("comments").create({ body: "second on Hello" });
    await draft.related("comments").create({ body: "on Draft" });
    await intro.related("comments").create({ body: "on Intro" });

    return { anna, hello, draft, intro };
}

/**
 * Run a polymorphic write as one promise: the refusal may come while the relation query is made, or when it runs.
 */
async function stored(write: () => Promise<unknown>): Promise<unknown> {
    return write();
}

/**
 * Each comment's target title, or null when it loaded none.
 */
function targets(comments: readonly Comment[]): (string | null)[] {
    return comments.map((comment) => (comment.commentable ? comment.commentable.title : null));
}

describe("the morph map on Relation", () => {
    it("morphMap adds entries or replaces the map; getMorphedModel and getMorphAlias read it both ways", () => {
        expect(Object.keys(Relation.morphMap())).toEqual(["post", "video", "user"]);

        expect(Object.keys(Relation.morphMap({ country: Country }))).toEqual(["post", "video", "user", "country"]);
        expect(Relation.getMorphedModel("country")).toBe(Country);
        expect(Relation.getMorphAlias(Country)).toBe("country");
        expect(Relation.getMorphedModel("video")).toBe(Video);
        expect(Relation.getMorphAlias(Post)).toBe("post");
        expect(Relation.getMorphedModel("nope")).toBeNull();

        expect(Relation.morphMap({ country: Country }, false)).toEqual({ country: Country });
        expect(Relation.getMorphedModel("post")).toBeNull();
        expect(Relation.getMorphAlias(Post)).toBe("Post");
    });

    it("without an entry, a model is stored under its morphClass or its class name, which resolve again", () => {
        expect(Relation.getMorphAlias(Clip)).toBe("clip");
        expect(Relation.getMorphAlias(Reel)).toBe("Reel");
        expect(new Reel().getMorphClass()).toBe("Reel");

        // a class stored under its name is found by it
        expect(Relation.getMorphedModel("Reel")).toBe(Reel);
    });

    it("enforceMorphMap adds the entries and requires one for every model stored", async () => {
        const { hello } = await seed();
        Relation.enforceMorphMap({ country: Country });

        expect(new Country().getMorphClass()).toBe("country");
        expect(new Post().getMorphClass()).toBe("post");
        expect(() => new Profile().getMorphClass()).toThrow(ClassMorphViolationException);
        expect(() => new Profile().getMorphClass()).toThrow("No morph map defined for model [Profile].");

        expect((await hello.related("comments").create({ body: "still fine" })).commentable_type).toBe("post");

        const reel = await Reel.create({ title: "Outtakes" });
        const news = await Tag.create({ name: "news" });
        await expect(stored(() => reel.related("comments").create({ body: "on a reel" }))).rejects.toThrow(ClassMorphViolationException);
        await expect(stored(() => reel.related("tags").attach(news.id))).rejects.toThrow(ClassMorphViolationException);

        const image = new Image({ url: "/x.png" });
        expect(() => image.related("imageable").associate(reel as never)).toThrow("No morph map defined for model [Reel].");
        expect(await Comment.where("body", "on a reel").count()).toBe(0);
    });

    it("enforceMorphMap with merge false replaces the map it requires", async () => {
        const { hello } = await seed();
        Relation.enforceMorphMap({ country: Country }, false);

        expect(Object.keys(Relation.morphMap())).toEqual(["country"]);
        expect(() => new Post().getMorphClass()).toThrow("No morph map defined for model [Post].");
        await expect(stored(() => hello.related("comments").create({ body: "refused" }))).rejects.toThrow(ClassMorphViolationException);
    });

    it("a type column holding a class name still loads while the map is required, as reads aren't checked", async () => {
        const { hello } = await seed();
        const reel = await Reel.create({ title: "Outtakes" });
        await reel.related("comments").create({ body: "on a reel" });

        // stored before the map listed Post and Podcast, under their class names
        const episode = await Podcast.create({ title: "Episode one" });
        await Comment.create({ body: "old", commentable_type: "Post", commentable_id: hello.id });
        await Comment.create({ body: "older", commentable_type: "Podcast", commentable_id: episode.id });
        Relation.enforceMorphMap({ post: Post, video: Video, user: User, podcast: Podcast }, false);

        const comments = await Comment.with("commentable").whereIn("body", ["old", "older", "on a reel"]).orderBy("id").get();
        expect(comments.map((c) => [c.body, c.commentable?.title ?? null])).toEqual([
            ["on a reel", "Outtakes"],
            ["old", "Hello"],
            ["older", "Episode one"]
        ]);
        expect(comments[1]!.commentable).toBeInstanceOf(Post);
        expect(comments[2]!.commentable).toBeInstanceOf(Podcast);
    });

    it("getMorphAlias gives an unmapped class's own name, even while the map is required", () => {
        Relation.requireMorphMap();

        expect(Relation.getMorphAlias(Post)).toBe("post");
        expect(Relation.getMorphAlias(Country)).toBe("Country");
        expect(Relation.getMorphAlias(Clip)).toBe("clip");

        // storing it is still refused
        expect(() => new Country().getMorphClass()).toThrow(ClassMorphViolationException);
    });

    it("requireMorphMap requires the map as it stands, and requireMorphMap(false) lifts it", async () => {
        const reel = await Reel.create({ title: "Outtakes" });
        Relation.requireMorphMap();

        expect(new Video().getMorphClass()).toBe("video");
        expect(() => new Country().getMorphClass()).toThrow(ClassMorphViolationException);
        await expect(stored(() => reel.related("comments").create({ body: "refused" }))).rejects.toThrow(ClassMorphViolationException);

        Relation.requireMorphMap(false);

        expect(new Country().getMorphClass()).toBe("Country");
        expect((await reel.related("comments").create({ body: "stored" })).commentable_type).toBe("Reel");
        expect(Object.keys(Relation.morphMap())).toEqual(["post", "video", "user"]);
    });

    it("clearMorphMap forgets every entry and lifts the requirement", async () => {
        Relation.enforceMorphMap({ country: Country });

        clearMorphMap();

        expect(Relation.morphMap()).toEqual({});
        expect(Relation.getMorphedModel("post")).toBeNull();
        expect(new Country().getMorphClass()).toBe("Country");
        expect(new Post().getMorphClass()).toBe("Post");
    });
});

describe("a morphTo's helpers", () => {
    it("knownTypes lists the morph map's aliases", () => {
        expect(commentable().knownTypes()).toEqual(["post", "video", "user"]);

        Relation.morphMap({ country: Country });
        expect(commentable().knownTypes()).toEqual(["post", "video", "user", "country"]);

        Relation.morphMap({ clip: Clip }, false);
        expect(commentable().knownTypes()).toEqual(["clip"]);
    });

    it("morphAliasOf gives the alias stored for a class or a model, and keeps an alias as it is", () => {
        const morph = commentable();

        expect(morph.morphAliasOf(Post)).toBe("post");
        expect(morph.morphAliasOf(new Video({ title: "Intro" }))).toBe("video");
        expect(morph.morphAliasOf("anything")).toBe("anything");
        expect(morph.morphAliasOf(Clip)).toBe("clip");
        expect(morph.morphAliasOf(new Reel())).toBe("Reel");
    });

    it("has no single related class: relatedClass() and newRelatedQuery() say so", () => {
        expect(() => commentable().relatedClass()).toThrow("A morphTo relation has no single related class.");
        expect(() => commentable().newRelatedQuery()).toThrow("A morphTo relation has no single related class.");
    });

    it("morphClassFor finds the class of an alias, or names the missing morph map entry", async () => {
        const morph = commentable();

        expect(morph.morphClassFor("post")).toBe(Post);
        expect(morph.morphClassFor("user")).toBe(User);

        const missing = "Class [podcast] not found for morphTo [commentable] of [Comment]: add it to Relation.morphMap({ podcast: Model }).";
        expect(() => morph.morphClassFor("podcast")).toThrow(missing);

        await Comment.create({ body: "on a podcast", commentable_type: "podcast", commentable_id: 1 });
        await expect(Comment.with("commentable").get()).rejects.toThrow(missing);
    });
});

describe("a morphTo eager load's options", () => {
    it("morphWithCount counts relations of the targets of each type", async () => {
        const { hello, draft, intro } = await seed();

        const comments = await expectSql(
            () =>
                Comment.with("commentable", (morph: MorphToConstraint) => morph.morphWithCount({ post: ["comments"] }))
                    .orderBy("id")
                    .get(),
            [
                'select "comments".* from "comments" order by "id" asc',
                `select "posts".*, (select count(*) from "comments" where "comments"."commentable_id" = "posts"."id" and "comments"."commentable_type" = ?) as "comments_count" from "posts" where "posts"."id" in (${hello.id}, ${draft.id})`,
                `select "videos".* from "videos" where "videos"."id" in (${intro.id})`
            ]
        );

        expect(comments.slice(0, 3).map((c) => c.commentable?.getAttribute("comments_count"))).toEqual([2, 2, 1]);
        // the video's type wasn't given a count
        expect(comments[3]!.commentable?.hasAttribute("comments_count")).toBe(false);
        expect(targets(comments)).toEqual(["Hello", "Hello", "Draft", "Intro"]);
    });

    it("constrain filters the targets of one type, and a target it filters out loads as null", async () => {
        const { hello, draft, intro } = await seed();

        const comments = await expectSql(
            () =>
                Comment.with("commentable", (morph: MorphToConstraint) => morph.constrain({ post: (q) => q.whereNotNull("published_at") }))
                    .orderBy("id")
                    .get(),
            [
                'select "comments".* from "comments" order by "id" asc',
                `select "posts".* from "posts" where "posts"."id" in (${hello.id}, ${draft.id}) and "published_at" is not null`,
                `select "videos".* from "videos" where "videos"."id" in (${intro.id})`
            ]
        );

        expect(targets(comments)).toEqual(["Hello", "Hello", null, "Intro"]);
    });

    it("constrain keyed by a class name, as morphWith and morphWithCount are", async () => {
        const { hello, draft, intro } = await seed();

        const comments = await expectSql(
            () =>
                Comment.with("commentable", (morph: MorphToConstraint) => morph.constrain({ Post: (q) => q.whereNotNull("published_at") }))
                    .orderBy("id")
                    .get(),
            [
                'select "comments".* from "comments" order by "id" asc',
                `select "posts".* from "posts" where "posts"."id" in (${hello.id}, ${draft.id}) and "published_at" is not null`,
                `select "videos".* from "videos" where "videos"."id" in (${intro.id})`
            ]
        );

        expect(targets(comments)).toEqual(["Hello", "Hello", null, "Intro"]);
    });

    it("morphWith, morphWithCount and constrain together, for each type", async () => {
        await seed();

        const comments = await Comment.with("commentable", (morph: MorphToConstraint) =>
            morph
                .morphWith({ post: ["author"] })
                .morphWithCount({ post: ["comments"], video: ["comments"] })
                .constrain({ video: (q) => q.where("title", "Outro") })
        )
            .orderBy("id")
            .get();

        expect(targets(comments)).toEqual(["Hello", "Hello", "Draft", null]);
        expect(comments.map((c) => c.commentable?.getAttribute("comments_count") ?? null)).toEqual([2, 2, 1, null]);
        expect((comments[2]!.commentable as Post & { author: User | null }).author?.name).toBe("Anna");
    });

    it("MorphToConstraint gathers the options, each call adding to the ones before", () => {
        const options = new MorphToConstraint();
        const published = () => undefined;

        expect(options.morphWith({ post: ["author"] })).toBe(options);
        expect(options.morphWithCount({ post: ["comments"] })).toBe(options);
        expect(options.constrain({ post: published })).toBe(options);

        options.morphWith({ video: ["comments"] }).morphWithCount({ video: ["tags"] });

        expect(options.with).toEqual({ post: ["author"], video: ["comments"] });
        expect(options.counts).toEqual({ post: ["comments"], video: ["tags"] });
        expect(options.constraints).toEqual({ post: published });
    });
});
