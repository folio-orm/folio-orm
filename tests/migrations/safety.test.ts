import { writeFile } from "node:fs/promises";
import { join } from "node:path";
import { sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { indexName, Migrator } from "folio-orm";
import { dialect, useConnection } from "#tests/support/db";
import { CREATE_CUSTOMERS, kysely, migration, newFolder, schema, useMigrationTables } from "#tests/migrations/helpers";

useConnection();
useMigrationTables();

/*
 * Migrations that meet each other or the database's own rules: two runs at once, one file under two extensions, fresh
 * over views and types, long index names, defaults MySQL takes only as expressions, and changing or dropping indexed
 * and enum columns.
 */

const TABLES = ["mig_slow", "mig_view_base", "mig_long_names", "mig_defaults", "mig_changes", "mig_drops"];

afterEach(async () => {
    await sql`drop view if exists mig_view`.execute(kysely());

    for (const table of TABLES) {
        await schema().dropIfExists(table);
    }

    if (dialect === "postgres") {
        await sql`drop type if exists mig_mood`.execute(kysely());
    }
});

describe("two migrate runs at once", () => {
    it("run each migration once: the second waits for the lock, then finds nothing to run", async () => {
        const dir = await newFolder();
        await migration(
            dir,
            "2026_01_01_000000_create_slow",
            `export async function up(schema) {
                await new Promise((resolve) => setTimeout(resolve, 100));
                await schema.create("mig_slow", (table) => { table.id(); });
            }`
        );
        await migration(dir, "2026_01_02_000000_create_customers", CREATE_CUSTOMERS);

        const runs = await Promise.all([new Migrator({ directory: dir }).run(), new Migrator({ directory: dir }).run()]);

        expect(runs.flat().sort()).toEqual(["2026_01_01_000000_create_slow", "2026_01_02_000000_create_customers"]);
        expect(runs.some((names) => names.length === 0)).toBe(true);
        expect(await kysely().selectFrom("migrations").select("name").execute()).toHaveLength(2);
    });
});

describe("migration files", () => {
    it("a migration under two extensions is one migration, read from its source", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_customers", CREATE_CUSTOMERS);
        await writeFile(join(dir, "2026_01_01_000000_create_customers.js"), CREATE_CUSTOMERS);

        const migrator = new Migrator({ directory: dir });

        expect((await migrator.files()).map((file) => file.path.split(".").pop())).toEqual(["ts"]);
        expect(await migrator.run()).toEqual(["2026_01_01_000000_create_customers"]);
    });
});

describe("migrate:fresh", () => {
    it("drops the views over the tables, and on Postgres the types, so the migrations run again", async () => {
        const dir = await newFolder();
        const mood = dialect === "postgres" ? `await schema.raw("create type mig_mood as enum ('happy', 'sad')");` : "";
        await migration(
            dir,
            "2026_01_01_000000_create_view",
            `export async function up(schema) {
                ${mood}
                await schema.create("mig_view_base", (table) => { table.id(); table.string("status"); });
                await schema.raw("create view mig_view as select id from mig_view_base where status = 'active'");
            }`
        );

        const migrator = new Migrator({ directory: dir });
        await migrator.run();

        expect(await migrator.fresh()).toEqual(["2026_01_01_000000_create_view"]);
        expect(await schema().hasTable("mig_view_base")).toBe(true);
    });
});

describe("index names", () => {
    it("past 63 characters keep their start and kind with a hash, stay apart, and are found by their columns", async () => {
        const one = "availability_identifier_of_the_location_slot_number_one";
        const two = "availability_identifier_of_the_location_slot_number_two";

        expect(indexName("mig_long_names", [one], "index")).toHaveLength(63);
        expect(indexName("mig_long_names", [one], "index")).toMatch(/^mig_long_names_availability_.*_[0-9a-f]{8}_index$/);
        expect(indexName("mig_long_names", [one], "index")).not.toBe(indexName("mig_long_names", [two], "index"));
        expect(indexName("accounts", ["number"], "unique")).toBe("accounts_number_unique");

        await schema().create("mig_long_names", (table) => {
            table.id();
            table.integer(one);
            table.integer(two);
            table.index([one]);
            table.index([two]);
        });
        await schema().table("mig_long_names", (table) => {
            table.dropIndex([one]);
            table.dropIndex([two]);
        });
    });
});

describe("defaults", () => {
    it("a JSON default and the current time on a timestamp with milliseconds and on a date", async () => {
        await schema().create("mig_defaults", (table) => {
            table.id();
            table.string("name");
            table.json("prefs").default("{}");
            table.timestamp("seen_at", 3).useCurrent();
            table.date("on_day").useCurrent();
        });
        await kysely().insertInto("mig_defaults").values({ name: "x" }).execute();

        const row = await kysely().selectFrom("mig_defaults").selectAll().executeTakeFirstOrThrow();
        const prefs = typeof row.prefs === "string" ? JSON.parse(row.prefs) : row.prefs;

        expect(prefs).toEqual({});
        expect(row.seen_at).not.toBeNull();
        expect(row.on_day).not.toBeNull();
    });

    it("the current time on a time column", async () => {
        await schema().create("mig_defaults", (table) => {
            table.id();
            table.string("name");
            table.time("at").useCurrent();
        });
        await kysely().insertInto("mig_defaults").values({ name: "x" }).execute();

        const row = await kysely().selectFrom("mig_defaults").selectAll().executeTakeFirstOrThrow();
        const at = row.at instanceof Date ? row.at.toISOString().slice(11, 19) : String(row.at);

        expect(at).toMatch(/^\d{2}:\d{2}:\d{2}/);
    });
});

describe("unique() on a nullable column added to a table", () => {
    it("takes any number of nulls, and refuses a value twice", async () => {
        await schema().create("mig_changes", (table) => {
            table.id();
        });
        await schema().table("mig_changes", (table) => {
            table.string("code", 20).nullable().unique();
        });

        await kysely().insertInto("mig_changes").values({ code: null }).execute();
        await kysely().insertInto("mig_changes").values({ code: null }).execute();
        await kysely().insertInto("mig_changes").values({ code: "a" }).execute();

        await expect(kysely().insertInto("mig_changes").values({ code: "a" }).execute()).rejects.toThrow();
        expect(await kysely().selectFrom("mig_changes").select("code").execute()).toHaveLength(3);
    });
});

describe.skipIf(dialect === "sqlite")("change()", () => {
    it("gives an enum new values, converts a text column to boolean, and keeps an indexed column's index", async () => {
        await schema().create("mig_changes", (table) => {
            table.id();
            table.enum("state", ["open", "closed"]);
            // "1" and "0": MySQL turns no other text into a boolean
            table.string("flag").default("0");
            table.string("code", 20).index();
        });
        await kysely().insertInto("mig_changes").values({ state: "open", flag: "1", code: "a" }).execute();

        await schema().table("mig_changes", (table) => {
            table.enum("state", ["open", "closed", "held"]).change();
            table.boolean("flag").default(false).change();
            table.string("code", 50).change();
        });

        await kysely().insertInto("mig_changes").values({ state: "held", code: "b" }).execute();
        await expect(kysely().insertInto("mig_changes").values({ state: "lost", code: "c" }).execute()).rejects.toThrow();

        const rows = await kysely().selectFrom("mig_changes").select(["state", "flag"]).orderBy("id").execute();

        expect(rows.map((row) => [row.state, Boolean(row.flag)])).toEqual([
            ["open", true],
            ["held", false]
        ]);
    });
});

describe.runIf(dialect === "mssql")("change() on SQL Server", () => {
    it("keeps a unique constraint on the column and an index that includes it, made outside the schema builder", async () => {
        await schema().create("mig_changes", (table) => {
            table.id();
            table.string("name", 20);
            table.string("code", 20);
        });
        await sql`alter table mig_changes add constraint mig_changes_code_uq unique (code)`.execute(kysely());
        await sql`create index mig_changes_name_ix on mig_changes (name desc) include (code)`.execute(kysely());

        await schema().table("mig_changes", (table) => {
            table.string("code", 50).change();
        });

        const { rows } = await sql<{ name: string; constraint: number; included: number }>`
            select i.name, cast(i.is_unique_constraint as int) as [constraint], cast(max(cast(ic.is_included_column as int)) as int) as included
            from sys.indexes i join sys.index_columns ic on ic.object_id = i.object_id and ic.index_id = i.index_id
            where i.object_id = object_id('mig_changes') and i.name in ('mig_changes_code_uq', 'mig_changes_name_ix')
            group by i.name, i.is_unique_constraint
            order by i.name`.execute(kysely());

        expect(rows.map((row) => ({ ...row }))).toEqual([
            { name: "mig_changes_code_uq", constraint: 1, included: 0 },
            { name: "mig_changes_name_ix", constraint: 0, included: 1 }
        ]);

        await kysely()
            .insertInto("mig_changes")
            .values({ name: "a", code: "x".repeat(50) })
            .execute();
        await expect(
            kysely()
                .insertInto("mig_changes")
                .values({ name: "b", code: "x".repeat(50) })
                .execute()
        ).rejects.toThrow();
    });
});

describe("dropColumn()", () => {
    it("drops a column with its unique index and its index, and keeps the other column's", async () => {
        await schema().create("mig_drops", (table) => {
            table.id();
            table.string("sku").unique();
            table.string("tag").index();
            table.string("keep").unique();
        });

        await schema().table("mig_drops", (table) => {
            table.dropColumn("sku", "tag");
        });

        expect(await schema().hasColumn("mig_drops", "sku")).toBe(false);

        await kysely().insertInto("mig_drops").values({ keep: "x" }).execute();
        await expect(kysely().insertInto("mig_drops").values({ keep: "x" }).execute()).rejects.toThrow();
    });
});
