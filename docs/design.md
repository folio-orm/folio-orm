# folio-orm: design

Laravel's Eloquent for TypeScript: Active Record models over [Kysely](https://kysely.dev), typed from the database schema
you already describe for Kysely. This document is the plan for version 1 and the reasoning behind it. The feature-by-
feature comparison it starts from is [eloquent-vs-sutando.md](eloquent-vs-sutando.md).

## Principles

1. **It reads like Eloquent.** The names, the defaults and the behaviour are Laravel 13's unless TypeScript or
   JavaScript forces a difference, and every difference is listed in [Differences from Laravel](#differences-from-laravel).
2. **The types say what a call gives back, and tests check the names.** Attributes, results, scopes and relation writes
   are typed, and a method that doesn't exist fails to compile: there is no `[key: string]: any` and no method-name
   magic. Column, relation and alias names are plain strings, which the database and the package check when the query
   runs. Relations are typed by `declare` lines on the model.
3. **Kysely underneath.** Kysely builds and compiles the SQL for Postgres, MySQL and SQLite; we build Eloquent on top.
   Anything the ORM doesn't cover is plain Kysely, in the same transaction.
4. **No surprises in the data.** Every read applies the model's global scopes (relation subqueries and counts included);
   money stays exact (decimal casts never pass through floats); a column can't overwrite the model's settings.
5. **Transactions follow the code.** `transaction(fn)` is carried through every `await`; nothing passes a transaction
   object around. A transaction inside another is a savepoint.

## Setting up

```ts
import { Kysely, PostgresDialect } from "kysely";
import { addConnection } from "folio-orm";
import type { DB } from "./db"; // the Kysely schema: written by hand or generated

declare module "folio-orm" {
    interface Register {
        database: DB;
    }
}

addConnection(new Kysely<DB>({ dialect: new PostgresDialect({ pool }) })); // "default"
addConnection(new Kysely<DB>({ dialect: new MysqlDialect({ pool: replica }) }), "replica");
```

`Register` tells the package the schema once, so every model and query is typed from it. Models use the default
connection unless they set `static connection = "replica"`.

## Models

```ts
import { Model } from "folio-orm";

export class User extends Model.table("users") {
    static override fillable = ["name", "email", "password"];
    static override hidden = ["password"];
    static override casts = { settings: "json", is_admin: "boolean", password: "hashed" } as const;
    static override readonly softDeletes = true;

    relations() {
        return {
            posts: this.hasMany(() => Post, "user_id"),
            country: this.belongsTo(() => Country, "country_id"),
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id").withPivot("expires_at")
        };
    }

    get full_name() {
        return `${this.first_name} ${this.last_name}`;
    }
}
```

- **`Model.table("users")`** makes the base class for one table: its attributes are the table's columns, typed from the
  schema (`user.name: string`). Everything else about the model is `static`. Settings live on the class, not the
  instance, so no column or `fill()` can change them.
- **Settings**, each Laravel's property of the same name: `table` (from `Model.table`), `primaryKey` (`"id"`),
  `incrementing`, `keyType`, `connection`, `timestamps`, `CREATED_AT` / `UPDATED_AT` / `DELETED_AT`, `dateFormat`,
  `fillable`, `guarded` (`["*"]` by default, as in Laravel), `hidden`, `visible`, `appends`, `casts`, `perPage`,
  `touches`, `softDeletes`, `uniqueIds`, `builder`, `attributes` (defaults), `morphClass`, `dispatchesEvents`,
  `massPrunable`. Two take other names because JavaScript can't have a static property and a static method of the same
  name: Laravel's `$with` is `alwaysWith` (`User.with()` is the query method), `$withCount` is `alwaysWithCount`; and
  `#[UseFactory]` is `static useFactory = UserFactory`. Settings are overrides, so `static override …` (under
  `noImplicitOverride`); `softDeletes` and `primaryKey` need `readonly` to keep their literal types, which the types use.
- **Relations** are declared in `relations()`: one method returning every relation, because the loaded relation takes
  the property's name (`user.posts`), so a relation can't also be a method of that name. `relations()` is called once per
  class and cached; it never runs per row.
- **Accessors** are plain getters (`get full_name()`), typed and listed in `appends` to appear in `toJSON()`.
  **Mutators** are `static mutators = { email: (value: string) => value.trim().toLowerCase() }`.
- **Booting**: `static booted()` runs once, before the first use, the place to add global scopes and event listeners
  (`this.creating(...)`, `this.addGlobalScope(...)`), as in Laravel.

### Attributes

An attribute is an own property of the instance holding its cast value (`user.settings` is an object, `user.created_at`
a `Date`). There is no Proxy: `console.log(user)` shows the attributes, `{ ...user }` copies them.

- **Hydration** checks each new column name once per class: a column named like a model method (`save`, `delete`,
  `load`) is a loud error, never a silent shadow.
- **Change tracking**: `isDirty(...)`, `isClean(...)`, `wasChanged(...)`, `getDirty()`, `getChanges()`, `getOriginal(key?)`,
  `getRawOriginal`, `syncOriginal()`, `discardChanges()`. Comparison is cast-aware: two `Date`s with the same time, the
  same JSON, `"10.50"` and `"10.5"` under `decimal:2` are not changes. `save()` writes only dirty columns.
- **Mass assignment**: `fill()`, `create()`, `update()`, `firstOrCreate()` … take only fillable columns. Laravel's
  default holds: everything is guarded until `fillable` (or `guarded`) says otherwise. Unknown or guarded keys are
  dropped, or throw `MassAssignmentException` under `Model.preventSilentlyDiscardingAttributes()`. `forceFill()`,
  `forceCreate()` and `Model.unguarded(fn)` bypass it.
- **Mutators** run once on every value written: when it's filled or set (`fill`, `setAttribute`, `create`, `update`),
  or, for a value assigned directly (`user.email = x`), when it's saved.
- **Defaults**: `static attributes = { status: "draft" }`, applied to new instances.

### Casts

`static casts = { column: kind }`, applied when a row is hydrated and reversed when it's written:

| Kind                                                                    | In the model             | Notes                                                                                    |
| ----------------------------------------------------------------------- | ------------------------ | ---------------------------------------------------------------------------------------- |
| `boolean`, `bool`                                                       | `boolean`                | MySQL and SQLite store 0/1                                                               |
| `integer`, `int`, `float`, `double`, `real`                             | `number`                 |                                                                                          |
| `decimal:N`                                                             | `string` with N decimals | exact: string arithmetic, never a float                                                  |
| `string`                                                                | `string`                 |                                                                                          |
| `date`, `datetime`, `immutable_date`, `immutable_datetime`, `timestamp` | `Date`                   | `date` drops the time; `timestamp` is a Unix number in the database                      |
| `json`, `array`, `object`, `collection`                                 | parsed JSON              | written with `JSON.stringify`, never as a Postgres array                                 |
| `encrypted`, `encrypted:json`                                           | plaintext                | AES-256-GCM, key from `Encrypter.setKey()`                                               |
| `hashed`                                                                | the hash                 | hashed on save unless already a hash (`Hash` is pluggable)                               |
| an enum object (`Status`)                                               | the enum value           | unknown values throw                                                                     |
| a class implementing `CastsAttributes`                                  | anything                 | `get(model, key, value, attributes)` / `set(...)`; no cast arguments yet (`"Money:GBP"`) |

A custom cast marked `multiple: true` is a value object stored in several columns: `casts = { address: AddressCast }`
with `set()` returning `{ address_line, address_city }`. `address` is then an accessor, not an attribute: reading it
builds the value from its columns, assigning it (or `fill({ address })`) sets them, and change tracking and JSON see the
columns. Declare its type on the class with `declare address: Address | null`; keep the value object immutable, since
it's rebuilt on every read.

`created_at`, `updated_at` and `deleted_at` are cast to `Date` by default. The schema's types are the attributes'
types: write the type a cast produces in the Kysely interface (`is_admin: boolean` on MySQL too). `withCasts({...})` adds
casts to one query.

### Serialisation

`toJSON()` (so `JSON.stringify(user)`) gives the attributes, `hidden` / `visible` applied, `appends` added, dates as ISO
8601 (`serializeDate()` to change), and every loaded relation serialised the same way. Per instance: `makeHidden`,
`makeVisible`, `setHidden`, `setVisible`, `append`, `setAppends`, `withoutRelations()`. `toArray()` is the same object.

## Querying

```ts
const users = await User.where("votes", ">", 100).orderBy("name").limit(10).get();
const user = await User.findOrFail(id);
const page = await User.with("posts").latest().paginate(25, page);
```

- **`User.query()`** returns the model's builder. The common entry points are also statics: `where`, `whereIn`, `with`,
  `withCount`, `whereHas`, `orderBy`, `latest`, `find`, `findOrFail`, `findMany`, `first`, `firstWhere`, `all`, `create`,
  `paginate`, `count`, `destroy`, `withTrashed`, `onlyTrashed` …
- **The builder is mutable**, like Eloquent's: `const q = User.query(); if (x) q.where(...)`. `clone()` copies it.
  Internally each call replaces an immutable Kysely builder, so a clone costs nothing.
- **Where**: `where(col, value)`, `where(col, op, value)`, `where({ col: value })`, `where(q => …)` (a nested group),
  `orWhere`, `whereNot`, `whereIn` / `whereNotIn`, `whereNull` / `whereNotNull`, `whereBetween` / `whereNotBetween`,
  `whereBetweenColumns`, `whereColumn`, `whereDate` / `whereDay` / `whereMonth` / `whereYear` / `whereTime`,
  `whereJsonContains` / `whereJsonDoesntContain`, `whereJsonContainsKey` / `whereJsonDoesntContainKey` (a key or an
  array index, `"settings->languages[1]"`), `whereJsonOverlaps` / `whereJsonDoesntOverlap` (arrays sharing a value, on
  all three databases), `whereJsonLength`, `whereLike` / `whereNotLike`, `whereAny` / `whereAll` / `whereNone`,
  `whereExists`, `whereRaw` (with bindings), `whereKey` / `whereKeyNot`, and each `or…` form. Comparing with `null` means
  `IS NULL`.
- **Shape**: `select`, `addSelect`, `selectRaw`, `distinct`, `join` / `leftJoin` / `rightJoin` / `crossJoin` (with a
  closure for complex conditions), `joinSub`, `groupBy`, `having`, `havingRaw`, `orderBy` / `orderByDesc` / `latest` /
  `oldest` / `inRandomOrder` / `reorder`, `limit` / `take`, `offset` / `skip`, `forPage`, `union` / `unionAll`,
  `lockForUpdate` / `sharedLock`, `when(cond, fn, otherwise?)`, `unless`, `tap`.
- **Reading**: `get`, `first`, `firstOrFail`, `firstOr(fn)`, `sole`, `find`, `findOrFail`, `findMany`, `findOr`,
  `value`, `valueOrFail`, `pluck(col, key?)` (a `table.column` too), `exists`, `doesntExist`, `count`, `min`, `max`, `sum`, `avg`, `toSql()`,
  `toRawSql()`.
- **Big reads**: `chunk(n, fn)`, `chunkById(n, fn)`, `each(fn)`, `lazy(n)` / `lazyById(n)` (async iterators that page
  through), `cursor()` (one streamed query where the dialect can stream, otherwise `lazy`).
- **Writes through the builder** (mass, scopes applied, no model events, as in Laravel): `update`, `delete`,
  `increment` / `decrement` (with extra columns), `insert`, `insertOrIgnore`, `upsert`, `forceDelete`, `restore`,
  `updateOrInsert(attributes, values)` (update the first matching row or insert one; rows as they are, like `insert`;
  `values` may be `(exists) => values`). `update({ "settings->theme": "dark" })` sets keys inside a JSON column and
  keeps the rest of the document (`jsonb_set` / `json_set`); a column with no document starts from `{}`.
- **Kysely when you want it**: `toBase()` gives the Kysely select (plain rows, Kysely's types); `db()` is the current
  Kysely for anything else; `whereRaw` / `selectRaw` take Kysely's `sql` template too.

### Plain mode

`plain()` makes a query return plain objects instead of models, for reading many rows fast (an export, a report, a
batch job): `await User.query().where("status", "active").with("posts").plain().get()`.

- Each column is cast the way the model casts it (dates are `Date`s, JSON is parsed, decimals keep their digits), with
  the same per-query converters models use; `with()` relations come as plain objects and arrays, `withCount` and the
  other aggregates as properties, a belongsToMany's pivot as a plain object (its columns as the database returns them).
- Nothing else a model does: no change tracking, events, accessors, appends, `toJSON` or methods. To write, use a query
  (`User.where(...).update({...})`).
- `static hidden` columns are left out (after the relations are loaded, since they may be keys) unless
  `plain({ hidden: true })`. Typed exactly when `hidden` is a literal list (`as const`).
- `get`, `first`, `find`, `findMany`, `sole`, `value`, `pluck`, the paginators, `chunk`, `each`, `lazy` and `cursor` all
  return plain rows. Nothing points back at a parent (no `chaperone`), so a result is JSON as it is. A path through a
  morphTo (`commentable.author`) needs `morphWith()`.
- Types: the table's columns (`Attributes<T>`) plus what was loaded and counted, nested as plain data.

### Pagination

`paginate(perPage?, page?)` → `LengthAwarePaginator`: counted first (as a subquery when the query groups), the page
fetched only when there are rows. `simplePaginate` → `Paginator` (fetches one extra row, no count).
`cursorPaginate(perPage, cursor?)` → `CursorPaginator` over the query's order. Each has Laravel's `toJSON()`
(`data, current_page, per_page, total, last_page, from, to, first_page_url, … links, path`), `through(fn)`, `items()`,
`withPath()`, `appends()`, and a page resolver (`Paginator.currentPageResolver(fn)`) for framework integration.
`paginate({ page, per_page })` takes a validated query object too.

### Collections

`get()` returns a `Collection`, an `Array` subclass with Eloquent's model-collection methods: `load`, `loadMissing`,
`loadCount` (and the other aggregates), `modelKeys`, `find(key)` (or a predicate), `contains`, `except` / `only` (by
key), `unique`, `diff`, `intersect`, `fresh`, `toQuery`, `makeHidden` / `makeVisible`, `append`, `toJSON`, plus the
general ones: `pluck`, `keyBy`, `groupBy`, `sortBy` / `sortByDesc`, `sum`, `avg`, `min`, `max`, `first`, `last`,
`firstWhere`, `where`, `isEmpty`, `isNotEmpty`, `chunk`, `partition`.

## Scopes

**Local scopes** are methods on the model's own builder, Laravel 11+'s custom builder:

```ts
export class PostQuery extends Builder<typeof Post> {
    published() {
        return this.whereNotNull("published_at");
    }
    ofType(type: string) {
        return this.where("type", type);
    }
}

export class Post extends Model.table("posts") {
    static override builder = PostQuery;
}

await Post.query().published().ofType("news").get();
await user.related("posts").published().get(); // relation queries are the related model's builder
await User.with({ posts: (q) => q.published() }).get(); // and so are constraint closures
```

A scope returns `this`, so it chains with everything else and keeps whatever the query loads.

**Global scopes** apply to every query of the model, at execution, so `withoutGlobalScope(...)` can still remove them:
`static booted() { this.addGlobalScope("active", (q) => q.where("active", true)); }`, or a class implementing `Scope`
(`apply(builder, model)`). `withoutGlobalScope(name | Scope)`, `withoutGlobalScopes([...])`. They apply everywhere a
model is read: relation loads, `whereHas` / `has` subqueries, `withCount` and the other aggregates, mass `update` /
`delete`, `pluck`, `all()`, `chunk`, `cursor`.

**Soft deletes** (`static softDeletes = true`) are such a scope: `delete()` sets `deleted_at`; `withTrashed()`,
`onlyTrashed()`, `withoutTrashed()`, `restore()`, `forceDelete()`, `trashed()`, `restoreQuietly()`,
`restoreOrCreate(attributes, values)` / `createOrRestore(...)` (bring a trashed match back instead of making another),
and the `trashed`,
`restoring`, `restored`, `forceDeleting`, `forceDeleted` events. Calling `withTrashed()` (or another of these) on a model that doesn't soft
delete throws.

## Relationships

```ts
relations() {
    return {
        country: this.belongsTo(() => Country, "country_id"),                  // Country | null: the column is nullable
        profile: this.hasOne(() => Profile, "user_id"),                        // Profile | null
        posts: this.hasMany(() => Post, "user_id"),                            // Post[]
        roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id").withPivot("expires_at").withTimestamps(),
        latestPost: this.hasOne(() => Post, "user_id").latestOfMany(),
        deploymentsViaEnv: this.hasManyThrough(() => Deployment, () => Environment, "project_id", "environment_id"),
        image: this.morphOne(() => Image, "imageable"),
        comments: this.morphMany(() => Comment, "commentable"),
        tags: this.morphToMany(() => Tag, "taggable")
    };
}
// on Comment: commentable: this.morphTo<typeof Post | typeof Video>()   (the name defaults to the relation's key)
```

- **Kinds**: `belongsTo`, `hasOne`, `hasMany`, `belongsToMany`, `hasOneThrough`, `hasManyThrough`, `morphOne`,
  `morphMany`, `morphTo`, `morphToMany`, `morphedByMany`, and has-one-of-many (`latestOfMany`, `oldestOfMany`,
  `ofMany(col, "max" | "min" | fn)`, `one()` on a hasMany). Keys follow Laravel's conventions when left out; given, they
  are type-checked against the tables.
- **Relation options**: `withDefault(attrs | fn)` (belongsTo / hasOne / morphOne give a new model instead of null),
  `where`, `orWhere`, `whereNull`, `whereNotNull`, `whereIn`, `orderBy`, `latest`, `oldest`, `withTrashed` on the
  definition, or any builder call with `.tap((q) => q.published())` (a constrained relation, applied to every load),
  belongsToMany's `withPivot`, `withTimestamps`, `as`, `using(PivotModel)`, `wherePivot` / `wherePivotIn` /
  `wherePivotNull`, `orderByPivot`, and `chaperone()` (sets the inverse on loaded children).
- **Polymorphic types** are stored as the model's morph alias: `Relation.morphMap({ post: Post, video: Video })`, or
  `Relation.enforceMorphMap(...)` to require it. Without a map the class name is stored; resolving `morphTo` needs the
  map either way, because JavaScript has no class registry.

### Loading

- **Eager**: `with("posts", "posts.author", "country")`, `with({ posts: (q) => q.published() })`, `with("posts", fn)`,
  column lists `with("posts:id,title,user_id")`, nested lists `with({ author: ["contacts", { publisher: (q) => … }] })`
  (author, author.contacts and author.publisher); a morphTo's closure gets its per-type options:
  `with("commentable", (morph: MorphToConstraint) => morph.morphWith({ post: ["author"] }))`. One query per
  relation per nesting level, through the related model's builder (global scopes applied), matched on the column as it
  is so indexes are used.
- **A limit in an eager load is per parent**: `with({ posts: (q) => q.latest().limit(3) })` gives each user their 3
  latest posts (and `offset` skips that many of each parent's), through `row_number() over (partition by …)`. On hasMany,
  hasOne, belongsToMany and the through and polymorphic forms. `groupLimit(3, "posts.user_id")` does the same on any
  query. A parent's own relation query (`user.related("posts").limit(3)`) keeps an ordinary limit.
- **Any number of parents**: integer keys are written into the SQL instead of bound (`whereIntegerInRaw`, which
  `whereKey([...])` also uses for integer keys); other keys load 10,000 at a time, under Postgres's
  65,535 and SQLite's 32,766 bound parameters.
- **On models you already have**: `user.load(...)`, `user.loadMissing(...)`, `collection.load(...)`,
  `loadCount` / `loadSum` / … , `loadMorph`. `without(...)` / `withOnly(...)` adjust `alwaysWith`.
- **Types**: a relation's type is the model's `declare` line (`declare posts: Collection<Post>`), loaded or not.
  Reading an unloaded relation throws a `RelationNotLoadedException`: there is no lazy loading, because a property read
  can't wait for a query.
- **Strict loading is the default** for that reason. `Model.automaticallyEagerLoadRelationships()` has no equivalent.

### Relation queries and existence

- `user.related("posts")` is the related model's builder, constrained to this user, with the relation's write methods:
  `create`, `createMany`, `createQuietly`, `make`, `save`, `saveMany`, `firstOrCreate`, `updateOrCreate`, `firstOrNew`;
  belongsTo's `associate` / `dissociate`; belongsToMany's `attach` / `detach` / `sync` / `syncWithoutDetaching` /
  `syncWithPivotValues` / `toggle` / `updateExistingPivot`, each taking per-id pivot data, and each with an `…OrFail`
  form (`syncOrFail`) that runs in a transaction, so a sync's detaches, attaches and updates happen together or not at
  all.
- **Existence**: `has("posts", ">=", 3)`, `whereHas("posts", fn)`, `doesntHave`, `whereDoesntHave`, the `or…` forms,
  nested paths (`whereHas("posts.comments")`), `whereRelation("posts", "published", true)`, `withWhereHas`,
  `whereBelongsTo(user)`, `whereAttachedTo(role)`, `whereMorphedTo` / `whereHasMorph` / `whereDoesntHaveMorph`. All are
  correlated `EXISTS` subqueries with the related model's scopes.
- **Aggregates**: `withCount`, `withSum`, `withAvg`, `withMin`, `withMax`, `withExists`, `withAggregate`, each with a
  closure and an alias (`withCount({ "posts as drafts_count": (q) => q.whereNull("published_at") })`). They're
  correlated subqueries in the select, so they sort and filter like columns, and their names are on the result type.

## Writing models

- `save()` (insert or update dirty columns; `push()` saves loaded relations too), `create(attrs)`, `update(attrs)`,
  `delete()`, `forceDelete()`, `restore()`, `destroy(ids)`, `increment` / `decrement` (instance and builder),
  `touch()`, `refresh()`, `refreshForUpdate()` (refresh and lock the row until the transaction ends), `fresh(with?)`,
  `replicate(except?)`, `is(model)` / `isNot`.
- `fill()`, `update()` and `create()` take `column->key` keys and set that key inside the JSON attribute
  (`user.update({ "settings->theme": "dark" })`); the full key must be in `fillable`, as in Laravel.
- `firstOrCreate`, `firstOrNew`, `updateOrCreate`, `createOrFirst`, `upsert(rows, uniqueBy, update?)`, `insert`.
- `saveQuietly`, `deleteQuietly`, `updateQuietly`, `Model.withoutEvents(fn)`.
- **Keys**: `incrementing` keys come back from the insert (`RETURNING`, or MySQL's insert id); `static uniqueIds = ["id"]`
  generates UUIDv7 (`newUniqueId()` to change; ULIDs too).
- **Timestamps**: `created_at` / `updated_at` set on insert / update (`static timestamps = false` to turn off;
  `withoutTimestamps(fn)`); `static touches = ["post"]` touches parents on save. `User.withoutTouching(fn)` (or
  `Model.withoutTouchingOn([User], fn)`) leaves users untouched by anything saved inside fn; `Model.withoutTouching(fn)`
  turns every touch off.
- After an insert the model holds what the database returned (defaults included) where the dialect supports
  `RETURNING`; on MySQL it holds what it sent plus the key, as Laravel does.

## Events and observers

`retrieved`, `creating`, `created`, `updating`, `updated`, `saving`, `saved`, `deleting`, `deleted`, `trashed`,
`forceDeleting`, `forceDeleted`, `restoring`, `restored`, `replicating`. Register in `booted()` (`this.saving(fn)`), with
`User.observe(UserObserver)` (a class or object with methods named after the events), or `static dispatchesEvents`.
Listeners may be async; returning `false` from a `…ing` event cancels the operation. Quiet variants and
`withoutEvents` skip them. Events registered with `{ afterCommit: true }` (or an observer's `afterCommit = true`) wait
for the transaction to commit.

## Transactions

```ts
await transaction(async () => {
    const user = await User.create({...});
    await user.related("posts").create({...});   // same transaction, nothing passed
    afterCommit(() => mailer.send(...));           // after the outermost commit; never after a rollback
}, { attempts: 3 });                               // deadlocks and serialisation failures retry
```

`transaction(fn, { attempts?, connection? })`, nested → savepoint; `afterCommit(fn)`; `outsideTransaction(fn)`;
`db(connection?)` is the current Kysely. Built on Kysely's controlled transactions and `AsyncLocalStorage`.
`Promise.all` inside a transaction is safe: one connection runs one query at a time, so the queries queue.

## API resources

```ts
class UserResource extends JsonResource<User> {
    toArray() {
        return {
            id: this.resource.id,
            name: this.resource.name,
            posts: PostResource.collection(this.whenLoaded("posts")),
            posts_count: this.whenCounted("posts"),
            secret: this.when(this.resource.is_admin, () => this.resource.secret)
        };
    }
}
UserResource.make(user).toJSON(); // { data: {...} }
UserResource.collection(page).toJSON(); // { data: [...], links: {...}, meta: {...} }
```

`when`, `whenNotNull`, `mergeWhen`, `merge`, `whenLoaded`, `whenCounted`, `whenAggregated`, `whenPivotLoaded`,
`whenHas`, `additional`, `with`, `static wrap` / `withoutWrapping`, `ResourceCollection` with pagination meta. Missing
values are left out of the output, as Laravel's `MissingValue`. The output type is inferred from `toArray()`.

## Factories

```ts
class UserFactory extends Factory<typeof User> {
    definition() {
        return { name: "Anna Brown", email: `user${this.sequenceNumber}@example.com` };
    }
    unverified() {
        return this.state({ email_verified_at: null });
    }
}
await UserFactory.new().count(3).has(PostFactory.new().count(2), "posts").create();
await PostFactory.new().for(UserFactory.new(), "author").make();
```

`count`, `state`, `sequence`, `has` / `hasAttached` / `for`, `recycle`, `afterMaking` / `afterCreating`, `make`,
`create`, `createMany`, `raw`, `createQuietly`, and `User.factory(3)` with `static useFactory = UserFactory`. No fake-data
library is bundled; use `@faker-js/faker` in `definition()`.

## Pruning

`static prunable()` returns the builder of rows to remove; `prune([User, Post], { chunk })` deletes them model by model
(events fire, `pruning()` hook) and `static massPrunable = true` deletes in bulk. Prunable models are passed in, since
there is no class discovery.

## Strict mode

`Model.shouldBeStrict()` turns on `preventSilentlyDiscardingAttributes` (unknown or guarded keys throw) and
`preventAccessingMissingAttributes` (a `getAttribute` of a column the query didn't select throws). Lazy loading is
always prevented (see Loading).

## Dialects

Postgres, MySQL and SQLite, each tested on every change. The differences are handled in one place
(`src/database/grammar.ts`): `RETURNING` (not on MySQL), date parts (`whereDate` …), JSON paths and containment,
random order, `insertOrIgnore`, `upsert` (`ON CONFLICT` / `ON DUPLICATE KEY`), locks (ignored by SQLite), and
streaming. SQLite runs on Node's built-in `node:sqlite` through a small Kysely adapter the package ships
(`NodeSqliteDatabase`), so the tests need no native module. MSSQL goes through Kysely but isn't tested.

## How the types work

- **The schema**: `Register["database"]` is the Kysely `DB` interface. `Model.table("users")` returns a constructor
  whose instances are `Model<"users"> & Selectable<DB["users"]>`: the attributes come straight from the schema.
- **Relations** are read from the instance type, `ReturnType<this["relations"]>`, so instance methods (`load`,
  `related`) and builders see the same relations. A relation names its target through a thunk (`() => Post`), which is
  what lets two models point at each other without a circular type.
- **The builder** is a class, `Builder<typeof User>`. Methods that don't change the result return `this`, so a custom
  builder's scopes survive every call, `with` and `withCount` included: `get()` returns `InstanceType<C>`.
- **Names are strings**: columns, relation paths (`"posts.author"`) and aliases aren't computed from the schema. A
  closure's query is a builder unless the closure names another type (`QueryOf<typeof Post>`, `PivotQuery`,
  `MorphToConstraint`); `value`, `pluck` and `plain()` take the type the caller expects.
- **Pinned by tests**: `tests/types/types.test.ts` checks the result types (`expectTypeOf`), and that the mistakes still
  caught don't compile (`@ts-expect-error`): another model's scope, an undefined relation in `related()`, a write the
  relation kind doesn't have, a relation the model doesn't declare.

## Differences from Laravel

| Laravel                                                         | Here                                              | Why                                                            |
| --------------------------------------------------------------- | ------------------------------------------------- | -------------------------------------------------------------- |
| `$user->posts()` (a method per relation)                        | `user.related("posts")`                           | `user.posts` is the loaded relation; one name can't be both    |
| Lazy loading `$user->posts`                                     | `RelationNotLoadedException`                      | a property read can't run a query                              |
| `scopeActive()` on the model                                    | `active()` on the model's builder class           | typed, and Laravel 11+ supports the same pattern               |
| Carbon dates                                                    | `Date`                                            | no Carbon in JavaScript; `serializeDate()` controls the output |
| Settings as instance properties                                 | `static` settings                                 | a column or `fill()` can't overwrite them                      |
| `User::find(1)` returns null / model                            | `null` / model                                    | same, `null` rather than `undefined`                           |
| Model discovery (morph types, pruning, factories by convention) | passed in explicitly                              | no class registry or autoloader                                |
| `$with`, `$withCount` properties                                | `static alwaysWith`, `static alwaysWithCount`     | a static property can't share the name of `User.with()`        |
| A value assigned directly is cast when read                     | cast when saved (and on `fill` / `setAttribute`)  | attributes are plain properties, not intercepted               |
| `hasManyThrough` rows carry `laravel_through_key`               | the helper column is removed                      | it isn't an attribute of the model                             |
| `count()` on a grouped query counts the first group             | counts the groups                                 | Laravel's result is a known pitfall                            |
| A custom pivot model: `class RoleUser extends Pivot`            | `class RoleUser extends Pivot.table("role_user")` | the table is how its attributes are typed                      |

## Not in version 1

Schema builder and migrations (use Kysely's), the Artisan commands, broadcasting events, `Model::preventLazyLoading`
(always on), serialising models for queues.

## Package layout

```
src/
  index.ts                       public exports
  database/                      connection manager, transactions, grammar (dialect differences), node:sqlite adapter
  orm/
    model.ts                     the Model base and Model.table()
    builder.ts                   the query builder
    collection.ts
    concerns/                    attributes, casts, events, timestamps, serialisation, global scopes, soft deletes, unique ids, guards
    relations/                   one file per relation kind, plus eager loading and the relation types
    casts/                       built-in casts, the CastsAttributes contract, Hash, Encrypter
    factories/ resources/ prune.ts
  pagination/                    LengthAwarePaginator, Paginator, CursorPaginator
  types.ts                       Register and the schema helpers
tests/                           Vitest, against Postgres, MySQL and SQLite (DB=postgres|mysql|sqlite)
```

## Milestones

|           | Scope                                                                                                                                                                                       |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **M0**    | Model base and typing, connection and transactions, builder core, `with()`, `paginate()`, the type tests                                                                                    |
| **M1**    | All reads: the where family, scopes (local, global, soft deletes), every to-one / to-many / pivot relation, eager loading, existence queries, aggregates, collections, pagination, chunking |
| **M2**    | All writes: mass assignment, save / create / update / delete, change tracking, casts, mutators, timestamps, unique ids, events and observers, relation writes, `afterCommit`                |
| **Later** | Polymorphic and through relations, has-one-of-many, cursor pagination, API resources, factories, upsert, replicate, touches, strict mode, pruning                                           |

Done means: `tsc`, lint and the type tests pass, and the suite passes on all three databases.
