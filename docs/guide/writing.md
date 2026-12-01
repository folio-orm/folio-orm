# Writing

You may change data one model at a time or many rows at once. A model writes its own row and fires its events as it
does so. A query writes every row it matches in one statement, without the model's events.

## Inserting and Updating Models

### Inserts

To insert a row, pass its attributes to `create`. It only takes the attributes your model marks as fillable:

```ts
const user = await User.create({ name: "Anna", email: "anna@example.com" });
```

After an insert, the model holds what the database returned, including the column defaults. On MySQL, it holds what it
sent plus the new key.

### Updates

To update a model, change its attributes and call `save`. Only the attributes you changed are written:

```ts
user.votes = 10;

await user.save();
```

The `save` method inserts a model that is new, and updates the changed columns of a model that already exists. If you
would like to set the attributes and save in one call, use `update`:

```ts
await user.update({ status: "active" });
```

The `push` method saves the model and its loaded relations too.

### Incrementing and Decrementing

The `increment` and `decrement` methods add to or subtract from a column. They take an amount, which is 1 unless you
give another:

```ts
await user.increment("votes");

await user.decrement("votes", 5);
```

The amount is a finite number or numeric text, such as `"2.50"` for a decimal column, and anything else throws before a
query is sent. They change the model's own row, so a model that isn't in the database yet throws. To change rows by a
query, call `increment` on the query instead, as in `User.where("status", "active").increment("votes")`.

### JSON Attributes

You may set one key inside a JSON attribute by passing `fill` the key with the `column->key` syntax:

```ts
user.fill({ "settings->theme": "dark" });
```

This works when `fill` may set the JSON column itself: the column is marked `.fillable()`, or the model lists no
fillable columns and doesn't guard this one. The rest of the document keeps its values, and any missing parent keys are
created.

### Retrieving or Creating Models

Sometimes you want a model if it exists and a new one if it doesn't. The `firstOrCreate` method returns the first model
that matches the attributes, or creates one from those attributes and any extra values you give. The `firstOrNew`
method does the same without saving the new model:

```ts
const country = await Country.firstOrCreate({ code: "GB" }, { name: "United Kingdom" });

const draft = await Country.firstOrNew({ code: "GB" }, { name: "United Kingdom" });
```

The `updateOrCreate` method updates the first match, or creates it. The `createOrFirst` method tries the insert first,
and when a unique constraint says the row already exists, it returns that row. The `incrementOrCreate` method adds to a
column of the first match, or creates it:

```ts
await User.updateOrCreate({ email: "anna@example.com" }, { name: "Anna" });

await Country.createOrFirst({ code: "GB" }, { name: "United Kingdom" });

await PageView.incrementOrCreate({ path: "/pricing" }, "views");
```

The `withAttributes` method gives every model a query makes the attributes you pass, and keeps them as the query's
conditions too, so the query finds the models it makes. Each condition names the column with its table, so a join with
a column of the same name is no trouble. Pass `false` as the second argument to set the attributes without the
conditions:

```ts
const drafts = Post.query().withAttributes({ status: "draft" }); // where "posts"."status" = ?

const post = await drafts.create({ title: "Hello" }); // status is "draft"
```

### Other Methods on a Model

The `touch` method moves `updated_at` to now and saves the model. The `refresh` method reads the model's attributes again
from the database, and `fresh` returns a new instance read again. The `replicate` method makes a new, unsaved copy of
the model, and its `replicating` listeners have all run by the time it returns. To find out whether two models are the
same row, use `is`:

```ts
await post.touch();

await user.refresh();

const copy = user.replicate();

if (user.is(other)) {
    // ...
}
```

Inside a transaction, `refreshForUpdate` reads the row again and locks it until the transaction ends. The
[transactions](./transactions#locking-rows) page shows it in use.

## Deleting Models

To delete a model, call `delete`. When the model [soft deletes](./querying#soft-deletes), this sets `deleted_at` instead
of removing the row, and `restore` brings it back:

```ts
await user.delete();

await user.restore();
```

If you know the primary keys, the `destroy` method deletes those models:

```ts
await User.destroy([1, 2, 3]);
```

## Writing Without Events

The `saveQuietly`, `updateQuietly` and `deleteQuietly` methods write without firing the model's events. To skip events
for everything inside a function, use `Model.withoutEvents`:

```ts
await user.saveQuietly();

await Model.withoutEvents(async () => {
    await user.delete();
});
```

## Many Rows at Once

A write through a query changes every matching row in one statement. Global scopes apply and `updated_at` moves, but
model events don't fire:

```ts
await User.where("votes", "<", 5).update({ status: "inactive" });

await User.where("status", "inactive").update({ "settings->theme": "dark" }); // one key inside a JSON column

await Post.where("user_id", id).increment("votes");

await User.where("status", "banned").delete();
```

With `limit` or `offset`, the write changes the rows the query's order picks:

```ts
await User.query().orderBy("votes").limit(1).update({ status: "lowest" }); // the user with the fewest votes

await Post.query().latest().limit(10).delete(); // the ten newest posts
```

A write can't group. SQL has no grouped update or delete, so a query with `groupBy` or `having` refuses to update or
delete. To change the rows of the groups that pass a filter, pick them with `whereIn` and a grouped query:

```ts
const crowded = Post.query().select("user_id").groupBy("user_id").havingRaw("count(*) > ?", [1]);

await Post.whereIn("user_id", crowded).delete(); // the posts of users with more than one post
```

Nor can a write go through a union. SQL has no update or delete of a union, so `update`, `delete`, `forceDelete`,
`restore`, `increment`, `decrement`, `incrementEach`, `decrementEach` and `updateOrInsert` on a query with `union` or
`unionAll` throw before anything is sent. Pick the rows with `whereIn` and a union of their keys instead:

```ts
const keys = User.query().select("id").where("votes", 0).union(User.query().select("id").where("status", "banned"));

await User.whereIn("id", keys).update({ status: "inactive" });
```

Each value goes through its column's cast, as when you save a model, so a `hashed` column stores the hash and a
`json` column the JSON. A cast of several columns stores its value in the columns it writes, as a save does:
`update({ address })` sets `address_line` and `address_city`, and so do `updateOrInsert`, and `upsert` when its list of
columns to update names `address`. An `undefined` value leaves its column as it is, and an update with nothing left to
set changes nothing.

On a query, `increment` and `decrement` take the same amounts as on a model, and `incrementEach` and `decrementEach`
change several columns at once. An amount that isn't a finite number or numeric text, such as `NaN` or `Infinity`,
throws before the query runs:

```ts
await User.where("status", "active").incrementEach({ votes: 5, balance: "2.50" });
```

The `insert` method writes rows without models, events or timestamps. Rows that give different columns go in separate
inserts, so a row that leaves a column out gets that column's default. The `upsert` method inserts rows, and where a row with the same unique
column already exists, it updates the columns you list instead. The `updateOrInsert` method updates the first row that
matches the first object with the second, or inserts a row of both when nothing matches:

```ts
await User.insert([{ name: "Anna", email: "anna@example.com" }]);

await User.upsert(rows, "email", ["name", "votes"]); // on a duplicate email, update name and votes

await Country.query().updateOrInsert({ code: "GB" }, { name: "United Kingdom" });
```

A `column->key` value in a new row builds the row's document, as `fill` does on a model: `insert`, `insertGetId`,
`insertOrIgnore` and the insert of `updateOrInsert` write `{ "settings->theme": "dark" }` as settings
`{ "theme": "dark" }`, and the update of `updateOrInsert` sets the key inside the document there. A new row has no
document to keep, so its keys are the whole of it. They throw before anything is sent for a key beside its whole
column (`settings` and `settings->theme`), a key with an array index (`settings->languages[0]`), and two keys of which
one holds the other (`settings->a` and `settings->a->b`). `upsert` takes no JSON key at all, since its insert would
build a document and its update set a key inside one.

On MySQL, an `upsert` row matches an existing row on any unique index of the table, not only the columns you pass as
the second argument. That is how MySQL's `on duplicate key update` works, so give a table you upsert into on MySQL only
the unique indexes you match on.

The `insertOrIgnore` method inserts rows and skips the ones that would repeat a unique key, on any table, a pivot
table with no key of its own included, and also when two of the rows repeat each other. Any other error still throws,
such as a NULL in a column that can't be NULL, or a value too long for its column. It returns the number of rows it
inserted. On MySQL it doesn't send `insert ignore`, which would turn those other errors into warnings: one row goes in
as a plain insert, a repeated key read as the row skipped, and several rows in one insert whose repeats update
nothing (`on duplicate key update name = users.name`). An `upsert` with no columns to update skips its repeated rows
the same way:

```ts
await User.query().insertOrIgnore([{ name: "Anna", email: "anna@example.com" }]); // 0 when Anna's email is taken
```

## Timestamps and Touches

The model sets `created_at` and `updated_at` for you.

A model may also move its parent's `updated_at` whenever it is saved. To do so, list the parent relations in `touches`:

```ts
export class Comment extends Model.define("comments", {/* columns */}) {
    static override touches = ["post"];

    declare post: Post | null;

    relations() {
        return { post: this.belongsTo(() => Post, "post_id") };
    }
}
```

`touches` may name any of the model's relations. A `belongsTo` or a `morphTo` touches the one model it points at, and
a `belongsToMany` every model it links. A `hasOne`, `hasMany`, `morphOne`, `morphMany`, a through relation or a
one-of-many touches the related rows in one update through the relation's query, so the relation's own conditions
hold: `touches = ["publishedPosts"]` moves only the published posts on. A touch leaves the related class's global
scopes out, so a soft-deleted parent moves on too. A name that isn't one of the model's relations throws when the class
first boots, before anything is saved.

To stop the touches for a while, `User.withoutTouching(fn)` leaves users untouched by anything saved inside `fn`. The
`Model.withoutTouching(fn)` method turns every touch off:

```ts
await Model.withoutTouching(async () => {
    await comment.save(); // the post keeps its updated_at
});
```

## Events and Observers

A model fires the `retrieved`, `creating`, `created`, `updating`, `updated`, `saving`, `saved`, `deleting`, `deleted`,
`trashed`, `restoring`, `restored`, `forceDeleting`, `forceDeleted` and `replicating` events. You may listen for any of
them to run code of your own.

To listen for an event, call the method with the event's name on the model class. You should register your listeners in
the model's `static booted()` method. A listener may be async, and when a `saving` listener returns `false`, the save is
cancelled:

```ts
export class User extends Model.define("users", {/* columns */}) {
    static override booted() {
        User.creating(async (user) => {
            user.api_token ??= randomToken();
        });

        User.saving((user) => (user.name === "" ? false : undefined)); // false cancels the save
    }
}
```

You may also list listeners in a `static dispatchesEvents` map of event names to listeners.

A class boots on its first use: `booting()`, then its casts, relations and `dispatchesEvents`, then `booted()`. It
counts as booted only once all of that has run. When any part throws, a cast that can't be read for instance, the
listeners it registered are taken back and the class stays unbooted, so each later use boots it again and throws the
same error.

`replicate` is synchronous, so a `replicating` listener must be too. Its listeners run in order before `replicate`
returns, and an async listener, or one that returns a promise, throws. Returning `false` doesn't cancel the copy.

In tests that change a model's scopes or listeners, `Model.clearBootedModels()` makes every class boot again on its next
use. It forgets each booted class's global scopes and the listeners its boot registered, so `booted()` runs again and
registers them once. Listeners registered outside a boot stay.

### Observers

If you listen for several events of one model, you may group the listeners in an observer class. Each method is named
after the event it handles:

```ts
class UserObserver {
    created(user: User) {
        // ...
    }

    deleted(user: User) {
        // ...
    }
}

User.observe(UserObserver);
```

### Events After a Commit

Some listeners should only run once the transaction's changes are saved. A listener registered with
`{ afterCommit: true }` waits until the transaction commits, and so does every method of an observer with
`afterCommit = true`:

```ts
User.created((user) => sendWelcomeEmail(user), { afterCommit: true });

class UserObserver {
    afterCommit = true;

    created(user: User) {
        // ...
    }
}
```
