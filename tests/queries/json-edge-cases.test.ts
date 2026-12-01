import { describe, expect, it } from "vitest";
import { dialect, useDatabase } from "#tests/support/db";
import { User } from "#tests/support/models";
import { names } from "#tests/support/helpers";

useDatabase();

/*
 * JSON columns: values read back with their exact type, text with quotes and backslashes, numbers, booleans and text
 * compared at a path, null at a path, array indexes and unusual keys in a path, and keys written one at a time.
 */

/** A user whose keys inside settings may be set one at a time. */
class Member extends User {
    static override fillable = [...User.fillable, "settings->sp ace", "settings->back\\slash"];
}

let next = 0;

/**
 * A user with these settings and an email no other user has.
 */
function withSettings(name: string, settings: unknown) {
    next++;

    return User.create({ name, email: `json${next}@example.com`, settings: settings as never });
}

/**
 * Anna (score 10, notify on), Bella (score 5, notify off) and Chris (score 9, no notify key), each with the score one
 * level down too.
 */
async function seedScores() {
    await User.create({ name: "Anna", email: "anna@example.com", settings: { score: 10, notify: true, nested: { score: 10 } } });
    await User.create({ name: "Bella", email: "bella@example.com", settings: { score: 5, notify: false, nested: { score: 5 } } });
    await User.create({ name: "Chris", email: "chris@example.com", settings: { score: 9, nested: { score: 9 } } });
}

describe("JSON values read back as they were written", () => {
    it.each([
        ["an empty array", []],
        ["an array of strings", ["en"]],
        ["a string that looks like a decimal", "10.5"],
        ["a string of digits", "1234"],
        ["a plain string", "hello"],
        ["a number", 1234],
        ["a boolean", true],
        ["a nested object with a null", { a: [1, { b: null }] }]
    ])("%s, through the model and as a plain row", async (_label, value) => {
        const user = await withSettings("Jo", value);

        expect((await User.findOrFail(user.id)).settings).toEqual(value);
        expect((await User.query().whereKey(user.id).plain().first())!.settings).toEqual(value);
    });

    it("an empty array is stored as a JSON array, so whereJsonLength sees it", async () => {
        await withSettings("Empty", []);
        await withSettings("One", ["en"]);

        expect(names(await User.query().whereJsonLength("settings", 0).get())).toEqual(["Empty"]);
    });

    it("text with quotes, backslashes, question marks and accents is stored, compared and updated as it is; undefined properties are left out", async () => {
        const settings = { name: `l"été l'été`, path: "C:\\tmp\\?x", q: "what?", gone: undefined };
        const user = await withSettings("Jo", settings);

        expect((await User.findOrFail(user.id)).settings).toEqual({ name: `l"été l'été`, path: "C:\\tmp\\?x", q: "what?" });
        expect(await User.where("settings->name", `l"été l'été`).count()).toBe(1);
        expect(await User.where("settings->path", "C:\\tmp\\?x").count()).toBe(1);

        await User.where("id", user.id).update({ "settings->q": "why?" });

        expect((await User.findOrFail(user.id)).settings).toMatchObject({ q: "why?", path: "C:\\tmp\\?x" });
    });
});

describe("numbers and text compared at a path", () => {
    it("a number compares as a number one level down and in whereBetween: 10 > 6", async () => {
        await seedScores();

        expect(names(await User.where("settings->score", ">", 6).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("settings->nested->score", ">", 6).get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.query().whereBetween("settings->score", [6, 20]).get())).toEqual(["Anna", "Chris"]);
    });

    it("= and whereIn match a JSON number given as a number", async () => {
        await seedScores();

        expect(names(await User.where("settings->score", 10).get())).toEqual(["Anna"]);
        expect(names(await User.query().whereIn("settings->score", [5, 9]).get())).toEqual(["Bella", "Chris"]);
    });

    it("orderBy() on a JSON number sorts by number, 5, 9, 10, and by text on SQL Server", async () => {
        await seedScores();

        // SQL Server reads a value at a path as text, so 10 sorts before 5 there
        const order = dialect === "mssql" ? ["Anna", "Bella", "Chris"] : ["Bella", "Chris", "Anna"];

        expect((await User.query().orderBy("settings->score").get()).map((u) => u.name)).toEqual(order);
    });

    it("whereIn() on a JSON string, and whereNull() on a missing key", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings: { score: 10, active: true, tier: "gold" } });
        await User.create({ name: "Bella", email: "bella@example.com", settings: { score: 9, active: false, tier: "silver" } });
        await User.create({ name: "Chris", email: "chris@example.com", settings: { score: "n/a" } });
        await User.create({ name: "Dan", email: "dan@example.com", settings: null });

        expect(await User.whereIn("settings->tier", ["gold", "silver"]).count()).toBe(2);
        expect(await User.whereNull("settings->tier").count()).toBe(2);
    });

    it("whereLike on a JSON path ignores case", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings: { nickname: "Anna" } });
        await User.create({ name: "Anne", email: "anne@example.com", settings: { nickname: "anne" } });

        expect(await User.query().whereLike("settings->nickname", "an%").count()).toBe(2);
    });
});

describe("JSON null, a missing key and SQL NULL", () => {
    /**
     * Four users: settings NULL, {}, {"theme": null} and {"theme": "dark"}.
     */
    async function seedThemes() {
        await User.create({ name: "null-col", email: "a@example.com", settings: null });
        await User.create({ name: "empty", email: "b@example.com", settings: {} });
        await User.create({ name: "json-null", email: "c@example.com", settings: { theme: null } });
        await User.create({ name: "dark", email: "d@example.com", settings: { theme: "dark" } });
    }

    it("where(path, null) matches a JSON null, a missing key and a NULL column; whereNotNull matches none of them", async () => {
        await seedThemes();

        expect(names(await User.where("settings->theme", null).get())).toEqual(["empty", "json-null", "null-col"]);
        expect(names(await User.query().whereNotNull("settings->theme").get())).toEqual(["dark"]);
    });

    it("whereNull on the column matches only the NULL column", async () => {
        await seedThemes();

        expect(names(await User.query().whereNull("settings").get())).toEqual(["null-col"]);
    });

    it("where(path, 'null') doesn't match a JSON null, except on MySQL, which reads one as the text null", async () => {
        await seedThemes();

        expect(names(await User.where("settings->theme", "null").get())).toEqual(dialect === "mysql" ? ["json-null"] : []);
    });
});

describe("array indexes in a path", () => {
    it("where() reads the element at an index", async () => {
        await withSettings("Anna", { languages: ["en", "fr"] });
        await withSettings("Bella", { languages: ["en"] });

        expect(names(await User.where("settings->languages[1]", "fr").get())).toEqual(["Anna"]);
    });

    it("whereJsonContains() reads the element at an index", async () => {
        await withSettings("Zed", { items: [{ tags: ["a"] }, { tags: ["b"] }] });
        await withSettings("Other", { items: [{ tags: ["b"] }, { tags: ["a"] }] });

        expect(names(await User.query().whereJsonContains("settings->items[0]->tags", "a").get())).toEqual(["Zed"]);
    });

    it("whereJsonLength() reads the element at an index", async () => {
        await withSettings("Zed", { items: [{ tags: ["a", "b"] }, { tags: [] }] });
        await withSettings("Other", { items: [{ tags: [] }, { tags: ["a", "b"] }] });

        expect(names(await User.query().whereJsonLength("settings->items[0]->tags", 2).get())).toEqual(["Zed"]);
    });
});

describe("unusual keys in a path", () => {
    const settings = {
        "a.b": 1,
        "it's": 2,
        "x,y": 3,
        "sp ace": 4,
        "back\\slash": 5,
        outer: { "a.b": 1, "x,y": 3, "sp ace": 4, "it's": 2 }
    };

    it("keys with a hyphen, a colon, a comma or a space, at the top and nested, compared with text and ordered by", async () => {
        await User.create({
            name: "Jo",
            email: "jo@example.com",
            settings: { "first-name": "Ann", "4mh:Login": "x", "a,b": "c", address: { "post code": "N1" } }
        });
        await User.create({ name: "Kim", email: "kim@example.com", settings: { x: { "a,b": "c" } } });

        expect(await User.where("settings->first-name", "Ann").count()).toBe(1);
        expect(await User.where("settings->4mh:Login", "x").count()).toBe(1);
        expect(await User.where("settings->a,b", "c").count()).toBe(1);
        expect(await User.where("settings->x->a,b", "c").count()).toBe(1);
        expect(await User.where("settings->address->post code", "N1").count()).toBe(1);
        expect(
            await User.query()
                .orderBy("settings->first-name" as never)
                .get()
        ).toHaveLength(2);
    });

    it("where() reaches a key with a dot, an apostrophe, a comma and a space", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings });

        expect(await User.where("settings->a.b", 1).count()).toBe(1);
        expect(await User.where("settings->it's", 2).count()).toBe(1);
        expect(await User.where("settings->x,y", 3).count()).toBe(1);
        expect(await User.where("settings->sp ace", 4).count()).toBe(1);
    });

    it("where() reaches the same keys one level down", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings });

        expect(await User.where("settings->outer->a.b", 1).count()).toBe(1);
        expect(await User.where("settings->outer->it's", 2).count()).toBe(1);
        expect(await User.where("settings->outer->x,y", 3).count()).toBe(1);
        expect(await User.where("settings->outer->sp ace", 4).count()).toBe(1);
    });

    it("where() reaches a key with a comma, braces and a space", async () => {
        await withSettings("Zed", { "odd key,{x}": { v: "1" } });
        await withSettings("Other", { "odd key": { v: "1" } });

        expect(names(await User.where("settings->odd key,{x}->v", "1").get())).toEqual(["Zed"]);
    });

    it("where() reaches a key with a backslash", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings });

        expect(await User.where("settings->back\\slash", 5).count()).toBe(1);
    });

    it("whereJsonContainsKey finds a key with a comma, at the top and one level down", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings });

        expect(await User.query().whereJsonContainsKey("settings->x,y").count()).toBe(1);
        expect(await User.query().whereJsonContainsKey("settings->outer->x,y").count()).toBe(1);
        expect(await User.query().whereJsonContainsKey("settings->x").count()).toBe(0);
    });

    it("update() sets keys with a space and a backslash and keeps the others", async () => {
        await User.create({ name: "Anna", email: "anna@example.com", settings });

        await User.where("name", "Anna").update({ "settings->sp ace": 40, "settings->back\\slash": 50 });

        expect((await User.firstOrFail()).settings).toMatchObject({ "sp ace": 40, "back\\slash": 50, "a.b": 1 });
    });

    it("a model's update() sets keys with a space and a backslash", async () => {
        const anna = await Member.create({ name: "Anna", email: "anna@example.com", settings });

        await anna.update({ "settings->sp ace": 41, "settings->back\\slash": 51 });

        expect((await User.firstOrFail()).settings).toMatchObject({ "sp ace": 41, "back\\slash": 51, "x,y": 3 });
    });
});

describe("writing a key inside a JSON column", () => {
    it("sets a Date as its ISO text and an array as an array", async () => {
        const user = await withSettings("Anna", { theme: "dark" });
        const when = new Date("2026-11-27T10:00:00Z");

        await User.where("id", user.id).update({ "settings->seen": when as never, "settings->tags": ["a"] as never });

        expect((await User.findOrFail(user.id)).settings).toMatchObject({ theme: "dark", seen: "2026-11-27T10:00:00.000Z", tags: ["a"] });
    });

    it("sets a nested object", async () => {
        const user = await withSettings("Anna", { theme: "dark" });

        await User.where("id", user.id).update({ "settings->address": { city: "London", lines: ["1 High Street"] } as never });

        expect((await User.findOrFail(user.id)).settings).toMatchObject({ theme: "dark", address: { city: "London", lines: ["1 High Street"] } });
    });
});

describe("keys set alongside increment() (#246)", () => {
    it("a model's increment() writes a column->key value as given, and the model and the row agree", async () => {
        const user = await withSettings("Anna", { theme: "dark", languages: ["en"] });

        await user.increment("votes", 3, { "settings->theme": "system" });

        const row = await User.findOrFail(user.id);
        expect(row.votes).toBe(3);
        expect(row.settings).toEqual({ theme: "system", languages: ["en"] });
        expect(user.settings).toEqual({ theme: "system", languages: ["en"] });
        expect(user.isDirty("settings")).toBe(false);
    });

    it("incrementOrCreate() on a row that exists sets the key inside the column, not null", async () => {
        const user = await withSettings("Bella", { theme: "dark", notifications: true });

        const found = await User.query().incrementOrCreate({ email: user.email }, "votes", 9, 2, { "settings->theme": "system" });

        expect(found.id).toBe(user.id);
        expect((await User.findOrFail(user.id)).settings).toEqual({ theme: "system", notifications: true });
    });

    it("decrement() sets the key too", async () => {
        const user = await withSettings("Chris", { theme: "dark" });
        await user.increment("votes", 5);

        await user.decrement("votes", 1, { "settings->theme": "light" });

        expect((await User.findOrFail(user.id)).settings).toEqual({ theme: "light" });
        expect(user.settings).toEqual({ theme: "light" });
    });
});
