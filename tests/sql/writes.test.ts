import { describe, expect, it } from "vitest";
import { Country, Post, Role, RoleUser, User } from "#tests/support/models";
import { useDatabase } from "#tests/support/db";
import { itSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * The SQL of query writes, model writes and pivot writes. Each row is the SQL you'd write by hand for that database;
 * a pending row names why folio doesn't send it yet.
 */

const now = () => new Date();

/**
 * Anna and Bella; Anna's post "Hello" (3 votes), Bella's "Low" (0); the admin and editor roles, Anna holding admin.
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 10 });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 2 });
    const hello = await Post.create({ user_id: anna.id, title: "Hello", votes: 3 });
    await Post.create({ user_id: bella.id, title: "Low", votes: 0 });
    const admin = await Role.create({ name: "admin" });
    const editor = await Role.create({ name: "editor" });
    await anna.related("roles").attach(admin.id);

    return { anna, bella, hello, admin, editor };
}

/** The touch of a post's author, the update that follows every post write. */
const touchAuthor = 'update "users" set "updated_at" = ? where "users"."id" = ?';

describe("query writes", () => {
    itSql("update", {
        run: () => Post.where("votes", "<", 5).update({ title: "low" }),
        sql: 'update "posts" set "title" = ?, "updated_at" = ? where "votes" < ?'
    });

    itSql("increment", {
        run: () => Post.where("id", 1).increment("votes"),
        sql: 'update "posts" set "votes" = "votes" + ?, "updated_at" = ? where "id" = ?'
    });

    itSql("increment with extra columns", {
        run: () => Post.where("id", 1).increment("votes", 5, { title: "Bumped" }),
        sql: 'update "posts" set "title" = ?, "votes" = "votes" + ?, "updated_at" = ? where "id" = ?'
    });

    itSql("decrement", {
        run: () => Post.where("id", 1).decrement("votes"),
        sql: 'update "posts" set "votes" = "votes" - ?, "updated_at" = ? where "id" = ?'
    });

    itSql("incrementEach", {
        run: () => Post.where("id", 1).incrementEach({ votes: 2 }),
        sql: 'update "posts" set "votes" = "votes" + ?, "updated_at" = ? where "id" = ?'
    });

    itSql("delete, soft", {
        run: () => User.where("votes", "<", 5).delete(),
        sql: 'update "users" set "deleted_at" = ?, "updated_at" = ? where "votes" < ? and "users"."deleted_at" is null'
    });

    itSql("restore", {
        run: () => User.onlyTrashed().restore(),
        sql: 'update "users" set "deleted_at" = ?, "updated_at" = ? where "users"."deleted_at" is not null'
    });

    itSql("restore after onlyTrashed, with an orWhere", {
        run: () => User.onlyTrashed().where("name", "Anna").orWhere("name", "Bella").restore(),
        sql: 'update "users" set "deleted_at" = ?, "updated_at" = ? where ("name" = ? or "name" = ?) and "users"."deleted_at" is not null'
    });

    itSql("forceDelete", {
        run: () => User.where("votes", "<", 0).forceDelete(),
        sql: 'delete from "users" where "votes" < ?'
    });

    itSql("forceDelete after onlyTrashed, with an orWhere", {
        run: () => User.onlyTrashed().where("name", "Anna").orWhere("name", "Bella").forceDelete(),
        sql: 'delete from "users" where ("name" = ? or "name" = ?) and "users"."deleted_at" is not null'
    });

    itSql("forceDelete after withTrashed then withoutTrashed", {
        run: () => User.withTrashed().where("country_id", 4).withoutTrashed().forceDelete(),
        sql: 'delete from "users" where "country_id" = ? and "users"."deleted_at" is null'
    });

    itSql("restore after withTrashed then withoutTrashed", {
        run: () => User.withTrashed().where("country_id", 4).withoutTrashed().restore(),
        sql: 'update "users" set "deleted_at" = ?, "updated_at" = ? where "country_id" = ? and "users"."deleted_at" is null'
    });

    itSql("delete, soft, after withTrashed, with an orWhere", {
        run: () => User.withTrashed().where("name", "Anna").orWhere("name", "Bella").delete(),
        sql: 'update "users" set "deleted_at" = ?, "updated_at" = ? where ("name" = ? or "name" = ?) and "users"."deleted_at" is null'
    });

    itSql("delete, hard", {
        run: () => Post.where("votes", 999).delete(),
        sql: 'delete from "posts" where "votes" = ?'
    });

    itSql("delete through a join", {
        run: () => Post.query().join("users", "users.id", "=", "posts.user_id").where("users.name", "Nobody").delete(),
        sql: {
            all: 'delete from "posts" where "posts"."id" in (select "posts"."id" from "posts" inner join "users" on "users"."id" = "posts"."user_id" where "users"."name" = ?)',
            mysql: 'delete from "posts" using "posts" inner join "users" on "users"."id" = "posts"."user_id" where "users"."name" = ?'
        }
    });

    itSql("update through a join", {
        run: () => Post.query().join("users", "users.id", "=", "posts.user_id").where("users.name", "Nobody").update({ title: "x" }),
        sql: {
            all: 'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" in (select "posts"."id" from "posts" inner join "users" on "users"."id" = "posts"."user_id" where "users"."name" = ?)',
            mysql: 'update "posts" inner join "users" on "users"."id" = "posts"."user_id" set "posts"."title" = ?, "posts"."updated_at" = ? where "users"."name" = ?'
        }
    });

    itSql("update of the rows an order and a limit pick", {
        run: () => Post.query().orderByDesc("votes").limit(2).update({ title: "top" }),
        sql: {
            all: 'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" in (select "posts"."id" from "posts" order by "votes" desc limit ?)',
            mysql: 'update "posts" set "title" = ?, "updated_at" = ? order by "votes" desc limit ?',
            mssql: 'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" in (select top(2) "posts"."id" from "posts" order by "votes" desc)'
        }
    });

    itSql("update of the rows a limit picks, the query holding an orWhere", {
        run: () => Post.where("votes", 1).orWhere("votes", 2).orderBy("id").limit(1).update({ title: "top" }),
        sql: {
            all: 'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" in (select "posts"."id" from "posts" where "votes" = ? or "votes" = ? order by "id" asc limit ?)',
            postgres:
                'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" in (select "posts"."id" from "posts" where "votes" = ? or "votes" = ? order by "id" asc limit ?) and ("votes" = ? or "votes" = ?)',
            mysql: 'update "posts" set "title" = ?, "updated_at" = ? where "votes" = ? or "votes" = ? order by "id" asc limit ?',
            mssql: 'update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" in (select top(1) "posts"."id" from "posts" where "votes" = ? or "votes" = ? order by "id" asc)'
        }
    });

    itSql("update through an aliased query", {
        run: () =>
            User.query()
                .as("u")
                .where("u.votes" as never, ">=", 5 as never)
                .update({ status: "inactive" }),
        sql: {
            all: 'update "users" set "status" = ?, "updated_at" = ? where "users"."id" in (select "u"."id" from "users" as "u" where "u"."votes" >= ? and "u"."deleted_at" is null)',
            postgres:
                'update "users" as "u" set "status" = ?, "updated_at" = ? where "u"."id" in (select "u"."id" from "users" as "u" where "u"."votes" >= ? and "u"."deleted_at" is null) and "u"."votes" >= ? and "u"."deleted_at" is null',
            mysql: 'update "users" set "status" = ?, "updated_at" = ? where "users"."id" in (select "write_keys"."id" from (select "u"."id" as "id" from "users" as "u" where "u"."votes" >= ? and "u"."deleted_at" is null) as "write_keys")'
        }
    });

    itSql("delete of the rows a page picks", {
        run: () => Post.query().orderBy("id").offset(1).limit(1).delete(),
        sql: {
            all: 'delete from "posts" where "posts"."id" in (select "posts"."id" from "posts" order by "id" asc limit ? offset ?)',
            mysql: 'delete from "posts" where "posts"."id" in (select "write_keys"."id" from (select "posts"."id" as "id" from "posts" order by "id" asc limit ? offset ?) as "write_keys")',
            mssql: 'delete from "posts" where "posts"."id" in (select "posts"."id" from "posts" order by "id" asc offset ? rows fetch next ? rows only)'
        }
    });

    itSql("an ordered increment", {
        run: () => Post.query().orderByDesc("votes").increment("votes"),
        sql: {
            all: 'update "posts" set "votes" = "votes" + ?, "updated_at" = ?',
            mysql: 'update "posts" set "votes" = "votes" + ?, "updated_at" = ? order by "votes" desc'
        }
    });

    itSql("update filtered by a subquery of the same table", {
        run: () => User.whereIn("id", User.query().select("id").where("votes", "<", 5)).update({ status: "low" }),
        sql: {
            all: 'update "users" set "status" = ?, "updated_at" = ? where "id" in (select "id" from "users" where "votes" < ? and "users"."deleted_at" is null) and "users"."deleted_at" is null',
            mysql: 'update "users" set "status" = ?, "updated_at" = ? where "users"."id" in (select "write_keys"."id" from (select "users"."id" as "id" from "users" where "id" in (select "id" from "users" where "votes" < ? and "users"."deleted_at" is null) and "users"."deleted_at" is null) as "write_keys")'
        }
    });

    itSql("insert", {
        setup: seed,
        run: ({ anna }) => Post.insert({ user_id: anna.id, title: "New", votes: 1, created_at: now(), updated_at: now() }),
        sql: 'insert into "posts" ("user_id", "title", "votes", "created_at", "updated_at") values (?, ?, ?, ?, ?)'
    });

    itSql("insert of many rows", {
        setup: seed,
        run: ({ anna }) =>
            Post.insert([
                { user_id: anna.id, title: "N1", votes: 1, created_at: now(), updated_at: now() },
                { user_id: anna.id, title: "N2", votes: 2, created_at: now(), updated_at: now() }
            ]),
        sql: 'insert into "posts" ("user_id", "title", "votes", "created_at", "updated_at") values (?, ?, ?, ?, ?), (?, ?, ?, ?, ?)'
    });

    itSql("insertGetId", {
        setup: seed,
        run: ({ anna }) => Post.query().insertGetId({ user_id: anna.id, title: "Id", votes: 1, created_at: now(), updated_at: now() }),
        sql: {
            all: 'insert into "posts" ("user_id", "title", "votes", "created_at", "updated_at") values (?, ?, ?, ?, ?) returning "id"',
            mysql: 'insert into "posts" ("user_id", "title", "votes", "created_at", "updated_at") values (?, ?, ?, ?, ?)',
            mssql: 'insert into "posts" ("user_id", "title", "votes", "created_at", "updated_at") output "inserted"."id" values (?, ?, ?, ?, ?)'
        }
    });

    // MySQL's `insert ignore` would turn other errors into warnings too, so MySQL sends a plain insert for one row and
    // reads a duplicate-key error as the row skipped (its connection counts a found row as changed, so the update form
    // can't tell them apart for one row), as SQL Server does
    itSql("insertOrIgnore", {
        setup: seed,
        run: () => User.query().insertOrIgnore([{ name: "Anna", email: "anna@example.com", created_at: now(), updated_at: now() }]),
        sql: {
            all: 'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?) on conflict do nothing',
            mysql: 'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?)',
            mssql: 'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?)'
        }
    });

    // several rows on MySQL: duplicates update nothing, by a column the rows give that isn't the numbered key (setting
    // that to itself fails for a row the same statement numbered, and a pivot table has none)
    itSql("insertOrIgnore, several rows", {
        setup: seed,
        run: () =>
            User.query().insertOrIgnore([
                { name: "Anna", email: "anna@example.com", created_at: now(), updated_at: now() },
                { name: "Dave", email: "dave@example.com", created_at: now(), updated_at: now() }
            ]),
        sql: {
            all: 'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?), (?, ?, ?, ?) on conflict do nothing',
            mysql: 'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?), (?, ?, ?, ?) on duplicate key update "name" = "users"."name"',
            // Anna's email is taken: the insert of both fails, so each row goes in on its own
            mssql: [
                'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?), (?, ?, ?, ?)',
                'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?)',
                'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?)'
            ]
        }
    });

    itSql("insertOrIgnore, several rows of a pivot table with no key of its own", {
        setup: seed,
        run: ({ anna, admin, editor }) =>
            RoleUser.query().insertOrIgnore([
                { user_id: anna.id, role_id: admin.id },
                { user_id: anna.id, role_id: editor.id }
            ] as never),
        sql: {
            all: 'insert into "role_user" ("user_id", "role_id") values (?, ?), (?, ?) on conflict do nothing',
            mysql: 'insert into "role_user" ("user_id", "role_id") values (?, ?), (?, ?) on duplicate key update "user_id" = "role_user"."user_id"',
            mssql: [
                'insert into "role_user" ("user_id", "role_id") values (?, ?), (?, ?)',
                'insert into "role_user" ("user_id", "role_id") values (?, ?)',
                'insert into "role_user" ("user_id", "role_id") values (?, ?)'
            ]
        }
    });

    itSql("insertUsing", {
        run: () =>
            Post.query().insertUsing(
                ["user_id", "title", "votes", "created_at", "updated_at"],
                User.query().select("id", "name", "votes", "created_at", "updated_at")
            ),
        sql: 'insert into "posts" ("user_id", "title", "votes", "created_at", "updated_at") select "id", "name", "votes", "created_at", "updated_at" from "users" where "users"."deleted_at" is null'
    });

    itSql("upsert", {
        setup: seed,
        run: () =>
            User.upsert(
                [
                    { name: "Anna Smith", email: "anna@example.com" },
                    { name: "Chris", email: "chris@example.com" }
                ],
                "email",
                ["name"]
            ),
        sql: {
            all: 'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?), (?, ?, ?, ?) on conflict ("email") do update set "name" = "excluded"."name", "updated_at" = "excluded"."updated_at"',
            mysql: 'insert into "users" ("name", "email", "created_at", "updated_at") values (?, ?, ?, ?), (?, ?, ?, ?) as "new" on duplicate key update "name" = "new"."name", "updated_at" = "new"."updated_at"',
            mssql: 'merge into "users" with (holdlock) as "t" using (values (?, ?, ?, ?), (?, ?, ?, ?)) as "s" ("name", "email", "created_at", "updated_at") on "t"."email" = "s"."email" when matched then update set "t"."name" = "s"."name", "t"."updated_at" = "s"."updated_at" when not matched then insert ("name", "email", "created_at", "updated_at") values ("s"."name", "s"."email", "s"."created_at", "s"."updated_at");'
        }
    });

    itSql("updateOrInsert", {
        run: () => Country.query().updateOrInsert({ code: "FR" }, { name: "France" }),
        sql: {
            all: ['select exists (select 1 from "countries" where "code" = ?) as "exists"', 'insert into "countries" ("code", "name") values (?, ?)'],
            mssql: [
                'select case when exists (select 1 from "countries" where "code" = ?) then 1 else 0 end as "exists"',
                'insert into "countries" ("code", "name") values (?, ?)'
            ]
        }
    });

    it("a grouped delete is refused before any SQL is sent", async () => {
        const { result, statements } = await sqlOf(() =>
            Post.query()
                .groupBy("user_id")
                .delete()
                .then(
                    () => "ran",
                    (error: Error) => error.message
                )
        );

        expect(result).toMatch(/can't update or delete/);
        expect(statements).toEqual([]);
    });
});

describe("model writes", () => {
    const insertPost = {
        all: 'insert into "posts" ("user_id", "title", "votes", "updated_at", "created_at") values (?, ?, ?, ?, ?) returning *',
        mysql: 'insert into "posts" ("user_id", "title", "votes", "updated_at", "created_at") values (?, ?, ?, ?, ?)',
        mssql: 'insert into "posts" ("user_id", "title", "votes", "updated_at", "created_at") output "inserted".* values (?, ?, ?, ?, ?)'
    } as const;

    itSql("create", {
        setup: seed,
        run: ({ anna }) => Post.create({ user_id: anna.id, title: "Made", votes: 1 }),
        sql: {
            all: [insertPost.all, touchAuthor],
            mysql: [insertPost.mysql, touchAuthor],
            mssql: [insertPost.mssql, touchAuthor]
        }
    });

    itSql("save after a change", {
        setup: seed,
        run: async ({ hello }) => {
            hello.title = "Renamed";
            await hello.save();
        },
        sql: ['update "posts" set "title" = ?, "updated_at" = ? where "posts"."id" = ?', touchAuthor]
    });

    itSql("increment on a model", {
        setup: seed,
        run: ({ hello }) => hello.increment("votes"),
        sql: 'update "posts" set "votes" = "votes" + ?, "updated_at" = ? where "posts"."id" = ?'
    });

    itSql("delete a model, soft", {
        setup: seed,
        run: ({ bella }) => bella.delete(),
        sql: 'update "users" set "deleted_at" = ?, "updated_at" = ? where "users"."id" = ?'
    });

    itSql("forceDelete a model", {
        setup: seed,
        run: ({ bella }) => bella.forceDelete(),
        sql: 'delete from "users" where "users"."id" = ?'
    });

    itSql("touch, and the parent it touches", {
        setup: async () => {
            const state = await seed();
            await Post.where("id", state.hello.id).update({ updated_at: new Date("2020-01-01T00:00:00Z") });

            return { hello: await Post.findOrFail(state.hello.id) };
        },
        run: ({ hello }) => hello.touch(),
        sql: ['update "posts" set "updated_at" = ? where "posts"."id" = ?', touchAuthor]
    });

    itSql("firstOrCreate, found", {
        setup: () => Country.create({ name: "United Kingdom", code: "GB" }),
        run: () => Country.firstOrCreate({ code: "GB" }, { name: "UK" }),
        sql: {
            all: 'select "countries".* from "countries" where "code" = ? limit ?',
            mssql: 'select top(1) "countries".* from "countries" where "code" = ?'
        }
    });

    itSql("firstOrCreate, not found", {
        run: () => Country.firstOrCreate({ code: "DE" }, { name: "Germany" }),
        sql: {
            all: [
                'select "countries".* from "countries" where "code" = ? limit ?',
                'insert into "countries" ("code", "name") values (?, ?) returning *'
            ],
            mysql: ['select "countries".* from "countries" where "code" = ? limit ?', 'insert into "countries" ("code", "name") values (?, ?)'],
            mssql: [
                'select top(1) "countries".* from "countries" where "code" = ?',
                'insert into "countries" ("code", "name") output "inserted".* values (?, ?)'
            ]
        }
    });

    itSql("updateOrCreate, found", {
        setup: () => Country.create({ name: "United Kingdom", code: "GB" }),
        run: () => Country.updateOrCreate({ code: "GB" }, { name: "Great Britain" }),
        sql: {
            all: ['select "countries".* from "countries" where "code" = ? limit ?', 'update "countries" set "name" = ? where "countries"."id" = ?'],
            mssql: ['select top(1) "countries".* from "countries" where "code" = ?', 'update "countries" set "name" = ? where "countries"."id" = ?']
        }
    });

    itSql("create through a relation", {
        setup: seed,
        run: ({ anna }) => anna.related("posts").create({ title: "Mine", votes: 1 }),
        sql: {
            all: [insertPost.all, touchAuthor],
            mysql: [insertPost.mysql, touchAuthor],
            mssql: [insertPost.mssql, touchAuthor]
        }
    });
});

describe("pivot writes", () => {
    const insertPivot = 'insert into "role_user" ("user_id", "role_id", "created_at", "updated_at") values (?, ?, ?, ?)';

    itSql("attach", {
        setup: seed,
        run: ({ anna, editor }) => anna.related("roles").attach(editor.id),
        sql: insertPivot
    });

    itSql("sync", {
        setup: seed,
        run: ({ anna, editor }) => anna.related("roles").sync([editor.id]),
        sql: ['select "role_id" from "role_user" where "user_id" = ?', 'delete from "role_user" where "user_id" = ? and "role_id" = ?', insertPivot]
    });

    itSql("detach one", {
        setup: seed,
        run: ({ anna, admin }) => anna.related("roles").detach(admin.id),
        sql: 'delete from "role_user" where "user_id" = ? and "role_id" = ?'
    });

    itSql("detach all", {
        setup: seed,
        run: ({ anna }) => anna.related("roles").detach(),
        sql: 'delete from "role_user" where "user_id" = ?'
    });
});

describe("query writes of several columns", () => {
    itSql("incrementEach of two columns", {
        run: () => User.where("id", 1).incrementEach({ votes: 2, balance: "1.25" }),
        sql: {
            all: 'update "users" set "votes" = "votes" + ?, "balance" = "balance" + ?, "updated_at" = ? where "id" = ? and "users"."deleted_at" is null',
            mysql: 'update "users" set "votes" = "votes" + ?, "balance" = "balance" + cast(? as decimal(65, 30)), "updated_at" = ? where "id" = ? and "users"."deleted_at" is null'
        }
    });

    itSql("incrementEach with extra columns", {
        run: () => Post.where("id", 1).incrementEach({ votes: 2 }, { title: "Bumped" }),
        sql: 'update "posts" set "title" = ?, "votes" = "votes" + ?, "updated_at" = ? where "id" = ?'
    });

    itSql("decrementEach", {
        run: () => User.where("id", 1).decrementEach({ votes: 1, balance: "0.25" }),
        sql: {
            all: 'update "users" set "votes" = "votes" - ?, "balance" = "balance" - ?, "updated_at" = ? where "id" = ? and "users"."deleted_at" is null',
            mysql: 'update "users" set "votes" = "votes" - ?, "balance" = "balance" - cast(? as decimal(65, 30)), "updated_at" = ? where "id" = ? and "users"."deleted_at" is null'
        }
    });
});

describe("model writes that find or restore first, and quiet ones", () => {
    const findAnna = {
        all: 'select "users".* from "users" where "email" = ? and "users"."deleted_at" is null limit ?',
        mssql: 'select top(1) "users".* from "users" where "email" = ? and "users"."deleted_at" is null'
    } as const;

    const insertUser = (columns: string, values: string) => ({
        all: `insert into "users" (${columns}) values (${values}) returning *`,
        mysql: `insert into "users" (${columns}) values (${values})`,
        mssql: `insert into "users" (${columns}) output "inserted".* values (${values})`
    });

    itSql("incrementOrCreate, found", {
        setup: seed,
        run: () => User.incrementOrCreate({ email: "anna@example.com" }, "votes"),
        sql: {
            all: [findAnna.all, 'update "users" set "votes" = "votes" + ?, "updated_at" = ? where "users"."id" = ?'],
            mssql: [findAnna.mssql, 'update "users" set "votes" = "votes" + ?, "updated_at" = ? where "users"."id" = ?']
        }
    });

    itSql("incrementOrCreate, not found", {
        setup: seed,
        run: () => User.incrementOrCreate({ email: "chris@example.com" }, "votes", 1, 1, { name: "Chris" }),
        sql: () => {
            const insert = insertUser('"email", "votes", "name", "updated_at", "created_at"', "?, ?, ?, ?, ?");

            return { all: [findAnna.all, insert.all], mysql: [findAnna.all, insert.mysql], mssql: [findAnna.mssql, insert.mssql] };
        }
    });

    itSql("createOrRestore, trashed", {
        setup: async () => {
            const state = await seed();
            await state.bella.delete();

            return state;
        },
        run: () => User.createOrRestore({ email: "bella@example.com" }, { name: "Bella" }),
        sql: () => {
            const insert = insertUser('"email", "name", "updated_at", "created_at"', "?, ?, ?, ?");
            const find = {
                all: 'select "users".* from "users" where "email" = ? limit ?',
                mssql: 'select top(1) "users".* from "users" where "email" = ?'
            };
            const restore = 'update "users" set "deleted_at" = ?, "updated_at" = ? where "users"."id" = ?';

            return { all: [insert.all, find.all, restore], mysql: [insert.mysql, find.all, restore], mssql: [insert.mssql, find.mssql, restore] };
        }
    });

    itSql("createQuietly", {
        setup: seed,
        run: ({ anna }) => Post.createQuietly({ user_id: anna.id, title: "Quiet", votes: 1 }),
        sql: {
            all: ['insert into "posts" ("user_id", "title", "votes", "updated_at", "created_at") values (?, ?, ?, ?, ?) returning *', touchAuthor],
            mysql: ['insert into "posts" ("user_id", "title", "votes", "updated_at", "created_at") values (?, ?, ?, ?, ?)', touchAuthor],
            mssql: [
                'insert into "posts" ("user_id", "title", "votes", "updated_at", "created_at") output "inserted".* values (?, ?, ?, ?, ?)',
                touchAuthor
            ]
        }
    });

    itSql("forceCreateQuietly", {
        run: () => User.forceCreateQuietly({ name: "Chris", email: "chris@example.com", deleted_at: new Date("2020-01-01T00:00:00Z") }),
        sql: insertUser('"name", "email", "deleted_at", "updated_at", "created_at"', "?, ?, ?, ?, ?")
    });
});
