import { describe, expect, it } from "vitest";
import { column, Model } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";
import { names, schema, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Soft deletes: every read path leaves trashed rows out, writes through queries and relations leave them alone,
 * find-or-create over a trashed match, the model's own state after delete and restore, a renamed deleted_at column, and
 * the deleted_at condition next to a join with another soft-deleting table.
 */

/** An account that soft-deletes, owned by a user who soft-deletes too. */
class Account extends Model.define("accounts", {
    id: column.id(),
    user_id: column.integer().fillable(),
    status: column.string().fillable(),
    ...column.softDeletes()
}) {
    declare user: User | null;

    /**
     * The account's user.
     */
    relations() {
        return { user: this.belongsTo(() => User, "user_id") };
    }
}

/** A memo whose soft-delete column is named removed_at. */
class Memo extends Model.define("memos", {
    id: column.id(),
    body: column.string().fillable(),
    removed_at: column.datetime().nullable(),
    ...column.timestamps()
}) {
    static override readonly softDeletes = true;
    static override DELETED_AT = "removed_at";
}

useOwnTables(["accounts", "memos"], async () => {
    await schema().create("accounts", (t) => {
        t.id();
        t.integer("user_id");
        t.string("status");
        t.softDeletes();
    });
    await schema().create("memos", (t) => {
        t.id();
        t.string("body", 100);
        t.timestamp("removed_at").nullable();
        t.timestamps();
    });
});

/**
 * Anna and Bella in the United Kingdom, Chris with no country; all three active.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: gb.id });
    const chris = await User.create({ name: "Chris", email: "chris@example.com" });

    return { gb, anna, bella, chris };
}

describe("every read path leaves soft-deleted rows out", () => {
    /**
     * Anna (United Kingdom, 1 vote), Bella (United Kingdom, 5 votes, soft-deleted) and Chris (2 votes), each with a post.
     */
    async function seedWithPosts() {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id, votes: 1 });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: gb.id, votes: 5 });
        const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 2 });

        for (const u of [anna, bella, chris]) {
            await Post.create({ user_id: u.id, title: `${u.name}'s` });
        }

        await bella.delete();

        return { gb, anna, bella, chris };
    }

    it("pluck, value, exists, sum and count", async () => {
        const { bella } = await seedWithPosts();

        const live = await User.count();

        expect(live).toBe(2);
        expect([...(await User.query().pluck("id"))].length).toBe(live);
        expect(await User.query().orderBy("votes", "desc").value("id")).not.toBe(bella.id);
        expect(await User.where("id", bella.id).exists()).toBe(false);
        expect(Number(await User.query().sum("votes"))).toBe(3);
    });

    it("withCount, has, an eager belongsTo and chunkById", async () => {
        const { gb, bella } = await seedWithPosts();

        expect((await Country.withCount("users").findOrFail(gb.id)).getAttribute("users_count")).toBe(1);
        expect(await Country.has("users", ">=", 2).count()).toBe(0);

        const bellasPost = await Post.where("user_id", bella.id).firstOrFail();
        expect((await Post.with("author").findOrFail(bellasPost.id)).author).toBeNull();

        let n = 0;
        await User.query().chunkById(1, async (chunk) => {
            n += chunk.length;
        });
        expect(n).toBe(2);
    });

    it("an orWhere stays inside the soft-delete scope", async () => {
        const { bella } = await seed();
        await bella.delete();

        expect(names(await User.where("name", "Anna").orWhere("email", bella.email).get())).toEqual(["Anna"]);
    });
});

describe("onlyTrashed() and withTrashed() beside an orWhere", () => {
    /**
     * Anna and Chris live, Bella soft-deleted.
     */
    async function seedTrashed() {
        const { anna, bella, chris } = await seed();
        await bella.delete();

        return { anna, bella, chris };
    }

    it("onlyTrashed() keeps to trashed rows whatever the query's conditions hold", async () => {
        const { anna } = await seedTrashed();

        expect(await User.onlyTrashed().orWhere("email", anna.email).get()).toHaveLength(0);
        expect(names(await User.onlyTrashed().where("name", "Bella").orWhere("name", "Chris").get())).toEqual(["Bella"]);
        expect(names(await User.where("name", "Bella").orWhere("name", "Chris").onlyTrashed().get())).toEqual(["Bella"]);
        expect(await User.onlyTrashed().where("name", "Bella").orWhere("name", "Chris").count()).toBe(1);
    });

    it("withTrashed() and onlyTrashed() inside a whereHas closure keep an orWhere inside the related rows", async () => {
        const { anna, bella, chris } = await seedTrashed();
        await Post.create({ user_id: anna.id, title: "By Anna" });
        await Post.create({ user_id: bella.id, title: "By Bella" });
        await Post.create({ user_id: chris.id, title: "By Chris" });

        const byTrashed = await Post.whereHas("author", (q) => q.onlyTrashed().where("name", "Bella").orWhere("name", "Chris")).get();

        expect(byTrashed.map((p) => p.title)).toEqual(["By Bella"]);
    });

    it("the last of withTrashed(), onlyTrashed() and withoutTrashed() is the one that counts", async () => {
        await seedTrashed();

        expect(await User.onlyTrashed().withTrashed().count()).toBe(3);
        expect(names(await User.onlyTrashed().withoutTrashed().get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.withTrashed().onlyTrashed().get())).toEqual(["Bella"]);
        expect(names(await User.onlyTrashed().withoutGlobalScopes().get())).toEqual(["Bella"]);
    });

    it("update(), restore() and forceDelete() after onlyTrashed() change only the trashed rows", async () => {
        const { anna, bella, chris } = await seedTrashed();
        const before = (await User.findOrFail(chris.id)).updated_at;

        expect(await User.onlyTrashed().where("name", "Bella").orWhere("name", "Chris").update({ votes: 7 })).toBe(1);
        expect((await User.findOrFail(chris.id)).votes).toBe(0);

        expect(await User.onlyTrashed().where("name", "Bella").orWhere("name", "Chris").restore()).toBe(1);
        expect((await User.findOrFail(chris.id)).updated_at).toEqual(before);
        await bella.refresh();
        await bella.delete();

        expect(await User.onlyTrashed().where("name", "Bella").orWhere("name", "Anna").forceDelete()).toBe(1);
        expect(names(await User.withTrashed().get())).toEqual(["Anna", "Chris"]);
        expect(await User.findOrFail(anna.id)).toBeTruthy();
    });

    it("forceDelete() and restore() after withoutTrashed() reach only the live rows, whatever came before it", async () => {
        const { anna, bella } = await seedTrashed();
        const trashedAt = (await User.withTrashed().findOrFail(bella.id)).deleted_at;

        expect(await User.withTrashed().where("name", "Bella").orWhere("name", "Chris").withoutTrashed().restore()).toBe(1);
        expect((await User.withTrashed().findOrFail(bella.id)).deleted_at).toEqual(trashedAt);

        expect(await User.withTrashed().where("name", "Bella").orWhere("name", "Anna").withoutTrashed().forceDelete()).toBe(1);
        expect(names(await User.withTrashed().get())).toEqual(["Bella", "Chris"]);
        expect(await User.withTrashed().find(anna.id)).toBeNull();
        expect(await User.onlyTrashed().count()).toBe(1);
    });

    it("restoreOrCreate() and createOrRestore() keep to withoutTrashed() or onlyTrashed() when it came last", async () => {
        const { bella } = await seedTrashed();

        const fresh = await User.withTrashed().withoutTrashed().restoreOrCreate({ name: "Bella" }, { email: "bella.2@example.com" });
        expect(fresh.id).not.toBe(bella.id);
        expect((await User.withTrashed().findOrFail(bella.id)).trashed()).toBe(true);

        const back = await User.onlyTrashed().restoreOrCreate({ name: "Bella" });
        expect([back.id, back.trashed()]).toEqual([bella.id, false]);

        await expect(User.onlyTrashed().createOrRestore({ email: "anna@example.com" }, { name: "Anna" })).rejects.toThrow();
        expect(await User.withTrashed().where("email", "anna@example.com").count()).toBe(1);
    });

    it("delete() after withTrashed() soft-deletes only the live rows its conditions match", async () => {
        const { bella } = await seedTrashed();
        const trashedAt = (await User.withTrashed().findOrFail(bella.id)).deleted_at;

        expect(await User.withTrashed().where("name", "Bella").orWhere("name", "Anna").delete()).toBe(1);
        expect((await User.withTrashed().findOrFail(bella.id)).deleted_at).toEqual(trashedAt);
        expect(names(await User.query().get())).toEqual(["Chris"]);
        expect(await User.onlyTrashed().where("name", "Chris").orWhere("name", "Bella").delete()).toBe(0);
    });
});

describe("writes leave soft-deleted rows alone", () => {
    it("a mass update leaves trashed rows alone", async () => {
        const { anna } = await seed();
        await anna.delete();

        expect(await User.where("status", "active").update({ votes: 9 })).toBe(2);
        expect((await User.withTrashed().findOrFail(anna.id)).votes).toBe(0);
    });

    it("an update through a relation leaves the trashed rows alone", async () => {
        const { gb, bella } = await seed();
        await bella.delete();

        expect(await gb.related("users").update({ status: "inactive" })).toBe(1);
        expect((await User.withTrashed().findOrFail(bella.id)).status).toBe("active");
    });

    it("a delete through a relation is a soft delete", async () => {
        const { gb } = await seed();

        await gb.related("users").delete();

        expect(await User.onlyTrashed().count()).toBe(2);
        expect(await User.withTrashed().count()).toBe(3);
    });

    it("upsert() over a trashed match updates it and leaves it trashed", async () => {
        const { anna } = await seed();
        await anna.delete();

        await User.upsert([{ name: "Anna 2", email: anna.email }], "email", ["name"]);

        const row = await User.withTrashed().findOrFail(anna.id);
        expect([row.name, row.trashed()]).toEqual(["Anna 2", true]);
    });
});

describe("find-or-create when the match is soft-deleted", () => {
    it("firstOrCreate() and createOrFirst() fail with the unique error, not null and not a hang", async () => {
        const { anna } = await seed();
        await anna.delete();

        await expect(User.firstOrCreate({ email: anna.email }, { name: "Anna" })).rejects.toThrow(/unique|duplicate/i);
        await expect(User.createOrFirst({ email: anna.email }, { name: "Anna" })).rejects.toThrow(/unique|duplicate/i);
    });
});

describe("the model's own state", () => {
    it("a new model isn't trashed", async () => {
        expect((await User.create({ name: "Anna", email: "anna@example.com" })).trashed()).toBe(false);
    });

    it("restore() clears deleted_at on the model and trashed() is false", async () => {
        const { anna } = await seed();
        await anna.delete();

        const trashed = await User.onlyTrashed().findOrFail(anna.id);
        expect(trashed.trashed()).toBe(true);

        await trashed.restore();

        expect(trashed.deleted_at).toBeNull();
        expect(trashed.trashed()).toBe(false);
        expect((await User.findOrFail(anna.id)).deleted_at).toBeNull();
    });

    it("a model whose DELETED_AT is removed_at", async () => {
        const memo = await Memo.create({ body: "x" });

        await memo.delete();

        expect(memo.removed_at).toBeInstanceOf(Date);
        expect(memo.trashed()).toBe(true);
        expect(await Memo.count()).toBe(0);
        expect(await Memo.withTrashed().count()).toBe(1);
        expect(await Memo.onlyTrashed().count()).toBe(1);

        await memo.restore();

        expect(await Memo.count()).toBe(1);
    });
});

describe("the soft-delete condition is qualified when both joined tables soft-delete", () => {
    /**
     * Anna with an active account, Bella with a deleted account.
     */
    async function seedAccounts() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        await Account.create({ user_id: anna.id, status: "active" });
        const gone = await Account.create({ user_id: bella.id, status: "active" });
        await gone.delete();

        return { anna, bella };
    }

    it("a join with another soft-deleting table runs, the users condition on users.deleted_at", async () => {
        await seedAccounts();

        const users = await User.query()
            .join("accounts" as never, "accounts.user_id", "=", "users.id")
            .where("accounts.status" as never, "active" as never)
            .orderBy("users.id")
            .get();

        expect(users.map((u) => u.name)).toEqual(["Anna", "Bella"]);
    });

    it("an aliased query joined to an aliased soft-deleting table counts", async () => {
        await seedAccounts();

        const joined = User.query()
            .as("u")
            .join("accounts as a" as never, "a.user_id", "=", "u.id");

        expect(await joined.count()).toBe(2);
    });

    it("whereHas and with from a soft-deleting model to another", async () => {
        const { anna } = await seedAccounts();
        await (await User.findOrFail(anna.id)).delete();

        expect(await Account.whereHas("user").count()).toBe(0);

        const accounts = await Account.withTrashed().with("user").get();
        expect(accounts.map((a) => a.user)).toEqual([null, expect.anything()]);
    });
});

describe("the soft-delete calls on a model that doesn't soft delete", () => {
    it("refuse, since they would read or change every row without a word", async () => {
        expect(() => Post.query().withTrashed()).toThrow("withTrashed() needs a model that soft deletes; [Post] doesn't (add column.softDeletes()).");
        expect(() => Post.withTrashed()).toThrow("withTrashed() needs a model that soft deletes");
        expect(() => Post.query().onlyTrashed()).toThrow("onlyTrashed() needs a model that soft deletes");
        expect(() => Post.onlyTrashed()).toThrow("onlyTrashed() needs a model that soft deletes");
        expect(() => Post.query().withoutTrashed()).toThrow("withoutTrashed() needs a model that soft deletes");
        await expect(Post.query().restore()).rejects.toThrow("restore() needs a model that soft deletes");
        await expect(Post.restoreOrCreate({ title: "Draft" })).rejects.toThrow("restoreOrCreate() needs a model that soft deletes");
        await expect(Post.createOrRestore({ title: "Draft" })).rejects.toThrow("createOrRestore() needs a model that soft deletes");
        expect(await Post.count()).toBe(0);
    });

    it("withTrashed(false) on a model that soft deletes is withoutTrashed()", async () => {
        expect(Account.query().withTrashed(false).toSql()).toEqual(Account.query().withoutTrashed().toSql());
    });
});
