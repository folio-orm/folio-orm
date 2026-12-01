# Querying

Each model comes with a query builder for its table. You start a query with `User.query()`, add the conditions you
need, and then run it with a method such as `get()` or `first()`. The rows come back as instances of your model.

The most common starting points are also available on the model class, so you may write `User.where(...)` without
calling `query()` first. These include `where`, `whereIn`, `with`, `withCount`, `whereHas`, `orderBy`, `latest`, `find`,
`findOrFail`, `findMany`, `first`, `all`, `paginate`, `count`, `create`, `destroy` and `withTrashed`, among others:

```ts
const users = await User.where("votes", ">", 100).orderBy("name").limit(10).get();

const user = await User.findOrFail(id);

const page = await User.query().with("posts").latest().paginate(25, pageNumber);
```

## Building Queries

Each builder method changes the query in place and returns the same builder. This means you may add conditions one at a
time, which is useful when they depend on what a request asked for:

```ts
const query = User.query();

if (search) {
    query.whereLike("name", `%${search}%`);
}

if (onlyAdmins) {
    query.where("is_admin", true);
}

const results = await query.get();
```

Since the builder changes in place, you should call `clone()` when you need two versions of the same query. It copies
the builder, and changes to the copy leave the original alone:

```ts
const active = User.where("status", "active");

const admins = await active.clone().where("is_admin", true).get();
const everyone = await active.get();
```

## Where Clauses

### Basic Where Clauses

The `where` method adds a condition to the query. In its simplest form it takes a column and a value, and keeps the rows
where the two are equal. If you pass an operator between them, the query compares with that operator instead:

```ts
await User.where("votes", 100).get();

await User.where("votes", ">", 100).get();
```

To compare several columns at once, you may pass an object. Each column must equal its value:

```ts
await User.where({ status: "active", is_admin: true }).get();
```

When you compare a column with `null`, the query uses `IS NULL` for you:

```ts
await User.where("country_id", null).get(); // where country_id is null
```

A comparison with `null` has to be `=`, `!=` or `<>`: any other operator matches no row in SQL, so
`where("votes", ">", null)` throws instead. So does an `undefined` value. It usually means a value that never arrived,
and the query can't tell whether you wanted the rows where the column is null or no condition at all:

```ts
await User.where("email", request.email).get(); // throws when request.email is undefined
```

A list or a plain object where one value belongs throws too, with a pointer to `whereIn` or the JSON methods, and so
does an invalid Date. A `null` inside a `whereIn` list throws, since SQL's `IN` never matches `NULL`; add
`orWhereNull` for the null rows instead.

A key that can't be a key finds nothing: `find(undefined)` and `find(null)` give `null`, and on an integer key a value
that isn't a whole number, such as `"1.5"` or `"abc"`, matches no row instead of becoming another key.

### Or Where Clauses and Groups

Every condition method has an `or` form, such as `orWhere`, `orWhereIn` and `orWhereNull`. If you need to group
conditions in brackets, pass a closure to `where`:

```ts
await User.where("status", "active")
    .where((q) => q.where("votes", ">", 100).orWhere("is_admin", true))
    .get();

// where status = 'active' and (votes > 100 or is_admin = true)
```

When folio adds a condition of its own to your query, it joins it to yours with `and`, and puts yours in brackets when
they hold an `or`, so the `or` can't reach past it. That covers the key `find` looks for, the value `firstWhere` looks
for, the attributes `firstOrCreate`, `updateOrCreate` and the other find-or-create methods look for, the last key of
`chunkById`, `lazyById`, `eachById` and `forPageAfterId`, the cursor of `cursorPaginate`, the soft delete condition,
and a condition a `modify` callback adds:

```ts
await Post.where("votes", 3).orWhere("title", "Hello").orderBy("id").cursorPaginate(25, cursor);

// where (votes = ? or title = ?) and id > ? order by id limit 25
```

The `whereNot` method takes a closure in the same way and negates the whole group:

```ts
await User.query()
    .whereNot((q) => q.where("status", "banned").orWhere("votes", "<", 0))
    .get();
```

### Lists and Ranges

The `whereIn` method keeps the rows whose column holds one of a list of values. You may pass an array, or another query
whose select gives the values. The `whereNotIn` method keeps the rows whose value is not in the list:

```ts
await User.whereIn("id", [1, 2, 3]).get();

await User.whereIn("id", Post.query().select("user_id")).get();

await User.whereNotIn("status", ["banned", "inactive"]).get();
```

An empty list matches no row with `whereIn` and every row with `whereNotIn`, as SQL would read an empty list. The
relation forms that take a list of models work the same way: `whereBelongsTo([])` and `whereAttachedTo([])` match no
row.

The `whereBetween` method checks that a column's value lies between two values, and `whereNotBetween` checks that it
lies outside them. If the bounds are other columns of the same row, use `whereBetweenColumns`:

```ts
await User.whereBetween("votes", [1, 100]).get();

await Product.query().whereBetweenColumns("price", ["min_price", "max_price"]).get();
```

The `whereNull` and `whereNotNull` methods check whether a column holds `null`. To compare two columns with each other,
use `whereColumn`:

```ts
await User.whereNotNull("country_id").get();

await User.query().whereColumn("updated_at", ">", "created_at").get();
```

### Dates

The `whereDate`, `whereDay`, `whereMonth`, `whereYear` and `whereTime` methods compare one part of a date column with a
value:

```ts
await User.query().whereDate("created_at", "2026-11-26").get();

await User.query().whereMonth("created_at", 12).get();

await User.query().whereYear("created_at", ">=", 2025).get();
```

The `wherePast` method keeps the rows whose column is before now, and `whereFuture` the rows whose column is after now.
A date column counts from the start of its day, so a date of today is in the past on every database. The `whereToday`
method keeps the rows dated today:

```ts
await Post.query().wherePast("published_at").get();

await User.query().whereFuture("birthday").get(); // from tomorrow on
```

### Text

The `whereLike` method matches a column against a `LIKE` pattern, and `whereNotLike` leaves the matches out. Both ignore
case unless you pass `true` as the third argument:

```ts
await User.query().whereLike("name", "an%").get(); // Anna and ANNA

await User.query().whereLike("name", "An%", true).get(); // Anna only
```

A pattern reads the same on every database. `%` and `_` are the wildcards, and a backslash before one of them, or
before another backslash, makes it literal. Every other character matches itself, including `[`, `*` and `?`:

```ts
await Post.query().whereLike("title", "50\\% off").get(); // the text "50% off"
```

Ignoring case folds every letter, `Ä` and `ä` included, on all four databases.

The `whereAny`, `whereAll` and `whereNone` methods apply one comparison to several columns. A row matches `whereAny`
when any of the columns passes, `whereAll` when all of them pass, and `whereNone` when none of them do:

```ts
await User.query().whereAny(["name", "email"], "like", "an%").get();
```

### Full-Text Search

On Postgres and MySQL, the `whereFullText` method searches one or more columns for words. Postgres matches the words
with `to_tsvector` and `plainto_tsquery`, and MySQL with `match … against`, which needs a full-text index on exactly the
columns you search:

```ts
await Post.query().whereFullText(["title", "body"], "garden roses").get();
```

A row is found when any of the columns has the words, even when another of them is `null`. Each database has modes of
its own, given in the options. Postgres takes `"plain"`, the default, `"phrase"` and `"websearch"`, and a `language`
(`"english"` unless you name another). MySQL takes `"natural"`, the default, and `"boolean"`, and no language. An option
the database doesn't have throws an error before the query runs, since searching another way would find other rows.
SQL Server and SQLite have no full-text search, so `whereFullText` throws there:

```ts
await Post.query().whereFullText("title", "garden -roses", { mode: "websearch" }).get(); // Postgres

await Post.query().whereFullText("title", "+garden -roses", { mode: "boolean" }).get(); // MySQL
```

### JSON Columns

You may reach inside a JSON column with the `column->path` syntax:

```ts
await User.where("settings->theme", "dark").get();
```

For JSON arrays, `whereJsonContains` checks that the array holds a value, and `whereJsonOverlaps` checks that it shares
a value with a list you give. The `whereJsonContainsKey` method checks that a key or index exists, and
`whereJsonLength` compares the length of the array. The first three each have a negated form, named
`whereJsonDoesntContain`, `whereJsonDoesntOverlap` and `whereJsonDoesntContainKey`:

```ts
await User.query().whereJsonContains("settings->languages", "en").get();

await User.query().whereJsonOverlaps("settings->languages", ["en", "fr"]).get();

await User.query().whereJsonContainsKey("settings->languages[1]").get();

await User.query().whereJsonLength("settings->languages", ">", 1).get();
```

A number or a boolean compared at a path compares by type, so `where("settings->score", ">", 9)` finds a score of 10,
and `where("settings->notify", true)` the JSON `true`. A `null` at a path matches a JSON null, a missing key and a
row with no document. Ordering by a path orders numbers as numbers, except on SQL Server, whose `json_value` gives
text. On MySQL a JSON null and the text `"null"` read the same through `json_unquote`, so `where(path, "null")`
matches both there.

`whereJsonContains` sends each database's own containment, the SQL you would write there: `@>` on Postgres,
`json_contains` on MySQL, and on SQLite and SQL Server a search of the rows `json_each` and `openjson` read at the path.
The flat shapes match on every database: a value, or a list of values, in an array of values, such as
`whereJsonContains("settings->languages", "en")` or `["en", "fr"]`, numbers and text kept apart (`1` isn't `"1"`). A
single value at the path counts as a list of one, so `"en"` also matches `{ "languages": "en" }`. A row whose document
is NULL, or has nothing at the path, matches neither a method nor its negated form.

On Postgres and MySQL you may also look for an object or a list of lists, as `@>` and `json_contains` take them:

```ts
await User.query()
    .whereJsonContains("settings", { notify: { email: true } })
    .get();
```

SQLite and SQL Server can't tell whether one JSON document contains another, so there an object, a list inside the
list or an empty list throws instead of guessing. Compare the keys:

```ts
await User.where("settings->theme", "dark").get();
```

Past the flat shapes, the databases' own operators answer differently:

| Document, value looked for             | Postgres | MySQL | SQLite | SQL Server |
| -------------------------------------- | -------- | ----- | ------ | ---------- |
| `[{ a: 1, b: 2 }]`, `{ a: 1 }`         | no       | yes   | throws | throws     |
| `[[1, 2]]`, `1`                        | no       | yes   | no     | no         |
| `[[[1]]]`, `[[1]]`                     | no       | yes   | throws | throws     |
| `{ a: [1, 2, 3] }`, `{ a: 2 }`         | no       | yes   | throws | throws     |
| `{ a: 1 }`, `1` (a value of an object) | no       | no    | yes    | yes        |
| `"en"`, `["en"]` (a list, one value)   | no       | no    | yes    | yes        |
| `[true]`, `1`                          | no       | no    | yes    | no         |
| `["en"]`, `"EN"`                       | no       | no    | no     | yes        |

SQL Server compares the text by the column's collation, which by default ignores case and trailing spaces, as its
`=` does everywhere; `whereJsonOverlaps` compares the same way there.

You may also order by a value inside a JSON column:

```ts
await User.query().orderBy("settings->theme").get();
```

`select`, `groupBy`, `having`, `distinct`, `pluck` and `value` take a path too, and read the value at it the same way,
so a selected path and its group are one expression. An order on a path the query groups by, or is distinct on, sorts
by that same value:

```ts
// select "settings"->>'theme' as "theme", count(*) as total from "users" group by "settings"->>'theme'
await User.query().select("settings->theme as theme").selectRaw("count(*) as total").groupBy("settings->theme").get();
```

MySQL finds a `HAVING`'s columns in the select list, so there `having` refuses a path: name the path's alias instead,
as in `having("theme", "dark")`. The value at a path has no one type on every database, so `count`, `min`, `max`, `sum`
and `avg` refuse a path: write the aggregate with `selectRaw`, the value cast to the type you mean. `increment` and
`decrement` refuse one too; set the value with `update({ "settings->score": 10 })`.

### Primary Keys

The `whereKey` method limits the query to one primary key or a list of them, and `whereKeyNot` leaves those keys out:

```ts
await User.whereKey(1).first();

await User.whereKey([1, 2, 3]).get();

await User.query().whereKeyNot([1, 2, 3]).get();
```

### Raw Conditions

When none of these methods fit, `whereRaw` accepts SQL with `?` placeholders and a list of bindings. You may also pass
it the `sql` template tag:

```ts
import { sql } from "folio-orm";

await User.query().whereRaw("votes > ? and status = ?", [10, "active"]).get();

await User.query()
    .whereRaw(sql`votes > ${min}`)
    .get();
```

folio puts each raw condition in brackets, so an OR inside it can't reach the conditions around it. `havingRaw` works the
same way:

```ts
// where (votes = 10 or votes = 5) and status = 'inactive'
await User.query().whereRaw("votes = ? or votes = ?", [10, 5]).where("status", "inactive").get();
```

A `?` inside quotes or a comment is text, not a placeholder, and `??` writes a literal `?`, for Postgres's jsonb
operators. A list bound to one `?` becomes one placeholder per value, and a query bound to one becomes a subquery:

```ts
await User.query().whereRaw("settings ?? 'theme'").get(); // settings ? 'theme'

await User.query()
    .whereRaw("id in (?)", [[1, 2]])
    .get(); // id in (?, ?)

await User.query()
    .whereRaw("id in (?)", [Post.query().select("user_id")])
    .get(); // id in (select "user_id" from "posts")

await User.where(sql`id in ${Post.query().select("user_id")}`).get(); // the same, in the sql tag
```

A subquery runs inside the outer query, so it reads the outer query's database. A subquery from a model on another
connection throws instead: `pluck()` its values first and pass the list.

On Postgres, a value bound in both `selectRaw` and `groupByRaw` makes two parameters, and Postgres doesn't count them as
the same expression. Group by the select's alias instead:

```ts
await Post.query()
    .selectRaw("extract(year from created_at) + ? as year", [1])
    .groupBy("year" as never)
    .get();
```

## Selects, Joins and Ordering

### Selecting Columns

A query selects every column of the model's table until you say otherwise. The `select` method picks the columns, and
`addSelect` adds more to the selection. To select a SQL expression, use `selectRaw`. The `distinct` method removes
duplicate rows:

```ts
await User.query().select("id", "name").get();

await User.query().select("name").addSelect("email").get();

await User.query().select("status").distinct().get();
```

### Joins

To join another table, pass the table and the two columns to `join`. The `leftJoin` and `rightJoin` methods take the same
arguments, and `crossJoin` takes only the table:

```ts
await User.query().join("posts", "posts.user_id", "=", "users.id").select("users.name", "posts.title").get();
```

If the join needs more than one condition, pass a closure in place of the columns:

```ts
await User.query()
    .leftJoin("posts", (join) => join.on("posts.user_id", "=", "users.id").where("posts.title", "Hello"))
    .select("users.name", "posts.title")
    .get();
```

The closure's join has `on` and `orOn` for two columns, and `where`, `orWhere`, `whereIn`, `orWhereIn`, `whereNull`,
`orWhereNull`, `whereNotNull` and `orWhereNotNull` for a column and values. As in a query's `where`, a null value means
`is null` with `=` and `is not null` with `!=` or `<>`, in `where` and `orWhere` alike, and any other operator with null
throws, since it would match no row. The conditions are sent in the order you write them, so SQL's `and` binds tighter
than its `or`.

The `joinSub` method joins another query under an alias, as if it were a table:

```ts
const totals = Post.query().select("user_id").selectRaw("count(*) as total").groupBy("user_id");

await User.query().joinSub(totals, "totals", "totals.user_id", "=", "users.id").select("users.name").selectRaw("totals.total").get();
```

### Grouping

The `groupBy` method groups the rows, and `having` filters the groups. If the filter is easier to write as SQL, use
`havingRaw` with bindings:

```ts
await Post.query().select("user_id").selectRaw("count(*) as total").groupBy("user_id").havingRaw("count(*) > ?", [2]).get();
```

### Ordering, Limit and Offset

The `orderBy` method sorts by a column, in ascending order unless you pass `"desc"`. The `orderByDesc` method sorts in
descending order. To sort by date, `latest` puts the newest rows first and `oldest` the oldest. Both use `created_at`
unless you name another column:

```ts
await User.query().orderBy("name").get();

await User.query().orderBy("votes", "desc").get();

await Post.query().latest("published_at").get();
```

The `inRandomOrder` method shuffles the rows. If a query already has an order you don't want, `reorder` removes every
order, and you may pass it a column to sort by instead:

```ts
await User.query().inRandomOrder().first();

await User.query().latest().reorder("email").get();
```

The `limit` and `offset` methods restrict which rows come back. The `forPage` method works out both from a page number
and a page size:

```ts
await User.query().offset(20).limit(10).get();

await User.query().forPage(3, 10).get(); // rows 21 to 30
```

A limit of `0` gives no rows on every database, after an offset too: SQL Server, which refuses to fetch no rows, gets
`select top(0) …`. The `first` method of such a query gives `null`.

For a "load more" list, the `forPageAfterId` method reads the page of rows after a key, lowest key first, and
`forPageBeforeId` the page before it, highest first. They remove only the query's orders on that column, so another
order you gave still sorts the page, ahead of the key. With `null` as the last key, the page starts at the first row.
The last key is `0` unless you pass one, which `forPageBeforeId` reads as "before 0", so give it the key to start from:

```ts
await Post.query().forPageAfterId(15, lastId).get(); // where id > ? order by id limit 15

await Post.query().forPageBeforeId(15, null).get(); // the 15 highest keys
```

### Unions

The `union` method adds the rows of another query to the result, and `unionAll` does the same with `UNION ALL`:

```ts
const quiet = User.query().select("name").where("votes", 0);

await User.query().select("name").where("votes", 10).union(quiet).get();
```

An order or a limit you give before `union` belongs to the first query. One you give after it orders and limits the
whole union:

```ts
const lowest = User.query().select("name").orderBy("votes").limit(1);

await User.query().select("name").where("votes", 10).union(lowest).orderBy("name").get();
```

A method that adds a condition of folio's own reads among the union's rows: `find`, `findMany`, `findOrFail`,
`firstWhere`, the find-or-create methods, `pluck`, `value`, `chunkById`, `lazyById` and `cursorPaginate` read the
union as a derived table, as you'd write it by hand, and `count`, `exists` and the aggregates count every query of it:

```ts
// select "users".* from (select … union select …) as "users" where "users"."id" = ? limit ?
await User.where("status", "active")
    .union(User.where("votes", ">", 100))
    .find(id);
```

`forPageAfterId` and `forPageBeforeId` change the query in place, so on a union they throw; page it with `chunkById`
or `cursorPaginate`. A write through a union throws too, as [Many Rows at Once](./writing#many-rows-at-once) says.

### Locking

The `lockForUpdate` and `sharedLock` methods lock the rows a query selects until the transaction ends. The
[transactions](./transactions#locking-rows) page shows them in use.

### Conditional Clauses

Sometimes a part of the query should apply only when a value is set. The `when` method runs its closure only when the
first argument is truthy, and takes an optional third closure for the other case. The `unless` method does the reverse:

```ts
await User.query()
    .when(search, (q, search) => q.whereLike("name", `%${search}%`))
    .unless(includeBanned, (q) => q.where("status", "!=", "banned"))
    .get();
```

Truthy means what it means in JavaScript, so an empty array, an empty object and the text `"0"` all count as true.
To apply a condition only when a list has items, test its length:

```ts
await Post.query()
    .when(tags.length, (q) => q.whereIn("tag", tags))
    .get();
```

Both start a query from the model too, as `User.when(…)` and `User.unless(…)`. A closure works on the query itself, so
what it adds joins the chain as if you had written it there: an `orWhere` in it joins the conditions before it. To
keep the closure's conditions together, group them inside it with `where((q) => …)`.

The `tap` method passes the query to a closure and returns the query, so you may call your own helpers in the middle of
a chain:

```ts
import type { QueryOf } from "folio-orm";

function onlyActive(query: QueryOf<typeof User>) {
    query.where("status", "active");
}

await User.query().tap(onlyActive).orderBy("name").get();
```

## Retrieving Results

A query runs when you call one of the methods below. The `get` method returns every matching model, and the others
return one model, one value or a summary:

| Method                                        | Returns                                                         |
| --------------------------------------------- | --------------------------------------------------------------- |
| `get()`                                       | a `Collection` of models                                        |
| `first()`                                     | the first model, or `null`                                      |
| `firstOrFail()`                               | the first model, or throws an error                             |
| `firstOr(fn)`                                 | the first model, or what your fallback returns                  |
| `sole()`                                      | the only matching model, or an error when none or several match |
| `find(id)`, `findOrFail(id)`, `findMany(ids)` | the models with those primary keys                              |
| `value(column)`                               | one column of the first row                                     |
| `pluck(column, key?)`                         | one column of every row                                         |
| `exists()`, `doesntExist()`                   | `true` or `false`                                               |
| `count()`, `sum()`, `avg()`, `min()`, `max()` | an aggregate                                                    |
| `toSql()`, `toRawSql()`                       | the SQL, without running it                                     |

The `firstOrFail` and `findOrFail` methods throw `ModelNotFoundException` when nothing matches. The `sole` method throws
`ModelNotFoundException` when no row matches and `MultipleRecordsFoundException` when more than one does.

The sum of a decimal column comes back as exact decimal text, so a total of money keeps every digit. Any other sum is
a number. An average is a number with every digit a double holds, the same on every database, whether the column holds
integers, floats or decimals.

TypeScript doesn't know a column's type from its name, so `value`, `pluck`, `min` and `max` give `unknown` unless you
name the type you expect:

```ts
const email = await User.where("id", 1).value<string>("email"); // string | null
const names = await User.query().pluck<string>("name"); // Collection<string>
```

## Working with Many Rows

If you need to work through thousands of rows, loading them all at once can use a lot of memory. The `chunk` and
`chunkById` methods read the rows a page at a time and pass each page to your closure:

```ts
await User.query().chunk(500, async (users) => {
    for (const user of users) {
        // ...
    }
});
```

If you would rather handle one model at a time, the `each` method pages through the rows for you:

```ts
await User.query().each(async (user) => {
    // ...
});
```

The `lazy` and `lazyById` methods return an async iterator, so you may loop over the models with `for await`:

```ts
for await (const user of User.query().lazy()) {
    // ...
}
```

The `cursor` method also returns an async iterator. On Postgres, MySQL and SQL Server it runs one query and makes the
models one at a time, as the loop asks for them. What it holds in memory depends on the database:

| Database             | What `cursor` holds in memory                                                               |
| -------------------- | ------------------------------------------------------------------------------------------- |
| Postgres             | Every raw row of the query: the driver reads them all before it hands them over             |
| MySQL and SQL Server | A few hundred raw rows at a time: the driver streams them, holding its connection           |
| SQLite               | A page of 1,000 models at a time, as `lazy` reads them, since its one connection would wait |

Inside a transaction, MySQL and SQL Server read a page at a time too, since a query inside the loop would wait for the
transaction's one connection. A single query reads the rows as they were when it ran, where pages can miss or repeat
rows that change between them. For a very large result on Postgres, use `lazy` or `lazyById`, which hold one page at a
time.

The `chunk`, `each` and `lazy` methods page with a limit and an offset, in the query's order, or by the primary key when
it has none. The `chunkById`, `eachById` and `lazyById` methods, and their `Desc` forms, page by the key instead: each
page starts after the last key of the one before, so rows your closure changes or deletes don't shift the pages. The key
must be among the columns you select, or these methods throw an error before your closure sees a page.

A limit or an offset you give the query still holds: the pages start at the offset and stop once they hold as many rows
as the limit. A page size below 1 throws an error before anything is sent:

```ts
for await (const post of Post.query().orderBy("id").limit(100).lazy(25)) {
    // the first 100 posts, 25 at a time
}
```

For the fastest reads, add [`plain()`](./plain-mode) to the query.

## Pagination

The `paginate` method counts the matching rows, then fetches one page of them:

```ts
const page = await User.query().orderBy("name").paginate(25, pageNumber);
```

If you don't need the total, `simplePaginate` skips the count. It fetches one extra row to find out whether there is a
next page:

```ts
const page = await User.query().orderBy("name").simplePaginate(25, pageNumber);
```

The `cursorPaginate` method pages by the query's order instead, and its pages stay stable while rows are added:

```ts
const page = await Post.query().orderBy("id").cursorPaginate(25, cursor);
```

A page ends after a row, so the order has to tell every row apart. When the query's order doesn't include the primary
key, `cursorPaginate` adds it last, and rows with the same value, or with `NULL`, are each read once. Text that isn't a
cursor from one of its pages, such as a link someone edited, counts as no cursor, so you get the first page.

The cursor holds each order column's value as the database gave it, not as a cast turned it, so the next page compares
like with like: a `date` column's `2005-01-11` on SQLite rather than a time, a decimal sum as the number SQLite
computed. Ordered by a JSON path, such as `settings->theme`, the cursor holds the value at that path and the next page
compares it the way the order sorts it. MySQL doesn't sort a JSON object or list, so a cursor at a row that holds one
at the path is refused there.

Each paginator turns into the usual page JSON, with `data`, `current_page`, `per_page`, `total`, `last_page`, `from`,
`to`, the page URLs and `links`.

Each page also tells you where it stands. The `onFirstPage` and `onLastPage` methods say whether it is the first or the
last page, and `hasMorePages` whether a page follows it. The `hasPages` method says whether there is anything to link
to: it is true on any page but the first, and on a first page with more after it.

The `links` of a `paginate` page list every page while there are only a few. With more, they show the first two and the
last two pages and the three pages either side of the current one, with `...` for each gap. Near the start or the end,
the pages at that end show in one run instead, ten of them by default. The `onEachSide` method changes how many pages
show either side of the current one:

```ts
const page = (await User.query().orderBy("name").paginate(25, pageNumber)).onEachSide(1);
```

If you would like to change the items of a page, the `through` method replaces each one in place and returns the same
page, with its numbers and links as they were:

```ts
page.through((user) => ({ id: user.id, name: user.name }));
```

You may also make a paginator yourself, as in `new LengthAwarePaginator(items, total, perPage, currentPage)`. A current
page below 1 is read as page 1, and a page size below 1 throws an error.

Rather than pass the page number to every call, you may tell the paginators once how to find the current page and URL.
Here `currentRequest()` stands for however your application reaches the request it is handling:

```ts
import { AbstractPaginator } from "folio-orm";

AbstractPaginator.currentPageResolver((pageName) => Number(currentRequest().query[pageName]) || undefined);
AbstractPaginator.currentPathResolver(() => currentRequest().path);
```

## Collections

The `get` method returns a `Collection`. A collection is an `Array`, so every array method works on it, and it adds
methods for working with models.

You may load relations onto every model in it with `load`, `loadMissing` and `loadCount`. The `modelKeys` method returns
the models' primary keys, `find(key)` picks one model by its key, and `contains` tells you whether a model is in the
collection. To narrow a collection by key, use `except`, `only`, `unique`, `diff` and `intersect`.

The `fresh` method reads the models again from the database, and `toQuery` returns a query for exactly these models. The
`makeHidden` and `makeVisible` methods hide or show attributes on every model. There are also general helpers such as
`pluck`, `keyBy`, `groupBy`, `sortBy`, `sum` and `partition`.

A decimal column reads as text, so the helpers that compare values compare numbers and numeric text by their exact
value: `sortBy`, `sortByDesc`, `min`, `max`, `where`, `firstWhere`, `whereIn` and `whereNotIn`. So `"9.50"` sorts before
`"10.00"`, and `where("total", "10")` finds `"10.00"`. The strict operators `===` and `!==` still compare the values
as they are. `avg`, `min` and `max` leave null values out, and `chunk` gives an empty collection for a size of 0 or
less:

```ts
const orders = await Order.query().get(); // totals "9.50", "100.00" and "10.00"

orders.max("total"); // "100.00"
orders.sortBy("total").pluck("total"); // ["9.50", "10.00", "100.00"]
orders.where("total", ">", "9.75").pluck("total"); // ["100.00", "10.00"]
orders.sum("total"); // "119.50"
```

The `sum` method adds decimal text exactly, as the query's `sum` of a decimal column does, so `"0.10"` and `"0.20"` give
`"0.30"`. Once any value is text, the sum is decimal text at the largest scale among the values: `"1.5"` and `"2.25"`
give `"3.75"`. A number beside the text joins by the digits JavaScript prints for it, so `"1.50"` and `0.125` give
`"1.625"`. Numbers alone add up to a number. Null and missing values are left out, and with no value to add the sum
is the number `0`, since an empty collection has no scale to give. `sum` refuses text that isn't a number, such as
`"1,000.00"`, and a value beside text that isn't a finite number. `avg` stays a number, as the query's `avg` is.

## Scopes

### Local Scopes

A local scope is a query method you write in the model. The `scopes()` method returns the model's scopes through
`this.scope()`:

```ts
export class Post extends Model.define("posts", {/* columns */}) {
    static override scopes() {
        return this.scope({
            published: (q) => q.whereNotNull("published_at"),
            ofType: (q, type: string) => q.where("type", type)
        });
    }
}
```

You call a scope like any other builder method. Relation queries have the related model's scopes, and so do eager-load
constraints:

```ts
await Post.query().published().ofType("news").get();

await user.related("posts").published().get();

await User.with({ posts: (q: QueryOf<typeof Post>) => q.published() }).get();
```

A scope returns the query, so it chains with everything else. Calling another model's scope fails to compile. In a
constraint, name the query's type with `QueryOf` to call the related model's scopes. The [models](./models#scopes) page
has the details.

A scope's conditions stay together. When a scope uses `orWhere`, folio puts its conditions in brackets, so the scope
can't widen the conditions before it:

```ts
// scope: (q) => q.whereNotNull("published_at").orWhere("votes", ">", 100)
// where user_id = ? and (published_at is not null or votes > 100)
await Post.where("user_id", user.id).visible().get();
```

The conditions before a scope are kept together the same way, in brackets when they hold an `orWhere`:

```ts
// scope published: (q) => q.whereNotNull("published_at")
// where (user_id = ? or votes > 100) and published_at is not null
await Post.where("user_id", user.id).orWhere("votes", ">", 100).published().get();
```

A scope that starts with `orWhere` joins the conditions before it with `or`, as it reads:

```ts
// scope orPinned: (q) => q.orWhere("pinned", true)
// where user_id = ? or pinned = ?
await Post.where("user_id", user.id).orPinned().get();
```

On a relation query the relation's own conditions still hold, so `user.related("posts").orPinned()` keeps to the
user's posts. To join a whole scope with `or`, pass it to `orWhere` as a closure:

```ts
// where user_id = ? or (published_at is not null or votes > 100)
await Post.where("user_id", user.id)
    .orWhere((q) => q.visible())
    .get();
```

### Global Scopes

A global scope applies to every query of a model. That includes relation loads, `whereHas` subqueries, counts, and mass
updates and deletes. You add one in the model's `booted()` method, and you may leave it out of a single query with
`withoutGlobalScope`:

```ts
export class Post extends Model.define("posts", {/* columns */}) {
    static override booted() {
        this.addGlobalScope("visible", (q) => q.where("hidden", false));
    }
}

await Post.query().withoutGlobalScope("visible").get();
```

### Soft Deletes

When a model has `...column.softDeletes()` among its columns, `delete()` sets the row's `deleted_at` instead of removing
the row, and queries leave those rows out.

To include soft deleted rows in a query, use `withTrashed`. To read only the soft deleted rows, use `onlyTrashed`:

```ts
await Post.withTrashed().get();

await Post.onlyTrashed().get();
```

`onlyTrashed` turns the soft delete condition around, to `deleted_at is not null`, and keeps it apart from your
conditions as the usual one is, so an `orWhere` can't bring back a row that isn't soft deleted:

```ts
// where (status = ? or votes > ?) and deleted_at is not null
await Post.onlyTrashed().where("status", "draft").orWhere("votes", ">", 10).get();
```

The `withoutTrashed` method leaves soft deleted rows out again, after `withTrashed`, after `onlyTrashed` or after
`withoutGlobalScopes()` has left every scope out. Its condition stays apart from yours, so an `orWhere` can't bring a
soft deleted row back:

```ts
// where (status = ? or votes > ?) and deleted_at is null
await Post.withoutGlobalScopes().where("status", "draft").orWhere("votes", ">", 10).withoutTrashed().get();
```

When a query calls more than one of `withTrashed`, `onlyTrashed` and `withoutTrashed`, the last one counts.

The `trashed` method tells you whether a model is soft deleted. The `restore` method brings it back, and `forceDelete`
removes the row for good:

```ts
if (post.trashed()) {
    await post.restore();
}

await post.forceDelete();
```

On a query, `forceDelete` deletes every matching row for good, soft deleted or not. Only the soft delete condition is
left out; your other global scopes still apply. The last switch counts here too: after `onlyTrashed`, `forceDelete`
and `restore` change only the soft deleted rows, and after `withoutTrashed` only the rows that aren't soft deleted:

```ts
await Post.where("votes", 0).forceDelete();

await Post.onlyTrashed().where("votes", 0).forceDelete();

// delete from posts where votes = ? and deleted_at is null
await Post.withTrashed().where("votes", 0).withoutTrashed().forceDelete();
```

The `restoreOrCreate` and `createOrRestore` methods bring back a soft deleted match instead of creating another row.
After `withoutTrashed` they look only among the rows that aren't soft deleted, and after `onlyTrashed` only among the
soft deleted ones.

Calling `withTrashed()`, `onlyTrashed()`, `restore()` or the other soft delete methods on a model without soft deletes
throws, since the call would otherwise read or change every row.

## Query Hooks

The `beforeQuery` method registers a closure that changes the query right before it runs. It runs again for every
statement the query sends: a read, a count or another aggregate, `exists`, each page of a paginator, a chunk or a lazy
loop, and a mass update or delete. What it adds joins your own conditions, ahead of the global scopes, so an `orWhere`
in it can't bring back a soft deleted row:

```ts
const visible = Post.query().beforeQuery((q) => q.where("hidden", false));

await visible.count(); // select count(*) from "posts" where "hidden" = ?
```

The `afterQuery` method registers a closure that gets the models a read returned, before their relations load. If it
returns a value other than `undefined`, that value takes the models' place: the next closure gets it, a list of models
has its relations loaded, and `get()` returns it:

```ts
const popular = await Post.query()
    .with("author")
    .afterQuery((posts) => posts.filter((post) => post.votes > 10))
    .get();
```

## Beyond the Query Builder

If you want plain rows from a model's query, `toBase()` gives you the query as a raw select with the global scopes
applied. Its rows are plain objects, and the model's casts don't run on them.

For a query the models don't cover, `db()` gives you a query builder for any table. Inside `transaction()`, it runs in
the transaction. Its tables and columns aren't checked against your models. The
[connections](./connections#under-the-hood) page shows an example.
