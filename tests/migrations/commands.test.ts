import { spawn } from "node:child_process";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { defineConfig, makeMigration, makeModel, Migrator, runCommand } from "folio-orm";
import { connectionConfig, dialect, useConnection } from "#tests/support/db";
import { createSchema } from "#tests/support/schema";
import { ADD_NICKNAME, CREATE_CUSTOMERS, kysely, migration, newFolder, schema, useMigrationTables } from "#tests/migrations/helpers";

useConnection();
useMigrationTables();

/*
 * Migrations: the folio commands, through runCommand() and the functions behind them.
 */

/** The `folio` command's script. */
const BIN = fileURLToPath(new URL("../../src/migrations/bin.ts", import.meta.url));

/** The package's entry point, for a folio.config.mjs outside the package to import. */
const ENTRY = new URL("../../src/index.ts", import.meta.url).href;

/**
 * Run the `folio` command in a folder, as a shell would: its exit code and what it printed.
 */
function folio(cwd: string, args: string[]): Promise<{ code: number; out: string }> {
    return new Promise((resolve) => {
        const child = spawn(process.execPath, ["--conditions=folio-orm-source", "--no-warnings", BIN, ...args], {
            cwd,
            env: { ...process.env },
            stdio: ["ignore", "pipe", "pipe"]
        });
        let out = "";

        child.stdout.on("data", (chunk) => (out += String(chunk)));
        child.stderr.on("data", (chunk) => (out += String(chunk)));
        child.on("close", (code) => resolve({ code: code ?? -1, out }));
    });
}

/**
 * A list of the lines a command printed, and the function that prints to it.
 */
function output(): { lines: string[]; out: (line: string) => void } {
    const lines: string[] = [];

    return { lines, out: (line) => void lines.push(line) };
}

describe("commands", () => {
    it("make:migration writes a migration that starts as its name suggests", async () => {
        const dir = await newFolder();
        const now = new Date(2026, 10, 26, 9, 30, 5);
        const created = await makeMigration(dir, "create_accounts_table", { now });
        expect(created).toBe(join(dir, "2026_11_26_093005_create_accounts_table.ts"));
        expect(await readFile(created, "utf8")).toContain('await schema.create("accounts", (table) => {');
        const changed = await makeMigration(dir, "add_is_dormant_to_accounts_table", { now: new Date(2026, 10, 26, 9, 31, 0) });
        expect(await readFile(changed, "utf8")).toContain('await schema.table("accounts", (table) => {');

        const lines: string[] = [];
        expect(await runCommand(["make:migration"], {}, (line) => lines.push(line))).toBe(1);
        expect(await runCommand(["migrate:sideways"], {}, (line) => lines.push(line))).toBe(1);
    });

    it("make:model writes a model, and with -m the migration that creates its table", async () => {
        const dir = await newFolder();
        const models = join(dir, "models");
        const migrations = join(dir, "migrations");
        const config = { models: { directory: models }, migrations: { directory: migrations } };
        const lines: string[] = [];
        expect(await runCommand(["make:model", "MigFood", "-m"], config, (line) => lines.push(line))).toBe(0);
        expect(lines[0]).toBe(`Created ${join(models, "mig-food.ts")}`);
        expect(lines[1]).toMatch(/_create_mig_foods_table\.ts$/);
        expect(await readFile(join(models, "mig-food.ts"), "utf8")).toContain('export class MigFood extends Model.define("mig_foods", {');

        // the migration makes the table the model needs
        await new Migrator({ directory: migrations }).run();
        type Created = { id: number; created_at: Date };
        const { MigFood } = (await import(join(models, "mig-food.ts"))) as { MigFood: { create(attributes: object): Promise<Created> } };
        const food = await MigFood.create({});
        expect(food.id).toBe(1);
        expect(food.created_at).toBeInstanceOf(Date);

        await expect(runCommand(["make:model", "MigFood"], config, (line) => lines.push(line))).rejects.toThrow(/mig-food\.ts already exists/);
    });

    it("make:model names: nested folders, plurals, a table of its own", async () => {
        const dir = await newFolder();
        expect(await makeModel(dir, "FoodCategory")).toEqual({
            path: join(dir, "food-category.ts"),
            className: "FoodCategory",
            table: "food_categories"
        });
        expect((await makeModel(dir, "Billing/Invoice")).path).toBe(join(dir, "billing", "invoice.ts"));
        expect((await makeModel(dir, "staff", { table: "staff" })).table).toBe("staff");
        await expect(makeModel(dir, "9lives")).rejects.toThrow(/isn't a class name/);
    });

    it("migrate, migrate:status and migrate:rollback through runCommand", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        const config = { migrations: { directory: dir } };
        const lines: string[] = [];
        const out = (line: string) => lines.push(line);
        expect(await runCommand(["migrate"], config, out)).toBe(0);
        expect(lines).toContain("Ran 1 migration.");
        await runCommand(["migrate:status"], config, out);
        expect(lines.at(-1)).toMatch(/^ran \(batch 1\)\s+2026_01_01_000000_create_mig_customers_table$/);
        await runCommand(["migrate:rollback"], config, out);
        expect(lines.at(-1)).toBe("Rolled back 1 migration.");
    });

    it("migrate:rollback --step refuses a count that isn't a whole number of 1 or more, and undoes nothing", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        const config = { migrations: { directory: dir } };
        const lines: string[] = [];
        const out = (line: string) => lines.push(line);

        await runCommand(["migrate"], config, out);

        for (const step of ["-1", "0", "1.5", "two", ""]) {
            expect(await runCommand(["migrate:rollback", `--step=${step}`], config, out)).toBe(1);
            expect(lines.at(-1)).toBe(
                `--step needs a whole number of migrations, 1 or more: folio migrate:rollback --step=2 (it was given "${step}").`
            );
        }

        expect(await runCommand(["migrate:rollback", "--step"], config, out)).toBe(1);
        expect(await schema().hasTable("mig_customers")).toBe(true);

        expect(await runCommand(["migrate:rollback", "--step=1"], config, out)).toBe(0);
        expect(lines.at(-1)).toBe("Rolled back 1 migration.");
        expect(await schema().hasTable("mig_customers")).toBe(false);
    });

    it("migrate:fresh drops every table and runs every migration", async () => {
        const dir = await newFolder();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        await schema().create("mig_tags", (table) => {
            table.id();
        });
        const lines: string[] = [];
        expect(await runCommand(["migrate:fresh"], { migrations: { directory: dir } }, (line) => lines.push(line))).toBe(0);
        expect(await schema().hasTable("mig_tags")).toBe(false);
        expect(await schema().hasTable("mig_customers")).toBe(true);
        // the other test files' tables went too: put them back
        await createSchema(kysely(), dialect);
    });
});

describe("more of the commands", () => {
    it("make:migration through runCommand writes the migration its name, --create or --table suggests", async () => {
        const dir = await newFolder();
        const config = defineConfig({ migrations: { directory: dir } });
        const { lines, out } = output();

        expect(await runCommand(["make:migration", "backfill_balances"], config, out)).toBe(0);
        expect(await runCommand(["make:migration", "make_ledgers", "--create=ledgers"], config, out)).toBe(0);
        expect(await runCommand(["make:migration", "change_ledgers", "--table=ledgers"], config, out)).toBe(0);

        const files = (await readdir(dir)).sort();
        const plain = await readFile(
            join(
                dir,
                files.find((file) => file.endsWith("_backfill_balances.ts"))!
            ),
            "utf8"
        );
        const create = await readFile(
            join(
                dir,
                files.find((file) => file.endsWith("_make_ledgers.ts"))!
            ),
            "utf8"
        );
        const change = await readFile(
            join(
                dir,
                files.find((file) => file.endsWith("_change_ledgers.ts"))!
            ),
            "utf8"
        );

        expect(lines).toHaveLength(3);
        expect(lines.every((line) => line.startsWith(`Created ${dir}`))).toBe(true);
        expect(plain).toContain("export async function up(schema: Schema) {");
        expect(plain).not.toContain("await schema.");
        expect(create).toContain('await schema.create("ledgers", (table) => {');
        expect(change).toContain('await schema.table("ledgers", (table) => {');
    });

    it("make:migration turns a name in other cases into the file's snake_case name", async () => {
        const dir = await newFolder();
        const now = new Date(2026, 0, 2, 3, 4, 5);

        expect(await makeMigration(dir, " AddNotes to Accounts ", { now })).toBe(join(dir, "2026_01_02_030405_add_notes_to_accounts.ts"));
    });

    it("make:model without a name is refused with exit code 1", async () => {
        const { lines, out } = output();

        expect(await runCommand(["make:model"], {}, out)).toBe(1);
        expect(lines).toEqual(["make:model needs a name: folio make:model Account"]);
    });

    it("migrate with nothing to run, and migrate:status with no migrations, say so", async () => {
        const dir = await newFolder();
        const config = { migrations: { directory: dir } };
        const { lines, out } = output();

        expect(await runCommand(["migrate"], config, out)).toBe(0);
        expect(await runCommand(["migrate:status"], config, out)).toBe(0);
        expect(lines).toEqual(["Nothing to migrate.", "No migrations."]);
    });

    it("migrate:status lists a pending migration, and one that ran but whose file is gone", async () => {
        const dir = await newFolder();
        const config = { migrations: { directory: dir } };
        const { lines, out } = output();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        await runCommand(["migrate"], config, out);
        await migration(dir, "2026_01_02_000000_add_nickname", ADD_NICKNAME);
        await rm(join(dir, "2026_01_01_000000_create_mig_customers_table.ts"));
        lines.length = 0;

        expect(await runCommand(["migrate:status"], config, out)).toBe(0);
        expect(lines).toHaveLength(2);
        expect(lines).toEqual(
            expect.arrayContaining([
                `${"ran, file missing".padEnd(20)} 2026_01_01_000000_create_mig_customers_table`,
                `${"pending".padEnd(20)} 2026_01_02_000000_add_nickname`
            ])
        );
    });

    it("migrate:reset undoes every batch, then has nothing to roll back", async () => {
        const dir = await newFolder();
        const config = { migrations: { directory: dir } };
        const { lines, out } = output();
        await migration(dir, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        await runCommand(["migrate"], config, out);
        await migration(dir, "2026_01_02_000000_add_nickname", ADD_NICKNAME);
        await runCommand(["migrate"], config, out);
        lines.length = 0;

        expect(await runCommand(["migrate:reset"], config, out)).toBe(0);
        expect(await runCommand(["migrate:reset"], config, out)).toBe(0);
        expect(lines.filter((line) => line.startsWith("Rolled back") || line.startsWith("Nothing"))).toEqual([
            "Rolled back 2 migrations.",
            "Nothing to roll back."
        ]);
        expect(await schema().hasTable("mig_customers")).toBe(false);
    });

    it("migrate:fresh is refused when NODE_ENV is production, unless --force, and drops nothing", async () => {
        const dir = await newFolder();
        const before = process.env.NODE_ENV;
        const { lines, out } = output();
        await schema().create("mig_tags", (table) => {
            table.id();
        });

        process.env.NODE_ENV = "production";

        try {
            expect(await runCommand(["migrate:fresh"], { migrations: { directory: dir } }, out)).toBe(1);
        } finally {
            process.env.NODE_ENV = before;
        }

        expect(lines).toEqual(["migrate:fresh drops every table. NODE_ENV is production: add --force to run it anyway."]);
        expect(await schema().hasTable("mig_tags")).toBe(true);
    });

    it("help, --help and no command print the usage", async () => {
        const { lines, out } = output();

        expect(await runCommand([], {}, out)).toBe(0);
        expect(await runCommand(["help"], {}, out)).toBe(0);
        expect(await runCommand(["--help"], {}, out)).toBe(0);
        expect(lines).toHaveLength(3);
        expect(lines.every((line) => line.startsWith("Usage: folio <command> [options]"))).toBe(true);
        expect(lines[0]).toContain("migrate:status");
    });

    it("defineConfig gives the config as it was given", () => {
        const config = { models: { directory: "app/models" }, migrations: { directory: "db/migrations", table: "schema_runs" } };

        expect(defineConfig(config)).toBe(config);
    });
});

describe("the folio command", () => {
    it("prints the usage for help, and refuses an unknown command with exit code 1", async () => {
        const cwd = await mkdtemp(join(tmpdir(), "folio-bin-"));

        try {
            const help = await folio(cwd, ["help"]);
            const unknown = await folio(cwd, ["migrate:sideways"]);

            expect(help.code).toBe(0);
            expect(help.out).toContain("Usage: folio <command> [options]");
            expect(unknown.code).toBe(1);
            expect(unknown.out).toContain("Unknown command migrate:sideways.");
        } finally {
            await rm(cwd, { recursive: true, force: true });
        }
    });

    it("make:migration needs no config: one that fails to load is passed over", async () => {
        const cwd = await mkdtemp(join(tmpdir(), "folio-bin-"));
        await writeFile(join(cwd, "folio.config.mjs"), `throw new Error("no database here");`);

        try {
            const made = await folio(cwd, ["make:migration", "create_notes_table"]);
            const files = await readdir(join(cwd, "database", "migrations"));

            expect(made.code).toBe(0);
            expect(made.out).toMatch(/^Created .*_create_notes_table\.ts$/m);
            expect(files).toHaveLength(1);
        } finally {
            await rm(cwd, { recursive: true, force: true });
        }
    });

    it("another command whose config fails to load prints the error and exits with code 1", async () => {
        const cwd = await mkdtemp(join(tmpdir(), "folio-bin-"));
        await writeFile(join(cwd, "folio.config.mjs"), `throw new Error("no database here");`);

        try {
            const ran = await folio(cwd, ["migrate"]);

            expect(ran.code).toBe(1);
            expect(ran.out).toContain("no database here");
        } finally {
            await rm(cwd, { recursive: true, force: true });
        }
    });

    it("migrate reads folio.config.mjs, which connects, runs the migrations and exits", async () => {
        const cwd = await mkdtemp(join(tmpdir(), "folio-bin-"));
        const migrations = join(cwd, "migrations");
        const settings = dialect === "sqlite" ? { driver: "sqlite", filename: join(cwd, "bin.sqlite") } : connectionConfig();
        await mkdir(migrations, { recursive: true });
        await migration(migrations, "2026_01_01_000000_create_mig_customers_table", CREATE_CUSTOMERS);
        await writeFile(
            join(cwd, "folio.config.mjs"),
            `import { addConnection, defineConfig } from ${JSON.stringify(ENTRY)};
addConnection(${JSON.stringify(settings)});
export default defineConfig({ migrations: { directory: ${JSON.stringify(migrations)}, table: "bin_migrations" } });`
        );

        try {
            const ran = await folio(cwd, ["migrate"]);
            const status = await folio(cwd, ["migrate:status"]);

            expect([ran.code, ran.out.trim().split("\n").at(-1)]).toEqual([0, "Ran 1 migration."]);
            expect(status.out).toMatch(/ran \(batch 1\)\s+2026_01_01_000000_create_mig_customers_table/);

            if (dialect !== "sqlite") {
                expect(await schema().hasTable("mig_customers")).toBe(true);
            }
        } finally {
            await schema().dropIfExists("bin_migrations");
            await rm(cwd, { recursive: true, force: true });
        }
    });
});
