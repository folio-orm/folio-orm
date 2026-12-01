# Getting Started

folio-orm gives you Active Record models in TypeScript, for Postgres, MySQL, SQL Server and SQLite. Each model is a class for one
table of your database. The class describes the table's columns, and the model's attributes, relations and queries get
their types from that description.

This page takes you from installing the package to running your first queries, with links to the pages that cover each
part in full.

## Installation

The package isn't on npm yet, so you install it from GitHub, and npm builds it as part of the install. Install the
driver for your database alongside it:

::: code-group

```bash [Postgres]
npm install github:folio-orm/folio-orm pg
```

```bash [MySQL]
npm install github:folio-orm/folio-orm mysql2
```

```bash [SQL Server]
npm install github:folio-orm/folio-orm tedious tarn
```

```bash [SQLite]
npm install github:folio-orm/folio-orm
```

:::

SQLite runs on Node's built-in `node:sqlite` module, so it needs no driver.

folio-orm needs Node 22.13 or later. Your `tsconfig.json` should set `"moduleResolution"` to `"NodeNext"`, `"Node16"`
or `"Bundler"`.

## Connecting to a Database

Before you run a query, register a connection with `addConnection()`. A good place for it is a file of its own, which
your application imports once when it starts:

```ts
// src/database.ts
import { addConnection } from "folio-orm";

addConnection({
    driver: "postgres", // or "mysql", "mssql", or "sqlite" with a filename
    url: process.env.DATABASE_URL,
    pool: { max: 10 }
});
```

This registers the `"default"` connection. The [connections](./connections) page covers the rest of the settings,
including the pool and how many connections to allow, timeouts, several connections, read replicas and TLS.

## Defining Models

A model extends `Model.define()`, which takes the table's name and its columns. The model's relations go in its
`relations()` method. The following example defines a `User` that has many posts, and a `Post` that belongs to its
author:

```ts
import { Collection, Model, column } from "folio-orm";

export class User extends Model.define("users", {
    id: column.id(),
    name: column.string().fillable(),
    email: column.string().fillable(),
    votes: column.integer().default(0),
    ...column.timestamps()
}) {
    declare posts: Collection<Post>;

    relations() {
        return { posts: this.hasMany(() => Post, "user_id") };
    }
}

export class Post extends Model.define("posts", {
    id: column.id(),
    user_id: column.integer().fillable(),
    title: column.string().fillable(),
    published_at: column.datetime().nullable().fillable()
}) {
    declare author: User | null;

    relations() {
        return { author: this.belongsTo(() => User, "user_id") };
    }
}
```

Each `declare` line gives a relation's property its type, so `user.posts` reads as a collection of posts. The
[relations](./relations#declaring-relation-types) page explains how to write them.

The tables themselves come from your [migrations](./migrations). The [models](./models) page lists the column types and
what each one can add.

## Running Queries

Once your models are defined, you may create rows through them. The `create` method inserts a row and returns the new
model, and `related` lets you create rows through one of the model's relations:

```ts
const anna = await User.create({ name: "Anna", email: "anna@example.com" });

await anna.related("posts").create({ title: "Hello" });
```

To retrieve models, start a query with `query`, add your constraints, and call `get`. The `with` method loads a
relation along with the models:

```ts
const users = await User.query().where("votes", ">", 10).with("posts").orderBy("name").get();

users[0].posts[0].title; // string
```

Column and relation names are plain strings. A misspelled one fails when the query runs, so write a test that runs each
query.

To update a model, retrieve it, change its attributes and call `save`. Only the columns you changed are written back:

```ts
const user = await User.findOrFail(anna.id);

user.votes = 11;

await user.save(); // updates only the votes column
```

## Next Steps

[Models](./models) covers everything a model can do, [querying](./querying) covers the query builder, and
[relations](./relations) explains how related rows are defined and loaded.
