import { beforeAll, describe, expect } from "vitest";
import { db, sql } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Comment, Country, Post, Role, Tag, User, Video } from "#tests/support/models";
import { itSql } from "#tests/support/sql";

useDatabase();

/*
 * The SQL of conditions: where clauses and their or forms, conditional clauses, raw SQL, like, dates, full-text search
 * and conditions on relations. Each row is the SQL you'd write by hand; a pending row names why folio doesn't send it
 * yet.
 */

const posts = 'select "posts".* from "posts"';
const users = 'select "users".* from "users"';
const comments = 'select "comments".* from "comments"';

// MySQL's match … against needs a full-text index on exactly the columns it searches
beforeAll(async () => {
    if (dialect === "mysql") {
        await sql.raw("create fulltext index posts_title_fulltext on posts (title)").execute(db());
        await sql.raw("create fulltext index posts_title_body_fulltext on posts (title, body)").execute(db());
        await sql.raw("create fulltext index users_name_fulltext on users (name)").execute(db());
    }
});

/**
 * Leave out the refusal of a database without full-text search, or without the mode or language asked for: folio
 * throws before it sends anything there.
 */
function unlessUnsupported(error: Error): undefined {
    if (error.message.includes("isn't supported") || / has no (mode|language)/.test(error.message)) {
        return undefined;
    }

    throw error;
}

describe("where clauses", () => {
    itSql("where", {
        run: () => Post.where("votes", 5).get(),
        sql: `${posts} where "votes" = ?`
    });

    itSql("where with an operator", {
        run: () => Post.where("votes", ">", 5).get(),
        sql: `${posts} where "votes" > ?`
    });

    itSql("where with an object", {
        run: () => Post.where({ title: "A", votes: 5 }).get(),
        sql: `${posts} where ("title" = ? and "votes" = ?)`
    });

    itSql("where, where", {
        run: () => Post.where("title", "A").where("votes", ">", 5).get(),
        sql: `${posts} where "title" = ? and "votes" > ?`
    });

    itSql("orWhere", {
        run: () => Post.where("votes", ">", 5).orWhere("title", "A").get(),
        sql: `${posts} where "votes" > ? or "title" = ?`
    });

    itSql("where with a closure", {
        run: () =>
            Post.where("title", "A")
                .where((q) => q.where("votes", ">", 5).orWhere("votes", "<", 1))
                .get(),
        sql: `${posts} where "title" = ? and ("votes" > ? or "votes" < ?)`
    });

    itSql("a closure with one condition", {
        run: () =>
            Post.where("title", "A")
                .where((q) => q.where("votes", ">", 5))
                .get(),
        sql: `${posts} where "title" = ? and ("votes" > ?)`
    });

    itSql("orWhere with a closure", {
        run: () =>
            Post.where("votes", ">", 100)
                .orWhere((q) => q.where("title", "A").where("votes", ">", 50))
                .get(),
        sql: `${posts} where "votes" > ? or ("title" = ? and "votes" > ?)`
    });

    itSql("whereNot with a closure", {
        run: () =>
            Post.query()
                .whereNot((q) => q.where("votes", ">", 5).orWhere("title", "A"))
                .get(),
        sql: `${posts} where not ("votes" > ? or "title" = ?)`
    });

    itSql("whereNot with an object", {
        run: () => Post.query().whereNot({ title: "A" }).get(),
        sql: `${posts} where not "title" = ?`
    });

    itSql("orWhereNot", {
        run: () => Post.where("votes", 5).orWhereNot({ title: "A" }).get(),
        sql: `${posts} where "votes" = ? or not "title" = ?`
    });

    itSql("where with null", {
        run: () => Post.where("body", null).get(),
        sql: `${posts} where "body" is null`
    });

    itSql("where != null", {
        run: () => Post.where("body", "!=", null).get(),
        sql: `${posts} where "body" is not null`
    });

    itSql("whereNull", {
        run: () => Post.whereNull("body").get(),
        sql: `${posts} where "body" is null`
    });

    itSql("whereNotNull", {
        run: () => Post.whereNotNull("body").get(),
        sql: `${posts} where "body" is not null`
    });

    itSql("orWhereNull", {
        run: () => Post.where("votes", 5).orWhereNull("body").get(),
        sql: `${posts} where "votes" = ? or "body" is null`
    });

    itSql("whereIn", {
        run: () => Post.whereIn("votes", [1, 2, 3]).get(),
        sql: `${posts} where "votes" in (?, ?, ?)`
    });

    const longList = Array.from({ length: 12000 }, (_, i) => `Title ${i}`);

    itSql("whereIn with a list past the databases' limit of bound values", {
        run: () => Post.whereIn("title", longList).get(),
        sql: {
            postgres: `${posts} where "title" = any(?)`,
            mysql: `${posts} where "title" in (${longList.map(() => "?").join(", ")})`,
            mssql: `${posts} where "title" in (select [value] from openjson(?))`,
            sqlite: `${posts} where "title" in (select "value" from json_each(?))`
        }
    });

    itSql("whereNotIn", {
        run: () => Post.whereNotIn("votes", [1, 2]).get(),
        sql: `${posts} where "votes" not in (?, ?)`
    });

    itSql("whereIn with an empty list", {
        run: () => Post.whereIn("votes", []).get(),
        sql: `${posts} where 0 = 1`
    });

    itSql("whereNotIn with an empty list", {
        run: () => Post.whereNotIn("votes", []).get(),
        sql: `${posts} where 1 = 1`
    });

    itSql("whereIn with a subquery", {
        run: () => Post.whereIn("user_id", User.query().select("id").where("votes", ">", 5)).get(),
        sql: `${posts} where "user_id" in (select "id" from "users" where "votes" > ? and "users"."deleted_at" is null)`
    });

    itSql("whereBetween", {
        run: () => Post.whereBetween("votes", [1, 10]).get(),
        sql: `${posts} where "votes" between ? and ?`
    });

    itSql("whereNotBetween", {
        run: () => Post.query().whereNotBetween("votes", [1, 10]).get(),
        sql: `${posts} where "votes" not between ? and ?`
    });

    itSql("whereBetweenColumns", {
        run: () => Post.query().whereBetweenColumns("votes", ["id", "user_id"]).get(),
        sql: `${posts} where "votes" between "id" and "user_id"`
    });

    itSql("whereValueBetween", {
        run: () => Post.query().whereValueBetween(5, ["id", "votes"]).get(),
        sql: `${posts} where ? between "id" and "votes"`
    });

    itSql("whereNotBetweenColumns", {
        run: () => Post.query().whereNotBetweenColumns("votes", ["id", "user_id"]).get(),
        sql: `${posts} where "votes" not between "id" and "user_id"`
    });

    itSql("whereBetweenColumns and soft deletes", {
        run: () => User.where("status", "active").whereBetweenColumns("votes", ["id", "country_id"]).get(),
        sql: `${users} where "status" = ? and "votes" between "id" and "country_id" and "users"."deleted_at" is null`
    });

    itSql("whereIntegerNotInRaw", {
        run: () => Post.query().whereIntegerNotInRaw("id", [1, 2]).get(),
        sql: `${posts} where "id" not in (1, 2)`
    });

    itSql("whereIntegerNotInRaw makes each value an integer", {
        run: () => Post.query().whereIntegerNotInRaw("id", ["3", 2.7, " 4 ", 5n, 3]).get(),
        sql: `${posts} where "id" not in (3, 2, 4, 5)`
    });

    itSql("whereIntegerNotInRaw with an empty list", {
        run: () => Post.query().whereIntegerNotInRaw("id", []).get(),
        sql: `${posts} where 1 = 1`
    });

    const thousandIds = Array.from({ length: 1001 }, (_, i) => i + 1);

    itSql("whereIntegerNotInRaw with more than a thousand values", {
        run: () => Post.query().whereIntegerNotInRaw("id", thousandIds).get(),
        sql: {
            all: `${posts} where "id" not in (${thousandIds.join(", ")})`,
            mssql: `${posts} where "id" not in (select cast([value] as bigint) from openjson(?))`
        }
    });

    itSql("whereExpression", {
        run: () =>
            Post.query()
                .whereExpression((eb) => eb("votes", ">", 5))
                .get(),
        sql: `${posts} where "votes" > ?`
    });

    itSql("whereExpression joined with or", {
        run: () =>
            Post.where("title", "A")
                .whereExpression((eb) => eb("votes", ">", 5), "or")
                .get(),
        sql: `${posts} where "title" = ? or "votes" > ?`
    });

    itSql("whereExpression joined with or, and soft deletes", {
        run: () =>
            User.where("status", "active")
                .whereExpression((eb) => eb("votes", ">", 5), "or")
                .get(),
        sql: `${users} where ("status" = ? or "votes" > ?) and "users"."deleted_at" is null`
    });

    itSql("whereColumn", {
        run: () => Post.query().whereColumn("created_at", "updated_at").get(),
        sql: `${posts} where "created_at" = "updated_at"`
    });

    itSql("whereColumn with an operator", {
        run: () => Post.query().whereColumn("updated_at", ">", "created_at").get(),
        sql: `${posts} where "updated_at" > "created_at"`
    });

    itSql("whereColumn with pairs", {
        run: () =>
            Post.query()
                .whereColumn([
                    ["created_at", "updated_at"],
                    ["votes", ">", "id"]
                ])
                .get(),
        sql: `${posts} where ("created_at" = "updated_at" and "votes" > "id")`
    });

    itSql("whereAny", {
        run: () => Post.query().whereAny(["title", "body"], "like", "%x%").get(),
        sql: `${posts} where ("title" like ? or "body" like ?)`
    });

    itSql("whereAll", {
        run: () => Post.query().whereAll(["title", "body"], "like", "%x%").get(),
        sql: `${posts} where ("title" like ? and "body" like ?)`
    });

    itSql("whereNone", {
        run: () => Post.query().whereNone(["title", "body"], "like", "%x%").get(),
        sql: `${posts} where not ("title" like ? or "body" like ?)`
    });

    itSql("whereExists", {
        run: () =>
            Post.query()
                .whereExists(User.query().whereColumn("users.id" as never, "posts.user_id" as never))
                .get(),
        sql: `${posts} where exists (select "users".* from "users" where "users"."id" = "posts"."user_id" and "users"."deleted_at" is null)`
    });

    itSql("whereNotExists", {
        run: () =>
            Post.query()
                .whereNotExists(User.query().whereColumn("users.id" as never, "posts.user_id" as never))
                .get(),
        sql: `${posts} where not exists (select "users".* from "users" where "users"."id" = "posts"."user_id" and "users"."deleted_at" is null)`
    });

    itSql("whereKey", {
        run: () => Post.query().whereKey(1).get(),
        sql: `${posts} where "posts"."id" = ?`
    });

    itSql("whereKey with a list", {
        run: () => Post.query().whereKey([1, 2]).get(),
        sql: `${posts} where "posts"."id" in (1, 2)`
    });

    itSql("whereKeyNot", {
        run: () => Post.query().whereKeyNot(1).get(),
        sql: `${posts} where "posts"."id" != ?`
    });

    itSql("soft deletes", {
        run: () => User.where("status", "active").get(),
        sql: `${users} where "status" = ? and "users"."deleted_at" is null`
    });

    itSql("soft deletes and orWhere", {
        run: () => User.where("status", "active").orWhere("votes", ">", 100).get(),
        sql: `${users} where ("status" = ? or "votes" > ?) and "users"."deleted_at" is null`
    });

    itSql("onlyTrashed and orWhere", {
        run: () => User.onlyTrashed().where("status", "active").orWhere("votes", ">", 100).get(),
        sql: `${users} where ("status" = ? or "votes" > ?) and "users"."deleted_at" is not null`
    });

    itSql("onlyTrashed and an orWhere first", {
        run: () => User.onlyTrashed().orWhere("email", "anna@example.com").get(),
        sql: `${users} where "email" = ? and "users"."deleted_at" is not null`
    });

    itSql("withTrashed and orWhere", {
        run: () => User.withTrashed().where("status", "active").orWhere("votes", ">", 100).get(),
        sql: `${users} where "status" = ? or "votes" > ?`
    });
});

// Each or form joins the conditions before it with `or`. On a model with soft deletes the conditions you wrote hold
// an `or`, so they go in brackets before the scope's `deleted_at is null`.
describe("or forms", () => {
    itSql("orWhereIn", {
        run: () => Post.where("votes", 5).orWhereIn("id", [1, 2]).get(),
        sql: `${posts} where "votes" = ? or "id" in (?, ?)`
    });

    itSql("orWhereIn and soft deletes", {
        run: () => User.where("status", "active").orWhereIn("votes", [1, 2]).get(),
        sql: `${users} where ("status" = ? or "votes" in (?, ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereIn with an empty list", {
        run: () => Post.where("votes", 5).orWhereIn("id", []).get(),
        sql: `${posts} where "votes" = ? or 0 = 1`
    });

    itSql("orWhereIn with a subquery", {
        run: () => Post.where("votes", 5).orWhereIn("user_id", User.query().select("id")).get(),
        sql: `${posts} where "votes" = ? or "user_id" in (select "id" from "users" where "users"."deleted_at" is null)`
    });

    itSql("orWhereNotIn", {
        run: () => Post.where("votes", 5).orWhereNotIn("id", [1, 2]).get(),
        sql: `${posts} where "votes" = ? or "id" not in (?, ?)`
    });

    itSql("orWhereNotIn and soft deletes", {
        run: () => User.where("status", "active").orWhereNotIn("votes", [1, 2]).get(),
        sql: `${users} where ("status" = ? or "votes" not in (?, ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereNotIn with an empty list", {
        run: () => Post.where("votes", 5).orWhereNotIn("id", []).get(),
        sql: `${posts} where "votes" = ? or 1 = 1`
    });

    itSql("orWhereNull and soft deletes", {
        run: () => User.where("status", "active").orWhereNull("country_id").get(),
        sql: `${users} where ("status" = ? or "country_id" is null) and "users"."deleted_at" is null`
    });

    itSql("orWhereNotNull", {
        run: () => Post.where("votes", 5).orWhereNotNull("body").get(),
        sql: `${posts} where "votes" = ? or "body" is not null`
    });

    itSql("orWhereNotNull and soft deletes", {
        run: () => User.where("status", "active").orWhereNotNull("country_id").get(),
        sql: `${users} where ("status" = ? or "country_id" is not null) and "users"."deleted_at" is null`
    });

    itSql("orWhereNot with a column and a value", {
        run: () => Post.where("votes", 5).orWhereNot("title", "A").get(),
        sql: `${posts} where "votes" = ? or not "title" = ?`
    });

    itSql("orWhereNot with a closure", {
        run: () =>
            Post.where("votes", 5)
                .orWhereNot((q) => q.where("title", "A").orWhere("title", "B"))
                .get(),
        sql: `${posts} where "votes" = ? or not ("title" = ? or "title" = ?)`
    });

    itSql("orWhereNot and soft deletes", {
        run: () => User.where("status", "active").orWhereNot("votes", ">", 5).get(),
        sql: `${users} where ("status" = ? or not "votes" > ?) and "users"."deleted_at" is null`
    });

    itSql("orWhereRaw with an OR", {
        run: () => Post.where("title", "A").orWhereRaw("votes > ? or votes < ?", [5, 1]).get(),
        sql: `${posts} where "title" = ? or (votes > ? or votes < ?)`
    });

    itSql("orWhereRaw and soft deletes", {
        run: () => User.where("status", "active").orWhereRaw("votes > ?", [5]).get(),
        sql: `${users} where ("status" = ? or votes > ?) and "users"."deleted_at" is null`
    });

    itSql("orWhereBetween", {
        run: () => Post.where("title", "A").orWhereBetween("votes", [1, 10]).get(),
        sql: `${posts} where "title" = ? or "votes" between ? and ?`
    });

    itSql("orWhereBetween and soft deletes", {
        run: () => User.where("status", "active").orWhereBetween("votes", [1, 10]).get(),
        sql: `${users} where ("status" = ? or "votes" between ? and ?) and "users"."deleted_at" is null`
    });

    itSql("orWhereNotBetween", {
        run: () => Post.where("title", "A").orWhereNotBetween("votes", [1, 10]).get(),
        sql: `${posts} where "title" = ? or "votes" not between ? and ?`
    });

    itSql("orWhereNotBetween and soft deletes", {
        run: () => User.where("status", "active").orWhereNotBetween("votes", [1, 10]).get(),
        sql: `${users} where ("status" = ? or "votes" not between ? and ?) and "users"."deleted_at" is null`
    });

    itSql("orWhereColumn", {
        run: () => Post.where("title", "A").orWhereColumn("created_at", "updated_at").get(),
        sql: `${posts} where "title" = ? or "created_at" = "updated_at"`
    });

    itSql("orWhereColumn with an operator, and soft deletes", {
        run: () => User.where("status", "active").orWhereColumn("votes", ">", "id").get(),
        sql: `${users} where ("status" = ? or "votes" > "id") and "users"."deleted_at" is null`
    });

    itSql("orWhereExists", {
        run: () =>
            Post.where("votes", 5)
                .orWhereExists(User.query().whereColumn("users.id" as never, "posts.user_id" as never))
                .get(),
        sql: `${posts} where "votes" = ? or exists (select "users".* from "users" where "users"."id" = "posts"."user_id" and "users"."deleted_at" is null)`
    });

    itSql("orWhereExists and soft deletes", {
        run: () =>
            User.where("status", "active")
                .orWhereExists(Post.query().whereColumn("posts.user_id" as never, "users.id" as never))
                .get(),
        sql: `${users} where ("status" = ? or exists (select "posts".* from "posts" where "posts"."user_id" = "users"."id")) and "users"."deleted_at" is null`
    });

    itSql("orWhereNotExists", {
        run: () =>
            Post.where("votes", 5)
                .orWhereNotExists(User.query().whereColumn("users.id" as never, "posts.user_id" as never))
                .get(),
        sql: `${posts} where "votes" = ? or not exists (select "users".* from "users" where "users"."id" = "posts"."user_id" and "users"."deleted_at" is null)`
    });

    itSql("orWhereNotExists and soft deletes", {
        run: () =>
            User.where("status", "active")
                .orWhereNotExists(Post.query().whereColumn("posts.user_id" as never, "users.id" as never))
                .get(),
        sql: `${users} where ("status" = ? or not exists (select "posts".* from "posts" where "posts"."user_id" = "users"."id")) and "users"."deleted_at" is null`
    });

    itSql("orWhereAll", {
        run: () => Post.where("votes", 5).orWhereAll(["title", "body"], "like", "%x%").get(),
        sql: `${posts} where "votes" = ? or ("title" like ? and "body" like ?)`
    });

    itSql("orWhereAll and soft deletes", {
        run: () => User.where("status", "active").orWhereAll(["name", "email"], "like", "%x%").get(),
        sql: `${users} where ("status" = ? or ("name" like ? and "email" like ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereAny", {
        run: () => Post.where("votes", 5).orWhereAny(["title", "body"], "like", "%x%").get(),
        sql: `${posts} where "votes" = ? or ("title" like ? or "body" like ?)`
    });

    itSql("orWhereAny with a value and no operator", {
        run: () => Post.where("votes", 5).orWhereAny(["title", "body"], "x").get(),
        sql: `${posts} where "votes" = ? or ("title" = ? or "body" = ?)`
    });

    itSql("orWhereAny and soft deletes", {
        run: () => User.where("status", "active").orWhereAny(["name", "email"], "like", "%x%").get(),
        sql: `${users} where ("status" = ? or ("name" like ? or "email" like ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereNone", {
        run: () => Post.where("votes", 5).orWhereNone(["title", "body"], "like", "%x%").get(),
        sql: `${posts} where "votes" = ? or not ("title" like ? or "body" like ?)`
    });

    itSql("orWhereNone and soft deletes", {
        run: () => User.where("status", "active").orWhereNone(["name", "email"], "like", "%x%").get(),
        sql: `${users} where ("status" = ? or not ("name" like ? or "email" like ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereIntegerInRaw", {
        run: () => Post.where("votes", 5).orWhereIntegerInRaw("id", [1, "2"]).get(),
        sql: `${posts} where "votes" = ? or "id" in (1, 2)`
    });

    itSql("orWhereIntegerInRaw and soft deletes", {
        run: () => User.where("status", "active").orWhereIntegerInRaw("id", [1, 2]).get(),
        sql: `${users} where ("status" = ? or "id" in (1, 2)) and "users"."deleted_at" is null`
    });

    itSql("orWhereIntegerNotInRaw", {
        run: () => Post.where("votes", 5).orWhereIntegerNotInRaw("id", [1, 2]).get(),
        sql: `${posts} where "votes" = ? or "id" not in (1, 2)`
    });

    itSql("orWhereIntegerNotInRaw and soft deletes", {
        run: () => User.where("status", "active").orWhereIntegerNotInRaw("id", [1, 2]).get(),
        sql: `${users} where ("status" = ? or "id" not in (1, 2)) and "users"."deleted_at" is null`
    });

    itSql("orWhereBelongsTo", {
        setup: () => User.create({ name: "Anna", email: "anna@example.com" }),
        run: (anna) => Post.where("votes", 5).orWhereBelongsTo(anna).get(),
        sql: `${posts} where "votes" = ? or "posts"."user_id" = ?`
    });

    itSql("orWhereBelongsTo with several models", {
        setup: async () => [
            await User.create({ name: "Anna", email: "anna@example.com" }),
            await User.create({ name: "Bella", email: "bella@example.com" })
        ],
        run: (authors) => Post.where("votes", 5).orWhereBelongsTo(authors, "author").get(),
        sql: `${posts} where "votes" = ? or "posts"."user_id" in (?, ?)`
    });

    // an empty list matches no row, as whereIn([]) does
    itSql("orWhereBelongsTo with an empty list", {
        run: () => Post.where("votes", 5).orWhereBelongsTo([]).get(),
        sql: `${posts} where "votes" = ? or 0 = 1`
    });

    itSql("orWhereBelongsTo and soft deletes", {
        setup: () => Country.create({ name: "United Kingdom", code: "GB" }),
        run: (country) => User.where("status", "active").orWhereBelongsTo(country).get(),
        sql: `${users} where ("status" = ? or "users"."country_id" = ?) and "users"."deleted_at" is null`
    });
});

// An or form keeps the bracket rules of the conditions around it.
describe("or forms and brackets", () => {
    itSql("an or form as the first condition", {
        run: () => Post.query().orWhereNull("body").get(),
        sql: `${posts} where "body" is null`
    });

    itSql("an or form inside a closure group", {
        run: () =>
            User.where("votes", ">", 5)
                .where((q) => q.whereNull("country_id").orWhereIn("status", ["active", "inactive"]))
                .get(),
        sql: `${users} where "votes" > ? and ("country_id" is null or "status" in (?, ?)) and "users"."deleted_at" is null`
    });

    itSql("an or form after related() stays inside the parent's rows", {
        setup: () => User.create({ name: "Anna", email: "anna@example.com" }),
        run: (anna) => anna.related("posts").where("votes", 5).orWhereIn("id", [1, 2]).get(),
        sql: `${posts} where "posts"."user_id" = ? and "posts"."user_id" is not null and ("votes" = ? or "id" in (?, ?))`
    });

    itSql("a lone or form after related() stays inside the parent's rows", {
        setup: () => User.create({ name: "Anna", email: "anna@example.com" }),
        run: (anna) => anna.related("posts").orWhereNull("body").get(),
        sql: `${posts} where "posts"."user_id" = ? and "posts"."user_id" is not null and "body" is null`
    });
});

describe("conditional clauses", () => {
    itSql("when with a truthy value", {
        run: () =>
            Post.query()
                .when(5, (q, votes) => q.where("votes", ">", votes))
                .get(),
        sql: `${posts} where "votes" > ?`
    });

    itSql("when with a falsy value adds nothing", {
        run: () =>
            Post.query()
                .when(0, (q, votes) => q.where("votes", ">", votes))
                .get(),
        sql: posts
    });

    itSql("when with a falsy value and an otherwise", {
        run: () =>
            Post.query()
                .when(
                    false,
                    (q) => q.where("votes", ">", 5),
                    (q) => q.orderBy("title")
                )
                .get(),
        sql: `${posts} order by "title" asc`
    });

    itSql("when as a step of the chain: an orWhere in it joins the conditions before it", {
        run: () =>
            Post.where("title", "A")
                .when(true, (q) => q.where("votes", ">", 5).orWhere("votes", "<", 1))
                .get(),
        sql: `${posts} where "title" = ? and "votes" > ? or "votes" < ?`
    });

    itSql("when with a closure group inside it", {
        run: () =>
            Post.where("title", "A")
                .when(true, (q) => q.where((g) => g.where("votes", ">", 5).orWhere("votes", "<", 1)))
                .get(),
        sql: `${posts} where "title" = ? and ("votes" > ? or "votes" < ?)`
    });

    itSql("unless with a falsy value", {
        run: () =>
            Post.query()
                .unless(false, (q) => q.where("votes", ">", 5))
                .get(),
        sql: `${posts} where "votes" > ?`
    });

    itSql("unless with a truthy value and an otherwise", {
        run: () =>
            Post.query()
                .unless(
                    "A",
                    (q) => q.where("votes", ">", 5),
                    (q, title) => q.where("title", title)
                )
                .get(),
        sql: `${posts} where "title" = ?`
    });
});

describe("raw SQL", () => {
    itSql("whereRaw", {
        run: () => Post.query().whereRaw("votes > ?", [5]).get(),
        sql: `${posts} where votes > ?`
    });

    itSql("whereRaw with an OR", {
        run: () => Post.query().whereRaw("votes > ? or title = ?", [5, "A"]).where("body", "x").get(),
        sql: `${posts} where (votes > ? or title = ?) and "body" = ?`
    });

    itSql("orWhereRaw", {
        run: () => Post.where("title", "A").orWhereRaw("votes > ?", [5]).get(),
        sql: `${posts} where "title" = ? or votes > ?`
    });

    itSql("where with the sql tag", {
        run: () => Post.where(sql<boolean>`votes > ${5}`).get(),
        sql: `${posts} where votes > ?`
    });
});

describe("like", () => {
    itSql("whereLike", {
        run: () => Post.query().whereLike("title", "%hello%").get(),
        sql: {
            all: `${posts} where "title" like ?`,
            postgres: `${posts} where "title"::text ilike ?`,
            mssql: `${posts} where "title" like ? escape '\\'`,
            sqlite: `${posts} where lower("title") like lower(?) escape '\\'`
        }
    });

    itSql("whereLike, case-sensitive, matches", {
        setup: async () => {
            const anna = await User.create({ name: "Anna", email: "anna@example.com" });
            await Post.create({ user_id: anna.id, title: "Hello World", votes: 1 });
        },
        run: async () => {
            const found = await Post.query().whereLike("title", "%Hello%", true).get();
            expect(found.map((p) => p.title)).toEqual(["Hello World"]);
        },
        sql: {
            postgres: `${posts} where "title"::text like ?`,
            mysql: `${posts} where "title" like binary ?`,
            mssql: `${posts} where "title" collate Latin1_General_CS_AS like ? escape '\\'`,
            sqlite: `${posts} where "title" glob ?`
        }
    });

    itSql("whereNotLike", {
        run: () => Post.query().whereNotLike("title", "%draft%").get(),
        sql: {
            all: `${posts} where "title" not like ?`,
            postgres: `${posts} where "title"::text not ilike ?`,
            mssql: `${posts} where "title" not like ? escape '\\'`,
            sqlite: `${posts} where lower("title") not like lower(?) escape '\\'`
        }
    });

    itSql("orWhereLike", {
        run: () => Post.where("votes", 5).orWhereLike("title", "%hello%").get(),
        sql: {
            all: `${posts} where "votes" = ? or "title" like ?`,
            postgres: `${posts} where "votes" = ? or "title"::text ilike ?`,
            mssql: `${posts} where "votes" = ? or "title" like ? escape '\\'`,
            sqlite: `${posts} where "votes" = ? or lower("title") like lower(?) escape '\\'`
        }
    });

    itSql("orWhereLike, case-sensitive", {
        run: () => Post.where("votes", 5).orWhereLike("title", "%Hello%", true).get(),
        sql: {
            postgres: `${posts} where "votes" = ? or "title"::text like ?`,
            mysql: `${posts} where "votes" = ? or "title" like binary ?`,
            mssql: `${posts} where "votes" = ? or "title" collate Latin1_General_CS_AS like ? escape '\\'`,
            sqlite: `${posts} where "votes" = ? or "title" glob ?`
        }
    });

    itSql("orWhereLike and soft deletes", {
        run: () => User.where("status", "active").orWhereLike("name", "an%").get(),
        sql: {
            all: `${users} where ("status" = ? or "name" like ?) and "users"."deleted_at" is null`,
            postgres: `${users} where ("status" = ? or "name"::text ilike ?) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or "name" like ? escape '\\') and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or lower("name") like lower(?) escape '\\') and "users"."deleted_at" is null`
        }
    });

    itSql("orWhereNotLike", {
        run: () => Post.where("votes", 5).orWhereNotLike("title", "%draft%").get(),
        sql: {
            all: `${posts} where "votes" = ? or "title" not like ?`,
            postgres: `${posts} where "votes" = ? or "title"::text not ilike ?`,
            mssql: `${posts} where "votes" = ? or "title" not like ? escape '\\'`,
            sqlite: `${posts} where "votes" = ? or lower("title") not like lower(?) escape '\\'`
        }
    });

    itSql("orWhereNotLike and soft deletes", {
        run: () => User.where("status", "active").orWhereNotLike("name", "an%").get(),
        sql: {
            all: `${users} where ("status" = ? or "name" not like ?) and "users"."deleted_at" is null`,
            postgres: `${users} where ("status" = ? or "name"::text not ilike ?) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or "name" not like ? escape '\\') and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or lower("name") not like lower(?) escape '\\') and "users"."deleted_at" is null`
        }
    });
});

describe("dates", () => {
    itSql("whereDate", {
        run: () => Post.query().whereDate("created_at", "2026-11-27").get(),
        sql: {
            postgres: `${posts} where "created_at"::date = ?`,
            mysql: `${posts} where date("created_at") = ?`,
            mssql: `${posts} where cast("created_at" as date) = ?`,
            sqlite: `${posts} where strftime('%Y-%m-%d', "created_at") = ?`
        }
    });

    itSql("whereTime", {
        run: () => Post.query().whereTime("created_at", ">", "12:00:00").get(),
        sql: {
            postgres: `${posts} where "created_at"::time > ?`,
            mysql: `${posts} where time("created_at") > ?`,
            mssql: `${posts} where cast("created_at" as time) > ?`,
            sqlite: `${posts} where strftime('%H:%M:%S', "created_at") > ?`
        }
    });

    itSql("whereDay", {
        run: () => Post.query().whereDay("created_at", 27).get(),
        sql: {
            postgres: `${posts} where extract(day from "created_at") = ?`,
            mysql: `${posts} where day("created_at") = ?`,
            mssql: `${posts} where day("created_at") = ?`,
            sqlite: `${posts} where cast(strftime('%d', "created_at") as integer) = ?`
        }
    });

    itSql("whereMonth", {
        run: () => Post.query().whereMonth("created_at", 11).get(),
        sql: {
            postgres: `${posts} where extract(month from "created_at") = ?`,
            mysql: `${posts} where month("created_at") = ?`,
            mssql: `${posts} where month("created_at") = ?`,
            sqlite: `${posts} where cast(strftime('%m', "created_at") as integer) = ?`
        }
    });

    itSql("whereYear", {
        run: () => Post.query().whereYear("created_at", 2026).get(),
        sql: {
            postgres: `${posts} where extract(year from "created_at") = ?`,
            mysql: `${posts} where year("created_at") = ?`,
            mssql: `${posts} where year("created_at") = ?`,
            sqlite: `${posts} where cast(strftime('%Y', "created_at") as integer) = ?`
        }
    });

    // Postgres types a bare parameter as the column it meets, so a date column would cut now to its day: there now is
    // typed as an instant, and a date of today is in the past, as on the other databases
    itSql("wherePast", {
        run: () => Post.query().wherePast("published_at").get(),
        sql: { all: `${posts} where "published_at" < ?`, postgres: `${posts} where "published_at" < ?::timestamptz` }
    });

    itSql("wherePast on a date column", {
        run: () => User.query().wherePast("born_on").get(),
        sql: {
            all: `${users} where "born_on" < ? and "users"."deleted_at" is null`,
            postgres: `${users} where "born_on" < ?::timestamptz and "users"."deleted_at" is null`
        }
    });

    itSql("whereToday", {
        run: () => Post.query().whereToday("published_at").get(),
        sql: {
            postgres: `${posts} where "published_at"::date = ?`,
            mysql: `${posts} where date("published_at") = ?`,
            mssql: `${posts} where cast("published_at" as date) = ?`,
            sqlite: `${posts} where strftime('%Y-%m-%d', "published_at") = ?`
        }
    });

    itSql("whereToday with several columns", {
        run: () => Post.query().whereToday(["published_at", "created_at"]).get(),
        sql: {
            postgres: `${posts} where "published_at"::date = ? and "created_at"::date = ?`,
            mysql: `${posts} where date("published_at") = ? and date("created_at") = ?`,
            mssql: `${posts} where cast("published_at" as date) = ? and cast("created_at" as date) = ?`,
            sqlite: `${posts} where strftime('%Y-%m-%d', "published_at") = ? and strftime('%Y-%m-%d', "created_at") = ?`
        }
    });

    itSql("whereFuture", {
        run: () => Post.query().whereFuture("published_at").get(),
        sql: { all: `${posts} where "published_at" > ?`, postgres: `${posts} where "published_at" > ?::timestamptz` }
    });

    itSql("whereFuture with several columns", {
        run: () => Post.query().whereFuture(["published_at", "created_at"]).get(),
        sql: {
            all: `${posts} where "published_at" > ? and "created_at" > ?`,
            postgres: `${posts} where "published_at" > ?::timestamptz and "created_at" > ?::timestamptz`
        }
    });

    itSql("whereFuture and soft deletes", {
        run: () => User.where("status", "active").whereFuture("created_at").get(),
        sql: {
            all: `${users} where "status" = ? and "created_at" > ? and "users"."deleted_at" is null`,
            postgres: `${users} where "status" = ? and "created_at" > ?::timestamptz and "users"."deleted_at" is null`
        }
    });

    itSql("wherePast with several columns", {
        run: () => Post.query().wherePast(["published_at", "created_at"]).get(),
        sql: {
            all: `${posts} where "published_at" < ? and "created_at" < ?`,
            postgres: `${posts} where "published_at" < ?::timestamptz and "created_at" < ?::timestamptz`
        }
    });

    itSql("orWhereDate", {
        run: () => Post.where("title", "A").orWhereDate("created_at", "2026-11-27").get(),
        sql: {
            postgres: `${posts} where "title" = ? or "created_at"::date = ?`,
            mysql: `${posts} where "title" = ? or date("created_at") = ?`,
            mssql: `${posts} where "title" = ? or cast("created_at" as date) = ?`,
            sqlite: `${posts} where "title" = ? or strftime('%Y-%m-%d', "created_at") = ?`
        }
    });

    itSql("orWhereDate with an operator", {
        run: () => Post.where("title", "A").orWhereDate("created_at", ">", "2026-11-27").get(),
        sql: {
            postgres: `${posts} where "title" = ? or "created_at"::date > ?`,
            mysql: `${posts} where "title" = ? or date("created_at") > ?`,
            mssql: `${posts} where "title" = ? or cast("created_at" as date) > ?`,
            sqlite: `${posts} where "title" = ? or strftime('%Y-%m-%d', "created_at") > ?`
        }
    });

    itSql("orWhereDate and soft deletes", {
        run: () => User.where("status", "active").orWhereDate("created_at", "2026-11-27").get(),
        sql: {
            postgres: `${users} where ("status" = ? or "created_at"::date = ?) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or date("created_at") = ?) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or cast("created_at" as date) = ?) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or strftime('%Y-%m-%d', "created_at") = ?) and "users"."deleted_at" is null`
        }
    });

    itSql("orWhereTime", {
        run: () => Post.where("title", "A").orWhereTime("created_at", ">", "12:00:00").get(),
        sql: {
            postgres: `${posts} where "title" = ? or "created_at"::time > ?`,
            mysql: `${posts} where "title" = ? or time("created_at") > ?`,
            mssql: `${posts} where "title" = ? or cast("created_at" as time) > ?`,
            sqlite: `${posts} where "title" = ? or strftime('%H:%M:%S', "created_at") > ?`
        }
    });

    itSql("orWhereTime and soft deletes", {
        run: () => User.where("status", "active").orWhereTime("created_at", ">", "12:00:00").get(),
        sql: {
            postgres: `${users} where ("status" = ? or "created_at"::time > ?) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or time("created_at") > ?) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or cast("created_at" as time) > ?) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or strftime('%H:%M:%S', "created_at") > ?) and "users"."deleted_at" is null`
        }
    });

    itSql("orWhereDay", {
        run: () => Post.where("title", "A").orWhereDay("created_at", 27).get(),
        sql: {
            postgres: `${posts} where "title" = ? or extract(day from "created_at") = ?`,
            mysql: `${posts} where "title" = ? or day("created_at") = ?`,
            mssql: `${posts} where "title" = ? or day("created_at") = ?`,
            sqlite: `${posts} where "title" = ? or cast(strftime('%d', "created_at") as integer) = ?`
        }
    });

    itSql("orWhereDay and soft deletes", {
        run: () => User.where("status", "active").orWhereDay("created_at", 27).get(),
        sql: {
            postgres: `${users} where ("status" = ? or extract(day from "created_at") = ?) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or day("created_at") = ?) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or day("created_at") = ?) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or cast(strftime('%d', "created_at") as integer) = ?) and "users"."deleted_at" is null`
        }
    });

    itSql("orWhereMonth", {
        run: () => Post.where("title", "A").orWhereMonth("created_at", 11).get(),
        sql: {
            postgres: `${posts} where "title" = ? or extract(month from "created_at") = ?`,
            mysql: `${posts} where "title" = ? or month("created_at") = ?`,
            mssql: `${posts} where "title" = ? or month("created_at") = ?`,
            sqlite: `${posts} where "title" = ? or cast(strftime('%m', "created_at") as integer) = ?`
        }
    });

    itSql("orWhereMonth and soft deletes", {
        run: () => User.where("status", "active").orWhereMonth("created_at", 11).get(),
        sql: {
            postgres: `${users} where ("status" = ? or extract(month from "created_at") = ?) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or month("created_at") = ?) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or month("created_at") = ?) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or cast(strftime('%m', "created_at") as integer) = ?) and "users"."deleted_at" is null`
        }
    });

    itSql("orWhereYear", {
        run: () => Post.where("title", "A").orWhereYear("created_at", 2026).get(),
        sql: {
            postgres: `${posts} where "title" = ? or extract(year from "created_at") = ?`,
            mysql: `${posts} where "title" = ? or year("created_at") = ?`,
            mssql: `${posts} where "title" = ? or year("created_at") = ?`,
            sqlite: `${posts} where "title" = ? or cast(strftime('%Y', "created_at") as integer) = ?`
        }
    });

    itSql("orWhereYear and soft deletes", {
        run: () => User.where("status", "active").orWhereYear("created_at", ">=", 2025).get(),
        sql: {
            postgres: `${users} where ("status" = ? or extract(year from "created_at") >= ?) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or year("created_at") >= ?) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or year("created_at") >= ?) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or cast(strftime('%Y', "created_at") as integer) >= ?) and "users"."deleted_at" is null`
        }
    });
});

describe("JSON or forms", () => {
    const containsEn = {
        postgres: `("settings"->'languages')::jsonb @> ?::jsonb`,
        mysql: `json_contains("settings", ?, '$."languages"')`,
        mssql: `(exists (select 1 from openjson("settings", '$."languages"') as "a" where "a".[type] = 1 and "a".[value] = ?) or exists (select 1 from openjson("settings") as "a" where "a".[key] = 'languages' and "a".[type] = 1 and "a".[value] = ?))`,
        sqlite: `exists (select 1 from json_each("settings", '$."languages"') where "value" is ?)`
    };

    itSql("orWhereJsonContains and soft deletes", {
        run: () => User.where("status", "active").orWhereJsonContains("settings->languages", "en").get(),
        sql: {
            postgres: `${users} where ("status" = ? or ${containsEn.postgres}) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or ${containsEn.mysql}) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or ${containsEn.mssql}) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or ${containsEn.sqlite}) and "users"."deleted_at" is null`
        }
    });

    itSql("orWhereJsonContainsKey and soft deletes", {
        run: () => User.where("status", "active").orWhereJsonContainsKey("settings->theme").get(),
        sql: {
            postgres: `${users} where ("status" = ? or "settings"->'theme' is not null) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or ifnull(json_contains_path("settings", 'one', '$."theme"'), 0)) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or exists (select 1 from openjson("settings") where [key] = 'theme')) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or json_type("settings", '$."theme"') is not null) and "users"."deleted_at" is null`
        }
    });

    itSql("orWhereJsonDoesntContainKey and soft deletes", {
        run: () => User.where("status", "active").orWhereJsonDoesntContainKey("settings->theme").get(),
        sql: {
            postgres: `${users} where ("status" = ? or "settings"->'theme' is null) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or not ifnull(json_contains_path("settings", 'one', '$."theme"'), 0)) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or not exists (select 1 from openjson("settings") where [key] = 'theme')) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or json_type("settings", '$."theme"') is null) and "users"."deleted_at" is null`
        }
    });

    const overlaps = {
        postgres: `exists (select 1 from jsonb_array_elements(jsonb_path_query_array("settings"::jsonb, '$."languages"[*]')) as "e" where "e" in (select jsonb_array_elements(?::jsonb)))`,
        mysql: `json_overlaps(json_extract("settings", '$."languages"'), cast(? as json))`,
        mssql: `(exists (select 1 from openjson("settings", '$."languages"') as "a" where exists (select 1 from openjson(?) as "b" where "b".[value] = "a".[value] and "b".[type] = "a".[type])) or exists (select 1 from openjson("settings") as "a" where "a".[key] = 'languages' and exists (select 1 from openjson(?) as "b" where "b".[value] = "a".[value] and "b".[type] = "a".[type])))`,
        sqlite: `exists (select 1 from json_each("settings", '$."languages"') as "a", json_each(?) as "b" where "a"."value" = "b"."value" and "a"."type" = "b"."type")`
    };

    itSql("orWhereJsonOverlaps and soft deletes", {
        run: () => User.where("status", "active").orWhereJsonOverlaps("settings->languages", ["en", "de"]).get(),
        sql: {
            postgres: `${users} where ("status" = ? or ${overlaps.postgres}) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or ${overlaps.mysql}) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or ${overlaps.mssql}) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or ${overlaps.sqlite}) and "users"."deleted_at" is null`
        }
    });

    // SQL's and binds tighter than or, so the null check and the negated overlap stay together without brackets
    itSql("orWhereJsonDoesntOverlap and soft deletes", {
        run: () => User.where("status", "active").orWhereJsonDoesntOverlap("settings->languages", ["en", "de"]).get(),
        sql: {
            postgres: `${users} where ("status" = ? or "settings"->'languages' is not null and not ${overlaps.postgres}) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or not ${overlaps.mysql}) and "users"."deleted_at" is null`,
            mssql: `${users} where ("status" = ? or exists (select 1 from openjson("settings") where [key] = 'languages') and not ${overlaps.mssql}) and "users"."deleted_at" is null`,
            sqlite: `${users} where ("status" = ? or json_type("settings", '$."languages"') is not null and not ${overlaps.sqlite}) and "users"."deleted_at" is null`
        }
    });
});

describe("full-text search", () => {
    itSql("whereFullText", {
        run: () => Post.query().whereFullText("title", "hello").get().catch(unlessUnsupported),
        sql: {
            postgres: `${posts} where (to_tsvector('english', "title")) @@ plainto_tsquery('english', ?)`,
            mysql: `${posts} where match ("title") against (? in natural language mode)`,
            mssql: [],
            sqlite: []
        }
    });

    // joined with ||, one null column would make the whole text null: each column counts a null as no text, so a row
    // whose other column matches is found, as MySQL's match finds it
    itSql("whereFullText on several columns", {
        run: () => Post.query().whereFullText(["title", "body"], "hello").get().catch(unlessUnsupported),
        sql: {
            postgres: `${posts} where (to_tsvector('english', coalesce("title", '')) || to_tsvector('english', coalesce("body", ''))) @@ plainto_tsquery('english', ?)`,
            mysql: `${posts} where match ("title", "body") against (? in natural language mode)`,
            mssql: [],
            sqlite: []
        }
    });

    // The web search, phrase and boolean modes, and a language, are each one database's own: the other refuses them
    // rather than search another way, and sends nothing
    itSql("whereFullText in web search mode, in another language", {
        run: () => Post.query().whereFullText("title", "hello -world", { mode: "websearch", language: "simple" }).get().catch(unlessUnsupported),
        sql: {
            postgres: `${posts} where (to_tsvector('simple', "title")) @@ websearch_to_tsquery('simple', ?)`,
            mysql: [],
            mssql: [],
            sqlite: []
        }
    });

    itSql("whereFullText in phrase mode", {
        run: () => Post.query().whereFullText("title", "hello world", { mode: "phrase" }).get().catch(unlessUnsupported),
        sql: {
            postgres: `${posts} where (to_tsvector('english', "title")) @@ phraseto_tsquery('english', ?)`,
            mysql: [],
            mssql: [],
            sqlite: []
        }
    });

    itSql("whereFullText in boolean mode", {
        run: () => Post.query().whereFullText("title", "+hello -world", { mode: "boolean" }).get().catch(unlessUnsupported),
        sql: {
            postgres: [],
            mysql: `${posts} where match ("title") against (? in boolean mode)`,
            mssql: [],
            sqlite: []
        }
    });

    itSql("orWhereFullText", {
        run: () => Post.where("votes", 5).orWhereFullText("title", "hello").get().catch(unlessUnsupported),
        sql: {
            postgres: `${posts} where "votes" = ? or (to_tsvector('english', "title")) @@ plainto_tsquery('english', ?)`,
            mysql: `${posts} where "votes" = ? or match ("title") against (? in natural language mode)`,
            mssql: [],
            sqlite: []
        }
    });

    itSql("orWhereFullText and soft deletes", {
        run: () => User.where("status", "active").orWhereFullText("name", "anna").get().catch(unlessUnsupported),
        sql: {
            postgres: `${users} where ("status" = ? or (to_tsvector('english', "name")) @@ plainto_tsquery('english', ?)) and "users"."deleted_at" is null`,
            mysql: `${users} where ("status" = ? or match ("name") against (? in natural language mode)) and "users"."deleted_at" is null`,
            mssql: [],
            sqlite: []
        }
    });
});

describe("relation conditions", () => {
    itSql("orHas", {
        run: () => User.where("status", "active").orHas("posts").get(),
        sql: `${users} where ("status" = ? or exists (select 1 from "posts" where "posts"."user_id" = "users"."id")) and "users"."deleted_at" is null`
    });

    itSql("orHas with a count", {
        run: () => User.where("status", "active").orHas("posts", ">=", 2).get(),
        sql: `${users} where ("status" = ? or (select count(*) from "posts" where "posts"."user_id" = "users"."id") >= ?) and "users"."deleted_at" is null`
    });

    itSql("orHas on a morph relation", {
        run: () => Post.where("votes", 5).orHas("comments").get(),
        sql: `${posts} where "votes" = ? or exists (select 1 from "comments" where "comments"."commentable_id" = "posts"."id" and "comments"."commentable_type" = ?)`
    });

    itSql("orDoesntHave", {
        run: () => User.where("status", "active").orDoesntHave("posts").get(),
        sql: `${users} where ("status" = ? or not exists (select 1 from "posts" where "posts"."user_id" = "users"."id")) and "users"."deleted_at" is null`
    });

    itSql("orDoesntHave on a relation with soft deletes", {
        run: () => Post.where("votes", 5).orDoesntHave("author").get(),
        sql: `${posts} where "votes" = ? or not exists (select 1 from "users" where "users"."id" = "posts"."user_id" and "users"."deleted_at" is null)`
    });

    itSql("orWhereHas", {
        run: () =>
            User.where("status", "active")
                .orWhereHas("posts", (q) => q.where("votes", ">", 5))
                .get(),
        sql: `${users} where ("status" = ? or exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereHas with an OR in the closure", {
        run: () =>
            User.where("status", "active")
                .orWhereHas("posts", (q) => q.where("votes", ">", 5).orWhere("title", "A"))
                .get(),
        sql: `${users} where ("status" = ? or exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and ("votes" > ? or "title" = ?))) and "users"."deleted_at" is null`
    });

    itSql("whereHas with an or form first in the closure", {
        run: () =>
            User.where("status", "active")
                .whereHas("posts", (q) => q.orWhere("votes", ">", 5))
                .get(),
        sql: `${users} where "status" = ? and exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) and "users"."deleted_at" is null`
    });

    itSql("whereHas with two or forms in the closure", {
        run: () => User.whereHas("posts", (q) => q.orWhere("votes", ">", 5).orWhere("title", "A")).get(),
        sql: `${users} where exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and ("votes" > ? or "title" = ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereHas with a count", {
        run: () =>
            User.where("status", "active")
                .orWhereHas("posts", (q) => q.where("votes", ">", 5), ">=", 2)
                .get(),
        sql: `${users} where ("status" = ? or (select count(*) from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) >= ?) and "users"."deleted_at" is null`
    });

    itSql("orWhereHas on a relation with soft deletes", {
        run: () =>
            Post.where("votes", 5)
                .orWhereHas("author", (q) => q.where("name", "Anna"))
                .get(),
        sql: `${posts} where "votes" = ? or exists (select 1 from "users" where "users"."id" = "posts"."user_id" and "name" = ? and "users"."deleted_at" is null)`
    });

    itSql("orWhereDoesntHave", {
        run: () =>
            User.where("status", "active")
                .orWhereDoesntHave("posts", (q) => q.where("votes", ">", 5))
                .get(),
        sql: `${users} where ("status" = ? or not exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereDoesntHave on a relation with soft deletes", {
        run: () =>
            Post.where("votes", 5)
                .orWhereDoesntHave("author", (q) => q.where("name", "Anna"))
                .get(),
        sql: `${posts} where "votes" = ? or not exists (select 1 from "users" where "users"."id" = "posts"."user_id" and "name" = ? and "users"."deleted_at" is null)`
    });

    itSql("orWhereRelation", {
        run: () => User.where("status", "active").orWhereRelation("posts", "title", "Hello").get(),
        sql: `${users} where ("status" = ? or exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "title" = ?)) and "users"."deleted_at" is null`
    });

    itSql("orWhereRelation with an operator", {
        run: () => Post.where("votes", 5).orWhereRelation("author", "votes", ">", 5).get(),
        sql: `${posts} where "votes" = ? or exists (select 1 from "users" where "users"."id" = "posts"."user_id" and "votes" > ? and "users"."deleted_at" is null)`
    });

    itSql("whereDoesntHaveRelation", {
        run: () => User.query().whereDoesntHaveRelation("posts", "title", "Hello").get(),
        sql: `${users} where not exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "title" = ?) and "users"."deleted_at" is null`
    });

    itSql("whereDoesntHaveRelation with an operator", {
        run: () => User.where("status", "active").whereDoesntHaveRelation("posts", "votes", ">", 5).get(),
        sql: `${users} where "status" = ? and not exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) and "users"."deleted_at" is null`
    });

    itSql("whereAttachedTo", {
        setup: () => Role.create({ name: "admin" }),
        run: (admin) => User.query().whereAttachedTo(admin).get(),
        sql: (admin) =>
            `${users} where exists (select 1 from "roles" inner join "role_user" on "role_user"."role_id" = "roles"."id" where "role_user"."user_id" = "users"."id" and "roles"."id" in (${admin.id})) and "users"."deleted_at" is null`
    });

    itSql("whereAttachedTo with several models and the relation's name", {
        setup: async () => [await Role.create({ name: "admin" }), await Role.create({ name: "editor" })],
        run: (roles) => User.query().whereAttachedTo(roles, "roles").get(),
        sql: (roles) =>
            `${users} where exists (select 1 from "roles" inner join "role_user" on "role_user"."role_id" = "roles"."id" where "role_user"."user_id" = "users"."id" and "roles"."id" in (${roles.map((r) => r.id).join(", ")})) and "users"."deleted_at" is null`
    });

    itSql("whereAttachedTo with an empty list", {
        run: () => User.query().whereAttachedTo([], "roles").get(),
        sql: `${users} where exists (select 1 from "roles" inner join "role_user" on "role_user"."role_id" = "roles"."id" where "role_user"."user_id" = "users"."id" and 0 = 1) and "users"."deleted_at" is null`
    });

    itSql("whereAttachedTo through a morphToMany", {
        setup: () => Tag.create({ name: "news" }),
        run: (news) => Post.query().whereAttachedTo(news).get(),
        sql: (news) =>
            `${posts} where exists (select 1 from "tags" inner join "taggables" on "taggables"."tag_id" = "tags"."id" where "taggables"."taggable_type" = ? and "taggables"."taggable_id" = "posts"."id" and "tags"."id" in (${news.id}))`
    });

    itSql("whereMorphedTo a model", {
        setup: async () => {
            const anna = await User.create({ name: "Anna", email: "anna@example.com" });

            return Post.create({ user_id: anna.id, title: "A" });
        },
        run: (post) => Comment.query().whereMorphedTo("commentable", post).get(),
        sql: `${comments} where ("comments"."commentable_type" = ? and "comments"."commentable_id" = ?)`
    });

    itSql("whereMorphedTo a class", {
        run: () => Comment.query().whereMorphedTo("commentable", Video).get(),
        sql: `${comments} where "comments"."commentable_type" = ?`
    });

    itSql("whereMorphedTo a morph alias", {
        run: () => Comment.query().whereMorphedTo("commentable", "video").get(),
        sql: `${comments} where "comments"."commentable_type" = ?`
    });

    itSql("whereMorphedTo null", {
        run: () => Comment.query().whereMorphedTo("commentable", null).get(),
        sql: `${comments} where "comments"."commentable_type" is null`
    });

    itSql("whereMorphedTo joined with or", {
        setup: () => Video.create({ title: "Intro" }),
        run: (video) => Comment.where("body", "x").whereMorphedTo("commentable", video, "or").get(),
        sql: `${comments} where "body" = ? or ("comments"."commentable_type" = ? and "comments"."commentable_id" = ?)`
    });

    // a row whose type or key is null points at nothing, so the comparison is null-safe and keeps it
    itSql("whereNotMorphedTo a model", {
        setup: () => Video.create({ title: "Intro" }),
        run: (video) => Comment.query().whereNotMorphedTo("commentable", video).get(),
        sql: {
            postgres: `${comments} where not ("comments"."commentable_type" is not distinct from ? and "comments"."commentable_id" is not distinct from ?)`,
            mysql: `${comments} where not ("comments"."commentable_type" <=> ? and "comments"."commentable_id" <=> ?)`,
            mssql: `${comments} where not (exists (select "comments"."commentable_type" intersect select ?) and exists (select "comments"."commentable_id" intersect select ?))`,
            sqlite: `${comments} where not ("comments"."commentable_type" is ? and "comments"."commentable_id" is ?)`
        }
    });

    itSql("whereNotMorphedTo a class", {
        run: () => Comment.query().whereNotMorphedTo("commentable", Video).get(),
        sql: {
            postgres: `${comments} where not ("comments"."commentable_type" is not distinct from ?)`,
            mysql: `${comments} where not ("comments"."commentable_type" <=> ?)`,
            mssql: `${comments} where not (exists (select "comments"."commentable_type" intersect select ?))`,
            sqlite: `${comments} where not ("comments"."commentable_type" is ?)`
        }
    });

    const onPost = `"comments"."commentable_type" = ? and exists (select 1 from "posts" where "posts"."id" = "comments"."commentable_id"`;
    const onVideo = `"comments"."commentable_type" = ? and exists (select 1 from "videos" where "videos"."id" = "comments"."commentable_id"`;

    itSql("whereHasMorph", {
        run: () => Comment.query().whereHasMorph("commentable", [Post]).get(),
        sql: `${comments} where ${onPost})`
    });

    itSql("whereHasMorph with a closure", {
        run: () =>
            Comment.query()
                .whereHasMorph("commentable", [Post], (q) => q.where("title", "A"))
                .get(),
        sql: `${comments} where ${onPost} and "title" = ?)`
    });

    itSql("whereHasMorph with an OR in the closure", {
        run: () =>
            Comment.query()
                .whereHasMorph("commentable", [Post], (q) => q.where("title", "X").orWhere("title", "A"))
                .get(),
        sql: `${comments} where ${onPost} and ("title" = ? or "title" = ?))`
    });

    itSql("whereHasMorph with several types", {
        run: () =>
            Comment.query()
                .whereHasMorph("commentable", [Post, Video], (q) => q.where("title", "A"))
                .get(),
        sql: `${comments} where ${onPost} and "title" = ?) or ${onVideo} and "title" = ?)`
    });

    itSql("whereHasMorph with several types after another condition", {
        run: () => Comment.where("body", "x").whereHasMorph("commentable", [Post, Video]).get(),
        sql: `${comments} where "body" = ? and (${onPost}) or ${onVideo}))`
    });

    itSql("whereHasMorph with a count", {
        run: () =>
            Comment.query()
                .whereHasMorph("commentable", [Post], (q) => q.where("title", "A"), ">=", 2)
                .get(),
        sql: `${comments} where "comments"."commentable_type" = ? and (select count(*) from "posts" where "posts"."id" = "comments"."commentable_id" and "title" = ?) >= ?`
    });

    itSql("whereHasMorph on a type with soft deletes", {
        run: () => Comment.query().whereHasMorph("commentable", [User]).get(),
        sql: `${comments} where "comments"."commentable_type" = ? and exists (select 1 from "users" where "users"."id" = "comments"."commentable_id" and "users"."deleted_at" is null)`
    });

    itSql("whereHasMorph with no types", {
        run: () => Comment.query().whereHasMorph("commentable", []).get(),
        sql: `${comments} where 0 = 1`
    });

    itSql("orWhereHasMorph", {
        run: () =>
            Comment.where("body", "x")
                .orWhereHasMorph("commentable", [Post], (q) => q.where("title", "X").orWhere("title", "A"))
                .get(),
        sql: `${comments} where "body" = ? or ${onPost} and ("title" = ? or "title" = ?))`
    });

    itSql("orWhereHasMorph with several types", {
        run: () => Comment.where("body", "x").orWhereHasMorph("commentable", [Post, Video]).get(),
        sql: `${comments} where "body" = ? or ${onPost}) or ${onVideo})`
    });

    itSql("whereDoesntHaveMorph", {
        run: () =>
            Comment.query()
                .whereDoesntHaveMorph("commentable", [Post], (q) => q.where("title", "A"))
                .get(),
        sql: `${comments} where "comments"."commentable_type" = ? and not exists (select 1 from "posts" where "posts"."id" = "comments"."commentable_id" and "title" = ?)`
    });

    itSql("whereDoesntHaveMorph with several types", {
        run: () => Comment.query().whereDoesntHaveMorph("commentable", [Post, Video]).get(),
        sql: `${comments} where "comments"."commentable_type" = ? and not exists (select 1 from "posts" where "posts"."id" = "comments"."commentable_id") or "comments"."commentable_type" = ? and not exists (select 1 from "videos" where "videos"."id" = "comments"."commentable_id")`
    });

    itSql("whereDoesntHaveMorph with no types", {
        run: () => Comment.query().whereDoesntHaveMorph("commentable", []).get(),
        sql: `${comments} where 1 = 1`
    });
});
