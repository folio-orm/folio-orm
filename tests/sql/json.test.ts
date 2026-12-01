import { describe, expect, it } from "vitest";
import type { DialectName } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { User } from "#tests/support/models";
import { itSql } from "#tests/support/sql";

useDatabase();

/*
 * The SQL of the JSON methods, and the rows each returns, which must be the same on every database, with MySQL's own
 * JSON functions as the reference.
 */

const users = 'select "users".* from "users"';
const all = () => User.query().withTrashed();

describe("JSON SQL", () => {
    itSql("where on a JSON path", {
        run: () => all().where("settings->theme", "dark").get(),
        sql: {
            postgres: `${users} where "settings"->>'theme' = ?`,
            mysql: `${users} where json_unquote(json_extract("settings", '$."theme"')) = ?`,
            mssql: `${users} where json_value("settings", '$."theme"') = ?`,
            sqlite: `${users} where json_extract("settings", '$."theme"') = ?`
        }
    });

    itSql("where on a nested JSON path", {
        run: () =>
            all()
                .where("settings->notify->email" as never, true as never)
                .get(),
        sql: {
            postgres: `${users} where ("settings"->'notify'->'email')::jsonb = ?::jsonb`,
            mysql: `${users} where json_extract("settings", '$."notify"."email"') = cast(? as json)`,
            mssql: `${users} where json_value("settings", '$."notify"."email"') = ?`,
            sqlite: `${users} where json_extract("settings", '$."notify"."email"') = ?`
        }
    });

    itSql("where on an array element", {
        run: () => all().where("settings->languages[1]", "fr").get(),
        sql: {
            postgres: `${users} where "settings"->'languages'->>1 = ?`,
            mysql: `${users} where json_unquote(json_extract("settings", '$."languages"[1]')) = ?`,
            mssql: `${users} where json_value("settings", '$."languages"[1]') = ?`,
            sqlite: `${users} where json_extract("settings", '$."languages"[1]') = ?`
        }
    });

    itSql("select a JSON path", {
        run: () =>
            all()
                .select("settings->theme as theme" as never)
                .plain()
                .get(),
        sql: {
            postgres: `select "settings"->>'theme' as "theme" from "users"`,
            mysql: `select json_unquote(json_extract("settings", '$."theme"')) as "theme" from "users"`,
            mssql: `select json_value("settings", '$."theme"') as "theme" from "users"`,
            sqlite: `select json_extract("settings", '$."theme"') as "theme" from "users"`
        }
    });

    itSql("orderBy a JSON path", {
        run: () => all().orderBy("settings->theme").get(),
        sql: {
            postgres: `${users} order by ("settings"->'theme')::jsonb asc`,
            mysql: `${users} order by json_extract("settings", '$."theme"') asc`,
            mssql: `${users} order by json_value("settings", '$."theme"') asc`,
            sqlite: `${users} order by json_extract("settings", '$."theme"') asc`
        }
    });

    itSql("where on a JSON path with a number", {
        run: () => all().where("settings->score", ">", 5).get(),
        sql: {
            postgres: `${users} where ("settings"->'score')::jsonb > ?::jsonb`,
            mysql: `${users} where json_unquote(json_extract("settings", '$."score"')) > ?`,
            mssql: `${users} where try_convert(float, json_value("settings", '$."score"')) > ?`,
            sqlite: `${users} where cast(json_extract("settings", '$."score"') as real) > ?`
        }
    });

    itSql("where on a JSON path with a boolean", {
        run: () => all().where("settings->notify", true).get(),
        sql: {
            postgres: `${users} where ("settings"->'notify')::jsonb = ?::jsonb`,
            mysql: `${users} where json_extract("settings", '$."notify"') = cast(? as json)`,
            mssql: `${users} where json_value("settings", '$."notify"') = ?`,
            sqlite: `${users} where json_extract("settings", '$."notify"') = ?`
        }
    });

    const containsEn = {
        mssql: `(exists (select 1 from openjson("settings", '$."languages"') as "a" where "a".[type] = 1 and "a".[value] = ?) or exists (select 1 from openjson("settings") as "a" where "a".[key] = 'languages' and "a".[type] = 1 and "a".[value] = ?))`
    };

    itSql("whereJsonContains", {
        run: () => all().whereJsonContains("settings->languages", "en").get(),
        sql: {
            postgres: `${users} where ("settings"->'languages')::jsonb @> ?::jsonb`,
            mysql: `${users} where json_contains("settings", ?, '$."languages"')`,
            mssql: `${users} where ${containsEn.mssql}`,
            sqlite: `${users} where exists (select 1 from json_each("settings", '$."languages"') where "value" is ?)`
        }
    });

    itSql("whereJsonDoesntContain", {
        run: () => all().whereJsonDoesntContain("settings->languages", "en").get(),
        sql: {
            postgres: `${users} where not ("settings"->'languages')::jsonb @> ?::jsonb`,
            mysql: `${users} where not json_contains("settings", ?, '$."languages"')`,
            mssql: `${users} where exists (select 1 from openjson("settings") where [key] = 'languages') and not ${containsEn.mssql}`,
            sqlite: `${users} where json_type("settings", '$."languages"') is not null and not exists (select 1 from json_each("settings", '$."languages"') where "value" is ?)`
        }
    });

    itSql("whereJsonContains with an object", {
        run: () =>
            all()
                .whereJsonContains("settings", { theme: "dark" })
                .get()
                .catch((error: Error) => (error.message.includes("containment") ? undefined : Promise.reject(error))),
        sql: {
            postgres: `${users} where "settings"::jsonb @> ?::jsonb`,
            mysql: `${users} where json_contains("settings", ?)`,
            mssql: [],
            sqlite: []
        }
    });

    itSql("whereJsonContainsKey", {
        run: () => all().whereJsonContainsKey("settings->theme").get(),
        sql: {
            postgres: `${users} where "settings"->'theme' is not null`,
            mysql: `${users} where ifnull(json_contains_path("settings", 'one', '$."theme"'), 0)`,
            mssql: `${users} where exists (select 1 from openjson("settings") where [key] = 'theme')`,
            sqlite: `${users} where json_type("settings", '$."theme"') is not null`
        }
    });

    itSql("whereJsonDoesntContainKey", {
        run: () => all().whereJsonDoesntContainKey("settings->theme").get(),
        sql: {
            postgres: `${users} where "settings"->'theme' is null`,
            mysql: `${users} where not ifnull(json_contains_path("settings", 'one', '$."theme"'), 0)`,
            mssql: `${users} where not exists (select 1 from openjson("settings") where [key] = 'theme')`,
            sqlite: `${users} where json_type("settings", '$."theme"') is null`
        }
    });

    itSql("whereJsonLength", {
        run: () => all().whereJsonLength("settings->languages", 2).get(),
        sql: {
            postgres: `${users} where jsonb_path_query_first("settings"::jsonb, '$."languages".size()')::int = ?`,
            mysql: `${users} where json_length("settings", '$."languages"') = ?`,
            mssql: `${users} where (select case when [type] in (4, 5) then (select count(*) from openjson("settings", '$."languages"')) else 1 end from openjson("settings") where [key] = 'languages') = ?`,
            sqlite: `${users} where case when json_type("settings", '$."languages"') is not null then (select count(*) from json_each("settings", '$."languages"')) end = ?`
        }
    });

    const overlaps = {
        postgres: `exists (select 1 from jsonb_array_elements(jsonb_path_query_array("settings"::jsonb, '$."languages"[*]')) as "e" where "e" in (select jsonb_array_elements(?::jsonb)))`,
        mssql: `(exists (select 1 from openjson("settings", '$."languages"') as "a" where exists (select 1 from openjson(?) as "b" where "b".[value] = "a".[value] and "b".[type] = "a".[type])) or exists (select 1 from openjson("settings") as "a" where "a".[key] = 'languages' and exists (select 1 from openjson(?) as "b" where "b".[value] = "a".[value] and "b".[type] = "a".[type])))`,
        sqlite: `exists (select 1 from json_each("settings", '$."languages"') as "a", json_each(?) as "b" where "a"."value" = "b"."value" and "a"."type" = "b"."type")`
    };

    itSql("whereJsonOverlaps", {
        run: () => all().whereJsonOverlaps("settings->languages", ["en", "de"]).get(),
        sql: {
            postgres: `${users} where ${overlaps.postgres}`,
            mysql: `${users} where json_overlaps(json_extract("settings", '$."languages"'), cast(? as json))`,
            mssql: `${users} where ${overlaps.mssql}`,
            sqlite: `${users} where ${overlaps.sqlite}`
        }
    });

    itSql("whereJsonDoesntOverlap", {
        run: () => all().whereJsonDoesntOverlap("settings->languages", ["en", "de"]).get(),
        sql: {
            postgres: `${users} where "settings"->'languages' is not null and not ${overlaps.postgres}`,
            mysql: `${users} where not json_overlaps(json_extract("settings", '$."languages"'), cast(? as json))`,
            mssql: `${users} where exists (select 1 from openjson("settings") where [key] = 'languages') and not ${overlaps.mssql}`,
            sqlite: `${users} where json_type("settings", '$."languages"') is not null and not ${overlaps.sqlite}`
        }
    });

    itSql("update a JSON key", {
        run: () => all().where("id", 1).update({ "settings->theme": "dark" }),
        sql: {
            postgres: `update "users" set "settings" = jsonb_set(coalesce("settings"::jsonb, '{}'), '{"theme"}', ?::jsonb), "updated_at" = ? where "id" = ?`,
            mysql: `update "users" set "settings" = json_set(coalesce("settings", json_object()), '$."theme"', cast(? as json)), "updated_at" = ? where "id" = ?`,
            mssql: `update "users" set "settings" = json_modify(coalesce("settings", '{}'), '$."theme"', ?), "updated_at" = ? where "id" = ?`,
            sqlite: `update "users" set "settings" = json_set(coalesce("settings", '{}'), '$."theme"', json(?)), "updated_at" = ? where "id" = ?`
        }
    });

    itSql("a model's increment with a JSON key beside it (#246)", {
        setup: async () => ({ anna: await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "light" } as never }) }),
        run: ({ anna }) => anna.increment("votes", 1, { "settings->theme": "dark" }),
        sql: {
            postgres: `update "users" set "settings" = jsonb_set(coalesce("settings"::jsonb, '{}'), '{"theme"}', ?::jsonb), "votes" = "votes" + ?, "updated_at" = ? where "users"."id" = ?`,
            mysql: `update "users" set "settings" = json_set(coalesce("settings", json_object()), '$."theme"', cast(? as json)), "votes" = "votes" + ?, "updated_at" = ? where "users"."id" = ?`,
            mssql: `update "users" set "settings" = json_modify(coalesce("settings", '{}'), '$."theme"', ?), "votes" = "votes" + ?, "updated_at" = ? where "users"."id" = ?`,
            sqlite: `update "users" set "settings" = json_set(coalesce("settings", '{}'), '$."theme"', json(?)), "votes" = "votes" + ?, "updated_at" = ? where "users"."id" = ?`
        }
    });
});

describe("JSON rows match on every database", () => {
    /**
     * Six documents: Anna (languages en and fr, theme dark), Bella (languages de), Chris (no settings), Dave (theme
     * only), Eve (languages 1 and "2"), Frank (languages, the single value "en").
     */
    async function seed() {
        await User.create({ name: "Anna", email: "a@example.com", settings: { languages: ["en", "fr"], theme: "dark" } });
        await User.create({ name: "Bella", email: "b@example.com", settings: { languages: ["de"] } });
        await User.create({ name: "Chris", email: "c@example.com", settings: null });
        await User.create({ name: "Dave", email: "d@example.com", settings: { theme: "light" } });
        await User.create({ name: "Eve", email: "e@example.com", settings: { languages: [1, "2"] } });
        await User.create({ name: "Frank", email: "f@example.com", settings: { languages: "en" } });
    }

    /** The names a query returns, in order. */
    const names = async (query: ReturnType<typeof all>) => (await query.orderBy("name").pluck("name")).all();

    const cases: [string, () => ReturnType<typeof all>, string[]][] = [
        ["whereJsonContains", () => all().whereJsonContains("settings->languages", "en"), ["Anna", "Frank"]],
        ["whereJsonDoesntContain", () => all().whereJsonDoesntContain("settings->languages", "en"), ["Bella", "Eve"]],
        ["whereJsonContains, a number", () => all().whereJsonContains("settings->languages", 1), ["Eve"]],
        ["whereJsonContains, a number written as text", () => all().whereJsonContains("settings->languages", "1"), []],
        ["whereJsonContains, two values", () => all().whereJsonContains("settings->languages", ["en", "fr"]), ["Anna"]],
        ["whereJsonDoesntContain, two values", () => all().whereJsonDoesntContain("settings->languages", ["en", "fr"]), ["Bella", "Eve", "Frank"]],
        ["whereJsonContainsKey", () => all().whereJsonContainsKey("settings->theme"), ["Anna", "Dave"]],
        ["whereJsonDoesntContainKey", () => all().whereJsonDoesntContainKey("settings->theme"), ["Bella", "Chris", "Eve", "Frank"]],
        ["whereJsonOverlaps", () => all().whereJsonOverlaps("settings->languages", ["en", "de"]), ["Anna", "Bella", "Frank"]],
        ["whereJsonDoesntOverlap", () => all().whereJsonDoesntOverlap("settings->languages", ["en", "de"]), ["Eve"]],
        ["whereJsonLength", () => all().whereJsonLength("settings->languages", 2), ["Anna", "Eve"]],
        ["whereJsonLength of one", () => all().whereJsonLength("settings->languages", 1), ["Bella", "Frank"]],
        ["whereJsonLength of none", () => all().whereJsonLength("settings->languages", 0), []],
        ["orderBy a JSON path", () => all().whereJsonContainsKey("settings->theme").reorder().orderByDesc("settings->theme"), ["Dave", "Anna"]]
    ];

    for (const [method, query, expected] of cases) {
        it(`${method} returns ${expected.join(", ") || "no rows"}`, async () => {
            await seed();

            expect(await names(query())).toEqual(expected);
        });
    }
});

describe("whereJsonContains on each database, every shape", () => {
    /*
     * Each row: the document, the value looked for, and what each database answers with its own operator: Postgres's
     * `@>`, MySQL's json_contains, and the rows json_each (SQLite) and openjson (SQL Server) read at the path, which
     * have no containment of one document in another, so folio refuses an object, a nested list or an empty list
     * there. A value, or a list of values, in an array of values gets the same answer everywhere; the rows that differ
     * are the ones the docs list (an object in an array, nested arrays, a value inside an object, and SQL Server's
     * collation comparing text).
     */
    type Answer = boolean | "refused";
    const everywhere = (answer: Answer) => ({ mysql: answer, postgres: answer, sqlite: answer, mssql: answer });
    const shapes: ({ doc: unknown; value: unknown } & Record<DialectName, Answer>)[] = [
        { doc: [1, 2], value: 1, ...everywhere(true) },
        { doc: [1, 2], value: 3, ...everywhere(false) },
        { doc: [1, 2], value: [1], ...everywhere(true) },
        { doc: [1, 2], value: [2, 1], ...everywhere(true) },
        { doc: [1, 2], value: [1, 3], ...everywhere(false) },
        { doc: [1, 2], value: [[1]], mysql: false, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [[1, 2]], value: 1, mysql: true, postgres: false, sqlite: false, mssql: false },
        { doc: [[1, 2]], value: [1], mysql: true, postgres: false, sqlite: false, mssql: false },
        { doc: [[1, 2]], value: [[1]], mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: [[1, 2], 3], value: [[1], 3], mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: [[[1]]], value: 1, mysql: true, postgres: false, sqlite: false, mssql: false },
        { doc: [[[1]]], value: [[1]], mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [[[1]]], value: [[[1]]], mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: [{ a: 1, b: 2 }], value: { a: 1 }, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [{ a: 1, b: 2 }], value: [{ a: 1 }], mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: [{ a: 1, b: 2 }], value: { a: 3 }, mysql: false, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [[{ a: 1 }]], value: { a: 1 }, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [[{ a: 1 }]], value: [[{ a: 1 }]], mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: { a: 1, b: 2 }, value: { a: 1 }, mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: { a: 1, b: 2 }, value: { a: 2 }, mysql: false, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: { a: { b: { c: 1, d: 2 } } }, value: { a: { b: { c: 1 } } }, mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: { a: { b: { c: 1, d: 2 } } }, value: { b: { c: 1 } }, mysql: false, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: { a: [1, 2, 3] }, value: { a: [2] }, mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: { a: [1, 2, 3] }, value: { a: 2 }, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: { a: [{ x: 1, y: 2 }] }, value: { a: { x: 1 } }, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: { a: [{ x: 1, y: 2 }] }, value: { a: [{ x: 1 }] }, mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: { a: { b: [[{ c: 1, d: 2 }]] } }, value: { a: { b: { c: 1 } } }, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        {
            doc: { a: { b: [[{ c: 1, d: 2 }]] } },
            value: { a: { b: [[{ c: 1 }]] } },
            mysql: true,
            postgres: true,
            sqlite: "refused",
            mssql: "refused"
        },
        { doc: [{ a: [1, [2]] }], value: { a: 2 }, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [{ a: [1, [2]] }], value: { a: [[2]] }, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        {
            doc: [{ a: { b: 1 } }, { a: { c: 2 } }],
            value: [{ a: { b: 1 } }, { a: { c: 2 } }],
            mysql: true,
            postgres: true,
            sqlite: "refused",
            mssql: "refused"
        },
        { doc: [{ a: { b: 1 } }, { a: { c: 2 } }], value: { a: { b: 1, c: 2 } }, mysql: false, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [1, [2, [3, { k: [4] }]]], value: { k: [4] }, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [1, [2, [3, { k: [4] }]]], value: 4, ...everywhere(false) },
        { doc: [1, [2, [3, { k: [4] }]]], value: [[[{ k: 4 }]]], mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: { a: 1 }, value: [{ a: 1 }], mysql: false, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: { a: 1 }, value: 1, mysql: false, postgres: false, sqlite: true, mssql: true },
        { doc: { a: [1] }, value: [1], ...everywhere(false) },
        { doc: { a: null }, value: { a: null }, mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: { a: null }, value: { b: null }, mysql: false, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: 1, value: 1, ...everywhere(true) },
        { doc: 1, value: [1], mysql: false, postgres: false, sqlite: true, mssql: true },
        { doc: "en", value: "en", ...everywhere(true) },
        { doc: "en", value: ["en"], mysql: false, postgres: false, sqlite: true, mssql: true },
        { doc: ["en"], value: "EN", mysql: false, postgres: false, sqlite: false, mssql: true },
        { doc: ["en "], value: "en", mysql: false, postgres: false, sqlite: false, mssql: true },
        { doc: [1, "2"], value: "1", ...everywhere(false) },
        { doc: [1, "2"], value: 2, ...everywhere(false) },
        { doc: [1.5], value: 1.5, ...everywhere(true) },
        { doc: [1], value: 1, ...everywhere(true) },
        { doc: [true], value: 1, mysql: false, postgres: false, sqlite: true, mssql: false },
        { doc: [1], value: true, ...everywhere(false) },
        { doc: [false, 0], value: false, ...everywhere(true) },
        { doc: [null, 1], value: null, ...everywhere(true) },
        { doc: [], value: [], mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: [1], value: [], mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: {}, value: {}, mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: { a: 1 }, value: {}, mysql: true, postgres: true, sqlite: "refused", mssql: "refused" },
        { doc: [{}], value: {}, mysql: true, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [1], value: {}, mysql: false, postgres: false, sqlite: "refused", mssql: "refused" },
        { doc: [[]], value: [], mysql: true, postgres: true, sqlite: "refused", mssql: "refused" }
    ];

    /** Whether a call throws folio's refusal, or what it resolves to. */
    const answer = async (run: () => Promise<boolean>): Promise<Answer> => {
        try {
            return await run();
        } catch (error) {
            if (/needs JSON containment|got an empty list/.test((error as Error).message)) {
                return "refused";
            }

            throw error;
        }
    };

    for (const shape of shapes) {
        const expected = shape[dialect];
        const name = `${JSON.stringify(shape.doc)} and ${JSON.stringify(shape.value)}: ${expected === "refused" ? "refused" : expected ? "contains" : "doesn't contain"}`;

        it(name, async () => {
            const user = await User.create({ name: "Anna", email: "anna@example.com", settings: { d: shape.doc } as never });
            const at = await answer(() => User.whereKey(user.id).whereJsonContains("settings->d", shape.value).exists());
            const notAt = await answer(() => User.whereKey(user.id).whereJsonDoesntContain("settings->d", shape.value).exists());

            expect([at, notAt]).toEqual(expected === "refused" ? ["refused", "refused"] : [expected, !expected]);

            if (shape.doc !== null && typeof shape.doc === "object") {
                await User.whereKey(user.id).update({ settings: shape.doc as never });

                const whole = await answer(() => User.whereKey(user.id).whereJsonContains("settings", shape.value).exists());
                const notWhole = await answer(() => User.whereKey(user.id).whereJsonDoesntContain("settings", shape.value).exists());

                expect([whole, notWhole]).toEqual(expected === "refused" ? ["refused", "refused"] : [expected, !expected]);
            }
        });
    }

    it("a missing path or document matches neither whereJsonContains nor whereJsonDoesntContain", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" } });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", settings: null });
        const containment = dialect === "postgres" || dialect === "mysql";
        const values = ["en", 1, true, null, [1], ["en", "fr"], ...(containment ? [{ a: 1 }, [[1]], [{ a: 1 }], {}, []] : [])];

        for (const value of values) {
            for (const id of [anna.id, bella.id]) {
                expect(await User.whereKey(id).whereJsonContains("settings->d", value).exists()).toBe(false);
                expect(await User.whereKey(id).whereJsonDoesntContain("settings->d", value).exists()).toBe(false);
            }

            expect(await User.whereKey(bella.id).whereJsonContains("settings", value).exists()).toBe(false);
            expect(await User.whereKey(bella.id).whereJsonDoesntContain("settings", value).exists()).toBe(false);
        }
    });
});
