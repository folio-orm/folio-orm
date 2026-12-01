import { afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { addConnection, column, connection, db, Model, sql, transaction } from "folio-orm";
import { connectionConfig, dialect, useDatabase } from "#tests/support/db";
import { Log, Order, Post, User } from "#tests/support/models";
import { inTimeZone, run, schema, sleep, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Dates and times on each database: date-only columns in any process time zone, early years, instants in columns with
 * and without a zone, fractional seconds a column keeps or doesn't, comparisons with values other tools wrote,
 * whereDate / whereDay / whereTime / whereToday, null, invalid and zero dates, and the timestamps a model writes.
 */

/** The native column types of the moments table on this database. */
const TYPES = {
    postgres: { at: "timestamp(3)", zoned: "timestamptz(3)", legacy: "timestamp(3)", whole: "timestamp(0)", day: "date" },
    mysql: { at: "datetime(3)", zoned: "timestamp(3) null", legacy: "datetime(3)", whole: "datetime(0)", day: "date" },
    mssql: { at: "datetime2(3)", zoned: "datetimeoffset(3)", legacy: "datetime", whole: "datetime2(0)", day: "date" },
    sqlite: { at: "text", zoned: "text", legacy: "text", whole: "text", day: "text" }
}[dialect];

/** An auto-incrementing key in this database's own SQL. */
const ID = {
    postgres: "id serial primary key",
    mysql: "id integer primary key auto_increment",
    mssql: "id integer identity primary key",
    sqlite: "id integer primary key autoincrement"
}[dialect];

/**
 * Moments in several column types: `at` without a zone (Postgres timestamp, SQL Server datetime2), `zoned` with one,
 * `legacy` (SQL Server's old datetime), `whole` with no fractional seconds, and a date-only `day`.
 */
class Moment extends Model.define("moments", {
    id: column.id(),
    at: column.datetime().nullable().fillable(),
    zoned: column.datetime().nullable().fillable(),
    legacy: column.datetime().nullable().fillable(),
    whole: column.datetime().nullable().fillable(),
    day: column.date().nullable().fillable()
}) {
    static override timestamps = false;
}

/** The same table on a MySQL connection whose time zone is +01:00. */
class PlusOneMoment extends Moment {
    static override connection = "plus_one";
}

/** A row with a timestamp kept to the microsecond: timestamptz(6), datetime(6), datetimeoffset(7), text. */
class PreciseMoment extends Model.define("precise_moments", {
    id: column.id(),
    name: column.string().fillable(),
    at: column.datetime().fillable()
}) {}

/** A row with a timestamp column that has no time zone: timestamp, datetime, datetime2, text. */
class Stamp extends Model.define("stamps", {
    id: column.id(),
    at: column.datetime().fillable()
}) {}

/** Pings whose created_at the database fills. */
class Ping extends Model.define("pings", {
    id: column.id(),
    message: column.string().fillable(),
    created_at: column.datetime()
}) {
    static override timestamps = false;
}

/** A post whose published_at is read as a Date on every database (the shared Post model leaves it uncast). */
class DatedPost extends Post {
    static override casts = { published_at: "datetime" } as const;
}

useOwnTables(["moments", "precise_moments", "stamps", "pings"], async () => {
    const precise = { postgres: "timestamptz(6)", mysql: "datetime(6)", mssql: "datetimeoffset(7)", sqlite: "text" }[dialect];
    const zoneless = { postgres: "timestamp", mysql: "datetime", mssql: "datetime2", sqlite: "text" }[dialect];

    await run(`create table moments (${ID}, at ${TYPES.at}, zoned ${TYPES.zoned}, legacy ${TYPES.legacy}, whole ${TYPES.whole}, day ${TYPES.day})`);
    await run(`create table precise_moments (${ID}, name varchar(50) not null, at ${precise} not null)`);
    await run(`create table stamps (${ID}, at ${zoneless} not null)`);
    await schema().create("pings", (t) => {
        t.id();
        t.string("message");
        t.timestamp("created_at").useCurrent();
    });
});

beforeAll(() => {
    if (dialect === "mysql") {
        addConnection({ ...connectionConfig(), timezone: "+01:00" } as never, "plus_one");
    }
});

/**
 * A Date's calendar day in UTC: `YYYY-MM-DD`.
 */
function utcDay(value: Date | null | undefined): string | undefined {
    return value?.toISOString().slice(0, 10);
}

/**
 * Anna, the author the posts in these tests belong to.
 */
async function author() {
    return User.create({ name: "Anna", email: "anna@example.com" });
}

describe("date-only columns", () => {
    for (const zone of ["UTC", "America/New_York", "Asia/Tokyo"]) {
        it(`a date attribute keeps its calendar day when made, saved, read and compared in ${zone}`, async () => {
            await inTimeZone(zone, async () => {
                expect(User.make({ born_on: "1990-05-01" }).born_on!.toISOString()).toBe("1990-05-01T00:00:00.000Z");

                const dana = await User.forceCreate({ name: "Dana", email: "dana@example.com", born_on: "1990-05-01" });

                expect(dana.born_on!.toISOString()).toBe("1990-05-01T00:00:00.000Z");
                expect((await User.findOrFail(dana.id)).born_on!.toISOString()).toBe("1990-05-01T00:00:00.000Z");

                const count = await db()
                    .selectFrom("users")
                    .select((eb) => eb.fn.countAll().as("n"))
                    .where(sql<boolean>`${sql.ref("born_on")} = ${sql.lit("1990-05-01")}`)
                    .executeTakeFirstOrThrow();

                expect(Number(count.n)).toBe(1);
                expect(await User.where("born_on", dana.born_on!).exists()).toBe(true);
                expect(await User.where("born_on", ">=", new Date("1990-05-01T00:00:00Z")).count()).toBe(1);
                expect(await User.query().whereDate("born_on", "1990-05-01").count()).toBe(1);
            });
        });
    }

    it("a date written as text reads back as the same day", async () => {
        const bella = await User.create({ name: "Bella", email: "bella@example.com", born_on: "2026-11-26" });

        expect(utcDay((await User.findOrFail(bella.id)).born_on)).toBe("2026-11-26");
        expect(utcDay((await User.query().whereKey(bella.id).plain().first())!.born_on)).toBe("2026-11-26");
    });

    it("a date given as a Date at midnight UTC (the form folio reads dates in) is stored as that day", async () => {
        const bella = await User.create({ name: "Bella", email: "bella@example.com", born_on: new Date("2026-11-26T00:00:00Z") });

        expect(utcDay(bella.born_on)).toBe("2026-11-26");
        expect(utcDay((await User.findOrFail(bella.id)).born_on)).toBe("2026-11-26");
    });

    it("reading a model and saving its date again keeps the day", async () => {
        const bella = await User.create({ name: "Bella", email: "bella@example.com", born_on: "2026-11-26" });

        const read = await User.findOrFail(bella.id);
        read.born_on = new Date(read.born_on!.getTime());
        read.name = "Bella 2";
        await read.save();

        expect(utcDay((await User.findOrFail(bella.id)).born_on)).toBe("2026-11-26");
    });

    it("a date-only column of a defined model reads back as the same day", async () => {
        const moment = await Moment.create({ day: "2026-06-01" });

        expect(utcDay((await Moment.findOrFail(moment.id)).day)).toBe("2026-06-01");
    });

    it("reads back the calendar date it was saved with, with the process in America/Los_Angeles", async () => {
        const iso = await inTimeZone("America/Los_Angeles", async () => {
            const anna = await User.create({ name: "Anna", email: "anna@example.com", born_on: "1990-05-17" });
            await anna.refresh();

            return anna.born_on!.toISOString();
        });

        expect(iso).toBe("1990-05-17T00:00:00.000Z");
    });

    it("where() on a date column matches a Date at midnight UTC of that day, with = and with ranges", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", born_on: "2026-01-15" });
        const day = new Date("2026-01-15T00:00:00.000Z");

        expect(await User.where("born_on", day).count()).toBe(1);
        expect(await User.where("born_on", ">=", day).count()).toBe(1);
        expect(await User.where("born_on", "<=", day).count()).toBe(1);
        expect(await User.query().whereBetween("born_on", [day, day]).count()).toBe(1);
        expect(await User.query().whereIn("born_on", [day]).count()).toBe(1);
    });

    it("where() on a date column with a Date at midnight UTC matches, with the process in America/Los_Angeles", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", born_on: "2026-01-15" });

        const count = await inTimeZone("America/Los_Angeles", () => User.where("born_on", new Date("2026-01-15T00:00:00Z")).count());

        expect(count).toBe(1);
    });
});

describe("years before 100, before 1900 and before 1970", () => {
    const days = ["0050-03-01", "0999-12-31", "1899-12-31", "1900-01-01", "1969-12-31"];

    /**
     * Save each day in a date column, read it back, and return the calendar dates read.
     */
    async function roundTrip(): Promise<string[]> {
        const read: string[] = [];

        for (const day of days) {
            const user = await User.create({ name: day, email: `${day}.${Math.random()}@example.com`, born_on: day });
            await user.refresh();
            read.push(user.born_on!.toISOString().slice(0, 10));
        }

        return read;
    }

    it("a date column keeps the years 0050, 0999, 1899, 1900 and 1969 through a save and a read", async () => {
        expect(await roundTrip()).toEqual(days);
    });

    it("the same dates read back unchanged with the process in Asia/Shanghai and in Europe/Amsterdam", async () => {
        expect(await inTimeZone("Asia/Shanghai", roundTrip)).toEqual(days);
        expect(await inTimeZone("Europe/Amsterdam", roundTrip)).toEqual(days);
    });

    it("where() on a date column finds the row dated 0050-03-01", async () => {
        await User.create({ name: "Old", email: "old@example.com", born_on: "0050-03-01" });

        expect(await User.where("born_on", "0050-03-01").count()).toBe(1);
        expect((await User.where("born_on", "0050-03-01").firstOrFail()).born_on!.getUTCFullYear()).toBe(50);
    });

    it("timestamps from 1950 and 1899 keep their instant to the second", async () => {
        const { id } = await author();

        for (const when of [new Date("1950-06-01T12:00:00.000Z"), new Date("1899-12-31T23:59:59.000Z")]) {
            const post = await DatedPost.create({ user_id: id, title: "old", published_at: when });

            expect((await DatedPost.findOrFail(post.id)).published_at!.toISOString()).toBe(when.toISOString());
        }
    });
});

describe("datetimes across zones and column types", () => {
    // the night the US moves its clocks on
    const at = new Date("2026-03-08T07:30:00.000Z");

    for (const name of ["at", "zoned", "legacy"] as const) {
        it(`a Date in the "${name}" column reads back as the same instant, and where() and whereRaw() find it`, async () => {
            const moment = await Moment.create({ [name]: at });

            expect((await Moment.findOrFail(moment.id))[name]!.toISOString()).toBe(at.toISOString());
            expect(await Moment.where(name, at).count()).toBe(1);
            expect(await Moment.query().whereRaw(`${name} = ?`, [at]).count()).toBe(1);
        });
    }

    it("a zone-less column written as UTC text by another process reads as that UTC instant", async () => {
        // what a process on UTC (or an import) writes into a timestamp-without-time-zone column
        await sql`insert into moments (at) values (${"2026-03-08 07:30:00"})`.execute(db());

        const moment = await Moment.query().firstOrFail();

        expect(moment.at!.toISOString()).toBe(at.toISOString());
        expect(await Moment.where("at", at).count()).toBe(1);
    });

    it("a Post's published_at (timestamptz / datetimeoffset) reads back as the same instant", async () => {
        const anna = await author();
        const post = await Post.create({ user_id: anna.id, title: "t", published_at: at });

        expect(await Post.where("published_at", at).count()).toBe(1);
        expect(await Post.query().whereRaw("published_at = ?", [at]).count()).toBe(1);
        expect(post.id).toBeGreaterThan(0);
    });

    it.runIf(dialect === "mysql")("MySQL with timezone +01:00: a Date reads back as the same instant", async () => {
        const moment = await PlusOneMoment.create({ at });

        expect((await PlusOneMoment.findOrFail(moment.id)).at!.toISOString()).toBe(at.toISOString());
        expect(await PlusOneMoment.where("at", at).count()).toBe(1);
    });

    it("timestamp columns without a time zone keep the instant and store it as UTC wall time, with the process in Europe/Berlin", async () => {
        const when = new Date("2026-06-01T12:00:00.000Z");

        const { read, text } = await inTimeZone("Europe/Berlin", async () => {
            const stamp = await Stamp.create({ at: when });
            const read = (await Stamp.findOrFail(stamp.id)).at.getTime();
            const cast =
                dialect === "mssql" ? sql`convert(varchar(30), at, 121)` : dialect === "mysql" ? sql`cast(at as char)` : sql`cast(at as text)`;
            const { rows } = await sql<{ t: unknown }>`select ${cast} as t from stamps`.execute(db());

            return { read, text: String(rows[0]!.t) };
        });

        expect(read).toBe(when.getTime());
        expect(text).toMatch(/^2026-06-01[ T]12:00:00/);
    });

    it("a zone-less timestamp written with the process in Europe/Berlin reads back as the same instant in UTC", async () => {
        const when = new Date("2026-06-01T12:00:00.000Z");

        const stamp = await inTimeZone("Europe/Berlin", () => Stamp.create({ at: when }));
        const read = await inTimeZone("UTC", async () => (await Stamp.findOrFail(stamp.id)).at.getTime());

        expect(read).toBe(when.getTime());
    });

    it.runIf(dialect === "mssql")(
        "a SQL Server datetimeoffset reads and writes the same instant, whatever the offset it was written with",
        async () => {
            await sql`insert into logs (message, created_at) values ('raw', cast('2026-01-01 08:00:00 +02:00' as datetimeoffset))`.execute(db());

            expect((await Log.where("message", "raw").firstOrFail()).created_at.toISOString()).toBe("2026-01-01T06:00:00.000Z");

            await Log.create({ message: "m", created_at: new Date("2026-01-01T06:00:00Z") });

            expect(await Log.where("created_at", new Date("2026-01-01T06:00:00Z")).count()).toBe(2);
        }
    );

    it("a value the database fills itself (CURRENT_TIMESTAMP) reads back as the current instant", async () => {
        await run("insert into pings (message) values ('db default')");

        const ping = await Ping.where("message", "db default").firstOrFail();

        expect(Math.abs(ping.created_at.getTime() - Date.now())).toBeLessThan(5_000);
    });

    it("an ISO date string written into a datetime column is stored as that instant", async () => {
        const anna = await author();

        await User.where("id", anna.id).update({ born_on: "1991-02-03", updated_at: "2026-11-27T10:00:00.000Z" as never });

        const fresh = await User.findOrFail(anna.id);
        expect(fresh.updated_at.toISOString()).toBe("2026-11-27T10:00:00.000Z");
        expect(fresh.born_on!.toISOString().slice(0, 10)).toBe("1991-02-03");
    });
});

describe("fractional seconds", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("a timestamp folio writes at 23:59:59.700 stays on that day", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date("2026-11-26T23:59:59.700Z"));

        const anna = await author();
        const post = await Post.create({ user_id: anna.id, title: "late" });
        const fresh = await Post.findOrFail(post.id);

        expect(fresh.created_at.toISOString().slice(0, 10)).toBe("2026-11-26");
        expect(await Post.where("created_at", "<=", post.created_at).whereKey(post.id).exists()).toBe(true);
    });

    it("after create(), the model holds the instant the column stored (MySQL: the instant it sent)", async () => {
        const moment = await Moment.create({ whole: new Date("2026-11-26T10:00:00.600Z"), legacy: new Date("2026-11-26T10:00:00.601Z") });
        const fresh = (await moment.fresh())!;

        if (dialect === "mysql") {
            // MySQL sends nothing back after an insert, so the model holds what it sent; the seconds column cut the time
            expect(moment.whole!.toISOString()).toBe("2026-11-26T10:00:00.600Z");
            expect(fresh.whole!.toISOString()).toBe("2026-11-26T10:00:00.000Z");
            expect(await Moment.where("whole", fresh.whole).count()).toBe(1);

            return;
        }

        expect(fresh.whole!.getTime()).toBe(moment.whole!.getTime());
        expect(fresh.legacy!.getTime()).toBe(moment.legacy!.getTime());
        expect(await Moment.where("whole", moment.whole).count()).toBe(1);
    });

    it("a log written with milliseconds is found by the value read back", async () => {
        const log = await Log.create({ message: "x", created_at: new Date("2026-11-26T10:00:00.600Z") });
        const fresh = (await log.fresh())!;

        expect(await Log.where("created_at", fresh.created_at).count()).toBe(1);
    });

    it("firstOrCreate twice with the same Date finds the row it wrote the first time (MySQL: a datetime keeps whole seconds)", async () => {
        const { id } = await author();
        const at = new Date("2026-01-01T10:00:00.600Z");

        await Order.firstOrCreate({ user_id: id, created_at: at }, { total: "1.00" });
        await Order.firstOrCreate({ user_id: id, created_at: at }, { total: "1.00" });

        // MySQL stored 10:00:00 and compares it with 10:00:00.600, another time, so the second call creates a row
        expect(await Order.query().count()).toBe(dialect === "mysql" ? 2 : 1);
    });

    it("a Date with milliseconds reads back as the same instant, or on MySQL's datetime that instant cut to the second", async () => {
        const { id } = await author();
        const at = new Date("2026-01-01T10:00:00.600Z");

        const order = await Order.create({ user_id: id, total: "1.00", created_at: at });
        await order.refresh();

        expect(order.created_at.toISOString()).toBe(dialect === "mysql" ? "2026-01-01T10:00:00.000Z" : "2026-01-01T10:00:00.600Z");
    });
});

describe("timestamps finer than a millisecond", () => {
    /**
     * Five moments a tenth of a millisecond apart, written with the database's own precision.
     */
    async function seedMoments() {
        for (let i = 1; i <= 5; i++) {
            const fraction = `0001${i}`.slice(-4);
            const text = dialect === "mssql" ? `2026-01-01 10:00:00.${fraction}000 +00:00` : `2026-01-01 10:00:00.${fraction}00`;

            await sql`insert into precise_moments (name, at) values (${`m${i}`}, ${text})`.execute(db());
        }
    }

    it("cursorPaginate over the timestamp visits each row once", async () => {
        await seedMoments();

        const seen: string[] = [];
        let page = await PreciseMoment.query().orderBy("at").cursorPaginate(2);

        for (let guard = 0; guard < 10; guard++) {
            seen.push(...page.items().map((m) => m.name));

            const next = page.nextCursor();

            if (!next) {
                break;
            }

            page = await PreciseMoment.query().orderBy("at").cursorPaginate(2, next);
        }

        expect(seen).toEqual(["m1", "m2", "m3", "m4", "m5"]);
    });

    it("a model's own timestamp, read back, finds its row with where()", async () => {
        await seedMoments();

        const third = await PreciseMoment.where("name", "m3").firstOrFail();

        expect(await PreciseMoment.where("at", third.at).count()).toBe(1);
    });
});

describe("timestamps compared with values other tools wrote", () => {
    it("range filters and ordering treat SQL-written and model-written datetimes alike", async () => {
        const raw = dialect === "postgres" ? "2026-11-26 10:00:00+00" : "2026-11-26 10:00:00";

        await sql`insert into logs (message, created_at) values ('raw', ${raw})`.execute(db());
        await Log.create({ message: "model", created_at: new Date("2026-11-26T09:30:00Z") });

        expect(
            await Log.query()
                .whereBetween("created_at", [new Date("2026-11-26T09:00:00Z"), new Date("2026-11-26T10:30:00Z")])
                .count()
        ).toBe(2);
        expect(await Log.query().where("created_at", ">", new Date("2026-11-26T09:45:00Z")).count()).toBe(1);
        expect(await Log.query().where("created_at", "<=", new Date("2026-11-26T10:00:00Z")).count()).toBe(2);
        expect(await Log.query().orderBy("created_at").pluck("message")).toEqual(["model", "raw"]);
    });

    it("a timestamp another tool wrote as 'YYYY-MM-DD HH:MM:SS' is found by comparisons with a Date", async () => {
        const { id } = await author();
        // 10:00 UTC in each database's own text form: SQLite's CURRENT_TIMESTAMP form, and a zone where the column has one
        const text = dialect === "postgres" ? "2026-01-15 10:00:00+00" : dialect === "mssql" ? "2026-01-15 10:00:00 +00:00" : "2026-01-15 10:00:00";

        await db().insertInto("posts").values({ user_id: id, title: "raw", created_at: text, updated_at: text }).execute();

        expect(await Post.where("created_at", ">=", new Date("2026-01-15T00:00:00Z")).count()).toBe(1);
        expect(await Post.where("created_at", ">", new Date("2026-01-15T09:59:59Z")).count()).toBe(1);
        expect(
            await Post.query()
                .whereBetween("created_at", [new Date("2026-01-15T00:00:00Z"), new Date("2026-01-16T00:00:00Z")])
                .count()
        ).toBe(1);
        expect(await Post.query().whereDate("created_at", "2026-01-15").count()).toBe(1);
    });

    it("a timestamp folio wrote is found by whereDate and by a range of Dates", async () => {
        const { id } = await author();

        await DatedPost.create({ user_id: id, title: "mine", published_at: new Date("2026-01-15T10:00:00Z") });

        expect(await Post.query().whereDate("published_at", "2026-01-15").count()).toBe(1);
        expect(await Post.where("published_at", ">=", new Date("2026-01-15T00:00:00Z")).count()).toBe(1);
        expect(await Post.where("published_at", "<", new Date("2026-01-15T10:00:00.001Z")).count()).toBe(1);
    });
});

describe("whereDate, whereDay, whereTime and whereToday", () => {
    afterEach(() => {
        vi.useRealTimers();
    });

    it("whereDate on a timestamp uses the same calendar day on every database: the UTC day folio stores", async () => {
        const { id } = await author();

        await DatedPost.create({ user_id: id, title: "late", published_at: new Date("2026-11-26T23:30:00Z") });

        expect(await Post.query().whereDate("published_at", "2026-11-26").count()).toBe(1);
        expect(await Post.query().whereDay("published_at", 26).count()).toBe(1);
        expect(await Post.query().whereTime("published_at", "23:30:00").count()).toBe(1);
    });

    it.runIf(dialect === "postgres")("whereDate and whereDay follow the Postgres session's time zone once it is changed from UTC", async () => {
        const { id } = await author();

        // 02:00 UTC on the 26th is 21:00 on the 25th in New York
        await DatedPost.create({ user_id: id, title: "late", published_at: new Date("2026-11-26T02:00:00Z") });

        const counts = await transaction(async () => {
            await sql`set local timezone = 'America/New_York'`.execute(db());

            return [
                await Post.query().whereDate("published_at", "2026-11-26").count(),
                await Post.query().whereDay("published_at", 26).count(),
                await Post.query().whereDate("published_at", "2026-11-25").count(),
                await Post.query().whereDay("published_at", 25).count()
            ];
        });

        // folio sets the session to UTC; `published_at::date` answers in whatever zone the session is in
        expect(counts).toEqual([0, 0, 1, 1]);
    });

    it("whereToday() and whereDate(now) find a row created a moment ago, with the process in America/New_York when the UTC day is already the next one", async () => {
        vi.useFakeTimers({ toFake: ["Date"] });
        // 22:00 on the 26th in New York is 03:00 on the 27th in UTC
        vi.setSystemTime(new Date("2026-11-27T03:00:00Z"));

        await inTimeZone("America/New_York", async () => {
            await User.create({ name: "Dana", email: "dana@example.com" });

            expect(await User.query().whereToday("created_at").count()).toBe(1);
            expect(await User.query().whereDate("created_at", new Date()).count()).toBe(1);
        });
    });
});

describe("null, empty, invalid and zero dates", () => {
    it("a null date reads back as null and stays null on update", async () => {
        const dan = await User.create({ name: "Dan", email: "dan@example.com", born_on: null });

        expect((await User.findOrFail(dan.id)).born_on).toBeNull();

        await dan.update({ born_on: null, name: "Dan 2" });

        expect((await User.findOrFail(dan.id)).born_on).toBeNull();
    });

    it("an invalid Date and an empty string are refused on save, the same on every database", async () => {
        await expect(User.create({ name: "Anna", email: "anna@example.com", born_on: new Date("nope") })).rejects.toThrow();
        await expect(User.create({ name: "Bella", email: "bella@example.com", born_on: "" })).rejects.toThrow();

        const { id } = await author();

        await expect(DatedPost.create({ user_id: id, title: "x", published_at: new Date("nope") })).rejects.toThrow();
        expect(await User.query().count()).toBe(1);
    });

    it("a date string assigned to the property is a Date after save()", async () => {
        const anna = await author();

        anna.born_on = "1990-05-17" as never;
        await anna.save();

        expect(anna.born_on).toBeInstanceOf(Date);
        expect((anna.born_on as Date | null)!.toISOString()).toBe("1990-05-17T00:00:00.000Z");
    });

    it.runIf(dialect === "mysql")("MySQL: a zero date in one row doesn't fail the whole query", async () => {
        const dan = await User.create({ name: "Dan", email: "dan@example.com" });

        await transaction(async () => {
            const current = connection().current();

            await sql`set session sql_mode = ''`.execute(current);
            await sql`update users set born_on = '0000-00-00' where id = ${dan.id}`.execute(current);
            await sql`set session sql_mode = default`.execute(current);
        });

        await expect(User.query().get()).resolves.toHaveLength(1);
    });

    it.runIf(dialect === "mysql")("a MySQL zero date reads as null, never as an Invalid Date", async () => {
        const read = await transaction(async () => {
            const mode = await sql<{ mode: string }>`select @@session.sql_mode as mode`.execute(db());

            await sql`set session sql_mode = ''`.execute(db());

            try {
                await sql`insert into users (name, email, born_on, created_at, updated_at) values ('Zero', 'zero@example.com', '0000-00-00', now(), now())`.execute(
                    db()
                );

                return (await User.where("email", "zero@example.com").firstOrFail()).born_on;
            } finally {
                await sql`set session sql_mode = ${mode.rows[0]!.mode}`.execute(db());
            }
        });

        expect(read).toBeNull();
    });
});

describe("the timestamps a model writes", () => {
    it("timestamps given to forceCreate() are kept", async () => {
        const anna = await author();
        const old = new Date("2020-01-01T00:00:00Z");

        const post = await Post.forceCreate({ user_id: anna.id, title: "imported", created_at: old, updated_at: old });
        const fresh = (await post.fresh())!;

        expect([fresh.created_at.toISOString(), fresh.updated_at.toISOString()]).toEqual([old.toISOString(), old.toISOString()]);
    });

    it("increment() on a model moves updated_at and updates the instance", async () => {
        const anna = await author();
        const post = await Post.create({ user_id: anna.id, title: "new" });

        // MySQL and SQLite keep whole seconds: wait past one, so the new updated_at is later
        await sleep(1100);
        await post.increment("votes");

        expect(post.votes).toBe(1);
        expect(post.updated_at.getTime()).toBeGreaterThan(post.created_at.getTime());
        expect((await post.fresh())!.updated_at.getTime()).toBeGreaterThan(post.created_at.getTime());
    });

    it("touch() writes updated_at when nothing else changed", async () => {
        const anna = await author();
        const post = await Post.create({ user_id: anna.id, title: "new" });

        // MySQL and SQLite keep whole seconds: wait past one, so the new updated_at is later
        await sleep(1100);
        await post.touch();

        expect((await post.fresh())!.updated_at.getTime()).toBeGreaterThan(post.created_at.getTime());
    });
});
