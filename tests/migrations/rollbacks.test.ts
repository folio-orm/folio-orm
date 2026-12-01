import { mkdir, rm } from "node:fs/promises";
import { join } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { Migrator } from "folio-orm";
import { dialect, useConnection } from "#tests/support/db";
import { MIGRATIONS_ROOT, migration, schema, useMigrationTables } from "#tests/migrations/helpers";

useConnection();
useMigrationTables();

/*
 * Undoing migrations: rollback() of the last batch or of a number of steps, reset() of every batch, the batch numbers
 * runs get, and what stops a migration being undone (its file gone, no down(), a down() that fails).
 */

/** The tables the migrations of this file make. */
const TABLES = ["rb_a", "rb_b", "rb_c", "rb_d"];

beforeEach(async () => {
    for (const table of TABLES) {
        await schema().dropIfExists(table);
    }
});

/**
 * An empty folder of this name for one test's migration files.
 */
async function folder(name: string): Promise<string> {
    const dir = join(MIGRATIONS_ROOT, name);

    await rm(dir, { recursive: true, force: true });
    await mkdir(dir, { recursive: true });

    return dir;
}

/**
 * The file name of the migration that creates rb_<letter>: its letter's place in the alphabet is its day in January.
 */
function nameOf(letter: string): string {
    const day = String(letter.charCodeAt(0) - 96).padStart(2, "0");

    return `2026_01_${day}_000000_create_rb_${letter}_table`;
}

/**
 * Write the migration that creates rb_<letter> and drops it on the way down.
 */
async function creates(dir: string, letter: string): Promise<string> {
    const name = nameOf(letter);

    await migration(
        dir,
        name,
        `
export async function up(schema) {
    await schema.create("rb_${letter}", (table) => { table.id(); });
}
export async function down(schema) {
    await schema.drop("rb_${letter}");
}`
    );

    return name;
}

/**
 * Each migration of a migrator and its batch (null when it hasn't run).
 */
async function batches(migrator: Migrator): Promise<[string, number | null][]> {
    return (await migrator.status()).map((status) => [status.name, status.batch]);
}

/**
 * Which of the rb_ tables exist.
 */
async function tables(): Promise<string[]> {
    const found: string[] = [];

    for (const table of TABLES) {
        if (await schema().hasTable(table)) {
            found.push(table);
        }
    }

    return found;
}

/**
 * A folder with a and b run as batch 1, c as batch 2 and d as batch 3, and its migrator.
 */
async function threeBatches(name: string): Promise<{ dir: string; migrator: Migrator; a: string; b: string; c: string; d: string }> {
    const dir = await folder(name);
    const migrator = new Migrator({ directory: dir });
    const a = await creates(dir, "a");
    const b = await creates(dir, "b");

    await migrator.run();
    const c = await creates(dir, "c");
    await migrator.run();
    const d = await creates(dir, "d");
    await migrator.run();

    return { dir, migrator, a, b, c, d };
}

describe("batches", () => {
    it("each run is one batch, numbered after the highest so far", async () => {
        const { migrator, a, b, c, d } = await threeBatches("batches");

        expect(await batches(migrator)).toEqual([
            [a, 1],
            [b, 1],
            [c, 2],
            [d, 3]
        ]);
    });

    it("a run after a rollback takes the number after the highest batch left", async () => {
        const { migrator, a, b, c, d } = await threeBatches("batches-after-rollback");

        await migrator.rollback({ steps: 2 });

        expect(await migrator.run()).toEqual([c, d]);
        expect(await batches(migrator)).toEqual([
            [a, 1],
            [b, 1],
            [c, 2],
            [d, 2]
        ]);
    });
});

describe("rollback()", () => {
    it("undoes the last batch, newest first, a batch at a time, then nothing", async () => {
        const { migrator, a, b, c, d } = await threeBatches("rollback-last-batch");

        expect(await migrator.rollback()).toEqual([d]);
        expect(await tables()).toEqual(["rb_a", "rb_b", "rb_c"]);

        expect(await migrator.rollback()).toEqual([c]);
        expect(await migrator.rollback()).toEqual([b, a]);
        expect(await tables()).toEqual([]);

        expect(await migrator.rollback()).toEqual([]);
        expect((await migrator.status()).every((status) => !status.ran)).toBe(true);
    });

    it("with steps, undoes that many migrations newest first, across batches and within one", async () => {
        const { migrator, a, b, c, d } = await threeBatches("rollback-steps");

        expect(await migrator.rollback({ steps: 2 })).toEqual([d, c]);
        expect(await batches(migrator)).toEqual([
            [a, 1],
            [b, 1],
            [c, null],
            [d, null]
        ]);

        // one step splits batch 1
        expect(await migrator.rollback({ steps: 1 })).toEqual([b]);
        expect(await batches(migrator)).toEqual([
            [a, 1],
            [b, null],
            [c, null],
            [d, null]
        ]);
        expect(await tables()).toEqual(["rb_a"]);
    });

    it("with more steps than migrations ran, undoes them all", async () => {
        const { migrator, a, b, c, d } = await threeBatches("rollback-many-steps");

        expect(await migrator.rollback({ steps: 10 })).toEqual([d, c, b, a]);
        expect(await tables()).toEqual([]);
    });

    it("refuses steps that aren't a whole number of 1 or more, and undoes nothing", async () => {
        const { migrator, a, b, c, d } = await threeBatches("rollback-bad-steps");

        for (const steps of [0, -1, -3, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
            await expect(migrator.rollback({ steps })).rejects.toThrow(
                `rollback() needs steps to be a whole number of 1 or more; it was given ${steps}. Leave steps out to undo the last batch.`
            );
        }

        expect(await batches(migrator)).toEqual([
            [a, 1],
            [b, 1],
            [c, 2],
            [d, 3]
        ]);
        expect(await tables()).toEqual(["rb_a", "rb_b", "rb_c", "rb_d"]);
    });

    it("with nothing run, undoes nothing", async () => {
        const dir = await folder("rollback-nothing-ran");
        await creates(dir, "a");
        const migrator = new Migrator({ directory: dir });

        expect(await migrator.rollback()).toEqual([]);
        expect(await migrator.rollback({ steps: 3 })).toEqual([]);
        expect(await tables()).toEqual([]);
    });
});

describe("reset()", () => {
    it("undoes every batch, newest first, and the next run starts again at batch 1", async () => {
        const { migrator, a, b, c, d } = await threeBatches("reset-batches");

        expect(await migrator.reset()).toEqual([d, c, b, a]);
        expect(await tables()).toEqual([]);
        expect((await migrator.status()).every((status) => !status.ran)).toBe(true);

        expect(await migrator.run()).toEqual([a, b, c, d]);
        expect(await batches(migrator)).toEqual([
            [a, 1],
            [b, 1],
            [c, 1],
            [d, 1]
        ]);
    });

    it("with nothing run, undoes nothing", async () => {
        const dir = await folder("reset-nothing-ran");
        await creates(dir, "a");

        expect(await new Migrator({ directory: dir }).reset()).toEqual([]);
    });
});

describe("what stops a migration being undone", () => {
    it("its file is gone: the rollback says so and undoes nothing", async () => {
        const dir = await folder("rollback-missing-file");
        const migrator = new Migrator({ directory: dir });
        const a = await creates(dir, "a");
        const b = await creates(dir, "b");
        await migrator.run();

        await rm(join(dir, `${b}.ts`));

        await expect(migrator.rollback()).rejects.toThrow(`The migration ${b} ran, but its file isn't in ${dir}: it can't be undone.`);
        await expect(migrator.reset()).rejects.toThrow(`The migration ${b} ran, but its file isn't in ${dir}: it can't be undone.`);
        expect(await migrator.status()).toEqual([
            { name: a, ran: true, batch: 1, missing: false },
            { name: b, ran: true, batch: 1, missing: true }
        ]);
        expect(await tables()).toEqual(["rb_a", "rb_b"]);
    });

    it("it has no down(): the rollback names it and keeps its record", async () => {
        const dir = await folder("rollback-without-down");
        const name = "2026_01_01_000000_create_rb_a_table";
        await migration(dir, name, `export async function up(schema) { await schema.create("rb_a", (table) => { table.id(); }); }`);
        const migrator = new Migrator({ directory: dir });
        await migrator.run();

        await expect(migrator.rollback()).rejects.toThrow(`The migration ${name} has no down().`);
        expect(await batches(migrator)).toEqual([[name, 1]]);
        expect(await tables()).toEqual(["rb_a"]);
    });

    it("its down() fails: its record stays, and its work is undone where the database can", async () => {
        const dir = await folder("rollback-failing-down");
        const name = "2026_01_01_000000_create_rb_a_table";
        await migration(
            dir,
            name,
            `
export async function up(schema) {
    await schema.create("rb_a", (table) => { table.id(); });
}
export async function down(schema) {
    await schema.drop("rb_a");
    throw new Error("halfway down");
}`
        );
        const migrator = new Migrator({ directory: dir });
        await migrator.run();

        await expect(migrator.rollback()).rejects.toThrow("halfway down");
        expect(await batches(migrator)).toEqual([[name, 1]]);

        // MySQL commits a table change as it runs it; the others roll the drop back with the transaction
        if (dialect !== "mysql") {
            expect(await tables()).toEqual(["rb_a"]);
        }
    });
});
