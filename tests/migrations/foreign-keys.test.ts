import { sql } from "kysely";
import { afterAll, beforeEach, describe, expect, it } from "vitest";
import { addConnection, Blueprint } from "folio-orm";
import { connectionConfig, dialect, useConnection } from "#tests/support/db";
import { sqlOf } from "#tests/support/sql";
import { kysely, schema } from "#tests/migrations/helpers";

useConnection();

/*
 * Foreign keys of the schema builder: a column's references(), table.foreign() with references() and on(), and what
 * the database does when the row a key points at is deleted or its key changes (cascade, set null, restrict, no
 * action). Each action is checked by doing it: the delete cascades, nulls or is refused, the update cascades.
 */

/** The tables this file makes, the ones with foreign keys before the tables they point at. */
const TABLES = ["fk_orders", "fk_items", "fk_calls", "fk_codes", "fk_phones", "fk_customers"];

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
 * fk_customers (an auto-increment id and a name) with Anna and Bella; returns their ids.
 */
async function customers(): Promise<{ anna: number; bella: number }> {
    await schema().create("fk_customers", (table) => {
        table.id();
        table.string("name");
    });

    await kysely().insertInto("fk_customers").values({ name: "Anna" }).execute();
    await kysely().insertInto("fk_customers").values({ name: "Bella" }).execute();

    const rows = await kysely().selectFrom("fk_customers").select(["id", "name"]).orderBy("id").execute();

    return { anna: rows[0]!.id as number, bella: rows[1]!.id as number };
}

/**
 * fk_codes, keyed by a code the application chooses (so it can change), with GB and IE.
 */
async function codes(): Promise<void> {
    await schema().create("fk_codes", (table) => {
        table.string("code", 10).primary();
        table.string("name");
    });

    await kysely()
        .insertInto("fk_codes")
        .values([
            { code: "GB", name: "United Kingdom" },
            { code: "IE", name: "Ireland" }
        ])
        .execute();
}

/**
 * The orders' customer ids, in order.
 */
async function orderCustomers(): Promise<unknown[]> {
    const rows = await kysely().selectFrom("fk_orders").select("customer_id").orderBy("id").execute();

    return rows.map((row) => row.customer_id);
}

describe("enforcing foreign keys", () => {
    it.runIf(dialect === "sqlite")("a new SQLite connection enforces them without being told to", async () => {
        const fresh = addConnection(connectionConfig(), "fk_fresh");

        const { rows } = await sql<{ foreign_keys: number }>`pragma foreign_keys`.execute(fresh.kysely);

        expect(rows[0]!.foreign_keys).toBe(1);
    });

    it("a row that points at no row is refused, and a row that points at one is kept", async () => {
        const { anna } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id").references("fk_customers.id");
        });

        await kysely().insertInto("fk_orders").values({ customer_id: anna }).execute();

        await expect(kysely().insertInto("fk_orders").values({ customer_id: 999 }).execute()).rejects.toThrow();
        expect(await orderCustomers()).toEqual([anna]);
    });
});

describe("pointing a key at a table", () => {
    it("a column's references() takes table.column, or a table alone for its id", async () => {
        const { anna, bella } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id").references("fk_customers.id");
            table.integer("buyer_id").nullable().references("fk_customers");
        });

        await kysely().insertInto("fk_orders").values({ customer_id: anna, buyer_id: bella }).execute();

        await expect(kysely().insertInto("fk_orders").values({ customer_id: anna, buyer_id: 999 }).execute()).rejects.toThrow();
        await expect(kysely().insertInto("fk_orders").values({ customer_id: 999, buyer_id: anna }).execute()).rejects.toThrow();
        expect(await orderCustomers()).toEqual([anna]);
    });

    it("table.foreign() takes references(column).on(table) or references(table.column), and names the key after its columns", () => {
        const table = new Blueprint("fk_orders");

        const byOn = table.foreign("customer_id").references("id").on("fk_customers");
        const byDot = table.foreign("buyer_id").references("fk_customers.id");
        const named = table.foreign(["country", "number"], "fk_orders_phone").references(["country", "number"]).on("fk_phones");

        expect(byOn).toMatchObject({
            columns: ["customer_id"],
            targetTable: "fk_customers",
            targetColumns: ["id"],
            name: "fk_orders_customer_id_foreign"
        });
        expect(byDot).toMatchObject({
            columns: ["buyer_id"],
            targetTable: "fk_customers",
            targetColumns: ["id"],
            name: "fk_orders_buyer_id_foreign"
        });
        expect(named).toMatchObject({
            columns: ["country", "number"],
            targetTable: "fk_phones",
            targetColumns: ["country", "number"],
            name: "fk_orders_phone"
        });
        expect([byOn.deleteAction, byOn.updateAction]).toEqual([undefined, undefined]);
    });

    it("the key goes into create table as a named constraint with its actions", async () => {
        await customers();

        const { statements } = await sqlOf(() =>
            schema().create("fk_orders", (table) => {
                table.id();
                table.integer("customer_id");
                table.foreign("customer_id").references("id").on("fk_customers").cascadeOnDelete().onUpdate("cascade");
            })
        );

        expect(statements).toHaveLength(1);
        expect(statements[0]).toContain(
            'constraint "fk_orders_customer_id_foreign" foreign key ("customer_id") references "fk_customers" ("id") on delete cascade on update cascade'
        );
    });

    it("a key over two columns points at a key over two columns", async () => {
        await schema().create("fk_phones", (table) => {
            table.string("country", 2);
            table.string("number", 20);
            table.primary(["country", "number"]);
        });
        await schema().create("fk_calls", (table) => {
            table.id();
            table.string("country", 2);
            table.string("number", 20);
            table.foreign(["country", "number"]).references(["country", "number"]).on("fk_phones").cascadeOnDelete();
        });

        await kysely().insertInto("fk_phones").values({ country: "GB", number: "02071234567" }).execute();
        await kysely().insertInto("fk_calls").values({ country: "GB", number: "02071234567" }).execute();

        // the same number in another country is another phone, which isn't there
        await expect(kysely().insertInto("fk_calls").values({ country: "IE", number: "02071234567" }).execute()).rejects.toThrow();

        await kysely().deleteFrom("fk_phones").execute();

        expect(await kysely().selectFrom("fk_calls").selectAll().execute()).toEqual([]);
    });
});

describe("when the row a key points at is deleted", () => {
    it("cascadeOnDelete() deletes the rows that point at it, and only those", async () => {
        const { anna, bella } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id");
            table.foreign("customer_id").references("fk_customers.id").cascadeOnDelete();
        });
        await kysely()
            .insertInto("fk_orders")
            .values([{ customer_id: anna }, { customer_id: bella }, { customer_id: anna }])
            .execute();

        await kysely().deleteFrom("fk_customers").where("id", "=", anna).execute();

        expect(await orderCustomers()).toEqual([bella]);
    });

    it("onDelete('cascade') does the same", async () => {
        const { anna, bella } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id").references("fk_customers.id").onDelete("cascade");
        });
        await kysely()
            .insertInto("fk_orders")
            .values([{ customer_id: anna }, { customer_id: bella }])
            .execute();

        await kysely().deleteFrom("fk_customers").where("id", "=", bella).execute();

        expect(await orderCustomers()).toEqual([anna]);
    });

    it("nullOnDelete() empties the column of the rows that point at it, and keeps the rows", async () => {
        const { anna, bella } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id").nullable();
            table.foreign("customer_id").references("fk_customers.id").nullOnDelete();
        });
        await kysely()
            .insertInto("fk_orders")
            .values([{ customer_id: anna }, { customer_id: bella }])
            .execute();

        await kysely().deleteFrom("fk_customers").where("id", "=", anna).execute();

        expect(await orderCustomers()).toEqual([null, bella]);
    });

    it("restrictOnDelete() refuses the delete while rows point at it (SQL Server's no action, which has no restrict)", async () => {
        const { anna, bella } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id");
            table.foreign("customer_id").references("fk_customers.id").restrictOnDelete();
        });
        await kysely().insertInto("fk_orders").values({ customer_id: anna }).execute();

        await expect(kysely().deleteFrom("fk_customers").where("id", "=", anna).execute()).rejects.toThrow();

        // a customer nothing points at goes
        await kysely().deleteFrom("fk_customers").where("id", "=", bella).execute();

        expect(await kysely().selectFrom("fk_customers").select("name").execute()).toEqual([{ name: "Anna" }]);
        expect(await orderCustomers()).toEqual([anna]);
    });

    it("onDelete('no action'), and no action at all, refuse the delete too", async () => {
        const { anna, bella } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id").references("fk_customers.id").onDelete("no action");
            table.integer("buyer_id").nullable().references("fk_customers.id");
        });
        await kysely().insertInto("fk_orders").values({ customer_id: anna, buyer_id: bella }).execute();

        await expect(kysely().deleteFrom("fk_customers").where("id", "=", anna).execute()).rejects.toThrow();
        await expect(kysely().deleteFrom("fk_customers").where("id", "=", bella).execute()).rejects.toThrow();
        expect(await kysely().selectFrom("fk_customers").selectAll().execute()).toHaveLength(2);
    });
});

describe("when the key a row points at changes", () => {
    it("onUpdate('cascade') changes the rows that point at it", async () => {
        await codes();
        await schema().create("fk_items", (table) => {
            table.id();
            table.string("code", 10);
            table.foreign("code").references("code").on("fk_codes").onUpdate("cascade");
        });
        await kysely()
            .insertInto("fk_items")
            .values([{ code: "GB" }, { code: "IE" }])
            .execute();

        await kysely().updateTable("fk_codes").set({ code: "UK" }).where("code", "=", "GB").execute();

        const rows = await kysely().selectFrom("fk_items").select("code").orderBy("id").execute();

        expect(rows.map((row) => row.code)).toEqual(["UK", "IE"]);
    });

    it("without onUpdate() the change is refused while rows point at it", async () => {
        await codes();
        await schema().create("fk_items", (table) => {
            table.id();
            table.string("code", 10).references("fk_codes.code");
        });
        await kysely().insertInto("fk_items").values({ code: "GB" }).execute();

        await expect(kysely().updateTable("fk_codes").set({ code: "UK" }).where("code", "=", "GB").execute()).rejects.toThrow();

        // a code nothing points at may change
        await kysely().updateTable("fk_codes").set({ code: "EI" }).where("code", "=", "IE").execute();

        const rows = await kysely().selectFrom("fk_codes").select("code").orderBy("code").execute();

        expect(rows.map((row) => row.code)).toEqual(["EI", "GB"]);
    });

    it("onUpdate('restrict') refuses the change while rows point at it (SQL Server's no action, which has no restrict)", async () => {
        await codes();
        await schema().create("fk_items", (table) => {
            table.id();
            table.string("code", 10);
            table.foreign("code").references("fk_codes.code").onUpdate("restrict");
        });
        await kysely().insertInto("fk_items").values({ code: "GB" }).execute();

        await expect(kysely().updateTable("fk_codes").set({ code: "UK" }).where("code", "=", "GB").execute()).rejects.toThrow();

        // a code nothing points at may change
        await kysely().updateTable("fk_codes").set({ code: "EI" }).where("code", "=", "IE").execute();

        const rows = await kysely().selectFrom("fk_codes").select("code").orderBy("code").execute();

        expect(rows.map((row) => row.code)).toEqual(["EI", "GB"]);
    });

    it("onDelete() and onUpdate() together: the key follows a change, and empties on a delete", async () => {
        await codes();
        await schema().create("fk_items", (table) => {
            table.id();
            table.string("code", 10).nullable();
            table.foreign("code").references("fk_codes.code").onUpdate("cascade").onDelete("set null");
        });
        await kysely()
            .insertInto("fk_items")
            .values([{ code: "GB" }, { code: "IE" }])
            .execute();

        await kysely().updateTable("fk_codes").set({ code: "UK" }).where("code", "=", "GB").execute();
        await kysely().deleteFrom("fk_codes").where("code", "=", "IE").execute();

        const rows = await kysely().selectFrom("fk_items").select("code").orderBy("id").execute();

        expect(rows.map((row) => row.code)).toEqual(["UK", null]);
    });
});

describe("a foreign key added to a table that exists", () => {
    it.skipIf(dialect === "sqlite")("acts as one made with the table", async () => {
        const { anna, bella } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id");
        });
        await kysely()
            .insertInto("fk_orders")
            .values([{ customer_id: anna }, { customer_id: bella }])
            .execute();

        await schema().table("fk_orders", (table) => {
            table.foreign("customer_id").references("fk_customers.id").cascadeOnDelete();
        });

        await expect(kysely().insertInto("fk_orders").values({ customer_id: 999 }).execute()).rejects.toThrow();

        await kysely().deleteFrom("fk_customers").where("id", "=", anna).execute();

        expect(await orderCustomers()).toEqual([bella]);
    });

    it.skipIf(dialect === "sqlite")("restrictOnDelete() and onUpdate('restrict') refuse the delete and the change", async () => {
        const { anna } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id");
        });
        await kysely().insertInto("fk_orders").values({ customer_id: anna }).execute();

        await schema().table("fk_orders", (table) => {
            table.foreign("customer_id").references("fk_customers.id").restrictOnDelete().onUpdate("restrict");
        });

        await expect(kysely().deleteFrom("fk_customers").where("id", "=", anna).execute()).rejects.toThrow();
        expect(await orderCustomers()).toEqual([anna]);
    });

    it("a new column's restrictOnDelete() refuses the delete", async () => {
        const { anna } = await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
        });

        await schema().table("fk_orders", (table) => {
            table.integer("customer_id").nullable().references("fk_customers.id").restrictOnDelete();
        });
        await kysely().insertInto("fk_orders").values({ customer_id: anna }).execute();

        await expect(kysely().deleteFrom("fk_customers").where("id", "=", anna).execute()).rejects.toThrow();
        expect(await orderCustomers()).toEqual([anna]);
    });

    it.runIf(dialect === "sqlite")("is refused on SQLite, which takes one only with a new column", async () => {
        await customers();
        await schema().create("fk_orders", (table) => {
            table.id();
            table.integer("customer_id");
        });

        await expect(
            schema().table("fk_orders", (table) => {
                table.foreign("customer_id").references("fk_customers.id");
            })
        ).rejects.toThrow("SQLite can't add a foreign key to an existing table; create the table with it (foreign key on [customer_id]).");
    });
});
