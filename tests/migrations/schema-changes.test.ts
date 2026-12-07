import { sql } from "kysely";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import type { Blueprint } from "folio-orm";
import { dialect, useConnection } from "#tests/support/db";
import { sqlOf } from "#tests/support/sql";
import { kysely, schema } from "#tests/migrations/helpers";
import { columnTypes, indexNames, insertDefaults, primaryKeyColumns, tableNames, viewNames } from "#tests/migrations/catalog";

useConnection();

/*
 * Changing and removing tables: dropMorphs(), dropSoftDeletes() and dropTimestamps() in schema.table(), a primary key
 * added to a table and dropped from it, renaming a table with what points at it, and dropAllTables() over tables whose
 * foreign keys point at each other, views and (on Postgres) types.
 */

/** The tables this file makes, the ones with foreign keys before the tables they point at. */
const TABLES = ["chg_pets", "chg_people", "chg_persons", "chg_notes"];

beforeEach(async () => {
    for (const table of TABLES) {
        await schema().dropIfExists(table);
    }
});

afterAll(async () => {
    for (const table of TABLES) {
        await schema().dropIfExists(table);
    }
});

/**
 * The column names of a table, sorted.
 */
async function columnsOf(table: string): Promise<string[]> {
    return Object.keys(await columnTypes(table)).sort();
}

/**
 * chg_notes: a title, a polymorphic owner, soft deletes and timestamps.
 */
async function notes(): Promise<void> {
    await schema().create("chg_notes", (table) => {
        table.id();
        table.string("title");
        table.morphs("owner");
        table.softDeletes();
        table.softDeletes("archived_at");
        table.timestamps();
    });
}

describe("dropping the columns of morphs(), softDeletes() and timestamps()", () => {
    it("dropMorphs() drops the type and id columns and their index, and morphs() can add them again", async () => {
        await notes();

        expect(await indexNames("chg_notes")).toContain("chg_notes_owner_type_owner_id_index");

        await schema().table("chg_notes", (table) => {
            table.dropMorphs("owner");
        });

        expect(await columnsOf("chg_notes")).toEqual(["archived_at", "created_at", "deleted_at", "id", "title", "updated_at"]);
        expect(await indexNames("chg_notes")).not.toContain("chg_notes_owner_type_owner_id_index");

        await schema().table("chg_notes", (table) => {
            table.morphs("owner", { nullable: true });
        });

        expect(await columnsOf("chg_notes")).toContain("owner_type");
        expect(await indexNames("chg_notes")).toContain("chg_notes_owner_type_owner_id_index");
    });

    it("dropSoftDeletes() drops deleted_at, or the column it names", async () => {
        await notes();

        await schema().table("chg_notes", (table) => {
            table.dropSoftDeletes();
        });

        expect(await schema().hasColumn("chg_notes", "deleted_at")).toBe(false);
        expect(await schema().hasColumn("chg_notes", "archived_at")).toBe(true);

        await schema().table("chg_notes", (table) => {
            table.dropSoftDeletes("archived_at");
        });

        expect(await columnsOf("chg_notes")).toEqual(["created_at", "id", "owner_id", "owner_type", "title", "updated_at"]);
    });

    it("dropTimestamps() drops created_at and updated_at, and leaves the rows", async () => {
        await notes();
        const now = new Date();
        await kysely()
            .insertInto("chg_notes")
            .values({ title: "Hello", owner_type: "user", owner_id: 1, created_at: now, updated_at: now })
            .execute();

        await schema().table("chg_notes", (table) => {
            table.dropTimestamps();
        });

        expect(await columnsOf("chg_notes")).toEqual(["archived_at", "deleted_at", "id", "owner_id", "owner_type", "title"]);

        const rows = await kysely().selectFrom("chg_notes").select(["title", "owner_type"]).execute();

        expect(rows.map((row) => ({ ...row }))).toEqual([{ title: "Hello", owner_type: "user" }]);
    });

    it("each is refused when its columns aren't there", async () => {
        await schema().create("chg_notes", (table) => {
            table.id();
            table.string("title");
        });

        await expect(schema().table("chg_notes", (table) => table.dropSoftDeletes())).rejects.toThrow();
        await expect(schema().table("chg_notes", (table) => table.dropTimestamps())).rejects.toThrow();
        await expect(schema().table("chg_notes", (table) => table.dropMorphs("owner"))).rejects.toThrow();
        expect(await columnsOf("chg_notes")).toEqual(["id", "title"]);
    });
});

describe("primary() in schema.table()", () => {
    it.skipIf(dialect === "sqlite")("adds a primary key over the columns to a table that has none", async () => {
        await schema().create("chg_notes", (table) => {
            table.string("code", 10);
            table.string("title");
        });

        await schema().table("chg_notes", (table) => table.primary("code"));

        expect(await primaryKeyColumns("chg_notes")).toEqual(["code"]);
        await kysely().insertInto("chg_notes").values({ code: "a1", title: "One" }).execute();
        await expect(kysely().insertInto("chg_notes").values({ code: "a1", title: "Again" }).execute()).rejects.toThrow();
    });

    it.runIf(dialect === "sqlite")("is refused on SQLite, which can't add one to an existing table", async () => {
        await schema().create("chg_notes", (table) => {
            table.string("code", 10);
        });

        await expect(schema().table("chg_notes", (table) => table.primary("code"))).rejects.toThrow(
            "SQLite can't add a primary key to an existing table; create the table with it."
        );
        expect(await primaryKeyColumns("chg_notes")).toEqual([]);
    });
});

describe("a new column's primary() in schema.table()", () => {
    it.skipIf(dialect === "sqlite")("makes the column the table's primary key", async () => {
        await schema().create("chg_notes", (table) => {
            table.string("title");
        });

        await schema().table("chg_notes", (table) => {
            table.uuid("id").primary();
        });

        expect(await primaryKeyColumns("chg_notes")).toEqual(["id"]);
        const id = "0f8fad5b-d9cb-469f-a165-70867728950e";
        await kysely().insertInto("chg_notes").values({ id, title: "One" }).execute();
        await expect(kysely().insertInto("chg_notes").values({ id, title: "Again" }).execute()).rejects.toThrow();
    });

    it.skipIf(dialect === "sqlite")("makes an increments() column the primary key, numbering the rows already there", async () => {
        await schema().create("chg_notes", (table) => {
            table.string("title");
        });
        await kysely()
            .insertInto("chg_notes")
            .values([{ title: "One" }, { title: "Two" }])
            .execute();

        await schema().table("chg_notes", (table) => {
            table.increments("id");
        });

        expect(await primaryKeyColumns("chg_notes")).toEqual(["id"]);
        await kysely().insertInto("chg_notes").values({ title: "Three" }).execute();
        const rows = await kysely().selectFrom("chg_notes").select(["id", "title"]).orderBy("id").execute();
        expect(rows.map((row) => row.title)).toEqual(["One", "Two", "Three"]);
        expect(new Set(rows.map((row) => Number(row.id))).size).toBe(3);
    });

    it.runIf(dialect === "sqlite")("is refused on SQLite before anything changes, naming the column", async () => {
        await schema().create("chg_notes", (table) => {
            table.string("title");
        });

        await expect(
            schema().table("chg_notes", (table) => {
                table.string("summary").nullable();
                table.uuid("id").primary();
            })
        ).rejects.toThrow("SQLite can't add a primary key to an existing table; create the table with it (the column [id]).");
        expect(await columnsOf("chg_notes")).toEqual(["title"]);
    });
});

describe("dropPrimary() in schema.table()", () => {
    /**
     * chg_notes with a code and a line, and the primary key the closure gives it.
     */
    async function keyed(key: (table: Blueprint) => void): Promise<void> {
        await schema().create("chg_notes", (table) => {
            table.string("code", 10);
            table.integer("line");
            key(table);
        });
    }

    /**
     * Two rows with the same code and line, which only a table without its primary key takes.
     */
    async function insertTwice(): Promise<void> {
        await kysely().insertInto("chg_notes").values({ code: "a1", line: 1 }).execute();
        await kysely().insertInto("chg_notes").values({ code: "a1", line: 1 }).execute();
    }

    it.skipIf(dialect === "sqlite")("drops the table's primary key with no name given, whatever name the database gave it", async () => {
        await schema().create("chg_notes", (table) => {
            table.string("code", 10).primary();
            table.integer("line");
        });

        const { statements } = await sqlOf(() => schema().table("chg_notes", (table) => table.dropPrimary()));

        expect(await primaryKeyColumns("chg_notes")).toEqual([]);
        await insertTwice();

        if (dialect === "mysql") {
            expect(statements).toEqual(['alter table "chg_notes" drop primary key']);
        } else if (dialect === "postgres") {
            expect(statements.at(-1)).toBe('alter table "chg_notes" drop constraint "chg_notes_pkey"');
        } else {
            expect(statements.at(-1)).toMatch(/^alter table "chg_notes" drop constraint "PK__chg_note/);
        }
    });

    it.skipIf(dialect === "sqlite")("drops a primary key over several columns by its columns, or by the name it was given", async () => {
        await keyed((table) => table.primary(["code", "line"]));

        const { statements } = await sqlOf(() => schema().table("chg_notes", (table) => table.dropPrimary(["code", "line"])));

        expect(statements).toEqual([
            dialect === "mysql" ? 'alter table "chg_notes" drop primary key' : 'alter table "chg_notes" drop constraint "chg_notes_code_line_primary"'
        ]);
        expect(await primaryKeyColumns("chg_notes")).toEqual([]);
        await insertTwice();

        await schema().drop("chg_notes");
        await keyed((table) => table.primary(["code", "line"], "chg_notes_key"));
        await schema().table("chg_notes", (table) => table.dropPrimary("chg_notes_key"));

        expect(await primaryKeyColumns("chg_notes")).toEqual([]);
        await insertTwice();
    });

    it.skipIf(dialect === "sqlite")("lets a table take a new primary key after its old one is dropped", async () => {
        await keyed((table) => table.primary("code"));

        await schema().table("chg_notes", (table) => {
            table.dropPrimary();
            table.primary(["code", "line"]);
        });

        expect(await primaryKeyColumns("chg_notes")).toEqual(["code", "line"]);
    });

    it.skipIf(dialect === "sqlite")("is refused for a table that has no primary key", async () => {
        await keyed(() => {});

        await expect(schema().table("chg_notes", (table) => table.dropPrimary())).rejects.toThrow(
            dialect === "mysql" ? "Can't DROP" : "The table [chg_notes] has no primary key to drop."
        );
    });

    it.runIf(dialect === "mysql")("is refused by MySQL for an auto-increment column, which must stay a key there", async () => {
        await schema().create("chg_notes", (table) => {
            table.id();
            table.string("title");
        });

        await expect(schema().table("chg_notes", (table) => table.dropPrimary())).rejects.toThrow("there can be only one auto column");
        expect(await primaryKeyColumns("chg_notes")).toEqual(["id"]);
    });

    it.runIf(dialect === "postgres" || dialect === "mssql")("drops the key of an auto-increment column, which keeps counting", async () => {
        await schema().create("chg_notes", (table) => {
            table.id();
            table.string("title");
        });

        await schema().table("chg_notes", (table) => table.dropPrimary());
        await kysely().insertInto("chg_notes").values({ title: "One" }).execute();
        await kysely().insertInto("chg_notes").values({ title: "Two" }).execute();

        expect(await primaryKeyColumns("chg_notes")).toEqual([]);
        expect((await kysely().selectFrom("chg_notes").select("id").orderBy("id").execute()).map((row) => Number(row.id))).toEqual([1, 2]);
    });

    it.runIf(dialect === "sqlite")("is refused on SQLite, which can't drop one from an existing table", async () => {
        await keyed((table) => table.primary("code"));

        await expect(schema().table("chg_notes", (table) => table.dropPrimary())).rejects.toThrow(
            "SQLite can't drop a primary key from an existing table; create the table without it."
        );
        expect(await primaryKeyColumns("chg_notes")).toEqual(["code"]);
    });
});

describe("rename()", () => {
    it("keeps the rows and columns under the new name, and the foreign keys that point at the table", async () => {
        await schema().create("chg_people", (table) => {
            table.id();
            table.string("name");
        });
        await schema().create("chg_pets", (table) => {
            table.id();
            table.integer("person_id").references("chg_people.id");
        });
        await kysely().insertInto("chg_people").values({ name: "Anna" }).execute();
        const anna = (await kysely().selectFrom("chg_people").select("id").executeTakeFirstOrThrow()).id as number;

        await schema().rename("chg_people", "chg_persons");

        expect(await schema().hasTable("chg_people")).toBe(false);
        expect(await schema().hasTable("chg_persons")).toBe(true);
        expect(await kysely().selectFrom("chg_persons").select(["id", "name"]).execute()).toEqual([{ id: anna, name: "Anna" }]);

        // the pets' key points at the renamed table
        await kysely().insertInto("chg_pets").values({ person_id: anna }).execute();
        await expect(kysely().insertInto("chg_pets").values({ person_id: 999 }).execute()).rejects.toThrow();
    });

    it("is refused for a name another table has, and for a table that isn't there", async () => {
        await schema().create("chg_people", (table) => {
            table.id();
        });
        await schema().create("chg_persons", (table) => {
            table.id();
        });

        await expect(schema().rename("chg_people", "chg_persons")).rejects.toThrow();
        await expect(schema().rename("chg_nobody", "chg_somebody")).rejects.toThrow();
        expect(await schema().hasTable("chg_people")).toBe(true);
        expect(await schema().hasTable("chg_persons")).toBe(true);
    });
});

describe("dropAllTables()", () => {
    it("drops every table, their foreign keys on each other, the views and (on Postgres) the types", async () => {
        // the database starts empty, whatever ran before
        await schema().dropAllTables();
        expect(await tableNames()).toEqual([]);

        // two tables whose keys point at each other: neither can go first while the other's key holds it
        await schema().create("chg_people", (table) => {
            table.id();
            table.string("name");
        });
        await schema().create("chg_pets", (table) => {
            table.id();
            table.integer("person_id").references("chg_people.id");
        });
        await schema().table("chg_people", (table) => {
            table.foreignId("favourite_pet_id").nullable().constrained("chg_pets");
        });
        await schema().raw("create view chg_names as select name from chg_people");

        if (dialect === "postgres") {
            await schema().raw("create type chg_mood as enum ('happy', 'sad')");
            await schema().raw("create materialized view chg_counts as select count(*) as people from chg_people");
        }

        await kysely().insertInto("chg_people").values({ name: "Anna" }).execute();
        const anna = (await kysely().selectFrom("chg_people").select("id").executeTakeFirstOrThrow()).id as number;
        await kysely().insertInto("chg_pets").values({ person_id: anna }).execute();
        const pet = (await kysely().selectFrom("chg_pets").select("id").executeTakeFirstOrThrow()).id as number;
        await kysely().updateTable("chg_people").set({ favourite_pet_id: pet }).execute();

        await schema().dropAllTables();

        expect(await tableNames()).toEqual([]);
        expect(await viewNames()).toEqual([]);

        if (dialect === "postgres") {
            const { rows } = await sql<{ typname: string }>`select typname from pg_type where typname = 'chg_mood'`.execute(kysely());

            expect(rows).toEqual([]);
        }

        // on an empty database there is nothing to do
        await schema().dropAllTables();
        expect(await tableNames()).toEqual([]);
    });

    it("leaves foreign keys enforced afterwards", async () => {
        await schema().create("chg_people", (table) => {
            table.id();
        });
        await schema().create("chg_pets", (table) => {
            table.id();
            table.integer("person_id").references("chg_people.id");
        });

        await schema().dropAllTables();

        if (dialect === "sqlite") {
            const { rows } = await sql<{ foreign_keys: number }>`pragma foreign_keys`.execute(kysely());

            expect(rows[0]!.foreign_keys).toBe(1);
        }

        if (dialect === "mysql") {
            const { rows } = await sql<{ checks: number }>`select @@foreign_key_checks as checks`.execute(kysely());

            expect(Number(rows[0]!.checks)).toBe(1);
        }

        await schema().create("chg_people", (table) => {
            table.id();
        });
        await schema().create("chg_pets", (table) => {
            table.id();
            table.integer("person_id").references("chg_people.id");
        });
        await insertDefaults("chg_people");

        await expect(kysely().insertInto("chg_pets").values({ person_id: 999 }).execute()).rejects.toThrow();
    });
});
