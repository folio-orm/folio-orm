import { beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { KyselyPlugin, PluginTransformQueryArgs, PluginTransformResultArgs, QueryResult, RootOperationNode, UnknownRow } from "kysely";
import { addConnection, column, connection, Model, Collection } from "folio-orm";
import { useDatabase } from "#tests/support/db";
import { Country, Item, Post, Shipment, User } from "#tests/support/models";
import { expectSql, sqlOf } from "#tests/support/sql";

useDatabase();

/*
 * What a model says about itself: its key, table, foreign key and morph name, its connection, the unique ids it makes,
 * and the queries it starts (newQuery, newModelQuery, newQueryWithoutScopes, newQueryWithoutRelationships).
 */

/** The kinds of the queries sent through the second connection (SelectQueryNode, InsertQueryNode …). */
const secondary: string[] = [];

/** A plugin that notes the kind of each query the second connection sends. */
class Recorder implements KyselyPlugin {
    /**
     * Note the query's kind and pass the query on unchanged.
     */
    transformQuery(args: PluginTransformQueryArgs): RootOperationNode {
        secondary.push(args.node.kind);

        return args.node;
    }

    /**
     * Pass the result on unchanged.
     */
    async transformResult(args: PluginTransformResultArgs): Promise<QueryResult<UnknownRow>> {
        return args.result;
    }
}

beforeAll(() => {
    // a second name for the test database's connection, which notes what goes through it
    addConnection(connection().kysely.withPlugin(new Recorder()), "secondary");
});

beforeEach(() => {
    secondary.length = 0;
});

/** A blog post model with a key of its own name, a type and a morph name of its own. */
class Article extends Model.table("posts") {
    static override primaryKey = "title";
    static override keyType = "string" as const;
    static override incrementing = false;
    static override morphClass = "article";
}

/** A user model that always loads and counts its posts. */
class Author extends Model.table("users") {
    static override readonly softDeletes = true;
    static override alwaysWith = ["posts"];
    static override alwaysWithCount = ["posts"];

    declare posts: Collection<Post>;

    /**
     * The author's posts.
     */
    relations() {
        return { posts: this.hasMany(() => Post, "user_id") };
    }
}

/** A user model whose queries run on the second connection. */
class Replica extends Model.table("users") {
    static override connection = "secondary";
}

/** A customer that describes its own columns, keyed by a UUID. */
class BankCustomer extends Model.define("bank_customers", {
    id: column.uuid(),
    name: column.string().fillable(),
    email: column.string().fillable(),
    tier: column.string().default("basic").fillable(),
    ...column.timestamps()
}) {}

/**
 * The posts an author's query loaded (alwaysWith loads them, so the type doesn't know of them).
 */
function postsOf(author: Author): Post[] {
    return author.getRelation("posts") as Post[];
}

/** A UUIDv7: version 7, the RFC 9562 variant. */
const UUID_V7 = /^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

/** A ULID in lower case: 26 characters of Crockford base 32. */
const ULID = /^[0-9a-hjkmnp-tv-z]{26}$/;

/**
 * Anna and Bella, Bella soft deleted, and a post of Anna's.
 */
async function seed(): Promise<{ anna: User; bella: User }> {
    const anna = await User.create({ name: "Anna", email: "anna@example.com" });
    const bella = await User.create({ name: "Bella", email: "bella@example.com" });
    await bella.delete();
    await Post.create({ user_id: anna.id, title: "Hello" });

    return { anna, bella };
}

describe("keys", () => {
    it("getKeyName is the primary key column", () => {
        expect(new User().getKeyName()).toBe("id");
        expect(new Article().getKeyName()).toBe("title");
    });

    it("getQualifiedKeyName puts the table before it", () => {
        expect(new User().getQualifiedKeyName()).toBe("users.id");
        expect(new Article().getQualifiedKeyName()).toBe("posts.title");
    });

    it('getKeyType is "int", or "string" for a string key and a unique-id key', () => {
        expect(new User().getKeyType()).toBe("int");
        expect(new Article().getKeyType()).toBe("string");
        expect(new Item().getKeyType()).toBe("string");
        expect(new BankCustomer().getKeyType()).toBe("string");
    });

    it("getIncrementing is true for a key the database makes", () => {
        expect(new User().getIncrementing()).toBe(true);
        expect(new Article().getIncrementing()).toBe(false);
        expect(new Item().getIncrementing()).toBe(false);
        expect(new BankCustomer().getIncrementing()).toBe(false);
    });
});

describe("table and names", () => {
    it("getTable and getTableName are the model's table", () => {
        expect(new User().getTable()).toBe("users");
        expect(User.getTableName()).toBe("users");
        expect(Article.getTableName()).toBe("posts");
        expect(BankCustomer.getTableName()).toBe("bank_customers");
    });

    it("qualifyColumn puts the table before a column, and leaves a qualified one", () => {
        expect(new User().qualifyColumn("name")).toBe("users.name");
        expect(new User().qualifyColumn("posts.title")).toBe("posts.title");
    });

    it("getForeignKey is the class name in snake case and the key", () => {
        expect(new User().getForeignKey()).toBe("user_id");
        expect(new BankCustomer().getForeignKey()).toBe("bank_customer_id");
        expect(new Article().getForeignKey()).toBe("article_title");
    });

    it("getMorphClass is the morph map's alias, then the class's morphClass, then its name", () => {
        expect(new User().getMorphClass()).toBe("user");
        expect(new Article().getMorphClass()).toBe("article");
        expect(new Country().getMorphClass()).toBe("Country");
    });
});

describe("connections", () => {
    it("getConnectionName is null for the default connection, or the class's connection", () => {
        expect(new User().getConnectionName()).toBeNull();
        expect(new Replica().getConnectionName()).toBe("secondary");
    });

    it("setConnection sets a model's own connection, and null goes back to the class's", () => {
        const user = new User();

        expect(user.setConnection("secondary")).toBe(user);
        expect(user.getConnectionName()).toBe("secondary");

        const replica = new Replica().setConnection("default");

        expect(replica.getConnectionName()).toBe("default");
        expect(replica.setConnection(null).getConnectionName()).toBe("secondary");
    });

    it("a model saves on its connection", async () => {
        const user = new User({ name: "Anna", email: "anna@example.com" }).setConnection("secondary");

        await user.save();
        user.votes = 2;
        await user.save();

        expect(secondary).toEqual(["InsertQueryNode", "UpdateQueryNode"]);
        expect((await User.findOrFail(user.id)).votes).toBe(2);
    });

    it("a model read on a connection keeps it", async () => {
        await seed();

        const user = await User.on("secondary").firstOrFail();

        expect(user.getConnectionName()).toBe("secondary");

        user.votes = 3;
        await user.save();

        expect(secondary).toEqual(["SelectQueryNode", "UpdateQueryNode"]);
    });

    it("the same row on another connection is another model to isNot", async () => {
        const { anna } = await seed();

        const there = await User.on("secondary").findOrFail(anna.id);

        expect(anna.isNot(there)).toBe(true);
        expect(anna.isNot(await User.findOrFail(anna.id))).toBe(false);
    });
});

describe("unique ids", () => {
    it("newUniqueId makes time-ordered UUIDv7s", () => {
        const ids = Array.from({ length: 50 }, () => new Item().newUniqueId());

        for (const id of ids) {
            expect(id).toMatch(UUID_V7);
        }

        expect(new Set(ids).size).toBe(50);
        expect([...ids].sort()).toEqual(ids);
    });

    it("generateUniqueId is the class's newUniqueId, overridden or not", () => {
        expect(Item.generateUniqueId()).toMatch(UUID_V7);
        expect(BankCustomer.generateUniqueId()).toMatch(UUID_V7);
        expect(Shipment.generateUniqueId()).toMatch(ULID);
    });

    it("uniqueIdColumns lists the columns that get one on insert", () => {
        expect(Item.uniqueIdColumns()).toEqual(["id"]);
        expect(BankCustomer.uniqueIdColumns()).toEqual(["id"]);
        expect(User.uniqueIdColumns()).toEqual([]);
    });

    it("uniqueIdColumns gives a copy", () => {
        Item.uniqueIdColumns().push("name");

        expect(Item.uniqueIdColumns()).toEqual(["id"]);
    });

    it("an insert fills those columns with the class's ids", async () => {
        const item = await Item.create({ name: "Lamp" });
        const shipment = await Shipment.create({ item_id: item.id });
        const customer = await BankCustomer.create({ name: "Anna", email: "anna@example.com" });

        expect(item.id).toMatch(UUID_V7);
        expect(shipment.id).toMatch(ULID);
        expect(customer.id).toMatch(UUID_V7);
        expect((await Item.findOrFail(item.id)).name).toBe("Lamp");
    });
});

describe("queries of a model", () => {
    it("newQuery has the global scopes and the always-loaded relations", async () => {
        const { anna } = await seed();
        const author = await Author.withoutGlobalScopes().findOrFail(anna.id);

        const found = await expectSql(
            () => author.newQuery().get(),
            [
                'select "users".*, (select count(*) from "posts" where "posts"."user_id" = "users"."id") as "posts_count" from "users" where "users"."deleted_at" is null',
                'select "posts".* from "posts" where "posts"."user_id" in (1)'
            ]
        );

        expect(found.map((user) => user.name)).toEqual(["Anna"]);
        expect(postsOf(found[0]!)).toHaveLength(1);
    });

    it("newModelQuery has neither", async () => {
        const { anna } = await seed();
        const author = await Author.withoutGlobalScopes().findOrFail(anna.id);

        const found = await expectSql(() => author.newModelQuery().orderBy("id").get(), 'select "users".* from "users" order by "id" asc');

        expect(found.map((user) => user.name)).toEqual(["Anna", "Bella"]);
        expect(found[0]!.relationLoaded("posts")).toBe(false);
    });

    it("newQueryWithoutScopes keeps the always-loaded relations", async () => {
        const { anna } = await seed();
        const author = await Author.withoutGlobalScopes().findOrFail(anna.id);

        const found = await author.newQueryWithoutScopes().orderBy("id").get();

        expect(found.map((user) => user.name)).toEqual(["Anna", "Bella"]);
        expect(postsOf(found[0]!)).toHaveLength(1);
        expect(postsOf(found[1]!)).toHaveLength(0);
    });

    it("newQueryWithoutRelationships keeps the global scopes and loads nothing", async () => {
        const { anna } = await seed();
        const author = await Author.withoutGlobalScopes().findOrFail(anna.id);
        const query = author.newQueryWithoutRelationships();

        expect(query.getEagerLoads()).toEqual([]);

        const { result: found, statements } = await sqlOf(() => query.get());

        expect(statements).toHaveLength(1);
        expect(statements[0]).toMatch(/ from "users" where "users"\."deleted_at" is null$/);
        expect(found.map((user) => user.name)).toEqual(["Anna"]);
        expect(found[0]!.relationLoaded("posts")).toBe(false);
    });

    it("newQueryWithoutRelationships counts nothing either: the always-counted relations go too", async () => {
        const { anna } = await seed();
        const author = await Author.withoutGlobalScopes().findOrFail(anna.id);

        const found = await expectSql(
            () => author.newQueryWithoutRelationships().get(),
            'select "users".* from "users" where "users"."deleted_at" is null'
        );

        expect("posts_count" in found[0]!.getAttributes()).toBe(false);
    });

    it("each runs on the model's connection", async () => {
        const { anna } = await seed();
        const user = (await User.findOrFail(anna.id)).setConnection("secondary");

        for (const query of [user.newQuery(), user.newModelQuery(), user.newQueryWithoutScopes(), user.newQueryWithoutRelationships()]) {
            expect(query.getConnection().name).toBe("secondary");
        }

        await user.newModelQuery().count();

        expect(secondary).toEqual(["SelectQueryNode"]);
    });
});
