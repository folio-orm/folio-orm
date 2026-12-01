import { describe, expect, it } from "vitest";
import { Model, Collection } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Country, Deployment, Environment, Order, Post, Project, Role, User } from "#tests/support/models";

useDatabase();

/*
 * What a relation matches by: the keys a load needs, the bare names a joined pivot or intermediate table makes
 * ambiguous, and aggregates of a limited relation and of cast columns.
 */

/** A user whose relation definition keeps the three posts with the most votes. */
class RankedUser extends User {
    declare topThree: Collection<Post>;

    /**
     * The user's relations, with a limited one.
     */
    override relations() {
        return { ...super.relations(), topThree: this.hasMany(() => Post, "user_id").tap((q) => q.orderByDesc("votes").limit(3)) };
    }
}

/** A post whose foreign key has a cast, so the model counts user_id as one of its attributes even when it wasn't read. */
class CastKeyPost extends Post {
    static override casts = { user_id: "integer" } as const;
}

/** A user whose posts have a cast foreign key. */
class CastKeyUser extends User {
    declare castKeyPosts: Collection<CastKeyPost>;

    /**
     * The user's relations, with posts whose user_id has a cast.
     */
    override relations() {
        return { ...super.relations(), castKeyPosts: this.hasMany(() => CastKeyPost, "user_id") };
    }
}

/**
 * Anna with five posts (1 to 5 votes) and the roles admin and editor.
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });

    for (let votes = 1; votes <= 5; votes++) {
        await Post.create({ user_id: anna.id, title: `p${votes}`, votes });
    }

    const admin = await Role.create({ name: "admin" });
    const editor = await Role.create({ name: "editor" });
    await anna.related("roles").attach([admin.id, editor.id]);

    return anna;
}

describe("the keys a load matches by", () => {
    it("a parent select without its key throws and names it", async () => {
        await seed();

        await expect(User.query().select("name").with("posts").get()).rejects.toThrow(/users\.id/);
    });

    it("a relation's column list without its foreign key throws and names it", async () => {
        await seed();

        await expect(User.query().with("posts:id,title").get()).rejects.toThrow(/posts\.user_id/);
        expect((await User.query().with("posts:id,title,user_id").firstOrFail()).posts).toHaveLength(5);
    });

    it("a column list without a foreign key that has a cast still throws", async () => {
        await seed();

        await expect(CastKeyUser.with("castKeyPosts:id,title").get()).rejects.toThrow(/posts\.user_id/);
        expect((await CastKeyUser.with("castKeyPosts:id,title,user_id").firstOrFail()).castKeyPosts).toHaveLength(5);
    });

    it("saving or deleting a model read without its key throws, and writes nothing", async () => {
        await seed();
        const partial = (await User.query().select("name").first())!;
        partial.name = "Bella";

        await expect(partial.save()).rejects.toThrow(/without its key \[id\]/);
        await expect(partial.delete()).rejects.toThrow(/without its key \[id\]/);
        expect(await User.where("name", "Bella").count()).toBe(0);
    });
});

describe("bare names next to a relation's join", () => {
    it("a pivot relation's where on created_at reads the related table's column", async () => {
        const anna = await seed();
        const soon = new Date(Date.now() + 60_000);

        expect((await anna.related("roles").where("created_at", "<=", soon).orderBy("roles.id").pluck("name")).all()).toEqual(["admin", "editor"]);
    });

    it("a through relation's where on id and its per-parent order by id read the related table's id", async () => {
        const project = await Project.create({ name: "P" });
        const env = await Environment.create({ project_id: project.id, name: "prod" });
        const first = await Deployment.create({ environment_id: env.id, commit_hash: "aaa" });
        await Deployment.create({ environment_id: env.id, commit_hash: "bbb" });

        const after = await Project.with({ deployments: (q) => q.where("id", ">", first.id) }).firstOrFail();
        const limited = await Project.with({ deployments: (q) => q.orderBy("id").limit(1) }).firstOrFail();

        expect(after.deployments.map((d) => d.commit_hash)).toEqual(["bbb"]);
        expect(limited.deployments.map((d) => d.commit_hash)).toEqual(["aaa"]);
    });

    /**
     * The United Kingdom, Anna in it with 3 votes and her posts of 1, 4 and 6 votes; Bella, elsewhere, with a post of 9.
     */
    async function country() {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id, votes: 3 });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 9 });

        for (const votes of [4, 1, 6]) {
            await Post.create({ user_id: anna.id, title: `Anna ${votes}`, votes });
        }

        await Post.create({ user_id: bella.id, title: "Bella 9", votes: 9 });

        return { gb, anna, bella };
    }

    it("a through relation's pluck, value, aggregates, select, groupBy, distinct and orderBy read the related table's column", async () => {
        const { gb } = await country();
        const posts = () => gb.related("posts");

        expect((await posts().orderBy("votes").pluck("votes")).all()).toEqual([1, 4, 6]);
        expect(Object.values(await posts().pluck("title", "id")).sort()).toEqual(["Anna 1", "Anna 4", "Anna 6"]);
        expect(await posts().orderByDesc("votes").value("votes")).toBe(6);
        expect([await posts().sum("votes"), await posts().max("votes"), await posts().min("votes"), await posts().count("votes")]).toEqual([
            11, 6, 1, 3
        ]);
        expect(await posts().avg("votes")).toBeCloseTo(11 / 3);
        expect((await posts().select("votes", "title").orderBy("votes").get()).map((post) => post.votes)).toEqual([1, 4, 6]);
        expect((await posts().select("votes").groupBy("votes").orderBy("votes").get()).map((post) => post.votes)).toEqual([1, 4, 6]);
        expect((await posts().distinct().select("votes").orderBy("votes").get()).map((post) => post.votes)).toEqual([1, 4, 6]);
        expect((await posts().orderByDesc("votes").get()).map((post) => post.votes)).toEqual([6, 4, 1]);
        expect((await posts().orderBy("votes").cursorPaginate(2)).items().map((post) => post.votes)).toEqual([1, 4]);
    });

    it("a bare column inside a where group, an orWhere group or a whereNot of a joined relation is the related table's", async () => {
        const { gb, anna } = await country();
        const admin = await Role.create({ name: "admin" });
        await anna.related("roles").attach(admin.id);
        const soon = new Date(Date.now() + 60_000);

        expect(
            await gb
                .related("posts")
                .where((q) => q.where("votes", ">", 3))
                .count()
        ).toBe(2);
        expect(
            await gb
                .related("posts")
                .where("title", "None")
                .orWhere((q) => q.where("votes", "<", 3))
                .count()
        ).toBe(1);
        expect(
            await gb
                .related("posts")
                .whereNot((q) => q.where("votes", ">", 3).where((g) => g.whereNotNull("votes")))
                .count()
        ).toBe(1);
        expect(
            await anna
                .related("roles")
                .where((q) => q.where("created_at", "<=", soon))
                .count()
        ).toBe(1);
        expect(
            await Country.query()
                .whereHas("posts", (q) => q.where((g) => g.where("votes", ">", 5)))
                .count()
        ).toBe(1);
        expect(
            (
                await Country.query()
                    .withCount({ posts: (q) => q.where((g) => g.where("votes", ">", 3)) })
                    .firstOrFail()
            ).getAttribute("posts_count")
        ).toBe(2);
        expect(
            (
                await User.query()
                    .with({ roles: (q) => q.where((g) => g.where("created_at", "<=", soon)).orderBy("created_at") })
                    .whereKey(anna.id)
                    .firstOrFail()
            ).roles
        ).toHaveLength(1);
    });

    it("a one-of-many relation's own key, in a whereRelation, a closure or its relation query, is the related table's", async () => {
        const { anna } = await country();
        const newest = (await anna.related("posts").orderByDesc("id").firstOrFail()).id;

        expect((await User.query().whereRelation("latestPost", "id", "=", newest).pluck("name")).all()).toEqual(["Anna"]);
        expect(
            (
                await User.query()
                    .with({ latestPost: (q) => q.where("id", ">", 0) })
                    .whereKey(anna.id)
                    .firstOrFail()
            ).latestPost?.id
        ).toBe(newest);
        expect((await anna.related("latestPost").where("id", newest).first())?.id).toBe(newest);
        expect((await anna.related("topPost").where("user_id", anna.id).orderBy("id").first())?.votes).toBe(6);
        expect(
            (
                await User.query()
                    .withCount({ latestPost: (q: { where(column: string, value: number): unknown }) => q.where("id", newest) } as never)
                    .whereKey(anna.id)
                    .firstOrFail()
            ).getAttribute("latestPost_count")
        ).toBe(1);
    });
});

describe("aggregates of relations", () => {
    it("withCount of a relation defined with a limit counts the rows it keeps", async () => {
        const anna = await seed();

        expect((await RankedUser.withCount("topThree").findOrFail(anna.id)).getAttribute("topThree_count")).toBe(3);
        expect((await RankedUser.with("topThree").findOrFail(anna.id)).topThree).toHaveLength(3);
        expect(await RankedUser.has("topThree", ">=", 4).count()).toBe(0);
    });

    it("a decimal's sum is its text at the cast's scale, and withMax of a timestamp is a Date", async () => {
        const anna = await seed();
        await Order.create({ user_id: anna.id, total: "100.25" });
        await Order.create({ user_id: anna.id, total: "200.25" });

        const user = await User.query().withSum("orders", "total").withMax("orders", "created_at").findOrFail(anna.id);

        expect(await Order.query().sum("total")).toBe("300.50");
        expect(await Order.where("id", 0).sum("total")).toBe("0.00");
        expect(user.getAttribute("orders_sum_total")).toBe("300.50");
        expect(user.getAttribute("orders_max_created_at")).toBeInstanceOf(Date);
    });

    it.runIf(dialect === "sqlite")("SQLite refuses a decimal it would store as another number", async () => {
        const anna = await seed();

        await expect(Order.create({ user_id: anna.id, total: "12345678901234567.89" })).rejects.toThrow(/SQLite keeps a decimal as a float/);
        expect(await Order.query().count()).toBe(0);
    });
});

describe("a model on a schema-qualified table", () => {
    const schemaName = { postgres: "public", mysql: process.env.DB_NAME ?? "folio_orm_test", mssql: "dbo", sqlite: "main" }[dialect];

    /** Users read through their table's schema-qualified name. */
    class QualifiedUser extends Model.table(`${schemaName}.users` as "users") {
        declare posts: Collection<Post>;

        /**
         * The user's posts.
         */
        relations() {
            return { posts: this.hasMany(() => Post, "user_id") };
        }
    }

    it("selects, counts and filters by a relation", async () => {
        const anna = await seed();

        const users = await QualifiedUser.query().withCount("posts").whereHas("posts").with("posts").get();

        expect(users.map((u) => [u.id, u.getAttribute("posts_count"), u.posts.length])).toEqual([[anna.id, 5, 5]]);
    });
});
