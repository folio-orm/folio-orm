import { describe, expect, it } from "vitest";
import { column, ColumnCollisionException, db, Model } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { User } from "#tests/support/models";
import { schema, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Mass assignment: input objects are never changed; keys named like object internals (length, constructor, __proto__)
 * from a request body neither pollute a prototype nor become attributes; a mistyped column never widens a query; and a
 * model passed where attributes are expected.
 */

/** Parts: a column named length, which every function has too. */
class Part extends Model.define("parts", {
    id: column.id(),
    length: column.integer().fillable(),
    label: column.string().nullable().fillable()
}) {}

useOwnTables(["parts", "odd_parts"], async () => {
    await schema().create("parts", (t) => {
        t.id();
        t.integer("length");
        t.string("label").nullable();
    });
    await schema().create("odd_parts", (t) => {
        t.id();
        t.integer("length");
        t.string("constructor").nullable();
    });
});

const now = new Date("2026-01-01T00:00:00Z");

/**
 * A request body as JSON.parse() gives it: __proto__ and constructor are its own keys, not the object's prototype.
 */
function requestBody(): never {
    return JSON.parse('{"name":"Eve","email":"eve@example.com","__proto__":{"is_admin":true},"constructor":{"x":1}}') as never;
}

describe("input objects are never changed", () => {
    it("create() takes a frozen object", async () => {
        const attributes = Object.freeze({ name: "Anna", email: "anna@example.com" });

        const user = await User.create(attributes);

        expect(user.name).toBe("Anna");
        expect(attributes).toEqual({ name: "Anna", email: "anna@example.com" });
    });

    it("insert(), upsert() and insertOrIgnore() leave their rows as they were", async () => {
        const rows = [
            { name: "Bella", email: "bella@example.com", created_at: now, updated_at: now },
            { name: "Chris", email: "chris@example.com", created_at: now, updated_at: now }
        ];
        const copy = structuredClone(rows);

        await User.insert(rows);
        await User.upsert(rows, "email", ["name"]);
        await User.query().insertOrIgnore(rows);

        expect(rows).toEqual(copy);
    });

    it("where() objects are left as they were after get() and update()", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });
        const where = { status: "active" };

        await User.where(where).get();
        await User.where(where).update({ votes: 1 });

        expect(where).toEqual({ status: "active" });
    });
});

describe("keys named like object internals", () => {
    it("a column named length is written and read as a column", async () => {
        const part = await Part.create({ length: 10 });

        expect((await Part.findOrFail(part.id)).length).toBe(10);

        const rows = await db()
            .selectFrom("parts" as never)
            .selectAll()
            .execute();
        expect(Object.keys(rows[0] as object).sort()).toEqual(["id", "label", "length"]);
    });

    it("a column named constructor is refused loudly", async () => {
        await db()
            .insertInto("odd_parts" as never)
            .values({ length: 1, constructor: "x" } as never)
            .execute();

        class OddPart extends Model.define("odd_parts", { id: column.id(), length: column.integer().fillable() }) {}

        await expect(OddPart.query().first()).rejects.toThrow(ColumnCollisionException);
        expect(() => Model.unguarded(() => new OddPart().fill({ constructor: "y" } as never))).toThrow(ColumnCollisionException);
    });

    it("a __proto__ key from JSON never changes a prototype: forceCreate() and an unguarded fill() refuse it, fill() drops it", async () => {
        const body = JSON.parse('{"length": 3, "__proto__": {"admin": true}}') as Record<string, unknown>;

        await expect(Part.forceCreate(body as never)).rejects.toThrow(ColumnCollisionException);
        expect(() => Model.unguarded(() => new Part().fill(body as never))).toThrow(ColumnCollisionException);

        const part = new Part().fill(body as never);
        expect(Object.getPrototypeOf(part.getAttributes())).toBe(Object.prototype);
        expect(part.getAttributes()).toEqual({ length: 3 });

        expect(({} as Record<string, unknown>).admin).toBeUndefined();
        expect(await Part.count()).toBe(0);
    });

    it("create() with __proto__ and constructor keys from a request body pollutes nothing", async () => {
        const user = await User.create(requestBody());

        expect(user).toBeInstanceOf(User);
        expect(Object.getPrototypeOf(user)).toBe(User.prototype);
        expect((await user.fresh())!.is_admin).toBe(false);
        expect(({} as Record<string, unknown>).is_admin).toBeUndefined();
    });

    it("forceCreate() with __proto__ and constructor keys from a request body is refused, and pollutes nothing", async () => {
        await expect(User.forceCreate(requestBody())).rejects.toThrow(ColumnCollisionException);

        expect(({} as Record<string, unknown>).is_admin).toBeUndefined();
        expect(await User.count()).toBe(0);
    });
});

describe("unknown keys from a request body", () => {
    it("where() with a mistyped column fails, never returns every user", async () => {
        await User.create({ name: "Eve", email: "eve@example.com" });
        await User.create({ name: "Fay", email: "fay@example.com" });
        const filters = JSON.parse('{"nmae":"Eve"}') as never;

        await expect(User.where(filters).get()).rejects.toThrow();
    });
});

describe("a model passed where attributes are expected", () => {
    it("updateOrCreate() with a model as the values updates the existing row, never inserts a second", async () => {
        await User.create({ name: "Anna", email: "anna@example.com" });
        const draft = new User().fill({ name: "Anna B", email: "anna@example.com" });

        await User.updateOrCreate({ email: "anna@example.com" }, draft as never);

        expect(await User.where("email", "anna@example.com").count()).toBe(1);
        expect((await User.where("email", "anna@example.com").firstOrFail()).name).toBe("Anna B");
    });
});
