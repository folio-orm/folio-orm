import { afterEach, describe, expect, it } from "vitest";
import { Model, ModelNotFoundException, RelationNotLoadedException, transaction, type ModelEvent, type Observer, type Scope } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Post, User } from "#tests/support/models";
import { names, sleep } from "#tests/support/helpers";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Global switches and class hooks: preventLazyLoading, shouldBeStrict, withoutEvents, observers, the booting and booted hooks, global
 * scopes a class reports, the events a model fires (replicating, forceDeleting, forceDeleted, restored, and whether a
 * class listens for retrieved), and refreshForUpdate, which reads a row again and locks it.
 */

afterEach(() => {
    Model.preventLazyLoading();
    Model.shouldBeStrict(false);
    User.flushEventListeners();
    Post.flushEventListeners();
});

/** Every event a model fires, in the order they're declared. */
const EVENTS: ModelEvent[] = [
    "retrieved",
    "creating",
    "created",
    "updating",
    "updated",
    "saving",
    "saved",
    "deleting",
    "deleted",
    "trashed",
    "forceDeleting",
    "forceDeleted",
    "restoring",
    "restored",
    "replicating"
];

/** Only active users: a global scope as a class. */
class ActiveScope implements Scope {
    /**
     * Keep the active users.
     */
    apply(builder: { where(column: string, value: unknown): unknown }): void {
        builder.where("status", "active");
    }
}

/** Staff: the active admins, through two global scopes added when the class boots. */
class Staff extends Model.table("users") {
    /**
     * Add the scopes.
     */
    static override booted(): void {
        this.addGlobalScope(ActiveScope);
        this.addGlobalScope("admins", (query) => query.where("is_admin", true));
    }
}

/**
 * Listen for every event of the user class, and list the events in the order they fire.
 */
function heard(): ModelEvent[] {
    const events: ModelEvent[] = [];
    const registrars = User as unknown as Record<ModelEvent, (listener: () => void) => void>;

    for (const event of EVENTS) {
        registrars[event].call(User, () => {
            events.push(event);
        });
    }

    return events;
}

/**
 * Anna, read back from the database.
 */
async function anna(): Promise<User> {
    const created = await User.create({ name: "Anna", email: "anna@example.com" });

    return User.findOrFail(created.id);
}

describe("preventLazyLoading", () => {
    it("reading a relation that wasn't loaded throws RelationNotLoadedException, and sends nothing", async () => {
        Model.preventLazyLoading();
        const user = (await anna()) as User & { posts: Post[] };

        const { statements } = await sqlOf(async () => {
            expect(() => user.posts).toThrow(RelationNotLoadedException);
        });

        expect(statements).toEqual([]);
        expect(() => user.posts).toThrow('Relation [posts] on model [User] is not loaded. Load it first: User.with("posts") or model.load("posts").');
    });

    it("can't be turned off: a relation is never loaded lazily", async () => {
        Model.preventLazyLoading(false);
        const user = (await anna()) as User & { posts: Post[] };

        expect(() => user.posts).toThrow(RelationNotLoadedException);
    });

    it("leaves a loaded relation to read as usual", async () => {
        Model.preventLazyLoading();
        const user = await anna();
        await Post.create({ user_id: user.id, title: "Hello" });

        const loaded = await user.load("posts");

        expect(loaded.posts.map((post) => post.title)).toEqual(["Hello"]);
    });

    it("has no exception of its own to throw: nothing loads lazily", async () => {
        const folio = await import("folio-orm");

        expect("LazyLoadingViolationException" in folio).toBe(false);
    });
});

describe("withoutEvents", () => {
    it("returns what the function returns", async () => {
        expect(Model.withoutEvents(() => 42)).toBe(42);
        expect(await Model.withoutEvents(async () => "done")).toBe("done");
    });

    it("fires no event for anything inside the function, or what it awaits", async () => {
        const events = heard();

        await Model.withoutEvents(async () => {
            const user = await User.create({ name: "Anna", email: "anna@example.com" });
            await user.update({ votes: 2 });
            await User.findOrFail(user.id);
            user.replicate();
            await user.delete();
            await user.restore();
            await user.forceDelete();
        });

        expect(events).toEqual([]);
    });

    it("silences every model, whichever class it is called on", async () => {
        const seen: string[] = [];
        Post.created((post) => {
            seen.push(post.title);
        });
        const user = await anna();

        await User.withoutEvents(() => Post.create({ user_id: user.id, title: "Quiet" }));
        await Post.create({ user_id: user.id, title: "Loud" });

        expect(seen).toEqual(["Loud"]);
    });

    it("lets a write through that a listener would cancel", async () => {
        User.creating(() => false);

        await Model.withoutEvents(() => User.create({ name: "Anna", email: "anna@example.com" }));

        expect(await User.count()).toBe(1);
    });

    it("fires events again afterwards, also after the function throws", async () => {
        const events = heard();

        await expect(
            Model.withoutEvents(async () => {
                throw new Error("Something went wrong.");
            })
        ).rejects.toThrow("Something went wrong.");
        await User.create({ name: "Anna", email: "anna@example.com" });

        expect(events).toEqual(["saving", "creating", "created", "saved"]);
    });

    it("holds only inside the function, not in code running beside it", async () => {
        const created: string[] = [];
        User.created((user) => {
            created.push(user.name);
        });

        let release!: () => void;
        const gate = new Promise<void>((resolve) => {
            release = resolve;
        });

        const quiet = Model.withoutEvents(async () => {
            await gate;
            await User.create({ name: "Bella", email: "bella@example.com" });
        });
        await User.create({ name: "Anna", email: "anna@example.com" });
        release();
        await quiet;

        expect(created).toEqual(["Anna"]);
        expect(names(await User.all())).toEqual(["Anna", "Bella"]);
    });
});

describe("observe", () => {
    it("registers each method of an object for the event it is named after", async () => {
        const seen: string[] = [];

        User.observe({
            created: (user) => {
                seen.push(`created ${user.name}`);
            },
            deleted: (user) => {
                seen.push(`deleted ${user.name}`);
            }
        });

        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        await user.update({ votes: 2 });
        await user.delete();

        expect(seen).toEqual(["created Anna", "deleted Anna"]);
    });

    it("makes one instance of an observer class and calls its methods on it", async () => {
        const made: AuditObserver[] = [];

        class AuditObserver {
            readonly seen: string[] = [];

            /**
             * Note each observer made.
             */
            constructor() {
                made.push(this);
            }

            /**
             * Records creations.
             */
            created(user: User) {
                this.seen.push(`created ${user.name}`);
            }

            /**
             * Records updates.
             */
            updated(user: User) {
                this.seen.push(`updated ${user.name}`);
            }

            /**
             * A method that is no event, which the model never calls.
             */
            describe(user: User) {
                this.seen.push(`described ${user.name}`);
            }
        }

        User.observe(AuditObserver);

        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        await user.update({ votes: 2 });

        expect(made).toHaveLength(1);
        expect(made[0]!.seen).toEqual(["created Anna", "updated Anna"]);
    });

    it("takes several observers at once, run in the order given", async () => {
        const seen: string[] = [];

        User.observe(
            {
                created: () => {
                    seen.push("first");
                }
            },
            {
                created: () => {
                    seen.push("second");
                }
            }
        );

        await User.create({ name: "Anna", email: "anna@example.com" });

        expect(seen).toEqual(["first", "second"]);
    });

    it("lets an observer's creating cancel the insert by returning false", async () => {
        User.observe({ creating: (user) => user.name !== "Blocked" });

        expect(await new User({ name: "Blocked", email: "blocked@example.com" }).save()).toBe(false);
        expect(await new User({ name: "Anna", email: "anna@example.com" }).save()).toBe(true);
        expect(names(await User.all())).toEqual(["Anna"]);
    });

    it("can handle every event a model fires", async () => {
        const seen = new Set<string>();
        User.observe(Object.fromEntries(User.getObservableEvents().map((event) => [event, () => void seen.add(event)])) as Observer<User>);

        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        await User.findOrFail(user.id);
        await user.update({ votes: 2 });
        user.replicate();
        await user.delete();
        await user.restore();
        await user.forceDelete();

        expect([...seen].sort()).toEqual([...EVENTS].sort());
    });

    it("with afterCommit, waits for the transaction to commit, and a rollback drops the call", async () => {
        const seen: string[] = [];
        User.observe({
            afterCommit: true,
            created: (user) => {
                seen.push(user.name);
            }
        });

        await transaction(async () => {
            await User.create({ name: "Anna", email: "anna@example.com" });

            expect(seen).toEqual([]);
        });

        expect(seen).toEqual(["Anna"]);

        await expect(
            transaction(async () => {
                await User.create({ name: "Bella", email: "bella@example.com" });

                throw new Error("Rolled back.");
            })
        ).rejects.toThrow("Rolled back.");

        expect(seen).toEqual(["Anna"]);
    });
});

describe("booting, booted and bootIfNotBooted", () => {
    it("booting and booted run once per class, booting first, when the class is first used", () => {
        const calls: string[] = [];

        class Place extends Model.table("countries") {
            static override timestamps = false;

            /**
             * Note that the class is booting.
             */
            static override booting(): void {
                calls.push("booting");
            }

            /**
             * Note that the class has booted.
             */
            static override booted(): void {
                calls.push("booted");
            }
        }

        expect(calls).toEqual([]);

        new Place();
        Place.query();
        new Place();

        expect(calls).toEqual(["booting", "booted"]);
    });

    it("booting runs before the class sets itself up, booted after", () => {
        const seen: boolean[] = [];

        class Archive extends Model.table("users") {
            static override readonly softDeletes = true;

            /**
             * Note whether the soft delete scope is there yet.
             */
            static override booting(): void {
                seen.push(this.hasGlobalScope("SoftDeletingScope"));
            }

            /**
             * Note whether the soft delete scope is there now.
             */
            static override booted(): void {
                seen.push(this.hasGlobalScope("SoftDeletingScope"));
            }
        }

        new Archive();

        expect(seen).toEqual([false, true]);
    });

    it("booted is where a class adds its global scopes and listeners", async () => {
        const made: string[] = [];

        class Briton extends Model.table("countries") {
            static override timestamps = false;
            static override guarded: readonly string[] = [];

            /**
             * Keep to the United Kingdom, and note each country made.
             */
            static override booted(): void {
                this.addGlobalScope("british", (query) => query.where("code", "GB"));
                this.created((country) => {
                    made.push(country.name);
                });
            }
        }

        await Briton.create({ name: "United Kingdom", code: "GB" });
        await Briton.create({ name: "France", code: "FR" });

        const found = await expectSql(() => Briton.all(), 'select "countries".* from "countries" where "code" = ?');

        expect(made).toEqual(["United Kingdom", "France"]);
        expect(names(found)).toEqual(["United Kingdom"]);
    });

    it("a class that extends another boots on its own, running the hooks it inherits as itself", () => {
        const booted: string[] = [];

        class Region extends Model.table("countries") {
            static override timestamps = false;

            /**
             * Note which class booted.
             */
            static override booted(): void {
                booted.push(this.name);
            }
        }

        class County extends Region {}

        new Region();
        new County();
        new County();

        expect(booted).toEqual(["Region", "County"]);
    });

    it("bootIfNotBooted boots the class when asked, once", () => {
        const calls: string[] = [];

        class Town extends Model.table("countries") {
            static override timestamps = false;

            /**
             * Note that the class booted.
             */
            static override booted(): void {
                calls.push("booted");
            }
        }

        Town.bootIfNotBooted();
        Town.bootIfNotBooted();
        new Town();

        expect(calls).toEqual(["booted"]);
    });

    it("a class whose boot fails isn't marked booted: every use refuses it again, and its listeners aren't doubled", async () => {
        const made: string[] = [];
        let fail = true;

        class Hamlet extends Model.table("countries") {
            static override timestamps = false;
            static override guarded: readonly string[] = [];

            /**
             * Note each country made, then fail while `fail` is set.
             */
            static override booted(): void {
                this.created((country) => {
                    made.push(country.name);
                });

                if (fail) {
                    throw new Error("Hamlet can't boot.");
                }
            }
        }

        class Unscaled extends Model.table("orders") {
            static override casts = { total: "decimal" } as never;
        }

        const message = 'The decimal cast on [total] in model [Unscaled] needs its scale: write "decimal:2" for 2 decimal places.';

        expect(() => new Hamlet()).toThrow("Hamlet can't boot.");
        expect(() => Hamlet.query()).toThrow("Hamlet can't boot.");
        await expect(async () => Unscaled.query().get()).rejects.toThrow(message);
        await expect(async () => Unscaled.query().get()).rejects.toThrow(message);
        expect(() => new Unscaled()).toThrow(message);

        fail = false;
        await Hamlet.create({ name: "United Kingdom", code: "GB" });

        expect(made).toEqual(["United Kingdom"]);
    });

    it("bootIfNotBooted leaves Model itself alone", () => {
        expect(() => Model.bootIfNotBooted()).not.toThrow();
        expect(Model.getGlobalScopes().size).toBe(0);
    });
});

describe("clearBootedModels", () => {
    it("forgets which classes booted: booting and booted run again on the next use", () => {
        const calls: string[] = [];

        class Hamlet extends Model.table("countries") {
            static override timestamps = false;

            /**
             * Note that the class is booting.
             */
            static override booting(): void {
                calls.push("booting");
            }

            /**
             * Note that the class has booted.
             */
            static override booted(): void {
                calls.push("booted");
            }
        }

        new Hamlet();
        Model.clearBootedModels();

        expect(calls).toEqual(["booting", "booted"]);

        new Hamlet();
        new Hamlet();

        expect(calls).toEqual(["booting", "booted", "booting", "booted"]);
    });

    it("forgets what booting set up, so booting again sets it up once", async () => {
        const made: string[] = [];
        const saved: string[] = [];

        class Briton extends Model.table("countries") {
            static override timestamps = false;
            static override guarded: readonly string[] = [];
            static override dispatchesEvents = {
                saved: (country: unknown) => {
                    saved.push((country as Briton).name);
                }
            };

            /**
             * Keep to the United Kingdom, and note each country made.
             */
            static override booted(): void {
                this.addGlobalScope("british", (query) => query.where("code", "GB"));
                this.created((country) => {
                    made.push(country.name);
                });
            }
        }

        await Briton.create({ name: "United Kingdom", code: "GB" });
        Model.clearBootedModels();

        expect(Briton.hasGlobalScope("british")).toBe(false);

        await Briton.create({ name: "France", code: "FR" });

        expect(made).toEqual(["United Kingdom", "France"]);
        expect(saved).toEqual(["United Kingdom", "France"]);
        expect(Briton.hasGlobalScope("british")).toBe(true);
        expect(names(await Briton.all())).toEqual(["United Kingdom"]);
    });

    it("keeps a listener registered outside booting, and a soft-deleting class gets its scope back", async () => {
        const made: string[] = [];
        User.created((user) => {
            made.push(user.name);
        });
        await User.create({ name: "Anna", email: "anna@example.com" });

        Model.clearBootedModels();

        expect(User.hasGlobalScope("SoftDeletingScope")).toBe(false);

        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        await bella.delete();

        expect(made).toEqual(["Anna", "Bella"]);
        expect(User.hasGlobalScope("SoftDeletingScope")).toBe(true);
        expect(names(await User.all())).toEqual(["Anna"]);
    });
});

describe("hasGlobalScope and getGlobalScopes", () => {
    it("a class that soft deletes has SoftDeletingScope once it has booted", () => {
        User.bootIfNotBooted();
        Post.bootIfNotBooted();

        expect(User.hasGlobalScope("SoftDeletingScope")).toBe(true);
        expect(Post.hasGlobalScope("SoftDeletingScope")).toBe(false);
    });

    it("hasGlobalScope finds a scope by its name, its class or an instance of it", () => {
        Staff.bootIfNotBooted();

        expect(Staff.hasGlobalScope(ActiveScope)).toBe(true);
        expect(Staff.hasGlobalScope("ActiveScope")).toBe(true);
        expect(Staff.hasGlobalScope(new ActiveScope())).toBe(true);
        expect(Staff.hasGlobalScope("admins")).toBe(true);
        expect(Staff.hasGlobalScope("missing")).toBe(false);
        expect(User.hasGlobalScope(ActiveScope)).toBe(false);
    });

    it("getGlobalScopes gives each scope by name: a class's as an instance, a function as itself", () => {
        Staff.bootIfNotBooted();
        Post.bootIfNotBooted();

        const scopes = Staff.getGlobalScopes();

        expect([...scopes.keys()]).toEqual(["ActiveScope", "admins"]);
        expect(scopes.get("ActiveScope")).toBeInstanceOf(ActiveScope);
        expect(typeof scopes.get("admins")).toBe("function");
        expect(Post.getGlobalScopes().size).toBe(0);
    });

    it("the scopes it reports are the ones every query applies", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", is_admin: true });
        await User.create({ name: "Bella", email: "bella@example.com", is_admin: true, status: "inactive" });
        await User.create({ name: "Chris", email: "chris@example.com" });

        expect(names(await Staff.all())).toEqual(["Anna"]);
        expect(names(await Staff.withoutGlobalScope(ActiveScope).get())).toEqual(["Anna", "Bella"]);
    });
});

describe("getObservableEvents", () => {
    it("lists every event a model fires", () => {
        expect(User.getObservableEvents()).toEqual(EVENTS);
        expect(Model.getObservableEvents()).toEqual(EVENTS);
    });
});

describe("hasRetrievedListeners", () => {
    it("is true while the class has a retrieved listener", () => {
        expect(Post.hasRetrievedListeners()).toBe(false);

        Post.created(() => undefined);
        expect(Post.hasRetrievedListeners()).toBe(false);

        Post.retrieved(() => undefined);
        expect(Post.hasRetrievedListeners()).toBe(true);
        expect(User.hasRetrievedListeners()).toBe(false);

        Post.flushEventListeners();
        expect(Post.hasRetrievedListeners()).toBe(false);
    });

    it("counts an observer's retrieved method", () => {
        User.observe({ retrieved: () => undefined });

        expect(User.hasRetrievedListeners()).toBe(true);
    });
});

describe("replicating", () => {
    it("fires on replicate() with the copy, before replicate() returns", async () => {
        const user = await anna();
        const seen: User[] = [];
        User.replicating((copy) => {
            seen.push(copy);
            copy.name = `${copy.name} (copy)`;
        });

        const copy = user.replicate();

        expect(seen).toHaveLength(1);
        expect(seen[0]).toBe(copy);
        expect(copy.name).toBe("Anna (copy)");
        expect(user.name).toBe("Anna");
    });

    it("runs every listener and observer in order, all of them done before replicate() returns", async () => {
        const user = await anna();
        const order: string[] = [];
        User.replicating((copy) => {
            order.push("first");
            copy.name = `${copy.name} (copy)`;
        });
        User.replicating((copy) => {
            order.push("second");
            copy.votes = 7;
        });
        User.observe({
            replicating: (copy: User) => {
                order.push("observer");
                copy.status = "draft";
            }
        });

        const copy = user.replicate();

        expect(order).toEqual(["first", "second", "observer"]);
        expect([copy.name, copy.votes, copy.status]).toEqual(["Anna (copy)", 7, "draft"]);
    });

    it("returning false cancels nothing: the copy is made", async () => {
        const user = await anna();
        User.replicating(() => false);

        expect(user.replicate().name).toBe("Anna");
    });

    it("refuses a listener that returns a promise, since replicate() can't wait for it", async () => {
        const user = await anna();
        User.replicating(() => Promise.resolve());

        expect(() => user.replicate()).toThrow(
            "A replicating listener of [User] returned a promise, and replicate() can't wait for one: make the listener synchronous."
        );
    });

    it("refuses an async listener when it is registered", () => {
        expect(() => User.replicating(async () => undefined)).toThrow(
            "A replicating listener of [User] is async, and replicate() can't wait for it: make the listener synchronous."
        );
        expect(() => User.observe({ replicating: async () => undefined })).toThrow("make the listener synchronous");
    });

    it("doesn't fire for saves and deletes", async () => {
        const events = heard();

        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        await user.update({ votes: 2 });
        await user.delete();

        expect(events).not.toContain("replicating");
    });
});

describe("forceDeleting and forceDeleted", () => {
    it("fire around a force delete, around its deleting and deleted", async () => {
        const user = await anna();
        const events = heard();

        expect(await user.forceDelete()).toBe(true);

        expect(events).toEqual(["forceDeleting", "deleting", "deleted", "forceDeleted"]);
    });

    it("forceDeleting fires while the row is there, and an async listener is awaited", async () => {
        const user = await anna();
        const counts: number[] = [];
        User.forceDeleting(async () => {
            await sleep(5);
            counts.push(await User.withTrashed().count());
        });

        await user.forceDelete();

        expect(counts).toEqual([1]);
        expect(await User.withTrashed().count()).toBe(0);
    });

    it("forceDeleting returning false cancels: forceDelete() is false and the row stays", async () => {
        const user = await anna();
        const events = heard();
        User.forceDeleting(() => false);

        expect(await user.forceDelete()).toBe(false);

        expect(events).toEqual(["forceDeleting"]);
        expect(await User.count()).toBe(1);
    });

    it("forceDeleted fires once the row is gone", async () => {
        const user = await anna();
        const seen: unknown[] = [];
        User.forceDeleted(async (model) => {
            seen.push(model.exists, await User.withTrashed().count());
        });

        await user.forceDelete();

        expect(seen).toEqual([false, 0]);
    });

    it("forceDeleted doesn't fire when deleting cancels the delete", async () => {
        const user = await anna();
        const events = heard();
        User.deleting(() => false);

        expect(await user.forceDelete()).toBe(false);

        expect(events).toEqual(["forceDeleting", "deleting"]);
        expect(await User.count()).toBe(1);
    });

    it("neither fires for a plain delete, or for a model without soft deletes", async () => {
        const user = await anna();
        const post = await Post.create({ user_id: user.id, title: "Hello" });
        const seen: string[] = [];
        User.forceDeleting(() => void seen.push("user forceDeleting"));
        Post.forceDeleting(() => void seen.push("post forceDeleting"));
        Post.forceDeleted(() => void seen.push("post forceDeleted"));

        await user.delete();
        await post.forceDelete();

        expect(seen).toEqual([]);
        expect(await Post.count()).toBe(0);
    });
});

describe("restored", () => {
    it("fires last, once the row is restored", async () => {
        const user = await anna();
        await user.delete();
        const found: number[] = [];
        User.restored(async (model) => {
            found.push(await User.whereKey(model.id).count());
        });
        const events = heard();

        expect(await user.restore()).toBe(true);

        expect(events).toEqual(["restoring", "saving", "updating", "updated", "saved", "restored"]);
        expect(found).toEqual([1]);
    });

    it("doesn't fire when restoring cancels", async () => {
        const user = await anna();
        await user.delete();
        const events = heard();
        User.restoring(() => false);

        expect(await user.restore()).toBe(false);

        expect(events).toEqual(["restoring"]);
        expect(await User.count()).toBe(0);
    });
});

describe("refreshForUpdate", () => {
    const locked = {
        all: 'select "users".* from "users" where "users"."id" = ? limit ? for update',
        mssql: 'select top(1) "users".* from "users" with (updlock, rowlock) where "users"."id" = ?',
        // SQLite has no row locks: the read is all there is
        sqlite: 'select "users".* from "users" where "users"."id" = ? limit ?'
    };

    it("reads the row again, locking it with each database's own SQL", async () => {
        const user = await anna();
        await User.whereKey(user.id).update({ votes: 5 });

        const result = await transaction(() => expectSql(() => user.refreshForUpdate(), locked));

        expect(result).toBe(user);
        expect(user.votes).toBe(5);
        expect(user.isDirty()).toBe(false);
    });

    it.skipIf(dialect === "sqlite")("holds the row until the transaction ends: another write waits for it", async () => {
        const user = await anna();
        const order: string[] = [];
        let taken!: () => void;
        const lockTaken = new Promise<void>((resolve) => {
            taken = resolve;
        });

        const holder = transaction(async () => {
            await user.refreshForUpdate();
            taken();
            await sleep(300);
            order.push("the lock holder commits");
        });

        await lockTaken;
        await User.whereKey(user.id).update({ votes: 5 });
        order.push("the other write");
        await holder;

        expect(order).toEqual(["the lock holder commits", "the other write"]);
        expect((await User.findOrFail(user.id)).votes).toBe(5);
    });

    it("reads a soft-deleted model too, since it reads without global scopes", async () => {
        const user = await anna();
        await user.delete();

        await transaction(() => expectSql(() => user.refreshForUpdate(), locked));

        expect(user.trashed()).toBe(true);
    });

    it("loads the relations the model had loaded again", async () => {
        const user = await anna();
        const loaded = await user.load("posts");
        await Post.create({ user_id: user.id, title: "Hello" });

        await transaction(() => loaded.refreshForUpdate());

        expect(loaded.posts.map((post) => post.title)).toEqual(["Hello"]);
    });

    it("does nothing for a model that isn't in the database", async () => {
        const user = new User({ name: "Anna", email: "anna@example.com" });

        const { result, statements } = await sqlOf(() => user.refreshForUpdate());

        expect(result).toBe(user);
        expect(statements).toEqual([]);
    });

    it("throws ModelNotFoundException when the row is gone", async () => {
        const user = await anna();
        await User.whereKey(user.id).forceDelete();

        await expect(transaction(() => user.refreshForUpdate())).rejects.toThrow(ModelNotFoundException);
    });
});

describe("strict mode", () => {
    it("shouldBeStrict turns on the strict switches", async () => {
        Model.shouldBeStrict();
        expect(() => new User({ name: "Anna", nope: 1 } as never)).toThrow(/fillable property \[nope\]/);
        await User.create({ name: "Anna", email: "anna@example.com" });
        const user = (await User.select("id").first())!;
        expect(() => user.getAttribute("email")).toThrow(/not retrieved/);
    });
});
