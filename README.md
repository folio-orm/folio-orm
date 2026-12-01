# folio-orm

Active Record models for TypeScript. Each model describes its own columns and is typed from them, with no schema file
to keep in step. Postgres, MySQL, SQL Server and SQLite.

**Documentation: [folio-orm.github.io/folio-orm](https://folio-orm.github.io/folio-orm/)**: the guide, and an API
reference generated from the code.

## Install

It isn't on npm yet. Install it from GitHub (npm builds it on install), with the driver for your database (`pg` or
`mysql2`; SQLite needs none):

```bash
npm install github:folio-orm/folio-orm pg
```

Your `tsconfig.json` needs `"moduleResolution": "NodeNext"` (or `"Node16"` / `"Bundler"`): the package's types use
package.json `imports`. Node 22.13 or later.

## Set up

```ts
import { addConnection } from "folio-orm";

addConnection({
    driver: "postgres", // "mysql", "mssql", or "sqlite" with a filename
    url: process.env.DATABASE_URL,
    pool: { max: 10, acquireTimeout: 10_000 }
});
```

Each process keeps at most `pool.max` connections, and a query that waits longer than `acquireTimeout` for one fails
with a clear error instead of hanging. `statementTimeout`, TLS, read replicas (`.fromReplica()`) and pool statistics are
in the guide's Connections page.

## A model

```ts
import { Model, column } from "folio-orm";

export class User extends Model.define("users", {
    id: column.id(),
    name: column.string().fillable(),
    email: column
        .string()
        .fillable()
        .mutate((v) => v.trim().toLowerCase()),
    password: column.string().fillable().hidden().hashed(),
    status: column.enum(["active", "inactive"]).default("active"),
    votes: column.integer().default(0),
    balance: column.decimal(2).default("0.00"),
    settings: column.json<{ theme?: string }>().nullable().fillable(),
    country_id: column.integer().nullable().fillable(),
    ...column.timestamps(),
    ...column.softDeletes()
}) {
    static override scopes() {
        return this.scope({
            active: (q) => q.where("status", "active"),
            withBalanceAbove: (q, amount: string) => q.where("balance", ">", amount)
        });
    }

    relations() {
        return {
            country: this.belongsTo(() => Country, "country_id"),
            posts: this.hasMany(() => Post, "user_id"),
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id").withPivot("expires_at")
        };
    }
}
```

Each column gives the attribute its type (`user.balance` is a `string`, `user.settings` an object), the cast that
converts it, and whether it is fillable or hidden. The tables come from your migrations (below).

## Querying

```ts
const users = await User.query().active().where("votes", ">", 100).with("posts.author", "country").withCount("posts").get();
users[0].posts[0].author; // typed: User | null (users soft-delete)
users[0].posts_count; // number

await User.whereHas("posts", (q) => q.published()).paginate(25, page);
await User.findOrFail(id);
await user.related("posts").published().create({ title: "Hello" });
await User.create({ name: "Anna", balance: "1000000.00" }); // compile error: balance isn't fillable
```

A relation is on the type only once it's loaded. Reading an unloaded one is a compile error, and at run time a
`RelationNotLoadedException`. There is no lazy loading.

## Plain mode

For reading many rows fast (an export, a report, a batch job), `plain()` returns plain objects instead of models: each
column cast the way the model casts it, relations nested as plain objects and arrays, hidden columns left out, and none
of a model's change tracking.

```ts
const rows = await User.query().where("status", "active").with("posts").plain().get();
rows[0].posts[0].title; // typed, a plain object
```

## Migrations

```ts
// database/migrations/2026_11_26_100000_create_accounts_table.ts
import type { Schema } from "folio-orm";

export async function up(schema: Schema) {
    await schema.create("accounts", (table) => {
        table.id();
        table.foreignId("user_id").constrained().cascadeOnDelete();
        table.string("number", 10).unique();
        table.decimal("balance", 20, 2).default("0.00");
        table.timestamps();
    });
}

export async function down(schema: Schema) {
    await schema.drop("accounts");
}
```

```bash
npx folio make:model Account -m   # src/models/account.ts and its create_accounts_table migration
npx folio make:migration create_accounts_table
npx folio migrate            # also migrate:rollback, migrate:status, migrate:reset, migrate:fresh
```

One migration works on Postgres, MySQL, SQL Server and SQLite; each runs in its own transaction. `folio.config.ts` says how to
connect; existing migrations keep running alongside.

## Writing

```ts
const user = await User.create({ name: "Anna", email: "anna@example.com" });
user.votes = 10;
await user.save(); // updates only what changed
await user.related("roles").sync({ [admin.id]: { expires_at: null }, [editor.id]: {} });
await User.where("status", "inactive").update({ "settings->theme": "dark" }); // one key inside a JSON column

await transaction(async () => {
    const order = await Order.create({ ... });            // same transaction, nothing passed
    afterCommit(() => mailer.send(order));                 // after the commit, never after a rollback
});
```

There are also events and observers, API resources (`JsonResource`), factories, `prune()`, `upsert`, cursor
pagination and more; see the design.

## Developing

```bash
npm install           # also builds dist/
npm run typecheck && npm run lint
npm run build         # src/ compiled to dist/ (JavaScript, .d.ts and source maps)
npm run test:pg       # Postgres: database folio_orm_test on the local server
npm run test:mysql    # MySQL: folio_orm_test, root without a password, on localhost
npm run test:mssql    # SQL Server: folio_orm_test in a local container (below)
npm run test:sqlite   # SQLite in memory
npm run test:all
```

The SQL Server tests need a local SQL Server 2022, for example in Docker (the Developer edition is free for
development; running it accepts Microsoft's licence):

```bash
docker run -d --name folio-mssql -e ACCEPT_EULA=Y -e MSSQL_PID=Developer -e MSSQL_SA_PASSWORD=Folio-test-Passw0rd -p 1433:1433 mcr.microsoft.com/mssql/server:2022-latest
docker exec folio-mssql /opt/mssql-tools18/bin/sqlcmd -S localhost -U sa -P Folio-test-Passw0rd -C -Q "create database folio_orm_test"
```

The tests are grouped by area: `tests/models`, `tests/queries`, `tests/relations`, `tests/database` (connections and
transactions), `tests/migrations`, `tests/sql` (the SQL each method sends on each database, checked against the SQL
you'd write by hand), `tests/application` (a whole application's screens, reports and exports, and random queries,
writes and relation loads checked against plain JavaScript; its helpers are in `tests/application/support`), and
`tests/types` (the typing guarantees, which `npm run typecheck` checks: what each call gives back, and the mistakes
that must not compile). A file named `<topic>-edge-cases.test.ts` sits beside `<topic>.test.ts` and holds that topic's
hard cases, each kept so that a fixed mistake can't come back. `tests/support` holds the shared test schema, models,
connection and helpers.

GitHub Actions runs the typecheck, lint, format check and the whole suite on all four databases for every push to main
and every pull request (`.github/workflows/test.yml`).
