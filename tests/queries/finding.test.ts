import { describe, expect, it } from "vitest";
import { ModelNotFoundException, MultipleRecordsFoundException } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Finders that fall back when nothing matches (findOrNew, findOr, firstOr, firstOrNew, existsOr, doesntExist), findOrFail
 * with several keys, and the single-value reads soleValue and valueOrFail. Each runs with a row that matches, with none, and with a soft-deleted
 * row, which every finder leaves out unless the query asks for trashed rows.
 */

/**
 * Anna (10 votes, admin, a dark theme), Bella (5 votes, no settings) and Chris (3 votes, soft-deleted); Anna's posts
 * "Hello" (10 votes) and "Second" (3); the United Kingdom.
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10, is_admin: true, settings: { theme: "dark" } });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5 });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 3 });
    await chris.delete();
    const hello = await Post.create({ user_id: anna.id, title: "Hello", votes: 10 });
    await Post.create({ user_id: anna.id, title: "Second", votes: 3 });
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });

    return { anna, bella, chris, hello, gb };
}

/**
 * A fallback that counts its calls, returning `value`.
 */
function fallback<T>(value: T): { fn: () => T; calls: () => number } {
    let calls = 0;

    return {
        fn: () => {
            calls++;

            return value;
        },
        calls: () => calls
    };
}

describe("finding within a query that holds an orWhere", () => {
    // Anna's post "Second" (3 votes), or a post titled "Nope": only "Second"
    const query = () => Post.where("votes", 3).orWhere("title", "Nope");

    it("find, findMany and findOrFail look for the key among the query's rows only", async () => {
        const { hello } = await seed();

        expect(await query().find(hello.id)).toBeNull();
        expect([...(await query().findMany([hello.id]))]).toEqual([]);
        expect([...(await query().find([hello.id]))]).toEqual([]);
        await expect(query().findOrFail(hello.id)).rejects.toThrow(ModelNotFoundException);
    });

    it("firstWhere and firstOrNew look for the value among the query's rows only", async () => {
        await seed();

        expect(await query().firstWhere("title", "Hello")).toBeNull();

        const made = await query().firstOrNew({ title: "Hello" });
        expect(made.exists).toBe(false);
    });
});

describe("findOrNew", () => {
    it("returns the model when the key matches", async () => {
        const { anna } = await seed();

        const found = await User.findOrNew(anna.id);
        expect([found.exists, found.id, found.name]).toEqual([true, anna.id, "Anna"]);

        const fromQuery = await User.query().findOrNew(anna.id);
        expect(fromQuery.id).toBe(anna.id);
    });

    it("returns a new, unsaved model when nothing matches, and writes nothing", async () => {
        await seed();

        const made = await User.findOrNew(999);
        expect(made.exists).toBe(false);
        expect(made.wasRecentlyCreated).toBe(false);
        expect(made.toJSON()).toEqual({});
        expect(await User.withTrashed().count()).toBe(3);
    });

    it("counts a soft-deleted row as missing, unless the query includes trashed rows", async () => {
        const { chris } = await seed();

        expect((await User.findOrNew(chris.id)).exists).toBe(false);

        const trashed = await User.withTrashed().findOrNew(chris.id);
        expect([trashed.exists, trashed.name, trashed.trashed()]).toEqual([true, "Chris", true]);
    });

    it("on a relation, finds only the parent's rows and gives a new model the parent's key", async () => {
        const { anna, bella, hello } = await seed();
        const other = await Post.create({ user_id: bella.id, title: "Third", votes: 7 });

        expect((await anna.related("posts").findOrNew(hello.id)).title).toBe("Hello");

        const draft = await anna.related("posts").findOrNew(other.id);
        expect([draft.exists, draft.user_id]).toEqual([false, anna.id]);
    });
});

describe("findOr", () => {
    it("returns the model when the key matches, without calling the fallback", async () => {
        const { anna } = await seed();
        const none = fallback("none");

        expect((await User.findOr(anna.id, none.fn)) as User).toMatchObject({ name: "Anna" });
        expect(none.calls()).toBe(0);
    });

    it("returns what the fallback returns when nothing matches, awaiting a promise", async () => {
        await seed();
        const none = fallback("none");

        expect(await User.findOr(999, none.fn)).toBe("none");
        expect(none.calls()).toBe(1);
        expect(await User.query().findOr(999, async () => "later")).toBe("later");
    });

    it("passes on an error the fallback throws", async () => {
        await seed();

        await expect(
            User.findOr(999, () => {
                throw new Error("No user 999.");
            })
        ).rejects.toThrow("No user 999.");
    });

    it("counts a soft-deleted row as missing, unless the query includes trashed rows", async () => {
        const { chris } = await seed();

        expect(await User.findOr(chris.id, () => null)).toBeNull();
        expect(((await User.withTrashed().findOr(chris.id, () => null)) as User).name).toBe("Chris");
    });
});

describe("firstOr", () => {
    it("returns the first model in the query's order, without calling the fallback", async () => {
        await seed();
        const none = fallback("none");

        expect(((await Post.query().orderBy("votes").firstOr(none.fn)) as Post).title).toBe("Second");
        expect(none.calls()).toBe(0);
    });

    it("returns what the fallback returns when nothing matches, awaiting a promise", async () => {
        await seed();

        expect(await Post.where("votes", ">", 100).firstOr(() => "none")).toBe("none");
        expect(await Post.where("votes", ">", 100).firstOr(async () => "later")).toBe("later");
    });

    it("counts a soft-deleted row as missing, unless the query includes trashed rows", async () => {
        await seed();

        expect(await User.where("name", "Chris").firstOr(() => "none")).toBe("none");
        expect(
            (
                (await User.withTrashed()
                    .where("name", "Chris")
                    .firstOr(() => "none")) as User
            ).votes
        ).toBe(3);
    });
});

describe("firstOrNew", () => {
    it("returns the first match as it is, leaving the values out", async () => {
        const { gb } = await seed();

        const found = await Country.firstOrNew({ code: "GB" }, { name: "Great Britain" });
        expect([found.exists, found.id, found.name]).toEqual([true, gb.id, "United Kingdom"]);
    });

    it("makes a new, unsaved model from the attributes and the values when nothing matches", async () => {
        await seed();

        const made = await Country.firstOrNew({ code: "FR" }, { name: "France" });
        expect(made.exists).toBe(false);
        expect(made.toJSON()).toEqual({ code: "FR", name: "France" });
        expect(await Country.count()).toBe(1);

        const fromQuery = await Country.query().firstOrNew({ code: "IE" });
        expect([fromQuery.exists, fromQuery.code]).toEqual([false, "IE"]);
    });

    it("counts a soft-deleted row as missing, unless the query includes trashed rows", async () => {
        const { chris } = await seed();

        const made = await User.firstOrNew({ email: "chris@example.com" }, { name: "Chris" });
        expect(made.exists).toBe(false);

        const trashed = await User.withTrashed().firstOrNew({ email: "chris@example.com" });
        expect([trashed.id, trashed.trashed()]).toEqual([chris.id, true]);
    });

    it("on a relation, finds only the parent's rows and gives a new model the parent's key", async () => {
        const { anna, bella } = await seed();

        expect((await anna.related("posts").firstOrNew({ title: "Hello" })).exists).toBe(true);

        const draft = await bella.related("posts").firstOrNew({ title: "Hello" }, { votes: 4 });
        expect(draft.exists).toBe(false);
        expect(draft.toJSON()).toEqual({ user_id: bella.id, title: "Hello", votes: 4 });
    });
});

describe("existsOr", () => {
    it("returns true when a row matches, without calling the fallback", async () => {
        await seed();
        const none = fallback("none");

        expect(await Post.where("votes", ">", 5).existsOr(none.fn)).toBe(true);
        expect(none.calls()).toBe(0);
    });

    it("returns what the fallback returns when nothing matches, awaiting a promise", async () => {
        await seed();

        expect(await Post.where("votes", ">", 100).existsOr(() => "none")).toBe("none");
        expect(await Post.where("votes", ">", 100).existsOr(async () => false)).toBe(false);
    });

    it("counts a soft-deleted row as missing, unless the query includes trashed rows", async () => {
        await seed();

        expect(await User.where("name", "Chris").existsOr(() => "none")).toBe("none");
        expect(
            await User.withTrashed()
                .where("name", "Chris")
                .existsOr(() => "none")
        ).toBe(true);
    });
});

describe("doesntExist", () => {
    it("is false when a row matches and true when none does", async () => {
        await seed();

        expect(await Post.where("votes", ">", 5).doesntExist()).toBe(false);
        expect(await Post.where("votes", ">", 100).doesntExist()).toBe(true);
    });

    it("is true on an empty table", async () => {
        expect(await Post.query().doesntExist()).toBe(true);
    });

    it("counts a soft-deleted row as missing, unless the query includes trashed rows", async () => {
        await seed();

        expect(await User.where("name", "Chris").doesntExist()).toBe(true);
        expect(await User.withTrashed().where("name", "Chris").doesntExist()).toBe(false);
    });
});

describe("findOrFail with several keys", () => {
    it("returns every model when each key matches, a key given twice counting once", async () => {
        const { anna, bella } = await seed();

        const users = await User.findOrFail([anna.id, bella.id]);
        const again = await User.query().findOrFail([bella.id, bella.id]);

        expect(users.map((user) => user.name).sort()).toEqual(["Anna", "Bella"]);
        expect(again.map((user) => user.name)).toEqual(["Bella"]);
    });

    it("throws ModelNotFoundException naming the keys that matched nothing", async () => {
        const { anna } = await seed();

        const error = await User.findOrFail([anna.id, 998, 999]).catch((e: unknown) => e);

        expect(error).toBeInstanceOf(ModelNotFoundException);
        expect((error as Error).message).toBe("No query results for model [User] 998, 999");
        expect((error as ModelNotFoundException).ids.map(String)).toEqual(["998", "999"]);
    });

    it("counts a soft-deleted row as missing, unless the query includes trashed rows", async () => {
        const { anna, chris } = await seed();

        await expect(User.findOrFail([anna.id, chris.id])).rejects.toThrow(ModelNotFoundException);
        expect((await User.withTrashed().findOrFail([anna.id, chris.id])).map((user) => user.name).sort()).toEqual(["Anna", "Chris"]);
    });

    it("returns an empty collection for no keys, without a query", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => User.findOrFail([]));

        expect(result.toArray()).toEqual([]);
        expect(statements).toEqual([]);
    });
});

describe("soleValue", () => {
    it("returns the column of the only matching row, cast as the model casts it", async () => {
        await seed();

        expect(await Post.where("title", "Hello").soleValue("votes")).toBe(10);
        expect(await User.where("name", "Anna").soleValue("is_admin")).toBe(true);
        expect(await User.where("name", "Anna").soleValue("settings")).toEqual({ theme: "dark" });
    });

    it("throws ModelNotFoundException when no row matches", async () => {
        await seed();

        const error = await User.where("name", "Nobody")
            .soleValue("votes")
            .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ModelNotFoundException);
        expect((error as Error).message).toBe("No query results for model [User].");
    });

    it("throws MultipleRecordsFoundException when more than one row matches", async () => {
        await seed();

        const error = await Post.query()
            .soleValue("title")
            .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(MultipleRecordsFoundException);
        expect((error as Error).message).toBe("2 records were found.");
    });

    it("leaves a soft-deleted row out, so it is neither the value nor a second match", async () => {
        await seed();

        await expect(User.where("name", "Chris").soleValue("votes")).rejects.toThrow(ModelNotFoundException);
        expect(await User.withTrashed().where("name", "Chris").soleValue("votes")).toBe(3);
        expect(await User.where("votes", "<", 6).soleValue("name")).toBe("Bella");
    });
});

describe("valueOrFail", () => {
    it("returns the column of the first row in the query's order, cast as the model casts it", async () => {
        await seed();

        expect(await Post.query().orderByDesc("votes").valueOrFail("title")).toBe("Hello");
        expect(await User.where("name", "Anna").valueOrFail("balance")).toBe("0.00");
        expect(await User.where("name", "Anna").valueOrFail("is_admin")).toBe(true);
    });

    it("returns null for a row whose column is null, without throwing", async () => {
        await seed();

        expect(await User.where("name", "Bella").valueOrFail("settings")).toBeNull();
    });

    it("throws ModelNotFoundException when no row matches", async () => {
        await seed();

        const error = await Post.where("votes", ">", 100)
            .valueOrFail("title")
            .catch((e: unknown) => e);
        expect(error).toBeInstanceOf(ModelNotFoundException);
        expect((error as Error).message).toBe("No query results for model [Post].");
    });

    it("counts a soft-deleted row as missing, unless the query includes trashed rows", async () => {
        await seed();

        await expect(User.where("name", "Chris").valueOrFail("votes")).rejects.toThrow(ModelNotFoundException);
        expect(await User.withTrashed().where("name", "Chris").valueOrFail("votes")).toBe(3);
    });
});
