# Relations

Database tables are often related to one another. A post belongs to its author, a user has many posts, and a user may
hold roles that other users share. You describe these relations on your models, and then you may load them with a query,
filter and count by them, and write through them.

## Defining Relations

A model declares its relations in one `relations()` method. Each relation names its target model through a function,
such as `() => Post`, so two models can point at each other:

```ts
export class User extends Model.define("users", {
    id: column.id(),
    name: column.string().fillable(),
    country_id: column.integer().nullable().fillable(),
    ...column.timestamps()
}) {
    declare country: Country | null;
    declare profile: Profile | null;
    declare posts: Collection<Post>;
    declare roles: Collection<Role>;
    declare latestPost: Post | null;
    declare image: Image | null;
    declare comments: Collection<Comment>;

    relations() {
        return {
            country: this.belongsTo(() => Country, "country_id"),
            profile: this.hasOne(() => Profile, "user_id"),
            posts: this.hasMany(() => Post, "user_id"),
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .withPivot("expires_at")
                .withTimestamps(),
            latestPost: this.hasOne(() => Post, "user_id").latestOfMany(),
            image: this.morphOne(() => Image, "imageable"),
            comments: this.morphMany(() => Comment, "commentable")
        };
    }
}

export class Comment extends Model.define("comments", {
    id: column.id(),
    commentable_type: column.string(),
    commentable_id: column.integer(),
    body: column.string().fillable(),
    ...column.timestamps()
}) {
    declare commentable: Post | Video | null;

    relations() {
        return { commentable: this.morphTo<typeof Post | typeof Video>() };
    }
}
```

Once you load a relation, it sits on the property with the relation's name, such as `user.posts`. Since that name holds
the loaded models, you reach the relation's query through another name, `user.related("posts")`.

### Declaring Relation Types

The `declare` lines give each relation's property its type. You write each one as you know it: a `Collection` for a
relation to many models, the model or `null` for a relation to one, and the model alone for a relation with a default,
which is never null. A `morphTo` is the union of its targets.

Write `declare`, not a field. A `declare` line only tells TypeScript the type and adds nothing to the class, while a
field such as `posts!: Collection<Post>` would put an empty property on every model and hide the loaded relation.

### Relation Types

A model may declare the following relations:

| Relation                                 | Example                                                                    |
| ---------------------------------------- | -------------------------------------------------------------------------- |
| `belongsTo`                              | a post's author, `this.belongsTo(() => User, "user_id")`                   |
| `hasOne`, `hasMany`                      | a user's profile, a user's posts                                           |
| `belongsToMany`                          | users and roles through a pivot table                                      |
| `hasOneThrough`, `hasManyThrough`        | a project's deployments through its environments                           |
| `morphOne`, `morphMany`, `morphTo`       | images or comments that belong to several kinds of model                   |
| `morphToMany`, `morphedByMany`           | tags on posts and on videos, through one pivot table                       |
| `latestOfMany`, `oldestOfMany`, `ofMany` | one row of a to-many relation, such as the latest order or the highest bid |

If you leave out a key, it follows the usual naming, so the foreign key for a `User` parent is `user_id`. The keys you
do give are checked against the tables.

### Constraining a Relation

A relation definition accepts query methods that constrain the relation. These are `where`, `orWhere`, `whereNull`,
`whereIn`, `orderBy`, `latest` and `withTrashed`. For any other builder call, such as one of the related model's scopes,
use `tap`:

```ts
relations() {
    return {
        posts: this.hasMany(() => Post, "user_id").latest(),
        publishedPosts: this.hasMany(() => Post, "user_id").tap((q) => q.published())
    };
}
```

An `orWhere` in a definition stays inside the parent's rows. folio brackets the definition's conditions before it adds
the parent's key, so `where("votes", ">", 10).orWhere("title", "Pinned")` gives the user's posts with more than ten votes
or titled "Pinned", never another user's. The closures you pass to `with`, `whereHas` and `withCount` work the same way,
even when they start with `orWhere`: `whereHas("posts", (q) => q.orWhere("votes", ">", 49))` keeps the users who have a
post with more than 49 votes, and nobody else.

When nothing is related, a to-one relation gives `null`. If you would rather get a new model, use `withDefault`:

```ts
relations() {
    return {
        country: this.belongsTo(() => Country, "country_id").withDefault({ name: "Unknown" }),
        profile: this.hasOne(() => Profile, "user_id").withDefault((profile, user) => {
            profile.bio = `About ${user.name}`;
        })
    };
}
```

Since a relation with a default is never null, declare it without `null`, as in `declare country: Country`.

The default is a new model that nothing saves. It takes the attributes you give, or the callback changes it, and when
the callback returns a model, that model is the default. A `hasOne` or `morphOne` default carries the parent's key (and
a `morphOne` default the parent's type), so the profile above reads `{ user_id: 1, bio: "About Anna" }`. A `morphTo`
default is a new model of the class the child's type names; a child with no type gets a new model of its own class.

### One of Many

The `latestOfMany`, `oldestOfMany` and `ofMany` methods pick one row of a to-many relation for each parent:

```ts
relations() {
    return {
        latestOrder: this.hasOne(() => Order, "user_id").latestOfMany(),
        biggestOrder: this.hasOne(() => Order, "user_id").ofMany("total", "max"),
        biggestRecentOrder: this.hasOne(() => Order, "user_id").ofMany({ total: "max", created_at: "max" }),
        lastPaidOrder: this.hasMany(() => Order, "user_id").whereNotNull("paid_at").one().latestOfMany()
    };
}
```

With several columns, the row picked matches every aggregate: the biggest total, then the latest of the orders with
that total. The key breaks a tie. When you name one column and its aggregate, the key's aggregate is the same, so
`ofMany("created_at", "min")` gives the smallest key of the earliest orders; `latestOfMany`, `oldestOfMany` and
columns given as an object break a tie with the largest key. The `one` method turns a `hasMany` or `morphMany` into the
same relation picking one row, its constraints and its `chaperone` kept.

### Pivot Relations

A pivot relation takes a few more methods. The `withPivot` method selects more pivot columns onto each model's pivot,
and `withTimestamps` keeps the pivot's `created_at` and `updated_at`. The `as` method renames the pivot, so with
`.as("membership")` the pivot row is on `role.membership`. To use a pivot model of your own, pass it to `using`.

You may filter a pivot relation by its pivot columns with `wherePivot`, `orWherePivot`, `wherePivotIn`,
`wherePivotNotIn`, `wherePivotNull`, `wherePivotNotNull` and `wherePivotBetween`, and sort it with `orderByPivot`. The
`withPivotValue` method filters by a pivot column's value, and `attach` writes that value into each link it makes. Every
pivot model the relation makes, `newPivot`'s included, carries the value.

The pivot filters work in the closures too, wherever the pivot table is joined: `with`, `whereHas`, `has`,
`whereDoesntHave`, `withCount`, `withExists` and the other aggregates, and a nested path's last relation. Each sends the
condition you would write with the pivot column in full:

```ts
// exists (select 1 from "roles" inner join "role_user" on … where "role_user"."user_id" = "users"."id" and
// "role_user"."expires_at" is null)
await User.query()
    .whereHas("roles", (q) => q.wherePivotNull("expires_at"))
    .get();
```

A closure's query has no `attach`, `sync` or the other writes: they belong to one parent's relation query, such as
`user.related("roles")`.

A pivot model of your own extends `Pivot.table()`, which gives it the `Pivot` statics, such as `forTable`, and the
members each pivot has, `pivotParent` and its two keys:

```ts
import { Pivot } from "folio-orm";

export class RoleUser extends Pivot.table("role_user") {
    static override casts = { expires_at: "datetime" } as const;
}
```

### Polymorphic Types

A polymorphic relation stores the type of the related model in a column, such as `commentable_type`. The column holds
each model's alias, which you register with `Relation.morphMap`:

```ts
import { Relation } from "folio-orm";

Relation.morphMap({ post: Post, video: Video });
```

If you would like to require an alias for every model, use `Relation.enforceMorphMap(...)` instead. Then storing a
model the map doesn't list throws a `ClassMorphViolationException`. Reads aren't checked, so a row whose type column
holds a class name, written before you added the map, still loads. A `morphTo` relation needs the map to find the class
for each row. `Relation.getMorphAlias(Post)` gives the alias the map holds for a class, or, for a class it doesn't list,
the class's `morphClass` or its name, even when the map is required.

## Loading Relations

To load relations with a query, pass their names to `with`. A dotted path loads a nested relation:

```ts
await User.query().with("posts", "posts.author", "country").get();
```

To constrain a relation as it loads, pass an object whose values are closures:

```ts
await User.query()
    .with({ posts: (q) => q.whereNotNull("published_at").latest() })
    .get();
```

A closure's query is a builder, so `where`, `latest` and the other query methods are typed with nothing more. To call
the related model's scopes, name the query's type with `QueryOf`:

```ts
import type { QueryOf } from "folio-orm";

await User.query()
    .with({ posts: (q: QueryOf<typeof Post>) => q.published() })
    .get();
```

The counts and sums a closure adds, such as `withCount("comments")`, aren't on the related models' type. Read them
with `getAttribute`, as in `post.getAttribute<number>("comments_count")`.

If you only need some of a relation's columns, list them after its name:

```ts
await User.query().with("posts:id,title,user_id").get();
```

A load matches the related rows to their parents by their keys, so a column list or a select must keep them: the
parent's key (`users.id`) and the related rows' foreign key (`posts.user_id`). A query that leaves one out throws and
names the key to add, since its relation would otherwise come out empty. In the same way, saving or deleting a model
read without its primary key throws, since the model can't name its row.

You may also give a relation a nested list of relations to load:

```ts
await Post.query()
    .with({ author: ["country", { posts: (q) => q.limit(3) }] })
    .get();
```

The `without` method drops a relation asked for earlier, or one the model always loads, however it was asked for,
with a column list or a constraint. Dropping a relation drops the relations nested under it, and dropping a nested one
keeps its parent:

```ts
await User.query().with("posts:id,title,user_id", "posts.comments").without("posts").get(); // loads neither
```

A `morphTo` relation points at several kinds of model. To load relations on each kind, pass `morphWith` a list for each
alias:

```ts
import { MorphToConstraint } from "folio-orm";

await Comment.query()
    .with("commentable", (morph: MorphToConstraint) => morph.morphWith({ post: ["author"] }))
    .get();
```

The closure takes a `MorphToConstraint`, not a builder, so name it as above and pass it to `with` beside the
relation's name. The object form of `with` gives every closure a builder.

Each relation loads in one query for all the parents, such as `where user_id in (...)`. That query goes through the
related model's builder, so the related model's global scopes apply.

There is no limit on the number of parents. Integer keys go straight into the SQL, and other keys are sent 10,000 at a
time, which keeps each query under the databases' parameter limits.

### Limits per Parent

A limit in an eager-load constraint applies to each parent. The following query gives each user their three latest
posts:

```ts
await User.query()
    .with({ posts: (q) => q.latest().limit(3) })
    .get();
```

The `groupLimit` method does the same on any query:

```ts
await Post.query().latest().groupLimit(3, "posts.user_id").get();
```

### Loading Onto Models You Already Have

If you already have the models, you may load relations onto them afterwards. The `load` method loads relations, and
`loadMissing` loads only those that aren't loaded yet. The `loadCount` method counts a relation onto the model.
Collections have the same methods:

```ts
await user.load("posts");

await user.loadMissing("posts", "country");

await users.load("posts");

await user.loadCount("posts");
```

### Reading a Relation You Didn't Load

A relation's type is the one the model declares, loaded or not, so TypeScript doesn't stop you from reading a relation
you didn't load. At run time the read throws a `RelationNotLoadedException`:

```ts
const user = await User.query().with("posts.author").first();
user.posts[0].author; // User | null

const other = await User.query().first();
other.posts; // RelationNotLoadedException
```

There is no lazy loading, since reading a property can't wait for a query.

## Relation Queries and Writes

The `related` method gives you the related model's builder, limited to this parent. You may add conditions and scopes to
it like any other query, and it also has the relation's write methods:

```ts
await user.related("posts").published().count();

await user.related("posts").create({ title: "Hello" }); // user_id set for you

await post.related("author").associate(user);

await user.related("roles").attach(adminId, { expires_at: null });

await user.related("roles").sync([adminId, editorId]); // attach the missing, detach the rest

await user.related("roles").syncOrFail({ [adminId]: { expires_at } }); // the same, in a transaction
```

The conditions you add to a relation query stay inside the parent's rows, an `orWhere` included:

```ts
// where user_id = ? and (votes = 0 or title = 'Pinned')
await user.related("posts").where("votes", 0).orWhere("title", "Pinned").delete();
```

### Writing to Pivot Relations

A pivot relation has `attach`, `detach`, `sync`, `syncWithoutDetaching`, `syncWithPivotValues`, `toggle` and
`updateExistingPivot`. The `attach` method links ids to the parent, with pivot attributes if you give them, and `detach`
unlinks them. The `sync` method makes the links exactly the ids you give, and `syncWithoutDetaching` does the same
without detaching anything. With `syncWithPivotValues`, every id gets the same pivot values. The `toggle` method
attaches the ids that aren't linked and detaches those that are, and `updateExistingPivot` changes one link's pivot
attributes. The links are written in the order you give the ids, and an id given twice is one link: the last one, at its
place, with its attributes. An object of ids and attributes, as in `sync({ [adminId]: { expires_at } })`, lists
its whole-number keys in increasing order, as every JavaScript object does, so pass a list when the order matters.

Each of these methods has a form ending in `OrFail`, such as `syncOrFail`, which runs the write in a transaction.

The `create`, `createMany`, `save` and `saveMany` methods write the related model and link it. `createMany` and
`saveMany` take each model's pivot attributes from a second list, at the same place, and write the models one at a
time, in the order you give, so their keys follow that order.

The pivot conditions limit the writes too. `detach`, `sync`, `toggle`, `updateExistingPivot` and `allRelatedIds` see
only the links that the relation's `wherePivot` filters keep, and those you add to the relation query. An
`orWherePivot` stays inside the parent's links:

```ts
// delete from "role_user" where "user_id" = ? and ("role_user"."level" = ? or "role_user"."level" = ?)
await user.related("roles").wherePivot("level", "guest").orWherePivot("level", "trial").detach();
```

Other conditions on the related table, such as `where("roles.name", "admin")`, don't reach the pivot writes.

With a pivot model given to `using`, `attach` saves one model per link, so its events fire. `updateExistingPivot` reads
the link and saves it through the model, and does nothing when no attribute changes. When the model listens for its
deletes or touches its owners, `detach` reads the links first and deletes each through the model; otherwise it is one
`delete`.

When you load a pivot relation, each related model carries its pivot row, as in `role.pivot`. Declare it on the related
model like a relation, as `declare pivot: RoleUser`.

A constraint on a pivot relation may filter on the pivot's columns. Name the closure's query `PivotQuery` to call the
pivot filters in it:

```ts
import type { PivotQuery } from "folio-orm";

await User.query()
    .whereHas("roles", (q: PivotQuery) => q.wherePivotNull("expires_at"))
    .get();
```

## Filtering by Relations

The `has` method keeps the parents that have related rows, and you may give it an operator and a count. To put
conditions on the related rows, use `whereHas`. The `whereDoesntHave` method keeps the parents with no related rows:

```ts
await User.query().has("posts", ">=", 3).get();

await User.query()
    .whereHas("posts", (q: QueryOf<typeof Post>) => q.published())
    .get();

await User.query().whereDoesntHave("posts").get();
```

For a single condition on a relation, `whereRelation` is shorter. The `whereBelongsTo` method keeps the rows that belong
to a model you have, and `whereHasMorph` filters a `morphTo` relation by the model types you list:

```ts
await User.query().whereRelation("posts", "votes", ">", 10).get();

await Post.query().whereBelongsTo(user, "author").get();

await Comment.query()
    .whereHasMorph("commentable", [Post], (q: QueryOf<typeof Post>) => q.published())
    .get();
```

For each type you list, `whereHasMorph` checks the row's type and then the target, so an `orWhere` in the closure stays
inside the target's rows. The `whereDoesntHaveMorph` method keeps the rows of the listed types whose target doesn't
match, or no longer exists. The `whereMorphedTo` method keeps the rows pointing at a model, a class or a morph alias,
and `whereNotMorphedTo` the others, a row that points at nothing included:

```ts
await Comment.query()
    .whereDoesntHaveMorph("commentable", [Post], (q: QueryOf<typeof Post>) => q.published())
    .get();

await Comment.query().whereNotMorphedTo("commentable", post).get();
```

These methods add `EXISTS` subqueries. A path such as `whereHas("posts.comments")` nests them, and each one runs with
the related model's scopes. On a nested path, the operator and count of `has` apply to the last relation, and the
relations before it only need a row: `has("posts.comments", ">=", 2)` keeps the users with a post that has two
comments. The one exception is `< 1`, which means no row along the path, as `doesntHave` does: `has("posts.comments",
"<", 1)` keeps the users with no post that has a comment, the same rows as `doesntHave("posts.comments")`.

A relation to the same table, such as an employee's manager, reads the related rows under the relation's name. Inside its
closure, a column named with the table itself (`employees.name`) means the outer row, as SQL reads it. Name the
related row's column with `qualifyColumn()`:

```ts
await Employee.whereHas("manager", (q) => q.where(q.qualifyColumn("name"), "Ann")).get(); // "manager"."name" = ?
```

## Counts and Sums of Relations

The `withCount` method adds the number of related rows to each model, and `withSum` adds the sum of a related column:

```ts
const users = await User.query().withCount("posts").withSum("orders", "total").get();

users[0].getAttribute<number>("posts_count");
```

A count isn't one of the model's columns, so it isn't on the model's type. Read it with `getAttribute`, or declare it
on the model if you read it often: `declare posts_count?: number`.

To count with a condition, pass an object. You may name the result with `as`, and then order by it:

```ts
await User.query()
    .withCount({ "posts as drafts_count": (q) => q.whereNull("published_at") })
    .orderBy("drafts_count")
    .get();
```

The `withCount`, `withSum`, `withAvg`, `withMin`, `withMax`, `withExists` and `withAggregate` methods add subqueries to
the select. You may order and filter by them: `where`, `orWhere`, `whereIn`, `having` and `orderBy` take their names on
that query. A `where` or a `having` on the
alias names its subquery, since Postgres, SQL Server and SQLite don't let a condition name a select's alias. That holds
inside a `where((q) => …)` group, an `orWhere` group and `whereNot` too:

```ts
// where (select count(*) from "posts" where "posts"."user_id" = "users"."id") > ?
await User.query().withCount("posts").having("posts_count", ">", 1).get();
```

A relation defined with a limit counts within it: when `topPosts` is
`hasMany(() => Post).tap((q) => q.orderByDesc("votes").limit(3))`,
`withCount("topPosts")` counts at most three, as loading it does. The sum of a decimal column reads at the column's
scale, and `withMin` or `withMax` of a time column reads as a `Date`. Any other sum, and every average, reads as a
number on every database. The `withAggregate` method names its result after the relation, the function and the column,
so `withAggregate("posts", "votes", "count")` is `posts_count_votes`.

When a relation joins a pivot or intermediate table, or a one-of-many joins the row it picks, folio wrote the join, so
a bare column that both sides have, as far as the models tell (the key, the timestamps, a declared attribute), means
the related model's: `user.related("roles").where("created_at", …)` reads `roles.created_at`. That holds everywhere in
the relation's query and in its closures: the where forms and their groups (`where((q) => …)`, `orWhere`, `whereNot`),
`orderBy`, `groupBy`, `having`, `select`, `distinct`, `pluck`, `value`, `count`, `sum`, `avg`, `min` and `max`, and a
cursor's order. So `country.related("posts").pluck("votes")` reads `posts.votes` though the users joined to it have
votes too. Name the other table's column in full (`role_user.created_at`), or use `wherePivot`.

On Postgres an alias may be at most 63 bytes long, which is all Postgres keeps of a name; a longer one throws. An alias
you give `selectRaw` is SQL folio can't see into: filter by its expression with `havingRaw("count(*) > ?", [1])`.
