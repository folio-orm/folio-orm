# Transactions

A transaction runs a group of queries as one unit, so either all of their changes are saved or none of them are. In
folio-orm you wrap the work in `transaction()`, and every query inside it joins the transaction.

## Running a Transaction

The `transaction` function takes an async function and runs it in a database transaction. The transaction commits when
your function resolves, and rolls back when it throws:

```ts
import { transaction } from "folio-orm";

await transaction(async () => {
    const order = await Order.create({ user_id: user.id, total: "120.00" });

    await order.related("items").createMany(items); // the same transaction: nothing passed
});
```

Every query you await inside the function runs in the transaction, wherever it comes from. That includes queries in
other functions your code calls, and raw queries you write through `db()`. Nothing passes a transaction object around.

You may use `Promise.all` inside a transaction. The transaction has one connection, and that connection runs the queries
one at a time.

### Handling Deadlocks

A database may abort a transaction because of a deadlock or a serialisation failure. If you would like folio-orm to run
the transaction again when that happens, pass the number of `attempts`:

```ts
await transaction(
    async () => {
        // ...
    },
    { attempts: 3 }
);
```

Each attempt runs your function in a new transaction. If the last attempt fails too, the error is thrown.

### Using Another Connection

A transaction runs on the default connection. To run it on another [connection](./connections), pass the connection's
name:

```ts
await transaction(
    async () => {
        // ...
    },
    { connection: "reporting" }
);
```

## Nested Transactions

When you call `transaction()` inside another transaction, the inner call runs as a savepoint. If the inner function
throws, only its own work is rolled back, and the outer function may catch the error and carry on:

```ts
await transaction(async () => {
    await Order.create({ user_id: user.id, total: "120.00" });

    try {
        await transaction(async () => {
            // ...
        });
    } catch {
        // only the inner work was rolled back
    }
});
```

A transaction runs on one connection, and its savepoints are a stack. So inner transactions you start together, under
`Promise.all`, run one after another in the order they started, and each one's rollback undoes only its own work:

```ts
await transaction(async () => {
    await Promise.allSettled(orders.map((order) => transaction(() => order.ship())));
});
```

Some errors end the whole transaction on the database's side: a deadlock on MySQL, or any error on SQL Server when
`XACT_ABORT` is on. Catching the inner error can't save the transaction then. Nothing after it runs in the
transaction, and the outer `transaction()` throws the original error, or runs again on a deadlock when you gave it
`attempts`.

If you need to know how deep the current code is, `transactionLevel()` returns how many transactions it is running
inside.

## Running Code After a Commit

Some work should only happen once the transaction's changes are saved, such as sending an email about a new order. The
`afterCommit` function runs a callback once the outermost transaction commits, and never after a rollback:

```ts
import { afterCommit, transaction } from "folio-orm";

await transaction(async () => {
    const order = await Order.create({ user_id: user.id, total: "120.00" });

    afterCommit(() => mailer.send(order)); // after the commit, never after a rollback
});
```

Outside a transaction, `afterCommit` runs the callback straight away.

## Writing Outside a Transaction

Sometimes a write must be kept even if the transaction around it rolls back, such as a line in an audit log. The
`outsideTransaction` function runs a callback on its own connection, outside the current transaction:

```ts
import { outsideTransaction, transaction } from "folio-orm";

await transaction(async () => {
    await outsideTransaction(() => AuditLog.create({ message: "Transfer started" }));

    // ...
});
```

## Locking Rows

When you read a row in order to change it, you may lock it for the rest of the transaction. The `lockForUpdate` method
holds the rows a query selects until the transaction ends:

```ts
await transaction(async () => {
    const account = await Account.query().whereKey(id).lockForUpdate().firstOrFail();

    account.balance = add(account.balance, amount);

    await account.save();
});
```

The `sharedLock` method also holds the rows it selects until the transaction ends. If you already have the model,
`refreshForUpdate` does the same for its row:

```ts
await transaction(async () => {
    await account.refreshForUpdate();

    // ...
});
```

Outside a transaction a lock ends with its query, so it holds nothing for the code after it. That suits only a check,
such as `lockForUpdate({ noWait: true })` to see whether another connection holds the row.

> [!NOTE]
> SQLite has no row locks and ignores them. On SQLite, these methods read the rows without locking them.
