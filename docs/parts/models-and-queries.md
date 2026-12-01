# Eloquent (apart from relationships) vs Sutando

What Laravel 13.x Eloquent offers apart from relationships, compared with what Sutando 1.8.0-dev.3 implements.

**Sources.**
- Laravel docs: `reference/laravel-docs/`.
- Laravel source, used where a doc line was ambiguous: `reference/laravel-framework/src/Illuminate/`.
- Sutando: `reference/sutando/`.

Every Sutando claim below comes from reading the code and tests. Nothing was run. Paths in the Evidence column are relative to `reference/sutando/` unless they start with a doc name. `d.ts` means `types/index.d.ts`.

**Knex.** Sutando sits on Knex `^3.2.10` (`package.json:98`). The Knex source isn't in the reference set. Where a row says a Knex method is reachable, that rests on two things: the method names Sutando itself forwards or declares, and the Knex 3.x public API.

**Two builders.** Sutando has two builders, and they forward to Knex differently. This matters for most of the query-builder rows.

- **Model builder.** `Model.query()` returns a `Builder` (`src/builder.js`). Its Proxy forwards only a fixed whitelist of Knex methods (`builder.js:44-56`). It also handles its own methods, the aggregates (`:63-73`), macros, local scopes, and any name starting with `where`. A name starting with `where` becomes a *dynamic where* on the snake-cased suffix (`:91-97`). Every other property is `undefined`, so calling it throws `TypeError`.
- **DB builder.** `sutando.connection()` and `sutando.table(t)` return a `QueryBuilder` (`src/query-builder.js`). It re-wraps a whitelist of chainable methods and passes **every other property through to the raw Knex builder** (`query-builder.js:40`). So the whole Knex API is reachable there, but it returns raw rows with no hydration, scopes or timestamps. From a model builder you reach this layer with `builder.getQuery()` (or `builder.query`).

**Typing legend.**

| Label | Meaning |
|---|---|
| typed | Declared in `d.ts` with useful types. |
| loose | Declared, but the parameters or return are `any`, `Function` or `object`, or the type is wrong. |
| any | Not declared. Reachable only through `Builder`'s `[value: string]: any` index signature (`d.ts:690`), so nothing is checked. |
| undeclared | Exists at runtime but isn't in `d.ts`. `Model` and `QueryBuilder` have no index signature, so this is a TS error unless you cast. |
| phantom | Declared in `d.ts` but missing or broken at runtime. |
| n/a | Nothing to type. |

`Model` has no typed attributes: the index signature is commented out at `d.ts:342`. Columns have to be declared by hand in each subclass with `declare`.

---

## 1. Models and conventions

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| Table name | Snake-case plural of the class; `#[Table('my_flights')]` (eloquent.md › Table Names) | **present**. `table` field, or `pluralize(snakeCase(constructor.name))`. The default comes from `constructor.name`, which breaks under minifiers that rename classes. | `src/model.js:33, 227-229`; `test/index.test.js:117-125` | typed (`d.ts:348, 395`) |
| Primary key name | `#[Table(key: 'flight_id')]` (› Primary Keys) | **present**. `primaryKey` field. Composite keys aren't supported, the same as Eloquent. | `model.js:31, 211-217` | typed (`d.ts:346, 383-384`) |
| Key type / incrementing | `#[Table(keyType:, incrementing:)]`, `#[WithoutIncrementing]` (› Primary Keys) | **partial**. `keyType = 'int'` and `incrementing = true`. The PK cast built from `keyType` is only applied when serialising: `getAttribute` checks `this.casts`, not `getCasts()`. | `model.js:35-36, 244-246, 386-393`; `src/concerns/has-attributes.js:366-375, 406-413` | typed (`d.ts:350-351, 392-394`) |
| UUID keys | `HasUuids`, UUIDv7 by default, `newUniqueId()` override (› UUID and ULID Keys) | **partial**. The `HasUniqueIds` mixin switches the key to string and non-incrementing, and fills `uniqueIds()` columns on insert. `newUniqueId()` returns `null` unless you write one, so there is no UUIDv7 generator. | `src/concerns/has-unique-ids.js:1-23`; `src/concerns/unique-ids.js:1-23`; `model.js:423-425`; `test/index.test.js:418-425, 1515-1528` | typed (`HasUniqueIds()` at `d.ts:765-771`, `newUniqueId(): string` at `d.ts:390`) |
| ULID keys | `HasUlids` (› UUID and ULID Keys) | **missing**. Searched `ulid` and `HasUlids`. | — | n/a |
| Extra unique-id columns | `uniqueIds(): ['id', 'discount_code']` (› UUID and ULID Keys) | **present** | `unique-ids.js:8-23` | typed (`d.ts:389`) |
| Timestamps on/off | `#[Table(timestamps: false)]`, `#[WithoutTimestamps]` (› Timestamps) | **present**. `timestamps = false`. | `src/concerns/has-timestamps.js:7, 10-30`; `model.js:408-410, 429-431` | typed (protected, `d.ts:356`) |
| Timestamp column names | `CREATED_AT` / `UPDATED_AT` constants, nullable (› Timestamps) | **present**. Static `CREATED_AT` / `UPDATED_AT`; `null` disables the column. | `has-timestamps.js:3-5, 14-48`; `builder.js:218-232` | undeclared (the statics aren't in `d.ts`; the getters are, at `d.ts:424-425`) |
| Storage date format | `#[Table(dateFormat: 'U')]`, `#[DateFormat]` (› Timestamps) | **partial**. The `dateFormat` field takes **dayjs** tokens (`'YYYY-MM-DD HH:mm:ss'`), not PHP ones, and there's no unix-seconds (`'U'`) storage. | `has-timestamps.js:8`; `has-attributes.js:443-451` | typed (`d.ts:357`) |
| `withoutTimestamps(fn)` | `Model::withoutTimestamps(fn () => ...)` (› Timestamps) | **missing**. Searched `withoutTimestamps`. | — | n/a |
| Connection | `#[Connection('mysql')]` (› Database Connections) | **present**. `connection` field, `Model.on(name)`, `sutando.addConnection(config, name)`, and a per-`createModel` resolver. | `model.js:34, 54-59, 135-137, 223-242`; `src/sutando.js:36-38, 82-96` | typed, but `getConnection(): any` (`d.ts:349, 361, 385-387`) |
| Default attribute values | `protected $attributes = [...]` (› Default Attribute Values) | **partial**. You can declare an `attributes = {...}` field. But JS initialises subclass fields *after* the base constructor has already called `fill()`, so `new Post({...})` throws the passed values away. It works for `Model.query().create()` and for hydrated models. | `model.js:100-110, 161-178`; `has-attributes.js:16` | loose (`protected attributes: any`, `d.ts:343`) |
| Refresh generated columns after a write | `#[Refreshes('name')]` (› Refreshing Attributes After Writes) | **missing**. `save()` never re-reads. Searched `Refreshes`. | `model.js:395-458` | n/a |
| Static query entry | `Flight::where(...)`, `Flight::find(1)`, `Flight::all()` (› Building Queries) | **partial**. Nothing static is forwarded; every query starts with `Model.query()` or `Model.on()`. The only statics are `query`, `on`, `init`, `make` and `extend`. | `model.js:49-98` | typed (`static query<T>()` returns `Builder<T['prototype']>`, `d.ts:360`) |
| Model configuration style | PHP attributes (`#[Table]`, `#[Fillable]`, `#[Hidden]`, `#[Appends]`…) | **partial**. Instance class fields plus statics, or `sutando.createModel(name, { table, casts, attributes, relations, scopes, plugins })`. | `src/sutando.js:120-171` | loose (`createModel(name, options: any)`, `d.ts:247`) |
| `preventSilentlyDiscardingAttributes` | (› Configuring Eloquent Strictness; › Mass Assignment Exceptions) | **missing**. Nothing is ever discarded, because there is no fillable list. Searched `preventSilently`. | `has-attributes.js:131-176` | n/a |
| `preventAccessingMissingAttributes` | `Model::preventAccessingMissingAttributes()` (`Eloquent/Model.php:668`) | **missing**. `getAttribute` returns `undefined` for unknown keys. | `has-attributes.js:178-211` | n/a |
| `Model::shouldBeStrict()` | (`Eloquent/Model.php:600`) | **missing** | — | n/a |

## 2. Retrieving

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| `all()` | `Flight::all()` (eloquent.md › Retrieving Models) | **partial**. `Model.query().all()` exists, but it builds a fresh `newModelQuery()`. That drops global scopes (soft deletes included), `with`, and any constraints already on the builder. | `builder.js:982-984` | typed (`d.ts:688`) |
| `get()` | `->get()` (› Building Queries) | **present**. Applies scopes, hydrates through `newFromBuilder`, eager loads, and returns a `Collection`. | `builder.js:971-980, 1012-1023, 1085-1095` | typed (`Promise<Collection<T>>`, `d.ts:687`) |
| `fresh()` | `$flight->fresh()` (› Refreshing Models) | **partial**. Re-queries by key, with no `$with` argument. It goes through global scopes and returns `undefined` when `!exists`. | `model.js:497-503` | loose (`Promise<this>` hides the `undefined` path, `d.ts:451`) |
| `refresh()` | `$flight->refresh()` (› Refreshing Models) | **partial**. Re-hydrates attributes and reloads loaded relations. It goes through global scopes, so a trashed model can't refresh: the result is `null` and `model.js:512` throws. It also ignores transactions. | `model.js:505-521` | typed (`d.ts:452`) |
| `refreshForUpdate()` | (› Refreshing Models) | **missing** | — | n/a |
| Eloquent Collection results | `Illuminate\Database\Eloquent\Collection` (› Collections) | **present**. `Collection` extends collect.js and is iterable. | `src/collection.js:8, 251-265` | typed (generic `Collection<T>`, `d.ts:697-725`) |
| `chunk()` | `Flight::chunk(200, fn)` (› Chunking Results) | **present**. Offset pages through `forPage`, orders by the PK when there is no order, and stops when the callback returns `false`. | `builder.js:141-172`; `test/index.test.js:1328-1348` | typed (`(rows: Collection<M>) => any`, `d.ts:617`) |
| `chunkById()` | (› Chunking Results) | **missing**. Searched `chunkById`. | — | n/a |
| `lazy()` / `lazyById()` / `lazyByIdDesc()` | (› Chunking Using Lazy Collections) | **missing**. Searched `lazy`. | — | n/a |
| `cursor()` | (› Cursors) | **missing**. Knex `.stream()` is reachable only through `builder.getQuery()`, and returns unhydrated rows. | `query-builder.js:40` | n/a |
| `each()` on a query | `->each(fn)` (queries.md › Streaming Results Lazily) | **missing**. `each` exists only on collections, from collect.js. | `builder.js:37-103` | n/a |
| Subquery select | `addSelect(['last_flight' => Flight::select(...)])` (› Subquery Selects) | **partial**. There is no `addSelect`. `selectSub(query, alias)` accepts a Builder, a Relation or a SQL string (not a closure) and emits `(sql) as alias`. | `builder.js:627-648` | any |
| Subquery ordering | `orderByDesc(Flight::select(...)->limit(1))` (› Subquery Ordering) | **missing**. `orderBy` is forwarded to Knex unchanged, and a Sutando Builder isn't a Knex builder. The only route is `orderByRaw` with hand-built SQL. | `builder.js:53` | typed for `ColumnRef` only (`d.ts:227-232`) |
| `find()` | `Flight::find(1)`, `find([1, 2])` (› Retrieving Single Models / Aggregates) | **present**. A key becomes `where(pk).first()`; an array or Collection goes to `findMany`. | `builder.js:914-934` | typed (overloads, `d.ts:681-684`) |
| `first()` | `->first()` (same) | **present**. Applies scopes and `limit(1)`; returns `null` when there's no row. | `builder.js:814-825` | typed (`d.ts:670`) |
| `firstWhere()` | `Flight::firstWhere('active', 1)` (same) | **missing**. Not defined, and the Builder proxy returns `undefined`. | `builder.js:37-103` | n/a |
| `findOr()` / `firstOr()` | (same) | **missing** on the model builder. `firstOr` exists only on HasManyThrough. | `src/relations/has-many-through.js:142` | n/a |
| `firstOrFail()` / `findOrFail()` | (› Not Found Exceptions) | **present**. Throws `ModelNotFoundError` with the ids; the array form checks the count. | `builder.js:827-853`; `src/errors.js:13-39`; `test/index.test.js:1229-1235` | typed (`d.ts:671-674, 755-761`) |
| `value()` / `valueOrFail()` / `soleValue()` / `sole()` | (› Retrieving Single Column Values) | **missing** | — | n/a |
| `firstOrCreate()` | (› Retrieving or Creating Models) | **present**. Runs `where(attrs).first()`; otherwise creates and saves. There's no mass-assignment filter, and lodash `merge` mutates the caller's `attributes` object. | `builder.js:873-884` | typed (`d.ts:677`) |
| `firstOrNew()` / `findOrNew()` | (same; `findOrNew` is in Eloquent's Builder source) | **present** | `builder.js:855-871` | typed (`d.ts:675-676`) |
| `updateOrCreate()` | (› Updates) | **present**. `firstOrNew`, then `fill(values).save({ client: this.query })`. | `builder.js:886-892` | typed (`d.ts:678`) |
| `createOrFirst()` | (Eloquent Builder source; used by `createOrRestore`) | **missing**. `createOrRestore` calls it, but it's never defined. | `src/soft-deleting-scope.js:67` | n/a |
| Aggregates | `count`, `sum`, `max`, `min`, `avg` (› Retrieving Aggregates) | **present**. The proxy intercepts them and applies scopes; `count()` defaults to `*`. Results go through `Number()`, so `max('created_at')` is `NaN` and DECIMAL sums lose precision. | `builder.js:63-73`; `query-builder.js:152-175` | typed (`Promise<number>`, `d.ts:597-601, 636`) |
| `exists()` / `doesntExist()` | (queries.md › Determining if Records Exist) | **missing**. Not forwarded on the model builder, so it's `undefined`. The DB builder's `exists()` compares Knex `first()` with `null`, but an empty Knex `first()` resolves to `undefined` (the typings admit this at `d.ts:591`), so it always returns `true`. | `builder.js:37-103`; `query-builder.js:84-86` | phantom (declared on `QueryBuilder` and inherited by `Builder`, `d.ts:596`) |
| `pluck()` | `->pluck('title', 'name')` (queries.md › Retrieving a List of Column Values) | **partial**. One column only, with no key column. It skips `applyScopes()`, so global scopes (including soft deletes) are ignored. | `builder.js:936-939` | typed (`Promise<Collection<any>>`, `d.ts:685`) |

## 3. Writing

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| `save()`: insert | `$flight->save()` (eloquent.md › Inserts) | **present**. Runs `saving`, then `creating`, unique ids, timestamps, and `insert([attrs], [pk])`. Sets the PK from the returning value or insertId, then `exists = true`, `created`, `saved`. | `model.js:395-458`; `test/index.test.js:1495-1528` | loose (`save(options?: any)`; the transaction rides in an untyped `options.client`, `d.ts:441`) |
| `save()`: update | (› Updates) | **present**. Writes dirty columns only, bumps `updated_at`, fires `updating`/`updated`, then `syncChanges()`. | `model.js:402-421` | typed (`d.ts:441`) |
| `create()` | `Flight::create([...])` (› Inserts) | **partial**. Only `Model.query().create(attrs)`, with no static form and no mass-assignment filtering. | `builder.js:250-256`; `test/index.test.js:2242-2260` | typed (`Promise<M>`, `d.ts:634`) |
| Model `update()` | `$flight->update([...])` (› Updates) | **present**. Assigns each key through the proxy, then `save()`. Returns `false` when `!exists`. | `model.js:460-470` | loose (`attributes?: any`, `d.ts:442`) |
| `saveOrFail` / `updateOrFail` / `deleteOrFail` | (› Inserts, › Updates, › Deleting Models) | **missing** | — | n/a |
| `wasRecentlyCreated` | (› Updates) | **missing** on Model. Only HasManyThrough mentions it. | `has-many-through.js:117` | n/a |
| Mass update | `Flight::where(...)->update([...])` (› Mass Updates) | **present**. Applies scopes, adds `updated_at`, and fires no events, matching Eloquent. | `builder.js:195-198, 218-232` | loose (`update(attributes: any): Promise<any>`, `d.ts:622`) |
| Model `increment()` / `decrement()` | `$post->increment('reads')` (queries.md › Increment and Decrement) | **present**. Updates the in-memory attribute and fires `updating`/`updated`. There's no `incrementQuietly`. | `model.js:323-351` | loose (typed `Promise<boolean>`, but it returns the Knex result, `d.ts:443-444`) |
| `push()` | `$model->push()` (`Eloquent/Model.php:1377`) | **present** | `model.js:540-558` | typed (`d.ts:453`) |
| `isDirty()` / `getDirty()` | (› Examining Attribute Changes) | **present**. Strict `===` against `original`; the comparison isn't cast-aware. | `has-attributes.js:67-111`; `test/index.test.js:319-339, 1744-1784` | loose (`getDirty(): string[]`, but it returns an object, `d.ts:439-440`) |
| `isClean()` | (same) | **missing**. Searched `isClean`. | — | n/a |
| `wasChanged()` / `getChanges()` | (same) | **missing**. `syncChanges()` fills `changes`, but nothing reads it back. | `has-attributes.js:19, 46-49` | undeclared (`changes` isn't in `d.ts`) |
| `getOriginal()` / `getPrevious()` | (same) | **missing**. `original` is a public field with no getter, and there's no previous snapshot. | `has-attributes.js:17, 41-65` | undeclared |
| Fillable | `#[Fillable([...])]` (› Mass Assignment) | **missing**. `fill()` calls `setAttribute` for every key. Searched `fillable`. | `model.js:369-375` | n/a |
| Guarded / Unguarded | `#[Unguarded]`, `Model::unguard()` (› Allowing Mass Assignment) | **missing**. The only trace is an unused `guarded = []` on Pivot. | `src/pivot.js:5` | n/a |
| JSON keys in mass assignment | `#[Fillable(['options->enabled'])]`, `update(['options->key' => ...])` (› Mass Assignment and JSON Columns) | **missing**. `options->key` would be stored as a literal attribute name. | `has-attributes.js:131-176` | n/a |
| Mass-assignment exception | `MassAssignmentException` (› Mass Assignment Exceptions) | **missing**. No such error class exists. | `errors.js:43-47` | n/a |
| `forceFill()` | (`Eloquent/Model.php`) | **missing** | — | n/a |
| Model `upsert()` | `Flight::upsert($rows, uniqueBy:, update:)` with timestamps (› Upserts) | **missing** on the model builder. The DB builder can reach Knex `onConflict(cols).merge(cols)`, without timestamps. | `query-builder.js:40` | n/a (`onConflict` isn't declared on `QueryBuilder`) |
| `delete()` | `$flight->delete()` (› Deleting Models) | **present**. Fires `deleting`/`deleted`, deletes `where pk = ?`, sets `exists = false`. | `model.js:472-491`; `test/index.test.js:1580-1597` | typed (`d.ts:446`) |
| `destroy()` | `Flight::destroy(1, 2, 3)` (› Deleting an Existing Model by its Primary Key) | **partial**. `Model.query().destroy(ids)` takes varargs, an array or a Collection, loads each model and calls `delete()`. It uses a fresh `newModelQuery()`, so the builder's transaction and global scopes are lost. There's no static form. | `builder.js:941-969` | typed (`d.ts:686`) |
| `forceDestroy()` | (same) | **missing** | — | n/a |
| Mass delete | `Flight::where(...)->delete()` (› Deleting Models Using Queries) | **partial**. It works, but `delete()` never calls `applyScopes()`. On models without SoftDeletes, global scopes (a tenant scope, say) are **not** applied. | `builder.js:234-240` | loose (`Promise<any>`, `d.ts:626`) |
| `truncate()` | `Flight::truncate()` (`Query/Builder.php:4612`) | **partial**. Only on the DB builder, through Knex `truncate()`; it isn't forwarded on the model builder. | `query-builder.js:40`; `builder.js:44-56` | undeclared |

## 4. Soft deletes and pruning

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| Enabling soft deletes | `use SoftDeletes`; `deleted_at` cast to datetime (eloquent.md › Soft Deleting) | **present**. The `compose(Model, SoftDeletes)` mixin adds the global `SoftDeletingScope`, the `DELETED_AT` static and an automatic `datetime` cast. A subclass `casts` field replaces that cast (see design notes). | `src/soft-deletes.js:5-23, 127-133`; `soft-deleting-scope.js:14-19`; `test/index.test.js:1786-1841` | typed (`SoftDeletes()`, `d.ts:773-797`) |
| `delete()` sets `deleted_at` | (same) | **partial**. Sets `deleted_at` and `updated_at`, but through `newModelQuery()` without `options.client`, so it escapes a transaction. The `trashed` hook isn't awaited. | `soft-deletes.js:45-77` | typed |
| `trashed()` | (same) | **present** on soft-delete models. The base `Model.trashed()` calls `getDeletedAtColumn()`, which doesn't exist on plain models, so it throws there. | `soft-deletes.js:99-101`; `model.js:382-384` | typed (`d.ts:450`) |
| Model `restore()` | (› Restoring Soft Deleted Models) | **partial**. Calls `save()` without `options.client`. The `restoring`/`restored` hooks aren't awaited and can't cancel. | `soft-deletes.js:79-93` | typed (`d.ts:449`) |
| Query `restore()` | `Flight::withTrashed()->where(...)->restore()` (same) | **present**. A builder macro: `withTrashed().update({ deleted_at: null })`. | `soft-deleting-scope.js:43-51` | typed (`d.ts:629`) |
| `forceDelete()`, model and query | (› Permanently Deleting Models) | **present**. The model version sets `forceDeleting` and deletes, outside any transaction. The builder `forceDelete()` issues a real delete with no scopes. | `soft-deletes.js:25-53`; `builder.js:246-248` | typed (`d.ts:448, 628`) |
| `withTrashed` / `onlyTrashed` / `withoutTrashed` | (› Querying Soft Deleted Models) | **present**. Macros registered when the scope attaches to a builder. | `soft-deleting-scope.js:21-33, 73-105`; `builder.js:336-344` | typed (`d.ts:630-632`; declared on every Builder, even without the mixin) |
| `restoreOrCreate` / `createOrRestore` | (`Eloquent/SoftDeletingScope.php`) | **partial**. `restoreOrCreate` works; `createOrRestore` calls the undefined `createOrFirst`. | `soft-deleting-scope.js:53-71` | any |
| `restoreQuietly` / `forceDeleteQuietly` | (eloquent.md › Saving a Single Model Without Events) | **missing**. Both call `this.withoutEvents`, which is never defined. | `soft-deletes.js:41-43, 95-97` | phantom (`d.ts:778, 783`) |
| Pruning | `Prunable` + `prunable()` + `pruning()` (› Pruning Models) | **missing**. Searched `prune` and `Prunable`. | — | n/a |
| Mass pruning | `MassPrunable` (› Mass Pruning) | **missing** | — | n/a |
| `model:prune` command | `--model`, `--except`, `--pretend` (› Pruning Models) | **missing**. The CLI has only `init`, `migrate:*` and `model:make`. | `bin/cli.js:56-221` | n/a |

## 5. Copying and comparing

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| `replicate($except)` | (eloquent.md › Replicating Models) | **missing**. Searched `replicate`. | — | n/a |
| `is()` / `isNot()` | (› Comparing Models) | **present**. Compares the key with `===` (so `1` and `'1'` differ), the table and the connection name. | `model.js:560-569` | typed (`is(model: this)`, `d.ts:454-455`) |

## 6. Scopes

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| Global scope class | `implements Scope { apply(Builder, Model) }` (eloquent.md › Writing Global Scopes) | **present**. Extend `Scope` and implement `apply(builder, model)`. | `src/scope.js:1-11`; `builder.js:292-310` | typed (`d.ts:693-695`) |
| Registering in `booted()` | `static::addGlobalScope(new AncientScope)` (› Applying Global Scopes) | **present**. Call the static `addGlobalScope()` from `static boot()`. The registry is keyed by `constructor.name`. | `src/concerns/has-global-scopes.js:8-44`; `model.js:112-133, 264-272` | undeclared (`addGlobalScope` isn't in `d.ts`) |
| `#[ScopedBy]` | (› Applying Global Scopes) | **missing** | — | n/a |
| Anonymous global scopes | `addGlobalScope('ancient', fn)` (› Anonymous Global Scopes) | **partial**. `addGlobalScope` throws `InvalidArgumentError` unless it gets a `Scope` instance. A closure works only per query, through `builder.withGlobalScope('name', fn)`. | `has-global-scopes.js:8-18`; `builder.js:302-306, 336-344` | loose (`scope: string or (() => void)`, `d.ts:643`) |
| `withoutGlobalScope()` | (› Removing Global Scopes) | **present**. By name, or by instance (using `constructor.name`). | `builder.js:346-354` | loose (only `string or number` is allowed, `d.ts:644`) |
| `withoutGlobalScopes()` / `withoutGlobalScopesExcept()` | (same) | **missing** | — | n/a |
| Local scopes | `User::popular()->active()` (› Local Scopes, › Utilizing a Local Scope) | **present**. A `scopePopular(query, ...)` method, or `createModel({ scopes })`, called as `Model.query().popular()`. Scopes work inside `where`/`orWhere` closures. | `model.js:274-282`; `builder.js:83-89, 105-139, 312-318`; `src/utils.js:23-25`; `sutando.js:163-167`; `test/index.test.js:1317-1326` | any (index signature, `d.ts:690`) |
| `#[Scope]` attribute | `#[Scope] protected function popular(...)` (› Local Scopes) | **missing**. The name-prefix convention is the only mechanism; no decorator. | `src/utils.js:23-25` | n/a |
| Higher-order `orWhere` | `User::popular()->orWhere->active()` (› Utilizing a Local Scope) | **missing** | — | n/a |
| Dynamic scopes (parameters) | `User::ofType('admin')` (› Dynamic Scopes) | **present**. Extra arguments are passed after the builder. | `builder.js:316-318` | any |
| Pending attributes | `withAttributes([...], asConditions:)` (› Pending Attributes) | **missing** | — | n/a |
| After-query callbacks | `afterQuery(fn)` (› After Query Callbacks) | **missing** | — | n/a |

## 7. Events

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| Closure listeners | `static::created(fn)` in `booted()` (eloquent.md › Using Closures) | **present**. Static `creating`, `created`, `updating`, `updated`, `saving`, `saved`, `deleting`, `deleted`, plus the soft-delete ones. They're awaited in order and receive `(model, options)`. | `src/concerns/has-hooks.js:7-69`; `src/hooks.js:1-36`; `model.js:395-480`; `test/index.test.js:2161-2316` | loose (`callback: Function`, `d.ts:364-376`) |
| Full event set | `retrieved`, `creating`…`restored`, `trashed`, `forceDeleting`, `replicating` (› Events) | **partial**. No `retrieved` (hydrating fires nothing) and no `replicating`. | `hooks.js:2-16`; `builder.js:1085-1095` | loose (the `Hook` union lacks `forceDeleting`, `d.ts:339`) |
| Cancelling with `return false` | `if ($this->fireModelEvent('saving') === false)` (`Eloquent/Model.php:1439, 1636`) | **missing**. `Hooks.exec` ignores return values. Soft deletes test `execHooks(...) === false` against an un-awaited Promise, which is never `false`. | `hooks.js:26-36`; `soft-deletes.js:26, 80` | n/a |
| `$dispatchesEvents` | (› Events) | **missing** | — | n/a |
| Observers | `User::observe(...)`, `#[ObservedBy]` (› Observers) | **missing**. Searched `observe`. | — | n/a |
| Observers after commit | `ShouldHandleEventsAfterCommit` (› Observers and Database Transactions) | **missing** | — | n/a |
| `withoutEvents(fn)` | (› Muting Events) | **missing**. Soft deletes call it, but it's never defined. | `soft-deletes.js:42, 96` | n/a |
| `saveQuietly`, `deleteQuietly`, `updateQuietly`… | (› Saving a Single Model Without Events) | **missing** | — | n/a |

## 8. Mutators and casts

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| Accessor | `Attribute::make(get: fn ($value) => ...)` (eloquent-mutators.md › Defining an Accessor) | **partial**. `attributeFirstName() { return Attribute.make({ get }) }`. The `Attribute.get(fn)` / `Attribute.set(fn)` shortcuts are broken: the constructor destructures `{get, set}` from its first argument, so `get` becomes `null`, and `set` throws on `null`. A set-only `Attribute` breaks reads, because `getAttribute` calls `caster.get` unconditionally. | `src/casts/attribute.js:7-22`; `has-attributes.js:188-192, 337-339`; `test/repro_accessor.test.js` | loose (`Attribute.make(config: { get?: Function, set?: Function })`, `d.ts:269-273`) |
| Value objects from several attributes | `get: fn ($value, $attributes) => new Address(...)` (› Building Value Objects From Multiple Attributes) | **present**. `get(value, attributes)`. | `has-attributes.js:191`; `test/index.test.js:148-158` | loose |
| Mutator | `Attribute::make(set: fn ($value) => ...)` (› Defining a Mutator) | **present**. `set(value, attributes)`. | `has-attributes.js:138-152` | loose |
| Mutating several attributes | `set:` returning an array (› Mutating Multiple Attributes) | **present**. Returning a plain object spreads it into `attributes`. | `has-attributes.js:33-39, 144-149`; `test/index.test.js:148-158, 249-273` | loose |
| Legacy and native accessors | `getXAttribute` / `setXAttribute` (pre-9 Eloquent) | **present**. `getFirstNameAttribute` / `setFirstNameAttribute`, and plain JS `get`/`set` accessors (the proxy prefers own members). | `has-attributes.js:132-136, 183-186`; `model.js:180-209` | undeclared |
| Accessor caching | `->shouldCache()`, `->withoutObjectCaching()` (› Accessor Caching) | **missing**. The flags are stored but nothing reads them; every access re-runs `get`. | `casts/attribute.js:4-5, 24-34` | undeclared |
| `integer`, `real`, `float`, `double`, `string`, `boolean` | (› Attribute Casting) | **present**. `parseInt`, `parseFloat`, `String`, `Boolean`. Note `Boolean('0')` is `true`. | `has-attributes.js:224-238` | undeclared (`casts` isn't in `d.ts`) |
| `decimal:<precision>` | (same) | **partial**. The cast type is normalised to `'decimal'` before `split(':')`, so the precision is lost and `toFixed(undefined)` rounds to 0 places. It also goes through `parseFloat`, whereas Laravel uses BigDecimal (`HasAttributes.php:1549-1558`). | `has-attributes.js:232-233, 395-396, 453-455` | undeclared |
| `array` | (› Array and JSON Casting) | **missing**. No case: the raw string comes back, and set doesn't stringify. | `has-attributes.js:161-167, 224-259` | undeclared |
| `json` | (same) | **present**. `JSON.parse` on get (returns `null` on bad JSON), `JSON.stringify` on set. | `has-attributes.js:161-163, 239-245`; `test/index.test.js:1843-1875` | undeclared |
| `object` | (same) | **partial**. Parsed on get, but not stringified on set. | `has-attributes.js:161-167, 239` | undeclared |
| `json:unicode` | (› JSON and Unicode) | **missing**. `JSON.stringify` doesn't escape anyway, but the cast name isn't recognised. | `has-attributes.js:400` | undeclared |
| `collection` | (› Attribute Casting) | **present**. Returns a collect.js collection (not the model `Collection`). | `has-attributes.js:165-167, 246-251` | undeclared |
| `AsArrayObject` / `AsCollection` (`nullable`, `using`, `of`) | (› Array Object and Collection Casting) | **missing** | — | n/a |
| `AsEnumCollection` / `AsEnumArrayObject` | (› Casting Arrays of Enums) | **missing** | — | n/a |
| Enum cast | `'status' => ServerStatus::class` (› Enum Casting) | **missing**. Searched `enum`. | — | n/a |
| `date` / `datetime` | (› Date Casting) | **present**. A JS `Date`; `date` is start-of-day in the process time zone. Setting one accepts a `Date`, a string or unix seconds. | `has-attributes.js:169-171, 252-256, 457-476` | undeclared |
| `immutable_date` / `immutable_datetime` | (same) | **missing**. The raw value is returned. | `has-attributes.js:400` | undeclared |
| `timestamp` | (› Attribute Casting) | **missing**. It calls `this.asTimestamp`, which isn't defined, so it throws `TypeError`. | `has-attributes.js:257-258` | undeclared |
| `encrypted`, `encrypted:array/collection/object`, `AsEncrypted*` | (› Encrypted Casting) | **missing**. Searched `encrypt`. | — | n/a |
| `hashed` | (› Attribute Casting) | **missing** | — | n/a |
| `AsStringable` / `AsFluent` / `AsUri` | (› Stringable Casting) | **missing** | — | n/a |
| `AsVector` | (› Vector Casting) | **missing** | — | n/a |
| `AsBinary::uuid()` / `ulid()` | (› Binary Casting) | **missing** | — | n/a |
| Nulls not cast | (› Attribute Casting warning) | **present** | `has-attributes.js:220-222` | n/a |
| `mergeCasts()` | (› Attribute Casting) | **missing**. Searched `mergeCasts`. | — | n/a |
| Query-time casts | `->withCasts([...])` (› Query Time Casting) | **missing**. Searched `withCasts`. | — | n/a |
| Custom cast class | `implements CastsAttributes { get(); set(); }` (› Custom Casts) | **partial**. A class extending `CastsAttributes` with **static** `get(model, key, value, attributes)` / `set(...)`, so there's no per-cast instance state. The cast cache is keyed by class name, so two cast classes with the same name collide. | `src/casts-attributes.js:1-15`; `has-attributes.js:157-159, 261-263, 377-404, 419-421`; `test/index.test.js:542-555` | loose (`static get(): any; static set(): void` with no parameters, `d.ts:275-279`) |
| Multi-column value-object cast | `set()` returning an array (› Value Object Casting) | **missing**. The return value of `set` is stored under the one key. | `has-attributes.js:157-173` | n/a |
| Value-object caching and syncing | (› Value Object Caching) | **missing** | — | n/a |
| `SerializesCastableAttributes` | (› Array / JSON Serialization) | **missing**. Serialising calls `castAttribute`, which returns whatever `get` returned. | `has-attributes.js:302-325` | n/a |
| `CastsInboundAttributes` | (› Inbound Casting) | **missing** | — | n/a |
| Cast parameters | `AsHash::class.':sha256'` (› Cast Parameters) | **missing**. Casts are class references with no arguments. | `has-attributes.js:419-421` | n/a |
| `ComparesCastableAttributes` | (› Comparing Cast Values) | **missing** | — | n/a |
| `Castable` / anonymous cast classes | `castUsing()` (› Castables) | **missing** | — | n/a |

## 9. Collections (eloquent-collections.md › Available Methods)

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| `append` | `append($attributes)` | **present** | `collection.js:193-197` | typed (`d.ts:716`) |
| `contains` | `contains($key, $op, $value)` | **present**. A model means `is()`; a scalar compares keys; two or more args go to collect.js. | `collection.js:75-90` | loose (`key: Model or any`, `d.ts:707`) |
| `diff` | | **present** | `collection.js:92-104` | typed (`d.ts:708`) |
| `except` | | **present** | `collection.js:106-110` | typed (`d.ts:709`) |
| `find` | `find($key)` | **present**. Takes a key, a model or an array. | `collection.js:138-159` | loose (returns `any`, `d.ts:712`) |
| `findOrFail` | | **missing** | — | n/a |
| `fresh` | `fresh($with)` | **present** | `collection.js:161-179` | typed (`d.ts:713`) |
| `intersect` | | **present** | `collection.js:112-128` | typed (`d.ts:710`) |
| `load` | | **present** (needs relationships) | `collection.js:9-18` | typed (`d.ts:698`) |
| `loadMissing` | | **missing** | — | n/a |
| `modelKeys` | | **present** | `collection.js:71-73` | typed (`d.ts:706`) |
| `makeVisible` / `makeHidden` | | **present**. Per model; `makeHidden` inherits the no-op on an empty `hidden` list (§10). | `collection.js:181-191` | typed (`d.ts:714-715`) |
| `mergeVisible` / `mergeHidden` | | **missing** | — | n/a |
| `only` | | **present** | `collection.js:199-207` | typed (`d.ts:717`) |
| `partition` | | **present**. Inherited from collect.js. | `collection.js:8` | typed (collect.js `BaseCollection`) |
| `setAppends` / `setVisible` / `setHidden` | | **missing** on Collection (they exist on Model). | — | n/a |
| `toQuery` | | **missing** in practice. `model instanceof modelName` uses a string (a `TypeError` for any non-empty collection), and it calls an undefined `whereKey`, which the proxy turns into `where('key', ...)`. | `collection.js:221-237`; `builder.js:91-97` | phantom (`toQuery(): Builder`, `d.ts:719`) |
| `unique` | | **present** | `collection.js:130-136` | typed (`d.ts:711`) |
| `withoutAppends` | | **missing** | — | n/a |
| Custom collections | `newCollection()` override, `#[CollectedBy]` (› Custom Collections) | **partial**. `Model.newCollection()` exists, but `Builder.get()` and `hydrate()` always build `new Collection(...)`, so query results ignore the override. | `model.js:289-291`; `builder.js:979, 1085-1095` | typed (`d.ts:414`) |

## 10. Output: serialisation

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| `toArray()` | (eloquent-serialization.md › Serializing to Arrays) | **present** as `toData()`: attributes plus loaded relations, recursively. | `model.js:353-355`; `src/concerns/has-relations.js:42-61` | loose (`toData(): any`, `d.ts:433`) |
| `attributesToArray()` | (same) | **present** as `attributesToData()` | `has-attributes.js:268-332` | loose (`d.ts:434`) |
| `toJson()` and string casting | (› Serializing to JSON) | **present**. `toJSON()` (so `JSON.stringify(model)` works), `toJson(...args)` (passes replacer/space through), and `toString()`. | `model.js:357-367`; `collection.js:239-249`; `test/index.test.js:192-196` | typed (`d.ts:436-438`) |
| Hidden | `#[Hidden(['password'])]`, which also hides relations (› Hiding Attributes From JSON) | **partial**. The `hidden` field applies to columns and relation names. But a hidden key that has an accessor is put back (or its accessor is called with `undefined`), and appended attributes ignore `hidden`. | `has-attributes.js:273-290, 327-329`; `has-relations.js:45-51` | typed (`d.ts:359`) |
| Visible | `#[Visible([...])]` (same) | **present** | `has-attributes.js:278-280`; `has-relations.js:49-51`; `test/index.test.js:199-202` | typed (`d.ts:358`) |
| `makeVisible` | (› Temporarily Modifying Attribute Visibility) | **present** | `src/concerns/hides-attributes.js:9-18` | typed (`d.ts:412`) |
| `makeHidden` | (same) | **partial**. It only adds keys when `hidden` is already non-empty, so on a model with no hidden list it does nothing. | `hides-attributes.js:20-27` | typed (`d.ts:413`) |
| `mergeVisible` / `mergeHidden` | (same) | **missing** | — | n/a |
| `setVisible` / `setHidden` | (same) | **present** | `hides-attributes.js:37-45`; `test/index.test.js:222-247` | undeclared |
| Appends | `#[Appends]`, `append()`, `setAppends()` (› Appending Values to JSON) | **present**. `appends` field, `append(...keys)`, `setAppends()`. The accessor receives `null` as the value. | `has-attributes.js:20-31, 327-329`; `test/index.test.js:249-273` | typed (`d.ts:403-404`; the `appends` field is undeclared) |
| `mergeAppends` / `withoutAppends` | (› Appending at Run Time) | **missing** | — | n/a |
| Default date serialisation | ISO-8601 UTC; override `serializeDate()` (› Date Serialization) | **present**. `dayjs(date).toISOString()` (millisecond precision); overridable. Applies to timestamps and `date`/`datetime` casts. | `has-attributes.js:292-300, 318-320, 355-357` | typed (`serializeDate(date: any)`, `d.ts:445`) |
| Per-attribute date format | `'date:Y-m-d'`, `'datetime:Y-m-d H:00'` (› Customizing the Date Format per Attribute) | **partial**. Uses dayjs tokens, and `value.split(':')[1]` cuts any format that contains `:`, so `datetime:YYYY-MM-DD HH:mm` becomes `YYYY-MM-DD HH`. | `has-attributes.js:322-324, 423-429` | undeclared |

## 11. Output: API resources (eloquent-resources.md)

Sutando has no resource layer: searching `src/` and `types/` for `resource`, `Resource` and `whenLoaded` finds nothing. The nearest substitutes are overriding `toData()` and the process-wide `Paginator.setFormatter()`.

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| `JsonResource`, `toArray($request)` | (› Concept Overview, › Writing Resources) | **missing** | — | n/a |
| `ResourceCollection`, custom collections, `preserveKeys` | (› Resource Collections) | **missing** | — | n/a |
| Conditional attributes: `when`, `mergeWhen`, `whenHas`, `whenNotNull` | (› Conditional Attributes) | **missing** | — | n/a |
| Conditional relationships: `whenLoaded`, `whenCounted`, `whenPivotLoaded` | (› Conditional Relationships) | **missing** (depends on relationships) | — | n/a |
| Data wrapping: `$wrap`, `withoutWrapping()` | (› Data Wrapping) | **missing** | — | n/a |
| Pagination in resources (`links`/`meta`, `paginationInformation`) | (› Pagination) | **missing**. Only the global `Paginator.setFormatter`. | `src/paginator.js:4-18, 91-104` | n/a |
| Meta data: `with()`, `additional()` | (› Adding Meta Data) | **missing** | — | n/a |
| JSON:API resources | (› JSON:API Resources) | **missing** | — | n/a |
| Resource responses: `response()`, `withResponse()` | (› Resource Responses) | **missing** | — | n/a |

## 12. Factories (eloquent-factories.md)

There is no factory code: searched `factory` (apart from `connectorFactory`), `faker`, `sequence` and `recycle`. `Model.make(attrs)` and `make()` / `makeCollection()` hydrate models from plain objects (`model.js:69-98`; `src/index.js:17-40`), but they aren't factories.

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| Factory definitions and discovery | `definition()`, `HasFactory` (› Defining Model Factories) | **missing** | — | n/a |
| States, including `trashed()` | (› Factory States) | **missing** | — | n/a |
| Callbacks: `afterMaking`, `afterCreating` | (› Factory Callbacks) | **missing** | — | n/a |
| `make`, `create`, `count`, overriding attributes | (› Creating Models Using Factories) | **missing** | — | n/a |
| Sequences | (› Sequences) | **missing** | — | n/a |
| Relationships: `has`, `for`, `hasAttached`, magic methods, polymorphic | (› Factory Relationships) | **missing** | — | n/a |
| Relationships inside definitions | (› Defining Relationships Within Factories) | **missing** | — | n/a |
| `recycle()` | (› Recycling an Existing Model for Relationships) | **missing** | — | n/a |

## 13. Pagination (pagination.md)

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| `paginate()` | `paginate($perPage, $columns, $pageName, $page)`, with the page read from the request (› Paginating Eloquent Results) | **partial**. `paginate(page, perPage)`: the caller passes the page (nothing reads a request), and the argument order is reversed. It runs a separate count with order and select cleared. With `groupBy`, the total is the first group's count. | `builder.js:986-1010`; `query-builder.js:126-142, 152-155`; `test/index.test.js:1350-1456` | typed (`d.ts:608, 689`) |
| `simplePaginate()` | (› Simple Pagination) | **missing**. `Paginator.setItems` already works out `hasMore` from an over-fetched page, but nothing uses it that way. | `paginator.js:35-41` | n/a |
| `cursorPaginate()` | (› Cursor Pagination) | **missing** | — | n/a |
| Per-page setting | `$perPage` argument or model property | **present**. Argument, or the model's `perPage` (default 15). | `model.js:37`; `builder.js:988` | typed (`d.ts:352`) |
| Page name and several paginators | `$pageName` (› Multiple Paginator Instances per Page) | **missing** | — | n/a |
| `withPath` / `appends` / `withQueryString` / `fragment` | (› Customizing Pagination URLs) | **missing**. The paginator has no path or URL concept. | `paginator.js:1-114` | n/a |
| JSON shape | `current_page, data, first_page_url, from, last_page, last_page_url, links, next_page_url, path, per_page, prev_page_url, to, total` (› Converting Results to JSON; `LengthAwarePaginator.php:206-222`) | **partial**. `{ current_page, data, per_page, total, last_page, count }`. No `from`, `to`, URLs or `links`. `Paginator.setFormatter(fn)` swaps the shape for every paginator in the process. | `paginator.js:12-18, 91-104`; `test/index.test.js:2318-2350` | typed (generic `Paginator<T, K>` whose default `K` matches the shape, `d.ts:727-754`) |
| Basic instance methods | `count`, `currentPage`, `firstItem`, `lastItem`, `lastPage`, `perPage`, `total`, `hasMorePages`, `onFirstPage`, `items` (› Paginator / LengthAwarePaginator Instance Methods) | **present** | `paginator.js:43-89` | typed (`d.ts:737-752`; `onFirstPage` undeclared) |
| Remaining instance methods | `hasPages`, `onLastPage`, `url`, `nextPageUrl`, `previousPageUrl`, `getUrlRange`, `getOptions`, `getPageName`/`setPageName`, `through`, `links`/`onEachSide` (same) | **missing** | — | n/a |
| Iterating a paginator | "paginator instances are iterators" (› Displaying Pagination Results) | **missing**. There's no `[Symbol.iterator]`; use `items()`. | `paginator.js:1-114` | phantom (`[Symbol.iterator]`, `d.ts:753`) |
| Building a paginator by hand | `new LengthAwarePaginator(...)` (› Manually Creating a Paginator) | **present**. `new Paginator(items, total, perPage, page, options)`, plus `makePaginator(Model, json)` to rehydrate the JSON shape. | `paginator.js:20-33`; `index.js:17-40` | typed (`d.ts:737, 812`) |

## 14. Query builder (queries.md)

"Model builder" means `Model.query()` and "DB builder" means `sutando.table()`; see the note at the top.

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| DB builder reads | `DB::table()->get/first/firstOrFail/value/soleValue/find` (› Retrieving a Single Row / Column) | **partial**. `get`, `first` (Knex) and `find` (with `id` hard-coded) exist. `firstOrFail`, `value` and `soleValue` don't. | `query-builder.js:76-82, 40` | typed (`d.ts:590-592`) |
| Raw expressions | `DB::raw`, `selectRaw`, `whereRaw`/`orWhereRaw`, `havingRaw`/`orHavingRaw`, `orderByRaw`, `groupByRaw` (› Raw Methods) | **partial**. `connection.raw()` (Knex) works, and `whereRaw`, `havingRaw`, `orderByRaw` and `groupByRaw` are forwarded on the model builder. There's no `selectRaw` (use `select(db.raw(...))`). `orWhereRaw` and `orHavingRaw` exist only on the DB builder. | `builder.js:45-53`; `query-builder.js:40` | typed on `QueryBuilder` (`d.ts:487-489, 540-541, 579, 582, 589`); `orWhereRaw`/`orHavingRaw` are phantom on `Builder` |
| `select` / `distinct` / `addSelect` | (› Specifying a Select Clause) | **partial**. `select` and `distinct` are forwarded; there's no `addSelect`. | `builder.js:45, 54` | typed (`d.ts:473-477`) |
| Basic `where` | `where(col, op, val)`, `where(col, val)`, an array of conditions (› Where Clauses) | **present**. Knex `where`, including the object form `where({ a: 1 })` in place of Laravel's array-of-arrays. | `builder.js:105-121` | typed (`WhereMethod`, `d.ts:71-81`) |
| `orWhere` and grouping closures | (› Or Where Clauses, › Logical Grouping) | **present**. The closure receives the Sutando builder, so scopes work inside it. | `builder.js:105-139`; `test/index.test.js:1193-1204` | typed |
| `whereNot` / `orWhereNot` | (› Where Not Clauses) | **present**. Knex; the closure form receives a raw Knex builder. | `builder.js:46` | typed (`d.ts:483-485`) |
| `whereAny` / `whereAll` / `whereNone` | (› Where Any / All / None Clauses) | **missing**. Because the names start with `where`, the proxy turns them into `where('any', ...)` and so on, which is wrong SQL or an error. | `builder.js:91-97` | any |
| JSON wheres | `col->path`, `whereJsonContains`, `whereJsonDoesntContain`, `whereJsonContainsKey`, `whereJsonLength` (› JSON Where Clauses) | **partial**. No `->` paths. Knex's own `whereJsonObject`, `whereJsonPath`, `whereJsonSupersetOf` and `whereJsonSubsetOf` are forwarded. The Laravel names fall into the dynamic-where trap. | `builder.js:49, 91-97` | typed under other Knex names (`d.ts:523-534`) |
| `whereLike` / `orWhereLike` / `whereNotLike` | (› Additional Where Clauses) | **partial**. `whereLike`, `orWhereLike` and `whereILike` are forwarded; `whereNotLike` is missing (dynamic-where trap). | `builder.js:48` | any |
| `whereIn` / `whereNotIn` and `or` forms | (same) | **present** | `builder.js:46` | typed (`d.ts:499-502`) |
| `whereBetween` / `whereNotBetween` and `or` forms | (same) | **present** | `builder.js:47` | typed (`d.ts:504-509`) |
| `whereBetweenColumns` / `whereValueBetween` and negations | (same) | **missing** | — | n/a |
| `whereNull` / `whereNotNull` and `or` forms | (same) | **present** | `builder.js:46` | typed (`d.ts:511-514`) |
| `whereNullSafeEquals` | (same) | **missing** | — | n/a |
| `whereDate`, `whereMonth`, `whereDay`, `whereYear`, `whereTime` | (same) | **missing**. Dynamic-where trap: `whereDate('created_at', x)` becomes `where('date', 'created_at', x)`. | `builder.js:91-97` | any |
| `wherePast`, `whereFuture`, `whereToday`, `whereBeforeToday`, `whereAfterToday`, `whereNowOr*` | (same) | **missing** | — | any |
| `whereColumn` / `orWhereColumn` | (same) | **partial**. `whereColumn` is forwarded; `orWhereColumn` is `undefined` on the model builder (DB builder only). | `builder.js:45` | phantom for `orWhereColumn` on `Builder` (`d.ts:516-521`) |
| Dynamic wheres | `whereEmail('x')` (`Query\Builder::dynamicWhere`) | **present**. Any `whereFooBar(...)` becomes `where('foo_bar', ...)`. AND only, with no `whereAAndB`. | `builder.js:91-97` | any |
| `whereExists` and its negations | (› Where Exists Clauses) | **partial**. Forwarded to Knex. The callback receives a raw Knex builder, and a Sutando Builder has to be unwrapped first (`.getQuery().connector`), which Sutando does itself at `builder.js:508`. | `builder.js:46-47, 503-511` | typed (`d.ts:494-497`) |
| Subquery where clauses | `where(fn ($q) => $q->select(...)..., 'Pro')`, `where('amount', '<', $sub)` (› Subquery Where Clauses) | **partial**. Works only by passing a raw Knex builder or a raw expression as the value; no closure-as-subquery. | `builder.js:118` | typed (`Expression` accepts a QueryBuilder, `d.ts:20`) |
| Full-text wheres | `whereFullText` (› Full Text Where Clauses) | **missing** (dynamic-where trap) | — | any |
| Vector similarity | `whereVectorSimilarTo`, `orderByVectorDistance` (› Vector Similarity Clauses) | **missing** | — | n/a |
| `when` / `unless` | (› Conditional Clauses) | **missing**. On the DB builder, Knex `modify(fn, ...args)` is the nearest equivalent. | `query-builder.js:40` | n/a |
| `tap` / `pipe` | (› Reusable Query Components) | **missing**. On the DB builder only, through Knex `modify`. | — | n/a |
| `orderBy` / `orderByDesc` | (› The orderBy Method) | **partial**. `orderBy` is forwarded, including the array form; there's no `orderByDesc`. | `builder.js:53` | typed (`d.ts:227-232, 578`) |
| `latest` / `oldest` | (› The latest and oldest Methods) | **present**. Defaults to `CREATED_AT`. | `builder.js:894-912` | typed (`d.ts:679-680`) |
| `inOrderOf` | (› Sequence Ordering) | **missing** | — | n/a |
| `inRandomOrder` | (› Random Ordering) | **missing**. Commented out of the forward list, and its test is commented out too. | `builder.js:53`; `test/index.test.js:1486-1489` | n/a |
| `reorder` / `reorderDesc` | (› Removing Existing Orderings) | **partial**. Knex `clearOrder()` is forwarded, but it takes no replacement order. | `builder.js:55` | any |
| `groupBy` / `groupByRaw` | (› The groupBy and having Methods) | **present** | `builder.js:51` | typed (`d.ts:581-582`) |
| `having`, `orHaving`, `havingBetween` | (same) | **partial**. `having`, `havingRaw` and `havingBetween` are forwarded. `orHaving` and the `having{In,Null,Exists}` family exist only on the DB builder. | `builder.js:52` | typed on `QueryBuilder` (`d.ts:536-561`); phantom on `Builder` for the unforwarded ones |
| `limit` / `offset` / `take` / `skip` / `forPage` | (› Limit and Offset) | **present** | `builder.js:53, 187-189, 806-812` | typed (`d.ts:602-607, 666-669`) |
| Inner, left, right and cross joins with `JoinClause` | (› Joins, › Advanced Join Clauses) | **present** (Knex). `join`, `leftJoin`, `leftOuterJoin`, `rightJoin`, `rightOuterJoin`, `crossJoin` and `joinRaw`, with Knex's join builder (`on`/`orOn`/`andOn`). `innerJoin`, `outerJoin` and `fullOuterJoin` exist only on the DB builder. | `builder.js:50` | typed (`d.ts:203-211, 567-576`) |
| `joinSub` / `leftJoinSub` / `rightJoinSub` | (› Subquery Joins) | **missing**. Only `joinRaw`, or a raw Knex subquery as the table. | `builder.js:50` | n/a |
| `joinLateral` / `leftJoinLateral` | (› Lateral Joins) | **missing**. Knex has no lateral-join builder; only `joinRaw`. | — | n/a |
| `union` / `unionAll` | (› Unions) | **partial**. `union` is forwarded and takes Knex callbacks or builders (not Sutando Builders); `unionAll` exists only on the DB builder. | `builder.js:54` | typed (`d.ts:563-565`); `unionAll` phantom on `Builder` |
| `insert` | (› Insert Statements) | **present**. `insert(rows)` is forwarded with no timestamps, the same as Laravel. | `builder.js:191-193`; `test/index.test.js:1557-1570` | loose (`attributes: any`, `d.ts:593, 621`) |
| `insertGetId` | (› Auto-Incrementing IDs) | **partial**. `insert(row, ['id'])` returns Knex's driver-specific result: `[id]` on MySQL/SQLite, `[{id}]` on Postgres. `save()` handles both. | `model.js:435-439` | loose |
| `insertOrIgnore` | (› Insert Statements) | **partial**. DB builder only, via Knex `onConflict().ignore()`. | `query-builder.js:40` | undeclared |
| `insertUsing` | (same) | **missing** | — | n/a |
| `upsert` | (› Upserts) | **partial**. DB builder only, via Knex `onConflict(uniqueBy).merge(update)`. | `query-builder.js:40` | undeclared |
| `update` | (› Update Statements) | **present** | `builder.js:195-198`; `query-builder.js:190-192` | loose (`d.ts:594, 622`) |
| `updateOrInsert` | (› Update or Insert) | **missing** | — | n/a |
| Updating JSON columns | `update(['options->enabled' => true])` (› Updating JSON Columns) | **missing** | — | n/a |
| `increment` / `decrement` with extra columns | (› Increment and Decrement) | **present**. The model builder builds ``db.raw(`${column} + ${amount}`)`` with no quoting or binding, which is an injection risk if `amount` comes from input. The DB builder uses Knex's bound `increment`. | `builder.js:200-216` | loose (`d.ts:623-624`) |
| `incrementEach` / `decrementEach` | (same) | **partial**. Missing on the model builder. On the DB builder, Knex's `increment({ a: 1, b: 2 })` object form does the same job. | `query-builder.js:40` | undeclared |
| `delete` | (› Delete Statements) | **present**, but see the scope caveat in §3. | `builder.js:234-240` | loose |
| `lockForUpdate` / `sharedLock` | (› Pessimistic Locking) | **partial**. Available on the model builder under the Knex names `forUpdate()` / `forShare()` (tested); no Laravel aliases. | `builder.js:54`; `test/index.test.js:1237-1297` | any (not declared on `QueryBuilder`) |
| `dd` / `dump` / `dumpRawSql` / `ddRawSql` | (› Debugging) | **missing**. On the DB builder there's Knex `.debug()`. | — | n/a |
| `toSql` | (`Query/Builder.php:3524`) | **present**. `Builder.toSql()` applies scopes to a clone and returns Knex's `{ sql, bindings }`; the DB builder has `toSQL()`. | `builder.js:605-609`; `query-builder.js:148-150` | loose (`toSql(): object`, `d.ts:658`) |
| `toRawSql` | (`Query/Builder.php:3536`) | **partial**. No method. `builder.getQuery().toQuery()` reaches Knex's interpolated SQL. The proxy's `toString()` resolves to `Object.prototype.toString`. | `query-builder.js:10-14, 40` | undeclared |

## 15. Transactions (database.md › Database Transactions)

| Feature | Eloquent API | Sutando | Evidence | Typing |
|---|---|---|---|---|
| `DB::transaction(closure)` | (› Database Transactions) | **present**. `sutando.transaction(cb, conn)` and `connection.transaction(cb)` wrap Knex's `transaction(handler)`: commit on resolve, roll back on throw. The callback receives the trx wrapped as a Sutando QueryBuilder. | `sutando.js:44-46, 102-104`; `query-builder.js:66-74`; `test/index.test.js:1385-1401` | loose (`(trx: Trx) => Promise<any>` returning `any`, `d.ts:243, 262, 585`) |
| Deadlock retries (`attempts:`) | (› Handling Deadlocks) | **missing**. No attempts parameter, and Knex's transaction config (isolation level, `readOnly`) can't be passed through either. | `query-builder.js:66-74` | n/a |
| Manual begin / commit / rollback | `DB::beginTransaction()`, `commit()`, `rollBack()` (› Manually Using Transactions) | **partial**. `sutando.connection().beginTransaction()` returns a wrapped Knex trx with `commit()` and `rollback()`. The static `sutando.beginTransaction()` calls `transaction()` with no callback and returns `undefined`. | `query-builder.js:56-59, 66-74`; `sutando.js:40-42, 98-100` | phantom for the static (`Promise<Trx>`, `d.ts:242`); typed for the instance (`d.ts:13-16, 584`) |
| Models joining the transaction | The DB facade's transaction covers both the query builder and Eloquent (› Manually Using Transactions note) | **partial**. Only explicit threading works: `Model.query(trx)`, `save({ client: trx })`, `delete({ client })`, `increment(..., { client })`; `create`, `firstOrCreate` and `updateOrCreate` reuse the builder's query. But soft delete, model `forceDelete`, `restore`, `refresh`, `fresh`, `destroy`, `all` and `load` all open fresh queries on the default connection. `model.transacting(trx)` sets `this.trx`, which nothing reads. | `model.js:49-52, 332, 377-380, 397, 483, 497-521`; `soft-deletes.js:47, 56, 88`; `builder.js:250-256, 879-891, 960, 983` | loose (`client?: AnyQueryBuilder` on `query`, `d.ts:360`; `options?: any` elsewhere; `transacting` undeclared) |
| Nested transactions (savepoints) | Nested `DB::transaction` (Laravel nests with savepoints) | **present** (Knex). Calling `transaction(cb)` or `beginTransaction()` on a trx wrapper calls Knex `trx.transaction()`, which creates a savepoint. | `query-builder.js:56-74` | typed (same `Trx`) |
| `DB::afterCommit` / after-rollback callbacks | (`DatabaseTransactionsManager.php:215-253`; queues.md `afterCommit`) | **missing**. No callback registry; Knex only exposes `trx.executionPromise` and `isCompleted()`. | — | n/a |
| Model events after commit | `ShouldHandleEventsAfterCommit` (eloquent.md › Observers and Database Transactions) | **missing**. Hooks run inline inside `save()`. | `model.js:400-455` | n/a |

---

## Counts

Counted over every table row above:

| Status | Rows |
|---|---|
| present | 87 |
| partial | 50 |
| missing | 119 |
| **total** | **256** |

---

## Biggest gaps

1. **No mass-assignment protection.** There's no `fillable`/`guarded`/`unguard` and no `MassAssignmentException`. `fill()`, `create()` and `update()` write every key through the proxy, and that includes model internals. `update({ table: 'x' })` changes the model's `table` field (`model.js:194-205, 369-375, 465-467`). For a banking app this is the first thing to build.
2. **The model builder forwards only a whitelist to Knex, and the typings claim everything.** Unknown methods are `undefined`. Any unknown `where*` name (`whereDate`, `whereAny`, `whereFullText`, `whereJsonContains`, `whereNotLike`) silently becomes `where('<snake suffix>', ...)` (`builder.js:44-97`). Meanwhile `Builder` inherits the full `QueryBuilder` typing plus a `[value: string]: any` index signature (`d.ts:615, 690`). So `orWhereRaw`, `unionAll`, `innerJoin`, `orHaving` and `exists()` type-check and then fail at runtime.
3. **Transactions are explicit and leak.** The trx has to be threaded by hand. Soft delete, `restore`, `forceDelete`, `refresh`, `fresh`, `destroy`, `all` and `load` ignore it. `sutando.beginTransaction()` returns `undefined`. There are no deadlock retries and no `afterCommit` or after-commit events (§15).
4. **Global scopes aren't applied consistently.** Mass `delete()` and `pluck()` skip `applyScopes()`, `all()` and `destroy()` start from scope-less queries, and closures can't be registered with `addGlobalScope` (`builder.js:234-240, 936-939, 960, 982-984`; `has-global-scopes.js:8-18`). A tenant scope can't be trusted.
5. **Change tracking is thin.** There's no `getOriginal`, `wasChanged`, `getChanges`, `getPrevious`, `isClean` or `wasRecentlyCreated`, and the dirty check is strict `===` rather than cast-aware (`has-attributes.js:67-111`). That limits audit trails.
6. **Casts are incomplete and some are wrong.** `decimal:N` drops its precision and goes through floats; `array`, `timestamp`, `immutable_*`, `encrypted*`, `hashed`, enum and the `As*` classes are missing. Custom casts are static with no parameters, no `Castable`, no inbound-only casts and no multi-column `set`. There's no `withCasts` or `mergeCasts`. Aggregates are coerced with `Number()` (`has-attributes.js:224-259, 395-396, 453-455`; `query-builder.js:152-175`). Money columns need a decimal-safe design from day one.
7. **Events can't veto or be muted.** Returning `false` is ignored, there are no observers and no `withoutEvents`/`*Quietly` (the two soft-delete `*Quietly` methods call an undefined `withoutEvents`), there's no `retrieved` or `replicating`, and some soft-delete hooks aren't awaited (`hooks.js:26-36`; `soft-deletes.js:26-97`).
8. **Pagination is minimal.** Only offset pagination with an explicit page number. No `simplePaginate` or `cursorPaginate`, no URLs/`from`/`to`/`links` in the JSON, the `groupBy` total is wrong, the formatter is process-wide, and the paginator isn't iterable even though the typings say it is (§13).
9. **No streaming and no `exists()`.** `chunkById`, `lazy`, `lazyById`, `cursor` and `each` are missing. `exists()` is missing on models and always `true` on the DB builder (`query-builder.js:84-86`).
10. **Whole subsystems are absent.** API resources, factories, pruning, `replicate`, model `upsert`, `withoutTimestamps`, `#[Refreshes]` and strict modes. The typings also have no attribute types for models at all (`d.ts:342`).

## Sutando design notes

**Attributes live in plain objects behind a Proxy.**
- `HasAttributes` keeps `attributes`, `original`, `changes`, `casts` and `appends` as plain instance fields (`has-attributes.js:15-20`). The constructor returns `this.asProxy()` (`model.js:100-110, 180-209`).
- The proxy's `get` returns the instance or prototype member when it is `!== undefined`, and otherwise falls back to `getAttribute(prop)`. `getAttribute` in turn falls back to `this.relations[prop]` (`has-attributes.js:206-208`).
- The proxy's `set` writes to the member when one exists, and otherwise calls `setAttribute`.
- So any column whose name matches a model member is shadowed and can't be read or written as an attribute. That covers fields like `table`, `connection`, `exists`, `attributes`, `relations`, `original`, `changes`, `casts`, `hidden`, `visible`, `with`, `timestamps`, `dateFormat`, `trx`, `perPage`, `primaryKey`, `keyType` and `incrementing`, and methods like `delete`, `save`, `update`, `is`, `push` and `fresh`.
- Assigning such a key through `fill()` or `update()` overwrites the model's own state.
- In TypeScript, columns must be declared with `declare`, because a field initialiser would shadow the attribute.

**Configuration runs in the wrong order.**
- Model configuration is ordinary class fields (`table = ...`, `casts = {...}`). But `Model`'s constructor calls `fill(attributes)` before the subclass's field initialisers run (`model.js:100-110`).
- So `new Post({ ... })` fills using the *base* `casts`, `primaryKey` and `incrementing`. A JSON value isn't stringified, and a subclass `attributes = {...}` default replaces the filled values. A subclass `casts` field also overwrites the `deleted_at` cast that `SoftDeletes` adds in `initializeSoftDeletes` (`soft-deletes.js:19-23`).
- `Model.query().create()`, `newInstance()` and hydration are unaffected, because they fill after construction (`model.js:161-178`).

**Registries are keyed by class name.**
- These are keyed by `constructor.name`: `_booted`, `globalScopes`, `pluginInitializers` and the default table name (`model.js:44-47, 112-159, 227-229`; `has-global-scopes.js:10-13, 42-44`).
- So two classes with the same name share one boot flag and one scope registry, and minified builds derive the wrong table names.
- `static hooks` is created lazily on the first class that registers a hook. A subclass then finds the parent's `Hooks` object through the prototype chain and adds its listeners to it, so parent and children share listeners (`has-hooks.js:5-13`).

**Builders are mutable.**
- Every chain method mutates the builder in place.
- `applyScopes()` applies global scopes *in place* and doesn't record that they've been applied (`builder.js:292-310`). Calling a second terminal method on the same builder re-applies them. Laravel clones in `applyScopes` (`Eloquent/Builder.php:1646-1652`).
- `first()` also adds `limit(1)` to the shared builder (`builder.js:814-816`).

**The stack has four layers.**
- `Model` → `Builder` (whitelist proxy, `builder.js`) → `QueryBuilder` (pass-through proxy, `query-builder.js`) → Knex.
- `builder.query` is the `QueryBuilder`, and `builder.query.connector` is the raw Knex builder.
- A Sutando Builder passed into a Knex method (as a subquery, a `union` or a `whereIn` value) isn't recognised; Sutando unwraps `.connector` itself where it needs to (`builder.js:508`). The new ORM should accept its own builders anywhere a subquery is allowed.

**Transactions are explicit objects.**
- `sutando.transaction(cb)` passes the callback a Knex trx wrapped in a `QueryBuilder`. That object has to be passed to `Model.query(trx)` and as `{ client: trx }` to `save`, `delete` and `increment`.
- There's no ambient transaction: no `AsyncLocalStorage` and no connection-level state. Several internal code paths drop the trx (§15).
- Nested transactions are Knex savepoints. Knex has no `afterCommit` hook, so one would have to be built on `trx.executionPromise`.

**The paginator is a plain class.**
- `Paginator(items, total, perPage, currentPage, options)` copies each option onto the instance (`paginator.js:20-33`).
- `toData()`/`toJSON()` return `{ current_page, data, per_page, total, last_page, count }` unless the static `Paginator.setFormatter(fn)` is set, and that formatter applies to every paginator in the process (`paginator.js:4-18, 91-104`).
- It has no request, path or URL handling.
- `index.js` exports `make`, `makeCollection` and `makePaginator`, which rehydrate that JSON shape into models. They're meant for the browser build in `src/browser/`.

**Collections come from collect.js.**
- `Collection extends collect.js` (`collection.js:8`). Base methods return `new this.constructor`, so they stay Sutando collections.
- JSON-cast `collection` attributes come back as *base* collect.js collections (`has-attributes.js:246-251`).
- `Builder.get()` ignores `Model.newCollection()`.

**Dates use dayjs and `Date`.**
- `addConnection` forces `dateStrings: true` and a JSON `typeCast` into every connection config (`sutando.js:82-96`). Both are mysql2 options, so they only take effect on MySQL. Dates come back as strings and are parsed with `new Date(str)`, which uses the Node process's time zone.
- The storage format comes from `dateFormat` in dayjs tokens. Serialisation is `toISOString()` (UTC, milliseconds). `freshTimestamp()` zeroes the milliseconds (`has-timestamps.js:50-54`).

**Accessors are found by method name.**
- An accessor is found by method name: `attributeX()` (an `Attribute`), `getXAttribute`/`setXAttribute`, or a native JS getter/setter (`utils.js:27-37`).
- No caching is implemented, even though `Attribute` stores `shouldCache` / `withObjectCaching` flags (`casts/attribute.js:4-5`).

**Extension is by mixin.**
- `compose(Model, ...mixins)` and `Model.extend(plugin)`, with plugin initialisers run per instance (`utils.js:48-52`; `model.js:65-67, 143-159`).
- `SoftDeletes` and `HasUniqueIds` are mixins. Soft-delete builder methods are *macros*, attached when the scope is added to a builder (`soft-deleting-scope.js:21-33`; `builder.js:336-344, 356-367`).

**Errors are minimal.** Only `ModelNotFoundError`, `RelationNotFoundError` and `InvalidArgumentError` exist (`errors.js:13-47`). There's no `MultipleRecordsFoundException`, no unique-constraint error mapping and no `QueryException` wrapper.

**Two correctness hazards are worth avoiding in the new ORM.**
- `Builder.increment` and `decrement` interpolate the column and the amount into raw SQL (`builder.js:205, 214`).
- The DB builder's `exists()` is always `true` (`query-builder.js:84-86`).

**Typings are hand-written and partly fictional.**
- `index.d.ts` is maintained separately from the JavaScript.
- It declares things that don't exist: `Model.softDelete()`, `useSoftDeletes()`, `Builder.softDelete()`, `Builder.getDeletedAtColumn()`, `Paginator[Symbol.iterator]`, and `exists()` on `Builder` (`d.ts:432, 447, 596, 627, 633, 753`).
- It omits things that do exist: `addGlobalScope`, `casts`, `appends`, `setHidden`/`setVisible`, `transacting`, `macro`, and `forUpdate`/`forShare` (searched for each in `d.ts`).
- Columns, hook payloads, cast signatures and `options.client` are untyped. The new ORM should generate its types from the implementation and type columns per model.
