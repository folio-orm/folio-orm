import { describe, expect, expectTypeOf, it } from "vitest";
import { Collection } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Item, Order, Post, User, UserQuery } from "#tests/support/models";
import { expectSql } from "#tests/support/sql";

useDatabase();

/*
 * The collection a query returns: its model methods (modelKeys, contains, except, only, diff, intersect, toQuery,
 * makeHidden, makeVisible, append), its general helpers (isEmpty, isNotEmpty, last, keyBy, sortBy, sortByDesc,
 * partition) and its output (toArray), on empty collections, models compared by key, and models of two classes.
 */

/**
 * Anna (10 votes), Bella (5) and Chris (5), inserted in that order, read back as one collection by id; and Anna's post.
 */
async function seed() {
    for (const [name, votes] of [
        ["Anna", 10],
        ["Bella", 5],
        ["Chris", 5]
    ] as const) {
        await User.create({ name, email: `${name.toLowerCase()}@example.com`, password: "secret", votes });
    }

    const users = await User.query().orderBy("id").get();
    const post = await Post.create({ user_id: users[0]!.id, title: "One" });

    return { users, anna: users[0]!, bella: users[1]!, chris: users[2]!, post };
}

/**
 * Orders whose totals sort differently as text and as numbers: 9.50, 100.00 and 10.00, in that order of ids.
 */
async function seedOrders() {
    for (const total of ["9.5", "100", "10"]) {
        await Order.create({ user_id: 1, total });
    }

    return await Order.query().orderBy("id").get();
}

/**
 * The totals of some orders, in their order.
 */
function totalsOf(orders: readonly Order[]): unknown[] {
    return orders.map((order) => order.total);
}

/**
 * The names of some users, in their order.
 */
function namesOf(users: readonly User[]): string[] {
    return users.map((user) => user.name);
}

describe("isEmpty() and isNotEmpty()", () => {
    it("say whether there are items", async () => {
        const { users } = await seed();

        expect(users.isEmpty()).toBe(false);
        expect(users.isNotEmpty()).toBe(true);
        expect(Collection.make().isEmpty()).toBe(true);
        expect(Collection.make().isNotEmpty()).toBe(false);
    });

    it("a query that finds no rows gives an empty collection", async () => {
        await seed();

        const none = await User.where("votes", ">", 100).get();

        expect(none).toBeInstanceOf(Collection);
        expect(none.isEmpty()).toBe(true);
    });
});

describe("last()", () => {
    it("gives the last item, or the last one a predicate accepts", async () => {
        const { users, chris, bella } = await seed();

        expect(users.last()).toBe(chris);
        expect(users.last((user) => user.name !== "Chris")).toBe(bella);
        expect(users.last((user) => user.votes > 100)).toBeUndefined();
    });

    it("gives the predicate each item's index, from the end", async () => {
        const { users } = await seed();
        const seen: number[] = [];

        users.last((_user, index) => {
            seen.push(index);

            return index === 1;
        });

        expect(seen).toEqual([2, 1]);
    });

    it("gives undefined for an empty collection", () => {
        expect(Collection.make<User>().last()).toBeUndefined();
        expect(Collection.make<User>().last(() => true)).toBeUndefined();
    });
});

describe("modelKeys()", () => {
    it("gives the models' keys in their order", async () => {
        const { users, anna, bella, chris } = await seed();

        expect(users.modelKeys()).toEqual([anna.id, bella.id, chris.id]);
        expect(users.sortByDesc("id").modelKeys()).toEqual([chris.id, bella.id, anna.id]);
        expect(Collection.make<User>().modelKeys()).toEqual([]);
    });

    it("gives text keys as text", async () => {
        const box = await Item.create({ name: "Box" });
        const bag = await Item.create({ name: "Bag" });

        expect(Collection.make([box, bag]).modelKeys()).toEqual([box.id, bag.id]);
        expect(typeof box.id).toBe("string");
    });
});

describe("contains()", () => {
    it("finds a model by its row: the same row read again counts, a model of another class with the same key doesn't", async () => {
        const { users, anna, post } = await seed();
        const again = await User.findOrFail(anna.id);

        expect(post.id).toBe(anna.id);
        expect(users.contains(anna)).toBe(true);
        expect(users.contains(again)).toBe(true);
        expect(users.contains(post)).toBe(false);
        expect(users.contains(new User({ name: "Anna" }))).toBe(false);
    });

    it("finds a key, given as a number or as text", async () => {
        const { users, bella } = await seed();

        expect(users.contains(bella.id)).toBe(true);
        expect(users.contains(String(bella.id))).toBe(true);
        expect(users.contains(999)).toBe(false);
    });

    it("asks a predicate", async () => {
        const { users } = await seed();

        expect(users.contains((user) => user.votes === 5)).toBe(true);
        expect(users.contains((user) => user.votes === 6)).toBe(false);
    });

    it("finds nothing in an empty collection", async () => {
        const { anna } = await seed();

        expect(Collection.make<User>().contains(anna)).toBe(false);
        expect(Collection.make<User>().contains(anna.id)).toBe(false);
        expect(Collection.make<User>().contains(() => true)).toBe(false);
    });
});

describe("except() and only()", () => {
    it("except() keeps the models whose keys aren't listed, in their order", async () => {
        const { users, anna, bella } = await seed();

        expect(namesOf(users.except([bella.id]))).toEqual(["Anna", "Chris"]);
        expect(namesOf(users.except([String(anna.id), 999]))).toEqual(["Bella", "Chris"]);
        expect(namesOf(users.except([]))).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("only() keeps the models whose keys are listed, in the collection's order", async () => {
        const { users, anna, chris } = await seed();

        expect(namesOf(users.only([chris.id, anna.id]))).toEqual(["Anna", "Chris"]);
        expect(namesOf(users.only([String(chris.id)]))).toEqual(["Chris"]);
        expect(users.only([999])).toEqual([]);
        expect(users.only([])).toEqual([]);
    });

    it("both give a new collection and leave this one alone", async () => {
        const { users, anna } = await seed();

        const rest = users.except([anna.id]);
        const one = users.only([anna.id]);

        expect(rest).toBeInstanceOf(Collection);
        expect(one).toBeInstanceOf(Collection);
        expect(rest).not.toBe(users);
        expect(users).toHaveLength(3);
        expect(Collection.make<User>().except([1])).toEqual([]);
        expect(Collection.make<User>().only([1])).toEqual([]);
    });
});

describe("diff() and intersect()", () => {
    it("diff() keeps the models whose keys aren't among the others'", async () => {
        const { users, bella } = await seed();
        const again = await User.findOrFail(bella.id);

        expect(namesOf(users.diff([again]))).toEqual(["Anna", "Chris"]);
        expect(namesOf(users.diff(users.only([bella.id])))).toEqual(["Anna", "Chris"]);
        expect(namesOf(users.diff([]))).toEqual(["Anna", "Bella", "Chris"]);
        expect(users.diff(users)).toEqual([]);
    });

    it("intersect() keeps the models whose keys are among the others'", async () => {
        const { users, anna, chris } = await seed();
        const again = await User.findOrFail(chris.id);

        expect(namesOf(users.intersect([again, anna]))).toEqual(["Anna", "Chris"]);
        expect(users.intersect([])).toEqual([]);
        expect(namesOf(users.intersect(users))).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("an empty collection gives an empty collection", async () => {
        const { users } = await seed();

        expect(Collection.make<User>().diff(users)).toEqual([]);
        expect(Collection.make<User>().intersect(users)).toEqual([]);
        expect(Collection.make<User>().diff(users)).toBeInstanceOf(Collection);
    });

    it("compare by key alone, as documented: a model of another class with the same key counts as present", async () => {
        const { users, post } = await seed();
        const others = [post] as unknown as User[];

        expect(namesOf(users.diff(others))).toEqual(["Bella", "Chris"]);
        expect(namesOf(users.intersect(others))).toEqual(["Anna"]);
    });
});

describe("keyBy()", () => {
    it("gives an object of the models by an attribute or a function's value", async () => {
        const { users, anna, bella, chris } = await seed();

        expect(users.keyBy("name")).toEqual({ Anna: anna, Bella: bella, Chris: chris });
        expect(users.keyBy((user) => user.email.split("@")[0]).bella).toBe(bella);
    });

    it("keeps the last model of a value that repeats", async () => {
        const { users, anna, chris } = await seed();

        expect(users.keyBy("votes")).toEqual({ 10: anna, 5: chris });
    });

    it("gives an empty object for an empty collection", () => {
        expect(Collection.make<User>().keyBy("name")).toEqual({});
    });
});

describe("sortBy() and sortByDesc()", () => {
    it("sort a copy by an attribute, ties kept in their order", async () => {
        const { users } = await seed();

        expect(namesOf(users.sortBy("votes"))).toEqual(["Bella", "Chris", "Anna"]);
        expect(namesOf(users.sortByDesc("votes"))).toEqual(["Anna", "Bella", "Chris"]);
        expect(namesOf(users)).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("sort by a function's value", async () => {
        const { users } = await seed();

        expect(namesOf(users.sortBy((user) => user.name.length * 10 - user.votes))).toEqual(["Anna", "Bella", "Chris"]);
        expect(namesOf(users.sortByDesc((user) => user.name))).toEqual(["Chris", "Bella", "Anna"]);
    });

    it("sort by a date attribute", async () => {
        const { users, anna, bella, chris } = await seed();

        await User.query().whereKey(anna.id).update({ born_on: "1992-01-01" });
        await User.query().whereKey(bella.id).update({ born_on: "1990-01-01" });
        await User.query().whereKey(chris.id).update({ born_on: "1991-01-01" });

        const fresh = await users.fresh();

        expect(namesOf(fresh.sortBy("born_on"))).toEqual(["Bella", "Chris", "Anna"]);
        expect(namesOf(fresh.sortByDesc("born_on"))).toEqual(["Anna", "Chris", "Bella"]);
    });

    it("give a collection, empty for an empty one", async () => {
        const { users } = await seed();

        expect(users.sortBy("name")).toBeInstanceOf(Collection);
        expect(users.sortBy("name")).not.toBe(users);
        expect(Collection.make<User>().sortBy("name")).toEqual([]);
        expect(Collection.make<User>().sortByDesc("name")).toEqual([]);
    });

    it("sort decimal text by its value, exactly, as a decimal column reads", async () => {
        const orders = await seedOrders();

        expect(totalsOf(orders.sortBy("total"))).toEqual(["9.50", "10.00", "100.00"]);
        expect(totalsOf(orders.sortByDesc("total"))).toEqual(["100.00", "10.00", "9.50"]);

        // past 15 digits a float can't tell these apart
        const big = Collection.make([{ total: "12345678901234567.89" }, { total: "12345678901234567.88" }, { total: "-0.5" }, { total: 3 }]);

        expect(big.sortBy("total").map((row) => row.total)).toEqual(["-0.5", 3, "12345678901234567.88", "12345678901234567.89"]);
    });
});

describe("partition()", () => {
    it("gives the models a predicate accepts and the rest, as two collections", async () => {
        const { users } = await seed();

        const [high, low] = users.partition((user) => user.votes > 5);

        expect(high).toBeInstanceOf(Collection);
        expect(low).toBeInstanceOf(Collection);
        expect(namesOf(high)).toEqual(["Anna"]);
        expect(namesOf(low)).toEqual(["Bella", "Chris"]);
    });

    it("gives the predicate each item's index", async () => {
        const { users } = await seed();

        const [even, odd] = users.partition((_user, index) => index % 2 === 0);

        expect(namesOf(even)).toEqual(["Anna", "Chris"]);
        expect(namesOf(odd)).toEqual(["Bella"]);
    });

    it("gives two empty collections for an empty one", () => {
        expect(Collection.make<User>().partition(() => true)).toEqual([[], []]);
    });
});

describe("first()", () => {
    it("gives the first item, or the first one a predicate accepts", async () => {
        const { users, anna, bella } = await seed();

        expect(users.first()).toBe(anna);
        expect(users.first((user) => user.votes === 5)).toBe(bella);
        expect(users.first((user) => user.votes > 100)).toBeUndefined();
        expect(Collection.make<User>().first()).toBeUndefined();
    });
});

describe("unique()", () => {
    it("keeps the first model of each key: the same row read twice counts once", async () => {
        const { users, anna } = await seed();
        const again = (await User.find(anna.id))!;

        const unique = Collection.make([...users, again]).unique();

        expect(unique).toBeInstanceOf(Collection);
        expect(namesOf(unique)).toEqual(["Anna", "Bella", "Chris"]);
        expect(unique[0]).toBe(anna);
    });

    it("keeps the first item of each attribute's or function's value", async () => {
        const { users } = await seed();

        expect(namesOf(users.unique("votes"))).toEqual(["Anna", "Bella"]);
        expect(namesOf(users.unique((user) => user.name.length))).toEqual(["Anna", "Bella"]);
    });

    it("compares other items by value, a number and its text being two values", () => {
        expect(Collection.make([1, "1", 2, 1, "two", "two"]).unique().all()).toEqual([1, "1", 2, "two"]);
        expect(Collection.make<number>().unique()).toEqual([]);
    });
});

describe("sum(), avg(), min() and max()", () => {
    it("total, average and compare an attribute of the models", async () => {
        const { users } = await seed();

        expect(users.sum("votes")).toBe(20);
        expect(users.avg("votes")).toBeCloseTo(20 / 3, 10);
        expect(users.min("votes")).toBe(5);
        expect(users.max("votes")).toBe(10);
    });

    it("take a function's value, or the items themselves", async () => {
        const { users } = await seed();

        expect(users.sum((user) => user.votes * 2)).toBe(40);
        expect(users.min((user) => user.name)).toBe("Anna");
        expect(users.max((user) => user.name)).toBe("Chris");
        expect(Collection.make([4, 1, 7]).sum()).toBe(12);
        expect(Collection.make([4, 1, 7]).avg()).toBe(4);
        expect(Collection.make([4, 1, 7]).min()).toBe(1);
        expect(Collection.make([4, 1, 7]).max()).toBe(7);
    });

    it("leave missing values out of min() and max(), and count them as 0 in sum()", () => {
        const rows = Collection.make<{ votes?: number | null }>([{ votes: 3 }, { votes: null }, { votes: 8 }, {}]);

        expect(rows.min("votes")).toBe(3);
        expect(rows.max("votes")).toBe(8);
        expect(rows.sum("votes")).toBe(11);
        expect(Collection.make([{ votes: null }]).min("votes")).toBeNull();
    });

    it("leave nulls and missing values out of avg(), as of min() and max()", () => {
        const rows = Collection.make<{ votes?: number | null }>([{ votes: 2 }, { votes: null }, { votes: 4 }, {}]);

        expect(Collection.make([2, null, 4]).avg()).toBe(3);
        expect(rows.avg("votes")).toBe(3);
        expect(rows.avg((row) => row.votes)).toBe(3);
        expect(Collection.make([{ votes: null }]).avg("votes")).toBeNull();
    });

    it("compare decimal text as numbers, exactly, in min() and max()", async () => {
        const orders = await seedOrders();

        expect(orders.min("total")).toBe("9.50");
        expect(orders.max("total")).toBe("100.00");
        expect(Collection.make(["10.00", "9.50", "-1.25", "-1.5"]).min()).toBe("-1.5");
        expect(Collection.make(["10.00", "9.50", "-1.25", "-1.5"]).max()).toBe("10.00");
        expect(Collection.make(["12345678901234567.88", "12345678901234567.89"]).max()).toBe("12345678901234567.89");
        expect(Collection.make(["12345678901234567.89", "12345678901234567.88"]).min()).toBe("12345678901234567.88");
        expect(Collection.make<unknown>([12, "9.50", 10n]).max()).toBe(12);
        expect(Collection.make<unknown>([12, "9.50", 10n]).min()).toBe("9.50");

        // a number JavaScript prints in exponent form compares by its digits
        expect(Collection.make<unknown>(["999999999999999999999.99", 1e21]).max()).toBe(1e21);
        expect(Collection.make<unknown>(["0.0000002", 1e-7]).min()).toBe(1e-7);
    });

    it("sum() adds decimal text exactly, giving text at the largest scale among the values, as a decimal column's sum reads", async () => {
        const orders = await seedOrders();

        expect(orders.sum("total")).toBe("119.50");
        expect(orders.sum((order) => order.total)).toBe("119.50");
        expectTypeOf(orders.sum("total")).toEqualTypeOf<string | number>();

        // a float would give 0.30000000000000004 and lose the last cent past 15 digits
        expect(Collection.make(["0.10", "0.20"]).sum()).toBe("0.30");
        expect(Collection.make(["12345678901234567.89", "0.01"]).sum()).toBe("12345678901234567.90");

        expect(Collection.make(["1.5", "2.25"]).sum()).toBe("3.75");
        expect(Collection.make(["1.50", "2"]).sum()).toBe("3.50");
        expect(Collection.make(["1", "2"]).sum()).toBe("3");
        expect(Collection.make(["-1.25", "0.25"]).sum()).toBe("-1.00");
        expect(Collection.make(["-0.5", "0.5"]).sum()).toBe("0.0");
        expect(Collection.make(["+.5", "2."]).sum()).toBe("2.5");
    });

    it("sum() adds a number or bigint beside decimal text by the digits JavaScript prints for it", () => {
        expect(Collection.make<unknown>(["1.50", 2, 0.125]).sum()).toBe("3.625");
        expect(Collection.make<unknown>([10n, "0.5"]).sum()).toBe("10.5");
        expect(Collection.make<unknown>([0.1, "0.2"]).sum()).toBe("0.3");
        expect(Collection.make<unknown>([1e21, "0.5"]).sum()).toBe("1000000000000000000000.5");
    });

    it("sum() leaves nulls and missing values out of decimal text, and gives the number 0 with no value to add", () => {
        const rows = Collection.make<{ total?: string | null }>([{ total: "1.50" }, { total: null }, {}, { total: "2.25" }]);

        expect(rows.sum("total")).toBe("3.75");
        expect(rows.sum((row) => row.total)).toBe("3.75");
        expect(Collection.make(["1.50", null, undefined]).sum()).toBe("1.50");
        expect(Collection.make<{ total?: string | null }>([{ total: null }, {}]).sum("total")).toBe(0);
        expect(Collection.make<Order>().sum("total")).toBe(0);
        expectTypeOf(Collection.make<User>().sum("votes")).toEqualTypeOf<number>();
    });

    it("sum() refuses text that isn't a number, and a value beside decimal text that isn't a finite number", () => {
        expect(() => Collection.make(["abc"]).sum()).toThrow('sum() adds numbers and numeric text, and "abc" is neither.');
        expect(() => Collection.make(["1.50", "1,000.00"]).sum()).toThrow('sum() adds numbers and numeric text, and "1,000.00" is neither.');
        expect(() => Collection.make<unknown>(["1.50", true]).sum()).toThrow("sum() adds numbers and numeric text, and true is neither.");
        expect(() => Collection.make<unknown>(["1.50", NaN]).sum()).toThrow("sum() adds numbers and numeric text, and NaN is neither.");
        expect(() => Collection.make<unknown>(["1.50", Infinity]).sum()).toThrow("sum() adds numbers and numeric text, and Infinity is neither.");
    });

    it("give 0 for the sum and null for the rest on an empty collection", () => {
        const none = Collection.make<User>();

        expect(none.sum("votes")).toBe(0);
        expect(none.avg("votes")).toBeNull();
        expect(none.min("votes")).toBeNull();
        expect(none.max("votes")).toBeNull();
    });
});

describe("where(), firstWhere(), whereIn() and whereNotIn()", () => {
    it("where() with a value keeps the items equal to it, loosely: 5 matches the text 5", async () => {
        const { users } = await seed();

        expect(namesOf(users.where("votes", 5))).toEqual(["Bella", "Chris"]);
        expect(namesOf(users.where("votes", "5"))).toEqual(["Bella", "Chris"]);
        expect(users.where("votes", 7)).toEqual([]);
    });

    it("where() compares with each operator: == and != loosely, === and !== strictly", async () => {
        const { users } = await seed();

        expect(namesOf(users.where("votes", "==", "5"))).toEqual(["Bella", "Chris"]);
        expect(namesOf(users.where("votes", "===", "5"))).toEqual([]);
        expect(namesOf(users.where("votes", "===", 5))).toEqual(["Bella", "Chris"]);
        expect(namesOf(users.where("votes", "!=", "5"))).toEqual(["Anna"]);
        expect(namesOf(users.where("votes", "<>", 5))).toEqual(["Anna"]);
        expect(namesOf(users.where("votes", "!==", "5"))).toEqual(["Anna", "Bella", "Chris"]);
        expect(namesOf(users.where("votes", "<", 10))).toEqual(["Bella", "Chris"]);
        expect(namesOf(users.where("votes", "<=", 10))).toEqual(["Anna", "Bella", "Chris"]);
        expect(namesOf(users.where("votes", ">", 5))).toEqual(["Anna"]);
        expect(namesOf(users.where("votes", ">=", 5))).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("firstWhere() gives the first item that matches, or undefined", async () => {
        const { users, anna, bella } = await seed();

        expect(users.firstWhere("votes", 5)).toBe(bella);
        expect(users.firstWhere("votes", ">", 5)).toBe(anna);
        expect(users.firstWhere("votes", ">", 10)).toBeUndefined();
    });

    it("whereIn() and whereNotIn() keep the items whose value is, or isn't, in the list, a number matching its text", async () => {
        const { users } = await seed();

        expect(namesOf(users.whereIn("votes", [10, "5"]))).toEqual(["Anna", "Bella", "Chris"]);
        expect(namesOf(users.whereIn("name", ["Bella"]))).toEqual(["Bella"]);
        expect(namesOf(users.whereNotIn("votes", ["5"]))).toEqual(["Anna"]);
        expect(namesOf(users.whereNotIn("name", []))).toEqual(["Anna", "Bella", "Chris"]);
        expect(users.whereIn("name", [])).toEqual([]);
    });

    it("compare decimal text as numbers, exactly, with each operator, and whereIn() matches it by its value", async () => {
        const orders = await seedOrders();

        expect(totalsOf(orders.where("total", ">", "9.75"))).toEqual(["100.00", "10.00"]);
        expect(totalsOf(orders.where("total", "<", 10))).toEqual(["9.50"]);
        expect(totalsOf(orders.where("total", "<=", "10"))).toEqual(["9.50", "10.00"]);
        expect(totalsOf(orders.where("total", ">=", "100.000"))).toEqual(["100.00"]);
        expect(totalsOf(orders.where("total", "10"))).toEqual(["10.00"]);
        expect(totalsOf(orders.where("total", "==", 10))).toEqual(["10.00"]);
        expect(totalsOf(orders.where("total", "!=", "10.0"))).toEqual(["9.50", "100.00"]);
        expect(totalsOf(orders.where("total", "===", "10"))).toEqual([]);
        expect(orders.firstWhere("total", ">", "50")?.total).toBe("100.00");
        expect(totalsOf(orders.whereIn("total", ["10", 9.5]))).toEqual(["9.50", "10.00"]);
        expect(totalsOf(orders.whereNotIn("total", ["100"]))).toEqual(["9.50", "10.00"]);

        // past 15 digits a float can't tell these apart
        const big = Collection.make([{ amount: "12345678901234567.88" }, { amount: "12345678901234567.89" }]);

        expect(big.where("amount", "<", "12345678901234567.89").map((row) => row.amount)).toEqual(["12345678901234567.88"]);
        expect(big.where("amount", "=", "12345678901234567.890").map((row) => row.amount)).toEqual(["12345678901234567.89"]);
        expect(big.whereIn("amount", ["12345678901234567.880"]).map((row) => row.amount)).toEqual(["12345678901234567.88"]);
    });
});

describe("each()", () => {
    it("runs the function for each item with its index, and gives the same collection", async () => {
        const { users } = await seed();
        const seen: string[] = [];

        const result = users.each((user, index) => {
            seen.push(`${index}:${user.name}`);
        });

        expect(result).toBe(users);
        expect(seen).toEqual(["0:Anna", "1:Bella", "2:Chris"]);
    });

    it("stops at the first item the function returns false for", async () => {
        const { users } = await seed();
        const seen: string[] = [];

        users.each((user) => {
            seen.push(user.name);

            return user.name !== "Bella";
        });

        expect(seen).toEqual(["Anna", "Bella"]);
    });
});

describe("chunk()", () => {
    it("splits the items into collections of the size, the last one shorter", async () => {
        const { users } = await seed();

        const chunks = users.chunk(2);

        expect(chunks).toBeInstanceOf(Collection);
        expect(chunks[0]).toBeInstanceOf(Collection);
        expect(chunks.map((chunk) => namesOf(chunk))).toEqual([["Anna", "Bella"], ["Chris"]]);
        expect(users.chunk(5).map((chunk) => chunk.length)).toEqual([3]);
        expect(Collection.make<User>().chunk(2)).toEqual([]);
    });

    it("gives an empty collection for a size of 0 or less, and refuses a size that isn't a whole number", async () => {
        const { users } = await seed();

        expect(users.chunk(0)).toEqual([]);
        expect(users.chunk(0)).toBeInstanceOf(Collection);
        expect(users.chunk(-2)).toEqual([]);
        expect(() => users.chunk(1.5)).toThrow("chunk() takes a whole number of items, not 1.5.");
        expect(() => users.chunk(NaN)).toThrow("chunk() takes a whole number of items, not NaN.");
    });
});

describe("toArray()", () => {
    it("gives each model's output: hidden columns left out, dates as ISO 8601", async () => {
        const { users, anna } = await seed();

        const rows = users.toArray() as Record<string, unknown>[];

        expect(Array.isArray(rows)).toBe(true);
        expect(rows).toHaveLength(3);
        expect(rows[0]).toEqual(anna.toArray());
        expect(rows[0]).not.toHaveProperty("password");
        expect(rows[0]!.created_at).toBe(anna.created_at.toISOString());
    });

    it("is toJSON(), and JSON.stringify() writes it", async () => {
        const { users } = await seed();

        expect(users.toArray()).toEqual(users.toJSON());
        expect(JSON.parse(JSON.stringify(users))).toEqual(users.toArray());
    });

    it("keeps items that aren't models as they are, and is empty for an empty collection", async () => {
        const { anna } = await seed();

        expect(Collection.make<unknown>([1, "two", null, { three: 3 }, anna]).toArray()).toEqual([1, "two", null, { three: 3 }, anna.toArray()]);
        expect(Collection.make().toArray()).toEqual([]);
    });
});

describe("makeHidden(), makeVisible() and append() on every model", () => {
    it("makeHidden() hides attributes on every model, and gives the same collection", async () => {
        const { users } = await seed();

        expect(users.makeHidden("email", "votes")).toBe(users);

        for (const row of users.toArray() as Record<string, unknown>[]) {
            expect(row).not.toHaveProperty("email");
            expect(row).not.toHaveProperty("votes");
            expect(row).toHaveProperty("name");
        }
    });

    it("makeVisible() shows hidden attributes on every model", async () => {
        const { users } = await seed();

        expect(users.makeVisible("password")).toBe(users);
        expect((users.toArray() as { password: string }[]).map((row) => row.password)).toEqual(users.map((user) => user.password));
    });

    it("append() adds accessors to every model's output", async () => {
        const { users } = await seed();

        expect(users.append("shout")).toBe(users);
        expect((users.toArray() as { shout: string }[]).map((row) => row.shout)).toEqual(["ANNA", "BELLA", "CHRIS"]);
        expect(users.every((user) => user.hasAppended("shout"))).toBe(true);
    });

    it("change only the models in the collection", async () => {
        const { users, anna } = await seed();
        const outside = await User.findOrFail(anna.id);

        users.makeHidden("email").append("shout");

        expect(outside.toArray()).toHaveProperty("email");
        expect(outside.toArray()).not.toHaveProperty("shout");
    });

    it("an empty collection is left as it is", () => {
        const empty = Collection.make<User>();

        expect(empty.makeHidden("email").makeVisible("password").append("shout")).toBe(empty);
        expect(empty).toEqual([]);
    });
});

describe("toQuery()", () => {
    it("gives a query of exactly these models, by key", async () => {
        const { users, anna, chris } = await seed();
        const two = users.only([anna.id, chris.id]);

        const found = await expectSql(() => two.toQuery().get(), `select "users".* from "users" where "users"."id" in (${anna.id}, ${chris.id})`);

        expect(namesOf(found as User[])).toEqual(["Anna", "Chris"]);
    });

    it("is the model's own builder, so its methods and more conditions chain", async () => {
        const { users } = await seed();

        const query = users.toQuery() as unknown as UserQuery;

        expect(query).toBeInstanceOf(UserQuery);
        expect(await query.withVotes(6).count()).toBe(1);
    });

    it("updates exactly these models", async () => {
        const { users, bella, chris } = await seed();

        await expectSql(
            () => users.only([bella.id, chris.id]).toQuery().update({ status: "inactive" }),
            `update "users" set "status" = ?, "updated_at" = ? where "users"."id" in (${bella.id}, ${chris.id})`
        );

        expect(namesOf(await User.where("status", "inactive").orderBy("id").get())).toEqual(["Bella", "Chris"]);
    });

    it("finds a soft-deleted model too: the query is by key only, without the model's global scopes", async () => {
        const { users, bella } = await seed();
        await bella.delete();

        const found = await users.toQuery().orderBy("id").get();

        expect(namesOf(found as User[])).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("binds text keys", async () => {
        const box = await Item.create({ name: "Box" });
        const bag = await Item.create({ name: "Bag" });

        const found = await expectSql(
            () => Collection.make([box, bag]).toQuery().get(),
            'select "items".* from "items" where "items"."id" in (?, ?)'
        );

        expect(found.map((item) => (item as Item).name).sort()).toEqual(["Bag", "Box"]);
    });

    it("throws for an empty collection", () => {
        expect(() => Collection.make<User>().toQuery()).toThrow("toQuery() needs at least one model.");
    });

    it("throws for models of different classes, and takes models of a class that extends the first's", async () => {
        const { anna, post } = await seed();

        class Member extends User {}

        const member = new Member().forceFill({ id: anna.id });

        expect(() => Collection.make<User | Post>([anna, post]).toQuery()).toThrow("Unable to create query for collection with mixed types.");
        expect(() => Collection.make<User | Post>([post, anna]).toQuery()).toThrow("Unable to create query for collection with mixed types.");
        expect(namesOf((await Collection.make<User>([anna, member]).toQuery().get()) as User[])).toEqual(["Anna"]);
    });
});
