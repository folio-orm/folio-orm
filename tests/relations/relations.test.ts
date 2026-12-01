import { describe, expect, it } from "vitest";
import {
    ClassMorphViolationException,
    Model,
    Relation,
    RelationNotFoundException,
    RelationNotLoadedException,
    Collection,
    type QueryOf,
    MorphToConstraint
} from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import {
    Car,
    Comment,
    Country,
    Deployment,
    Employee,
    Environment,
    Image,
    Mechanic,
    Order,
    Owner,
    Post,
    Profile,
    Project,
    Role,
    RoleUser,
    Tag,
    User,
    Video
} from "#tests/support/models";

import { sqlOf } from "#tests/support/sql";

useDatabase();

/**
 * Anna (United Kingdom) with three posts (one published) and a profile; Bella (Ireland) with one post; Chris with nothing.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: ie.id });
    const chris = await User.create({ name: "Chris", email: "chris@example.com" });
    const p1 = await Post.create({ user_id: anna.id, title: "One", votes: 3, published_at: new Date() });
    const p2 = await Post.create({ user_id: anna.id, title: "Two", votes: 9 });
    const p3 = await Post.create({ user_id: anna.id, title: "Three", votes: 1 });
    const p4 = await Post.create({ user_id: bella.id, title: "Four", votes: 4 });
    await Profile.create({ user_id: anna.id, bio: "Engineer" });
    return { gb, ie, anna, bella, chris, p1, p2, p3, p4 };
}

const sorted = (values: string[]) => [...values].sort();

/** The methods a relation query has at run time that its type doesn't list. */
type Untyped = {
    getResults(): Promise<unknown>;
    saveManyQuietly(models: Post[]): Promise<Post[]>;
    createManyQuietly(records: Record<string, unknown>[]): Promise<Post[]>;
    disassociate(): unknown;
};

/**
 * A relation query as its untyped methods (getResults, saveManyQuietly, createManyQuietly, disassociate).
 */
function untyped(query: unknown): Untyped {
    return query as Untyped;
}

describe("belongsTo / hasOne / hasMany", () => {
    it("eager-load in one query per relation, nested", async () => {
        await seed();
        const users = await User.with("country", "profile", "posts.author").orderBy("name").get();
        expect(users.map((u) => u.country?.code ?? null)).toEqual(["GB", "IE", null]);
        expect(users.map((u) => u.profile?.bio ?? null)).toEqual(["Engineer", null, null]);
        expect(users.map((u) => u.posts.length)).toEqual([3, 1, 0]);
        expect(users[0]!.posts.every((p) => p.author?.name === "Anna")).toBe(true);
    });

    it("constrained loads, column lists, a constrained relation definition", async () => {
        await seed();
        const anna = (await User.with({ posts: (q) => q.where("votes", ">", 2).orderBy("votes") })
            .where("name", "Anna")
            .first())!;
        expect(anna.posts.map((p) => p.title)).toEqual(["One", "Two"]);
        const slim = (await User.with("posts:id,title,user_id").where("name", "Anna").first())!;
        expect(Object.keys(slim.posts[0]!.getAttributes()).sort()).toEqual(["id", "title", "user_id"]);
        const published = (await User.with("publishedPosts").where("name", "Anna").first())!;
        expect(published.publishedPosts.map((p) => p.title)).toEqual(["One"]);
    });

    it("load and loadMissing onto models and collections", async () => {
        const { anna } = await seed();
        const loaded = await anna.load("posts", "country");
        expect(loaded.posts).toHaveLength(3);
        expect(loaded.country?.name).toBe("United Kingdom");
        const users = await User.query().orderBy("name").get();
        await users.load({ posts: (q: QueryOf<typeof Post>) => q.published() });
        expect(users.map((u) => (u as unknown as { posts: unknown[] }).posts.length)).toEqual([1, 0, 0]);
        const again = await users.loadMissing("posts", "profile");
        expect(again.map((u) => u.posts.length)).toEqual([1, 0, 0]);
        expect(again[0]!.profile?.bio).toBe("Engineer");
    });

    it("reading an unloaded relation is a loud error; relationLoaded() says whether it is", async () => {
        const { anna } = await seed();
        const user = (await User.find(anna.id))!;
        expect(user.relationLoaded("posts")).toBe(false);
        expect(() => (user as unknown as { posts: unknown }).posts).toThrow(RelationNotLoadedException);
        expect(() => User.query().with("nope" as never)).not.toThrow();
        await expect(
            User.query()
                .with("nope" as never)
                .get()
        ).rejects.toBeInstanceOf(RelationNotFoundException);
    });

    it("relation queries: related() is the related builder, scopes included", async () => {
        const { anna } = await seed();
        expect(sorted([...(await anna.related("posts").pluck<string>("title"))])).toEqual(["One", "Three", "Two"]);
        expect((await anna.related("posts").published().get()).map((p) => p.title)).toEqual(["One"]);
        expect(await anna.related("posts").where("votes", ">", 2).count()).toBe(2);
        expect((await anna.related("country").first())?.code).toBe("GB");
    });

    it("relation writes: create, make, save, saveMany, createMany, firstOrCreate, updateOrCreate", async () => {
        const { chris } = await seed();
        const post = await chris.related("posts").create({ title: "Mine" });
        expect(post.user_id).toBe(chris.id);
        const draft = chris.related("posts").make({ title: "Draft" });
        expect(draft.user_id).toBe(chris.id);
        expect(draft.exists).toBe(false);
        const loose = new Post({ title: "Loose" });
        await chris.related("posts").save(loose);
        expect(loose.user_id).toBe(chris.id);
        await chris.related("posts").saveMany([new Post({ title: "A" }), new Post({ title: "B" })]);
        await chris.related("posts").createMany([{ title: "C" }, { title: "D" }]);
        const found = await chris.related("posts").firstOrCreate({ title: "Mine" });
        expect(found.id).toBe(post.id);
        await chris.related("posts").updateOrCreate({ title: "Mine" }, { votes: 7 });
        expect((await Post.find(post.id))?.votes).toBe(7);
        expect(await chris.related("posts").count()).toBe(6);
    });

    it("associate / dissociate a belongsTo", async () => {
        const { gb, chris } = await seed();
        chris.related("country").associate(gb);
        expect(chris.country_id).toBe(gb.id);
        expect((chris.getRelation("country") as Country).name).toBe("United Kingdom");
        await chris.save();
        expect((await User.with("country").find(chris.id))?.country?.code).toBe("GB");
        chris.related("country").dissociate();
        expect(chris.country_id).toBeNull();
        expect(chris.getRelation("country")).toBeNull();
    });

    it("withDefault gives a model instead of null", async () => {
        class Reader extends User {
            declare profile: Profile;

            override relations() {
                return { ...super.relations(), profile: this.hasOne(() => Profile, "user_id").withDefault({ bio: "Unknown" }) };
            }
        }
        await seed();
        const chris = (await Reader.with("profile").where("name", "Chris").first())!;
        expect(chris.profile.bio).toBe("Unknown");
        expect(chris.profile.exists).toBe(false);
    });

    it("chaperone sets the inverse on loaded children", async () => {
        class Writer extends User {
            declare posts: Collection<Post>;

            override relations() {
                return { ...super.relations(), posts: this.hasMany(() => Post, "user_id").chaperone("author") };
            }
        }
        await seed();
        const anna = (await Writer.with("posts").where("name", "Anna").first())!;
        expect(anna.posts[0]!.getRelation("author")).toBe(anna);
    });

    it("inverse() is chaperone(): it sets the parent on the children it loads", async () => {
        class Blogger extends User {
            declare posts: Collection<Post>;

            /**
             * The user's relations, with posts that get the user back as their author.
             */
            override relations() {
                return { ...super.relations(), posts: this.hasMany(() => Post, "user_id").inverse("author") };
            }
        }

        await seed();

        const anna = (await Blogger.with("posts").where("name", "Anna").first())!;

        expect(anna.posts.every((post) => post.getRelation("author") === anna)).toBe(true);
    });

    it("quiet relation writes: saveQuietly, saveManyQuietly and createManyQuietly set the key and fire no events", async () => {
        const { chris } = await seed();
        let saved = 0;
        Post.saved(() => {
            saved++;
        });

        try {
            const loose = new Post({ title: "Loose" });
            const result = await chris.related("posts").saveQuietly(loose);
            const many = await untyped(chris.related("posts")).saveManyQuietly([new Post({ title: "A" }), new Post({ title: "B" })]);
            const created = await untyped(chris.related("posts")).createManyQuietly([{ title: "C" }, { title: "D" }]);

            expect(result).toBe(loose);
            expect([loose.user_id, ...many.map((post) => post.user_id), ...created.map((post) => post.user_id)]).toEqual(Array(5).fill(chris.id));
            expect(created.map((post) => [post.title, post.exists])).toEqual([
                ["C", true],
                ["D", true]
            ]);
            expect(sorted([...(await chris.related("posts").pluck<string>("title"))])).toEqual(["A", "B", "C", "D", "Loose"]);
            expect(saved).toBe(0);
        } finally {
            Post.flushEventListeners();
        }
    });

    it("getResults() reads a relation query's results: a list, a model, or the default", async () => {
        class Reader extends User {
            declare profile: Profile;

            /**
             * The user's relations, with a profile that defaults to an unknown bio.
             */
            override relations() {
                return { ...super.relations(), profile: this.hasOne(() => Profile, "user_id").withDefault({ bio: "Unknown" }) };
            }
        }

        const { anna, chris, p1 } = await seed();
        const reader = (await Reader.find(chris.id))!;

        const posts = (await untyped(anna.related("posts")).getResults()) as Post[];
        const profile = (await untyped(anna.related("profile")).getResults()) as Profile | null;
        const none = (await untyped(chris.related("profile")).getResults()) as Profile | null;
        const fallback = (await untyped(reader.related("profile")).getResults()) as Profile;
        const author = (await untyped(p1.related("author")).getResults()) as User | null;

        expect(sorted(posts.map((post) => post.title))).toEqual(["One", "Three", "Two"]);
        expect(profile?.bio).toBe("Engineer");
        expect(none ?? null).toBeNull();
        expect(fallback.bio).toBe("Unknown");
        expect(author?.name).toBe("Anna");
    });

    it("associate() with a key sets the foreign key and forgets a loaded relation; disassociate() is dissociate()", async () => {
        const { gb, ie, chris } = await seed();

        chris.related("country").associate(gb);
        chris.related("country").associate(ie.id);

        expect(chris.country_id).toBe(ie.id);
        expect(chris.relationLoaded("country")).toBe(false);

        await chris.save();
        expect((await User.with("country").find(chris.id))?.country?.code).toBe("IE");

        untyped(chris.related("country")).disassociate();
        expect([chris.country_id, chris.getRelation("country")]).toEqual([null, null]);
    });
});

describe("creating through a relation", () => {
    it("keeps the parent's key and morph type, whatever the attributes say", async () => {
        const { anna, bella } = await seed();

        const made = await anna.related("posts").create({ title: "Mine", user_id: bella.id } as never);
        expect(made.user_id).toBe(anna.id);

        const forced = await anna.related("posts").forceCreate({ title: "Forced", user_id: bella.id });
        expect(forced.user_id).toBe(anna.id);
        expect(anna.related("posts").make({ title: "Draft", user_id: bella.id } as never).user_id).toBe(anna.id);

        const updated = await anna.related("posts").updateOrCreate({ title: "Mine" }, { user_id: bella.id } as never);
        expect(updated.user_id).toBe(anna.id);

        const comment = await made.related("comments").create({ body: "x", commentable_type: "video", commentable_id: 9 } as never);
        expect([comment.commentable_type, comment.commentable_id]).toEqual(["post", made.id]);
    });
});

describe("existence queries", () => {
    it("has, whereHas, doesntHave, whereDoesntHave, counts, nested paths", async () => {
        await seed();
        expect(sorted((await User.has("posts").get()).map((u) => u.name))).toEqual(["Anna", "Bella"]);
        expect((await User.has("posts", ">=", 2).get()).map((u) => u.name)).toEqual(["Anna"]);
        expect((await User.doesntHave("posts").get()).map((u) => u.name)).toEqual(["Chris"]);
        expect((await User.whereHas("posts", (q: QueryOf<typeof Post>) => q.published()).get()).map((u) => u.name)).toEqual(["Anna"]);
        expect(sorted((await User.whereDoesntHave("posts", (q) => q.where("votes", ">", 5)).get()).map((u) => u.name))).toEqual(["Bella", "Chris"]);
        expect((await User.whereHas("posts", (q) => q.where("votes", ">", 2), ">=", 2).get()).map((u) => u.name)).toEqual(["Anna"]);
        expect((await Country.whereHas("users.posts", (q) => q.where("title", "Four")).get()).map((c) => c.code)).toEqual(["IE"]);
        expect(sorted((await User.query().has("posts").orWhere("name", "Chris").get()).map((u) => u.name))).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("has() with a count that means none is a not-exists: < 1, = 0 and <= 0", async () => {
        await seed();

        for (const [operator, count] of [
            ["<", 1],
            ["=", 0],
            ["<=", 0]
        ] as const) {
            const { result, statements } = await sqlOf(async () => (await User.has("posts", operator, count).pluck<string>("name")).all());

            expect(sorted(result)).toEqual(["Chris"]);
            expect(statements[0]).toContain("not exists (select 1 from");
        }
    });

    it("whereRelation, withWhereHas, whereBelongsTo, whereAttachedTo", async () => {
        const { anna } = await seed();
        expect((await User.whereRelation("posts", "title", "Four").get()).map((u) => u.name)).toEqual(["Bella"]);
        const users = await User.query()
            .withWhereHas("posts", (q) => q.where("votes", ">", 5))
            .get();
        expect(users.map((u) => [u.name, u.posts.map((p) => p.title)])).toEqual([["Anna", ["Two"]]]);
        expect(await Post.whereBelongsTo(anna).count()).toBe(3);
        expect(await Post.query().whereBelongsTo(anna, "author").count()).toBe(3);
        const admin = await Role.create({ name: "admin" });
        await anna.related("roles").attach(admin);
        expect((await User.query().whereAttachedTo(admin).get()).map((u) => u.name)).toEqual(["Anna"]);
    });
});

describe("aggregates", () => {
    it("withCount, aliases and closures, withSum / withAvg / withMin / withMax / withExists", async () => {
        await seed();
        const users = await User.query()
            .withCount("posts")
            .withCount({ "posts as hits_count": (q) => q.where("votes", ">", 2) })
            .withSum("posts", "votes")
            .withMax("posts", "votes")
            .withExists("posts")
            .orderBy("name")
            .get();
        expect(users.map((u) => u.getAttribute("posts_count"))).toEqual([3, 1, 0]);
        expect(users.map((u) => u.getAttribute("hits_count"))).toEqual([2, 1, 0]);
        expect(users.map((u) => (u.getAttribute("posts_sum_votes") === null ? null : Number(u.getAttribute("posts_sum_votes"))))).toEqual([
            13,
            4,
            null
        ]);
        expect(users.map((u) => u.getAttribute("posts_max_votes"))).toEqual([9, 4, null]);
        expect(users.map((u) => u.getAttribute("posts_exists"))).toEqual([true, true, false]);
    });

    it("orders by a count; loadCount / loadSum onto loaded models", async () => {
        await seed();
        const ranked = await User.withCount("posts").orderBy("posts_count", "desc").get();
        expect(ranked.map((u) => u.name)).toEqual(["Anna", "Bella", "Chris"]);
        const users = await User.query().orderBy("name").get();
        const counted = await users.loadCount("posts");
        expect(counted.map((u) => u.getAttribute("posts_count"))).toEqual([3, 1, 0]);
        expect(counted[0]!.isDirty()).toBe(false);
        const anna = await users[0]!.loadSum("posts", "votes");
        expect(Number(anna.getAttribute("posts_sum_votes"))).toBe(13);
    });
});

/** Users whose "picks" are defined with an orWhere: their posts with more than 8 votes, or titled "Four". */
class Picker extends User {
    declare picks: Collection<Post>;

    /**
     * The user's relations, with the picks.
     */
    override relations() {
        return {
            ...super.relations(),
            picks: this.hasMany(() => Post, "user_id")
                .where("votes", ">", 8)
                .orWhere("title", "Four")
        };
    }
}

describe("an orWhere stays inside the parent's rows", () => {
    it("in whereHas, whereDoesntHave and withCount closures", async () => {
        await seed();

        const having = await User.whereHas("posts", (q) => q.where("votes", ">", 8).orWhere("title", "Four")).get();
        expect(sorted(having.map((u) => u.name))).toEqual(["Anna", "Bella"]);

        const lacking = await User.whereDoesntHave("posts", (q) => q.where("votes", ">", 8).orWhere("title", "Four")).get();
        expect(lacking.map((u) => u.name)).toEqual(["Chris"]);

        const counted = await User.query()
            .withCount({ posts: (q) => q.where("votes", ">", 8).orWhere("title", "Four") })
            .orderBy("name")
            .get();
        expect(counted.map((u) => u.getAttribute("posts_count"))).toEqual([1, 1, 0]);
    });

    it("in a relation's definition: the parent's query, whereHas, withCount and eager loads", async () => {
        const { anna } = await seed();

        const picker = await Picker.findOrFail(anna.id);
        expect((await picker.related("picks").get()).map((p) => p.title)).toEqual(["Two"]);

        expect(sorted((await Picker.whereHas("picks").get()).map((u) => u.name))).toEqual(["Anna", "Bella"]);
        expect((await Picker.withCount("picks").orderBy("name").get()).map((u) => u.getAttribute("picks_count"))).toEqual([1, 1, 0]);

        const loaded = await Picker.with("picks").orderBy("name").get();
        expect(loaded.map((u) => u.picks.map((p) => p.title))).toEqual([["Two"], ["Four"], []]);
    });

    it("chained after related(), in a read and in a delete", async () => {
        const { anna, bella } = await seed();

        const found = await anna.related("posts").where("votes", 9).orWhere("title", "Four").get();
        expect(found.map((p) => p.title)).toEqual(["Two"]);

        await anna.related("posts").where("votes", 9).orWhere("title", "Four").delete();
        expect(await Post.where("user_id", anna.id).count()).toBe(2);
        expect(await Post.where("user_id", bella.id).count()).toBe(1);
    });

    it("in an eager-load closure", async () => {
        await seed();

        const users = await User.with({ posts: (q) => q.where("votes", ">", 8).orWhere("title", "Four") })
            .orderBy("name")
            .get();
        expect(users.map((u) => u.posts.map((p) => p.title))).toEqual([["Two"], ["Four"], []]);
    });
});

describe("has-one-of-many", () => {
    it("latestOfMany, ofMany with ties broken by the key", async () => {
        const { anna, bella } = await seed();
        const users = await User.with("latestPost", "topPost").orderBy("name").get();
        expect(users.map((u) => u.latestPost?.title ?? null)).toEqual(["Three", "Four", null]);
        expect(users.map((u) => u.topPost?.title ?? null)).toEqual(["Two", "Four", null]);
        await Post.create({ user_id: anna.id, title: "Also nine", votes: 9 });
        expect((await anna.related("topPost").first())?.title).toBe("Also nine");
        await Order.create({ user_id: bella.id, total: "10.00" });
        await Order.create({ user_id: bella.id, total: "25.50" });
        expect((await User.with("latestOrder").where("name", "Bella").first())?.latestOrder?.total).toBe("25.50");
        expect((await User.whereHas("latestOrder", (q) => q.where("total", ">", "20")).get()).map((u) => u.name)).toEqual(["Bella"]);
    });
});

describe("belongsToMany", () => {
    it("attach, sync, toggle, detach, updateExistingPivot, with pivot data and timestamps", async () => {
        const { anna } = await seed();
        const [admin, editor, viewer] = [
            await Role.create({ name: "admin" }),
            await Role.create({ name: "editor" }),
            await Role.create({ name: "viewer" })
        ];
        await anna.related("roles").attach(admin.id, { expires_at: new Date("2030-01-01T00:00:00Z") });
        await anna.related("roles").attach([editor, viewer.id]);
        let roles = await anna.related("roles").orderBy("roles.name").get();
        expect(roles.map((r) => r.name)).toEqual(["admin", "editor", "viewer"]);
        expect(roles[0]!.pivot.expires_at?.toISOString()).toBe("2030-01-01T00:00:00.000Z");
        expect(roles[0]!.pivot.created_at).toBeInstanceOf(Date);
        expect(roles[0]!.pivot.user_id).toBe(anna.id);

        const result = await anna.related("roles").sync({ [admin.id]: { expires_at: null }, [viewer.id]: {} });
        expect(result.detached).toEqual([editor.id]);
        expect(result.updated).toEqual([admin.id]);
        roles = await anna.related("roles").orderBy("roles.name").get();
        expect(roles.map((r) => [r.name, r.pivot.expires_at])).toEqual([
            ["admin", null],
            ["viewer", null]
        ]);
        const toggled = await anna.related("roles").toggle([admin.id, editor.id]);
        expect(toggled).toEqual({ attached: [editor.id], detached: [admin.id] });
        expect(await anna.related("roles").updateExistingPivot(editor.id, { expires_at: new Date("2031-01-01T00:00:00Z") })).toBe(1);
        expect(await anna.related("roles").wherePivotNotNull("expires_at").count()).toBe(1);
        expect(await anna.related("roles").detach(editor.id)).toBe(1);
        expect(sorted((await anna.related("roles").allRelatedIds()).map(String))).toEqual([String(viewer.id)]);
        expect(await anna.related("roles").detach()).toBe(1);
    });

    it("eager-loads with the pivot, both directions; counts; whereHas through the pivot", async () => {
        const { anna, bella } = await seed();
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });
        await anna.related("roles").attach([admin.id, editor.id]);
        await bella.related("roles").attach(admin.id);
        const users = await User.with("roles").withCount("roles").orderBy("name").get();
        expect(users.map((u) => [u.name, sorted(u.roles.map((r) => r.name)), u.getAttribute("roles_count")])).toEqual([
            ["Anna", ["admin", "editor"], 2],
            ["Bella", ["admin"], 1],
            ["Chris", [], 0]
        ]);
        expect(users[0]!.roles[0]!.pivot.pivotParent).toBe(users[0]);
        const roles = await Role.with("users").orderBy("name").get();
        expect(roles.map((r) => sorted(r.users.map((u) => u.name)))).toEqual([["Anna", "Bella"], ["Anna"]]);
        expect((await User.whereHas("roles", (q) => q.where("roles.name", "editor")).get()).map((u) => u.name)).toEqual(["Anna"]);
        const json = users[0]!.toJSON() as { roles: { pivot: Record<string, unknown> }[] };
        expect(json.roles[0]!.pivot).toHaveProperty("role_id");
    });

    it("the …OrFail pivot writes happen whole or not at all", async () => {
        const { anna } = await seed();
        const [a, b] = [await Role.create({ name: "a" }), await Role.create({ name: "b" })];
        const linked = async () => (await anna.related("roles").pluck("roles.id")).all();
        await anna.related("roles").attach(a.id);
        // sync() detaches a first, then attaching b fails (a pivot column that doesn't exist)
        await expect(anna.related("roles").syncOrFail({ [b.id]: { nope: 1 } })).rejects.toThrow();
        expect(await linked()).toEqual([a.id]);
        await expect(anna.related("roles").sync({ [b.id]: { nope: 1 } })).rejects.toThrow();
        expect(await linked()).toEqual([]);
        await anna.related("roles").attachOrFail([a.id, b.id]);
        expect((await anna.related("roles").toggleOrFail([a.id])).detached).toEqual([a.id]);
        expect((await anna.related("roles").syncWithoutDetachingOrFail([a.id])).attached).toEqual([a.id]);
        expect(await anna.related("roles").updateExistingPivotOrFail(b.id, { expires_at: new Date("2027-01-01T00:00:00Z") })).toBe(1);
        expect((await anna.related("roles").syncWithPivotValuesOrFail([b.id], { expires_at: null })).detached).toEqual([a.id]);
        expect(await anna.related("roles").detachOrFail()).toBe(1);
    });

    it("create and save through the relation attach the new models", async () => {
        const { chris } = await seed();
        const role = await chris.related("roles").create({ name: "owner" }, { expires_at: null });
        expect(role.exists).toBe(true);
        expect(role.pivot.user_id).toBe(chris.id);
        await chris.related("roles").save(new Role({ name: "guest" }));
        expect(sorted([...(await chris.related("roles").pluck<string>("name"))])).toEqual(["guest", "owner"]);
        const again = await chris.related("roles").firstOrCreate({ name: "owner" });
        expect(again.id).toBe(role.id);
    });

    it("createMany and saveMany link each model with its own pivot values, in order", async () => {
        const { chris } = await seed();
        const ends = new Date("2030-01-01T00:00:00.000Z");

        const created = await chris.related("roles").createMany([{ name: "admin" }, { name: "editor" }], [{ expires_at: ends }]);
        const saved = await chris.related("roles").saveMany([new Role({ name: "guest" }), new Role({ name: "owner" })], [{}, { expires_at: ends }]);
        const linked = await chris.related("roles").orderBy("name").get();

        expect(created.map((role) => [role.name, role.exists])).toEqual([
            ["admin", true],
            ["editor", true]
        ]);
        expect(saved.map((role) => [role.name, role.exists])).toEqual([
            ["guest", true],
            ["owner", true]
        ]);
        expect(linked.map((role) => [role.name, role.pivot.expires_at?.toISOString() ?? null])).toEqual([
            ["admin", ends.toISOString()],
            ["editor", null],
            ["guest", null],
            ["owner", ends.toISOString()]
        ]);
    });

    it("createMany creates and links one model at a time, in the order given, so the keys follow that order", async () => {
        const { chris } = await seed();
        const names = ["delta", "alpha", "charlie", "bravo", "echo", "foxtrot"];

        const { result, statements } = await sqlOf(() => chris.related("roles").createMany(names.map((name) => ({ name }))));
        const ids = result.map((role) => role.id);
        const inserts = statements.filter((statement) => statement.startsWith("insert into"));

        expect(result.map((role) => role.name)).toEqual(names);
        expect(ids).toEqual([...ids].sort((a, b) => a - b));
        expect(inserts.map((statement) => (statement.startsWith('insert into "roles"') ? "role" : "link"))).toEqual(
            names.flatMap(() => ["role", "link"])
        );
        expect((await chris.related("roles").orderBy("roles.id").pluck("name")).all()).toEqual(names);
    });

    it("updateOrCreate updates a linked model it finds, links an unlinked one, or creates and links one", async () => {
        const { anna, chris } = await seed();
        const admin = await chris.related("roles").create({ name: "admin" });

        const found = await chris.related("roles").updateOrCreate({ name: "admin" }, { name: "root" });
        const created = await chris.related("roles").updateOrCreate({ name: "editor" }, {}, { expires_at: null });
        const linked = await anna.related("roles").updateOrCreate({ name: "root" }, { name: "superuser" });

        expect([found.id, found.name, found.wasRecentlyCreated]).toEqual([admin.id, "root", false]);
        expect(created.wasRecentlyCreated).toBe(true);
        expect([linked.id, linked.wasRecentlyCreated]).toEqual([admin.id, false]);
        expect((await Role.find(admin.id))?.name).toBe("superuser");
        expect(sorted([...(await chris.related("roles").pluck<string>("name"))])).toEqual(["editor", "superuser"]);
        expect(sorted([...(await anna.related("roles").pluck<string>("name"))])).toEqual(["superuser"]);
        expect(await Role.count()).toBe(2);
    });

    it("syncWithPivotValues links exactly these models, each with the same pivot values", async () => {
        const { anna } = await seed();
        const [a, b, c] = [await Role.create({ name: "a" }), await Role.create({ name: "b" }), await Role.create({ name: "c" })];
        const ends = new Date("2031-06-01T00:00:00.000Z");
        await anna.related("roles").attach(a.id);

        const changes = await anna.related("roles").syncWithPivotValues([b.id, c.id], { expires_at: ends });
        const kept = await anna.related("roles").syncWithPivotValues([c.id], { expires_at: null }, false);
        const linked = await anna.related("roles").orderBy("name").get();

        expect([changes.attached, changes.detached]).toEqual([[b.id, c.id], [a.id]]);
        expect([kept.attached, kept.detached, kept.updated]).toEqual([[], [], [c.id]]);
        expect(linked.map((role) => [role.name, role.pivot.expires_at?.toISOString() ?? null])).toEqual([
            ["b", ends.toISOString()],
            ["c", null]
        ]);
    });

    it("syncWithPivotValues, sync, toggle and attach link the ids in the order given, a repeated id at its last place", async () => {
        const { anna, bella, chris } = await seed();
        const [a, b, c, d] = [
            await Role.create({ name: "a" }),
            await Role.create({ name: "b" }),
            await Role.create({ name: "c" }),
            await Role.create({ name: "d" })
        ];
        const ends = new Date("2031-06-01T00:00:00.000Z");
        // the roles relation saves each link through RoleUser, so its creating event shows the order of the links
        const linked: number[] = [];
        RoleUser.creating((pivot) => void linked.push(pivot.getAttribute("role_id") as number));
        /** The role ids `write` linked, in order. */
        const order = async (write: () => Promise<unknown>) => {
            linked.length = 0;
            const result = await write();

            return { result, linked: [...linked] };
        };

        try {
            const values = await order(() => anna.related("roles").syncWithPivotValues([d.id, b.id, c.id], { expires_at: ends }));
            expect([(values.result as { attached: number[] }).attached, values.linked]).toEqual([
                [d.id, b.id, c.id],
                [d.id, b.id, c.id]
            ]);

            const synced = await order(() => bella.related("roles").sync([c.id, a.id, c.id, b.id]));
            expect([(synced.result as { attached: number[] }).attached, synced.linked]).toEqual([
                [a.id, c.id, b.id],
                [a.id, c.id, b.id]
            ]);

            const toggled = await order(() => chris.related("roles").toggle([d.id, a.id]));
            expect([(toggled.result as { attached: number[] }).attached, toggled.linked]).toEqual([
                [d.id, a.id],
                [d.id, a.id]
            ]);

            await chris.related("roles").detach();
            expect((await order(() => chris.related("roles").attach([c.id, a.id, c.id]))).linked).toEqual([a.id, c.id]);
        } finally {
            RoleUser.flushEventListeners();
        }
    });

    it("firstOrCreate passes on an error linking a model it found unlinked, other than the link being there already", async () => {
        const { chris } = await seed();
        await Role.create({ name: "admin" });

        await expect(chris.related("roles").firstOrCreate({ name: "admin" }, {}, { no_such_column: 1 })).rejects.toThrow();
        expect(await chris.related("roles").count()).toBe(0);
        expect(await Role.count()).toBe(1);
    });

    it("getResults() reads the linked models", async () => {
        const { anna } = await seed();
        const admin = await Role.create({ name: "admin" });
        await anna.related("roles").attach(admin.id);

        const roles = (await untyped(anna.related("roles")).getResults()) as Role[];

        expect(roles.map((role) => role.name)).toEqual(["admin"]);
    });
});

class Lasting extends User {
    declare lastingRoles: Collection<Role>;

    /**
     * The user's relations, with the roles that never expire.
     */
    override relations() {
        return {
            ...super.relations(),
            lastingRoles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id").wherePivotNull("expires_at")
        };
    }
}

describe("pivot writes through a filtered relation", () => {
    /**
     * Anna holds admin for good and editor until 2030; viewer is free.
     */
    async function linked() {
        const anna = await Lasting.create({ name: "Anna", email: "anna@example.com" });
        const [admin, editor, viewer] = [
            await Role.create({ name: "admin" }),
            await Role.create({ name: "editor" }),
            await Role.create({ name: "viewer" })
        ];
        await anna.related("roles").attach(admin.id);
        await anna.related("roles").attach(editor.id, { expires_at: new Date("2030-01-01T00:00:00Z") });

        return { anna, admin, editor, viewer };
    }

    /** The role ids linked to a user, whatever the filter. */
    const allLinked = async (anna: User) => (await anna.related("roles").allRelatedIds()).map(Number).sort((a, b) => a - b);

    it("sync and detach change only the links inside the filter", async () => {
        const { anna, admin, editor, viewer } = await linked();

        await anna.related("lastingRoles").sync([viewer.id]);
        expect(await allLinked(anna)).toEqual([editor.id, viewer.id].sort((a, b) => a - b));

        await anna.related("lastingRoles").detach();
        expect(await allLinked(anna)).toEqual([editor.id]);
        expect(admin.id).toBeDefined();
    });

    it("toggle and updateExistingPivot leave the links outside the filter alone", async () => {
        const { anna, admin, editor } = await linked();

        expect(await anna.related("lastingRoles").updateExistingPivot(editor.id, { expires_at: null })).toBe(0);
        expect(await anna.related("lastingRoles").toggle([admin.id])).toEqual({ attached: [], detached: [admin.id] });
        expect(await allLinked(anna)).toEqual([editor.id]);
    });
});

describe("through relations", () => {
    it("hasManyThrough and hasOneThrough: eager, query, existence", async () => {
        const project = await Project.create({ name: "Bank" });
        const staging = await Environment.create({ project_id: project.id, name: "staging" });
        const live = await Environment.create({ project_id: project.id, name: "live" });
        await Deployment.create({ environment_id: staging.id, commit_hash: "a1" });
        await Deployment.create({ environment_id: live.id, commit_hash: "b2" });
        await Project.create({ name: "Empty" });
        const projects = await Project.with("deployments").withCount("deployments").orderBy("name").get();
        expect(projects.map((p) => [p.name, sorted(p.deployments.map((d) => d.commit_hash)), p.getAttribute("deployments_count")])).toEqual([
            ["Bank", ["a1", "b2"], 2],
            ["Empty", [], 0]
        ]);
        expect(projects[0]!.deployments[0]!.getAttributes()).not.toHaveProperty("orm_through_key");
        expect(await project.related("deployments").count()).toBe(2);
        expect((await Project.has("deployments").get()).map((p) => p.name)).toEqual(["Bank"]);

        const mechanic = await Mechanic.create({ name: "Ken" });
        const car = await Car.create({ mechanic_id: mechanic.id, model: "Corolla" });
        await Owner.create({ car_id: car.id, name: "Tina" });
        const loaded = (await Mechanic.with("carOwner").first())!;
        expect(loaded.carOwner?.name).toBe("Tina");

        const { gb } = await seed();
        expect((await Country.with("posts").find(gb.id))?.posts.map((p) => p.title).sort()).toEqual(["One", "Three", "Two"]);
    });
});

describe("polymorphic relations", () => {
    it("morphMany / morphOne / morphTo, eager and nested per type", async () => {
        const { anna, p1 } = await seed();
        const video = await Video.create({ title: "Intro" });
        await p1.related("comments").create({ body: "Nice post", user_id: anna.id });
        await video.related("comments").create({ body: "Nice video" });
        await video.related("comments").create({ body: "Again" });
        const c = (await Comment.where("body", "Nice post").first())!;
        expect(c.commentable_type).toBe("post");
        expect(c.commentable_id).toBe(p1.id);

        const comments = await Comment.with("commentable").orderBy("id").get();
        expect(comments.map((c) => (c.commentable as { title?: string } | null)?.title)).toEqual(["One", "Intro", "Intro"]);
        expect(comments[0]!.commentable).toBeInstanceOf(Post);
        expect(comments[1]!.commentable).toBeInstanceOf(Video);

        const nested = await Comment.query()
            .with("commentable", (morph: MorphToConstraint) => morph.morphWith({ post: ["author"] }))
            .orderBy("id")
            .get();
        expect((nested[0]!.commentable as Post & { author: User | null }).author?.name).toBe("Anna");

        const posts = await Post.with("comments").withCount("comments").orderBy("id").get();
        expect(posts.map((p) => p.getAttribute("comments_count"))).toEqual([1, 0, 0, 0]);
        await p1.related("image").create({ url: "/one.png" });
        expect((await Post.with("image").find(p1.id))?.image?.url).toBe("/one.png");
        expect(((await Image.with("imageable").first())?.imageable as Post | null)?.title).toBe("One");
    });

    it("whereHasMorph, whereMorphedTo, morph-aware counts", async () => {
        const { p1, p2 } = await seed();
        const video = await Video.create({ title: "Intro" });
        await p1.related("comments").create({ body: "a" });
        await p2.related("comments").create({ body: "b" });
        await video.related("comments").create({ body: "c" });
        const onPublished = await Comment.query()
            .whereHasMorph("commentable", [Post], (q: QueryOf<typeof Post>) => q.published())
            .get();
        expect(onPublished.map((c) => c.body)).toEqual(["a"]);
        expect((await Comment.query().whereHasMorph("commentable", ["video"]).get()).map((c) => c.body)).toEqual(["c"]);
        expect(
            (
                await Comment.query()
                    .whereDoesntHaveMorph("commentable", [Post, Video], (q) => q.where("title", "Intro"))
                    .get()
            )
                .map((c) => c.body)
                .sort()
        ).toEqual(["a", "b"]);
        expect((await Comment.query().whereMorphedTo("commentable", p2).get()).map((c) => c.body)).toEqual(["b"]);
        expect((await Comment.query().whereMorphedTo("commentable", Video).get()).map((c) => c.body)).toEqual(["c"]);
        expect(() => Comment.whereHas("commentable")).toThrow(/whereHasMorph/);
    });

    it("morphToMany / morphedByMany with the type in the pivot", async () => {
        const { p1, p2 } = await seed();
        const video = await Video.create({ title: "Intro" });
        const news = await Tag.create({ name: "news" });
        const tech = await Tag.create({ name: "tech" });
        await p1.related("tags").attach([news.id, tech.id]);
        await p2.related("tags").attach(news.id);
        await video.related("tags").attach(news.id);
        expect(sorted([...(await p1.related("tags").pluck<string>("name"))])).toEqual(["news", "tech"]);
        const tags = await Tag.with("posts", "videos").withCount("posts").orderBy("name").get();
        expect(tags.map((t) => [t.name, t.posts.length, t.videos.length, t.getAttribute("posts_count")])).toEqual([
            ["news", 2, 1, 2],
            ["tech", 1, 0, 1]
        ]);
        expect((await Post.whereHas("tags", (q) => q.where("tags.name", "tech")).get()).map((p) => p.title)).toEqual(["One"]);
        // the same tag id on a video doesn't count for posts
        expect(await video.related("tags").count()).toBe(1);
        expect(await p2.related("tags").detach()).toBe(1);
        expect(await video.related("tags").count()).toBe(1);
    });
});

describe("touches", () => {
    it("saving a child moves its parent's updated_at on", async () => {
        const { anna, p1 } = await seed();
        const before = (await User.find(anna.id))!.updated_at.getTime();
        await new Promise((r) => setTimeout(r, 1100));
        p1.title = "Edited";
        await p1.save();
        expect((await User.find(anna.id))!.updated_at.getTime()).toBeGreaterThan(before);
    });
});

/**
 * Waits long enough for a later timestamp (MySQL's datetime has whole seconds).
 */
const tick = () => new Promise((r) => setTimeout(r, dialect === "mysql" ? 1100 : 20));

describe("a relation to the same table", () => {
    it("eager loads, counts, has and whereHas, nested, through a table alias", async () => {
        const boss = await Employee.create({ name: "Nora" });
        const lead = await Employee.create({ name: "Tom", manager_id: boss.id });
        await Employee.create({ name: "Amy", manager_id: lead.id });
        await Employee.create({ name: "Fred", manager_id: lead.id });
        const all = await Employee.with("manager", "reports.reports").withCount("reports").orderBy("id").get();
        expect(all.map((e) => [e.name, e.manager?.name ?? null, e.getAttribute("reports_count")])).toEqual([
            ["Nora", null, 1],
            ["Tom", "Nora", 2],
            ["Amy", "Tom", 0],
            ["Fred", "Tom", 0]
        ]);
        expect(sorted(all[0]!.reports[0]!.reports.map((e) => e.name))).toEqual(["Amy", "Fred"]);
        expect(sorted((await Employee.has("reports").pluck<string>("name")).all())).toEqual(["Nora", "Tom"]);
        expect((await Employee.whereHas("reports", (q) => q.where("name", "Amy")).pluck("name")).all()).toEqual(["Tom"]);
        expect((await Employee.whereHas("manager", (q) => q.whereNull("manager_id")).pluck("name")).all()).toEqual(["Tom"]);
        expect((await Employee.doesntHave("manager").pluck("name")).all()).toEqual(["Nora"]);
        expect((await Employee.has("reports.reports").pluck("name")).all()).toEqual(["Nora"]);
        expect((await Employee.has("reports", ">=", 2).pluck("name")).all()).toEqual(["Tom"]);
    });

    it("a through relation back to the parent's table: has, whereHas and counts name the related table by the relation", async () => {
        class Citizen extends User {
            declare compatriots: Collection<User>;

            /**
             * The user's relations, and the users of the same country, through countries.
             */
            override relations() {
                return {
                    ...super.relations(),
                    compatriots: this.hasManyThrough(
                        () => User,
                        () => Country,
                        "id",
                        "country_id",
                        "country_id",
                        "id"
                    )
                };
            }
        }

        const { gb } = await seed();
        await User.create({ name: "Dave", email: "dave@example.com", country_id: gb.id, votes: 7 });

        const { result, statements } = await sqlOf(() => Citizen.whereHas("compatriots", (q) => q.where("votes", 7)).pluck<string>("name"));
        const counted = await Citizen.withCount("compatriots").orderBy("id").get();

        expect(sorted(result.all())).toEqual(["Anna", "Dave"]);
        expect(statements[0]).toContain('from "users" as "compatriots" inner join "countries"');
        expect(counted.map((citizen) => [citizen.name, citizen.getAttribute("compatriots_count")])).toEqual([
            ["Anna", 2],
            ["Bella", 1],
            ["Chris", 0],
            ["Dave", 2]
        ]);
        const citizen = counted[0] as unknown as { related(name: string): { get(): Promise<User[]> } };
        const compatriots = await citizen.related("compatriots").get();

        expect(sorted(compatriots.map((user) => user.name))).toEqual(["Anna", "Dave"]);
    });
});

describe("a morphTo relation's query", () => {
    it("reads the target of the child's type and key, and nothing for a child that points nowhere", async () => {
        const { p1 } = await seed();
        const video = await Video.create({ title: "Intro" });
        const onPost = await Comment.create({ body: "On the post", commentable_type: "post", commentable_id: p1.id });
        const onVideo = await Comment.create({ body: "On the video", commentable_type: "video", commentable_id: video.id });
        const nowhere = await Comment.create({ body: "On nothing" });

        expect(((await onPost.related("commentable").first()) as Post).title).toBe("One");
        expect(((await untyped(onVideo.related("commentable")).getResults()) as Video).title).toBe("Intro");
        expect(
            await onVideo
                .related("commentable")
                .where("title" as never, "Other" as never)
                .first()
        ).toBeNull();
        expect(await nowhere.related("commentable").first()).toBeNull();
        expect(await untyped(nowhere.related("commentable")).getResults()).toBeNull();
    });

    it("associate() points the child at a model; associate(null) and dissociate() clear it", async () => {
        const { p1 } = await seed();
        const video = await Video.create({ title: "Intro" });
        const comment = await Comment.create({ body: "Moving" });

        comment.related("commentable").associate(video);

        expect([comment.commentable_type, comment.commentable_id, comment.getRelation("commentable")]).toEqual(["video", video.id, video]);

        comment.related("commentable").associate(p1);
        await comment.save();

        expect((await Comment.with("commentable").find(comment.id))?.commentable).toBeInstanceOf(Post);

        comment.related("commentable").associate(null);

        expect([comment.commentable_type, comment.commentable_id, comment.getRelation("commentable")]).toEqual([null, null, null]);

        comment.related("commentable").associate(video);
        comment.related("commentable").dissociate();

        expect([comment.commentable_type, comment.commentable_id, comment.getRelation("commentable")]).toEqual([null, null, null]);
    });

    it("eager-loads only the columns asked for, from every target table", async () => {
        const { p1 } = await seed();
        const video = await Video.create({ title: "Intro" });
        await Comment.create({ body: "On the post", commentable_type: "post", commentable_id: p1.id });
        await Comment.create({ body: "On the video", commentable_type: "video", commentable_id: video.id });

        const comments = await Comment.with("commentable:id,title").orderBy("id").get();

        expect(comments.map((comment) => Object.keys((comment.commentable as Post | Video).getAttributes()).sort())).toEqual([
            ["id", "title"],
            ["id", "title"]
        ]);
    });

    it("touches its target when the child saves, and skips a child that points nowhere", async () => {
        /** A comment that touches what it is on. */
        class Remark extends Comment {
            static override touches = ["commentable"];
        }

        const { p1 } = await seed();
        const before = new Date("2020-01-01T00:00:00.000Z");
        await Post.where("id", p1.id).update({ updated_at: before });

        await Remark.create({ body: "Touching", commentable_type: "post", commentable_id: p1.id });
        await Remark.create({ body: "On nothing" });

        expect((await Post.findOrFail(p1.id)).updated_at.getTime()).toBeGreaterThan(before.getTime());
    });

    it("touching a target without timestamps writes nothing", async () => {
        class Tagged extends Image {
            static override touches = ["imageable"];
        }

        class Plain extends Post {
            static override timestamps = false;
        }

        const map = Relation.morphMap();
        Relation.morphMap({ plain: Plain });

        try {
            const { p1 } = await seed();
            const before = new Date("2020-01-01T00:00:00.000Z");
            await Post.where("id", p1.id).update({ updated_at: before });

            await Tagged.create({ url: "/plain.png", imageable_type: "plain", imageable_id: p1.id });

            expect((await Post.findOrFail(p1.id)).updated_at.toISOString()).toBe(before.toISOString());
        } finally {
            Relation.morphMap(map, false);
        }
    });
});

describe("polymorphic extras", () => {
    it("latestOfMany on a morphOne picks within the type (a video and a post share an id)", async () => {
        const { p1 } = await seed();
        const video = await Video.create({ title: "Intro" });
        expect(video.id).toBe(p1.id);
        await p1.related("comments").create({ body: "first" });
        await p1.related("comments").create({ body: "last" });
        await video.related("comments").create({ body: "on the video" });
        const posts = await Post.with("latestComment").orderBy("id").get();
        expect(posts.map((p) => p.latestComment?.body ?? null)).toEqual(["last", null, null, null]);
        expect((await Post.has("latestComment").pluck("title")).all()).toEqual(["One"]);
        expect((await p1.related("latestComment").first())?.body).toBe("last");
    });

    it("whereHasMorph with every type (*): the closure gets each type", async () => {
        const { p1, anna } = await seed();
        const video = await Video.create({ title: "Intro" });
        await p1.related("comments").create({ body: "on a post" });
        await video.related("comments").create({ body: "on a video" });
        await Comment.create({ body: "on a user", commentable_type: "user", commentable_id: anna.id });
        const types: string[] = [];
        const found = await Comment.query()
            .whereHasMorph("commentable", "*", (q, type) => {
                types.push(type);
                if (type === "user") q.where("name", "Anna");
                else q.where("title", "Intro");
            })
            .orderBy("id")
            .pluck("body");
        expect(found.all()).toEqual(["on a video", "on a user"]);
        expect(sorted(types)).toEqual(["post", "user", "video"]);
    });

    it("requireMorphMap and enforceMorphMap: a model missing from the map can't be stored", async () => {
        Relation.requireMorphMap();
        try {
            expect(new Post().getMorphClass()).toBe("post");
            expect(() => new Country().getMorphClass()).toThrow(ClassMorphViolationException);
        } finally {
            Relation.requireMorphMap(false);
        }
        expect(new Country().getMorphClass()).toBe("Country");
        Relation.enforceMorphMap({ country: Country });
        try {
            expect(new Country().getMorphClass()).toBe("country");
            expect(() => new Profile().getMorphClass()).toThrow(ClassMorphViolationException);
        } finally {
            Relation.requireMorphMap(false);
            Relation.morphMap({ post: Post, video: Video, user: User }, false);
        }
    });
});

describe("touching, and switching it off", () => {
    it("withoutTouching and withoutTouchingOn leave the parent's updated_at", async () => {
        const { anna, p1 } = await seed();
        const before = (await User.find(anna.id))!.updated_at.getTime();
        await tick();
        p1.title = "Quiet";
        await Model.withoutTouching(() => p1.save());
        p1.title = "Quiet again";
        await User.withoutTouching(() => p1.save());
        p1.title = "Quiet once more";
        await Model.withoutTouchingOn([User], () => p1.save());
        expect((await User.find(anna.id))!.updated_at.getTime()).toBe(before);
        expect((await Post.find(p1.id))!.title).toBe("Quiet once more");
        // only touches of posts are off: the author still moves on
        p1.title = "Loud";
        await Post.withoutTouching(() => p1.save());
        expect((await User.find(anna.id))!.updated_at.getTime()).toBeGreaterThan(before);
    });

    it("touches on a belongsToMany moves every linked model on", async () => {
        class TouchingUser extends User {
            static override touches = ["roles"];
        }
        const { anna } = await seed();
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });
        const other = await Role.create({ name: "other" });
        await anna.related("roles").attach([admin.id, editor.id]);
        const before = [admin, editor, other].map((r) => r.updated_at!.getTime());
        await tick();
        const user = (await TouchingUser.find(anna.id))!;
        user.votes = 7;
        await user.save();
        const after = (await Role.query().orderBy("id").get()).map((r) => r.updated_at!.getTime());
        expect(after.map((time, i) => time > before[i]!)).toEqual([true, true, false]);
        await tick();
        user.votes = 8;
        await Role.withoutTouching(() => user.save());
        expect((await Role.query().orderBy("id").get()).map((r) => r.updated_at!.getTime())).toEqual(after);
    });
});

describe("chunking a relation query", () => {
    it("chunkById and forPageAfterId on hasMany, belongsToMany and hasManyThrough queries", async () => {
        const { anna, p1, p2 } = await seed();
        const seen: string[][] = [];
        await anna.related("posts").chunkById(2, (posts) => void seen.push(posts.map((p) => p.title)));
        expect(seen).toEqual([["One", "Two"], ["Three"]]);
        expect((await anna.related("posts").forPageAfterId(1, p1.id).get()).map((p) => p.id)).toEqual([p2.id]);

        const [a, b] = [await Role.create({ name: "a" }), await Role.create({ name: "b" })];
        await anna.related("roles").attach([a.id, b.id]);
        const roleNames: string[] = [];
        await anna.related("roles").chunkById(1, (roles) => void roleNames.push(...roles.map((r) => r.name)));
        expect(roleNames).toEqual(["a", "b"]);

        const project = await Project.create({ name: "API" });
        const prod = await Environment.create({ project_id: project.id, name: "prod" });
        const stage = await Environment.create({ project_id: project.id, name: "stage" });
        await Deployment.create({ environment_id: prod.id, commit_hash: "abc" });
        await Deployment.create({ environment_id: stage.id, commit_hash: "def" });
        await Deployment.create({ environment_id: prod.id, commit_hash: "ghi" });
        const hashes: string[] = [];
        await project.related("deployments").chunkById(2, (deployments) => void hashes.push(...deployments.map((d) => d.commit_hash)));
        expect(hashes).toEqual(["abc", "def", "ghi"]);
    });
});
