import { sql } from "kysely";
import { afterEach, describe, expect, it } from "vitest";
import { afterCommit, db, outsideTransaction, transaction, transactionLevel } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";

useDatabase();

afterEach(() => {
    User.flushEventListeners();
});

describe("transactions", () => {
    it("commit when fn resolves, roll back when it throws; every query joins without being told", async () => {
        await transaction(async () => {
            const user = await User.create({ name: "Anna", email: "anna@example.com" });
            await user.related("posts").create({ title: "One" });
            expect(transactionLevel()).toBe(1);
        });
        expect(await Post.count()).toBe(1);
        await expect(
            transaction(async () => {
                await User.create({ name: "Bella", email: "bella@example.com" });
                throw new Error("boom");
            })
        ).rejects.toThrow("boom");
        expect(await User.where("name", "Bella").count()).toBe(0);
        expect(transactionLevel()).toBe(0);
    });

    it("a transaction inside another is a savepoint", async () => {
        await transaction(async () => {
            await User.create({ name: "Anna", email: "anna@example.com" });
            await expect(
                transaction(async () => {
                    expect(transactionLevel()).toBe(2);
                    await User.create({ name: "Bella", email: "bella@example.com" });
                    throw new Error("inner");
                })
            ).rejects.toThrow("inner");
            await User.create({ name: "Chris", email: "chris@example.com" });
        });
        expect((await User.query().orderBy("name").pluck("name")).all()).toEqual(["Anna", "Chris"]);
    });

    it("afterCommit runs after the outermost commit, never after a rollback", async () => {
        const ran: string[] = [];
        await transaction(async () => {
            await afterCommit(() => void ran.push("outer"));
            await transaction(async () => {
                await afterCommit(() => void ran.push("inner"));
            });
            await transaction(async () => {
                await afterCommit(() => void ran.push("rolled back"));
                throw new Error("x");
            }).catch(() => undefined);
            expect(ran).toEqual([]);
        });
        expect(ran).toEqual(["outer", "inner"]);
        await transaction(async () => {
            await afterCommit(() => void ran.push("never"));
            throw new Error("x");
        }).catch(() => undefined);
        expect(ran).toEqual(["outer", "inner"]);
        await afterCommit(() => void ran.push("now"));
        expect(ran).toEqual(["outer", "inner", "now"]);
    });

    it("model events marked afterCommit wait for the commit", async () => {
        const seen: string[] = [];
        User.created((user) => void seen.push(user.name), { afterCommit: true });
        await transaction(async () => {
            await User.create({ name: "Anna", email: "anna@example.com" });
            expect(seen).toEqual([]);
        });
        expect(seen).toEqual(["Anna"]);
    });

    it("a replicating listener marked afterCommit waits for the commit inside a transaction, and runs at once outside one", async () => {
        const seen: string[] = [];
        User.replicating((copy) => void seen.push(copy.name), { afterCommit: true });

        try {
            const anna = await User.create({ name: "Anna", email: "anna@example.com" });

            await transaction(async () => {
                anna.replicate();
                expect(seen).toEqual([]);
            });

            expect(seen).toEqual(["Anna"]);

            anna.replicate();

            expect(seen).toEqual(["Anna", "Anna"]);
        } finally {
            User.flushEventListeners();
        }
    });

    it("Promise.all inside a transaction queues on its one connection", async () => {
        await transaction(async () => {
            await Promise.all(Array.from({ length: 10 }, (_, i) => User.create({ name: `U${i}`, email: `u${i}@example.com` })));
            const counts = await Promise.all([User.count(), User.where("name", "U1").count(), db().selectFrom("users").selectAll().execute()]);
            expect(counts[0]).toBe(10);
            expect(counts[1]).toBe(1);
        });
        expect(await User.count()).toBe(10);
    });

    it("retries on a concurrency error when given attempts", async () => {
        let runs = 0;
        await transaction(
            async () => {
                runs++;
                await User.create({ name: `Run${runs}`, email: `run${runs}@example.com` });
                if (runs < 3) throw Object.assign(new Error("could not serialize access"), { code: "40001" });
            },
            { attempts: 3 }
        );
        expect(runs).toBe(3);
        expect((await User.query().pluck("name")).all()).toEqual(["Run3"]);
    });

    // SQLite has one connection, which the transaction holds
    it("refreshForUpdate reads the row again inside a transaction", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 1 });
        await User.where("id", anna.id).update({ votes: 5 });
        await transaction(async () => {
            await anna.refreshForUpdate();
            expect(anna.votes).toBe(5);
            anna.votes += 1;
            await anna.save();
        });
        expect((await User.find(anna.id))!.votes).toBe(6);
    });

    it.skipIf(dialect === "sqlite")("refreshForUpdate locks the row: another connection can't lock it until the commit", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const lockFromOutside = () => outsideTransaction(() => User.query().whereKey(anna.id).lockForUpdate({ noWait: true }).first());
        await transaction(async () => {
            await anna.refreshForUpdate();
            await expect(lockFromOutside()).rejects.toThrow();
        });
        await expect(lockFromOutside()).resolves.toBeDefined();
    });

    it.skipIf(dialect === "sqlite")("outsideTransaction writes on its own connection, kept even if the transaction rolls back", async () => {
        await transaction(async () => {
            await User.create({ name: "Anna", email: "anna@example.com" });
            await outsideTransaction(() => User.create({ name: "Kept", email: "kept@example.com" }));
            throw new Error("roll back");
        }).catch(() => undefined);
        expect((await User.query().pluck("name")).all()).toEqual(["Kept"]);
    });
});

describe("nested transactions started together, and transactions the database ends", () => {
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

    /** The country codes saved, in order. */
    const codes = async () => (await Country.query().orderBy("code").pluck("code")).all();

    it("savepoints under Promise.all run one after another, and each rollback undoes only its own work", async () => {
        await transaction(async () => {
            await Promise.allSettled(
                ["A", "B", "C"].map((code, i) =>
                    transaction(async () => {
                        await Country.create({ name: code, code });
                        await sleep(10 * (3 - i));

                        if (code === "A") {
                            throw new Error("A fails late");
                        }
                    })
                )
            );
        });

        expect(await codes()).toEqual(["B", "C"]);
    });

    it.runIf(dialect === "mssql")("a transaction SQL Server ends on an error reports that error, and keeps nothing after it", async () => {
        const outcome = await transaction(async () => {
            // the driver runs each statement through sp_executesql, where a SET lasts only for that call
            await transaction(async () => {
                await sql`set xact_abort on; insert into countries (name, code) values (null, 'Z')`.execute(db());
            }).catch(() => undefined);

            await Country.create({ name: "After", code: "Z2" });
        }).then(
            () => "committed",
            (err: Error) => err.message
        );

        expect(outcome).toMatch(/NULL/);
        expect(await codes()).toEqual([]);
    });
});

describe("writes under concurrency", () => {
    it.runIf(dialect === "postgres")("two conditional updates with a limit at once change the row once", async () => {
        const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 50 });

        const first = transaction(async () => {
            const changed = await User.where("id", anna.id).where("votes", 50).limit(1).update({ votes: 51 });
            await sleep(300);

            return changed;
        });
        const second = (async () => {
            await sleep(100);

            return User.where("id", anna.id).where("votes", 50).limit(1).update({ votes: 52 });
        })();

        expect([await first, await second].sort()).toEqual([0, 1]);
        expect((await User.findOrFail(anna.id)).votes).toBe(51);
    });
});

describe("callbacks, cursors and locks in transactions", () => {
    it("every afterCommit callback runs after one throws, and the error says the data is committed", async () => {
        const ran: string[] = [];

        const run = transaction(async () => {
            await User.create({ name: "Anna", email: "anna@example.com" });
            await afterCommit(() => {
                ran.push("first");
                throw new Error("mail down");
            });
            await afterCommit(() => {
                ran.push("second");
            });
        });

        await expect(run).rejects.toThrow(/committed, but 1 of its afterCommit callbacks threw: mail down/);
        expect(ran).toEqual(["first", "second"]);
        expect(await User.count()).toBe(1);
    });

    it("a cursor() loop that queries each row finishes inside a transaction", async () => {
        for (const name of ["Anna", "Bella", "Chris"]) {
            await User.create({ name, email: `${name.toLowerCase()}@example.com` });
        }

        await transaction(async () => {
            for await (const user of User.query().orderBy("id").cursor()) {
                await Post.create({ user_id: user.id, title: user.name });
            }
        });

        expect(await Post.count()).toBe(3);
    });

    it.runIf(dialect === "postgres")("a lock on a query with a left join names the model's table", () => {
        const { sql: text } = User.query().leftJoin("posts", "posts.user_id", "=", "users.id").lockForUpdate().toCompiled();

        expect(text).toMatch(/for update of "users"$/);
    });
});
