import { describe, expect, it } from "vitest";
import { ColumnCollisionException, db, Hash, Model } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Address, Post, Profile, Shipment, User, Vault } from "#tests/support/models";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * A model's original values and its changes: syncing the original, recording and discarding changes, the values a save
 * replaced, the original in its database form, isClean and isNot, hasAttribute and wasRecentlyCreated. And the ways to
 * set attributes: setAttribute, setRawAttributes, mergeRawAttributes, fillJsonAttribute, and markComputed for values a
 * query computed.
 */

/** A user's settings, as the JSON column holds them. */
type Settings = { theme?: string; lang?: string | { code: string }; notify?: { email: boolean } };

/** A model over the countries table that guards every column. */
class Locked extends Model.table("countries") {
    static override timestamps = false;
}

/**
 * Anna, with settings and a birthday, read back from the database so she holds every column on every database.
 */
async function anna(): Promise<User> {
    const created = await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark", lang: "en" }, born_on: "1990-05-17" });

    return User.findOrFail(created.id);
}

/**
 * A user's settings, typed.
 */
function settingsOf(user: User): Settings {
    return user.settings as Settings;
}

/**
 * A row as the driver returns it, read by its key.
 */
async function rowOf(table: "users" | "vaults", id: number): Promise<Record<string, unknown>> {
    return (await db().selectFrom(table).selectAll().where("id", "=", id).executeTakeFirstOrThrow()) as Record<string, unknown>;
}

describe("syncOriginal", () => {
    it("makes the current values the original: nothing is dirty afterwards", async () => {
        const user = await anna();
        user.name = "Annabel";
        user.votes = 3;

        expect(user.isDirty()).toBe(true);
        expect(user.syncOriginal()).toBe(user);
        expect(user.isDirty()).toBe(false);
        expect(user.getOriginal("name")).toBe("Annabel");
    });

    it("leaves a save nothing to write", async () => {
        const user = await anna();
        user.votes = 3;
        user.syncOriginal();

        const { result, statements } = await sqlOf(() => user.save());

        expect(result).toBe(true);
        expect(statements).toEqual([]);
        expect((await User.findOrFail(user.id)).votes).toBe(0);
    });

    it("keeps a copy, so a change made inside a JSON attribute afterwards is still seen", async () => {
        const user = await anna();
        user.syncOriginal();

        settingsOf(user).theme = "light";

        expect(user.isDirty("settings")).toBe(true);
        expect(user.getOriginal("settings")).toEqual({ theme: "dark", lang: "en" });
    });

    it("on a new model, makes the attributes it was given clean", () => {
        const user = new User({ name: "Anna" });

        expect(user.isDirty("name")).toBe(true);
        expect(user.syncOriginal().isDirty()).toBe(false);
    });
});

describe("syncOriginalAttribute and syncOriginalAttributes", () => {
    it("make one current value the original and leave the others dirty", async () => {
        const user = await anna();
        user.name = "Annabel";
        user.votes = 3;

        expect(user.syncOriginalAttribute("name")).toBe(user);
        expect(user.getDirty()).toEqual({ votes: 3 });
        expect(user.getOriginal("name")).toBe("Annabel");

        // the save writes only what is still dirty
        await expectSql(() => user.save(), 'update "users" set "votes" = ?, "updated_at" = ? where "users"."id" = ?');
        expect((await User.findOrFail(user.id)).name).toBe("Anna");
    });

    it("take several names, or a list of them", async () => {
        const user = await anna();
        user.name = "Annabel";
        user.votes = 3;
        user.status = "away";

        user.syncOriginalAttributes("name", "votes");
        expect(Object.keys(user.getDirty())).toEqual(["status"]);

        expect(user.syncOriginalAttributes(["status"])).toBe(user);
        expect(user.isDirty()).toBe(false);
    });

    it("keep a copy of a JSON value", async () => {
        const user = await anna();
        settingsOf(user).theme = "light";

        user.syncOriginalAttribute("settings");
        settingsOf(user).lang = "fr";

        expect(user.getOriginal("settings")).toEqual({ theme: "light", lang: "en" });
        expect(user.isDirty("settings")).toBe(true);
    });
});

describe("syncChanges", () => {
    it("records the dirty values as the last save's changes, and what they replaced", async () => {
        const user = await anna();
        user.votes = 5;

        expect(user.syncChanges()).toBe(user);

        expect(user.getChanges()).toEqual({ votes: 5 });
        expect(user.wasChanged("votes")).toBe(true);
        expect(user.wasChanged("name")).toBe(false);
        expect(user.getPrevious()).toEqual({ votes: 0 });
    });

    it("leaves the values dirty, and writes nothing", async () => {
        const user = await anna();
        user.votes = 5;

        const { statements } = await sqlOf(async () => user.syncChanges());

        expect(statements).toEqual([]);
        expect(user.isDirty("votes")).toBe(true);
        expect((await User.findOrFail(user.id)).votes).toBe(0);
    });

    it("records no changes for a clean model", async () => {
        const user = await anna();
        user.votes = 5;
        user.syncChanges();
        user.votes = 0;

        user.syncChanges();

        expect(user.getChanges()).toEqual({});
        expect(user.wasChanged()).toBe(false);
        expect(user.getPrevious()).toEqual({});
    });
});

describe("discardAttributes", () => {
    it("removes attributes from the model and from its original", async () => {
        const user = await anna();

        expect(user.discardAttributes(["settings", "born_on"])).toBe(user);

        // hasAttribute() stays true for them: the model casts both columns
        expect("settings" in user.getAttributes()).toBe(false);
        expect("born_on" in user.getAttributes()).toBe(false);
        expect("settings" in user.getOriginal()).toBe(false);
        expect(user.isDirty()).toBe(false);
    });

    it("leaves the columns as they are in the database when the model saves", async () => {
        const user = await anna();
        user.discardAttributes(["settings"]);
        user.votes = 2;

        await expectSql(() => user.save(), 'update "users" set "votes" = ?, "updated_at" = ? where "users"."id" = ?');
        expect((await User.findOrFail(user.id)).settings).toEqual({ theme: "dark", lang: "en" });
    });

    it("ignores a name the model doesn't have, and an empty list", async () => {
        const user = await anna();
        const before = user.getAttributes();

        user.discardAttributes(["nothing"]).discardAttributes([]);

        expect(user.getAttributes()).toEqual(before);
    });
});

describe("discardChanges", () => {
    it("puts every attribute back to its original value", async () => {
        const user = await anna();
        user.name = "Annabel";
        settingsOf(user).theme = "light";

        expect(user.discardChanges()).toBe(user);

        expect(user.name).toBe("Anna");
        expect(user.settings).toEqual({ theme: "dark", lang: "en" });
        expect(user.isDirty()).toBe(false);
    });

    it("removes attributes added since the model was read", async () => {
        const user = await anna();
        user.mergeRawAttributes({ score: 5 });

        user.discardChanges();

        expect(user.hasAttribute("score")).toBe(false);
    });

    it("forgets the last save's changes", async () => {
        const user = await anna();
        await user.update({ votes: 2 });

        expect(user.wasChanged("votes")).toBe(true);

        user.discardChanges();

        expect(user.getChanges()).toEqual({});
        expect(user.wasChanged()).toBe(false);
    });

    it("forgets the values the last save replaced too", async () => {
        const user = await anna();
        await user.update({ votes: 2 });

        expect(user.getPrevious()).toMatchObject({ votes: 0 });

        user.discardChanges();

        expect(user.getPrevious()).toEqual({});
    });

    it("takes a new model back to before fill(): the values it was given go", () => {
        const user = new User({ name: "Anna", email: "anna@example.com" });

        user.discardChanges();

        expect(user.getAttributes()).toEqual({});
    });
});

describe("getPrevious", () => {
    it("is empty for a model just read or just created", async () => {
        const created = await User.create({ name: "Anna", email: "anna@example.com" });

        expect(created.getPrevious()).toEqual({});
        expect((await User.findOrFail(created.id)).getPrevious()).toEqual({});
    });

    it("holds the values the last save replaced, cast", async () => {
        const user = await anna();
        const past = new Date("2020-01-01T00:00:00.000Z");
        user.updated_at = past;
        await user.save();

        await user.update({ votes: 5 });

        expect(user.getPrevious()).toEqual({ votes: 0, updated_at: past });
        expect(user.getPrevious().updated_at).toBeInstanceOf(Date);
    });

    it("holds only the latest save's values", async () => {
        const user = await anna();
        await user.update({ votes: 5 });
        await user.update({ status: "away" });

        expect(user.getPrevious().status).toBe("active");
        expect("votes" in user.getPrevious()).toBe(false);
    });

    it("holds the value an increment replaced", async () => {
        const user = await anna();

        await user.increment("votes", 3);

        expect(user.getPrevious().votes).toBe(0);
        expect(user.getChanges().votes).toBe(3);
    });
});

describe("getRawOriginal", () => {
    it("gives a plain column's original value, after a change too", async () => {
        const user = await anna();
        user.name = "Annabel";

        expect(user.getRawOriginal("name")).toBe("Anna");
    });

    it("gives a cast column as the driver read it: JSON as its text, a date as YYYY-MM-DD (a Date on SQL Server)", async () => {
        const user = await anna();
        settingsOf(user).theme = "light";

        // Postgres and MySQL keep a JSON document's keys in an order of their own
        expect(JSON.parse(user.getRawOriginal("settings") as string)).toEqual({ theme: "dark", lang: "en" });
        expect(user.getRawOriginal("born_on")).toEqual(dialect === "mssql" ? new Date("1990-05-17T00:00:00.000Z") : "1990-05-17");
        expect(user.getOriginal("settings")).toEqual({ theme: "dark", lang: "en" });
    });

    it("on a model never read, gives a plain original as it is and a cast one in the form the cast writes", () => {
        const user = new User({ name: "Anna", settings: { theme: "dark" }, is_admin: true });
        user.syncOriginal();

        expect(user.getRawOriginal("name")).toBe("Anna");
        expect(user.getRawOriginal("settings")).toBe('{"theme":"dark"}');
        expect(user.getRawOriginal("is_admin")).toBe(true);
        expect(user.getRawOriginal("settings")).toBe(user.getRawOriginal("settings"));
    });

    it("gives null for a null value and for a name the model doesn't have", async () => {
        const user = await anna();

        expect(user.getRawOriginal("password")).toBeNull();
        expect(user.getRawOriginal("nothing")).toBeNull();
    });

    it("gives every original without a name", async () => {
        const user = await anna();
        user.name = "Annabel";

        const raw = user.getRawOriginal() as Record<string, unknown>;

        expect(Object.keys(raw)).toEqual(Object.keys(user.getOriginal()));
        expect(raw).toMatchObject({ id: user.id, name: "Anna", born_on: user.getRawOriginal("born_on"), password: null });
        expect(typeof raw.settings).toBe("string");
    });

    it("gives the value as the database returned it, not cast again: a boolean as the driver reads it", async () => {
        const user = await anna();
        const row = await rowOf("users", user.id);

        expect(user.is_admin).toBe(false);
        expect(user.getRawOriginal("is_admin")).toBe(row.is_admin);
        expect(user.getRawOriginal("is_admin")).toBe(dialect === "mysql" || dialect === "sqlite" ? 0 : false);
        expect((user.getRawOriginal() as Record<string, unknown>).balance).toBe(row.balance);
    });

    it("gives an encrypted column's stored text, the same on every call", async () => {
        const created = await Vault.create({ secret: "s3cret" });
        const stored = (await rowOf("vaults", created.id)).secret;
        const vault = await Vault.findOrFail(created.id);

        expect(vault.getRawOriginal("secret")).toBe(stored);
        expect(vault.getRawOriginal("secret")).toBe(stored);
        expect(created.getRawOriginal("secret")).toBe(stored);
        expect(created.getRawOriginal("secret")).toBe(stored);
    });

    it("after a save, gives what the save wrote, and keeps what it didn't write as it was read", async () => {
        const vault = await Vault.findOrFail((await Vault.create({ secret: "s3cret", payload: { a: 1 } as never })).id);
        const before = vault.getRawOriginal("payload");

        vault.secret = "changed";
        await vault.save();

        const row = await rowOf("vaults", vault.id);

        expect(row.secret).not.toBe(before);
        expect(vault.getRawOriginal("secret")).toBe(row.secret);
        expect(vault.getRawOriginal("payload")).toBe(before);
        expect(vault.getRawOriginal("payload")).toBe(row.payload);
    });

    it("gives a timestamp as it was read (a Date, or SQLite's text), after the attribute changed in place", async () => {
        const user = await anna();
        const row = await rowOf("users", user.id);

        user.created_at.setFullYear(2000);
        const raw = user.getRawOriginal("created_at");

        expect(raw).toEqual(row.created_at);
        expect(raw).not.toBe(user.created_at);
    });
});

describe("isClean", () => {
    it("without names, says whether nothing changed", async () => {
        const user = await anna();

        expect(user.isClean()).toBe(true);

        user.votes = 3;
        expect(user.isClean()).toBe(false);

        await user.save();
        expect(user.isClean()).toBe(true);
    });

    it("with names, says whether none of them changed", async () => {
        const user = await anna();
        user.name = "Annabel";

        expect(user.isClean("votes")).toBe(true);
        expect(user.isClean("name")).toBe(false);
        expect(user.isClean("name", "votes")).toBe(false);
        expect(user.isClean(["votes", "status"])).toBe(true);
    });

    it("counts a value set back to its original, or an equal one, as clean", async () => {
        const user = await anna();

        user.votes = 3;
        user.votes = 0;
        user.born_on = new Date("1990-05-17T00:00:00.000Z");
        user.balance = "0";

        expect(user.isClean()).toBe(true);
    });
});

describe("isNot", () => {
    it("is false for the same row read again", async () => {
        const user = await anna();

        expect(user.isNot(await User.findOrFail(user.id))).toBe(false);
        expect(user.isNot(user)).toBe(false);
    });

    it("is true for another row, and for a row of another table with the same key", async () => {
        const user = await anna();
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        const post = await Post.create({ user_id: user.id, title: "Hello" });

        expect(post.id).toBe(user.id);
        expect(user.isNot(bella)).toBe(true);
        expect(user.isNot(post)).toBe(true);
    });

    it("is true for what isn't a model", async () => {
        const user = await anna();

        expect(user.isNot(null)).toBe(true);
        expect(user.isNot(undefined)).toBe(true);
        expect(user.isNot({ id: user.id })).toBe(true);
    });
});

describe("hasAttribute", () => {
    it("is true for each attribute the model holds, a null one too", async () => {
        const user = await anna();

        expect(user.hasAttribute("name")).toBe(true);
        expect(user.password).toBeNull();
        expect(user.hasAttribute("password")).toBe(true);
    });

    it("is false for a column the query didn't select and the model doesn't cast", async () => {
        await anna();

        const user = await User.query().select("id", "name").firstOrFail();

        expect(user.hasAttribute("name")).toBe(true);
        expect(user.hasAttribute("email")).toBe(false);
    });

    it("is true for a column the model casts and for an accessor, held or not", async () => {
        await anna();

        const user = await User.query().select("id", "name").firstOrFail();

        expect(user.hasAttribute("settings")).toBe(true);
        expect(user.hasAttribute("is_admin")).toBe(true);
        expect(user.hasAttribute("shout")).toBe(true);
        expect(new User().hasAttribute("settings")).toBe(true);
        expect(new User().hasAttribute("")).toBe(false);
    });

    it("is false for a name that is no attribute, and for a relation, loaded or not", async () => {
        const user = await anna();

        expect(user.hasAttribute("nothing")).toBe(false);
        expect(user.hasAttribute("posts")).toBe(false);

        await user.load("posts");

        expect(user.hasAttribute("posts")).toBe(false);
    });

    it("on a new model, is true for the values it was given, and false for an uncast column it wasn't", () => {
        const user = new User({ name: "Anna" });

        expect(user.hasAttribute("name")).toBe(true);
        expect(user.hasAttribute("email")).toBe(false);
    });
});

describe("wasRecentlyCreated", () => {
    it("is true once this instance inserted its row, and stays true after an update", async () => {
        const user = new User({ name: "Anna", email: "anna@example.com" });

        expect(user.wasRecentlyCreated).toBe(false);

        await user.save();
        expect(user.wasRecentlyCreated).toBe(true);

        await user.update({ votes: 2 });
        expect(user.wasRecentlyCreated).toBe(true);
    });

    it("is false for a model read from the database", async () => {
        const created = await User.create({ name: "Anna", email: "anna@example.com" });

        expect(created.wasRecentlyCreated).toBe(true);
        expect((await User.findOrFail(created.id)).wasRecentlyCreated).toBe(false);
    });

    it("tells firstOrCreate's new model from one it found", async () => {
        const made = await User.firstOrCreate({ email: "anna@example.com" }, { name: "Anna" });
        const found = await User.firstOrCreate({ email: "anna@example.com" }, { name: "Anna" });

        expect(made.wasRecentlyCreated).toBe(true);
        expect(found.wasRecentlyCreated).toBe(false);
    });

    it("stays false when a listener cancels the insert", async () => {
        User.creating(() => false);

        try {
            const user = new User({ name: "Anna", email: "anna@example.com" });

            expect(await user.save()).toBe(false);
            expect(user.wasRecentlyCreated).toBe(false);
        } finally {
            User.flushEventListeners();
        }
    });
});

describe("setAttribute", () => {
    it("runs the column's mutator", () => {
        const user = new User();

        expect(user.setAttribute("email", "  ANNA@Example.com ")).toBe(user);
        expect(user.email).toBe("anna@example.com");
    });

    it("normalises the value by its cast", () => {
        const user = new User();

        user.setAttribute("balance", "10.5").setAttribute("born_on", "1990-05-17").setAttribute("is_admin", 1).setAttribute("password", "secret");

        expect(user.balance).toBe("10.50");
        expect(user.born_on).toEqual(new Date("1990-05-17T00:00:00.000Z"));
        expect(user.is_admin).toBe(true);
        expect(user.password).not.toBe("secret");
        expect(Hash.check("secret", user.password!)).toBe(true);
    });

    it("sets one key inside a JSON column with column->key", async () => {
        const user = await anna();

        user.setAttribute("settings->theme", "light");

        expect(user.settings).toEqual({ theme: "light", lang: "en" });
    });

    it("sets the columns of a cast that spans several", () => {
        const shipment = new Shipment();

        shipment.setAttribute("address", new Address("1 High Street", "London"));

        expect(shipment.getAttributes()).toEqual({ address_line: "1 High Street", address_city: "London" });
    });

    it("sets a guarded column: mass assignment rules are for fill()", () => {
        const country = new Locked();

        country.setAttribute("name", "United Kingdom").setAttribute("code", "GB");

        expect(country.getAttributes()).toEqual({ name: "United Kingdom", code: "GB" });
        expect(() => new Locked().fill({ name: "United Kingdom" })).toThrow("Add [name] to fillable property to allow mass assignment on [Locked].");
    });

    it("makes the attribute dirty, and save() writes it", async () => {
        const user = await anna();

        user.setAttribute("votes", 4);

        expect(user.getDirty()).toEqual({ votes: 4 });
        await expectSql(() => user.save(), 'update "users" set "votes" = ?, "updated_at" = ? where "users"."id" = ?');
        expect((await User.findOrFail(user.id)).votes).toBe(4);
    });

    it("throws for a name that is a model method", () => {
        const user = new User();

        expect(() => user.setAttribute("save", 1)).toThrow(ColumnCollisionException);
        expect(() => user.setAttribute("save", 1)).toThrow("Column [save] of model [User] has the name of a model method, accessor or relation.");
    });
});

describe("setRawAttributes", () => {
    it("replaces every attribute: the others go", async () => {
        const user = await anna();

        expect(user.setRawAttributes({ id: user.id, name: "Raw" })).toBe(user);

        expect(user.getAttributes()).toEqual({ id: user.id, name: "Raw" });
    });

    it("runs no mutator, and normalises each value by its cast", () => {
        const user = new User();

        user.setRawAttributes({ email: " ANNA@Example.com ", balance: "10.5", born_on: "1990-05-17" });

        expect(user.getAttributes()).toEqual({ email: " ANNA@Example.com ", balance: "10.50", born_on: new Date("1990-05-17T00:00:00.000Z") });
    });

    it("leaves the values dirty, or makes them the original with sync", () => {
        const dirty = new User().setRawAttributes({ name: "Anna", votes: 2 });
        const synced = new User().setRawAttributes({ name: "Anna", votes: 2 }, true);

        expect(Object.keys(dirty.getDirty())).toEqual(["name", "votes"]);
        expect(synced.isDirty()).toBe(false);
        expect(synced.getOriginal()).toEqual({ name: "Anna", votes: 2 });
    });

    it("reads values in their database form with fromDatabase", () => {
        const user = new User().setRawAttributes({ settings: '{"theme":"dark"}', is_admin: 1, born_on: "1990-05-17" }, true, true);

        expect(user.getAttributes()).toEqual({ settings: { theme: "dark" }, is_admin: true, born_on: new Date("1990-05-17T00:00:00.000Z") });
        expect(user.isDirty()).toBe(false);
    });
});

describe("mergeRawAttributes", () => {
    it("adds attributes as they are, keeping the others", async () => {
        const user = await anna();

        expect(user.mergeRawAttributes({ posts_count: 3, votes: 7 })).toBe(user);

        expect(user.name).toBe("Anna");
        expect(user.getAttribute("posts_count")).toBe(3);
        expect(user.votes).toBe(7);
    });

    it("applies no cast and no mutator", async () => {
        const user = await anna();

        user.mergeRawAttributes({ settings: "text", email: " ANNA@Example.com " });

        expect(user.settings).toBe("text");
        expect(user.email).toBe(" ANNA@Example.com ");
    });

    it("makes the new and changed attributes dirty", async () => {
        const user = await anna();

        user.mergeRawAttributes({ posts_count: 3, votes: 7, name: "Anna" });

        expect(user.getDirty()).toEqual({ posts_count: 3, votes: 7 });
    });

    it("throws for a name that is a model method", async () => {
        const user = await anna();

        expect(() => user.mergeRawAttributes({ save: 1 })).toThrow(ColumnCollisionException);
    });
});

describe("fillJsonAttribute", () => {
    it("sets one key and keeps the rest of the document", async () => {
        const user = await anna();

        expect(user.fillJsonAttribute("settings->theme", "light")).toBe(user);

        expect(user.settings).toEqual({ theme: "light", lang: "en" });
        expect(user.isDirty("settings")).toBe(true);
        expect(user.getOriginal("settings")).toEqual({ theme: "dark", lang: "en" });
    });

    it("creates missing parents, and replaces a parent that isn't an object", async () => {
        const user = await anna();

        user.fillJsonAttribute("settings->notify->email", true);
        user.fillJsonAttribute("settings->lang->code", "en-GB");

        expect(user.settings).toEqual({ theme: "dark", lang: { code: "en-GB" }, notify: { email: true } });
    });

    it("starts a document in a null column", () => {
        const user = new User();

        user.fillJsonAttribute("settings->theme", "dark");

        expect(user.settings).toEqual({ theme: "dark" });
    });

    it("saves the whole document", async () => {
        const user = await anna();

        user.fillJsonAttribute("settings->theme", "light");
        await user.save();

        expect((await User.findOrFail(user.id)).settings).toEqual({ theme: "light", lang: "en" });
    });

    it("keeps JSON text as text in a column without a JSON cast", async () => {
        const user = await anna();
        const profile = await Profile.create({ user_id: user.id, bio: '{"city":"London"}' });

        profile.fillJsonAttribute("bio->country", "GB");

        expect(profile.bio).toBe('{"city":"London","country":"GB"}');
    });
});

describe("markComputed", () => {
    it("notes values a query computed, which replicate() leaves out", async () => {
        const user = await anna();
        user.mergeRawAttributes({ score: 5, rank: 1 });

        expect(user.markComputed(["score"])).toBe(user);

        const copy = user.replicate();

        expect(copy.hasAttribute("score")).toBe(false);
        expect(copy.getAttribute("rank")).toBe(1);
    });

    it("is how a withCount value stays out of a copy", async () => {
        const user = await anna();
        await Post.create({ user_id: user.id, title: "Hello" });

        const counted = await User.query().withCount("posts").findOrFail(user.id);

        expect(counted.getAttribute("posts_count")).toBe(1);
        expect(counted.replicate().hasAttribute("posts_count")).toBe(false);
    });
});
