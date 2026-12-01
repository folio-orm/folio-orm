import { describe, expect, it } from "vitest";
import { useDatabase } from "#tests/support/db";
import { names } from "#tests/support/helpers";
import { Post, User, type UserQuery } from "#tests/support/models";

useDatabase();

/*
 * Steps added to a query only under a condition: when() and unless(), and the plain steps tap() and pipe(). A step
 * works on the query itself, so what it adds joins the chain as if written there, and the query goes on from it.
 */

/**
 * Three users: Anna (10 votes, a post with 3 votes), Bella (5 votes, inactive, a post with 1 vote), Chris (0 votes).
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5, status: "inactive" });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", votes: 0 });

    await Post.create({ user_id: anna.id, title: "Anna's post", votes: 3 });
    await Post.create({ user_id: bella.id, title: "Bella's post", votes: 1 });

    return { anna, bella, chris };
}

/** Values JavaScript reads as false. */
const FALSY: unknown[] = [false, 0, -0, 0n, "", null, undefined, NaN];

/** Values JavaScript reads as true, some of which other languages read as false. */
const TRUTHY: unknown[] = [true, 1, -1, "a", "0", "false", [], {}];

describe("when", () => {
    it("runs the step for a truthy value, with the query and the value", async () => {
        await seed();
        const query = User.query();
        const seen: unknown[] = [];

        query.when("An", (q, term) => {
            seen.push(q, term);
            q.whereLike("name", `${term}%`);
        });

        expect(seen).toEqual([query, "An"]);
        expect(seen[0]).toBe(query);
        expect(names(await query.get())).toEqual(["Anna"]);
    });

    it("skips the step for every value JavaScript reads as false", () => {
        for (const value of FALSY) {
            let ran = false;

            User.query().when(value, () => {
                ran = true;
            });

            expect(ran, String(value)).toBe(false);
        }
    });

    it("runs the step for every value JavaScript reads as true: an empty array, an empty object and '0' included", () => {
        for (const value of TRUTHY) {
            let ran = false;

            User.query().when(value, () => {
                ran = true;
            });

            expect(ran, JSON.stringify(value)).toBe(true);
        }
    });

    it("a vote count of 0 skips the step, as any falsy value does", async () => {
        await seed();

        const minimum = (votes: number) => User.query().when(votes, (q, v) => q.where("votes", ">=", v));

        expect(names(await minimum(5).get())).toEqual(["Anna", "Bella"]);
        expect(names(await minimum(0).get())).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("runs otherwise with the falsy value, and leaves it alone for a truthy one", () => {
        const given: unknown[] = [];

        User.query().when(
            0,
            () => given.push("step"),
            (_q, value) => given.push("otherwise", value)
        );
        User.query().when(
            "A",
            (_q, value) => given.push("step", value),
            () => given.push("otherwise")
        );

        expect(given).toEqual(["otherwise", 0, "step", "A"]);
    });

    it("calls a condition function once, when when() runs, and hands on what it returns", async () => {
        await seed();
        let calls = 0;

        const query = User.query().when(
            () => {
                calls++;

                return 6;
            },
            (q, votes) => q.where("votes", ">=", votes)
        );

        expect(calls).toBe(1);
        expect(names(await query.get())).toEqual(["Anna"]);
        expect(calls).toBe(1);
    });

    it("returns the query it was called on, whatever the step returns", () => {
        const query = User.query();

        expect(query.when(true, () => 42)).toBe(query);
        expect(
            query.when(
                false,
                () => 42,
                () => "other"
            )
        ).toBe(query);
    });

    it("keeps the model's scopes and its soft deletes", async () => {
        const { chris } = await seed();
        await chris.delete();

        const active = await User.query()
            .when(true, (q) => q.active())
            .get();

        expect(names(active)).toEqual(["Anna"]);
    });

    it("is a step of the chain, not a group: an orWhere in it joins the conditions before it", async () => {
        await seed();

        const rows = await User.where("name", "Anna")
            .when(true, (q) => q.where("votes", ">", 100).orWhere("name", "Chris"))
            .get();

        expect(names(rows)).toEqual(["Chris"]);
    });

    it("keeps a closure group inside it as one condition", async () => {
        await seed();

        const rows = await User.where("name", "Anna")
            .when(true, (q) => q.where((g) => g.where("votes", ">", 100).orWhere("name", "Chris")))
            .get();

        expect(rows).toHaveLength(0);
    });

    it("can be nested, and used inside a whereHas closure", async () => {
        await seed();

        const withPostsOf = (votes: number, title?: string) =>
            User.query().whereHas("posts", (q) => q.when(votes, (q, v) => q.where("votes", ">=", v).when(title, (q, t) => q.where("title", t))));

        expect(names(await withPostsOf(2).get())).toEqual(["Anna"]);
        expect(names(await withPostsOf(0).get())).toEqual(["Anna", "Bella"]);
        expect(names(await withPostsOf(1, "Bella's post").get())).toEqual(["Bella"]);
    });

    it("starts a query from the model too", async () => {
        await seed();

        const rows = await User.when("Bella", (q, name) => q.where("name", name)).get();

        expect(names(rows)).toEqual(["Bella"]);
    });
});

describe("unless", () => {
    it("runs the step for a falsy value, with the query and the value", async () => {
        await seed();
        const query = User.query();
        const seen: unknown[] = [];

        query.unless(null, (q, value) => {
            seen.push(q, value);
            q.where("votes", 0);
        });

        expect(seen[0]).toBe(query);
        expect(seen[1]).toBeNull();
        expect(names(await query.get())).toEqual(["Chris"]);
    });

    it("skips the step for every truthy value, and for every falsy one runs it", () => {
        for (const value of TRUTHY) {
            let ran = false;

            User.query().unless(value, () => {
                ran = true;
            });

            expect(ran, JSON.stringify(value)).toBe(false);
        }

        for (const value of FALSY) {
            let ran = false;

            User.query().unless(value, () => {
                ran = true;
            });

            expect(ran, String(value)).toBe(true);
        }
    });

    it("runs otherwise with the truthy value", async () => {
        await seed();

        const rows = await User.query()
            .unless(
                "Bella",
                (q) => q.where("votes", ">", 100),
                (q, name) => q.where("name", name)
            )
            .get();

        expect(names(rows)).toEqual(["Bella"]);
    });

    it("calls a condition function once, and returns the query it was called on", () => {
        const query = User.query();
        let calls = 0;

        const returned = query.unless(
            () => {
                calls++;

                return false;
            },
            () => 42
        );

        expect(calls).toBe(1);
        expect(returned).toBe(query);
    });

    it("starts a query from the model too", async () => {
        await seed();

        const active = await User.unless(false, (q) => q.where("status", "active")).get();
        const bella = await User.unless(
            "Bella",
            (q) => q.where("votes", ">", 100),
            (q, name) => q.where("name", name)
        ).get();

        expect(names(active)).toEqual(["Anna", "Chris"]);
        expect(names(bella)).toEqual(["Bella"]);
    });
});

describe("tap and pipe", () => {
    it("tap runs a step on the query and returns the query, whatever the step returns", async () => {
        await seed();
        const query = User.query();

        const returned = query.tap((q) => {
            q.where("votes", ">", 1);

            return 42;
        });

        expect(returned).toBe(query);
        expect(names(await query.get())).toEqual(["Anna", "Bella"]);
    });

    it("pipe runs its steps in order, as if written one after another", async () => {
        await seed();
        const anna = (q: UserQuery) => q.where("name", "Anna");
        const orChris = (q: UserQuery) => q.orWhere("name", "Chris");
        const withVotes = (q: UserQuery) => q.where("votes", ">", 0);

        // name = Anna or name = Chris and votes > 0: AND binds first, so Chris (0 votes) is left out
        expect(names(await User.query().pipe(anna, orChris, withVotes).get())).toEqual(["Anna"]);
        expect(names(await User.query().pipe(withVotes, anna, orChris).get())).toEqual(["Anna", "Chris"]);
    });

    it("pipe with no steps leaves the query as it was", async () => {
        await seed();
        const query = User.query();

        expect(query.pipe()).toBe(query);
        expect(await query.count()).toBe(3);
    });
});
