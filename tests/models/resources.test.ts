import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { JsonResource, Model } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Post, User } from "#tests/support/models";

useDatabase();

afterEach(() => {
    JsonResource.wrapWith("data");
    Model.shouldBeStrict(false);
});

class PostResource extends JsonResource<Post> {
    /**
     * A post as the API shows it.
     */
    override toArray() {
        return { id: this.resource.id, title: this.resource.title };
    }
}

class UserResource extends JsonResource<User> {
    /**
     * A user as the API shows it.
     */
    override toArray() {
        return {
            id: this.resource.id,
            name: this.resource.name,
            joined: this.resource.created_at,
            posts: PostResource.collection(this.whenLoaded("posts")),
            posts_count: this.whenCounted("posts"),
            role: this.when(this.resource.is_admin, "admin"),
            ...this.mergeWhen(this.resource.votes > 5, { popular: true, votes: this.resource.votes })
        };
    }

    /**
     * Top-level data on every response.
     */
    override with() {
        return { version: 1 };
    }
}

describe("API resources", () => {
    it("pick fields; conditional values are left out; nested resources resolve; the output is typed", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 9, is_admin: true });
        await Post.create({ user_id: anna.id, title: "One" });
        const plain = UserResource.make((await User.find(anna.id))!).toJSON();
        expect(plain).toEqual({
            data: { id: anna.id, name: "Anna", joined: anna.created_at.toISOString(), role: "admin", popular: true, votes: 9 },
            version: 1
        });

        const loaded = (await User.with("posts").withCount("posts").find(anna.id))!;
        const output = UserResource.make(loaded).resolve();
        expect(output.posts).toEqual([{ id: expect.any(Number), title: "One" }]);
        expect(output.posts_count).toBe(1);
        expectTypeOf(output.id).toEqualTypeOf<number>();
        expectTypeOf(output.joined).toEqualTypeOf<string>();
        expectTypeOf(output).toHaveProperty("posts");
        expectTypeOf(output.role).toEqualTypeOf<string | undefined>();
        expectTypeOf(output.posts).toEqualTypeOf<{ id: number; title: string }[] | undefined>();
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });
        expect(UserResource.make(bella).resolve()).toEqual({ id: bella.id, name: "Bella", joined: bella.created_at.toISOString() });
    });

    it("collections: wrapped, with a page's links and meta; additional data; wrapping off", async () => {
        for (let i = 1; i <= 3; i++) await User.create({ name: `U${i}`, email: `u${i}@example.com` });
        const page = await User.query().orderBy("id").paginate(2, 1);
        const json = UserResource.collection(page).additional({ status: "ok" }).toJSON() as {
            data: { name: string }[];
            meta: Record<string, unknown>;
            links: Record<string, unknown>;
            status: string;
        };
        expect(json.data.map((u) => u.name)).toEqual(["U1", "U2"]);
        expect(json.meta).toMatchObject({ current_page: 1, last_page: 2, per_page: 2, total: 3, from: 1, to: 2 });
        expect(json.links).toMatchObject({ next: "/?page=2", prev: null });
        expect(json.status).toBe("ok");
        JsonResource.withoutWrapping();
        const users = await User.query().orderBy("id").limit(1).get();
        expect(PostResource.make(new Post({ title: "T" })).toJSON()).toEqual({ id: undefined, title: "T" });
        expect(UserResource.collection(users).toJSON()).toEqual([UserResource.make(users[0]!).resolve()]);
        expect(UserResource.collection(page).toJSON()).toHaveProperty("data");
    });
});
