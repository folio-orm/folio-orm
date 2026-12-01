import { afterEach, describe, expect, it } from "vitest";
import { Model } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";

useDatabase();

afterEach(() => {
    Model.preventSilentlyDiscardingAttributes(false);
    Model.preventAccessingMissingAttributes(false);
    User.flushEventListeners();
    Post.flushEventListeners();
});

describe("events and observers", () => {
    it("fire in order on create, update and delete: saving, creating, created, saved …", async () => {
        const events: string[] = [];
        for (const name of [
            "saving",
            "creating",
            "created",
            "saved",
            "updating",
            "updated",
            "deleting",
            "deleted",
            "trashed",
            "retrieved"
        ] as const) {
            User[name]((model) => void events.push(`${name}:${model.name}`));
        }
        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        expect(events).toEqual(["saving:Anna", "creating:Anna", "created:Anna", "saved:Anna"]);
        events.length = 0;
        user.votes = 1;
        await user.save();
        expect(events).toEqual(["saving:Anna", "updating:Anna", "updated:Anna", "saved:Anna"]);
        events.length = 0;
        await User.find(user.id);
        expect(events).toEqual(["retrieved:Anna"]);
        events.length = 0;
        await user.delete();
        expect(events).toEqual(["deleting:Anna", "trashed:Anna", "deleted:Anna"]);
    });

    it("false from a …ing event cancels; async listeners are awaited", async () => {
        User.creating(async (user) => {
            await new Promise((r) => setTimeout(r, 5));
            return user.name !== "Blocked";
        });
        const blocked = new User({ name: "Blocked", email: "b@example.com" });
        expect(await blocked.save()).toBe(false);
        expect(blocked.exists).toBe(false);
        expect(await User.count()).toBe(0);
        const ok = await User.create({ name: "Anna", email: "anna@example.com" });
        User.deleting(() => false);
        expect(await ok.delete()).toBe(false);
        expect(await User.count()).toBe(1);
    });

    it("observers (class or object), quiet saves, withoutEvents", async () => {
        const seen: string[] = [];
        class UserObserver {
            /**
             * Records creations.
             */
            created(user: User) {
                seen.push(`created ${user.name}`);
            }

            /**
             * Records updates.
             */
            updated(user: User) {
                seen.push(`updated ${user.name}`);
            }
        }
        User.observe(UserObserver, { deleted: (user: User) => void seen.push(`deleted ${user.name}`) });
        const user = await User.create({ name: "Anna", email: "anna@example.com" });
        await user.update({ votes: 1 });
        await user.updateQuietly({ votes: 2 });
        await Model.withoutEvents(() => user.update({ votes: 3 }));
        await User.createQuietly({ name: "Quiet", email: "q@example.com" });
        await user.delete();
        expect(seen).toEqual(["created Anna", "updated Anna", "deleted Anna"]);
    });

    it("dispatchesEvents", async () => {
        const seen: string[] = [];
        class Audited extends Model.table("countries") {
            static override timestamps = false;
            static override guarded: readonly string[] = [];
            static override dispatchesEvents = { created: (c: unknown) => void seen.push((c as Country).code) };
        }
        await Audited.create({ name: "United Kingdom", code: "GB" });
        expect(seen).toEqual(["GB"]);
    });
});

describe("soft deletes and their events", () => {
    it("a deleting listener's change is saved, and trashed sees deleted_at changed", async () => {
        const seen: unknown[] = [];

        User.deleting((user) => {
            user.status = "gone";
        });
        User.trashed((user) => {
            seen.push(user.wasChanged("deleted_at"));
        });

        try {
            const anna = await User.create({ name: "Anna", email: "anna@example.com" });
            await anna.delete();

            expect((await User.withTrashed().findOrFail(anna.id)).status).toBe("gone");
            expect(seen).toEqual([true]);
        } finally {
            User.flushEventListeners();
        }
    });

    it("isForceDeleting() is true while a force delete deletes (after forceDeleting fires), and false for a soft delete", async () => {
        const seen: string[] = [];

        User.deleting((user) => void seen.push(`deleting:${user.isForceDeleting()}`));
        User.forceDeleting((user) => void seen.push(`forceDeleting:${user.isForceDeleting()}`));
        User.deleted((user) => void seen.push(`deleted:${user.isForceDeleting()}`));

        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });

        await anna.delete();
        await bella.forceDelete();

        expect(seen).toEqual(["deleting:false", "deleted:false", "forceDeleting:false", "deleting:true", "deleted:true"]);
        expect([anna.isForceDeleting(), bella.isForceDeleting()]).toEqual([false, false]);
        expect(await User.withTrashed().count()).toBe(1);
    });

    it("a mass soft delete with withTrashed() leaves the deleted_at of rows already trashed", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await User.create({ name: "Bella", email: "bella@example.com" });
        await anna.delete();

        const first = (await User.withTrashed().findOrFail(anna.id)).deleted_at!.getTime();
        await new Promise((resolve) => setTimeout(resolve, 1100));
        await User.withTrashed().delete();

        expect((await User.withTrashed().findOrFail(anna.id)).deleted_at!.getTime()).toBe(first);
        expect(await User.onlyTrashed().count()).toBe(2);
    });
});
