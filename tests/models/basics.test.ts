import { type QueryOf } from "folio-orm";
import { describe, expect, it } from "vitest";
import { useDatabase } from "#tests/support/db";
import { Country, Post, User } from "#tests/support/models";

useDatabase();

describe("M0: models, the builder, with() and paginate()", () => {
    it("creates, finds and queries models", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna Brown", email: " ANNA@Example.com ", country_id: gb.id, votes: 10 });
        expect(anna.exists).toBe(true);
        expect(anna.wasRecentlyCreated).toBe(true);
        expect(anna.id).toBeTypeOf("number");
        expect(anna.email).toBe("anna@example.com");
        expect(anna.created_at).toBeInstanceOf(Date);

        const found = await User.find(anna.id);
        expect(found?.name).toBe("Anna Brown");
        expect(found?.isDirty()).toBe(false);
        expect(await User.where("votes", ">", 5).count()).toBe(1);
        expect(await User.query().active().withVotes(11).count()).toBe(0);
    });

    it("eager-loads relations, typed", async () => {
        const gb = await Country.create({ name: "United Kingdom", code: "GB" });
        const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
        await Post.create({ user_id: anna.id, title: "First", published_at: new Date() });
        await Post.create({ user_id: anna.id, title: "Draft" });

        const users = await User.with("posts.author", "country").withCount("posts").get();
        const user = users[0]!;
        expect(user.country?.name).toBe("United Kingdom");
        expect(user.posts.map((p) => p.title).sort()).toEqual(["Draft", "First"]);
        expect(user.posts[0]!.author?.name).toBe("Anna");
        expect(user.getAttribute("posts_count")).toBe(2);

        const published = await User.with({ posts: (q: QueryOf<typeof Post>) => q.published() }).first();
        expect(published!.posts.map((p) => p.title)).toEqual(["First"]);
    });

    it("paginates", async () => {
        for (let i = 1; i <= 7; i++) await User.create({ name: `User ${i}`, email: `u${i}@example.com` });
        const page = await User.query().orderBy("id").paginate(3, 2);
        expect(page.total).toBe(7);
        expect(page.lastPage).toBe(3);
        expect(page.data.map((u) => u.name)).toEqual(["User 4", "User 5", "User 6"]);
        const json = page.toJSON();
        expect(json).toMatchObject({ current_page: 2, per_page: 3, total: 7, last_page: 3, from: 4, to: 6 });
        expect(json.data[0]).not.toHaveProperty("password");
    });
});
