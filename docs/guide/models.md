# Models

A model is a class that stands for one table in your database. You use it to read rows from that table, and to insert,
update and delete them. Each model describes its own columns, and `Model.define()` builds the model's base class from
that description. From each column the model learns its TypeScript type, how to convert its value and how to treat it,
so there is no schema file to keep in step with your code.

## Defining Models

To define a model, pass the table name and its columns to `Model.define()` and extend the class it returns. Scopes,
relations and getters go in the class body:

```ts
import { Collection, Model, column } from "folio-orm";

export class Account extends Model.define("accounts", {
    id: column.uuid(),
    customer_id: column.uuid().fillable(),
    number: column.string(),
    type: column.enum(["savings", "current"]).fillable(),
    status: column.enum(["active", "frozen"]).default("active"),
    balance: column.decimal(2).default("0.00"),
    settings: column.json<{ statements?: "email" | "paper" }>().nullable().fillable(),
    pin: column.string().nullable().hidden().hashed(),
    ...column.timestamps()
}) {
    declare customer: Customer | null;
    declare transactions: Collection<Transaction>;

    static override scopes() {
        return this.scope({
            active: (q) => q.where("status", "active"),
            withBalanceAbove: (q, amount: string) => q.where("balance", ">", amount)
        });
    }

    relations() {
        return {
            customer: this.belongsTo(() => Customer, "customer_id"),
            transactions: this.hasMany(() => Transaction, "account_id")
        };
    }

    get masked_number() {
        return `******${this.number.slice(-4)}`;
    }
}
```

Each attribute has its column's type, and a query has the model's scopes:

```ts
const accounts = await Account.query().active().withBalanceAbove("1000.00").with("customer").get();
accounts[0].balance; // string: "1500.00"
```

Column and relation names are plain strings, so TypeScript doesn't check them. The database checks a column's name and
folio checks a relation's name when the query runs, which means a misspelled name fails the first time a test runs that
query. Write a test that runs each query.

The values you write are plain objects too. `create()` and `fill()` set only the columns you marked as fillable, and by
default they drop any other key without a word. To make them throw instead, so a misspelled key shows up in your tests,
call `Model.preventSilentlyDiscardingAttributes()` when your application starts.

The model doesn't say how a column is stored. Its length, its indexes, foreign keys and database default all belong in
your migrations, which you write on their own. The model describes only what the value is in TypeScript and how the
model treats it.

## Columns

You describe each column with one of the `column` methods. The table lists them, the type each one gives the attribute,
and the work the model does when it reads a row:

| Column                                      | In the model                           | Work when a row is read                            |
| ------------------------------------------- | -------------------------------------- | -------------------------------------------------- |
| `column.id()`                               | `number`                               | none. The database fills this auto-increment key   |
| `column.uuid()`                             | `string`                               | none. As the key, the model fills it with a UUIDv7 |
| `column.string()`                           | `string`                               | none                                               |
| `column.integer()`, `column.float()`        | `number`                               | none (Postgres returns `bigint` as text)           |
| `column.decimal(2)`                         | `string`, 2 decimal places             | the text is checked, and fixed only if it differs  |
| `column.boolean()`                          | `boolean`                              | MySQL's and SQLite's 1 / 0 become `true` / `false` |
| `column.date()`, `column.datetime()`        | `Date`                                 | none when the driver returns a `Date` (Postgres)   |
| `column.json<T>()`                          | `T`                                    | the JSON text is parsed (once, on every database)  |
| `column.enum(["a", "b"])`, `column.enum(E)` | one of the values                      | none. The values are checked when set and saved    |
| `column.enum(E).array()`                    | a list of the values                   | the JSON is parsed                                 |
| `column.cast(MoneyCast)`                    | what the cast's `get()` returns        | your `get()`                                       |
| `...column.timestamps()`                    | `created_at` and `updated_at`, `Date`s | set by the model on create and save                |
| `...column.softDeletes()`                   | `deleted_at`, a `Date \| null`         | turns on soft deletes                              |

### Dates and Times

folio writes and compares times in UTC on every database, whatever time zone your process runs in. It sets the
session to UTC on Postgres and MySQL, so `now()` and the database's own date functions agree.

A `column.date()` value is a `Date` at UTC midnight of its day: `"1990-05-17"` becomes `1990-05-17T00:00:00.000Z`.
Give a date column a `Date` in that form, or the `YYYY-MM-DD` text, and compare it the same way.

Postgres, SQLite and SQL Server keep times finer than a millisecond, which a `Date` can't hold. A time read from the
database keeps the database's own value with it, so comparing with it, or a cursor page that ends on it, finds the row
it came from. Change the `Date` and it holds only what a `Date` can.

MySQL's `datetime` keeps seconds. folio has MySQL cut the milliseconds of a time it writes there instead of
rounding them, so 23:59:59.6 stays on its day. Comparisons keep the exact time, so a `Date` with milliseconds isn't
equal to the second it was stored as: match such a column with a value to the second.

A JSON column without a cast reads as its JSON text on every database, as a `column.json()` reads it before parsing.
So the JSON string `"123"` stays the text `123` in a cast column, never the number 123.

### Big Numbers

A JavaScript number holds a whole number exactly up to 2^53. Past that, an integer reads as its digits in text, on
every database, so a big key or amount keeps every digit; below it, it stays a number.

A `column.decimal()` keeps its exact text on Postgres and MySQL, and `increment` adds to it exactly. Two databases
can't do that past 15 digits. SQLite has no decimal type: a `numeric` column keeps a float, so saving a decimal it
would store as another number (`12345678901234567.89` as `12345678901234568.00`) throws instead. SQL Server's driver
reads every decimal as a JavaScript number. On SQL Server `sum`, `min` and `max` of a decimal column still come back
as exact text.

The sum of a decimal column is its text at the column's scale on every database, `"0.00"` when no rows match. The
`withSum`, `withMin` and `withMax` of a column read as the column does: a decimal's at its scale, a time's as a `Date`.

### Column Settings

Each column may chain one or more settings:

| Setting        | What it does                                                                           |
| -------------- | -------------------------------------------------------------------------------------- |
| `.nullable()`  | the column can hold `null`, and `create()` may leave it out                            |
| `.fillable()`  | `fill()`, `create()` and `update()` may set it. Columns are guarded until marked       |
| `.hidden()`    | the column is left out of `toJSON()` and plain rows                                    |
| `.default(v)`  | new models start with `v`, and `create()` may leave it out                             |
| `.mutate(fn)`  | `fn` normalises each value as it's set, as in `.mutate((v) => v.trim().toLowerCase())` |
| `.hashed()`    | a string stored as a password hash, hashed on save                                     |
| `.encrypted()` | a string or JSON column stored encrypted, and read back decrypted                      |
| `.primary()`   | the primary key, when it isn't the column named `id`                                   |

## Primary Keys

The model's primary key is the column marked as primary, and `column.id()` is marked already. When no column is marked,
the key is the column named `id`. A `uuid` key isn't an integer key.

A `column.id()` key is an auto-increment key, so the model reads its value back from the insert. A `column.uuid()` key
is filled with a time-ordered UUIDv7 when the model is created. If you would like another kind of id, such as a ULID or
one of your own, you may override the model's `newUniqueId()` method:

```ts
import { Model, column, ulid } from "folio-orm";

export class Account extends Model.define("accounts", {
    id: column.uuid()
    // ...
}) {
    override newUniqueId() {
        return ulid();
    }
}
```

## Timestamps

When `created_at` or `updated_at` is one of a model's columns, the model keeps it up to date. `...column.timestamps()`
adds both. The model sets them when it inserts a row, and moves `updated_at` forward each time it updates one.

A model can also move a parent's `updated_at` whenever it saves. List the parent relations in the `touches` property:

```ts
export class Account extends Model.define("accounts", {/* columns */}) {
    static override touches = ["customer"];
}
```

If you would like to save a model without changing its timestamps, do the work inside `withoutTimestamps()`. The
timestamps stay off only while the function runs:

```ts
await Account.withoutTimestamps(async () => {
    account.status = "frozen";
    await account.save(); // updated_at keeps its value
});
```

## Scopes

A scope is a query method you write in the model, for a condition you use in many places. Your model returns its scopes
from `scopes()` through `this.scope()`. That call types each scope's query as the model's builder, and each scope
becomes a method of the model's queries, taking the arguments you wrote:

```ts
export class Account extends Model.define("accounts", {/* columns */}) {
    static override scopes() {
        return this.scope({
            active: (q) => q.where("status", "active"),
            withBalanceAbove: (q, amount: string) => q.where("balance", ">", amount),
            withTransactionsSince: (q, since: Date) => q.whereHas("transactions", (t) => t.where("created_at", ">", since))
        });
    }
}
```

You may call a scope on the model's own queries, on relation queries, and inside `whereHas()` and `with()` constraints.
Inside a constraint, name the query's type with `QueryOf`, so the closure knows it's an account query:

```ts
import type { QueryOf } from "folio-orm";

await Account.query().active().withBalanceAbove("1000.00").get();
await customer.related("accounts").active().get();
await Customer.whereHas("accounts", (q: QueryOf<typeof Account>) => q.active()).get();
```

A scope returns the query, or returns nothing when it changes the query in place. Each scope needs a name that isn't
already a query method. A scope named `where`, for example, throws when the model is first queried.

## Attributes

Each column becomes a property of the model that holds its cast value, so `account.settings` is an object and
`account.created_at` is a `Date`. These are ordinary properties. `console.log(account)` shows them, and `{ ...account }`
copies them.

The first time a model class reads a row, it checks each column name once. A column named like a model method, such as
`save` or `load`, throws a `ColumnCollisionException`, so a column can never quietly hide one of the model's methods.

### Mass Assignment

`fill()`, `create()`, `update()` and `firstOrCreate()` set only the columns marked `.fillable()`, and their types accept
only those columns. This keeps a request body from setting a column your own code should control, such as `balance`.

The model drops any other key it's given. If you would rather it throw a `MassAssignmentException`, call
`Model.preventSilentlyDiscardingAttributes()` when your application starts:

```ts
import { Model } from "folio-orm";

Model.preventSilentlyDiscardingAttributes();
```

When you need to set guarded columns yourself, `forceFill()` and `forceCreate()` skip the check, and so does any code
you run inside `Model.unguarded(fn)`:

```ts
await Account.forceCreate({ customer_id, type: "savings", balance: "1000.00" });
```

While models are unguarded, `isFillable()` is true for every key, `isGuarded()` is false and `getGuarded()` is empty.

### Mutators and Accessors

A mutator normalises a value on its way into the model. You add one to a column with `.mutate()`:

```ts
email: column.string().fillable().mutate((v) => v.trim().toLowerCase()),
```

A mutator runs once on every value written. When you fill a value or set it with `setAttribute()`, the mutator runs
straight away. When you assign the property directly, as in `customer.email = " ANNA@example.com "`, it runs when the
model is saved.

An accessor is a plain getter, like `masked_number` in the `Account` model above. To include an accessor in `toJSON()`,
list it in the model's `appends` property. A name in `appends` needs an accessor or an attribute of that name, so a
misspelt one throws instead of leaving the key out without a word.

`hasAttribute(key)` is true for an attribute the model holds, for a column it casts (whether the query read it or not)
and for an accessor. A relation isn't an attribute.

### Change Tracking

Each model remembers the values it was read with, so `save()` writes only the columns that changed. You may ask the
model what changed before and after a save:

```ts
account.status = "frozen";
account.isDirty("status"); // true
account.getDirty(); // { status: "frozen" }
account.getOriginal("status"); // the value it was read with
await account.save();
account.wasChanged("status"); // true
account.getChanges(); // { status: "frozen", updated_at: … }
```

The model compares values by the column's type. Two `Date`s with the same time aren't a change, and neither is the same
JSON with its keys in another order, or `"10.50"` and `"10.5"` in a `decimal(2)` column. A change you make inside an
object attribute, such as `account.settings.statements = "paper"`, is seen too. To put every attribute back to its
original value, call `discardChanges()`. It also forgets what the last save changed, so `getChanges()` and
`getPrevious()` are empty afterwards.

`getOriginal()` gives the original values cast, and `getRawOriginal()` gives them as the database returned them,
without casting them again. An encrypted column gives its stored text, the same text on every call. Since these are the
driver's own values, they differ where the drivers do. A boolean is `0` or `1` on MySQL and SQLite, and `true` or
`false` on Postgres and SQL Server, and a `date` column is `YYYY-MM-DD` text everywhere except SQL Server, which gives a
`Date`. After a save, `getRawOriginal()` gives what the save wrote.

### Values Across Several Columns

Sometimes one value is stored across several columns, like an address kept as a line and a city. A cast of your own
marked `multiple: true` handles this. Give the cast a column under its own name, next to the columns it fills:

```ts
import { Model, column, type CastsAttributes } from "folio-orm";

class Address {
    constructor(
        readonly line: string,
        readonly city: string
    ) {}
}

export const AddressCast: CastsAttributes<Address | null> = {
    multiple: true,
    get: (_model, _key, _value, row) => (row.address_line ? new Address(row.address_line as string, row.address_city as string) : null),
    set: (_model, _key, value) => ({ address_line: value?.line ?? null, address_city: value?.city ?? null })
};

export class Shipment extends Model.define("shipments", {
    id: column.uuid(),
    address_line: column.string().nullable(),
    address_city: column.string().nullable(),
    address: column.cast(AddressCast).fillable(),
    ...column.timestamps()
}) {}

shipment.address = new Address("1 High Street", "London"); // sets address_line and address_city
```

The model doesn't store `address` itself. Reading it builds the value from its columns, and change tracking watches
those columns. If you need extra casts for one query only, you may pass them to the query's `withCasts({ ... })` method.

A cast you pass there is written by name, such as `"integer"`, `"datetime"`, `"datetime:Y-m-d"` with a format, or
`"decimal:2"` with its scale. A decimal needs its scale, since without one every value would lose its decimal places, so
`"decimal"` alone is refused. So is a name folio doesn't know, or text after the colon of a cast that takes none, such as
`"integer:5"`. The error names the model and the column, and `withCasts` throws it when you call it, before the query
is sent.

## Converting Models to JSON

To turn a model into JSON, pass it to `JSON.stringify()` or call `account.toJSON()`. The result holds the model's
attributes without its hidden columns, with the accessors in `appends` added and dates written as ISO 8601. Every
loaded relation is converted the same way.

A few static properties change the output for every model of the class. `appends` lists the accessors to add. When you
set `visible`, it lists the only attributes `toJSON()` keeps. `dateFormat` sets how dates are written, and without it
they are ISO 8601:

```ts
export class Account extends Model.define("accounts", {/* columns */}) {
    static override appends = ["masked_number"];
}
```

You may also change the output of a single model. `makeHidden()` adds attributes to the model's hidden list, and a
hidden attribute stays out even when the visible list names it. `makeVisible()` takes attributes off the hidden list,
and adds them to the visible list when the model has one. `append()` adds accessors. On a model made by
`Model.define()`, `append()` throws straight away for a name that is no accessor, attribute or column; on any other
model, `toJSON()` throws for it:

```ts
return account.makeHidden("balance").append("masked_number");
```

`withoutRelations()` returns a copy of the model without its loaded relations. The copy keeps the model's hidden,
visible and appended attributes, and it shares no `Date` or JSON value with the model, so a change inside the copy's
`settings` leaves the model as it was.

`setRelations()` replaces every loaded relation with the ones you give it, and a relation it doesn't name is no longer
loaded.

## Other Settings

The columns give a model its key, its fillable and hidden columns, casts, defaults, mutators, timestamps and soft
deletes. The remaining settings are `static` properties on the class:

```ts
export class Account extends Model.define("accounts", {/* columns */}) {
    static override connection = "reporting";
    static override alwaysWith = ["customer"];
    static override perPage = 25;
}
```

`connection` names the connection the model's queries use, which [Connections](./connections) explains. `alwaysWith`
lists relations that every query loads, and `alwaysWithCount` relations that every query counts. A model's
`newQueryWithoutRelationships()` leaves out both, and keeps the global scopes. `perPage` is the page size `paginate()`
uses when you don't pass one, and it is 15 unless you set it.

`morphClass` sets the type the model stores in polymorphic `_type` columns. `dispatchesEvents` maps event names to
listeners, and `useFactory` names the model's factory class.

## Strict Mode

`Model.shouldBeStrict()` turns on two checks that catch mistakes early. With it, `fill()` throws when it's given an
unknown or guarded key instead of dropping it. Reading a column the query didn't select throws too, as when you call
`getAttribute("email")` after `select("id")`:

```ts
import { Model } from "folio-orm";

Model.shouldBeStrict();
```

Reading a relation that wasn't loaded always throws, in strict mode or out of it, because models never load relations
lazily.
