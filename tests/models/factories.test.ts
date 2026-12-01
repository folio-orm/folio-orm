import { afterEach, describe, expect, expectTypeOf, it } from "vitest";
import { JsonResource, Model, prune, Collection, Factory, RelationNotFoundException } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Log, PostFactory, Role, RoleFactory, User, UserFactory, Car, Comment, Image, Mechanic, Post, Tag } from "#tests/support/models";
import { kysely, recordEvents, sleep } from "#tests/support/helpers";

useDatabase();

afterEach(() => {
    JsonResource.wrapWith("data");
    Model.shouldBeStrict(false);
});

describe("factories", () => {
    it("make, create, count, states, sequences, raw", async () => {
        const made = await UserFactory.new().make();
        expect(made.exists).toBe(false);
        const user = await UserFactory.new().inactive().create({ name: "Anna" });
        expect(user.exists).toBe(true);
        expect([user.name, user.status]).toEqual(["Anna", "inactive"]);
        const many = await User.factory(3).create();
        expect(many).toHaveLength(3);
        expectTypeOf(many[0]!).toEqualTypeOf<User>();
        const sequenced = await UserFactory.new().count(4).sequence({ status: "active" }, { status: "inactive" }).create();
        expect(sequenced.map((u) => u.status)).toEqual(["active", "inactive", "active", "inactive"]);
        const raw = await UserFactory.new().raw({ votes: 3 });
        expect(raw).toMatchObject({ votes: 3 });
        expect(await User.count()).toBe(8);
    });

    it("has, for, hasAttached, recycle, afterCreating", async () => {
        const created: string[] = [];
        const user = await UserFactory.new()
            .has(PostFactory.new().count(2), "posts")
            .hasAttached(RoleFactory.new().count(2), { expires_at: null })
            .afterCreating((u) => void created.push(u.name))
            .create({ name: "Anna" });
        expect(await user.related("posts").count()).toBe(2);
        expect(await user.related("roles").count()).toBe(2);
        expect(created).toEqual(["Anna"]);
        const post = await PostFactory.new()
            .for(UserFactory.new().state({ name: "Bella" }), "author")
            .create();
        expect((await post.related("author").first())?.name).toBe("Bella");
        const recycled = await PostFactory.new().count(3).recycle(user).for(UserFactory.new(), "author").create();
        expect(new Set(recycled.map((p) => p.user_id))).toEqual(new Set([user.id]));
        expect(await Role.count()).toBe(2);
    });
});

describe("pruning", () => {
    it("deletes prunable rows one by one (the pruning hook runs), or counts them", async () => {
        const old = new Date(Date.now() - 40 * 86_400_000);
        await Log.create({ message: "old 1", created_at: old });
        await Log.create({ message: "old 2", created_at: old });
        await Log.create({ message: "new" });
        expect(await prune([Log], { pretend: true })).toEqual({ Log: 2 });
        expect(await Log.count()).toBe(3);
        Log.pruned = [];
        expect(await prune([Log], { chunk: 1 })).toEqual({ Log: 2 });
        expect(Log.pruned.sort()).toEqual(["old 1", "old 2"]);
        expect((await Log.query().pluck("message")).all()).toEqual(["new"]);
    });

    it("mass-prunes in one query", async () => {
        class Bulk extends Log {
            static override massPrunable = true;
        }
        await Log.create({ message: "old", created_at: new Date(Date.now() - 40 * 86_400_000) });
        Log.pruned = [];
        expect(await prune([Bulk])).toEqual({ Bulk: 1 });
        expect(Log.pruned).toEqual([]);
    });

    it("refuses a model with no prunable() method", async () => {
        await expect(prune([Role])).rejects.toThrow("Role has no prunable() method.");
    });

    it("deletes a soft-deleting model's prunable rows for good, one by one or in bulk, trashed rows included", async () => {
        class Stale extends User {
            /**
             * Users with no votes are stale.
             */
            prunable() {
                return User.where("votes", 0);
            }
        }

        class BulkStale extends Stale {
            static override massPrunable = true;
        }

        const anna = await User.create({ name: "Anna", email: "anna@example.com", votes: 0 });
        await User.create({ name: "Bella", email: "bella@example.com", votes: 0 });
        await User.create({ name: "Chris", email: "chris@example.com", votes: 4 });
        await anna.delete();

        expect(await prune([Stale], { pretend: true })).toEqual({ Stale: 2 });
        expect(await prune([Stale])).toEqual({ Stale: 2 });
        expect((await User.withTrashed().pluck("name")).all()).toEqual(["Chris"]);

        await User.create({ name: "Dave", email: "dave@example.com", votes: 0 });

        expect(await prune([BulkStale])).toEqual({ BulkStale: 1 });
        expect((await User.withTrashed().pluck("name")).all()).toEqual(["Chris"]);
    });

    it("counts only the rows it deleted: a deleting listener that cancels keeps its row", async () => {
        const old = new Date(Date.now() - 40 * 86_400_000);
        await Log.create({ message: "keep", created_at: old });
        await Log.create({ message: "old", created_at: old });
        Log.deleting((log) => log.message !== "keep");

        try {
            expect(await prune([Log])).toEqual({ Log: 1 });
            expect((await Log.query().pluck("message")).all()).toEqual(["keep"]);
        } finally {
            Log.flushEventListeners();
        }
    });
});

/*
 * Factories past the basics: Factory.new() and configure(), states and sequences, the model's index and the factory's
 * sequence number, makeOne() and createOne(), the afterMaking and afterCreating hooks, parents with for(), pivot
 * relations with hasAttached(), recycle(), and createQuietly().
 */

/** What the hooks of ConfiguredUserFactory saw, in order. */
const hooked: string[] = [];

/** A user factory whose configure() adds a hook of each kind. */
class ConfiguredUserFactory extends UserFactory {
    /**
     * A user named Anna, with a unique email.
     */
    override definition() {
        return { name: "Anna", email: `configured${this.sequenceNumber}@example.com`, votes: 0 };
    }

    /**
     * Mark each model as made, and note each one created.
     */
    override configure() {
        return this.afterMaking((user) => {
            user.name = `${user.name} (made)`;
        }).afterCreating((user) => {
            hooked.push(`created ${user.name}`);
        });
    }
}

/** A user that ConfiguredUserFactory makes, through User.factory(). */
class Member extends User {
    static override useFactory = ConfiguredUserFactory;
}

/** Each model's index and the factory's sequence number, as definition() saw them. */
const counted: [number, number][] = [];

/** A user factory that notes its index and sequence number for each model. */
class CountingUserFactory extends Factory<typeof User> {
    readonly model = User;

    /**
     * A user numbered by the sequence.
     */
    definition() {
        counted.push([this.index, this.sequenceNumber]);

        return { name: `Counted ${this.sequenceNumber}`, email: `counted${this.sequenceNumber}@example.com` };
    }
}

/** A comment factory, for a parent through a morphTo relation. */
class CommentFactory extends Factory<typeof Comment> {
    readonly model = Comment;

    /**
     * A comment with a body.
     */
    definition() {
        return { body: `Comment ${this.sequenceNumber}` };
    }
}

/** A mechanic factory, for a parent whose relation to cars is a hasOne named car. */
class MechanicFactory extends Factory<typeof Mechanic> {
    readonly model = Mechanic;

    /**
     * A mechanic with a name.
     */
    definition() {
        return { name: `Mechanic ${this.sequenceNumber}` };
    }
}

/** A car factory. */
class CarFactory extends Factory<typeof Car> {
    readonly model = Car;

    /**
     * A car of one model.
     */
    definition() {
        return { model: "Corolla" };
    }
}

/** A tag factory, for a model with no pivot relation to tags. */
class TagFactory extends Factory<typeof Tag> {
    readonly model = Tag;

    /**
     * A tag with a name.
     */
    definition() {
        return { name: `tag-${this.sequenceNumber}` };
    }
}

/** A post factory whose definition makes the post's author with a factory. */
class AuthoredPostFactory extends Factory<typeof Post> {
    readonly model = Post;

    /**
     * A post, by a user the user factory makes.
     */
    definition() {
        return { title: `Post ${this.sequenceNumber}`, votes: 0, user_id: UserFactory.new() as never };
    }
}

describe("Factory.new() and configure()", () => {
    it("new() runs configure(), so its hooks run for every model; Model.factory() starts the same way", async () => {
        hooked.length = 0;

        const made = await ConfiguredUserFactory.new().make();
        const created = await Member.factory().create();
        const plain = await new ConfiguredUserFactory().make();

        expect(made.name).toBe("Anna (made)");
        expect(created.name).toBe("Anna (made)");
        expect(hooked).toEqual(["created Anna (made)"]);

        // a factory made with `new` skips configure()
        expect(plain.name).toBe("Anna");
    });

    it("new(attributes) starts from a state of those attributes", async () => {
        const user = await UserFactory.new({ name: "Bella", votes: 4 }).make();

        expect([user.name, user.votes]).toEqual(["Bella", 4]);
        expect(user.email).toMatch(/^user\d+@example\.com$/);
    });

    it("configure() as it comes returns the factory itself", () => {
        const factory = UserFactory.new();

        expect(factory.configure()).toBe(factory);
    });
});

describe("state()", () => {
    it("overrides the definition; a later state overrides an earlier one, and make()'s attributes override them all", async () => {
        const user = await UserFactory.new().state({ status: "inactive", votes: 3 }).state({ votes: 4 }).make({ name: "Anna" });

        expect([user.name, user.status, user.votes]).toEqual(["Anna", "inactive", 4]);
    });

    it("a function gets the attributes so far and the model's index", async () => {
        const users = await UserFactory.new()
            .state({ name: "Chris" })
            .state((attributes, index) => ({ name: `${attributes.name} ${index + 1}`, votes: index * 10 }))
            .count(3)
            .make();

        expect(users.map((user) => [user.name, user.votes])).toEqual([
            ["Chris 1", 0],
            ["Chris 2", 10],
            ["Chris 3", 20]
        ]);
    });

    it("returns a new factory, and the factory it came from stays as it was", async () => {
        const base = UserFactory.new();
        const voted = base.state({ votes: 9 });

        expect(voted).not.toBe(base);
        expect((await voted.make()).votes).toBe(9);
        expect((await base.make()).votes).toBe(0);
    });
});

describe("sequence()", () => {
    it("cycles through its states, one per model of the batch, under the states after it", async () => {
        const users = await UserFactory.new()
            .count(5)
            .sequence({ status: "active", votes: 1 }, { status: "inactive", votes: 2 })
            .state({ votes: 7 })
            .create();

        expect(users.map((user) => user.status)).toEqual(["active", "inactive", "active", "inactive", "active"]);
        expect(users.map((user) => user.votes)).toEqual([7, 7, 7, 7, 7]);
        expect(await User.where("status", "inactive").count()).toBe(2);
    });

    it("a state in the sequence may be a function of the attributes and the index", async () => {
        const users = await UserFactory.new()
            .count(4)
            .sequence((attributes, index) => ({ name: `Anna ${index}`, votes: attributes.votes! + index }), { name: "Bella" })
            .make();

        expect(users.map((user) => [user.name, user.votes])).toEqual([
            ["Anna 0", 0],
            ["Bella", 0],
            ["Anna 2", 2],
            ["Bella", 0]
        ]);
    });

    it("goes on across the records of createMany(), one sequence for them all", async () => {
        const users = await UserFactory.new().sequence({ status: "active" }, { status: "inactive" }).createMany([{}, {}, {}]);

        expect(users.map((user) => user.status)).toEqual(["active", "inactive", "active"]);
        expect(await User.where("status", "inactive").count()).toBe(1);
    });

    it("goes on from where it was for every model the factory makes, a batch or one at a time", async () => {
        const factory = UserFactory.new().sequence({ name: "Anna" }, { name: "Bella" }, { name: "Chris" });

        const first = await factory.count(2).make();
        const next = await factory.makeOne();
        const after = await factory.createMany(2);

        expect([...first.map((user) => user.name), next.name, ...after.map((user) => user.name)]).toEqual([
            "Anna",
            "Bella",
            "Chris",
            "Anna",
            "Bella"
        ]);
    });
});

describe("index and sequenceNumber", () => {
    it("index is the model's place in its batch from 0; sequenceNumber grows by one for every model of the factory class", async () => {
        counted.length = 0;

        await CountingUserFactory.new().count(3).make();
        await CountingUserFactory.new().makeOne();
        await UserFactory.new().count(4).make();
        await CountingUserFactory.new().count(2).create();

        const first = counted[0]![1];

        expect(counted.map(([index]) => index)).toEqual([0, 1, 2, 0, 0, 1]);
        expect(counted.map(([, sequence]) => sequence - first)).toEqual([0, 1, 2, 3, 4, 5]);
        expect((await User.query().orderBy("id").pluck("name")).all()).toEqual([`Counted ${first + 4}`, `Counted ${first + 5}`]);
    });
});

describe("makeOne() and createOne()", () => {
    it("makeOne() makes one unsaved model, even after count()", async () => {
        const user = await UserFactory.new().count(3).makeOne({ name: "Anna" });

        expect(user).toBeInstanceOf(User);
        expect(user).not.toBeInstanceOf(Collection);
        expect([user.name, user.exists]).toEqual(["Anna", false]);
        expect(await User.count()).toBe(0);
    });

    it("createOne() creates one saved model, even after count()", async () => {
        const created: string[] = [];

        const user = await UserFactory.new()
            .count(3)
            .afterCreating((model) => void created.push(model.name))
            .createOne({ name: "Bella" });

        expect(user).toBeInstanceOf(User);
        expect([user.name, user.exists]).toEqual(["Bella", true]);
        expect(created).toEqual(["Bella"]);
        expect((await User.query().pluck("name")).all()).toEqual(["Bella"]);
    });
});

describe("afterMaking() and afterCreating()", () => {
    it("afterMaking runs for each model made, before it is saved; afterCreating after it is saved, only when created", async () => {
        const log: string[] = [];
        const factory = UserFactory.new()
            .sequence({ name: "Anna" }, { name: "Bella" })
            .afterMaking((user) => void log.push(`made ${user.name}, saved: ${user.exists}`))
            .afterMaking((user) => void log.push(`made again ${user.name}`))
            .afterCreating((user) => void log.push(`created ${user.name}, saved: ${user.exists}`));

        await factory.count(2).make();

        expect(log).toEqual(["made Anna, saved: false", "made again Anna", "made Bella, saved: false", "made again Bella"]);

        log.length = 0;
        await factory.count(2).create();

        expect(log).toEqual([
            "made Anna, saved: false",
            "made again Anna",
            "made Bella, saved: false",
            "made again Bella",
            "created Anna, saved: true",
            "created Bella, saved: true"
        ]);
    });

    it("waits for a hook that returns a promise", async () => {
        const user = await UserFactory.new()
            .afterCreating(async (model) => {
                await sleep(5);
                await model.related("posts").create({ title: "Hello" });
            })
            .create({ name: "Anna" });

        expect((await Post.where("user_id", user.id).pluck("title")).all()).toEqual(["Hello"]);
    });
});

describe("for()", () => {
    it("creates a parent factory's model first, even for make(), and points the model at it", async () => {
        const post = await PostFactory.new()
            .for(UserFactory.new().state({ name: "Anna" }), "author")
            .make();
        const anna = await User.where("name", "Anna").firstOrFail();

        expect(post.exists).toBe(false);
        expect(post.user_id).toBe(anna.id);
    });

    it("takes an existing model as the parent, and creates no other", async () => {
        const bella = await UserFactory.new().create({ name: "Bella" });

        const posts = await PostFactory.new().count(2).for(bella, "author").create();

        expect(posts.map((post) => post.user_id)).toEqual([bella.id, bella.id]);
        expect(await User.count()).toBe(1);
    });

    it("without a name, uses the belongsTo relation named after the parent's class: User's is user()", async () => {
        const comment = await CommentFactory.new()
            .for(UserFactory.new().state({ name: "Chris" }))
            .create();
        const saved = await Comment.findOrFail(comment.id);
        const chris = await User.where("name", "Chris").firstOrFail();

        expect([saved.user_id, saved.commentable_type, saved.commentable_id]).toEqual([chris.id, null, null]);
    });

    it("without a name, refuses when no belongsTo is named after the parent's class, and creates nothing", async () => {
        const anna = await UserFactory.new().create({ name: "Anna" });
        const post = await PostFactory.new().for(anna, "author").create();

        // Post's relation to User is author(), not user()
        const unnamed = PostFactory.new().for(UserFactory.new()).create();

        await expect(unnamed).rejects.toThrow(RelationNotFoundException);
        await expect(PostFactory.new().for(UserFactory.new()).create()).rejects.toThrow(
            "Call to undefined relationship [user] on model [Post]. for() without a relation name takes the belongsTo relation named after the parent's class (User: user); pass the relation's name, as in for(parent, \"author\")."
        );

        // a comment's morphTo is never guessed: Comment has no post() relation
        await expect(CommentFactory.new().for(post).create()).rejects.toThrow("Call to undefined relationship [post] on model [Comment].");

        expect([await User.count(), await Post.count(), await Comment.count()]).toEqual([1, 1, 0]);
    });

    it("refuses a relation name the model doesn't have, and creates nothing", async () => {
        const writer = PostFactory.new().for(UserFactory.new(), "writer").create();

        await expect(writer).rejects.toThrow(RelationNotFoundException);
        await expect(PostFactory.new().for(UserFactory.new(), "writer").make()).rejects.toThrow(
            "Call to undefined relationship [writer] on model [Post]."
        );
        expect([await User.count(), await Post.count()]).toEqual([0, 0]);
    });

    it("sets both columns of a morphTo relation", async () => {
        const anna = await UserFactory.new().create({ name: "Anna" });
        const post = await PostFactory.new().for(anna, "author").create();

        const comment = await CommentFactory.new().for(post, "commentable").create();
        const saved = await Comment.findOrFail(comment.id);

        expect([comment.commentable_type, comment.commentable_id]).toEqual(["post", post.id]);
        expect([saved.commentable_type, saved.commentable_id, saved.user_id]).toEqual(["post", post.id, null]);
    });

    it("throws for a parent the model has no relation to, naming the relation it looked for", async () => {
        await expect(PostFactory.new().for(RoleFactory.new()).create()).rejects.toThrow("Call to undefined relationship [role] on model [Post].");
    });
});

describe("for(), has() and hasAttached() without a relation name", () => {
    it("for() refuses a relation named after the parent's class that isn't a belongsTo, and creates nothing", async () => {
        const anna = await User.create({ name: "Anna", email: "anna@example.com" });
        const post = await Post.create({ user_id: anna.id, title: "One" });
        const image = await Image.create({ url: "/one.png", imageable_type: "post", imageable_id: post.id });

        await expect(PostFactory.new().for(image).create()).rejects.toThrow(
            "Post's [image] relation is a morphOne, not a belongsTo: for() without a relation name takes the belongsTo relation named after the parent's class (Image: image); pass the relation's name, as in for(parent, \"author\")."
        );
        expect(await Post.count()).toBe(1);
    });

    it("has() takes the relation named after the related table", async () => {
        const user = await UserFactory.new().has(PostFactory.new().count(2)).create({ name: "Anna" });

        expect(await user.related("posts").count()).toBe(2);
    });

    it("has() takes the first relation of a kind it makes that points at the class, when none is named after its table", async () => {
        const mechanic = await MechanicFactory.new().has(CarFactory.new()).create();

        expect((await mechanic.related("car").first())?.model).toBe("Corolla");
    });

    it("hasAttached() refuses a class no pivot relation points at, passing over the relations of other kinds", async () => {
        await expect(UserFactory.new().hasAttached(TagFactory.new()).create()).rejects.toThrow(
            "User has no belongsToMany / morphToMany / morphedByMany relation named [tags] to Tag."
        );
        expect([await User.count(), await Tag.count()]).toEqual([0, 0]);
    });
});

describe("has() and hasAttached() with a relation name", () => {
    it("refuse a name the model doesn't have, and create nothing", async () => {
        await expect(UserFactory.new().has(PostFactory.new().count(2), "articles").create()).rejects.toThrow(
            "Call to undefined relationship [articles] on model [User]."
        );
        await expect(UserFactory.new().hasAttached(RoleFactory.new(), {}, "groups").create()).rejects.toThrow(RelationNotFoundException);

        expect([await User.count(), await Post.count(), await Role.count()]).toEqual([0, 0, 0]);
    });
});

describe("hasAttached()", () => {
    it("attaches the models a factory creates, with the pivot attributes", async () => {
        const user = await UserFactory.new().hasAttached(RoleFactory.new().count(2), { expires_at: "2027-01-01 00:00:00" }).create({ name: "Anna" });

        const pivots = await kysely().selectFrom("role_user").select(["user_id", "role_id", "expires_at"]).execute();

        expect(await Role.count()).toBe(2);
        expect(pivots.map((row) => row.user_id)).toEqual([user.id, user.id]);
        expect(pivots.every((row) => row.expires_at !== null)).toBe(true);
        expect((await user.related("roles").pluck("name")).all().sort()).toEqual((await Role.query().pluck("name")).all().sort());
    });

    it("attaches existing models, the pivot built for the model they're attached to, through the relation named", async () => {
        const admin = await RoleFactory.new().create({ name: "admin" });
        const editor = await RoleFactory.new().create({ name: "editor" });
        const seen: string[] = [];

        const user = await UserFactory.new()
            .hasAttached(
                [admin, editor],
                (model) => {
                    seen.push(model.name);

                    return { expires_at: null };
                },
                "roles"
            )
            .create({ name: "Bella" });

        expect((await user.related("roles").orderBy("name").pluck("name")).all()).toEqual(["admin", "editor"]);
        expect(new Set(seen)).toEqual(new Set(["Bella"]));
        expect(await Role.count()).toBe(2);
    });

    it("throws for models the model has no pivot relation to, naming both", async () => {
        await expect(RoleFactory.new().hasAttached(PostFactory.new().for(UserFactory.new(), "author")).create()).rejects.toThrow(
            "Role has no belongsToMany / morphToMany / morphedByMany relation named [posts] to Post."
        );
    });
});

describe("recycle()", () => {
    it("for() takes one of the recycled models of the parent's class instead of creating one", async () => {
        const anna = await UserFactory.new().create({ name: "Anna" });
        const bella = await UserFactory.new().create({ name: "Bella" });

        const posts = await PostFactory.new().count(6).for(UserFactory.new(), "author").recycle([anna, bella]).create();
        const single = await PostFactory.new().for(UserFactory.new(), "author").recycle(anna).create();

        expect(posts.every((post) => post.user_id === anna.id || post.user_id === bella.id)).toBe(true);
        expect(single.user_id).toBe(anna.id);
        expect(await User.count()).toBe(2);
    });

    it("a recycled model of another class is passed over", async () => {
        const admin = await RoleFactory.new().create({ name: "admin" });

        const post = await PostFactory.new()
            .for(UserFactory.new().state({ name: "Chris" }), "author")
            .recycle(admin)
            .create();

        expect((await post.related("author").firstOrFail()).name).toBe("Chris");
        expect(await User.count()).toBe(1);
    });

    it("a factory given as an attribute in definition() takes a recycled model of its class too", async () => {
        const anna = await UserFactory.new().create({ name: "Anna" });

        const posts = await AuthoredPostFactory.new().count(3).recycle(anna).create();
        const own = await AuthoredPostFactory.new().create();

        expect(posts.map((post) => post.user_id)).toEqual([anna.id, anna.id, anna.id]);
        expect(own.user_id).not.toBe(anna.id);
        expect(await User.count()).toBe(2);
    });

    it("passes the recycled models on to a factory given as an attribute", async () => {
        const anna = await UserFactory.new().create({ name: "Anna" });
        const post = await PostFactory.new().for(anna, "author").create();

        // the comment's post is made by a factory, whose own author comes from a factory too
        class PostCommentFactory extends Factory<typeof Comment> {
            readonly model = Comment;

            /**
             * A comment on a post the authored post factory makes.
             */
            definition() {
                return { body: "Lovely", commentable_type: "post", commentable_id: AuthoredPostFactory.new() as never };
            }
        }

        const comment = await PostCommentFactory.new().recycle(anna).create();
        const made = await Post.findOrFail(comment.commentable_id!);

        expect(made.id).not.toBe(post.id);
        expect(made.user_id).toBe(anna.id);
        expect(await User.count()).toBe(1);
    });
});

describe("createQuietly()", () => {
    it("saves the models without their events; afterCreating still runs", async () => {
        const events = recordEvents(User);
        const created: string[] = [];

        const user = await UserFactory.new()
            .afterCreating((model) => void created.push(model.name))
            .createQuietly({ name: "Anna" });
        const users = await UserFactory.new().count(2).createQuietly();

        expect(user.exists).toBe(true);
        expect(users).toHaveLength(2);
        expect(await User.count()).toBe(3);
        expect(created).toEqual(["Anna"]);

        for (const event of ["creating", "created", "saving", "saved"] as const) {
            expect(events.count(event)).toBe(0);
        }

        // create() fires them
        await UserFactory.new().create();

        expect([events.count("creating"), events.count("created")]).toEqual([1, 1]);
    });

    it("fires no events for any model it makes: the parents of for(), the models of has() and hasAttached(), and attribute factories", async () => {
        const userEvents = recordEvents(User);
        const postEvents = recordEvents(Post);
        const roleEvents = recordEvents(Role);
        const saved: string[] = [];

        await UserFactory.new()
            .has(PostFactory.new().count(2), "posts")
            .hasAttached(RoleFactory.new().count(2), { expires_at: null })
            .afterCreating(async (user) => {
                // a save in a hook is quiet too
                user.votes = 5;
                await user.save();
                saved.push(user.name);
            })
            .createQuietly({ name: "Anna" });
        await PostFactory.new().for(UserFactory.new(), "author").createQuietly();
        await AuthoredPostFactory.new().createQuietly();

        expect([await User.count(), await Post.count(), await Role.count(), saved]).toEqual([3, 4, 2, ["Anna"]]);

        for (const event of ["creating", "created", "saving", "saved", "updating", "updated"] as const) {
            expect([event, userEvents.count(event), postEvents.count(event), roleEvents.count(event)]).toEqual([event, 0, 0, 0]);
        }
    });
});
