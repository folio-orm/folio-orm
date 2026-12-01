import { afterEach, describe, expect, it } from "vitest";
import { AbstractPaginator, Collection, JsonResource, MissingValue, Model, ResourceCollection } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Post, Role, User } from "#tests/support/models";

useDatabase();

/*
 * API resources' output: the default toArray(), additional() next to with(), collection() over a list, a collection or
 * a page (and what each page adds), ResourceCollection made directly or extended, withoutWrapping(), and the
 * conditional values (when, whenNotNull, whenHas, whenLoaded, whenCounted, whenAggregated, whenPivotLoaded, mergeWhen,
 * merge).
 */

afterEach(() => {
    JsonResource.wrap = "data";
    AbstractPaginator.currentPageResolver(() => undefined);
    AbstractPaginator.currentPathResolver(() => "/");
});

/** A post as the API shows it. */
class PostResource extends JsonResource<Post> {
    /**
     * The post's id and title.
     */
    override toArray() {
        return { id: this.resource.id, title: this.resource.title };
    }
}

/** A post with a version on every response. */
class VersionedPostResource extends PostResource {
    /**
     * The API version.
     */
    override with() {
        return { version: 1 };
    }
}

/** A user with their posts when they're loaded. */
class AuthorResource extends JsonResource<User> {
    /**
     * The user's name, and their posts when loaded.
     */
    override toArray() {
        return { name: this.resource.name, posts: PostResource.collection(this.whenLoaded("posts")) };
    }
}

/** A list of posts with its own top-level count. */
class PostCollection extends ResourceCollection<PostResource> {
    /**
     * How many posts the response holds.
     */
    override with() {
        return { count: this.collection.length };
    }
}

/** A user with every kind of conditional value. */
class ConditionalUserResource extends JsonResource<User> {
    /**
     * The user's name, and values that show only when their condition holds.
     */
    override toArray() {
        const user = this.resource;

        return {
            name: user.name,
            admin: this.when(user.is_admin, () => "yes", "no"),
            level: this.when(user.votes > 5, "high", () => "low"),
            settings: this.whenNotNull(user.getAttribute("settings")),
            settings_or_none: this.whenNotNull(user.getAttribute("settings"), "none"),
            email: this.whenHas("email"),
            doubled: this.whenHas("votes", (votes) => (votes as number) * 2),
            has_votes: this.whenHas("votes", true),
            post_titles: this.whenLoaded("posts", (posts: Post[]) => posts.map((post) => post.title)),
            country_code: this.whenLoaded("country", (country: { code: string }) => country.code),
            posts_count: this.whenCounted("posts", (count) => `${count} posts`),
            counted: this.whenCounted("posts", true),
            votes_sum: this.whenAggregated("posts", "votes", "sum"),
            votes_label: this.whenAggregated("posts", "votes", "sum", (sum) => `${sum} votes`),
            ...this.mergeWhen(user.votes > 5, () => ({ popular: true })),
            ...this.merge(() => ({ kind: "user" }))
        };
    }
}

/** How many times a test's fallback values were made. */
let fallbacksMade = 0;

/**
 * A fallback value, counted, so a test sees when a helper calls it.
 */
function fallback<V>(value: V): () => V {
    return () => {
        fallbacksMade++;

        return value;
    };
}

/** A user whose conditional values fall back to values of their own. */
class FallbackUserResource extends JsonResource<User> {
    /**
     * The user's name, and values that give a fallback when their condition fails.
     */
    override toArray() {
        const user = this.resource;

        return {
            name: user.name,
            settings: this.whenNotNull(user.getAttribute("settings"), fallback("none")),
            settings_or_null: this.whenNotNull(user.getAttribute("settings"), null),
            post_count: this.whenLoaded("posts", (posts: Post[]) => posts.length, fallback("not loaded")),
            country: this.whenLoaded("country", undefined, fallback("no country")),
            posts_or_null: this.whenLoaded("posts", undefined, null)
        };
    }
}

/** A user whose attribute, count and aggregate values fall back to values of their own. */
class FallbackCountsResource extends JsonResource<User> {
    /**
     * The user's name, and an attribute, a count and an aggregate with fallbacks.
     */
    override toArray() {
        return {
            name: this.resource.name,
            email: this.whenHas("email", undefined, fallback("hidden")),
            email_or_null: this.whenHas("email", (email) => String(email).toUpperCase(), null),
            posts_count: this.whenCounted("posts", undefined, fallback("not counted")),
            posts_label: this.whenCounted("posts", (count) => `${count} posts`, null),
            top_votes: this.whenAggregated("posts", "votes", "max", undefined, fallback("not loaded")),
            top_label: this.whenAggregated("posts", "votes", "max", (max) => `${String(max)} votes`, null)
        };
    }
}

/** A role, with the date its pivot row ends when it was loaded through role_user. */
class RoleResource extends JsonResource<Role> {
    /**
     * The role's name and its pivot row's values.
     */
    override toArray() {
        return {
            name: this.resource.name,
            expires_at: this.whenPivotLoaded("role_user", (pivot: { expires_at: Date | null }) => pivot.expires_at),
            through: this.whenPivotLoaded("role_user", "role_user"),
            elsewhere: this.whenPivotLoaded("team_user", "team_user")
        };
    }
}

/** A user whose roles carry their pivot row as `membership`. */
class Member extends Model.table("users") {
    declare roles: Collection<Role>;

    /**
     * The user's roles, each with its role_user row under `membership`.
     */
    relations() {
        return {
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .as("membership")
                .withPivot("expires_at")
        };
    }
}

/** A role with fallbacks for its pivot values, read from the default accessor and from `membership`. */
class FallbackRoleResource extends JsonResource<Role> {
    /**
     * The role's name and its pivot values, or their fallbacks.
     */
    override toArray() {
        return {
            name: this.resource.name,
            through: this.whenPivotLoaded("role_user", "role_user", fallback("direct")),
            elsewhere: this.whenPivotLoaded("team_user", "team_user", null),
            member_since: this.whenPivotLoadedAs(
                "membership",
                "role_user",
                (pivot: { getTable(): string }) => `on ${pivot.getTable()}`,
                fallback("no membership")
            )
        };
    }
}

/**
 * Anna and her posts P1 to P5, read back by id.
 */
async function seed() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com", password: "secret" });

    for (let i = 1; i <= 5; i++) {
        await Post.create({ user_id: anna.id, title: `P${i}` });
    }

    return { anna: await User.findOrFail(anna.id), posts: await Post.query().orderBy("id").get() };
}

describe("toArray()", () => {
    it("is the model's own output by default: hidden columns left out, dates as ISO 8601", async () => {
        const { anna } = await seed();

        const resource = JsonResource.make(anna);

        expect(resource.toArray()).toEqual(anna.toJSON());
        expect(resource.toArray()).not.toHaveProperty("password");
        expect(resource.toJSON()).toEqual({ data: anna.toJSON() });
    });

    it("includes the model's loaded relations by default", async () => {
        const { anna } = await seed();
        await anna.load("posts");

        const output = JsonResource.make(anna).toJSON() as { data: { posts: { title: string }[] } };

        expect(output.data.posts.map((post) => post.title)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
    });

    it("is a plain object itself by default, its dates written as ISO 8601 in the output", () => {
        const value = { name: "Anna", joined: new Date("2026-01-02T03:04:05.000Z") };

        const resource = JsonResource.make(value);

        expect(resource.toArray()).toBe(value);
        expect(resource.toJSON()).toEqual({ data: { name: "Anna", joined: "2026-01-02T03:04:05.000Z" } });
    });

    it("written by a resource class, picks what the output holds", async () => {
        const { posts } = await seed();

        expect(PostResource.make(posts[0]!).toJSON()).toEqual({ data: { id: posts[0]!.id, title: "P1" } });
        expect(JSON.parse(JSON.stringify(PostResource.make(posts[0]!)))).toEqual({ data: { id: posts[0]!.id, title: "P1" } });
    });
});

describe("additional()", () => {
    it("adds top-level data next to the data, and gives the resource", async () => {
        const { posts } = await seed();
        const resource = PostResource.make(posts[0]!);

        expect(resource.additional({ token: "abc" })).toBe(resource);
        expect(resource.toJSON()).toEqual({ data: { id: posts[0]!.id, title: "P1" }, token: "abc" });
    });

    it("adds to what with() gives", async () => {
        const { posts } = await seed();

        const output = VersionedPostResource.make(posts[0]!).additional({ token: "abc" }).toJSON();

        expect(output).toEqual({ data: { id: posts[0]!.id, title: "P1" }, version: 1, token: "abc" });
    });

    it("merges with what earlier calls added: a key given again takes the later value", async () => {
        const { posts } = await seed();

        const output = PostResource.make(posts[0]!).additional({ token: "abc", status: "draft" }).additional({ status: "ok" }).toJSON();

        expect(output).toEqual({ data: { id: posts[0]!.id, title: "P1" }, token: "abc", status: "ok" });
    });

    it("adds only to this response", async () => {
        const { posts } = await seed();

        PostResource.make(posts[0]!).additional({ token: "abc" });

        expect(PostResource.make(posts[0]!).toJSON()).not.toHaveProperty("token");
    });

    it("adds to a collection's response", async () => {
        const { posts } = await seed();

        const output = PostResource.collection(posts.slice(0, 1)).additional({ status: "ok" }).toJSON();

        expect(output).toEqual({ data: [{ id: posts[0]!.id, title: "P1" }], status: "ok" });
    });
});

describe("collection()", () => {
    it("wraps every model in the resource and gives their outputs under data", async () => {
        const { posts } = await seed();

        const collection = PostResource.collection(posts);

        expect(collection).toBeInstanceOf(ResourceCollection);
        expect(collection.collection).toHaveLength(5);
        expect(collection.collection.every((item) => item instanceof PostResource)).toBe(true);
        expect(collection.toJSON()).toEqual({ data: posts.map((post) => ({ id: post.id, title: post.title })) });
    });

    it("takes a plain array, and an empty list gives an empty data list", async () => {
        const { posts } = await seed();

        expect(PostResource.collection([posts[1]!]).toJSON()).toEqual({ data: [{ id: posts[1]!.id, title: "P2" }] });
        expect(PostResource.collection([]).toJSON()).toEqual({ data: [] });
        expect(PostResource.collection(Collection.make<Post>()).toJSON()).toEqual({ data: [] });
    });

    it("of a page adds the page's links and meta", async () => {
        await seed();
        AbstractPaginator.currentPathResolver(() => "https://api.test/posts");

        const page = await Post.query().orderBy("id").paginate(2, 2);
        const output = PostResource.collection(page).toJSON() as Record<string, unknown>;

        expect((output.data as { title: string }[]).map((post) => post.title)).toEqual(["P3", "P4"]);
        expect(output.links).toEqual({
            first: "https://api.test/posts?page=1",
            last: "https://api.test/posts?page=3",
            prev: "https://api.test/posts?page=1",
            next: "https://api.test/posts?page=3"
        });
        expect(output.meta).toEqual({
            current_page: 2,
            from: 3,
            last_page: 3,
            links: page.toJSON().links,
            path: "https://api.test/posts",
            per_page: 2,
            to: 4,
            total: 5
        });
    });

    it("of a simple page adds links without a last page, and meta without a total", async () => {
        await seed();

        const page = await Post.query().orderBy("id").simplePaginate(2, 1);
        const output = PostResource.collection(page).toJSON() as Record<string, unknown>;

        expect((output.data as { title: string }[]).map((post) => post.title)).toEqual(["P1", "P2"]);
        expect(output.links).toEqual({ first: "/?page=1", last: null, prev: null, next: "/?page=2" });
        expect(output.meta).toEqual({ current_page: 1, from: 1, path: "/", per_page: 2, to: 2 });
    });

    it("of a cursor page adds the cursors", async () => {
        await seed();

        const page = await Post.query().orderBy("id").cursorPaginate(2);
        const output = PostResource.collection(page).toJSON() as Record<string, unknown>;
        const next = page.nextCursor()!.encode();

        expect((output.data as { title: string }[]).map((post) => post.title)).toEqual(["P1", "P2"]);
        expect(output.links).toEqual({ first: null, last: null, prev: null, next: `/?cursor=${next}` });
        expect(output.meta).toEqual({ path: "/", per_page: 2, next_cursor: next, prev_cursor: null });
    });

    it("of an empty page gives an empty data list and the page's meta", async () => {
        const page = await Post.query().orderBy("id").paginate(2, 1);

        const output = PostResource.collection(page).toJSON() as Record<string, unknown>;

        expect(output.data).toEqual([]);
        expect(output.meta).toMatchObject({ total: 0, from: null, to: null, last_page: 1 });
    });

    it("of a relation that isn't loaded stays missing, so the key is left out", async () => {
        const { anna } = await seed();
        const loaded = await User.with("posts").findOrFail(anna.id);

        expect(AuthorResource.make(anna).resolve()).toEqual({ name: "Anna" });
        expect((AuthorResource.make(loaded).resolve().posts ?? []).map((post) => post.title)).toEqual(["P1", "P2", "P3", "P4", "P5"]);
    });
});

describe("ResourceCollection", () => {
    it("made directly, wraps the items in the resource class it collects", async () => {
        const { posts } = await seed();

        const collection = new ResourceCollection(PostResource, posts.slice(0, 2));

        expect(collection.collects).toBe(PostResource);
        expect(collection.paginator).toBeNull();
        expect(collection.resolve()).toEqual([
            { id: posts[0]!.id, title: "P1" },
            { id: posts[1]!.id, title: "P2" }
        ]);
        expect(collection.toJSON()).toEqual({ data: collection.resolve() });
    });

    it("keeps the page it was made from", async () => {
        await seed();

        const page = await Post.query().orderBy("id").paginate(2, 1);
        const collection = new ResourceCollection(PostResource, page);

        expect(collection.paginator).toBe(page);
        expect(collection.collection).toHaveLength(2);
    });

    it("extended, adds its own with() next to the data, and additional() after it", async () => {
        const { posts } = await seed();

        const output = new PostCollection(PostResource, posts).additional({ status: "ok" }).toJSON();

        expect(output).toEqual({ data: posts.map((post) => ({ id: post.id, title: post.title })), count: 5, status: "ok" });
    });

    it("leaves out the with() of the resource it collects", async () => {
        const { posts } = await seed();

        expect(VersionedPostResource.collection(posts.slice(0, 1)).toJSON()).toEqual({ data: [{ id: posts[0]!.id, title: "P1" }] });
    });
});

describe("withoutWrapping()", () => {
    it("turns wrapping off for every resource: the output is the data itself", async () => {
        const { anna, posts } = await seed();

        JsonResource.withoutWrapping();

        expect(JsonResource.wrap).toBeNull();
        expect(PostResource.make(posts[0]!).toJSON()).toEqual({ id: posts[0]!.id, title: "P1" });
        expect(JsonResource.make(anna).toJSON()).toEqual(anna.toJSON());
    });

    it("still wraps in data when there is top-level data to add", async () => {
        const { posts } = await seed();

        JsonResource.withoutWrapping();

        expect(PostResource.make(posts[0]!).additional({ token: "abc" }).toJSON()).toEqual({ data: { id: posts[0]!.id, title: "P1" }, token: "abc" });
        expect(VersionedPostResource.make(posts[0]!).toJSON()).toEqual({ data: { id: posts[0]!.id, title: "P1" }, version: 1 });
    });

    it("a page is still wrapped in data, beside its links and meta", async () => {
        await seed();

        JsonResource.withoutWrapping();

        const output = PostResource.collection(await Post.query().orderBy("id").paginate(2, 1)).toJSON();

        expect(Object.keys(output)).toEqual(["data", "links", "meta"]);
    });

    it("a collection that isn't a page is the list itself", async () => {
        const { posts } = await seed();

        JsonResource.withoutWrapping();

        expect(PostResource.collection(posts.slice(0, 2)).toJSON()).toEqual([
            { id: posts[0]!.id, title: "P1" },
            { id: posts[1]!.id, title: "P2" }
        ]);
        expect(PostResource.collection([]).toJSON()).toEqual([]);
        expect(JSON.parse(JSON.stringify(PostResource.collection(posts.slice(0, 1))))).toEqual([{ id: posts[0]!.id, title: "P1" }]);
    });

    it("a collection with top-level data to add is still wrapped in data", async () => {
        const { posts } = await seed();

        JsonResource.withoutWrapping();

        expect(PostResource.collection(posts.slice(0, 1)).additional({ status: "ok" }).toJSON()).toEqual({
            data: [{ id: posts[0]!.id, title: "P1" }],
            status: "ok"
        });
        expect(new PostCollection(PostResource, posts.slice(0, 1)).toJSON()).toEqual({ data: [{ id: posts[0]!.id, title: "P1" }], count: 1 });
    });

    it("output that already has the wrapper key isn't wrapped again", async () => {
        const { posts } = await seed();

        const resource = JsonResource.make({ data: { id: posts[0]!.id } });

        expect(resource.toJSON()).toEqual({ data: { id: posts[0]!.id } });
    });
});

describe("conditional values", () => {
    it("when() gives the value, or what it is given otherwise, calling either when it is a function", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", is_admin: true, votes: 2 });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 9 });

        expect(ConditionalUserResource.make(anna).resolve()).toMatchObject({ admin: "yes", level: "low" });
        expect(ConditionalUserResource.make(bella).resolve()).toMatchObject({ admin: "no", level: "high" });
    });

    it("whenNotNull() leaves a null value out, or gives what it is given otherwise", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" } });
        const bella = await User.create({ name: "Bella", email: "bella@example.com" });

        const withSettings = ConditionalUserResource.make((await User.find(anna.id))!).resolve();
        const without = ConditionalUserResource.make((await User.find(bella.id))!).resolve();

        expect([withSettings.settings, withSettings.settings_or_none]).toEqual([{ theme: "dark" }, { theme: "dark" }]);
        expect(without).not.toHaveProperty("settings");
        expect(without.settings_or_none).toBe("none");
    });

    it("whenNotNull() and whenLoaded() call a function given otherwise, only when it's needed, and keep a null given otherwise", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", settings: { theme: "dark" } });
        await Post.create({ user_id: anna.id, title: "One" });
        fallbacksMade = 0;

        const bare = FallbackUserResource.make((await User.query().select("id", "name", "email", "is_admin").find(anna.id))!).resolve();

        expect(bare).toEqual({
            name: "Anna",
            settings: "none",
            settings_or_null: null,
            post_count: "not loaded",
            country: "no country",
            posts_or_null: null
        });
        expect(fallbacksMade).toBe(3);

        fallbacksMade = 0;
        const loaded = FallbackUserResource.make((await User.with("posts", "country").find(anna.id))!).resolve();

        expect(loaded.settings).toEqual({ theme: "dark" });
        expect(loaded.settings_or_null).toEqual({ theme: "dark" });
        expect(loaded.post_count).toBe(1);
        expect(loaded.country).toBeNull();
        expect(loaded.posts_or_null).toHaveLength(1);
        expect(fallbacksMade).toBe(0);
    });

    it("whenHas(), whenCounted() and whenAggregated() call a function given otherwise, only when it's needed, and keep a null given otherwise", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "One", votes: 4 });
        fallbacksMade = 0;

        const bare = FallbackCountsResource.make((await User.query().select("id", "name").find(anna.id))!).resolve();

        expect(bare).toEqual({
            name: "Anna",
            email: "hidden",
            email_or_null: null,
            posts_count: "not counted",
            posts_label: null,
            top_votes: "not loaded",
            top_label: null
        });
        expect(fallbacksMade).toBe(3);

        fallbacksMade = 0;
        const loaded = FallbackCountsResource.make((await User.withCount("posts").withMax("posts", "votes").find(anna.id))!).resolve();

        expect(loaded).toEqual({
            name: "Anna",
            email: "anna@example.com",
            email_or_null: "ANNA@EXAMPLE.COM",
            posts_count: 1,
            posts_label: "1 posts",
            top_votes: 4,
            top_label: "4 votes"
        });
        expect(fallbacksMade).toBe(0);
    });

    it("whenAggregated() and whenCounted() give null for a null value without calling the value function; whenHas() calls it", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const seen: unknown[] = [];

        /** A user's aggregate and count, noting what each value function is handed. */
        class SeenResource extends JsonResource<User> {
            /**
             * The aggregate and the count through value functions.
             */
            override toArray() {
                return {
                    top: this.whenAggregated("posts", "votes", "max", (max) => seen.push(["max", max])),
                    top_itself: this.whenAggregated("posts", "votes", "max"),
                    counted: this.whenCounted("posts", (count) => seen.push(["count", count])),
                    country: this.whenHas("country_id", (id) => seen.push(["country_id", id]))
                };
            }
        }

        // no posts, so the largest of their votes is null
        const user = (await User.query().withMax("posts", "votes").find(anna.id))!;
        user.setAttribute("posts_count" as never, null as never);

        expect(SeenResource.make(user).resolve()).toEqual({ top: null, top_itself: null, counted: null, country: 1 });
        expect(seen).toEqual([["country_id", null]]);
    });

    it("whenHas() gives an attribute the model was read with, or a value made from it, and leaves others out", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 4 });

        const full = ConditionalUserResource.make((await User.find(anna.id))!).resolve();
        const partial = ConditionalUserResource.make((await User.query().select("id", "name", "is_admin").find(anna.id))!).resolve();

        expect([full.email, full.doubled, full.has_votes]).toEqual(["anna@example.com", 8, true]);
        expect(partial).not.toHaveProperty("email");
        expect(partial).not.toHaveProperty("doubled");
        expect(partial).not.toHaveProperty("has_votes");
    });

    it("whenLoaded() gives a value made from a loaded relation, null for a loaded relation that is null", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "One" });
        await Post.create({ user_id: anna.id, title: "Two" });

        const loaded = ConditionalUserResource.make((await User.with("posts", "country").find(anna.id))!).resolve();
        const bare = ConditionalUserResource.make((await User.find(anna.id))!).resolve();

        expect([...(loaded.post_titles as string[])].sort()).toEqual(["One", "Two"]);
        expect(loaded.country_code).toBeNull();
        expect(bare).not.toHaveProperty("post_titles");
        expect(bare).not.toHaveProperty("country_code");
    });

    it("whenCounted() and whenAggregated() give a count or aggregate that was loaded, or a value made from it", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        await Post.create({ user_id: anna.id, title: "One", votes: 2 });
        await Post.create({ user_id: anna.id, title: "Two", votes: 5 });

        const loaded = ConditionalUserResource.make((await User.withCount("posts").withSum("posts", "votes").find(anna.id))!).resolve();
        const bare = ConditionalUserResource.make((await User.find(anna.id))!).resolve();

        expect([loaded.posts_count, loaded.counted, loaded.votes_sum, loaded.votes_label]).toEqual(["2 posts", true, 7, "7 votes"]);

        for (const key of ["posts_count", "counted", "votes_sum", "votes_label"]) {
            expect(bare).not.toHaveProperty(key);
        }
    });

    it("mergeWhen() adds its values only when the condition holds, calling a function for them; merge() always adds them", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 9 });
        const bella = await User.create({ name: "Bella", email: "bella@example.com", votes: 1 });

        expect(ConditionalUserResource.make(anna).resolve()).toMatchObject({ popular: true, kind: "user" });
        expect(ConditionalUserResource.make(bella).resolve()).not.toHaveProperty("popular");
        expect(ConditionalUserResource.make(bella).resolve().kind).toBe("user");
    });

    it("whenPivotLoaded() gives a value from the pivot row of the table it names, and leaves it out otherwise", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const admin = await Role.create({ name: "admin" });
        const ends = new Date("2030-01-01T00:00:00.000Z");
        await anna.related("roles").attach(admin.id, { expires_at: ends });

        const role = (await anna.related("roles").get())[0]!;
        const through = RoleResource.make(role).resolve();
        const direct = RoleResource.make((await Role.find(admin.id))!).resolve();

        expect([through.name, through.expires_at, through.through]).toEqual(["admin", ends.toISOString(), "role_user"]);
        expect(through).not.toHaveProperty("elsewhere");
        expect(direct).toEqual({ name: "admin" });
    });

    it("whenPivotLoaded() and whenPivotLoadedAs() call a function given otherwise, only when it's needed, and keep a null given otherwise", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const admin = await Role.create({ name: "admin" });
        const ends = new Date("2030-01-01T00:00:00.000Z");
        await anna.related("roles").attach(admin.id, { expires_at: ends });
        fallbacksMade = 0;

        const through = FallbackRoleResource.make((await anna.related("roles").get())[0]!).resolve();
        const member = FallbackRoleResource.make((await (await Member.findOrFail(anna.id)).related("roles").get())[0]!).resolve();
        const direct = FallbackRoleResource.make((await Role.find(admin.id))!).resolve();

        expect(through).toEqual({ name: "admin", through: "role_user", elsewhere: null, member_since: "no membership" });
        expect(member).toEqual({ name: "admin", through: "direct", elsewhere: null, member_since: "on role_user" });
        expect(direct).toEqual({ name: "admin", through: "direct", elsewhere: null, member_since: "no membership" });
        expect(fallbacksMade).toBe(4);
    });
});

describe("resources of values that aren't models", () => {
    /** A point with a toJSON() of its own. */
    class Point {
        readonly x: number;
        readonly y: number;

        /**
         * A point at x and y.
         */
        constructor(x: number, y: number) {
            this.x = x;
            this.y = y;
        }

        /**
         * The point as "x,y".
         */
        toJSON() {
            return `${this.x},${this.y}`;
        }
    }

    /** A plain object's keys, shown only when the object has them. */
    class SettingsResource extends JsonResource<Record<string, unknown>> {
        /**
         * The theme and the language when the object holds them, and where.
         */
        override toArray() {
            return {
                theme: this.whenHas("theme"),
                language: this.whenHas("language", (value) => String(value).toUpperCase()),
                at: new Point(1, 2),
                nested: { kept: 1, gone: this.when(false, "x") }
            };
        }
    }

    it("a null resource resolves to null, and is wrapped as null data", () => {
        expect(JsonResource.make(null).resolve()).toBeNull();
        expect(JsonResource.make(null).toJSON()).toEqual({ data: null });
        expect(JsonResource.make(undefined).toArray()).toEqual({});
    });

    it("whenHas reads a plain object's own keys; a value with a toJSON() of its own is written through it; a missing value inside an object is left out", () => {
        expect(SettingsResource.make({ theme: "dark" }).resolve()).toEqual({ theme: "dark", at: "1,2", nested: { kept: 1 } });
        expect(SettingsResource.make({ language: "en" }).resolve()).toEqual({ language: "EN", at: "1,2", nested: { kept: 1 } });
    });

    it("a list with top-level data to add is wrapped in data beside it", () => {
        expect(JsonResource.make([1, 2]).additional({ count: 2 }).toJSON()).toEqual({ data: [1, 2], count: 2 });
    });

    it("a ResourceCollection made of a missing value is missing, and its response holds no items", () => {
        const missing = new MissingValue();
        const collection = new ResourceCollection(JsonResource, missing);

        expect(MissingValue.is(collection.resolve())).toBe(true);
        expect(collection.collection).toEqual([]);
    });
});
