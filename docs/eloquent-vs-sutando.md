# Eloquent vs Sutando: what Sutando is missing

Laravel Eloquent (13.x) compared feature by feature with Sutando, the Eloquent-style ORM for Node, as the starting point
for our own fully typed TypeScript ORM.

**Sources.** All three are read-only clones in `reference/`; Sutando's code was read, never run.

| Source                                      | Branch | Last commit         |
| ------------------------------------------- | ------ | ------------------- |
| Laravel docs                                | 13.x   | 56a449c, 2026-11-24 |
| Laravel framework (Database and Pagination) | 13.x   | 64de808, 2026-11-24 |
| Sutando                                     | main   | 51b8c57, 2026-05-10 |

**Method.**

1. Every feature on the Eloquent doc pages was checked against Sutando's `src/`, its typings (`types/index.d.ts`), its README and its tests. Each finding cites the Eloquent doc heading and the Sutando file and line.
2. A feature is **missing** only when a search found nothing, and the search terms are recorded in each row.
3. The most serious claims were re-checked by hand against the source.

The details are in two files:

- [parts/relationships.md](parts/relationships.md): relationships, eager loading, relation queries, aggregates and related writes.
- [parts/models-and-queries.md](parts/models-and-queries.md): models, retrieving, writing, soft deletes, scopes, events, casts, collections, serialisation, API resources, factories, pagination, the query builder and transactions.

## Totals

| Area               | Features |       Present |      Partial |       Missing |
| ------------------ | -------: | ------------: | -----------: | ------------: |
| Relationships      |       90 |            32 |           21 |            37 |
| Models and queries |      256 |            87 |           50 |           119 |
| **All**            |  **346** | **119 (34%)** | **71 (21%)** | **156 (45%)** |

## What Sutando is missing, by theme

1. **Polymorphic relations.** There are none: no `morphOne`, `morphMany`, `morphTo`, `morphToMany`, `morphedByMany`, morph maps, or the morph query and eager-loading helpers. The word "morph" doesn't appear in `src/`.
2. **Through relations and has-one-of-many.**
    - `hasOneThrough` and `hasManyThrough` exist but can't run, because they call `getDictionaryKey`, which is defined nowhere in `src/`.
    - `latestOfMany`, `oldestOfMany`, `ofMany` and `one()` are missing.
3. **Relation queries.**
    - `whereDoesntHave`, `withWhereHas`, `whereBelongsTo` and `whereAttachedTo` are missing.
    - `has`, `whereHas` and `withCount` ignore the related model's global scopes, so soft-deleted rows are counted.
4. **Control over eager loading.**
    - No `loadMissing`, `without`/`withOnly`, automatic eager loading or `preventLazyLoading`.
    - The nested-array form of `with()` throws.
5. **Many-to-many writes.**
    - `attach` and `sync` can't take per-id pivot data.
    - `toggle`, the `*OrFail` variants, `withPivotValue` and `save`/`create` through the relation are missing.
    - `syncWithPivotValues` and `updateExistingPivot` can't run.
6. **Mass assignment.** Models have no `fillable` or `guarded` (they exist only on pivots), so `fill()`, `create()` and `update()` write every key.
7. **Change tracking.** No `getOriginal`, `wasChanged`, `getChanges` or `isClean`, and the dirty check ignores casts.
8. **Casts.**
    - `array`, `timestamp`, `encrypted`, `hashed`, enum and the `As*` casts are missing.
    - There's no `withCasts`.
    - Custom casts take no parameters.
    - `decimal:N` goes through floats.
9. **Events.** Returning `false` doesn't cancel. There are no observers and no `withoutEvents`.
10. **Pagination.** Only offset paging with a page number. There's no `simplePaginate` or `cursorPaginate`, the JSON has no `from`/`to` or links, and the total is wrong with `groupBy`.
11. **Streaming.** No `chunkById`, `lazy`, `cursor` or `each`.
12. **Transactions.**
    - The transaction is passed by hand (`trx`), and soft delete, `restore`, `forceDelete`, `refresh`, `fresh`, `destroy`, `all` and `load` run outside it.
    - There are no deadlock retries and no `afterCommit`.
13. **Whole areas.** API resources, factories, pruning, `replicate`, model-level `upsert`, strict modes and touching parent timestamps (`touches`) are absent.

## Bugs (wrong behaviour, not missing features)

Checked by hand against the source:

| What                                                                | Where                                     | Effect                                                                                                          |
| ------------------------------------------------------------------- | ----------------------------------------- | --------------------------------------------------------------------------------------------------------------- |
| Calls made through a relation return the relation, not their result | `src/relations/relation.js` (proxy `get`) | `post.comments().find(1)`, `pluck`, `firstOrCreate` … give back the relation; `update` / `delete` never run SQL |
| `exists()` is always true                                           | `src/query-builder.js:84`                 | compares Knex's `first()` (which returns `undefined` when there's no row) with `null`                           |
| Unknown `where*` calls are rewritten as column filters              | `src/builder.js:91`                       | `whereDate('created_at', x)` becomes `where('date', 'created_at', x)`, a wrong query with no error              |
| `increment` / `decrement` interpolate into raw SQL                  | `src/builder.js:200`                      | ``db.raw(`${column} + ${amount}`)``: the column and amount aren't escaped                                       |
| Global scopes skipped                                               | mass `delete()`, `pluck()`, `all()`       | a tenant or soft-delete scope can't be trusted                                                                  |
| Mass assignment overwrites model internals                          | the model's Proxy                         | `update({ table: 'x' })` changes the model's `table` setting                                                    |

## Typing

This matters most, because typing is the reason to build our own.

- **Attributes are `any`.** For example `getAttribute(key): any` and `create(attributes?: any)`; models have no typed columns.
- **Relation names are plain strings** in `with`, `has`, `whereHas`, `load` and `withCount`. Constraint callbacks get `Builder<any>`, and loaded relations, `*_count` and `*_sum_*` never appear in result types.
- **Everything compiles.** `Builder` has a catch-all `[value: string]: any`, so missing methods (`exists`, `orWhereRaw`, `unionAll`, `innerJoin`) type-check and then fail at run time.
- **Some working methods are undeclared:** `attach`, `detach`, `sync`, `withPivot` and `associate`.
- **The well-typed part is narrow:** the relation classes are generic in the related model, and `related()` infers a relation from its name.

## What this means for our ORM

These are takeaways from the comparison, not decisions. The design is ours to settle.

- **Types come from the schema, not `any`.** Columns, relation names, eager-loaded shapes, counts and scope arguments should all be checked by the compiler. The corebanking toolkit already does this on Kysely: typed `with("account.branch")`, and nullability from the foreign key and soft deletes.
- **Missing methods must fail at compile time**, never become a different query. That means no `[key: string]: any` and no `where*` name magic.
- **Every read path applies the global scopes.** That includes relation subqueries, `whereHas` and counts.
- **Implicit transactions** carried with the code, as the corebanking toolkit does: nested transactions as savepoints, `afterCommit`, and deadlock retries.
- **Exact money.** Decimal casts keep strings or integer minor units, never floats.
- **Model instances or plain rows?** If our models are instances, which Sutando got wrong in several ways, we need mass-assignment rules and real change tracking. If they're plain rows, as in the toolkit, most of that problem disappears.
- **Sutando got these right, and they're worth copying:**
    - Laravel's naming: `with`, `withCount`, `whereHas`, `paginate`, `findOrFail`.
    - Relations declared on the model.
    - One `WHERE fk IN (…)` query per relation per nesting level when eager loading, with the closure constraint applied to that query.
