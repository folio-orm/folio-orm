import { sql } from "kysely";
import { describe, expect, it } from "vitest";
import { db } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Post, User } from "#tests/support/models";

useDatabase();

/*
 * Dates and times on every database: folio writes and compares them in UTC, a date column's value is a Date at UTC
 * midnight of its day, and a time read finer than a millisecond keeps the database's own value.
 */

/**
 * Run fn with the process in another time zone, then put the zone back.
 */
async function inTimeZone<T>(zone: string, fn: () => Promise<T>): Promise<T> {
    const before = process.env.TZ;
    process.env.TZ = zone;

    try {
        return await fn();
    } finally {
        process.env.TZ = before;
    }
}

/** A post whose published_at is cast as a datetime (the shared Post model leaves it as the driver gives it). */
class DatedPost extends Post {
    static override casts = { ...Post.casts, published_at: "datetime" } as const;
}

describe("date columns", () => {
    for (const zone of ["America/New_York", "Asia/Tokyo"]) {
        it(`keep their day when set, saved, read and compared, with the process in ${zone}`, async () => {
            await inTimeZone(zone, async () => {
                const anna = await User.create({ name: "Anna", email: "anna@example.com", born_on: "1990-05-01" });
                const day = new Date("1990-05-01T00:00:00Z");

                expect(anna.born_on!.toISOString()).toBe("1990-05-01T00:00:00.000Z");
                expect((await User.findOrFail(anna.id)).born_on!.toISOString()).toBe("1990-05-01T00:00:00.000Z");
                expect(await User.where("born_on", anna.born_on!).count()).toBe(1);
                expect(await User.where("born_on", ">=", day).count()).toBe(1);
                expect(await User.whereIn("born_on", [day]).count()).toBe(1);
                expect(await User.query().whereBetween("born_on", [day, day]).count()).toBe(1);
                expect(await User.query().whereDate("born_on", "1990-05-01").count()).toBe(1);
            });
        });
    }

    it("keep the years 0 to 99", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", born_on: "0050-03-01" });

        expect((await User.findOrFail(anna.id)).born_on!.toISOString().slice(0, 10)).toBe("0050-03-01");
        expect(await User.where("born_on", new Date("0050-03-01T00:00:00Z")).count()).toBe(1);
    });
});

describe("timestamps", () => {
    it("whereDate and whereDay use the UTC day folio stores, in any process time zone", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        // 23:30 UTC: the next day east of UTC, the same day west of it
        const at = new Date("2026-11-26T23:30:00Z");
        await DatedPost.create({ user_id: anna.id, title: "late", published_at: at });

        await inTimeZone("Asia/Tokyo", async () => {
            expect(await Post.query().whereDate("published_at", at).count()).toBe(1);
            expect(await Post.query().whereDay("published_at", at).count()).toBe(1);
            expect(await Post.query().whereDate("published_at", "2026-11-26").count()).toBe(1);
        });
    });

    it("whereTime, whereMonth and whereYear take a Date and compare its UTC time, month or year", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const at = new Date("2026-11-26T23:30:15Z");
        await DatedPost.create({ user_id: anna.id, title: "late", published_at: at });
        await DatedPost.create({ user_id: anna.id, title: "early", published_at: new Date("2025-02-03T08:00:00Z") });

        await inTimeZone("Asia/Tokyo", async () => {
            expect((await Post.query().whereTime("published_at", at).pluck("title")).all()).toEqual(["late"]);
            expect((await Post.query().whereMonth("published_at", at).pluck("title")).all()).toEqual(["late"]);
            expect((await Post.query().whereYear("published_at", at).pluck("title")).all()).toEqual(["late"]);
            expect((await Post.query().whereMonth("published_at", "2").pluck("title")).all()).toEqual(["early"]);
            expect((await Post.query().whereYear("published_at", "<", "2026").pluck("title")).all()).toEqual(["early"]);
        });
    });

    it("keep their instant, whatever the process time zone", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const at = new Date("1899-12-31T23:59:59Z");

        const post = await inTimeZone("Europe/Amsterdam", () => DatedPost.create({ user_id: anna.id, title: "old", published_at: at }));

        expect((await DatedPost.findOrFail(post.id)).published_at!.toISOString()).toBe(at.toISOString());
        expect(await DatedPost.where("published_at", at).count()).toBe(1);
    });

    it("a Date with milliseconds stays on its day in a column without them, and compares exactly", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const at = new Date("2026-11-26T23:59:59.700Z");

        const post = await DatedPost.create({ user_id: anna.id, title: "late", published_at: at });
        const stored = (await DatedPost.findOrFail(post.id)).published_at!;

        // MySQL's datetime keeps seconds: the time is cut (not rounded into the next day)
        expect(stored.toISOString()).toBe(dialect === "mysql" ? "2026-11-26T23:59:59.000Z" : at.toISOString());
        expect(await DatedPost.where("published_at", "<=", at).count()).toBe(1);
        expect(await DatedPost.where("published_at", "<", new Date("2026-11-27T00:00:00Z")).count()).toBe(1);
    });

    it.skipIf(dialect === "mysql")("finer than a millisecond keep the database's value, so they find their own row", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        for (let i = 1; i <= 3; i++) {
            const text = dialect === "mssql" ? `2026-01-01 10:00:00.000${i}00 +00:00` : `2026-01-01 10:00:00.000${i}00`;
            await sql`insert into posts (user_id, title, votes, published_at, created_at, updated_at) values (${anna.id}, ${`p${i}`}, 0, ${text}, ${new Date()}, ${new Date()})`.execute(
                db()
            );
        }

        const second = await DatedPost.where("title", "p2").firstOrFail();
        expect((await DatedPost.where("published_at", second.published_at!).pluck("title")).all()).toEqual(["p2"]);

        const seen: string[] = [];
        let page = await DatedPost.query().orderBy("published_at").cursorPaginate(1);

        for (let guard = 0; guard < 5; guard++) {
            seen.push(...page.items().map((p) => p.title));

            const next = page.nextCursor();

            if (!next) {
                break;
            }

            page = await DatedPost.query().orderBy("published_at").cursorPaginate(1, next.encode());
        }

        expect(seen).toEqual(["p1", "p2", "p3"]);
    });
});

describe("cursor pages", () => {
    it("visit every row once over ties and NULLs, forwards and backwards", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        for (const [title, votes, published] of [
            ["a", 1, "2026-01-01"],
            ["b", 1, null],
            ["c", 1, "2026-01-02"],
            ["d", 2, null],
            ["e", 2, "2026-01-01"]
        ] as const) {
            await DatedPost.create({ user_id: anna.id, title, votes, published_at: published ? new Date(`${published}T00:00:00Z`) : null });
        }

        for (const column of ["votes", "published_at"] as const) {
            const seen: string[] = [];
            let page = await DatedPost.query().orderBy(column).cursorPaginate(2);

            for (let guard = 0; guard < 10; guard++) {
                seen.push(...page.items().map((p) => p.title));

                const next = page.nextCursor();

                if (!next) {
                    break;
                }

                page = await DatedPost.query().orderBy(column).cursorPaginate(2, next);
            }

            expect([...seen].sort()).toEqual(["a", "b", "c", "d", "e"]);

            // and back from the last page to the first
            const back: string[] = [...page.items().map((p) => p.title)];

            for (let guard = 0; guard < 10; guard++) {
                const previous = page.previousCursor();

                if (!previous) {
                    break;
                }

                page = await DatedPost.query().orderBy(column).cursorPaginate(2, previous);
                back.unshift(...page.items().map((p) => p.title));
            }

            expect(back).toEqual(seen);
        }
    });
});

describe("offset pages", () => {
    it("over a column with ties read every row once (the key comes last in the order)", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });

        for (const votes of [1, 1, 1, 2, 2, 2]) {
            await Post.create({ user_id: anna.id, title: `v${votes}`, votes });
        }

        const seen: number[] = [];

        for (let page = 1; page <= 3; page++) {
            seen.push(...(await Post.query().orderBy("votes").paginate(2, page)).items().map((p) => p.id));
        }

        expect(new Set(seen).size).toBe(6);
    });
});
