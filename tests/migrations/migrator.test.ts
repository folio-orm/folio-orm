import { describe, expect, it } from "vitest";
import { addConnection, Migrator, type ConnectionConfig } from "folio-orm";
import { connectionConfig, dialect, useConnection } from "#tests/support/db";
import {
    ADD_NICKNAME,
    CREATE_ACCOUNTS_KYSELY,
    CREATE_CUSTOMERS,
    kysely,
    migration,
    newFolder,
    schema,
    useMigrationTables
} from "#tests/migrations/helpers";

useConnection();
useMigrationTables();

/*
 * Migrations: running, rolling back and reporting migrations.
 */

describe("Migrator", () => {
    it("runs pending migrations as a batch, written for the schema builder or for Kysely, and rolls the last batch back", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        await migration(dir, "20260102000000-create-mig-accounts", CREATE_ACCOUNTS_KYSELY);
        const migrator = new Migrator({ directory: dir });

        expect(await migrator.run()).toEqual(["2026_01_01_000000_create_mig_customers_table", "20260102000000-create-mig-accounts"]);
        expect(await migrator.run()).toEqual([]);
        expect(await schema().hasTable("mig_accounts")).toBe(true);

        await migration(dir, "2026_01_03_000000_add_nickname_to_mig_customers_table", ADD_NICKNAME);
        expect(await migrator.run()).toEqual(["2026_01_03_000000_add_nickname_to_mig_customers_table"]);
        expect(await schema().hasColumn("mig_customers", "nickname")).toBe(true);
        expect((await migrator.status()).map((s) => [s.name, s.batch])).toEqual([
            ["2026_01_01_000000_create_mig_customers_table", 1],
            ["20260102000000-create-mig-accounts", 1],
            ["2026_01_03_000000_add_nickname_to_mig_customers_table", 2]
        ]);

        expect(await migrator.rollback()).toEqual(["2026_01_03_000000_add_nickname_to_mig_customers_table"]);
        expect(await schema().hasColumn("mig_customers", "nickname")).toBe(false);
        expect(await migrator.rollback()).toEqual(["20260102000000-create-mig-accounts", "2026_01_01_000000_create_mig_customers_table"]);
        expect(await schema().hasTable("mig_customers")).toBe(false);
        expect(await migrator.rollback()).toEqual([]);
    });

    it("rolls back a number of steps, and resets everything", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        await migration(dir, "2026_01_02_000000_create_mig_accounts", CREATE_ACCOUNTS_KYSELY);
        await migration(dir, "2026_01_03_000000_add_nickname_to_mig_customers_table", ADD_NICKNAME);
        const migrator = new Migrator({ directory: dir });
        await migrator.run();
        expect(await migrator.rollback({ steps: 1 })).toEqual(["2026_01_03_000000_add_nickname_to_mig_customers_table"]);
        expect(await migrator.reset()).toEqual(["2026_01_02_000000_create_mig_accounts", "2026_01_01_000000_create_mig_customers_table"]);
        expect((await migrator.status()).every((s) => !s.ran)).toBe(true);
    });

    it("records nothing when a migration fails, and undoes its work where the database can", async () => {
        const dir = await newFolder();
        await migration(
            dir,
            "2026_01_01_000000_broken",
            `
export async function up(schema) {
    await schema.create("mig_tags", (table) => { table.id(); });
    throw new Error("halfway");
}`
        );
        const migrator = new Migrator({ directory: dir });
        await expect(migrator.run()).rejects.toThrow("halfway");
        expect((await migrator.status())[0]!.ran).toBe(false);
        // MySQL commits a table change as it runs it; Postgres and SQLite roll it back
        if (dialect !== "mysql") expect(await schema().hasTable("mig_tags")).toBe(false);
    });

    it("takes over another runner's table: each recorded migration becomes its own batch", async () => {
        await kysely()
            .schema.createTable("legacy_runs")
            .addColumn("name", "varchar(255)", (c) => c.primaryKey())
            .execute();
        const dir = await newFolder();
        await migration(dir, "20260101000000-create-mig-customers", CREATE_CUSTOMERS);
        await migration(dir, "20260102000000-create-mig-accounts", CREATE_ACCOUNTS_KYSELY);
        await schema().create("mig_customers", (table) => {
            table.id();
        });
        await kysely().schema.createTable("mig_accounts").addColumn("id", "integer").execute();
        await kysely()
            .insertInto("legacy_runs")
            .values([{ name: "20260102000000-create-mig-accounts" }, { name: "20260101000000-create-mig-customers" }])
            .execute();

        const migrator = new Migrator({ directory: dir, table: "legacy_runs" });
        expect((await migrator.status()).map((s) => [s.name, s.batch])).toEqual([
            ["20260101000000-create-mig-customers", 1],
            ["20260102000000-create-mig-accounts", 2]
        ]);
        expect(await migrator.rollback()).toEqual(["20260102000000-create-mig-accounts"]);
        expect(await schema().hasTable("mig_accounts")).toBe(false);
        expect(await schema().hasTable("mig_customers")).toBe(true);
    });

    it("puts the queries a migration makes through db() and models in its transaction", async () => {
        await schema().create("mig_tags", (table) => {
            table.id();
            table.string("name");
        });
        const dir = await newFolder();
        await migration(
            dir,
            "2026_01_01_000000_fill_tags",
            `
import { db } from "folio-orm";
export async function up() {
    await db().insertInto("mig_tags").values({ name: "kept?" }).execute();
    throw new Error("after the insert");
}`
        );
        await expect(new Migrator({ directory: dir }).run()).rejects.toThrow("after the insert");
        expect(await kysely().selectFrom("mig_tags").selectAll().execute()).toEqual([]);
    });

    it("runs a migration outside a transaction when it exports transaction = false", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", `${CREATE_CUSTOMERS}\nexport const transaction = false;`);
        expect(await new Migrator({ directory: dir }).run()).toEqual(["2026_01_01_000000_create_mig_customers_table"]);
        expect(await schema().hasTable("mig_customers")).toBe(true);
    });
});

describe("what the Migrator refuses", () => {
    it("a migration file that exports no up() stops the run, naming the file, and nothing is recorded", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        await migration(dir, "2026_01_02_000000_nothing", "export const down = async () => undefined;");

        await expect(new Migrator({ directory: dir }).run()).rejects.toThrow("The migration 2026_01_02_000000_nothing exports no up().");
        expect((await new Migrator({ directory: dir }).status()).filter((row) => row.ran).map((row) => row.name)).toEqual([
            "2026_01_01_000000_create_mig_customers_table"
        ]);
    });

    it.skipIf(dialect === "sqlite")("a server connection whose pool holds one connection: the lock needs a second", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        addConnection({ ...connectionConfig(), pool: { max: 1 } } as ConnectionConfig, "single");

        await expect(new Migrator({ directory: dir, connection: "single" }).run()).rejects.toThrow(
            "Migrations hold one connection of [single] for their lock while they run on another, and its pool.max is 1: raise pool.max to 2 or more."
        );
        expect(await schema().hasTable("mig_customers")).toBe(false);
    });
});
