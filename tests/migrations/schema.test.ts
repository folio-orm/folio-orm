import { describe, expect, it } from "vitest";
import { dialect, useConnection } from "#tests/support/db";
import { kysely, schema, useMigrationTables } from "#tests/migrations/helpers";

useConnection();
useMigrationTables();

/*
 * Migrations: the schema builder on each database.
 */

describe("Schema", () => {
    it("creates tables: NOT NULL unless nullable, defaults, decimals, booleans, JSON, enums, unique indexes", async () => {
        await schema().create("mig_accounts", (table) => {
            table.id();
            table.uuid("reference").unique();
            table.string("number", 10);
            table.enum("type", ["savings", "current"]);
            table.string("status", 20).default("active");
            table.decimal("balance", 20, 2).default("0.00");
            table.boolean("is_dormant").default(false);
            table.json("settings").nullable();
            table.date("opened_on").nullable();
            table.text("note").nullable();
            table.timestamps();
        });
        const now = new Date();
        await kysely()
            .insertInto("mig_accounts")
            .values({ reference: "0b2f4a3e-5b7c-4d1e-9f00-1a2b3c4d5e6f", number: "3000000001", type: "savings", created_at: now, updated_at: now })
            .execute();
        const row = await kysely().selectFrom("mig_accounts").selectAll().executeTakeFirstOrThrow();
        expect(row.id).toBe(1);
        expect(row.status).toBe("active");
        expect(Number(row.balance)).toBe(0);
        expect(Boolean(row.is_dormant)).toBe(false);
        expect(row.settings).toBeNull();

        // NOT NULL: number left out
        await expect(
            kysely()
                .insertInto("mig_accounts")
                .values({ reference: "1b2f4a3e-5b7c-4d1e-9f00-1a2b3c4d5e6f", type: "savings", created_at: now, updated_at: now })
                .execute()
        ).rejects.toThrow();
        // an enum's values only
        await expect(
            kysely()
                .insertInto("mig_accounts")
                .values({ reference: "2b2f4a3e-5b7c-4d1e-9f00-1a2b3c4d5e6f", number: "3000000002", type: "loan", created_at: now, updated_at: now })
                .execute()
        ).rejects.toThrow();
        // unique
        await expect(
            kysely()
                .insertInto("mig_accounts")
                .values({
                    reference: "0b2f4a3e-5b7c-4d1e-9f00-1a2b3c4d5e6f",
                    number: "3000000003",
                    type: "savings",
                    created_at: now,
                    updated_at: now
                })
                .execute()
        ).rejects.toThrow();
        expect(await schema().hasTable("mig_accounts")).toBe(true);
        expect(await schema().hasColumn("mig_accounts", "balance")).toBe(true);
        expect(await schema().hasColumn("mig_accounts", "nope")).toBe(false);
    });

    it("creates foreign keys: constrained() guesses the table, cascadeOnDelete() deletes the children", async () => {
        await schema().create("mig_parents", (table) => {
            table.id();
        });
        await schema().create("mig_children", (table) => {
            table.id();
            table.foreignId("mig_parent_id").constrained().cascadeOnDelete();
        });
        // the database assigns the ids (SQL Server refuses explicit values for an identity column)
        await (dialect === "mysql" ? kysely().insertInto("mig_parents").values({}) : kysely().insertInto("mig_parents").defaultValues()).execute();
        const parent = (await kysely().selectFrom("mig_parents").select("id").executeTakeFirstOrThrow()).id;
        await kysely().insertInto("mig_children").values({ mig_parent_id: parent }).execute();
        await expect(kysely().insertInto("mig_children").values({ mig_parent_id: 99 }).execute()).rejects.toThrow();
        await kysely().deleteFrom("mig_parents").execute();
        expect(await kysely().selectFrom("mig_children").selectAll().execute()).toEqual([]);
    });

    it("changes tables: adds, renames and drops columns and indexes, renames the table", async () => {
        await schema().create("mig_notes", (table) => {
            table.id();
            table.string("title", 10);
        });
        await schema().table("mig_notes", (table) => {
            table.string("author").nullable().index();
            table.integer("views").default(0);
            table.renameColumn("title", "heading");
            table.index(["author", "views"]);
        });
        expect(await schema().hasColumn("mig_notes", "heading")).toBe(true);
        expect(await schema().hasColumn("mig_notes", "title")).toBe(false);
        await kysely().insertInto("mig_notes").values({ heading: "Hi" }).execute();
        expect((await kysely().selectFrom("mig_notes").select("views").executeTakeFirstOrThrow()).views).toBe(0);

        await schema().table("mig_notes", (table) => {
            table.dropIndex(["author", "views"]);
            table.dropIndex(["author"]);
            table.dropColumn("author");
        });
        expect(await schema().hasColumn("mig_notes", "author")).toBe(false);

        if (dialect === "sqlite") {
            await expect(
                schema().table("mig_notes", (table) => {
                    table.string("heading", 50).change();
                })
            ).rejects.toThrow(/SQLite can't change a column/);
        } else {
            await schema().table("mig_notes", (table) => {
                table.string("heading", 50).nullable().change();
            });
            await kysely().insertInto("mig_notes").values({ heading: "A heading longer than ten" }).execute();
            await kysely().insertInto("mig_notes").values({ heading: null }).execute();
        }
        await schema().rename("mig_notes", "mig_renamed");
        expect(await schema().hasTable("mig_renamed")).toBe(true);
    });

    it("adds a foreign key with a new column on an existing table, on SQLite too", async () => {
        await schema().create("mig_parents", (table) => {
            table.id();
        });
        await schema().create("mig_children", (table) => {
            table.id();
        });
        await schema().table("mig_children", (table) => {
            table.foreignId("mig_parent_id").nullable().constrained().nullOnDelete();
        });
        // the database assigns the ids (SQL Server refuses explicit values for an identity column)
        await (dialect === "mysql" ? kysely().insertInto("mig_parents").values({}) : kysely().insertInto("mig_parents").defaultValues()).execute();
        const parent = (await kysely().selectFrom("mig_parents").select("id").executeTakeFirstOrThrow()).id;
        await kysely().insertInto("mig_children").values({ mig_parent_id: parent }).execute();
        await expect(kysely().insertInto("mig_children").values({ mig_parent_id: 99 }).execute()).rejects.toThrow();
        await kysely().deleteFrom("mig_parents").execute();
        expect((await kysely().selectFrom("mig_children").select("mig_parent_id").executeTakeFirstOrThrow()).mig_parent_id).toBeNull();
    });
});
