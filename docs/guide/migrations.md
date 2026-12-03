# Migrations

Migrations are how you change your database's tables over time. Each change goes in a file of its own, and each file
runs once, in order, so every copy of your database ends up with the same tables. You write migrations by hand with the
schema builder, which turns each column into the right type on Postgres, MySQL, SQL Server and SQLite.

## Writing Migrations

A migration exports two functions. `up()` makes the change, and `down()` undoes it when you roll the migration back:

```ts
// database/migrations/2026_11_26_100000_create_accounts_table.ts
import type { Schema } from "folio-orm";

export async function up(schema: Schema) {
    await schema.create("accounts", (table) => {
        table.uuid("id").primary();
        table.foreignUuid("customer_id").constrained().cascadeOnDelete();
        table.string("number", 10).unique();
        table.enum("type", ["savings", "current"]);
        table.string("status", 20).default("active");
        table.decimal("balance", 20, 2).default("0.00");
        table.string("pin").nullable();
        table.timestamps();
    });
}

export async function down(schema: Schema) {
    await schema.drop("accounts");
}
```

Columns are NOT NULL unless you call `.nullable()`, the same as in a model's columns, so a migration and its model read
alike. The migration says how the value is stored, and the model says what it is in TypeScript:

```ts
table.decimal("balance", 20, 2).default("0.00"); // the migration
balance: column.decimal(2).default("0.00"),       // the model
```

## Configuration

The migration commands read a `folio.config.ts` file next to your `package.json`. It connects to the database the same
way your application does, and tells the commands where your migrations and models live:

```ts
// folio.config.ts
import "./src/database.ts"; // where your app calls addConnection()
import { defineConfig } from "folio-orm";

export default defineConfig({
    migrations: {
        directory: "database/migrations", // the default
        table: "migrations" // the default, the table that records which migrations ran
    },
    models: {
        directory: "src/models" // the default, where make:model writes models
    }
});
```

Node 22.18 and later run TypeScript files as they are, so `npx folio` reads `folio.config.ts` and your migrations
directly. Their relative imports need the `.ts` extension, as in `import "./src/database.ts"`.

If you are on an older Node, or would like to use tsx, you may run the commands from a script of your own:

```ts
// scripts/folio.ts: run with `tsx scripts/folio.ts migrate`
import "../src/database";
import { runCommand } from "folio-orm";

process.exitCode = await runCommand(process.argv.slice(2), { migrations: { directory: "database/migrations" } });
```

## Generating Migrations

To create a migration, use the `make:migration` command. The new file is named with the time it was made, so it sorts
after the migrations you already have:

```bash
npx folio make:migration create_accounts_table
# database/migrations/2026_11_26_100000_create_accounts_table.ts
```

The command starts the file from its name. `create_accounts_table` gives you a migration that creates `accounts`, and
`add_is_dormant_to_accounts_table` one that changes it. To name the table directly, use `--create=<table>` for a new
table or `--table=<table>` for one that exists:

```bash
npx folio make:migration add_dormant_flag --table=accounts
```

### Generating a Model and Its Migration

The `make:model` command writes a model with an id and timestamps. If you add `-m` or `--migration`, it also writes the
migration that creates the model's table, with the same columns:

```bash
npx folio make:model Account -m
```

This writes `src/models/account.ts` and a migration that creates `accounts`. The file and the table follow the model's
name, so `FoodCategory` goes in `food-category.ts` for the table `food_categories`, and `Billing/Invoice` goes in
`billing/invoice.ts`. When the table isn't the plural of the name, pass it with `--table`:

```bash
npx folio make:model Staff -m --table=staff
```

## Running Migrations

To run every migration that hasn't run yet, use the `migrate` command:

```bash
npx folio migrate
```

Each `migrate` is a batch. The migrations it runs share a batch number, and a rollback undoes the last batch. If you
would like to see which migrations have run, and in which batch, use the `migrate:status` command:

```bash
npx folio migrate:status
```

A run holds a lock on the database while it works: `pg_advisory_lock` on Postgres, `get_lock` on MySQL and
`sp_getapplock` on SQL Server, taken on one connection of the pool while the migrations run on the others. Two
servers deploying at once don't run a migration twice: the second run waits, then finds nothing left to run. The
lock needs a pool of at least two connections, and a pool of one throws and says so. On SQLite only the runs of one
process wait for each other.

A migration file found under two extensions, such as `x.ts` and the `x.js` compiled from it, is one migration. It runs
once, from the first of `.ts`, `.mts`, `.cts`, `.js`, `.mjs` and `.cjs`.

### Rolling Back Migrations

To undo the last batch, use the `migrate:rollback` command:

```bash
npx folio migrate:rollback
```

You may undo a number of migrations instead by passing `--step`. This undoes the last two:

```bash
npx folio migrate:rollback --step=2
```

The count must be a whole number of 1 or more. Anything else, such as `--step=0` or `--step=-1`, is refused before any
migration is undone.

The `migrate:reset` command undoes every migration:

```bash
npx folio migrate:reset
```

### Dropping All Tables and Migrating

The `migrate:fresh` command drops every view and table, and on Postgres every type (enums, domains, ranges and
composite types an extension didn't make), then runs every migration:

```bash
npx folio migrate:fresh
```

> [!WARNING]
> `migrate:fresh` is for development only. It refuses to run when `NODE_ENV` is `production` unless you add `--force`.

### Running Migrations from Code

`Migrator` does the same work from your own code. `run()` runs the migrations that haven't run, and it also has
`rollback()`, `reset()`, `fresh()` and `status()`:

```ts
import { Migrator } from "folio-orm";

await new Migrator({ directory: "database/migrations" }).run();
```

`rollback()` undoes the last batch, and `rollback({ steps: 2 })` the last two migrations. As with `--step`, a step
count that isn't a whole number of 1 or more throws.

## Tables

`schema.create()` creates a table, as in the first example, and `schema.table()` changes one that exists, as described
in [Changing Tables](#changing-tables). The schema builder can also rename and drop tables, and check whether a table
or column exists:

```ts
await schema.rename("accounts", "bank_accounts");
await schema.drop("accounts");
await schema.dropIfExists("accounts");

if (await schema.hasTable("accounts")) {
    // ...
}

if (await schema.hasColumn("accounts", "pin")) {
    // ...
}
```

## Columns

The table builder has a method for each column type. This is the type each one makes on each database:

| Method                                             | Postgres                                    | MySQL                    | SQL Server                  | SQLite                  |
| -------------------------------------------------- | ------------------------------------------- | ------------------------ | --------------------------- | ----------------------- |
| `id()`, `increments(name)`                         | `serial` primary key                        | `integer` auto-increment | `int` identity              | `integer` autoincrement |
| `bigIncrements(name)`                              | `bigserial` primary key                     | `bigint` auto-increment  | `bigint` identity           | `integer` autoincrement |
| `integer`, `bigInteger`, `smallInteger`            | `integer`, `bigint`, `smallint`             | the same                 | `int`, `bigint`, `smallint` | `integer`               |
| `float`, `double`                                  | `real`, `double precision`                  | `float`, `double`        | `real`, `float`             | `real`                  |
| `decimal(name, precision = 8, scale = 2)`          | `decimal(p, s)`                             | `decimal(p, s)`          | `decimal(p, s)`             | `numeric`               |
| `string(name, length = 255)`, `char(name, length)` | `varchar(n)`, `char(n)`                     | the same                 | `nvarchar(n)`, `nchar(n)`   | the same as Postgres    |
| `text(name)`                                       | `text`                                      | `text`                   | `nvarchar(max)`             | `text`                  |
| `boolean(name)`                                    | `boolean`                                   | `boolean` (tinyint)      | `bit`                       | `integer`               |
| `date(name)`, `time(name)`                         | `date`, `time`                              | `date`, `time`           | `date`, `time`              | `text`                  |
| `timestamp(name)`, `dateTime(name)`                | `timestamptz`                               | `datetime`               | `datetimeoffset`            | `text`                  |
| `json(name)`                                       | `jsonb`                                     | `json`                   | `nvarchar(max)`             | `text`                  |
| `uuid(name)`, `ulid(name)`                         | `uuid`, `char(26)`                          | `char(36)`, `char(26)`   | `char(36)`, `char(26)`      | the same as MySQL       |
| `binary(name)`                                     | `bytea`                                     | `blob`                   | `varbinary(max)`            | `blob`                  |
| `enum(name, values)`                               | `varchar` with a check                      | `enum(…)`                | `nvarchar` with a check     | `varchar` with a check  |
| `foreignId(name)`, `foreignUuid(name)`             | an `integer` or a `uuid`, for a foreign key |                          |                             |                         |

`timestamp(name, 3)` keeps milliseconds. Without it, MySQL's `datetime` keeps whole seconds.

On SQL Server, a `uuid` column is `char(36)`, so the model reads back the same lowercase text it wrote. A nullable
`unique()` column gets an index that leaves out its nulls, because a plain SQL Server unique index allows only one.

A `binary` column reads back as a `Buffer` on every database. A `time` column reads back as `HH:MM:SS` text, with its
fraction of a second when it has one, as in `13:45:30.5`. MySQL's `time` keeps whole seconds unless the column has a
precision, such as `time(3)`, so there the fraction of a time you write is cut.

A `float` is single precision on Postgres, MySQL and SQL Server, and each sends it back in its own way: `1234.567`
reads back as `1234.567` on Postgres, as `1234.57` on MySQL, which sends six significant digits, and as
`1234.5670166015625` on SQL Server, the exact single-precision value. SQLite's `real` is double precision. When you need
more digits, use `double`.

`char`, `string` and `ulid` hold text up to their length, and Postgres, MySQL and SQL Server refuse anything longer.
SQLite doesn't enforce a length, so there `"London"` fits in a `char(4)`.

A few methods add several columns at once. `timestamps()` adds `created_at` and `updated_at`, both NOT NULL. When you
add them to a table that already has rows, use `timestamps({ nullable: true })` instead. `softDeletes()` adds a
nullable `deleted_at`.

`morphs("commentable")` adds `commentable_type` and `commentable_id` and indexes them together. Pass `{ uuid: true }`
for uuid keys, and `{ nullable: true }` when the columns may be empty:

```ts
table.timestamps();
table.softDeletes();
table.morphs("commentable", { uuid: true });
```

### Column Modifiers

After the column method, you may chain modifiers that change how the column is stored:

```ts
table.string("status", 20).default("active").index();
```

| Modifier          | What it does                                                           |
| ----------------- | ---------------------------------------------------------------------- |
| `.nullable()`     | the column can hold null                                               |
| `.default(value)` | the database's value when an insert leaves it out (or ``sql`now()` ``) |
| `.useCurrent()`   | defaults to the current time, for the column's type                    |
| `.primary()`      | the primary key                                                        |
| `.unique(name?)`  | no two rows share the value, `accounts_number_unique` unless named     |
| `.index()`        | an index, `accounts_status_index`                                      |
| `.unsigned()`     | unsigned, on MySQL                                                     |

`useCurrent()` writes the current time each database takes for the column: `CURRENT_TIMESTAMP`, or
`CURRENT_TIMESTAMP(3)` for a timestamp with milliseconds on MySQL, `CURRENT_DATE` for a date, and on SQL Server
`sysutcdatetime()`, since its `CURRENT_TIMESTAMP` is the server's local time. MySQL takes a default on a `json`,
`text` or `binary` column only as an expression, so there folio writes it as one: `default ('{}')`.

## Foreign Keys

`foreignId()` and `foreignUuid()` make a column for a foreign key. To add the foreign key itself, chain
`.constrained()`, which points it at the `id` of the matching table. `customer_id` points at `customers` unless you
name another table. To point at a column you choose, use `.references()`:

```ts
table.foreignUuid("customer_id").constrained();
table.foreignUuid("owner_id").constrained("customers");
table.foreignUuid("opened_by").nullable().references("staff.id");
```

A foreign key then takes `.cascadeOnDelete()`, `.nullOnDelete()` or `.restrictOnDelete()`, to say what happens when the
row it points at is deleted. You may also give the actions yourself with `.onDelete(action)` and `.onUpdate(action)`,
where the action is `"cascade"`, `"set null"`, `"restrict"`, `"no action"` or `"set default"`:

```ts
table.foreignUuid("customer_id").constrained().cascadeOnDelete();
```

SQL Server has no `restrict`, so there folio writes `no action`, which refuses the delete or the change at once in the
same way.

## Indexes and Keys Over Several Columns

To put a primary key, a unique key or an index over several columns, call the method on the table and pass the
columns. `table.foreign()` adds a foreign key the same way:

```ts
table.primary(["account_id", "line"]);
table.unique(["customer_id", "type"]);
table.index(["customer_id", "status"]);
table.foreign("account_id").references("accounts.id").cascadeOnDelete();
```

Their names follow the table and the columns, as in `accounts_customer_id_status_index`, `accounts_number_unique` and
`accounts_customer_id_foreign`. If you would like to choose your own name, pass it as the last argument, or to a
column's `unique()`:

```ts
table.string("number", 10).unique("accounts_number_key");
table.unique(["customer_id", "type"], "accounts_customer_type_key");
```

On Postgres a unique key is a unique constraint, `alter table accounts add constraint accounts_number_unique unique
(number)`, as you would write it by hand. MySQL, SQL Server and SQLite get a unique index of the same name. Either way the
database refuses a second row with the same value.

A name past 63 characters, the most Postgres keeps, keeps its start and its kind with a short hash of the whole name
between them, as in `slots_availability_identifier_of_the_location_3f9a1c2e_index`. It fits every database, two long
names that start alike stay apart, and the same columns always give the same name, so `dropIndex(columns)` finds it.

## Changing Tables

To change a table that exists, use `schema.table()`. It runs the changes in the order you write them:

```ts
export async function up(schema: Schema) {
    await schema.table("accounts", (table) => {
        table.boolean("is_dormant").default(false);
        table.renameColumn("number", "account_number");
        table.string("status", 30).change();
        table.index(["customer_id", "status"]);
        table.dropColumn("pin");
    });
}
```

To change a column, write its new definition and chain `.change()`, as with `status` above. The column then takes that
definition in place of its old one: its type, nullability and default, and an enum's check of its values. On Postgres
the rows' values are converted with `USING`, and the column's old checks on it alone go. On SQL Server the indexes
that hold the column are dropped and made again as they were.

### Dropping Columns and Indexes

`dropColumn()` drops one or more columns, with the indexes that hold them, as Postgres and MySQL do themselves (on
MySQL an index over several columns keeps its other columns). `dropIndex()`, `dropUnique()` and `dropForeign()` drop an index, a unique
key or a foreign key, and each takes either the name or the columns. `dropTimestamps()`, `dropSoftDeletes()` and
`dropMorphs(name)` drop the columns the matching methods added:

```ts
await schema.table("accounts", (table) => {
    table.dropForeign(["customer_id"]);
    table.dropUnique("accounts_number_unique");
    table.dropColumn("pin", "settings");
    table.dropSoftDeletes();
});
```

`dropPrimary()` drops the table's primary key. Given the columns, it drops the key by the name `primary(columns)` gave
it, and given a name, by that name. With neither, it drops the table's primary key whatever its name, which is how you
drop a key that came with its column, as `id()` and `.primary()` make it, since the database named that one itself.
After that, the table may take a new primary key:

```ts
await schema.table("ledger_lines", (table) => {
    table.dropPrimary();
    table.primary(["account_id", "line"]);
});
```

MySQL keeps an auto-increment column only while it's a key, so there it refuses to drop the primary key of an `id()`
column. Postgres and SQL Server drop it, and the column keeps counting.

> [!WARNING]
> SQLite can't change a column, add or drop a primary key of an existing table, or drop a foreign key. Those calls throw
> and say so. It can add a foreign key only together with a new column, as with `table.foreignId("x").constrained()` in
> `schema.table()`.

## Raw SQL

For a change the schema builder doesn't cover, such as an extension or a view, you may run SQL with `schema.raw()`:

```ts
await schema.raw("create extension if not exists pgcrypto");
await schema.raw("create view active_accounts as select * from accounts where status = 'active'");
```

When only one database needs a step, check `schema.dialect`. It is `"postgres"`, `"mysql"`, `"mssql"` or `"sqlite"`:

```ts
if (schema.dialect === "postgres") {
    await schema.raw("create extension if not exists pgcrypto");
}
```

## Transactions

Each migration runs in its own transaction, together with its row in the migrations table. On Postgres and SQLite, a
migration that fails halfway leaves nothing behind and isn't recorded.

> [!WARNING]
> MySQL commits each table change as it runs it, so on MySQL a failed migration can leave part of its work done.

Models you use inside a migration join its transaction, so a migration can move data as well as change tables:

```ts
import type { Schema } from "folio-orm";
import { Account } from "../../src/models/account.ts";

export async function up(schema: Schema) {
    await schema.table("accounts", (table) => {
        table.string("tier").nullable();
    });

    await Account.where("balance", ">", "1000000.00").update({ tier: "premium" });
}
```

Some statements can't run inside a transaction, such as Postgres's `create index concurrently`. A migration that runs
one exports `transaction = false`:

```ts
export const transaction = false;

export async function up(schema: Schema) {
    await schema.raw("create index concurrently accounts_status_index on accounts (status)");
}
```

## Older Migrations

Migrations written before folio-orm, for [Kysely](https://kysely.dev)'s schema builder, run unchanged next to new ones.
A migration's `up()` receives the schema builder, whose `context` is the Kysely instance of the migration's
transaction. A function written as `({ context: db }) => db.schema.createTable(…)` still works.

To keep the existing record of which migrations ran, point `table` at it:

```ts
// folio.config.ts
import { defineConfig } from "folio-orm";

export default defineConfig({
    migrations: {
        table: "schema_migrations"
    }
});
```

If that table has only a `name` column, it gets a `batch` column the first time. Each migration already recorded
becomes its own batch, so `migrate:rollback` undoes them one at a time.

Files sort by the timestamp their names start with, so `20261112100000-create-staff.ts` and
`2026_11_26_100000_create_accounts_table.ts` run in date order.
