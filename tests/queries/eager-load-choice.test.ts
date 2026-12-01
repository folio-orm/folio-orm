import { describe, expect, it } from "vitest";
import { Model, Collection } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Choosing a query's eager loads after they were asked for: without() drops some, withOnly() replaces them all. Both
 * reach the relations a model always loads (`alwaysWith`).
 */

class Member extends Model.table("users") {
    static override readonly softDeletes = true;
    static override alwaysWith = ["country"];

    declare country: Country | null;
    declare posts: Collection<Post>;

    /**
     * The member's country, always loaded, and posts.
     */
    relations() {
        return {
            country: this.belongsTo(() => Country, "country_id"),
            posts: this.hasMany(() => Post, "user_id")
        };
    }
}

/**
 * Anna (United Kingdom) with the posts "Hello" and "Second", and Bella (Ireland) with "Third".
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: ie.id });
    await Post.create({ user_id: anna.id, title: "Hello" });
    await Post.create({ user_id: anna.id, title: "Second" });
    await Post.create({ user_id: bella.id, title: "Third" });

    return { anna, bella };
}

/**
 * The relations loaded on each model, sorted.
 */
function loaded(models: readonly Model[]): string[][] {
    return models.map((model) => Object.keys(model.getRelations()).sort());
}

describe("without", () => {
    it("drops a relation asked for earlier and keeps the rest", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => User.query().with("posts", "country").without("country").get());
        expect(loaded(result)).toEqual([["posts"], ["posts"]]);
        expect(statements).toHaveLength(2);
    });

    it("drops a relation withWhereHas() loads, and keeps its filter", async () => {
        await seed();

        const { result, statements } = await sqlOf(() =>
            User.query()
                .withWhereHas("posts", (q) => q.where("title", "Third"))
                .without("posts")
                .get()
        );

        expect(result.map((user) => user.name)).toEqual(["Bella"]);
        expect(loaded(result)).toEqual([[]]);
        expect(statements).toHaveLength(1);
    });

    it("drops a relation the model always loads", async () => {
        await seed();

        expect(loaded(await Member.query().get())).toEqual([["country"], ["country"]]);

        const { result, statements } = await sqlOf(() => Member.query().without("country").get());
        expect(loaded(result)).toEqual([[], []]);
        expect(statements).toHaveLength(1);
    });

    it("dropping a relation drops the relations nested under it", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => User.query().with("posts.author").without("posts").get());
        expect(loaded(result)).toEqual([[], []]);
        expect(statements).toHaveLength(1);
    });

    it("dropping a nested relation keeps its parent", async () => {
        await seed();

        const users = await User.query().with("posts.author").without("posts.author").get();
        expect(loaded(users)).toEqual([["posts"], ["posts"]]);
        expect(users.flatMap((user) => loaded(user.posts))).toEqual([[], [], []]);
    });

    it("drops a relation asked for with a constraint", async () => {
        await seed();

        const users = await User.query()
            .with({ posts: (q) => q.where("title", "Hello") })
            .without("posts")
            .get();
        expect(loaded(users)).toEqual([[], []]);
    });

    it("drops a relation asked for with a list of columns, and the relations nested under it", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => User.query().with("posts:id,title,user_id", "posts.author").without("posts").get());
        expect(loaded(result)).toEqual([[], []]);
        expect(statements).toHaveLength(1);

        const users = await User.query().with("posts:id,title,user_id", "posts.author:id,name").without("posts.author").get();
        expect(loaded(users)).toEqual([["posts"], ["posts"]]);
        expect(users.flatMap((user) => loaded(user.posts))).toEqual([[], [], []]);
    });

    it("changes nothing for a relation that wasn't asked for", async () => {
        await seed();

        expect(loaded(await User.query().with("posts").without("country").get())).toEqual([["posts"], ["posts"]]);
    });
});

describe("withOnly", () => {
    it("replaces every eager load asked for earlier", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => User.query().with("posts", "roles").withOnly("country").orderBy("id").get());
        expect(loaded(result)).toEqual([["country"], ["country"]]);
        expect(result.map((user) => user.country?.code)).toEqual(["GB", "IE"]);
        expect(statements).toHaveLength(2);
    });

    it("replaces the relations the model always loads", async () => {
        await seed();

        const members = await Member.query().withOnly("posts").orderBy("id").get();
        expect(loaded(members)).toEqual([["posts"], ["posts"]]);
        expect(members.map((member) => member.posts.length)).toEqual([2, 1]);
    });

    it("loads nested relations it names", async () => {
        await seed();

        const users = await User.query().with("roles").withOnly("posts.author").orderBy("id").get();
        expect(loaded(users)).toEqual([["posts"], ["posts"]]);
        expect(users[0]!.posts.map((post) => post.author?.name)).toEqual(["Anna", "Anna"]);
    });

    it("with nothing named, loads nothing", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => Member.query().with("posts").withOnly().get());
        expect(loaded(result)).toEqual([[], []]);
        expect(statements).toHaveLength(1);
    });
});
