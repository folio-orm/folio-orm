import { describe, expect, it } from "vitest";
import { addConnection, Migrator, type ConnectionConfig } from "folio-orm";
import { lockTimeouts } from "#src/migrations/migrator";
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

    it("gives a taken-over table a batch column that refuses a null, as a new table's does", async () => {
        await kysely()
            .schema.createTable("legacy_runs")
            .addColumn("name", "varchar(255)", (c) => c.primaryKey())
            .execute();
        await kysely().insertInto("legacy_runs").values({ name: "20250101000000-old" }).execute();
        const legacy = await newFolder();
        await migration(legacy, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        const fresh = await newFolder();
        await migration(fresh, "2026_01_02_000000_nothing", "export async function up() {}\nexport async function down() {}");

        await new Migrator({ directory: legacy, table: "legacy_runs" }).run();
        await new Migrator({ directory: fresh }).run();

        expect(await kysely().selectFrom("legacy_runs").select(["name", "batch"]).orderBy("name").execute()).toEqual([
            { name: "20250101000000-old", batch: 1 },
            { name: "2026_01_01_000000_create_mig_customers_table", batch: 2 }
        ]);
        for (const table of ["legacy_runs", "migrations"]) {
            await expect(kysely().insertInto(table).values({ name: "2026_09_09_000000_unbatched", batch: null }).execute()).rejects.toThrow();
        }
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

    /**
     * A connection registered as a Kysely instance, whose pool size folio can't read: here folio's own pool of one
     * connection, registered again as only its Kysely, as an app registers a Kysely it made with a pool of one.
     */
    function kyselyOfOne(name: string, acquireTimeout: number): string {
        const made = addConnection({ ...connectionConfig(), pool: { max: 1, acquireTimeout } } as ConnectionConfig, name);
        addConnection(made.kysely, name);

        return name;
    }

    it.skipIf(dialect === "sqlite")(
        "a connection given as a Kysely instance whose pool holds one connection: the pool's wait ends the run",
        async () => {
            const dir = await newFolder();
            await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);

            await expect(new Migrator({ directory: dir, connection: kyselyOfOne("kysely-of-one", 500) }).run()).rejects.toThrow(
                /^Migrations hold one connection of \[kysely-of-one\] for their lock while they run on another, and its pool gave no second one \(Waited 500 ms for a free connection .*\): if the pool's max is 1, raise it to 2 or more\.$/
            );
            expect(await schema().hasTable("mig_customers")).toBe(false);
        }
    );

    it.skipIf(dialect === "sqlite")(
        "a connection given as a Kysely instance whose pool waits without end: the run stops after its own wait",
        async () => {
            const dir = await newFolder();
            await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
            const wait = lockTimeouts.secondConnection;
            lockTimeouts.secondConnection = 300;

            try {
                await expect(new Migrator({ directory: dir, connection: kyselyOfOne("kysely-without-end", 0) }).run()).rejects.toThrow(
                    "Migrations hold one connection of [kysely-without-end] for their lock while they run on another, and its pool gave no second one (none came within 300 ms): if the pool's max is 1, raise it to 2 or more."
                );
            } finally {
                lockTimeouts.secondConnection = wait;
            }

            expect(await schema().hasTable("mig_customers")).toBe(false);
        }
    );

    it.skipIf(dialect === "sqlite")("a connection given as a Kysely instance whose pool holds more than one: the run goes ahead", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        const made = addConnection({ ...connectionConfig(), pool: { max: 2 } } as ConnectionConfig, "kysely-of-two");
        addConnection(made.kysely, "kysely-of-two");

        expect(await new Migrator({ directory: dir, connection: "kysely-of-two" }).run()).toEqual(["2026_01_01_000000_create_mig_customers_table"]);
        expect(await schema().hasTable("mig_customers")).toBe(true);
    });
});
