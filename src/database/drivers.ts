import { createRequire } from "node:module";
import { CompiledQuery, Kysely, MssqlDialect, MysqlDialect, PostgresDialect, SqliteDialect } from "kysely";
import { ConnectionTimeoutException } from "#src/errors";
import { NodeSqliteDatabase } from "#src/database/node-sqlite";
import { databaseText, finerThanMilliseconds, PreciseDate } from "#src/database/precise-date";

/*
 * Connections from settings: `addConnection({ driver: "postgres", url, pool: { max: 10 } })`. The package makes the
 * driver's pool itself (pg or mysql2, loaded when the connection is first used; tedious and tarn for SQL Server, loaded
 * when it's registered), so every connection has the same pool settings and the same guard: at most `max` connections
 * per process, a bounded wait for a free one, and an optional limit on how many may wait.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a connection's schema is the application's
type AnyKysely = Kysely<any>;

/** How many connections a process keeps, and how long it waits for one. */
export type PoolConfig = {
    /** The most connections open at once, per process (default 10). Across processes they add up: see the guide. */
    max?: number;
    /** Connections kept open even when idle (Postgres; default 0). */
    min?: number;
    /** How long an idle connection stays open, in ms (default 30 000). */
    idleTimeout?: number;
    /** How long a query waits for a free connection before failing, in ms (default 10 000; 0 waits forever). */
    acquireTimeout?: number;
    /** How many queries may wait for a connection at once before more fail straight away (default: no limit). */
    queueLimit?: number;
    /** Close a connection after it has been open this long, in ms (Postgres): spreads them over new servers. */
    maxLifetime?: number;
};

/** TLS to the database server: true, or the certificate settings. */
export type SslConfig = boolean | { rejectUnauthorized?: boolean; ca?: string | Buffer; cert?: string | Buffer; key?: string | Buffer };

/** Where a database server is, and how to reach it. */
type ServerConfig = {
    /** postgres://user:password@host:5432/database or mysql://… (the parts below override it). */
    url?: string;
    host?: string;
    port?: number;
    user?: string;
    password?: string;
    database?: string;
    ssl?: SslConfig;
    pool?: PoolConfig;
    /** The most a query may run before the server stops it, in ms (Postgres: any query; MySQL: selects). */
    statementTimeout?: number;
};

/** A read replica: where it differs from the main server (often only the url or host). */
export type ReplicaConfig = Omit<ServerConfig, "statementTimeout"> & { statementTimeout?: number };

/** A Postgres connection. */
export type PostgresConfig = ServerConfig & {
    driver: "postgres";
    /** The name the server shows for these connections (pg_stat_activity). */
    applicationName?: string;
    /** Read replicas: reads outside a transaction go to them in turn, writes to the main server. */
    read?: ReplicaConfig | readonly ReplicaConfig[];
};

/** A MySQL connection. */
export type MysqlConfig = ServerConfig & {
    driver: "mysql";
    /** The time zone the server's datetimes are read and written in (default "Z": UTC). */
    timezone?: string;
    /** Read replicas: reads outside a transaction go to them in turn, writes to the main server. */
    read?: ReplicaConfig | readonly ReplicaConfig[];
};

/** A SQL Server connection. */
export type MssqlConfig = ServerConfig & {
    driver: "mssql";
    /** Read replicas: reads outside a transaction go to them in turn, writes to the main server. */
    read?: ReplicaConfig | readonly ReplicaConfig[];
};

/** A SQLite database: one file (or ":memory:"), one connection. */
export type SqliteConfig = {
    driver: "sqlite";
    /** The database file, or ":memory:". */
    filename: string;
    /** How long a write waits for another process that holds the file, in milliseconds (default 5000). */
    busyTimeout?: number;
};

/** What addConnection() takes. */
export type ConnectionConfig = PostgresConfig | MysqlConfig | MssqlConfig | SqliteConfig;

/** How busy a connection's pool is. */
export type PoolStats = {
    /** The pool's limit. */
    max: number;
    /** Connections running a query or a transaction now. */
    inUse: number;
    /** Queries waiting for a free connection. */
    waiting: number;
    /** Connections open, busy or idle (when the driver reports it). */
    open: number | null;
};

const DEFAULTS = { max: 10, idleTimeout: 30_000, acquireTimeout: 10_000 };

/**
 * Counts the connections a pool hands out and bounds the wait for one: past `acquireTimeout` a query fails with
 * ConnectionTimeoutException, and past `queueLimit` waiting queries it fails at once, rather than piling up.
 */
export class PoolGuard {
    readonly name: string;
    readonly max: number;
    readonly acquireTimeout: number;
    readonly queueLimit: number;
    inUse = 0;
    waiting = 0;
    /** The open-connection count, once the driver's pool exists. */
    open: () => number | null = () => null;
    /** The pool's own counts, for a pool that keeps them itself (SQL Server's). */
    counts: (() => { inUse: number; waiting: number; open: number }) | null = null;
    /** The queries waiting for a connection now, each with the way to fail it. */
    #waiters = new Set<(err: Error) => void>();
    #closed = false;

    /**
     * A guard for the pool of connection `name`.
     */
    constructor(name: string, pool: PoolConfig = {}) {
        this.name = name;
        this.max = pool.max ?? DEFAULTS.max;
        this.acquireTimeout = pool.acquireTimeout ?? DEFAULTS.acquireTimeout;
        this.queueLimit = pool.queueLimit ?? 0;
    }

    /**
     * A connection from `get`, counted while it's out; its release() counts it back.
     */
    async acquire<T extends { release(...args: never[]): unknown }>(get: () => Promise<T>): Promise<T> {
        if (this.#closed) {
            throw this.closedError();
        }

        if (this.queueLimit > 0 && this.waiting >= this.queueLimit) throw this.queueFull(this.waiting);
        this.waiting++;
        const pending = get();
        let timer: ReturnType<typeof setTimeout> | undefined;
        let fail!: (err: Error) => void;
        // closing the connection fails the wait
        const closed = new Promise<never>((_, reject) => (fail = reject));
        this.#waiters.add(fail);
        let client: T;
        try {
            client = await Promise.race([
                pending,
                closed,
                ...(this.acquireTimeout > 0
                    ? [
                          new Promise<never>((_, reject) => {
                              timer = setTimeout(() => reject(this.timeout(this.waiting - 1)), this.acquireTimeout);
                          })
                      ]
                    : [])
            ]);
        } catch (err) {
            // the connection may still come: hand it straight back
            pending.then(
                (late) => late.release(),
                () => undefined
            );
            throw err;
        } finally {
            clearTimeout(timer);
            this.#waiters.delete(fail);
            this.waiting--;
        }
        this.inUse++;
        const release = client.release;
        let released = false;
        client.release = ((...args: never[]) => {
            if (!released) {
                released = true;
                this.inUse--;
            }
            client.release = release;
            return release.apply(client, args);
        }) as T["release"];
        return client;
    }

    /**
     * Fail the queries waiting for a connection, and every one after: the connection is being closed.
     */
    close(): void {
        this.#closed = true;

        for (const fail of this.#waiters) {
            fail(this.closedError());
        }

        this.#waiters.clear();
    }

    /**
     * Whether close() was called.
     */
    get closed(): boolean {
        return this.#closed;
    }

    /**
     * For a pool that queues its own waits (SQL Server's): `abort` runs if the connection closes while one waits. The
     * function returned forgets it, once the wait is over.
     */
    waitingInPool(abort: (err: Error) => void): () => void {
        this.#waiters.add(abort);

        return () => this.#waiters.delete(abort);
    }

    /**
     * The error for a query on a closed connection.
     */
    closedError(): Error {
        return new Error(`The connection [${this.name}] was closed.`);
    }

    /**
     * The pool's numbers now.
     */
    stats(): PoolStats {
        if (this.counts) return { max: this.max, ...this.counts() };
        return { max: this.max, inUse: this.inUse, waiting: this.waiting, open: this.open() };
    }

    /**
     * The error for a query that waited longer than acquireTimeout.
     */
    timeout(waiting: number): ConnectionTimeoutException {
        return new ConnectionTimeoutException(
            `Waited ${this.acquireTimeout} ms for a free connection to [${this.name}]: all ${this.max} are in use` +
                ` (${waiting} more waiting). Raise pool.max, or look for what holds them (long transactions).`
        );
    }

    /**
     * The error for a query past queueLimit.
     */
    queueFull(waiting: number): ConnectionTimeoutException {
        return new ConnectionTimeoutException(
            `${waiting} queries are already waiting for a connection to [${this.name}] (queueLimit ${this.queueLimit}, all ${this.max} in use).`
        );
    }
}

/**
 * A replica's settings: the main server's, with the replica's own over them. A replica given as a URL is its own
 * address, so the main server's host, port, database, user and password don't apply to it.
 */
function replicaConfig(config: ConnectionConfig, replica: ReplicaConfig): ServerConfig {
    const base: Record<string, unknown> = { ...config, read: undefined };

    if ((replica as { url?: string }).url) {
        for (const part of ["host", "port", "database", "user", "password", "url"]) {
            delete base[part];
        }
    }

    return { ...base, ...replica } as ServerConfig;
}

/** A Kysely instance made from settings, with the guards of its pools (the main one, then each replica's). */
export type Built = { kysely: AnyKysely; readers: AnyKysely[]; guards: PoolGuard[] };

/**
 * The Kysely instances (main and replicas) for a connection's settings.
 */
export function build(name: string, config: ConnectionConfig): Built {
    if (config.driver === "sqlite") {
        const guard = new PoolGuard(name, { max: 1, acquireTimeout: 0 });
        guard.open = () => 1;
        return { kysely: sqlite(config, guard), readers: [], guards: [guard] };
    }
    if (config.driver !== "postgres" && config.driver !== "mysql" && config.driver !== "mssql") {
        throw new Error(`Unknown database driver "${(config as { driver?: string }).driver}": use "postgres", "mysql", "mssql" or "sqlite".`);
    }
    const replicas = config.read === undefined ? [] : Array.isArray(config.read) ? config.read : [config.read as ReplicaConfig];
    const servers: ServerConfig[] = [config, ...replicas.map((replica) => replicaConfig(config, replica))];
    const guards = servers.map((server, i) => new PoolGuard(i ? `${name} replica ${i}` : name, server.pool));
    // each server's settings are whole already (a replica's are the main server's with its own over them)
    const make = (server: ServerConfig, guard: PoolGuard) =>
        config.driver === "postgres"
            ? postgres({ driver: config.driver, ...server } as PostgresConfig, guard)
            : config.driver === "mssql"
              ? mssql({ driver: config.driver, ...server } as MssqlConfig, guard)
              : mysql({ driver: config.driver, ...server } as MysqlConfig, guard);
    const [main, ...readers] = servers.map((server, i) => make(server, guards[i]!));
    return { kysely: main!, readers, guards };
}

/**
 * A driver package, loaded the first time a connection needs it, or an error saying what to install.
 */
async function load<T>(pkg: string, driver: string): Promise<T> {
    try {
        return (await import(pkg)) as T;
    } catch {
        throw new Error(`The ${driver} driver needs the ${pkg} package: npm install ${pkg}`);
    }
}

/** The part of pg's Pool the package uses. */
type PgPool = {
    connect(): Promise<PgClient>;
    on(event: "error", listener: (err: Error) => void): unknown;
    end(): Promise<void>;
    totalCount: number;
    options: object;
    Client?: never;
};

/** One of pg's pooled clients, as far as folio touches it. */
type PgClient = { release(err?: unknown): void; query(...args: unknown[]): unknown; on(event: "error", listener: (err: Error) => void): unknown };

/** pg's type parsers, as far as folio touches them. */
type PgTypes = { getTypeParser(oid: number, format?: string): (value: string) => unknown };

/** The clients whose query() already binds Dates as UTC text. */
const bindsUtcDates = new WeakSet<object>();

/**
 * Have a client bind a Date as its UTC instant in ISO text. pg writes a Date in the process's time zone, with its
 * offset: a `timestamp` column (no time zone) keeps that local wall time, and a date before 1900 picks up the zone's
 * old local-mean-time seconds.
 */
function bindUtcDates(client: PgClient): PgClient {
    if (bindsUtcDates.has(client)) {
        return client;
    }

    const query = client.query.bind(client);

    // The server may end a connection that's checked out (a restart, an idle timeout, pg_terminate_backend): pg reports
    // it as an "error" event, which with no listener ends the process. The query running on it fails instead.
    client.on("error", () => undefined);

    // a Date read finer than a millisecond goes back as the database's own text of it
    const bound = (value: unknown) => (value instanceof Date ? (databaseText(value) ?? value.toISOString()) : value);

    client.query = (text: unknown, values?: unknown, ...rest: unknown[]) => query(text, Array.isArray(values) ? values.map(bound) : values, ...rest);

    bindsUtcDates.add(client);

    return client;
}

/**
 * pg's parsers, with `timestamp` (no time zone) read as UTC, the zone folio writes it in, and `date` kept as its
 * `YYYY-MM-DD` text, so the date cast makes it that day's UTC midnight (pg would make it local midnight). A timestamp
 * finer than a millisecond keeps its text too (a PreciseDate), and JSON comes as text for the casts to parse.
 */
function utcTypes(types: PgTypes): PgTypes {
    const zoned = types.getTypeParser(1184) as (value: string) => Date;

    return {
        getTypeParser(oid: number, format?: string) {
            if (oid === 1114) {
                return (value: string) => precise(new Date(`${value.replace(" ", "T")}Z`), value);
            }

            if (oid === 1184) {
                return (value: string) => precise(zoned(value), value);
            }

            // date as its text, and json / jsonb as their text: the model's casts parse them, once, the same on every
            // database (pg would parse a JSON string "123" into "123", which the cast would then parse into 123)
            if (oid === 1082 || oid === 114 || oid === 3802) {
                return (value: string) => value;
            }

            return types.getTypeParser(oid, format);
        }
    };
}

/**
 * A Date read from text: a PreciseDate that keeps the text when the text is finer than a millisecond.
 */
function precise(date: Date, text: string): Date {
    return finerThanMilliseconds(text) && !Number.isNaN(date.getTime()) ? new PreciseDate(date.getTime(), text) : date;
}

/**
 * A Postgres Kysely: pg's Pool with the settings, behind the guard.
 */
function postgres(config: PostgresConfig, guard: PoolGuard): AnyKysely {
    return new Kysely({
        dialect: new PostgresDialect({
            pool: async () => {
                const pg = await load<{ default: { Pool: new (options: object) => PgPool; types: PgTypes } }>("pg", "postgres");
                const pool = new pg.default.Pool({
                    connectionString: config.url,
                    host: config.host,
                    port: config.port,
                    user: config.user,
                    password: config.password,
                    database: config.database,
                    ssl: config.ssl,
                    max: guard.max,
                    min: config.pool?.min ?? 0,
                    idleTimeoutMillis: config.pool?.idleTimeout ?? DEFAULTS.idleTimeout,
                    // longer than the guard's own wait, so the guard's clearer error is the one raised
                    connectionTimeoutMillis: guard.acquireTimeout ? guard.acquireTimeout + 1000 : 0,
                    maxLifetimeSeconds: config.pool?.maxLifetime ? Math.ceil(config.pool.maxLifetime / 1000) : 0,
                    application_name: config.applicationName,
                    statement_timeout: config.statementTimeout,
                    // the session in UTC, as folio stores times: now(), ::date and timestamptz output agree with it
                    options: "-c TimeZone=UTC",
                    types: utcTypes(pg.default.types)
                });
                guard.open = () => pool.totalCount;
                // an idle connection the server ends is an "error" event too: the pool drops it and opens another
                pool.on("error", () => undefined);
                // Client and options: what Kysely's query cancelling connects with
                return {
                    Client: pool.Client,
                    options: pool.options,
                    connect: () => guard.acquire(async () => bindUtcDates(await pool.connect())) as never,
                    end: () => pool.end()
                };
            }
        })
    });
}

/** The part of mysql2's pool the package uses. */
type MysqlPool = {
    getConnection(callback: (err: Error | null, connection: MysqlConnection) => void): void;
    end(callback: (err?: unknown) => void): void;
    _allConnections?: { length: number };
};

/** A result column, as mysql2's typeCast sees it. */
type MysqlField = { type: string; decimals: number; string(): string | null };

/** One of mysql2's pooled connections, as far as folio touches it. */
type MysqlConnection = { release(): void; query(sql: string, parameters: unknown, callback: MysqlCallback): unknown };

type MysqlCallback = (err: unknown, result?: unknown) => void;

/** The connections whose query() folio has already wrapped. */
const preparedConnections = new WeakSet<object>();

/**
 * A MySQL connection's query(), wrapped twice over:
 * - a Date read finer than a millisecond is bound as the database's own text of it.
 * - an insert reports how many rows met an existing row: MySQL says so only in the result's info text ("Records: 3
 *   Duplicates: 1  Warnings: 0"), and Kysely keeps just the counts. An insert has no changed rows of its own, so the
 *   duplicates take that place: insertOrIgnore() and upsert() read them as numChangedRows to count the rows they
 *   wrote the way the other databases do.
 */
function prepareMysqlConnection(connection: MysqlConnection): MysqlConnection {
    if (preparedConnections.has(connection)) {
        return connection;
    }

    const query = connection.query.bind(connection);
    const bound = (parameters: unknown) =>
        Array.isArray(parameters) ? parameters.map((value) => (value instanceof Date ? (databaseText(value) ?? value) : value)) : parameters;

    connection.query = (sql, parameters, callback) => {
        // a streamed query (cursor()) passes no callback
        if (typeof callback !== "function") {
            return query(sql, bound(parameters), callback);
        }

        return query(sql, bound(parameters), (err, result) => {
            const ok = result as { info?: unknown; changedRows?: number } | undefined;
            const duplicates = typeof ok?.info === "string" ? /Duplicates: (\d+)/.exec(ok.info) : null;

            if (duplicates) {
                ok!.changedRows = Number(duplicates[1]);
            }

            callback(err, result);
        });
    };

    preparedConnections.add(connection);

    return connection;
}

/**
 * A MySQL Kysely: mysql2's pool with the settings (UTC unless told otherwise), behind the guard.
 */
function mysql(config: MysqlConfig, guard: PoolGuard): AnyKysely {
    return new Kysely({
        dialect: new MysqlDialect({
            pool: async () => {
                const mysql2 = await load<{ createPool(options: object): MysqlPool }>("mysql2", "mysql");
                const ssl = config.ssl === true ? { rejectUnauthorized: true } : config.ssl || undefined;
                const pool = mysql2.createPool({
                    uri: config.url,
                    host: config.host,
                    port: config.port,
                    user: config.user,
                    password: config.password,
                    database: config.database,
                    ssl,
                    connectionLimit: guard.max,
                    idleTimeout: config.pool?.idleTimeout ?? DEFAULTS.idleTimeout,
                    connectTimeout: guard.acquireTimeout || undefined,
                    waitForConnections: true,
                    queueLimit: 0,
                    enableKeepAlive: true,
                    timezone: config.timezone ?? "Z",
                    // a DATE as its YYYY-MM-DD text: the date cast makes it that day's UTC midnight (mysql2 would
                    // make years 0 to 99 into 1900 to 1999)
                    dateStrings: ["DATE"],
                    // JSON as its text, as on the other databases: the model's casts parse it once
                    jsonStrings: true,
                    // a BIGINT past 2^53 as its exact text (as pg gives int8), a number below that
                    supportBigNumbers: true,
                    bigNumberStrings: false,
                    // a datetime(6) value finer than a millisecond keeps its text (a PreciseDate)
                    typeCast: (field: MysqlField, next: () => unknown) => {
                        if ((field.type !== "DATETIME" && field.type !== "TIMESTAMP") || field.decimals <= 3 || (config.timezone ?? "Z") !== "Z") {
                            return next();
                        }

                        const text = field.string();

                        if (text === null || text.startsWith("0000")) {
                            return text;
                        }

                        return precise(new Date(`${text.replace(" ", "T")}Z`), text);
                    }
                });
                guard.open = () => pool._allConnections?.length ?? null;
                return {
                    getConnection: (callback: (err: unknown, connection?: unknown) => void) => {
                        guard
                            .acquire(
                                () =>
                                    new Promise<MysqlConnection>((resolve, reject) =>
                                        pool.getConnection((err, c) => (err ? reject(err) : resolve(prepareMysqlConnection(c))))
                                    )
                            )
                            .then(
                                (connection) => callback(null, connection),
                                (err) => callback(err)
                            );
                    },
                    end: (callback: (err?: unknown) => void) => pool.end(callback)
                } as never;
            },
            onCreateConnection: async (connection) => {
                // the session in the zone Dates are written in (UTC unless told otherwise), so now() and timestamp
                // columns agree with the values folio writes
                const zone = sessionZone(config.timezone ?? "Z");

                if (zone) {
                    await connection.executeQuery(CompiledQuery.raw(`set session time_zone = '${zone}'`));
                }

                // a time written into a column with fewer fractional digits is cut, not rounded: 23:59:59.6 into a
                // datetime stays on its day instead of becoming the next one (comparisons keep the exact time)
                await connection.executeQuery(
                    CompiledQuery.raw("set session sql_mode = concat_ws(',', nullif(@@sql_mode, ''), 'TIME_TRUNCATE_FRACTIONAL')")
                );

                if (config.statementTimeout) {
                    await connection.executeQuery(CompiledQuery.raw(`set session max_execution_time = ${Math.floor(config.statementTimeout)}`));
                }
            }
        })
    });
}

/**
 * MySQL's session time_zone for mysql2's timezone setting: `+00:00` for "Z", the offset itself, nothing for "local".
 */
function sessionZone(timezone: string): string | null {
    if (timezone === "Z") {
        return "+00:00";
    }

    return /^[+-]\d{2}:\d{2}$/.test(timezone) ? timezone : null;
}

/** tarn's pool, as far as the package uses it. */
type TarnPool = {
    /** A pending wait for a resource: abort() rejects it, and tarn drops it from its queue. */
    acquire(): { promise: Promise<unknown>; abort?(): void };
    release(resource: unknown): boolean;
    numUsed(): number;
    numFree(): number;
    numPendingAcquires(): number;
};
type TarnModule = { Pool: new (options: object) => TarnPool; TimeoutError: new () => Error };
type TediousModule = {
    Connection: new (config: object) => unknown;
    Request: new (...args: never[]) => TediousRequest;
    TYPES: Record<string, unknown>;
};

/** tedious's Request, as far as folio touches it. */
type TediousRequest = {
    emit(event: string | symbol, ...args: unknown[]): boolean;
    addParameter(name: string, type: unknown, value?: unknown, options?: Readonly<{ length?: number }> | null): void;
};

/** One column of a row, as tedious gives it. */
type TediousColumn = { value: unknown; metadata?: { type?: { name?: string } } };

/**
 * tedious's DateTimeOffset, sent with offset 0. tedious sends a Date's UTC time with the process's offset, and SQL
 * Server keeps the local wall time (UTC plus that offset) when the value goes into a datetime2 column.
 */
function utcDateTimeOffset<T extends { writeValue(buffer: unknown, parameter: { value: unknown }, options?: unknown): unknown }>(type: T): T {
    return {
        ...type,
        writeValue(buffer: unknown, parameter: { value: unknown }, options?: unknown) {
            const value = parameter.value;

            if (!(value instanceof Date)) {
                return type.writeValue(buffer, parameter, options);
            }

            const utc = new Date(value.getTime()) as Date & { nanosecondDelta?: number };
            utc.getTimezoneOffset = () => 0;

            // tedious reads the time past the millisecond into nanosecondsDelta, and writes it from nanosecondDelta
            const nanos = value as Date & { nanosecondDelta?: number; nanosecondsDelta?: number };
            utc.nanosecondDelta = nanos.nanosecondDelta ?? nanos.nanosecondsDelta;

            return type.writeValue(buffer, { ...parameter, value: utc }, options);
        }
    };
}

/**
 * A SQL Server time of day as the other databases give it: `HH:MM:SS`, then its fraction of a second when it has one,
 * without trailing zeros (`13:45:30.5`). tedious reads a time into a Date on 1 January 1970 (UTC), with the part past
 * the millisecond in nanosecondsDelta, in seconds.
 */
function timeOfDay(value: Date & { nanosecondsDelta?: number }): string {
    // the time in SQL Server's own unit, a tenth of a microsecond
    const ticks = value.getTime() * 10_000 + Math.round((value.nanosecondsDelta ?? 0) * 1e7);
    const seconds = Math.floor(ticks / 1e7);
    const fraction = ticks % 1e7;
    const pad = (n: number) => String(n).padStart(2, "0");
    const clock = `${pad(Math.floor(seconds / 3600))}:${pad(Math.floor(seconds / 60) % 60)}:${pad(seconds % 60)}`;

    if (fraction === 0) {
        return clock;
    }

    return `${clock}.${String(fraction).padStart(7, "0").replace(/0+$/, "")}`;
}

/**
 * tedious's Request with values read and sent as on the other databases:
 *
 * - uniqueidentifier values in lower case. SQL Server gives them in capitals, so a key folio made in lower case (a
 *   uuid) wouldn't equal the one read back, and a relation matched in memory would find nothing.
 * - a time as `HH:MM:SS` text, with its fraction of a second when it has one, where tedious gives a Date.
 * - a number past the safe integers sent as a float: it is a double, and tedious would send a whole one as a bigint,
 *   which refuses anything from 2^63 on (1e20, Number.MAX_VALUE).
 * - an empty Buffer sent as varbinary(1): tedious would send it with a length of 0, which SQL Server refuses.
 */
function sqlServerRequest(Request: TediousModule["Request"], types: TediousModule["TYPES"]): TediousModule["Request"] {
    return class extends Request {
        /**
         * Pass each event on, a row's uniqueidentifier and time values first made as the other databases give them.
         */
        override emit(event: string | symbol, ...args: unknown[]): boolean {
            if (event === "row" && Array.isArray(args[0])) {
                for (const column of args[0] as TediousColumn[]) {
                    const type = column.metadata?.type?.name;

                    if (type === "UniqueIdentifier" && typeof column.value === "string") {
                        column.value = column.value.toLowerCase();
                    }

                    if (type === "Time" && column.value instanceof Date) {
                        column.value = timeOfDay(column.value);
                    }
                }
            }

            return super.emit(event, ...args);
        }

        /**
         * Add a parameter, a number past the safe integers as a float and an empty Buffer with a length of 1.
         */
        override addParameter(name: string, type: unknown, value?: unknown, options?: Readonly<{ length?: number }> | null): void {
            if (type === types.BigInt && typeof value === "number" && !Number.isSafeInteger(value)) {
                super.addParameter(name, types.Float, value, options);

                return;
            }

            if (Buffer.isBuffer(value) && value.length === 0 && options?.length === undefined) {
                super.addParameter(name, type, value, { ...options, length: 1 });

                return;
            }

            super.addParameter(name, type, value, options);
        }
    } as never;
}

/**
 * A SQL Server Kysely: tedious connections in a tarn pool, behind the guard's limits. tedious and tarn load now, since
 * the dialect takes them when it's made. Dates go out as datetimeoffset, keeping their milliseconds and their instant.
 */
function mssql(config: MssqlConfig, guard: PoolGuard): AnyKysely {
    const required = createRequire(import.meta.url);
    const need = <T>(pkg: string): T => {
        try {
            return required(pkg) as T;
        } catch {
            throw new Error(`The mssql driver needs the ${pkg} package: npm install ${pkg}`);
        }
    };
    const tedious = need<TediousModule>("tedious");
    const tarn = need<TarnModule>("tarn");
    const url = config.url ? new URL(config.url) : null;
    const ssl = config.ssl;
    // tarn's pool with the guard's queue limit and timeout error; the guard reads its counts
    class GuardedPool extends tarn.Pool {
        constructor(options: object) {
            super(options);
            guard.counts = () => ({ inUse: this.numUsed(), waiting: this.numPendingAcquires(), open: this.numUsed() + this.numFree() });
        }
        override acquire() {
            if (guard.closed) {
                return { promise: Promise.reject(guard.closedError()) };
            }

            const waiting = this.numPendingAcquires();
            if (guard.queueLimit > 0 && waiting >= guard.queueLimit) return { promise: Promise.reject(guard.queueFull(waiting)) };
            const operation = super.acquire();
            // closing the connection fails the wait, as the guard fails its own
            const forget = guard.waitingInPool(() => operation.abort?.());
            operation.promise = operation.promise.then(
                (resource: unknown) => {
                    forget();
                    return resource;
                },
                (err: unknown) => {
                    forget();

                    if (guard.closed) {
                        throw guard.closedError();
                    }

                    throw err instanceof tarn.TimeoutError ? guard.timeout(this.numPendingAcquires()) : err;
                }
            );
            return operation;
        }
    }
    return new Kysely({
        dialect: new MssqlDialect({
            tarn: {
                ...tarn,
                Pool: GuardedPool,
                options: {
                    min: config.pool?.min ?? 0,
                    max: guard.max,
                    idleTimeoutMillis: config.pool?.idleTimeout ?? DEFAULTS.idleTimeout,
                    acquireTimeoutMillis: guard.acquireTimeout || 2 ** 31 - 1,
                    // a failed connect (a wrong password, an unknown database) fails the query with its own error,
                    // not a wait for a free connection
                    propagateCreateError: true
                }
            } as never,
            tedious: {
                ...tedious,
                Request: sqlServerRequest(tedious.Request, tedious.TYPES),
                TYPES: { ...tedious.TYPES, DateTime: utcDateTimeOffset(tedious.TYPES.DateTimeOffset as never) },
                connectionFactory: () =>
                    new tedious.Connection({
                        // an IPv6 host comes in brackets in a URL: tedious takes it without them
                        server: config.host ?? (url?.hostname ? url.hostname.replace(/^\[(.*)\]$/, "$1") : "localhost"),
                        authentication: {
                            type: "default",
                            options: {
                                userName: config.user ?? (url ? decodeURIComponent(url.username) : undefined),
                                password: config.password ?? (url ? decodeURIComponent(url.password) : undefined)
                            }
                        },
                        options: {
                            port: config.port ?? (url?.port ? Number(url.port) : 1433),
                            database: config.database ?? (url?.pathname.slice(1) ? decodeURIComponent(url.pathname.slice(1)) : undefined),
                            encrypt: ssl !== false,
                            trustServerCertificate: typeof ssl === "object" && ssl.rejectUnauthorized === false,
                            ...(typeof ssl === "object" && ssl.ca ? { cryptoCredentialsDetails: { ca: ssl.ca } } : {}),
                            useUTC: true,
                            requestTimeout: config.statementTimeout ?? 0
                        }
                    }) as never
            } as never
        })
    });
}

/**
 * A SQLite Kysely over node:sqlite (loaded when first used).
 */
function sqlite(config: SqliteConfig, guard: PoolGuard): AnyKysely {
    return new Kysely({
        dialect: new SqliteDialect({
            database: async () => {
                // a connection closed before its first query stays closed: it never opens the file afterwards
                if (guard.closed) {
                    throw guard.closedError();
                }

                const { DatabaseSync } = await import("node:sqlite");
                const database = new DatabaseSync(config.filename);

                // a write waits up to 5 seconds for another process holding the file, instead of failing at once
                database.exec(`pragma busy_timeout = ${Math.floor(config.busyTimeout ?? 5000)}`);

                // SQLite's lower() and upper() fold only ASCII letters: these fold every letter, as SQLite with ICU
                // does, so a whereLike that ignores case matches "Ärger" for "är%"
                for (const [name, fold] of [
                    ["lower", (text: string) => text.toLowerCase()],
                    ["upper", (text: string) => text.toUpperCase()]
                ] as const) {
                    database.function(name, { deterministic: true }, (value: unknown) => (typeof value === "string" ? fold(value) : value) as never);
                }

                return new NodeSqliteDatabase(database);
            }
        })
    });
}
