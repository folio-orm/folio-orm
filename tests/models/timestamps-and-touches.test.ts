import { describe, expect, it } from "vitest";
import { Model, RelationNotFoundException } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Country, Log, Post, Role, User } from "#tests/support/models";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Timestamps and touches: touchOwners, updateTimestamps, usesTimestamps on a model and its class, freshTimestamp, and
 * the switches that turn timestamps and touches off while a function runs (withoutTimestamps, withoutTouching,
 * withoutTouchingOn) with isIgnoringTouch, which tells whether a class is left untouched here.
 */

/** A user model of its own, to see that a switch for User covers the classes that extend it. */
class Member extends User {}

/** A post model whose touches names a relation it doesn't have. */
class Stray extends Model.table("posts") {
    static override touches = ["owner"];
}

/** A user model on a connection that isn't registered. */
class Elsewhere extends Model.table("users") {
    static override connection = "nowhere";
}

/** The touch of a post's author, the update that follows every post write: a soft-deleted author is touched too. */
const touchAuthor = 'update "users" set "updated_at" = ? where "users"."id" = ?';

/** The update of a post's title. */
const updateTitle = 'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" = ?';

/** A time long past, to see a timestamp move. */
const past = new Date("2020-01-01T00:00:00.000Z");

/**
 * Anna, her updated_at set long ago, and her post "Hello", both read back from the database.
 */
async function seed(): Promise<{ author: User; post: Post }> {
    const created = await User.create({ name: "Anna", email: "anna@example.com" });
    const post = await Post.create({ user_id: created.id, title: "Hello" });
    const author = await User.findOrFail(created.id);

    author.updated_at = past;
    await author.save();

    return { author, post: await Post.findOrFail(post.id) };
}

/**
 * When a user's row was last updated.
 */
async function updatedAt(id: number): Promise<number> {
    return (await User.withTrashed().findOrFail(id)).updated_at.getTime();
}

describe("touchOwners", () => {
    it("moves the updated_at of each parent named in touches", async () => {
        const { author, post } = await seed();

        const result = await expectSql(() => post.touchOwners(), touchAuthor);

        expect(result).toBeUndefined();
        expect(await updatedAt(author.id)).toBeGreaterThan(past.getTime());
    });

    it("sends nothing for a model without touches, or without the parent's key", async () => {
        const { author } = await seed();

        expect((await sqlOf(() => author.touchOwners())).statements).toEqual([]);
        expect((await sqlOf(() => new Post({ title: "Draft" }).touchOwners())).statements).toEqual([]);
    });

    it("moves a soft-deleted parent on too: a touch leaves the parent's global scopes out", async () => {
        const { author, post } = await seed();
        await author.delete();
        await User.withTrashed().whereKey(author.id).update({ updated_at: past });

        await expectSql(() => post.touchOwners(), touchAuthor);

        expect(await updatedAt(author.id)).toBeGreaterThan(past.getTime());
    });

    it("refuses a name in touches that isn't one of the model's relations when the class boots, before anything is saved", async () => {
        const { statements } = await sqlOf(async () => {
            expect(() => new Stray()).toThrow(RelationNotFoundException);
            expect(() => Stray.query()).toThrow("Call to undefined relationship [owner] on model [Stray].");
            await expect(async () => Stray.create({ title: "Lost" } as never)).rejects.toThrow(RelationNotFoundException);
        });

        expect(statements).toEqual([]);
    });

    it("moves the related rows of a hasOne, hasMany, morphMany, through or one-of-many relation on, within the relation's conditions", async () => {
        /** A user whose saves touch their posts, published posts, profile, latest post and comments. */
        class Writer extends User {
            static override touches = ["publishedPosts", "profile", "latestPost"];
        }

        /** A country whose saves touch its users and, through them, their posts. */
        class Nation extends Country {
            static override touches = ["users", "posts"];
        }

        /** A post whose saves touch its comments. */
        class Thread extends Post {
            static override touches = ["comments"];
        }

        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        const draft = await Post.create({ user_id: anna.id, title: "Draft" });
        const published = await Post.create({ user_id: anna.id, title: "Out", published_at: past });
        const other = await Post.create({ user_id: bella.id, title: "Bella's", published_at: past });
        await Post.query().update({ updated_at: past });
        await User.query().update({ updated_at: past });

        /** Whether each of these posts' updated_at moved on from long ago. */
        const moved = async (...ids: number[]) =>
            (await Post.query().whereKey(ids).orderBy("id").get()).map((post) => post.updated_at.getTime() > past.getTime());

        const writer = await Writer.findOrFail(anna.id);
        writer.votes = 3;
        await writer.save();

        // publishedPosts: only the published one; latestPost: the newest one, which is the published one too
        expect(await moved(draft.id, published.id, other.id)).toEqual([false, true, false]);

        await Post.query().update({ updated_at: past });
        const nation = await Nation.findOrFail(gb.id);
        nation.name = "Great Britain";
        await nation.save();

        expect(await moved(draft.id, published.id, other.id)).toEqual([true, true, false]);
        expect(await updatedAt(anna.id)).toBeGreaterThan(past.getTime());
        expect(await updatedAt(bella.id)).toBe(past.getTime());

        const comment = await draft.related("comments").create({ body: "Nice", user_id: bella.id });
        await Post.query().update({ updated_at: past });
        const thread = await Thread.findOrFail(draft.id);
        thread.title = "Still a draft";
        // the comments relation's own conditions: its key, as a relation query writes it, and its type
        await expectSql(
            () => thread.save(),
            [
                'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" = ?',
                'update "comments" set "updated_at" = ? where "comments"."commentable_id" = ? and "comments"."commentable_id" is not null and "comments"."commentable_type" = ?'
            ]
        );
        expect(comment.id).toBeGreaterThan(0);
    });

    it("leaves out the parents of a class inside withoutTouching", async () => {
        const { author, post } = await seed();

        const { statements } = await sqlOf(() => User.withoutTouching(() => post.touchOwners()));

        expect(statements).toEqual([]);
        expect(await updatedAt(author.id)).toBe(past.getTime());
    });
});

describe("updateTimestamps", () => {
    it("sets a new model's created_at and updated_at to the same time, and sends nothing", async () => {
        const user = new User({ name: "Anna", email: "anna@example.com" });
        const before = Date.now() - 1000;

        const { result, statements } = await sqlOf(async () => user.updateTimestamps());

        expect(result).toBe(user);
        expect(statements).toEqual([]);
        expect(user.created_at).toBeInstanceOf(Date);
        expect(user.created_at.getTime()).toBeGreaterThanOrEqual(before);
        expect(user.updated_at).toBe(user.created_at);
    });

    it("moves only updated_at on a model in the database", async () => {
        const { author } = await seed();
        const created = author.created_at;

        author.updateTimestamps();

        expect(author.updated_at.getTime()).toBeGreaterThan(past.getTime());
        expect(author.created_at).toBe(created);
        expect(Object.keys(author.getDirty())).toEqual(["updated_at"]);
    });

    it("keeps a timestamp set by hand", () => {
        const user = new User({ name: "Anna", email: "anna@example.com" });
        user.created_at = past;
        user.updated_at = past;

        user.updateTimestamps();

        expect([user.created_at, user.updated_at]).toEqual([past, past]);
    });

    it("sets only created_at on a model without an updated-at column", () => {
        const log = new Log({ message: "Started" });

        log.updateTimestamps();

        expect(log.created_at).toBeInstanceOf(Date);
        expect(log.hasAttribute("updated_at")).toBe(false);
    });
});

describe("usesTimestamps", () => {
    it("is the class's timestamps setting, on the class and on its models", () => {
        expect([User.usesTimestamps(), new User().usesTimestamps()]).toEqual([true, true]);
        expect([Country.usesTimestamps(), new Country().usesTimestamps()]).toEqual([false, false]);
    });

    it("is false inside the class's withoutTimestamps, for it and the classes that extend it", () => {
        const inside = User.withoutTimestamps(() => [
            User.usesTimestamps(),
            new User().usesTimestamps(),
            Member.usesTimestamps(),
            Post.usesTimestamps()
        ]);

        expect(inside).toEqual([false, false, false, true]);
        expect(User.usesTimestamps()).toBe(true);
    });

    it("is false for every class inside Model.withoutTimestamps", () => {
        expect(Model.withoutTimestamps(() => [User.usesTimestamps(), Post.usesTimestamps(), Role.usesTimestamps()])).toEqual([false, false, false]);
    });
});

describe("freshTimestamp", () => {
    it("is the current time", () => {
        const before = Date.now() - 1000;
        const now = User.freshTimestamp();

        expect(now).toBeInstanceOf(Date);
        expect(now.getTime()).toBeGreaterThanOrEqual(before);
        expect(now.getTime()).toBeLessThanOrEqual(Date.now());
    });

    it.runIf(dialect === "mysql")("drops the milliseconds on MySQL, whose datetime keeps seconds", () => {
        expect(User.freshTimestamp().getMilliseconds()).toBe(0);
    });

    it.skipIf(dialect === "mysql")("keeps the milliseconds on the other databases", () => {
        expect(Date.now() - User.freshTimestamp().getTime()).toBeLessThan(50);
    });

    it("works for a class whose connection isn't registered yet, with the milliseconds kept", () => {
        const now = Elsewhere.freshTimestamp();

        expect(now).toBeInstanceOf(Date);
        expect(Date.now() - now.getTime()).toBeLessThan(50);
    });
});

describe("withoutTimestamps", () => {
    it("lets a save inside leave updated_at as it is", async () => {
        const { author } = await seed();

        await User.withoutTimestamps(async () => {
            author.status = "away";

            await expectSql(() => author.save(), 'update "users" set "status" = ? where "users"."id" = ?');
        });

        expect(await updatedAt(author.id)).toBe(past.getTime());
    });

    it("lets an insert inside leave the timestamps empty", async () => {
        await Role.withoutTimestamps(() => Role.create({ name: "admin" }));

        const role = await Role.firstOrFail();

        expect([role.created_at, role.updated_at]).toEqual([null, null]);
    });

    it("covers query writes too", async () => {
        const { author } = await seed();

        await User.withoutTimestamps(() =>
            expectSql(
                () => User.where("id", author.id).update({ votes: 2 }),
                'update "users" set "votes" = ? where "id" = ? and "users"."deleted_at" is null'
            )
        );
    });

    it("leaves other classes their timestamps, and the class's models aren't touched", async () => {
        const { author, post } = await seed();

        await User.withoutTimestamps(async () => {
            post.title = "Changed";

            // the post's own update still sets its updated_at
            await expectSql(() => post.save(), updateTitle);
        });

        expect(await updatedAt(author.id)).toBe(past.getTime());
    });

    it("returns what the function returns", async () => {
        expect(User.withoutTimestamps(() => 42)).toBe(42);
        expect(await User.withoutTimestamps(async () => "done")).toBe("done");
    });

    it("holds only inside the function, not in code running beside it", async () => {
        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        const inside = User.withoutTimestamps(async () => {
            await gate;

            return User.usesTimestamps();
        });
        const beside = User.usesTimestamps();
        release();

        expect([await inside, beside]).toEqual([false, true]);
    });
});

describe("withoutTouching", () => {
    it("leaves a parent class untouched by what is saved inside", async () => {
        const { author, post } = await seed();

        await User.withoutTouching(async () => {
            post.title = "Changed";

            await expectSql(() => post.save(), updateTitle);
        });

        expect(await updatedAt(author.id)).toBe(past.getTime());
    });

    it("covers deletes too", async () => {
        const { post } = await seed();

        await User.withoutTouching(() => expectSql(() => post.delete(), 'delete from "posts" where "posts"."id" = ?'));
    });

    it("on Model, turns every touch off", async () => {
        const { post } = await seed();

        await Model.withoutTouching(async () => {
            post.title = "Changed";

            await expectSql(() => post.save(), updateTitle);
        });
    });

    it("on the child's class, leaves the parent's touch alone", async () => {
        const { post } = await seed();

        await Post.withoutTouching(async () => {
            post.title = "Changed";

            await expectSql(() => post.save(), [updateTitle, touchAuthor]);
        });
    });

    it("returns what the function returns, and touches go on after it", async () => {
        const { post } = await seed();

        expect(await User.withoutTouching(async () => "done")).toBe("done");

        post.title = "Changed";
        await expectSql(() => post.save(), [updateTitle, touchAuthor]);
    });
});

describe("withoutTouchingOn", () => {
    it("leaves models of the classes listed untouched", async () => {
        const { post } = await seed();

        await Model.withoutTouchingOn([User], async () => {
            post.title = "Changed";

            await expectSql(() => post.save(), updateTitle);
        });
    });

    it('takes "all" for every class', () => {
        expect(Model.withoutTouchingOn("all", () => [User.isIgnoringTouch(), Post.isIgnoringTouch(), Role.isIgnoringTouch()])).toEqual([
            true,
            true,
            true
        ]);
    });

    it("adds to the classes already left out, and an empty list adds none", () => {
        const nested = User.withoutTouching(() =>
            Model.withoutTouchingOn([Post], () => [User.isIgnoringTouch(), Post.isIgnoringTouch(), Role.isIgnoringTouch()])
        );

        expect(nested).toEqual([true, true, false]);
        expect(Model.withoutTouchingOn([], () => User.isIgnoringTouch())).toBe(false);
    });
});

describe("isIgnoringTouch", () => {
    it("is false outside withoutTouching", () => {
        expect([User.isIgnoringTouch(), Post.isIgnoringTouch()]).toEqual([false, false]);
    });

    it("is true for a class without timestamps, or without an updated-at column, which a touch has nothing to move on", () => {
        expect([Country.isIgnoringTouch(), Role.isIgnoringTouch(), Log.isIgnoringTouch()]).toEqual([true, false, true]);
    });

    it("is true inside for the class and the classes that extend it, and false for others", () => {
        expect(User.withoutTouching(() => [User.isIgnoringTouch(), Member.isIgnoringTouch(), Post.isIgnoringTouch()])).toEqual([true, true, false]);
    });

    it("is true for every class inside Model.withoutTouching", () => {
        expect(Model.withoutTouching(() => [User.isIgnoringTouch(), Post.isIgnoringTouch()])).toEqual([true, true]);
    });

    it("holds only inside the function", async () => {
        await User.withoutTouching(async () => {
            await Promise.resolve();

            expect(User.isIgnoringTouch()).toBe(true);
        });

        expect(User.isIgnoringTouch()).toBe(false);
    });
});
