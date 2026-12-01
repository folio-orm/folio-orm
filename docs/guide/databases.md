# Databases

folio-orm supports Postgres, MySQL, SQL Server and SQLite, and its test suite runs on all four for every change. The
differences between the databases are handled in one place, so the same model code works on each of them.

## How the Databases Differ

The table below shows where the databases differ, and what folio-orm uses on each:

| Difference                 | Postgres          | MySQL                           | SQL Server                 | SQLite                            |
| -------------------------- | ----------------- | ------------------------------- | -------------------------- | --------------------------------- |
| Values back from an insert | `RETURNING`       | The new key only                | `OUTPUT inserted.*`        | `RETURNING`                       |
| Booleans                   | `boolean`         | 0 or 1, cast to `boolean`       | `bit`                      | 0 or 1, cast to `boolean`         |
| `whereLike` ignoring case  | `ILIKE`           | The collation's comparison      | The collation's comparison | `lower()` that folds every letter |
| JSON paths and containment | `->>`, `->`, `@>` | `json_extract`, `json_contains` | `json_value`, `openjson`   | `json_extract`, `json_each`       |
| Times                      | UTC session       | UTC session, fractions cut      | Offset 0                   | `YYYY-MM-DD HH:MM:SS` text        |
| Updating a key inside JSON | `jsonb_set`       | `json_set`                      | `json_modify`              | `json_set`                        |
| Upserts                    | `ON CONFLICT`     | `ON DUPLICATE KEY UPDATE`       | `MERGE`                    | `ON CONFLICT`                     |
| Limits                     | `LIMIT`           | `LIMIT`                         | `TOP`, or `OFFSET … FETCH` | `LIMIT`                           |
| Row locks                  | Yes               | Yes                             | Table hints                | Ignored                           |

Postgres gives a `bigint` from a raw select as text, so that a value past 2^53 stays exact: `selectRaw("count(*) as
total")` reads `"12"` there and `12` on the other databases. folio's own aggregates, such as `count()`, `sum()` and
`withCount()`, return numbers on every database. For a raw select, cast the value in the SQL, as in
`cast(count(*) as integer)`, or cast the attribute with `withCasts({ total: "integer" })`.

## SQLite Without a Native Module

SQLite runs on Node's built-in `node:sqlite` module, so there is no native module to build. To use it, point the
connection at a database file:

```ts
import { addConnection } from "folio-orm";

addConnection({ driver: "sqlite", filename: "app.db" });
```

A SQLite database has one connection, so its queries run one at a time. That makes it a good fit for tests, tools and
small applications.

SQLite 3.51.2, the version Node 24.14.1 bundles, gives the wrong rows for a query with a top-level `EXISTS` and a
`LIMIT` with an `OFFSET`: `select id from users u where exists (select 1 from orders o where o.user_id = u.id) order by
u.id limit 3 offset 3` returns ids 2, 3 and 4 when users have several orders, where 4, 5 and 6 are right. SQLite's
release notes for later versions mention fixes for wrong results from an `EXISTS` optimisation added in 3.51.0. On that
version, `whereHas` or `has` with `limit` and `offset`, `forPage` or `paginate` past the first page can return the
wrong page. folio sends the same SQL there as on the other databases.

## SQL Server

folio-orm talks to SQL Server through the `tedious` driver. A few things work a little differently there:

- An offset needs an order, so a query with an offset and no `orderBy` gets `ORDER BY (SELECT NULL)`, or `ORDER BY 1`
  for a union or a distinct select, which may order only by what they select.
- `lockForUpdate()` and `sharedLock()` become table hints: `UPDLOCK` and `HOLDLOCK` with `ROWLOCK`.
- A nested transaction is a savepoint. SQL Server can't release one, so it lasts until the outer transaction ends.
- The driver reads `decimal` columns as JavaScript numbers. Values with up to 15 significant digits come back exact,
  and `sum()`, `min()` and `max()` of a decimal column return exact text, as on the other databases. So does
  `withSum`, `withMin` or `withMax` of a decimal column, selected as `convert(nvarchar(100), …, 3)`; ordering by its
  alias, a condition on it and a cursor over it use the number itself, `(select sum(…) …)`, so they compare numbers.
- A limit of `0` is `select top(0) …`, after an offset too, since SQL Server refuses to fetch no rows.
- A table with a trigger refuses `OUTPUT inserted.*`, so its inserts read the new key with `scope_identity()` and
  then the row.
- `uniqueidentifier` values come back in lower case, as a uuid folio makes is written.
- A `time` value comes back as `HH:MM:SS` text, with its fraction of a second when it has one, as on the other
  databases. The driver on its own gives a `Date` on 1 January 1970.
- A number past `Number.MAX_SAFE_INTEGER` is sent as a `float`, the double it is, so `1e20` and `Number.MAX_VALUE`
  fit a `double` column. An empty `Buffer` is sent as a `varbinary(1)` with no bytes, since the driver would send a
  length of 0, which SQL Server refuses.
- `restrict` as a foreign key action is written `no action`, which SQL Server has in its place.
- `json_value` gives text, so ordering by a JSON path orders numbers as text there.
- `whereJsonContains` and `whereJsonOverlaps` compare text by the column's collation, which by default ignores case
  and trailing spaces, so `whereJsonContains("settings->tags", "news")` matches `["News"]` there. The
  [JSON section](./querying#json-columns) lists the other shapes where the databases' own operators differ.

## Schema and Migrations

[Migrations](./migrations) change your tables, and you write each one once for all four databases. Every column type
becomes the matching type on each database.

## Big Key Lists

When you load a relation for many parent models, folio-orm puts all of their keys in one `IN (...)` list. Integer keys
are written straight into the SQL, so there is no limit on how many a query can hold.

Other keys, such as UUIDs or text, are sent as parameters, 10,000 at a time. That keeps each query under Postgres's
limit of 65,535 parameters per query and SQLite's limit of 32,766.

## Limits the Databases Set

A few things work differently because of a rule of the database itself. folio-orm leaves them as the database does,
and they're listed here so they don't surprise you:

- **SQLite has one connection.** Queries run one at a time, `outsideTransaction()` inside a transaction throws (the
  transaction holds the connection), and `cursor()` reads a page at a time. A second connection to the same file
  waits up to 5 seconds for a write another process holds (`busyTimeout`), but within one process `node:sqlite`
  waits synchronously, so it can't wait for a transaction of the same process.
- **SQLite has no decimal type.** A `numeric` column keeps a float of about 15 significant digits, so saving a decimal
  it would store as another number throws.
- **SQLite doesn't enforce a text length.** A `char`, `string` or `ulid` column takes longer text there, so `"London"`
  fits in a `char(4)`, which the other databases refuse.
- **MySQL's `float` is single precision, sent with six significant digits,** so `1234.567` reads back as `1234.57`.
  Postgres and SQL Server keep single precision too, and send `1234.567` and `1234.5670166015625`. Use a `double` when
  you need every digit back.
- **MySQL's `time` keeps whole seconds** unless the column has a precision, such as `time(3)`, so the fraction of a
  second of a time you write is cut.
- **Two migrate runs on one SQLite file from two processes** aren't kept apart. On the other databases a run holds a
  database lock while it works, so a second run waits and then finds nothing left to do; on SQLite only the runs of
  one process wait for each other.
- **SQLite can't store a null byte in text.** A string with one throws instead of being cut short.
- **SQLite gives an uncast column its stored text,** so a pivot column without a pivot class, such as `expires_at`,
  reads as text there. Give the relation a pivot class with casts to read it as a `Date`.
- **Postgres compares types strictly.** A `uuid` key against a `varchar` morph id is an error: give the morph id
  column the type of the keys it holds.
- **NULLs sort last on Postgres** and first on the other three for an ascending order; a descending order turns
  both around. `orderBy` sends the order as you write it, so when the place of the NULLs matters, write it with
  `orderByRaw` for your database. MySQL and SQL Server have no `nulls first` or `nulls last`, so they sort on whether
  the value is null first:

    | Database   | NULLs first, ascending         | NULLs last, ascending                                                |
    | ---------- | ------------------------------ | -------------------------------------------------------------------- |
    | Postgres   | `published_at asc nulls first` | `published_at asc`                                                   |
    | SQLite     | `published_at asc`             | `published_at asc nulls last`                                        |
    | MySQL      | `published_at asc`             | `published_at is null, published_at asc`                             |
    | SQL Server | `published_at asc`             | `case when published_at is null then 1 else 0 end, published_at asc` |

    Cursor pages read the NULLs where each database sorts them.

- **Text sorts by the database's collation,** and Postgres's `en_US.UTF-8` sorts differently on Linux and on macOS.
  On Linux it ignores punctuation, so `emma85@example.com` comes before `emma8@example.com`; on macOS, as on MySQL
  and SQL Server, `@` sorts before the digits and `emma8@` comes first. For the same order on every server, create
  the database with ICU's collation (`initdb --locale-provider=icu --icu-locale=und`), or sort one query with
  `orderByRaw('email collate "und-x-icu"')`.
- **MySQL's upsert matches any unique index** of the table, not only the columns you pass.
- **SQL Server's `SQL_Latin1_General_CP1_CI_AS` collation** can't compare characters outside the Basic Multilingual
  Plane, such as emoji, so `whereLike("%😀%")` matches every row there. Use a `_SC` or `_UTF8` collation for such text.
- **A raw `commit` or `rollback` inside `transaction()`** ends the transaction early, and the queries after it run
  outside one. End a transaction by returning from, or throwing in, its function.
- **A related column named `pivot_…`** clashes with the pivot columns folio selects under that prefix.
- **String keys match exactly when a relation loads.** MySQL's and SQL Server's default collations compare `"AB"`
  and `"ab"` as equal, and SQL Server ignores trailing spaces, so a `where`, `has()` or `whereHas()` finds rows whose
  key differs from the parent's in case or trailing spaces. An eager load matches the rows it read to their parents in
  JavaScript, where those keys differ, so it doesn't attach them. folio can't know a column's collation, so it doesn't
  guess one: keep a key and the foreign keys that point at it in the same form.
