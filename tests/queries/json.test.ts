import { describe, expect, it } from "vitest";
import { dialect, useDatabase } from "#tests/support/db";
import { User, type UserQuery } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/** A user whose JSON keys can be filled one by one (a key inside a JSON column is listed as fillable by itself). */
class Member extends User {
    static override fillable = [...User.fillable, "settings->theme", "settings->notify->email"];
}

const names = (users: { name: string }[]) => users.map((u) => u.name).sort();

/**
 * Anna with a full settings document, Bella with only languages, Chris with none.
 */
async function seed() {
    const anna = await User.create({
        name: "Anna",
        email: "anna@example.com",
        settings: { theme: "light", languages: ["en", "yo"], notify: { email: true }, note: null }
    });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", settings: { languages: ["en"] } });
    const chris = await User.create({ name: "Chris", email: "chris@example.com" });
    return { anna, bella, chris };
}

describe("writing inside JSON columns", () => {
    it("update() on a query sets keys inside the document and keeps the rest", async () => {
        const { anna, chris } = await seed();
        expect(await User.where("name", "Anna").update({ "settings->theme": "dark", "settings->notify->email": false, "settings->score": 7 })).toBe(
            1
        );
        expect((await User.find(anna.id))!.settings).toEqual({
            theme: "dark",
            languages: ["en", "yo"],
            notify: { email: false },
            note: null,
            score: 7
        });
        await User.where("name", "Anna").update({ "settings->languages": ["en", "ig"], "settings->theme": null });
        expect((await User.find(anna.id))!.settings).toMatchObject({ languages: ["en", "ig"], theme: null });
        // a row with no document starts from {}
        await User.where("name", "Chris").update({ "users.settings->theme": "dark" });
        expect((await User.find(chris.id))!.settings).toEqual({ theme: "dark" });
        await expect(User.query().update({ settings: {}, "settings->theme": "x" })).rejects.toThrow(/at once/);
    });

    it("fill(), update() and create() on a model set a key inside the JSON attribute (the column is fillable, so its keys are)", async () => {
        const anna = await Member.create({ name: "Anna", email: "anna@example.com", settings: { theme: "light", notify: { email: true } } });
        await anna.update({ "settings->theme": "dark", "settings->notify->email": false, "settings->other": 1 });
        expect(anna.settings).toEqual({ theme: "dark", notify: { email: false }, other: 1 });
        expect((await User.find(anna.id))!.settings).toEqual({ theme: "dark", notify: { email: false }, other: 1 });
        expect(anna.getAttributes()).not.toHaveProperty("settings->theme");
        anna.fill({ "settings->theme": "blue" });
        expect(anna.getDirty()).toEqual({ settings: { theme: "blue", notify: { email: false }, other: 1 } });
        const made = new Member({ name: "Bella", "settings->theme": "dark" } as never);
        made.setAttribute("settings->a->b", 1);
        expect(made.settings).toEqual({ theme: "dark", a: { b: 1 } });
    });
});

describe("a JSON key in a new row's values", () => {
    const stamps = () => ({ created_at: new Date(), updated_at: new Date() });

    it("models build the document from the keys: create(), firstOrCreate() and updateOrCreate()", async () => {
        const anna = await User.create({
            name: "Anna",
            email: "anna@example.com",
            "settings->theme": "dark",
            "settings->notify->email": true
        } as never);
        const bella = await User.firstOrCreate({ email: "bella@example.com" }, { name: "Bella", "settings->theme": "light" } as never);
        const chris = await User.updateOrCreate({ email: "chris@example.com" }, { name: "Chris", "settings->theme": "blue" } as never);
        const again = await User.updateOrCreate({ email: "chris@example.com" }, { "settings->lang": "en" } as never);

        expect((await User.findOrFail(anna.id)).settings).toEqual({ theme: "dark", notify: { email: true } });
        expect((await User.findOrFail(bella.id)).settings).toEqual({ theme: "light" });
        expect((await User.findOrFail(chris.id)).settings).toEqual({ theme: "blue", lang: "en" });
        expect(again.id).toBe(chris.id);
    });

    it("insert(), insertGetId(), insertOrIgnore() and updateOrInsert()'s insert make the new row's document of its keys", async () => {
        await User.query().insert({
            name: "Anna",
            email: "anna@example.com",
            "settings->theme": "dark",
            "settings->notify->email": true,
            ...stamps()
        } as never);
        const bella = await User.query().insertGetId({ name: "Bella", email: "bella@example.com", "settings->theme": "light", ...stamps() } as never);
        expect(await User.query().insertOrIgnore([{ name: "Chris", email: "chris@example.com", "settings->score": 7, ...stamps() }] as never)).toBe(
            1
        );
        await User.query().updateOrInsert({ email: "dave@example.com" }, {
            name: "Dave",
            "settings->theme": "dark",
            "settings->a->b": [1, 2],
            ...stamps()
        } as never);
        // the update path sets the key inside the existing document
        await User.query().updateOrInsert({ email: "dave@example.com" }, { "settings->theme": "light" } as never);

        const settings = async (email: string) => (await User.where("email", email).firstOrFail()).settings;

        expect(await settings("anna@example.com")).toEqual({ theme: "dark", notify: { email: true } });
        expect((await User.findOrFail(bella as number)).settings).toEqual({ theme: "light" });
        expect(await settings("chris@example.com")).toEqual({ score: 7 });
        expect(await settings("dave@example.com")).toEqual({ theme: "light", a: { b: [1, 2] } });
    });

    it("refuses before sending a key beside its whole column, an array index, keys one inside another, and upsert()", async () => {
        const row = { name: "Anna", email: "anna@example.com", ...stamps() };

        const { statements } = await sqlOf(async () => {
            await expect(User.query().insert({ ...row, settings: {}, "settings->theme": "dark" } as never)).rejects.toThrow(
                "insert() sets [settings] and the key [settings->theme] inside it at once; set one or the other."
            );
            await expect(User.query().insert({ ...row, "settings->languages[0]": "en" } as never)).rejects.toThrow(
                'insert() can\'t build [settings] from the key [settings->languages[0]]: a new row has no list to put an item in. Give the list itself: { "settings->languages": [...] }.'
            );
            await expect(User.query().insertOrIgnore({ ...row, "settings->a": 1, "settings->a->b": 2 } as never)).rejects.toThrow(
                "insertOrIgnore() sets [settings->a] and [settings->a->b], one inside the other; give the outer key with the inner value in it."
            );
            await expect(
                User.query().updateOrInsert({ email: "anna@example.com" }, { "settings->a->b": 2, "settings->a": { c: 1 } } as never)
            ).rejects.toThrow(
                "updateOrInsert() sets [settings->a] and [settings->a->b], one inside the other; give the outer key with the inner value in it."
            );
            await expect(User.query().insertGetId({ ...row, settings: null, "settings->theme": "dark" } as never)).rejects.toThrow(
                /^insertGetId\(\) sets \[settings\]/
            );
            await expect(User.query().upsert([{ ...row, "settings->theme": "dark" }] as never, ["email"])).rejects.toThrow(
                "upsert() takes columns, not the JSON key [settings->theme]: its insert would make the document of the key, and its update would set the key inside the document there. Give the whole column, or set the key with update()."
            );
            await expect(User.query().insertUsing(["name", "settings->theme"] as never, User.query().select("name", "email"))).rejects.toThrow(
                "insertUsing() takes columns, not the JSON key [settings->theme]: select the whole document into the column."
            );
        });

        expect(statements.filter((statement) => !statement.startsWith("select"))).toEqual([]);
        expect(await User.withTrashed().count()).toBe(0);
    });
});

describe("JSON keys and overlaps in where clauses", () => {
    it("whereJsonContainsKey and whereJsonDoesntContainKey, null values and array indexes included", async () => {
        await seed();
        expect(names(await User.query().whereJsonContainsKey("settings->theme").get())).toEqual(["Anna"]);
        expect(names(await User.query().whereJsonContainsKey("settings->note").get())).toEqual(["Anna"]);
        expect(names(await User.query().whereJsonContainsKey("settings->notify->email").get())).toEqual(["Anna"]);
        expect(names(await User.query().whereJsonContainsKey("settings->languages[1]").get())).toEqual(["Anna"]);
        expect(names(await User.query().whereJsonContainsKey("settings->languages[0]").get())).toEqual(["Anna", "Bella"]);
        expect(names(await User.query().whereJsonDoesntContainKey("settings->theme").get())).toEqual(["Bella", "Chris"]);
        expect(names(await User.where("name", "Chris").orWhereJsonContainsKey("settings->theme").get())).toEqual(["Anna", "Chris"]);
        expect(names(await User.where("name", "Anna").orWhereJsonDoesntContainKey("settings->languages").get())).toEqual(["Anna", "Chris"]);
    });

    it("whereJsonOverlaps and whereJsonDoesntOverlap", async () => {
        await seed();
        expect(names(await User.query().whereJsonOverlaps("settings->languages", ["yo", "fr"]).get())).toEqual(["Anna"]);
        expect(names(await User.query().whereJsonOverlaps("settings->languages", ["en"]).get())).toEqual(["Anna", "Bella"]);
        expect(names(await User.query().whereJsonOverlaps("settings->languages", ["fr"]).get())).toEqual([]);
        expect(names(await User.query().whereJsonOverlaps("settings->theme", ["light", "dark"]).get())).toEqual(["Anna"]);
        // a row with no document matches neither
        expect(names(await User.query().whereJsonDoesntOverlap("settings->languages", ["yo"]).get())).toEqual(["Bella"]);
        expect(names(await User.where("name", "Chris").orWhereJsonOverlaps("settings->languages", ["yo"]).get())).toEqual(["Anna", "Chris"]);
    });
});

describe("whereJsonContains by the value's type", () => {
    /** Anna and Bella with flags, Chris whose document is a list of colours, Dave with no document. */
    async function flagged() {
        await User.create({ name: "Anna", email: "a@example.com", settings: { flags: [true, null] } });
        await User.create({ name: "Bella", email: "b@example.com", settings: { flags: [false] } });
        await User.create({ name: "Chris", email: "c@example.com", settings: ["red", "blue"] as never });
        await User.create({ name: "Dave", email: "d@example.com" });
    }

    /**
     * The names a query finds, in order.
     */
    const names = async (query: UserQuery) => (await query.orderBy("name").pluck("name")).all();

    it("finds a boolean and a JSON null inside a list at a path", async () => {
        await flagged();

        expect(await names(User.query().whereJsonContains("settings->flags", true))).toEqual(["Anna"]);
        expect(await names(User.query().whereJsonContains("settings->flags", false))).toEqual(["Bella"]);
        expect(await names(User.query().whereJsonContains("settings->flags", null))).toEqual(["Anna"]);
        expect(await names(User.query().whereJsonContains("settings->flags", [true, null]))).toEqual(["Anna"]);
    });

    it("finds a value in a document that is itself a list", async () => {
        await flagged();

        expect(await names(User.query().whereJsonContains("settings", "red"))).toEqual(["Chris"]);
        expect(await names(User.query().whereJsonContains("settings", "green"))).toEqual([]);
        expect(await names(User.query().whereJsonDoesntContain("settings", "green"))).toEqual(["Anna", "Bella", "Chris"]);
        expect(await names(User.query().whereJsonDoesntContain("settings", "red"))).toEqual(["Anna", "Bella"]);
    });

    it("whereJsonDoesntContain keeps the rows whose list at the path holds no such value", async () => {
        await flagged();

        expect(await names(User.query().whereJsonDoesntContain("settings->flags", true))).toEqual(["Bella"]);
        expect(await names(User.query().whereJsonDoesntContain("settings->flags", null))).toEqual(["Bella"]);
    });
});

describe("JSON values read back as they were written", () => {
    for (const value of ["123", "hello", "true", "null", 123, true, [1], { a: "1" }]) {
        it(`${JSON.stringify(value)} through a json cast`, async () => {
            const anna = await User.create({ name: "Anna", email: "anna@example.com", settings: value as never });

            expect((await User.findOrFail(anna.id)).settings).toEqual(value);
        });
    }
});

describe("JSON values compared by their type", () => {
    /** Anna (score 10, notify on), Bella (score 9, notify off), Chris (a score that isn't a number), Dave (no settings). */
    async function scored() {
        await User.create({ name: "Anna", email: "a@example.com", settings: { score: 10, notify: true, theme: null } });
        await User.create({ name: "Bella", email: "b@example.com", settings: { score: 9, notify: false } });
        await User.create({ name: "Chris", email: "c@example.com", settings: { score: "high" } });
        await User.create({ name: "Dave", email: "d@example.com" });
    }

    const names = async (query: UserQuery) => (await query.orderBy("name").pluck("name")).all();

    it("a number compares as a number, a boolean as a boolean", async () => {
        await scored();

        expect(await names(User.where("settings->score", ">", 9))).toEqual(["Anna"]);
        expect(await names(User.where("settings->score", 9))).toEqual(["Bella"]);
        expect(await names(User.query().whereBetween("settings->score", [8, 20]))).toEqual(["Anna", "Bella"]);
        expect(await names(User.where("settings->notify", true))).toEqual(["Anna"]);
        expect(await names(User.where("settings->notify", false))).toEqual(["Bella"]);
    });

    it("null at a path is a JSON null, a missing key or no document", async () => {
        await scored();

        expect(await names(User.where("settings->theme", null as never))).toEqual(["Anna", "Bella", "Chris", "Dave"]);
        expect(await names(User.query().whereNotNull("settings->score"))).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("an update writes a Date into a JSON key as its ISO text", async () => {
        await scored();
        const at = new Date("2026-11-27T10:00:00Z");

        await User.where("name", "Anna").update({ "settings->seen": at });

        expect((await User.where("name", "Anna").firstOrFail()).settings).toMatchObject({ seen: "2026-11-27T10:00:00.000Z", score: 10 });
    });
});

describe("LIKE patterns, the same on every database", () => {
    /** Titles holding LIKE's and GLOB's special characters, and a non-ASCII capital. */
    async function titled() {
        for (const name of ["50% off", "50 off", "a_b", "axb", "a*c", "a?c", "[draft] plan", "drafty", "C:\\temp", "Ärger"]) {
            await User.create({ name, email: `${name.length}-${Math.random()}@example.com` });
        }
    }

    const like = async (pattern: string, caseSensitive = false) =>
        (await User.query().whereLike("name", pattern, caseSensitive).orderBy("name").pluck("name")).all();

    it("% and _ are the wildcards, a backslash makes them literal, everything else matches itself", async () => {
        await titled();

        expect(await like("50\\% off")).toEqual(["50% off"]);
        expect(await like("a\\_b")).toEqual(["a_b"]);
        expect(await like("%[draft]%")).toEqual(["[draft] plan"]);
        expect(await like("C:\\temp")).toEqual(["C:\\temp"]);
        expect(await like("a*c", true)).toEqual(["a*c"]);
        expect(await like("a?c", true)).toEqual(["a?c"]);
        expect(await like("[draft]%", true)).toEqual(["[draft] plan"]);
    });

    it("ignoring case folds letters beyond ASCII", async () => {
        await titled();

        expect(await like("är%")).toEqual(["Ärger"]);
    });
});

describe("a JSON path in the methods that take a column", () => {
    /**
     * Four users: two with the dark theme and scores 2 and 3, one with the light theme and score 10, one with none.
     */
    async function themes() {
        await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark", score: 2 } });
        await User.create({ name: "Bella", email: "bella@example.com", settings: { theme: "light", score: 10 } });
        await User.create({ name: "Chris", email: "chris@example.com", settings: { theme: "dark", score: 3 } });
        await User.create({ name: "Dora", email: "dora@example.com" });
    }

    it("groupBy, having and an order on the grouped path read the value at the path", async () => {
        await themes();

        const grouped = () => User.query().select("settings->theme as theme").selectRaw("count(*) as total").groupBy("settings->theme");
        // a raw select's rows, as the database names their columns
        const read = async (query: ReturnType<typeof grouped>) => (await query.plain().get()) as unknown as { theme: string | null; total: number }[];
        const rows = await read(grouped().orderBy("settings->theme"));
        const counted = rows.map((row) => [row.theme, Number(row.total)]);

        // NULLs sort first, except on Postgres
        expect(counted).toEqual(
            dialect === "postgres"
                ? [
                      ["dark", 2],
                      ["light", 1],
                      [null, 1]
                  ]
                : [
                      [null, 1],
                      ["dark", 2],
                      ["light", 1]
                  ]
        );

        // MySQL finds a HAVING's columns in the select list, so it names the path's alias there
        if (dialect === "mysql") {
            await expect(read(grouped().having("settings->theme", "dark"))).rejects.toThrow(
                /having\(\) can't name the JSON path \[settings->theme\] on MySQL/
            );

            const dark = await read(grouped().having("theme", "dark"));
            expect(dark.map((row) => [row.theme, Number(row.total)])).toEqual([["dark", 2]]);

            return;
        }

        const dark = await read(grouped().having("settings->theme", "dark"));
        expect(dark.map((row) => [row.theme, Number(row.total)])).toEqual([["dark", 2]]);

        const either = await read(grouped().having("settings->theme", "light").orHaving("settings->theme", "dark").orderBy("settings->theme"));
        expect(either.map((row) => row.theme)).toEqual(["dark", "light"]);

        const between = await read(grouped().havingBetween("settings->theme", ["a", "e"]));
        expect(between.map((row) => row.theme)).toEqual(["dark"]);
    });

    it("pluck, value and soleValue read the value at the path", async () => {
        await themes();

        expect([...(await User.query().orderBy("id").pluck("settings->theme"))]).toEqual(["dark", "light", "dark", null]);
        expect(await User.query().orderBy("id").pluck("name", "settings->theme")).toEqual({ dark: "Chris", light: "Bella", null: "Dora" });
        expect(await User.where("name", "Bella").value("settings->theme")).toBe("light");
        expect(await User.where("name", "Bella").soleValue("settings->theme")).toBe("light");
    });

    it("min, max, sum, avg, count, increment and decrement refuse a path, naming what to write instead", async () => {
        await themes();

        for (const read of [
            () => User.query().min("settings->score"),
            () => User.query().max("settings->score"),
            () => User.query().sum("settings->score"),
            () => User.query().avg("settings->score"),
            () => User.query().count("settings->score")
        ]) {
            await expect(read()).rejects.toThrow(/takes a column, not the JSON path \[settings->score\].*selectRaw/);
        }

        await expect(User.query().increment("settings->score" as never)).rejects.toThrow(/increment\(\) takes a column, not the JSON path/);
        await expect(User.query().decrement("settings->score" as never, 2)).rejects.toThrow(/decrement\(\) takes a column, not the JSON path/);
        expect((await User.where("name", "Anna").firstOrFail()).settings).toEqual({ theme: "dark", score: 2 });
    });

    it.runIf(dialect === "postgres")("distinct on a path keeps one row per value at the path", async () => {
        await themes();

        const rows = await User.query().select("settings->theme as theme").distinct("settings->theme").orderBy("settings->theme").plain().get();

        expect(rows.map((row) => (row as unknown as { theme: string | null }).theme)).toEqual(["dark", "light", null]);
    });
});
