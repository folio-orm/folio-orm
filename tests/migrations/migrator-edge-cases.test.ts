import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import { Migrator, sql } from "folio-orm";
import { dialect, useConnection } from "#tests/support/db";
import { kysely, schema } from "#tests/support/helpers";

useConnection();

/*
 * The migrator on each database: two runs at once over a record table that already exists, migrate:fresh over tables
 * linked by foreign keys and the views over them, migration file names, and a migration that fails halfway. The
 * migration files are plain .mjs files in a temporary folder.
 */

const TABLES = ["seeds", "fresh_comments", "fresh_posts", "fresh_users", "members", "teams", "twins", "migration_log"];

const folders: string[] = [];

/** What the migrations' up() functions write down as they run (they run in this process). */
const runs = globalThis as unknown as { migrationRuns?: string[] };

afterEach(async () => {
    runs.migrationRuns = [];
    await sql`drop view if exists fresh_view`.execute(kysely());

    for (const table of TABLES) {
        await schema().dropIfExists(table);
    }
});

afterAll(async () => {
    for (const dir of folders) {
        await rm(dir, { recursive: true, force: true });
    }
});

/**
 * A new temporary folder holding these migration files (file name → body).
 */
async function folder(files: Record<string, string>): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), "folio-migrations-"));
    folders.push(dir);

    for (const [name, body] of Object.entries(files)) {
        await writeFile(join(dir, name), body);
    }

    return dir;
}

/**
 * A migration that writes down that it ran, waits a little, and creates a table.
 */
function creating(table: string): string {
    return `
export async function up(schema) {
    (globalThis.migrationRuns ??= []).push(${JSON.stringify(table)});
    await new Promise((resolve) => setTimeout(resolve, 100));
    await schema.create(${JSON.stringify(table)}, (t) => { t.id(); });
}
export async function down(schema) {
    await schema.dropIfExists(${JSON.stringify(table)});
}`;
}

/**
 * The number of rows in a table.
 */
async function count(table: string): Promise<number> {
    const { rows } = await sql<{ n: number | string }>`select count(*) as n from ${sql.table(table)}`.execute(kysely());

    return Number(rows[0]!.n);
}

describe("two migrate runs at once", () => {
    it("with the record table already there, both succeed and each migration is applied once", async () => {
        const dir = await folder({
            "2026_01_01_000000_create_seeds.mjs": `
export async function up(schema) { await schema.create("seeds", (t) => { t.id(); t.string("name", 20); }); }
export async function down(schema) { await schema.drop("seeds"); }`,
            "2026_01_02_000000_fill_seeds.mjs": `
export async function up(schema) {
    await new Promise((resolve) => setTimeout(resolve, 200));
    await schema.raw("insert into seeds (name) values ('once')");
}
export async function down(schema) { await schema.raw("delete from seeds"); }`
        });

        // the record table already exists, as in any app past its first migration
        await new Migrator({ directory: await folder({}), table: "migration_log" }).run();

        const results = await Promise.allSettled([
            new Migrator({ directory: dir, table: "migration_log" }).run(),
            new Migrator({ directory: dir, table: "migration_log" }).run()
        ]);

        expect(results.map((r) => (r.status === "rejected" ? `rejected: ${(r.reason as Error).message}` : r.status))).toEqual([
            "fulfilled",
            "fulfilled"
        ]);
        expect(await count("migration_log")).toBe(2);
        expect(await count("seeds")).toBe(1);
    });
});

describe("migrate:fresh", () => {
    it("drops tables linked by foreign keys and the views over them, then migrates", async () => {
        if (dialect === "sqlite") {
            await sql`pragma foreign_keys = on`.execute(kysely());
        }

        await schema().create("fresh_users", (t) => {
            t.id();
            t.string("status");
        });
        await schema().create("fresh_posts", (t) => {
            t.id();
            t.foreignId("user_id").constrained("fresh_users");
        });
        await schema().create("fresh_comments", (t) => {
            t.id();
            t.foreignId("post_id").constrained("fresh_posts");
        });
        await schema().raw("create view fresh_view as select id from fresh_users where status = 'active'");

        const dir = await folder({
            "2026_01_01_000001_create_users.mjs": `
export async function up(schema) {
    await schema.create("fresh_users", (t) => { t.id(); t.string("status"); });
    await schema.raw("create view fresh_view as select id from fresh_users where status = 'active'");
}`
        });

        await new Migrator({ directory: dir, table: "migration_log" }).fresh();

        expect(await schema().hasTable("fresh_posts")).toBe(false);
        expect(await schema().hasTable("fresh_users")).toBe(true);
    });
});

describe("migration file names", () => {
    // the migrator sorts by the digits a name starts with, read as a timestamp (padded to 14 digits): so 1, 12, 2
    it("short numeric prefixes sort as timestamp prefixes", async () => {
        const dir = await folder({ "1_a.mjs": creating("x"), "2_b.mjs": creating("y"), "12_c.mjs": creating("z") });

        expect((await new Migrator({ directory: dir }).files()).map((f) => f.name)).toEqual(["1_a", "12_c", "2_b"]);
    });

    it("a migration found as both .mjs and .js runs once", async () => {
        const dir = await folder({
            "2026_01_01_000000_create_twins.mjs": creating("twins"),
            "2026_01_01_000000_create_twins.js": creating("twins")
        });
        const migrator = new Migrator({ directory: dir, table: "migration_log" });

        await expect(migrator.run()).resolves.toEqual(["2026_01_01_000000_create_twins"]);
        expect(runs.migrationRuns).toEqual(["twins"]);
        expect((await migrator.status()).map((s) => s.name)).toEqual(["2026_01_01_000000_create_twins"]);
    });
});

describe("a migration that fails halfway", () => {
    it("leaves neither of its two tables and records nothing (MySQL keeps the finished DDL); fixed, it runs", async () => {
        const broken = `
export async function up(schema) {
    await schema.create("teams", (t) => { t.id(); t.string("name"); });
    await schema.create("members", (t) => { t.id(); t.foreignId("team_id").constrained("teams"); });
    await schema.raw("create table members (id integer)");
}`;
        const migrator = new Migrator({ directory: await folder({ "2026_01_01_000001_create_teams.mjs": broken }), table: "migration_log" });

        await expect(migrator.run()).rejects.toThrow();
        expect((await migrator.status())[0]!.ran).toBe(false);

        if (dialect === "mysql") {
            // MySQL commits each table change as it runs it
            expect(await schema().hasTable("teams")).toBe(true);
        } else {
            expect(await schema().hasTable("teams")).toBe(false);
            expect(await schema().hasTable("members")).toBe(false);

            // the fixed file under the same name, in a new folder (a module once imported isn't read again)
            const fixedDir = await folder({ "2026_01_01_000001_create_teams.mjs": broken.replace(/\n {4}await schema.raw\([^\n]*\n/, "\n") });
            const fixed = new Migrator({ directory: fixedDir, table: "migration_log" });

            await expect(fixed.run()).resolves.toEqual(["2026_01_01_000001_create_teams"]);
            expect(await schema().hasTable("members")).toBe(true);
        }
    });
});
