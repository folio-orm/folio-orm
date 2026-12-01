import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { addConnection, column, connection, db, Model, Schema, transaction, Collection } from "folio-orm";
import { connectionConfig, useDatabase } from "#tests/support/db";
import { Comment, Country, Post, Role, User } from "#tests/support/models";
import { schema, sleep, useOwnTables } from "#tests/support/helpers";

useDatabase();

/*
 * Writes through a relation: updates and deletes through related(), creating and finding through a relation (rows must
 * belong to the parent), associate, dissociate and push(), and pivot writes: a wherePivot filter, empty and duplicate id
 * lists, ids given as strings, custom pivot keys, and a pivot table on another connection.
 */

const DAY = 86_400_000;

/** Users with two pivot relations without timestamps: every role, and the roles whose link has no expiry. */
class RoleHolder extends Model.table("users") {
    declare roles: Collection<Role>;
    declare activeRoles: Collection<Role>;

    /**
     * Every role, and the roles whose link hasn't an expiry.
     */
    relations() {
        return {
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id").withPivot("expires_at"),
            activeRoles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id").wherePivotNull("expires_at")
        };
    }
}

/** Teams, linked to members by party ids. */
class Team extends Model.define("teams", {
    id: column.id(),
    name: column.string().fillable(),
    party_id: column.integer().fillable()
}) {}

/** Members of teams, through a pivot table with no id and no timestamps. */
class Member extends Model.define("members", {
    id: column.id(),
    name: column.string().fillable(),
    party_id: column.integer().fillable()
}) {
    declare teams: Collection<Team>;

    /**
     * Teams linked by party ids, not by ids.
     */
    relations() {
        return { teams: this.belongsToMany(() => Team, "team_member" as never, "member_party_id", "team_party_id", "party_id", "party_id") };
    }
}

/** Roles on the reporting connection. */
class ReportRole extends Model.define("report_roles", {
    id: column.id(),
    name: column.string().fillable()
}) {
    static override connection = "reporting";
}

/** Users on the reporting connection. */
class ReportUser extends Model.define("report_users", {
    id: column.id(),
    name: column.string().fillable()
}) {
    static override connection = "reporting";

    declare roles: Collection<ReportRole>;

    /**
     * The user's roles, through a pivot table on the reporting connection.
     */
    relations() {
        return { roles: this.belongsToMany(() => ReportRole, "report_role_user" as never, "report_user_id", "report_role_id") };
    }
}

const REPORT_TABLES = ["report_role_user", "report_roles", "report_users"];

useOwnTables(["teams", "members", "team_member"], async () => {
    await schema().create("teams", (t) => {
        t.id();
        t.string("name");
        t.integer("party_id");
    });
    await schema().create("members", (t) => {
        t.id();
        t.string("name");
        t.integer("party_id");
    });
    await schema().create("team_member", (t) => {
        t.integer("team_party_id");
        t.integer("member_party_id");
    });
});

/**
 * The schema builder of the reporting connection.
 */
function reportingSchema(): Schema {
    const conn = connection("reporting");

    return new Schema(conn.kysely, conn.grammar.dialect);
}

beforeAll(async () => {
    // the reporting connection: its own in-memory database on SQLite, the same database elsewhere
    addConnection(connectionConfig(), "reporting");

    for (const table of REPORT_TABLES) {
        await reportingSchema().dropIfExists(table);
    }

    await reportingSchema().create("report_users", (t) => {
        t.id();
        t.string("name");
    });
    await reportingSchema().create("report_roles", (t) => {
        t.id();
        t.string("name");
    });
    await reportingSchema().create("report_role_user", (t) => {
        t.integer("report_user_id");
        t.integer("report_role_id");
    });
});

beforeEach(async () => {
    for (const table of REPORT_TABLES) {
        await db("reporting")
            .deleteFrom(table as never)
            .execute();
    }
});

afterAll(async () => {
    for (const table of REPORT_TABLES) {
        await reportingSchema().dropIfExists(table);
    }
});

/**
 * Anna and Bella, and the roles admin, editor and viewer, none of them linked yet.
 */
async function people() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    const admin = await Role.create({ name: "admin" });
    const editor = await Role.create({ name: "editor" });
    const viewer = await Role.create({ name: "viewer" });

    return { anna, bella, admin, editor, viewer };
}

/**
 * Anna (United Kingdom) with two posts and the roles admin and editor; Bella with three posts and the role editor; Chris
 * (United Kingdom) with nothing; the role old, linked to nobody.
 */
async function linked() {
    const gb = await Country.create({ name: "United Kingdom", code: "GB" });
    const anna = await User.create({ name: "Anna", email: "anna@example.com", country_id: gb.id });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    const chris = await User.create({ name: "Chris", email: "chris@example.com", country_id: gb.id });

    await Post.create({ user_id: anna.id, title: "Anna 1", votes: 0 });
    await Post.create({ user_id: anna.id, title: "Anna 2", votes: 1 });

    for (const n of [1, 2, 3]) {
        await Post.create({ user_id: bella.id, title: `Bella ${n}`, votes: 0 });
    }

    const admin = await Role.create({ name: "admin" });
    const editor = await Role.create({ name: "editor" });
    const old = await Role.create({ name: "old" });
    await anna.related("roles").attach([admin.id, editor.id]);
    await bella.related("roles").attach(editor.id);

    return { gb, anna, bella, chris, admin, editor, old };
}

/**
 * Anna's links through RoleHolder: admin with no expiry, old expired last year; editor is free.
 */
async function filtered() {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const admin = await Role.create({ name: "admin" });
    const editor = await Role.create({ name: "editor" });
    const old = await Role.create({ name: "old" });
    const user = await RoleHolder.findOrFail(anna.id);
    await user.related("roles").attach({ [admin.id]: { expires_at: null }, [old.id]: { expires_at: new Date(Date.now() - 365 * DAY) } });

    return { user, admin, editor, old };
}

/**
 * The number of rows in role_user.
 */
async function pivotCount(): Promise<number> {
    const row = await db()
        .selectFrom("role_user")
        .select((eb) => eb.fn.countAll().as("n"))
        .executeTakeFirstOrThrow();

    return Number(row.n);
}

/**
 * One role_user row, or undefined.
 */
async function pivotRow(userId: number, roleId: number) {
    return db().selectFrom("role_user").selectAll().where("user_id", "=", userId).where("role_id", "=", roleId).executeTakeFirst();
}

describe("related(…).update() and .delete()", () => {
    it("delete() through a hasMany deletes only the parent's matching rows", async () => {
        const { anna, bella } = await linked();

        await anna.related("posts").where("votes", 0).delete();

        expect(await Post.where("user_id", bella.id).count()).toBe(3);
        expect(await Post.where("user_id", anna.id).count()).toBe(1);
    });

    it("update() through a hasMany changes only the parent's rows", async () => {
        const { anna, bella } = await linked();

        expect(await anna.related("posts").update({ votes: 9 })).toBe(2);
        expect(await Post.where("user_id", bella.id).where("votes", 9).count()).toBe(0);
    });

    it("delete() through a belongsToMany deletes only the related rows linked to the parent", async () => {
        const { anna, bella, admin } = await linked();

        await bella.related("roles").where("roles.name", "admin").delete();
        expect(await Role.whereKey(admin.id).exists()).toBe(true);

        await anna.related("roles").where("roles.name", "admin").delete();
        expect(await Role.whereKey(admin.id).exists()).toBe(false);
        expect([...(await Role.query().orderBy("name").pluck("name"))]).toEqual(["editor", "old"]);
    });

    it("a soft delete through a relation soft-deletes only the parent's rows", async () => {
        const { gb, bella } = await linked();

        await gb.related("users").delete();

        expect([...(await User.query().pluck("name"))]).toEqual(["Bella"]);
        expect((await User.withTrashed().findOrFail(bella.id)).deleted_at).toBeNull();
        expect(await User.onlyTrashed().count()).toBe(2);
    });
});

describe("creating through a relation", () => {
    it("create() keeps the parent's key even when the attributes name another parent", async () => {
        const { anna, bella } = await people();

        const post = await anna.related("posts").create({ title: "Mine", user_id: bella.id });

        expect(post.user_id).toBe(anna.id);
        expect((await Post.findOrFail(post.id)).user_id).toBe(anna.id);
        expect(await bella.related("posts").count()).toBe(0);
    });

    it("create() on a morph relation keeps the parent's type and id", async () => {
        const { anna } = await people();
        const post = await anna.related("posts").create({ title: "Mine" });

        const comment = await post.related("comments").create({ body: "x", commentable_type: "video", commentable_id: 9 });
        expect([comment.commentable_type, comment.commentable_id]).toEqual(["post", post.id]);

        const stored = await Comment.findOrFail(comment.id);
        expect([stored.commentable_type, stored.commentable_id]).toEqual(["post", post.id]);
    });

    it("forceCreate() keeps the parent's key", async () => {
        const { anna, bella } = await people();

        const post = await anna.related("posts").forceCreate({ title: "F", user_id: bella.id });

        expect(post.user_id).toBe(anna.id);
        expect(await bella.related("posts").count()).toBe(0);
    });

    it("firstOrCreate() and updateOrCreate() keep the parent's key", async () => {
        const { anna, bella } = await people();

        const once = await anna.related("posts").firstOrCreate({ title: "Once" }, { user_id: bella.id });
        expect(once.user_id).toBe(anna.id);

        const again = await anna.related("posts").updateOrCreate({ title: "Twice" }, { user_id: bella.id });
        expect(again.user_id).toBe(anna.id);
        expect(await bella.related("posts").count()).toBe(0);
    });

    it("make() and createMany() keep the parent's key", async () => {
        const { anna, bella } = await people();

        expect(anna.related("posts").make({ title: "Draft", user_id: bella.id }).user_id).toBe(anna.id);

        const made = await anna.related("posts").createMany([{ title: "a", user_id: bella.id }]);
        expect(made[0]!.user_id).toBe(anna.id);
    });
});

describe("finding through a relation never reaches another parent's row", () => {
    it("findOrFail() through a relation rejects another parent's row", async () => {
        const { anna, bella } = await linked();
        const bellasPost = await Post.where("user_id", bella.id).firstOrFail();

        await expect(anna.related("posts").findOrFail(bellasPost.id)).rejects.toThrow();
    });

    it("updateOrCreate() through a relation creates the parent's own row and leaves another parent's alone", async () => {
        const { anna, bella } = await linked();
        const bellasPost = await Post.where("user_id", bella.id).firstOrFail();

        const made = await anna.related("posts").updateOrCreate({ title: bellasPost.title }, { votes: 7 });

        expect(made.user_id).toBe(anna.id);
        expect((await Post.findOrFail(bellasPost.id)).votes).not.toBe(7);
    });

    it("firstOrCreate() through a belongsToMany links an existing unlinked row instead of creating another", async () => {
        const { bella, admin } = await linked();

        const role = await bella.related("roles").firstOrCreate({ name: "admin" });

        expect(role.id).toBe(admin.id);
        expect(await Role.where("name", "admin").count()).toBe(1);
        expect(await bella.related("roles").count()).toBe(2);
    });
});

describe("associate, dissociate and push()", () => {
    it("dissociate() clears the key and the loaded relation, and associate() sets both", async () => {
        const { anna, bella } = await people();
        await Post.create({ user_id: anna.id, title: "one" });
        const post = await Post.with("author").firstOrFail();

        post.related("author").dissociate();
        expect(post.user_id).toBeNull();
        expect(post.author).toBeNull();

        post.related("author").associate(bella);
        expect(post.user_id).toBe(bella.id);
        expect(post.author?.id).toBe(bella.id);
    });

    it("push() on a post whose author doesn't exist keeps the post's key", async () => {
        await people();
        await db().insertInto("posts").values({ user_id: 999, title: "orphan", created_at: new Date(), updated_at: new Date() }).execute();
        const orphan = await Post.with("author").where("user_id", 999).firstOrFail();
        expect(orphan.author).toBeNull();

        orphan.title = "still an orphan";
        await orphan.push();

        expect((await orphan.fresh())!.user_id).toBe(999);
    });
});

describe("pivot writes through a wherePivot filter", () => {
    it("a read sees only the links inside the filter", async () => {
        const { user, admin } = await filtered();

        expect([...(await user.related("activeRoles").pluck("roles.id" as never))].map(Number)).toEqual([admin.id]);
    });

    it("toggle() of a link outside the filter never detaches it: it tries to attach it, and the pivot's key refuses", async () => {
        const { user, old } = await filtered();

        await expect(user.related("activeRoles").toggle([old.id])).rejects.toThrow(/duplicate|unique/i);

        const row = await pivotRow(user.id, old.id);
        expect(row).toBeDefined();
        expect(row?.expires_at).not.toBeNull();
    });
});

describe("pivot writes with empty id lists", () => {
    it("detach([]), detach(null), detach(new Set()), toggle([]) and attach([]) change nothing; sync([]) detaches every link", async () => {
        const { anna, admin, editor } = await people();
        await anna.related("roles").attach([admin.id, editor.id]);

        expect(await anna.related("roles").detach([])).toBe(0);

        for (const empty of [null, new Set()]) {
            await anna.related("roles").detach(empty as never);
        }

        await anna.related("roles").toggle([]);
        await anna.related("roles").attach([]);
        expect(await anna.related("roles").count()).toBe(2);

        await anna.related("roles").sync([]);
        expect(await anna.related("roles").count()).toBe(0);
    });
});

describe("attach, sync and detach", () => {
    it("attach() with the same id twice makes one link", async () => {
        const { anna, admin } = await people();

        await anna.related("roles").attach([admin.id, admin.id]);

        expect(await pivotCount()).toBe(1);
    });

    it("syncWithoutDetaching() of a linked id is idempotent", async () => {
        const { anna, admin } = await people();
        await anna.related("roles").attach(admin.id);

        await anna.related("roles").syncWithoutDetaching([admin.id]);
        await anna.related("roles").syncWithoutDetaching([admin.id]);

        expect(await pivotCount()).toBe(1);
    });

    it("syncOrFail() that fails part way keeps the links that were there", async () => {
        const { anna, admin, editor, viewer } = await people();
        await anna.related("roles").attach([admin.id, editor.id]);

        // viewer's pivot row can't be written (its expires_at isn't a date), after editor was already detached
        await expect(anna.related("roles").syncOrFail({ [admin.id]: {}, [viewer.id]: { expires_at: "not a date" } })).rejects.toThrow();

        expect((await anna.related("roles").pluck("id")).sort()).toEqual([admin.id, editor.id]);
    });

    it("a second identical sync() leaves the pivot row as it was", async () => {
        const { anna, admin } = await people();
        await anna.related("roles").sync([admin.id]);
        const first = (await anna.related("roles").first())!.pivot.created_at;

        // past a second, which MySQL's datetime holds
        await sleep(1100);
        const result = await anna.related("roles").sync([admin.id]);

        expect(result).toEqual({ attached: [], detached: [], updated: [] });
        expect((await anna.related("roles").first())!.pivot.created_at).toEqual(first);
    });

    it("detach() with no ids removes only this parent's links", async () => {
        const { anna, bella, admin, editor } = await people();
        await anna.related("roles").attach([admin.id, editor.id]);
        await bella.related("roles").attach(admin.id);

        expect(await anna.related("roles").detach()).toBe(2);
        expect(await bella.related("roles").count()).toBe(1);
        expect(await admin.related("users").count()).toBe(1);
    });

    it("an id given as a string is the same link as the number, and isn't detached and attached again", async () => {
        const { anna, admin, editor } = await people();
        await anna.related("roles").attach(admin.id);
        const before = await pivotRow(anna.id, admin.id);

        const changes = await anna.related("roles").sync([String(admin.id), editor.id] as never);

        expect(changes).toMatchObject({ attached: [editor.id], detached: [] });
        expect((await pivotRow(anna.id, admin.id))?.created_at).toEqual(before?.created_at);
        expect(await pivotCount()).toBe(2);
    });

    it("sync() on the side without a pivot model treats '1' and 1 alike", async () => {
        const { anna, bella, admin } = await people();
        await admin.related("users").attach(anna.id);

        const changes = await admin.related("users").sync([String(anna.id), bella.id] as never);

        expect(changes).toMatchObject({ attached: [bella.id], detached: [] });
        expect(await pivotCount()).toBe(2);
    });
});

describe("pivot columns", () => {
    it("the pivot's Date column reads as a Date from both sides", async () => {
        const { anna, admin } = await people();
        await anna.related("roles").attach(admin.id, { expires_at: new Date("2027-01-01T00:00:00Z") });

        const user = await User.with("roles").firstOrFail();
        expect(user.roles[0]!.pivot.expires_at).toEqual(new Date("2027-01-01T00:00:00Z"));

        const role = await Role.with("users").firstOrFail();
        const expires = role.users[0]!.pivot.expires_at as unknown;

        // without a cast SQLite gives its own UTC text, `2027-01-01 00:00:00`: read it as UTC
        const instant = typeof expires === "string" && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(expires) ? `${expires.replace(" ", "T")}Z` : expires;
        expect(new Date(instant as string).getTime()).toBe(new Date("2027-01-01T00:00:00Z").getTime());
    });

    it("updateExistingPivot() on a relation without timestamps writes no updated_at", async () => {
        const { admin } = await filtered();
        const anna = await RoleHolder.where("name", "Anna").firstOrFail();

        await anna.related("roles").updateExistingPivot(admin.id, { expires_at: new Date() });

        const row = await db().selectFrom("role_user").selectAll().where("role_id", "=", admin.id).executeTakeFirstOrThrow();
        expect(row.updated_at).toBeNull();
    });

    it("a custom pivot model on a table without an id attaches, updates and detaches", async () => {
        const { anna, admin } = await linked();
        const next = new Date(Date.now() + 365 * DAY);

        expect(await anna.related("roles").updateExistingPivot(admin.id, { expires_at: next })).toBe(1);

        const role = (await anna.related("roles").where("roles.id", admin.id).firstOrFail()) as InstanceType<typeof Role> & {
            pivot: { expires_at: Date | null };
        };
        expect(Math.abs(role.pivot.expires_at!.getTime() - next.getTime())).toBeLessThan(1000);

        expect(await anna.related("roles").detach(admin.id)).toBe(1);
        expect(await anna.related("roles").count()).toBe(1);
    });

    it("create() through a relation keyed by other columns writes those columns into the pivot", async () => {
        const member = await Member.create({ name: "Anna", party_id: 500 });

        const team = await member.related("teams").create({ name: "T1", party_id: 900 });
        expect(team.party_id).toBe(900);

        const rows = await db()
            .selectFrom("team_member" as never)
            .selectAll()
            .execute();
        expect(rows.map((r) => ({ ...(r as object) }))).toEqual([{ team_party_id: 900, member_party_id: 500 }]);

        const loaded = await Member.with("teams").findOrFail(member.id);
        expect(loaded.teams.map((t) => t.name)).toEqual(["T1"]);
        expect(await Member.has("teams").count()).toBe(1);
    });
});

describe("pivot writes of a model on another connection", () => {
    it("attach(), sync() and detach() write the pivot through the model's connection", async () => {
        const user = await ReportUser.create({ name: "Anna" });
        const reader = await ReportRole.create({ name: "reader" });

        await user.related("roles").attach(reader.id);
        await user.related("roles").sync([reader.id]);
        expect(await user.related("roles").count()).toBe(1);
        expect((await ReportUser.with("roles").findOrFail(user.id)).roles.map((r) => r.name)).toEqual(["reader"]);

        await transaction(
            async () => {
                await user.related("roles").detach();
            },
            { connection: "reporting" }
        );
        expect(
            await db("reporting")
                .selectFrom("report_role_user" as never)
                .selectAll()
                .execute()
        ).toEqual([]);
    });

    it("a rolled-back transaction of the reporting connection undoes its pivot writes", async () => {
        const user = await ReportUser.create({ name: "Anna" });
        const reader = await ReportRole.create({ name: "reader" });

        await transaction(
            async () => {
                await user.related("roles").attach(reader.id);
                throw new Error("roll back");
            },
            { connection: "reporting" }
        ).catch(() => undefined);

        expect(await user.related("roles").count()).toBe(0);
    });

    it("a default-connection transaction around reporting pivot writes doesn't capture them", async () => {
        const user = await ReportUser.create({ name: "Anna" });
        const reader = await ReportRole.create({ name: "reader" });

        await transaction(async () => {
            await user.related("roles").attach(reader.id);
            throw new Error("roll back the default connection");
        }).catch(() => undefined);

        expect(await user.related("roles").count()).toBe(1);
    });
});
