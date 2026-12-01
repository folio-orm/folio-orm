import { afterEach, describe, expect, it } from "vitest";
import { Collection, column, Model, Pivot, type CastsAttributes } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { schema, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Each record holds values of its own. A list, an object, a Date or binary data set up once (a column's default, a
 * relation's withDefault(), a query's withAttributes(), a pivot value) or given for several links at once is copied for
 * each record, so changing it in place on one record never changes another record, or what was set up.
 */

type Settings = { theme: string; alerts: { email: boolean; days: string[] } };

/** A colour: a value object that never changes, with a private field only its own class can read. */
class Colour {
    readonly #hex: string;

    /**
     * A colour from its hex code.
     */
    constructor(hex: string) {
        this.#hex = hex;
    }

    /**
     * The colour's hex code.
     */
    hex(): string {
        return this.#hex;
    }
}

/** A Colour stored as its hex code. */
const ColourCast: CastsAttributes<Colour | null, Colour | null> = {
    get: (_model, _key, value) => (value === null || value === undefined ? null : new Colour(value as string)),
    set: (_model, _key, value) => value?.hex() ?? null
};

/** A list of Colours stored as their hex codes, joined by commas. */
const PaletteCast: CastsAttributes<Colour[] | null, Colour[] | null> = {
    get: (_model, _key, value) =>
        value === null || value === undefined
            ? null
            : String(value)
                  .split(",")
                  .map((hex) => new Colour(hex)),
    set: (_model, _key, value) => value?.map((colour) => colour.hex()).join(",") ?? null
};

const REMIND_AT = "2026-01-05T09:00:00.000Z";
const VALID_UNTIL = "2027-01-01T00:00:00.000Z";

/** A note whose columns start with a list, an object, a Date, binary data and value objects. */
class Note extends Model.define("notes", {
    id: column.id(),
    folder_id: column.integer().nullable().fillable(),
    title: column.string().default("Untitled").fillable(),
    tags: column.json<string[]>().default([]).fillable(),
    settings: column
        .json<Settings>()
        .default({ theme: "light", alerts: { email: true, days: ["Monday"] } })
        .fillable(),
    remind_at: column.datetime().default(new Date(REMIND_AT)).fillable(),
    photo: column.cast<Buffer>({ get: (_model, _key, value) => value, set: (_model, _key, value) => value }).default(Buffer.from([1, 2, 3])),
    colour: column.cast(ColourCast).default(new Colour("#00ff00")),
    palette: column.cast(PaletteCast).default([new Colour("#ff0000"), new Colour("#0000ff")]),
    ...column.timestamps(),
    ...column.softDeletes()
}) {
    declare folder: Folder | null;
    declare home: Folder;
    declare labels: Collection<Label>;
    declare trials: Collection<Label>;
    declare stickers: Collection<Label>;
    declare dated: Collection<Label>;

    /**
     * The note's folder, with and without a default, and its labels.
     */
    relations() {
        return {
            folder: this.belongsTo(() => Folder, "folder_id"),
            home: this.belongsTo(() => Folder, "folder_id").withDefault({ name: "Home", options: { columns: ["title"] } }),
            labels: this.belongsToMany(() => Label, "label_note", "note_id", "label_id"),
            trials: this.belongsToMany(() => Label, "label_note", "note_id", "label_id")
                .withPivotValue("valid_until", new Date(VALID_UNTIL))
                .using(Trial),
            stickers: this.belongsToMany(() => Label, "label_note", "note_id", "label_id")
                .using(Sticker)
                .withPivot("meta"),
            dated: this.belongsToMany(() => Label, "label_note", "note_id", "label_id")
                .using(Trial)
                .withTimestamps("added_at", "changed_at")
        };
    }
}

/** A folder of notes. */
class Folder extends Model.define("folders", {
    id: column.id(),
    name: column.string().fillable(),
    options: column.json<{ columns: string[] }>().nullable().fillable()
}) {
    declare notes: Collection<Note>;

    /**
     * The folder's notes.
     */
    relations() {
        return { notes: this.hasMany(() => Note, "folder_id") };
    }
}

/** A label on notes. */
class Label extends Model.define("labels", {
    id: column.id(),
    name: column.string().fillable()
}) {
    declare pivot: Pivot & Record<string, unknown>;
}

/** A label's link to a note that holds for a time. */
class Trial extends Pivot.table("label_note" as never) {
    static override casts = { valid_until: "datetime" } as const;
}

/** A label's link to a note, with details kept as JSON. */
class Sticker extends Pivot.table("label_note" as never) {
    static override casts = { meta: "json" } as const;
}

useOwnTables(["folders", "notes", "labels", "label_note"], async () => {
    await schema().create("folders", (t) => {
        t.id();
        t.string("name");
        t.json("options").nullable();
    });
    await schema().create("notes", (t) => {
        t.id();
        t.integer("folder_id").nullable();
        t.string("title");
        t.json("tags").nullable();
        t.json("settings").nullable();
        t.timestamp("remind_at").nullable();
        t.binary("photo").nullable();
        t.string("colour", 20).nullable();
        t.string("palette").nullable();
        t.timestamps({ nullable: true });
        t.softDeletes();
    });
    await schema().create("labels", (t) => {
        t.id();
        t.string("name");
    });
    await schema().create("label_note", (t) => {
        t.integer("note_id");
        t.integer("label_id");
        t.timestamp("valid_until").nullable();
        t.json("meta").nullable();
        t.timestamp("added_at").nullable();
        t.timestamp("changed_at").nullable();
    });
});

afterEach(() => {
    Sticker.flushEventListeners();
    Trial.flushEventListeners();
});

describe("a column's default", () => {
    it("a list is each record's own: adding to one record's leaves every other record's alone", () => {
        const before = new Note();
        const anna = new Note();

        anna.tags.push("private");

        expect(anna.tags).toEqual(["private"]);
        expect(before.tags).toEqual([]);
        expect(new Note().tags).toEqual([]);
        expect((Note.attributes as { tags: string[] }).tags).toEqual([]);
    });

    it("an object is each record's own, down to the lists and objects inside it", () => {
        const before = new Note();
        const anna = new Note();

        anna.settings.theme = "dark";
        anna.settings.alerts.email = false;
        anna.settings.alerts.days.push("Tuesday");

        const start = { theme: "light", alerts: { email: true, days: ["Monday"] } };

        expect(before.settings).toEqual(start);
        expect(new Note().settings).toEqual(start);
        expect((Note.attributes as { settings: Settings }).settings).toEqual(start);
    });

    it("a Date and binary data are each record's own", () => {
        const before = new Note();
        const anna = new Note();

        anna.remind_at.setUTCFullYear(2030);
        anna.photo[0] = 99;

        expect(before.remind_at.toISOString()).toBe(REMIND_AT);
        expect(new Note().remind_at.toISOString()).toBe(REMIND_AT);
        expect([...before.photo]).toEqual([1, 2, 3]);
        expect([...new Note().photo]).toEqual([1, 2, 3]);
        expect(Buffer.isBuffer(new Note().photo)).toBe(true);
    });

    it("an object of a class of your own is given as it is, alone or in a list, and still works", () => {
        const note = new Note();

        expect(note.colour).toBeInstanceOf(Colour);
        expect(note.colour!.hex()).toBe("#00ff00");
        expect(note.palette!.map((colour) => colour.hex())).toEqual(["#ff0000", "#0000ff"]);

        note.palette!.push(new Colour("#ffffff"));

        expect(new Note().palette!.map((colour) => colour.hex())).toEqual(["#ff0000", "#0000ff"]);
    });

    it("what one record changes is saved on its own row only", async () => {
        const anna = new Note({ title: "Anna's" });

        anna.tags.push("private");
        anna.settings.theme = "dark";
        await anna.save();

        const bella = await Note.create({ title: "Bella's" });
        const rows = await Note.query().orderBy("id").get();

        expect(rows.map((note) => [note.title, note.tags, note.settings.theme])).toEqual([
            ["Anna's", ["private"], "dark"],
            ["Bella's", [], "light"]
        ]);
        expect(bella.tags).toEqual([]);
    });

    it("a record changed after it was created saves the change, and the next record starts from the default", async () => {
        const anna = await Note.create({ title: "Anna's" });

        expect(anna.isDirty()).toBe(false);

        anna.tags.push("private");

        expect(anna.isDirty("tags")).toBe(true);
        expect(anna.getOriginal("tags")).toEqual([]);

        await anna.save();

        expect((await Note.findOrFail(anna.id)).tags).toEqual(["private"]);
        expect((await Note.findOrFail((await Note.create({ title: "Bella's" })).id)).tags).toEqual([]);
    });

    it("a JSON path set on one record leaves every other record's alone", () => {
        const anna = new Note();

        anna.fillJsonAttribute("settings->alerts->email", false);

        expect(anna.settings.alerts.email).toBe(false);
        expect(new Note().settings.alerts.email).toBe(true);
    });

    it("firstOrNew() and make() give each record its own default too", async () => {
        const found = await Note.query().firstOrNew({ title: "One" });
        const made = Note.query().make({ title: "Two" });

        found.tags.push("private");
        made.settings.theme = "dark";

        expect(made.tags).toEqual([]);
        expect(found.settings.theme).toBe("light");
        expect(new Note().tags).toEqual([]);
    });

    it("the attributes of a model that names them in `attributes` are each record's own", () => {
        class Draft extends Model.table("notes" as never) {
            static override casts = { tags: "array" } as const;
            static override attributes = { tags: ["draft"] };
            declare tags: string[];
        }

        const anna = new Draft();

        anna.tags.push("private");

        expect(new Draft().tags).toEqual(["draft"]);
    });
});

describe("replicate() and withoutRelations()", () => {
    it("the copy's binary data is its own", () => {
        const note = new Note();
        const copies = [note.replicate(), note.withoutRelations()];

        note.photo[0] = 99;

        expect(copies.map((copy) => [...copy.photo])).toEqual([
            [1, 2, 3],
            [1, 2, 3]
        ]);
    });

    it("a list of value objects is the copy's own list, and its value objects still work", () => {
        const note = new Note();

        for (const copy of [note.replicate(), note.withoutRelations()]) {
            copy.palette!.pop();

            expect(copy.palette!.map((colour) => colour.hex())).toEqual(["#ff0000"]);
            expect(note.palette!.map((colour) => colour.hex())).toEqual(["#ff0000", "#0000ff"]);
        }
    });
});

describe("what a copied value keeps", () => {
    /** A note whose colour column starts with any value at all. */
    function startingWith(value: unknown) {
        class Sample extends Model.table("notes" as never) {
            static override attributes = { colour: value };
            declare colour: never;
        }

        return () => new Sample().colour as unknown;
    }

    it("a Collection is still a Collection, with its own items", () => {
        const start = startingWith(Collection.make([{ name: "One" }]));
        const first = start() as Collection<{ name: string }>;

        first.first()!.name = "Changed";
        first.push({ name: "Two" });

        expect(first).toBeInstanceOf(Collection);
        expect((start() as Collection<{ name: string }>).pluck("name")).toEqual(Collection.make(["One"]));
    });

    it("a Map, a Set and an array of numbers are copied, with what they hold", () => {
        const start = startingWith({ map: new Map([["days", ["Monday"]]]), set: new Set(["Monday"]), numbers: new Float32Array([1, 2]) });
        const first = start() as { map: Map<string, string[]>; set: Set<string>; numbers: Float32Array };

        first.map.get("days")!.push("Tuesday");
        first.set.add("Tuesday");
        first.numbers[0] = 99;

        expect(start()).toEqual({ map: new Map([["days", ["Monday"]]]), set: new Set(["Monday"]), numbers: new Float32Array([1, 2]) });
    });

    it("a value that holds itself is copied as one that holds itself", () => {
        const value: { name: string; self?: unknown } = { name: "One" };

        value.self = value;

        const copy = startingWith(value)() as typeof value;

        expect(copy).not.toBe(value);
        expect(copy.self).toBe(copy);
    });

    it("a JSON key called __proto__ stays an ordinary key", () => {
        const copy = startingWith(JSON.parse('{"__proto__": {"admin": true}}'))() as Record<string, unknown>;

        expect(Object.keys(copy)).toEqual(["__proto__"]);
        expect(copy.admin).toBeUndefined();
    });

    it("a function inside an object stays the function it is", () => {
        const label = () => "One";

        expect(startingWith({ label })()).toEqual({ label });
    });
});

describe("withDefault()", () => {
    it("each default model has values of its own, from a load and from a query", async () => {
        await Note.create({ title: "One" });
        await Note.create({ title: "Two" });

        const [one, two] = await Note.with("home").orderBy("id").get();

        one!.home.options!.columns.push("colour");

        expect(two!.home.options).toEqual({ columns: ["title"] });

        const third = await Note.with("home").firstOrFail();

        expect(third.home.options).toEqual({ columns: ["title"] });
    });

    it("plain rows have defaults of their own", async () => {
        await Note.create({ title: "One" });
        await Note.create({ title: "Two" });

        const rows = (await Note.with("home").orderBy("id").plain().get()) as unknown as { home: { options: { columns: string[] } } }[];

        rows[0]!.home.options.columns.push("colour");

        expect(rows[1]!.home.options).toEqual({ columns: ["title"] });
    });
});

describe("withAttributes()", () => {
    it("each model the query makes has values of its own", () => {
        const query = Note.query().withAttributes({ tags: ["shared"], remind_at: new Date(REMIND_AT) }, false);
        const one = query.make({ title: "One" });

        one.tags.push("private");
        one.remind_at.setUTCFullYear(2030);

        const two = query.make({ title: "Two" });

        expect(two.tags).toEqual(["shared"]);
        expect(two.remind_at.toISOString()).toBe(REMIND_AT);
        expect(query.getPendingAttributes()).toEqual({ tags: ["shared"], remind_at: new Date(REMIND_AT) });
    });

    it("changing a model's Date doesn't change the query's own condition", async () => {
        const query = Note.query().withAttributes({ remind_at: new Date(REMIND_AT) });
        const note = await query.create({ title: "One" });

        note.remind_at.setUTCFullYear(2030);

        expect((await query.clone().get()).map((found) => found.title)).toEqual(["One"]);
    });

    it("changing what getPendingAttributes() gives doesn't change the query", () => {
        const query = Note.query().withAttributes({ tags: ["shared"] }, false);

        (query.getPendingAttributes() as { tags: string[] }).tags.push("private");

        expect(query.make({ title: "One" }).tags).toEqual(["shared"]);
    });

    it("models found and updated through the query have values of their own", async () => {
        const query = Note.query().withAttributes({ tags: ["shared"] }, false);

        await Note.create({ title: "One" });
        await Note.create({ title: "Two" });

        const one = await query.updateOrCreate({ title: "One" }, {});

        one.tags.push("private");

        const two = await query.updateOrCreate({ title: "Two" }, {});

        expect(two.tags).toEqual(["shared"]);
    });
});

describe("pivot values", () => {
    it("changing a link's Date changes no other link, and not which links the relation finds", async () => {
        const note = await Note.create({ title: "One" });
        const urgent = await Label.create({ name: "Urgent" });
        const later = await Label.create({ name: "Later" });

        await note.related("trials").attach([urgent.id, later.id]);

        const [first, second] = await note.related("trials").orderBy("labels.id").get();

        (first!.pivot.valid_until as Date).setUTCFullYear(2040);

        expect((second!.pivot.valid_until as Date).toISOString()).toBe(VALID_UNTIL);

        const again = await note.related("trials").orderBy("labels.id").get();

        expect(again.map((label) => label.name)).toEqual(["Urgent", "Later"]);
        expect((again[0]!.pivot.valid_until as Date).toISOString()).toBe(VALID_UNTIL);
    });

    it("a listener that changes one link's Date as it's made changes no other link", async () => {
        const note = await Note.create({ title: "One" });
        const urgent = await Label.create({ name: "Urgent" });
        const later = await Label.create({ name: "Later" });
        const seen: string[] = [];

        Trial.creating((trial) => {
            const until = (trial as unknown as { valid_until: Date }).valid_until;

            seen.push(until.toISOString());
            until.setUTCFullYear(2040);
        });

        await note.related("trials").attach([urgent.id, later.id]);

        expect(seen).toEqual([VALID_UNTIL, VALID_UNTIL]);
    });

    it("attach() of several ids gives each link timestamps of its own", async () => {
        const note = await Note.create({ title: "One" });
        const urgent = await Label.create({ name: "Urgent" });
        const later = await Label.create({ name: "Later" });
        const years: number[] = [];

        Trial.creating((trial) => {
            const added = (trial as unknown as { added_at: Date }).added_at;

            years.push(added.getUTCFullYear());
            added.setUTCFullYear(2040);
        });

        await note.related("dated").attach([urgent.id, later.id]);

        expect(years).toEqual([new Date().getUTCFullYear(), new Date().getUTCFullYear()]);
    });

    it("attach() of several ids gives each link attributes of its own, and leaves the caller's alone", async () => {
        const note = await Note.create({ title: "One" });
        const urgent = await Label.create({ name: "Urgent" });
        const later = await Label.create({ name: "Later" });
        const meta = { seen: [] as number[] };

        Sticker.creating((sticker) => {
            const link = sticker as unknown as { label_id: number; meta: { seen: number[] } };

            link.meta.seen.push(link.label_id);
        });

        await note.related("stickers").attach([urgent.id, later.id], { meta });

        const labels = await note.related("stickers").orderBy("labels.id").get();

        expect(labels.map((label) => label.pivot.meta)).toEqual([{ seen: [urgent.id] }, { seen: [later.id] }]);
        expect(meta).toEqual({ seen: [] });
    });
});

describe("syncWithPivotValues()", () => {
    it("gives each link it updates attributes of its own, and leaves the caller's alone", async () => {
        const note = await Note.create({ title: "One" });
        const urgent = await Label.create({ name: "Urgent" });
        const later = await Label.create({ name: "Later" });
        const meta = { seen: [] as number[] };

        await note.related("stickers").attach([urgent.id, later.id]);

        Sticker.updating((sticker) => {
            const link = sticker as unknown as { label_id: number; meta: { seen: number[] } };

            link.meta.seen.push(link.label_id);
        });

        await note.related("stickers").syncWithPivotValues([urgent.id, later.id], { meta });

        const labels = await note.related("stickers").orderBy("labels.id").get();

        expect(labels.map((label) => label.pivot.meta)).toEqual([{ seen: [urgent.id] }, { seen: [later.id] }]);
        expect(meta).toEqual({ seen: [] });
    });
});
