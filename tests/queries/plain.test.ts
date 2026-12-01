import { describe, expect, expectTypeOf, it } from "vitest";
import { Collection, Model, type PlainRow, MorphToConstraint } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Comment, Country, Post, Role, User, Video } from "#tests/support/models";

useDatabase();

/**
 * Anna (United Kingdom) with two posts, a role and a comment on her post; Bella (Ireland) with one post; Chris with nothing.
 */
async function seed() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const ie = await Country.create({ name: "Ireland", code: "IE" });
    const anna = await User.create({
        name: "Anna",
        email: "anna@example.com",
        password: "secret",
        country_id: gb.id,
        settings: { theme: "dark" },
        is_admin: true,
        balance: "12.5",
        born_on: "1990-05-17"
    });
    const bella = await User.create({ name: "Bella", email: "bella@example.com", country_id: ie.id });
    await User.create({ name: "Chris", email: "chris@example.com" });
    const p1 = await Post.create({ user_id: anna.id, title: "One", votes: 3 });
    await Post.create({ user_id: anna.id, title: "Two", votes: 9 });
    await Post.create({ user_id: bella.id, title: "Three", votes: 1 });
    const admin = await Role.create({ name: "admin" });
    await anna.related("roles").attach(admin.id, { expires_at: null });
    await p1.related("comments").create({ body: "Nice", user_id: bella.id });
    return { anna, bella, p1 };
}

describe("plain()", () => {
    it("gives plain objects, cast the way the model casts, hidden columns left out", async () => {
        const { anna } = await seed();
        const rows = await User.query().orderBy("id").plain().get();
        expect(Array.isArray(rows) && !(rows[0] instanceof Model)).toBe(true);
        expect(Object.getPrototypeOf(rows[0])).toBe(Object.prototype);
        const first = rows[0]!;
        expect([first.id, first.name, first.is_admin, first.balance, first.settings]).toEqual([anna.id, "Anna", true, "12.50", { theme: "dark" }]);
        expect(first.born_on).toEqual(new Date("1990-05-17T00:00:00.000Z"));
        expect(first.created_at).toBeInstanceOf(Date);
        expect(first).not.toHaveProperty("password");
        expect(rows.map((r) => r.name)).toEqual(["Anna", "Bella", "Chris"]);
        const withHidden = await User.query().orderBy("id").plain({ hidden: true }).first();
        expect(withHidden?.password).toMatch(/^\$scrypt\$/);
        // soft deletes and scopes still apply
        await (await User.find(anna.id))!.delete();
        expect((await User.query().orderBy("id").plain().get()).map((r) => r.name)).toEqual(["Bella", "Chris"]);
    });

    it("loads relations as plain objects and arrays, counts included, all the way down", async () => {
        const { anna } = await seed();
        const users = await User.query().with("posts.comments.user", "country", "roles").withCount("posts").orderBy("id").plain().get();
        const first = users[0]!;
        expect(first.posts.map((p: PlainRow) => p.title)).toEqual(["One", "Two"]);
        expect(Array.isArray(first.posts)).toBe(true);
        expect(first.posts[0]!.comments[0]!.user?.name).toBe("Bella");
        expect(first.posts[0]!.comments[0]!.user).not.toHaveProperty("password");
        expect(first.country?.code).toBe("GB");
        expect(users[2]!.country).toBeNull();
        expect(first.posts_count).toBe(2);
        expect(first.roles[0]!.name).toBe("admin");
        expect(first.roles[0]!.pivot).toMatchObject({ user_id: anna.id });
        expect(Object.keys(first.roles[0]!).filter((k) => k.startsWith("pivot_"))).toEqual([]);
        // nothing points back at a parent, so the whole tree is JSON as it is
        expect(JSON.parse(JSON.stringify(users))[0].posts[0].comments[0].user.name).toBe("Bella");
    });

    it("casts a pivot's columns as the model's pivot casts them: its class's casts and withTimestamps()'s dates", async () => {
        const { anna } = await seed();
        const editor = await Role.create({ name: "editor" });
        await anna.related("roles").attach(editor.id, { expires_at: new Date("2031-02-03T04:05:06.000Z") });

        const model = await User.with({ roles: (q) => q.orderBy("roles.id") }).findOrFail(anna.id);
        const row = await User.query()
            .with({ roles: (q) => q.orderBy("roles.id") })
            .whereKey(anna.id)
            .plain()
            .first();
        const pivots = row!.roles.map((role: PlainRow) => role.pivot as Record<string, unknown>);

        expect(pivots.map((pivot: PlainRow) => pivot.created_at instanceof Date)).toEqual([true, true]);
        expect(pivots.map((pivot: PlainRow) => pivot.updated_at instanceof Date)).toEqual([true, true]);
        expect(pivots.map((pivot: PlainRow) => pivot.expires_at)).toEqual([null, new Date("2031-02-03T04:05:06.000Z")]);
        expect(pivots.map((pivot: PlainRow) => (pivot.created_at as Date).getTime())).toEqual(
            model.roles.map((role) => (role.pivot.getAttribute("created_at") as Date).getTime())
        );
    });

    it("through, polymorphic and has-one-of-many relations", async () => {
        const { p1 } = await seed();
        const video = await Video.create({ title: "Intro" });
        await video.related("comments").create({ body: "On a video" });
        const countries = await Country.query().with("posts").orderBy("id").plain().get();
        expect(countries.map((c) => c.posts.map((p: PlainRow) => p.title))).toEqual([["One", "Two"], ["Three"]]);
        expect(countries[0]!.posts[0]).not.toHaveProperty("orm_through_key");
        const comments = await Comment.query().with("commentable").orderBy("id").plain().get();
        expect(comments.map((c) => (c.commentable as { title?: string } | null)?.title)).toEqual(["One", "Intro"]);
        const posts = await Post.query().with("latestComment", "author").whereKey(p1.id).plain().get();
        expect(posts[0]!.latestComment?.body).toBe("Nice");
        expect(posts[0]!.author).not.toHaveProperty("password");
        await expect(
            Comment.query()
                .with("commentable.author" as never)
                .plain()
                .get()
        ).rejects.toThrow(/morphWith/);
    });

    it("leaves the hidden columns out at every depth, whichever way the relations were loaded", async () => {
        const { p1 } = await seed();
        await p1.related("comments").create({ body: "By Anna", user_id: p1.user_id });
        const password = (row: object | null | undefined) => (row ? Object.hasOwn(row, "password") : false);

        const inClosure = await Post.query()
            .with({ comments: (q) => q.with("user") })
            .whereKey(p1.id)
            .plain()
            .first();
        expect(inClosure!.comments.map((c: PlainRow) => c.user?.name).sort()).toEqual(["Anna", "Bella"]);
        expect(inClosure!.comments.some((c: PlainRow) => password(c.user))).toBe(false);

        const deeper = await User.query()
            .with({ posts: (q) => q.with({ comments: (c) => c.with("user") }) })
            .where("name", "Anna")
            .plain()
            .first();
        expect(deeper!.posts.flatMap((p: PlainRow) => p.comments).map((c: PlainRow) => c.user?.name)).toContain("Bella");
        expect(deeper!.posts.flatMap((p: PlainRow) => p.comments).some((c: PlainRow) => password(c.user))).toBe(false);

        const morphed = await Comment.query()
            .with("commentable", (morph: MorphToConstraint) => morph.morphWith({ post: ["author"] }))
            .orderBy("id")
            .plain()
            .get();
        const author = (morphed[0]!.commentable as { author?: object } | null)?.author;
        expect((author as { name?: string } | undefined)?.name).toBe("Anna");
        expect(password(author)).toBe(false);

        const kept = await Post.query()
            .with({ comments: (q) => q.with("user") })
            .whereKey(p1.id)
            .plain({ hidden: true })
            .first();
        expect(kept!.comments.every((c: PlainRow) => password(c.user))).toBe(true);
    });

    it("first, find, findMany, value, pluck, paginate and chunk read plain rows too", async () => {
        const { anna, bella } = await seed();
        expect((await User.query().plain().find(anna.id))?.name).toBe("Anna");
        expect((await User.query().plain().findMany([anna.id, bella.id])).map((u) => u.name).sort()).toEqual(["Anna", "Bella"]);
        expect(await User.query().plain().findMany([])).toEqual([]);
        expect(await User.query().where("name", "Bella").plain().value("email")).toBe("bella@example.com");
        expect((await User.query().orderBy("id").plain().pluck("name")).all()).toEqual(["Anna", "Bella", "Chris"]);
        const page = await User.query().orderBy("id").plain().paginate(2, 1);
        expect(page.items().map((u) => u.name)).toEqual(["Anna", "Bella"]);
        expect(page.items()[0]).not.toBeInstanceOf(Model);
        const seen: string[] = [];
        await User.query()
            .plain()
            .chunk(2, (users) => void seen.push(...users.map((u) => u.name)));
        expect(seen.sort()).toEqual(["Anna", "Bella", "Chris"]);
    });

    it("chunkById, eachById and lazyById page plain rows by their key", async () => {
        await seed();
        const pages: string[][] = [];
        const each: string[] = [];
        const lazy: string[] = [];

        await User.query()
            .plain()
            .chunkById(2, (users) => void pages.push(users.map((u) => u.name)));
        await User.query()
            .plain()
            .eachById((user) => void each.push(user.name), 1);

        for await (const user of User.query().plain().lazyByIdDesc(2)) {
            lazy.push(user.name);
        }

        expect(pages).toEqual([["Anna", "Bella"], ["Chris"]]);
        expect(each).toEqual(["Anna", "Bella", "Chris"]);
        expect(lazy).toEqual(["Chris", "Bella", "Anna"]);
    });

    it("findOrFail() with several keys gives every plain row when each key is found", async () => {
        const { anna, bella } = await seed();

        const rows = await User.query().plain().findOrFail([anna.id, bella.id]);

        expect(rows.map((u) => u.name).sort()).toEqual(["Anna", "Bella"]);
        expect(rows[0]).not.toBeInstanceOf(Model);
    });

    it("every …OrFail and sole method gives plain rows the values and errors it gives models", async () => {
        const { anna } = await seed();
        const missing = anna.id + 1000;
        const outcome = async (run: () => Promise<unknown>) => {
            try {
                const value = await run();

                return { value: Array.isArray(value) || value instanceof Collection ? [...(value as unknown[])].length : value };
            } catch (error) {
                return { error: (error as Error).constructor.name, message: (error as Error).message, ids: (error as { ids?: unknown }).ids };
            }
        };
        const query = (plain: boolean) => (plain ? User.query().plain() : User.query());
        const results = async (plain: boolean) => ({
            valueOrFail: await outcome(() => query(plain).where("name", "Anna").valueOrFail("email")),
            valueOrFailNone: await outcome(() => query(plain).where("name", "Nobody").valueOrFail("email")),
            soleValue: await outcome(() => query(plain).where("name", "Anna").soleValue("votes")),
            soleValueNone: await outcome(() => query(plain).where("name", "Nobody").soleValue("votes")),
            soleValueMany: await outcome(() => query(plain).soleValue("votes")),
            sole: await outcome(async () => ((await query(plain).where("name", "Bella").sole()) as { name: string }).name),
            soleMany: await outcome(() => query(plain).sole()),
            firstOrFail: await outcome(async () => ((await query(plain).orderBy("id").firstOrFail()) as { name: string }).name),
            firstOrFailNone: await outcome(() => query(plain).where("name", "Nobody").firstOrFail()),
            findOrFail: await outcome(async () => ((await query(plain).findOrFail(anna.id)) as { name: string }).name),
            findOrFailNone: await outcome(() => query(plain).findOrFail(missing)),
            findOrFailSome: await outcome(() => query(plain).findOrFail([anna.id, missing])),
            findOrFailAll: await outcome(() => query(plain).findOrFail([anna.id, anna.id]))
        });

        const models = await results(false);
        const rows = await results(true);

        expect(rows).toEqual(models);
        expect(models.valueOrFail).toEqual({ value: "anna@example.com" });
        expect(models.findOrFailSome).toMatchObject({ error: "ModelNotFoundException", ids: [String(missing)] });
        expect(models.soleMany).toMatchObject({ error: "MultipleRecordsFoundException" });
    });

    it("isPlain() says whether the query gives plain rows", () => {
        expect(User.query().isPlain()).toBe(false);
        expect(User.query().plain().isPlain()).toBe(true);
        expect(User.query().plain({ hidden: true }).isPlain()).toBe(true);
    });

    it("an afterQuery callback's value that isn't a list is the result, in place of the rows", async () => {
        await seed();

        const count = await User.query()
            .plain()
            .with("posts")
            .afterQuery((rows) => rows.length)
            .get();

        expect(count).toBe(3);
    });

    it("is typed as the row type the caller names, or as a plain object", async () => {
        await seed();
        type UserRow = { name: string; posts_count: number; posts: { title: string }[] };
        const user = (await User.query().with("posts").withCount("posts").orderBy("id").plain<UserRow>().first())!;
        expectTypeOf(user.name).toEqualTypeOf<string>();
        expectTypeOf(user.posts[0]!.title).toEqualTypeOf<string>();
        expect([user.name, user.posts_count, user.posts.length]).toEqual(["Anna", 2, 2]);
        const rows = await User.query().plain().get();
        expectTypeOf(rows).toEqualTypeOf<PlainRow[]>();
        expect(Array.isArray(rows)).toBe(true);
    });
});
