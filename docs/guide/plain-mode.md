# Plain Mode

Calling `plain()` on a query makes it return plain objects instead of models. You would use it to read many rows fast,
when you only need their data. An export, a report, a batch job and an endpoint that only sends data out are all good
places for it:

```ts
const rows = await User.query().where("status", "active").with("posts").withCount("posts").plain().get();

rows[0].posts[0].title;
rows[0].posts_count;
JSON.stringify(rows); // already plain data
```

A plain row is a `PlainRow`, an object whose values TypeScript doesn't know. To give the rows a type, name it:

```ts
type UserRow = { name: string; posts_count: number; posts: { title: string }[] };

const rows = await User.query().with("posts").withCount("posts").plain<UserRow>().get();
rows[0].posts[0].title; // string
```

The type is yours to keep true: folio doesn't compare it with what the query selects.

## What a Plain Row Holds

Each column in a plain row is cast the way the model casts it. Dates are `Date`s, JSON is parsed, and decimals keep
their digits.

Relations you load with `with()` come back as plain objects and arrays. Counts and sums become properties of the row,
and a pivot row is a plain object as well, its columns cast as the pivot model casts them: the `using()` class's casts,
and the `withTimestamps()` columns as `Date`s.

Hidden columns are left out at every depth: each related row loses its own model's hidden columns, a pivot its pivot
class's, whether the row was loaded by `with()`, by a `with()` inside a constraint closure or by `morphWith()`. The
query removes them after it has loaded the relations, since a relation may need them as keys. If you would like to keep
them, pass `hidden: true` to `plain()`:

```ts
const rows = await User.query().with("posts").plain({ hidden: true }).get();
```

A plain query has the same query features as a model query, including scopes, soft deletes, eager-load constraints and
per-parent limits.

## What a Plain Row Leaves Out

A plain row has none of a model's bookkeeping. It has no change tracking, events, accessors, appends, `toJSON()` or
methods. To write a change, use a query:

```ts
await User.where("id", row.id).update({ status: "inactive" });
```

Nothing in a plain row points back at a parent either, so you can always pass a result to `JSON.stringify()` as it is.

## Where It Works

Once you call `plain()`, all of these return plain rows: `get`, `first`, `find`, `findMany`, `sole`, `value`, `pluck`,
`paginate` and the other paginators, `chunk`, `chunkById`, `each`, `eachById`, `lazy`, `lazyById` and `cursor`. The
methods that throw when nothing matches, `firstOrFail`, `findOrFail` (with one key or several), `sole`, `valueOrFail`
and `soleValue`, give the same values and throw the same errors as they do for models. A `withSum` or `withAvg` on a
plain row is a number, as on a model, and a decimal column's sum its exact text.

A path through a polymorphic `morphTo` relation, such as `commentable.author`, needs `morphWith()`.

## When It Helps

A model keeps a copy of each row's original values so it knows what changed, which means models hold about twice the
memory of plain objects. On 100,000 rows read from Postgres, plain mode loads about 20% faster than models and uses
about half the memory.

For a page of 25 rows the difference is a fraction of a millisecond, so models are the right default. Use plain mode
where rows are many and only read.

To measure the difference on your own machine, run the repository's benchmark:

```bash
npm run bench
```
