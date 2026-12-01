import { afterEach, describe, expect, it } from "vitest";
import { transaction, transactionLevel, type ModelEvent } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Order, Post, User } from "#tests/support/models";
import { names, titles } from "#tests/support/helpers";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Writes that fire no events: saveQuietly, updateQuietly, deleteQuietly, forceDeleteQuietly, restoreQuietly,
 * touchQuietly, incrementQuietly, decrementQuietly and replicateQuietly. And writes that run in a transaction and throw
 * when they don't happen: saveOrFail, updateOrFail and deleteOrFail.
 */

afterEach(() => {
    User.flushEventListeners();
    Post.flushEventListeners();
});

/** The touch of a post's author, the update that follows every post write. */
const touchAuthor = 'update "users" set "updated_at" = ? where "users"."id" = ?';

/** A time long past, to see a timestamp move. */
const past = new Date("2020-01-01T00:00:00.000Z");

/**
 * Listen for every event of a model class, and list the events in the order they fire.
 */
function heard(Class: typeof User | typeof Post): ModelEvent[] {
    const events: ModelEvent[] = [];
    const registrars = Class as unknown as Record<ModelEvent, (listener: () => void) => void>;

    for (const event of Class.getObservableEvents()) {
        registrars[event].call(Class, () => {
            events.push(event);
        });
    }

    return events;
}

/**
 * Anna, a user with one vote, read back from the database so she holds every column on every database.
 */
async function anna(): Promise<User> {
    const created = await User.create({ name: "Anna", email: "anna@example.com", votes: 1 });

    return User.findOrFail(created.id);
}

/**
 * Anna's post "Hello", read back from the database.
 */
async function hello(): Promise<{ author: User; post: Post }> {
    const author = await anna();
    const created = await Post.create({ user_id: author.id, title: "Hello", body: "First post" });

    return { author, post: await Post.findOrFail(created.id) };
}

describe("saveQuietly", () => {
    it("inserts a new model without firing any event", async () => {
        const events = heard(User);
        const user = new User({ name: "Anna", email: "anna@example.com" });

        expect(await user.saveQuietly()).toBe(true);

        expect(events).toEqual([]);
        expect(user.exists).toBe(true);
        expect(user.wasRecentlyCreated).toBe(true);
        expect((await User.findOrFail(user.id)).name).toBe("Anna");
    });

    it("updates the changed columns with the SQL save() sends, without events", async () => {
        const user = await anna();
        const events = heard(User);

        user.votes = 4;

        await expectSql(() => user.saveQuietly(), 'update "users" set "votes" = ?, "updated_at" = ? where "users"."id" = ?');
        expect(events).toEqual([]);
        expect((await User.findOrFail(user.id)).votes).toBe(4);
    });

    it("saves even when a saving listener would cancel, since it doesn't run", async () => {
        User.saving(() => false);

        const user = new User({ name: "Anna", email: "anna@example.com" });

        expect(await user.saveQuietly()).toBe(true);
        expect(await User.count()).toBe(1);
        expect(await new User({ name: "Bella", email: "bella@example.com" }).save()).toBe(false);
    });

    it("sends nothing for a model with no changes", async () => {
        const user = await anna();

        const { result, statements } = await sqlOf(() => user.saveQuietly());

        expect(result).toBe(true);
        expect(statements).toEqual([]);
    });

    it("still touches the owners in touches, which is no event, unless touch is false", async () => {
        const { post } = await hello();

        post.title = "Changed";
        await expectSql(() => post.saveQuietly(), ['update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" = ?', touchAuthor]);

        post.title = "Changed again";
        await expectSql(() => post.saveQuietly({ touch: false }), 'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" = ?');
    });

    it("fires the events again once it's done", async () => {
        const user = await anna();
        const events = heard(User);

        user.votes = 2;
        await user.saveQuietly();
        user.votes = 3;
        await user.save();

        expect(events).toEqual(["saving", "updating", "updated", "saved"]);
    });
});

describe("updateQuietly", () => {
    it("fills and saves without firing any event", async () => {
        const user = await anna();
        const events = heard(User);

        await expectSql(
            () => user.updateQuietly({ votes: 7, status: "away" }),
            'update "users" set "votes" = ?, "status" = ?, "updated_at" = ? where "users"."id" = ?'
        );

        expect(events).toEqual([]);

        const fresh = await User.findOrFail(user.id);

        expect([fresh.votes, fresh.status]).toEqual([7, "away"]);
    });

    it("keeps to the mass-assignment rules: a guarded column is dropped", async () => {
        const user = await anna();

        await user.updateQuietly({ id: 99, votes: 2 });

        expect(user.id).toBe(1);
        expect((await User.findOrFail(1)).votes).toBe(2);
    });

    it("is false for a model that isn't in the database, and sends nothing", async () => {
        const user = new User({ name: "Anna", email: "anna@example.com" });

        const { result, statements } = await sqlOf(() => user.updateQuietly({ votes: 1 }));

        expect(result).toBe(false);
        expect(statements).toEqual([]);
        expect(await User.count()).toBe(0);
    });
});

describe("deleteQuietly", () => {
    it("soft deletes a model that soft deletes, without deleting, trashed or deleted", async () => {
        const user = await anna();
        const events = heard(User);

        await expectSql(() => user.deleteQuietly(), 'update "users" set "deleted_at" = ?, "updated_at" = ? where "users"."id" = ?');

        expect(events).toEqual([]);
        expect(user.trashed()).toBe(true);
        expect(await User.count()).toBe(0);
        expect((await User.withTrashed().findOrFail(user.id)).deleted_at).toBeInstanceOf(Date);
    });

    it("removes the row of a model without soft deletes, touching its owners first", async () => {
        const { post } = await hello();
        const events = heard(Post);

        await expectSql(() => post.deleteQuietly(), [touchAuthor, 'delete from "posts" where "posts"."id" = ?']);

        expect(events).toEqual([]);
        expect(post.exists).toBe(false);
        expect(await Post.count()).toBe(0);
    });

    it("deletes even when a deleting listener would cancel", async () => {
        const user = await anna();

        User.deleting(() => false);

        expect(await user.deleteQuietly()).toBe(true);
        expect(await User.count()).toBe(0);
    });

    it("is null for a model that isn't in the database, and sends nothing", async () => {
        const { result, statements } = await sqlOf(() => new User({ name: "Anna", email: "anna@example.com" }).deleteQuietly());

        expect(result).toBeNull();
        expect(statements).toEqual([]);
    });
});

describe("forceDeleteQuietly", () => {
    it("removes a soft-deleting model's row for good, without any event", async () => {
        const user = await anna();
        const events = heard(User);

        await expectSql(() => user.forceDeleteQuietly(), 'delete from "users" where "users"."id" = ?');

        expect(events).toEqual([]);
        expect(user.exists).toBe(false);
        expect(await User.withTrashed().count()).toBe(0);
    });

    it("removes a model that is already trashed", async () => {
        const user = await anna();
        await user.delete();

        expect(await user.forceDeleteQuietly()).toBe(true);
        expect(await User.withTrashed().count()).toBe(0);
    });

    it("deletes even when a forceDeleting listener would cancel", async () => {
        const user = await anna();

        User.forceDeleting(() => false);

        expect(await user.forceDeleteQuietly()).toBe(true);
        expect(await User.withTrashed().count()).toBe(0);
    });

    it("deletes a model without soft deletes as deleteQuietly does", async () => {
        const { post } = await hello();
        const events = heard(Post);

        expect(await post.forceDeleteQuietly()).toBe(true);

        expect(events).toEqual([]);
        expect(await Post.count()).toBe(0);
    });

    it("is null for a model that isn't in the database", async () => {
        expect(await new User({ name: "Anna", email: "anna@example.com" }).forceDeleteQuietly()).toBeNull();
    });
});

describe("restoreQuietly", () => {
    it("clears deleted_at and saves, without restoring, saving or restored", async () => {
        const user = await anna();
        await user.delete();
        const events = heard(User);

        const { result, statements } = await sqlOf(() => user.restoreQuietly());

        expect(result).toBe(true);
        expect(statements).toHaveLength(1);
        expect(statements[0]).toMatch(/^update "users" set .*"deleted_at" = \?.* where "users"\."id" = \?$/);
        expect(events).toEqual([]);
        expect(user.trashed()).toBe(false);
        expect((await User.findOrFail(user.id)).deleted_at).toBeNull();
    });

    it("restores even when a restoring listener would cancel", async () => {
        const user = await anna();
        await user.delete();

        User.restoring(() => false);

        expect(await user.restoreQuietly()).toBe(true);
        expect(await User.count()).toBe(1);
    });
});

describe("touchQuietly", () => {
    it("moves updated_at to now and saves it, without events", async () => {
        const user = await anna();
        user.updated_at = past;
        await user.save();
        const events = heard(User);

        await expectSql(() => user.touchQuietly(), 'update "users" set "updated_at" = ? where "users"."id" = ?');

        expect(events).toEqual([]);
        expect(user.updated_at.getTime()).toBeGreaterThan(past.getTime());
        expect((await User.findOrFail(user.id)).updated_at.getTime()).toBe(user.updated_at.getTime());
    });

    it("sets another timestamp column to now when given one", async () => {
        const { post } = await hello();
        const before = Date.now() - 1000;

        expect(await post.touchQuietly("published_at")).toBe(true);

        expect(post.published_at!.getTime()).toBeGreaterThanOrEqual(before);
        // posts.published_at has no cast of its own, and SQLite holds it as text
        const stored = await Post.withCasts({ published_at: "datetime" }).findOrFail(post.id);

        expect(stored.published_at!.getTime()).toBe(post.published_at!.getTime());
    });

    it("is false for a model without timestamps, and sends nothing", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });

        const { result, statements } = await sqlOf(() => gb.touchQuietly());

        expect(result).toBe(false);
        expect(statements).toEqual([]);
    });
});

describe("incrementQuietly and decrementQuietly", () => {
    it("add to a column in the database and on the model, without events", async () => {
        const user = await anna();
        const events = heard(User);

        const changed = await expectSql(
            () => user.incrementQuietly("votes", 2),
            'update "users" set "votes" = "votes" + ?, "updated_at" = ? where "users"."id" = ?'
        );

        expect(changed).toBe(1);
        expect(events).toEqual([]);
        expect(user.votes).toBe(3);
        expect(user.isDirty()).toBe(false);
        expect((await User.findOrFail(user.id)).votes).toBe(3);
    });

    it("take from a column, and set the extra columns with it", async () => {
        const user = await anna();
        await user.update({ votes: 10 });

        await expectSql(
            () => user.decrementQuietly("votes", 3, { status: "away" }),
            'update "users" set "status" = ?, "votes" = "votes" - ?, "updated_at" = ? where "users"."id" = ?'
        );

        expect([user.votes, user.status]).toEqual([7, "away"]);
        expect(user.isDirty()).toBe(false);

        const fresh = await User.findOrFail(user.id);

        expect([fresh.votes, fresh.status]).toEqual([7, "away"]);
    });

    it("write even when an updating listener would cancel", async () => {
        const user = await anna();

        User.updating(() => false);

        expect(await user.increment("votes")).toBe(false);
        expect(await user.incrementQuietly("votes")).toBe(1);
        expect(await user.decrementQuietly("votes", 5)).toBe(1);
        expect((await User.findOrFail(user.id)).votes).toBe(-3);
    });

    it("keep a decimal exact", async () => {
        const user = await anna();
        const order = await Order.create({ user_id: user.id, total: "10.25" });

        await order.incrementQuietly("total", "0.10");
        await order.decrementQuietly("total", "0.05");

        expect(order.total).toBe("10.30");
        expect((await Order.findOrFail(order.id)).total).toBe("10.30");
    });

    it("refuse a model that isn't in the database, and send nothing", async () => {
        await anna();
        const user = new User({ name: "Bella" }).forceFill({ id: 1 });

        const { statements } = await sqlOf(async () => {
            await expect(user.incrementQuietly("votes")).rejects.toThrow("increment() needs a User that is in the database, and this one isn't");
            await expect(user.decrementQuietly("votes")).rejects.toThrow("decrement() needs a User that is in the database, and this one isn't");
        });

        expect(statements).toEqual([]);
        expect((await User.findOrFail(1)).votes).toBe(1);
    });
});

describe("replicateQuietly", () => {
    it("makes an unsaved copy without the key or timestamps, and replicating doesn't fire", async () => {
        const { post } = await hello();
        const events = heard(Post);

        const copy = post.replicateQuietly();

        expect(events).toEqual([]);
        expect(copy).not.toBe(post);
        expect(copy.exists).toBe(false);
        expect(copy.getAttributes()).toEqual({ user_id: post.user_id, title: "Hello", body: "First post", published_at: null, votes: 0 });
    });

    it("leaves out the columns it is told to", async () => {
        const { post } = await hello();

        expect(post.replicateQuietly(["body", "votes"]).getAttributes()).toEqual({ user_id: post.user_id, title: "Hello", published_at: null });
    });

    it("gives a copy that saves as a new row", async () => {
        const { post } = await hello();

        const copy = post.replicateQuietly();
        copy.title = "Hello again";
        await copy.save();

        expect(copy.id).toBe(2);
        expect(titles(await Post.all())).toEqual(["Hello", "Hello again"]);
    });

    it("copies a JSON attribute as a value of its own, which saves as the same document", async () => {
        const user = await User.findOrFail((await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" } })).id);

        const copy = user.replicateQuietly();
        (copy.settings as { theme: string }).theme = "light";
        copy.email = "anna.copy@example.com";
        await copy.save();

        expect(user.settings).toEqual({ theme: "dark" });
        expect((await User.findOrFail(copy.id)).settings).toEqual({ theme: "light" });
    });

    it("differs from replicate(), which fires replicating", async () => {
        const { post } = await hello();
        const events = heard(Post);

        post.replicateQuietly();
        post.replicate();

        expect(events).toEqual(["replicating"]);
    });
});

describe("saveOrFail", () => {
    it("saves in a transaction and returns true", async () => {
        const levels: number[] = [];
        User.saving(() => {
            levels.push(transactionLevel());
        });

        const user = new User({ name: "Anna", email: "anna@example.com" });

        expect(await user.saveOrFail()).toBe(true);
        expect(levels).toEqual([1]);
        expect(await User.count()).toBe(1);
        expect(transactionLevel()).toBe(0);
    });

    it("throws when a listener cancels the save, and nothing is written", async () => {
        User.saving(() => false);

        await expect(new User({ name: "Anna", email: "anna@example.com" }).saveOrFail()).rejects.toThrow("The User model wasn't saved.");
        expect(await User.count()).toBe(0);
    });

    it("rolls back what a listener wrote before the save was cancelled", async () => {
        User.creating(async () => {
            await Country.create({ name: "United Kingdom", code: "GB" });

            return false;
        });

        await expect(new User({ name: "Anna", email: "anna@example.com" }).saveOrFail()).rejects.toThrow("The User model wasn't saved.");
        expect(await Country.count()).toBe(0);
    });

    it("rolls back the insert when a later listener throws, and throws that error", async () => {
        User.saved(() => {
            throw new Error("The audit log is down.");
        });

        await expect(new User({ name: "Anna", email: "anna@example.com" }).saveOrFail()).rejects.toThrow("The audit log is down.");
        expect(await User.count()).toBe(0);
    });

    it("throws for an update a listener cancels, and the row keeps its values", async () => {
        const user = await anna();
        User.updating(() => false);

        user.votes = 5;

        await expect(user.saveOrFail()).rejects.toThrow("The User model wasn't saved.");
        expect((await User.findOrFail(user.id)).votes).toBe(1);
    });

    it("inside a transaction, rolls back only its own work", async () => {
        User.creating(async (user) => {
            await Country.create({ name: `${user.name}'s country`, code: "XX" });

            return user.name !== "Blocked";
        });

        await transaction(async () => {
            await Country.create({ name: "United Kingdom", code: "GB" });

            await expect(new User({ name: "Blocked", email: "blocked@example.com" }).saveOrFail()).rejects.toThrow("The User model wasn't saved.");
            await new User({ name: "Anna", email: "anna@example.com" }).saveOrFail();
        });

        expect(names(await Country.all())).toEqual(["Anna's country", "United Kingdom"]);
        expect(names(await User.all())).toEqual(["Anna"]);
    });
});

describe("updateOrFail", () => {
    it("fills and saves in a transaction, and returns true", async () => {
        const user = await anna();
        const levels: number[] = [];
        User.updating(() => {
            levels.push(transactionLevel());
        });

        expect(await user.updateOrFail({ votes: 5, status: "away" })).toBe(true);

        expect(levels).toEqual([1]);

        const fresh = await User.findOrFail(user.id);

        expect([fresh.votes, fresh.status]).toEqual([5, "away"]);
    });

    it("drops guarded columns, as update() does", async () => {
        const user = await anna();

        await user.updateOrFail({ id: 99, votes: 2 });

        expect(user.id).toBe(1);
        expect((await User.findOrFail(1)).votes).toBe(2);
    });

    it("throws when a listener cancels, and the row keeps its values", async () => {
        const user = await anna();
        User.updating(() => false);

        await expect(user.updateOrFail({ votes: 5 })).rejects.toThrow("The User model wasn't saved.");
        expect((await User.findOrFail(user.id)).votes).toBe(1);
    });

    it("rolls back the update when a later listener throws", async () => {
        const user = await anna();
        User.updated(() => {
            throw new Error("The audit log is down.");
        });

        await expect(user.updateOrFail({ votes: 5 })).rejects.toThrow("The audit log is down.");
        expect((await User.findOrFail(user.id)).votes).toBe(1);
    });

    it("is false for a model that isn't in the database, and sends nothing", async () => {
        const user = new User({ name: "Anna", email: "anna@example.com" });

        const { result, statements } = await sqlOf(() => user.updateOrFail({ votes: 5 }));

        expect(result).toBe(false);
        expect(statements).toEqual([]);
        expect(user.votes).toBeUndefined();
    });

    it("takes update()'s options: touch false leaves the owners alone", async () => {
        const { post } = await hello();

        await expectSql(
            () => post.updateOrFail({ title: "Hello again" }, { touch: false }),
            'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" = ?'
        );
        expect((await Post.findOrFail(post.id)).title).toBe("Hello again");
    });
});

describe("deleteOrFail", () => {
    it("deletes in a transaction and returns true: a soft delete for a model that soft deletes", async () => {
        const user = await anna();
        const levels: number[] = [];
        User.deleting(() => {
            levels.push(transactionLevel());
        });

        expect(await user.deleteOrFail()).toBe(true);

        expect(levels).toEqual([1]);
        expect(user.trashed()).toBe(true);
        expect(await User.count()).toBe(0);
        expect(await User.withTrashed().count()).toBe(1);
    });

    it("removes the row of a model without soft deletes, touching its owners in the same transaction", async () => {
        const { post } = await hello();

        await expectSql(() => post.deleteOrFail(), [touchAuthor, 'delete from "posts" where "posts"."id" = ?']);
        expect(await Post.count()).toBe(0);
    });

    it("throws when a listener cancels the delete, and the row stays", async () => {
        const user = await anna();
        User.deleting(() => false);

        await expect(user.deleteOrFail()).rejects.toThrow("The User model wasn't deleted.");
        expect(await User.count()).toBe(1);
    });

    it("rolls back the delete when a later listener throws", async () => {
        const { post } = await hello();
        Post.deleted(() => {
            throw new Error("The audit log is down.");
        });

        await expect(post.deleteOrFail()).rejects.toThrow("The audit log is down.");
        expect(await Post.count()).toBe(1);
    });

    it("is false for a model that isn't in the database, and sends nothing", async () => {
        const { result, statements } = await sqlOf(() => new User({ name: "Anna", email: "anna@example.com" }).deleteOrFail());

        expect(result).toBe(false);
        expect(statements).toEqual([]);
    });

    it("inside a transaction, rolls back only its own work", async () => {
        const user = await anna();
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        User.deleting((model) => model.name !== "Anna");

        await transaction(async () => {
            await expect(user.deleteOrFail()).rejects.toThrow("The User model wasn't deleted.");
            await bella.deleteOrFail();
        });

        expect(names(await User.all())).toEqual(["Anna"]);
    });
});
