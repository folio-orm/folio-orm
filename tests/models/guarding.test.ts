import { afterEach, describe, expect, it } from "vitest";
import { column, MassAssignmentException, Model } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";

useDatabase();

/*
 * Mass assignment: the fillable and guarded columns a model reports (getFillable, getGuarded), whether fill() may set
 * a key (isFillable, isGuarded, totallyGuarded), and the global switch that lifts the rules (unguard, reguard,
 * isUnguarded).
 */

afterEach(() => {
    Model.reguard();
});

/** A model over the countries table that guards every column: no fillable, guarded `["*"]`. */
class Locked extends Model.table("countries") {
    static override timestamps = false;
}

/** A model over the users table that guards two columns and lets fill() set the rest. */
class Member extends Model.table("users") {
    static override guarded: readonly string[] = ["is_admin", "balance"];
    static override casts = { settings: "json" } as const;
}

/** A model over the users table that guards nothing, with its settings as JSON. */
class Open extends Model.table("users") {
    static override guarded: readonly string[] = [];
    static override casts = { settings: "json" } as const;
}

/** A customer that describes its own columns, marking the fillable ones. */
class BankCustomer extends Model.define("bank_customers", {
    id: column.uuid(),
    name: column.string().fillable(),
    email: column.string().fillable(),
    bvn: column.string().nullable().hidden(),
    tier: column.string().default("basic"),
    settings: column.json<{ statements?: string }>().nullable().fillable(),
    ...column.timestamps()
}) {}

describe("getFillable", () => {
    it("lists the columns fill() may set", () => {
        expect(new User().getFillable()).toEqual(User.fillable);
        expect(new Post().getFillable()).toEqual(["user_id", "title", "body", "published_at", "votes"]);
        expect(new Country().getFillable()).toEqual([]);
    });

    it("lists the columns marked fillable on a model that describes its columns", () => {
        expect(new BankCustomer().getFillable()).toEqual(["name", "email", "settings"]);
    });

    it("gives a copy: changing it changes nothing", () => {
        const fillable = new Post().getFillable();

        fillable.push("created_at");

        expect(new Post().getFillable()).not.toContain("created_at");
        expect(new Post().isFillable("created_at")).toBe(false);
    });
});

describe("getGuarded", () => {
    it('lists the guarded columns: ["*"] unless the model says otherwise', () => {
        expect(new User().getGuarded()).toEqual(["*"]);
        expect(new Country().getGuarded()).toEqual([]);
        expect(new Member().getGuarded()).toEqual(["is_admin", "balance"]);
    });

    it("gives a copy: changing it changes nothing", () => {
        const guarded = new Member().getGuarded();

        guarded.push("name");

        expect(new Member().isGuarded("name")).toBe(false);
    });

    it("is empty while models are unguarded", () => {
        Model.unguard();

        expect(new User().getGuarded()).toEqual([]);
        expect(new Member().getGuarded()).toEqual([]);

        Model.reguard();

        expect(Model.unguarded(() => new Member().getGuarded())).toEqual([]);
        expect(new Member().getGuarded()).toEqual(["is_admin", "balance"]);
    });
});

describe("isFillable", () => {
    it("is true for a fillable column, and false for any other when the model lists fillable columns", () => {
        const user = new User();

        expect(user.isFillable("name")).toBe(true);
        expect(user.isFillable("id")).toBe(false);
        expect(user.isFillable("deleted_at")).toBe(false);
    });

    it("is true for every column not guarded when the model lists none", () => {
        expect(new Country().isFillable("name")).toBe(true);
        expect(new Member().isFillable("name")).toBe(true);
        expect(new Member().isFillable("is_admin")).toBe(false);
        expect(new Locked().isFillable("name")).toBe(false);
    });

    it("is false for a key with a dot or a leading underscore, which is no column of the model", () => {
        expect(new Country().isFillable("countries.name")).toBe(false);
        expect(new Country().isFillable("_token")).toBe(false);
    });

    it("is true for a key inside a fillable JSON column, and false inside any other", () => {
        const user = new User();

        expect(user.isFillable("settings->theme")).toBe(true);
        expect(user.isFillable("settings->notify->email")).toBe(true);
        // password is fillable, but it holds a hash, not JSON
        expect(user.isFillable("password->x")).toBe(false);
        expect(new Post().isFillable("created_at->x")).toBe(false);
    });

    it("is true for a key inside a JSON column fill() may set because the model guards other columns only", () => {
        expect(new Open().isFillable("settings")).toBe(true);
        expect(new Open().isFillable("settings->theme")).toBe(true);
        expect(new Member().isFillable("settings->notify->email")).toBe(true);
        expect(new Member().isFillable("balance->amount")).toBe(false);
        expect(new Locked().isFillable("settings->theme")).toBe(false);
        expect(new Open().fill({ "settings->theme": "dark" } as never).getAttributes()).toEqual({ settings: { theme: "dark" } });
    });

    it("is what fill() goes by", () => {
        const user = new User().fill({ name: "Anna", "settings->theme": "dark", id: 9, deleted_at: new Date() } as never);

        expect(user.getAttributes()).toEqual({ name: "Anna", settings: { theme: "dark" } });
    });

    it("is true for every key while models are unguarded", () => {
        Model.unguard();

        expect(new User().isFillable("id")).toBe(true);
        expect(new Locked().isFillable("name")).toBe(true);
        expect(new Country().isFillable("_token")).toBe(true);
    });
});

describe("isGuarded", () => {
    it('is true for every key under guarded ["*"]', () => {
        expect(new Locked().isGuarded("name")).toBe(true);
        expect(new User().isGuarded("name")).toBe(true);
    });

    it("is false for every key when nothing is guarded", () => {
        expect(new Country().isGuarded("name")).toBe(false);
        expect(new Country().isGuarded("id")).toBe(false);
    });

    it("is true for a listed column and the keys inside it, and false for the others", () => {
        const member = new Member();

        expect(member.isGuarded("is_admin")).toBe(true);
        expect(member.isGuarded("balance->amount")).toBe(true);
        expect(member.isGuarded("name")).toBe(false);
    });

    it("is false for every key while models are unguarded", () => {
        Model.unguard();

        expect(new Locked().isGuarded("name")).toBe(false);
        expect(new Member().isGuarded("is_admin")).toBe(false);

        Model.reguard();

        expect(Model.unguarded(() => new Member().isGuarded("is_admin"))).toBe(false);
        expect(new Member().isGuarded("is_admin")).toBe(true);
    });
});

describe("totallyGuarded", () => {
    it('is true for a model with no fillable columns and guarded ["*"]', () => {
        expect(new Locked().totallyGuarded()).toBe(true);
    });

    it("is false once the model lists a fillable column, or guards fewer", () => {
        expect(new User().totallyGuarded()).toBe(false);
        expect(new Country().totallyGuarded()).toBe(false);
        expect(new Member().totallyGuarded()).toBe(false);
    });

    it("makes fill() throw instead of dropping the key", () => {
        expect(() => new Locked().fill({ name: "United Kingdom" })).toThrow(MassAssignmentException);
        expect(() => new Locked().fill({ name: "United Kingdom" })).toThrow("Add [name] to fillable property to allow mass assignment on [Locked].");
    });

    it("is false while models are unguarded", () => {
        Model.unguard();

        expect(new Locked().totallyGuarded()).toBe(false);
    });
});

describe("unguard, reguard and isUnguarded", () => {
    it("models are guarded until unguard() is called", () => {
        expect(Model.isUnguarded()).toBe(false);

        Model.unguard();

        expect(Model.isUnguarded()).toBe(true);
    });

    it("unguard() lets fill() and create() set every column", async () => {
        Model.unguard();

        const gb = await Locked.create({ name: "United Kingdom", code: "GB" });
        const user = new User().fill({ id: 7, name: "Anna" } as never);

        expect((await Locked.findOrFail(gb.id)).getAttributes()).toEqual({ id: gb.id, name: "United Kingdom", code: "GB" });
        expect(user.getAttributes()).toEqual({ id: 7, name: "Anna" });
    });

    it("unguard(false) and reguard() put the rules back", () => {
        Model.unguard();
        Model.unguard(false);

        expect(Model.isUnguarded()).toBe(false);

        Model.unguard();
        Model.reguard();

        expect(Model.isUnguarded()).toBe(false);
        expect(() => new Locked().fill({ name: "United Kingdom" })).toThrow(MassAssignmentException);
    });

    it("called on one model class, it lifts the rules of every model", () => {
        User.unguard();

        expect(Post.isUnguarded()).toBe(true);
        expect(new Post().isFillable("created_at")).toBe(true);
    });

    it("isUnguarded is true inside unguarded(fn) only", async () => {
        const inside = await Model.unguarded(async () => {
            await Promise.resolve();

            return Model.isUnguarded();
        });

        expect(inside).toBe(true);
        expect(Model.isUnguarded()).toBe(false);
    });
});
