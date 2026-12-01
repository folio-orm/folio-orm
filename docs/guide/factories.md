# Factories and Pruning

## Factories

When you test your application or seed your database, you need models to work with. A factory describes the attributes
of one model, and then makes as many of them as you ask for, saved or unsaved.

### Defining Factories

A factory extends `Factory`, names its model, and returns one model's attributes from `definition()`. The
`this.sequenceNumber` property grows by one for every model the factory makes, which helps you keep values such as
email addresses unique. To connect a model to its factory, set `useFactory` on the model:

```ts
import { Factory } from "folio-orm";

export class UserFactory extends Factory<typeof User> {
    readonly model = User;

    definition() {
        return { name: `User ${this.sequenceNumber}`, email: `user${this.sequenceNumber}@example.com` };
    }

    inactive() {
        return this.state({ status: "inactive" });
    }
}

export class User extends Model.define("users", {
    id: column.id(),
    name: column.string().fillable(),
    email: column.string().fillable(),
    status: column.enum(["active", "inactive"]).default("active").fillable(),
    ...column.timestamps()
}) {
    static override useFactory = UserFactory;
}
```

No fake-data library is bundled. If you would like realistic names and addresses, you may use one such as
`@faker-js/faker` in `definition()`.

### Making Models

The `create` method saves the models it makes, and `make` returns them unsaved. Any attributes you pass override the
definition, and `count` sets how many models to make. You may start from `UserFactory.new()`, or from `User.factory()`
on a model that has `useFactory`:

```ts
await UserFactory.new().create({ name: "Anna" });

await User.factory(3).create(); // three users

await UserFactory.new().count(2).make(); // two unsaved users
```

The `createMany` method creates several models at once, and `raw` returns the attributes without making a model.

If you would like to create models without firing any model events, use `createQuietly`. No event fires for anything
it saves: the models themselves, their parents from `for`, the models of `has` and `hasAttached`, and what your
`afterCreating` hooks save. The hooks themselves still run.

### States

A state is a named change to the definition. You write it as a method on the factory that calls `this.state()`, like
`inactive()` above, and chain it before making the models:

```ts
await UserFactory.new().inactive().count(2).make(); // unsaved
```

### Sequences

The `sequence` method cycles through sets of attributes, one per model. The following example creates two active users
and two inactive ones:

```ts
await UserFactory.new().count(4).sequence({ status: "active" }, { status: "inactive" }).create();
```

A sequence keeps its place for as long as the factory lives. It goes on from model to model across batches and across
the records of `createMany`, so the following example creates an active, an inactive and an active user:

```ts
await UserFactory.new().sequence({ status: "active" }, { status: "inactive" }).createMany([{}, {}, {}]);
```

### Related Models

The `has` method creates related models through one of the model's relations, and `hasAttached` attaches related models
through a pivot relation, with pivot attributes:

```ts
await UserFactory.new().has(PostFactory.new().count(2), "posts").hasAttached(RoleFactory.new(), { expires_at: null }).create();
```

The `for` method sets the parent a `belongsTo` relation points at:

```ts
await PostFactory.new().for(UserFactory.new(), "author").create();
```

Without a relation name, `for` uses the `belongsTo` relation named after the parent's class, so a `User` parent goes
through `user()`. It never picks a `morphTo` relation on its own; name one to use it. When the model has no relation
of the name you give, or none named after the parent's class, `for`, `has` and `hasAttached` throw a
`RelationNotFoundException` before anything is saved.

If you already have a model that should serve as the parent, pass it to `recycle`. The factory then reuses it instead
of making a new one:

```ts
const anna = await UserFactory.new().create({ name: "Anna" });

await PostFactory.new().count(3).for(UserFactory.new(), "author").recycle(anna).create();
```

The recycled models also stand in for the factories you return as attributes from `definition()`, as in
`user_id: UserFactory.new()`, and those factories receive the recycled models for their own attributes in turn.

### Hooks

The `afterMaking` and `afterCreating` methods run a callback after each model is made or created:

```ts
await UserFactory.new()
    .afterCreating(async (user) => {
        // ...
    })
    .create();
```

## Pruning

Some tables gather rows you no longer need after a while, such as logs. A model can say which of its rows are stale in a
`prunable()` method, and the `prune` function removes them:

```ts
import { prune } from "folio-orm";

export class Log extends Model.define("logs", {
    id: column.id(),
    message: column.string(),
    ...column.timestamps()
}) {
    prunable() {
        return Log.where("created_at", "<", new Date(Date.now() - 30 * 86_400_000));
    }

    pruning() {
        // runs before each log is removed
    }
}
```

There is no class discovery, so you pass `prune` the model classes. It returns how many rows it removed from each
model. The `chunk` option sets how many models it reads at a time:

```ts
await prune([Log, Session], { chunk: 1000 }); // { Log: 120, Session: 40 }
```

If you would like to see the counts without removing anything, pass `pretend: true`:

```ts
await prune([Log], { pretend: true }); // only counts
```

The `prune` function removes models one by one, so their events fire and each model's `pruning()` method runs. To
remove a model's stale rows in one statement instead, set `static massPrunable = true` on the model. The rows are then
removed without events:

```ts
export class Log extends Model.define("logs", {/* columns */}) {
    static override massPrunable = true;

    // ...
}
```
