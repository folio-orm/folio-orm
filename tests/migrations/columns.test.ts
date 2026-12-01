import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { column, Model, ulid, type DialectName } from "folio-orm";
import { dialect, useConnection } from "#tests/support/db";
import { kysely, schema } from "#tests/migrations/helpers";
import { columnTypes, indexNames, insertDefaults, primaryKeyColumns } from "#tests/migrations/catalog";

useConnection();

/*
 * Column types of the schema builder: binary, char, double, float, smallInteger, time, ulid, increments, morphs and
 * foreignUuid, and the unsigned() modifier. Each test reads the type the database gave the column from its own catalog,
 * then writes values and reads them back, the edge values included.
 */

/** The tables this file makes, the ones with foreign keys before the tables they point at. */
const TABLES = ["col_accounts", "col_customers", "col_comments", "col_counts", "col_keys", "col_samples"];

beforeEach(async () => {
    for (const table of TABLES) {
        await schema().dropIfExists(table);
    }
});

afterAll(async () => {
    for (const table of TABLES) {
        await schema().dropIfExists(table);
    }
});

/** A row of col_samples, one nullable column of each type. */
class Sample extends Model.define("col_samples", {
    id: column.id(),
    rank: column.integer().nullable().fillable(),
    score: column.float().nullable().fillable(),
    ratio: column.float().nullable().fillable(),
    code: column.string().nullable().fillable(),
    opens_at: column.string().nullable().fillable(),
    ulid: column.string().nullable().fillable()
}) {}

/**
 * col_samples: one nullable column of each type.
 */
async function createSamples(): Promise<void> {
    await schema().create("col_samples", (table) => {
        table.id();
        table.binary("bytes").nullable();
        table.char("code", 4).nullable();
        table.double("ratio").nullable();
        table.float("score").nullable();
        table.smallInteger("rank").nullable();
        table.time("opens_at").nullable();
        table.ulid("ulid").nullable();
    });
}

/**
 * Save a sample with these values and read it back from the database.
 */
async function roundTrip(values: Partial<Pick<Sample, "rank" | "score" | "ratio" | "code" | "opens_at" | "ulid">>): Promise<Sample> {
    const saved = await Sample.create(values);

    return Sample.findOrFail(saved.id);
}

/** The type each column type becomes on each database, as its catalog reports it. */
const TYPES: Record<DialectName, Record<string, string>> = {
    postgres: {
        bytes: "bytea",
        code: "character(4)",
        ratio: "double precision",
        score: "real",
        rank: "smallint",
        opens_at: "time without time zone",
        ulid: "character(26)"
    },
    mysql: { bytes: "blob", code: "char(4)", ratio: "double", score: "float", rank: "smallint", opens_at: "time", ulid: "char(26)" },
    mssql: { bytes: "varbinary(max)", code: "nchar(4)", ratio: "float", score: "real", rank: "smallint", opens_at: "time", ulid: "char(26)" },
    sqlite: { bytes: "blob", code: "char(4)", ratio: "real", score: "real", rank: "integer", opens_at: "text", ulid: "char(26)" }
};

describe("column types", () => {
    it("binary, char, double, float, smallInteger, time and ulid become each database's own type", async () => {
        await createSamples();

        const types = await columnTypes("col_samples");

        expect(Object.fromEntries(Object.keys(TYPES[dialect]).map((name) => [name, types[name]]))).toEqual(TYPES[dialect]);
    });

    it("increments(name) is an auto-increment primary key under that name", async () => {
        await schema().create("col_keys", (table) => {
            table.increments("number");
            table.string("label").nullable();
        });

        await insertDefaults("col_keys");
        await insertDefaults("col_keys");

        const rows = await kysely().selectFrom("col_keys").select("number").orderBy("number").execute();

        expect(rows.map((row) => row.number)).toEqual([1, 2]);
        expect(await primaryKeyColumns("col_keys")).toEqual(["number"]);
        expect((await columnTypes("col_keys")).number).toBe(dialect === "mysql" || dialect === "mssql" ? "int" : "integer");
    });
});

describe("values written and read back", () => {
    it("smallInteger holds -32768 to 32767", async () => {
        await createSamples();

        expect((await roundTrip({ rank: -32768 })).rank).toBe(-32768);
        expect((await roundTrip({ rank: 32767 })).rank).toBe(32767);
        expect((await roundTrip({ rank: 0 })).rank).toBe(0);
    });

    it.skipIf(dialect === "sqlite")("smallInteger refuses a number past its range", async () => {
        await createSamples();

        await expect(Sample.create({ rank: 32768 })).rejects.toThrow();
        await expect(Sample.create({ rank: -32769 })).rejects.toThrow();
        expect(await Sample.count()).toBe(0);
    });

    it.runIf(dialect === "sqlite")("smallInteger is SQLite's integer, so it holds a number past 32767", async () => {
        await createSamples();

        expect((await roundTrip({ rank: 32768 })).rank).toBe(32768);
    });

    it("double keeps every digit of a double-precision number", async () => {
        await createSamples();

        expect((await roundTrip({ ratio: 0.1 + 0.2 })).ratio).toBe(0.30000000000000004);
        expect((await roundTrip({ ratio: 1.00000001 })).ratio).toBe(1.00000001);
        expect((await roundTrip({ ratio: -2.75 })).ratio).toBe(-2.75);
        expect((await roundTrip({ ratio: 2.2250738585072014e-308 })).ratio).toBe(2.2250738585072014e-308);
    });

    it("double holds the largest double-precision number", async () => {
        await createSamples();

        expect((await roundTrip({ ratio: Number.MAX_VALUE })).ratio).toBe(Number.MAX_VALUE);
        expect((await roundTrip({ ratio: -Number.MAX_VALUE })).ratio).toBe(-Number.MAX_VALUE);
    });

    it("double and float keep a whole number past the safe integers, 2^63 and past it included", async () => {
        await createSamples();

        for (const value of [2 ** 53, 2 ** 63, 1e20, -1e20]) {
            expect((await roundTrip({ ratio: value })).ratio).toBe(value);

            // a float keeps single precision's nearest value, which MySQL sends with six significant digits
            const score = (await roundTrip({ score: value })).score!;
            const single = Math.fround(value);

            expect(dialect === "mysql" ? score : Math.fround(score)).toBe(dialect === "mysql" ? Number(single.toPrecision(6)) : single);
        }

        expect(await Sample.where("ratio", 1e20).count()).toBe(1);
    });

    it("float keeps a number single precision holds exactly", async () => {
        await createSamples();

        expect((await roundTrip({ score: 0.5 })).score).toBe(0.5);
        expect((await roundTrip({ score: -2.75 })).score).toBe(-2.75);
        expect((await roundTrip({ score: 1234.5 })).score).toBe(1234.5);

        // 0.1 comes back as single precision's nearest value to it, which the database may print as 0.1
        expect(Math.fround((await roundTrip({ score: 0.1 })).score!)).toBe(Math.fround(0.1));
    });

    it.skipIf(dialect === "sqlite")("float is single precision: a digit past it is gone", async () => {
        await createSamples();

        expect((await roundTrip({ score: 1.00000001 })).score).toBe(1);
        expect((await roundTrip({ ratio: 1.00000001 })).ratio).toBe(1.00000001);
    });

    it("float reads back as each database sends a single-precision number: MySQL with six significant digits", async () => {
        await createSamples();

        const sent = { postgres: 1234.567, mysql: 1234.57, mssql: 1234.5670166015625, sqlite: 1234.567 }[dialect];

        expect((await roundTrip({ score: 1234.567 })).score).toBe(sent);
    });

    it.runIf(dialect === "sqlite")("float is SQLite's real, which is double precision", async () => {
        await createSamples();

        expect((await roundTrip({ score: 1.00000001 })).score).toBe(1.00000001);
    });

    it("char keeps a value of its full length, and finds a shorter one by its text", async () => {
        await createSamples();

        expect((await roundTrip({ code: "GBNI" })).code).toBe("GBNI");

        const short = await roundTrip({ code: "GB" });

        // Postgres and SQL Server pad a char with spaces to its length; MySQL drops the padding as it reads, and SQLite
        // keeps the text as written
        expect(short.code).toBe(dialect === "postgres" || dialect === "mssql" ? "GB  " : "GB");
        expect((await Sample.where("code", "GB").pluck("id")).all()).toEqual([short.id]);
    });

    it.skipIf(dialect === "sqlite")("char refuses a value longer than its length", async () => {
        await createSamples();

        await expect(Sample.create({ code: "London" })).rejects.toThrow();
    });

    it.runIf(dialect === "sqlite")("SQLite keeps text longer than a char's, a varchar's or a ulid's length, as it doesn't enforce one", async () => {
        await createSamples();
        await schema().table("col_samples", (table) => {
            table.string("city", 4).nullable();
        });

        const long = `${ulid()}X`;
        const id = (await Sample.create({ code: "London", ulid: long })).id;

        await kysely().updateTable("col_samples").set({ city: "London" }).where("id", "=", id).execute();

        const row = await kysely().selectFrom("col_samples").select(["code", "city", "ulid"]).executeTakeFirstOrThrow();

        expect({ ...row }).toEqual({ code: "London", city: "London", ulid: long });
    });

    it("time keeps a time of day to the second, and orders and compares by it", async () => {
        await createSamples();

        const noon = await Sample.create({ opens_at: "13:45:30" });
        const midnight = await Sample.create({ opens_at: "00:00:00" });
        const late = await Sample.create({ opens_at: "23:59:59" });

        expect((await Sample.where("opens_at", "13:45:30").pluck("id")).all()).toEqual([noon.id]);
        expect((await Sample.where("opens_at", ">", "13:45:29").orderBy("opens_at").pluck("id")).all()).toEqual([noon.id, late.id]);
        expect((await Sample.query().orderBy("opens_at").pluck("id")).all()).toEqual([midnight.id, noon.id, late.id]);
    });

    it("time reads back as the text written, seconds included", async () => {
        await createSamples();

        expect((await roundTrip({ opens_at: "13:45:30" })).opens_at).toBe("13:45:30");
        expect((await roundTrip({ opens_at: "23:59:59" })).opens_at).toBe("23:59:59");
        expect((await roundTrip({ opens_at: "00:00:00" })).opens_at).toBe("00:00:00");

        const rows = await kysely().selectFrom("col_samples").select("opens_at").orderBy("id").execute();

        expect(rows.map((row) => row.opens_at)).toEqual(["13:45:30", "23:59:59", "00:00:00"]);
    });

    it("time reads back its fraction of a second as text, where the column keeps one (MySQL's time keeps whole seconds)", async () => {
        await createSamples();

        const half = (await roundTrip({ opens_at: "13:45:30.5" })).opens_at;
        const micro = (await roundTrip({ opens_at: "13:45:30.123456" })).opens_at;

        expect([half, micro]).toEqual(dialect === "mysql" ? ["13:45:30", "13:45:30"] : ["13:45:30.5", "13:45:30.123456"]);
    });

    it("ulid keeps a ULID exactly, in capitals", async () => {
        await createSamples();

        const value = ulid();
        const back = await roundTrip({ ulid: value });

        expect(value).toHaveLength(26);
        expect(back.ulid).toBe(value);
        expect(await Sample.where("ulid", value).count()).toBe(1);
    });

    it.skipIf(dialect === "sqlite")("ulid refuses text longer than 26 characters", async () => {
        await createSamples();

        await expect(Sample.create({ ulid: `${ulid()}X` })).rejects.toThrow();
    });

    it("binary keeps every byte value, and finds a row by its bytes", async () => {
        await createSamples();

        const bytes = Buffer.from(Array.from({ length: 256 }, (_, i) => i));
        await kysely().insertInto("col_samples").values({ bytes }).execute();
        await kysely().insertInto("col_samples").values({ code: "none" }).execute();

        const rows = await kysely().selectFrom("col_samples").select(["bytes", "code"]).orderBy("id").execute();

        expect(Buffer.isBuffer(rows[0]!.bytes)).toBe(true);
        expect((rows[0]!.bytes as Buffer).equals(bytes)).toBe(true);
        expect(rows[1]!.bytes).toBeNull();

        const found = await kysely().selectFrom("col_samples").select("id").where("bytes", "=", bytes).execute();

        expect(found).toHaveLength(1);
    });

    it("binary keeps no bytes at all apart from null, and finds a row by them", async () => {
        await createSamples();

        await kysely()
            .insertInto("col_samples")
            .values({ bytes: Buffer.alloc(0) })
            .execute();
        await kysely()
            .insertInto("col_samples")
            .values({ bytes: Buffer.from([1]) })
            .execute();

        const rows = await kysely().selectFrom("col_samples").select("bytes").orderBy("id").execute();

        expect(Buffer.isBuffer(rows[0]!.bytes)).toBe(true);
        expect((rows[0]!.bytes as Buffer).length).toBe(0);

        const found = await kysely().selectFrom("col_samples").select("id").where("bytes", "=", Buffer.alloc(0)).execute();

        expect(found).toHaveLength(1);
    });
});

describe("morphs", () => {
    it("adds a type and an integer id, NOT NULL and indexed together", async () => {
        await schema().create("col_comments", (table) => {
            table.id();
            table.string("body");
            table.morphs("commentable");
        });

        const types = await columnTypes("col_comments");

        expect(types.commentable_type).toBe(
            dialect === "postgres" ? "character varying(255)" : dialect === "mssql" ? "nvarchar(255)" : "varchar(255)"
        );
        expect(types.commentable_id).toBe(dialect === "mysql" || dialect === "mssql" ? "int" : "integer");
        expect(await indexNames("col_comments")).toContain("col_comments_commentable_type_commentable_id_index");

        await kysely().insertInto("col_comments").values({ body: "Lovely", commentable_type: "post", commentable_id: 1 }).execute();
        await expect(kysely().insertInto("col_comments").values({ body: "Nowhere" }).execute()).rejects.toThrow();
    });

    it("with { uuid: true, nullable: true }: a uuid id, and both columns may be empty", async () => {
        await schema().create("col_comments", (table) => {
            table.id();
            table.string("body");
            table.morphs("commentable", { uuid: true, nullable: true });
        });

        expect((await columnTypes("col_comments")).commentable_id).toBe(dialect === "postgres" ? "uuid" : "char(36)");

        const id = "0b2f4a3e-5b7c-4d1e-9f00-1a2b3c4d5e6f";
        await kysely().insertInto("col_comments").values({ body: "On a post", commentable_type: "post", commentable_id: id }).execute();
        await kysely().insertInto("col_comments").values({ body: "On nothing" }).execute();

        const rows = await kysely().selectFrom("col_comments").select(["commentable_type", "commentable_id"]).orderBy("id").execute();

        expect(rows.map((row) => ({ ...row }))).toEqual([
            { commentable_type: "post", commentable_id: id },
            { commentable_type: null, commentable_id: null }
        ]);
    });
});

describe("foreignUuid", () => {
    it("makes a uuid column that constrained() points at the other table's uuid key", async () => {
        await schema().create("col_customers", (table) => {
            table.uuid("id").primary();
            table.string("name");
        });
        await schema().create("col_accounts", (table) => {
            table.id();
            table.foreignUuid("customer_id").constrained("col_customers");
        });

        expect((await columnTypes("col_accounts")).customer_id).toBe(dialect === "postgres" ? "uuid" : "char(36)");

        const anna = "6f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f";
        await kysely().insertInto("col_customers").values({ id: anna, name: "Anna" }).execute();
        await kysely().insertInto("col_accounts").values({ customer_id: anna }).execute();

        // a customer that isn't there, and no customer at all (the column is NOT NULL)
        await expect(kysely().insertInto("col_accounts").values({ customer_id: "7f1c2d3e-4b5a-4c6d-8e7f-0a1b2c3d4e5f" }).execute()).rejects.toThrow();
        await expect(insertDefaults("col_accounts")).rejects.toThrow();

        const rows = await kysely().selectFrom("col_accounts").select("customer_id").execute();

        expect(rows.map((row) => row.customer_id)).toEqual([anna]);
    });
});

describe("unsigned()", () => {
    it.runIf(dialect === "mysql")("makes MySQL's unsigned integers: no negatives, twice the positive range", async () => {
        await schema().create("col_counts", (table) => {
            table.id();
            table.integer("visits").unsigned();
            table.smallInteger("floors").unsigned();
        });

        const types = await columnTypes("col_counts");

        expect([types.visits, types.floors]).toEqual(["int unsigned", "smallint unsigned"]);

        await kysely().insertInto("col_counts").values({ visits: 4294967295, floors: 65535 }).execute();

        await expect(kysely().insertInto("col_counts").values({ visits: -1, floors: 0 }).execute()).rejects.toThrow();
        await expect(kysely().insertInto("col_counts").values({ visits: 0, floors: -1 }).execute()).rejects.toThrow();

        const rows = await kysely().selectFrom("col_counts").select(["visits", "floors"]).execute();

        expect(rows).toEqual([{ visits: 4294967295, floors: 65535 }]);
    });

    it.skipIf(dialect === "mysql")("is left out on the other databases, which have no unsigned numbers", async () => {
        await schema().create("col_counts", (table) => {
            table.id();
            table.integer("visits").unsigned();
            table.integer("plain");
        });

        const types = await columnTypes("col_counts");

        expect(types.visits).toBe(types.plain);

        await kysely().insertInto("col_counts").values({ visits: -1, plain: -1 }).execute();

        const rows = await kysely().selectFrom("col_counts").select("visits").execute();

        expect(rows.map((row) => row.visits)).toEqual([-1]);
    });
});
