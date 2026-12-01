import { describe, expect, it } from "vitest";
import { sql } from "kysely";
import { column, db, Hash, Model, Collection } from "folio-orm";
import { useDatabase } from "#tests/support/db";

useDatabase();

/*
 * Two column settings of a model made by Model.define(): .hidden(), which leaves a column out of toJSON() and plain
 * rows, and .mutate(), which normalises each value as it is set.
 */

/** How often the name's mutator has run. */
let nameMutations = 0;

/** Customers with a trimmed name, a normalised email and a hidden BVN. */
class Customer extends Model.define("bank_customers", {
    id: column.uuid(),
    name: column
        .string()
        .fillable()
        .mutate((value) => {
            nameMutations++;

            return value.trim();
        }),
    email: column
        .string()
        .fillable()
        .mutate((value) => value.trim().toLowerCase()),
    bvn: column.string().nullable().fillable().hidden(),
    tier: column.string().default("basic").fillable(),
    settings: column.json<{ theme?: string }>().nullable().fillable(),
    ...column.timestamps(),
    ...column.softDeletes()
}) {
    declare accounts: Collection<Account>;

    /**
     * The customer's accounts.
     */
    relations() {
        return { accounts: this.hasMany(() => Account, "customer_id") };
    }
}

/** Accounts with a number written without spaces, a hidden status and a hidden, trimmed, hashed PIN. */
class Account extends Model.define("bank_accounts", {
    id: column.id(),
    customer_id: column.uuid().fillable(),
    number: column
        .string()
        .fillable()
        .mutate((value) => value.replace(/\s/g, "")),
    type: column.string().fillable(),
    status: column.string().hidden().default("active"),
    balance: column
        .decimal(2)
        .fillable()
        .mutate((value) => (typeof value === "string" ? value.replace(/,/g, "") : value)),
    is_dormant: column.boolean().default(false),
    opened_on: column.date().nullable().fillable(),
    pin: column
        .string()
        .nullable()
        .fillable()
        .hidden()
        .mutate((value) => (value === null ? null : value.trim()))
        .hashed(),
    roles: column.json<string[]>().nullable().fillable(),
    ...column.timestamps()
}) {
    declare customer: Customer | null;

    /**
     * The account's customer.
     */
    relations() {
        return { customer: this.belongsTo(() => Customer, "customer_id") };
    }
}

/**
 * Anna with her BVN, and her savings account with a PIN.
 */
async function seed() {
    const anna = await Customer.create({ name: "Anna Smith", email: "anna@example.com", bvn: "22212345678" });
    const account = await Account.create({ customer_id: anna.id, number: "3000000001", type: "savings", balance: "100.00", pin: "1234" });

    return { anna, account };
}

describe("column.hidden()", () => {
    it("puts the column on the class's hidden list", () => {
        expect([...Customer.hidden]).toEqual(["bvn"]);
        expect([...Account.hidden]).toEqual(["status", "pin"]);
    });

    it("leaves the column out of toJSON() and JSON.stringify(), and the model still holds it", async () => {
        const { anna } = await seed();

        const read = await Customer.findOrFail(anna.id);

        expect(read.bvn).toBe("22212345678");
        expect(read.toJSON()).not.toHaveProperty("bvn");
        expect(JSON.parse(JSON.stringify(read))).not.toHaveProperty("bvn");
        expect(read.toJSON().name).toBe("Anna Smith");
    });

    it("leaves the column out of a related model's output", async () => {
        const { anna } = await seed();

        const read = await Customer.with("accounts").findOrFail(anna.id);
        const account = (read.toJSON().accounts as Record<string, unknown>[])[0]!;

        expect(account.number).toBe("3000000001");
        expect(account).not.toHaveProperty("pin");
        expect(account).not.toHaveProperty("status");
    });

    it("leaves the column out of plain rows, the rows of a loaded relation and a select that names it", async () => {
        const { anna } = await seed();

        const rows = await Account.query().with("customer").plain().get();
        const named = await Customer.query().select("id", "name", "bvn").plain().first();

        expect(rows[0]!.number).toBe("3000000001");
        expect(Object.keys(rows[0]!)).not.toContain("pin");
        expect(Object.keys(rows[0]!)).not.toContain("status");
        expect(Object.keys(rows[0]!.customer!)).not.toContain("bvn");
        expect(named).toEqual({ id: anna.id, name: "Anna Smith" });
    });

    it("makeVisible() shows the column on one model", async () => {
        const { anna } = await seed();

        const read = await Customer.findOrFail(anna.id);
        const other = await Customer.findOrFail(anna.id);

        expect(read.makeVisible("bvn").toJSON().bvn).toBe("22212345678");
        expect(other.toJSON()).not.toHaveProperty("bvn");
    });

    it("gives a new column and leaves the one it was called on as it was", () => {
        const plain = column.string();

        const hidden = plain.hidden();

        expect(hidden).not.toBe(plain);
        expect(hidden.settings.hidden).toBe(true);
        expect(plain.settings.hidden).toBe(false);
        expect(column.string().hidden().nullable().fillable().settings).toMatchObject({ hidden: true, fillable: true });
    });
});

describe("column.mutate()", () => {
    it("normalises a value given to create(), and the normalised value is stored", async () => {
        const anna = await Customer.create({ name: "  Anna Smith  ", email: " ANNA@Example.com " });

        const stored = await sql<{ name: string; email: string }>`select name, email from bank_customers where id = ${anna.id}`.execute(db());

        expect([anna.name, anna.email]).toEqual(["Anna Smith", "anna@example.com"]);
        expect(stored.rows[0]).toEqual({ name: "Anna Smith", email: "anna@example.com" });
    });

    it("normalises a value given to fill(), update() and setAttribute() straight away", async () => {
        const { anna } = await seed();

        anna.fill({ email: " BELLA@Example.com " });

        expect(anna.email).toBe("bella@example.com");

        anna.setAttribute("email", " CHRIS@Example.com ");

        expect(anna.email).toBe("chris@example.com");

        await anna.update({ email: "  DAN@Example.com" });

        expect(anna.email).toBe("dan@example.com");
        expect((await Customer.findOrFail(anna.id)).email).toBe("dan@example.com");
    });

    it("normalises a value assigned to the property when the model is saved", async () => {
        const { anna } = await seed();

        anna.name = "  Anna Jones  ";

        expect(anna.name).toBe("  Anna Jones  ");

        await anna.save();

        expect(anna.name).toBe("Anna Jones");
        expect((await Customer.findOrFail(anna.id)).name).toBe("Anna Jones");
    });

    it("runs once on every value written", async () => {
        nameMutations = 0;

        const anna = await Customer.create({ name: " Anna ", email: "anna@example.com" });

        expect(nameMutations).toBe(1);

        anna.fill({ name: " Anna Smith " });
        await anna.save();

        expect(nameMutations).toBe(2);

        anna.name = " Anna Jones ";
        await anna.save();
        await anna.save();

        expect(nameMutations).toBe(3);
    });

    it("doesn't run on values read from the database", async () => {
        const { anna } = await seed();
        await sql`update bank_customers set name = ${"  Anna  "} where id = ${anna.id}`.execute(db());
        nameMutations = 0;

        const read = await Customer.findOrFail(anna.id);

        expect(read.name).toBe("  Anna  ");
        expect(nameMutations).toBe(0);
        expect(read.isDirty()).toBe(false);
    });

    it("doesn't run on a query's values", async () => {
        await seed();

        expect(await Customer.where("email", " ANNA@example.com ").first()).toBeNull();
        expect(await Customer.where("email", "anna@example.com").count()).toBe(1);
    });

    it("runs before the column's cast: a decimal is fixed to its scale after it", async () => {
        const { account } = await seed();

        account.fill({ number: "30 0000 0002" });
        account.forceFill({ balance: "1,234.5" });

        expect(account.number).toBe("3000000002");
        expect(account.balance).toBe("1234.50");
    });

    it("runs before a hashed column's hash", async () => {
        const { account } = await seed();

        account.fill({ pin: " 4321 " });
        await account.save();

        const read = await Account.findOrFail(account.id);

        expect(Hash.check("4321", read.pin!)).toBe(true);
    });

    it("gives a new column and leaves the one it was called on as it was", () => {
        const plain = column.string();

        const mutated = plain.mutate((value) => value.trim());

        expect(mutated).not.toBe(plain);
        expect(plain.settings.mutator).toBeUndefined();
        expect(typeof mutated.settings.mutator).toBe("function");
    });
});
