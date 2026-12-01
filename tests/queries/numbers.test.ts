import { describe, expect, it } from "vitest";
import { column, Model } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { schema, useOwnTables } from "#tests/support/helpers";
import { Order, Post, User } from "#tests/support/models";

useDatabase();

/** A sensor reading: a float column. */
class Reading extends Model.define("num_readings", {
    id: column.id(),
    value: column.float().fillable()
}) {}

useOwnTables(["num_readings"], async () => {
    await schema().create("num_readings", (table) => {
        table.id();
        table.double("value");
    });
});

/*
 * Numbers that a JavaScript number can't hold: integers past 2^53, decimals past 15 digits, and averages of integers.
 */

describe("integers past 2^53", () => {
    it("read back with every digit, as text", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "a", votes: 1 });

        const big = dialect === "mssql" ? "cast(9007199254740995 as bigint)" : "9007199254740995";
        const row = (await Post.query().selectRaw(`${big} as n`).plain().firstOrFail()) as unknown as { n: unknown };

        expect(String(row.n)).toBe("9007199254740995");
    });

    it("small integers stay numbers", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 7 });

        expect((await User.findOrFail(anna.id)).votes).toBe(7);
    });
});

describe("decimals", () => {
    it.skipIf(dialect === "sqlite" || dialect === "mssql")("past 15 digits increment and sum exactly", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const order = await Order.create({ user_id: anna.id, total: "99999999999999999.95" });

        await Order.whereKey(order.id).increment("total", "0.10");

        expect(await Order.query().sum("total")).toBe("100000000000000000.05");
        expect(await Order.query().max("total")).toBe("100000000000000000.05");
    });

    it("an average of integers keeps its fraction", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "a", votes: 2 });
        await Post.create({ user_id: anna.id, title: "b", votes: 3 });

        expect(await Post.query().avg("votes")).toBe(2.5);
        expect((await User.query().withAvg("posts", "votes").firstOrFail()).getAttribute("posts_avg_votes")).toBe(2.5);
    });
});

describe("averages and sums, the same value on every database", () => {
    /**
     * Anna, Bella and Chris with 1, 2 and 2 votes and balances of 1.10, 2.25 and 3.00; Anna's posts with 1, 2 and 2
     * votes, and her orders of 1.10, 2.25 and 3.00.
     */
    async function seed() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 1, balance: "1.10" });
        await User.create({ name: "Bella", email: "bella@example.com", votes: 2, balance: "2.25" });
        await User.create({ name: "Chris", email: "chris@example.com", votes: 2, balance: "3.00" });

        for (const [votes, total] of [
            [1, "1.10"],
            [2, "2.25"],
            [2, "3.00"]
        ] as const) {
            await Post.create({ user_id: anna.id, title: `Votes ${votes}`, votes });
            await Order.create({ user_id: anna.id, total });
        }

        return { anna };
    }

    it("avg of an integer column is a full double, not MySQL's four decimals", async () => {
        await seed();

        expect(await User.query().avg("votes")).toBe(5 / 3);
        expect(await User.query().average("votes")).toBe(5 / 3);
    });

    it("avg of a float column is a full double", async () => {
        await Reading.create({ value: 1 });
        await Reading.create({ value: 2 });
        await Reading.create({ value: 2.5 });

        expect(await Reading.query().avg("value")).toBe(5.5 / 3);
    });

    it("avg of a decimal column is a number with every digit a double holds", async () => {
        await seed();

        expect(await User.query().avg("balance")).toBe(6.35 / 3);
    });

    it("withSum and withAvg of a column that isn't decimal are numbers, a decimal's sum its exact text", async () => {
        const { anna } = await seed();

        const user = await User.query().withSum("posts", "votes").withAvg("posts", "votes").withSum("orders", "total").findOrFail(anna.id);

        expect(user.getAttribute("posts_sum_votes")).toBe(5);
        expect(typeof user.getAttribute("posts_avg_votes")).toBe("number");
        expect(user.getAttribute("orders_sum_total")).toBe("6.35");

        const plain = (await User.query().withSum("posts", "votes").withAvg("posts", "votes").whereKey(anna.id).plain().firstOrFail()) as unknown as {
            posts_sum_votes: unknown;
            posts_avg_votes: unknown;
        };
        expect(plain.posts_sum_votes).toBe(5);
        expect(typeof plain.posts_avg_votes).toBe("number");
    });

    it("withSum is null, and withAvg null, for a row with no related rows", async () => {
        await seed();

        const bella = await User.query().withSum("posts", "votes").withAvg("posts", "votes").where("name", "Bella").firstOrFail();
        expect([bella.getAttribute("posts_sum_votes"), bella.getAttribute("posts_avg_votes")]).toEqual([null, null]);
    });
});
