import { describe, expect, it } from "vitest";
import { column, connection, db, Model, Relation, sql, transaction, Collection, MorphToConstraint } from "folio-orm";
import { dialect, useDatabase } from "#tests/support/db";
import { Comment, Country, Employee, Image, Item, Order, Post, Profile, Role, Shipment, Tag, User, Video } from "#tests/support/models";
import { schema, useOwnTables, useQueryLog } from "#tests/support/helpers";

useDatabase();
const queries = useQueryLog();

/*
 * Eager loading on every database: null, zero and empty keys, keys the database matches in its own way, keys of
 * different types on the two sides, selects that leave out the keys a load needs, one relation reached by several
 * paths, missing rows in nested loads, per-parent limits, pivot rows, soft-deleted rows in every relation kind, self
 * relations, copies of a query, relations on a base class, and the types of loaded values.
 */

/** Users over the users table with a hasMany keyed by a nullable column and a pivot relation keyed by text. */
class KeyedUser extends Model.table("users") {
    declare country: Country | null;
    declare countryMates: Collection<User>;
    declare roles: Collection<Role>;
    declare rolesByText: Collection<Role>;

    /**
     * The users in the same country, and roles through a pivot whose user column is text.
     */
    relations() {
        return {
            country: this.belongsTo(() => Country, "country_id"),
            countryMates: this.hasMany(() => User, "country_id", "country_id"),
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id"),
            rolesByText: this.belongsToMany(() => Role, "text_role_user" as never, "user_id", "role_id")
        };
    }
}

/** A region with a text code. */
class Region extends Model.define("regions", {
    id: column.id(),
    code: column.string().fillable()
}) {}

/** A shop that points at its region by code. */
class Shop extends Model.define("shops", {
    id: column.id(),
    name: column.string().fillable(),
    region_code: column.string().nullable().fillable()
}) {
    declare region: Region | null;

    /**
     * The shop's region, matched by code.
     */
    relations() {
        return { region: this.belongsTo(() => Region, "region_code", "code") };
    }
}

/** An article whose columns are camelCase. */
class Article extends Model.define("articles", {
    id: column.id(),
    authorId: column.integer().fillable(),
    title: column.string().fillable(),
    createdAt: column.datetime().fillable()
}) {}

/** An author of articles. */
class Author extends Model.define("authors", {
    id: column.id(),
    name: column.string().fillable()
}) {
    declare articles: Collection<Article>;

    /**
     * The author's articles, keyed by a camelCase column.
     */
    relations() {
        return { articles: this.hasMany(() => Article, "authorId") };
    }
}

/** A wallet with an int key. */
class Wallet extends Model.define("wallets", {
    id: column.id(),
    name: column.string().fillable()
}) {
    declare payments: Collection<Payment>;

    /**
     * The wallet's payments, through a bigint foreign key.
     */
    relations() {
        return { payments: this.hasMany(() => Payment, "wallet_id") };
    }
}

/** A payment whose wallet_id is a bigint (text on Postgres and SQL Server) pointing at an int key (a number). */
class Payment extends Model.define("payments", {
    id: column.id(),
    wallet_id: column.integer().fillable()
}) {
    declare wallet: Wallet | null;

    /**
     * The payment's wallet.
     */
    relations() {
        return { wallet: this.belongsTo(() => Wallet, "wallet_id") };
    }
}

/** A customer keyed by a uuid (a uuid column on Postgres), with notes through a varchar(36) morph id. */
class Customer extends Model.define("bank_customers", {
    id: column.uuid(),
    name: column.string().fillable(),
    email: column.string().fillable(),
    tier: column.string().fillable(),
    ...column.timestamps()
}) {
    declare notes: Collection<Note>;

    /**
     * The customer's notes.
     */
    relations() {
        return { notes: this.morphMany(() => Note, "notable") };
    }
}

/** A note on any model: notable_id is varchar(36), shared by integer- and uuid-keyed models. */
class Note extends Model.define("notes", {
    id: column.id(),
    notable_type: column.string().fillable(),
    notable_id: column.string().fillable(),
    body: column.string().fillable()
}) {
    declare notable: Customer | null;

    /**
     * The model the note is on.
     */
    relations() {
        return { notable: this.morphTo<typeof Customer>() };
    }
}

Relation.morphMap({ customer: Customer });

/** Posts read through a base class that declares the relation. */
class CreatedPost extends Model.table("posts") {
    declare creator: User | null;

    /**
     * The post's creator, declared once for every subclass.
     */
    relations() {
        return { creator: this.belongsTo(() => User, "user_id") };
    }
}

/** Only published posts, with the relation from the base class. */
class PublishedPost extends CreatedPost {
    /**
     * Only published posts.
     */
    static override booted(): void {
        this.addGlobalScope("published", (q) => q.whereNotNull("published_at"));
    }
}

/** A user that always loads its country. */
class CountriedUser extends User {
    static override alwaysWith = ["country"];
}

/** A post whose author always loads its country. */
class CountriedPost extends Model.table("posts") {
    declare author: CountriedUser | null;

    /**
     * The post's author, as a CountriedUser.
     */
    relations() {
        return { author: this.belongsTo(() => CountriedUser, "user_id") };
    }
}

/** An employee that always loads its manager, who is a LoopingEmployee too. */
class LoopingEmployee extends Model.table("employees") {
    static override timestamps = false;
    static override alwaysWith = ["manager"];

    declare manager: LoopingEmployee | null;

    /**
     * The employee's manager, of the same class.
     */
    relations() {
        return { manager: this.belongsTo(() => LoopingEmployee, "manager_id") };
    }
}

useOwnTables(["text_role_user", "regions", "shops", "authors", "articles", "wallets", "payments", "notes"], async () => {
    await schema().create("text_role_user", (t) => {
        t.string("user_id", 20);
        t.integer("role_id");
    });
    await schema().create("regions", (t) => {
        t.id();
        t.string("code", 10);
    });
    await schema().create("shops", (t) => {
        t.id();
        t.string("name");
        t.string("region_code", 10).nullable();
    });
    await schema().create("authors", (t) => {
        t.id();
        t.string("name");
    });
    await schema().create("articles", (t) => {
        t.id();
        t.integer("authorId");
        t.string("title");
        t.dateTime("createdAt");
    });
    await schema().create("wallets", (t) => {
        t.id();
        t.string("name");
    });
    await schema().create("payments", (t) => {
        t.id();
        t.bigInteger("wallet_id");
    });
    await schema().create("notes", (t) => {
        t.id();
        t.string("notable_type", 50);
        t.string("notable_id", 36);
        t.string("body");
    });
});

/**
 * Insert a country with the id 0 (MySQL turns an inserted 0 into the next id unless told not to, and SQL Server needs
 * IDENTITY_INSERT for an explicit id).
 */
async function countryZero() {
    if (dialect === "mysql") {
        await transaction(async () => {
            const k = connection().current();
            await sql`set session sql_mode = concat(@@sql_mode, ',NO_AUTO_VALUE_ON_ZERO')`.execute(k);
            await sql`insert into countries (id, name, code) values (0, 'Nowhere', 'ZZ')`.execute(k);
            await sql`set session sql_mode = default`.execute(k);
        });
    } else if (dialect === "mssql") {
        await sql`set identity_insert countries on; insert into countries (id, name, code) values (0, 'Nowhere', 'ZZ'); set identity_insert countries off;`.execute(
            db()
        );
    } else {
        await sql`insert into countries (id, name, code) values (0, 'Nowhere', 'ZZ')`.execute(db());
    }

    return Country.findOrFail(0);
}

/**
 * Wait for a promise at most `ms` milliseconds: what it gives, or "timeout".
 */
async function within<T>(ms: number, promise: Promise<T>): Promise<T | "timeout"> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<"timeout">((resolve) => {
        timer = setTimeout(() => resolve("timeout"), ms);
    });

    try {
        return await Promise.race([promise, timeout]);
    } finally {
        clearTimeout(timer);
    }
}

describe("null, zero and empty keys", () => {
    /**
     * Anna and Bella with no country, Chris in the United Kingdom.
     */
    async function seed() {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        await User.create({ name: "Anna", email: "anna@example.com" });
        await User.create({ name: "Bella", email: "bella@example.com" });
        await User.create({ name: "Chris", email: "chris@example.com", country_id: gb.id });

        return gb;
    }

    it("belongsTo, a hasMany keyed by a nullable column and a pivot relation load with no null in their bindings", async () => {
        await seed();
        queries.length = 0;

        const users = await KeyedUser.query().with("country", "countryMates", "roles").orderBy("id").get();

        expect(users.filter((u) => u.country === null).length).toBe(2);
        expect(users.map((u) => u.countryMates.length)).toEqual([0, 0, 1]);

        const countries = queries.find((q) => /countries/.test(q.sql))!;
        expect(countries.parameters).not.toContain(null);
        expect(countries.sql).not.toMatch(/null\s*[,)]/i);
    });

    it("no query runs when every key is null, and load() on a null key gives null", async () => {
        await seed();
        queries.length = 0;

        const nobody = await KeyedUser.whereNull("country_id").with("country").get();

        expect(queries.filter((q) => /countries/.test(q.sql)).length).toBe(0);
        expect(nobody.every((u) => u.country === null)).toBe(true);

        const anna = await KeyedUser.whereNull("country_id").firstOrFail();
        const loaded = await anna.load("country");
        expect(loaded.country).toBeNull();
    });

    it("a foreign key of 0 loads its row", async () => {
        const zero = await countryZero();
        await Country.create({ name: "United Kingdom", code: "GB" });
        const u = await User.create({ name: "Zed", email: "zed@example.com", country_id: 0 });

        expect((await User.query().with("country").findOrFail(u.id)).country?.code).toBe("ZZ");
        expect((await u.related("country").first())?.code).toBe("ZZ");
        expect(await User.query().whereBelongsTo(zero, "country").count()).toBe(1);
        expect(await zero.related("users").count()).toBe(1);
    });

    it("string keys of '0' and '' are keys", async () => {
        const zero = await Item.forceCreate({ id: "0", name: "zero" });
        const empty = await Item.forceCreate({ id: "", name: "empty" });
        await Shipment.create({ item_id: "0" });
        await Shipment.create({ item_id: "" });

        const items = await Item.query().with("shipments").orderBy("name").get();

        expect(items.map((i) => [i.name, i.shipments.length])).toEqual([
            ["empty", 1],
            ["zero", 1]
        ]);
        expect(await zero.related("shipments").count()).toBe(1);
        expect(await empty.related("shipments").count()).toBe(1);
        expect((await Shipment.query().with("item").get()).map((s) => s.item?.name).sort()).toEqual(["empty", "zero"]);
    });
});

describe("keys the database matches in its own way", () => {
    // MySQL's and SQL Server's default collations match keys that differ in case, and SQL Server's ignores trailing
    // spaces; an eager load matches its rows exactly, so the loaded relation can hold fewer rows than has() counts
    const ignoresCase = dialect === "mysql" || dialect === "mssql";
    const ignoresTrailingSpaces = dialect === "mssql";

    it("a key that differs in case: has() follows the database, the loaded relation matches exactly", async () => {
        await Region.create({ code: "GB" });
        const shop = await Shop.create({ name: "Corner", region_code: "gb" });

        expect(await Shop.has("region").count()).toBe(ignoresCase ? 1 : 0);
        expect((await Shop.with("region").findOrFail(shop.id)).region).toBeNull();
    });

    it("a key with a trailing space: has() follows the database, the loaded relation matches exactly", async () => {
        await Region.create({ code: "GB" });
        const shop = await Shop.create({ name: "Corner", region_code: "GB " });

        expect(await Shop.has("region").count()).toBe(ignoresTrailingSpaces ? 1 : 0);
        expect((await Shop.with("region").findOrFail(shop.id)).region).toBeNull();
    });

    it("counts and whereHas match the shipments the database matches; eager loads only the exact key", async () => {
        const item = await Item.forceCreate({ id: "ABC-1", name: "x" });
        await Shipment.forceCreate({ item_id: "abc-1" });
        await Shipment.forceCreate({ item_id: "ABC-1 " });
        await Shipment.forceCreate({ item_id: "ABC-1" });

        const inDatabase = 1 + (ignoresCase ? 1 : 0) + (ignoresTrailingSpaces ? 1 : 0);

        expect(await item.related("shipments").count()).toBe(inDatabase);
        expect((await Item.with("shipments").firstOrFail()).shipments).toHaveLength(1);
        expect((await Item.withCount("shipments").firstOrFail()).getAttribute("shipments_count")).toBe(inDatabase);

        const shipments = await Shipment.with("item").get();
        expect(shipments.filter((s) => s.item).length).toBe(1);
        expect(await Shipment.whereHas("item").count()).toBe(inDatabase);
    });

    it("finds the related rows of the last of 12,000 parents with mixed-case keys", { timeout: 120_000 }, async () => {
        const now = new Date();
        const ids = Array.from({ length: 12_000 }, (_, i) => `Item-${String(i).padStart(5, "0")}-AbCdEf`);

        for (let i = 0; i < ids.length; i += 400) {
            await Item.insert(ids.slice(i, i + 400).map((id) => ({ id, name: "x", created_at: now, updated_at: now })));
        }

        const last = ids[ids.length - 1]!;
        await Shipment.create({ item_id: last, address: null } as never);
        await Shipment.create({ item_id: ids[0]!, address: null } as never);

        const loaded = await Item.with("shipments").get();

        expect(loaded.length).toBe(12_000);
        expect(loaded.find((i) => i.id === last)!.shipments.length).toBe(1);
        expect(loaded.find((i) => i.id === ids[0])!.shipments.length).toBe(1);
        expect(loaded.filter((i) => i.shipments.length > 0).length).toBe(2);
    });
});

describe("keys of different types on the two sides", () => {
    it("an integer key and a text pivot column load the linked rows; Postgres refuses to compare the two", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });
        await db()
            .insertInto("text_role_user" as never)
            .values([
                { user_id: String(anna.id), role_id: admin.id },
                { user_id: String(anna.id), role_id: editor.id }
            ] as never)
            .execute();

        if (dialect === "postgres") {
            await expect(KeyedUser.with("rolesByText").findOrFail(anna.id)).rejects.toThrow(/operator does not exist: character varying = integer/);
            await expect(KeyedUser.has("rolesByText").count()).rejects.toThrow(/operator does not exist: character varying = integer/);
        } else {
            expect((await KeyedUser.with("rolesByText").findOrFail(anna.id)).rolesByText.length).toBe(2);
            expect(await KeyedUser.has("rolesByText").count()).toBe(1);
        }
    });

    it("a bigint foreign key loads its int-keyed parent, and the parent its children", async () => {
        const wallet = await Wallet.create({ name: "main" });
        await Payment.create({ wallet_id: wallet.id });
        await Payment.create({ wallet_id: wallet.id });

        const loaded = await Wallet.with("payments").firstOrFail();
        expect(loaded.payments).toHaveLength(2);

        const payment = await Payment.with("wallet").firstOrFail();
        expect(payment.wallet?.is(wallet)).toBe(true);
        expect(await Payment.query().whereBelongsTo(wallet, "wallet").count()).toBe(2);
        expect((await Payment.query().get()).every((p) => p.wallet_id == wallet.id)).toBe(true);
    });

    it("Collection.find() treats 1 and '1' as the same key", async () => {
        const wallet = await Wallet.create({ name: "main" });
        await Payment.create({ wallet_id: wallet.id });

        const payment = await Payment.firstOrFail();
        const wallets = await Wallet.query().get();

        expect(wallets.find(payment.wallet_id)).toBeTruthy();
    });

    it("a uuid key and a varchar morph id: loads and morphTo work; Postgres refuses to compare the two in SQL", async () => {
        const customer = await Customer.create({ name: "Anna", email: "anna@example.com", tier: "basic" });
        await customer.related("notes").create({ body: "hi" });

        if (dialect === "postgres") {
            await expect(Customer.query().whereHas("notes").count()).rejects.toThrow(/operator does not exist: character varying = uuid/);
            await expect(Customer.query().withCount("notes").firstOrFail()).rejects.toThrow(/operator does not exist: character varying = uuid/);
        } else {
            expect(await Customer.query().whereHas("notes").count()).toBe(1);
            expect((await Customer.query().withCount("notes").firstOrFail()).getAttribute("notes_count")).toBe(1);
        }

        expect((await Customer.with("notes").firstOrFail()).notes).toHaveLength(1);
        expect(((await Note.with("notable").firstOrFail()).notable as Customer | null)?.name).toBe("Anna");
    });
});

describe("selects that leave out the keys a load needs", () => {
    /**
     * Anna with two posts, the first one commented.
     */
    async function seed() {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const post = await Post.create({ user_id: anna.id, title: "one" });
        await Post.create({ user_id: anna.id, title: "two" });
        await post.related("comments").create({ body: "nice" });

        return anna;
    }

    it("a nested load under a select without the key is refused, naming the key", async () => {
        await seed();

        const users = User.query()
            .with({ posts: (q: ReturnType<typeof Post.query>) => q.select("title", "user_id") } as never, "posts.comments")
            .get();

        await expect(users).rejects.toThrow(/posts\.id, which the select left out/);
    });

    it("a column list without the foreign key in plain mode is refused, naming the key", async () => {
        await seed();

        await expect(User.query().with("posts:id,title").plain().get()).rejects.toThrow(/user_id, which the select left out/);
    });

    it("select('title').with('author') is refused, naming the key", async () => {
        await seed();

        await expect(Post.query().select("title").with("author").get()).rejects.toThrow(/posts\.user_id, which the select left out/);
    });

    it("in strict mode, the same loads are refused", async () => {
        await seed();
        Model.shouldBeStrict();

        try {
            await expect(User.query().select("name").with("posts").get()).rejects.toThrow(/users\.id/);
            await expect(User.query().with("posts:id,title").get()).rejects.toThrow(/posts\.user_id/);
            await expect(Post.query().select("title").with("author").get()).rejects.toThrow(/posts\.user_id/);
        } finally {
            Model.shouldBeStrict(false);
        }
    });
});

describe("one relation named twice, or reached by several paths", () => {
    /**
     * Anna in the United Kingdom with a post (3 votes) commented by Bella, and a post (0 votes) with a tag and an image;
     * Bella in Ireland.
     */
    async function seed() {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const ie = await Country.create({ name: "Ireland", code: "IE" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: ie.id });
        const hot = await Post.create({ user_id: anna.id, title: "Hot", votes: 3 });
        const cold = await Post.create({ user_id: anna.id, title: "Cold", votes: 0 });
        await hot.related("comments").create({ body: "nice", user_id: bella.id });
        const tag = await Tag.create({ name: "news" });
        await cold.related("tags").attach(tag.id);
        await Image.create({ url: "x.png", imageable_type: "post", imageable_id: cold.id });

        return { anna, bella, hot, cold };
    }

    it("a constraint on a relation isn't dropped by a later path through it, and the relation is queried once", async () => {
        await seed();
        queries.length = 0;

        const users = await User.with({ posts: (p) => p.where("votes", ">", 1) })
            .with("posts.author", "posts.comments")
            .get();

        expect(users.flatMap((u) => [...u.posts]).every((p) => p.votes > 1)).toBe(true);
        expect(users.flatMap((u) => [...u.posts]).length).toBe(1);
        expect(queries.filter((q) => /from "?`?\[?posts/i.test(q.sql) && !/comments/.test(q.sql)).length).toBe(1);
    });

    it("a model reached two ways gets its nested relations both ways, and an empty sibling stops nothing", async () => {
        const { cold } = await seed();

        const posts = await Post.with("author.country", "comments.user.country", "tags", "image").orderBy("id").get();

        for (const post of posts) {
            expect(post.author!.relationLoaded("country")).toBe(true);

            for (const comment of post.comments) {
                expect(comment.user!.relationLoaded("country")).toBe(true);
            }
        }

        const loadedCold = posts.find((p) => p.id === cold.id)!;
        expect(loadedCold.comments.length).toBe(0);
        expect(loadedCold.tags.map((t) => t.name)).toEqual(["news"]);
        expect(loadedCold.image?.url).toBe("x.png");
    });

    it("comment.user, post.author and post.comments.user each load their own users, even with overlapping ids", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        const post = await Post.create({ user_id: anna.id, title: "Anna's post" });
        const video = await Video.create({ title: "clip" });
        await Comment.create({ body: "on post", user_id: bella.id, commentable_type: "post", commentable_id: post.id });
        await Comment.create({ body: "on video", user_id: anna.id, commentable_type: "video", commentable_id: video.id });

        const comments = await Comment.query()
            .with("user")
            .with("commentable", (m: MorphToConstraint) => m.morphWith({ post: ["author", "comments.user"], video: ["comments"] }))
            .orderBy("id")
            .get();

        expect(comments.map((c) => c.user?.name)).toEqual(["Bella", "Anna"]);

        const onPost = comments[0]!.commentable as Post;
        expect((onPost.getRelation("author") as User | null)?.name).toBe("Anna");
        expect((onPost.getRelation("comments") as Comment[]).map((c) => (c.getRelation("user") as User | null)?.name)).toEqual(["Bella"]);
        expect(((comments[1]!.commentable as Video).getRelation("comments") as Comment[]).map((c) => c.body)).toEqual(["on video"]);
    });

    it("a related model's alwaysWith relations load when it is eager loaded", async () => {
        const country = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: country.id });
        await Post.create({ user_id: anna.id, title: "one" });

        const post = await CountriedPost.with("author").firstOrFail();

        expect(post.author?.relationLoaded("country")).toBe(true);
        expect((post.author!.getRelation("country") as Country | null)?.name).toBe("United Kingdom");
    });
});

describe("nested loads through missing or empty relations", () => {
    it("a missing author, an author with no country and a post with no comments", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        const lonely = await Post.create({ user_id: anna.id, title: "lonely" });
        const orphan = await Post.create({ user_id: bella.id, title: "orphan" });
        await Comment.create({ body: "hi", commentable_type: "post", commentable_id: orphan.id, user_id: 999 });
        await bella.delete();

        const posts = await Post.query().with("author.country", "author.posts.comments", "latestComment.user").withCount("comments").get();

        expect(posts.find((p) => p.id === orphan.id)!.author).toBeNull();
        expect(posts.find((p) => p.id === lonely.id)!.latestComment).toBeNull();
        expect(posts.find((p) => p.id === orphan.id)!.latestComment!.user).toBeNull();
        expect(posts.find((p) => p.id === lonely.id)!.author!.country).toBeNull();
    });

    it("a chain of belongsTo that ends early", async () => {
        const boss = await Employee.create({ name: "Boss" });
        await Employee.create({ name: "Mid", manager_id: boss.id });

        const rows = await Employee.query().with("manager.manager.manager").orderBy("id").get();

        expect(rows.map((e) => e.manager?.name ?? null)).toEqual([null, "Boss"]);
    });

    it("toJSON() and a plain read give null for a missing nested belongsTo and hasOne", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const post = await Post.create({ user_id: anna.id, title: "P" });

        const loaded = await Post.with("author.country", "author.profile").findOrFail(post.id);
        expect(loaded.toJSON()).toMatchObject({ author: { country: null, profile: null } });

        const plain = await Post.with("author.country").plain().first();
        expect(JSON.parse(JSON.stringify(plain))).toMatchObject({ author: { country: null } });
        expect(await Profile.count()).toBe(0);
    });
});

describe("rows shared by several parents and per-parent limits", () => {
    /**
     * Four users, each linked to both of two roles.
     */
    async function seed() {
        const admin = await Role.create({ name: "admin" });
        const editor = await Role.create({ name: "editor" });

        for (const name of ["Anna", "Bella", "Chris", "Dora"]) {
            const u = await User.create({ name, email: `${name.toLowerCase()}@example.com` });
            await u.related("roles").attach([admin.id, editor.id]);
        }
    }

    it("each parent gets every linked row, with its own pivot and its own instance", async () => {
        await seed();

        const users = await User.with("roles").orderBy("id").get();

        expect(users.map((u) => u.roles.length)).toEqual([2, 2, 2, 2]);

        for (const u of users) {
            for (const r of u.roles) {
                expect(Number(r.pivot.user_id)).toBe(u.id);
            }
        }

        expect(users[0]!.roles[0]).not.toBe(users[1]!.roles[0]);
    });

    it("a per-parent limit gives each parent its own first row", async () => {
        await seed();

        const limited = await User.with({ roles: (q) => q.orderBy("roles.name").limit(1) })
            .orderBy("id")
            .get();

        expect(limited.map((u) => u.roles.map((r) => r.name))).toEqual([["admin"], ["admin"], ["admin"], ["admin"]]);
    });

    it("a per-parent limit and a nested count in one load", async () => {
        for (const name of ["Anna", "Bella"]) {
            const u = await User.create({ name, email: `${name.toLowerCase()}@example.com` });

            for (const n of [1, 2, 3]) {
                const p = await Post.create({ user_id: u.id, title: `${name} ${n}` });
                await p.related("comments").create({ body: "c" });
            }
        }

        const users = await User.with({ posts: (q) => q.withCount("comments").latest().limit(2) }).get();

        expect(users.map((u) => u.posts.length)).toEqual([2, 2]);
        expect(users.every((u) => u.posts.every((p) => p.getAttribute("comments_count" as never) === 1))).toBe(true);
    });

    it("a per-parent limit partitioned by a camelCase column", async () => {
        const anna = await Author.create({ name: "Anna" });
        await Article.create({ authorId: anna.id, title: "old", createdAt: new Date("2026-01-01T00:00:00Z") });
        await Article.create({ authorId: anna.id, title: "new", createdAt: new Date("2026-02-01T00:00:00Z") });

        const authors = await Author.with({ articles: (q) => q.orderByDesc("createdAt").limit(1) }).get();

        expect(authors[0]!.articles.map((a) => a.title)).toEqual(["new"]);
    });
});

describe("pivot rows", () => {
    it("with() and withCount() agree on a post tagged twice with one tag", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const post = await Post.create({ user_id: anna.id, title: "t" });
        const tag = await Tag.create({ name: "news" });
        await db()
            .insertInto("taggables")
            .values([
                { tag_id: tag.id, taggable_type: "post", taggable_id: post.id },
                { tag_id: tag.id, taggable_type: "post", taggable_id: post.id }
            ])
            .execute();

        const p = await Post.query().with("tags").withCount("tags").findOrFail(post.id);

        expect(p.tags.length).toBe(p.getAttribute("tags_count"));
    });

    it("pivot timestamps are Dates with a pivot class and without; another pivot column needs the pivot class's cast", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const admin = await Role.create({ name: "admin" });
        await anna.related("roles").attach(admin.id, { expires_at: new Date("2027-01-01T00:00:00Z") });

        const viaUser = (await User.query().with("roles").findOrFail(anna.id)).roles[0]!.pivot as unknown as Record<string, unknown>;
        const viaRole = (await Role.query().with("users").findOrFail(admin.id)).users[0]!.pivot as unknown as Record<string, unknown>;

        expect(viaUser.expires_at).toBeInstanceOf(Date);
        expect(viaUser.created_at).toBeInstanceOf(Date);
        expect(viaRole.created_at).toBeInstanceOf(Date);

        // without a pivot class, SQLite gives the text it stored; the other drivers give a Date
        if (dialect === "sqlite") {
            expect(viaRole.expires_at).toBe("2027-01-01 00:00:00");
        } else {
            expect(viaRole.expires_at).toBeInstanceOf(Date);
        }
    });
});

describe("soft-deleted rows stay out of every relation kind", () => {
    it("hasManyThrough leaves out the posts of a trashed user, in loads, counts and has()", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        await Country.create({ name: "Ireland", code: "IE" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: gb.id });
        await Post.create({ user_id: anna.id, title: "a" });
        await Post.create({ user_id: bella.id, title: "b" });
        await bella.delete();

        const loaded = await Country.query().with("posts").withCount("posts", "users").findOrFail(gb.id);

        expect(loaded.posts.map((p) => p.user_id)).not.toContain(bella.id);
        expect(loaded.getAttribute("posts_count")).toBe(loaded.posts.length);
        expect(loaded.getAttribute("posts_count")).toBe(1);
        expect(loaded.getAttribute("users_count")).toBe(1);
        expect(await Country.query().has("posts").count()).toBe(1);

        await anna.delete();

        expect(await Country.query().has("posts").count()).toBe(0);
    });

    it("belongsToMany, withCount and whereHas leave out the trashed user", async () => {
        const country = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: country.id });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: country.id });
        const admin = await Role.create({ name: "admin" });

        for (const user of [anna, bella]) {
            await Post.create({ user_id: user.id, title: `${user.name}'s post` });
            await user.related("roles").attach(admin.id);
        }

        await bella.delete();

        expect((await Role.with("users").firstOrFail()).users.map((u) => u.id)).not.toContain(bella.id);
        expect((await Country.withCount("users").firstOrFail()).getAttribute("users_count")).toBe(1);
        expect(await Country.whereHas("users", (q) => q.where("name", "Bella")).count()).toBe(0);
        expect((await Role.withCount("users").firstOrFail()).getAttribute("users_count")).toBe(1);
    });
});

describe("self relations", () => {
    /**
     * Anna manages Ben, Ben manages Cat, Cat manages Dan.
     */
    async function seedChain() {
        const anna = await Employee.create({ name: "Anna" });
        const ben = await Employee.create({ name: "Ben", manager_id: anna.id });
        const cat = await Employee.create({ name: "Cat", manager_id: ben.id });
        await Employee.create({ name: "Dan", manager_id: cat.id });
    }

    it("nested self relations, counts and whereHas on the same table load", async () => {
        await seedChain();

        const staff = await Employee.query()
            .with("manager.manager.manager", "reports.reports")
            .withCount("reports")
            .whereHas("manager", (q) => q.whereHas("manager"))
            .orderBy("name")
            .get();

        expect(staff.map((e) => [e.name, e.manager?.manager?.name, e.getAttribute("reports_count")])).toEqual([
            ["Cat", "Anna", 1],
            ["Dan", "Ben", 0]
        ]);
    });

    it("a model whose alwaysWith loads its own class finishes", async () => {
        await seedChain();

        const manager = LoopingEmployee.where("name", "Dan")
            .firstOrFail()
            .then((dan) => (dan.getRelation("manager") as LoopingEmployee | null)?.name ?? null);

        expect(await within(5000, manager)).toBe("Cat");
    });
});

describe("copies of a query and relations on a base class", () => {
    it("a clone loads, counts and keeps withTrashed; changes to the clone stay in the clone", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 1 });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 0 });
        await Post.create({ user_id: anna.id, title: "A1", votes: 5 });
        await bella.delete();

        const base = User.query().with("posts").withCount("roles").withTrashed().orderBy("id");
        const copy = base.clone().where("votes", ">", 0);
        const [a, b] = [await base.get(), await copy.get()];

        expect(b[0]!.posts).toBeDefined();
        expect(b[0]!.getAttribute("roles_count")).toBe(0);
        expect(a.length).toBe(await User.withTrashed().count());
        expect(b.length).toBe(1);

        copy.with({ posts: (q) => q.where("votes", ">", 100) });

        expect((await base.get())[0]!.posts.length).toBe(1);
        expect((await copy.get())[0]!.posts.length).toBe(0);
    });

    it("whereHas, with and has through a base-class relation use the subclass's table and scopes", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        await Post.create({ user_id: anna.id, title: "published", published_at: new Date() });
        await Post.create({ user_id: anna.id, title: "draft" });
        await Post.create({ user_id: bella.id, title: "Bella's", published_at: new Date() });

        const annas = await PublishedPost.whereHas("creator", (q) => q.where("name", "Anna")).get();
        expect(annas.map((p) => p.title)).toEqual(["published"]);
        expect(annas[0]).toBeInstanceOf(PublishedPost);

        const loaded = await PublishedPost.with("creator").orderBy("id").get();
        expect(loaded.map((p) => p.creator?.name)).toEqual(["Anna", "Bella"]);
        expect(await PublishedPost.has("creator").count()).toBe(2);

        const users = await User.with({ posts: (q) => q.where("votes", ">=", 0) }).get();
        expect(users.map((u) => u.posts.length).sort()).toEqual([1, 2]);
    });
});

describe("values in eager-loaded relations", () => {
    it("keep the same types as top-level rows, in models and in plain mode", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Order.create({ user_id: anna.id, total: "120.50" });
        await Post.create({ user_id: anna.id, title: "Hello" });

        const [user] = await User.with("orders", "posts").whereKey(anna.id).get();
        expect(user!.orders[0]!.total).toBe("120.50");
        expect(user!.posts[0]!.created_at).toBeInstanceOf(Date);

        const [plain] = await User.with("orders", "posts").whereKey(anna.id).plain().get();
        expect(plain!.orders[0]!.total).toBe("120.50");
        expect(plain!.posts[0]!.created_at).toBeInstanceOf(Date);
    });
});
