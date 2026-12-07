import { createHash } from "node:crypto";
import { readdir } from "node:fs/promises";
import { extname, join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { sql, type Kysely } from "kysely";
import { connection as getConnection, transaction, type Connection } from "#src/database/connection";
import { Schema } from "#src/migrations/schema";

/**
 * How long a run holding the lock waits for a second connection of a pool whose size folio can't read (a connection
 * registered as a Kysely instance), in ms. Not exported by the package: the tests shorten it.
 */
export const lockTimeouts = { secondConnection: 10_000 };

/*
 * Running migrations: the files of one folder, in the order of the timestamps that start their names, each in its own
 * transaction together with its row in the migrations table. A run's migrations share a batch number, so a rollback
 * undoes the last run. A run holds a lock on the database while it works, so a second run started meanwhile (another
 * process deploying the same code) waits for it, then finds nothing left to do.
 */

/** What a migration file exports: up() and down(), as named exports or as its default export. */
export type MigrationModule = {
    up(schema: Schema): unknown;
    down?(schema: Schema): unknown;
    /** false: run without a transaction (a statement that can't run in one, like Postgres's create index concurrently). */
    transaction?: boolean;
};

/** One migration file. */
export type MigrationFile = { name: string; path: string };

/** A migration file and whether it has run. */
export type MigrationStatus = { name: string; ran: boolean; batch: number | null; missing: boolean };

/** Where the migrations are, and where the record of which ran is kept. */
export type MigratorOptions = {
    /** The folder of migration files. */
    directory: string;
    /** The table recording which migrations ran (default "migrations"). */
    table?: string;
    /** The connection (default: the default one). */
    connection?: string;
    /** Progress lines (each migration as it runs). */
    log?: (line: string) => void;
};

/** File names a migration can have. */
const EXTENSIONS = /\.(ts|mts|cts|js|mjs|cjs)$/;

/** Which file runs when one migration is there under two extensions: the source before what was compiled from it. */
const PREFERRED = [".ts", ".mts", ".cts", ".js", ".mjs", ".cjs"];

/** The runs of this process, by connection and migrations table: each waits for the one before it. */
const running = new Map<string, Promise<void>>();

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the lock's statements read no table
type AnyKysely = Kysely<any>;

/**
 * Runs, rolls back and reports on a folder of migrations:
 *
 * ```ts
 * const migrator = new Migrator({ directory: "database/migrations" });
 * await migrator.run();
 * ```
 */
export class Migrator {
    readonly directory: string;
    readonly table: string;
    readonly connectionName: string | undefined;
    #log: (line: string) => void;
    #ready = false;

    /**
     * A migrator for one folder of migrations.
     */
    constructor(options: MigratorOptions) {
        this.directory = resolve(options.directory);
        this.table = options.table ?? "migrations";
        this.connectionName = options.connection;
        this.#log = options.log ?? (() => undefined);
    }

    /**
     * The migration files, in the order they run: by the timestamp their names start with, then by name. A migration
     * there under two extensions (`x.ts` and the `x.js` compiled from it) is one migration, read from the first of .ts,
     * .mts, .cts, .js, .mjs and .cjs.
     */
    async files(): Promise<MigrationFile[]> {
        const entries = await readdir(this.directory).catch(() => [] as string[]);
        const rank = (file: string) => PREFERRED.indexOf(extname(file));
        const byName = new Map<string, MigrationFile>();

        for (const file of entries.filter((entry) => EXTENSIONS.test(entry) && !entry.endsWith(".d.ts")).sort((a, b) => rank(a) - rank(b))) {
            const name = file.replace(EXTENSIONS, "");

            if (!byName.has(name)) {
                byName.set(name, { name, path: join(this.directory, file) });
            }
        }

        return [...byName.values()].sort((a, b) => order(a.name).localeCompare(order(b.name)) || a.name.localeCompare(b.name));
    }

    /**
     * Run the migrations that haven't run, as one new batch. Returns their names.
     */
    async run(): Promise<string[]> {
        return this.#locked(() => this.#run());
    }

    /**
     * run(), once this run holds the lock: the pending list is read now, so it leaves out what a run before it did.
     */
    async #run(): Promise<string[]> {
        await this.#prepare();
        const ran = new Set((await this.#records()).map((r) => r.name));
        const pending = (await this.files()).filter((file) => !ran.has(file.name));
        if (!pending.length) return [];
        const batch = (await this.#lastBatch()) + 1;
        for (const file of pending) {
            this.#log(`Running ${file.name}`);
            await this.#migrate(file, "up", batch);
        }
        return pending.map((file) => file.name);
    }

    /**
     * Undo the last batch, or the last `steps` migrations. Returns their names, in the order they were undone. A step
     * count that isn't a whole number of 1 or more is refused before anything runs.
     */
    async rollback(options: { steps?: number } = {}): Promise<string[]> {
        const steps = options.steps;

        if (steps !== undefined && (!Number.isInteger(steps) || steps < 1)) {
            throw new Error(
                `rollback() needs steps to be a whole number of 1 or more; it was given ${steps}. Leave steps out to undo the last batch.`
            );
        }

        return this.#locked(async () => {
            await this.#prepare();
            const records = await this.#records();
            records.sort((a, b) => b.batch - a.batch || order(b.name).localeCompare(order(a.name)) || b.name.localeCompare(a.name));
            const last = records[0]?.batch;
            const undo = steps !== undefined ? records.slice(0, steps) : records.filter((r) => r.batch === last);
            return this.#undo(undo.map((r) => r.name));
        });
    }

    /**
     * Undo every migration that ran, newest first.
     */
    async reset(): Promise<string[]> {
        return this.#locked(async () => {
            await this.#prepare();
            const records = await this.#records();
            records.sort((a, b) => b.batch - a.batch || order(b.name).localeCompare(order(a.name)) || b.name.localeCompare(a.name));
            return this.#undo(records.map((r) => r.name));
        });
    }

    /**
     * Drop every table, view and (on Postgres) type of the database and run every migration. For development: it
     * deletes all the data.
     */
    async fresh(): Promise<string[]> {
        return this.#locked(async () => {
            const conn = getConnection(this.connectionName);
            await new Schema(conn.kysely, conn.grammar.dialect).dropAllTables();
            this.#ready = false;
            return this.#run();
        });
    }

    /**
     * Each migration file and whether it ran (and records whose file is gone, marked missing). It reads without the
     * lock, so it answers while a run is working; only taking over another runner's table waits for the lock.
     */
    async status(): Promise<MigrationStatus[]> {
        const conn = getConnection(this.connectionName);
        const schema = new Schema(conn.kysely, conn.grammar.dialect);
        const exists = await schema.hasTable(this.table);

        if (exists && !(await schema.hasColumn(this.table, "batch"))) {
            await this.#locked(() => this.#prepare());
        }

        const records = new Map((exists ? await this.#records() : []).map((r) => [r.name, r.batch]));
        const files = await this.files();
        const out: MigrationStatus[] = files.map((file) => ({
            name: file.name,
            ran: records.has(file.name),
            batch: records.get(file.name) ?? null,
            missing: false
        }));
        const names = new Set(files.map((file) => file.name));
        for (const [name, batch] of records) if (!names.has(name)) out.push({ name, ran: true, batch, missing: true });
        return out;
    }

    /**
     * Undo the named migrations, in order; each one's file must still be there.
     */
    async #undo(names: string[]): Promise<string[]> {
        const files = new Map((await this.files()).map((file) => [file.name, file]));
        for (const name of names) {
            const file = files.get(name);
            if (!file) throw new Error(`The migration ${name} ran, but its file isn't in ${this.directory}: it can't be undone.`);
            this.#log(`Rolling back ${name}`);
            await this.#migrate(file, "down", null);
        }
        return names;
    }

    /**
     * Run one migration's up() or down() with its record, in a transaction unless the migration says otherwise.
     */
    async #migrate(file: MigrationFile, direction: "up" | "down", batch: number | null): Promise<void> {
        const migration = await load(file);
        const step = migration[direction];
        if (typeof step !== "function") throw new Error(`The migration ${file.name} has no ${direction}().`);
        const work = async () => {
            const conn = getConnection(this.connectionName);
            const kysely = conn.current();
            await step.call(migration, new Schema(kysely, conn.grammar.dialect));
            if (direction === "up") await kysely.insertInto(this.table).values({ name: file.name, batch }).execute();
            else await kysely.deleteFrom(this.table).where("name", "=", file.name).execute();
        };
        if (migration.transaction === false) await work();
        else await transaction(work, { connection: this.connectionName });
    }

    /**
     * The migrations table: created when missing. A table kept by another runner (only a name column) gets a batch
     * column, its migrations a batch each in order, so a rollback undoes them one at a time.
     */
    async #prepare(): Promise<void> {
        if (this.#ready) return;
        const conn = getConnection(this.connectionName);
        const schema = new Schema(conn.kysely, conn.grammar.dialect);
        if (!(await schema.hasTable(this.table))) {
            await schema.create(this.table, (table) => {
                table.string("name").primary();
                table.integer("batch");
            });
        } else if (!(await schema.hasColumn(this.table, "batch"))) {
            // NOT NULL in the end, as in a table made here: SQLite can't change a column, so there it comes NOT NULL
            // with a 0 that the batches below replace; elsewhere it's made NOT NULL once every record has its batch
            const sqlite = conn.grammar.dialect === "sqlite";

            await schema.table(this.table, (table) => {
                if (sqlite) table.integer("batch").default(0);
                else table.integer("batch").nullable();
            });
            const rows = await conn.kysely.selectFrom(this.table).select("name").execute();
            const names = rows.map((row) => row.name as string).sort((a, b) => order(a).localeCompare(order(b)) || a.localeCompare(b));
            for (const [i, name] of names.entries()) {
                await conn.kysely
                    .updateTable(this.table)
                    .set({ batch: i + 1 })
                    .where("name", "=", name)
                    .execute();
            }

            if (!sqlite) {
                await schema.table(this.table, (table) => {
                    table.integer("batch").change();
                });
            }
        }
        this.#ready = true;
    }

    /**
     * The migrations that ran, with their batches (0 in a table kept by another runner, without a batch column).
     */
    async #records(): Promise<{ name: string; batch: number }[]> {
        const rows = await getConnection(this.connectionName).kysely.selectFrom(this.table).selectAll().execute();
        return rows.map((row) => ({ name: row.name as string, batch: Number(row.batch ?? 0) }));
    }

    /**
     * Run fn holding the lock of this migrations table: first in this process, then on the database (SQLite's is the
     * process's own: two processes migrating one SQLite file aren't kept apart).
     */
    async #locked<R>(fn: () => Promise<R>): Promise<R> {
        const conn = getConnection(this.connectionName);
        const key = `${conn.name}\0${this.table}`;
        const before = running.get(key) ?? Promise.resolve();
        let finished!: () => void;
        const mine = new Promise<void>((resolve) => (finished = resolve));
        running.set(key, mine);

        await before;

        try {
            return conn.grammar.dialect === "sqlite" ? await fn() : await this.#withDatabaseLock(conn, fn);
        } finally {
            finished();

            if (running.get(key) === mine) {
                running.delete(key);
            }
        }
    }

    /**
     * Run fn while one connection of the pool holds the database's lock for this migrations table (the migrations run
     * on the pool's other connections). The lock waits for a run in another process to finish.
     */
    async #withDatabaseLock<R>(conn: Connection, fn: () => Promise<R>): Promise<R> {
        if (conn.stats()[0]?.max === 1) {
            throw new Error(
                `Migrations hold one connection of [${conn.name}] for their lock while they run on another, and its pool.max is 1: raise pool.max to 2 or more.`
            );
        }

        const dialect = conn.grammar.dialect;
        const name = `folio:migrations:${this.table}`;

        return conn.kysely.connection().execute(async (db) => {
            await takeLock(db, dialect, name);

            try {
                // a Kysely instance's pool has no size folio can read, so it's asked for the second connection instead
                if (!conn.stats().length) await this.#secondConnection(conn);

                return await fn();
            } finally {
                // a failed release means a broken connection, whose end releases the lock
                await releaseLock(db, dialect, name).catch(() => undefined);
            }
        });
    }

    /**
     * While the lock holds one connection, check that the pool gives a second, which the migrations run on: a pool of
     * one would otherwise wait for it without end, or fail with the pool's own timeout and no word of why.
     */
    async #secondConnection(conn: Connection): Promise<void> {
        const wait = lockTimeouts.secondConnection;
        let timer: ReturnType<typeof setTimeout> | undefined;

        // a wait cut short leaves the query in the pool's queue: it runs once the lock lets go of its connection
        const failure = await Promise.race([
            sql`select 1`.execute(conn.kysely).then(
                () => null,
                (error: unknown) => (error instanceof Error ? error.message : String(error))
            ),
            new Promise<string>((resolve) => (timer = setTimeout(() => resolve(`none came within ${wait} ms`), wait)))
        ]).finally(() => clearTimeout(timer));

        if (failure !== null) {
            throw new Error(
                `Migrations hold one connection of [${conn.name}] for their lock while they run on another, and its pool gave no second one (${failure}): if the pool's max is 1, raise it to 2 or more.`
            );
        }
    }

    /**
     * The highest batch number so far (0 before the first run).
     */
    async #lastBatch(): Promise<number> {
        const row = await getConnection(this.connectionName)
            .kysely.selectFrom(this.table)
            .select(sql<number | string | null>`max(batch)`.as("batch"))
            .executeTakeFirst();
        return Number(row?.batch ?? 0);
    }
}

/**
 * Take the database's lock called `name` on this connection, waiting while another session holds it: Postgres's
 * advisory lock (its key a hash of the name), MySQL's get_lock (the name hashed with the database's, since MySQL's
 * locks are server-wide), SQL Server's application lock.
 */
async function takeLock(db: AnyKysely, dialect: string, name: string): Promise<void> {
    if (dialect === "postgres") {
        await sql`select pg_advisory_lock(cast(${lockKey(name)} as bigint))`.execute(db);
        return;
    }

    if (dialect === "mysql") {
        const { rows } = await sql<{
            locked: number | null;
        }>`select get_lock(concat('folio:', sha1(concat(coalesce(database(), ''), ':', ${name}))), -1) as locked`.execute(db);

        if (Number(rows[0]?.locked) !== 1) {
            throw new Error(`Couldn't take the lock of ${name} on MySQL.`);
        }

        return;
    }

    const { rows } = await sql<{ result: number }>`
        declare @result int;
        exec @result = sp_getapplock @Resource = ${name}, @LockMode = 'Exclusive', @LockOwner = 'Session', @LockTimeout = -1;
        select @result as result`.execute(db);

    if (Number(rows[0]?.result) < 0) {
        throw new Error(`Couldn't take the lock of ${name} on SQL Server (sp_getapplock returned ${rows[0]?.result}).`);
    }
}

/**
 * Release the lock takeLock took.
 */
async function releaseLock(db: AnyKysely, dialect: string, name: string): Promise<void> {
    if (dialect === "postgres") {
        await sql`select pg_advisory_unlock(cast(${lockKey(name)} as bigint))`.execute(db);
    } else if (dialect === "mysql") {
        await sql`select release_lock(concat('folio:', sha1(concat(coalesce(database(), ''), ':', ${name}))))`.execute(db);
    } else {
        await sql`exec sp_releaseapplock @Resource = ${name}, @LockOwner = 'Session'`.execute(db);
    }
}

/**
 * A Postgres advisory lock key for a name: the first 8 bytes of its SHA-1, as a signed 64-bit integer's text.
 */
function lockKey(name: string): string {
    return createHash("sha1").update(name).digest().readBigInt64BE(0).toString();
}

/**
 * A migration file's module: its named up/down exports, or its default export.
 */
async function load(file: MigrationFile): Promise<MigrationModule> {
    const module = (await import(pathToFileURL(file.path).href)) as Partial<MigrationModule> & { default?: Partial<MigrationModule> };
    const migration = typeof module.default?.up === "function" ? module.default : module;
    if (typeof migration.up !== "function") throw new Error(`The migration ${file.name} exports no up().`);
    return migration as MigrationModule;
}

/**
 * The key migrations sort by: the timestamp a name starts with as plain digits (`2026_11_26_100000_…` and
 * `20261126100000-…` sort together), then the name.
 */
function order(name: string): string {
    const stamp = /^\d[\d_-]*/.exec(name)?.[0].replace(/\D/g, "") ?? "";
    return stamp.padEnd(14, "0");
}
