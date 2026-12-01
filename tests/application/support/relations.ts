import { Model, Relation, type DialectName, Collection } from "folio-orm";
import * as shared from "#tests/support/models";
import {
    centsToText,
    EXPIRY_LINE,
    FIRST_DAY,
    LAST_DAY,
    textToCents,
    type ApplicationData,
    type CommentRow,
    type CountryRow,
    type OrderRow,
    type PostRow,
    type Random,
    type RoleRow,
    type RoleUserRow,
    type TagRow,
    type UserRow,
    type VideoRow
} from "#tests/application/support/data";
import {
    and,
    compare,
    instant,
    or,
    sortRows,
    utcDay,
    type Direction,
    type Op,
    type Sortable,
    type SortKey,
    type Truth
} from "#tests/application/support/oracle";
import {
    applyTerms,
    generateTerms,
    inline,
    printer,
    TABLES,
    truthOf,
    type AnyQuery,
    type Column,
    type Features,
    type Joiner,
    type OracleContext,
    type TableSpec,
    type Term
} from "#tests/application/support/queries";

/*
 * Random relation loads over the application data set, and the two readings of each case: the folio code it runs, and
 * the trees of related rows the oracle works out for it from the in-memory rows.
 *
 * A case loads models of one table with a tree of relations: with() paths up to three levels deep, written as dotted
 * paths, column lists, closures, nested lists or a with() inside a closure, each node with its own conditions, pivot
 * filters, order, limit per parent, select and counts; withCount and the other aggregates at every level; the
 * existence filters (whereHas on nested paths, has with a count, whereDoesntHave, whereRelation, withWhereHas); load,
 * loadMissing and the load* aggregates on collections and single models; related() queries of one model; and plain()
 * reads. The models below give the data set every kind of relation: belongsTo, hasMany, hasOne, the one-of-many picks,
 * belongsToMany with pivot columns, filters and orders, the morph kinds, hasManyThrough and hasOneThrough.
 */

// ------------------------------------------------------------------ models

/** A user, with every relation a user's rows reach: the shared User's columns, casts and scopes. */
export class User extends Model.table("users") {
    static override builder = shared.UserQuery;
    static override readonly softDeletes = true;
    static override fillable = shared.User.fillable;
    static override hidden = shared.User.hidden;
    static override casts = shared.User.casts;

    declare country: Country | null;
    declare posts: Collection<Post>;
    declare publishedPosts: Collection<Post>;
    declare oddPosts: Collection<Post>;
    declare firstPost: Post | null;
    declare latestPost: Post | null;
    declare oldestPost: Post | null;
    declare topPost: Post | null;
    declare bottomPost: Post | null;
    declare bestRecentPost: Post | null;
    declare latestPublishedPost: Collection<Post>;
    declare roles: Collection<Role>;
    declare lastingRoles: Collection<Role>;
    declare futureRoles: Collection<Role>;
    declare orders: Collection<Order>;
    declare latestOrder: Order | null;
    declare biggestOrder: Order | null;
    declare comments: Collection<Comment>;
    declare latestComment: Comment | null;
    declare postComments: Collection<Comment>;

    /**
     * The user's relations.
     */
    relations() {
        return {
            country: this.belongsTo(() => Country, "country_id"),
            posts: this.hasMany(() => Post, "user_id"),
            publishedPosts: this.hasMany(() => Post, "user_id").whereNotNull("published_at"),
            oddPosts: this.hasMany(() => Post, "user_id")
                .where("votes", ">=", 45)
                .orWhere("votes", "<", 3),
            firstPost: this.hasOne(() => Post, "user_id")
                .orderBy("created_at")
                .orderBy("id"),
            latestPost: this.hasOne(() => Post, "user_id").latestOfMany(),
            oldestPost: this.hasOne(() => Post, "user_id").oldestOfMany(),
            topPost: this.hasOne(() => Post, "user_id").ofMany("votes", "max"),
            bottomPost: this.hasOne(() => Post, "user_id").ofMany("votes", "min"),
            bestRecentPost: this.hasOne(() => Post, "user_id").ofMany({ votes: "max", created_at: "max" }),
            latestPublishedPost: this.hasMany(() => Post, "user_id")
                .whereNotNull("published_at")
                .one()
                .latestOfMany("published_at"),
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .using(shared.RoleUser)
                .withPivot("expires_at")
                .withTimestamps(),
            lastingRoles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .withPivot("expires_at")
                .wherePivotNull("expires_at")
                .orderByPivot("created_at", "desc"),
            futureRoles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .using(shared.RoleUser)
                .as("membership")
                .withPivot("expires_at")
                .wherePivot("expires_at", ">", EXPIRY_LINE)
                .orderByPivot("expires_at"),
            orders: this.hasMany(() => Order, "user_id"),
            latestOrder: this.hasOne(() => Order, "user_id").latestOfMany(),
            biggestOrder: this.hasOne(() => Order, "user_id").ofMany("total", "max"),
            comments: this.hasMany(() => Comment, "user_id"),
            latestComment: this.hasOne(() => Comment, "user_id").latestOfMany("created_at"),
            postComments: this.hasManyThrough(
                () => Comment,
                () => Post,
                "user_id",
                "commentable_id"
            ).where("commentable_type", "post")
        };
    }
}

/** A post, with its author, comments, tags and its author's country: the shared Post's columns and scopes. */
export class Post extends Model.table("posts") {
    static override builder = shared.PostQuery;
    static override fillable = shared.Post.fillable;

    declare author: User | null;
    declare anyAuthor: User | null;
    declare comments: Collection<Comment>;
    declare latestComment: Comment | null;
    declare firstComment: Collection<Comment>;
    declare tags: Collection<Tag>;
    declare country: Country | null;

    /**
     * The post's relations.
     */
    relations() {
        return {
            author: this.belongsTo(() => User, "user_id"),
            anyAuthor: this.belongsTo(() => User, "user_id").withTrashed(),
            comments: this.morphMany(() => Comment, "commentable"),
            latestComment: this.morphOne(() => Comment, "commentable").latestOfMany(),
            firstComment: this.morphMany(() => Comment, "commentable")
                .one()
                .ofMany("created_at", "min"),
            tags: this.morphToMany(() => Tag, "taggable"),
            country: this.hasOneThrough(
                () => Country,
                () => User,
                "id",
                "id",
                "user_id",
                "country_id"
            )
        };
    }
}

/** A video, with its comments and tags. */
export class Video extends Model.table("videos") {
    static override fillable = shared.Video.fillable;

    declare comments: Collection<Comment>;
    declare latestComment: Comment | null;
    declare tags: Collection<Tag>;

    /**
     * The video's relations.
     */
    relations() {
        return {
            comments: this.morphMany(() => Comment, "commentable"),
            latestComment: this.morphOne(() => Comment, "commentable").latestOfMany(),
            tags: this.morphToMany(() => Tag, "taggable")
        };
    }
}

/** A comment on a post or a video, with its writer and the writer's country. */
export class Comment extends Model.table("comments") {
    static override fillable = shared.Comment.fillable;

    declare commentable: Post | Video | null;
    declare user: User | null;
    declare country: Country | null;

    /**
     * The comment's relations.
     */
    relations() {
        return {
            commentable: this.morphTo<typeof Post | typeof Video>(),
            user: this.belongsTo(() => User, "user_id"),
            country: this.hasOneThrough(
                () => Country,
                () => User,
                "id",
                "id",
                "user_id",
                "country_id"
            )
        };
    }
}

/** A tag, with the posts and videos that carry it. */
export class Tag extends Model.table("tags") {
    static override timestamps = false;
    static override fillable = shared.Tag.fillable;

    declare posts: Collection<Post>;
    declare videos: Collection<Video>;

    /**
     * The tag's relations.
     */
    relations() {
        return {
            posts: this.morphedByMany(() => Post, "taggable"),
            videos: this.morphedByMany(() => Video, "taggable")
        };
    }
}

/** A role, with the users who hold it. */
export class Role extends Model.table("roles") {
    static override fillable = shared.Role.fillable;

    declare users: Collection<User>;
    declare recentUsers: Collection<User>;

    /**
     * The role's users, and its users with the newest links first.
     */
    relations() {
        return {
            users: this.belongsToMany(() => User, "role_user", "role_id", "user_id")
                .withPivot("expires_at")
                .withTimestamps(),
            recentUsers: this.belongsToMany(() => User, "role_user", "role_id", "user_id")
                .withPivot("expires_at")
                .orderByPivot("created_at", "desc")
        };
    }
}

/** A country, with its users and what they wrote and bought. */
export class Country extends Model.table("countries") {
    static override timestamps = false;
    static override fillable = ["name", "code"];

    declare users: Collection<User>;
    declare newestUser: User | null;
    declare posts: Collection<Post>;
    declare orders: Collection<Order>;

    /**
     * The country's relations.
     */
    relations() {
        return {
            users: this.hasMany(() => User, "country_id"),
            newestUser: this.hasOne(() => User, "country_id").latestOfMany(),
            posts: this.hasManyThrough(
                () => Post,
                () => User,
                "country_id",
                "user_id"
            ),
            orders: this.hasManyThrough(
                () => Order,
                () => User,
                "country_id",
                "user_id"
            )
        };
    }
}

/** An order, with its buyer. */
export class Order extends Model.table("orders") {
    static override fillable = shared.Order.fillable;
    static override casts = shared.Order.casts;

    declare buyer: User | null;

    /**
     * The order's buyer.
     */
    relations() {
        return { buyer: this.belongsTo(() => User, "user_id") };
    }
}

// the morph types the data set stores are these models'
Relation.morphMap({ post: Post, video: Video, user: User });

// ------------------------------------------------------------------ tables

/** The tables a case reaches. */
export type TableName = "users" | "posts" | "comments" | "videos" | "tags" | "roles" | "countries" | "orders";

/** How a value compares: exactly as a number, text, document or boolean, as exact decimal text, or as a time. */
export type ValueKind = "int" | "text" | "json" | "bool" | "decimal" | "date" | "datetime" | "uncast";

/** A row of a table as the oracle holds it, with the pivot row it was reached through. */
export interface Item {
    table: TableName;
    row: object;
    link: Record<string, unknown> | null;
}

/** One column of a table: its kind, the value the model should give, and the value it sorts by. */
export interface ColumnDef {
    name: string;
    kind: ValueKind;
    value: (row: object) => unknown;
    /** The value the oracle sorts by, for a column that sorts the same on every database. */
    sort: ((row: object) => Sortable) | null;
}

/** A table: its model, columns and the read generator's spec its closures' conditions come from. */
export interface TableDef {
    name: TableName;
    model: AnyQuery;
    columns: ColumnDef[];
    hidden: string[];
    softDeletes: boolean;
    rows: (data: ApplicationData) => object[];
}

/**
 * An instant as the oracle sorts it, or null.
 */
function stamp(value: Date | null): number | null {
    return value === null ? null : value.getTime();
}

/**
 * A column definition.
 */
function def(name: string, kind: ValueKind, value: (row: object) => unknown, sort: ((row: object) => Sortable) | null = null): ColumnDef {
    return { name, kind, value, sort };
}

/**
 * A row read as one of the data set's rows.
 */
function as<T>(row: object): T {
    return row as T;
}

/** The users table. */
const USERS: TableDef = {
    name: "users",
    model: User,
    hidden: ["password"],
    softDeletes: true,
    rows: (data) => data.users,
    columns: [
        def(
            "id",
            "int",
            (r) => as<UserRow>(r).id,
            (r) => as<UserRow>(r).id
        ),
        def(
            "name",
            "text",
            (r) => as<UserRow>(r).name,
            (r) => as<UserRow>(r).name
        ),
        def("email", "text", (r) => as<UserRow>(r).email),
        def("password", "text", () => null),
        def(
            "country_id",
            "int",
            (r) => as<UserRow>(r).country_id,
            (r) => as<UserRow>(r).country_id
        ),
        def("settings", "json", (r) => as<UserRow>(r).settings),
        def("is_admin", "bool", (r) => as<UserRow>(r).is_admin),
        def(
            "votes",
            "int",
            (r) => as<UserRow>(r).votes,
            (r) => as<UserRow>(r).votes
        ),
        def(
            "balance",
            "decimal",
            (r) => as<UserRow>(r).balance,
            (r) => textToCents(as<UserRow>(r).balance)
        ),
        def(
            "status",
            "text",
            (r) => as<UserRow>(r).status,
            (r) => as<UserRow>(r).status
        ),
        def(
            "born_on",
            "date",
            (r) => as<UserRow>(r).born_on,
            (r) => (as<UserRow>(r).born_on === null ? null : utcDay(as<UserRow>(r).born_on!))
        ),
        def("deleted_at", "datetime", (r) => as<UserRow>(r).deleted_at),
        def(
            "created_at",
            "datetime",
            (r) => as<UserRow>(r).created_at,
            (r) => as<UserRow>(r).created_at.getTime()
        ),
        def("updated_at", "datetime", (r) => as<UserRow>(r).updated_at)
    ]
};

/** The posts table. */
const POSTS: TableDef = {
    name: "posts",
    model: Post,
    hidden: [],
    softDeletes: false,
    rows: (data) => data.posts,
    columns: [
        def(
            "id",
            "int",
            (r) => as<PostRow>(r).id,
            (r) => as<PostRow>(r).id
        ),
        def(
            "user_id",
            "int",
            (r) => as<PostRow>(r).user_id,
            (r) => as<PostRow>(r).user_id
        ),
        def("title", "text", (r) => as<PostRow>(r).title),
        def("body", "text", (r) => as<PostRow>(r).body),
        def(
            "published_at",
            "uncast",
            (r) => as<PostRow>(r).published_at,
            (r) => stamp(as<PostRow>(r).published_at)
        ),
        def(
            "votes",
            "int",
            (r) => as<PostRow>(r).votes,
            (r) => as<PostRow>(r).votes
        ),
        def(
            "created_at",
            "datetime",
            (r) => as<PostRow>(r).created_at,
            (r) => as<PostRow>(r).created_at.getTime()
        ),
        def("updated_at", "datetime", (r) => as<PostRow>(r).updated_at)
    ]
};

/** The comments table. */
const COMMENTS: TableDef = {
    name: "comments",
    model: Comment,
    hidden: [],
    softDeletes: false,
    rows: (data) => data.comments,
    columns: [
        def(
            "id",
            "int",
            (r) => as<CommentRow>(r).id,
            (r) => as<CommentRow>(r).id
        ),
        def("commentable_type", "text", (r) => as<CommentRow>(r).commentable_type),
        def(
            "commentable_id",
            "int",
            (r) => as<CommentRow>(r).commentable_id,
            (r) => as<CommentRow>(r).commentable_id
        ),
        def(
            "user_id",
            "int",
            (r) => as<CommentRow>(r).user_id,
            (r) => as<CommentRow>(r).user_id
        ),
        def("body", "text", (r) => as<CommentRow>(r).body),
        def(
            "created_at",
            "datetime",
            (r) => as<CommentRow>(r).created_at,
            (r) => as<CommentRow>(r).created_at.getTime()
        ),
        def("updated_at", "datetime", (r) => as<CommentRow>(r).updated_at)
    ]
};

/** The videos table. */
const VIDEOS: TableDef = {
    name: "videos",
    model: Video,
    hidden: [],
    softDeletes: false,
    rows: (data) => data.videos,
    columns: [
        def(
            "id",
            "int",
            (r) => as<VideoRow>(r).id,
            (r) => as<VideoRow>(r).id
        ),
        def("title", "text", (r) => as<VideoRow>(r).title),
        def(
            "created_at",
            "datetime",
            (r) => as<VideoRow>(r).created_at,
            (r) => as<VideoRow>(r).created_at.getTime()
        ),
        def("updated_at", "datetime", (r) => as<VideoRow>(r).updated_at)
    ]
};

/** The tags table. */
const TAGS: TableDef = {
    name: "tags",
    model: Tag,
    hidden: [],
    softDeletes: false,
    rows: (data) => data.tags,
    columns: [
        def(
            "id",
            "int",
            (r) => as<TagRow>(r).id,
            (r) => as<TagRow>(r).id
        ),
        def(
            "name",
            "text",
            (r) => as<TagRow>(r).name,
            (r) => as<TagRow>(r).name
        )
    ]
};

/** The roles table. */
const ROLES: TableDef = {
    name: "roles",
    model: Role,
    hidden: [],
    softDeletes: false,
    rows: (data) => data.roles,
    columns: [
        def(
            "id",
            "int",
            (r) => as<RoleRow>(r).id,
            (r) => as<RoleRow>(r).id
        ),
        def(
            "name",
            "text",
            (r) => as<RoleRow>(r).name,
            (r) => as<RoleRow>(r).name
        ),
        def("created_at", "datetime", (r) => as<RoleRow>(r).created_at),
        def("updated_at", "datetime", (r) => as<RoleRow>(r).updated_at)
    ]
};

/** The countries table. */
const COUNTRIES: TableDef = {
    name: "countries",
    model: Country,
    hidden: [],
    softDeletes: false,
    rows: (data) => data.countries,
    columns: [
        def(
            "id",
            "int",
            (r) => as<CountryRow>(r).id,
            (r) => as<CountryRow>(r).id
        ),
        def(
            "name",
            "text",
            (r) => as<CountryRow>(r).name,
            (r) => as<CountryRow>(r).name
        ),
        def("code", "text", (r) => as<CountryRow>(r).code)
    ]
};

/** The orders table. */
const ORDERS: TableDef = {
    name: "orders",
    model: Order,
    hidden: [],
    softDeletes: false,
    rows: (data) => data.orders,
    columns: [
        def(
            "id",
            "int",
            (r) => as<OrderRow>(r).id,
            (r) => as<OrderRow>(r).id
        ),
        def(
            "user_id",
            "int",
            (r) => as<OrderRow>(r).user_id,
            (r) => as<OrderRow>(r).user_id
        ),
        def(
            "total",
            "decimal",
            (r) => as<OrderRow>(r).total,
            (r) => textToCents(as<OrderRow>(r).total)
        ),
        def(
            "created_at",
            "datetime",
            (r) => as<OrderRow>(r).created_at,
            (r) => as<OrderRow>(r).created_at.getTime()
        ),
        def("updated_at", "datetime", (r) => as<OrderRow>(r).updated_at)
    ]
};

/** Every table, by name. */
export const TABLE_DEFS: Record<TableName, TableDef> = {
    users: USERS,
    posts: POSTS,
    comments: COMMENTS,
    videos: VIDEOS,
    tags: TAGS,
    roles: ROLES,
    countries: COUNTRIES,
    orders: ORDERS
};

/**
 * A table's column by name; a missing one is a mistake in the generator.
 */
export function columnDef(table: TableName, name: string): ColumnDef {
    const found = TABLE_DEFS[table].columns.find((c) => c.name === name);

    if (!found) {
        throw new Error(`The ${table} table has no column [${name}] in the relation generator.`);
    }

    return found;
}

// ------------------------------------------------------------------ the read generator's specs, for conditions

/**
 * A column of a condition spec, with the settings most columns have.
 */
function specColumn(
    name: string,
    kind: Column["kind"],
    read: (row: object) => Sortable,
    sample: Column["sample"],
    options: Partial<Omit<Column, "name" | "kind" | "read" | "sample">> = {}
): Column {
    return {
        name,
        kind,
        read,
        sample,
        nullable: false,
        ranged: kind !== "bool" && kind !== "json" && kind !== "text",
        sortable: false,
        texts: null,
        when: null,
        aggregate: null,
        model: null,
        uncast: false,
        ...options
    };
}

/** Conditions on videos, which the read generator doesn't reach. */
const VIDEO_SPEC: TableSpec = {
    name: "tags",
    softDeletes: false,
    rows: () => [],
    columns: [
        specColumn(
            "id",
            "int",
            (row) => as<VideoRow>(row).id,
            (random, data) => (random.chance(0.85) ? random.pick(data.videos).id : random.int(0, data.videos.length + 10))
        ),
        specColumn(
            "title",
            "text",
            (row) => as<VideoRow>(row).title,
            (random, data) => random.pick(data.videos).title,
            {
                texts: (data) => data.videos.map((video) => video.title)
            }
        ),
        specColumn(
            "created_at",
            "datetime",
            (row) => as<VideoRow>(row).created_at.getTime(),
            (random, data) => (random.chance(0.3) ? random.pick(data.videos).created_at : random.instant(FIRST_DAY, LAST_DAY)),
            { when: (random) => random.instant(FIRST_DAY, LAST_DAY) }
        )
    ],
    relations: [
        {
            name: "comments",
            table: "comments",
            many: true,
            softDeletes: false,
            rows: (row, data) => data.commentsOn("video", as<VideoRow>(row).id)
        },
        { name: "tags", table: "tags", many: true, softDeletes: false, rows: (row, data) => data.tagsOf("video", as<VideoRow>(row).id) }
    ],
    scopes: []
};

/** Conditions on roles read without their pivot row: the roles table's own columns. */
const ROLE_SPEC: TableSpec = { ...TABLES.roles, columns: TABLES.roles.columns.filter((c) => !c.name.includes(".")) };

/**
 * The spec a table's conditions come from: the read generator's, or one made here for videos and for roles read
 * without their pivot.
 */
export function specOf(table: TableName, pivoted: boolean): TableSpec {
    if (table === "videos") {
        return VIDEO_SPEC;
    }

    if (table === "roles") {
        return pivoted ? TABLES.roles : ROLE_SPEC;
    }

    return TABLES[table];
}

/**
 * An item's row as the spec's columns read it: a role with its link, any other row as it is.
 */
function specRow(item: Item): object {
    return item.table === "roles" ? { role: item.row, link: item.link } : item.row;
}

// ------------------------------------------------------------------ relations

/** The kinds of relation the models declare. */
export type RelationKind =
    | "belongsTo"
    | "hasMany"
    | "hasOne"
    | "oneOfMany"
    | "belongsToMany"
    | "morphMany"
    | "morphOne"
    | "morphTo"
    | "morphToMany"
    | "morphedByMany"
    | "hasManyThrough"
    | "hasOneThrough";

/** A pivot column a relation selects onto each model's pivot. */
export interface PivotColumn {
    name: string;
    kind: ValueKind;
}

/** A key an order sorts by: a column of the related table or of the pivot. */
export interface OrderSpec {
    column: string;
    direction: Direction;
    pivot: boolean;
    /** How the key is written: orderBy, orderByDesc, latest or oldest (a pivot key is always orderByPivot). */
    form: "orderBy" | "orderByDesc" | "latest" | "oldest";
    /** The table the column is written with, or null for a bare column. */
    table: string | null;
}

/** One relation of a table, as the oracle reads it. */
export interface RelationDef {
    name: string;
    kind: RelationKind;
    /** The related table; null for a morphTo, whose target is a post or a video. */
    target: TableName | null;
    many: boolean;
    /** The related rows of one parent as the relation's own query reads them: its definition and the scopes applied. */
    items: (parent: Item, data: ApplicationData) => Item[];
    /** The row a one-of-many picks out of items(), or null for no row. */
    pick: ((items: Item[]) => Item | null) | null;
    /** The order the definition gives. */
    order: OrderSpec[];
    /** The pivot each model carries: its name and columns. */
    pivot: { accessor: string; columns: PivotColumn[] } | null;
    /** The table the related query joins (a pivot or the intermediate table), whose columns a select must qualify. */
    joined: string | null;
    /** The related table's columns a select must keep for the relation to match its rows. */
    keys: string[];
    /** The parent's columns the relation reads. */
    parentKeys: string[];
    /**
     * Columns the joined table has too that the relation doesn't tell folio of (a pivot's timestamps without
     * withTimestamps()): a closure names them with their table, as the docs ask.
     */
    undeclared: string[];
}

/** The lookups the oracle needs besides the data set's own: each tag's posts and videos, each role's links. */
interface Lookups {
    tagged: Map<string, number[]>;
    holders: Map<number, RoleUserRow[]>;
}

const lookups = new WeakMap<ApplicationData, Lookups>();

/**
 * The lookups for a data set, made once.
 */
function lookupsOf(data: ApplicationData): Lookups {
    let found = lookups.get(data);

    if (found) {
        return found;
    }

    found = { tagged: new Map(), holders: new Map() };

    for (const link of data.taggables) {
        const key = `${link.taggable_type}:${link.tag_id}`;

        found.tagged.set(key, [...(found.tagged.get(key) ?? []), link.taggable_id]);
    }

    for (const link of data.roleUsers) {
        found.holders.set(link.role_id, [...(found.holders.get(link.role_id) ?? []), link]);
    }

    lookups.set(data, found);

    return found;
}

/**
 * Items of a table without pivot rows.
 */
function items(table: TableName, rows: readonly object[]): Item[] {
    return rows.map((row) => ({ table, row, link: null }));
}

/**
 * Whether a user is still there (not soft-deleted).
 */
function live(user: UserRow): boolean {
    return user.deleted_at === null;
}

/**
 * The row of the largest or smallest value of each column in turn, the key breaking the last tie: a one-of-many pick.
 */
function pickBy(keys: readonly [(row: object) => number, "max" | "min"][]): (list: Item[]) => Item | null {
    return (list) => {
        let left = list;

        for (const [value, aggregate] of keys) {
            if (!left.length) {
                return null;
            }

            const values = left.map((item) => value(item.row));
            const best = aggregate === "max" ? Math.max(...values) : Math.min(...values);

            left = left.filter((item) => value(item.row) === best);
        }

        return left[0] ?? null;
    };
}

/** The id of a row. */
const ID = (row: object) => (row as { id: number }).id;

/** The pivot columns of role_user with its timestamps, read through RoleUser. */
const ROLE_PIVOT: PivotColumn[] = [
    { name: "user_id", kind: "int" },
    { name: "role_id", kind: "int" },
    { name: "expires_at", kind: "datetime" },
    { name: "created_at", kind: "datetime" },
    { name: "updated_at", kind: "datetime" }
];

/** The pivot columns of taggables. */
const TAG_PIVOT: PivotColumn[] = [
    { name: "tag_id", kind: "int" },
    { name: "taggable_type", kind: "text" },
    { name: "taggable_id", kind: "int" }
];

/**
 * A relation with the settings most have.
 */
function relation(
    name: string,
    kind: RelationKind,
    target: TableName | null,
    read: RelationDef["items"],
    options: Partial<RelationDef> = {}
): RelationDef {
    const many = ["hasMany", "belongsToMany", "morphMany", "morphToMany", "morphedByMany", "hasManyThrough"].includes(kind);

    return {
        name,
        kind,
        target,
        many,
        items: read,
        pick: null,
        order: [],
        pivot: null,
        joined: null,
        keys: ["id"],
        parentKeys: ["id"],
        undeclared: [],
        ...options
    };
}

/**
 * A user's roles with their links, as role items.
 */
function roleItems(user: UserRow, data: ApplicationData): Item[] {
    return data.rolesOf(user.id).map(({ role, link }) => ({ table: "roles" as const, row: role, link: { ...link } }));
}

/**
 * The users holding a role who are still there, as user items with their links.
 */
function holderItems(role: RoleRow, data: ApplicationData): Item[] {
    return (lookupsOf(data).holders.get(role.id) ?? [])
        .filter((link) => live(data.user(link.user_id)))
        .map((link) => ({ table: "users" as const, row: data.user(link.user_id), link: { ...link } }));
}

/**
 * The tags of a post or a video, as tag items with their links.
 */
function tagItems(type: "post" | "video", id: number, data: ApplicationData): Item[] {
    return data.tagsOf(type, id).map((tag) => ({ table: "tags" as const, row: tag, link: { tag_id: tag.id, taggable_type: type, taggable_id: id } }));
}

/**
 * The posts or videos with a tag, as items with their links.
 */
function taggedItems(type: "post" | "video", tag: TagRow, data: ApplicationData): Item[] {
    return (lookupsOf(data).tagged.get(`${type}:${tag.id}`) ?? []).map((id) => ({
        table: type === "post" ? ("posts" as const) : ("videos" as const),
        row: type === "post" ? data.post(id) : data.video(id),
        link: { tag_id: tag.id, taggable_type: type, taggable_id: id }
    }));
}

/**
 * The country of a user who is still there, reached through the user: none for a user who is gone or has no country.
 */
function countryThrough(userId: number | null, data: ApplicationData): Item[] {
    if (userId === null) {
        return [];
    }

    const user = data.user(userId);

    return live(user) && user.country_id !== null ? items("countries", [data.country(user.country_id)]) : [];
}

/** Every relation of every table, by table and name. */
export const RELATIONS: Record<TableName, RelationDef[]> = {
    users: [
        relation(
            "country",
            "belongsTo",
            "countries",
            (p, data) => (as<UserRow>(p.row).country_id === null ? [] : items("countries", [data.country(as<UserRow>(p.row).country_id!)])),
            { parentKeys: ["country_id"] }
        ),
        relation("posts", "hasMany", "posts", (p, data) => items("posts", data.postsOf(ID(p.row))), { keys: ["id", "user_id"] }),
        relation(
            "publishedPosts",
            "hasMany",
            "posts",
            (p, data) =>
                items(
                    "posts",
                    data.postsOf(ID(p.row)).filter((post) => post.published_at !== null)
                ),
            {
                keys: ["id", "user_id"]
            }
        ),
        relation(
            "oddPosts",
            "hasMany",
            "posts",
            (p, data) =>
                items(
                    "posts",
                    data.postsOf(ID(p.row)).filter((post) => post.votes >= 45 || post.votes < 3)
                ),
            {
                keys: ["id", "user_id"]
            }
        ),
        relation("firstPost", "hasOne", "posts", (p, data) => items("posts", data.postsOf(ID(p.row))), {
            keys: ["id", "user_id"],
            order: [
                { column: "created_at", direction: "asc", pivot: false, form: "orderBy", table: null },
                { column: "id", direction: "asc", pivot: false, form: "orderBy", table: null }
            ]
        }),
        relation("latestPost", "oneOfMany", "posts", (p, data) => items("posts", data.postsOf(ID(p.row))), {
            keys: ["id", "user_id"],
            pick: pickBy([[ID, "max"]])
        }),
        relation("oldestPost", "oneOfMany", "posts", (p, data) => items("posts", data.postsOf(ID(p.row))), {
            keys: ["id", "user_id"],
            pick: pickBy([[ID, "min"]])
        }),
        relation("topPost", "oneOfMany", "posts", (p, data) => items("posts", data.postsOf(ID(p.row))), {
            keys: ["id", "user_id"],
            pick: pickBy([
                [(row) => as<PostRow>(row).votes, "max"],
                [ID, "max"]
            ])
        }),
        relation("bottomPost", "oneOfMany", "posts", (p, data) => items("posts", data.postsOf(ID(p.row))), {
            keys: ["id", "user_id"],
            pick: pickBy([
                [(row) => as<PostRow>(row).votes, "min"],
                [ID, "min"]
            ])
        }),
        relation("bestRecentPost", "oneOfMany", "posts", (p, data) => items("posts", data.postsOf(ID(p.row))), {
            keys: ["id", "user_id"],
            pick: pickBy([
                [(row) => as<PostRow>(row).votes, "max"],
                [(row) => as<PostRow>(row).created_at.getTime(), "max"],
                [ID, "max"]
            ])
        }),
        relation(
            "latestPublishedPost",
            "oneOfMany",
            "posts",
            (p, data) =>
                items(
                    "posts",
                    data.postsOf(ID(p.row)).filter((post) => post.published_at !== null)
                ),
            {
                keys: ["id", "user_id"],
                pick: pickBy([
                    [(row) => as<PostRow>(row).published_at!.getTime(), "max"],
                    [ID, "max"]
                ])
            }
        ),
        relation("roles", "belongsToMany", "roles", (p, data) => roleItems(as<UserRow>(p.row), data), {
            joined: "role_user",
            pivot: { accessor: "pivot", columns: ROLE_PIVOT }
        }),
        relation(
            "lastingRoles",
            "belongsToMany",
            "roles",
            (p, data) => roleItems(as<UserRow>(p.row), data).filter((item) => item.link!.expires_at === null),
            {
                joined: "role_user",
                pivot: {
                    accessor: "pivot",
                    columns: [
                        { name: "user_id", kind: "int" },
                        { name: "role_id", kind: "int" },
                        { name: "expires_at", kind: "uncast" }
                    ]
                },
                order: [{ column: "created_at", direction: "desc", pivot: true, form: "orderBy", table: null }],
                undeclared: ["created_at", "updated_at"]
            }
        ),
        relation(
            "futureRoles",
            "belongsToMany",
            "roles",
            (p, data) =>
                roleItems(as<UserRow>(p.row), data).filter(
                    (item) => item.link!.expires_at !== null && (item.link!.expires_at as Date).getTime() > EXPIRY_LINE.getTime()
                ),
            {
                joined: "role_user",
                pivot: {
                    accessor: "membership",
                    columns: [
                        { name: "user_id", kind: "int" },
                        { name: "role_id", kind: "int" },
                        { name: "expires_at", kind: "datetime" }
                    ]
                },
                order: [{ column: "expires_at", direction: "asc", pivot: true, form: "orderBy", table: null }],
                undeclared: ["created_at", "updated_at"]
            }
        ),
        relation("orders", "hasMany", "orders", (p, data) => items("orders", data.ordersOf(ID(p.row))), { keys: ["id", "user_id"] }),
        relation("latestOrder", "oneOfMany", "orders", (p, data) => items("orders", data.ordersOf(ID(p.row))), {
            keys: ["id", "user_id"],
            pick: pickBy([[ID, "max"]])
        }),
        relation("biggestOrder", "oneOfMany", "orders", (p, data) => items("orders", data.ordersOf(ID(p.row))), {
            keys: ["id", "user_id"],
            pick: pickBy([
                [(row) => textToCents(as<OrderRow>(row).total), "max"],
                [ID, "max"]
            ])
        }),
        relation("comments", "hasMany", "comments", (p, data) => items("comments", data.commentsBy(ID(p.row))), { keys: ["id", "user_id"] }),
        relation("latestComment", "oneOfMany", "comments", (p, data) => items("comments", data.commentsBy(ID(p.row))), {
            keys: ["id", "user_id"],
            pick: pickBy([
                [(row) => as<CommentRow>(row).created_at.getTime(), "max"],
                [ID, "max"]
            ])
        }),
        relation(
            "postComments",
            "hasManyThrough",
            "comments",
            (p, data) =>
                items(
                    "comments",
                    data.postsOf(ID(p.row)).flatMap((post) => data.commentsOn("post", post.id))
                ),
            { joined: "posts" }
        )
    ],
    posts: [
        relation(
            "author",
            "belongsTo",
            "users",
            (p, data) => {
                const user = data.user(as<PostRow>(p.row).user_id);

                return live(user) ? items("users", [user]) : [];
            },
            { parentKeys: ["user_id"] }
        ),
        relation("anyAuthor", "belongsTo", "users", (p, data) => items("users", [data.user(as<PostRow>(p.row).user_id)]), {
            parentKeys: ["user_id"]
        }),
        relation("comments", "morphMany", "comments", (p, data) => items("comments", data.commentsOn("post", ID(p.row))), {
            keys: ["id", "commentable_id"]
        }),
        relation("latestComment", "morphOne", "comments", (p, data) => items("comments", data.commentsOn("post", ID(p.row))), {
            keys: ["id", "commentable_id"],
            pick: pickBy([[ID, "max"]])
        }),
        relation("firstComment", "morphOne", "comments", (p, data) => items("comments", data.commentsOn("post", ID(p.row))), {
            keys: ["id", "commentable_id"],
            pick: pickBy([
                [(row) => as<CommentRow>(row).created_at.getTime(), "min"],
                [ID, "min"]
            ])
        }),
        relation("tags", "morphToMany", "tags", (p, data) => tagItems("post", ID(p.row), data), {
            joined: "taggables",
            pivot: { accessor: "pivot", columns: TAG_PIVOT }
        }),
        relation("country", "hasOneThrough", "countries", (p, data) => countryThrough(as<PostRow>(p.row).user_id, data), {
            joined: "users",
            parentKeys: ["user_id"]
        })
    ],
    videos: [
        relation("comments", "morphMany", "comments", (p, data) => items("comments", data.commentsOn("video", ID(p.row))), {
            keys: ["id", "commentable_id"]
        }),
        relation("latestComment", "morphOne", "comments", (p, data) => items("comments", data.commentsOn("video", ID(p.row))), {
            keys: ["id", "commentable_id"],
            pick: pickBy([[ID, "max"]])
        }),
        relation("tags", "morphToMany", "tags", (p, data) => tagItems("video", ID(p.row), data), {
            joined: "taggables",
            pivot: { accessor: "pivot", columns: TAG_PIVOT }
        })
    ],
    comments: [
        relation(
            "commentable",
            "morphTo",
            null,
            (p, data) => {
                const comment = as<CommentRow>(p.row);

                return comment.commentable_type === "post"
                    ? items("posts", [data.post(comment.commentable_id)])
                    : items("videos", [data.video(comment.commentable_id)]);
            },
            { parentKeys: ["commentable_type", "commentable_id"] }
        ),
        relation(
            "user",
            "belongsTo",
            "users",
            (p, data) => {
                const id = as<CommentRow>(p.row).user_id;

                return id !== null && live(data.user(id)) ? items("users", [data.user(id)]) : [];
            },
            { parentKeys: ["user_id"] }
        ),
        relation("country", "hasOneThrough", "countries", (p, data) => countryThrough(as<CommentRow>(p.row).user_id, data), {
            joined: "users",
            parentKeys: ["user_id"]
        })
    ],
    tags: [
        relation("posts", "morphedByMany", "posts", (p, data) => taggedItems("post", as<TagRow>(p.row), data), {
            joined: "taggables",
            pivot: { accessor: "pivot", columns: TAG_PIVOT }
        }),
        relation("videos", "morphedByMany", "videos", (p, data) => taggedItems("video", as<TagRow>(p.row), data), {
            joined: "taggables",
            pivot: { accessor: "pivot", columns: TAG_PIVOT }
        })
    ],
    roles: [
        relation("users", "belongsToMany", "users", (p, data) => holderItems(as<RoleRow>(p.row), data), {
            joined: "role_user",
            pivot: {
                accessor: "pivot",
                columns: [
                    { name: "role_id", kind: "int" },
                    { name: "user_id", kind: "int" },
                    { name: "expires_at", kind: "uncast" },
                    { name: "created_at", kind: "datetime" },
                    { name: "updated_at", kind: "datetime" }
                ]
            }
        }),
        relation("recentUsers", "belongsToMany", "users", (p, data) => holderItems(as<RoleRow>(p.row), data), {
            joined: "role_user",
            pivot: {
                accessor: "pivot",
                columns: [
                    { name: "role_id", kind: "int" },
                    { name: "user_id", kind: "int" },
                    { name: "expires_at", kind: "uncast" }
                ]
            },
            order: [{ column: "created_at", direction: "desc", pivot: true, form: "orderBy", table: null }],
            undeclared: ["created_at", "updated_at"]
        })
    ],
    countries: [
        relation("users", "hasMany", "users", (p, data) => items("users", data.usersOf(ID(p.row)).filter(live)), { keys: ["id", "country_id"] }),
        relation("newestUser", "oneOfMany", "users", (p, data) => items("users", data.usersOf(ID(p.row)).filter(live)), {
            keys: ["id", "country_id"],
            pick: pickBy([[ID, "max"]])
        }),
        relation(
            "posts",
            "hasManyThrough",
            "posts",
            (p, data) =>
                items(
                    "posts",
                    data
                        .usersOf(ID(p.row))
                        .filter(live)
                        .flatMap((user) => data.postsOf(user.id))
                ),
            { joined: "users" }
        ),
        relation(
            "orders",
            "hasManyThrough",
            "orders",
            (p, data) =>
                items(
                    "orders",
                    data
                        .usersOf(ID(p.row))
                        .filter(live)
                        .flatMap((user) => data.ordersOf(user.id))
                ),
            { joined: "users" }
        )
    ],
    orders: [
        relation(
            "buyer",
            "belongsTo",
            "users",
            (p, data) => {
                const user = data.user(as<OrderRow>(p.row).user_id);

                return live(user) ? items("users", [user]) : [];
            },
            { parentKeys: ["user_id"] }
        )
    ]
};

/**
 * A table's relation by name; a missing one is a mistake in the generator.
 */
export function relationDef(table: TableName, name: string): RelationDef {
    const found = RELATIONS[table].find((r) => r.name === name);

    if (!found) {
        throw new Error(`The ${table} table has no relation [${name}] in the relation generator.`);
    }

    return found;
}

/** The aggregates each table's to-many relations take: the relation, and the columns each function reads. */
const AGGREGATABLE: Record<TableName, { relation: string; columns: [string, AggregateFn[]][] }[]> = {
    users: [
        {
            relation: "posts",
            columns: [
                ["votes", ["sum", "avg", "min", "max"]],
                ["created_at", ["min", "max"]],
                ["published_at", ["max"]]
            ]
        },
        { relation: "publishedPosts", columns: [["votes", ["sum", "max"]]] },
        { relation: "oddPosts", columns: [] },
        {
            relation: "orders",
            columns: [
                ["total", ["sum", "avg", "min", "max"]],
                ["created_at", ["max"]]
            ]
        },
        { relation: "comments", columns: [["created_at", ["min", "max"]]] },
        { relation: "roles", columns: [["role_user.expires_at", ["max"]]] },
        { relation: "futureRoles", columns: [] },
        { relation: "postComments", columns: [["created_at", ["max"]]] }
    ],
    posts: [
        {
            relation: "comments",
            columns: [
                ["created_at", ["min", "max"]],
                ["id", ["max"]]
            ]
        },
        { relation: "tags", columns: [["name", ["min", "max"]]] }
    ],
    videos: [
        { relation: "comments", columns: [["created_at", ["max"]]] },
        { relation: "tags", columns: [["name", ["min"]]] }
    ],
    comments: [],
    tags: [
        {
            relation: "posts",
            columns: [
                ["votes", ["sum", "avg", "max"]],
                ["created_at", ["min"]]
            ]
        },
        { relation: "videos", columns: [["created_at", ["max"]]] }
    ],
    roles: [
        {
            relation: "users",
            columns: [
                ["votes", ["sum", "avg", "max"]],
                ["balance", ["sum", "max"]],
                ["born_on", ["min", "max"]]
            ]
        },
        { relation: "recentUsers", columns: [] }
    ],
    countries: [
        {
            relation: "users",
            columns: [
                ["votes", ["sum"]],
                ["balance", ["sum", "avg", "min"]],
                ["born_on", ["max"]]
            ]
        },
        {
            relation: "posts",
            columns: [
                ["votes", ["sum", "max"]],
                ["created_at", ["max"]]
            ]
        },
        {
            relation: "orders",
            columns: [["total", ["sum", "avg", "max"]]]
        }
    ],
    orders: []
};

/** The relations whereHas and the other existence filters may follow from each table. */
function existsRelations(table: TableName): RelationDef[] {
    return RELATIONS[table].filter((r) => r.kind !== "morphTo");
}

// ------------------------------------------------------------------ cases

/** An aggregate function. */
export type AggregateFn = "count" | "exists" | "sum" | "avg" | "min" | "max";

/** A condition on a pivot column. */
export type PivotCondition =
    | { type: "compare"; column: "expires_at" | "created_at"; op: Op; value: Date }
    | { type: "null"; column: "expires_at"; not: boolean }
    | { type: "in"; column: string; values: number[]; not: boolean }
    | { type: "between"; column: "expires_at" | "created_at"; range: [Date, Date] };

/** One filter of a query or a closure: a condition of the read generator's, a pivot condition, or an existence filter. */
export type Filter =
    { kind: "term"; term: Term } | { kind: "pivot"; joiner: Joiner; pivot: PivotCondition } | { kind: "exists"; joiner: Joiner; exists: Existence };

/** The existence filters. */
export type ExistenceForm = "whereHas" | "has" | "whereDoesntHave" | "doesntHave" | "whereRelation" | "withWhereHas";

/** A filter on related rows along a path: whereHas("posts.comments", …) and the others. */
export interface Existence {
    form: ExistenceForm;
    path: string[];
    op: Op;
    count: number;
    /** The closure's filters on the last relation's rows. */
    filters: Filter[] | null;
    /** whereRelation's one comparison. */
    compare: { column: string; op: Op; value: unknown; short: boolean } | null;
}

/** An aggregate of a relation added to each model: withCount, withSum … or loadCount, loadSum …. */
export interface AggregateNode {
    fn: AggregateFn;
    relation: string;
    column: string | null;
    alias: string | null;
    filters: Filter[] | null;
    /** Written as withAggregate(relation, column, fn). */
    generic: boolean;
}

/** A morphTo's per-type loads: morphWith, morphWithCount and constrain. */
export interface MorphLoad {
    with: Partial<Record<"post" | "video", LoadNode[]>>;
    counts: Partial<Record<"post" | "video", string[]>>;
    constrain: Partial<Record<"post" | "video", Term[]>>;
}

/** One relation loaded onto the models of a level, with what loads under it. */
export interface LoadNode {
    relation: string;
    filters: Filter[] | null;
    orders: OrderSpec[];
    limit: number | null;
    /** The columns selected (bare names), with the keys. */
    select: string[] | null;
    selectForm: "list" | "closure";
    aggregates: AggregateNode[];
    children: LoadNode[];
    /** How the children are written: as dotted paths, with() inside the closure, or a nested list. */
    childForm: "dotted" | "closure" | "array";
    morph: MorphLoad | null;
    /** Loaded by withWhereHas (the case writes it there, not in with()). */
    byWithWhereHas: boolean;
}

/** The read at the end of the root query. */
export type RootRead =
    | { type: "get" }
    | { type: "first" }
    | { type: "find"; id: number }
    | { type: "paginate"; perPage: number; page: number }
    | { type: "limit"; limit: number; offset: number | null };

/** What load mode does to the models it read. */
export interface LoadStep {
    /** On the collection, or on one model (the root read is first() or find()). */
    method: "load" | "loadMissing" | null;
    tree: LoadNode[];
    /** loadCount, loadSum … on the models. */
    aggregates: AggregateNode[];
    /** loadMorph or loadMorphCount on the comments' commentable. */
    morph: { method: "loadMorph" | "loadMorphCount"; map: Partial<Record<"post" | "video", LoadNode[]>> } | null;
}

/** The read of a related() query. */
export type RelatedRead =
    | { type: "get" }
    | { type: "first" }
    | { type: "count" }
    | { type: "exists" }
    | { type: "paginate"; perPage: number; page: number }
    | { type: "limit"; limit: number; offset: number | null };

/** A related() query of one model. */
export interface RelatedStep {
    parentId: number;
    withTrashed: boolean;
    relation: string;
    filters: Filter[];
    orders: OrderSpec[];
    tree: LoadNode[];
    aggregates: AggregateNode[];
    read: RelatedRead;
}

/** How a case reads: a query with with(), the same as plain rows, a read then load*, or a related() query. */
export type Mode = "query" | "plain" | "load" | "related";

/** One generated case. */
export interface RelationCase {
    mode: Mode;
    root: TableName;
    trashed: "with" | "only" | null;
    filters: Filter[];
    select: string[] | null;
    /** The relations the root query loads with with() (and withWhereHas). */
    tree: LoadNode[];
    /** The aggregates the root query adds. */
    aggregates: AggregateNode[];
    orders: OrderSpec[];
    read: RootRead;
    /** A relation loaded with with() and then dropped with without(). */
    without: string | null;
    /** plain({ hidden: true }). */
    hidden: boolean;
    load: LoadStep | null;
    related: RelatedStep | null;
}

// ------------------------------------------------------------------ generating

/** The operators of a comparison. */
const OPS: readonly Op[] = ["=", "!=", "<", "<=", ">", ">="];

/** What generating needs besides the random numbers: the data, the run's features and the database. */
export interface GenerateContext {
    data: ApplicationData;
    features: Features;
    dialect: DialectName;
    /** Whether relation filters (EXISTS) may be added: not on a read with an offset where SQLite reads it wrong. */
    exists: boolean;
    /** plain(): no path through a morphTo without morphWith. */
    plain: boolean;
}

/**
 * The read generator's conditions on a table's rows, as filters: one to three, at a closure's depth.
 */
function termFilters(random: Random, ctx: GenerateContext, table: TableName, pivoted: boolean, exclude: readonly string[] = []): Filter[] {
    const spec = specOf(table, pivoted);
    const place = {
        table: exclude.length ? { ...spec, columns: spec.columns.filter((c) => !exclude.includes(c.name)) } : spec,
        depth: 1,
        relations: 1,
        aliases: [],
        exists: ctx.exists
    };

    return generateTerms(random, ctx.data, place, ctx.features).map((term) => ({ kind: "term" as const, term }));
}

/**
 * A random pivot condition on role_user.
 */
function pivotCondition(random: Random, ctx: GenerateContext, parentTable: TableName): PivotCondition {
    const kind = random.weighted([
        ["compare", 45],
        ["null", 20],
        ["in", 20],
        ["between", 15]
    ] as const);
    const when = () =>
        random.weighted([
            [EXPIRY_LINE, 30],
            [random.instant(FIRST_DAY, LAST_DAY), 40],
            [random.instant(new Date("2031-01-01T00:00:00.000Z"), new Date("2034-01-01T00:00:00.000Z")), 30]
        ] as const);

    switch (kind) {
        case "compare":
            return random.chance(0.75)
                ? { type: "compare", column: "expires_at", op: random.pick(OPS), value: when() }
                : { type: "compare", column: "created_at", op: random.pick(OPS), value: random.instant(FIRST_DAY, LAST_DAY) };
        case "null":
            return { type: "null", column: "expires_at", not: random.chance(0.5) };
        case "in": {
            // a user's link names its role, a role's link its user
            const column = parentTable === "users" ? "role_id" : "user_id";
            const pool = column === "role_id" ? ctx.data.roles.map(ID) : ctx.data.users.map(ID);

            return { type: "in", column, values: random.sample(pool, random.int(1, column === "role_id" ? 3 : 60)), not: random.chance(0.3) };
        }
        case "between": {
            const a = when();
            const b = when();

            return { type: "between", column: "expires_at", range: a.getTime() <= b.getTime() ? [a, b] : [b, a] };
        }
    }
}

/**
 * Filters for a closure on a relation's rows: the read generator's conditions, and pivot conditions on a pivot
 * relation, mixed.
 */
function closureFilters(random: Random, ctx: GenerateContext, rel: RelationDef, parentTable: TableName, pivotChance: number): Filter[] | null {
    const filters: Filter[] = [];
    const conditions = () => termFilters(random, ctx, rel.target!, rel.pivot !== null && rel.target === "roles", rel.undeclared);

    if (random.chance(0.7)) {
        filters.push(...conditions());
    }

    if (rel.joined === "role_user" && random.chance(pivotChance)) {
        const count = random.int(1, 2);

        for (let i = 0; i < count; i++) {
            const pivot = pivotCondition(random, ctx, parentTable);
            // orWherePivot is the one pivot filter with an or form
            const joiner = pivot.type === "compare" && filters.length && random.chance(0.3) ? "or" : "and";

            filters.splice(random.int(0, filters.length), 0, { kind: "pivot", joiner, pivot });
        }
    }

    // a closure asked for has a condition in it
    if (!filters.length) {
        filters.push(...conditions());
    }

    return filters.length ? filters : null;
}

/**
 * A random order over a table's sortable columns, ending with the id (and pivot keys on a pivot relation).
 */
function generateOrders(random: Random, table: TableName, rel: RelationDef | null): OrderSpec[] {
    const sortable = TABLE_DEFS[table].columns.filter((c) => c.sort !== null).map((c) => c.name);
    const count = random.weighted([
        [0, 30],
        [1, 45],
        [2, 25]
    ] as const);
    const keys: OrderSpec[] = [];

    for (let i = 0; i < count; i++) {
        const direction = random.pick(["asc", "desc"] as const);

        if (rel?.joined === "role_user" && random.chance(0.3)) {
            keys.push({ column: random.pick(["expires_at", "created_at"]), direction, pivot: true, form: "orderBy", table: null });

            continue;
        }

        const column = random.pick(sortable);
        const form = random.weighted([
            ["orderBy", 70],
            [direction === "desc" ? "orderByDesc" : "orderBy", 15],
            [direction === "desc" ? "latest" : "oldest", 15]
        ] as const);

        keys.push({ column, direction, pivot: false, form, table: null });
    }

    if (!keys.some((key) => key.column === "id" && !key.pivot)) {
        const direction = random.pick(["asc", "desc"] as const);

        keys.push({
            column: "id",
            direction,
            pivot: false,
            form: direction === "desc" && random.chance(0.3) ? "orderByDesc" : "orderBy",
            table: null
        });
    }

    return keys;
}

/**
 * Order keys with the columns a relation doesn't declare named with their table, as the docs ask: nothing tells folio
 * the joined table has them too.
 */
function undeclaredQualified(rel: RelationDef, keys: OrderSpec[]): OrderSpec[] {
    return keys.map((key) => (!key.pivot && rel.undeclared.includes(key.column) ? { ...key, table: rel.target } : key));
}

/**
 * The aggregates a table's to-many relations take, as [relation, fn, column] choices.
 */
function aggregateChoices(table: TableName): [string, AggregateFn, string | null][] {
    const choices: [string, AggregateFn, string | null][] = [];

    for (const { relation: name, columns } of AGGREGATABLE[table]) {
        choices.push([name, "count", null], [name, "exists", null]);

        for (const [column, fns] of columns) {
            for (const fn of fns) {
                choices.push([name, fn, column]);
            }
        }
    }

    return choices;
}

/**
 * Up to `most` aggregates of a table's to-many relations, each with its own name: some with a closure, some under an
 * `as` name.
 */
function generateAggregates(random: Random, ctx: GenerateContext, table: TableName, most: number, closures: boolean): AggregateNode[] {
    const choices = aggregateChoices(table);

    if (!choices.length) {
        return [];
    }

    const count = random.int(1, most);
    const nodes: AggregateNode[] = [];

    for (let i = 0; i < count; i++) {
        const [name, fn, column] = random.pick(choices);
        const rel = relationDef(table, name);
        const constrained = closures && fn !== "exists" && random.chance(0.55);
        const filters = constrained ? closureFilters(random, ctx, rel, table, 0.4) : null;
        const alias = constrained || random.chance(0.2) ? `${name}_${fn}_${i + 1}` : null;
        const node: AggregateNode = {
            fn,
            relation: name,
            column,
            alias,
            filters,
            generic: fn !== "count" && fn !== "exists" && alias === null && filters === null && random.chance(0.25)
        };

        if (!nodes.some((other) => aggregateAlias(other) === aggregateAlias(node))) {
            nodes.push(node);
        }
    }

    return nodes;
}

/**
 * The name an aggregate is read under: its `as` name, or relation_fn_column (relation_count, relation_exists).
 */
export function aggregateAlias(node: AggregateNode): string {
    if (node.alias !== null) {
        return node.alias;
    }

    if (node.fn === "count" || node.fn === "exists" || node.column === null) {
        return `${node.relation}_${node.fn}`;
    }

    return `${node.relation}_${node.fn}_${node.column.split(".").pop()}`;
}

/**
 * The columns a node's select must keep: the relation's keys and those its children read.
 */
function requiredColumns(rel: RelationDef, node: LoadNode): string[] {
    const own = rel.target === null ? ["id"] : rel.keys;
    const children = node.children.flatMap((child) => relationDef(rel.target!, child.relation).parentKeys);

    return [...new Set([...own, ...children])];
}

/**
 * A random select for a node: its keys and some other columns, in the table's order.
 */
function selectFor(random: Random, table: TableName, required: readonly string[]): string[] {
    const columns = TABLE_DEFS[table].columns.map((c) => c.name);
    const extra = random.sample(
        columns.filter((c) => !required.includes(c)),
        random.int(0, 3)
    );

    return columns.filter((c) => required.includes(c) || extra.includes(c));
}

/** The relations a post's and a video's morphTo targets share. */
const SHARED_TARGET_RELATIONS = ["comments", "latestComment", "tags"];

/**
 * A random morphWith node for one target type: a relation, sometimes with a column list or one nested relation.
 */
function morphWithNode(random: Random, ctx: GenerateContext, table: TableName, used: Set<string>): LoadNode | null {
    const choices = RELATIONS[table].filter((r) => !used.has(r.name));

    if (!choices.length) {
        return null;
    }

    const rel = random.pick(choices);
    const node = plainNode(rel.name);

    used.add(rel.name);

    if (rel.target !== null && rel.target !== "roles" && random.chance(0.3)) {
        const nested = RELATIONS[rel.target].filter((r) => r.kind !== "morphTo");

        if (nested.length) {
            node.children.push(plainNode(random.pick(nested).name));
        }
    }

    if (rel.target !== null && random.chance(0.2)) {
        node.select = selectFor(random, rel.target, requiredColumns(rel, node));
    }

    return node;
}

/**
 * A node that loads a relation with nothing more.
 */
function plainNode(name: string): LoadNode {
    return {
        relation: name,
        filters: null,
        orders: [],
        limit: null,
        select: null,
        selectForm: "list",
        aggregates: [],
        children: [],
        childForm: "dotted",
        morph: null,
        byWithWhereHas: false
    };
}

/**
 * The morphWith, morphWithCount and constrain of a morphTo node.
 */
function generateMorph(random: Random, ctx: GenerateContext): MorphLoad | null {
    const morph: MorphLoad = { with: {}, counts: {}, constrain: {} };

    for (const [type, table] of [
        ["post", "posts"],
        ["video", "videos"]
    ] as const) {
        if (random.chance(0.55)) {
            const used = new Set<string>();
            const nodes = Array.from({ length: random.int(1, 2) }, () => morphWithNode(random, ctx, table, used)).filter(
                (n): n is LoadNode => n !== null
            );

            if (nodes.length) {
                morph.with[type] = nodes;
            }
        }

        if (random.chance(0.25)) {
            morph.counts[type] = random.sample(["comments", "tags"], random.int(1, 2));
        }

        if (random.chance(0.15)) {
            morph.constrain[type] = termFilters(random, ctx, table, false)
                .filter((f): f is Extract<Filter, { kind: "term" }> => f.kind === "term")
                .map((f) => f.term);
        }
    }

    return Object.keys(morph.with).length || Object.keys(morph.counts).length || Object.keys(morph.constrain).length ? morph : null;
}

/**
 * A random load node for one relation of a table, and (above the third level) what loads under it.
 */
function generateNode(random: Random, ctx: GenerateContext, table: TableName, rel: RelationDef, depth: number): LoadNode {
    const node = plainNode(rel.name);

    if (rel.kind === "morphTo") {
        node.morph = random.chance(0.7) ? generateMorph(random, ctx) : null;

        // a dotted path on through the targets, to a relation both kinds have; plain() needs morphWith for it
        if (!ctx.plain && depth < 3 && random.chance(0.25)) {
            const name = random.pick(SHARED_TARGET_RELATIONS);

            if (!Object.values(node.morph?.with ?? {}).some((nodes) => nodes.some((n) => n.relation === name))) {
                node.children.push(plainNode(name));
            }
        }

        if (!node.morph && random.chance(0.25)) {
            node.select = ["id", "title", "created_at"];
        }

        return node;
    }

    const target = rel.target!;

    if (random.chance(rel.many ? 0.5 : 0.3)) {
        node.filters = closureFilters(random, ctx, rel, table, 0.4);
    }

    if (rel.many && random.chance(0.55)) {
        node.orders = undeclaredQualified(rel, generateOrders(random, target, rel));
        node.limit = random.chance(0.4) ? random.int(1, 3) : null;
    }

    if (random.chance(0.2)) {
        node.aggregates = generateAggregates(random, ctx, target, 2, true);
    }

    const childCount =
        depth < 3
            ? random.weighted([
                  [0, depth === 1 ? 45 : 70],
                  [1, 40],
                  [2, depth === 1 ? 15 : 5]
              ] as const)
            : 0;

    for (const child of random.sample(RELATIONS[target], childCount)) {
        node.children.push(generateNode(random, ctx, target, child, depth + 1));
    }

    node.childForm = random.weighted([
        ["dotted", 50],
        ["closure", 30],
        ["array", 20]
    ] as const);

    if (random.chance(0.2)) {
        node.select = selectFor(random, target, requiredColumns(rel, node));
        node.selectForm = random.chance(0.5) ? "list" : "closure";
    }

    return node;
}

/**
 * A random tree of loads on a table: one to three of its relations.
 */
function generateTree(random: Random, ctx: GenerateContext, table: TableName, most = 3): LoadNode[] {
    const count = random.weighted([
        [1, 50],
        [2, 35],
        [3, 15]
    ] as const);

    return random.sample(RELATIONS[table], Math.min(count, most)).map((rel) => generateNode(random, ctx, table, rel, 1));
}

/**
 * A random path of relations from a table, one to three long, that existence filters can follow.
 */
function existencePath(random: Random, table: TableName): string[] {
    const length = random.weighted([
        [1, 45],
        [2, 40],
        [3, 15]
    ] as const);
    const path: string[] = [];
    let at: TableName = table;

    for (let i = 0; i < length; i++) {
        const choices = existsRelations(at);

        if (!choices.length) {
            break;
        }

        const rel = random.pick(choices);

        path.push(rel.name);
        at = rel.target!;
    }

    return path;
}

/**
 * The table a path of relations ends at.
 */
export function tableAt(table: TableName, path: readonly string[]): TableName {
    return path.reduce<TableName>((at, name) => relationDef(at, name).target!, table);
}

/**
 * A random existence filter on the root's rows.
 */
function generateExistence(random: Random, ctx: GenerateContext, table: TableName): Existence {
    const path = existencePath(random, table);
    const last = relationDef(tableAt(table, path.slice(0, -1)), path[path.length - 1]!);
    const parentTable = tableAt(table, path.slice(0, -1));
    const form = random.weighted([
        ["whereHas", 30],
        ["has", 20],
        ["whereDoesntHave", 20],
        ["doesntHave", 8],
        ["whereRelation", 14],
        ["withWhereHas", 8]
    ] as const);
    const counted = (form === "whereHas" || form === "has") && random.chance(0.45);
    const op = counted ? random.pick(OPS) : ">=";
    const count = counted ? random.int(0, last.many ? 4 : 1) : 1;
    let filters: Filter[] | null = null;
    let comparison: Existence["compare"] = null;

    if (form === "whereRelation") {
        const spec = specOf(last.target!, last.target === "roles");
        const clashes = last.undeclared;
        const col = random.pick(spec.columns.filter((c) => c.sample !== null && !clashes.includes(c.name)));
        const compareOp = random.pick(col.ranged ? OPS : (["=", "!="] as const));

        comparison = { column: col.name, op: compareOp, value: col.sample!(random, ctx.data), short: compareOp === "=" && random.chance(0.5) };
    } else if (form !== "doesntHave" || random.chance(0.4)) {
        filters = random.chance(form === "has" ? 0.4 : 0.8) ? closureFilters(random, ctx, last, parentTable, 0.3) : null;
    }

    return { form, path, op, count, filters, compare: comparison };
}

/**
 * Random filters on the root's rows: the read generator's conditions and existence filters, each joined with and or
 * or.
 */
function rootFilters(random: Random, ctx: GenerateContext, table: TableName): Filter[] {
    const filters: Filter[] = [];

    if (random.chance(0.4)) {
        filters.push(...termFilters(random, { ...ctx }, table, false));
    }

    if (ctx.exists && existsRelations(table).length && random.chance(0.55)) {
        const count = random.int(1, 2);

        for (let i = 0; i < count; i++) {
            const exists = generateExistence(random, ctx, table);
            // withWhereHas has no or form
            const joiner = exists.form !== "withWhereHas" && filters.length && random.chance(0.3) ? "or" : "and";

            filters.push({ kind: "exists", joiner, exists });
        }
    }

    return filters;
}

/**
 * Root filters that keep some of the table's rows and leave out others: a few tries of rootFilters(), the first that
 * keeps at least two rows and leaves out at least two, worked out by the oracle (a filter that keeps every row, or none,
 * tests little).
 */
function selectiveFilters(random: Random, ctx: GenerateContext, table: TableName): Filter[] {
    const oracle = oracleFor(ctx.data, ctx.dialect);
    const all = items(table, TABLE_DEFS[table].rows(ctx.data));
    let filters: Filter[] = [];

    for (let attempt = 0; attempt < 4; attempt++) {
        filters = rootFilters(random, ctx, table);

        if (!filters.length) {
            return filters;
        }

        const kept = all.filter((item) => filtersTruth(oracle, filters, item) === true).length;

        if (kept >= 2 && kept <= all.length - 2) {
            return filters;
        }
    }

    return filters;
}

/**
 * Some ids of a table's rows: the ones a root query is narrowed to, so the trees stay a size the case can check.
 */
function idFilter(random: Random, ctx: GenerateContext, table: TableName): Filter {
    const rows = TABLE_DEFS[table].rows(ctx.data);
    const size = Math.min(rows.length, random.int(5, 60));

    return {
        kind: "term",
        term: { joiner: "and", condition: { type: "in", column: "id", values: random.sample(rows, size).map(ID), not: false } }
    };
}

/** The tables a root query reads, and how often. */
const ROOTS: readonly (readonly [TableName, number])[] = [
    ["users", 30],
    ["posts", 22],
    ["comments", 14],
    ["videos", 8],
    ["tags", 8],
    ["roles", 6],
    ["countries", 10],
    ["orders", 4]
];

/**
 * A random root read.
 */
function generateRead(random: Random, ctx: GenerateContext, table: TableName, single: boolean, pages: boolean): RootRead {
    const kind = single
        ? random.pick(["first", "find"] as const)
        : random.weighted([
              ["get", 40],
              ["first", 10],
              ["find", 8],
              ["paginate", pages ? 25 : 0],
              ["limit", 17]
          ] as const);

    switch (kind) {
        case "find":
            return { type: "find", id: random.pick(TABLE_DEFS[table].rows(ctx.data).map(ID)) };
        case "paginate":
            return {
                type: "paginate",
                perPage: random.pick([2, 5, 10, 25]),
                page: random.weighted([
                    [1, 50],
                    [2, 30],
                    [random.int(3, 8), 20]
                ] as const)
            };
        case "limit":
            return { type: "limit", limit: random.int(1, 20), offset: random.chance(0.4) ? random.int(1, 20) : null };
        default:
            return { type: kind };
    }
}

/**
 * Whether a read skips rows with an offset.
 */
function offsetRead(read: RootRead | RelatedRead): boolean {
    return (read.type === "limit" && (read.offset ?? 0) > 0) || (read.type === "paginate" && read.page > 1);
}

/**
 * Add withWhereHas filters' paths to a tree: each loads its path, the last relation with the filter's closure.
 */
function withWhereHasNodes(filters: readonly Filter[], tree: LoadNode[]): LoadNode[] {
    const nodes = [...tree];

    for (const filter of filters) {
        if (filter.kind !== "exists" || filter.exists.form !== "withWhereHas") {
            continue;
        }

        const { path, filters: closure } = filter.exists;
        let level = nodes;

        for (const [i, name] of path.entries()) {
            const last = i === path.length - 1;
            let node = level.find((n) => n.relation === name);

            if (!node) {
                node = plainNode(name);
                node.byWithWhereHas = true;
                level.push(node);
            }

            if (last) {
                node.filters = closure;
            }

            level = node.children;
        }
    }

    return nodes;
}

/**
 * Whether a tree loads a relation along a path's first step already (withWhereHas paths must not).
 */
function treeHas(tree: readonly LoadNode[], name: string): boolean {
    return tree.some((node) => node.relation === name);
}

/**
 * One random case.
 */
export function generateCase(random: Random, data: ApplicationData, features: Features, dialect: DialectName): RelationCase {
    const mode = random.weighted([
        ["query", 38],
        ["plain", 16],
        ["load", 26],
        ["related", 20]
    ] as const);
    const root = random.weighted(ROOTS);
    const table = TABLE_DEFS[root];
    const single = mode === "load" && random.chance(0.3);
    // load mode loads onto a collection or a model, not a page
    const read = generateRead(random, { data, features, dialect, exists: true, plain: false }, root, single, mode !== "load");
    const ctx: GenerateContext = {
        data,
        features,
        dialect,
        exists: !(offsetRead(read) && features.has("exists-with-offset")),
        plain: mode === "plain"
    };
    const trashed = table.softDeletes && random.chance(0.2) ? random.pick(["with", "only"] as const) : null;
    const c: RelationCase = {
        mode,
        root,
        trashed,
        filters: [],
        select: null,
        tree: [],
        aggregates: [],
        orders: [],
        read,
        without: null,
        hidden: mode === "plain" && random.chance(0.2),
        load: null,
        related: null
    };

    if (mode === "related") {
        c.read = { type: "find", id: 0 };
        c.trashed = null;
        c.related = generateRelated(random, ctx, root);

        return c;
    }

    c.filters = selectiveFilters(random, ctx, root);

    // a big table read whole is narrowed to some rows, so every tree stays a size the case checks quickly
    if ((root === "comments" || root === "posts" || root === "orders") && read.type === "get" && random.chance(0.7)) {
        c.filters.unshift(idFilter(random, ctx, root));
    }

    c.orders = read.type === "get" && random.chance(0.5) ? [] : generateOrders(random, root, null);

    const tree = generateTree(random, ctx, root);

    if (mode === "load") {
        c.load = generateLoad(random, ctx, root, tree);
        c.tree = c.load.method === "loadMissing" || random.chance(0.3) ? generateTree(random, ctx, root, 2) : [];
    } else {
        c.tree = tree;

        if (random.chance(0.45)) {
            c.aggregates = generateAggregates(random, ctx, root, 2, true);
        }

        const spare = RELATIONS[root].filter((r) => !treeHas(c.tree, r.name));

        if (spare.length && random.chance(0.1)) {
            c.without = random.pick(spare).name;
        }
    }

    // a withWhereHas path loads what the tree doesn't already, and no other withWhereHas loads the same path
    const paths = new Set<string>();

    c.filters = c.filters.filter((f) => {
        if (f.kind !== "exists" || f.exists.form !== "withWhereHas") {
            return true;
        }

        const path = f.exists.path.join(".");
        const keep = !treeHas(c.tree, f.exists.path[0]!) && !paths.has(path);

        paths.add(path);

        return keep;
    });
    c.tree = withWhereHasNodes(c.filters, c.tree);

    // without() drops a relation however it was asked for, so one that withWhereHas loads too filters but isn't loaded
    c.tree = c.tree.filter((node) => node.relation !== c.without);

    if (random.chance(0.12)) {
        const top = c.tree.flatMap((n) => relationDef(root, n.relation).parentKeys);
        const load = c.load?.tree.flatMap((n) => relationDef(root, n.relation).parentKeys) ?? [];
        const morph = c.load?.morph ? ["commentable_type", "commentable_id"] : [];
        const needed = [...new Set(["id", ...top, ...load, ...morph, ...(c.without ? relationDef(root, c.without).parentKeys : [])])];

        c.select = selectFor(random, root, needed);
    }

    return c;
}

/**
 * What load mode does to the models it read: load or loadMissing a tree, the load* aggregates, or loadMorph on the
 * comments' commentable.
 */
function generateLoad(random: Random, ctx: GenerateContext, root: TableName, tree: LoadNode[]): LoadStep {
    const step: LoadStep = { method: null, tree: [], aggregates: [], morph: null };
    const kind = random.weighted([
        ["load", 40],
        ["loadMissing", 25],
        ["aggregates", 25],
        ["morph", root === "comments" ? 120 : 0]
    ] as const);

    if (kind === "load" || kind === "loadMissing") {
        step.method = kind;
        // a load() closure may filter and order, but the load* methods take relation names only
        step.tree = tree;
    }

    if (kind === "aggregates" || random.chance(0.25)) {
        // only loadCount takes an `as` name
        const nodes = generateAggregates(random, ctx, root, 3, false).map((node) => ({ ...node, alias: node.fn === "count" ? node.alias : null }));

        step.aggregates = nodes.filter((node, i) => nodes.findIndex((other) => aggregateAlias(other) === aggregateAlias(node)) === i);
    }

    if (kind === "morph") {
        const method = random.chance(0.6) ? "loadMorph" : "loadMorphCount";
        const map: Partial<Record<"post" | "video", LoadNode[]>> = {};

        for (const [type, table] of [
            ["post", "posts"],
            ["video", "videos"]
        ] as const) {
            if (random.chance(0.75)) {
                const names =
                    method === "loadMorphCount"
                        ? random.sample(["comments", "tags"], random.int(1, 2))
                        : random.sample(
                              RELATIONS[table].map((r) => r.name),
                              random.int(1, 2)
                          );

                map[type] = names.map(plainNode);
            }
        }

        step.morph = { method, map };
    }

    return step;
}

/**
 * A random related() query of one model.
 */
function generateRelated(random: Random, ctx: GenerateContext, root: TableName): RelatedStep {
    const rows = TABLE_DEFS[root].rows(ctx.data);
    const parent = random.pick(rows);
    const rel = random.pick(RELATIONS[root]);
    const read: RelatedRead = rel.many
        ? random.weighted([
              [{ type: "get" }, 30],
              [
                  {
                      type: "paginate",
                      perPage: random.pick([2, 3, 5, 10]),
                      page: random.weighted([
                          [1, 50],
                          [2, 30],
                          [3, 20]
                      ] as const)
                  },
                  25
              ],
              [{ type: "count" }, 15],
              [{ type: "first" }, 10],
              [{ type: "exists" }, 5],
              [{ type: "limit", limit: random.int(1, 5), offset: random.chance(0.5) ? random.int(1, 4) : null }, 15]
          ] as const)
        : random.pick([{ type: "first" }, { type: "get" }] as const);
    const inner: GenerateContext = { ...ctx, exists: !(offsetRead(read) && ctx.features.has("exists-with-offset")) };
    const step: RelatedStep = {
        parentId: ID(parent),
        withTrashed: root === "users" && as<UserRow>(parent).deleted_at !== null,
        relation: rel.name,
        filters: [],
        orders: [],
        tree: [],
        aggregates: [],
        read
    };

    if (rel.kind === "morphTo") {
        return step;
    }

    if (random.chance(0.6)) {
        step.filters = closureFilters(random, inner, rel, root, 0.4) ?? [];
    }

    if (rel.many && read.type !== "count" && read.type !== "exists") {
        step.orders = read.type === "get" && random.chance(0.4) ? [] : undeclaredQualified(rel, generateOrders(random, rel.target!, rel));
    }

    if (read.type !== "count" && read.type !== "exists" && random.chance(0.35)) {
        step.tree = generateTree(random, inner, rel.target!, 2);
    }

    if (read.type !== "count" && read.type !== "exists" && random.chance(0.25)) {
        step.aggregates = generateAggregates(random, inner, rel.target!, 2, true);
    }

    return step;
}

// ------------------------------------------------------------------ the oracle's reading

/** What the oracle needs: the data, the database (its NULL order) and the read generator's context. */
export interface Oracle {
    data: ApplicationData;
    dialect: DialectName;
    context: OracleContext;
}

/**
 * The oracle for a data set on a database.
 */
export function oracleFor(data: ApplicationData, dialect: DialectName): Oracle {
    return { data, dialect, context: { data, dialect, aggregates: new Map() } };
}

/**
 * The truth of a pivot condition for a link.
 */
function pivotTruth(condition: PivotCondition, link: Record<string, unknown>): Truth {
    const value = link[condition.column];

    switch (condition.type) {
        case "compare":
            return compare(instant(value), condition.op, condition.value.getTime());
        case "null":
            return condition.not ? value !== null : value === null;
        case "in": {
            const found = condition.values.includes(value as number);

            return condition.not ? !found : found;
        }
        case "between":
            return and([compare(instant(value), ">=", condition.range[0].getTime()), compare(instant(value), "<=", condition.range[1].getTime())]);
    }
}

/**
 * How a filter joins the ones before it.
 */
function joinerOf(filter: Filter): Joiner {
    return filter.kind === "term" ? filter.term.joiner : filter.joiner;
}

/**
 * The filters with each when(), unless() and tap() step written out where it stands, as inline() writes out terms.
 */
function inlineFilters(filters: readonly Filter[]): Filter[] {
    return filters.flatMap((filter): Filter[] =>
        filter.kind === "term" ? inline([filter.term]).map((term): Filter => ({ kind: "term", term })) : [filter]
    );
}

/**
 * The truth of a list of filters for one item: runs of AND, joined by OR, as SQL reads `a and b or c`.
 */
export function filtersTruth(oracle: Oracle, given: readonly Filter[] | null, item: Item): Truth {
    const filters = inlineFilters(given ?? []);

    if (!filters.length) {
        return true;
    }

    const runs: Filter[][] = [];

    filters.forEach((filter, i) => {
        if (i === 0 || joinerOf(filter) === "or") {
            runs.push([]);
        }

        runs[runs.length - 1]!.push(filter);
    });

    return or(runs.map((run) => and(run.map((filter) => filterTruth(oracle, filter, item)))));
}

/**
 * The truth of one filter for one item.
 */
function filterTruth(oracle: Oracle, filter: Filter, item: Item): Truth {
    switch (filter.kind) {
        case "term":
            return truthOf([{ ...filter.term, joiner: "and" }], specRow(item), specOf(item.table, item.link !== null), oracle.context);
        case "pivot":
            return pivotTruth(filter.pivot, item.link!);
        case "exists":
            return existenceTruth(oracle, filter.exists, item);
    }
}

/**
 * Whether an item passes an existence filter.
 */
function existenceTruth(oracle: Oracle, exists: Existence, item: Item): boolean {
    const filters: Filter[] | null = exists.compare
        ? [
              {
                  kind: "term",
                  term: {
                      joiner: "and",
                      condition: { type: "where", column: exists.compare.column, op: exists.compare.op, value: exists.compare.value, short: false }
                  }
              }
          ]
        : exists.filters;

    if (exists.form === "whereDoesntHave" || exists.form === "doesntHave") {
        return !holds(oracle, item, exists.path, ">=", 1, filters);
    }

    // on a nested path `< 1` means no row along the path, as doesntHave reads it
    if (exists.path.length > 1 && exists.op === "<" && exists.count === 1) {
        return !holds(oracle, item, exists.path, ">=", 1, filters);
    }

    return holds(oracle, item, exists.path, exists.op, exists.count, filters);
}

/**
 * Whether an item has related rows along a path: at each step but the last, at least one related row that has them;
 * at the last, a count of the rows the filters keep that compares to `count`.
 */
function holds(oracle: Oracle, item: Item, path: readonly string[], op: Op, count: number, filters: readonly Filter[] | null): boolean {
    const [name, ...rest] = path;

    if (!rest.length) {
        return compare(relatedItems(oracle, item, name!, filters).length, op, count) === true;
    }

    return relatedItems(oracle, item, name!, null).some((child) => holds(oracle, child, rest, op, count, filters));
}

/**
 * The related items of an item that a relation's query keeps with these filters: a one-of-many's pick first, then the
 * filters.
 */
export function relatedItems(oracle: Oracle, item: Item, name: string, filters: readonly Filter[] | null): Item[] {
    const rel = relationDef(item.table, name);
    let list = rel.items(item, oracle.data);

    if (rel.pick) {
        const picked = rel.pick(list);

        list = picked ? [picked] : [];
    }

    return list.filter((related) => filtersTruth(oracle, filters, related) === true);
}

/**
 * The value an item sorts by for one order key.
 */
function sortValue(table: TableName, key: OrderSpec): (item: Item) => Sortable {
    if (key.pivot) {
        return (item) => instant(item.link?.[key.column] ?? null);
    }

    const col = columnDef(table, key.column);

    return (item) => col.sort!(item.row);
}

/**
 * Items in an order's keys, with this database's NULL order.
 */
export function sortItems(oracle: Oracle, table: TableName, list: readonly Item[], keys: readonly OrderSpec[]): Item[] {
    const sortKeys: SortKey<Item>[] = keys.map((key) => ({ value: sortValue(table, key), direction: key.direction }));

    return sortRows(list, sortKeys, oracle.dialect);
}

/**
 * Whether an order tells every row apart: it ends with the related table's id.
 */
export function totalOrder(keys: readonly OrderSpec[]): boolean {
    return keys.some((key) => key.column === "id" && !key.pivot);
}

/** The related items a node loads onto one parent: a list for a to-many, an item or null for a to-one. */
export type Loaded = { many: true; items: Item[]; keys: OrderSpec[] } | { many: false; item: Item | null };

/**
 * The related items a node loads onto one parent, in the order the relation and the closure give, limited per parent.
 */
export function loadedFor(oracle: Oracle, parent: Item, node: LoadNode): Loaded {
    const rel = relationDef(parent.table, node.relation);

    if (rel.kind === "morphTo") {
        const target = rel.items(parent, oracle.data)[0] ?? null;
        const type = target?.table === "posts" ? "post" : "video";
        const constrain = node.morph?.constrain[type];

        if (target && constrain && truthOf(constrain, target.row, specOf(target.table, false), oracle.context) !== true) {
            return { many: false, item: null };
        }

        return { many: false, item: target };
    }

    const keys = [...rel.order, ...node.orders];
    const sorted = sortItems(oracle, rel.target!, relatedItems(oracle, parent, node.relation, node.filters), keys);
    const limited = node.limit === null ? sorted : sorted.slice(0, node.limit);

    return rel.many ? { many: true, items: limited, keys } : { many: false, item: limited[0] ?? null };
}

/**
 * The value an aggregate should have on an item: a count, whether there are rows, a sum, average, smallest or largest
 * value as the model reads it, or null for no rows.
 */
export function aggregateFor(oracle: Oracle, item: Item, node: AggregateNode): unknown {
    const rel = relationDef(item.table, node.relation);
    const list = relatedItems(oracle, item, node.relation, node.filters);

    if (node.fn === "count") {
        return list.length;
    }

    if (node.fn === "exists") {
        return list.length > 0;
    }

    const name = node.column!;

    // a pivot column
    if (name.includes(".")) {
        const column = name.split(".").pop()!;
        const values = list.map((related) => instant(related.link?.[column] ?? null)).filter((v): v is number => v !== null);

        return values.length ? new Date(node.fn === "min" ? Math.min(...values) : Math.max(...values)) : null;
    }

    const col = columnDef(rel.target!, name);
    const present = list.filter((related) => col.sort!(related.row) !== null);

    if (!present.length) {
        return null;
    }

    if (node.fn === "sum" || node.fn === "avg") {
        const total = present.reduce((sum, related) => sum + (col.sort!(related.row) as number), 0);

        if (node.fn === "avg") {
            return total / present.length / (col.kind === "decimal" ? 100 : 1);
        }

        return col.kind === "decimal" ? centsToText(total) : total;
    }

    const best = present.reduce((chosen, related) => {
        const value = col.sort!(related.row)!;
        const current = col.sort!(chosen.row)!;

        return (node.fn === "min" ? value < current : value > current) ? related : chosen;
    });

    return col.value(best.row);
}

/**
 * The kind of value an aggregate gives: a count's integer, exists' boolean, an average's number, or the column's own.
 */
export function aggregateKind(table: TableName, node: AggregateNode): ValueKind | "avg" {
    if (node.fn === "count") {
        return "int";
    }

    if (node.fn === "exists") {
        return "bool";
    }

    if (node.fn === "avg") {
        return "avg";
    }

    if (node.column!.includes(".")) {
        return "uncast";
    }

    const rel = relationDef(table, node.relation);
    const kind = columnDef(rel.target!, node.column!).kind;

    // a sum of integers is a number, of decimals exact text
    return node.fn === "sum" && kind !== "decimal" ? "int" : kind;
}

/**
 * The root items a case's query reads: every row of its table (soft-deleted ones as asked), the filters applied, in
 * the case's order (by id without one).
 */
export function rootItems(oracle: Oracle, c: RelationCase): Item[] {
    const table = TABLE_DEFS[c.root];
    let list = items(c.root, table.rows(oracle.data));

    if (table.softDeletes) {
        list = list.filter((item) => {
            const deleted = as<UserRow>(item.row).deleted_at !== null;

            return c.trashed === "with" ? true : c.trashed === "only" ? deleted : !deleted;
        });
    }

    list = list.filter((item) => filtersTruth(oracle, c.filters, item) === true);

    return c.orders.length ? sortItems(oracle, c.root, list, c.orders) : [...list].sort((a, b) => ID(a.row) - ID(b.row));
}

/**
 * The tree loaded onto the root models in the end: the root query's, with load mode's load() or loadMissing() tree
 * merged in, and the commentable's per-type loads loadMorph adds.
 */
export function finalTree(c: RelationCase): LoadNode[] {
    if (!c.load) {
        return c.tree;
    }

    let tree =
        c.load.method === "loadMissing" ? mergeMissing(c.tree, c.load.tree) : c.load.method === "load" ? mergeReplaced(c.tree, c.load.tree) : c.tree;

    if (c.load.morph) {
        tree = withMorphLoads(tree, c.load.morph);
    }

    return tree;
}

/**
 * Whether the load step's loadMissing() meets folio's refusal of a load it can't match. loadMissing() keeps a relation
 * the root query loaded already as it was read, and loads what's asked under it onto those models; when the root
 * query's select for that relation (a column list) left out a key the new relation reads, folio refuses the load
 * ("… which the select left out") rather than load nothing, once there is a model to load onto. `roots` are the root
 * models the read returned, as the oracle's items.
 */
export function refusedLoadMissing(oracle: Oracle, c: RelationCase, roots: readonly Item[]): boolean {
    if (c.load?.method !== "loadMissing") {
        return false;
    }

    return refusedUnder(oracle, c.root, c.tree, c.load.tree, roots, c.select);
}

/**
 * refusedLoadMissing() at one level: `parents` the models there, read with `select` (null for every column), `loaded`
 * the relations loaded onto them already and `asked` the ones loadMissing() asks for.
 */
function refusedUnder(
    oracle: Oracle,
    table: TableName,
    loaded: readonly LoadNode[],
    asked: readonly LoadNode[],
    parents: readonly Item[],
    select: readonly string[] | null
): boolean {
    if (!parents.length) {
        return false;
    }

    for (const node of asked) {
        const rel = relationDef(table, node.relation);
        const before = loaded.find((other) => other.relation === node.relation);

        if (!before) {
            if (select && rel.parentKeys.some((key) => !select.includes(key))) {
                return true;
            }

            continue;
        }

        // a closure of a relation loaded already doesn't run, so nothing under it loads (as mergeMissing reads it)
        if (rel.kind === "morphTo" || (node.childForm === "closure" && node.children.length)) {
            continue;
        }

        const models = parents.flatMap((parent) => {
            const found = loadedFor(oracle, parent, before);

            return found.many ? found.items : found.item ? [found.item] : [];
        });

        if (refusedUnder(oracle, rel.target!, before.children, node.children, models, before.select)) {
            return true;
        }
    }

    return false;
}

/**
 * loadMissing's tree: a relation loaded already keeps its load, and what's asked under it loads onto its models when
 * missing there.
 */
function mergeMissing(loaded: readonly LoadNode[], asked: readonly LoadNode[]): LoadNode[] {
    const out = loaded.map((node) => ({ ...node }));

    for (const node of asked) {
        const at = out.findIndex((other) => other.relation === node.relation);

        if (at === -1) {
            out.push(node);
        } else if (node.childForm !== "closure" || !node.children.length) {
            out[at] = { ...out[at]!, children: mergeMissing(out[at]!.children, node.children) };
        }

        // children asked for inside the closure of a relation loaded already don't load: the closure doesn't run
    }

    return out;
}

/**
 * load()'s tree: each relation asked for is loaded again as asked, what was loaded under it before gone with the models
 * it replaces.
 */
function mergeReplaced(loaded: readonly LoadNode[], asked: readonly LoadNode[]): LoadNode[] {
    return [...loaded.filter((node) => !asked.some((other) => other.relation === node.relation)), ...asked];
}

/**
 * The tree with loadMorph's or loadMorphCount's per-type loads on the commentable (loaded first when it isn't).
 */
function withMorphLoads(tree: readonly LoadNode[], morph: NonNullable<LoadStep["morph"]>): LoadNode[] {
    const out = tree.map((node) => ({ ...node }));
    let at = out.findIndex((node) => node.relation === "commentable");

    if (at === -1) {
        out.push(plainNode("commentable"));
        at = out.length - 1;
    }

    const node = out[at]!;
    const loads: MorphLoad = {
        with: { ...(node.morph?.with ?? {}) },
        counts: { ...(node.morph?.counts ?? {}) },
        constrain: { ...(node.morph?.constrain ?? {}) }
    };

    for (const [type, nodes] of Object.entries(morph.map) as ["post" | "video", LoadNode[]][]) {
        if (morph.method === "loadMorphCount") {
            loads.counts[type] = [...new Set([...(loads.counts[type] ?? []), ...nodes.map((n) => n.relation)])];
        } else {
            const kept = (loads.with[type] ?? []).filter((n) => !nodes.some((other) => other.relation === n.relation));

            loads.with[type] = [...kept, ...nodes];
        }
    }

    out[at] = { ...node, morph: loads };

    return out;
}

// ------------------------------------------------------------------ the folio calls

/**
 * The method name for a filter joined with `or`: whereHas becomes orWhereHas.
 */
function method(joiner: Joiner, name: string): string {
    return joiner === "or" ? `or${name.charAt(0).toUpperCase()}${name.slice(1)}` : name;
}

/**
 * Add filters to a query, each with the method an application would call.
 */
export function applyFilters(q: AnyQuery, filters: readonly Filter[] | null): void {
    for (const filter of filters ?? []) {
        switch (filter.kind) {
            case "term":
                applyTerms(q, [filter.term]);
                break;
            case "pivot":
                applyPivot(q, filter.joiner, filter.pivot);
                break;
            case "exists":
                applyExistence(q, filter.joiner, filter.exists);
                break;
        }
    }
}

/**
 * Add a pivot condition.
 */
function applyPivot(q: AnyQuery, joiner: Joiner, condition: PivotCondition): void {
    switch (condition.type) {
        case "compare":
            q[method(joiner, "wherePivot")](condition.column, condition.op, condition.value);
            break;
        case "null":
            q[condition.not ? "wherePivotNotNull" : "wherePivotNull"](condition.column);
            break;
        case "in":
            q[condition.not ? "wherePivotNotIn" : "wherePivotIn"](condition.column, condition.values);
            break;
        case "between":
            q.wherePivotBetween(condition.column, condition.range);
            break;
    }
}

/**
 * Add an existence filter, in the form the case names.
 */
function applyExistence(q: AnyQuery, joiner: Joiner, exists: Existence): void {
    const path = exists.path.join(".");
    const closure = exists.filters === null ? undefined : (sub: AnyQuery) => applyFilters(sub, exists.filters);
    const counted = !(exists.op === ">=" && exists.count === 1);

    switch (exists.form) {
        case "whereHas":
            if (counted) {
                q[method(joiner, "whereHas")](path, closure, exists.op, exists.count);
            } else if (closure) {
                q[method(joiner, "whereHas")](path, closure);
            } else {
                q[method(joiner, "whereHas")](path);
            }

            break;
        case "has":
            // orHas takes no closure: with one, the or form is orWhereHas
            if (joiner === "or" && closure) {
                q.orWhereHas(path, closure, exists.op, exists.count);
            } else if (joiner === "or") {
                q.orHas(path, exists.op, exists.count);
            } else if (closure) {
                q.has(path, exists.op, exists.count, closure);
            } else if (counted) {
                q.has(path, exists.op, exists.count);
            } else {
                q.has(path);
            }

            break;
        case "whereDoesntHave":
            if (closure) {
                q[method(joiner, "whereDoesntHave")](path, closure);
            } else {
                q[method(joiner, "whereDoesntHave")](path);
            }

            break;
        case "doesntHave":
            // orDoesntHave takes no closure: with one, the or form is orWhereDoesntHave
            if (joiner === "or" && closure) {
                q.orWhereDoesntHave(path, closure);
            } else if (joiner === "or") {
                q.orDoesntHave(path);
            } else if (closure) {
                q.doesntHave(path, closure);
            } else {
                q.doesntHave(path);
            }

            break;
        case "whereRelation": {
            const { column, op, value, short } = exists.compare!;

            if (short) {
                q[method(joiner, "whereRelation")](path, column, value);
            } else {
                q[method(joiner, "whereRelation")](path, column, op, value);
            }

            break;
        }
        case "withWhereHas":
            if (closure) {
                q.withWhereHas(path, closure);
            } else {
                q.withWhereHas(path);
            }

            break;
    }
}

/**
 * A column as a query on a relation names it: qualified with the related table when the query joins another one.
 */
function qualified(rel: RelationDef | null, table: TableName, column: string): string {
    return rel?.joined ? `${table}.${column}` : column;
}

/**
 * Add an order's keys to a query.
 */
export function applyOrders(q: AnyQuery, keys: readonly OrderSpec[]): void {
    for (const key of keys) {
        const column = key.table === null ? key.column : `${key.table}.${key.column}`;

        if (key.pivot) {
            q.orderByPivot(key.column, key.direction);
        } else if (key.form === "orderByDesc") {
            q.orderByDesc(column);
        } else if (key.form === "latest" || key.form === "oldest") {
            q[key.form](column);
        } else {
            q.orderBy(column, key.direction);
        }
    }
}

/**
 * Add aggregates to a query: withCount, withExists, withSum, withAvg, withMin, withMax or withAggregate, with an `as`
 * name and a closure when the node has them.
 */
export function applyAggregates(q: AnyQuery, nodes: readonly AggregateNode[]): void {
    for (const node of nodes) {
        const name = node.alias === null ? node.relation : `${node.relation} as ${node.alias}`;
        const filters = node.filters;
        const arg = filters === null ? name : { [name]: (sub: AnyQuery) => applyFilters(sub, filters) };

        if (node.fn === "count") {
            q.withCount(arg);
        } else if (node.fn === "exists") {
            q.withExists(name);
        } else if (node.generic) {
            q.withAggregate(node.relation, node.column, node.fn);
        } else {
            q[`with${node.fn.charAt(0).toUpperCase()}${node.fn.slice(1)}`](arg, node.column);
        }
    }
}

/**
 * Whether a node needs a closure: anything but a relation name and a column list.
 */
function needsClosure(node: LoadNode): boolean {
    return (
        node.filters !== null ||
        node.orders.length > 0 ||
        node.limit !== null ||
        (node.select !== null && node.selectForm === "closure") ||
        node.aggregates.length > 0 ||
        node.morph !== null ||
        (node.children.length > 0 && node.childForm === "closure")
    );
}

/**
 * Whether a node's columns are written as a column list after its name: only when it isn't written with a closure,
 * which selects them itself.
 */
function listsColumns(node: LoadNode): boolean {
    return node.select !== null && node.selectForm === "list" && !needsClosure(node);
}

/**
 * A node's closure: its select, filters, aggregates, nested loads, order and limit; for a morphTo, its morphWith,
 * morphWithCount and constrain.
 */
function closureOf(table: TableName, node: LoadNode): (q: AnyQuery) => void {
    const rel = relationDef(table, node.relation);

    if (rel.kind === "morphTo") {
        return (morph: AnyQuery) => {
            const loads = node.morph!;

            if (Object.keys(loads.with).length) {
                morph.morphWith(Object.fromEntries(Object.entries(loads.with).map(([type, nodes]) => [type, nodes.flatMap((n) => pathsOf(n, ""))])));
            }

            if (Object.keys(loads.counts).length) {
                morph.morphWithCount(loads.counts);
            }

            if (Object.keys(loads.constrain).length) {
                morph.constrain(
                    Object.fromEntries(Object.entries(loads.constrain).map(([type, terms]) => [type, (q: AnyQuery) => applyTerms(q, terms)]))
                );
            }
        };
    }

    return (q: AnyQuery) => {
        if (node.select !== null) {
            q.select(...node.select.map((column) => qualified(rel, rel.target!, column)));
        }

        applyFilters(q, node.filters);
        applyAggregates(q, node.aggregates);

        if (node.children.length && node.childForm === "closure") {
            q.with(...withArgs(rel.target!, node.children));
        }

        applyOrders(q, node.orders);

        if (node.limit !== null) {
            q.limit(node.limit);
        }
    };
}

/**
 * A node and what's under it as dotted path strings, for morphWith (no closures there).
 */
function pathsOf(node: LoadNode, prefix: string): string[] {
    const path = `${prefix}${node.relation}`;
    const own = node.select ? `${path}:${node.select.join(",")}` : path;

    return [own, ...node.children.flatMap((child) => pathsOf(child, `${path}.`))];
}

/**
 * The with() arguments of one node under a prefix: a path, a path with columns, `{ path: closure }` or a nested list,
 * and its children's.
 */
function specsOf(table: TableName, node: LoadNode, prefix: string): unknown[] {
    const path = `${prefix}${node.relation}`;
    const columns = listsColumns(node) ? `:${node.select!.join(",")}` : "";
    const rel = relationDef(table, node.relation);
    const childTable = rel.target;
    const specs: unknown[] = [];

    if (needsClosure(node)) {
        specs.push({ [path]: closureOf(table, node) });
    } else if (node.children.length && node.childForm === "array" && childTable !== null) {
        specs.push({ [`${path}${columns}`]: node.children.flatMap((child) => specsOf(childTable, child, "")) });

        return specs;
    } else {
        specs.push(`${path}${columns}`);
    }

    if (node.childForm !== "closure" || !needsClosure(node)) {
        for (const child of node.children) {
            // a path on through a morphTo goes to a relation both of its targets have: the posts' relation stands for it
            specs.push(...specsOf(childTable ?? "posts", child, `${path}.`));
        }
    }

    return specs;
}

/**
 * The with() (or load()) arguments of a tree: each node's specs, and the children of a node withWhereHas loads.
 */
export function withArgs(table: TableName, nodes: readonly LoadNode[]): unknown[] {
    const args: unknown[] = [];

    for (const node of nodes) {
        if (node.byWithWhereHas) {
            const target = relationDef(table, node.relation).target ?? "posts";

            for (const child of node.children.filter((n) => !n.byWithWhereHas)) {
                args.push(...specsOf(target, child, `${node.relation}.`));
            }

            continue;
        }

        args.push(...specsOf(table, node, ""));
    }

    return args;
}

/**
 * The with() call for a tree: a single path with its closure, `with("posts", (q) => …)`, as the two-argument form;
 * anything else as a list.
 */
function applyWith(q: AnyQuery, table: TableName, tree: readonly LoadNode[]): void {
    const args = withArgs(table, tree);

    if (!args.length) {
        return;
    }

    const only = args[0];

    if (args.length === 1 && only && typeof only === "object" && !Array.isArray(only)) {
        const entries = Object.entries(only);

        if (entries.length === 1 && typeof entries[0]![1] === "function") {
            q.with(entries[0]![0], entries[0]![1]);

            return;
        }
    }

    q.with(...args);
}

/**
 * Build the root query of a case on a starting query, in the order an application would write it: the trash switch,
 * the select, the filters, the loads, the aggregates and the order.
 */
export function applyRoot(q: AnyQuery, c: RelationCase): AnyQuery {
    if (c.trashed) {
        q[c.trashed === "with" ? "withTrashed" : "onlyTrashed"]();
    }

    if (c.select) {
        q.select(...c.select);
    }

    applyFilters(q, c.filters);
    applyWith(q, c.root, c.tree);

    if (c.without) {
        q.with(c.without);
        q.without(c.without);
    }

    applyAggregates(q, c.aggregates);
    applyOrders(q, c.orders);

    if (c.mode === "plain") {
        if (c.hidden) {
            q.plain({ hidden: true });
        } else {
            q.plain();
        }
    }

    return q;
}

/**
 * The root query of a case, read nothing yet.
 */
export function rootQuery(c: RelationCase): AnyQuery {
    return applyRoot(TABLE_DEFS[c.root].model.query(), c);
}

/**
 * Run the root read on a query.
 */
export async function runRead(q: AnyQuery, read: RootRead): Promise<unknown> {
    switch (read.type) {
        case "get":
            return q.get();
        case "first":
            return q.first();
        case "find":
            return q.find(read.id);
        case "paginate":
            return q.paginate(read.perPage, read.page);
        case "limit":
            if (read.offset !== null) {
                q.offset(read.offset);
            }

            return q.limit(read.limit).get();
    }
}

/**
 * Run load mode's step on the models (a collection, or one model).
 */
export async function runLoad(target: AnyQuery, c: RelationCase): Promise<void> {
    const step = c.load!;

    if (step.method) {
        await target[step.method](...withArgs(c.root, step.tree));
    }

    for (const node of step.aggregates) {
        if (node.fn === "count") {
            await target.loadCount(node.alias === null ? node.relation : `${node.relation} as ${node.alias}`);
        } else if (node.fn === "exists") {
            await target.loadExists(node.relation);
        } else {
            await target[`load${node.fn.charAt(0).toUpperCase()}${node.fn.slice(1)}`](node.relation, node.column);
        }
    }

    if (step.morph) {
        await target[step.morph.method]("commentable", morphMap(step.morph));
    }
}

/**
 * loadMorph's map: each type's relation paths.
 */
function morphMap(morph: NonNullable<LoadStep["morph"]>): Record<string, string[]> {
    return Object.fromEntries(Object.entries(morph.map).map(([type, nodes]) => [type, nodes.flatMap((n) => pathsOf(n, ""))]));
}

/**
 * A related() query on a parent model: the filters, loads, aggregates and order of the case's step.
 */
export function applyRelated(q: AnyQuery, c: RelationCase): AnyQuery {
    const step = c.related!;
    const rel = relationDef(c.root, step.relation);

    applyFilters(q, step.filters);

    if (rel.target !== null) {
        applyWith(q, rel.target, step.tree);
    }

    applyAggregates(q, step.aggregates);
    applyOrders(q, step.orders);

    return q;
}

/**
 * Run a related() query's read.
 */
export async function runRelatedRead(q: AnyQuery, read: RelatedRead): Promise<unknown> {
    switch (read.type) {
        case "get":
            return q.get();
        case "first":
            return q.first();
        case "count":
            return q.count();
        case "exists":
            return q.exists();
        case "paginate":
            return q.paginate(read.perPage, read.page);
        case "limit":
            if (read.offset !== null) {
                q.offset(read.offset);
            }

            return q.limit(read.limit).get();
    }
}

// ------------------------------------------------------------------ writing a case down

/**
 * A chain of calls a function makes on a query, written down.
 */
function chain(build: (q: AnyQuery) => unknown): string {
    const out = printer();

    build(out.query);

    return out.text();
}

/**
 * A root read as code.
 */
function writtenRead(read: RootRead | RelatedRead): string {
    switch (read.type) {
        case "find":
            return `.find(${read.id})`;
        case "paginate":
            return `.paginate(${read.perPage}, ${read.page})`;
        case "limit":
            return `${read.offset === null ? "" : `.offset(${read.offset})`}.limit(${read.limit}).get()`;
        default:
            return `.${read.type}()`;
    }
}

/**
 * The model class name of a table.
 */
function className(table: TableName): string {
    return (TABLE_DEFS[table].model as { name: string }).name;
}

/**
 * A case as the folio code it runs.
 */
export function writtenCase(c: RelationCase): string {
    const model = className(c.root);

    if (c.mode === "related") {
        const step = c.related!;
        const parent = `const parent = await ${model}.query()${step.withTrashed ? ".withTrashed()" : ""}.findOrFail(${step.parentId});`;

        return `${parent}\nawait parent.related(${JSON.stringify(step.relation)})${chain((q) => applyRelated(q, c))}${writtenRead(step.read)};`;
    }

    const query = `${model}.query()${chain((q) => applyRoot(q, c))}${writtenRead(c.read)}`;

    if (c.mode !== "load") {
        return `await ${query};`;
    }

    const name = c.read.type === "first" || c.read.type === "find" ? "model" : "models";
    const steps = chain((q) => {
        const step = c.load!;

        if (step.method) {
            q[step.method](...withArgs(c.root, step.tree));
        }

        for (const node of step.aggregates) {
            if (node.fn === "count") {
                q.loadCount(node.alias === null ? node.relation : `${node.relation} as ${node.alias}`);
            } else if (node.fn === "exists") {
                q.loadExists(node.relation);
            } else {
                q[`load${node.fn.charAt(0).toUpperCase()}${node.fn.slice(1)}`](node.relation, node.column);
            }
        }

        if (step.morph) {
            q[step.morph.method]("commentable", morphMap(step.morph));
        }
    })
        .split(/(?=\.load)/)
        .map((call) => `await ${name}${call};`)
        .join("\n");

    return `const ${name} = await ${query};\n${steps}`;
}
