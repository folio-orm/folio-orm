# Connections

A connection tells folio-orm where your database is and how many connections your application may open to it. You
register a connection with `addConnection()` when your application starts, before the first query runs:

::: code-group

```ts [Postgres]
import { addConnection } from "folio-orm";

addConnection({
    driver: "postgres",
    url: process.env.DATABASE_URL, // postgres://user:password@host:5432/database
    pool: { max: 10 }
});
```

```ts [MySQL]
import { addConnection } from "folio-orm";

addConnection({
    driver: "mysql",
    url: process.env.DATABASE_URL, // mysql://user:password@host:3306/database
    pool: { max: 10 }
});
```

```ts [SQL Server]
import { addConnection } from "folio-orm";

addConnection({
    driver: "mssql",
    url: process.env.DATABASE_URL, // mssql://user:password@host:1433/database
    pool: { max: 10 }
});
```

```ts [SQLite]
import { addConnection } from "folio-orm";

addConnection({ driver: "sqlite", filename: "app.db" }); // or ":memory:"
```

:::

You install the driver for your database next to folio-orm. Postgres uses `pg`, MySQL uses `mysql2`, and SQL Server
uses `tedious` with its pool, `tarn`:

```bash
npm install pg # Postgres
npm install mysql2 # MySQL
npm install tedious tarn # SQL Server
```

SQLite uses Node's built-in `node:sqlite` and needs nothing more. folio-orm loads the driver when the first query runs,
so an application that uses one database only installs that database's driver.

## Settings

`addConnection()` takes the settings below. You may give the server's address as one `url`, in parts, or both. When you
give both, the parts override the matching pieces of the URL.

| Setting                                        | Description                                                                              |
| ---------------------------------------------- | ---------------------------------------------------------------------------------------- |
| `driver`                                       | `"postgres"`, `"mysql"`, `"mssql"` or `"sqlite"`.                                        |
| `url`                                          | The whole address.                                                                       |
| `host`, `port`, `user`, `password`, `database` | The address in parts.                                                                    |
| `ssl`                                          | `true`, or `{ ca, cert, key, rejectUnauthorized }`. See [TLS](#tls).                     |
| `pool`                                         | How many connections, and how long to wait for one. See [the pool](#the-pool).           |
| `statementTimeout`                             | The longest a query may run, in ms. See [below](#a-limit-on-each-query).                 |
| `read`                                         | Read replicas. See [read replicas](#read-replicas).                                      |
| `applicationName`                              | Postgres only. The name the server shows for these connections.                          |
| `timezone`                                     | MySQL only. The zone datetimes are read and written in. Defaults to `"Z"`, which is UTC. |
| `filename`                                     | SQLite only. The database file.                                                          |

## Using Several Connections

`addConnection()` takes the connection's name as its second argument. When you leave the name out, it is `"default"`.
If you would like a model to use another connection, set its static `connection` property to that connection's name:

```ts
import { Model, addConnection, column } from "folio-orm";

addConnection({ driver: "postgres", url: process.env.DATABASE_URL });
addConnection({ driver: "postgres", url: process.env.REPORTING_URL }, "reporting");

export class Report extends Model.define("reports", {
    id: column.id()
    // ...
}) {
    static override connection = "reporting";
}
```

A transaction takes the connection's name as its `connection` option:

```ts
import { transaction } from "folio-orm";

await transaction(
    async () => {
        // ...
    },
    { connection: "reporting" }
);
```

To make another connection the default, pass its name to `setDefaultConnection`:

```ts
import { setDefaultConnection } from "folio-orm";

setDefaultConnection("reporting");
```

## The Pool

A query borrows a connection from the pool and gives it back when it's done. A transaction keeps its connection until
it commits or rolls back. The `pool` setting decides how many connections there are and how long a query waits for one:

```ts
addConnection({
    driver: "postgres",
    url: process.env.DATABASE_URL,
    pool: { max: 10, acquireTimeout: 10_000 }
});
```

The pool accepts these settings:

| `pool.`          | Default   | Description                                                                      |
| ---------------- | --------- | -------------------------------------------------------------------------------- |
| `max`            | 10        | The most connections open at once, per process.                                  |
| `min`            | 0         | Connections kept open even when idle. Postgres only.                             |
| `idleTimeout`    | 30,000 ms | How long an unused connection stays open.                                        |
| `acquireTimeout` | 10,000 ms | How long a query waits for a free connection before it fails. `0` waits forever. |
| `queueLimit`     | none      | How many queries may wait at once. Past it, the next query fails straight away.  |
| `maxLifetime`    | none      | Close a connection once it has been open this long, in ms. Postgres only.        |

### How Many Connections Your App Opens

The pool's `max` applies to each process, and Node applications often run several. Each process has a pool of its own,
so four cluster or PM2 workers with `max: 10` can open up to 40 connections. Three containers running those workers can
open 120.

The database server has a limit of its own. Postgres allows 100 connections by default, through its `max_connections`
setting, and MySQL allows 151. Both keep a few of them for administrators, and migrations, consoles and other
applications take some too. To size your pool, multiply the number of processes by `max`, add each replica's pool, and
keep the result under the server's limit with room to spare.

A larger pool won't make your queries faster. A database does its best work with a modest number of busy connections,
around twice its number of CPU cores. Past that point, queries wait inside the database instead of in your application,
and everything slows down together.

Serverless functions, such as Lambda, Vercel, or Cloud Run with many instances, start a pool in every instance. Give
them `max: 1` or `2`, and put a connection pooler in front of the database, such as PgBouncer in transaction mode, RDS
Proxy, or your host's pooler.

### When Every Connection Is Busy

When every connection is in use, a query waits for one to come free. If none does within `acquireTimeout`, which is 10
seconds by default, the query fails with a `ConnectionTimeoutException`. Its message says how many connections are in
use and how many queries are waiting. Failing after a bounded wait keeps a spike in traffic from piling up into requests
that hang until the server falls over.

If you set `queueLimit`, a query that arrives when that many queries are already waiting fails at once.

You may catch the exception in your error handler and answer with a 503:

```ts
import { ConnectionTimeoutException } from "folio-orm";

app.use((err, req, res, next) => {
    if (err instanceof ConnectionTimeoutException) return res.status(503).json({ message: "Busy, try again shortly" });
    next(err);
});
```

When this happens, look first for code that holds a connection for a long time. A transaction that waits on an HTTP
call or a slow job keeps its connection for the whole wait. Keep your transactions short, and make outside calls before
or after them.

### A Limit on Each Query

The `statementTimeout` setting stops a query that runs longer than the given number of milliseconds. On Postgres it
applies to every statement, and on MySQL it applies to selects through `max_execution_time`. A runaway query then frees
its connection instead of holding on to it:

```ts
addConnection({ driver: "postgres", url: process.env.DATABASE_URL, statementTimeout: 30_000 });
```

### Watching the Pool

If you would like to see how busy the pools are, call `stats()` on the connection. It lists the numbers for each pool,
the main server's first and then each replica's:

```ts
import { connection } from "folio-orm";

connection().stats();
// [{ max: 10, inUse: 3, waiting: 0, open: 5 }]
```

When `inUse` stays near `max`, or `waiting` stays above 0 for long, the pool is the bottleneck. Look for long
transactions before you raise `max`. You may expose these numbers on a health or metrics endpoint to watch them over
time.

### Checking the Database Answers

A health check usually needs to know whether the database answers at all. The `ping()` method runs `select 1` on the
main server and on every replica, and returns `true` when all of them answer:

```ts
import { connection } from "folio-orm";

app.get("/health", async () => {
    const database = await connection().ping();

    return { database: database ? "up" : "down" };
});
```

`ping()` returns `false` instead of throwing when a server is down, can't be reached, or the connection has been closed.
It takes a connection from each pool, even inside a transaction, so a transaction that failed doesn't make a working
server look down. A server that can't be reached makes `ping()` wait as long as the pool's `acquireTimeout` allows.

### Shutting Down

`closeConnections()` closes every pool. Call it when the process stops, after your server has stopped taking requests:

```ts
import { closeConnections } from "folio-orm";

process.on("SIGTERM", async () => {
    await new Promise((resolve) => server.close(resolve));
    await closeConnections();
    process.exit(0);
});
```

To close one connection, call its `close()` method. The queries waiting for one of its connections fail with an error
that says the connection was closed, and its cursors stop:

```ts
await connection("reports").close();
```

Registering a name again with `addConnection` replaces the connection under that name, and leaves the one it replaced
open, since your code may still hold it to put it back later. If you're done with the old one, close it first:

```ts
await connection("reports").close();
addConnection({ driver: "postgres", url: process.env.REPORTS_URL }, "reports");
```

## Read Replicas

A read replica is a copy of the database that follows the main server and only serves reads. You list your replicas
under `read`. Each replica starts from the main connection's settings and changes only what you give it:

```ts
addConnection({
    driver: "postgres",
    url: process.env.DATABASE_URL,
    read: [{ url: process.env.REPLICA_1_URL }, { url: process.env.REPLICA_2_URL }]
});
```

Every query still goes to the main server until you ask for a replica. To send a read to one, add `fromReplica()` to the
query. The relations that query loads come from the replica too, and when you have several replicas they take turns:

```ts
const statement = await Transaction.query().where("account_id", id).whereBetween("created_at", [from, to]).fromReplica().get();
```

A replica runs a moment behind the main server, so a read from it may miss a write you made shortly before. That is
why reads only go to a replica when you ask. Use replicas for reports, exports and dashboards, and keep reads that must
be current on the main server, such as a balance before a transfer or a record right after you save it.

> [!NOTE]
> Inside `transaction()`, and for a query with `lockForUpdate()`, folio-orm never uses a replica.

## TLS

To connect over TLS, set `ssl` to `true`. The connection then checks the server's certificate. If the server's
certificate comes from your own certificate authority, pass the authority's certificate as `ca`:

```ts
addConnection({ driver: "postgres", url: process.env.DATABASE_URL, ssl: { ca: readFileSync("ca.pem", "utf8") } });
```

> [!WARNING]
> `rejectUnauthorized: false` skips the certificate check. Only use it for a database you reach over a network you
> trust.

### TLS on SQL Server

SQL Server connections are encrypted unless you pass `ssl: false`. A server with a certificate your machine doesn't
trust, such as a local development container, needs `ssl: { rejectUnauthorized: false }` or `ssl: false`. On SQL
Server, `statementTimeout` sets the driver's request timeout, which applies to every query.

## Under the Hood

folio-orm builds and runs its SQL with [Kysely](https://kysely.dev). For a query the models don't cover, `db()` hands
you Kysely's query builder. Inside `transaction()`, it hands you the transaction's builder, so your query runs in the
transaction:

```ts
import { db } from "folio-orm";

const rows = await db().selectFrom("users").select(["id", "name"]).execute();
```

`addConnection()` also accepts a Kysely instance you've made yourself. folio reads its database from the Kysely
adapter: one of Kysely's own four, or one whose class name holds `postgres`, `pglite`, `mysql`, `mssql` or `sqlite`,
such as `PGliteAdapter`. An adapter for any other database is refused, since folio writes SQL for these four only.
