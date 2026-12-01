import { describe, expect, it } from "vitest";
import { useDatabase } from "#tests/support/db";
import { Post, User } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Reading many rows a page at a time: lazy, lazyById and lazyByIdDesc (async iterators), chunkByIdDesc and eachById
 * (callbacks), and forPageBeforeId (one page before a key). Each is checked for its order, where its pages end, rows
 * changed or deleted while it runs, soft-deleted rows, and an empty table.
 */

/**
 * Anna, Bella, Chris (soft-deleted) and Dave; Anna's posts "One" to "Five", in that key order, with 5, 1, 4, 2 and 3
 * votes.
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    const chris = await User.create({ name: "Chris", email: "chris@example.com" });
    const dave = await User.create({ name: "Dave", email: "dave@example.com" });
    await chris.delete();

    const posts: Post[] = [];
    for (const [title, votes] of [
        ["One", 5],
        ["Two", 1],
        ["Three", 4],
        ["Four", 2],
        ["Five", 3]
    ] as const) {
        posts.push(await Post.create({ user_id: anna.id, title, votes }));
    }

    return { anna, bella, chris, dave, posts };
}

/**
 * Every item an async iterator yields, in order.
 */
async function collect<T>(items: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];

    for await (const item of items) {
        out.push(item);
    }

    return out;
}

/**
 * The titles of some posts, in their order.
 */
function titlesOf(posts: readonly Post[]): string[] {
    return posts.map((post) => post.title);
}

/**
 * The names of some users, in their order.
 */
function namesOf(users: readonly User[]): string[] {
    return users.map((user) => user.name);
}

describe("lazy", () => {
    it("yields every model in key order, reading a page at a time", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => collect(Post.lazy(2)));
        expect(titlesOf(result)).toEqual(["One", "Two", "Three", "Four", "Five"]);
        expect(statements).toHaveLength(3);
    });

    it("reads one more, empty page when the last page is full", async () => {
        const { posts } = await seed();
        await posts[4]!.delete();

        const { result, statements } = await sqlOf(() => collect(Post.query().lazy(2)));
        expect(titlesOf(result)).toEqual(["One", "Two", "Three", "Four"]);
        expect(statements).toHaveLength(3);
    });

    it("keeps the query's own order", async () => {
        await seed();

        expect(titlesOf(await collect(Post.query().orderByDesc("votes").lazy(2)))).toEqual(["One", "Three", "Five", "Four", "Two"]);
    });

    it("leaves soft-deleted rows out, unless the query includes trashed rows", async () => {
        await seed();

        expect(namesOf(await collect(User.lazy(1)))).toEqual(["Anna", "Bella", "Dave"]);
        expect(namesOf(await collect(User.withTrashed().lazy(3)))).toEqual(["Anna", "Bella", "Chris", "Dave"]);
    });

    it("yields every row once when the loop changes a column outside the order and the conditions", async () => {
        await seed();
        const seen: string[] = [];

        for await (const post of Post.query().lazy(2)) {
            seen.push(post.title);
            await Post.where("id", post.id).update({ votes: 100 });
        }

        expect(seen).toEqual(["One", "Two", "Three", "Four", "Five"]);
        expect(await Post.where("votes", 100).count()).toBe(5);
    });

    it("yields nothing from an empty table, after one query", async () => {
        const { result, statements } = await sqlOf(() => collect(Post.lazy(2)));

        expect(result).toEqual([]);
        expect(statements).toHaveLength(1);
    });
});

describe("lazyById", () => {
    it("yields every model in key order, paging by the last key", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => collect(Post.lazyById(2)));
        expect(titlesOf(result)).toEqual(["One", "Two", "Three", "Four", "Five"]);
        expect(statements).toHaveLength(3);
    });

    it("yields every row once when the loop deletes the rows it has seen", async () => {
        await seed();
        const seen: string[] = [];

        for await (const post of Post.query().lazyById(2)) {
            seen.push(post.title);
            await post.delete();
        }

        expect(seen).toEqual(["One", "Two", "Three", "Four", "Five"]);
        expect(await Post.count()).toBe(0);
    });

    it("reaches a row the loop adds after the current key", async () => {
        const { anna } = await seed();
        const seen: string[] = [];

        for await (const post of Post.query().lazyById(2)) {
            seen.push(post.title);

            if (post.title === "One") {
                await Post.create({ user_id: anna.id, title: "Six", votes: 6 });
            }
        }

        expect(seen).toEqual(["One", "Two", "Three", "Four", "Five", "Six"]);
    });

    it("pages by another column when given one", async () => {
        await seed();

        expect(titlesOf(await collect(Post.query().lazyById(2, "votes")))).toEqual(["Two", "Four", "Five", "Three", "One"]);
    });

    it("leaves soft-deleted rows out, unless the query includes trashed rows", async () => {
        await seed();

        expect(namesOf(await collect(User.lazyById(1)))).toEqual(["Anna", "Bella", "Dave"]);
        expect(namesOf(await collect(User.withTrashed().lazyById(1)))).toEqual(["Anna", "Bella", "Chris", "Dave"]);
    });

    it("yields nothing from an empty table, after one query", async () => {
        const { result, statements } = await sqlOf(() => collect(Post.lazyById(2)));

        expect(result).toEqual([]);
        expect(statements).toHaveLength(1);
    });
});

describe("lazyByIdDesc", () => {
    it("yields every model from the highest key down, paging by the last key", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => collect(Post.query().lazyByIdDesc(2)));
        expect(titlesOf(result)).toEqual(["Five", "Four", "Three", "Two", "One"]);
        expect(statements).toHaveLength(3);
    });

    it("yields every row once when the loop deletes the rows it has seen", async () => {
        await seed();
        const seen: string[] = [];

        for await (const post of Post.query().lazyByIdDesc(2)) {
            seen.push(post.title);
            await post.delete();
        }

        expect(seen).toEqual(["Five", "Four", "Three", "Two", "One"]);
    });

    it("pages by another column when given one", async () => {
        await seed();

        expect(titlesOf(await collect(Post.query().lazyByIdDesc(2, "votes")))).toEqual(["One", "Three", "Five", "Four", "Two"]);
    });

    it("leaves soft-deleted rows out", async () => {
        await seed();

        expect(namesOf(await collect(User.query().lazyByIdDesc(2)))).toEqual(["Dave", "Bella", "Anna"]);
    });

    it("yields nothing from an empty table", async () => {
        expect(await collect(Post.query().lazyByIdDesc(2))).toEqual([]);
    });
});

describe("chunkByIdDesc", () => {
    it("passes the pages from the highest key down, with their numbers", async () => {
        await seed();
        const pages: [number, string[]][] = [];

        const done = await Post.query().chunkByIdDesc(2, (posts, page) => {
            pages.push([page, titlesOf(posts)]);
        });

        expect(done).toBe(true);
        expect(pages).toEqual([
            [1, ["Five", "Four"]],
            [2, ["Three", "Two"]],
            [3, ["One"]]
        ]);
    });

    it("stops when the callback returns false, and returns false", async () => {
        await seed();
        const pages: string[][] = [];

        const done = await Post.query().chunkByIdDesc(2, (posts) => {
            pages.push(titlesOf(posts));

            return false;
        });

        expect(done).toBe(false);
        expect(pages).toEqual([["Five", "Four"]]);
    });

    it("reads every page when the callback deletes the rows it was given", async () => {
        await seed();
        const seen: string[] = [];

        await Post.query().chunkByIdDesc(2, async (posts) => {
            seen.push(...titlesOf(posts));
            await Post.query()
                .whereKey(posts.map((post) => post.id))
                .delete();
        });

        expect(seen).toEqual(["Five", "Four", "Three", "Two", "One"]);
    });

    it("leaves soft-deleted rows out", async () => {
        await seed();
        const pages: string[][] = [];

        await User.query().chunkByIdDesc(2, (users) => {
            pages.push(namesOf(users));
        });

        expect(pages).toEqual([["Dave", "Bella"], ["Anna"]]);
    });

    it("throws when the key isn't among the selected columns", async () => {
        await seed();

        await expect(
            Post.query()
                .select("title")
                .chunkByIdDesc(2, () => {})
        ).rejects.toThrow("chunkByIdDesc: the column [id] is missing from the results.");
    });

    it("never calls the callback on an empty table, and returns true", async () => {
        let calls = 0;

        expect(
            await Post.query().chunkByIdDesc(2, () => {
                calls++;
            })
        ).toBe(true);
        expect(calls).toBe(0);
    });
});

describe("eachById", () => {
    it("passes every model in key order, with an index that runs across the pages", async () => {
        await seed();
        const seen: [string, number][] = [];

        const done = await Post.query().eachById((post, index) => {
            seen.push([post.title, index]);
        }, 2);

        expect(done).toBe(true);
        expect(seen).toEqual([
            ["One", 0],
            ["Two", 1],
            ["Three", 2],
            ["Four", 3],
            ["Five", 4]
        ]);
    });

    it("stops at the model whose callback returns false, and returns false", async () => {
        await seed();
        const seen: string[] = [];

        const done = await Post.query().eachById((post) => {
            seen.push(post.title);

            return post.title === "Three" ? false : undefined;
        }, 2);

        expect(done).toBe(false);
        expect(seen).toEqual(["One", "Two", "Three"]);
    });

    it("passes every row once when the callback deletes each one", async () => {
        await seed();
        const seen: string[] = [];

        await Post.query().eachById(async (post) => {
            seen.push(post.title);
            await post.delete();
        }, 2);

        expect(seen).toEqual(["One", "Two", "Three", "Four", "Five"]);
    });

    it("pages by another column when given one", async () => {
        await seed();
        const seen: string[] = [];

        await Post.query().eachById(
            (post) => {
                seen.push(post.title);
            },
            2,
            "votes"
        );

        expect(seen).toEqual(["Two", "Four", "Five", "Three", "One"]);
    });

    it("leaves soft-deleted rows out", async () => {
        await seed();
        const seen: string[] = [];

        await User.query().eachById((user) => {
            seen.push(user.name);
        }, 1);

        expect(seen).toEqual(["Anna", "Bella", "Dave"]);
    });

    it("never calls the callback on an empty table, and returns true", async () => {
        let calls = 0;

        expect(
            await Post.query().eachById(() => {
                calls++;
            })
        ).toBe(true);
        expect(calls).toBe(0);
    });
});

describe("forPageBeforeId", () => {
    it("reads the page of rows before a key, highest key first", async () => {
        const { posts } = await seed();

        expect(titlesOf(await Post.query().forPageBeforeId(2, posts[3]!.id).get())).toEqual(["Three", "Two"]);
        expect(titlesOf(await Post.query().forPageBeforeId(2, posts[1]!.id).get())).toEqual(["One"]);
        expect(await Post.query().forPageBeforeId(2, posts[0]!.id).get()).toHaveLength(0);
    });

    it("pages by another column when given one", async () => {
        await seed();

        expect(titlesOf(await Post.query().forPageBeforeId(2, 4, "votes").get())).toEqual(["Five", "Four"]);
    });

    it("keeps the query's conditions and leaves soft-deleted rows out", async () => {
        const { dave, posts } = await seed();

        expect(namesOf(await User.query().forPageBeforeId(10, dave.id).get())).toEqual(["Bella", "Anna"]);
        expect(titlesOf(await Post.where("votes", ">", 1).forPageBeforeId(10, posts[4]!.id).get())).toEqual(["Four", "Three", "One"]);
    });
});

describe("forPageAfterId", () => {
    it("removes only the orders on its column: the query's other orders still order the page", async () => {
        const { posts } = await seed();

        expect(titlesOf(await Post.query().orderBy("votes").forPageAfterId(2, posts[0]!.id).get())).toEqual(["Two", "Four"]);
        expect(titlesOf(await Post.query().orderByDesc("id").forPageAfterId(2, posts[0]!.id).get())).toEqual(["Two", "Three"]);
    });

    it("reads from the first row with a null last key, and after 0 with 0", async () => {
        await seed();

        expect(titlesOf(await Post.query().forPageAfterId(2, null).get())).toEqual(["One", "Two"]);
        expect(titlesOf(await Post.query().forPageAfterId(2, 0).get())).toEqual(["One", "Two"]);
        expect(titlesOf(await Post.query().forPageAfterId(2).get())).toEqual(["One", "Two"]);
    });
});

describe("forPageBeforeId with no last key", () => {
    it("reads from the highest key with a null last key, and before 0 (no row) with 0, the default", async () => {
        await seed();

        expect(titlesOf(await Post.query().forPageBeforeId(2, null).get())).toEqual(["Five", "Four"]);
        expect(await Post.query().forPageBeforeId(2, 0).get()).toHaveLength(0);
        expect(await Post.query().forPageBeforeId(2).get()).toHaveLength(0);
    });
});

describe("a query with an orWhere", () => {
    // Anna's posts "Two" (1 vote) and "Four" (2 votes), or the one titled "One": three posts, the others never
    const query = () => Post.where("votes", "<", 3).orWhere("title", "One");

    it("chunkById, chunkByIdDesc and eachById page through its rows once each", async () => {
        await seed();
        const seen: string[] = [];
        const back: string[] = [];
        const each: string[] = [];

        await query().chunkById(1, (posts) => {
            seen.push(...titlesOf([...posts]));
        });
        await query().chunkByIdDesc(1, (posts) => {
            back.push(...titlesOf([...posts]));
        });
        await query().eachById((post) => {
            each.push(post.title);
        }, 1);

        expect(seen).toEqual(["One", "Two", "Four"]);
        expect(back).toEqual(["Four", "Two", "One"]);
        expect(each).toEqual(["One", "Two", "Four"]);
    });

    it("lazyById and lazyByIdDesc read its rows once each", async () => {
        await seed();

        expect(titlesOf(await collect(query().lazyById(1)))).toEqual(["One", "Two", "Four"]);
        expect(titlesOf(await collect(query().lazyByIdDesc(1)))).toEqual(["Four", "Two", "One"]);
    });

    it("forPageAfterId and forPageBeforeId keep to its rows", async () => {
        const { posts } = await seed();

        expect(titlesOf([...(await query().forPageAfterId(10, posts[0]!.id).get())])).toEqual(["Two", "Four"]);
        expect(titlesOf([...(await query().forPageBeforeId(10, posts[3]!.id).get())])).toEqual(["Two", "One"]);
    });
});

describe("the query's own limit and offset", () => {
    it("lazy reads no more rows than the limit, starting at the offset", async () => {
        await seed();

        expect(titlesOf(await collect(Post.query().orderBy("id").limit(2).lazy(1)))).toEqual(["One", "Two"]);
        expect(titlesOf(await collect(Post.query().orderBy("id").offset(1).limit(3).lazy(2)))).toEqual(["Two", "Three", "Four"]);
        expect(titlesOf(await collect(Post.query().orderBy("id").offset(3).lazy(1)))).toEqual(["Four", "Five"]);
    });

    it("lazy with a limit of 0 yields nothing and sends nothing", async () => {
        await seed();

        const { result, statements } = await sqlOf(() => collect(Post.query().limit(0).lazy(2)));
        expect(result).toEqual([]);
        expect(statements).toHaveLength(0);
    });

    it("chunk and each read no more rows than the limit, starting at the offset", async () => {
        await seed();
        const pages: string[][] = [];
        const seen: string[] = [];

        await Post.query()
            .orderBy("id")
            .offset(1)
            .limit(3)
            .chunk(2, (posts) => {
                pages.push(titlesOf(posts));
            });
        await Post.query()
            .orderBy("id")
            .limit(3)
            .each((post) => {
                seen.push(post.title);
            }, 2);

        expect(pages).toEqual([["Two", "Three"], ["Four"]]);
        expect(seen).toEqual(["One", "Two", "Three"]);
    });

    it("lazyById and lazyByIdDesc read no more rows than the limit; the offset skips rows before the first page only", async () => {
        await seed();

        expect(titlesOf(await collect(Post.query().limit(3).lazyById(2)))).toEqual(["One", "Two", "Three"]);
        expect(titlesOf(await collect(Post.query().offset(1).limit(2).lazyById(1)))).toEqual(["Two", "Three"]);
        expect(titlesOf(await collect(Post.query().limit(2).lazyByIdDesc(1)))).toEqual(["Five", "Four"]);
    });

    it("chunkById, chunkByIdDesc and eachById read no more rows than the limit, starting at the offset", async () => {
        await seed();
        const asc: string[][] = [];
        const desc: string[][] = [];
        const seen: string[] = [];

        await Post.query()
            .offset(1)
            .limit(3)
            .chunkById(2, (posts) => {
                asc.push(titlesOf(posts));
            });
        await Post.query()
            .limit(3)
            .chunkByIdDesc(2, (posts) => {
                desc.push(titlesOf(posts));
            });
        await Post.query()
            .limit(3)
            .eachById((post) => {
                seen.push(post.title);
            }, 2);

        expect(asc).toEqual([["Two", "Three"], ["Four"]]);
        expect(desc).toEqual([["Five", "Four"], ["Three"]]);
        expect(seen).toEqual(["One", "Two", "Three"]);
    });
});

describe("a chunk size below 1", () => {
    it("is refused by every chunk and lazy method before anything is sent", async () => {
        await seed();
        const message = "The chunk size should be at least 1";

        const { statements } = await sqlOf(async () => {
            await expect(collect(Post.query().lazy(0))).rejects.toThrow(`${message}: lazy() got 0.`);
            await expect(collect(Post.query().lazyById(0))).rejects.toThrow(`${message}: lazyById() got 0.`);
            await expect(collect(Post.query().lazyByIdDesc(-1))).rejects.toThrow(`${message}: lazyByIdDesc() got -1.`);
            await expect(Post.query().chunk(0, () => {})).rejects.toThrow(`${message}: chunk() got 0.`);
            await expect(Post.query().chunkById(0, () => {})).rejects.toThrow(`${message}: chunkById() got 0.`);
            await expect(Post.query().chunkByIdDesc(Number.NaN, () => {})).rejects.toThrow(`${message}: chunkByIdDesc() got NaN.`);
            await expect(Post.query().each(() => {}, 0)).rejects.toThrow(`${message}: each() got 0.`);
            await expect(Post.query().eachById(() => {}, 0.5)).rejects.toThrow(`${message}: eachById() got 0.5.`);
        });

        expect(statements).toEqual([]);
    });
});

describe("paging by a key the select leaves out", () => {
    it("is refused by lazyById, lazyByIdDesc and eachById, as by chunkById, before the page is handed over", async () => {
        await seed();
        const seen: string[] = [];

        await expect(collect(Post.query().select("title").lazyById(1))).rejects.toThrow("lazyById: the column [id] is missing from the results.");
        await expect(collect(Post.query().select("title").lazyByIdDesc(2))).rejects.toThrow(
            "lazyByIdDesc: the column [id] is missing from the results."
        );
        await expect(
            Post.query()
                .select("title")
                .eachById((post) => {
                    seen.push(post.title);
                }, 2)
        ).rejects.toThrow("eachById: the column [id] is missing from the results.");
        await expect(
            Post.query()
                .select("title")
                .chunkById(2, () => {})
        ).rejects.toThrow("chunkById: the column [id] is missing from the results.");

        expect(seen).toEqual([]);
    });
});
