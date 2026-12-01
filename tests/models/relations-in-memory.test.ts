import { describe, expect, it } from "vitest";
import { Collection, RelationNotLoadedException } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, Role, User } from "#tests/support/models";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Relations held in memory: setting, reading and forgetting loaded relations without a query (setRelation,
 * setRelations, getRelation, getRelationValue, getRelations, relationLoaded, unsetRelation, unsetRelations), and
 * withoutRelations()'s copy.
 */

/**
 * Anna in the United Kingdom with the posts "One" and "Two"; Bella with no country and no posts.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id, votes: 3 });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    const one = await Post.create({ user_id: anna.id, title: "One" });
    const two = await Post.create({ user_id: anna.id, title: "Two" });

    return { gb, anna, bella, one, two };
}

describe("setRelation()", () => {
    it("sets a loaded relation without a query: its accessor reads it and the output includes it", async () => {
        const { anna, one } = await seed();
        const user = await User.findOrFail(anna.id);
        const posts = Collection.make([one]);

        const { result, statements } = await sqlOf(async () => user.setRelation("posts", posts));

        expect(statements).toEqual([]);
        expect(result).toBe(user);
        expect(user.relationLoaded("posts")).toBe(true);
        expect((user as unknown as { posts: Collection<Post> }).posts).toBe(posts);
        expect((user.toArray().posts as { title: string }[]).map((p) => p.title)).toEqual(["One"]);
    });

    it("assigning to a relation's accessor sets the loaded relation", async () => {
        const { anna, one } = await seed();

        (anna as unknown as { posts: unknown }).posts = Collection.make([one]);

        expect(anna.relationLoaded("posts")).toBe(true);
        expect((anna.getRelation("posts") as Post[]).map((post) => post.title)).toEqual(["One"]);
        expect(anna.getAttributes()).not.toHaveProperty("posts");
    });

    it("a relation set to null is loaded, with no model", async () => {
        const { bella } = await seed();
        const user = await User.findOrFail(bella.id);

        user.setRelation("country", null);

        expect(user.relationLoaded("country")).toBe(true);
        expect((user as unknown as { country: Country | null }).country).toBeNull();
        expect(user.toArray().country).toBeNull();
    });

    it("replaces a relation already loaded", async () => {
        const { anna, two } = await seed();
        const user = await User.with("posts").findOrFail(anna.id);

        user.setRelation("posts", Collection.make([two]));

        expect((user as unknown as { posts: Post[] }).posts.map((p) => p.title)).toEqual(["Two"]);
    });

    it("a name the model doesn't declare becomes a property that isn't an attribute", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        user.setRelation("summary", { posts: 2 });

        expect((user as unknown as { summary: unknown }).summary).toEqual({ posts: 2 });
        expect(Object.keys(user)).not.toContain("summary");
        expect(user.getAttributes()).not.toHaveProperty("summary");
        expect(user.isDirty()).toBe(false);
        expect(user.toArray().summary).toEqual({ posts: 2 });
    });
});

describe("reading loaded relations", () => {
    it("getRelationValue() gives the loaded relation itself", async () => {
        const { anna } = await seed();
        const user = await User.with("posts", "country").findOrFail(anna.id);

        expect(user.getRelationValue("posts")).toBe((user as unknown as { posts: unknown }).posts);
        expect((user.getRelationValue("country") as Country).code).toBe("GB");
    });

    it("getRelationValue() throws when the relation isn't loaded, naming the model and the relation", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        expect(() => user.getRelationValue("posts")).toThrow(RelationNotLoadedException);
        expect(() => user.getRelationValue("posts")).toThrow(
            'Relation [posts] on model [User] is not loaded. Load it first: User.with("posts") or model.load("posts").'
        );
    });

    it("getRelation() gives the loaded relation, or undefined", async () => {
        const { anna } = await seed();
        const user = await User.with("country").findOrFail(anna.id);

        expect((user.getRelation("country") as Country).code).toBe("GB");
        expect(user.getRelation("posts")).toBeUndefined();
    });

    it("getRelations() gives every loaded relation by name, as a new object", async () => {
        const { anna } = await seed();
        const user = await User.with("posts", "country").findOrFail(anna.id);

        const relations = user.getRelations();

        expect(Object.keys(relations).sort()).toEqual(["country", "posts"]);
        expect(relations.posts).toBe(user.getRelation("posts"));

        delete relations.posts;

        expect(user.relationLoaded("posts")).toBe(true);
        expect((await User.findOrFail(anna.id)).getRelations()).toEqual({});
    });

    it("relationLoaded() says whether a relation is loaded", async () => {
        const { anna } = await seed();
        const user = await User.with("posts").findOrFail(anna.id);

        expect(user.relationLoaded("posts")).toBe(true);
        expect(user.relationLoaded("country")).toBe(false);
        expect(user.relationLoaded("nope")).toBe(false);
    });

    it("relationLoaded() with a dotted path: the nested relation is loaded on every related model", async () => {
        const { anna } = await seed();
        const user = await User.with("posts.author").findOrFail(anna.id);
        const post = await Post.with("author").firstOrFail();

        expect(user.relationLoaded("posts.author")).toBe(true);
        expect(user.relationLoaded("posts.comments")).toBe(false);
        expect(user.relationLoaded("country.users")).toBe(false);
        expect(post.relationLoaded("author.posts")).toBe(false);

        (user.getRelation("posts") as Post[])[1]!.unsetRelation("author");

        expect(user.relationLoaded("posts.author")).toBe(false);
    });

    it("relationLoaded() with a dotted path is true when there is nothing to load it on", async () => {
        const { bella } = await seed();
        const user = await User.with("posts", "country").findOrFail(bella.id);

        expect(user.relationLoaded("posts.author")).toBe(true);
        expect(user.relationLoaded("country.users")).toBe(true);
    });

    it("a pivot row is a loaded relation of the related model", async () => {
        const { anna } = await seed();
        const admin = await Role.create({ name: "admin" });
        await anna.related("roles").attach(admin.id);

        const user = await User.with("roles").findOrFail(anna.id);
        const role = (user.getRelation("roles") as Role[])[0]!;

        expect(role.relationLoaded("pivot")).toBe(true);
        expect(Object.keys(role.getRelations())).toEqual(["pivot"]);
        expect(role.getAttributes()).not.toHaveProperty("pivot");
    });
});

describe("setRelations()", () => {
    it("sets several relations at once", async () => {
        const { anna, gb, one } = await seed();
        const user = await User.findOrFail(anna.id);

        expect(user.setRelations({ posts: Collection.make([one]), country: gb })).toBe(user);
        expect(user.relationLoaded("posts")).toBe(true);
        expect(user.getRelation("country")).toBe(gb);
        expect((user.toArray().country as { code: string }).code).toBe("GB");
    });

    it("replaces every loaded relation: one it doesn't name is forgotten", async () => {
        const { anna, gb } = await seed();
        const user = await User.with("posts", "country").findOrFail(anna.id);
        user.setRelation("summary", { posts: 2 });

        user.setRelations({ country: gb });

        expect(Object.keys(user.getRelations())).toEqual(["country"]);
        expect(() => (user as unknown as { posts: unknown }).posts).toThrow(RelationNotLoadedException);
        expect((user as unknown as { summary?: unknown }).summary).toBeUndefined();
        expect(user.setRelations({}).getRelations()).toEqual({});
    });
});

describe("forgetting relations", () => {
    it("unsetRelation() forgets one relation: its accessor throws again, and the others stay", async () => {
        const { anna } = await seed();
        const user = await User.with("posts", "country").findOrFail(anna.id);

        expect(user.unsetRelation("posts")).toBe(user);
        expect(user.relationLoaded("posts")).toBe(false);
        expect(() => (user as unknown as { posts: unknown }).posts).toThrow(RelationNotLoadedException);
        expect(user.toArray()).not.toHaveProperty("posts");
        expect(user.relationLoaded("country")).toBe(true);
    });

    it("unsetRelation() of a relation that isn't loaded changes nothing", async () => {
        const { anna } = await seed();
        const user = await User.with("country").findOrFail(anna.id);

        user.unsetRelation("posts").unsetRelation("nope");

        expect(Object.keys(user.getRelations())).toEqual(["country"]);
    });

    it("unsetRelation() removes the property of a name the model doesn't declare", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        user.setRelation("summary", { posts: 2 }).unsetRelation("summary");

        expect((user as unknown as { summary?: unknown }).summary).toBeUndefined();
        expect(user.relationLoaded("summary")).toBe(false);
        expect(user.toArray()).not.toHaveProperty("summary");
    });

    it("unsetRelation() leaves an attribute of the same name alone", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        user.unsetRelation("name");

        expect(user.name).toBe("Anna");
    });

    it("unsetRelations() forgets every relation and keeps the attributes", async () => {
        const { anna } = await seed();
        const admin = await Role.create({ name: "admin" });
        await anna.related("roles").attach(admin.id);
        const user = await User.with("posts", "country", "roles").findOrFail(anna.id);
        const role = (user.getRelation("roles") as Role[])[0]!;

        expect(user.unsetRelations()).toBe(user);
        expect(user.getRelations()).toEqual({});
        expect(user.toArray()).toEqual(user.attributesToArray());
        expect(user.name).toBe("Anna");
        expect(user.isDirty()).toBe(false);

        role.unsetRelations();

        expect(role.relationLoaded("pivot")).toBe(false);
        expect(role.toArray()).not.toHaveProperty("pivot");
    });
});

describe("withoutRelations()", () => {
    it("gives a new model with the same attributes and no relations; the original keeps its relations", async () => {
        const { anna } = await seed();
        const user = await User.with("posts", "country").findOrFail(anna.id);

        const copy = user.withoutRelations();

        expect(copy).not.toBe(user);
        expect(copy).toBeInstanceOf(User);
        expect(copy.getAttributes()).toEqual(user.getAttributes());
        expect(copy.getRelations()).toEqual({});
        expect(copy.toArray()).toEqual(user.attributesToArray());
        expect(Object.keys(user.getRelations()).sort()).toEqual(["country", "posts"]);
    });

    it("the copy is the same row: it exists, it isn't dirty, and saving it writes only what changed", async () => {
        const { anna } = await seed();
        const user = await User.with("posts").findOrFail(anna.id);

        const copy = user.withoutRelations();
        copy.name = "Anna Smith";

        expect(copy.exists).toBe(true);
        expect(copy.is(user)).toBe(true);
        expect(copy.getDirty()).toEqual({ name: "Anna Smith" });
        expect(user.name).toBe("Anna");

        await expectSql(() => copy.save(), 'update "users" set "name" = ?, "updated_at" = ? where "users"."id" = ?');

        expect((await User.findOrFail(anna.id)).name).toBe("Anna Smith");
    });

    it("the copy keeps unsaved changes as changes", async () => {
        const { anna } = await seed();
        const user = await User.findOrFail(anna.id);

        user.votes = 9;

        expect(user.withoutRelations().getDirty()).toEqual({ votes: 9 });
    });

    it("a copy of a new model is new too", () => {
        const copy = new User({ name: "Anna", email: "anna@example.com" }).withoutRelations();

        expect(copy.exists).toBe(false);
        expect(copy.getAttributes()).toEqual({ name: "Anna", email: "anna@example.com" });
    });

    it("the copy keeps the model's hidden, visible and appended lists", async () => {
        const { anna } = await seed();
        const user = await User.with("posts").findOrFail(anna.id);
        user.makeHidden("email").setVisible(["id", "name", "email", "shout"]).append("shout");

        const copy = user.withoutRelations();

        expect([copy.getHidden(), copy.getVisible(), copy.getAppends()]).toEqual([user.getHidden(), user.getVisible(), user.getAppends()]);
        expect(copy.toArray()).toEqual({ id: anna.id, name: "Anna", shout: "ANNA" });
    });

    it("the copy shares no object attribute with the model: changing its JSON or its Dates leaves the model as it was", async () => {
        const { anna } = await seed();
        await anna.update({ settings: { theme: "dark" } });
        const user = await User.findOrFail(anna.id);
        const created = user.created_at.getTime();

        const copy = user.withoutRelations();
        (copy.settings as { theme: string }).theme = "light";
        copy.created_at.setFullYear(2000);

        expect(user.settings).toEqual({ theme: "dark" });
        expect(user.created_at.getTime()).toBe(created);
        expect(user.isDirty()).toBe(false);
        expect(copy.getDirty()).toEqual({ settings: { theme: "light" }, created_at: copy.created_at });
    });
});
