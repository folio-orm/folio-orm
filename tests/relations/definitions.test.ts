import { describe, expect, it } from "vitest";
import { Model, type Relation, Collection } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { names, titles } from "#tests/support/helpers";
import { Post, User } from "#tests/support/models";
import { expectSql } from "#tests/support/sql";

useDatabase();

/*
 * What every relation definition has: oldest(), whereNull(), whereIn() and withoutGlobalScope() as constraints on every
 * load, chaperone() guessing its inverse, the definition's own pieces, newRelatedQuery() (the related query with the
 * definition's constraints), getConstraints() and relatedClass(), and the refusal of relations() entries that aren't
 * relations.
 */

/** Posts with a global scope: only the published ones. */
class Article extends Model.table("posts") {
    static override fillable = ["user_id", "title", "votes", "published_at"];

    /**
     * Every query of articles reads the published ones only.
     */
    static override booted(): void {
        this.addGlobalScope("published", (q) => q.whereNotNull("published_at"));
    }
}

/** A user with constrained relations to posts and articles. */
class Reader extends User {
    declare oldPosts: Collection<Post>;
    declare lowPosts: Collection<Post>;
    declare picks: Collection<Post>;
    declare articles: Collection<Article>;
    declare allArticles: Collection<Article>;
    declare drafts: Collection<Post>;
    declare chosen: Collection<Post>;
    declare broken: Collection<undefined>;

    /**
     * The user's relations: ordered, filtered, unscoped, and one pointing at a class that isn't there.
     */
    override relations() {
        return {
            ...super.relations(),
            oldPosts: this.hasMany(() => Post, "user_id").oldest(),
            lowPosts: this.hasMany(() => Post, "user_id").oldest("votes"),
            picks: this.hasMany(() => Post, "user_id")
                .where("votes", ">", 8)
                .orWhere("title", "Pinned"),
            articles: this.hasMany(() => Article, "user_id"),
            allArticles: this.hasMany(() => Article, "user_id").withoutGlobalScope("published"),
            drafts: this.hasMany(() => Post, "user_id").whereNull("published_at"),
            chosen: this.hasMany(() => Post, "user_id").whereIn("title", ["Hello", "Draft", "Elsewhere"]),
            broken: this.hasMany(() => undefined as unknown as typeof Post, "user_id")
        };
    }
}

/**
 * The sorted titles of rows a relation's newRelatedQuery() read (typed as any model's).
 */
function titlesOf(rows: Iterable<unknown>): string[] {
    return titles([...rows] as Post[]);
}

/**
 * Anna with "Hello" (9 votes, published), "Pinned" (1 vote) and "Draft" (4 votes); Bella with "Elsewhere" (12 votes,
 * published).
 */
async function seed() {
    const anna = await Reader.create({ name: "Anna", email: "anna@example.com" });
    const bella = await Reader.create({ name: "Bella", email: "bella@example.com" });

    await Post.create({ user_id: anna.id, title: "Hello", votes: 9, published_at: new Date() });
    await Post.create({ user_id: anna.id, title: "Pinned", votes: 1 });
    await Post.create({ user_id: anna.id, title: "Draft", votes: 4 });
    await Post.create({ user_id: bella.id, title: "Elsewhere", votes: 12, published_at: new Date() });

    return { anna, bella };
}

describe("oldest", () => {
    it("orders every load oldest first, by created_at or by the column given", async () => {
        const { anna, bella } = await seed();

        const readers = await expectSql(
            () => Reader.with("oldPosts", "lowPosts").orderBy("id").get(),
            [
                'select "users".* from "users" where "users"."deleted_at" is null order by "id" asc',
                `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id}) order by "posts"."created_at" asc`,
                `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id}) order by "votes" asc`
            ]
        );

        expect(readers.map((r) => r.lowPosts.map((p) => p.title))).toEqual([["Pinned", "Draft", "Hello"], ["Elsewhere"]]);
        expect((await anna.related("lowPosts").pluck("title")).all()).toEqual(["Pinned", "Draft", "Hello"]);
    });
});

describe("withoutGlobalScope", () => {
    it("leaves a global scope of the related model out of every load", async () => {
        const { anna, bella } = await seed();

        const readers = await expectSql(
            () => Reader.with("articles", "allArticles").where("name", "Anna").get(),
            [
                'select "users".* from "users" where "name" = ? and "users"."deleted_at" is null',
                `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}) and "published_at" is not null`,
                `select "posts".* from "posts" where "posts"."user_id" in (${anna.id})`
            ]
        );

        expect(titles(readers[0]!.articles)).toEqual(["Hello"]);
        expect(titles(readers[0]!.allArticles)).toEqual(["Draft", "Hello", "Pinned"]);
        expect(await anna.related("allArticles").count()).toBe(3);
        expect(await bella.related("articles").count()).toBe(1);
    });

    it("in counts and in whereHas too", async () => {
        await seed();

        const counted = await Reader.withCount("articles", "allArticles").orderBy("name").get();
        expect(counted.map((r) => [r.name, r.getAttribute("articles_count"), r.getAttribute("allArticles_count")])).toEqual([
            ["Anna", 1, 3],
            ["Bella", 1, 1]
        ]);

        expect(names(await Reader.whereHas("allArticles", (q) => q.whereNull("published_at")).get())).toEqual(["Anna"]);
        expect(await Reader.whereHas("articles", (q) => q.whereNull("published_at")).count()).toBe(0);
    });
});

describe("whereNull and whereIn", () => {
    it("constrain every load, count and relation query", async () => {
        const { anna, bella } = await seed();

        const readers = await expectSql(
            () => Reader.with("drafts", "chosen").orderBy("id").get(),
            [
                'select "users".* from "users" where "users"."deleted_at" is null order by "id" asc',
                `select "posts".* from "posts" where "published_at" is null and "posts"."user_id" in (${anna.id}, ${bella.id})`,
                `select "posts".* from "posts" where "title" in (?, ?, ?) and "posts"."user_id" in (${anna.id}, ${bella.id})`
            ]
        );

        expect(readers.map((r) => [titles(r.drafts), titles(r.chosen)])).toEqual([
            [
                ["Draft", "Pinned"],
                ["Draft", "Hello"]
            ],
            [[], ["Elsewhere"]]
        ]);
        expect(await anna.related("drafts").count()).toBe(2);
        expect(titles(await bella.related("chosen").get())).toEqual(["Elsewhere"]);
        expect((await Reader.withCount("drafts").orderBy("id").get()).map((r) => r.getAttribute("drafts_count"))).toEqual([2, 0]);
    });
});

describe("chaperone without a name", () => {
    it("guesses the inverse from the parent class's name, and sets it on the children it loads", async () => {
        class Nation extends Model.table("countries") {
            static override timestamps = false;
            static override guarded: readonly string[] = [];

            declare users: Collection<User>;

            /**
             * The nation's users, each given the nation as its "nation" relation.
             */
            relations() {
                return { users: this.hasMany(() => User, "country_id").chaperone() };
            }
        }

        const gb = await Nation.create({ name: "United Kingdom", code: "GB" });
        await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });

        const nation = (await Nation.with("users").find(gb.id))!;

        expect(nation.users[0]!.getRelation("nation")).toBe(nation);
    });
});

describe("a definition's own pieces", () => {
    it("newRelatedQuery is the related query with the definition's constraints in one group", async () => {
        const { anna } = await seed();
        const picks = Reader.relation("picks") as Relation;

        // alone, the group needs no brackets
        const all = await expectSql(() => picks.newRelatedQuery().get(), 'select "posts".* from "posts" where "votes" > ? or "title" = ?');
        expect(titlesOf(all)).toEqual(["Elsewhere", "Hello", "Pinned"]);

        const own = await expectSql(
            () => picks.newRelatedQuery().where("user_id", anna.id).get(),
            'select "posts".* from "posts" where ("votes" > ? or "title" = ?) and "user_id" = ?'
        );
        expect(titlesOf(own)).toEqual(["Hello", "Pinned"]);

        await expectSql(() => (User.relation("posts") as Relation).newRelatedQuery().get(), 'select "posts".* from "posts"');
    });

    it("newRelatedQuery keeps the related model's global scopes, unless the definition leaves one out", async () => {
        await seed();

        const articles = await expectSql(
            () => (Reader.relation("articles") as Relation).newRelatedQuery().get(),
            'select "posts".* from "posts" where "published_at" is not null'
        );
        expect(titlesOf(articles)).toEqual(["Elsewhere", "Hello"]);

        expect(await (Reader.relation("allArticles") as Relation).newRelatedQuery().count()).toBe(4);
    });

    it("getConstraints gives a copy of the constraints the definition adds", () => {
        const picks = Reader.relation("picks") as Relation;
        const constraints = picks.getConstraints();

        expect(constraints).toHaveLength(2);
        expect(constraints.every((constraint) => typeof constraint === "function")).toBe(true);
        expect((User.relation("posts") as Relation).getConstraints()).toEqual([]);

        constraints.push(() => undefined);
        expect(picks.getConstraints()).toHaveLength(2);
        expect(picks.getConstraints()).not.toBe(picks.getConstraints());
    });

    it("relatedClass gives the related class, or says the class isn't defined", async () => {
        expect((User.relation("posts") as Relation).relatedClass()).toBe(Post);
        expect((Reader.relation("articles") as Relation).relatedClass()).toBe(Article);

        const message = "Relation [broken] of [Reader] points at a class that isn't defined yet (check the import).";
        expect(() => (Reader.relation("broken") as Relation).relatedClass()).toThrow(message);

        await seed();
        await expect(Reader.with("broken").get()).rejects.toThrow(message);
    });
});

describe("relations() entries that aren't relations", () => {
    it("are refused when the model first boots or its relations are read, naming the entry", () => {
        class Misnamed extends Model.table("users") {
            declare posts: Collection<Post>;

            /**
             * One relation and one value that isn't a relation.
             */
            relations() {
                return { posts: this.hasMany(() => Post, "user_id"), label: "posts" as never };
            }
        }

        const message = "relations() of [Misnamed]: [label] isn't a relation (use this.hasMany(...), this.belongsTo(...) …).";

        expect(() => Misnamed.query()).toThrow(message);
        expect(() => Misnamed.relation("posts")).toThrow(message);
    });

    it("a relation named like a method or accessor of the model is refused when the model boots", () => {
        class Clashing extends Model.table("users") {
            /**
             * A relation that takes the name of the model's save() method.
             */
            relations() {
                return { save: this.hasMany(() => Post, "user_id") };
            }
        }

        expect(() => Clashing.query()).toThrow(
            "Relation [save] of model [Clashing] has the name of a method or accessor of the model; rename one of them."
        );
    });
});
