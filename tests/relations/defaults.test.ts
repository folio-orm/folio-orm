import { describe, expect, it } from "vitest";
import { useDatabase } from "#tests/support/db";
import { Car, Comment, Image, Mechanic, Owner, Post, Profile, User, Video } from "#tests/support/models";
import { sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * Default models: withDefault() on belongsTo, hasOne (and morphOne), hasOneThrough and morphTo, with no argument, with
 * attributes and with a callback. The default stands in for a missing row in eager loads, load() and plain rows; it is
 * a new model that nothing saves, and toArray() shows the attributes it was given.
 */

/** A post whose author may be missing, with each kind of default. */
class Draft extends Post {
    static override touches: string[] = [];

    declare writer: User;
    declare guest: User;
    declare signed: User;
    declare standIn: User;

    /**
     * The post's relations, with an author that falls back to a default.
     */
    override relations() {
        return {
            ...super.relations(),
            writer: this.belongsTo(() => User, "user_id").withDefault(),
            guest: this.belongsTo(() => User, "user_id").withDefault({ name: "Guest", votes: 0 }),
            signed: this.belongsTo(() => User, "user_id").withDefault((user: User, post: Draft) => {
                user.name = `Guest of ${post.title}`;
            }),
            standIn: this.belongsTo(() => User, "user_id").withDefault(() => new User({ name: "Stand-in" }))
        };
    }
}

/** A user whose profile and avatar may be missing. */
class Member extends User {
    static override morphClass = "user";

    declare bareProfile: Profile;
    declare namedProfile: Profile;
    declare signedProfile: Profile;
    declare avatar: Image;

    /**
     * The user's relations, with a profile and an avatar that fall back to a default.
     */
    override relations() {
        return {
            ...super.relations(),
            bareProfile: this.hasOne(() => Profile, "user_id").withDefault(),
            namedProfile: this.hasOne(() => Profile, "user_id").withDefault({ bio: "No bio yet" }),
            signedProfile: this.hasOne(() => Profile, "user_id").withDefault((profile: Profile, user: Member) => {
                profile.bio = `About ${user.name}`;
            }),
            avatar: this.morphOne(() => Image, "imageable").withDefault({ url: "/avatar.png" })
        };
    }
}

/** A mechanic whose car's owner may be missing. */
class Workshop extends Mechanic {
    declare bareOwner: Owner;
    declare namedOwner: Owner;
    declare signedOwner: Owner;

    /**
     * The mechanic's relations, with the car's owner falling back to a default.
     */
    override relations() {
        return {
            ...super.relations(),
            bareOwner: this.hasOneThrough(
                () => Owner,
                () => Car,
                "mechanic_id",
                "car_id"
            ).withDefault(),
            namedOwner: this.hasOneThrough(
                () => Owner,
                () => Car,
                "mechanic_id",
                "car_id"
            ).withDefault({ name: "Nobody" }),
            signedOwner: this.hasOneThrough(
                () => Owner,
                () => Car,
                "mechanic_id",
                "car_id"
            ).withDefault((owner: Owner, mechanic: Workshop) => {
                owner.name = `Whoever ${mechanic.name} works for`;
            })
        };
    }
}

/** A comment whose target or writer may be missing. */
class Remark extends Comment {
    declare bareTarget: Post | Video;
    declare namedTarget: Post | Video;
    declare signedTarget: Post | Video;
    declare standInTarget: Post | Video;
    declare writer: User;

    /**
     * The comment's relations, with a target and a writer that fall back to a default.
     */
    override relations() {
        return {
            ...super.relations(),
            bareTarget: this.morphTo<typeof Post | typeof Video>("commentable").withDefault(),
            namedTarget: this.morphTo<typeof Post | typeof Video>("commentable").withDefault({ title: "Removed" }),
            signedTarget: this.morphTo<typeof Post | typeof Video>("commentable").withDefault((target: Post | Video, comment: Remark) => {
                target.title = `Once under "${comment.body}"`;
            }),
            standInTarget: this.morphTo<typeof Post | typeof Video>("commentable").withDefault(() => new Video({ title: "Stand-in" })),
            writer: this.belongsTo(() => User, "user_id").withDefault({ name: "Anonymous" })
        };
    }
}

/**
 * Anna, her post "Owned", and "Orphan", a post whose author doesn't exist.
 */
async function drafts() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const owned = await Draft.create({ user_id: anna.id, title: "Owned" });
    const orphan = await Draft.create({ user_id: anna.id + 100, title: "Orphan" });

    return { anna, owned, orphan };
}

/**
 * Whether every statement a call sent is a read.
 */
function readsOnly(statements: readonly string[]): boolean {
    return statements.every((statement) => statement.startsWith("select"));
}

describe("belongsTo", () => {
    it("gives a new model in place of a missing one: bare, with attributes, or from a callback", async () => {
        await drafts();

        const [owned, orphan] = await Draft.with("writer", "guest", "signed", "standIn").orderBy("id").get();

        expect(orphan!.writer).toBeInstanceOf(User);
        expect([orphan!.writer.exists, orphan!.writer.getAttributes()]).toEqual([false, {}]);
        expect([orphan!.guest.name, orphan!.guest.votes, orphan!.guest.exists]).toEqual(["Guest", 0, false]);
        expect(orphan!.signed.name).toBe("Guest of Orphan");
        // a callback that returns a model gives that model
        expect(orphan!.standIn.name).toBe("Stand-in");

        expect([owned!.writer, owned!.guest, owned!.signed, owned!.standIn].map((user) => [user.name, user.exists])).toEqual([
            ["Anna", true],
            ["Anna", true],
            ["Anna", true],
            ["Anna", true]
        ]);
    });

    it("gives the default for a null foreign key too, and through load()", async () => {
        const remark = await Remark.create({ body: "Nice" });

        const loaded = await Remark.with("writer").findOrFail(remark.id);
        expect([loaded.writer.name, loaded.writer.exists]).toEqual(["Anonymous", false]);

        const { orphan } = await drafts();
        const guest = (await orphan.load("guest")).guest;
        expect([guest.name, guest.exists]).toEqual(["Guest", false]);
    });

    it("isn't saved: loading it only reads, and saving the parent leaves it out", async () => {
        await drafts();
        const users = await User.count();

        const { result, statements } = await sqlOf(() => Draft.with("writer", "guest", "signed", "standIn").where("title", "Orphan").firstOrFail());
        expect(readsOnly(statements)).toBe(true);

        result.title = "Edited";
        const saved = await sqlOf(() => result.save());
        expect(saved.statements).toHaveLength(1);
        expect(saved.statements[0]).toMatch(/^update "posts" set /);

        expect(await User.count()).toBe(users);
        expect(result.guest.exists).toBe(false);
    });

    it("shows in toArray() and toJSON() with the attributes it was given", async () => {
        await drafts();

        const orphan = await Draft.with("writer", "guest", "signed", "standIn").where("title", "Orphan").firstOrFail();
        const json = orphan.toArray();

        expect([json.writer, json.guest, json.signed, json.standIn]).toEqual([
            {},
            { name: "Guest", votes: 0 },
            { name: "Guest of Orphan" },
            { name: "Stand-in" }
        ]);
        expect(JSON.parse(JSON.stringify(orphan))).toMatchObject({ title: "Orphan", writer: {}, guest: { name: "Guest", votes: 0 } });
    });

    it("gives plain rows its attributes as a plain object", async () => {
        await drafts();

        const [owned, orphan] = await Draft.with("writer", "guest").plain().orderBy("id").get();

        expect([orphan!.writer, orphan!.guest]).toEqual([{}, { name: "Guest", votes: 0 }]);
        expect(owned!.guest).toMatchObject({ name: "Anna" });
    });
});

describe("hasOne and morphOne", () => {
    it("give a new model in place of a missing one, from attributes or a callback", async () => {
        const anna = await Member.create({ name: "Anna", email: "anna@example.com" });
        await Member.create({ name: "Chris", email: "chris@example.com" });
        await Profile.create({ user_id: anna.id, bio: "Engineer" });
        await anna.related("avatar").create({ url: "/anna.png" });

        const [loadedAnna, chris] = await Member.with("bareProfile", "namedProfile", "signedProfile", "avatar").orderBy("name").get();

        expect(chris!.bareProfile).toBeInstanceOf(Profile);
        expect([chris!.bareProfile.exists, chris!.bareProfile.bio]).toEqual([false, undefined]);
        expect([chris!.namedProfile.bio, chris!.namedProfile.exists]).toEqual(["No bio yet", false]);
        expect(chris!.signedProfile.bio).toBe("About Chris");
        expect(chris!.avatar).toBeInstanceOf(Image);
        expect([chris!.avatar.url, chris!.avatar.exists]).toEqual(["/avatar.png", false]);

        expect([loadedAnna!.bareProfile.bio, loadedAnna!.namedProfile.bio, loadedAnna!.signedProfile.bio]).toEqual([
            "Engineer",
            "Engineer",
            "Engineer"
        ]);
        expect(loadedAnna!.avatar.url).toBe("/anna.png");
    });

    it("carry the parent's key, and a morphOne's the parent's type too, as toArray() and plain rows show", async () => {
        const chris = await Member.create({ name: "Chris", email: "chris@example.com" });

        const loaded = await Member.with("bareProfile", "namedProfile", "signedProfile", "avatar").firstOrFail();
        expect(loaded.bareProfile.toArray()).toEqual({ user_id: chris.id });
        expect(loaded.namedProfile.toArray()).toEqual({ user_id: chris.id, bio: "No bio yet" });
        expect(loaded.signedProfile.user_id).toBe(chris.id);
        expect(loaded.avatar.toArray()).toEqual({ imageable_id: chris.id, imageable_type: "user", url: "/avatar.png" });
        expect(loaded.bareProfile.exists).toBe(false);

        const [plain] = await Member.with("bareProfile", "avatar").plain().get();
        expect([plain!.bareProfile, plain!.avatar]).toEqual([
            { user_id: chris.id },
            { imageable_id: chris.id, imageable_type: "user", url: "/avatar.png" }
        ]);
    });

    it("aren't saved, and show in toArray() and in plain rows with the attributes given", async () => {
        await Member.create({ name: "Chris", email: "chris@example.com" });

        const { result, statements } = await sqlOf(() => Member.with("namedProfile", "signedProfile", "avatar").firstOrFail());
        expect(readsOnly(statements)).toBe(true);
        expect([await Profile.count(), await Image.count()]).toEqual([0, 0]);

        const json = result.toArray();
        expect(json.namedProfile).toMatchObject({ bio: "No bio yet" });
        expect(json.signedProfile).toMatchObject({ bio: "About Chris" });
        expect(json.avatar).toMatchObject({ url: "/avatar.png" });

        const [plain] = await Member.with("namedProfile", "avatar").plain().get();
        expect(plain!.namedProfile).toMatchObject({ bio: "No bio yet" });
        expect(plain!.avatar).toMatchObject({ url: "/avatar.png" });
    });
});

describe("hasOneThrough", () => {
    it("gives a new model when there is no car, or no owner, and isn't saved", async () => {
        const ken = await Workshop.create({ name: "Ken" });
        const lee = await Workshop.create({ name: "Lee" });
        const max = await Workshop.create({ name: "Max" });
        await Car.create({ mechanic_id: lee.id, model: "Corolla" });
        const civic = await Car.create({ mechanic_id: max.id, model: "Civic" });
        await Owner.create({ car_id: civic.id, name: "Tina" });

        const { result, statements } = await sqlOf(() => Workshop.with("bareOwner", "namedOwner", "signedOwner").orderBy("id").get());
        expect(readsOnly(statements)).toBe(true);

        expect(result.map((m) => [m.name, m.namedOwner.name, m.namedOwner.exists])).toEqual([
            ["Ken", "Nobody", false],
            ["Lee", "Nobody", false],
            ["Max", "Tina", true]
        ]);
        expect(result.map((m) => m.signedOwner.name)).toEqual(["Whoever Ken works for", "Whoever Lee works for", "Tina"]);
        expect(result[0]!.bareOwner).toBeInstanceOf(Owner);
        expect(result[0]!.bareOwner.getAttributes()).toEqual({});

        expect(result[0]!.toArray()).toEqual({
            id: ken.id,
            name: "Ken",
            bareOwner: {},
            namedOwner: { name: "Nobody" },
            signedOwner: { name: "Whoever Ken works for" }
        });
        expect(await Owner.count()).toBe(1);
    });
});

describe("morphTo", () => {
    it("gives a new model of the stored type when the target row is missing", async () => {
        const video = await Video.create({ title: "Intro" });
        await Remark.create({ body: "Gone post", commentable_type: "post", commentable_id: 41 });
        await Remark.create({ body: "Gone video", commentable_type: "video", commentable_id: video.id + 1 });
        await Remark.create({ body: "Here", commentable_type: "video", commentable_id: video.id });

        const { result, statements } = await sqlOf(() => Remark.with("bareTarget", "namedTarget", "signedTarget").orderBy("id").get());
        expect(readsOnly(statements)).toBe(true);

        const [onPost, onVideo, here] = result;
        expect(onPost!.namedTarget).toBeInstanceOf(Post);
        expect(onVideo!.namedTarget).toBeInstanceOf(Video);
        expect([onPost!.namedTarget.title, onPost!.namedTarget.exists]).toEqual(["Removed", false]);
        expect(onVideo!.signedTarget.title).toBe('Once under "Gone video"');
        expect([onPost!.bareTarget.getAttributes(), onPost!.bareTarget.exists]).toEqual([{}, false]);
        expect([here!.namedTarget.title, here!.namedTarget.exists]).toEqual(["Intro", true]);

        expect(onPost!.toArray()).toMatchObject({
            bareTarget: {},
            namedTarget: { title: "Removed" },
            signedTarget: { title: 'Once under "Gone post"' }
        });
        expect([await Post.count(), await Video.count()]).toEqual([0, 1]);
    });

    it("gives the model a callback returns", async () => {
        await Remark.create({ body: "Gone post", commentable_type: "post", commentable_id: 41 });

        const remark = await Remark.with("standInTarget").firstOrFail();
        expect(remark.standInTarget).toBeInstanceOf(Video);
        expect([remark.standInTarget.title, remark.standInTarget.exists]).toEqual(["Stand-in", false]);
    });

    it("gives a child with no type the default too, a new model of the child's own class", async () => {
        const remark = await Remark.create({ body: "Loose" });

        const { result, statements } = await sqlOf(() =>
            Remark.with("bareTarget", "namedTarget", "signedTarget", "standInTarget").findOrFail(remark.id)
        );
        expect(statements).toHaveLength(1);

        expect(result.namedTarget).toBeInstanceOf(Remark);
        expect([result.namedTarget.title, result.namedTarget.exists]).toEqual(["Removed", false]);
        expect(result.bareTarget.getAttributes()).toEqual({});
        expect(result.signedTarget.title).toBe('Once under "Loose"');
        expect(result.standInTarget.title).toBe("Stand-in");

        const [row] = await Remark.with("namedTarget").plain().get();
        expect(row!.namedTarget).toEqual({ title: "Removed" });
    });

    it("gives plain rows the default's attributes", async () => {
        await Remark.create({ body: "Gone post", commentable_type: "post", commentable_id: 41 });

        const [row] = await Remark.with("namedTarget", "bareTarget").plain().get();

        expect([row!.namedTarget, row!.bareTarget]).toEqual([{ title: "Removed" }, {}]);
    });
});
