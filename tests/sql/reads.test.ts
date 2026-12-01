import { describe } from "vitest";
import { Model } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Employee, Post, Role, User } from "#tests/support/models";
import { itSql } from "#tests/support/sql";

useDatabase();

/*
 * The SQL of aggregates and reads, pages and chunks, relation queries and eager loads. Each row is the SQL you'd write
 * by hand; a pending row names why folio doesn't send it yet.
 */

/**
 * The United Kingdom (Anna) and Ireland (Bella); Anna's posts "Hello" (10 votes) and "Second" (3), Bella's "Third" (7);
 * Anna holds the admin role.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10, country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 5, country_id: ie.id });
    const hello = await Post.create({ user_id: anna.id, title: "Hello", votes: 10 });
    const second = await Post.create({ user_id: anna.id, title: "Second", votes: 3 });
    const third = await Post.create({ user_id: bella.id, title: "Third", votes: 7 });
    const admin = await Role.create({ name: "admin" });
    await anna.related("roles").attach(admin.id);

    return { gb, ie, anna, bella, hello, second, third };
}

describe("aggregates and reads", () => {
    itSql("count", {
        run: () => User.where("votes", ">", 5).count(),
        sql: 'select count(*) as "aggregate" from "users" where "votes" > ? and "users"."deleted_at" is null'
    });

    itSql("count of a column", {
        run: () => Post.query().count("body"),
        sql: 'select count("body") as "aggregate" from "posts"'
    });

    itSql("count of a distinct query", {
        run: () => Post.query().distinct().count("user_id"),
        sql: 'select count(distinct "user_id") as "aggregate" from "posts"'
    });

    itSql("count of a grouped query", {
        run: () => Post.query().select("user_id").groupBy("user_id").count(),
        sql: 'select count(*) as "aggregate" from (select "user_id" from "posts" group by "user_id") as "t"'
    });

    itSql("sum", {
        run: () => Post.query().sum("votes"),
        sql: 'select sum("votes") as "aggregate" from "posts"'
    });

    itSql("sum of a decimal column", {
        run: () => User.query().sum("balance"),
        sql: {
            all: 'select sum("balance") as "aggregate" from "users" where "users"."deleted_at" is null',
            mssql: 'select convert(nvarchar(100), sum("balance"), 3) as "aggregate" from "users" where "users"."deleted_at" is null'
        }
    });

    itSql("sum of one page", {
        run: () => Post.query().orderByDesc("votes").forPage(2, 2).sum("votes"),
        sql: {
            all: 'select sum("t"."votes") as "aggregate" from (select "votes" from "posts" order by "votes" desc limit ? offset ?) as "t"',
            mssql: 'select sum("t"."votes") as "aggregate" from (select "votes" from "posts" order by "votes" desc offset ? rows fetch next ? rows only) as "t"'
        }
    });

    itSql("count after an offset", {
        run: () => User.query().skip(1).count(),
        sql: {
            postgres: 'select count(*) as "aggregate" from (select "users".* from "users" where "users"."deleted_at" is null offset ?) as "t"',
            mysql: 'select count(*) as "aggregate" from (select "users".* from "users" where "users"."deleted_at" is null limit 18446744073709551615 offset ?) as "t"',
            sqlite: 'select count(*) as "aggregate" from (select "users".* from "users" where "users"."deleted_at" is null limit -1 offset ?) as "t"',
            mssql: 'select count(*) as "aggregate" from (select "users".* from "users" where "users"."deleted_at" is null order by (select null) offset ? rows) as "t"'
        }
    });

    itSql("count of a grouped query with no select", {
        run: () => Post.query().groupBy("user_id").count(),
        sql: 'select count(*) as "aggregate" from (select "user_id" from "posts" group by "user_id") as "t"'
    });

    itSql("avg", {
        run: () => Post.query().avg("votes"),
        sql: {
            all: 'select avg("votes") as "aggregate" from "posts"',
            mysql: 'select avg(cast("votes" as double)) as "aggregate" from "posts"',
            mssql: 'select avg(cast("votes" as float)) as "aggregate" from "posts"'
        }
    });

    // an average is a full double everywhere: MySQL keeps four more places than the column has, and SQL Server six
    itSql("avg of a decimal column", {
        run: () => User.query().avg("balance"),
        sql: {
            all: 'select avg("balance") as "aggregate" from "users" where "users"."deleted_at" is null',
            mysql: 'select avg(cast("balance" as double)) as "aggregate" from "users" where "users"."deleted_at" is null',
            mssql: 'select avg(cast("balance" as float)) as "aggregate" from "users" where "users"."deleted_at" is null'
        }
    });

    itSql("count of a grouped query whose select the groups don't hold", {
        run: () => Post.query().select("posts.*").groupBy("user_id").count(),
        sql: 'select count(*) as "aggregate" from (select "user_id" from "posts" group by "user_id") as "t"'
    });

    itSql("min", {
        run: () => Post.query().min("votes"),
        sql: 'select min("votes") as "aggregate" from "posts"'
    });

    itSql("max", {
        run: () => Post.query().max("votes"),
        sql: 'select max("votes") as "aggregate" from "posts"'
    });

    itSql("exists", {
        run: () => Post.where("votes", ">", 5).exists(),
        sql: {
            all: 'select exists (select 1 from "posts" where "votes" > ?) as "exists"',
            mssql: 'select case when exists (select 1 from "posts" where "votes" > ?) then 1 else 0 end as "exists"'
        }
    });

    itSql("pluck", {
        run: () => Post.query().pluck("title"),
        sql: 'select "title" from "posts"'
    });

    itSql("pluck with a key", {
        run: () => Post.query().pluck("title", "id"),
        sql: 'select "title", "id" from "posts"'
    });

    itSql("first", {
        run: () => Post.where("votes", ">", 5).first(),
        sql: {
            all: 'select "posts".* from "posts" where "votes" > ? limit ?',
            mssql: 'select top(1) "posts".* from "posts" where "votes" > ?'
        }
    });

    itSql("find", {
        run: () => Post.find(1),
        sql: {
            all: 'select "posts".* from "posts" where "posts"."id" = ? limit ?',
            mssql: 'select top(1) "posts".* from "posts" where "posts"."id" = ?'
        }
    });

    itSql("findMany", {
        run: () => Post.findMany([1, 2]),
        sql: 'select "posts".* from "posts" where "posts"."id" in (1, 2)'
    });

    itSql("find on a query with an orWhere", {
        run: () => Post.where("votes", 3).orWhere("title", "Hello").find(1),
        sql: {
            all: 'select "posts".* from "posts" where ("votes" = ? or "title" = ?) and "posts"."id" = ? limit ?',
            mssql: 'select top(1) "posts".* from "posts" where ("votes" = ? or "title" = ?) and "posts"."id" = ?'
        }
    });

    itSql("sole", {
        setup: seed,
        run: () => Post.where("title", "Hello").sole(),
        sql: {
            all: 'select "posts".* from "posts" where "title" = ? limit ?',
            mssql: 'select top(2) "posts".* from "posts" where "title" = ?'
        }
    });
});

describe("pages and chunks", () => {
    itSql("paginate", {
        setup: seed,
        run: () => Post.query().orderBy("id").paginate(2, 2),
        sql: {
            all: ['select count(*) as "aggregate" from "posts"', 'select "posts".* from "posts" order by "id" asc limit ? offset ?'],
            mssql: [
                'select count(*) as "aggregate" from "posts"',
                'select "posts".* from "posts" order by "id" asc offset ? rows fetch next ? rows only'
            ]
        }
    });

    itSql("cursorPaginate by another column", {
        setup: seed,
        run: async () => {
            const first = await Post.query().orderBy("votes").cursorPaginate(2);

            return Post.query().orderBy("votes").cursorPaginate(2, first.nextCursor());
        },
        sql: {
            all: [
                'select "posts".* from "posts" order by "votes" asc, "posts"."id" asc limit ?',
                'select "posts".* from "posts" where ("votes" > ? or ("votes" = ? and "posts"."id" > ?)) order by "votes" asc, "posts"."id" asc limit ?'
            ],
            postgres: [
                'select "posts".* from "posts" order by "votes" asc, "posts"."id" asc limit ?',
                'select "posts".* from "posts" where ("votes" > ? or "votes" is null or ("votes" = ? and "posts"."id" > ?)) order by "votes" asc, "posts"."id" asc limit ?'
            ],
            mssql: [
                'select top(3) "posts".* from "posts" order by "votes" asc, "posts"."id" asc',
                'select top(3) "posts".* from "posts" where ("votes" > ? or ("votes" = ? and "posts"."id" > ?)) order by "votes" asc, "posts"."id" asc'
            ]
        }
    });

    itSql("simplePaginate", {
        setup: seed,
        run: () => Post.query().orderBy("id").simplePaginate(2, 1),
        sql: { all: 'select "posts".* from "posts" order by "id" asc limit ?', mssql: 'select top(3) "posts".* from "posts" order by "id" asc' }
    });

    itSql("cursorPaginate", {
        setup: seed,
        run: () => Post.query().orderBy("id").cursorPaginate(2),
        sql: { all: 'select "posts".* from "posts" order by "id" asc limit ?', mssql: 'select top(3) "posts".* from "posts" order by "id" asc' }
    });

    itSql("cursorPaginate of a query with an orWhere", {
        setup: seed,
        run: async () => {
            const query = () => Post.where("votes", 3).orWhere("votes", 10).orderBy("id");
            const first = await query().cursorPaginate(1);

            return query().cursorPaginate(1, first.nextCursor());
        },
        sql: {
            all: [
                'select "posts".* from "posts" where "votes" = ? or "votes" = ? order by "id" asc limit ?',
                'select "posts".* from "posts" where ("votes" = ? or "votes" = ?) and "id" > ? order by "id" asc limit ?'
            ],
            mssql: [
                'select top(2) "posts".* from "posts" where "votes" = ? or "votes" = ? order by "id" asc',
                'select top(2) "posts".* from "posts" where ("votes" = ? or "votes" = ?) and "id" > ? order by "id" asc'
            ]
        }
    });

    itSql("chunkById of a query with an orWhere", {
        setup: seed,
        run: () =>
            Post.where("votes", 3)
                .orWhere("votes", 10)
                .chunkById(1, () => {}),
        sql: {
            all: [
                'select "posts".* from "posts" where "votes" = ? or "votes" = ? order by "posts"."id" asc limit ?',
                'select "posts".* from "posts" where ("votes" = ? or "votes" = ?) and "posts"."id" > ? order by "posts"."id" asc limit ?',
                'select "posts".* from "posts" where ("votes" = ? or "votes" = ?) and "posts"."id" > ? order by "posts"."id" asc limit ?'
            ],
            mssql: [
                'select top(1) "posts".* from "posts" where "votes" = ? or "votes" = ? order by "posts"."id" asc',
                'select top(1) "posts".* from "posts" where ("votes" = ? or "votes" = ?) and "posts"."id" > ? order by "posts"."id" asc',
                'select top(1) "posts".* from "posts" where ("votes" = ? or "votes" = ?) and "posts"."id" > ? order by "posts"."id" asc'
            ]
        }
    });

    itSql("chunkById", {
        setup: seed,
        run: () => Post.query().chunkById(2, () => {}),
        sql: {
            all: [
                'select "posts".* from "posts" order by "posts"."id" asc limit ?',
                'select "posts".* from "posts" where "posts"."id" > ? order by "posts"."id" asc limit ?'
            ],
            mssql: [
                'select top(2) "posts".* from "posts" order by "posts"."id" asc',
                'select top(2) "posts".* from "posts" where "posts"."id" > ? order by "posts"."id" asc'
            ]
        }
    });
});

describe("relation queries", () => {
    const users = 'select "users".* from "users"';

    itSql("has", {
        run: () => User.has("posts").get(),
        sql: `${users} where exists (select 1 from "posts" where "posts"."user_id" = "users"."id") and "users"."deleted_at" is null`
    });

    itSql("has with a count", {
        run: () => User.has("posts", ">=", 2).get(),
        sql: `${users} where (select count(*) from "posts" where "posts"."user_id" = "users"."id") >= ? and "users"."deleted_at" is null`
    });

    itSql("doesntHave", {
        run: () => User.doesntHave("posts").get(),
        sql: `${users} where not exists (select 1 from "posts" where "posts"."user_id" = "users"."id") and "users"."deleted_at" is null`
    });

    itSql("whereHas", {
        run: () => User.whereHas("posts", (q) => q.where("votes", ">", 5)).get(),
        sql: `${users} where exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) and "users"."deleted_at" is null`
    });

    itSql("whereDoesntHave", {
        run: () => User.whereDoesntHave("posts", (q) => q.where("votes", ">", 5)).get(),
        sql: `${users} where not exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) and "users"."deleted_at" is null`
    });

    itSql("a nested whereHas", {
        run: () => Country.whereHas("users.posts", (q) => q.where("votes", ">", 5)).get(),
        sql: 'select "countries".* from "countries" where exists (select 1 from "users" where "users"."country_id" = "countries"."id" and exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) and "users"."deleted_at" is null)'
    });

    itSql("whereHas on a belongsTo", {
        run: () => Post.whereHas("author", (q) => q.where("name", "Anna")).get(),
        sql: 'select "posts".* from "posts" where exists (select 1 from "users" where "users"."id" = "posts"."user_id" and "name" = ? and "users"."deleted_at" is null)'
    });

    itSql("whereHas on a belongsToMany", {
        run: () => User.whereHas("roles", (q) => q.where("name", "admin")).get(),
        sql: `${users} where exists (select 1 from "roles" inner join "role_user" on "role_user"."role_id" = "roles"."id" where "role_user"."user_id" = "users"."id" and "name" = ?) and "users"."deleted_at" is null`
    });

    itSql("whereHas on a self relation", {
        run: () => Employee.whereHas("manager", (q) => q.where("name", "Ann")).get(),
        sql: 'select "employees".* from "employees" where exists (select 1 from "employees" as "manager" where "manager"."id" = "employees"."manager_id" and "name" = ?)'
    });

    itSql("whereRelation", {
        run: () => User.whereRelation("posts", "title", "Hello").get(),
        sql: `${users} where exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "title" = ?) and "users"."deleted_at" is null`
    });

    itSql("whereBelongsTo", {
        setup: seed,
        run: ({ anna }) => Post.whereBelongsTo(anna).get(),
        sql: 'select "posts".* from "posts" where "posts"."user_id" = ?'
    });

    itSql("withCount", {
        run: () => User.withCount("posts").get(),
        sql: 'select "users".*, (select count(*) from "posts" where "posts"."user_id" = "users"."id") as "posts_count" from "users" where "users"."deleted_at" is null'
    });

    itSql("withCount with an alias and a closure", {
        run: () =>
            User.query()
                .withCount({ "posts as hits_count": (q) => q.where("votes", ">", 5) })
                .get(),
        sql: 'select "users".*, (select count(*) from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) as "hits_count" from "users" where "users"."deleted_at" is null'
    });

    itSql("withCount with an or form first in the closure", {
        run: () =>
            User.query()
                .withCount({ posts: (q) => q.orWhere("votes", ">", 5) })
                .get(),
        sql: 'select "users".*, (select count(*) from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) as "posts_count" from "users" where "users"."deleted_at" is null'
    });

    itSql("withSum", {
        run: () => User.query().withSum("posts", "votes").get(),
        sql: 'select "users".*, (select sum("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_sum_votes" from "users" where "users"."deleted_at" is null'
    });

    // an average onto each row is a full double everywhere, as avg() is
    itSql("withAvg", {
        run: () => User.query().withAvg("posts", "votes").get(),
        sql: {
            all: 'select "users".*, (select avg("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_avg_votes" from "users" where "users"."deleted_at" is null',
            mysql: 'select "users".*, (select avg(cast("posts"."votes" as double)) from "posts" where "posts"."user_id" = "users"."id") as "posts_avg_votes" from "users" where "users"."deleted_at" is null',
            mssql: 'select "users".*, (select avg(cast("posts"."votes" as float)) from "posts" where "posts"."user_id" = "users"."id") as "posts_avg_votes" from "users" where "users"."deleted_at" is null'
        }
    });

    itSql("withAvg of a decimal column", {
        run: () => User.query().withAvg("orders", "total").get(),
        sql: {
            all: 'select "users".*, (select avg("orders"."total") from "orders" where "orders"."user_id" = "users"."id") as "orders_avg_total" from "users" where "users"."deleted_at" is null',
            mysql: 'select "users".*, (select avg(cast("orders"."total" as double)) from "orders" where "orders"."user_id" = "users"."id") as "orders_avg_total" from "users" where "users"."deleted_at" is null',
            mssql: 'select "users".*, (select avg(cast("orders"."total" as float)) from "orders" where "orders"."user_id" = "users"."id") as "orders_avg_total" from "users" where "users"."deleted_at" is null'
        }
    });

    itSql("withExists", {
        run: () => User.query().withExists("posts").get(),
        sql: {
            all: 'select "users".*, exists (select 1 from "posts" where "posts"."user_id" = "users"."id") as "posts_exists" from "users" where "users"."deleted_at" is null',
            mssql: 'select "users".*, case when exists (select 1 from "posts" where "posts"."user_id" = "users"."id") then 1 else 0 end as "posts_exists" from "users" where "users"."deleted_at" is null'
        }
    });

    itSql("related, a hasMany", {
        setup: seed,
        run: ({ anna }) => anna.related("posts").get(),
        sql: 'select "posts".* from "posts" where "posts"."user_id" = ? and "posts"."user_id" is not null'
    });

    itSql("related, a belongsTo", {
        setup: seed,
        run: ({ hello }) => hello.related("author").first(),
        sql: {
            all: 'select "users".* from "users" where "users"."id" = ? and "users"."deleted_at" is null limit ?',
            mssql: 'select top(1) "users".* from "users" where "users"."id" = ? and "users"."deleted_at" is null'
        }
    });

    itSql("related, a belongsToMany", {
        setup: seed,
        run: ({ anna }) => anna.related("roles").get(),
        sql: 'select "roles".*, "role_user"."user_id" as "pivot_user_id", "role_user"."role_id" as "pivot_role_id", "role_user"."expires_at" as "pivot_expires_at", "role_user"."created_at" as "pivot_created_at", "role_user"."updated_at" as "pivot_updated_at" from "roles" inner join "role_user" on "role_user"."role_id" = "roles"."id" where "role_user"."user_id" = ?'
    });

    itSql("related, then count", {
        setup: seed,
        run: ({ anna }) => anna.related("posts").count(),
        sql: 'select count(*) as "aggregate" from "posts" where "posts"."user_id" = ? and "posts"."user_id" is not null'
    });
});

describe("eager loads", () => {
    const users = 'select "users".* from "users" where "users"."deleted_at" is null';

    itSql("with, a hasMany", {
        setup: seed,
        run: () => User.with("posts").get(),
        sql: ({ anna, bella }) => [users, `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id})`]
    });

    itSql("with, a belongsTo", {
        setup: seed,
        run: () => Post.with("author").get(),
        sql: ({ anna, bella }) => [
            'select "posts".* from "posts"',
            `select "users".* from "users" where "users"."id" in (${anna.id}, ${bella.id}) and "users"."deleted_at" is null`
        ]
    });

    itSql("with, a belongsToMany", {
        setup: seed,
        run: () => User.with("roles").get(),
        sql: ({ anna, bella }) => [
            users,
            `select "roles".*, "role_user"."user_id" as "pivot_user_id", "role_user"."role_id" as "pivot_role_id", "role_user"."expires_at" as "pivot_expires_at", "role_user"."created_at" as "pivot_created_at", "role_user"."updated_at" as "pivot_updated_at" from "roles" inner join "role_user" on "role_user"."role_id" = "roles"."id" where "role_user"."user_id" in (${anna.id}, ${bella.id})`
        ]
    });

    itSql("with, a hasManyThrough", {
        setup: seed,
        run: () => Country.with("posts").get(),
        sql: ({ gb, ie }) => [
            'select "countries".* from "countries"',
            `select "posts".*, "users"."country_id" as "through_country_id" from "posts" inner join "users" on "users"."id" = "posts"."user_id" where "users"."country_id" in (${gb.id}, ${ie.id}) and "users"."deleted_at" is null`
        ]
    });

    itSql("with a constraint", {
        setup: seed,
        run: () => User.with({ posts: (q) => q.where("votes", ">", 5) }).get(),
        sql: ({ anna, bella }) => [users, `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id}) and "votes" > ?`]
    });

    itSql("with a constraint that starts with an or form", {
        setup: seed,
        run: () => User.with({ posts: (q) => q.orWhere("votes", ">", 5) }).get(),
        sql: ({ anna, bella }) => [users, `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id}) and "votes" > ?`]
    });

    itSql("with a limit per parent", {
        setup: seed,
        run: () => User.with({ posts: (q) => q.latest().limit(1) }).get(),
        sql: ({ anna, bella }) => [
            users,
            `select * from (select "posts".*, row_number() over(partition by "posts"."user_id" order by "posts"."created_at" desc) as "row_in_parent" from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id})) as "ranked" where "row_in_parent" <= ? order by "row_in_parent"`
        ]
    });

    itSql("with one of many", {
        setup: seed,
        run: () => User.with("latestPost").get(),
        sql: ({ anna, bella }) => [
            users,
            `select "posts".* from "posts" inner join (select max("posts"."id") as "id" from "posts" group by "posts"."user_id") as "latestPost" on "latestPost"."id" = "posts"."id" where "posts"."user_id" in (${anna.id}, ${bella.id})`
        ]
    });

    itSql("with a morph relation", {
        setup: seed,
        run: () => Post.with("comments").get(),
        sql: ({ hello, second, third }) => [
            'select "posts".* from "posts"',
            `select "comments".* from "comments" where "comments"."commentable_id" in (${hello.id}, ${second.id}, ${third.id}) and "comments"."commentable_type" = ?`
        ]
    });

    itSql("with nested relations", {
        setup: seed,
        run: () => Country.with("users.posts").get(),
        sql: ({ gb, ie, anna, bella }) => [
            'select "countries".* from "countries"',
            `select "users".* from "users" where "users"."country_id" in (${gb.id}, ${ie.id}) and "users"."deleted_at" is null`,
            `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id})`
        ]
    });

    itSql("withWhereHas", {
        setup: seed,
        run: () =>
            User.query()
                .withWhereHas("posts", (q) => q.where("votes", ">", 5))
                .get(),
        sql: ({ anna, bella }) => [
            'select "users".* from "users" where exists (select 1 from "posts" where "posts"."user_id" = "users"."id" and "votes" > ?) and "users"."deleted_at" is null',
            `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id}) and "votes" > ?`
        ]
    });
});

/**
 * Every item an async iterator yields, in order.
 */
async function drain<T>(items: AsyncIterable<T>): Promise<T[]> {
    const out: T[] = [];

    for await (const item of items) {
        out.push(item);
    }

    return out;
}

/** Posts with two global scopes: only posts with votes, and only posts with a title. */
class ScopedPost extends Model.table("posts") {
    /**
     * Registers the two scopes.
     */
    static override booted(): void {
        this.addGlobalScope("voted", (q) => q.where("votes", ">", 0));
        this.addGlobalScope("titled", (q) => q.whereNotNull("title"));
    }
}

describe("finders and single values", () => {
    itSql("findOrNew", {
        run: () => User.findOrNew(1),
        sql: {
            all: 'select "users".* from "users" where "users"."id" = ? and "users"."deleted_at" is null limit ?',
            mssql: 'select top(1) "users".* from "users" where "users"."id" = ? and "users"."deleted_at" is null'
        }
    });

    itSql("findOr", {
        run: () => Post.findOr(1, () => null),
        sql: {
            all: 'select "posts".* from "posts" where "posts"."id" = ? limit ?',
            mssql: 'select top(1) "posts".* from "posts" where "posts"."id" = ?'
        }
    });

    itSql("firstOr", {
        run: () => Post.where("votes", ">", 5).firstOr(() => null),
        sql: {
            all: 'select "posts".* from "posts" where "votes" > ? limit ?',
            mssql: 'select top(1) "posts".* from "posts" where "votes" > ?'
        }
    });

    itSql("firstOrNew", {
        run: () => Country.firstOrNew({ code: "GB" }, { name: "United Kingdom" }),
        sql: {
            all: 'select "countries".* from "countries" where "code" = ? limit ?',
            mssql: 'select top(1) "countries".* from "countries" where "code" = ?'
        }
    });

    itSql("existsOr", {
        run: () => Post.where("votes", ">", 5).existsOr(() => false),
        sql: {
            all: 'select exists (select 1 from "posts" where "votes" > ?) as "exists"',
            mssql: 'select case when exists (select 1 from "posts" where "votes" > ?) then 1 else 0 end as "exists"'
        }
    });

    itSql("doesntExist", {
        run: () => Post.where("votes", ">", 5).doesntExist(),
        sql: {
            all: 'select exists (select 1 from "posts" where "votes" > ?) as "exists"',
            mssql: 'select case when exists (select 1 from "posts" where "votes" > ?) then 1 else 0 end as "exists"'
        }
    });

    itSql("soleValue", {
        setup: seed,
        run: () => Post.where("title", "Hello").soleValue("votes"),
        sql: {
            all: 'select "votes" from "posts" where "title" = ? limit ?',
            mssql: 'select top(2) "votes" from "posts" where "title" = ?'
        }
    });

    itSql("valueOrFail", {
        setup: seed,
        run: () => Post.where("title", "Hello").valueOrFail("votes"),
        sql: {
            all: 'select "votes" from "posts" where "title" = ? limit ?',
            mssql: 'select top(1) "votes" from "posts" where "title" = ?'
        }
    });
});

describe("averages, orders and limits per group", () => {
    itSql("average", {
        run: () => Post.query().average("votes"),
        sql: {
            all: 'select avg("votes") as "aggregate" from "posts"',
            mysql: 'select avg(cast("votes" as double)) as "aggregate" from "posts"',
            mssql: 'select avg(cast("votes" as float)) as "aggregate" from "posts"'
        }
    });

    itSql("take", {
        run: () => Post.take(2).get(),
        sql: { all: 'select "posts".* from "posts" limit ?', mssql: 'select top(2) "posts".* from "posts"' }
    });

    itSql("oldest", {
        run: () => Post.oldest().get(),
        sql: 'select "posts".* from "posts" order by "posts"."created_at" asc'
    });

    itSql("groupLimit", {
        setup: seed,
        run: () => Post.query().orderByDesc("votes").groupLimit(1, "posts.user_id").get(),
        sql: 'select * from (select "posts".*, row_number() over(partition by "posts"."user_id" order by "votes" desc) as "row_in_parent" from "posts") as "ranked" where "row_in_parent" <= ? order by "row_in_parent"'
    });

    itSql("groupLimit after an offset", {
        setup: seed,
        run: () => Post.query().orderByDesc("votes").offset(1).groupLimit(1, "posts.user_id").get(),
        sql: 'select * from (select "posts".*, row_number() over(partition by "posts"."user_id" order by "votes" desc) as "row_in_parent" from "posts") as "ranked" where "row_in_parent" <= ? and "row_in_parent" > ? order by "row_in_parent"'
    });

    itSql("limitPerGroup", {
        setup: seed,
        run: () => Post.query().orderBy("votes").limit(1).limitPerGroup("user_id").get(),
        sql: 'select * from (select "posts".*, row_number() over(partition by "user_id" order by "votes" asc) as "row_in_parent" from "posts") as "ranked" where "row_in_parent" <= ? order by "row_in_parent"'
    });
});

describe("lazy reads and pages by key", () => {
    itSql("lazy", {
        setup: seed,
        run: () => drain(Post.lazy(2)),
        sql: {
            all: [
                'select "posts".* from "posts" order by "posts"."id" asc limit ?',
                'select "posts".* from "posts" order by "posts"."id" asc limit ? offset ?'
            ],
            mssql: [
                'select top(2) "posts".* from "posts" order by "posts"."id" asc',
                'select "posts".* from "posts" order by "posts"."id" asc offset ? rows fetch next ? rows only'
            ]
        }
    });

    itSql("lazyById", {
        setup: seed,
        run: () => drain(Post.lazyById(2)),
        sql: {
            all: [
                'select "posts".* from "posts" order by "posts"."id" asc limit ?',
                'select "posts".* from "posts" where "posts"."id" > ? order by "posts"."id" asc limit ?'
            ],
            mssql: [
                'select top(2) "posts".* from "posts" order by "posts"."id" asc',
                'select top(2) "posts".* from "posts" where "posts"."id" > ? order by "posts"."id" asc'
            ]
        }
    });

    itSql("lazyByIdDesc", {
        setup: seed,
        run: () => drain(Post.query().lazyByIdDesc(2)),
        sql: {
            all: [
                'select "posts".* from "posts" order by "posts"."id" desc limit ?',
                'select "posts".* from "posts" where "posts"."id" < ? order by "posts"."id" desc limit ?'
            ],
            mssql: [
                'select top(2) "posts".* from "posts" order by "posts"."id" desc',
                'select top(2) "posts".* from "posts" where "posts"."id" < ? order by "posts"."id" desc'
            ]
        }
    });

    // the query's offset is where the first page starts, and its limit how many rows the pages hold in all
    itSql("lazy with the query's limit and offset", {
        setup: seed,
        run: () => drain(Post.query().offset(1).limit(2).lazy(1)),
        sql: {
            all: [
                'select "posts".* from "posts" order by "posts"."id" asc limit ? offset ?',
                'select "posts".* from "posts" order by "posts"."id" asc limit ? offset ?'
            ],
            mssql: [
                'select "posts".* from "posts" order by "posts"."id" asc offset ? rows fetch next ? rows only',
                'select "posts".* from "posts" order by "posts"."id" asc offset ? rows fetch next ? rows only'
            ]
        }
    });

    // paging by the key, the offset skips rows before the first page only
    itSql("lazyById with the query's limit and offset", {
        setup: seed,
        run: () => drain(Post.query().offset(1).limit(2).lazyById(1)),
        sql: {
            all: [
                'select "posts".* from "posts" order by "posts"."id" asc limit ? offset ?',
                'select "posts".* from "posts" where "posts"."id" > ? order by "posts"."id" asc limit ?'
            ],
            mssql: [
                'select "posts".* from "posts" order by "posts"."id" asc offset ? rows fetch next ? rows only',
                'select top(1) "posts".* from "posts" where "posts"."id" > ? order by "posts"."id" asc'
            ]
        }
    });

    // only the orders on the key's column go: the query's other orders come first
    itSql("forPageAfterId after another order", {
        run: () => Post.query().orderBy("votes").orderBy("id", "desc").forPageAfterId(2, 3).get(),
        sql: {
            all: 'select "posts".* from "posts" where "posts"."id" > ? order by "votes" asc, "posts"."id" asc limit ?',
            mssql: 'select top(2) "posts".* from "posts" where "posts"."id" > ? order by "votes" asc, "posts"."id" asc'
        }
    });

    itSql("forPageAfterId with a null last key", {
        run: () => Post.query().forPageAfterId(2, null).get(),
        sql: {
            all: 'select "posts".* from "posts" where "posts"."id" is not null order by "posts"."id" asc limit ?',
            mssql: 'select top(2) "posts".* from "posts" where "posts"."id" is not null order by "posts"."id" asc'
        }
    });

    itSql("forPageBeforeId with the default last key, 0", {
        run: () => Post.query().forPageBeforeId(2).get(),
        sql: {
            all: 'select "posts".* from "posts" where "posts"."id" < ? order by "posts"."id" desc limit ?',
            mssql: 'select top(2) "posts".* from "posts" where "posts"."id" < ? order by "posts"."id" desc'
        }
    });

    itSql("chunkByIdDesc", {
        setup: seed,
        run: () => Post.query().chunkByIdDesc(2, () => {}),
        sql: {
            all: [
                'select "posts".* from "posts" order by "posts"."id" desc limit ?',
                'select "posts".* from "posts" where "posts"."id" < ? order by "posts"."id" desc limit ?'
            ],
            mssql: [
                'select top(2) "posts".* from "posts" order by "posts"."id" desc',
                'select top(2) "posts".* from "posts" where "posts"."id" < ? order by "posts"."id" desc'
            ]
        }
    });

    itSql("eachById", {
        setup: seed,
        run: () => User.query().eachById(() => {}, 1),
        sql: {
            all: [
                'select "users".* from "users" where "users"."deleted_at" is null order by "users"."id" asc limit ?',
                'select "users".* from "users" where "users"."id" > ? and "users"."deleted_at" is null order by "users"."id" asc limit ?',
                'select "users".* from "users" where "users"."id" > ? and "users"."deleted_at" is null order by "users"."id" asc limit ?'
            ],
            mssql: [
                'select top(1) "users".* from "users" where "users"."deleted_at" is null order by "users"."id" asc',
                'select top(1) "users".* from "users" where "users"."id" > ? and "users"."deleted_at" is null order by "users"."id" asc',
                'select top(1) "users".* from "users" where "users"."id" > ? and "users"."deleted_at" is null order by "users"."id" asc'
            ]
        }
    });

    itSql("forPageBeforeId", {
        setup: seed,
        run: () => Post.query().forPageBeforeId(2, 3).get(),
        sql: {
            all: 'select "posts".* from "posts" where "posts"."id" < ? order by "posts"."id" desc limit ?',
            mssql: 'select top(2) "posts".* from "posts" where "posts"."id" < ? order by "posts"."id" desc'
        }
    });
});

describe("relation aggregates and the choice of eager loads", () => {
    itSql("withMin", {
        run: () => User.query().withMin("posts", "votes").get(),
        sql: 'select "users".*, (select min("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_min_votes" from "users" where "users"."deleted_at" is null'
    });

    itSql("withAggregate counting a column", {
        run: () => User.query().withAggregate("posts", "votes", "count").get(),
        sql: 'select "users".*, (select count("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_count_votes" from "users" where "users"."deleted_at" is null'
    });

    itSql("withAggregate", {
        run: () => User.query().withAggregate("posts", "votes", "max").get(),
        sql: 'select "users".*, (select max("posts"."votes") from "posts" where "posts"."user_id" = "users"."id") as "posts_max_votes" from "users" where "users"."deleted_at" is null'
    });

    itSql("withOnly", {
        setup: seed,
        run: () => User.query().with("posts", "country").withOnly("posts").get(),
        sql: ({ anna, bella }) => [
            'select "users".* from "users" where "users"."deleted_at" is null',
            `select "posts".* from "posts" where "posts"."user_id" in (${anna.id}, ${bella.id})`
        ]
    });

    itSql("without", {
        setup: seed,
        run: () => Post.query().with("author", "comments").without("comments").get(),
        sql: ({ anna, bella }) => [
            'select "posts".* from "posts"',
            `select "users".* from "users" where "users"."id" in (${anna.id}, ${bella.id}) and "users"."deleted_at" is null`
        ]
    });

    itSql("without a relation asked for with a list of columns", {
        setup: seed,
        run: () => User.query().with("posts:id,title,user_id", "country").without("posts").get(),
        sql: ({ gb, ie }) => [
            'select "users".* from "users" where "users"."deleted_at" is null',
            `select "countries".* from "countries" where "countries"."id" in (${gb.id}, ${ie.id})`
        ]
    });
});

describe("global scopes left out", () => {
    itSql("withoutGlobalScope", {
        run: () => ScopedPost.withoutGlobalScope("voted").where("title", "Hello").get(),
        sql: 'select "posts".* from "posts" where "title" = ? and "title" is not null'
    });

    itSql("withoutGlobalScopes", {
        run: () => ScopedPost.withoutGlobalScopes().where("title", "Hello").get(),
        sql: 'select "posts".* from "posts" where "title" = ?'
    });

    itSql("withoutGlobalScopes with a list", {
        run: () => ScopedPost.withoutGlobalScopes(["titled"]).get(),
        sql: 'select "posts".* from "posts" where "votes" > ?'
    });

    itSql("withoutGlobalScopesExcept", {
        run: () => ScopedPost.query().withoutGlobalScopesExcept(["titled"]).get(),
        sql: 'select "posts".* from "posts" where "title" is not null'
    });

    itSql("withoutTrashed", {
        run: () => User.withTrashed().withoutTrashed().where("votes", ">", 5).get(),
        sql: 'select "users".* from "users" where "votes" > ? and "users"."deleted_at" is null'
    });

    // withoutTrashed after withoutGlobalScopes keeps the soft-delete condition, as its own group
    itSql("withoutTrashed after withoutGlobalScopes", {
        run: () => User.withoutGlobalScopes().where("votes", ">", 5).orWhere("name", "Anna").withoutTrashed().get(),
        sql: 'select "users".* from "users" where ("votes" > ? or "name" = ?) and "users"."deleted_at" is null'
    });
});

describe("query hooks", () => {
    itSql("beforeQuery", {
        run: () =>
            Post.query()
                .beforeQuery((q) => q.where("votes", ">", 5))
                .get(),
        sql: 'select "posts".* from "posts" where "votes" > ?'
    });

    // the callbacks run for every statement the query sends, and what they add joins the query's own conditions,
    // before the soft-delete scope
    itSql("beforeQuery with an orWhere, and soft deletes", {
        run: () =>
            User.where("name", "Bella")
                .beforeQuery((q) => q.orWhere("name", "Chris"))
                .get(),
        sql: 'select "users".* from "users" where ("name" = ? or "name" = ?) and "users"."deleted_at" is null'
    });

    itSql("beforeQuery on a count", {
        run: () =>
            User.query()
                .beforeQuery((q) => q.where("votes", ">", 5))
                .count(),
        sql: 'select count(*) as "aggregate" from "users" where "votes" > ? and "users"."deleted_at" is null'
    });

    itSql("beforeQuery on exists", {
        run: () =>
            Post.query()
                .beforeQuery((q) => q.where("votes", ">", 5))
                .exists(),
        sql: {
            all: 'select exists (select 1 from "posts" where "votes" > ?) as "exists"',
            mssql: 'select case when exists (select 1 from "posts" where "votes" > ?) then 1 else 0 end as "exists"'
        }
    });

    itSql("beforeQuery on an update", {
        run: () =>
            Post.query()
                .beforeQuery((q) => q.where("votes", ">", 5))
                .update({ title: "Popular" }),
        sql: 'update "posts" set "title" = ?, "updated_at" = ? where "votes" > ?'
    });

    itSql("beforeQuery on a delete", {
        run: () =>
            Post.query()
                .beforeQuery((q) => q.where("votes", ">", 5))
                .delete(),
        sql: 'delete from "posts" where "votes" > ?'
    });

    // the attributes the query's models get are its conditions too, named with the table
    itSql("withAttributes", {
        run: () => Post.query().withAttributes({ votes: 10 }).get(),
        sql: 'select "posts".* from "posts" where "posts"."votes" = ?'
    });

    itSql("withAttributes, not as conditions", {
        run: () => Post.query().withAttributes({ votes: 10 }, false).get(),
        sql: 'select "posts".* from "posts"'
    });

    itSql("modify", {
        run: () =>
            Post.query()
                .modify((qb) => qb.where("votes", ">", 5))
                .orderBy("id")
                .get(),
        sql: 'select "posts".* from "posts" where "votes" > ? order by "id" asc'
    });

    itSql("modify after an orWhere", {
        run: () =>
            Post.where("title", "A")
                .orWhere("title", "B")
                .modify((qb) => qb.where("votes", ">", 5))
                .get(),
        sql: 'select "posts".* from "posts" where ("title" = ? or "title" = ?) and "votes" > ?'
    });
});
