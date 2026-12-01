# API Resources

When you build an API, you usually want a say in how each model looks in a response. A resource sits between your
models and the JSON your API sends. You write one resource class for each shape, and its `toArray()` method picks what
is sent.

## Writing Resources

A resource extends `JsonResource` and returns the output from `toArray()`. Inside it, `this.resource` is the model the
resource wraps:

```ts
import { JsonResource } from "folio-orm";

class PostResource extends JsonResource<Post> {
    override toArray() {
        return { id: this.resource.id, title: this.resource.title };
    }
}
```

To turn a model into a response, wrap it with `make` and call `toJSON`:

```ts
PostResource.make(post).toJSON(); // { data: { id: 1, title: "Hello" } }
```

### Resource Collections

The `collection` method wraps a list of models in the same way. When you pass it a page from `paginate`, the response
also has `links` and `meta`:

```ts
PostResource.collection(posts).toJSON(); // { data: [ ... ] }

PostResource.collection(await Post.query().paginate(25)).toJSON(); // { data: [ ... ], links: { ... }, meta: { ... } }
```

## Conditional Values

Some values belong in a response only some of the time. The resource has helpers that return a value when a condition
holds. When the condition fails, the key is left out of the output:

```ts
class UserResource extends JsonResource<User> {
    override toArray() {
        return {
            id: this.resource.id,
            name: this.resource.name,
            posts: PostResource.collection(this.whenLoaded("posts")),
            posts_count: this.whenCounted("posts"),
            role: this.when(this.resource.is_admin, "admin"),
            ...this.mergeWhen(this.resource.votes > 5, { popular: true })
        };
    }
}
```

The helpers are the following:

| Helper                                 | Includes the value when                                                 |
| -------------------------------------- | ----------------------------------------------------------------------- |
| `when(condition, value)`               | the condition holds                                                     |
| `whenNotNull(value)`                   | the value isn't `null`                                                  |
| `whenHas(attribute)`                   | the model has the attribute                                             |
| `whenLoaded(relation)`                 | the relation is loaded                                                  |
| `whenCounted(relation)`                | the relation was counted with `withCount`                               |
| `whenAggregated(relation, column, fn)` | the relation aggregate, such as `withSum("posts", "votes")`, was loaded |
| `whenPivotLoaded(table, value)`        | the model was loaded through that pivot table                           |
| `whenPivotLoadedAs(as, table, value)`  | as `whenPivotLoaded`, for a pivot renamed with `as("membership")`       |
| `mergeWhen(condition, values)`         | the condition holds, adding several keys at once                        |
| `merge(values)`                        | always, adding several keys at once                                     |

You spread `mergeWhen` and `merge` into the object that `toArray()` returns, as in the example above.

`whenHas`, `whenLoaded`, `whenCounted` and `whenAggregated` may take a value after their own arguments, which they
give in place of the attribute, the relation, the count or the aggregate. When it's a function, the helper calls it
with what it found. Pass `undefined` there to keep what was found. The value of `whenPivotLoaded` and
`whenPivotLoadedAs` works the same way, and a function is called with the pivot.

Each `when` helper also takes one more argument, a value to use when the condition fails instead of leaving the key
out. When it's a function, the helper calls it, and only when the value is needed. A `null` given there stays `null`:

```ts
role: this.when(this.resource.is_admin, "admin", "member"),
settings: this.whenNotNull(this.resource.settings, () => defaultSettings()),
email: this.whenHas("email", undefined, "hidden"),
post_count: this.whenLoaded("posts", (posts: Post[]) => posts.length, null),
top_votes: this.whenAggregated("posts", "votes", "max", (max) => `${max} votes`, "not loaded"),
```

A relation that is loaded but is `null`, such as a `belongsTo` with no row, gives `null` without the function being
called. So does an aggregate that is `null`, such as the largest value of no rows, and a count that is `null`.
`whenHas` calls its function with the attribute even when the attribute is `null`.

## Wrapping

The output goes under a `data` key. If you would like to turn that off for every resource, call
`JsonResource.withoutWrapping()`. To use another key, call `wrapWith` on the resource class:

```ts
JsonResource.withoutWrapping();

UserResource.wrapWith("user");
```

A collection made from a page adds `links` and `meta` next to the data.

With wrapping off, a resource's output is the output itself, and a collection's output is the list itself. When there
is top-level data to put next to it, the output stays under `data`. That happens when `with()` or `additional()` adds
something, and for every page, whose `links` and `meta` sit next to the data:

```ts
JsonResource.withoutWrapping();

PostResource.collection(posts).toJSON(); // [ { ... }, { ... } ]

PostResource.collection(await Post.query().paginate(25)).toJSON(); // { data: [ ... ], links: { ... }, meta: { ... } }
```

## Adding Top-Level Data

To add top-level data to every response of a resource, return it from `with()`. To add it to one response only, call
`additional()`:

```ts
class UserResource extends JsonResource<User> {
    // ...

    override with() {
        return { version: 1 };
    }
}

UserResource.make(user).toJSON(); // { data: { ... }, version: 1 }

UserResource.make(user).additional({ token }).toJSON(); // { data: { ... }, version: 1, token: "..." }
```

Each call to `additional()` adds to what the earlier calls added, and a key given again takes the later value.

## Typed Output

The `resolve` method returns the output with the type that `toArray()` describes. Conditional values are optional keys
in that type:

```ts
const output = UserResource.make(user).resolve();

output.posts_count; // number | undefined
```
