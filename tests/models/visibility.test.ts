import { describe, expect, it } from "vitest";
import { column, Model } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Post, User } from "#tests/support/models";

useDatabase();

/*
 * What a model's output keeps: the hidden and visible lists (getHidden, setHidden, makeHidden, makeHiddenIf,
 * getVisible, setVisible, makeVisible, makeVisibleIf) and the appended accessors (getAppends, setAppends, append,
 * hasAppended), per class and per model, over columns, accessors and loaded relations.
 */

/** Users that show only their id and name, and append their initial. */
class Badge extends Model.table("users") {
    static override visible: readonly string[] = ["id", "name"];
    static override appends: readonly string[] = ["initial"];

    /**
     * The first letter of the name.
     */
    get initial(): string {
        return this.name.charAt(0);
    }
}

/** Users with an accessor that gives a date. */
class Member extends Model.table("users") {
    /**
     * A fixed renewal date.
     */
    get renews_on(): Date {
        return new Date("2027-01-01T00:00:00.000Z");
    }
}

/** A customer that describes its own columns, with an accessor. */
class Customer extends Model.define("bank_customers", {
    id: column.uuid(),
    name: column.string().fillable(),
    tier: column.string().default("basic")
}) {
    /**
     * The name and the tier.
     */
    get label(): string {
        return `${this.name} (${this.tier})`;
    }
}

/**
 * Anna (10 votes, a password), read back from the database.
 */
async function anna() {
    const created = await User.create({ name: "Anna", email: "anna@example.com", password: "secret", votes: 10 });

    return User.findOrFail(created.id);
}

describe("the hidden list", () => {
    it("getHidden() starts from the class's list", async () => {
        const user = await anna();

        expect(user.getHidden()).toEqual(["password"]);
        expect(new Post().getHidden()).toEqual([]);
    });

    it("a change on one model leaves the class and other models alone", async () => {
        const user = await anna();
        const other = await User.findOrFail(user.id);

        user.makeHidden("email");

        expect(user.getHidden()).toEqual(["password", "email"]);
        expect(other.getHidden()).toEqual(["password"]);
        expect([...User.hidden]).toEqual(["password"]);
        expect(other.toArray()).toHaveProperty("email");
    });

    it("setHidden() replaces the list: an empty one leaves nothing out", async () => {
        const user = await anna();

        expect(user.setHidden(["name"])).toBe(user);
        expect(user.getHidden()).toEqual(["name"]);
        expect(user.toArray()).not.toHaveProperty("name");
        expect(user.toArray().password).toBe(user.password);

        user.setHidden([]);

        expect(Object.keys(user.toArray()).sort()).toEqual(Object.keys(user.getAttributes()).sort());
    });

    it("makeHidden() adds names and lists, each name once", async () => {
        const user = await anna();

        expect(user.makeHidden("email", ["votes", "status"])).toBe(user);

        user.makeHidden("email");

        expect(user.getHidden()).toEqual(["password", "email", "votes", "status"]);
        expect(user.toArray()).not.toHaveProperty("votes");
        expect(user.toArray()).not.toHaveProperty("status");
        expect(user.toArray().name).toBe("Anna");
    });

    it("makeHiddenIf() hides only when the condition holds: a boolean, or a function given the model", async () => {
        const user = await anna();
        const seen: unknown[] = [];

        user.makeHiddenIf(false, "name");
        user.makeHiddenIf(true, "email");
        user.makeHiddenIf((model) => {
            seen.push(model);

            return model.votes > 5;
        }, "votes");
        user.makeHiddenIf((model) => model.votes > 50, "status");

        expect(seen).toEqual([user]);
        expect(user.getHidden()).toEqual(["password", "email", "votes"]);
        expect(user.makeHiddenIf(false, "name")).toBe(user);
    });

    it("makeVisible() takes columns off the hidden list", async () => {
        const user = await anna();

        expect(user.makeVisible("password")).toBe(user);
        expect(user.getHidden()).toEqual([]);
        expect(user.getVisible()).toEqual([]);
        expect(user.toArray().password).toBe(user.password);
    });

    it("makeVisible() takes names and lists, and a name that isn't hidden changes nothing", async () => {
        const user = await anna();

        user.makeHidden("email", "votes").makeVisible(["email", "votes"], "name");

        expect(user.getHidden()).toEqual(["password"]);
        expect(user.toArray()).toHaveProperty("email");
        expect(user.toArray()).toHaveProperty("votes");
    });

    it("makeVisibleIf() shows only when the condition holds: a boolean, or a function given the model", async () => {
        const user = await anna();

        user.makeHidden("email", "votes");
        user.makeVisibleIf(false, "email");
        user.makeVisibleIf((model) => model.votes > 5, "votes");
        user.makeVisibleIf((model) => model.votes > 50, "password");

        expect(user.getHidden()).toEqual(["password", "email"]);
        expect(user.makeVisibleIf(true, "password")).toBe(user);
        expect(user.getHidden()).toEqual(["email"]);
    });
});

describe("the visible list", () => {
    it("getVisible() starts from the class's list; an empty list keeps every attribute", async () => {
        const user = await anna();
        const badge = await Badge.findOrFail(user.id);

        expect(user.getVisible()).toEqual([]);
        expect(badge.getVisible()).toEqual(["id", "name"]);
        expect(badge.toArray()).toEqual({ id: user.id, name: "Anna" });
    });

    it("setVisible() keeps only the listed attributes, and a hidden one stays out", async () => {
        const user = await anna();

        expect(user.setVisible(["name", "votes", "password"])).toBe(user);
        expect(user.getVisible()).toEqual(["name", "votes", "password"]);
        expect(user.toArray()).toEqual({ name: "Anna", votes: 10 });
    });

    it("setVisible([]) keeps every attribute again", async () => {
        const user = await anna();

        user.setVisible(["name"]).setVisible([]);

        expect(user.toArray()).toHaveProperty("email");
        expect(user.toArray()).not.toHaveProperty("password");
    });

    it("makeVisible() adds the names to a visible list", async () => {
        const user = await anna();
        const badge = await Badge.findOrFail(user.id);

        badge.makeVisible("email");
        user.setVisible(["name"]).makeVisible("password", "votes");

        expect(badge.getVisible()).toEqual(["id", "name", "email"]);
        expect(badge.toArray()).toEqual({ id: user.id, name: "Anna", email: "anna@example.com" });
        expect(user.getVisible()).toEqual(["name", "password", "votes"]);
        expect(user.toArray()).toEqual({ name: "Anna", password: user.password, votes: 10 });
    });

    it("makeHidden() wins over the class's visible list", async () => {
        const created = await anna();
        const badge = await Badge.findOrFail(created.id);

        badge.makeHidden("name");

        expect(badge.toArray()).toEqual({ id: created.id });
    });

    it("makeHidden() only adds to the hidden list: the visible list keeps the name, and makeVisible() shows it again", async () => {
        const user = await anna();

        user.setVisible(["email"]).makeHidden("email");

        expect(user.getVisible()).toEqual(["email"]);
        expect(user.toArray()).toEqual({});

        user.makeVisible("email");

        expect(user.getHidden()).toEqual(["password"]);
        expect(user.toArray()).toEqual({ email: "anna@example.com" });
    });

    it("a change on one model leaves the class and other models alone", async () => {
        const created = await anna();
        const badge = await Badge.findOrFail(created.id);
        const other = await Badge.findOrFail(created.id);

        badge.makeVisible("email");

        expect([...Badge.visible]).toEqual(["id", "name"]);
        expect(other.getVisible()).toEqual(["id", "name"]);
    });
});

describe("loaded relations and appended accessors", () => {
    it("the hidden and visible lists apply to loaded relations", async () => {
        const created = await anna();
        await Post.create({ user_id: created.id, title: "One" });

        const user = await User.with("posts").findOrFail(created.id);

        expect(user.makeHidden("posts").toArray()).not.toHaveProperty("posts");
        expect(user.relationLoaded("posts")).toBe(true);

        user.makeVisible("posts").setVisible(["name", "posts"]);

        expect(Object.keys(user.toArray())).toEqual(["name", "posts"]);
        expect((user.toArray().posts as { title: string }[])[0]!.title).toBe("One");
    });

    it("the hidden and visible lists apply to appended accessors", async () => {
        const created = await anna();
        const badge = await Badge.findOrFail(created.id);
        const user = await User.findOrFail(created.id);

        expect(badge.toArray()).toEqual({ id: created.id, name: "Anna" });
        expect(badge.makeVisible("initial").toArray()).toEqual({ id: created.id, name: "Anna", initial: "A" });
        expect(user.append("shout").makeHidden("shout").toArray()).not.toHaveProperty("shout");
    });

    it("getAppends() and hasAppended() start from the class's appends", async () => {
        const created = await anna();
        const badge = await Badge.findOrFail(created.id);
        const user = await User.findOrFail(created.id);

        expect(badge.getAppends()).toEqual(["initial"]);
        expect(badge.hasAppended("initial")).toBe(true);
        expect(badge.hasAppended("name")).toBe(false);
        expect(user.getAppends()).toEqual([]);
        expect(user.hasAppended("shout")).toBe(false);
    });

    it("append() adds accessors from names and lists, each once, after the columns", async () => {
        const user = await anna();

        expect(user.append("shout", ["shout"])).toBe(user);
        expect(user.getAppends()).toEqual(["shout"]);
        expect(user.hasAppended("shout")).toBe(true);
        expect(user.toArray().shout).toBe("ANNA");
        expect(Object.keys(user.toArray()).at(-1)).toBe("shout");
        expect(JSON.parse(JSON.stringify(user)).shout).toBe("ANNA");
    });

    it("an appended accessor follows the attribute it reads", async () => {
        const user = await anna();

        user.append("shout");
        user.name = "Anna Smith";

        expect(user.toArray().shout).toBe("ANNA SMITH");
    });

    it("setAppends() replaces the list: an empty one appends nothing", async () => {
        const created = await anna();
        const badge = await Badge.findOrFail(created.id);

        expect(badge.setAppends([])).toBe(badge);
        expect(badge.getAppends()).toEqual([]);
        expect(badge.hasAppended("initial")).toBe(false);
        expect(badge.makeVisible("initial").toArray()).not.toHaveProperty("initial");
    });

    it("an appended accessor's date is written as a column's is", async () => {
        const created = await anna();

        const member = await Member.findOrFail(created.id);

        expect(member.append("renews_on").toArray().renews_on).toBe("2027-01-01T00:00:00.000Z");
    });

    it("an append on one model leaves the class and other models alone", async () => {
        const created = await anna();
        const user = await User.findOrFail(created.id);
        const other = await User.findOrFail(created.id);

        user.append("shout");

        expect(other.getAppends()).toEqual([]);
        expect(other.toArray()).not.toHaveProperty("shout");
        expect([...User.appends]).toEqual([]);
    });

    it("append() takes an attribute too: the output has its value", async () => {
        const user = await anna();

        expect(user.append("name").toArray().name).toBe("Anna");
    });

    it("append() refuses a name with no accessor and no column on a model that describes its columns", () => {
        const customer = new Customer({ name: "Anna" });

        expect(() => customer.append("nope")).toThrow(
            "append() of [Customer]: the model has no accessor, attribute or column [nope]. Add a getter `get nope()` to the class, or leave the name out."
        );
        expect(customer.append("label", "tier").getAppends()).toEqual(["label", "tier"]);
    });

    it("toArray() refuses an appended name with no accessor and no attribute", async () => {
        const user = await anna();
        const query = await User.query().select("id", "name").firstOrFail();

        user.append("nope");
        query.append("email");

        expect(() => user.toArray()).toThrow(
            "toArray() of [User]: [nope] is appended, but the model has no accessor or attribute [nope]. Add a getter `get nope()` to the class, or take it out of its appends."
        );
        expect(() => JSON.stringify(query)).toThrow("[email] is appended, but the model has no accessor or attribute [email]");
        expect(user.makeHidden("nope").toArray()).not.toHaveProperty("nope");
    });
});
