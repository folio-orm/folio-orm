import { describe, expect, expectTypeOf, it } from "vitest";
import { sql } from "kysely";
import { column, db, Encrypter, Hash, Model, type Collection, type QueryOf } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Address, AddressCast } from "#tests/support/models";
import { expectSql } from "#tests/support/sql";

useDatabase();

/** Whether two types are the same type: an exact check that doesn't walk every member of a model type. */
type Same<A, B> = (<T>() => T extends A ? 1 : 2) extends <T>() => T extends B ? 1 : 2 ? true : false;

/*
 * Models made by Model.define(): each describes its own columns, and nothing about their tables is in the registered
 * schema interface.
 */

const Tier = { Basic: "basic", Premium: "premium" } as const;
type Tier = (typeof Tier)[keyof typeof Tier];

class BankCustomer extends Model.define("bank_customers", {
    id: column.uuid(),
    name: column.string().fillable(),
    email: column
        .string()
        .fillable()
        .mutate((v) => v.trim().toLowerCase()),
    bvn: column.string().nullable().fillable().hidden().encrypted(),
    tier: column.enum(Tier).default(Tier.Basic).fillable(),
    settings: column.json<{ statements?: "email" | "paper" }>().nullable().fillable(),
    ...column.timestamps(),
    ...column.softDeletes()
}) {
    /**
     * The model's query methods.
     */
    static override scopes() {
        return this.scope({
            premium: (q) => q.where("tier", Tier.Premium),
            named: (q, name: string) => q.where("name", name),
            withRichAccounts: (q) => q.whereHas("accounts", (accounts) => accounts.where("balance", ">", "1000.00"))
        });
    }

    declare accounts: Collection<BankAccount>;

    /**
     * The customer's accounts.
     */
    relations() {
        return { accounts: this.hasMany(() => BankAccount, "customer_id") };
    }
}

class BankAccount extends Model.define("bank_accounts", {
    id: column.id(),
    customer_id: column.uuid().fillable(),
    number: column.string(),
    type: column.enum(["savings", "current"]).fillable(),
    status: column.enum(["active", "frozen"]).default("active"),
    balance: column.decimal(2).default("0.00"),
    is_dormant: column.boolean().default(false),
    opened_on: column.date().nullable().fillable(),
    pin: column.string().nullable().hidden().hashed(),
    roles: column.enum(["owner", "signatory"]).array().nullable().fillable(),
    ...column.timestamps()
}) {
    /**
     * The model's query methods.
     */
    static override scopes() {
        return this.scope({
            active: (q) => q.where("status", "active"),
            withBalanceAbove: (q, amount: string) => q.where("balance", ">", amount),
            // a scope with an OR in it
            needsReview: (q) => q.where("is_dormant", true).orWhere("status", "frozen"),
            // a scope whose only condition is an orWhere
            orFrozen: (q) => q.orWhere("status", "frozen"),
            // a scope that changes the query in place and returns nothing
            newestFirst: (q) => {
                q.orderBy("id", "desc");
            }
        });
    }

    static #next = 0;

    declare customer: BankCustomer | null;

    /**
     * The account's customer.
     */
    relations() {
        return { customer: this.belongsTo(() => BankCustomer, "customer_id") };
    }

    /**
     * New accounts get the next number.
     */
    static override booted(): void {
        this.creating((account) => {
            account.number ??= `30${String(++BankAccount.#next).padStart(8, "0")}`;
        });
    }

    /**
     * The number with all but its last four digits masked.
     */
    get masked_number(): string {
        return `******${this.number.slice(-4)}`;
    }
}

/**
 * Anna (premium) with a rich savings account and a frozen current one; Bella (basic) with a small one.
 */
async function seed() {
    const anna = await BankCustomer.create({ name: "Anna Smith", email: " ANNA@Example.com ", bvn: "22212345678", tier: Tier.Premium });
    const bella = await BankCustomer.create({ name: "Bella Jones", email: "bella@example.com" });
    const rich = await anna.related("accounts").create({ type: "savings", opened_on: "2026-01-15", roles: ["owner"] });
    await rich.forceFill({ balance: "250000.50" }).save();
    const frozen = await anna.related("accounts").create({ type: "current" });
    await frozen.forceFill({ status: "frozen" }).save();
    await bella.related("accounts").create({ type: "savings" });
    return { anna, bella, rich, frozen };
}

describe("Model.define()", () => {
    it("types and fills from the columns: uuid key, mutator, encryption, defaults, timestamps", async () => {
        const { anna } = await seed();
        expect(anna.id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
        expect(anna.email).toBe("anna@example.com");
        expect(anna.created_at).toBeInstanceOf(Date);

        const read = (await BankCustomer.find(anna.id))!;
        expect(read.bvn).toBe("22212345678");
        expect(read.tier).toBe("premium");
        const bella = (await BankCustomer.where("email", "bella@example.com").first())!;
        expect(bella.tier).toBe("basic");

        const stored = await sql<{ bvn: string }>`select bvn from bank_customers where id = ${anna.id}`.execute(db());
        expect(stored.rows[0]!.bvn).not.toBe("22212345678");
        expect(Encrypter.decrypt(stored.rows[0]!.bvn)).toBe("22212345678");

        expect(Object.keys(read.toJSON())).not.toContain("bvn");
        expectTypeOf(read.id).toEqualTypeOf<string>();
        expectTypeOf(read.bvn).toEqualTypeOf<string | null>();
        expectTypeOf(read.tier).toEqualTypeOf<Tier>();
        expectTypeOf(read.settings).toEqualTypeOf<{ statements?: "email" | "paper" } | null>();
        expectTypeOf(read.deleted_at).toEqualTypeOf<Date | null>();
    });

    it("fills a key inside a fillable JSON column", async () => {
        const { anna } = await seed();
        anna.fill({ "settings->statements": "paper" });
        await anna.save();
        expect((await BankCustomer.findOrFail(anna.id)).settings).toEqual({ statements: "paper" });
    });

    it("leaves out columns that aren't fillable", async () => {
        const { anna } = await seed();
        const account = await BankAccount.create({ customer_id: anna.id, type: "savings", balance: "1000000.00" } as never);
        expect(account.balance).toBe("0.00");
        expect((await BankAccount.findOrFail(account.id)).balance).toBe("0.00");
    });

    it("converts each column by its type, reading and writing", async () => {
        const { rich } = await seed();
        const read = await BankAccount.findOrFail(rich.id);
        expect(read.id).toBe(rich.id);
        expect(read.balance).toBe("250000.50");
        expect(read.is_dormant).toBe(false);
        expect(read.opened_on).toEqual(new Date("2026-01-15T00:00:00.000Z"));
        expect(read.roles).toEqual(["owner"]);
        expect(read.status).toBe("active");
        expect(read.masked_number).toBe(`******${read.number.slice(-4)}`);

        read.is_dormant = true;
        read.balance = "12.5";
        await read.save();
        const again = await BankAccount.findOrFail(rich.id);
        expect(again.is_dormant).toBe(true);
        expect(again.balance).toBe("12.50");

        expectTypeOf(read.id).toEqualTypeOf<number>();
        expectTypeOf(read.balance).toEqualTypeOf<string>();
        expectTypeOf(read.is_dormant).toEqualTypeOf<boolean>();
        expectTypeOf(read.opened_on).toEqualTypeOf<Date | null>();
        expectTypeOf(read.type).toEqualTypeOf<"savings" | "current">();
        expectTypeOf(read.roles).toEqualTypeOf<("owner" | "signatory")[] | null>();
    });

    it("checks enum values when they're set, not when rows are read", async () => {
        const { rich } = await seed();
        expect(() => rich.fill({ type: "loan" as never })).toThrow(/not a valid value/);

        await sql`update bank_accounts set type = 'legacy' where id = ${rich.id}`.execute(db());
        expect((await BankAccount.findOrFail(rich.id)).type).toBe("legacy");
    });

    it("hashes and hides the pin", async () => {
        const { rich } = await seed();
        rich.pin = "1234";
        await rich.save();
        const read = await BankAccount.findOrFail(rich.id);
        expect(read.pin).not.toBe("1234");
        expect(Hash.check("1234", read.pin!)).toBe(true);
        expect(Object.keys(read.toJSON())).not.toContain("pin");
    });

    it("soft-deletes when the columns include column.softDeletes()", async () => {
        const { bella } = await seed();
        await bella.delete();
        expect(bella.deleted_at).toBeInstanceOf(Date);
        expect(await BankCustomer.find(bella.id)).toBeNull();
        const trashed = (await BankCustomer.withTrashed().find(bella.id))!;
        await trashed.restore();
        expect(await BankCustomer.find(bella.id)).not.toBeNull();
    });

    it("runs the scopes written in the model, on queries, relation queries and in whereHas()", async () => {
        const { anna } = await seed();
        const active = await BankAccount.query().active().withBalanceAbove("100.00").get();
        expect(active.map((a) => a.balance)).toEqual(["250000.50"]);
        expect((await BankAccount.query().newestFirst().get()).map((a) => a.id)).toEqual([3, 2, 1]);

        expect((await BankCustomer.query().premium().named("Anna Smith").first())?.id).toBe(anna.id);
        expect((await anna.related("accounts").active().get()).length).toBe(1);
        expect(
            (await BankCustomer.whereHas("accounts", (q: QueryOf<typeof BankAccount>) => q.active().withBalanceAbove("1000.00")).get()).map(
                (c) => c.name
            )
        ).toEqual(["Anna Smith"]);
        expect((await BankCustomer.query().withRichAccounts().get()).map((c) => c.name)).toEqual(["Anna Smith"]);
    });

    it("keeps a scope's orWhere inside the scope, after a where(), on a relation query and in whereHas()", async () => {
        const { bella, frozen } = await seed();

        expect((await BankAccount.query().needsReview().get()).map((a) => a.id)).toEqual([frozen.id]);
        expect(await BankAccount.where("customer_id", bella.id).needsReview().get()).toHaveLength(0);

        expect(await bella.related("accounts").needsReview().get()).toHaveLength(0);

        const customers = await BankCustomer.whereHas("accounts", (q: QueryOf<typeof BankAccount>) => q.needsReview()).get();
        expect(customers.map((c) => c.name)).toEqual(["Anna Smith"]);
    });

    it("joins a scope that starts with orWhere to the conditions before it with OR, and keeps a relation's key", async () => {
        const { anna, bella, rich, frozen } = await seed();

        await expectSql(
            () => BankAccount.where("customer_id", bella.id).orFrozen().get(),
            'select "bank_accounts".* from "bank_accounts" where "customer_id" = ? or "status" = ?'
        );
        expect((await BankAccount.where("customer_id", bella.id).orFrozen().orderBy("id").get()).map((a) => a.id)).toEqual([frozen.id, 3]);
        expect((await BankAccount.where("customer_id", anna.id).orFrozen().orderBy("id").get()).map((a) => a.id)).toEqual([rich.id, frozen.id]);

        // a relation's key holds: the scope's OR stays inside the customer's accounts
        expect(await bella.related("accounts").orFrozen().get()).toHaveLength(0);
        expect((await anna.related("accounts").where("type", "savings").orFrozen().orderBy("id").get()).map((a) => a.id)).toEqual([
            rich.id,
            frozen.id
        ]);
    });

    it("brackets a scope's conditions, and the conditions before it, each when they hold an OR", async () => {
        const { rich } = await seed();

        await expectSql(
            () => BankAccount.where("status", "frozen").orWhere("type", "savings").active().get(),
            'select "bank_accounts".* from "bank_accounts" where ("status" = ? or "type" = ?) and "status" = ?'
        );
        expect((await BankAccount.where("status", "frozen").orWhere("type", "savings").active().orderBy("id").get()).map((a) => a.id)).toEqual([
            rich.id,
            3
        ]);

        await expectSql(
            () => BankAccount.where("type", "current").needsReview().get(),
            'select "bank_accounts".* from "bank_accounts" where "type" = ? and ("is_dormant" = ? or "status" = ?)'
        );
        await expectSql(
            () =>
                BankAccount.where("type", "current")
                    .orWhere((q) => q.orFrozen().active())
                    .get(),
            'select "bank_accounts".* from "bank_accounts" where "type" = ? or ("status" = ? and "status" = ?)'
        );
    });

    it("chains when() and unless() with the scopes; the value when() passes is typed as present", async () => {
        await seed();
        const filters = (): { type?: "savings" | "current"; min: string | null } => ({ type: "savings", min: null });
        const { type, min } = filters();
        const accounts = await BankAccount.query()
            .when(type, (q, value) => q.where("type", value))
            .when(min, (q, value) => q.withBalanceAbove(value))
            .active()
            .unless(min, (q) => q.orderBy("id"))
            .get();
        expect(accounts.map((a) => [a.id, a.type])).toEqual([
            [1, "savings"],
            [3, "savings"]
        ]);
    });

    it("keeps a value spread over several columns as a column of its own: column.cast() with a multiple cast", async () => {
        class Parcel extends Model.define("shipments", {
            id: column.uuid(),
            item_id: column.uuid().fillable(),
            address_line: column.string().nullable(),
            address_city: column.string().nullable(),
            address: column.cast(AddressCast).fillable(),
            ...column.timestamps()
        }) {}
        const parcel = await Parcel.create({ item_id: "0b2f4a3e-5b7c-4d1e-9f00-1a2b3c4d5e6f", address: new Address("1 High Street", "London") });
        expect(parcel.address_line).toBe("1 High Street");
        const read = await Parcel.findOrFail(parcel.id);
        expect(read.address).toEqual(new Address("1 High Street", "London"));
        expectTypeOf(read.address).toEqualTypeOf<Address | null>();
        read.address = new Address("2 Broad Street", "London");
        await read.save();
        expect((await Parcel.findOrFail(parcel.id)).address_line).toBe("2 Broad Street");
    });

    it("refuses a scope named like a query method", () => {
        class Clash extends Model.define("bank_accounts", { id: column.id() }) {
            /**
             * The model's query methods.
             */
            static override scopes() {
                return this.scope({ where: (q) => q });
            }
        }
        expect(() => Clash.query()).toThrow(/scope \[where\] of \[Clash\] has the name of a query method/);
    });

    it("loads relations and reads plain rows, hidden columns left out", async () => {
        await seed();
        const customers = await BankCustomer.with("accounts").orderBy("name").get();
        expect(customers.map((c) => c.accounts.length)).toEqual([2, 1]);
        expectTypeOf<Same<(typeof customers)[number]["accounts"], Collection<BankAccount>>>().toEqualTypeOf<true>();

        const rows = await BankAccount.query().with("customer").orderBy("id").plain().get();
        expect(rows[0]!.balance).toBe("250000.50");
        expect(rows[0]!.customer?.name).toBe("Anna Smith");
        expect(Object.keys(rows[0]!)).not.toContain("pin");
        expect(Object.keys(rows[0]!.customer!)).not.toContain("bvn");
    });

    it("works out its settings from the columns", () => {
        expect(BankAccount.primaryKey).toBe("id");
        expect(BankAccount.incrementing).toBe(true);
        expect(BankAccount.hasIntegerKey()).toBe(true);
        expect(BankCustomer.keyType).toBe("string");
        expect(BankCustomer.incrementing).toBe(false);
        expect(BankCustomer.hasIntegerKey()).toBe(false);
        expect(BankCustomer.softDeletes).toBe(true);
        expect(BankAccount.softDeletes).toBeUndefined();
        expect([...BankAccount.fillable]).toEqual(["customer_id", "type", "opened_on", "roles"]);
        expect([...BankCustomer.hidden]).toEqual(["bvn"]);
        expect(dialect).toBeTruthy();
    });

    it("rejects column settings that make no sense, when the class is defined", () => {
        expect(() => column.integer().hashed()).toThrow(/Only a string column can be hashed/);
        expect(() => column.boolean().encrypted()).toThrow(/Only a string or JSON column can be encrypted/);
        expect(() => Model.define("bank_accounts", { a: column.id(), b: column.uuid().primary() })).toThrow(/more than one primary key/);
    });
});

/**
 * Mistakes that must not compile (checked by `npm run typecheck`, never run).
 */
export async function mistakes() {
    // @ts-expect-error a scope's argument has its type
    BankAccount.query().withBalanceAbove(100);
    // @ts-expect-error no such scope
    BankAccount.query().dormant();
    // @ts-expect-error the scopes of one model aren't on another's queries
    BankCustomer.query().active();
    // the scopes keep the model's type
    const _loaded = await BankAccount.query().with("customer").active().first();
    expectTypeOf<Same<NonNullable<typeof _loaded>["customer"], BankCustomer | null>>().toEqualTypeOf<true>();
}
