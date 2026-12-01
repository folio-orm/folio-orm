import { describe, expect, it } from "vitest";
import { dialect } from "#tests/support/db";
import { useApplicationData, type PostRow, type UserRow } from "#tests/application/support/data";
import type { AnyQuery } from "#tests/application/support/queries";
import { Post, User } from "#tests/support/models";
import { chunkSizes, Differences } from "#tests/application/support/reports";

/*
 * Exports over the application data set: the posts and users an application writes out to a file or hands to another
 * system, read a part at a time with chunk, chunkById, chunkByIdDesc, each, eachById, lazy, lazyById, lazyByIdDesc and
 * cursor. The exports filter, order, limit, use a top-level OR, read soft-deleted users, load relations and counts, and
 * read plain rows. Each must give every row exactly once, in the right order, in pages of the right sizes.
 */

const data = useApplicationData();

/** The ways an export reads its rows. */
const METHODS = ["chunk", "chunkById", "each", "eachById", "lazy", "lazyById", "cursor"] as const;

/** One way an export reads its rows. */
type Method = (typeof METHODS)[number];

/** The methods that hand over whole pages, whose sizes a test can check. */
const PAGED = new Set<Method>(["chunk", "chunkById"]);

/** An export's filter: its folio query, the rows it should give, and the page size it reads with. */
interface Filter<T> {
    name: string;
    query: () => AnyQuery;
    rows: () => T[];
    size: number;
}

/** What an export read: every id in the order it came, each page's size, and each model's index when it was given. */
interface Exported {
    ids: number[];
    pages: number[];
    indexes: number[];
}

/**
 * Read every row of a query with one of the export methods. A read that goes on past `most` pages is stopped, so a
 * query that repeats its pages ends with too many rows instead of running for ever.
 */
async function exported(query: AnyQuery, method: Method, size: number, most: number): Promise<Exported> {
    const out: Exported = { ids: [], pages: [], indexes: [] };
    const limit = most * size;

    /**
     * Take one page; false stops the read once it has gone on too long.
     */
    const page = (models: readonly { id: number }[]) => {
        out.pages.push(models.length);
        out.ids.push(...models.map((model) => model.id));

        return out.pages.length < most;
    };

    /**
     * Take one model; false stops the read once it has gone on too long.
     */
    const one = (model: { id: number }, index?: number) => {
        out.ids.push(model.id);

        if (index !== undefined) {
            out.indexes.push(index);
        }

        return out.ids.length < limit;
    };

    switch (method) {
        case "chunk":
            await query.chunk(size, page);
            break;
        case "chunkById":
            await query.chunkById(size, page);
            break;
        case "each":
            await query.each(one, size);
            break;
        case "eachById":
            await query.eachById(one, size);
            break;
        case "lazy":
            for await (const model of query.lazy(size)) {
                if (!one(model)) {
                    break;
                }
            }

            break;
        case "lazyById":
            for await (const model of query.lazyById(size)) {
                if (!one(model)) {
                    break;
                }
            }

            break;
        case "cursor":
            for await (const model of query.cursor()) {
                if (!one(model)) {
                    break;
                }
            }

            break;
    }

    return out;
}

/**
 * Check an export: the ids in order, each once; the page sizes for a method that hands over pages; and the indexes
 * each() and eachById() give.
 */
function checkExport(differences: Differences, method: Method, read: Exported, expected: readonly number[], size: number): Differences {
    differences.ids(`${method}() ids`, read.ids, expected);

    if (PAGED.has(method)) {
        differences.value(`${method}() page sizes`, read.pages, chunkSizes(expected.length, size));
    }

    if (method === "each" || method === "eachById") {
        differences.ids(
            `${method}() indexes`,
            read.indexes,
            expected.map((_, i) => i)
        );
    }

    return differences;
}

/**
 * The ids of some rows, in id order.
 */
function idsOf(rows: readonly { id: number }[]): number[] {
    return rows.map((row) => row.id).sort((a, b) => a - b);
}

/**
 * The ids of the countries with these codes.
 */
function countryIds(...codes: string[]): number[] {
    return data.countries.filter((country) => codes.includes(country.code)).map((country) => country.id);
}

/**
 * Whether a post's author is a live user.
 */
function liveAuthor(post: PostRow): boolean {
    return data.user(post.user_id).deleted_at === null;
}

/** The post exports. */
const POSTS: Filter<PostRow>[] = [
    {
        name: "published posts with at least 20 votes",
        query: () => Post.query().published().where("votes", ">=", 20),
        rows: () => data.posts.filter((post) => post.published_at !== null && post.votes >= 20),
        size: 100
    },
    {
        name: "posts with no body or fewer than 5 votes (a top-level OR)",
        query: () => Post.query().whereNull("body").orWhere("votes", "<", 5),
        rows: () => data.posts.filter((post) => post.body === null || post.votes < 5),
        size: 75
    },
    {
        name: "posts by live authors in Britain or France (whereHas)",
        query: () => Post.query().whereHas("author", (q) => q.whereIn("country_id", countryIds("GB", "FR"))),
        rows: () => data.posts.filter((post) => liveAuthor(post) && countryIds("GB", "FR").includes(data.user(post.user_id).country_id ?? -1)),
        size: 60
    }
];

/** The user exports. */
const USERS: Filter<UserRow>[] = [
    {
        name: "live active users with a country",
        query: () => User.query().active().whereNotNull("country_id"),
        rows: () => data.liveUsers().filter((user) => user.status === "active" && user.country_id !== null),
        size: 40
    },
    {
        name: "live users who are banned or have more than 90 votes (a top-level OR beside the soft deletes)",
        query: () => User.where("status", "banned").orWhere("votes", ">", 90),
        rows: () => data.liveUsers().filter((user) => user.status === "banned" || user.votes > 90),
        size: 25
    },
    {
        name: "every user, soft-deleted ones included (withTrashed)",
        query: () => User.withTrashed(),
        rows: () => data.users,
        size: 64
    },
    {
        name: "soft-deleted users only (onlyTrashed)",
        query: () => User.onlyTrashed(),
        rows: () => data.users.filter((user) => user.deleted_at !== null),
        size: 10
    },
    {
        name: "soft-deleted users who are inactive or banned (onlyTrashed beside a top-level OR)",
        query: () => User.onlyTrashed().where("status", "inactive").orWhere("status", "banned"),
        rows: () => data.users.filter((user) => user.deleted_at !== null && user.status !== "active"),
        size: 5
    }
];

/**
 * The tests of one table's exports: each filter read with each method.
 */
function exportsOf<T extends { id: number }>(table: string, filters: readonly Filter<T>[]): void {
    describe(`${table} exports`, () => {
        for (const filter of filters) {
            for (const method of METHODS) {
                it(`exports the ${filter.name} with ${method}()`, async () => {
                    const expected = idsOf(filter.rows());
                    const most = Math.ceil(expected.length / filter.size) + 2;

                    expect(expected.length).toBeGreaterThan(filter.size);

                    const read = await exported(filter.query(), method, filter.size, most);

                    // these queries have no order: a streamed cursor() gives the rows in the order the database reads
                    // them, as the SQL asks, so it must give each row once in any order; the methods that read a page
                    // at a time order by the key themselves, and give them in key order
                    if (method === "cursor") {
                        read.ids = [...read.ids].sort((a, b) => a - b);
                    }

                    checkExport(new Differences(), method, read, expected, filter.size).check(
                        `${filter.name} with ${method}()`,
                        filter.query().toSql()
                    );
                });
            }
        }
    });
}

exportsOf("post", POSTS);

exportsOf("user", USERS);

describe("ordered exports", () => {
    /**
     * The published posts, most votes first, then by id.
     */
    function mostVoted(): number[] {
        return data.posts
            .filter((post) => post.published_at !== null)
            .sort((a, b) => b.votes - a.votes || a.id - b.id)
            .map((post) => post.id);
    }

    for (const method of ["chunk", "each", "lazy", "cursor"] as const) {
        it(`exports the published posts most votes first with ${method}(), in the query's order`, async () => {
            const query = Post.query().published().orderByDesc("votes").orderBy("id");
            const expected = mostVoted();
            const read = await exported(query, method, 150, Math.ceil(expected.length / 150) + 2);

            checkExport(new Differences(), method, read, expected, 150).check(`most voted with ${method}()`, query.toSql());
        });
    }

    for (const method of ["chunkById", "eachById", "lazyById"] as const) {
        it(`exports the published posts with ${method}() in key order, whatever the query's order`, async () => {
            const query = Post.query().published().orderByDesc("votes").orderBy("id");
            const expected = [...mostVoted()].sort((a, b) => a - b);
            const read = await exported(query, method, 150, Math.ceil(expected.length / 150) + 2);

            checkExport(new Differences(), method, read, expected, 150).check(`${method}() of an ordered query`, query.toSql());
        });
    }

    it("exports the drafts newest key first (chunkByIdDesc, lazyByIdDesc)", async () => {
        const query = () => Post.query().whereNull("published_at");
        const expected = idsOf(data.posts.filter((post) => post.published_at === null)).reverse();
        const pages: number[] = [];
        const chunked: number[] = [];
        const lazy: number[] = [];

        await query().chunkByIdDesc(90, (posts) => {
            pages.push(posts.length);
            chunked.push(...posts.map((post) => post.id));

            return pages.length <= expected.length / 90 + 2;
        });

        for await (const post of query().lazyByIdDesc(90)) {
            lazy.push(post.id);

            if (lazy.length > expected.length + 180) {
                break;
            }
        }

        new Differences()
            .ids("chunkByIdDesc() ids", chunked, expected)
            .value("chunkByIdDesc() page sizes", pages, chunkSizes(expected.length, 90))
            .ids("lazyByIdDesc() ids", lazy, expected)
            .check("drafts newest first", query().toSql());
    });
});

describe("limits, offsets and stopping", () => {
    it("exports the first 300 posts in pages of 100, with no empty page after the last full one (limit and chunk)", async () => {
        const query = Post.query().orderBy("id").limit(300);
        const expected = idsOf(data.posts).slice(0, 300);
        const read = await exported(query, "chunk", 100, 6);

        checkExport(new Differences(), "chunk", read, expected, 100).check("300 posts in pages of 100", query.toSql());
    });

    it("exports 250 posts after the first 10 (offset, limit and chunk)", async () => {
        const query = Post.query().orderBy("id").offset(10).limit(250);
        const expected = idsOf(data.posts).slice(10, 260);
        const read = await exported(query, "chunk", 100, 6);

        checkExport(new Differences(), "chunk", read, expected, 100).check("250 posts after 10", query.toSql());
    });

    it("exports 120 posts after the first 5, by key (offset, limit and chunkById)", async () => {
        const query = Post.query().offset(5).limit(120);
        const expected = idsOf(data.posts).slice(5, 125);
        const read = await exported(query, "chunkById", 50, 6);

        checkExport(new Differences(), "chunkById", read, expected, 50).check("120 posts after 5 by key", query.toSql());
    });

    it("exports the 130 most voted published posts with lazy() (an order and a limit)", async () => {
        const query = Post.query().published().orderByDesc("votes").orderBy("id").limit(130);
        const expected = data.posts
            .filter((post) => post.published_at !== null)
            .sort((a, b) => b.votes - a.votes || a.id - b.id)
            .slice(0, 130)
            .map((post) => post.id);
        const read = await exported(query, "lazy", 50, 6);

        checkExport(new Differences(), "lazy", read, expected, 50).check("130 most voted with lazy()", query.toSql());
    });

    it("stops a chunk() at the page whose callback returns false, and an each() at the model whose callback does", async () => {
        const pages: number[] = [];
        const chunked = await Post.query().chunk(100, (posts, page) => {
            pages.push(page);

            return page < 3;
        });
        const seen: number[] = [];
        const eached = await Post.query().each((post) => {
            seen.push(post.id);

            return seen.length < 10;
        }, 4);

        new Differences()
            .value("chunk() result", chunked, false)
            .value("chunk() pages", pages, [1, 2, 3])
            .value("each() result", eached, false)
            .ids("each() ids", seen, idsOf(data.posts).slice(0, 10))
            .check("stopping early");
    });
});

describe("exports with relations, counts and plain rows", () => {
    /**
     * Each post's author's name (null when the author is soft-deleted) and its number of comments.
     */
    function postLine(post: PostRow) {
        const author = data.user(post.user_id);

        return { id: post.id, author: author.deleted_at === null ? author.name : null, comments_count: data.commentsOn("post", post.id).length };
    }

    for (const method of ["chunkById", "lazy"] as const) {
        it(`exports the posts with their author's name and comment count with ${method}() (with, withCount)`, async () => {
            const query = Post.query().with("author:id,name").withCount("comments");
            const lines: { id: number; author: string | null; comments_count: number }[] = [];
            const take = (post: AnyQuery) => {
                lines.push({ id: post.id, author: post.author?.name ?? null, comments_count: post.comments_count });
            };

            if (method === "chunkById") {
                await query.chunkById(250, (posts) => {
                    posts.forEach(take);
                });
            } else {
                for await (const post of query.lazy(250)) {
                    take(post);
                }
            }

            const expected = [...data.posts].sort((a, b) => a.id - b.id).map(postLine);

            expect(expected.some((line) => line.author === null)).toBe(true);

            new Differences().rows("posts", lines, expected, (row) => row.id).check(`posts with authors via ${method}()`, query.toSql());
        });
    }

    it("exports the inactive users, soft-deleted ones included, as plain rows with every column cast (plain, lazyById)", async () => {
        const query = User.withTrashed().where("status", "inactive").plain();
        const rows: object[] = [];

        for await (const row of query.lazyById(40)) {
            rows.push(row);

            if (rows.length > data.users.length) {
                break;
            }
        }

        const expected = data.users
            .filter((user) => user.status === "inactive")
            .sort((a, b) => a.id - b.id)
            .map((user) => ({ ...user }));

        expect(expected.some((user) => user.deleted_at !== null)).toBe(true);
        expect(expected.length).toBeGreaterThan(40);

        new Differences().rows("users", rows, expected, (row) => row.id).check("inactive users as plain rows", query.toSql());
    });

    it("exports the live banned users through cursor() with their columns cast like the model's", async () => {
        const query = User.where("status", "banned");
        const rows: object[] = [];

        for await (const user of query.cursor()) {
            rows.push({
                id: user.id,
                email: user.email,
                country_id: user.country_id,
                settings: user.settings,
                is_admin: user.is_admin,
                balance: user.balance,
                born_on: user.born_on,
                deleted_at: user.deleted_at,
                created_at: user.created_at
            });

            if (rows.length > data.users.length) {
                break;
            }
        }

        const expected = data
            .liveUsers()
            .filter((user) => user.status === "banned")
            .sort((a, b) => a.id - b.id)
            .map((user) => ({
                id: user.id,
                email: user.email,
                country_id: user.country_id,
                settings: user.settings,
                is_admin: user.is_admin,
                balance: user.balance,
                born_on: user.born_on,
                deleted_at: null,
                created_at: user.created_at
            }));

        new Differences().rows(`users on ${dialect}`, rows, expected, (row) => row.id).check("banned users through cursor()", query.toSql());
    });
});
