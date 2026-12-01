import { describe, expect, it } from "vitest";
import { Builder, Model, type Scope } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";

useDatabase();

class ActiveScope implements Scope {
    /**
     * Only active users.
     */
    apply(builder: Builder<typeof User>): void {
        builder.where("status", "active");
    }
}

class ScopedUser extends Model.table("users") {
    static override readonly softDeletes = true;
    static override guarded: readonly string[] = [];

    /**
     * Registers the scopes.
     */
    static override booted(): void {
        this.addGlobalScope(new ActiveScope());
        this.addGlobalScope("voters", (q) => q.where("votes", ">", 0).orWhere("is_admin", true));
    }
}

/**
 * Anna (active, 10 votes), Bella (inactive, 5), Chris (active, 0, admin), Dave (active, 3, soft-deleted).
 */
async function seed() {
    await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
    await User.create({ name: "Bella", email: "bella@example.com", votes: 5, status: "inactive" });
    await User.create({ name: "Chris", email: "chris@example.com", votes: 0, is_admin: true });
    const dave = await User.create({ name: "Dave", email: "dave@example.com", votes: 3 });
    await dave.delete();
}

const names = (users: { name: string }[]) => users.map((u) => u.name).sort();

describe("local scopes (the model's own builder)", () => {
    it("chain with everything, statics included", async () => {
        await seed();
        expect(names(await User.query().active().get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.query().active().withVotes(1).orderBy("name").get())).toEqual(["Anna"]);
        expect(names(await User.where("votes", ">", 0).active().get())).toEqual(["Anna"]);
    });
});

describe("global scopes", () => {
    it("apply to every read, grouped so their OR can't leak", async () => {
        await seed();
        // active AND (votes > 0 OR admin) AND not deleted; the user's OR stays inside its own group
        expect(names(await ScopedUser.query().get())).toEqual(["Anna", "Chris"]);
        expect(names(await ScopedUser.where("name", "Anna").orWhere("name", "Bella").get())).toEqual(["Anna"]);
        expect(await ScopedUser.count()).toBe(2);
        expect([...(await ScopedUser.query().pluck("name"))].sort()).toEqual(["Anna", "Chris"]);
    });

    it("are removed by name, by class, or all at once", async () => {
        await seed();
        expect(names(await ScopedUser.withoutGlobalScope(ActiveScope).get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(names(await ScopedUser.withoutGlobalScope("voters").get())).toEqual(["Anna", "Chris"]);
        expect(names(await ScopedUser.withoutGlobalScopes().get())).toEqual(["Anna", "Bella", "Chris", "Dave"]);
        expect(names(await ScopedUser.query().withoutGlobalScopes([ActiveScope, "voters"]).get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(ScopedUser.hasGlobalScope(ActiveScope)).toBe(true);
    });

    it("apply to mass updates and deletes", async () => {
        await seed();
        expect(await ScopedUser.query().update({ votes: 100 })).toBe(2);
        expect(await User.withTrashed().where("votes", 100).count()).toBe(2);
    });
});

describe("soft deletes", () => {
    it("restoreOrCreate and createOrRestore bring a trashed row back instead of making another", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await anna.delete();
        const back = await User.restoreOrCreate({ email: "anna@example.com" }, { name: "Anna Again" });
        expect([back.id, back.name, back.trashed()]).toEqual([anna.id, "Anna", false]);
        expect(await User.count()).toBe(1);
        const bella = await User.restoreOrCreate({ email: "bella@example.com" }, { name: "Bella" });
        expect([bella.exists, bella.name]).toEqual([true, "Bella"]);
        await bella.delete();
        // createOrRestore tries the insert first; the unique email points at the trashed row, which comes back
        const restored = await User.createOrRestore({ email: "bella@example.com" }, { name: "Bella Again" });
        expect([restored.id, restored.name, restored.trashed()]).toEqual([bella.id, "Bella", false]);
        const chris = await User.query().createOrRestore({ email: "chris@example.com" }, { name: "Chris" });
        expect(chris.name).toBe("Chris");
        expect(await User.withTrashed().count()).toBe(3);
        expect(await User.onlyTrashed().count()).toBe(0);
    });

    it("delete() sets deleted_at; reads leave the row out", async () => {
        await seed();
        expect(await User.count()).toBe(3);
        expect(await User.withTrashed().count()).toBe(4);
        expect(names(await User.onlyTrashed().get())).toEqual(["Dave"]);
        const dave = (await User.withTrashed().where("name", "Dave").first())!;
        expect(dave.trashed()).toBe(true);
        expect(dave.deleted_at).toBeInstanceOf(Date);
        expect(dave.exists).toBe(true);
    });

    it("restore() and forceDelete(), with their events", async () => {
        await seed();
        const events: string[] = [];
        User.restoring(() => void events.push("restoring"));
        User.restored(() => void events.push("restored"));
        User.forceDeleting(() => void events.push("forceDeleting"));
        User.forceDeleted(() => void events.push("forceDeleted"));
        User.trashed(() => void events.push("trashed"));
        try {
            const dave = (await User.onlyTrashed().first())!;
            expect(await dave.restore()).toBe(true);
            expect(dave.trashed()).toBe(false);
            expect(await User.count()).toBe(4);
            await dave.delete();
            expect(await dave.forceDelete()).toBe(true);
            expect(await User.withTrashed().count()).toBe(3);
            expect(events).toEqual(["restoring", "restored", "trashed", "forceDeleting", "forceDeleted"]);
        } finally {
            User.flushEventListeners();
        }
    });

    it("mass delete is a soft delete; mass restore and forceDelete", async () => {
        await seed();
        expect(await User.where("votes", ">", 4).delete()).toBe(2);
        expect(await User.count()).toBe(1);
        expect(await User.onlyTrashed().count()).toBe(3);
        expect(await User.onlyTrashed().where("name", "Anna").restore()).toBe(1);
        expect(await User.count()).toBe(2);
        expect(await User.onlyTrashed().forceDelete()).toBe(2);
        expect(await User.withTrashed().count()).toBe(2);
    });

    it("a belongsTo to a soft-deleted row reads as null; withTrashed() on the relation keeps it", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        await Post.create({ user_id: anna.id, title: "Hi" });
        await anna.delete();
        const post = (await Post.with("author").first())!;
        expect(post.author).toBeNull();
        const withTrashed = (await Post.with({ author: (q) => q.withTrashed() }).first())!;
        expect(withTrashed.author?.name).toBe("Anna");
        // whereHas and counts leave soft-deleted rows out too
        expect(await Post.whereHas("author").count()).toBe(0);
        expect((await Country.withCount("users").first())!.getAttribute("users_count")).toBe(0);
    });
});
