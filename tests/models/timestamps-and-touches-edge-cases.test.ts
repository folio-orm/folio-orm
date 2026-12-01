import { describe, expect, it } from "vitest";
import { db } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Order, User } from "#tests/support/models";
import { sleep } from "#tests/support/helpers";
import { expectSql } from "#tests/support/sql";

useDatabase();

/*
 * Timestamps: the ones folio sets on create and save match what the database stores, and the ones you set yourself are
 * kept, on a model and in a mass update.
 */

const past = new Date("2020-01-01T00:00:00Z");

/**
 * The created_at the database holds for a user.
 */
async function storedCreatedAt(id: number): Promise<number> {
    const row = await db().selectFrom("users").select("created_at").where("id", "=", id).executeTakeFirstOrThrow();

    return new Date(row.created_at as never).getTime();
}

describe("the timestamps folio sets", () => {
    it("created_at is never rewritten and the model's updated_at equals the stored one", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const before = await storedCreatedAt(anna.id);

        // past the next whole second, so a rewritten created_at would differ on every database
        await sleep(1100);

        const u = await User.findOrFail(anna.id);
        u.name = "Anna B";
        await u.save();

        expect(await storedCreatedAt(anna.id)).toBe(before);

        const row = await User.findOrFail(anna.id);
        expect(Math.abs(row.created_at.getTime() - anna.created_at.getTime())).toBeLessThan(1000);
        expect(Math.abs(row.updated_at.getTime() - u.updated_at.getTime())).toBeLessThan(1000);
    });

    it("a new model's dates are Dates, like a fetched one's", async () => {
        const fresh = await User.create({ name: "Anna", email: "anna@example.com" });

        expect(fresh.created_at).toBeInstanceOf(Date);
        expect(fresh.updated_at).toBeInstanceOf(Date);

        const fetched = await User.findOrFail(fresh.id);
        expect(Math.abs(fetched.created_at.getTime() - fresh.created_at.getTime())).toBeLessThan(1000);
    });

    it("create() gives created_at and updated_at the same instant", async () => {
        const user = await User.create({ name: "Chris", email: "chris@example.com" });

        expect(user.created_at.getTime()).toBe(user.updated_at.getTime());

        const fresh = (await user.fresh())!;
        expect(fresh.created_at.getTime()).toBe(fresh.updated_at.getTime());
    });
});

describe("timestamps you set yourself", () => {
    it("a mass update that sets updated_at keeps that value", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        await User.where("id", anna.id).update({ updated_at: past });

        expect((await anna.fresh())!.updated_at).toEqual(past);
    });

    it("a model's updated_at set by hand is kept on save()", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        anna.updated_at = past;
        anna.name = "Anna B";
        await anna.save();

        expect((await anna.fresh())!.updated_at).toEqual(past);
    });

    it("create() with created_at given keeps it", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        const order = await Order.create({ user_id: anna.id, total: "1.00", created_at: past });

        expect(order.created_at).toEqual(past);
        expect((await order.fresh())!.created_at).toEqual(past);
    });
});

describe("a save before the clock has moved since the row was written (#247)", () => {
    const first = new Date("2026-01-01T10:00:00Z");
    const later = new Date("2026-01-01T10:00:05Z");

    /** A user whose clock reads the times in `clock`, one per read, then five seconds later. */
    class Clocked extends User {
        static override morphClass = "user";
        static clock: Date[] = [];

        /**
         * The next time in `clock`.
         */
        static override freshTimestamp(): Date {
            return new Date(Clocked.clock.shift() ?? later);
        }
    }

    it("writes the model's own updated_at, so the model and the row agree", async () => {
        Clocked.clock = [first, first]; // create()'s reading, then save()'s
        const anna = await Clocked.create({ name: "Anna", email: "anna@example.com" });

        anna.votes = 5;
        await anna.save();

        expect(anna.updated_at).toEqual(first);
        expect((await User.findOrFail(anna.id)).updated_at).toEqual(first);
    });

    it("writes updated_at last, whether the clock has moved or not", async () => {
        Clocked.clock = [first, first];
        const anna = await Clocked.create({ name: "Anna", email: "anna@example.com" });

        anna.votes = 5;
        await expectSql(() => anna.save(), 'update "users" set "votes" = ?, "updated_at" = ? where "users"."id" = ?');

        anna.votes = 6;
        await expectSql(() => anna.save(), 'update "users" set "votes" = ?, "updated_at" = ? where "users"."id" = ?');
        expect((await User.findOrFail(anna.id)).updated_at).toEqual(later);
    });

    it("keeps an updated_at set by hand, still last", async () => {
        Clocked.clock = [first];
        const anna = await Clocked.create({ name: "Anna", email: "anna@example.com" });

        anna.updated_at = past;
        anna.votes = 5;
        await expectSql(() => anna.save(), 'update "users" set "votes" = ?, "updated_at" = ? where "users"."id" = ?');

        expect((await User.findOrFail(anna.id)).updated_at).toEqual(past);
    });
});
