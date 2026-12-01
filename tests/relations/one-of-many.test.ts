import { describe, expect, it } from "vitest";
import { HasOne, MorphOne } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { names } from "#tests/support/helpers";
import { Comment, Country, Order, Post, User, Video } from "#tests/support/models";
import { expectSql } from "#tests/support/sql";

useDatabase();

/*
 * Has-one-of-many: one row of a to-many relation, picked by an aggregate. latestOfMany and oldestOfMany by the key or
 * by a column, ofMany by a column and with a constraint, ties going to the larger key; isOneOfMany; one() on a hasMany
 * and a morphMany; eager loads of many parents, lazy reads, whereHas and eager-load constraints on the picked row, and
 * soft-deleted rows in the pick.
 */

/** Noon on a day of January 2026. */
const day = (d: number) => new Date(Date.UTC(2026, 0, d, 12));

/** A user whose orders are picked one at a time, every way a relation can pick one. */
class Buyer extends User {
    declare newestOrder: Order | null;
    declare firstOrder: Order | null;
    declare earliestOrder: Order | null;
    declare biggestOrder: Order | null;
    declare biggestSmallOrder: Order | null;
    declare cheapestLaterOrder: Order | null;
    declare firstDayOrder: Order | null;
    declare biggestNewestOrder: Order | null;
    declare lastOrder: Order | null;
    declare lastBigOrder: Order | null;
    declare lastSeenOrder: Order | null;
    declare anyOrder: Order | null;

    /**
     * The user's relations, with an order picked by each kind of aggregate.
     */
    override relations() {
        return {
            ...super.relations(),
            newestOrder: this.hasOne(() => Order, "user_id").latestOfMany("created_at"),
            firstOrder: this.hasOne(() => Order, "user_id").oldestOfMany(),
            earliestOrder: this.hasOne(() => Order, "user_id").oldestOfMany("created_at"),
            biggestOrder: this.hasOne(() => Order, "user_id").ofMany("total", "max"),
            biggestSmallOrder: this.hasOne(() => Order, "user_id").ofMany("total", "max", (q) => q.where("total", "<", "25.00")),
            cheapestLaterOrder: this.hasOne(() => Order, "user_id").ofMany({ total: "min" }, (q) => q.where("created_at", ">", day(1))),
            firstDayOrder: this.hasOne(() => Order, "user_id").ofMany("created_at", "min"),
            biggestNewestOrder: this.hasOne(() => Order, "user_id").ofMany({ total: "max", created_at: "max" }),
            lastOrder: this.hasMany(() => Order, "user_id")
                .one()
                .latestOfMany(),
            lastBigOrder: this.hasMany(() => Order, "user_id")
                .where("total", ">", "25.00")
                .one()
                .latestOfMany(),
            lastSeenOrder: this.hasMany(() => Order, "user_id")
                .chaperone("buyer")
                .one()
                .latestOfMany(),
            anyOrder: this.hasMany(() => Order, "user_id").one()
        };
    }
}

/** A post whose comments are picked one at a time; it stores the same type as Post. */
class Article extends Post {
    static override morphClass = "post";

    declare lastComment: Comment | null;
    declare firstComment: Comment | null;
    declare lastOtherComment: Comment | null;

    /**
     * The post's relations, with its first and last comments picked through morphMany().one().
     */
    override relations() {
        return {
            ...super.relations(),
            lastComment: this.morphMany(() => Comment, "commentable")
                .one()
                .latestOfMany(),
            firstComment: this.morphMany(() => Comment, "commentable")
                .one()
                .oldestOfMany(),
            lastOtherComment: this.morphMany(() => Comment, "commentable")
                .where("body", "!=", "second")
                .one()
                .latestOfMany()
        };
    }
}

/** A country whose newest resident is picked, with and without the soft-deleted ones. */
class Nation extends Country {
    declare newestResident: User | null;
    declare newestResidentEver: User | null;

    /**
     * The country's relations, with its newest resident.
     */
    override relations() {
        return {
            ...super.relations(),
            newestResident: this.hasOne(() => User, "country_id").latestOfMany(),
            newestResidentEver: this.hasOne(() => User, "country_id")
                .withTrashed()
                .latestOfMany()
        };
    }
}

/**
 * Anna's five orders and Bella's one; Chris has none. Anna's: o1 (1 January, 10.00), o2 (3 January, 30.00), o3 (3
 * January, 20.00), o4 (2 January, 30.00), o5 (1 January, 5.00). Bella's: b1 (5 January, 40.00). The returned label
 * names an order by its key.
 */
async function seed() {
    const anna = await Buyer.create({ name: "Anna", email: "anna@example.com" });
    const bella = await Buyer.create({ name: "Bella", email: "bella@example.com" });
    const chris = await Buyer.create({ name: "Chris", email: "chris@example.com" });

    const orders: [string, number, string, Date][] = [
        ["o1", anna.id, "10.00", day(1)],
        ["o2", anna.id, "30.00", day(3)],
        ["o3", anna.id, "20.00", day(3)],
        ["o4", anna.id, "30.00", day(2)],
        ["o5", anna.id, "5.00", day(1)],
        ["b1", bella.id, "40.00", day(5)]
    ];
    const labels = new Map<number, string>();

    for (const [label, user_id, total, created_at] of orders) {
        const order = await Order.create({ user_id, total, created_at });
        labels.set(order.id, label);
    }

    /**
     * The label of a picked order, or null.
     */
    const label = (order: Order | null | undefined) => (order ? (labels.get(order.id) ?? "?") : null);

    return { anna, bella, chris, label };
}

describe("latestOfMany and oldestOfMany", () => {
    it("pick by the key, or by a column with ties going to the larger key", async () => {
        const { label } = await seed();

        const buyers = await Buyer.with("latestOrder", "newestOrder", "firstOrder", "earliestOrder").orderBy("name").get();

        expect(buyers.map((b) => label(b.latestOrder))).toEqual(["o5", "b1", null]);
        // o2 and o3 share the latest day
        expect(buyers.map((b) => label(b.newestOrder))).toEqual(["o3", "b1", null]);
        expect(buyers.map((b) => label(b.firstOrder))).toEqual(["o1", "b1", null]);
        // o1 and o5 share the earliest day
        expect(buyers.map((b) => label(b.earliestOrder))).toEqual(["o5", "b1", null]);
    });

    it("by the key, one subquery joined on the key it picks", async () => {
        const { anna, bella, chris } = await seed();

        await expectSql(
            () => Buyer.with("firstOrder").get(),
            [
                'select "users".* from "users" where "users"."deleted_at" is null',
                `select "orders".* from "orders" inner join (select min("orders"."id") as "id" from "orders" group by "orders"."user_id") as "firstOrder" on "firstOrder"."id" = "orders"."id" where "orders"."user_id" in (${anna.id}, ${bella.id}, ${chris.id})`
            ]
        );
    });

    it("by a column, the column's subquery narrowed by the key's", async () => {
        const { anna, bella, chris } = await seed();

        await expectSql(
            () => Buyer.with("newestOrder").get(),
            [
                'select "users".* from "users" where "users"."deleted_at" is null',
                'select "orders".* from "orders" inner join (select max("orders"."id") as "max_id", "orders"."user_id" as "user_id" from "orders" inner join ' +
                    '(select max("orders"."created_at") as "max_created_at", "orders"."user_id" as "user_id" from "orders" group by "orders"."user_id") as "newestOrder_created_at" ' +
                    'on "newestOrder_created_at"."user_id" = "orders"."user_id" where "newestOrder_created_at"."max_created_at" = "orders"."created_at" group by "orders"."user_id") as "newestOrder" ' +
                    `on "newestOrder"."user_id" = "orders"."user_id" where "orders"."user_id" in (${anna.id}, ${bella.id}, ${chris.id}) and "newestOrder"."max_id" = "orders"."id"`
            ]
        );
    });
});

describe("ofMany", () => {
    it("picks by one column's aggregate, ties going to the larger key", async () => {
        const { label } = await seed();

        const buyers = await Buyer.with("biggestOrder").orderBy("name").get();

        // o2 and o4 share the biggest total
        expect(buyers.map((b) => label(b.biggestOrder))).toEqual(["o4", "b1", null]);
    });

    it("with one column, ties go to the key with the column's aggregate: the smallest key for min", async () => {
        const { label } = await seed();

        // o1 and o5 share the earliest day; oldestOfMany("created_at") gives the larger key, as it names no aggregate
        const buyers = await Buyer.with("firstDayOrder", "earliestOrder").orderBy("name").get();
        expect(buyers.map((b) => label(b.firstDayOrder))).toEqual(["o1", "b1", null]);
        expect(buyers.map((b) => label(b.earliestOrder))).toEqual(["o5", "b1", null]);
    });

    it("with several columns, picks the row that matches every aggregate, each subquery narrowed by all before it", async () => {
        const { anna, bella, chris, label } = await seed();

        // o2 and o4 share the biggest total, and o2 is the later of them; o3 shares o2's day with a smaller total
        const buyers = await expectSql(
            () => Buyer.with("biggestNewestOrder").orderBy("name").get(),
            [
                'select "users".* from "users" where "users"."deleted_at" is null order by "name" asc',
                'select "orders".* from "orders" inner join (' +
                    'select max("orders"."id") as "max_id", "orders"."user_id" as "user_id" from "orders" inner join (' +
                    'select max("orders"."created_at") as "max_created_at", max("orders"."total") as "max_total", "orders"."user_id" as "user_id" from "orders" inner join (' +
                    'select max("orders"."total") as "max_total", "orders"."user_id" as "user_id" from "orders" group by "orders"."user_id"' +
                    ') as "biggestNewestOrder_total" on "biggestNewestOrder_total"."user_id" = "orders"."user_id" ' +
                    'where "biggestNewestOrder_total"."max_total" = "orders"."total" group by "orders"."user_id"' +
                    ') as "biggestNewestOrder_created_at" on "biggestNewestOrder_created_at"."user_id" = "orders"."user_id" ' +
                    'where "biggestNewestOrder_created_at"."max_total" = "orders"."total" and "biggestNewestOrder_created_at"."max_created_at" = "orders"."created_at" group by "orders"."user_id"' +
                    ') as "biggestNewestOrder" on "biggestNewestOrder"."user_id" = "orders"."user_id" ' +
                    `where "orders"."user_id" in (${anna.id}, ${bella.id}, ${chris.id}) and "biggestNewestOrder"."max_id" = "orders"."id"`
            ]
        );
        expect(buyers.map((b) => label(b.biggestNewestOrder))).toEqual(["o2", "b1", null]);
        expect(label(await anna.related("biggestNewestOrder").first())).toBe("o2");
    });

    it("with a constraint, aggregates only the rows the constraint keeps", async () => {
        const { anna, bella, label } = await seed();

        const buyers = await Buyer.with("biggestSmallOrder", "cheapestLaterOrder").orderBy("name").get();

        // under 25.00: o1, o3 and o5; Bella's only order is over it
        expect(buyers.map((b) => label(b.biggestSmallOrder))).toEqual(["o3", null, null]);
        // after 1 January: o2, o3 and o4
        expect(buyers.map((b) => label(b.cheapestLaterOrder))).toEqual(["o3", "b1", null]);

        expect(label(await anna.related("biggestSmallOrder").first())).toBe("o3");
        expect(await bella.related("biggestSmallOrder").first()).toBeNull();
    });

    it("isOneOfMany says whether a relation picks one row of many", () => {
        for (const name of ["latestOrder", "newestOrder", "firstOrder", "biggestOrder", "cheapestLaterOrder", "lastOrder"]) {
            expect((Buyer.relation(name) as HasOne).isOneOfMany(), name).toBe(true);
        }

        expect((Buyer.relation("profile") as HasOne).isOneOfMany()).toBe(false);
        expect((Buyer.relation("anyOrder") as HasOne).isOneOfMany()).toBe(false);
        expect((Article.relation("lastComment") as HasOne).isOneOfMany()).toBe(true);
    });
});

describe("one() on a hasMany and a morphMany", () => {
    it("hasMany().one() is a hasOne on the same keys, to pick a row with", async () => {
        const { label } = await seed();
        const one = Buyer.relation("anyOrder") as HasOne;

        expect(one).toBeInstanceOf(HasOne);
        expect([one.type, one.foreignKey, one.localKey, one.morphType]).toEqual(["hasOne", "user_id", "id", null]);

        const buyers = await Buyer.with("lastOrder").orderBy("name").get();
        expect(buyers.map((b) => label(b.lastOrder))).toEqual(["o5", "b1", null]);
    });

    it("one() keeps the definition's constraints and its chaperone", async () => {
        const { anna, label } = await seed();

        // over 25.00: o2, o4 and b1; o5, Anna's latest order, isn't
        const buyers = await Buyer.with("lastBigOrder", "lastSeenOrder").orderBy("name").get();
        expect(buyers.map((b) => label(b.lastBigOrder))).toEqual(["o4", "b1", null]);
        expect(label(await anna.related("lastBigOrder").first())).toBe("o4");
        expect(names(await Buyer.whereHas("lastBigOrder", (q) => q.where("total", ">", "35.00")).get())).toEqual(["Bella"]);

        expect(buyers[0]!.lastSeenOrder!.getRelation("buyer")).toBe(buyers[0]);
    });

    it("morphMany().one() is a morphOne that picks within the parent's type", async () => {
        const one = Article.relation("lastComment") as HasOne;
        expect(one).toBeInstanceOf(MorphOne);
        expect([one.type, one.foreignKey, one.morphType]).toEqual(["morphOne", "commentable_id", "commentable_type"]);

        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const hello = await Article.create({ user_id: anna.id, title: "Hello" });
        await Article.create({ user_id: anna.id, title: "Quiet" });
        const video = await Video.create({ title: "Intro" });
        expect(video.id).toBe(hello.id);

        await hello.related("comments").create({ body: "first" });
        await hello.related("comments").create({ body: "second" });
        await video.related("comments").create({ body: "on the video" });

        const articles = await Article.with("lastComment", "firstComment", "lastOtherComment").orderBy("id").get();
        expect(articles.map((a) => [a.title, a.lastComment?.body ?? null, a.firstComment?.body ?? null, a.lastOtherComment?.body ?? null])).toEqual([
            ["Hello", "second", "first", "first"],
            ["Quiet", null, null, null]
        ]);

        expect((await hello.related("lastComment").first())?.body).toBe("second");
        expect((await Article.has("lastComment").pluck("title")).all()).toEqual(["Hello"]);
    });
});

describe("reads, whereHas and constraints on the picked row", () => {
    it("a lazy read picks the parent's row", async () => {
        const { anna, bella, chris, label } = await seed();

        expect(label(await anna.related("newestOrder").first())).toBe("o3");
        expect(label(await anna.related("biggestOrder").first())).toBe("o4");
        expect(label(await bella.related("earliestOrder").first())).toBe("b1");
        expect(await chris.related("newestOrder").first()).toBeNull();
        expect(await anna.related("newestOrder").count()).toBe(1);
    });

    it("whereHas and doesntHave test the picked row, not every related row", async () => {
        await seed();

        expect(names(await Buyer.whereHas("orders", (q) => q.where("total", ">", "25.00")).get())).toEqual(["Anna", "Bella"]);
        expect(names(await Buyer.whereHas("newestOrder", (q) => q.where("total", ">", "25.00")).get())).toEqual(["Bella"]);
        expect(names(await Buyer.doesntHave("newestOrder").get())).toEqual(["Chris"]);
        expect(names(await Buyer.has("biggestSmallOrder").get())).toEqual(["Anna"]);

        await expectSql(
            () => Buyer.has("firstOrder").get(),
            'select "users".* from "users" where exists (select 1 from "orders" inner join (select min("orders"."id") as "id" from "orders" group by "orders"."user_id") as "firstOrder" on "firstOrder"."id" = "orders"."id" where "orders"."user_id" = "users"."id") and "users"."deleted_at" is null'
        );
    });

    it("an eager-load constraint tests the picked row, and doesn't pick another", async () => {
        const { label } = await seed();

        // the constraint doesn't pick another row: Anna's newest order is under 25.00, so she gets none
        const buyers = await Buyer.with({ newestOrder: (q) => q.where("total", ">", "25.00") })
            .orderBy("name")
            .get();
        expect(buyers.map((b) => label(b.newestOrder))).toEqual([null, "b1", null]);
    });
});

describe("soft-deleted rows", () => {
    it("are left out of the pick, unless the relation takes them with withTrashed()", async () => {
        const gb = await Nation.create({ name: "United Kingdom", code: "GB" });
        const ie = await Nation.create({ name: "Ireland", code: "IE" });
        await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: gb.id });
        await bella.delete();

        const nations = await expectSql(
            () => Nation.with("newestResident").orderBy("id").get(),
            [
                'select "countries".* from "countries" order by "id" asc',
                `select "users".* from "users" inner join (select max("users"."id") as "id" from "users" where "users"."deleted_at" is null group by "users"."country_id") as "newestResident" on "newestResident"."id" = "users"."id" where "users"."country_id" in (${gb.id}, ${ie.id}) and "users"."deleted_at" is null`
            ]
        );
        expect(nations.map((n) => n.newestResident?.name ?? null)).toEqual(["Anna", null]);

        const ever = await Nation.with("newestResidentEver").orderBy("id").get();
        expect(ever.map((n) => n.newestResidentEver?.name ?? null)).toEqual(["Bella", null]);

        expect(await Nation.whereHas("newestResident", (q) => q.where("name", "Bella")).count()).toBe(0);
        expect(await Nation.whereHas("newestResidentEver", (q) => q.where("name", "Bella")).count()).toBe(1);
        expect((await gb.related("newestResident").first())?.name).toBe("Anna");
    });
});
