import { afterEach, describe, expect, it } from "vitest";
import {
    addConnection,
    afterCommit,
    column,
    connection,
    db,
    Model,
    outsideTransaction,
    sql,
    transaction,
    transactionLevel,
    type ConnectionConfig
} from "folio-orm";
import { registerConnection } from "#src/database/connection";
import { connectionConfig, dialect, useDatabase } from "#tests/support/db";
import { Comment, Country, Log, Post, Role, User } from "#tests/support/models";
import { names, schema, sleep, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Transactions on each database: errors caught inside one, work started together under Promise.all, afterCommit
 * callbacks and listeners, deadlocks and serialization failures run again, find-or-create races, updates that race
 * each other, every query of a transaction on its one connection, and row locks.
 */

class Code extends Model.define("codes", {
    id: column.id(),
    name: column.string().fillable(),
    code: column.string().fillable()
}) {}

useOwnTables(["codes"], async () => {
    await schema().create("codes", (t) => {
        t.id();
        t.string("name");
        t.string("code").unique();
    });
});

afterEach(() => {
    User.flushEventListeners();
});

const anna = { name: "Anna", email: "anna@example.com" };
const bella = { name: "Bella", email: "bella@example.com" };
const chris = { name: "Chris", email: "chris@example.com" };

/**
 * The codes stored, sorted.
 */
async function codes(): Promise<string[]> {
    return [...(await Code.query().orderBy("code").pluck<string>("code"))];
}

/**
 * What a promise gives, or "timeout" when it takes longer than `ms` milliseconds.
 */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const clock = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
    });

    try {
        return await Promise.race([promise, clock]);
    } finally {
        clearTimeout(timer);
    }
}

/**
 * A promise to wait on and the function that resolves it, for code that must wait until another task reached a point.
 */
function signal(): { reached: Promise<void>; reach: () => void } {
    let reach!: () => void;
    const reached = new Promise<void>((resolve) => {
        reach = resolve;
    });

    return { reached, reach };
}

/**
 * A meeting point for two tasks: each calls arrive() and waits until both have.
 */
function meetingPoint(): { arrive: () => Promise<void> } {
    const met = signal();
    let arrived = 0;

    return {
        arrive: async () => {
            arrived++;

            if (arrived >= 2) {
                met.reach();
            }

            await met.reached;
        }
    };
}

describe("an error inside a transaction", () => {
    it("after a caught error, Postgres's COMMIT is a rollback: transaction() rejects and runs no afterCommit callback; the others commit", async () => {
        const ran: string[] = [];

        const run = transaction(async () => {
            await Code.create({ name: "Anna", code: "AA" });
            await afterCommit(() => void ran.push("mail"));

            try {
                await Code.create({ name: "Bella", code: "AA" });
            } catch {
                // the duplicate code: caught on purpose
            }
        });

        if (dialect === "postgres") {
            await expect(run).rejects.toThrow();
            expect(ran).toEqual([]);
            expect(await codes()).toEqual([]);
        } else {
            // a failed statement undoes only itself on MySQL, SQLite and SQL Server
            await run;
            expect(ran).toEqual(["mail"]);
            expect(await codes()).toEqual(["AA"]);
        }
    });

    it.runIf(dialect === "postgres")("a COMMIT refused by a deferred foreign key rejects and runs no afterCommit callback", async () => {
        await sql`drop table if exists deferred_links`.execute(db());
        await sql`create table deferred_links (id serial primary key, user_id integer not null references users (id) deferrable initially deferred)`.execute(
            db()
        );

        try {
            const ran: string[] = [];

            await expect(
                transaction(async () => {
                    await sql`insert into deferred_links (user_id) values (999999)`.execute(db());
                    await afterCommit(() => void ran.push("after"));
                })
            ).rejects.toThrow();

            expect(ran).toEqual([]);
            expect(Number((await sql<{ n: string }>`select count(*) as n from deferred_links`.execute(db())).rows[0]!.n)).toBe(0);
        } finally {
            await sql`drop table if exists deferred_links`.execute(db());
        }
    });

    it("createOrFirst(), insertOrIgnore() and a relation's firstOrCreate() keep the transaction usable", async () => {
        await transaction(async () => {
            const created = await User.create(anna);
            const again = await User.createOrFirst({ email: anna.email }, { name: "Copy" });
            expect(again.id).toBe(created.id);

            await User.query().insertOrIgnore([{ name: "Copy", email: anna.email, created_at: new Date(), updated_at: new Date() }]);
            await created.related("roles").firstOrCreate({ name: "admin" });
            await User.create(bella);
        });

        expect(await User.count()).toBe(2);
    });

    // no database gives one reliable way to see that raw SQL ended the transaction: Postgres, MySQL and SQLite run the
    // next query on the same connection with autocommit; SQL Server refuses it
    it("raw SQL that ends the transaction lets the later queries autocommit, except on SQL Server", async () => {
        await expect(
            transaction(async () => {
                await sql`rollback`.execute(db());
                await Country.create({ name: "Orphan", code: "OR" });
                throw new Error("abort");
            })
        ).rejects.toThrow();

        expect(await Country.where("code", "OR").count()).toBe(dialect === "mssql" ? 0 : 1);
    });

    it("a query that runs after its transaction has finished fails, rather than running on a pooled connection by accident", async () => {
        const committed = signal();
        let later!: Promise<unknown>;

        await transaction(async () => {
            await User.create(anna);
            later = committed.reached.then(() => User.create(bella));
        });

        committed.reach();

        await expect(later).rejects.toThrow(/finished|committed|complete/i);
        expect(await User.count()).toBe(1);
    });

    it("DDL inside transaction() commits the work before it on MySQL only", async () => {
        try {
            await transaction(async () => {
                await User.create(anna);
                await db().schema.createTable("ddl_scratch").addColumn("x", "integer").execute();
                throw new Error("roll back");
            }).catch(() => undefined);

            expect(await User.query().count()).toBe(dialect === "mysql" ? 1 : 0);
        } finally {
            await schema().dropIfExists("ddl_scratch");
        }
    });
});

describe("work started together inside a transaction", () => {
    it("when one query of a Promise.all fails, nothing is committed, and the connection goes back to the pool", async () => {
        let late!: Promise<unknown>;

        await expect(
            transaction(async () => {
                late = sleep(20).then(() => User.create(chris));

                await Promise.all([User.create(anna), User.create({ ...anna }), late]);
            })
        ).rejects.toThrow();

        await late.catch(() => undefined);

        expect(await User.count()).toBe(0);
        expect(connection().stats()[0]!.inUse).toBe(0);
    });

    it("a branch still running when the transaction rolls back doesn't write outside it", async () => {
        const rolledBack = signal();
        let late!: Promise<unknown>;

        await expect(
            transaction(() => {
                late = rolledBack.reached.then(() => User.create({ name: "Late", email: "late@example.com" }));

                return Promise.all([
                    User.create(anna),
                    (async () => {
                        await sleep(5);
                        throw new Error("boom");
                    })(),
                    late.catch(() => undefined)
                ]);
            })
        ).rejects.toThrow("boom");

        rolledBack.reach();

        await expect(late).rejects.toThrow(/rolled back/i);
        expect(await User.query().count()).toBe(0);
    });

    it("one failing savepoint rolls back only its own work, and the outer transaction commits", async () => {
        const outcome = await transaction(async () => {
            const results = await Promise.allSettled([
                transaction(async () => {
                    await User.create(anna);
                    await sleep(20);
                    throw new Error("Anna fails");
                }),
                transaction(async () => {
                    await User.create(bella);
                })
            ]);

            return results.map((r) => r.status);
        }).catch((err: unknown) => String(err));

        expect(outcome).toEqual(["rejected", "fulfilled"]);
        expect(names(await User.query().get())).toEqual(["Bella"]);
    });

    it("three savepoints that finish in reverse order all commit", async () => {
        await transaction(async () => {
            await Promise.all(
                [1, 2, 3].map((n) =>
                    transaction(async () => {
                        await Code.create({ name: `C${n}`, code: `C${n}` });
                        await sleep(10 * (4 - n));
                    })
                )
            );
        });

        expect(await codes()).toEqual(["C1", "C2", "C3"]);
    });

    it("three savepoints that finish in the order they started all commit", async () => {
        await transaction(async () => {
            await Promise.all(
                [1, 2, 3].map((n) =>
                    transaction(async () => {
                        await Code.create({ name: `C${n}`, code: `C${n}` });
                        await sleep(10 * n);
                    })
                )
            );
        });

        expect(await codes()).toEqual(["C1", "C2", "C3"]);
    });
});

describe("afterCommit callbacks and listeners", () => {
    it("a released savepoint's callbacks wait for the outer commit, and are dropped when the outer rolls back", async () => {
        const ran: string[] = [];

        await expect(
            transaction(async () => {
                await transaction(async () => {
                    await afterCommit(() => void ran.push("inner"));
                });
                throw new Error("outer fails");
            })
        ).rejects.toThrow("outer fails");

        expect(ran).toEqual([]);

        await transaction(async () => {
            await transaction(async () => {
                await afterCommit(() => void ran.push("rolled back inner"));
                throw new Error("x");
            }).catch(() => undefined);

            await transaction(async () => {
                await afterCommit(() => void ran.push("kept inner"));
            });

            expect(ran).toEqual([]);
        });

        expect(ran).toEqual(["kept inner"]);
    });

    it("a created listener's query joins the transaction and rolls back with it", async () => {
        User.created(async (user) => {
            await Log.create({ message: `user ${user.id}`, created_at: new Date() });
        });

        await expect(
            transaction(async () => {
                await User.create(anna);
                throw new Error("x");
            })
        ).rejects.toThrow("x");

        expect([await User.count(), await Log.count()]).toEqual([0, 0]);
    });

    it("an afterCommit listener doesn't run for a rolled-back savepoint", async () => {
        const sent: string[] = [];
        User.created((user) => sent.push(user.email), { afterCommit: true });

        await transaction(async () => {
            try {
                await transaction(async () => {
                    await User.create(bella);
                    throw new Error("inner");
                });
            } catch {
                // the savepoint rolled back
            }
        });

        expect(sent).toEqual([]);
        expect(await User.count()).toBe(0);
    });

    it("an afterCommit listener runs once, for the attempt that committed", async () => {
        const sent: string[] = [];
        User.created((user) => sent.push(user.email), { afterCommit: true });
        let first = true;

        await transaction(
            async () => {
                await User.create(chris);

                if (first) {
                    first = false;
                    throw Object.assign(new Error("deadlock detected"), { code: "40P01" });
                }
            },
            { attempts: 2 }
        );

        expect(sent).toEqual([chris.email]);
        expect(await User.count()).toBe(1);
    });
});

// SQLite has one connection, so its transactions never interleave
describe.skipIf(dialect === "sqlite")("deadlocks and serialization failures", () => {
    it("with one attempt, one of two crossing transactions fails with a deadlock", async () => {
        const first = await User.create(anna);
        const second = await User.create(bella);
        const meet = meetingPoint();

        /** Lock one user's row, wait for the other transaction to lock its own, then update the other's. */
        const swap = (mine: number, theirs: number) =>
            transaction(async () => {
                await User.query().whereKey(mine).lockForUpdate().first();
                await meet.arrive();
                await User.query().whereKey(theirs).update({ votes: 1 });
            });

        const results = await Promise.allSettled([swap(first.id, second.id), swap(second.id, first.id)]);

        expect(results.some((r) => r.status === "rejected" && /deadlock/i.test(String((r as PromiseRejectedResult).reason)))).toBe(true);
    });

    it("two transactions that lock rows in opposite orders both finish with attempts: 3", async () => {
        const first = await User.create(anna);
        const second = await User.create(bella);
        const meet = meetingPoint();

        /** Add a vote to one user, wait for the other transaction to do the same, then add one to the other user. */
        const swap = (mine: number, theirs: number) =>
            transaction(
                async () => {
                    await User.where("id", mine).increment("votes");
                    await meet.arrive();
                    await User.where("id", theirs).increment("votes");
                },
                { attempts: 3 }
            );

        await Promise.all([swap(first.id, second.id), swap(second.id, first.id)]);

        expect((await User.findOrFail(first.id)).votes).toBe(2);
        expect((await User.findOrFail(second.id)).votes).toBe(2);
    });

    it("the deadlock victim inside a nested transaction is run again and both workers finish", async () => {
        await Code.create({ name: "first", code: "LA" });
        await Code.create({ name: "second", code: "LB" });
        const meet = meetingPoint();
        let runs = 0;

        /** Lock one code, wait for the other worker to lock its own, then lock the other code, inside a savepoint. */
        const worker = (from: string, to: string) =>
            transaction(
                async () => {
                    runs++;

                    await transaction(async () => {
                        await Code.where("code", from).lockForUpdate().first();
                        await meet.arrive();
                        await Code.where("code", to).lockForUpdate().first();
                    });
                },
                { attempts: 3 }
            );

        const results = await Promise.allSettled([worker("LA", "LB"), worker("LB", "LA")]);

        expect(results.map((r) => (r.status === "rejected" ? String((r.reason as Error).message) : "ok"))).toEqual(["ok", "ok"]);
        expect(runs).toBeGreaterThan(2);
    });

    it.runIf(dialect === "postgres")("a serialization failure raised by a serializable transaction is run again", async () => {
        const meet = meetingPoint();
        let runs = 0;

        /** Count the S codes in a serializable transaction, then add one. */
        const writer = (code: string) =>
            transaction(
                async () => {
                    runs++;
                    await sql`set transaction isolation level serializable`.execute(db());
                    const seen = await Code.where("code", "like", "S%").count();

                    // only the first attempts meet: each has read before either writes
                    if (runs <= 2) {
                        await meet.arrive();
                    }

                    await Code.create({ name: `saw ${seen}`, code });
                },
                { attempts: 3 }
            );

        const results = await Promise.allSettled([writer("S1"), writer("S2")]);

        expect(results.map((r) => r.status)).toEqual(["fulfilled", "fulfilled"]);
        expect(runs).toBeGreaterThan(2);
        expect(await codes()).toEqual(["S1", "S2"]);
    });

    it.runIf(dialect === "mysql")(
        "a deadlock inside a savepoint runs the transaction again as a whole, instead of committing the work after it alone",
        async () => {
            addConnection({ ...connectionConfig(), pool: { max: 1 } } as ConnectionConfig, "rival");

            try {
                const a = await Country.create({ name: "a", code: "A" });
                const b = await Country.create({ name: "b", code: "B" });
                let attempt = 0;

                await transaction(
                    async () => {
                        attempt++;
                        await Country.create({ name: "Kept", code: "K1" });
                        await Country.whereKey(a.id).update({ name: `a${attempt}` });

                        if (attempt === 1) {
                            // another connection takes B and writes more rows (so it isn't the deadlock's victim), then
                            // waits for A
                            const tookB = signal();
                            const rival = transaction(
                                async () => {
                                    await Country.on("rival").whereKey(b.id).update({ name: "b-rival" });

                                    for (let i = 0; i < 20; i++) {
                                        await Country.on("rival").create({ name: `w${i}`, code: "W" });
                                    }

                                    tookB.reach();
                                    await Country.on("rival").whereKey(a.id).update({ name: "a-rival" });
                                },
                                { connection: "rival" }
                            ).catch(() => undefined);

                            await tookB.reached;

                            // this savepoint waits for B while the other connection waits for A: a deadlock
                            await transaction(async () => {
                                await Country.whereKey(b.id).update({ name: "b-mine" });
                            }).catch(() => undefined);

                            await rival;
                        }

                        await Country.create({ name: "After", code: "K2" });
                    },
                    { attempts: 3 }
                );

                expect(attempt).toBe(2);
                expect((await Country.query().whereIn("code", ["K1", "K2"]).orderBy("code").pluck("code")).all()).toEqual(["K1", "K2"]);
            } finally {
                await connection("rival").close();
            }
        }
    );
});

describe("find-or-create races", () => {
    it("ten createOrFirst() calls at once make one row and all return it", async () => {
        const made = await Promise.all(Array.from({ length: 10 }, () => User.createOrFirst({ email: "x@example.com" }, { name: "X" })));

        expect(new Set(made.map((u) => u.id)).size).toBe(1);
        expect(await User.query().count()).toBe(1);
    });

    it("ten concurrent createOrFirst() calls, each in its own transaction, all get the one row", async () => {
        const results = await Promise.all(
            Array.from({ length: 10 }, () => transaction(async () => Code.createOrFirst({ code: "GB" }, { name: "UK" })))
        );

        expect(new Set(results.map((c) => c.id)).size).toBe(1);
        expect(await Code.where("code", "GB").count()).toBe(1);
    });

    it("parallel firstOrCreate() calls give back one row", async () => {
        const results = await Promise.all(Array.from({ length: 8 }, () => User.firstOrCreate({ email: "race@example.com" }, { name: "R" })));

        expect(new Set(results.map((u) => u.id)).size).toBe(1);
    });

    it("parallel updateOrCreate() calls leave one row, and each returns the values it was given", async () => {
        const results = await Promise.all(
            Array.from({ length: 8 }, (_, i) => User.updateOrCreate({ email: "race@example.com" }, { name: "R", votes: i }))
        );

        expect(await User.where("email", "race@example.com").count()).toBe(1);
        expect(results.map((u) => u.votes)).toEqual([0, 1, 2, 3, 4, 5, 6, 7]);
    });

    it("parallel creates, attachOrFail and syncOrFail through one parent outside a transaction all succeed", async () => {
        const parent = await User.create(anna);
        const roles: Role[] = [];

        for (const name of ["admin", "editor", "viewer"]) {
            roles.push(await Role.create({ name }));
        }

        await Promise.all(Array.from({ length: 20 }, (_, i) => parent.related("posts").create({ title: `p${i}` })));
        expect(await parent.related("posts").count()).toBe(20);

        await Promise.all(roles.map((r) => parent.related("roles").attachOrFail(r.id)));
        await Promise.all(Array.from({ length: 5 }, () => parent.related("roles").syncOrFail(roles.map((r) => r.id))));
        expect(await parent.related("roles").count()).toBe(roles.length);
    });
});

describe("updates that race each other", () => {
    it("fifty increments at once add fifty", async () => {
        const created = await User.create(anna);

        await Promise.all(Array.from({ length: 50 }, async () => (await User.findOrFail(created.id)).increment("votes")));

        expect((await User.findOrFail(created.id)).votes).toBe(50);
    });

    /**
     * Two conditional updates of Anna's 50 votes: the first in a transaction that holds the row a while, the second
     * once the first has changed it. Each gives the number of rows it changed.
     */
    async function racingUpdates(limit: boolean): Promise<{ id: number; changed: number[] }> {
        const created = await User.create({ ...anna, votes: 50 });
        const updated = signal();

        /** The update to 51 or 52 votes, with or without a limit. */
        const update = (votes: number) => {
            const query = User.where("id", created.id).where("votes", 50);

            return (limit ? query.limit(1) : query).update({ votes });
        };

        const first = transaction(async () => {
            const changed = await update(51);
            updated.reach();
            await sleep(200);

            return changed;
        });

        const second = (async () => {
            await updated.reached;

            return update(52);
        })();

        return { id: created.id, changed: [await first, await second].sort() };
    }

    it("a conditional update with a limit changes the row once when two run at once", async () => {
        const { id, changed } = await racingUpdates(true);

        expect(changed).toEqual([0, 1]);
        expect((await User.findOrFail(id)).votes).toBe(51);
    });

    it("a conditional update without a limit changes the row once when two run at once", async () => {
        const { id, changed } = await racingUpdates(false);

        expect(changed).toEqual([0, 1]);
        expect((await User.findOrFail(id)).votes).toBe(51);
    });

    it("delete() with orderBy and limit removes exactly the two lowest ids", async () => {
        const created = await User.create(anna);

        for (const title of ["a", "b", "c", "d"]) {
            await Post.create({ user_id: created.id, title });
        }

        expect(await Post.query().orderBy("id").limit(2).delete()).toBe(2);
        expect((await Post.query().orderBy("id").pluck("title")).sort()).toEqual(["c", "d"]);
    });
});

describe("every query of a transaction runs on its connection", () => {
    /**
     * Anna in the United Kingdom, with a post, a comment and the role editor; the role admin.
     */
    async function seedAnna() {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const created = await User.create({ ...anna, country_id: gb.id });
        const post = await Post.create({ user_id: created.id, title: "P" });
        await Comment.create({ body: "c", user_id: created.id, commentable_type: "post", commentable_id: post.id });
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });
        await created.related("roles").attach(editor.id);

        return { created, admin };
    }

    /**
     * Run fn with the default connection replaced by one with a pool of a single connection, then put the old one back.
     */
    async function withSingleConnection(fn: () => Promise<void>): Promise<void> {
        const original = connection();
        const single = addConnection({ ...connectionConfig(), pool: { max: 1, acquireTimeout: 2000 } } as ConnectionConfig);

        try {
            await fn();
        } finally {
            registerConnection(original);
            await single.close();
        }
    }

    // SQLite: a second connection is a second, empty in-memory database (and SQLite has one connection anyway)
    it.skipIf(dialect === "sqlite")(
        "reads, eager loads and relation writes all run on a pool of one connection without waiting for another",
        async () => {
            const { created, admin } = await seedAnna();

            await withSingleConnection(async () => {
                await transaction(async () => {
                    const user = await User.query().with("posts", "roles").withCount("comments").lockForUpdate().findOrFail(created.id);
                    user.status = "inactive";
                    await user.save();
                    await user.refresh();
                    expect(user.status).toBe("inactive");

                    await user.related("roles").attach(admin.id);
                    await user.related("roles").sync([admin.id]);
                    await user.related("posts").createMany([{ title: "a" }, { title: "b" }]);
                    await user.related("posts").updateOrCreate({ title: "a" }, { votes: 1 });
                    await User.query().paginate(5, 1);
                    await User.query().chunk(2, async () => undefined);
                    await user.fresh();

                    const withCountry = await user.loadMissing("country");
                    expect(withCountry.country?.code).toBe("GB");
                });
            });

            expect(await Post.where("user_id", created.id).count()).toBe(3);
        }
    );

    it("load, loadCount, eager loads with paginate, cursor and chunk all see the uncommitted post", async () => {
        const created = await User.create(anna);

        await transaction(async () => {
            await created.related("posts").create({ title: "draft" });

            await created.load("posts");
            expect(created.getRelation("posts")).toHaveLength(1);

            await created.loadCount("posts");
            expect(created.getAttribute("posts_count" as never)).toBe(1);

            const page = await User.with("posts").paginate(10);
            expect(page.items()[0]!.posts).toHaveLength(1);

            const titles: string[] = [];

            for await (const post of Post.query().cursor()) {
                titles.push(post.title);
            }

            expect(titles).toEqual(["draft"]);

            let chunked = 0;

            await Post.query().chunk(10, (posts) => {
                chunked += posts.length;
            });

            expect(chunked).toBe(1);
            expect(await Post.query().fromReplica().count()).toBe(1);
        });
    });

    // SQLite's one connection is held by the transaction; SQL Server's default READ COMMITTED makes the reader outside
    // wait for the transaction's row lock, and the transaction waits for the reader
    it.skipIf(dialect === "sqlite" || dialect === "mssql")("the uncommitted post isn't visible outside the transaction", async () => {
        const created = await User.create(anna);

        const outside = await transaction(async () => {
            await created.related("posts").create({ title: "draft" });

            return outsideTransaction(() => Post.query().count());
        });

        expect(outside).toBe(0);
    });

    it("outsideTransaction() inside a transaction finishes on a connection of its own; SQLite, with its one connection, refuses at once", async () => {
        let outcome: string = "timeout";

        const run = transaction(async () => {
            await Country.create({ name: "Inside", code: "IN" });
            outcome = await within(
                3_000,
                outsideTransaction(() => Log.create({ message: "audit", created_at: new Date() })).then(() => "done")
            );
        });

        if (dialect === "sqlite") {
            await expect(run).rejects.toThrow(/outsideTransaction\(\) needs a second connection, and SQLite has one/);
            expect(await Log.where("message", "audit").count()).toBe(0);
            expect(await Country.where("code", "IN").count()).toBe(0);
        } else {
            await run;
            expect(outcome).toBe("done");
            expect(await Log.where("message", "audit").count()).toBe(1);
            expect(await Country.where("code", "IN").count()).toBe(1);
        }

        expect(transactionLevel()).toBe(0);
    });
});

describe("row locks", () => {
    /**
     * Anna in the United Kingdom with a post; Bella and Chris with neither.
     */
    async function seed() {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const created = await User.create({ ...anna, country_id: gb.id });
        await User.create(bella);
        await Post.create({ user_id: created.id, title: "p" });

        return created;
    }

    it("lockForUpdate() with a left join locks the model's rows", async () => {
        await seed();

        await transaction(async () => {
            const rows = await User.query().leftJoin("countries", "countries.id", "=", "users.country_id").select("users.*").lockForUpdate().get();
            expect(rows.length).toBe(2);
        });
    });

    it("lockForUpdate({ skipLocked }) with a limit, and sharedLock({ noWait }), run", async () => {
        await User.create(anna);

        await transaction(async () => {
            expect((await User.query().lockForUpdate({ skipLocked: true }).limit(1).get()).length).toBe(1);
            expect((await User.query().sharedLock({ noWait: true }).get()).length).toBe(1);
        });
    });

    it("a lock with a where on a unique column that isn't the key", async () => {
        await seed();

        await transaction(async () => {
            await expect(User.query().where("email", anna.email).lockForUpdate().firstOrFail()).resolves.toBeDefined();
        });
    });

    it("paginate() and count() of a locked query", async () => {
        await seed();

        await transaction(async () => {
            expect((await User.query().lockForUpdate().with("posts").paginate(10, 1)).total).toBe(2);
            expect(await User.query().lockForUpdate().count()).toBe(2);
        });
    });

    it("a shared lock with whereHas()", async () => {
        await seed();

        await transaction(async () => {
            await expect(User.query().sharedLock().whereHas("posts").get()).resolves.toHaveLength(1);
        });
    });

    it("a second lockForUpdate() of the same row waits for the first transaction", async () => {
        const created = await User.create(anna);
        const locked = signal();

        const first = transaction(async () => {
            await User.query().whereKey(created.id).lockForUpdate().firstOrFail();
            locked.reach();
            await sleep(300);
        });

        const waited = (async () => {
            await locked.reached;
            const start = Date.now();
            await transaction(() => User.query().whereKey(created.id).lockForUpdate().first());

            return Date.now() - start;
        })();

        expect(await waited).toBeGreaterThan(150);
        await first;
    });

    // a lock outside a transaction ends with its query; it still tells whether a row is held (with noWait), so folio
    // runs it as written. SQLite ignores row locks.
    it.skipIf(dialect === "sqlite")("lockForUpdate() outside a transaction runs as written, and its lock ends with the query", async () => {
        const created = await User.create(anna);

        await expect(User.query().lockForUpdate().get()).resolves.toHaveLength(1);
        await expect(User.query().whereKey(created.id).lockForUpdate({ noWait: true }).first()).resolves.toBeDefined();
    });
});
