import { mkdtempSync } from "node:fs";
import { mkdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { sql } from "kysely";
import { afterAll, beforeEach } from "vitest";
import { connection, Schema } from "folio-orm";
import { dialect } from "#tests/support/db";

/*
 * What the migration tests share: the schema builder on the test connection, a folder per test for the migration files
 * it writes, sample migrations, and the tables they make, dropped before each test.
 */

/**
 * The folder this test file's migration files go in: a new one in the system's temporary folder, so two runs at once
 * (another database's, another worker's) never share a folder. It goes when the file's tests are done.
 */
export const MIGRATIONS_ROOT = mkdtempSync(join(tmpdir(), "folio-migrations-"));

afterAll(async () => {
    await rm(MIGRATIONS_ROOT, { recursive: true, force: true });
});

const TABLES = [
    "mig_foods",
    "mig_accounts",
    "mig_customers",
    "mig_notes",
    "mig_tags",
    "mig_renamed",
    "mig_children",
    "mig_parents",
    "migrations",
    "legacy_runs"
];
let folder = 0;

/**
 * The schema builder on the test connection.
 */
export function schema(): Schema {
    const conn = connection();
    return new Schema(conn.kysely, conn.grammar.dialect);
}

/**
 * The test connection's Kysely, untyped.
 */
export function kysely() {
    return connection().kysely;
}

/**
 * A new, empty folder for one test's migration files.
 */
export async function newFolder(): Promise<string> {
    const dir = join(MIGRATIONS_ROOT, `run${++folder}`);
    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });
    return dir;
}

/**
 * Write a migration file into a folder.
 */
export async function migration(dir: string, name: string, body: string): Promise<void> {
    await writeFile(join(dir, `${name}.ts`), body);
}

export const CREATE_CUSTOMERS = `
export async function up(schema) {
    await schema.create("mig_customers", (table) => {
        table.id();
        table.string("name", 120);
        table.timestamps();
    });
}
export async function down(schema) {
    await schema.drop("mig_customers");
}`;

// a migration written for Kysely directly, as corebanking's are
export const CREATE_ACCOUNTS_KYSELY = `
export const up = async ({ context: db }) => {
    await db.schema.createTable("mig_accounts").addColumn("id", "integer", (c) => c.primaryKey()).addColumn("number", "varchar(10)").execute();
};
export const down = async ({ context: db }) => {
    await db.schema.dropTable("mig_accounts").execute();
};`;

export const ADD_NICKNAME = `
export default {
    async up(schema) {
        await schema.table("mig_customers", (table) => {
            table.string("nickname").nullable();
        });
    },
    async down(schema) {
        await schema.table("mig_customers", (table) => {
            table.dropColumn("nickname");
        });
    }
};`;

/**
 * Drop the tables the migration tests make, before each test of the file that calls it.
 */
export function useMigrationTables(): void {
    beforeEach(async () => {
        if (dialect === "sqlite") await sql`pragma foreign_keys = on`.execute(kysely());
        for (const table of TABLES) await schema().dropIfExists(table);
    });
}
