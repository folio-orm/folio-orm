import { describe, expect, it } from "vitest";
import { Builder, Model, type Scope } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, User } from "#tests/support/models";

useDatabase();

/*
 * Leaving global scopes out of one query: withoutGlobalScope, withoutGlobalScopes and withoutGlobalScopesExcept, by
 * name, by class and by instance; withoutTrashed, which puts the soft-delete scope back after withTrashed; and the
 * query's own withTrashed and onlyTrashed.
 */

class ActiveScope implements Scope {
    /**
     * Only active users.
     */
    apply(builder: Builder<typeof User>): void {
        builder.where("status", "active");
    }
}

class ActiveVoter extends Model.table("users") {
    static override readonly softDeletes = true;
    static override guarded: readonly string[] = [];

    /**
     * Two global scopes besides soft deletes: active users (a class) and users with votes (a closure).
     */
    static override booted(): void {
        this.addGlobalScope(new ActiveScope());
        this.addGlobalScope("voters", (q) => q.where("votes", ">", 0));
    }
}

/**
 * Anna (active, 10 votes), Bella (inactive, 5), Chris (active, no votes) and Dave (active, 3 votes, soft-deleted), all
 * in the United Kingdom.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    await User.create({ name: "Anna", email: "anna@example.com", votes: 10, country_id: gb.id });
    await User.create({ name: "Bella", email: "bella@example.com", votes: 5, status: "inactive", country_id: gb.id });
    await User.create({ name: "Chris", email: "chris@example.com", votes: 0, country_id: gb.id });
    const dave = await User.create({ name: "Dave", email: "dave@example.com", votes: 3, country_id: gb.id });
    await dave.delete();

    return { gb };
}

/**
 * The names of some users, sorted.
 */
function names(users: readonly { name: string }[]): string[] {
    return users.map((user) => user.name).sort();
}

describe("withoutGlobalScope", () => {
    it("leaves out one scope by name and keeps the others", async () => {
        await seed();

        expect(names(await ActiveVoter.query().get())).toEqual(["Anna"]);
        expect(names(await ActiveVoter.withoutGlobalScope("voters").get())).toEqual(["Anna", "Chris"]);
        expect(names(await ActiveVoter.query().withoutGlobalScope("voters").get())).toEqual(["Anna", "Chris"]);
    });

    it("leaves out a scope by its class or by an instance of it", async () => {
        await seed();

        expect(names(await ActiveVoter.withoutGlobalScope(ActiveScope).get())).toEqual(["Anna", "Bella"]);
        expect(names(await ActiveVoter.query().withoutGlobalScope(new ActiveScope()).get())).toEqual(["Anna", "Bella"]);
    });

    it("changes nothing for a scope the model doesn't have", async () => {
        await seed();

        expect(names(await ActiveVoter.withoutGlobalScope("nothing").get())).toEqual(["Anna"]);
    });

    it("leaves the scope out of counts and mass updates too", async () => {
        await seed();

        expect(await ActiveVoter.withoutGlobalScope("voters").count()).toBe(2);
        expect(await ActiveVoter.withoutGlobalScope(ActiveScope).update({ status: "checked" })).toBe(2);
        expect(names(await User.where("status", "checked").get())).toEqual(["Anna", "Bella"]);
    });
});

describe("withoutGlobalScopes", () => {
    it("with no list, leaves out every scope, soft deletes included", async () => {
        await seed();

        expect(names(await ActiveVoter.withoutGlobalScopes().get())).toEqual(["Anna", "Bella", "Chris", "Dave"]);
        expect(await User.withoutGlobalScopes().count()).toBe(4);
    });

    it("with a list, leaves out only those scopes", async () => {
        await seed();

        expect(names(await ActiveVoter.withoutGlobalScopes(["voters"]).get())).toEqual(["Anna", "Chris"]);
        expect(names(await ActiveVoter.query().withoutGlobalScopes([ActiveScope, "voters"]).get())).toEqual(["Anna", "Bella", "Chris"]);
    });
});

describe("withoutGlobalScopesExcept", () => {
    it("keeps only the scopes named", async () => {
        await seed();

        expect(names(await ActiveVoter.query().withoutGlobalScopesExcept(["voters"]).get())).toEqual(["Anna", "Bella", "Dave"]);
        expect(names(await ActiveVoter.query().withoutGlobalScopesExcept([ActiveScope]).get())).toEqual(["Anna", "Chris", "Dave"]);
        expect(names(await ActiveVoter.query().withoutGlobalScopesExcept([ActiveScope, "voters"]).get())).toEqual(["Anna", "Dave"]);
    });

    it("with an empty list, leaves out every scope", async () => {
        await seed();

        expect(names(await ActiveVoter.query().withoutGlobalScopesExcept([]).get())).toEqual(["Anna", "Bella", "Chris", "Dave"]);
    });

    it("names the scopes it leaves out", async () => {
        expect(ActiveVoter.query().withoutGlobalScopesExcept(["voters"]).removedScopes().sort()).toEqual(["ActiveScope", "SoftDeletingScope"]);
    });
});

describe("withoutTrashed", () => {
    it("undoes withTrashed, leaving soft-deleted rows out again", async () => {
        await seed();

        expect(names(await User.withTrashed().withoutTrashed().get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(await User.withTrashed().withoutTrashed().count()).toBe(3);
    });

    it("changes nothing on a query that leaves them out already", async () => {
        await seed();

        expect(names(await User.query().withoutTrashed().get())).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("works on a relation query", async () => {
        const { gb } = await seed();

        expect(await gb.related("users").withTrashed().count()).toBe(4);
        expect(names(await gb.related("users").withTrashed().withoutTrashed().get())).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("keeps the other scopes left out", async () => {
        await seed();

        expect(names(await ActiveVoter.query().withTrashed().withoutGlobalScope("voters").withoutTrashed().get())).toEqual(["Anna", "Chris"]);
    });

    it("leaves soft-deleted rows out after withoutGlobalScopes(), the other scopes still left out", async () => {
        await seed();

        expect(names(await ActiveVoter.withoutGlobalScopes().withoutTrashed().get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(names(await ActiveVoter.query().withoutGlobalScopesExcept([]).withoutTrashed().get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(ActiveVoter.withoutGlobalScopes().withoutTrashed().removedScopes().sort()).toEqual(["ActiveScope", "voters"]);
    });

    it("keeps its condition apart from an OR in the query's own conditions", async () => {
        await seed();

        const query = ActiveVoter.withoutGlobalScopes().where("name", "Anna").orWhere("name", "Dave").withoutTrashed();
        expect(names(await query.get())).toEqual(["Anna"]);
    });

    it("stays when every scope is left out after it, and goes when withTrashed() comes after it", async () => {
        await seed();

        expect(names(await ActiveVoter.query().withoutTrashed().withoutGlobalScopes().get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(names(await User.query().withoutTrashed().withTrashed().get())).toEqual(["Anna", "Bella", "Chris", "Dave"]);
    });
});

describe("withTrashed and onlyTrashed on a query", () => {
    it("onlyTrashed() keeps only the soft-deleted rows, on a query and on a relation query", async () => {
        const { gb } = await seed();

        expect(names(await User.query().onlyTrashed().get())).toEqual(["Dave"]);
        expect(await User.query().onlyTrashed().count()).toBe(1);
        expect(names(await gb.related("users").onlyTrashed().get())).toEqual(["Dave"]);
    });

    it("onlyTrashed() after withoutTrashed() keeps only the soft-deleted rows, its other conditions kept", async () => {
        await seed();

        expect(names(await User.query().withoutTrashed().onlyTrashed().get())).toEqual(["Dave"]);
        expect(names(await User.query().where("votes", ">", 5).onlyTrashed().get())).toEqual([]);
    });

    it("withTrashed(false) leaves the soft-deleted rows out, as withoutTrashed() does", async () => {
        await seed();

        expect(names(await User.query().withTrashed(false).get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(names(await User.query().withTrashed().withTrashed(false).get())).toEqual(["Anna", "Bella", "Chris"]);
        expect(names(await User.query().withTrashed(true).get())).toEqual(["Anna", "Bella", "Chris", "Dave"]);
    });
});
