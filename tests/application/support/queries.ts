import type { DialectName } from "folio-orm";
import { Post, User } from "#tests/support/models";
import {
    centsToText,
    COUNTRIES,
    EXPIRY_LINE,
    NAMES,
    Random,
    ROLE_NAMES,
    STATUSES,
    TAG_NAMES,
    textToCents,
    THEMES,
    WORDS,
    type ApplicationData,
    type CommentRow,
    type CountryRow,
    type OrderRow,
    type PostRow,
    type TagRow,
    type UserRole,
    type UserRow
} from "#tests/application/support/data";
import {
    and,
    compare,
    datePart,
    instant,
    like,
    not,
    or,
    sortRows,
    utcDay,
    type Direction,
    type Op,
    type Sortable,
    type SortKey,
    type Truth
} from "#tests/application/support/oracle";

/*
 * Random query trees over the application data set, and the two readings of each tree: the folio query it builds, and
 * the answer the oracle works out for it from the in-memory rows. A tree holds conditions (where, whereIn, whereNull,
 * whereBetween, whereLike, the date parts, a JSON path, groups, whereNot, the relation filters, scopes, when(), unless()
 * and tap() steps, conditions on a
 * counted alias), counts and sums of relations, eager loads, an order, and one read: the rows, a page, a walk through
 * every cursor page, or an aggregate.
 */

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- a generated query calls methods and names columns picked at run time
export type AnyQuery = any;

/** How a column's values compare: as integers, exact decimals, text, days, instants, booleans, or a JSON document. */
export type Kind = "int" | "decimal" | "text" | "date" | "datetime" | "bool" | "json";

/** The tables a tree reaches. */
export type TableName = "users" | "posts" | "comments" | "roles" | "orders" | "countries" | "tags";

/** One column a tree may name. */
export interface Column {
    /** The column as the query names it. */
    name: string;
    kind: Kind;
    nullable: boolean;
    /** The row's value as the oracle compares and sorts it: numbers, cents, text, YYYY-MM-DD, instants or 0 and 1. */
    read: (row: object) => Sortable;
    /** A value to compare the column with, as a query passes it; null when the column is only checked for NULL. */
    sample: ((random: Random, data: ApplicationData) => unknown) | null;
    /** Compared with <, <=, > and >= and ranges, not only = and !=. */
    ranged: boolean;
    /** May order results. */
    sortable: boolean;
    /** Texts LIKE patterns are drawn from, for a column whereLike searches. */
    texts: ((data: ApplicationData) => string[]) | null;
    /** Instants a date part is drawn from, for a date or time column. */
    when: ((random: Random, data: ApplicationData) => Date) | null;
    /** Summed and averaged (numbers), or only read for its smallest and largest value. */
    aggregate: "number" | "extreme" | null;
    /** The value the model gives for the column (pluck, value, min and max), when the tree reads it. */
    model: ((row: object) => unknown) | null;
    /** A time column the model doesn't cast: some databases give it as text, so it's compared as an instant. */
    uncast: boolean;
}

/** A relation a tree may filter, count or load by. */
export interface RelationSpec {
    name: string;
    table: TableName;
    /** The related rows of one parent row, soft-deleted ones included. */
    rows: (parent: object, data: ApplicationData) => object[];
    /** Whether the related model soft deletes (its trashed rows are left out unless asked for). */
    softDeletes: boolean;
    /** Whether it's a to-many relation, which withCount counts. */
    many: boolean;
}

/** A local scope of a model's query. */
export interface ScopeSpec {
    name: string;
    args: (random: Random, data: ApplicationData) => unknown[];
    truth: (row: object, args: readonly unknown[]) => boolean;
}

/** One table: its columns, relations and scopes. */
export interface TableSpec {
    name: TableName;
    columns: Column[];
    relations: RelationSpec[];
    scopes: ScopeSpec[];
    softDeletes: boolean;
    /** Every row, soft-deleted ones included, for a table a tree reads from directly. */
    rows: (data: ApplicationData) => object[];
}

/** How a condition joins the ones before it. */
export type Joiner = "and" | "or";

/** The relation filters: whereHas, has, whereDoesntHave and doesntHave. */
export type HasForm = "whereHas" | "has" | "whereDoesntHave" | "doesntHave";

/** Soft-deleted rows asked for: with the others, or only them. */
export type Trashed = "with" | "only";

/** One condition of a tree. */
export type Condition =
    | { type: "where"; column: string; op: Op; value: unknown; short: boolean }
    | { type: "null"; column: string; not: boolean; asWhere: boolean }
    | { type: "in"; column: string; values: unknown[]; not: boolean }
    | { type: "between"; column: string; range: [unknown, unknown]; not: boolean }
    | { type: "like"; column: string; pattern: string; not: boolean; caseSensitive: boolean }
    | { type: "datePart"; part: "date" | "year" | "month"; column: string; op: Op; value: unknown; short: boolean }
    | { type: "json"; path: "theme" | "notifications"; op: "=" | "!="; value: string | boolean | null }
    | { type: "group"; not: boolean; terms: Term[] }
    | { type: "has"; form: HasForm; relation: string; op: Op; count: number; terms: Term[] | null; trashed: Trashed | null }
    | { type: "relation"; relation: string; column: string; op: Op; value: unknown; short: boolean }
    | { type: "scope"; name: string; args: unknown[] }
    | { type: "when"; unless: boolean; value: unknown; asFunction: boolean; terms: Term[]; otherwise: Term[] | null }
    | { type: "tap"; terms: Term[] }
    | { type: "aggregate"; alias: string; op: Op; value: number };

/** A condition and how it joins the ones before it. */
export interface Term {
    joiner: Joiner;
    condition: Condition;
}

/** A count or a sum of a relation, added to each row. */
export type Aggregate =
    | { type: "count"; relation: string; alias: string | null; terms: Term[] | null }
    | { type: "sum"; relation: string; column: string; terms: Term[] | null };

/** One key of an order, and the method that adds it. */
export interface OrderKey {
    column: string;
    direction: Direction;
    form: "orderBy" | "orderByDesc" | "latest" | "oldest";
    /** latest() or oldest() with no column (created_at), or orderBy() with no direction (ascending). */
    bare: boolean;
}

/** A relation loaded onto each row, with its constraint. */
export interface Eager {
    relation: string;
    terms: Term[] | null;
    orders: OrderKey[];
    limit: number | null;
}

/** What the case reads. */
export type Read =
    | { type: "get" }
    | { type: "limit"; limit: number; offset: number | null }
    | { type: "forPage"; page: number; perPage: number }
    | { type: "paginate"; page: number; perPage: number }
    | { type: "simplePaginate"; page: number; perPage: number }
    | { type: "cursor"; perPage: number; backwards: boolean }
    | { type: "count" }
    | { type: "exists" }
    | { type: "aggregate"; fn: "sum" | "avg" | "min" | "max"; column: string }
    | { type: "pluck"; column: string }
    | { type: "first" }
    | { type: "value"; column: string };

/** One generated case: a whole query and what it reads. */
export interface QueryCase {
    root: "users" | "posts";
    /** withTrashed() or onlyTrashed(), at the start of the chain or at its end. */
    trashed: { mode: Trashed; at: "start" | "end" } | null;
    /** Whether the counts and sums come before the conditions in the chain. */
    aggregatesFirst: boolean;
    aggregates: Aggregate[];
    eager: Eager[];
    terms: Term[];
    orders: OrderKey[];
    read: Read;
}

/** Which features a run leaves out, by name: a feature known to fail stays out of the default run. */
export type Features = ReadonlySet<string>;

// ------------------------------------------------------------------ tables

/**
 * A row read as a user.
 */
function user(row: object): UserRow {
    return row as UserRow;
}

/**
 * A row read as a post.
 */
function post(row: object): PostRow {
    return row as PostRow;
}

/**
 * A row read as a comment.
 */
function comment(row: object): CommentRow {
    return row as CommentRow;
}

/**
 * A row read as a user's role and its link.
 */
function role(row: object): UserRole {
    return row as UserRole;
}

/**
 * A row read as an order.
 */
function order(row: object): OrderRow {
    return row as OrderRow;
}

/**
 * A row read as a country.
 */
function country(row: object): CountryRow {
    return row as CountryRow;
}

/**
 * A row read as a tag.
 */
function tag(row: object): TagRow {
    return row as TagRow;
}

/** Instants around the data set's own: a little before its first and after its last. */
const EARLY = new Date("2022-10-01T00:00:00.000Z");
const LATE = new Date("2026-03-01T00:00:00.000Z");

/**
 * A column with the settings most columns have; `options` changes them.
 */
function column(
    name: string,
    kind: Kind,
    read: (row: object) => Sortable,
    sample: ((random: Random, data: ApplicationData) => unknown) | null,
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

/**
 * An instant as the oracle compares it, or null.
 */
function stamp(value: Date | null): number | null {
    return value === null ? null : value.getTime();
}

/**
 * A time to compare a time column with: often one of its own values (so equality finds rows), otherwise any second
 * around the data set's; now and then as the text folio writes times in, "YYYY-MM-DD HH:MM:SS".
 */
function timeSample(values: (data: ApplicationData) => Date[], from = EARLY, to = LATE) {
    return (random: Random, data: ApplicationData): unknown => {
        const own = values(data);
        const when = own.length && random.chance(0.3) ? random.pick(own) : random.instant(from, to);

        return random.chance(0.1) ? when.toISOString().slice(0, 19).replace("T", " ") : when;
    };
}

/**
 * An instant for a date part: one of the column's own, or any second in the range.
 */
function whenSample(values: (data: ApplicationData) => Date[], from: Date, to: Date) {
    return (random: Random, data: ApplicationData): Date => {
        const own = values(data);

        return own.length && random.chance(0.4) ? random.pick(own) : random.instant(from, to);
    };
}

/**
 * The values of a time column, without its NULLs.
 */
function present(rows: readonly object[], read: (row: object) => Date | null): Date[] {
    return rows.map(read).filter((value): value is Date => value !== null);
}

/**
 * An id to compare with: usually one a row has, sometimes one past every row.
 */
function idSample(rows: (data: ApplicationData) => readonly { id: number }[]) {
    return (random: Random, data: ApplicationData): number => {
        const list = rows(data);

        return random.chance(0.85) ? random.pick(list).id : random.int(0, list.length + 10);
    };
}

/**
 * A decimal to compare with: one a row has, other text with two places, or a number.
 */
function decimalSample(values: (data: ApplicationData) => string[], low: number, high: number) {
    return (random: Random, data: ApplicationData): unknown => {
        const choice = random.weighted([
            ["own", 40],
            ["text", 40],
            ["number", 20]
        ] as const);

        if (choice === "own") {
            return random.pick(values(data));
        }

        const cents = random.int(low, high);

        return choice === "text" ? centsToText(cents) : cents / 100;
    };
}

const BORN_FROM = new Date("1948-01-01T00:00:00.000Z");
const BORN_TO = new Date("2010-12-31T00:00:00.000Z");

const USERS: TableSpec = {
    name: "users",
    softDeletes: true,
    rows: (data) => data.users,
    columns: [
        column(
            "id",
            "int",
            (row) => user(row).id,
            idSample((data) => data.users),
            { sortable: true, aggregate: "number", model: (row) => user(row).id }
        ),
        column(
            "name",
            "text",
            (row) => user(row).name,
            (random) => (random.chance(0.9) ? random.pick(NAMES) : "Zack"),
            {
                ranged: true,
                sortable: true,
                texts: () => [...NAMES],
                model: (row) => user(row).name
            }
        ),
        column(
            "email",
            "text",
            (row) => user(row).email,
            (random, data) => random.pick(data.users).email,
            { model: (row) => user(row).email }
        ),
        column(
            "country_id",
            "int",
            (row) => user(row).country_id,
            (random, data) => (random.chance(0.9) ? random.pick(data.countries).id : 999),
            { nullable: true, sortable: true, model: (row) => user(row).country_id }
        ),
        column(
            "is_admin",
            "bool",
            (row) => (user(row).is_admin ? 1 : 0),
            (random) => random.chance(0.5),
            {
                sortable: true,
                model: (row) => user(row).is_admin
            }
        ),
        column(
            "votes",
            "int",
            (row) => user(row).votes,
            (random) => random.int(-1, 101),
            {
                sortable: true,
                aggregate: "number",
                model: (row) => user(row).votes
            }
        ),
        column(
            "balance",
            "decimal",
            (row) => textToCents(user(row).balance),
            decimalSample((data) => data.users.map((row) => row.balance), -20_000, 500_000),
            { sortable: true, aggregate: "number", model: (row) => user(row).balance }
        ),
        column(
            "status",
            "text",
            (row) => user(row).status,
            (random) => (random.chance(0.9) ? random.pick(STATUSES) : "pending"),
            {
                ranged: true,
                sortable: true,
                model: (row) => user(row).status
            }
        ),
        column(
            "born_on",
            "date",
            (row) => (user(row).born_on === null ? null : utcDay(user(row).born_on!)),
            (random, data) => {
                const own = present(data.users, (row) => user(row).born_on);
                const day = random.chance(0.3) ? random.pick(own) : random.instant(BORN_FROM, BORN_TO);

                // a Date at any time of its day, or the day as text
                return random.chance(0.5) ? utcDay(day) : new Date(day.getTime() + random.int(0, 86_399) * 1000);
            },
            {
                nullable: true,
                sortable: true,
                aggregate: "extreme",
                when: whenSample((data) => present(data.users, (row) => user(row).born_on), BORN_FROM, BORN_TO),
                model: (row) => user(row).born_on
            }
        ),
        column(
            "created_at",
            "datetime",
            (row) => user(row).created_at.getTime(),
            timeSample((data) => data.users.map((row) => row.created_at)),
            {
                sortable: true,
                aggregate: "extreme",
                when: whenSample((data) => data.users.map((row) => row.created_at), EARLY, LATE),
                model: (row) => user(row).created_at
            }
        ),
        column("settings", "json", (row) => (user(row).settings === null ? null : JSON.stringify(user(row).settings)), null, {
            nullable: true,
            model: (row) => user(row).settings
        })
    ],
    relations: [
        { name: "posts", table: "posts", many: true, softDeletes: false, rows: (row, data) => data.postsOf(user(row).id) },
        { name: "comments", table: "comments", many: true, softDeletes: false, rows: (row, data) => data.commentsBy(user(row).id) },
        { name: "roles", table: "roles", many: true, softDeletes: false, rows: (row, data) => data.rolesOf(user(row).id) },
        { name: "orders", table: "orders", many: true, softDeletes: false, rows: (row, data) => data.ordersOf(user(row).id) },
        {
            name: "country",
            table: "countries",
            many: false,
            softDeletes: false,
            rows: (row, data) => (user(row).country_id === null ? [] : [data.country(user(row).country_id!)])
        }
    ],
    scopes: [
        { name: "active", args: () => [], truth: (row) => user(row).status === "active" },
        { name: "withVotes", args: (random) => [random.int(0, 100)], truth: (row, args) => user(row).votes >= (args[0] as number) }
    ]
};

const POSTS: TableSpec = {
    name: "posts",
    softDeletes: false,
    rows: (data) => data.posts,
    columns: [
        column(
            "id",
            "int",
            (row) => post(row).id,
            idSample((data) => data.posts),
            { sortable: true, aggregate: "number", model: (row) => post(row).id }
        ),
        column(
            "user_id",
            "int",
            (row) => post(row).user_id,
            idSample((data) => data.users),
            { sortable: true, model: (row) => post(row).user_id }
        ),
        column(
            "title",
            "text",
            (row) => post(row).title,
            (random, data) => random.pick(data.posts).title,
            {
                texts: (data) => data.posts.map((row) => row.title),
                model: (row) => post(row).title
            }
        ),
        column("body", "text", (row) => post(row).body, null, {
            nullable: true,
            texts: (data) => data.posts.map((row) => row.body).filter((body): body is string => body !== null),
            model: (row) => post(row).body
        }),
        column(
            "published_at",
            "datetime",
            (row) => stamp(post(row).published_at),
            timeSample((data) => present(data.posts, (row) => post(row).published_at)),
            {
                nullable: true,
                sortable: true,
                aggregate: "extreme",
                when: whenSample((data) => present(data.posts, (row) => post(row).published_at), EARLY, LATE),
                model: (row) => post(row).published_at,
                uncast: true
            }
        ),
        column(
            "votes",
            "int",
            (row) => post(row).votes,
            (random) => random.int(-1, 51),
            {
                sortable: true,
                aggregate: "number",
                model: (row) => post(row).votes
            }
        ),
        column(
            "created_at",
            "datetime",
            (row) => post(row).created_at.getTime(),
            timeSample((data) => data.posts.map((row) => row.created_at)),
            {
                sortable: true,
                aggregate: "extreme",
                when: whenSample((data) => data.posts.map((row) => row.created_at), EARLY, LATE),
                model: (row) => post(row).created_at
            }
        )
    ],
    relations: [
        { name: "author", table: "users", many: false, softDeletes: true, rows: (row, data) => [data.user(post(row).user_id)] },
        { name: "comments", table: "comments", many: true, softDeletes: false, rows: (row, data) => data.commentsOn("post", post(row).id) },
        { name: "tags", table: "tags", many: true, softDeletes: false, rows: (row, data) => data.tagsOf("post", post(row).id) }
    ],
    scopes: [
        { name: "published", args: () => [], truth: (row) => post(row).published_at !== null },
        {
            name: "titled",
            args: (random, data) => [random.pick(data.posts).title],
            truth: (row, args) => post(row).title === args[0]
        }
    ]
};

const COMMENTS: TableSpec = {
    name: "comments",
    softDeletes: false,
    rows: (data) => data.comments,
    columns: [
        column(
            "id",
            "int",
            (row) => comment(row).id,
            idSample((data) => data.comments)
        ),
        column(
            "user_id",
            "int",
            (row) => comment(row).user_id,
            idSample((data) => data.users),
            { nullable: true }
        ),
        column(
            "commentable_type",
            "text",
            (row) => comment(row).commentable_type,
            (random) => random.pick(["post", "video"])
        ),
        column(
            "body",
            "text",
            (row) => comment(row).body,
            (random, data) => random.pick(data.comments).body,
            {
                texts: (data) => data.comments.map((row) => row.body)
            }
        ),
        column(
            "created_at",
            "datetime",
            (row) => comment(row).created_at.getTime(),
            timeSample((data) => data.comments.map((row) => row.created_at)),
            { when: whenSample((data) => data.comments.map((row) => row.created_at), EARLY, LATE) }
        )
    ],
    relations: [
        {
            name: "user",
            table: "users",
            many: false,
            softDeletes: true,
            rows: (row, data) => (comment(row).user_id === null ? [] : [data.user(comment(row).user_id!)])
        }
    ],
    scopes: []
};

const ROLES: TableSpec = {
    name: "roles",
    softDeletes: false,
    rows: () => [],
    columns: [
        column(
            "id",
            "int",
            (row) => role(row).role.id,
            idSample((data) => data.roles)
        ),
        column(
            "name",
            "text",
            (row) => role(row).role.name,
            (random) => (random.chance(0.9) ? random.pick(ROLE_NAMES) : "owner"),
            {
                ranged: true
            }
        ),
        column(
            "role_user.expires_at",
            "datetime",
            (row) => stamp(role(row).link.expires_at),
            (random, data) => {
                const own = present(data.roleUsers, (row) => (row as UserRole["link"]).expires_at);
                const choice = random.weighted([
                    ["line", 30],
                    ["own", 20],
                    ["any", 50]
                ] as const);

                if (choice === "line") {
                    return EXPIRY_LINE;
                }

                return choice === "own" ? random.pick(own) : random.instant(EARLY, new Date("2035-01-01T00:00:00.000Z"));
            },
            {
                nullable: true,
                when: whenSample(
                    (data) => present(data.roleUsers, (row) => (row as UserRole["link"]).expires_at),
                    EARLY,
                    new Date("2035-01-01T00:00:00.000Z")
                )
            }
        )
    ],
    relations: [],
    scopes: []
};

const ORDERS: TableSpec = {
    name: "orders",
    softDeletes: false,
    rows: () => [],
    columns: [
        column(
            "id",
            "int",
            (row) => order(row).id,
            idSample((data) => data.orders)
        ),
        column(
            "total",
            "decimal",
            (row) => textToCents(order(row).total),
            decimalSample((data) => data.orders.map((row) => row.total), 100, 99_999),
            { aggregate: "number" }
        ),
        column(
            "created_at",
            "datetime",
            (row) => order(row).created_at.getTime(),
            timeSample((data) => data.orders.map((row) => row.created_at)),
            { when: whenSample((data) => data.orders.map((row) => row.created_at), EARLY, LATE) }
        )
    ],
    relations: [],
    scopes: []
};

const COUNTRY_TABLE: TableSpec = {
    name: "countries",
    softDeletes: false,
    rows: () => [],
    columns: [
        column(
            "id",
            "int",
            (row) => country(row).id,
            idSample((data) => data.countries)
        ),
        column(
            "name",
            "text",
            (row) => country(row).name,
            (random) => random.pick(COUNTRIES)[0],
            { ranged: true }
        ),
        column(
            "code",
            "text",
            (row) => country(row).code,
            (random) => (random.chance(0.9) ? random.pick(COUNTRIES)[1] : "US")
        )
    ],
    relations: [],
    scopes: []
};

const TAGS: TableSpec = {
    name: "tags",
    softDeletes: false,
    rows: () => [],
    columns: [
        column(
            "id",
            "int",
            (row) => tag(row).id,
            idSample((data) => data.tags)
        ),
        column(
            "name",
            "text",
            (row) => tag(row).name,
            (random) => (random.chance(0.9) ? random.pick(TAG_NAMES) : "poetry"),
            { ranged: true }
        )
    ],
    relations: [],
    scopes: []
};

/** Every table a tree reaches, by name. */
export const TABLES: Record<TableName, TableSpec> = {
    users: USERS,
    posts: POSTS,
    comments: COMMENTS,
    roles: ROLES,
    orders: ORDERS,
    countries: COUNTRY_TABLE,
    tags: TAGS
};

/**
 * A table's column by name; a missing one is a mistake in the generator.
 */
export function columnOf(table: TableSpec, name: string): Column {
    const found = table.columns.find((c) => c.name === name);

    if (!found) {
        throw new Error(`The ${table.name} table has no column [${name}] in the generator.`);
    }

    return found;
}

/**
 * A table's relation by name.
 */
export function relationOf(table: TableSpec, name: string): RelationSpec {
    const found = table.relations.find((r) => r.name === name);

    if (!found) {
        throw new Error(`The ${table.name} table has no relation [${name}] in the generator.`);
    }

    return found;
}

// ------------------------------------------------------------------ generating

const OPS: readonly Op[] = ["=", "!=", "<", "<=", ">", ">="];

/** Values when() and unless() read as true, as JavaScript does: an empty list, an empty object and "0" included. */
const TRUTHY: readonly unknown[] = [1, -1, "x", "0", true, [], {}];

/** Values when() and unless() read as false. */
const FALSY: readonly unknown[] = [0, "", false, null, undefined];

/**
 * Where a condition is being generated: how deep, how many relations in, and the aliases it may name.
 */
interface Place {
    table: TableSpec;
    depth: number;
    relations: number;
    aliases: readonly string[];
    /** Whether relation filters (EXISTS subqueries) may be added here. */
    exists: boolean;
}

/**
 * The operators a column may be compared with.
 */
function opsFor(col: Column): readonly Op[] {
    return col.ranged ? OPS : ["=", "!="];
}

/**
 * A random list of conditions for a table: at the top level possibly none, inside a group or a relation at least one.
 */
export function generateTerms(random: Random, data: ApplicationData, place: Place, features: Features): Term[] {
    const count =
        place.depth === 0
            ? random.weighted([
                  [0, 10],
                  [1, 30],
                  [2, 30],
                  [3, 20],
                  [4, 10]
              ] as const)
            : random.weighted([
                  [1, 50],
                  [2, 35],
                  [3, 15]
              ] as const);
    const terms: Term[] = [];

    for (let i = 0; i < count; i++) {
        const condition = generateCondition(random, data, place, features);
        const step = condition.type === "scope" || condition.type === "when" || condition.type === "tap";
        const joiner = step ? "and" : random.chance(0.3) ? "or" : "and";

        terms.push({ joiner, condition });
    }

    return terms;
}

/**
 * One random condition for a table.
 */
function generateCondition(random: Random, data: ApplicationData, place: Place, features: Features): Condition {
    const { table } = place;
    const comparable = table.columns.filter((c) => c.sample !== null);
    const nullable = table.columns.filter((c) => c.nullable);
    const ranged = comparable.filter((c) => c.ranged && c.kind !== "text");
    const likeable = table.columns.filter((c) => c.texts !== null);
    const dated = table.columns.filter((c) => c.when !== null);
    const related = place.relations < 2 && place.exists ? table.relations : [];
    const kind = random.weighted([
        ["where", 30],
        ["null", nullable.length ? 8 : 0],
        ["in", 10],
        ["between", ranged.length ? 7 : 0],
        ["like", likeable.length ? 8 : 0],
        ["datePart", dated.length ? 7 : 0],
        ["json", table.name === "users" ? 5 : 0],
        ["group", place.depth < 2 ? 10 : 0],
        ["has", related.length ? 12 : 0],
        ["relation", related.length ? 5 : 0],
        ["scope", table.scopes.length ? 4 : 0],
        ["when", place.depth < 2 ? 6 : 0],
        ["tap", place.depth < 2 ? 2 : 0],
        ["aggregate", place.aliases.length ? 4 : 0]
    ] as const);

    switch (kind) {
        case "where": {
            const col = random.pick(comparable);

            if (col.nullable && random.chance(0.08)) {
                const op = random.pick(["=", "!="] as const);

                return { type: "where", column: col.name, op, value: null, short: op === "=" && random.chance(0.5) };
            }

            const op = random.pick(opsFor(col));

            return { type: "where", column: col.name, op, value: col.sample!(random, data), short: op === "=" && random.chance(0.5) };
        }
        case "null":
            return { type: "null", column: random.pick(nullable).name, not: random.chance(0.5), asWhere: random.chance(0.25) };
        case "in": {
            const col = random.pick(comparable);
            const size = random.weighted([
                [0, 10],
                [1, 25],
                [2, 30],
                [4, 25],
                [6, 10]
            ] as const);

            return { type: "in", column: col.name, values: Array.from({ length: size }, () => col.sample!(random, data)), not: random.chance(0.35) };
        }
        case "between": {
            const col = random.pick(ranged);
            const a = col.sample!(random, data);
            const b = col.sample!(random, data);
            // most ranges run low to high; a few run backwards and hold nothing
            const swap = random.chance(0.9) && (compare(normalize(col.kind, a), ">", normalize(col.kind, b)) ?? false);

            return { type: "between", column: col.name, range: swap ? [b, a] : [a, b], not: random.chance(0.3) };
        }
        case "like": {
            const col = random.pick(likeable);

            return {
                type: "like",
                column: col.name,
                pattern: likePattern(random, col.texts!(data)),
                not: random.chance(0.3),
                caseSensitive: random.chance(0.15)
            };
        }
        case "datePart": {
            const col = random.pick(dated);
            const part = random.pick(["date", "year", "month"] as const);
            const when = col.when!(random, data);
            const op = random.pick(OPS);
            let value: unknown;

            if (part === "date") {
                value = random.chance(0.5) ? utcDay(when) : when;
            } else if (part === "year") {
                value = random.chance(0.2) ? when : when.getUTCFullYear() + random.pick([0, 0, 0, -1, 1]);
            } else {
                value = random.chance(0.1) ? when : random.int(1, 12);
            }

            return { type: "datePart", part, column: col.name, op, value, short: op === "=" && random.chance(0.5) };
        }
        case "json": {
            if (random.chance(0.3)) {
                return { type: "json", path: "notifications", op: random.pick(["=", "!="] as const), value: random.chance(0.5) };
            }

            const value = random.chance(0.08) ? null : random.chance(0.9) ? random.pick(THEMES) : "blue";

            return { type: "json", path: "theme", op: random.pick(["=", "!="] as const), value };
        }
        case "group":
            return {
                type: "group",
                not: random.chance(0.3),
                terms: generateTerms(
                    random,
                    data,
                    {
                        ...place,
                        depth: place.depth + 1
                    },
                    features
                )
            };
        case "has":
            return generateHas(random, data, place, related, features);
        case "relation": {
            const relation = random.pick(related);
            const target = TABLES[relation.table];
            const col = random.pick(target.columns.filter((c) => c.sample !== null));
            const op = random.pick(opsFor(col));

            return {
                type: "relation",
                relation: relation.name,
                column: col.name,
                op,
                value: col.sample!(random, data),
                short: op === "=" && random.chance(0.5)
            };
        }
        case "scope": {
            const scope = random.pick(table.scopes);

            return { type: "scope", name: scope.name, args: scope.args(random, data) };
        }
        case "when": {
            const inner = { ...place, depth: place.depth + 1 };

            return {
                type: "when",
                unless: random.chance(0.35),
                value: random.chance(0.5) ? random.pick(TRUTHY) : random.pick(FALSY),
                asFunction: random.chance(0.2),
                terms: generateTerms(random, data, inner, features),
                otherwise: random.chance(0.3) ? generateTerms(random, data, inner, features) : null
            };
        }
        case "tap":
            return { type: "tap", terms: generateTerms(random, data, { ...place, depth: place.depth + 1 }, features) };
        case "aggregate":
            return { type: "aggregate", alias: random.pick(place.aliases), op: random.pick(OPS), value: random.int(0, 5) };
    }
}

/**
 * A random relation filter: whereHas, has, whereDoesntHave or doesntHave, with or without a count and conditions on the
 * related rows, and soft-deleted related rows asked for now and then.
 */
function generateHas(random: Random, data: ApplicationData, place: Place, related: RelationSpec[], features: Features): Condition {
    const relation = random.pick(related);
    const form = random.weighted([
        ["whereHas", 40],
        ["has", 20],
        ["whereDoesntHave", 25],
        ["doesntHave", 15]
    ] as const);
    const counted = (form === "whereHas" || form === "has") && random.chance(0.4);
    const op = counted ? random.pick(OPS) : ">=";
    const count = counted ? random.int(0, relation.many ? 4 : 1) : 1;
    const constrained = random.chance(form === "whereHas" || form === "whereDoesntHave" ? 0.8 : 0.4);
    const trashed = relation.softDeletes && random.chance(0.2) ? random.pick(["with", "only"] as const) : null;
    const inner: Place = {
        table: TABLES[relation.table],
        depth: place.depth + 1,
        relations: place.relations + 1,
        aliases: [],
        exists: true
    };

    return {
        type: "has",
        form,
        relation: relation.name,
        op,
        count,
        terms: constrained ? generateTerms(random, data, inner, features) : null,
        trashed
    };
}

/**
 * A LIKE pattern in lowercase that finds some of these texts: a piece of one of them, with `%` around it, at its start
 * or its end, sometimes with one letter left to `_`; now and then a word that may match nothing.
 */
function likePattern(random: Random, texts: readonly string[]): string {
    if (random.chance(0.15)) {
        return `%${random.pick(WORDS)}%`;
    }

    const text = random.pick(texts).toLowerCase();
    const length = random.int(2, Math.min(8, text.length));
    const start = random.int(0, text.length - length);
    let piece = text.slice(start, start + length);

    if (random.chance(0.2)) {
        const at = random.int(0, piece.length - 1);

        piece = `${piece.slice(0, at)}_${piece.slice(at + 1)}`;
    }

    const form = random.weighted([
        ["inside", 60],
        ["start", 25],
        ["end", 15]
    ] as const);

    if (form === "start") {
        return `${piece}%`;
    }

    return form === "end" ? `%${piece}` : `%${piece}%`;
}

/** The counts and sums each root may add. */
const AGGREGATES: Record<QueryCase["root"], { counts: string[]; sums: [string, string][] }> = {
    users: {
        counts: ["posts", "comments", "roles", "orders"],
        sums: [
            ["orders", "total"],
            ["posts", "votes"]
        ]
    },
    posts: { counts: ["comments", "tags"], sums: [] }
};

/** The relations each root may load. */
const EAGER: Record<QueryCase["root"], string[]> = {
    users: ["posts", "roles", "country"],
    posts: ["comments", "author", "tags"]
};

/**
 * The alias a count or a sum is read under.
 */
export function aliasOf(aggregate: Aggregate): string {
    if (aggregate.type === "count") {
        return aggregate.alias ?? `${aggregate.relation}_count`;
    }

    return `${aggregate.relation}_sum_${aggregate.column}`;
}

/**
 * A random order over a table's sortable columns (and any aliases): none, or up to three keys.
 */
function generateOrders(random: Random, table: TableSpec, extra: readonly string[]): OrderKey[] {
    const columns = [...table.columns.filter((c) => c.sortable).map((c) => c.name), ...extra];
    const count = random.weighted([
        [0, 25],
        [1, 35],
        [2, 30],
        [3, 10]
    ] as const);
    const keys: OrderKey[] = [];

    for (let i = 0; i < count; i++) {
        const name = random.pick(columns);
        const direction = random.pick(["asc", "desc"] as const);
        const form = random.weighted([
            ["orderBy", 65],
            [direction === "desc" ? "orderByDesc" : "orderBy", 15],
            [direction === "desc" ? "latest" : "oldest", 20]
        ] as const);

        const bare =
            form === "orderBy" ? direction === "asc" && random.chance(0.3) : form !== "orderByDesc" && name === "created_at" && random.chance(0.5);

        keys.push({ column: name, direction, form, bare });
    }

    return keys;
}

/**
 * Keys that end with the id, so the order tells every row apart.
 */
function endWithId(random: Random, keys: OrderKey[]): OrderKey[] {
    if (keys.some((key) => key.column === "id")) {
        return keys;
    }

    const direction = random.pick(["asc", "desc"] as const);

    return [...keys, { column: "id", direction, form: direction === "desc" && random.chance(0.3) ? "orderByDesc" : "orderBy", bare: false }];
}

/**
 * A random read: the rows, some of them, a page, every cursor page, a count or another aggregate, or one value.
 */
function generateRead(random: Random, table: TableSpec): Read {
    const kind = random.weighted([
        ["get", 20],
        ["limit", 10],
        ["forPage", 8],
        ["paginate", 12],
        ["simplePaginate", 8],
        ["cursor", 10],
        ["count", 8],
        ["exists", 5],
        ["aggregate", 8],
        ["pluck", 5],
        ["first", 4],
        ["value", 3]
    ] as const);
    const perPage = () => random.pick([1, 3, 7, 10, 15, 25, 50]);
    const page = () =>
        random.weighted([
            [1, 40],
            [2, 25],
            [3, 15],
            [random.int(4, 12), 20]
        ] as const);
    const readable = table.columns.filter((c) => c.model !== null);

    switch (kind) {
        case "limit": {
            const offset = random.chance(0.5) ? random.int(0, 40) : null;
            const zero = random.chance(0.05);

            return { type: "limit", limit: zero ? 0 : random.int(1, 30), offset };
        }
        case "forPage":
            return { type: "forPage", page: page(), perPage: perPage() };
        case "paginate":
            return { type: "paginate", page: page(), perPage: perPage() };
        case "simplePaginate":
            return { type: "simplePaginate", page: page(), perPage: perPage() };
        case "cursor":
            return { type: "cursor", perPage: random.pick([5, 10, 25, 60]), backwards: random.chance(0.3) };
        case "aggregate": {
            const fn = random.pick(["sum", "avg", "min", "max"] as const);
            const columns = table.columns.filter((c) => (fn === "sum" || fn === "avg" ? c.aggregate === "number" : c.aggregate !== null));

            return { type: "aggregate", fn, column: random.pick(columns).name };
        }
        case "pluck":
            return { type: "pluck", column: random.pick(readable).name };
        case "value":
            return { type: "value", column: random.pick(readable).name };
        default:
            return { type: kind };
    }
}

/**
 * Whether a read skips rows with an offset: a limit with one, or a page after the first.
 */
export function offsetRead(read: Read): boolean {
    switch (read.type) {
        case "limit":
            return (read.offset ?? 0) > 0;
        case "forPage":
        case "paginate":
        case "simplePaginate":
            return read.page > 1;
        default:
            return false;
    }
}

/**
 * Whether a read's answer depends on the order of the rows.
 */
export function ordered(read: Read): boolean {
    return !["get", "count", "exists", "aggregate"].includes(read.type);
}

/**
 * Whether a read hands back models, whose counts, sums and loaded relations are checked row by row.
 */
export function readsModels(read: Read): boolean {
    return ["get", "limit", "forPage", "paginate", "simplePaginate", "cursor", "first"].includes(read.type);
}

/**
 * One random case: a root model, conditions, counts and sums, eager loads, an order and a read.
 */
export function generateCase(random: Random, data: ApplicationData, features: Features): QueryCase {
    const root = random.chance(0.65) ? "users" : "posts";
    const table = TABLES[root];
    const aggregates: Aggregate[] = [];
    const spec = AGGREGATES[root];
    const aggregateCount = random.weighted([
        [0, 50],
        [1, 35],
        [2, 15]
    ] as const);

    for (let i = 0; i < aggregateCount; i++) {
        const relationPlace = (name: string): Place => ({
            table: TABLES[relationOf(table, name).table],
            depth: 1,
            relations: 1,
            aliases: [],
            exists: true
        });

        if (spec.sums.length && random.chance(0.3)) {
            const [relation, col] = random.pick(spec.sums);
            const terms = random.chance(0.4) ? generateTerms(random, data, relationPlace(relation), features) : null;

            aggregates.push({ type: "sum", relation, column: col, terms });
        } else {
            const relation = random.pick(spec.counts);
            const constrained = random.chance(0.5);
            const alias = constrained || random.chance(0.2) ? `${relation}_picked` : null;

            aggregates.push({
                type: "count",
                relation,
                alias,
                terms: constrained ? generateTerms(random, data, relationPlace(relation), features) : null
            });
        }
    }

    // one aggregate per alias: a second with the same name would replace the first
    const unique = aggregates.filter((aggregate, i) => aggregates.findIndex((other) => aliasOf(other) === aliasOf(aggregate)) === i);
    const counted = unique.filter((aggregate) => aggregate.type === "count").map(aliasOf);
    const aliases = unique.map(aliasOf);
    const trashed =
        table.softDeletes && random.chance(0.25)
            ? { mode: random.pick(["with", "only"] as const), at: random.chance(0.3) ? ("end" as const) : ("start" as const) }
            : null;
    const read = generateRead(random, table);
    // a relation filter on a page read with an offset is left out where SQLite skips the wrong rows for it
    const exists = !(offsetRead(read) && features.has("exists-with-offset"));
    const terms = generateTerms(random, data, { table, depth: 0, relations: 0, aliases: counted, exists }, features);
    const extra = root === "users" ? ["settings->theme", ...aliases] : aliases;
    let orders = generateOrders(random, table, extra);

    // an order that tells every row apart: the id last (pages may leave it to folio, which adds it)
    const pages = read.type === "paginate" || read.type === "simplePaginate" || read.type === "cursor";

    if ((ordered(read) && !(pages && random.chance(0.3))) || (orders.length && read.type === "get")) {
        orders = endWithId(random, orders);
    }

    const eager: Eager[] = [];

    if (readsModels(read)) {
        for (const relation of random.sample(
            EAGER[root],
            random.weighted([
                [0, 55],
                [1, 35],
                [2, 10]
            ] as const)
        )) {
            const target = TABLES[relationOf(table, relation).table];
            const many = relationOf(table, relation).many;
            const terms =
                many && random.chance(0.6)
                    ? generateTerms(random, data, { table: target, depth: 1, relations: 1, aliases: [], exists: true }, features)
                    : null;
            const sorted =
                many && target.columns.some((c) => c.sortable) && random.chance(0.5) ? endWithId(random, generateOrders(random, target, [])) : [];
            const limit = sorted.length && random.chance(0.4) ? random.int(1, 3) : null;

            eager.push({ relation, terms, orders: sorted, limit });
        }
    }

    return { root, trashed, aggregatesFirst: random.chance(0.75), aggregates: unique, eager, terms, orders, read };
}

// ------------------------------------------------------------------ the oracle's reading

/** What the oracle needs besides a row: the data, the database (for its NULL order) and the root rows' aggregates. */
export interface OracleContext {
    data: ApplicationData;
    dialect: DialectName;
    aggregates: Map<object, Record<string, Sortable>>;
}

/**
 * A value a query compares a column with, in the form the oracle compares: numbers, cents, text, YYYY-MM-DD, instants
 * or 0 and 1.
 */
export function normalize(kind: Kind, value: unknown): Sortable {
    if (value === null || value === undefined) {
        return null;
    }

    switch (kind) {
        case "int":
            return Number(value);
        case "decimal":
            return textToCents(value as string | number);
        case "date":
            return value instanceof Date ? utcDay(value) : String(value);
        case "datetime":
            return instant(value);
        case "bool":
            return value ? 1 : 0;
        default:
            return String(value);
    }
}

/**
 * The truth of a list of conditions for one row: runs of AND, joined by OR, as SQL reads `a and b or c`.
 */
export function truthOf(given: readonly Term[], row: object, table: TableSpec, context: OracleContext): Truth {
    const terms = inline(given);

    // no conditions: every row
    if (!terms.length) {
        return true;
    }

    const runs: Term[][] = [];

    terms.forEach((term, i) => {
        if (i === 0 || term.joiner === "or") {
            runs.push([]);
        }

        runs[runs.length - 1]!.push(term);
    });

    return or(runs.map((run) => and(run.map((term) => conditionTruth(term.condition, row, table, context)))));
}

/**
 * The terms with each when(), unless() and tap() step written out where it stands, as the query runs them: a step adds
 * its terms to the conditions around it (it isn't a group), when() only for a truthy value and unless() only for a
 * falsy one, and otherwise its otherwise terms. A group the steps leave empty goes too.
 */
export function inline(terms: readonly Term[]): Term[] {
    return terms.flatMap((term) => {
        const { condition } = term;

        if (condition.type === "tap") {
            return inline(condition.terms);
        }

        if (condition.type === "when") {
            const holds = condition.unless ? !condition.value : Boolean(condition.value);

            return inline(holds ? condition.terms : (condition.otherwise ?? []));
        }

        if (condition.type === "group") {
            const inner = inline(condition.terms);

            // a group with no conditions adds none
            return inner.length ? [{ joiner: term.joiner, condition: { ...condition, terms: inner } }] : [];
        }

        return [term];
    });
}

/**
 * The truth of one condition for one row.
 */
function conditionTruth(condition: Condition, row: object, table: TableSpec, context: OracleContext): Truth {
    switch (condition.type) {
        case "where": {
            const col = columnOf(table, condition.column);
            const value = col.read(row);

            if (condition.value === null) {
                return condition.op === "=" ? value === null : value !== null;
            }

            return compare(value, condition.op, normalize(col.kind, condition.value));
        }
        case "null": {
            const isNull = columnOf(table, condition.column).read(row) === null;

            return condition.not ? !isNull : isNull;
        }
        case "in": {
            const col = columnOf(table, condition.column);
            const value = col.read(row);

            // an empty list matches no row, and an empty NOT IN every row, NULLs included
            if (!condition.values.length) {
                return condition.not;
            }

            if (value === null) {
                return null;
            }

            const found = condition.values.some((v) => normalize(col.kind, v) === value);

            return condition.not ? !found : found;
        }
        case "between": {
            const col = columnOf(table, condition.column);
            const value = col.read(row);
            const inside = and([
                compare(value, ">=", normalize(col.kind, condition.range[0])),
                compare(value, "<=", normalize(col.kind, condition.range[1]))
            ]);

            return condition.not ? not(inside) : inside;
        }
        case "like": {
            const value = columnOf(table, condition.column).read(row);
            const matches = like(value === null ? null : String(value), condition.pattern, condition.caseSensitive);

            return condition.not ? not(matches) : matches;
        }
        case "datePart": {
            const col = columnOf(table, condition.column);
            const value = col.read(row);

            if (value === null) {
                return null;
            }

            const date = col.kind === "date" ? new Date(`${value}T00:00:00.000Z`) : new Date(value as number);
            const wanted =
                condition.value instanceof Date
                    ? datePart(condition.value, condition.part)
                    : condition.part === "date"
                      ? String(condition.value)
                      : Number(condition.value);

            return compare(datePart(date, condition.part), condition.op, wanted);
        }
        case "json": {
            const settings = user(row).settings;
            const at = settings === null ? null : settings[condition.path];

            if (condition.value === null) {
                return condition.op === "=" ? at === null || at === undefined : at !== null && at !== undefined;
            }

            if (at === null || at === undefined) {
                return null;
            }

            return condition.op === "=" ? at === condition.value : at !== condition.value;
        }
        case "group": {
            const inside = truthOf(condition.terms, row, table, context);

            return condition.not ? not(inside) : inside;
        }
        case "has": {
            const relation = relationOf(table, condition.relation);
            const count = relatedRows(relation, row, condition.terms, condition.trashed, context).length;

            if (condition.form === "whereDoesntHave" || condition.form === "doesntHave") {
                return count === 0;
            }

            return compare(count, condition.op, condition.count) === true;
        }
        case "relation": {
            const relation = relationOf(table, condition.relation);
            const terms: Term[] = [
                { joiner: "and", condition: { type: "where", column: condition.column, op: condition.op, value: condition.value, short: false } }
            ];

            return relatedRows(relation, row, terms, null, context).length > 0;
        }
        case "scope": {
            const scope = table.scopes.find((s) => s.name === condition.name)!;

            return scope.truth(row, condition.args);
        }
        case "when":
        case "tap":
            return truthOf([{ joiner: "and", condition }], row, table, context);
        case "aggregate":
            return compare(context.aggregates.get(row)?.[condition.alias] ?? null, condition.op, condition.value);
    }
}

/**
 * A row's related rows that a relation filter or a count sees: soft-deleted ones left out unless asked for, and only
 * those the conditions hold for.
 */
export function relatedRows(
    relation: RelationSpec,
    row: object,
    terms: readonly Term[] | null,
    trashed: Trashed | null,
    context: OracleContext
): object[] {
    const table = TABLES[relation.table];

    return relation.rows(row, context.data).filter((related) => {
        if (relation.softDeletes) {
            const deleted = user(related).deleted_at !== null;

            if ((trashed === null && deleted) || (trashed === "only" && !deleted)) {
                return false;
            }
        }

        return terms === null || truthOf(terms, related, table, context) === true;
    });
}

/**
 * The value a row is sorted by for one order key: a column, a counted or summed alias, or the theme in its settings.
 */
function sortValue(table: TableSpec, key: OrderKey, context: OracleContext): (row: object) => Sortable {
    if (key.column === "settings->theme") {
        return (row) => user(row).settings?.theme ?? null;
    }

    if (!table.columns.some((c) => c.name === key.column)) {
        return (row) => context.aggregates.get(row)?.[key.column] ?? null;
    }

    return columnOf(table, key.column).read;
}

/**
 * Rows in an order's keys, with this database's NULL order.
 */
export function sortedRows(rows: readonly object[], table: TableSpec, keys: readonly OrderKey[], context: OracleContext): object[] {
    const sortKeys: SortKey<object>[] = keys.map((key) => ({ value: sortValue(table, key, context), direction: key.direction }));

    return sortRows(rows, sortKeys, context.dialect);
}

/**
 * The value of a count or a sum for one row, as the oracle compares it: a count, a sum in cents or votes, or null for a
 * sum over no rows.
 */
function aggregateValue(aggregate: Aggregate, root: TableSpec, row: object, context: OracleContext): Sortable {
    const relation = relationOf(root, aggregate.relation);
    const rows = relatedRows(relation, row, aggregate.terms, null, context);

    if (aggregate.type === "count") {
        return rows.length;
    }

    if (!rows.length) {
        return null;
    }

    const col = columnOf(TABLES[relation.table], aggregate.column);

    return rows.reduce((sum, related) => sum + (col.read(related) as number), 0);
}

/** The oracle's answer for a case's rows: the matching rows in order, and each row's counts and sums. */
export interface Expected {
    rows: object[];
    context: OracleContext;
}

/**
 * The rows a case's query matches, in its order, with each root row's counts and sums worked out. A case with no order
 * keeps the rows by id, for comparing as a set.
 */
export function expectedRows(c: QueryCase, data: ApplicationData, dialect: DialectName): Expected {
    const table = TABLES[c.root];
    const context: OracleContext = { data, dialect, aggregates: new Map() };
    let rows = table.rows(data);

    for (const row of rows) {
        context.aggregates.set(
            row,
            Object.fromEntries(c.aggregates.map((aggregate) => [aliasOf(aggregate), aggregateValue(aggregate, table, row, context)]))
        );
    }

    if (table.softDeletes) {
        const mode = c.trashed?.mode ?? null;

        rows = rows.filter((row) => (mode === "with" ? true : mode === "only" ? user(row).deleted_at !== null : user(row).deleted_at === null));
    }

    rows = rows.filter((row) => truthOf(c.terms, row, table, context) === true);

    const keys = orderKeys(c);

    return { rows: keys.length ? sortedRows(rows, table, keys, context) : [...rows].sort((a, b) => idOf(a) - idOf(b)), context };
}

/**
 * The order the database applies: the case's keys, with the id added last the way folio adds it for a page whose
 * order doesn't have it (in the direction of the last key).
 */
export function orderKeys(c: QueryCase): OrderKey[] {
    const pages = c.read.type === "paginate" || c.read.type === "simplePaginate" || c.read.type === "cursor";

    if (!pages || c.orders.some((key) => key.column === "id")) {
        return c.orders;
    }

    return [...c.orders, { column: "id", direction: c.orders.at(-1)?.direction ?? "asc", form: "orderBy", bare: false }];
}

/**
 * The id of a root row.
 */
export function idOf(row: object): number {
    return (row as { id: number }).id;
}

/**
 * The related rows a row's eager load should give, in the load's order, or by id when it has none.
 */
export function expectedEager(eager: Eager, root: TableSpec, row: object, context: OracleContext): object[] {
    const relation = relationOf(root, eager.relation);
    const target = TABLES[relation.table];
    const rows = relatedRows(relation, row, eager.terms, null, context);
    const sorted = eager.orders.length ? sortedRows(rows, target, eager.orders, context) : rows;

    return eager.limit === null ? sorted : sorted.slice(0, eager.limit);
}

/**
 * The value a count or a sum should have on a model: a count, the exact text of a decimal sum, a number for a sum of
 * integers, or null for a sum over no rows.
 */
export function expectedAggregate(aggregate: Aggregate, root: TableSpec, row: object, context: OracleContext): unknown {
    const value = context.aggregates.get(row)?.[aliasOf(aggregate)] ?? null;

    if (aggregate.type === "sum" && value !== null) {
        const col = columnOf(TABLES[relationOf(root, aggregate.relation).table], aggregate.column);

        return col.kind === "decimal" ? centsToText(value as number) : value;
    }

    return value;
}

// ------------------------------------------------------------------ the folio query

/**
 * The method name for a condition joined with `or`: whereIn becomes orWhereIn.
 */
function method(joiner: Joiner, name: string): string {
    return joiner === "or" ? `or${name.charAt(0).toUpperCase()}${name.slice(1)}` : name;
}

/**
 * Add a list of conditions to a query, each with the method an application would call.
 */
export function applyTerms(q: AnyQuery, terms: readonly Term[]): void {
    for (const term of terms) {
        applyCondition(q, term);
    }
}

/**
 * Add one condition to a query.
 */
function applyCondition(q: AnyQuery, { joiner, condition }: Term): void {
    switch (condition.type) {
        case "where":
            if (condition.value === null && condition.op === "=" && condition.short) {
                q[method(joiner, "where")](condition.column, null);
            } else if (condition.short) {
                q[method(joiner, "where")](condition.column, condition.value);
            } else {
                q[method(joiner, "where")](condition.column, condition.op, condition.value);
            }

            return;
        case "null":
            if (condition.asWhere) {
                q[method(joiner, "where")](condition.column, condition.not ? "!=" : "=", null);
            } else {
                q[method(joiner, condition.not ? "whereNotNull" : "whereNull")](condition.column);
            }

            return;
        case "in":
            q[method(joiner, condition.not ? "whereNotIn" : "whereIn")](condition.column, condition.values);

            return;
        case "between":
            q[method(joiner, condition.not ? "whereNotBetween" : "whereBetween")](condition.column, condition.range);

            return;
        case "like":
            if (condition.caseSensitive) {
                q[method(joiner, condition.not ? "whereNotLike" : "whereLike")](condition.column, condition.pattern, true);
            } else {
                q[method(joiner, condition.not ? "whereNotLike" : "whereLike")](condition.column, condition.pattern);
            }

            return;
        case "datePart": {
            const name = { date: "whereDate", year: "whereYear", month: "whereMonth" }[condition.part];

            if (condition.short) {
                q[method(joiner, name)](condition.column, condition.value);
            } else {
                q[method(joiner, name)](condition.column, condition.op, condition.value);
            }

            return;
        }
        case "json":
            q[method(joiner, "where")](`settings->${condition.path}`, condition.op, condition.value);

            return;
        case "group":
            q[method(joiner, condition.not ? "whereNot" : "where")]((inner: AnyQuery) => applyTerms(inner, condition.terms));

            return;
        case "has":
            applyHas(q, joiner, condition);

            return;
        case "relation":
            if (condition.short) {
                q[method(joiner, "whereRelation")](condition.relation, condition.column, condition.value);
            } else {
                q[method(joiner, "whereRelation")](condition.relation, condition.column, condition.op, condition.value);
            }

            return;
        case "scope":
            q[condition.name](...condition.args);

            return;
        case "when": {
            const value = condition.asFunction ? conditionFunction(condition.value) : condition.value;
            const steps = (inner: AnyQuery) => applyTerms(inner, condition.terms);
            const otherwise = condition.otherwise;
            const name = condition.unless ? "unless" : "when";

            if (otherwise) {
                q[name](value, steps, (inner: AnyQuery) => applyTerms(inner, otherwise));
            } else {
                q[name](value, steps);
            }

            return;
        }
        case "tap":
            q.tap((inner: AnyQuery) => applyTerms(inner, condition.terms));

            return;
        case "aggregate":
            q[method(joiner, "where")](condition.alias, condition.op, condition.value);

            return;
    }
}

/**
 * A when() condition given as a function that returns the value, which a printed case shows as `() => value`.
 */
function conditionFunction(value: unknown): () => unknown {
    return Object.assign(() => value, { printed: `() => ${written(value)}` });
}

/**
 * Add a relation filter, in the form the tree names: the closure applies the related conditions, after withTrashed()
 * or onlyTrashed() when the tree asks for soft-deleted related rows.
 */
function applyHas(q: AnyQuery, joiner: Joiner, condition: Extract<Condition, { type: "has" }>): void {
    const closure =
        condition.terms === null && condition.trashed === null
            ? undefined
            : (sub: AnyQuery) => {
                  if (condition.trashed === "with") {
                      sub.withTrashed();
                  } else if (condition.trashed === "only") {
                      sub.onlyTrashed();
                  }

                  applyTerms(sub, condition.terms ?? []);
              };

    switch (condition.form) {
        case "whereHas":
            if (condition.op === ">=" && condition.count === 1) {
                q[method(joiner, "whereHas")](condition.relation, closure);
            } else {
                q[method(joiner, "whereHas")](condition.relation, closure, condition.op, condition.count);
            }

            return;
        case "has":
            // orHas takes no closure: with one, the or form is orWhereHas
            if (joiner === "or" && closure === undefined) {
                q.orHas(condition.relation, condition.op, condition.count);
            } else if (joiner === "or") {
                q.orWhereHas(condition.relation, closure, condition.op, condition.count);
            } else if (closure === undefined && condition.op === ">=" && condition.count === 1) {
                q.has(condition.relation);
            } else {
                q.has(condition.relation, condition.op, condition.count, closure);
            }

            return;
        case "whereDoesntHave":
            q[method(joiner, "whereDoesntHave")](condition.relation, closure);

            return;
        case "doesntHave":
            // orDoesntHave takes no closure: with one, the or form is orWhereDoesntHave
            if (joiner === "or" && closure === undefined) {
                q.orDoesntHave(condition.relation);
            } else if (joiner === "or") {
                q.orWhereDoesntHave(condition.relation, closure);
            } else if (closure === undefined) {
                q.doesntHave(condition.relation);
            } else {
                q.doesntHave(condition.relation, closure);
            }

            return;
    }
}

/**
 * Add an order's keys to a query.
 */
export function applyOrders(q: AnyQuery, keys: readonly OrderKey[]): void {
    for (const key of keys) {
        if (key.form === "orderByDesc") {
            q.orderByDesc(key.column);
        } else if (key.form === "latest" || key.form === "oldest") {
            if (key.bare) {
                q[key.form]();
            } else {
                q[key.form](key.column);
            }
        } else if (key.bare) {
            q.orderBy(key.column);
        } else {
            q.orderBy(key.column, key.direction);
        }
    }
}

/**
 * Add a count or a sum to a query.
 */
function applyAggregate(q: AnyQuery, aggregate: Aggregate): void {
    const closure = aggregate.terms === null ? null : (sub: AnyQuery) => applyTerms(sub, aggregate.terms!);

    if (aggregate.type === "count") {
        const name = aggregate.alias === null ? aggregate.relation : `${aggregate.relation} as ${aggregate.alias}`;

        q.withCount(closure === null ? name : { [name]: closure });

        return;
    }

    q.withSum(closure === null ? aggregate.relation : { [aggregate.relation]: closure }, aggregate.column);
}

/**
 * Add the eager loads to a query, each with its constraint, order and limit.
 */
function applyEager(q: AnyQuery, loads: readonly Eager[]): void {
    for (const load of loads) {
        if (load.terms === null && !load.orders.length) {
            q.with(load.relation);

            continue;
        }

        q.with({
            [load.relation]: (sub: AnyQuery) => {
                applyTerms(sub, load.terms ?? []);
                applyOrders(sub, load.orders);

                if (load.limit !== null) {
                    sub.limit(load.limit);
                }
            }
        });
    }
}

/**
 * Build a case's query on a starting query (User.query(), Post.query(), or a printer that writes the chain down), in
 * the order an application would write it.
 */
export function applyCase(q: AnyQuery, c: QueryCase): AnyQuery {
    if (c.trashed?.at === "start") {
        q[c.trashed.mode === "with" ? "withTrashed" : "onlyTrashed"]();
    }

    if (c.aggregatesFirst) {
        c.aggregates.forEach((aggregate) => applyAggregate(q, aggregate));
    }

    applyTerms(q, c.terms);

    if (!c.aggregatesFirst) {
        c.aggregates.forEach((aggregate) => applyAggregate(q, aggregate));
    }

    applyEager(q, c.eager);
    applyOrders(q, c.orders);

    if (c.trashed?.at === "end") {
        q[c.trashed.mode === "with" ? "withTrashed" : "onlyTrashed"]();
    }

    return q;
}

/**
 * A fresh folio query for a case, read nothing yet.
 */
export function buildQuery(c: QueryCase): AnyQuery {
    return applyCase(c.root === "users" ? User.query() : Post.query(), c);
}

// ------------------------------------------------------------------ writing a case down

/**
 * A value as TypeScript would write it.
 */
function written(value: unknown): string {
    if (value instanceof Date) {
        return `new Date("${value.toISOString()}")`;
    }

    if (typeof value === "function" && "printed" in value) {
        return String(value.printed);
    }

    if (typeof value === "function") {
        const inner = printer();

        (value as (q: AnyQuery) => unknown)(inner.query);

        return `(q) => q${inner.text()}`;
    }

    if (Array.isArray(value)) {
        return `[${value.map(written).join(", ")}]`;
    }

    if (value !== null && typeof value === "object") {
        return `{ ${Object.entries(value)
            .map(([key, v]) => `${/^[a-z_]\w*$/i.test(key) ? key : JSON.stringify(key)}: ${written(v)}`)
            .join(", ")} }`;
    }

    return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * A stand-in query that writes down every method called on it, closures included, so a case prints as the chain of
 * calls it makes.
 */
export function printer(): { query: AnyQuery; text(): string } {
    const parts: string[] = [];
    const query: AnyQuery = new Proxy(
        {},
        {
            get: (_target, name) => {
                if (typeof name !== "string" || name === "then") {
                    return undefined;
                }

                return (...args: unknown[]) => {
                    parts.push(`.${name}(${args.map(written).join(", ")})`);

                    return query;
                };
            }
        }
    );

    return { query, text: () => parts.join("") };
}

/**
 * The read at the end of a case's chain, as code.
 */
function writtenRead(read: Read): string {
    switch (read.type) {
        case "limit":
            return `${read.offset === null ? "" : `.offset(${read.offset})`}.limit(${read.limit}).get()`;
        case "forPage":
            return `.forPage(${read.page}, ${read.perPage}).get()`;
        case "paginate":
        case "simplePaginate":
            return `.${read.type}(${read.perPage}, ${read.page})`;
        case "cursor":
            return `.cursorPaginate(${read.perPage}, cursor) // every page${read.backwards ? ", then back" : ""}`;
        case "aggregate":
            return `.${read.fn}(${JSON.stringify(read.column)})`;
        case "pluck":
        case "value":
            return `.${read.type}(${JSON.stringify(read.column)})`;
        default:
            return `.${read.type}()`;
    }
}

/**
 * A case as the folio code it runs, such as `User.query().where("votes", ">", 10).orderBy("id").paginate(10, 2)`.
 */
export function writtenCase(c: QueryCase): string {
    const chain = printer();

    applyCase(chain.query, c);

    return `${c.root === "users" ? "User" : "Post"}.query()${chain.text()}${writtenRead(c.read)}`;
}
