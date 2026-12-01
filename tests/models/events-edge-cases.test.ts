import { afterEach, describe, expect, it } from "vitest";
import { addConnection, connection, transaction, Collection } from "folio-orm";
import { connectionConfig, dialect, useDatabase } from "#tests/support/db";
import { Item, Post, Profile, Role, RoleUser, User } from "#tests/support/models";
import { recordEvents } from "#tests/support/helpers";

useDatabase();

/*
 * Model events: changes listeners make are written, listeners see what changed and what was deleted, events fire on
 * every write path and only for rows really written, a custom pivot's events on attach, sync and detach, and listeners
 * that write inside the caller's transaction.
 */

afterEach(() => {
    User.flushEventListeners();
    RoleUser.flushEventListeners();
    Profile.flushEventListeners();
    Item.flushEventListeners();
});

/**
 * A user class and a post class of their own for one test, with posts pointing at the user class, so listeners never
 * leak between tests.
 */
function freshClasses() {
    class TestPost extends Post {}

    class TestUser extends User {
        declare posts: Collection<TestPost>;

        /**
         * The user's relations, with posts of this test's post class.
         */
        override relations() {
            return { ...super.relations(), posts: this.hasMany(() => TestPost, "user_id") };
        }
    }

    return { TestUser, TestPost };
}

/**
 * Wait for a promise at most `ms` milliseconds: what it gives, or "timeout".
 */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
    });

    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

describe("changes made by listeners are saved", () => {
    it("a creating listener's change is saved", async () => {
        const { TestUser } = freshClasses();
        TestUser.creating((u) => {
            u.votes = 7;
        });

        const user = await TestUser.create({ name: "Anna", email: "anna@example.com" });

        expect((await user.fresh())!.votes).toBe(7);
    });

    it("a key set in a creating listener is the one inserted", async () => {
        Item.creating((i) => {
            i.id = "fixed-id";
        });

        expect((await Item.create({ name: "k" })).id).toBe("fixed-id");
        expect(await Item.query().whereKey("fixed-id").count()).toBe(1);
    });

    it("saving and updating listeners' changes reach the database, on create and on update", async () => {
        User.saving((u) => {
            u.status = u.votes > 10 ? "active" : "inactive";
        });
        User.updating((u) => {
            u.name = u.name.trim();
        });

        const u = await User.create({ name: "Hal", email: "hal@example.com", votes: 20 });
        expect((await u.fresh())!.status).toBe("active");

        u.votes = 1;
        u.name = " Hal ";
        await u.save();

        const fresh = (await u.fresh())!;
        expect([fresh.status, fresh.name]).toEqual(["inactive", "Hal"]);
    });

    it("a value set in updating and a value trimmed in saving reach the row and the changes", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 1, status: "inactive" });
        User.updating((u) => {
            u.status = u.votes > 10 ? "active" : "inactive";
        });
        User.saving((u) => {
            u.name = u.name.trim();
        });

        const u = await User.findOrFail(anna.id);
        u.votes = 20;
        u.name = "  Anna  ";
        await u.save();

        const row = await User.findOrFail(anna.id);
        expect([row.status, row.name]).toEqual(["active", "Anna"]);
        expect(u.getChanges()).toHaveProperty("status");
    });

    it("an updating listener's change is saved, an in-place change to JSON included", async () => {
        const { TestUser } = freshClasses();
        TestUser.updating((u) => {
            u.status = "edited";
            (u.settings as Record<string, unknown>).touched = true;
        });

        const user = await TestUser.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" } });
        user.name = "Anna B";
        await user.save();

        expect((await user.fresh())!).toMatchObject({ status: "edited", settings: { theme: "dark", touched: true } });
    });

    it("a restoring listener's change is saved", async () => {
        const { TestUser } = freshClasses();
        TestUser.restoring((u) => {
            u.status = "back";
        });

        const user = await TestUser.create({ name: "Anna", email: "anna@example.com" });
        await user.delete();
        await user.restore();

        expect((await user.fresh())!.status).toBe("back");
    });
});

describe("what listeners see", () => {
    it("wasChanged, getChanges and getOriginal inside updated and saved", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const seen: unknown[] = [];
        User.updated((u) => void seen.push(["updated", u.wasChanged("email"), u.getChanges().email, u.getOriginal("email")]));
        User.saved((u) => void seen.push(["saved", u.wasChanged("email"), u.getChanges().email]));

        const u = await User.findOrFail(anna.id);
        await u.update({ email: "new@example.com" });

        // getOriginal inside updated gives the value the model was read with
        expect(seen).toEqual([
            ["updated", true, "new@example.com", "anna@example.com"],
            ["saved", true, "new@example.com"]
        ]);
    });

    it("a deleted listener sees the model's key, and the model keeps it", async () => {
        const { TestUser, TestPost } = freshClasses();
        const anna = await TestUser.create({ name: "Anna", email: "anna@example.com" });
        const post = await TestPost.create({ user_id: anna.id, title: "a" });
        let seen: unknown;
        TestPost.deleted((p) => {
            seen = p.id;
        });

        await post.delete();

        expect(seen).toBe(post.id);
        expect(post.getKey()).toBe(post.id);
    });

    it("a trashed listener sees deleted_at set and changed", async () => {
        const { TestUser } = freshClasses();
        const seen: unknown[] = [];
        TestUser.trashed((u) => {
            seen.push(u.deleted_at instanceof Date, u.wasChanged("deleted_at"));
        });

        const anna = await TestUser.create({ name: "Anna", email: "anna@example.com" });
        await anna.delete();

        expect(seen).toEqual([true, true]);
    });
});

describe("events fire on every write path, and only for rows really written", () => {
    it("createMany() through a relation fires created for each post", async () => {
        const { TestUser, TestPost } = freshClasses();
        const anna = await TestUser.create({ name: "Anna", email: "anna@example.com" });
        const log = recordEvents(TestPost);

        await anna.related("posts").createMany([{ title: "a" }, { title: "b" }]);

        expect(log.count("created")).toBe(2);
    });

    it("eager-loaded posts fire retrieved", async () => {
        const { TestUser, TestPost } = freshClasses();
        const anna = await TestUser.create({ name: "Anna", email: "anna@example.com" });
        await anna.related("posts").createMany([{ title: "a" }, { title: "b" }]);
        const log = recordEvents(TestPost);

        await TestUser.with("posts").get();

        expect(log.count("retrieved")).toBe(2);
    });

    it("createOrFirst() that finds the row fires no created", async () => {
        const { TestUser } = freshClasses();
        await TestUser.create({ name: "Anna", email: "anna@example.com" });
        const log = recordEvents(TestUser);

        await TestUser.createOrFirst({ email: "anna@example.com" }, { name: "dupe" });

        expect(log.count("created")).toBe(0);
        expect(log.count("saved")).toBe(0);
    });

    it("updateOrCreate() that changes nothing fires no updated", async () => {
        const { TestUser } = freshClasses();
        await TestUser.create({ name: "Anna", email: "anna@example.com" });
        const log = recordEvents(TestUser);

        await TestUser.updateOrCreate({ email: "anna@example.com" }, { name: "Anna" });

        expect(log.count("updated")).toBe(0);
    });

    it("a custom pivot model fires creating on each attach and deleted on each detach, detach() of every link included", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });
        const events: string[] = [];
        RoleUser.creating(() => void events.push("creating"));
        RoleUser.deleted(() => void events.push("deleted"));

        await anna.related("roles").attach(admin.id);
        await anna.related("roles").sync([editor.id]);
        await anna.related("roles").detach();

        expect(events).toEqual(["creating", "deleted", "creating", "deleted"]);
    });
});

describe("listeners that write", () => {
    it("the profile a created listener writes commits and rolls back with the transaction", async () => {
        User.created(async (u) => {
            await Profile.create({ user_id: u.id, bio: "hi" });
        });

        await transaction(async () => {
            await User.create({ name: "Anna", email: "anna@example.com" });
        });

        expect(await Profile.where("bio", "hi").count()).toBe(1);

        await expect(
            transaction(async () => {
                await User.create({ name: "Bella", email: "bella@example.com" });
                throw new Error("roll back");
            })
        ).rejects.toThrow("roll back");

        expect(await Profile.count()).toBe(1);
    });

    // SQLite: a second connection is a second, empty in-memory database
    it.skipIf(dialect === "sqlite")("on a pool of one connection, the listener's write doesn't wait for another connection", async () => {
        const original = connection();
        const single = addConnection({ ...connectionConfig(), pool: { max: 1, acquireTimeout: 2000 } } as never);

        try {
            User.created(async (u) => {
                await Profile.create({ user_id: u.id, bio: "single" });
            });

            await transaction(async () => {
                await User.create({ name: "Anna", email: "anna@example.com" });
            });

            expect(await Profile.where("bio", "single").count()).toBe(1);
        } finally {
            addConnection(original.kysely);
            await single.close();
        }
    });

    it("a retrieved listener that writes finishes, and updates each user once", async () => {
        const { TestUser } = freshClasses();
        await TestUser.create({ name: "Anna", email: "anna@example.com" });
        await TestUser.create({ name: "Bella", email: "bella@example.com" });
        let updates = 0;
        TestUser.retrieved(async (u) => {
            if (u.votes === 0) {
                updates++;
                await u.update({ votes: 1 });
            }
        });

        const loaded = TestUser.with("posts")
            .get()
            .then(() => "done");

        expect(await within(5000, loaded)).toBe("done");
        expect(updates).toBe(2);
        expect(await User.where("votes", 1).count()).toBe(2);
    });
});
