import { AsyncLocalStorage } from "node:async_hooks";
import { sql, type ControlledTransaction, type Kysely } from "kysely";
import { build, PoolGuard, type ConnectionConfig, type PoolStats } from "#src/database/drivers";
import { Grammar } from "#src/database/grammar";
import type { Database } from "#src/types";

/*
 * Connections and transactions. A connection is made from settings (addConnection({ driver: "postgres", url })), with
 * its pool and its read replicas. The current transaction of each connection is carried through every await by
 * AsyncLocalStorage, so a model query made anywhere inside transaction(fn) runs in it, and nothing passes a transaction
 * object around.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a connection's schema is the application's
type AnyKysely = Kysely<any>;

export class Connection {
    readonly name: string;
    readonly kysely: AnyKysely;
    readonly grammar: Grammar;
    /** The read replicas' query builders (none: reads go to the main server too). */
    readonly readers: readonly AnyKysely[];
    #guards: readonly PoolGuard[];
    #next = 0;
    /** The cursors streaming on this connection now: closing it ends them, since each holds a pooled connection. */
    readonly streams = new Set<{ return?(): unknown }>();

    /**
     * A named connection over a query builder (and its replicas' and pools' guards, when made from settings).
     */
    constructor(name: string, kysely: AnyKysely, readers: readonly AnyKysely[] = [], guards: readonly PoolGuard[] = []) {
        this.name = name;
        this.kysely = kysely;
        this.readers = readers;
        this.#guards = guards;
        this.grammar = Grammar.for(kysely.getExecutor().adapter);
    }

    /**
     * Where a query runs now: the current transaction, or the main server.
     */
    current(): AnyKysely {
        return currentScope(this.name)?.trx ?? this.kysely;
    }

    /**
     * Where a read runs now: the current transaction, or the next read replica in turn, or the main server.
     */
    reader(): AnyKysely {
        const trx = currentScope(this.name)?.trx;
        if (trx) return trx;
        if (!this.readers.length) return this.kysely;
        return this.readers[this.#next++ % this.readers.length]!;
    }

    /**
     * How busy the pools are: the main server's, then each replica's (empty for a connection made from a query builder).
     */
    stats(): PoolStats[] {
        return this.#guards.map((guard) => guard.stats());
    }

    /**
     * Whether the database answers, for a health check: true when the main server and every read replica run
     * `select 1`, false when one of them can't (it's down, can't be reached, or the connection is closed). Each runs on
     * a connection of its own pool, never in the current transaction, so a transaction that failed doesn't make a
     * working server look down.
     */
    async ping(): Promise<boolean> {
        try {
            await Promise.all([this.kysely, ...this.readers].map((kysely) => sql`select 1`.execute(kysely)));

            return true;
        } catch {
            return false;
        }
    }

    /**
     * Close the pools: the main server's and the replicas'.
     */
    async close(): Promise<void> {
        // queries waiting for a connection fail now instead of waiting for ever, and open cursors end so their
        // connections can close
        for (const guard of this.#guards) {
            guard.close();
        }

        await Promise.all([...this.streams].map(async (stream) => await stream.return?.()));
        await Promise.all([this.kysely, ...this.readers].map((kysely) => kysely.destroy()));
    }
}

const connections = new Map<string, Connection>();
let defaultName = "default";

/**
 * Register a connection ("default" unless named): `addConnection({ driver: "postgres", url: process.env.DATABASE_URL,
 * pool: { max: 10 } })`. A Kysely instance made elsewhere works too. Registering a name again replaces it, and the
 * connection it replaced stays open, since code may still hold it (to put it back later): close() it to end its pool.
 */
export function addConnection(config: ConnectionConfig | Kysely<Database> | AnyKysely, name = "default"): Connection {
    const made =
        config && typeof (config as AnyKysely).getExecutor === "function"
            ? new Connection(name, config as AnyKysely)
            : (() => {
                  const built = build(name, config as ConnectionConfig);
                  return new Connection(name, built.kysely, built.readers, built.guards);
              })();
    return registerConnection(made);
}

/**
 * Register a connection made by hand (a Connection with replicas of its own); addConnection() is the usual way.
 */
export function registerConnection(made: Connection): Connection {
    connections.set(made.name, made);

    return made;
}

/**
 * Make another registered connection the default one.
 */
export function setDefaultConnection(name: string): void {
    defaultName = name;
}

/**
 * The name of the default connection.
 */
export function getDefaultConnection(): string {
    return defaultName;
}

/**
 * A registered connection (the default one without a name), or a loud error naming what's missing.
 */
export function connection(name?: string | null): Connection {
    const found = connections.get(name ?? defaultName);
    if (!found) {
        throw new Error(
            `Database connection [${name ?? defaultName}] not configured. Call addConnection({ driver: "postgres", url: … }${name && name !== "default" ? `, ${JSON.stringify(name)}` : ""}) first.`
        );
    }
    return found;
}

/**
 * The Kysely to query directly: the current transaction's when inside transaction(), otherwise the connection's. Call it
 * at the point of use; a kept reference can run a query outside the transaction it was meant for.
 */
export function db(name?: string): Kysely<Database> {
    return connection(name).current() as Kysely<Database>;
}

/**
 * Close every connection's Kysely instance and forget them all (tests' teardown, graceful shutdown).
 */
export async function closeConnections(): Promise<void> {
    const all = [...connections.values()];
    connections.clear();
    await Promise.all(all.map((c) => c.close()));
}

/** One transaction or savepoint of one connection. */
type Scope = {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- savepoint names are tracked here, not in types
    trx: ControlledTransaction<any, any>;
    /** Callbacks for after the outermost commit; a savepoint hands its own to its parent once released. */
    afterCommit: (() => unknown)[];
    /**
     * The outermost transaction's own state: how many savepoints it named, and the error the database ended the whole
     * transaction with, if it did (a MySQL deadlock, SQL Server's XACT_ABORT).
     */
    root: { savepoints: number; aborted: { error: unknown } | null };
    depth: number;
    /** The last nested transaction started in this one: the next one waits for it (one connection runs one at a time). */
    children: Promise<void>;
};

const scopes = new AsyncLocalStorage<ReadonlyMap<string, Scope | null>>();

/**
 * The current transaction of a connection, if any.
 */
function currentScope(name: string): Scope | null {
    return scopes.getStore()?.get(name) ?? null;
}

/**
 * Run fn with `scope` as the connection's current transaction (null: outside any).
 */
function runIn<R>(name: string, scope: Scope | null, fn: () => R): R {
    const next = new Map(scopes.getStore() ?? []);
    next.set(name, scope);
    return scopes.run(next, fn);
}

export type TransactionOptions = {
    /** How many times to run fn when the database reports a deadlock or a serialization failure (default 1). */
    attempts?: number;
    /** The connection (default: the default one). */
    connection?: string;
};

/**
 * Run fn in a transaction: committed when it resolves, rolled back when it throws. Inside
 * another transaction it is a savepoint, so a failure rolls back only fn's work. Every query fn makes, through a model or
 * db(), joins it. With `attempts`, a deadlock or serialization failure runs fn again in a new transaction.
 */
export async function transaction<R>(fn: () => R | PromiseLike<R>, options: TransactionOptions = {}): Promise<R> {
    const conn = connection(options.connection);
    const outer = currentScope(conn.name);
    if (outer) return savepoint(conn.name, outer, fn);

    const attempts = Math.max(1, options.attempts ?? 1);
    for (let attempt = 1; ; attempt++) {
        const trx = await conn.kysely.startTransaction().execute();
        const scope: Scope = { trx, afterCommit: [], root: { savepoints: 0, aborted: null }, depth: 1, children: Promise.resolve() };
        let committed = false;

        try {
            const result = await runIn(conn.name, scope, async () => await fn());

            // the database ended the transaction inside fn, which went on: none of it may count as committed
            if (scope.root.aborted) {
                throw scope.root.aborted.error;
            }

            await trx.commit().execute();
            committed = true;

            // every callback runs, even after one throws; the error says the data is committed
            const failures: unknown[] = [];

            await runIn(conn.name, null, async () => {
                for (const callback of scope.afterCommit) {
                    try {
                        await callback();
                    } catch (err) {
                        failures.push(err);
                    }
                }
            });

            if (failures.length) {
                const messages = failures.map((err) => (err instanceof Error ? err.message : String(err))).join("; ");

                throw new AggregateError(
                    failures,
                    `The transaction committed, but ${failures.length} of its afterCommit callbacks threw: ${messages}`
                );
            }

            return result;
        } catch (thrown) {
            // what fn threw after the database ended the transaction is about that; the reason is the first error
            const err = scope.root.aborted ? scope.root.aborted.error : thrown;

            if (!committed) {
                await trx
                    .rollback()
                    .execute()
                    .catch(() => undefined);

                if (attempt < attempts && isConcurrencyError(err)) {
                    continue;
                }
            }

            throw err;
        }
    }
}

/**
 * fn as a savepoint of the transaction it runs in.
 */
async function savepoint<R>(name: string, outer: Scope, fn: () => R | PromiseLike<R>): Promise<R> {
    // Savepoints are a stack on one connection: nested transactions started together (under Promise.all) run one after
    // another, in the order they started, so each one's rollback undoes only its own work.
    const before = outer.children;
    let finished!: () => void;
    outer.children = new Promise<void>((resolve) => (finished = resolve));

    await before;

    try {
        return await savepointNow(name, outer, fn);
    } finally {
        finished();
    }
}

/**
 * fn as a savepoint, once the savepoints started before it are done.
 */
async function savepointNow<R>(name: string, outer: Scope, fn: () => R | PromiseLike<R>): Promise<R> {
    if (outer.root.aborted) {
        throw outer.root.aborted.error;
    }

    const point = `sp_${++outer.root.savepoints}`;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- savepoint names are dynamic
    const trx = await (outer.trx as any).savepoint(point).execute();
    const scope: Scope = { trx: outer.trx, afterCommit: [], root: outer.root, depth: outer.depth + 1, children: Promise.resolve() };
    // SQL Server can't release a savepoint; it ends with the transaction
    const release = connection(name).grammar.dialect === "mssql" ? async () => undefined : () => trx.releaseSavepoint(point).execute();

    try {
        const result = await runIn(name, scope, async () => await fn());
        await release();
        outer.afterCommit.push(...scope.afterCommit);

        return result;
    } catch (err) {
        try {
            // SQL Server says so itself: xact_state() is 1 while the transaction can go on
            if (connection(name).grammar.dialect === "mssql" && !(await transactionLives(outer))) {
                throw err;
            }

            await trx.rollbackToSavepoint(point).execute();
            await release();
        } catch {
            // The savepoint is gone: the database ended the whole transaction on this error (a MySQL deadlock, SQL
            // Server's XACT_ABORT). The transaction is rolled back here too, so nothing after this runs in it and
            // autocommits, and the outer transaction() reports this error (and runs again on a deadlock).
            outer.root.aborted ??= { error: err };

            await outer.trx
                .rollback()
                .execute()
                .catch(() => undefined);
        }

        throw err;
    }
}

/**
 * Whether SQL Server's transaction can still go on after an error: xact_state() is 1 (0 when the server already rolled
 * it back, -1 when it can only be rolled back).
 */
async function transactionLives(scope: Scope): Promise<boolean> {
    try {
        const result = await sql<{ state: number }>`select xact_state() as state`.execute(scope.trx);

        return Number(result.rows[0]?.state) === 1;
    } catch {
        return false;
    }
}

/**
 * Run callback once the outermost transaction of the connection commits (never if it rolls back); the commit waits for
 * it. Outside a transaction it runs right away.
 */
export async function afterCommit(callback: () => unknown, connectionName?: string): Promise<void> {
    const scope = currentScope(connection(connectionName).name);
    if (!scope) {
        await callback();
        return;
    }
    scope.afterCommit.push(callback);
}

/**
 * Run fn outside the current transaction of the connection, on its own connection, committing as it goes: for the rare
 * write that must stay even if the transaction around it rolls back.
 */
export function outsideTransaction<R>(fn: () => R | PromiseLike<R>, connectionName?: string): Promise<R> {
    const conn = connection(connectionName);

    // SQLite has one connection, and the transaction holds it: the work would wait for it for ever
    if (conn.grammar.dialect === "sqlite" && currentScope(conn.name)) {
        return Promise.reject(
            new Error(
                "outsideTransaction() needs a second connection, and SQLite has one, which the transaction holds. Run the work after the transaction."
            )
        );
    }

    return runIn(conn.name, null, async () => await fn());
}

/**
 * How deep the current transaction of the connection is nested: 0 outside one, 1 in a transaction, 2+ in savepoints.
 */
export function transactionLevel(connectionName?: string): number {
    return currentScope(connection(connectionName).name)?.depth ?? 0;
}

/**
 * Whether the database refused the transaction because of other transactions: a
 * deadlock, a serialization failure, a lock wait timeout, a busy SQLite database.
 */
export function isConcurrencyError(err: unknown): boolean {
    const e = err as { code?: unknown; errno?: unknown; message?: unknown } | null;
    if (!e) return false;
    if (e.code === "40001" || e.code === "40P01") return true;
    if (e.errno === 1213 || e.errno === 1205) return true;
    if (e.code === "SQLITE_BUSY" || e.code === "ER_LOCK_DEADLOCK" || e.code === "ER_LOCK_WAIT_TIMEOUT") return true;
    const message = typeof e.message === "string" ? e.message : "";
    return /deadlock|serialization failure|try restarting transaction|database is locked|could not serialize access/i.test(message);
}
