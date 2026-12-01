import { afterEach, describe, expect, it } from "vitest";
import { useDatabase } from "#tests/support/db";
import { recordEvents } from "#tests/support/helpers";
import { Post, User } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * The ways a query makes a model besides create(): incrementOrCreate, createOrRestore, createQuietly,
 * forceCreateQuietly, and the attributes withAttributes() gives every model the query makes.
 */

afterEach(() => {
    User.flushEventListeners();
    Post.flushEventListeners();
});

/**
 * Anna (10 votes), Bella (5) and Chris (3 votes, soft-deleted); Anna's post "Hello" (10 votes).
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 3 });
    await chris.delete();
    const hello = await Post.create({ user_id: anna.id, title: "Hello", votes: 10 });

    return { anna, bella, chris, hello };
}

const saveEvents = ["creating", "created", "saving", "saved"] as const;

describe("find-or-create within a query that holds an orWhere", () => {
    // Bella (5 votes), or a user named "Nobody": only Bella
    const query = () => User.where("votes", 5).orWhere("name", "Nobody");

    it("firstOrCreate, updateOrCreate and incrementOrCreate look for the attributes among the query's rows only", async () => {
        const { anna, bella } = await seed();

        const made = await query().firstOrCreate({ name: "Anna" }, { email: "anna2@example.com" });
        expect([made.wasRecentlyCreated, made.email]).toEqual([true, "anna2@example.com"]);

        const updated = await query().updateOrCreate({ name: "Anna" }, { votes: 1, email: "anna3@example.com" });
        expect([updated.wasRecentlyCreated, updated.votes]).toEqual([true, 1]);
        expect((await User.findOrFail(anna.id)).votes).toBe(10);
        expect((await User.findOrFail(bella.id)).votes).toBe(5);

        const stepped = await query()
            .incrementOrCreate({ email: anna.email }, "votes", 1, 1, { name: "Anna" })
            .catch((error: Error) => error);
        expect(stepped).toBeInstanceOf(Error);
        expect((await User.findOrFail(anna.id)).votes).toBe(10);
        expect((await User.findOrFail(bella.id)).votes).toBe(5);
    });

    it("createOrFirst reads the existing row among the query's rows only", async () => {
        const { anna } = await seed();

        await expect(query().createOrFirst({ email: anna.email }, { name: "Anna" })).rejects.toThrow(/unique|duplicate/i);
    });

    it("updateOrInsert updates a row only among the query's rows", async () => {
        const { anna } = await seed();

        await Post.create({ user_id: anna.id, title: "Second", votes: 3 });

        // updateOrInsert writes rows as they are, so the new one needs its timestamps
        const now = new Date();
        await Post.where("votes", 3)
            .orWhere("title", "Nope")
            .updateOrInsert({ title: "Hello" }, { user_id: anna.id, body: "new", created_at: now, updated_at: now });

        expect((await Post.where("title", "Hello").orderBy("id").pluck("body")).all()).toEqual([null, "new"]);
        expect(await Post.where("title", "Second").value("body")).toBeNull();
    });
});

describe("incrementOrCreate", () => {
    it("creates the row with the column at its default when nothing matches", async () => {
        await seed();

        const dan = await User.incrementOrCreate({ email: "dan@example.com" }, "votes", 5, 2, { name: "Dan" });
        expect([dan.exists, dan.wasRecentlyCreated, dan.votes, dan.name]).toEqual([true, true, 5, "Dan"]);
        expect(await User.where("email", "dan@example.com").value("votes")).toBe(5);
    });

    it("adds the step to the first match and sets the extra columns", async () => {
        const { anna } = await seed();

        const counted = await User.incrementOrCreate({ email: "anna@example.com" }, "votes", 5, 2, { status: "busy" });
        expect([counted.id, counted.wasRecentlyCreated, counted.votes, counted.status]).toEqual([anna.id, false, 12, "busy"]);

        const row = (await User.find(anna.id))!;
        expect([row.votes, row.status]).toEqual([12, "busy"]);
        expect(await User.count()).toBe(2);
    });

    it("adds one by default", async () => {
        await seed();

        expect((await User.incrementOrCreate({ email: "anna@example.com" }, "votes")).votes).toBe(11);
    });

    it("on a relation, matches the parent's rows and creates with the parent's key", async () => {
        const { anna, bella, hello } = await seed();

        const bumped = await anna.related("posts").incrementOrCreate({ title: "Hello" }, "votes");
        expect([bumped.id, bumped.votes]).toEqual([hello.id, 11]);

        const fresh = await bella.related("posts").incrementOrCreate({ title: "Hello" }, "votes", 1);
        expect([fresh.wasRecentlyCreated, fresh.user_id, fresh.votes]).toEqual([true, bella.id, 1]);
        expect((await Post.findOrFail(hello.id)).votes).toBe(11);
    });

    it("doesn't match a soft-deleted row, so the insert meets its unique key and fails", async () => {
        const { chris } = await seed();

        await expect(User.incrementOrCreate({ email: "chris@example.com" }, "votes", 1, 1, { name: "Chris" })).rejects.toThrow();

        const row = (await User.withTrashed().find(chris.id))!;
        expect([row.votes, row.trashed()]).toEqual([3, true]);
        expect(await User.withTrashed().count()).toBe(3);
    });
});

describe("createOrRestore", () => {
    it("creates the model when no row has its unique key", async () => {
        await seed();

        const dan = await User.createOrRestore({ email: "dan@example.com" }, { name: "Dan" });
        expect([dan.exists, dan.wasRecentlyCreated, dan.name, dan.trashed()]).toEqual([true, true, "Dan", false]);
    });

    it("restores the soft-deleted row its unique key points at, keeping that row's values", async () => {
        const { chris } = await seed();
        const events = recordEvents(User);

        const back = await User.createOrRestore({ email: "chris@example.com" }, { name: "Christopher" });
        expect([back.id, back.name, back.trashed()]).toEqual([chris.id, "Chris", false]);
        expect([events.count("restoring"), events.count("restored")]).toEqual([1, 1]);
        expect(await User.withTrashed().count()).toBe(3);
        expect(await User.onlyTrashed().count()).toBe(0);
    });

    it("returns a live row as it is, without writing to it", async () => {
        const { anna } = await seed();

        const { result, statements } = await sqlOf(() => User.query().createOrRestore({ email: "anna@example.com" }, { name: "Other" }));
        expect([result.id, result.name, result.trashed()]).toEqual([anna.id, "Anna", false]);
        expect(statements.filter((statement) => statement.startsWith("update"))).toEqual([]);
    });
});

describe("createQuietly", () => {
    it("saves the model without firing its events", async () => {
        const { anna } = await seed();
        const events = recordEvents(Post);

        const post = await Post.createQuietly({ user_id: anna.id, title: "Quiet", votes: 1 });
        expect([post.exists, post.wasRecentlyCreated, typeof post.id]).toEqual([true, true, "number"]);
        expect(post.created_at).toBeInstanceOf(Date);
        expect(saveEvents.map((event) => events.count(event))).toEqual([0, 0, 0, 0]);
        expect((await Post.findOrFail(post.id)).title).toBe("Quiet");
    });

    it("leaves the events on for the writes after it", async () => {
        const { anna } = await seed();
        const created: string[] = [];
        Post.created((post) => {
            created.push(post.title);
        });

        await Post.query().createQuietly({ user_id: anna.id, title: "Quiet" });
        await Post.create({ user_id: anna.id, title: "Loud" });

        expect(created).toEqual(["Loud"]);
    });

    it("still touches the parents the model touches", async () => {
        const { anna } = await seed();
        await User.where("id", anna.id).update({ updated_at: new Date("2020-01-01T00:00:00Z") });

        await Post.createQuietly({ user_id: anna.id, title: "Quiet" });

        expect((await User.findOrFail(anna.id)).updated_at.getTime()).toBeGreaterThan(new Date("2020-01-02T00:00:00Z").getTime());
    });

    it("on a relation, saves the model with the parent's key", async () => {
        const { bella } = await seed();
        const events = recordEvents(Post);

        const post = await bella.related("posts").createQuietly({ title: "Mine" });
        expect(post.user_id).toBe(bella.id);
        expect(events.count("created")).toBe(0);
        expect(await bella.related("posts").count()).toBe(1);
    });
});

describe("forceCreateQuietly", () => {
    it("saves attributes that aren't fillable, without firing events", async () => {
        await seed();
        const events = recordEvents(User);

        const gone = await User.forceCreateQuietly({ name: "Dan", email: "dan@example.com", deleted_at: new Date("2020-01-01T00:00:00Z") });
        expect([gone.exists, gone.trashed()]).toEqual([true, true]);
        expect(saveEvents.map((event) => events.count(event))).toEqual([0, 0, 0, 0]);
        expect(await User.onlyTrashed().where("email", "dan@example.com").exists()).toBe(true);
    });

    it("still applies the model's casts", async () => {
        await seed();

        await User.query().forceCreateQuietly({ name: "Dan", email: "dan@example.com", password: "secret" });

        const stored = await User.where("email", "dan@example.com").value("password");
        expect(stored).not.toBe("secret");
        expect(String(stored).length).toBeGreaterThan(20);
    });

    it("on a relation, keeps the parent's key over one given in the attributes", async () => {
        const { anna, bella } = await seed();

        const post = await anna.related("posts").forceCreateQuietly({ title: "Moved", user_id: bella.id });
        expect(post.user_id).toBe(anna.id);
        expect((await Post.findOrFail(post.id)).user_id).toBe(anna.id);
    });
});

describe("withAttributes", () => {
    it("gives every model the query makes the attributes", async () => {
        const { anna } = await seed();
        const pinned = Post.query().withAttributes({ votes: 42 });

        const made = await pinned.create({ user_id: anna.id, title: "Pinned" });
        expect((await Post.findOrFail(made.id)).votes).toBe(42);
        expect(pinned.make({ title: "Draft" }).toJSON()).toEqual({ votes: 42, title: "Draft" });
        expect(pinned.newModelInstance().votes).toBe(42);
    });

    it("adds them to the conditions too, unless told not to, so the query finds what it makes", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Low", votes: 1 });
        const pinned = Post.query().withAttributes({ votes: 10 });

        expect((await pinned.get()).map((post) => post.title)).toEqual(["Hello"]);
        expect((await Post.query().withAttributes({ votes: 10 }, true).get()).map((post) => post.title)).toEqual(["Hello"]);

        const draft = await pinned.firstOrNew({ title: "Zed" });
        expect(draft.toJSON()).toEqual({ votes: 10, title: "Zed" });
    });

    it("names its conditions with the table, so a join with a column of the same name is no trouble", async () => {
        await seed();

        const query = Post.query().join("users", "users.id", "=", "posts.user_id").select("posts.*").withAttributes({ votes: 10 });
        const { result, statements } = await sqlOf(() => query.get());

        expect(result.map((post) => post.title)).toEqual(["Hello"]);
        expect(statements).toEqual([
            'select "posts".* from "posts" inner join "users" on "users"."id" = "posts"."user_id" where "posts"."votes" = ?'
        ]);
    });

    it("leaves the conditions alone when told not to add them", async () => {
        const { anna } = await seed();
        await Post.create({ user_id: anna.id, title: "Low", votes: 1 });

        expect(await Post.query().withAttributes({ votes: 10 }, false).count()).toBe(2);
    });
});
