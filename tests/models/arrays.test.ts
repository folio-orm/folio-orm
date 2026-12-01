import { afterEach, describe, expect, it } from "vitest";
import { MissingAttributeException, Model, type CastsAttributes } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Post, Role, User } from "#tests/support/models";

useDatabase();

/*
 * A model as plain data: toArray(), attributesToArray(), relationsToArray() and toJSON(), and what each kind of value
 * looks like in them on every database (dates, decimals, JSON columns, booleans, casts, loaded relations and pivots);
 * serializeDate(), and only().
 */

afterEach(() => {
    Model.shouldBeStrict(false);
});

/** A label read from a text column, with its own toJSON(). */
class Label {
    readonly text: string;

    /**
     * A label with this text.
     */
    constructor(text: string) {
        this.text = text;
    }

    /**
     * How the label appears in JSON.
     */
    toJSON(): string {
        return `<${this.text}>`;
    }
}

/** The status column as a Label, written in the output by serialize(). */
const ShoutedStatus: CastsAttributes<Label, Label> = {
    get: (_model, _key, value) => new Label(String(value)),
    set: (_model, _key, value) => value.text,
    serialize: (_model, _key, value) => value.text.toUpperCase()
};

/** The status column as a Label, with no serialize(): the output is the Label's own toJSON(). */
const PlainStatus: CastsAttributes<Label, Label> = {
    get: (_model, _key, value) => new Label(String(value)),
    set: (_model, _key, value) => value.text
};

/** Users whose status is cast to a Label that serialize() writes in capitals. */
class ShoutedUser extends Model.table("users") {
    static override guarded: readonly string[] = [];
    static override casts = { status: ShoutedStatus };
}

/** Users whose status is cast to a Label with no serialize(). */
class LabelledUser extends Model.table("users") {
    static override guarded: readonly string[] = [];
    static override casts = { status: PlainStatus };
}

/** Users whose dates are written as their milliseconds, a birthday cast without a format and one with. */
class StampedUser extends Model.table("users") {
    static override guarded: readonly string[] = [];
    static override casts = { born_on: "date", deleted_at: "date:d/m/Y" } as const;

    /**
     * Every date as its milliseconds since 1970.
     */
    override serializeDate(date: Date): string {
        return String(date.getTime());
    }
}

/** Users with a class date format, and an accessor that gives a date. */
class FormattedUser extends Model.table("users") {
    static override guarded: readonly string[] = [];
    static override dateFormat = "Y-m-d H:i:s";

    /**
     * A fixed launch date.
     */
    get launched(): Date {
        return new Date("2026-01-02T03:04:05.000Z");
    }
}

/**
 * Anna with a JSON column, a decimal, a date, a boolean and a hashed password, read back from the database.
 */
async function anna() {
    const created = await User.create({
        name: "Anna",
        email: "anna@example.com",
        password: "secret",
        settings: { theme: "dark", tabs: [1, 2], nested: { on: true } },
        is_admin: true,
        votes: 7,
        balance: "10.5",
        born_on: "1990-05-17"
    });

    return User.findOrFail(created.id);
}

describe("toArray()", () => {
    it("holds every column as plain data, the same on every database", async () => {
        const read = await anna();

        expect(read.toArray()).toEqual({
            id: read.id,
            name: "Anna",
            email: "anna@example.com",
            country_id: null,
            settings: { theme: "dark", tabs: [1, 2], nested: { on: true } },
            is_admin: true,
            votes: 7,
            balance: "10.50",
            status: "active",
            born_on: "1990-05-17T00:00:00.000Z",
            deleted_at: null,
            created_at: read.created_at.toISOString(),
            updated_at: read.updated_at.toISOString()
        });
    });

    it("leaves the hidden columns out", async () => {
        const read = await anna();

        expect(read.toArray()).not.toHaveProperty("password");
        expect(read.password).toMatch(/^\$/);
    });

    it("is empty for a new model with no attributes", () => {
        expect(new Country().toArray()).toEqual({});
    });

    it("writes the attributes of a model not saved yet the same way", () => {
        const user = new User({ name: "Anna", email: " ANNA@example.com ", balance: "3", born_on: "1990-05-17", is_admin: 1 as never });

        expect(user.toArray()).toEqual({
            name: "Anna",
            email: "anna@example.com",
            balance: "3.00",
            born_on: "1990-05-17T00:00:00.000Z",
            is_admin: true
        });
    });

    it("writes the attributes first, then the loaded relations", async () => {
        const read = await anna();
        await Post.create({ user_id: read.id, title: "One" });

        await read.load("posts");

        expect(Object.keys(read.toArray()).at(-1)).toBe("posts");
        expect(Object.keys(read.toArray()).slice(0, -1).sort()).toEqual(Object.keys(read.attributesToArray()).sort());
    });

    it("writes a cast's serialize() value, or the cast value's own toJSON()", async () => {
        const created = await User.create({ name: "Anna", email: "anna@example.com", status: "active" });

        const shouted = await ShoutedUser.findOrFail(created.id);
        const labelled = await LabelledUser.findOrFail(created.id);

        expect(shouted.status).toBeInstanceOf(Label);
        expect(shouted.toArray().status).toBe("ACTIVE");
        expect(labelled.toArray().status).toBe("<active>");
        expect(JSON.parse(JSON.stringify(labelled)).status).toBe("<active>");
    });
});

describe("toJSON() and JSON.stringify()", () => {
    it("toJSON() is toArray(), and JSON.stringify() writes it", async () => {
        const read = await anna();
        await Post.create({ user_id: read.id, title: "One" });
        await read.load("posts", "country");

        expect(read.toJSON()).toEqual(read.toArray());
        expect(JSON.parse(JSON.stringify(read))).toEqual(read.toArray());
        expect(String(read)).toBe(JSON.stringify(read));
    });

    it("a model met again inside its own output gives its attributes only, so the output ends", async () => {
        const read = await anna();
        const post = await Post.create({ user_id: read.id, title: "One" });

        post.setRelation("author", read);
        read.setRelation("posts", [post]);

        const json = JSON.parse(JSON.stringify(read)) as { posts: { author: Record<string, unknown> }[] };

        expect(json.posts[0]!.author.name).toBe("Anna");
        expect(json.posts[0]!.author).not.toHaveProperty("posts");
        expect(json.posts[0]!.author).not.toHaveProperty("password");
    });
});

describe("attributesToArray() and relationsToArray()", () => {
    it("attributesToArray() holds the columns without the relations; relationsToArray() only the relations", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const read = await anna();
        await read.update({ country_id: gb.id });
        await Post.create({ user_id: read.id, title: "One" });

        await read.load("posts", "country");

        expect(read.attributesToArray()).not.toHaveProperty("posts");
        expect(read.attributesToArray()).not.toHaveProperty("country");
        expect(read.attributesToArray().balance).toBe("10.50");
        expect(Object.keys(read.relationsToArray()).sort()).toEqual(["country", "posts"]);
        expect(read.relationsToArray().country).toEqual(gb.toArray());
    });

    it("relationsToArray() is empty when nothing is loaded", async () => {
        const read = await anna();

        expect(read.relationsToArray()).toEqual({});
    });

    it("a to-many relation is an array of its models' data, an empty one an empty array", async () => {
        const read = await anna();
        const one = await Post.create({ user_id: read.id, title: "One" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });

        await read.load("posts");
        await bella.load("posts");

        const posts = read.relationsToArray().posts as Record<string, unknown>[];

        expect(Array.isArray(posts)).toBe(true);
        expect(posts).toEqual([(await Post.findOrFail(one.id)).toArray()]);
        expect(posts[0]!.created_at).toBe(one.created_at.toISOString());
        expect(bella.relationsToArray()).toEqual({ posts: [] });
    });

    it("a belongs-to relation with no model is null", async () => {
        const read = await anna();

        await read.load("country");

        expect(read.relationsToArray()).toEqual({ country: null });
        expect(JSON.parse(JSON.stringify(read)).country).toBeNull();
    });

    it("related models are written by their own class: hidden columns left out, nested relations included", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const read = await anna();
        await read.update({ country_id: gb.id });
        const post = await Post.create({ user_id: read.id, title: "One" });

        const loaded = await Post.with("author.country").findOrFail(post.id);
        const author = loaded.toArray().author as Record<string, unknown>;

        expect(author.name).toBe("Anna");
        expect(author).not.toHaveProperty("password");
        expect(author.balance).toBe("10.50");
        expect(author.country).toEqual({ id: gb.id, name: "United Kingdom", code: "GB" });
    });

    it("a model loaded through a pivot table carries its pivot row under pivot", async () => {
        const read = await anna();
        const admin = await Role.create({ name: "admin" });
        await read.related("roles").attach(admin.id, { expires_at: new Date("2030-01-01T00:00:00.000Z") });

        await read.load("roles");

        const role = (read.toArray().roles as Record<string, unknown>[])[0]!;
        const pivot = role.pivot as Record<string, unknown>;

        expect(role.name).toBe("admin");
        expect(pivot).toMatchObject({ user_id: read.id, role_id: admin.id, expires_at: "2030-01-01T00:00:00.000Z" });
        expect(typeof pivot.created_at).toBe("string");
    });
});

describe("serializeDate()", () => {
    it("writes a date as ISO 8601, in UTC", () => {
        const date = new Date("2026-01-02T03:04:05.678Z");

        expect(new User().serializeDate(date)).toBe("2026-01-02T03:04:05.678Z");
    });

    it("writes a date in the class's dateFormat, in UTC", async () => {
        const date = new Date("2026-01-02T03:04:05.678Z");
        const created = await User.create({ name: "Anna", email: "anna@example.com" });

        const read = await FormattedUser.findOrFail(created.id);

        expect(new FormattedUser().serializeDate(date)).toBe("2026-01-02 03:04:05");
        expect(read.toArray().created_at).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}$/);
    });

    it("overridden, writes every date of the model, but not a date cast that names its format", async () => {
        const created = await User.create({ name: "Anna", email: "anna@example.com", born_on: "1990-05-17" });
        await User.query()
            .whereKey(created.id)
            .update({ deleted_at: new Date("2026-03-04T00:00:00.000Z") });

        const read = await StampedUser.findOrFail(created.id);
        const json = read.toArray();

        expect(json.created_at).toBe(String(read.created_at.getTime()));
        expect(json.born_on).toBe(String(Date.UTC(1990, 4, 17)));
        expect(json.deleted_at).toBe("04/03/2026");
    });

    it("writes the date an appended accessor gives too", async () => {
        const created = await User.create({ name: "Anna", email: "anna@example.com" });

        const read = await FormattedUser.findOrFail(created.id);

        expect(read.append("launched").toArray().launched).toBe("2026-01-02 03:04:05");
    });
});

describe("only()", () => {
    it("gives the named attributes as the model holds them, from names or lists", async () => {
        const read = await anna();

        expect(read.only("name", "votes")).toEqual({ name: "Anna", votes: 7 });
        expect(read.only(["name", "balance"])).toEqual({ name: "Anna", balance: "10.50" });
        expect(read.only("settings")).toEqual({ settings: { theme: "dark", tabs: [1, 2], nested: { on: true } } });
    });

    it("gives cast values, not their output form: a date stays a Date", async () => {
        const read = await anna();

        const { born_on } = read.only("born_on");

        expect(born_on).toBeInstanceOf(Date);
        expect(born_on).toEqual(new Date("1990-05-17T00:00:00.000Z"));
    });

    it("ignores the hidden list, and reads accessors", async () => {
        const read = await anna();

        expect(read.only("password").password).toBe(read.password);
        expect(read.only("shout" as never)).toEqual({ shout: "ANNA" });
    });

    it("gives null for an attribute the model doesn't have, or throws when missing attributes are prevented", async () => {
        const read = await anna();
        const partial = await User.query().select("id", "name").findOrFail(read.id);

        expect(partial.only("name", "email")).toEqual({ name: "Anna", email: null });
        expect(read.only()).toEqual({});

        Model.shouldBeStrict(true);

        expect(() => partial.only("email")).toThrow(MissingAttributeException);
        expect(() => partial.only("email")).toThrow("The attribute [email] either does not exist or was not retrieved for model [User].");
    });
});
