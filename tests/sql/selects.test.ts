import { describe } from "vitest";
import { sql } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Post, User } from "#tests/support/models";
import { itSql } from "#tests/support/sql";

useDatabase();

/*
 * The SQL of selects, joins, ordering, limit and offset, grouping and having, unions and locks. Each row is the SQL
 * you'd write by hand; a pending row names why folio doesn't send it yet.
 */

const posts = 'select "posts".* from "posts"';

describe("selects", () => {
    itSql("select", {
        run: () => Post.query().select("id", "title").get(),
        sql: 'select "id", "title" from "posts"'
    });

    itSql("select with an alias", {
        run: () => Post.query().select("posts.title as heading").get(),
        sql: 'select "posts"."title" as "heading" from "posts"'
    });

    itSql("addSelect", {
        run: () => Post.query().select("id").addSelect("title").get(),
        sql: 'select "id", "title" from "posts"'
    });

    itSql("selectRaw", {
        run: () => Post.query().selectRaw("count(*) as total").get(),
        sql: 'select count(*) as total from "posts"'
    });

    itSql("selectSub", {
        run: () =>
            Post.query()
                .select("title")
                .selectSub(
                    User.query()
                        .select("name")
                        .whereColumn("users.id" as never, "posts.user_id" as never)
                        .limit(1),
                    "author"
                )
                .get(),
        sql: {
            all: 'select "title", (select "name" from "users" where "users"."id" = "posts"."user_id" and "users"."deleted_at" is null limit ?) as "author" from "posts"',
            mssql: 'select "title", (select top(1) "name" from "users" where "users"."id" = "posts"."user_id" and "users"."deleted_at" is null) as "author" from "posts"'
        }
    });

    itSql("distinct", {
        run: () => Post.query().distinct().select("user_id").get(),
        sql: 'select distinct "user_id" from "posts"'
    });

    itSql("selectExpression", {
        run: () =>
            Post.query()
                .selectExpression((eb) => eb.ref("votes").as("score"))
                .get(),
        sql: 'select "posts".*, "votes" as "score" from "posts"'
    });

    itSql("selectExpression after a select", {
        run: () =>
            Post.query()
                .select("id")
                .selectExpression(() => sql<number>`votes * 2`.as("doubled"))
                .get(),
        sql: 'select "id", votes * 2 as "doubled" from "posts"'
    });
});

describe("joins", () => {
    itSql("join", {
        run: () => Post.query().join("users", "users.id", "=", "posts.user_id").get(),
        sql: `${posts} inner join "users" on "users"."id" = "posts"."user_id"`
    });

    itSql("join with two columns", {
        run: () => Post.query().join("users", "users.id", "posts.user_id").get(),
        sql: `${posts} inner join "users" on "users"."id" = "posts"."user_id"`
    });

    itSql("join with a select", {
        run: () => Post.query().join("users", "users.id", "=", "posts.user_id").select("posts.title", "users.name").get(),
        sql: 'select "posts"."title", "users"."name" from "posts" inner join "users" on "users"."id" = "posts"."user_id"'
    });

    itSql("leftJoin", {
        run: () => Post.query().leftJoin("users", "users.id", "=", "posts.user_id").get(),
        sql: `${posts} left join "users" on "users"."id" = "posts"."user_id"`
    });

    itSql("rightJoin", {
        run: () => Post.query().rightJoin("users", "users.id", "=", "posts.user_id").get(),
        sql: `${posts} right join "users" on "users"."id" = "posts"."user_id"`
    });

    itSql("rightJoin with two columns", {
        run: () => Post.query().rightJoin("users", "users.id", "posts.user_id").get(),
        sql: `${posts} right join "users" on "users"."id" = "posts"."user_id"`
    });

    itSql("rightJoin with a closure", {
        run: () =>
            Post.query()
                .rightJoin("users", (j) => j.on("users.id", "=", "posts.user_id").where("users.votes", ">", 5))
                .get(),
        sql: `${posts} right join "users" on "users"."id" = "posts"."user_id" and "users"."votes" > ?`
    });

    itSql("crossJoin", {
        run: () => Post.query().crossJoin("users").get(),
        sql: `${posts} cross join "users"`
    });

    itSql("crossJoin with an alias", {
        run: () => Post.query().crossJoin("users as u").get(),
        sql: `${posts} cross join "users" as "u"`
    });

    itSql("join with a closure", {
        run: () =>
            Post.query()
                .join("users", (j) => j.on("users.id", "=", "posts.user_id").where("users.votes", ">", 5))
                .get(),
        sql: `${posts} inner join "users" on "users"."id" = "posts"."user_id" and "users"."votes" > ?`
    });

    itSql("join with a closure, a null value in where and orWhere", {
        run: () =>
            Post.query()
                .leftJoin("users", (j) =>
                    j
                        .on("users.id", "=", "posts.user_id")
                        .where("users.country_id", null)
                        .orWhere("users.settings", null)
                        .orWhere("users.born_on", "!=", null)
                        .where("users.deleted_at", "<>", null)
                )
                .get(),
        sql:
            `${posts} left join "users" on "users"."id" = "posts"."user_id" and "users"."country_id" is null ` +
            `or "users"."settings" is null or "users"."born_on" is not null and "users"."deleted_at" is not null`
    });

    itSql("join with a closure, orWhereNull, orWhereNotNull and orWhereIn", {
        run: () =>
            Post.query()
                .leftJoin("users", (j) =>
                    j
                        .on("users.id", "=", "posts.user_id")
                        .orWhereNull("users.country_id")
                        .orWhereNotNull("users.born_on")
                        .orWhereIn("users.votes", [1, 2])
                )
                .get(),
        sql:
            `${posts} left join "users" on "users"."id" = "posts"."user_id" or "users"."country_id" is null ` +
            `or "users"."born_on" is not null or "users"."votes" in (?, ?)`
    });

    itSql("orOn", {
        run: () =>
            Post.query()
                .join("users", (j) => j.on("users.id", "=", "posts.user_id").orOn("users.id", "=", "posts.id"))
                .get(),
        sql: `${posts} inner join "users" on "users"."id" = "posts"."user_id" or "users"."id" = "posts"."id"`
    });

    itSql("orOn with two columns", {
        run: () =>
            Post.query()
                .join("users", (j) => j.on("users.id", "posts.user_id").orOn("users.id", "posts.id"))
                .get(),
        sql: `${posts} inner join "users" on "users"."id" = "posts"."user_id" or "users"."id" = "posts"."id"`
    });

    itSql("orOn with another operator", {
        run: () =>
            Post.query()
                .leftJoin("users", (j) => j.on("users.id", "=", "posts.user_id").orOn("users.votes", ">", "posts.votes"))
                .get(),
        sql: `${posts} left join "users" on "users"."id" = "posts"."user_id" or "users"."votes" > "posts"."votes"`
    });

    // The join's conditions are sent as written, so SQL's and binds the where to the orOn before it
    itSql("orOn then a where", {
        run: () =>
            Post.query()
                .join("users", (j) => j.on("users.id", "=", "posts.user_id").orOn("users.id", "=", "posts.id").where("users.votes", ">", 5))
                .get(),
        sql: `${posts} inner join "users" on "users"."id" = "posts"."user_id" or "users"."id" = "posts"."id" and "users"."votes" > ?`
    });

    itSql("joinSub", {
        run: () =>
            Post.query()
                .joinSub(User.query().select("id").where("votes", ">", 5), "voters", "voters.id", "=", "posts.user_id")
                .get(),
        sql: `${posts} inner join (select "id" from "users" where "votes" > ? and "users"."deleted_at" is null) as "voters" on "voters"."id" = "posts"."user_id"`
    });

    itSql("leftJoinSub", {
        run: () => Post.query().leftJoinSub(User.query().select("id"), "u", "u.id", "=", "posts.user_id").get(),
        sql: `${posts} left join (select "id" from "users" where "users"."deleted_at" is null) as "u" on "u"."id" = "posts"."user_id"`
    });

    itSql("a table alias", {
        run: () =>
            Post.query()
                .as("p")
                .where("p.votes" as never, ">", 5 as never)
                .get(),
        sql: 'select "p".* from "posts" as "p" where "p"."votes" > ?'
    });
});

describe("ordering", () => {
    itSql("orderBy", {
        run: () => Post.query().orderBy("title").get(),
        sql: `${posts} order by "title" asc`
    });

    itSql("orderBy descending", {
        run: () => Post.query().orderBy("title", "desc").get(),
        sql: `${posts} order by "title" desc`
    });

    itSql("orderByDesc", {
        run: () => Post.query().orderByDesc("votes").get(),
        sql: `${posts} order by "votes" desc`
    });

    itSql("two orders", {
        run: () => Post.query().orderByDesc("votes").orderBy("title").get(),
        sql: `${posts} order by "votes" desc, "title" asc`
    });

    itSql("a column ordered twice keeps its first order", {
        run: () => Post.query().orderBy("id").orderByDesc("posts.id").get(),
        sql: `${posts} order by "id" asc`
    });

    itSql("latest", {
        run: () => Post.query().latest().get(),
        sql: `${posts} order by "posts"."created_at" desc`
    });

    itSql("oldest", {
        run: () => Post.query().oldest("published_at").get(),
        sql: `${posts} order by "published_at" asc`
    });

    itSql("orderByRaw", {
        run: () => Post.query().orderByRaw("votes desc").get(),
        sql: `${posts} order by votes desc`
    });

    itSql("inRandomOrder", {
        run: () => Post.query().inRandomOrder().get(),
        sql: { all: `${posts} order by random()`, mysql: `${posts} order by rand()`, mssql: `${posts} order by newid()` }
    });

    itSql("reorder", {
        run: () => Post.query().orderBy("title").reorder("votes", "desc").get(),
        sql: `${posts} order by "votes" desc`
    });
});

describe("limit and offset", () => {
    itSql("limit", {
        run: () => Post.query().limit(10).get(),
        sql: { all: `${posts} limit ?`, mssql: 'select top(10) "posts".* from "posts"' }
    });

    itSql("offset", {
        run: () => Post.query().offset(20).get(),
        sql: {
            postgres: `${posts} offset ?`,
            mysql: `${posts} limit 18446744073709551615 offset ?`,
            mssql: `${posts} order by (select null) offset ? rows`,
            sqlite: `${posts} limit -1 offset ?`
        }
    });

    itSql("limit and offset", {
        run: () => Post.query().orderBy("id").limit(10).offset(20).get(),
        sql: {
            all: `${posts} order by "id" asc limit ? offset ?`,
            mssql: `${posts} order by "id" asc offset ? rows fetch next ? rows only`
        }
    });

    itSql("limit and offset without an order", {
        run: () => Post.query().limit(10).offset(20).get(),
        sql: { all: `${posts} limit ? offset ?`, mssql: `${posts} order by (select null) offset ? rows fetch next ? rows only` }
    });

    itSql("a zero limit after an offset", {
        run: () => Post.query().orderBy("id").offset(20).limit(0).get(),
        sql: {
            all: `${posts} order by "id" asc limit ? offset ?`,
            mssql: 'select top(0) "posts".* from "posts" order by "id" asc'
        }
    });

    itSql("first after limit(0)", {
        run: () => Post.query().limit(0).first(),
        sql: { all: `${posts} limit ?`, mssql: 'select top(0) "posts".* from "posts"' }
    });

    itSql("a distinct select with an offset and no order", {
        run: () => Post.query().select("title").distinct().offset(1).plain().get(),
        sql: {
            postgres: 'select distinct "title" from "posts" offset ?',
            mysql: 'select distinct "title" from "posts" limit 18446744073709551615 offset ?',
            mssql: 'select distinct "title" from "posts" order by 1 offset ? rows',
            sqlite: 'select distinct "title" from "posts" limit -1 offset ?'
        }
    });

    itSql("forPage", {
        run: () => Post.query().orderBy("id").forPage(3, 15).get(),
        sql: {
            all: `${posts} order by "id" asc limit ? offset ?`,
            mssql: `${posts} order by "id" asc offset ? rows fetch next ? rows only`
        }
    });
});

describe("grouping and having", () => {
    itSql("groupBy", {
        run: () => Post.query().select("user_id").groupBy("user_id").plain().get(),
        sql: 'select "user_id" from "posts" group by "user_id"'
    });

    itSql("groupBy two columns", {
        run: () => Post.query().select("user_id", "title").groupBy("user_id", "title").plain().get(),
        sql: 'select "user_id", "title" from "posts" group by "user_id", "title"'
    });

    itSql("groupByRaw", {
        run: () => Post.query().selectRaw("votes * 2 as doubled").groupByRaw("votes * 2").plain().get(),
        sql: 'select votes * 2 as doubled from "posts" group by votes * 2'
    });

    itSql("havingRaw", {
        run: () => Post.query().select("user_id").groupBy("user_id").havingRaw("count(*) > ?", [3]).plain().get(),
        sql: 'select "user_id" from "posts" group by "user_id" having count(*) > ?'
    });

    itSql("orHaving", {
        run: () => Post.query().select("user_id").groupBy("user_id").havingRaw("count(*) > ?", [3]).orHaving("user_id", "=", 1).plain().get(),
        sql: 'select "user_id" from "posts" group by "user_id" having count(*) > ? or "user_id" = ?'
    });

    itSql("havingBetween", {
        run: () => Post.query().select("user_id").groupBy("user_id").havingBetween("user_id", [1, 5]).plain().get(),
        sql: 'select "user_id" from "posts" group by "user_id" having "user_id" between ? and ?'
    });

    itSql("havingBetween on an expression", {
        run: () =>
            Post.query()
                .select("user_id")
                .groupBy("user_id")
                .havingBetween(sql`count(*)`, [1, 5])
                .plain()
                .get(),
        sql: 'select "user_id" from "posts" group by "user_id" having count(*) between ? and ?'
    });

    itSql("havingBetween after another having", {
        run: () => Post.query().select("user_id").groupBy("user_id").havingRaw("count(*) > ?", [0]).havingBetween("user_id", [1, 5]).plain().get(),
        sql: 'select "user_id" from "posts" group by "user_id" having count(*) > ? and "user_id" between ? and ?'
    });

    itSql("orHaving after havingBetween", {
        run: () => Post.query().select("user_id").groupBy("user_id").havingBetween("user_id", [1, 5]).orHaving("user_id", "=", 9).plain().get(),
        sql: 'select "user_id" from "posts" group by "user_id" having "user_id" between ? and ? or "user_id" = ?'
    });

    // Sent as written: MySQL accepts a select alias in having, Postgres and SQL Server refuse it with their own error.
    itSql("having on a select alias", {
        run: () =>
            Post.query()
                .select("user_id")
                .selectRaw("count(*) as total")
                .groupBy("user_id")
                .having("total" as never, ">", 3)
                .plain()
                .get()
                .catch(() => undefined),
        sql: 'select "user_id", count(*) as total from "posts" group by "user_id" having "total" > ?'
    });
});

describe("unions", () => {
    itSql("union", {
        run: () =>
            Post.query()
                .select("id")
                .where("votes", ">", 5)
                .union(Post.query().select("id").where("votes", "<", 1))
                .plain()
                .get(),
        sql: 'select "id" from "posts" where "votes" > ? union select "id" from "posts" where "votes" < ?'
    });

    itSql("unionAll", {
        run: () => Post.query().select("id").unionAll(User.query().select("id")).plain().get(),
        sql: 'select "id" from "posts" union all select "id" from "users" where "users"."deleted_at" is null'
    });

    itSql("an order and a limit on the whole union", {
        run: () => Post.query().select("id").union(Post.query().select("id")).orderBy("id").limit(5).plain().get(),
        sql: {
            all: 'select "id" from "posts" union select "id" from "posts" order by "id" asc limit ?',
            mssql: 'select "id" from "posts" union select "id" from "posts" order by "id" asc offset ? rows fetch next ? rows only'
        }
    });

    itSql("a page of a union with no order", {
        run: () => Post.query().select("id").union(Post.query().select("id")).forPage(2, 1).plain().get(),
        sql: {
            all: 'select "id" from "posts" union select "id" from "posts" limit ? offset ?',
            mssql: 'select "id" from "posts" union select "id" from "posts" order by 1 offset ? rows fetch next ? rows only'
        }
    });

    itSql("a member with its own order and limit", {
        run: () =>
            Post.query().select("votes").orderByDesc("votes").limit(1).union(Post.query().select("votes").orderBy("votes").limit(1)).plain().get(),
        sql: {
            all: 'select * from (select "votes" from "posts" order by "votes" desc limit ?) as "u1" union select * from (select "votes" from "posts" order by "votes" asc limit ?) as "u2"',
            mssql: 'select * from (select top(1) "votes" from "posts" order by "votes" desc) as "u1" union select * from (select top(1) "votes" from "posts" order by "votes" asc) as "u2"'
        }
    });

    itSql("a member with its own order and limit, then an order for the whole union", {
        run: () => Post.query().select("votes").union(Post.query().select("votes").orderBy("votes").limit(1)).orderBy("votes").plain().get(),
        sql: {
            all: 'select "votes" from "posts" union select * from (select "votes" from "posts" order by "votes" asc limit ?) as "u2" order by "votes" asc',
            mssql: 'select "votes" from "posts" union select * from (select top(1) "votes" from "posts" order by "votes" asc) as "u2" order by "votes" asc'
        }
    });
});

describe("locks", () => {
    itSql("lockForUpdate", {
        run: () => Post.where("id", 1).lockForUpdate().get(),
        sql: {
            all: `${posts} where "id" = ? for update`,
            mssql: `${posts} with (updlock, rowlock) where "id" = ?`,
            sqlite: `${posts} where "id" = ?`
        }
    });

    itSql("sharedLock", {
        run: () => Post.where("id", 1).sharedLock().get(),
        sql: {
            all: `${posts} where "id" = ? for share`,
            mssql: `${posts} with (holdlock, rowlock) where "id" = ?`,
            sqlite: `${posts} where "id" = ?`
        }
    });

    itSql("skipLocked", {
        run: () => Post.where("votes", 0).lockForUpdate({ skipLocked: true }).limit(1).get(),
        sql: {
            all: `${posts} where "votes" = ? limit ? for update skip locked`,
            mssql: 'select top(1) "posts".* from "posts" with (updlock, rowlock, readpast) where "votes" = ?',
            sqlite: `${posts} where "votes" = ? limit ?`
        }
    });

    itSql("noWait", {
        run: () => Post.where("id", 1).lockForUpdate({ noWait: true }).get(),
        sql: {
            all: `${posts} where "id" = ? for update nowait`,
            mssql: `${posts} with (updlock, rowlock, nowait) where "id" = ?`,
            sqlite: `${posts} where "id" = ?`
        }
    });
});
