import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { column, indexName, Model, sql } from "folio-orm";
import { dialect, useConnection } from "#tests/support/db";
import { kysely, schema } from "#tests/support/helpers";

useConnection();

/*
 * The schema builder on each database: defaults with quotes, backslashes, JSON and functions, enum values with quotes
 * and their change(), changing, renaming and dropping columns that have defaults, checks or indexes, generated names past
 * the identifier length limits, and reserved words as column names.
 */

// children before the tables they point at
const TABLES = [
    "mottos",
    "added_defaults",
    "function_defaults",
    "preferences",
    "states",
    "people",
    "subscriptions",
    "flags",
    "gadgets",
    "accounts",
    "statuses",
    "customer_account_statement_delivery_preferences",
    "channels",
    "availability_slots",
    "slot_groups",
    "customer_notification_preferences",
    "reserved_words",
    "unique_codes"
];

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

/** A row of reserved_words, whose columns are reserved words. */
class ReservedWord extends Model.define("reserved_words", {
    id: column.id(),
    group: column.string().fillable(),
    from: column.integer().fillable(),
    user: column.string().fillable(),
    ...column.timestamps()
}) {}

/**
 * The one row of a table.
 */
async function onlyRow(table: string): Promise<Record<string, unknown>> {
    return (await kysely().selectFrom(table).selectAll().executeTakeFirstOrThrow()) as Record<string, unknown>;
}

/**
 * A JSON value as read back: parsed when the driver gives text.
 */
function parsed(value: unknown): unknown {
    return typeof value === "string" ? JSON.parse(value) : value;
}

/**
 * The names of a table's indexes.
 */
async function indexesOf(table: string): Promise<string[]> {
    if (dialect === "sqlite") {
        const { rows } = await sql<{ name: string }>`select name from pragma_index_list(${table})`.execute(kysely());

        return rows.map((r) => r.name);
    }

    if (dialect === "postgres") {
        const { rows } = await sql<{ name: string }>`select indexname as name from pg_indexes where tablename = ${table}`.execute(kysely());

        return rows.map((r) => r.name);
    }

    if (dialect === "mysql") {
        const { rows } = await sql<{
            name: string;
        }>`select distinct index_name as name from information_schema.statistics where table_schema = database() and table_name = ${table}`.execute(
            kysely()
        );

        return rows.map((r) => r.name);
    }

    const { rows } = await sql<{ name: string }>`select name from sys.indexes where object_id = object_id(${table}) and name is not null`.execute(
        kysely()
    );

    return rows.map((r) => r.name);
}

/**
 * added_defaults with one row in it, before the columns with defaults are added.
 */
async function tableWithRow() {
    await schema().create("added_defaults", (t) => {
        t.id();
        t.string("name", 20);
    });
    await sql`insert into added_defaults (name) values ('first')`.execute(kysely());
}

/**
 * The columns of the added_defaults row named `name`.
 */
async function row(name: string) {
    return (await sql<Record<string, unknown>>`select * from added_defaults where name = ${name}`.execute(kysely())).rows[0]!;
}

describe("defaults", () => {
    it("a string default with an apostrophe, a colon and a backslash is stored as written", async () => {
        await schema().create("mottos", (t) => {
            t.id();
            t.string("name");
            t.string("motto").default("it's a:b \\ test");
        });
        await kysely().insertInto("mottos").values({ name: "x" }).execute();

        expect((await onlyRow("mottos")).motto).toBe("it's a:b \\ test");
    });

    it("an empty string default on a NOT NULL column added to a table with rows", async () => {
        await tableWithRow();

        await schema().table("added_defaults", (t) => {
            t.string("nickname").default("");
        });

        expect((await row("first")).nickname).toBe("");
    });

    it("defaults with a quote and a backslash on added columns", async () => {
        await tableWithRow();

        await schema().table("added_defaults", (t) => {
            t.string("motto").default("it's ok");
            t.string("path").default("C:\\temp");
        });
        await sql`insert into added_defaults (name) values ('second')`.execute(kysely());

        const second = await row("second");
        expect([second.motto, second.path]).toEqual(["it's ok", "C:\\temp"]);
    });

    it("a JSON column with a default added to a table with rows", async () => {
        await tableWithRow();

        await schema().table("added_defaults", (t) => {
            t.json("prefs").default("{}");
        });
        await sql`insert into added_defaults (name) values ('second')`.execute(kysely());

        expect(parsed((await row("second")).prefs)).toEqual({});
    });

    it("an object and an empty array as defaults, written as JSON text, are stored as JSON", async () => {
        await schema().create("preferences", (t) => {
            t.id();
            t.string("name");
            t.json("data").default(JSON.stringify({ theme: "dark" }));
            t.json("tags").default("[]");
        });
        await kysely().insertInto("preferences").values({ name: "x" }).execute();

        const created = await onlyRow("preferences");
        expect([parsed(created.data), parsed(created.tags)]).toEqual([{ theme: "dark" }, []]);
    });

    it("useCurrent(), a function default in parentheses and a boolean default", async () => {
        // a new table: SQLite can't add a column with a non-constant default to an existing one
        await schema().create("function_defaults", (t) => {
            t.id();
            t.string("name", 20);
            t.timestamp("seen_at").nullable().useCurrent();
            t.string("ref", 36)
                .nullable()
                .default(sql`(lower('ABCDEFGHIJKL'))`);
            t.boolean("is_vip").default(false);
        });
        await sql`insert into function_defaults (name) values ('second')`.execute(kysely());

        const second = await onlyRow("function_defaults");
        expect(second.seen_at).not.toBeNull();
        expect(second.ref).toBe("abcdefghijkl");
        expect(Boolean(second.is_vip)).toBe(false);
    });
});

describe("enums", () => {
    it("every apostrophe in an enum value is escaped, the check holds, and change() keeps the rows", async () => {
        await schema().create("states", (t) => {
            t.id();
            t.enum("state", ["on hold", "it's done", "o'clock's"]);
        });
        await kysely().insertInto("states").values({ state: "o'clock's" }).execute();
        await expect(kysely().insertInto("states").values({ state: "nope" }).execute()).rejects.toThrow();

        const change = schema().table("states", (t) => {
            t.enum("state", ["on hold", "it's done", "o'clock's", "new"]).change();
        });

        // SQLite can't change a column, and the call says so
        if (dialect === "sqlite") {
            await expect(change).rejects.toThrow(/can't change a column/);
        } else {
            await change;
            await kysely().insertInto("states").values({ state: "new" }).execute();

            expect((await kysely().selectFrom("states").select("state").orderBy("id").execute()).map((r) => (r as { state: string }).state)).toEqual([
                "o'clock's",
                "new"
            ]);
            await expect(kysely().insertInto("states").values({ state: "nope" }).execute()).rejects.toThrow();
        }
    });

    it("an enum whose values have a quote, a space, a keyword and a comma", async () => {
        await tableWithRow();

        await schema().table("added_defaults", (t) => {
            t.enum("kind", ["it's", "a b", "COMMENT", "x,y"]).default("a b");
        });
        await sql`insert into added_defaults (name, kind) values ('second', ${"it's"}), ('third', ${"x,y"})`.execute(kysely());

        const kinds = await sql<{ kind: string }>`select kind from added_defaults order by id`.execute(kysely());
        expect(kinds.rows.map((r) => r.kind)).toEqual(["a b", "it's", "x,y"]);
        await expect(sql`insert into added_defaults (name, kind) values ('bad', 'x')`.execute(kysely())).rejects.toThrow();
    });
});

describe("changing, renaming and dropping columns", () => {
    /**
     * A table of people with a defaulted status, votes, a defaulted flag, a name and an indexed code, and two rows.
     */
    async function people() {
        await schema().create("people", (t) => {
            t.id();
            t.string("status", 20).default("active");
            t.integer("votes").default(0);
            t.boolean("is_admin").default(false);
            t.string("name");
            t.string("code", 10).nullable();
            t.index(["code"]);
        });
        await kysely().insertInto("people").values({ name: "Anna", status: "inactive", votes: 3 }).execute();
        await kysely().insertInto("people").values({ name: "Bella" }).execute();
    }

    it("change() of a defaulted column's length and renameColumn() keep the data and the default", async () => {
        await people();

        const change = schema().table("people", (t) => {
            t.string("status", 40).default("active").change();
            t.renameColumn("votes", "score");
        });

        // SQLite can't change a column, and the call says so
        if (dialect === "sqlite") {
            await expect(change).rejects.toThrow(/can't change a column/);
        } else {
            await change;
            await kysely().insertInto("people").values({ name: "Chris" }).execute();

            const rows = (await kysely().selectFrom("people").select(["status", "score"]).orderBy("id").execute()) as {
                status: string;
                score: number;
            }[];
            expect(rows.map((r) => [r.status, r.score])).toEqual([
                ["inactive", 3],
                ["active", 0],
                ["active", 0]
            ]);
        }
    });

    it("change() of a varchar column to text keeps its data", async () => {
        await people();

        const change = schema().table("people", (t) => {
            t.text("name").change();
        });

        if (dialect === "sqlite") {
            await expect(change).rejects.toThrow(/can't change a column/);
        } else {
            await change;

            expect((await kysely().selectFrom("people").select("name").orderBy("id").execute()).map((r) => (r as { name: string }).name)).toEqual([
                "Anna",
                "Bella"
            ]);
        }
    });

    it("a column with a default can be dropped", async () => {
        await schema().create("subscriptions", (t) => {
            t.id();
            t.string("status").default("active");
            t.string("number").nullable();
        });

        await schema().table("subscriptions", (t) => t.dropColumn("status"));
        await kysely().insertInto("subscriptions").values({ number: "1" }).execute();

        expect(Object.keys(await onlyRow("subscriptions")).sort()).toEqual(["id", "number"]);
    });

    it("a renamed column keeps its default", async () => {
        await schema().create("flags", (t) => {
            t.id();
            t.boolean("on").default(true);
            t.string("label").nullable();
        });

        await schema().table("flags", (t) => t.renameColumn("on", "enabled"));
        await kysely().insertInto("flags").values({ label: "x" }).execute();

        expect(Boolean((await onlyRow("flags")).enabled)).toBe(true);
    });

    it("dropping columns that have an index, a unique index or an enum check keeps the other column's unique index", async () => {
        await schema().create("gadgets", (t) => {
            t.id();
            t.string("sku").unique();
            t.string("tag").index();
            t.enum("kind", ["a", "b"]);
            t.string("keep").unique();
        });

        await schema().table("gadgets", (t) => {
            t.dropColumn("sku", "tag", "kind");
        });

        expect(await schema().hasColumn("gadgets", "keep")).toBe(true);
        expect(await schema().hasColumn("gadgets", "sku")).toBe(false);

        await sql`insert into gadgets (keep) values ('x')`.execute(kysely());
        await expect(sql`insert into gadgets (keep) values ('x')`.execute(kysely())).rejects.toThrow();
    });

    it.runIf(dialect === "sqlite")("SQLite: dropping a column keeps the table's other indexes", async () => {
        await schema().create("accounts", (t) => {
            t.id();
            t.string("number");
            t.string("status");
            t.string("pin").nullable();
        });
        await schema().table("accounts", (t) => {
            t.index(["status"]);
            t.unique(["number"]);
        });

        await schema().table("accounts", (t) => t.dropColumn("pin"));

        expect(await indexesOf("accounts")).toEqual(
            expect.arrayContaining([indexName("accounts", ["status"], "index"), indexName("accounts", ["number"], "unique")])
        );
    });

    it.runIf(dialect === "sqlite")(
        "SQLite: dropping an indexed column fails with an error that names the index, or drops the index with it",
        async () => {
            await schema().create("statuses", (t) => {
                t.id();
                t.string("status");
            });
            await schema().table("statuses", (t) => t.index(["status"]));

            const outcome = await schema()
                .table("statuses", (t) => t.dropColumn("status"))
                .then(
                    () => "dropped",
                    (err: Error) => err.message
                );

            if (outcome === "dropped") {
                expect(await indexesOf("statuses")).toEqual([]);
            } else {
                expect(outcome).toMatch(/index/);
            }
        }
    );
});

describe("generated names past the identifier length limits", () => {
    it("unique() takes the table and column's name, or the one given, on a column or several, and dropUnique() takes either", async () => {
        await schema().create("unique_codes", (t) => {
            t.id();
            t.string("code", 10).unique();
            t.string("ref", 10).unique("unique_codes_ref_key");
            t.string("a", 5);
            t.string("b", 5);
            t.unique(["a", "b"], "unique_codes_pair_key");
        });
        const add = (code: string, ref: string, a: string) => kysely().insertInto("unique_codes").values({ code, ref, a, b: "x" }).execute();

        expect(await indexesOf("unique_codes")).toEqual(
            expect.arrayContaining([indexName("unique_codes", ["code"], "unique"), "unique_codes_ref_key", "unique_codes_pair_key"])
        );

        await add("C1", "R1", "A1");
        await expect(add("C1", "R2", "A2")).rejects.toThrow();
        await expect(add("C2", "R1", "A2")).rejects.toThrow();
        await expect(add("C2", "R2", "A1")).rejects.toThrow();

        await schema().table("unique_codes", (t) => {
            t.dropUnique(["code"]);
            t.dropUnique("unique_codes_ref_key");
            t.dropUnique("unique_codes_pair_key");
        });

        expect(await indexesOf("unique_codes")).not.toEqual(expect.arrayContaining([indexName("unique_codes", ["code"], "unique")]));
        expect(await indexesOf("unique_codes")).not.toEqual(expect.arrayContaining(["unique_codes_ref_key"]));
        expect(await indexesOf("unique_codes")).not.toEqual(expect.arrayContaining(["unique_codes_pair_key"]));
        await add("C1", "R1", "A1");
    });

    it.runIf(dialect === "postgres")("Postgres: unique() is a unique constraint, as written by hand there, and dropUnique() drops it", async () => {
        const constraints = async () =>
            (
                await sql<{
                    name: string;
                }>`select conname as name from pg_constraint where conrelid = 'unique_codes'::regclass and contype = 'u' order by conname`.execute(
                    kysely()
                )
            ).rows.map((r) => r.name);

        await schema().create("unique_codes", (t) => {
            t.id();
            t.string("code", 10).unique();
            t.string("a", 5);
            t.string("b", 5);
        });
        await schema().table("unique_codes", (t) => t.unique(["a", "b"]));

        expect(await constraints()).toEqual(["unique_codes_a_b_unique", "unique_codes_code_unique"]);

        await schema().table("unique_codes", (t) => t.dropUnique(["code"]));

        expect(await constraints()).toEqual(["unique_codes_a_b_unique"]);
    });

    it("a long table with a foreign key, an index and a unique index is created, and its foreign key dropped", async () => {
        const table = "customer_account_statement_delivery_preferences";
        const foreign = "customer_account_statement_delivery_channel_id";

        await schema().create("channels", (t) => {
            t.id();
        });
        await schema().create(table, (t) => {
            t.id();
            t.foreignId(foreign).constrained("channels");
            t.index([foreign, "id"]);
            t.unique([foreign]);
        });

        expect(await schema().hasTable(table)).toBe(true);

        // SQLite can't drop a foreign key
        if (dialect !== "sqlite") {
            await schema().table(table, (t) => {
                t.dropForeign([foreign]);
            });
        }
    });

    it("a 75-character unique index and a long foreign key are created and dropped by their columns", async () => {
        await schema().create("slot_groups", (t) => {
            t.id();
        });
        await schema().create("availability_slots", (t) => {
            t.id();
            t.integer("availability_id");
            t.integer("location_id");
            t.timestamp("starts_at_of_the_slot");
            t.unique(["availability_id", "location_id", "starts_at_of_the_slot"]);
            t.foreignId("availability_location_slot_group_id").constrained("slot_groups");
        });

        await schema().table("availability_slots", (t) => {
            t.dropUnique(["availability_id", "location_id", "starts_at_of_the_slot"]);

            // SQLite can't drop a foreign key
            if (dialect !== "sqlite") {
                t.dropForeign(["availability_location_slot_group_id"]);
            }
        });
        await schema().drop("availability_slots");
    });

    it("long index names over reserved-word columns are created and dropped", async () => {
        const table = "customer_notification_preferences";
        const columns = ["user", "order", "left", "created_at_for_reporting_column"];

        await schema().create(table, (t) => {
            t.id();
            // 100 characters each: MySQL's index keys stop at 3072 bytes, and four varchar(255) columns are 4080
            t.string("user", 100);
            t.string("order", 100);
            t.string("left", 100);
            t.string("created_at_for_reporting_column", 100);
            t.unique(["user", "order", "left"]);
            t.index(columns);
        });

        expect((await indexesOf(table)).length).toBeGreaterThanOrEqual(2);

        await schema().table(table, (t) => t.dropIndex(columns));
        await schema().table(table, (t) => t.dropUnique(["user", "order", "left"]));

        const left = (await indexesOf(table)).filter((name) => !/pkey|primary|pk__|autoindex/i.test(name));
        expect(left).toEqual([]);
    });
});

describe("reserved words as column names", () => {
    it("indexes, queries, upserts, increments, renames and drops", async () => {
        await schema().create("reserved_words", (t) => {
            t.id();
            t.string("group", 20).index();
            t.integer("from").unique();
            t.string("user", 20);
            t.timestamps();
        });

        await ReservedWord.create({ group: "a", from: 1, user: "x" });
        await expect(
            ReservedWord.query().where("group", "a").orderBy("from").groupBy("group", "id", "from", "user", "created_at", "updated_at").get()
        ).resolves.toHaveLength(1);

        await ReservedWord.upsert([{ group: "b", from: 1, user: "y" }], "from", ["group", "user"]);
        expect((await ReservedWord.where("from", 1).firstOrFail()).group).toBe("b");

        await ReservedWord.where("from", 1).increment("from");
        expect(await ReservedWord.where("from", 2).count()).toBe(1);

        await schema().table("reserved_words", (t) => {
            t.dropIndex(["group"]);
            t.dropUnique(["from"]);
        });
        await schema().table("reserved_words", (t) => {
            t.renameColumn("group", "select");
        });

        expect(await schema().hasColumn("reserved_words", "select")).toBe(true);
    });
});
