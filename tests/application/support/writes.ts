import { db, Model, type DialectName, Collection } from "folio-orm";
import { Country, Order, Post, Role, RoleUser, User } from "#tests/support/models";
import {
    ApplicationData,
    centsToText,
    EXPIRY_LINE,
    LANGUAGES,
    NAMES,
    Random,
    STATUSES,
    textToCents,
    THEMES,
    WORDS,
    type CountryRow,
    type OrderRow,
    type PostRow,
    type RoleRow,
    type RoleUserRow,
    type UserRow,
    type UserSettings
} from "#tests/application/support/data";
import {
    compare,
    instant,
    or,
    and,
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
    type Features,
    type TableSpec,
    type Term
} from "#tests/application/support/queries";

/*
 * Random writes over the application data set, and the two readings of each: the folio code that runs the write, and
 * what the oracle works out it should do to the rows, in plain JavaScript on a copy of them. A case is one write or a
 * short run of two or three: query writes (update, increment, delete, restore, forceDelete, through a relation and
 * through a join), inserts and upserts, the find-or-create methods, writes through models, creates through relations
 * and writes to pivot tables. The tables are read back after each write and compared row by row and column by column;
 * a time the write set to now must fall inside the write's window, and a new row's id is read back by a value only it
 * has.
 */

// ------------------------------------------------------------------ models

/** The end of a trial: the expires_at the trialRoles relation writes into each link it makes. */
export const TRIAL_END = new Date("2030-06-30T12:00:00.000Z");

/**
 * Users as the parent of plain role links (no pivot class), with pivot filters in the relation definitions, and a
 * `touches` on roles: a write through `roles` moves the linked roles' updated_at on.
 */
export class Member extends Model.table("users") {
    static override readonly softDeletes = true;
    static override touches = ["roles"];

    declare roles: Collection<Role>;
    declare lastingRoles: Collection<Role>;
    declare expiringRoles: Collection<Role>;
    declare expiredRoles: Collection<Role>;
    declare trialRoles: Collection<Role>;

    /**
     * The member's roles, all of them and as the pivot filters see them.
     */
    relations() {
        return {
            roles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .withPivot("expires_at")
                .withTimestamps(),
            lastingRoles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .withPivot("expires_at")
                .withTimestamps()
                .wherePivotNull("expires_at"),
            expiringRoles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .withPivot("expires_at")
                .withTimestamps()
                .wherePivot("expires_at", ">", EXPIRY_LINE),
            expiredRoles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .withPivot("expires_at")
                .withTimestamps()
                .wherePivot("expires_at", "<=", EXPIRY_LINE),
            trialRoles: this.belongsToMany(() => Role, "role_user", "user_id", "role_id")
                .withPivot("expires_at")
                .withTimestamps()
                .withPivotValue("expires_at", TRIAL_END)
        };
    }
}

// ------------------------------------------------------------------ the state

/** The tables a write may change, which every case reads back. */
export type Watched = "users" | "posts" | "orders" | "roles" | "role_user" | "countries";

/** Every watched table. */
export const WATCHED: readonly Watched[] = ["users", "posts", "orders", "roles", "role_user", "countries"];

/** The rows of the watched tables as the oracle holds them, in the data set's shapes. */
export interface State {
    users: UserRow[];
    posts: PostRow[];
    orders: OrderRow[];
    roles: RoleRow[];
    role_user: RoleUserRow[];
    countries: CountryRow[];
}

/**
 * A time a write sets to now. Its value is read back from the database: it must fall inside the write's window, and
 * every time of the same group (one statement's now) must be the same instant.
 */
export class Stamp extends Date {
    readonly group: string;

    /**
     * A time to be read back, in a group.
     */
    constructor(group: string) {
        super(Number.NaN);
        this.group = group;
    }
}

/**
 * The oracle's copy of the seeded rows.
 */
export function stateOf(data: ApplicationData): State {
    return structuredClone({
        users: data.users,
        posts: data.posts,
        orders: data.orders,
        roles: data.roles,
        role_user: data.roleUsers,
        countries: data.countries
    });
}

/**
 * The state as an ApplicationData, with its lookups, so the read generator's conditions read the current rows: the
 * tables writes never change come from the seeded data.
 */
export function dataOf(state: State, seeded: ApplicationData): ApplicationData {
    const out = new ApplicationData();

    out.countries.push(...state.countries);
    out.users.push(...state.users);
    out.posts.push(...state.posts);
    out.videos.push(...seeded.videos);
    out.comments.push(...seeded.comments);
    out.tags.push(...seeded.tags);
    out.taggables.push(...seeded.taggables);
    out.roles.push(...state.roles);
    out.roleUsers.push(...state.role_user);
    out.orders.push(...state.orders);
    out.index();

    return out;
}

/** What the oracle needs while it works out a write. */
export interface WriteContext {
    dialect: DialectName;
    /** The current rows, as the conditions read them. */
    data: ApplicationData;
    /** A new id for a row the write inserts: negative, until the database's is read back. */
    newId(): number;
}

// ------------------------------------------------------------------ the tables, as they are compared

/** How a column's values compare: integers, exact decimal text, text, booleans, days, instants or JSON documents. */
export type Kind = "int" | "dec" | "text" | "bool" | "day" | "time" | "json";

/** One column of a watched table. */
interface Field {
    name: string;
    kind: Kind;
    /** Whether the model casts it, so it must reach JavaScript as its cast type on every database. */
    cast: boolean;
}

/** A watched table: its columns, how a row is keyed, and the value only a new row has, to read its id back by. */
interface Shape {
    fields: Field[];
    /** Whether rows have an id the database gives. */
    ids: boolean;
    key: (row: object) => string;
    natural: (row: object) => string;
}

/**
 * A column.
 */
function field(name: string, kind: Kind, cast = true): Field {
    return { name, kind, cast };
}

const TIMESTAMPS = [field("created_at", "time"), field("updated_at", "time")];

/** The watched tables. */
export const SHAPES: Record<Watched, Shape> = {
    users: {
        ids: true,
        fields: [
            field("id", "int"),
            field("name", "text"),
            field("email", "text"),
            field("password", "text"),
            field("country_id", "int"),
            field("settings", "json"),
            field("is_admin", "bool"),
            field("votes", "int"),
            field("balance", "dec"),
            field("status", "text"),
            field("born_on", "day"),
            field("deleted_at", "time"),
            ...TIMESTAMPS
        ],
        key: (row) => String((row as UserRow).id),
        natural: (row) => (row as UserRow).email
    },
    posts: {
        ids: true,
        fields: [
            field("id", "int"),
            field("user_id", "int"),
            field("title", "text"),
            field("body", "text"),
            field("published_at", "time", false),
            field("votes", "int"),
            ...TIMESTAMPS
        ],
        key: (row) => String((row as PostRow).id),
        natural: (row) => (row as PostRow).title
    },
    orders: {
        ids: true,
        fields: [field("id", "int"), field("user_id", "int"), field("total", "dec"), ...TIMESTAMPS],
        key: (row) => String((row as OrderRow).id),
        natural: (row) => {
            const created = (row as Record<string, unknown>).created_at;

            return String(created instanceof Date ? created.getTime() : created);
        }
    },
    roles: {
        ids: true,
        fields: [field("id", "int"), field("name", "text"), ...TIMESTAMPS],
        key: (row) => String((row as RoleRow).id),
        natural: (row) => (row as RoleRow).name
    },
    role_user: {
        ids: false,
        fields: [
            field("user_id", "int"),
            field("role_id", "int"),
            field("expires_at", "time"),
            field("created_at", "time", false),
            field("updated_at", "time", false)
        ],
        key: (row) => `${(row as RoleUserRow).user_id}:${(row as RoleUserRow).role_id}`,
        natural: (row) => `${(row as RoleUserRow).user_id}:${(row as RoleUserRow).role_id}`
    },
    countries: {
        ids: true,
        fields: [field("id", "int"), field("name", "text"), field("code", "text")],
        key: (row) => String((row as CountryRow).id),
        natural: (row) => (row as CountryRow).code
    }
};

/** A value as the comparison reads it: a number (instants in milliseconds), text, a boolean, a document, or null. */
export type Cell = number | string | boolean | null | Stamp | object;

/** A row as the comparison reads it. */
export type CanonicalRow = Record<string, Cell>;

/**
 * A state row's value for a column, as the comparison reads it (a Stamp stays a Stamp until it's read back).
 */
export function expectedCell(kind: Kind, value: unknown): Cell {
    if (value === null || value === undefined) {
        return null;
    }

    if (value instanceof Stamp) {
        return value;
    }

    switch (kind) {
        case "time":
            return (value as Date).getTime();
        case "day":
            return utcDay(value as Date);
        case "json":
            return structuredClone(value) as object;
        default:
            return value as Cell;
    }
}

/** Times on SQLite, which keeps them as text: 'YYYY-MM-DD HH:MM:SS', with milliseconds or without. */
const SQLITE_TIME = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(\.\d{1,3})?$/;

/**
 * A value as the database gave it, read the way the comparison reads it. On SQLite, which keeps dates and times as
 * text, text in another form than folio writes is a difference too: it would sort and compare wrongly.
 */
export function rawCell(kind: Kind, value: unknown, dialect: DialectName): Cell {
    if (value === null || value === undefined) {
        return null;
    }

    switch (kind) {
        case "int":
            return Number(value);
        case "dec":
            return typeof value === "string" ? value : centsToText(Math.round(Number(value) * 100));
        case "text":
            return String(value);
        case "bool":
            return value === true || value === 1 || value === "1";
        case "day": {
            if (value instanceof Date) {
                return utcDay(value);
            }

            const text = String(value);

            return dialect === "sqlite" && !/^\d{4}-\d{2}-\d{2}$/.test(text) ? `day text in another form: ${text}` : text.slice(0, 10);
        }
        case "time":
            if (dialect === "sqlite" && typeof value === "string" && !SQLITE_TIME.test(value)) {
                return `time text in another form: ${value}`;
            }

            return instant(value);
        case "json":
            return typeof value === "string" ? (JSON.parse(value) as object) : (value as object);
    }
}

/**
 * A model's attribute, read the way the comparison reads it. A column the model casts must come as its cast type on
 * every database: decimal text with its places, a boolean, a document, a Date (a date at midnight UTC).
 */
export function modelCell(f: Field, value: unknown): Cell {
    if (value === null || value === undefined) {
        return null;
    }

    // a column the model doesn't cast comes as the driver gives it: a time is compared as the instant it names
    if (!f.cast) {
        return f.kind === "time" ? instant(value) : (value as Cell);
    }

    const wrong = `${typeof value} ${shown(value)}, not the cast type`;

    switch (f.kind) {
        case "int":
            return typeof value === "number" ? value : wrong;
        case "dec":
            return typeof value === "string" && /^-?\d+\.\d{2}$/.test(value) ? value : wrong;
        case "text":
            return typeof value === "string" ? value : wrong;
        case "bool":
            return typeof value === "boolean" ? value : wrong;
        case "day":
            return value instanceof Date && value.getTime() % 86_400_000 === 0 ? utcDay(value) : wrong;
        case "time":
            return value instanceof Date ? value.getTime() : wrong;
        case "json":
            return typeof value === "object" ? (value as object) : wrong;
    }
}

/**
 * Whether two values the comparison reads are the same: documents key by key, everything else exactly.
 */
export function sameCell(a: unknown, b: unknown): boolean {
    if (Array.isArray(a) || Array.isArray(b)) {
        return Array.isArray(a) && Array.isArray(b) && a.length === b.length && a.every((item, i) => sameCell(item, b[i]));
    }

    if (a !== null && b !== null && typeof a === "object" && typeof b === "object") {
        const keys = Object.keys(a);

        return (
            keys.length === Object.keys(b).length &&
            keys.every((key) => sameCell((a as Record<string, unknown>)[key], (b as Record<string, unknown>)[key]))
        );
    }

    return a === b;
}

/**
 * A value as a difference prints it.
 */
export function shown(value: unknown): string {
    if (value instanceof Stamp) {
        return `now (${value.group})`;
    }

    if (value instanceof Date) {
        return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
    }

    if (typeof value === "number" && value > 1_000_000_000_000) {
        return `${value} (${new Date(value).toISOString()})`;
    }

    return value === undefined ? "undefined" : JSON.stringify(value, (_key, v) => (typeof v === "bigint" ? String(v) : v));
}

/**
 * A state row as the comparison reads it.
 */
export function canonical(table: Watched, row: object): CanonicalRow {
    const out: CanonicalRow = {};

    for (const f of SHAPES[table].fields) {
        out[f.name] = expectedCell(f.kind, (row as Record<string, unknown>)[f.name]);
    }

    return out;
}

/**
 * Every row of a watched table as the database holds it now, read the way the comparison reads it, by key.
 */
export async function readTable(table: Watched, dialect: DialectName): Promise<Map<string, CanonicalRow>> {
    const rows = (await db().selectFrom(table).selectAll().execute()) as Record<string, unknown>[];
    const shape = SHAPES[table];
    const out = new Map<string, CanonicalRow>();

    for (const row of rows) {
        const read: CanonicalRow = {};

        for (const f of shape.fields) {
            read[f.name] = rawCell(f.kind, row[f.name], dialect);
        }

        out.set(shape.key(read), read);
    }

    return out;
}

/** Where a write ran: the instants before and after it, as a time it set to now must fall between. */
export interface Window {
    from: number;
    to: number;
}

/**
 * Compare a watched table as the database holds it with the state, and list every difference. Along the way, a new
 * row of the state gets the id the database gave it (found by its natural value), and a Stamp the time read back.
 */
export function compareTable(
    out: string[],
    table: Watched,
    state: State,
    actual: Map<string, CanonicalRow>,
    before: ReadonlySet<string>,
    window: Window,
    groups: Map<string, number>
): void {
    const shape = SHAPES[table];
    const rows = state[table] as object[];
    const matched = new Map<object, CanonicalRow>();
    const used = new Set<string>();
    const fresh: object[] = [];

    for (const row of rows) {
        const id = (row as { id?: number }).id;

        if (shape.ids && id !== undefined && id < 0) {
            fresh.push(row);

            continue;
        }

        const key = shape.key(row);
        const found = actual.get(key);

        if (!found) {
            out.push(`${table} ${key}: missing`);

            continue;
        }

        matched.set(row, found);
        used.add(key);
    }

    // the rows left over are new: each one is the new row of the state with the same natural value
    const unclaimed = new Map<string, CanonicalRow[]>();

    for (const [key, row] of actual) {
        if (used.has(key)) {
            continue;
        }

        if (before.has(key)) {
            out.push(`${table} ${key}: should be gone, but is there`);

            continue;
        }

        const natural = shape.natural(row);
        const list = unclaimed.get(natural) ?? [];

        list.push(row);
        unclaimed.set(natural, list);
    }

    for (const row of fresh) {
        const natural = shape.natural(row);
        const found = unclaimed.get(natural)?.shift();

        if (!found) {
            out.push(`${table}: the new row [${natural}] is missing`);

            continue;
        }

        (row as { id: number }).id = found.id as number;
        matched.set(row, found);
    }

    for (const [natural, list] of unclaimed) {
        for (const row of list) {
            out.push(`${table} ${shape.key(row)}: a row that shouldn't be there [${natural}]`);
        }
    }

    for (const [row, found] of matched) {
        compareRow(out, table, row, found, window, groups);
    }
}

/**
 * Compare one row, column by column; a Stamp takes the time read back once it's checked against the window.
 */
function compareRow(out: string[], table: Watched, row: object, found: CanonicalRow, window: Window, groups: Map<string, number>): void {
    const shape = SHAPES[table];
    const values = row as Record<string, unknown>;

    for (const f of shape.fields) {
        const want = expectedCell(f.kind, values[f.name]);
        const got = found[f.name];
        const label = `${table} ${shape.key(row)} ${f.name}`;

        if (want instanceof Stamp) {
            if (typeof got !== "number" || got < window.from || got > window.to) {
                out.push(
                    `${label}: expected now (${new Date(window.from).toISOString()} to ${new Date(window.to).toISOString()}), got ${shown(got)}`
                );
            } else if (groups.has(want.group) && groups.get(want.group) !== got) {
                out.push(`${label}: expected the same now as the rest of [${want.group}], ${shown(groups.get(want.group))}, got ${shown(got)}`);
            }

            if (typeof got === "number") {
                groups.set(want.group, groups.get(want.group) ?? got);
                values[f.name] = new Date(got);
            }

            continue;
        }

        if (!sameCell(got, want)) {
            out.push(`${label}: expected ${shown(want)}, got ${shown(got)}`);
        }
    }
}

/**
 * Compare a model's attributes with its row as the database holds it: every column the model holds must hold the
 * row's value, as its cast gives it. A complete model holds every column.
 */
export function compareModel(
    out: string[],
    label: string,
    model: AnyQuery,
    table: Watched,
    found: CanonicalRow | undefined,
    complete: boolean
): void {
    if (!model || typeof model.getAttributes !== "function") {
        out.push(`${label}: expected a model, got ${shown(model)}`);

        return;
    }

    if (!found) {
        out.push(`${label}: its row isn't in the table`);

        return;
    }

    const attributes = model.getAttributes() as Record<string, unknown>;

    for (const f of SHAPES[table].fields) {
        if (!(f.name in attributes)) {
            if (complete) {
                out.push(`${label} ${f.name}: missing from the model, the row has ${shown(found[f.name])}`);
            }

            continue;
        }

        const got = modelCell(f, attributes[f.name]);

        if (!sameCell(got, found[f.name])) {
            out.push(`${label} ${f.name}: the model holds ${shown(got)}, the row ${shown(found[f.name])}`);
        }
    }
}

// ------------------------------------------------------------------ values written

/**
 * A date column's value as a write gives it, as the state holds it: midnight UTC of its day.
 */
function asDay(value: unknown): Date | null {
    if (value === null || value === undefined) {
        return null;
    }

    return new Date(`${value instanceof Date ? utcDay(value) : String(value).slice(0, 10)}T00:00:00.000Z`);
}

/**
 * A time column's value as a write gives it: a Date, or 'YYYY-MM-DD HH:MM:SS' read as UTC.
 */
function asTime(value: unknown): Date | null {
    if (value === null || value === undefined) {
        return null;
    }

    if (value instanceof Date) {
        return value;
    }

    return new Date(instant(value)!);
}

/**
 * A decimal column's value as a write gives it, as exact text with two places.
 */
function asDecimal(value: unknown): string {
    return centsToText(textToCents(value as string | number));
}

/**
 * Set one column of a state row to a value a write gives, in the form the state holds: a JSON path sets one key of
 * the document, and makes the document when there's none.
 */
export function assign(table: Watched, row: object, column: string, value: unknown): void {
    const values = row as Record<string, unknown>;

    if (column.includes("->")) {
        const [base, key] = column.split("->") as [string, string];
        const doc = (values[base] ?? {}) as Record<string, unknown>;

        values[base] = { ...doc, [key]: value instanceof Date ? value.toISOString() : structuredClone(value) };

        return;
    }

    if (value instanceof Stamp) {
        values[column] = value;

        return;
    }

    const f = SHAPES[table].fields.find((item) => item.name === column);

    if (!f) {
        throw new Error(`The ${table} table has no column [${column}] in the oracle.`);
    }

    switch (f.kind) {
        case "day":
            values[column] = asDay(value);
            break;
        case "time":
            values[column] = asTime(value);
            break;
        case "dec":
            values[column] = asDecimal(value);
            break;
        case "json":
            values[column] = value === null ? null : structuredClone(value);
            break;
        default:
            values[column] = value;
    }
}

/**
 * Add an amount to a numeric column of a state row (a decimal exactly, in cents).
 */
export function addTo(table: Watched, row: object, column: string, amount: number | string, sign: 1 | -1): void {
    const values = row as Record<string, unknown>;
    const f = SHAPES[table].fields.find((item) => item.name === column)!;

    if (f.kind === "dec") {
        values[column] = centsToText(textToCents(values[column] as string) + sign * textToCents(amount));
    } else {
        values[column] = (values[column] as number) + sign * Number(amount);
    }
}

/** The columns a new row of each table gets from the database when an insert leaves them out. */
const DEFAULTS: Record<Watched, Record<string, unknown>> = {
    users: {
        password: null,
        country_id: null,
        settings: null,
        is_admin: false,
        votes: 0,
        balance: "0.00",
        status: "active",
        born_on: null,
        deleted_at: null
    },
    posts: { body: null, published_at: null, votes: 0 },
    orders: {},
    roles: { created_at: null, updated_at: null },
    role_user: { expires_at: null, created_at: null, updated_at: null },
    countries: {}
};

/**
 * A new state row: the table's defaults, then the values given, in the state's form.
 */
export function newRow(table: Watched, values: Record<string, unknown>, id: number | null): Record<string, unknown> {
    const row: Record<string, unknown> = { ...structuredClone(DEFAULTS[table]) };

    if (id !== null) {
        row.id = id;
    }

    for (const [column, value] of Object.entries(values)) {
        if (value !== undefined) {
            assign(table, row, column, value);
        }
    }

    return row;
}

/** The columns each model may fill. */
export const FILLABLE: Record<"users" | "posts" | "orders" | "roles", readonly string[]> = {
    users: User.fillable as readonly string[],
    posts: Post.fillable as readonly string[],
    orders: Order.fillable as readonly string[],
    roles: Role.fillable as readonly string[]
};

/**
 * Only the values a model's fill() keeps: those of fillable columns, and of a JSON key inside a fillable column.
 */
export function fillable(table: keyof typeof FILLABLE, values: Record<string, unknown>): Record<string, unknown> {
    return Object.fromEntries(Object.entries(values).filter(([key, value]) => value !== undefined && FILLABLE[table].includes(key.split("->")[0]!)));
}

/**
 * Whether a value given to a model is the one it holds, as its cast compares them (the save is then not dirty).
 */
export function sameValue(table: Watched, row: object, column: string, value: unknown): boolean {
    const f = SHAPES[table].fields.find((item) => item.name === column);

    if (!f || column.includes("->")) {
        return false;
    }

    const copy: Record<string, unknown> = {};

    assign(table, copy, column, value);

    return sameCell(expectedCell(f.kind, copy[column]), expectedCell(f.kind, (row as Record<string, unknown>)[column]));
}

// ------------------------------------------------------------------ writing code down

/**
 * A value as TypeScript would write it.
 */
export function literal(value: unknown): string {
    if (value instanceof Date) {
        return `new Date("${value.toISOString()}")`;
    }

    if (Array.isArray(value)) {
        return `[${value.map(literal).join(", ")}]`;
    }

    if (value !== null && typeof value === "object") {
        const entries = Object.entries(value);

        return `{ ${entries.map(([key, v]) => `${/^[a-z_]\w*$/i.test(key) ? key : JSON.stringify(key)}: ${literal(v)}`).join(", ")} }`;
    }

    return value === undefined ? "undefined" : JSON.stringify(value);
}

/**
 * A chain of calls on a starting query, as code: `User.query()` and what the chain adds.
 */
export function chain(root: string, apply: (q: AnyQuery) => unknown): string {
    const p = printer();

    apply(p.query);

    return `${root}${p.text()}`;
}

// ------------------------------------------------------------------ steps

/** What a step's call gave back: its value, and the models it handed back or wrote, to hold up against their rows. */
export interface Returned {
    value: unknown;
    models: AnyQuery[];
}

/** A model a step hands back, and the state row it should hold. */
export interface ModelCheck {
    table: Watched;
    /** The state row, or null when the row is gone. */
    row: object | null;
    /** Whether the model holds every column (after an insert on MySQL, a model holds what it sent and its key). */
    complete: boolean;
    /** What wasRecentlyCreated should be, or null when it isn't checked. */
    created: boolean | null;
}

/** A write whose rows the database may pick (a limit with no order): the rows it may pick, and how many. */
export interface Choice {
    table: Watched;
    candidates: object[];
    count: number;
    /** Work the write out on the rows the database picked. */
    apply(chosen: object[]): void;
}

/** What the oracle works out a step should do. */
export interface Expectation {
    /** Whether the call should throw (and change nothing). */
    throws: boolean;
    /** Check the value the call returned, noting each difference. */
    value(actual: unknown, out: string[]): void;
    /** The models the call hands back, in order. */
    models: ModelCheck[];
    choice: Choice | null;
}

/** One generated write. */
export interface Step {
    /** The folio code, as an application would write it. */
    code: string;
    /** The tables the write may change. */
    tables: readonly Watched[];
    /** Run the write. */
    run: () => Promise<Returned>;
    /** Work the write out on the state, in place. */
    expect: (state: State, ctx: WriteContext) => Expectation;
}

/** One generated case: a write, or a short run of them. */
export interface WriteCase {
    steps: Step[];
}

/**
 * A check that the call returned exactly this value.
 */
function returns(expected: unknown, label = "returned"): (actual: unknown, out: string[]) => void {
    return (actual, out) => {
        if (!sameCell(actual, expected)) {
            out.push(`${label}: expected ${shown(expected)}, got ${shown(actual)}`);
        }
    };
}

/**
 * The expectation of a call that returns a value and hands back these models.
 */
function outcome(value: (actual: unknown, out: string[]) => void, models: ModelCheck[] = [], choice: Choice | null = null): Expectation {
    return { throws: false, value, models, choice };
}

/**
 * The expectation of a call that throws and changes nothing.
 */
function failure(): Expectation {
    return { throws: true, value: () => undefined, models: [], choice: null };
}

// ------------------------------------------------------------------ generating: shared pieces

/** What generating a step needs. */
interface Gen {
    random: Random;
    data: ApplicationData;
    features: Features;
    dialect: DialectName;
    /** Whether this is the case's last step (the only one that may delete users for good). */
    last: boolean;
    /** A number only this value of the case has. */
    unique: () => number;
}

/** Instants around the data set's own. */
const EARLY = new Date("2022-10-01T00:00:00.000Z");
const LATE = new Date("2026-03-01T00:00:00.000Z");

/**
 * A time to write: a Date, or now and then the text folio writes times in, 'YYYY-MM-DD HH:MM:SS' (UTC).
 */
function timeValue(g: Gen, from = EARLY, to = LATE): Date | string {
    const when = g.random.instant(from, to);

    return g.random.chance(0.2) ? when.toISOString().slice(0, 19).replace("T", " ") : when;
}

/**
 * A day to write into a date column: a Date at any time of its UTC day, or the day as text.
 */
function dayValue(g: Gen): Date | string | null {
    if (g.random.chance(0.15)) {
        return null;
    }

    const day = g.random.instant(new Date("1950-01-01T00:00:00.000Z"), new Date("2008-12-31T00:00:00.000Z"));

    return g.random.chance(0.5) ? utcDay(day) : new Date(Date.parse(`${utcDay(day)}T00:00:00.000Z`) + g.random.int(0, 86_399) * 1000);
}

/**
 * A decimal to write: exact text with two places, or now and then a number.
 */
function decimalValue(g: Gen, low: number, high: number): string | number {
    const cents = g.random.int(low, high);

    return g.random.chance(0.75) ? centsToText(cents) : cents / 100;
}

/**
 * A settings document, or null.
 */
function settingsValue(g: Gen): UserSettings | null {
    if (g.random.chance(0.15)) {
        return null;
    }

    return {
        theme: g.random.pick(THEMES),
        languages: g.random.sample(LANGUAGES, g.random.int(1, 3)).sort(),
        notifications: g.random.chance(0.5)
    };
}

/**
 * A live user of the seeded data.
 */
function liveUser(g: Gen): UserRow {
    return g.random.pick(g.data.liveUsers());
}

/** The values a write may give each table's columns. */
const VALUES: Record<"users" | "posts" | "orders" | "roles", Record<string, (g: Gen) => unknown>> = {
    users: {
        status: (g) => g.random.pick([...STATUSES, "pending"]),
        votes: (g) => g.random.int(0, 100),
        name: (g) => g.random.pick(NAMES),
        is_admin: (g) => g.random.chance(0.5),
        balance: (g) => decimalValue(g, -20_000, 500_000),
        born_on: (g) => dayValue(g),
        settings: (g) => settingsValue(g),
        "settings->theme": (g) => g.random.pick(THEMES),
        "settings->notifications": (g) => g.random.chance(0.5),
        "settings->languages": (g) => g.random.sample(LANGUAGES, g.random.int(1, 2)).sort(),
        country_id: (g) => (g.random.chance(0.15) ? null : g.random.pick(g.data.countries).id)
    },
    posts: {
        title: (g) => `Edited ${g.random.pick(WORDS)} ${g.unique()}`,
        body: (g) => (g.random.chance(0.2) ? null : `About ${g.random.sample(WORDS, 3).join(" ")}`),
        published_at: (g) => (g.random.chance(0.2) ? null : timeValue(g)),
        votes: (g) => g.random.int(0, 50),
        user_id: (g) => liveUser(g).id
    },
    orders: {
        total: (g) => decimalValue(g, 100, 99_999),
        user_id: (g) => liveUser(g).id
    },
    roles: {
        name: (g) => `${g.random.pick(WORDS)}-${g.unique()}`
    }
};

/**
 * Values for some columns of a table: `count` of them, never a JSON column beside a key inside it.
 */
function pickValues(g: Gen, table: keyof typeof VALUES, count: number, leaveOut: readonly string[] = []): Record<string, unknown> {
    const pool = VALUES[table];
    const out: Record<string, unknown> = {};

    for (const key of g.random.shuffle(Object.keys(pool))) {
        if (Object.keys(out).length >= count || leaveOut.includes(key)) {
            continue;
        }

        const base = key.split("->")[0]!;

        // a document and a key inside it can't be set at once
        if (Object.keys(out).some((other) => other !== key && other.split("->")[0] === base && (other === base || key === base))) {
            continue;
        }

        out[key] = pool[key]!(g);
    }

    return out;
}

/**
 * Conditions for a query over some rows, from the read generator: tried a few times for conditions that several rows
 * meet and several don't (or, for a few rows, at least one each way). With `allowNone`, no conditions at all is kept.
 */
function pickTerms(g: Gen, spec: TableSpec, rows: readonly object[], exists: boolean, allowNone: boolean): Term[] {
    const context = { data: g.data, dialect: g.dialect, aggregates: new Map() };
    const least = rows.length >= 20 ? 2 : 1;
    let terms: Term[] = [];

    for (let attempt = 0; attempt < 12; attempt++) {
        const next = generateTerms(g.random, g.data, { table: spec, depth: 0, relations: 0, aliases: [], exists }, g.features);

        if (g.features.has("empty-list-in-relation") && emptyListInRelation(next)) {
            continue;
        }

        terms = next;

        if (!terms.length) {
            if (allowNone) {
                return terms;
            }

            continue;
        }

        const matched = rows.filter((row) => truthOf(terms, row, spec, context) === true).length;

        if (matched >= least && rows.length - matched >= least) {
            return terms;
        }
    }

    return terms;
}

/**
 * Whether a relation filter among the conditions holds an empty list, at any depth.
 */
function emptyListInRelation(terms: readonly Term[], inside = false): boolean {
    return terms.some(({ condition }) => {
        switch (condition.type) {
            case "in":
                return inside && !condition.values.length;
            case "has":
                return emptyListInRelation(condition.terms ?? [], true);
            case "group":
            case "tap":
                return emptyListInRelation(condition.terms, inside);
            case "when":
                return emptyListInRelation([...condition.terms, ...(condition.otherwise ?? [])], inside);
            default:
                return false;
        }
    });
}

/**
 * Whether a row meets conditions, on the current rows.
 */
function meets(terms: readonly Term[], row: object, spec: TableSpec, ctx: WriteContext): boolean {
    return truthOf(terms, row, spec, { data: ctx.data, dialect: ctx.dialect, aggregates: new Map() }) === true;
}

/**
 * Whether a role link row meets conditions and pivot filters added after them in one chain: runs of AND, joined by
 * OR, as SQL reads `a or b and pivot`.
 */
function chainTruth(terms: readonly Term[], filters: readonly PivotFilter[], row: object, spec: TableSpec, ctx: WriteContext): boolean {
    const context = { data: ctx.data, dialect: ctx.dialect, aggregates: new Map() };
    const items: { joiner: "and" | "or"; truth: () => Truth }[] = [
        ...inline(terms).map((term) => ({ joiner: term.joiner, truth: () => truthOf([{ ...term, joiner: "and" }], row, spec, context) })),
        ...filters.map((filter) => ({ joiner: filter.joiner, truth: () => filter.truth((row as { link: RoleUserRow }).link) }))
    ];
    const runs: (typeof items)[] = [];

    items.forEach((item, i) => {
        if (i === 0 || item.joiner === "or") {
            runs.push([]);
        }

        runs[runs.length - 1]!.push(item);
    });

    return or(runs.map((run) => and(run.map((item) => item.truth())))) === true;
}

/** One key of a write's order. */
interface OrderKey {
    column: string;
    direction: Direction;
    form: "orderBy" | "orderByDesc" | "latest" | "oldest";
}

/** A write's order, limit and offset. */
interface Paging {
    order: OrderKey[];
    limit: number | null;
    offset: number | null;
}

/** The columns each table's writes may order by (a key that compares the same on every database). */
const SORTABLE: Record<"users" | "posts" | "orders" | "roles", readonly string[]> = {
    users: ["name", "country_id", "is_admin", "votes", "balance", "status", "born_on", "created_at", "settings->theme"],
    posts: ["user_id", "published_at", "votes", "created_at"],
    orders: ["user_id", "total", "created_at"],
    roles: ["name"]
};

/**
 * How a row is sorted by a column: numbers, cents, text, days, instants, 0 and 1, or a key of the settings.
 */
function sortValue(table: Watched, column: string): (row: object) => Sortable {
    if (column === "settings->theme") {
        return (row) => ((row as UserRow).settings?.theme as string | undefined) ?? null;
    }

    const name = column.split(".").pop()!;
    const f = SHAPES[table].fields.find((item) => item.name === name)!;

    return (row) => {
        const value = (row as Record<string, unknown>)[name];

        if (value === null || value === undefined) {
            return null;
        }

        switch (f.kind) {
            case "dec":
                return textToCents(value as string);
            case "time":
                return (value as Date).getTime();
            case "day":
                return utcDay(value as Date);
            case "bool":
                return value ? 1 : 0;
            default:
                return value as Sortable;
        }
    };
}

/**
 * An order for a write: one or two keys, and the id last so it tells every row apart.
 */
function pickOrder(g: Gen, table: "users" | "posts" | "orders" | "roles"): OrderKey[] {
    const keys: OrderKey[] = [];

    for (const column of g.random.sample(SORTABLE[table], g.random.int(1, 2))) {
        const direction = g.random.pick(["asc", "desc"] as const);
        const dated = column === "created_at" && g.random.chance(0.3);
        const form = dated ? (direction === "desc" ? "latest" : "oldest") : direction === "desc" && g.random.chance(0.3) ? "orderByDesc" : "orderBy";

        keys.push({ column, direction, form });
    }

    const direction = g.random.pick(["asc", "desc"] as const);

    keys.push({ column: "id", direction, form: "orderBy" });

    return keys;
}

/**
 * A write's order and limit: none, an order only, an order with a limit (and an offset now and then), or with
 * `free` a limit with no order, which leaves the database to pick the rows.
 */
function pickPaging(g: Gen, table: "users" | "posts" | "orders" | "roles", free: boolean): Paging {
    const shape = g.random.weighted([
        ["none", 45],
        ["ordered", 12],
        ["limited", 28],
        ["free", free ? 15 : 0]
    ] as const);

    if (shape === "none") {
        return { order: [], limit: null, offset: null };
    }

    if (shape === "free") {
        return { order: [], limit: g.random.int(1, 5), offset: null };
    }

    const order = pickOrder(g, table);

    if (shape === "ordered") {
        return { order, limit: null, offset: null };
    }

    return { order, limit: g.random.int(1, 6), offset: g.random.chance(0.3) ? g.random.int(1, 4) : null };
}

/**
 * Add an order, an offset and a limit to a query.
 */
function applyPaging(q: AnyQuery, paging: Paging): void {
    for (const key of paging.order) {
        if (key.form === "orderByDesc") {
            q.orderByDesc(key.column);
        } else if (key.form === "latest" || key.form === "oldest") {
            q[key.form](key.column);
        } else {
            q.orderBy(key.column, key.direction);
        }
    }

    if (paging.offset !== null) {
        q.offset(paging.offset);
    }

    if (paging.limit !== null) {
        q.limit(paging.limit);
    }
}

/**
 * The rows a write's order and limit pick, with this database's NULL order.
 */
function paged<T extends object>(rows: readonly T[], paging: Paging, read: (key: OrderKey) => (row: T) => Sortable, dialect: DialectName): T[] {
    if (!paging.order.length) {
        return [...rows];
    }

    const keys: SortKey<T>[] = paging.order.map((key) => ({ value: read(key), direction: key.direction }));
    const sorted = sortRows(rows, keys, dialect);
    const start = paging.offset ?? 0;

    return paging.limit === null ? sorted.slice(start) : sorted.slice(start, start + paging.limit);
}

/** Soft-deleted rows asked for: with the others, only them, or left out again after withTrashed(). */
type Trashed = { mode: "with" | "only" | "without"; at: "start" | "end" } | null;

/**
 * A soft-delete switch, now and then.
 */
function pickTrashed(g: Gen, chance = 0.35): Trashed {
    if (!g.random.chance(chance)) {
        return null;
    }

    return {
        mode: g.random.weighted([
            ["with", 45],
            ["only", 40],
            ["without", 15]
        ] as const),
        at: g.random.chance(0.3) ? "end" : "start"
    };
}

/**
 * Add a soft-delete switch where it goes in the chain: withTrashed() … withoutTrashed() for "without".
 */
function applyTrashed(q: AnyQuery, trashed: Trashed, at: "start" | "end"): void {
    if (!trashed) {
        return;
    }

    if (trashed.mode === "without") {
        q[at === "start" ? "withTrashed" : "withoutTrashed"]();

        return;
    }

    if (trashed.at === at) {
        q[trashed.mode === "with" ? "withTrashed" : "onlyTrashed"]();
    }
}

/**
 * Whether a user row is in a query with this switch: live rows, every row, or the trashed ones.
 */
function inScope(row: UserRow, trashed: Trashed): boolean {
    if (trashed?.mode === "with") {
        return true;
    }

    return trashed?.mode === "only" ? row.deleted_at !== null : row.deleted_at === null;
}

/**
 * Remove rows from a state table.
 */
function remove(state: State, table: Watched, rows: readonly object[]): void {
    const gone = new Set(rows);
    const list = state[table] as object[];

    list.splice(0, list.length, ...list.filter((row) => !gone.has(row)));
}

/**
 * A user row of the state by id, if it's there.
 */
function userIn(state: State, id: number): UserRow | undefined {
    return state.users.find((row) => row.id === id);
}

/**
 * Wrap code in a switch that runs it without timestamps or touches, as text.
 */
function wrapped(wrapper: string | null, body: string): string {
    return wrapper === null ? body : `await ${wrapper}(async () => {\n    ${body.replace(/\n/g, "\n    ")}\n});`;
}

// ------------------------------------------------------------------ query writes

/** A mass write's method. */
type QueryMethod = "update" | "increment" | "decrement" | "incrementEach" | "decrementEach" | "delete" | "forceDelete" | "restore";

/** Where a mass write starts: a model's query or a relation query. */
interface Root {
    table: "users" | "posts" | "orders" | "roles";
    spec: TableSpec;
    /** Code that loads the relation's parent. */
    setup: string;
    /** The starting query, as code. */
    start: string;
    open: () => Promise<AnyQuery>;
    /** The rows the query reaches before its conditions, trashed ones included: a relation's rows. */
    reach: (state: State, data: ApplicationData) => object[];
    /** The seeded rows it reaches, for picking conditions. */
    seeded: object[];
    /** The row a reached row writes: a role link's role. */
    target: (row: object) => object;
    softDeletes: boolean;
    /** Whether the query joins a pivot table (a pivot relation). */
    pivot: boolean;
    timestamps: boolean;
}

/**
 * The roots mass writes start from: the users', posts' and orders' queries, and relation queries of a user, a country
 * and a role.
 */
function pickRoot(g: Gen): Root {
    const kind = g.random.weighted([
        ["users", 30],
        ["posts", 18],
        ["orders", 10],
        ["userPosts", 14],
        ["userOrders", 6],
        ["countryUsers", 8],
        ["roleUsers", 8],
        ["userRoles", 6]
    ] as const);

    switch (kind) {
        case "users":
            return modelRoot(
                "users",
                TABLES.users,
                "User",
                () => User.query(),
                (state) => state.users,
                g.data.users,
                true
            );
        case "posts":
            return modelRoot(
                "posts",
                TABLES.posts,
                "Post",
                () => Post.query(),
                (state) => state.posts,
                g.data.posts,
                false
            );
        case "orders":
            return modelRoot(
                "orders",
                TABLES.orders,
                "Order",
                () => Order.query(),
                (state) => state.orders,
                g.data.orders,
                false
            );
        case "userPosts":
        case "userOrders": {
            const table = kind === "userPosts" ? "posts" : "orders";
            const owners = g.data.users.filter((row) => (table === "posts" ? g.data.postsOf(row.id) : g.data.ordersOf(row.id)).length >= 4);
            const owner = g.random.pick(owners);
            const seeded = table === "posts" ? g.data.postsOf(owner.id) : g.data.ordersOf(owner.id);

            return {
                table,
                spec: TABLES[table],
                setup: `const user = await User.withTrashed().findOrFail(${owner.id});\n`,
                start: `user.related("${table}")`,
                open: async () => ((await User.withTrashed().findOrFail(owner.id)) as AnyQuery).related(table),
                reach: (state) => (state[table] as (PostRow | OrderRow)[]).filter((row) => row.user_id === owner.id),
                seeded,
                target: (row) => row,
                softDeletes: false,
                pivot: false,
                timestamps: true
            };
        }
        case "countryUsers": {
            const country = g.random.pick(g.data.countries);

            return {
                table: "users",
                spec: TABLES.users,
                setup: `const country = await Country.findOrFail(${country.id});\n`,
                start: `country.related("users")`,
                open: async () => ((await Country.findOrFail(country.id)) as AnyQuery).related("users"),
                reach: (state) => state.users.filter((row) => row.country_id === country.id),
                seeded: g.data.usersOf(country.id),
                target: (row) => row,
                softDeletes: true,
                pivot: false,
                timestamps: true
            };
        }
        case "roleUsers": {
            const role = g.random.pick(g.data.roles);
            const holders = (state: { role_user: RoleUserRow[]; users: UserRow[] }) =>
                state.role_user
                    .filter((link) => link.role_id === role.id)
                    .map((link) => state.users.find((row) => row.id === link.user_id))
                    .filter((row): row is UserRow => row !== undefined);

            return {
                table: "users",
                spec: TABLES.users,
                setup: `const role = await Role.findOrFail(${role.id});\n`,
                start: `role.related("users")`,
                open: async () => ((await Role.findOrFail(role.id)) as AnyQuery).related("users"),
                reach: (state) => holders(state),
                seeded: holders({ role_user: g.data.roleUsers, users: g.data.users }),
                target: (row) => row,
                softDeletes: true,
                pivot: true,
                timestamps: true
            };
        }
        case "userRoles": {
            const owner = g.random.pick(g.data.users.filter((row) => g.data.rolesOf(row.id).length >= 2));

            return {
                table: "roles",
                spec: TABLES.roles,
                setup: `const user = await User.withTrashed().findOrFail(${owner.id});\n`,
                start: `user.related("roles")`,
                open: async () => ((await User.withTrashed().findOrFail(owner.id)) as AnyQuery).related("roles"),
                reach: (_state, data) => data.rolesOf(owner.id),
                seeded: g.data.rolesOf(owner.id),
                target: (row) => (row as { role: RoleRow }).role,
                softDeletes: false,
                pivot: true,
                timestamps: true
            };
        }
    }
}

/**
 * A model's own query as a root.
 */
function modelRoot(
    table: "users" | "posts" | "orders",
    spec: TableSpec,
    name: string,
    open: () => AnyQuery,
    reach: (state: State) => object[],
    seeded: object[],
    softDeletes: boolean
): Root {
    return {
        table,
        spec,
        setup: "",
        start: `${name}.query()`,
        open: async () => open(),
        reach,
        seeded,
        target: (row) => row,
        softDeletes,
        pivot: false,
        timestamps: true
    };
}

/** The arguments of a mass write. */
interface WriteArgs {
    values: Record<string, unknown>;
    column: string;
    amount: number | string | undefined;
    amounts: Record<string, number | string>;
    extra: Record<string, unknown> | null;
}

/** The numeric columns each table's writes step. */
const STEPPED: Record<"users" | "posts" | "orders" | "roles", readonly string[]> = {
    users: ["votes", "balance"],
    posts: ["votes"],
    orders: ["total"],
    roles: []
};

/**
 * An amount to add to a column: whole numbers for integers, exact text or a number for decimals.
 */
function amountFor(g: Gen, table: Watched, column: string): number | string {
    const f = SHAPES[table].fields.find((item) => item.name === column)!;

    if (f.kind === "dec") {
        return decimalValue(g, -300, 900);
    }

    return g.random.chance(0.15) ? String(g.random.int(1, 9)) : g.random.int(1, 9);
}

/**
 * The arguments for a mass write's method.
 */
function pickArgs(g: Gen, table: "users" | "posts" | "orders" | "roles", method: QueryMethod): WriteArgs {
    const args: WriteArgs = { values: {}, column: "", amount: undefined, amounts: {}, extra: null };

    if (method === "update") {
        args.values = pickValues(
            g,
            table,
            g.random.weighted([
                [1, 45],
                [2, 35],
                [3, 20]
            ] as const)
        );

        // an undefined value leaves its column alone; with nothing else to set, nothing is written
        if (g.random.chance(0.06)) {
            const key = Object.keys(args.values)[0]!;

            args.values = g.random.chance(0.5)
                ? { [key]: undefined }
                : { ...args.values, [`${g.random.pick(Object.keys(VALUES[table]))}`]: undefined };
        }

        if (table !== "roles" && g.random.chance(0.05)) {
            args.values.updated_at = timeValue(g);
        }

        return args;
    }

    if (method === "increment" || method === "decrement") {
        args.column = g.random.pick(STEPPED[table]);
        args.amount = g.random.chance(0.25) ? undefined : amountFor(g, table, args.column);
    } else if (method === "incrementEach" || method === "decrementEach") {
        for (const column of STEPPED[table]) {
            args.amounts[column] = amountFor(g, table, column);
        }
    } else {
        return args;
    }

    // extra columns to set in the same update; an increment then names its amount
    if (g.random.chance(0.4)) {
        args.extra = pickValues(g, table, g.random.int(1, 2), STEPPED[table]);

        if (method === "increment" || method === "decrement") {
            args.amount ??= amountFor(g, table, args.column);
        }
    }

    return args;
}

/**
 * Call a mass write's method on a query, with its arguments as an application would pass them.
 */
function callWrite(q: AnyQuery, method: QueryMethod, args: WriteArgs): AnyQuery {
    switch (method) {
        case "update":
            return q.update(args.values);
        case "increment":
        case "decrement":
            if (args.extra) {
                return q[method](args.column, args.amount, args.extra);
            }

            return args.amount === undefined ? q[method](args.column) : q[method](args.column, args.amount);
        case "incrementEach":
        case "decrementEach":
            return args.extra ? q[method](args.amounts, args.extra) : q[method](args.amounts);
        default:
            return q[method]();
    }
}

/**
 * Work a mass write out on the rows it picked. Each statement's now is one Stamp, shared by every row it writes.
 */
function writeRows(state: State, table: Watched, method: QueryMethod, args: WriteArgs, rows: readonly object[], timestamps: boolean): void {
    const given = Object.fromEntries(Object.entries(args.values).filter(([, value]) => value !== undefined));

    if (method === "update" && !Object.keys(given).length) {
        return;
    }

    if (method === "delete" && table !== "users") {
        remove(state, table, rows);

        return;
    }

    if (method === "forceDelete") {
        remove(state, table, rows);

        return;
    }

    const updated = timestamps && table !== "role_user" ? new Stamp(`${method} updated_at`) : null;
    const deleted = new Stamp("delete deleted_at");

    for (const row of rows) {
        switch (method) {
            case "update":
                for (const [column, value] of Object.entries(given)) {
                    assign(table, row, column, value);
                }

                break;
            case "increment":
            case "decrement":
                addTo(table, row, args.column, args.amount ?? 1, method === "increment" ? 1 : -1);
                break;
            case "incrementEach":
            case "decrementEach":
                for (const [column, amount] of Object.entries(args.amounts)) {
                    addTo(table, row, column, amount, method === "incrementEach" ? 1 : -1);
                }

                break;
            case "delete":
                assign(table, row, "deleted_at", deleted);
                break;
            case "restore":
                assign(table, row, "deleted_at", null);
                break;
        }

        for (const [column, value] of Object.entries(args.extra ?? {})) {
            if (value !== undefined) {
                assign(table, row, column, value);
            }
        }

        const explicit = "updated_at" in given || "updated_at" in (args.extra ?? {});

        if (updated && !explicit) {
            assign(table, row, "updated_at", updated);
        }
    }
}

/**
 * The rows a soft-deleting query's write reaches with a switch. An update reads as the query does; a delete leaves
 * the trashed rows with their deleted_at; forceDelete and restore reach the trashed rows too, unless onlyTrashed()
 * keeps them to those or withoutTrashed() leaves them out again (the last switch counts).
 */
function reachedBy(rows: readonly UserRow[], trashed: Trashed, method: QueryMethod): UserRow[] {
    switch (method) {
        case "delete":
            return rows.filter((row) => inScope(row, trashed) && row.deleted_at === null);
        case "forceDelete":
        case "restore":
            if (trashed?.mode === "only") {
                return rows.filter((row) => row.deleted_at !== null);
            }

            return trashed?.mode === "without" ? rows.filter((row) => row.deleted_at === null) : [...rows];
        default:
            return rows.filter((row) => inScope(row, trashed));
    }
}

/** A filter on a pivot relation's links, as the relation query adds it. */
interface PivotFilter {
    joiner: "and" | "or";
    method: string;
    args: unknown[];
    truth: (link: RoleUserRow) => Truth;
}

/**
 * A filter on the links of a pivot relation: on expires_at, or on the related key.
 */
function pickPivotFilter(g: Gen, relatedKey: "role_id" | "user_id", ids: readonly number[], joiner: "and" | "or"): PivotFilter {
    const at = (link: RoleUserRow) => (link.expires_at === null ? null : link.expires_at.getTime());
    const line = EXPIRY_LINE.getTime();
    const kind = g.random.weighted([
        ["null", 25],
        ["notNull", 15],
        ["after", 25],
        ["before", 20],
        ["in", ids.length ? 15 : 0]
    ] as const);
    const name = (base: string) => (joiner === "or" ? `orW${base.slice(1)}` : base);

    switch (kind) {
        case "null":
            return joiner === "or"
                ? { joiner, method: "orWherePivot", args: ["expires_at", null], truth: (link) => link.expires_at === null }
                : { joiner, method: "wherePivotNull", args: ["expires_at"], truth: (link) => link.expires_at === null };
        case "notNull":
            return joiner === "or"
                ? { joiner, method: "orWherePivot", args: ["expires_at", "!=", null], truth: (link) => link.expires_at !== null }
                : { joiner, method: "wherePivotNotNull", args: ["expires_at"], truth: (link) => link.expires_at !== null };
        case "after":
            return { joiner, method: name("wherePivot"), args: ["expires_at", ">", EXPIRY_LINE], truth: (link) => compare(at(link), ">", line) };
        case "before":
            return { joiner, method: name("wherePivot"), args: ["expires_at", "<", EXPIRY_LINE], truth: (link) => compare(at(link), "<", line) };
        case "in": {
            const list = g.random.sample(ids, g.random.int(1, Math.min(3, ids.length)));

            return { joiner: "and", method: "wherePivotIn", args: [relatedKey, list], truth: (link) => list.includes(link[relatedKey]) };
        }
    }
}

/**
 * The truth of a relation query's pivot filters for a link: runs of AND, joined by OR.
 */
function pivotTruth(filters: readonly PivotFilter[], link: RoleUserRow): boolean {
    if (!filters.length) {
        return true;
    }

    const runs: PivotFilter[][] = [];

    filters.forEach((filter, i) => {
        if (i === 0 || filter.joiner === "or") {
            runs.push([]);
        }

        runs[runs.length - 1]!.push(filter);
    });

    return or(runs.map((run) => and(run.map((filter) => filter.truth(link))))) === true;
}

/**
 * Some pivot filters for a relation query: none mostly, one or two, the second now and then joined with OR.
 */
function pickPivotFilters(g: Gen, relatedKey: "role_id" | "user_id", ids: readonly number[]): PivotFilter[] {
    const count = g.random.weighted([
        [0, 55],
        [1, 30],
        [2, 15]
    ] as const);
    const filters: PivotFilter[] = [];

    for (let i = 0; i < count; i++) {
        filters.push(pickPivotFilter(g, relatedKey, ids, i > 0 && g.random.chance(0.4) ? "or" : "and"));
    }

    return filters;
}

/**
 * A mass write through a model's query or a relation query: update, increment, decrement, incrementEach,
 * decrementEach, delete, forceDelete or restore, with random conditions, a soft-delete switch, an order and a limit.
 */
function queryWrite(g: Gen): Step {
    const root = pickRoot(g);
    const methods: [QueryMethod, number][] =
        root.table === "roles"
            ? [["update", 1]]
            : [
                  ["update", 34],
                  ["increment", 12],
                  ["decrement", 7],
                  ["incrementEach", root.table === "users" ? 5 : 0],
                  ["decrementEach", root.table === "users" ? 3 : 0],
                  ["delete", 20],
                  ["forceDelete", root.softDeletes && g.last ? 7 : 0],
                  ["restore", root.softDeletes ? 12 : 0]
              ];
    const method = g.random.weighted(methods);
    const reaching = method === "restore" || method === "forceDelete";
    const trashed = root.softDeletes ? pickTrashed(g, reaching ? 0.6 : 0.3) : null;
    const untimed = root.timestamps && method !== "forceDelete" && g.random.chance(0.06);
    const paging = pickPaging(g, root.table, !untimed || method === "delete");
    // SQLite 3.51.2 skips the wrong rows for an EXISTS with an offset (a database bug)
    const exists = !(paging.offset !== null && g.features.has("exists-with-offset"));
    const seeded = root.softDeletes ? (root.seeded as UserRow[]).filter((row) => inScope(row, trashed)) : root.seeded;
    const terms = pickTerms(g, root.spec, seeded, exists, paging.limit !== null || root.setup !== "");
    const args = pickArgs(g, root.table, method);
    const pivotIds = root.pivot && root.table === "roles" ? g.data.roles.map((row) => row.id) : [];
    const filters = root.pivot && root.table === "roles" ? pickPivotFilters(g, "role_id", pivotIds) : [];
    const name = { users: "User", posts: "Post", orders: "Order", roles: "Role" }[root.table];
    const apply = (q: AnyQuery) => {
        applyTrashed(q, trashed, "start");
        applyTerms(q, terms);

        for (const filter of filters) {
            q[filter.method](...filter.args);
        }

        applyPaging(q, paging);
        applyTrashed(q, trashed, "end");

        return callWrite(q, method, args);
    };
    const wrapper = untimed ? `${name}.withoutTimestamps` : null;
    const code = `${root.setup}${wrapped(wrapper, `await ${chain(root.start, apply)};`)}`;
    const Class = { users: User, posts: Post, orders: Order, roles: Role }[root.table] as AnyQuery;

    return {
        code,
        tables: [root.table],
        run: async () => {
            const q = await root.open();
            const value = untimed ? await Class.withoutTimestamps(() => apply(q)) : await apply(q);

            return { value, models: [] };
        },
        expect: (state, ctx) => {
            let rows = root.reach(state, ctx.data);

            if (root.softDeletes) {
                rows = reachedBy(rows as UserRow[], trashed, method);
            }

            // a pivot filter on the relation query is one more condition of the chain, joined to the ones before it
            rows = rows.filter((row) => (filters.length ? chainTruth(terms, filters, row, root.spec, ctx) : meets(terms, row, root.spec, ctx)));

            const timestamps = root.timestamps && !untimed;
            const nothing = method === "update" && Object.values(args.values).every((value) => value === undefined);

            if (paging.limit !== null && !paging.order.length) {
                const count = nothing ? 0 : Math.min(paging.limit, rows.length);

                return outcome(returns(count), [], {
                    table: root.table,
                    candidates: rows.map(root.target),
                    count,
                    apply: (chosen) => writeRows(state, root.table, method, args, chosen, timestamps)
                });
            }

            const picked = paged(
                rows,
                paging,
                (key) => {
                    const read = sortValue(root.table, key.column);

                    return (row) => read(root.target(row));
                },
                ctx.dialect
            ).map(root.target);

            writeRows(state, root.table, method, args, picked, timestamps);

            return outcome(returns(nothing ? 0 : picked.length));
        }
    };
}

// ------------------------------------------------------------------ writes through a join

/**
 * The seeded rows as a state, to read only (nothing is copied).
 */
function seededView(data: ApplicationData): State {
    return { users: data.users, posts: data.posts, orders: data.orders, roles: data.roles, role_user: data.roleUsers, countries: data.countries };
}

/** A row of a joined query: the written table's row, and the joined table's (null for a left join's missing side). */
interface Pair {
    own: object;
    other: object | null;
}

/** A column of a joined query that a condition may name, always with its table. */
interface JoinColumn {
    name: string;
    side: "own" | "other";
    /** Compared with = and != only, ordered and compared with <, > and ranges too, or only checked for NULL. */
    form: "equal" | "ranged" | "null";
    read: (row: object) => Sortable;
    sample: (g: Gen) => unknown;
}

/** A condition of a joined write. */
type JoinTerm =
    | { joiner: "and" | "or"; type: "compare"; column: string; op: Op; value: unknown; short: boolean }
    | { joiner: "and" | "or"; type: "null"; column: string; not: boolean; asWhere: boolean }
    | { joiner: "and" | "or"; type: "in"; column: string; values: unknown[]; not: boolean }
    | { joiner: "and" | "or"; type: "group"; terms: JoinTerm[] };

/** A joined write's shape: the written model, the join, and the joined rows. */
interface JoinShape {
    table: "users" | "posts" | "orders";
    start: string;
    open: () => AnyQuery;
    /** Add the join to a query. */
    join: (q: AnyQuery) => void;
    pairs: (state: State) => Pair[];
    columns: JoinColumn[];
    softDeletes: boolean;
    /** The column that tells joined rows apart, last in an order. */
    rowKey: string;
    rowKeyRead: (pair: Pair) => number;
}

/**
 * A column of a joined table, read and sampled the way the write compares it.
 */
function joinColumn(table: Watched, column: string, side: "own" | "other", form: JoinColumn["form"], sample: (g: Gen) => unknown): JoinColumn {
    return { name: `${table}.${column}`, side, form, read: sortValue(table, column), sample };
}

/**
 * The columns of the users table a joined write may name.
 */
function userColumns(side: "own" | "other"): JoinColumn[] {
    return [
        joinColumn("users", "status", side, "equal", (g) => g.random.pick(STATUSES)),
        joinColumn("users", "votes", side, "ranged", (g) => g.random.int(0, 100)),
        joinColumn("users", "is_admin", side, "equal", (g) => g.random.chance(0.5)),
        joinColumn("users", "country_id", side, "equal", (g) => g.random.pick(g.data.countries).id),
        joinColumn("users", "deleted_at", side, "null", () => null),
        joinColumn("users", "balance", side, "ranged", (g) => centsToText(g.random.int(-20_000, 500_000)))
    ];
}

/**
 * The columns of the posts table a joined write may name.
 */
function postColumns(side: "own" | "other"): JoinColumn[] {
    return [
        joinColumn("posts", "votes", side, "ranged", (g) => g.random.int(0, 50)),
        joinColumn("posts", "published_at", side, "null", () => null),
        joinColumn("posts", "created_at", side, "ranged", (g) => g.random.instant(EARLY, LATE))
    ];
}

/**
 * The shapes of joined writes: posts joined to their authors, users to their countries (inner and left), users to
 * their posts (a to-many join, with a condition in the join now and then), and orders to their users.
 */
function pickJoin(g: Gen): JoinShape {
    const kind = g.random.weighted([
        ["postsUsers", 30],
        ["usersCountries", 20],
        ["usersCountriesLeft", 15],
        ["usersPosts", 20],
        ["ordersUsers", 15]
    ] as const);
    const countryColumns = (side: "other"): JoinColumn[] => [
        joinColumn("countries", "code", side, "equal", (g2) => g2.random.pick(g2.data.countries).code),
        joinColumn("countries", "id", side, "null", () => null)
    ];

    switch (kind) {
        case "postsUsers":
            return {
                table: "posts",
                start: "Post.query()",
                open: () => Post.query(),
                join: (q) => q.join("users", "users.id", "=", "posts.user_id"),
                pairs: (state) =>
                    state.posts.flatMap((row) => {
                        const author = userIn(state, row.user_id);

                        return author ? [{ own: row, other: author }] : [];
                    }),
                columns: [...postColumns("own"), ...userColumns("other")],
                softDeletes: false,
                rowKey: "posts.id",
                rowKeyRead: (pair) => (pair.own as PostRow).id
            };
        case "usersCountries":
        case "usersCountriesLeft": {
            const left = kind === "usersCountriesLeft";

            return {
                table: "users",
                start: "User.query()",
                open: () => User.query(),
                join: (q) => q[left ? "leftJoin" : "join"]("countries", "countries.id", "=", "users.country_id"),
                pairs: (state) =>
                    state.users.flatMap((row) => {
                        const country = state.countries.find((item) => item.id === row.country_id) ?? null;

                        return country || left ? [{ own: row, other: country }] : [];
                    }),
                columns: [...userColumns("own"), ...countryColumns("other")],
                softDeletes: true,
                rowKey: "users.id",
                rowKeyRead: (pair) => (pair.own as UserRow).id
            };
        }
        case "usersPosts": {
            const least = g.random.chance(0.4) ? g.random.int(20, 45) : null;

            return {
                table: "users",
                start: "User.query()",
                open: () => User.query(),
                join: (q) =>
                    least === null
                        ? q.join("posts", "posts.user_id", "=", "users.id")
                        : q.join("posts", (join: AnyQuery) => join.on("posts.user_id", "=", "users.id").where("posts.votes", ">", least)),
                pairs: (state) =>
                    state.users.flatMap((row) =>
                        state.posts
                            .filter((item) => item.user_id === row.id && (least === null || item.votes > least))
                            .map((item) => ({ own: row, other: item }))
                    ),
                columns: [...userColumns("own"), ...postColumns("other")],
                softDeletes: true,
                rowKey: "posts.id",
                rowKeyRead: (pair) => (pair.other as PostRow).id
            };
        }
        case "ordersUsers":
            return {
                table: "orders",
                start: "Order.query()",
                open: () => Order.query(),
                join: (q) => q.join("users", "users.id", "=", "orders.user_id"),
                pairs: (state) =>
                    state.orders.flatMap((row) => {
                        const buyer = userIn(state, row.user_id);

                        return buyer ? [{ own: row, other: buyer }] : [];
                    }),
                columns: [
                    joinColumn("orders", "total", "own", "ranged", (g2) => centsToText(g2.random.int(100, 99_999))),
                    joinColumn("orders", "created_at", "own", "ranged", (g2) => g2.random.instant(EARLY, LATE)),
                    ...userColumns("other")
                ],
                softDeletes: false,
                rowKey: "orders.id",
                rowKeyRead: (pair) => (pair.own as OrderRow).id
            };
    }
}

/**
 * Conditions for a joined write: comparisons, NULL checks, lists and a group, each naming its table.
 */
function generateJoinTerms(g: Gen, columns: readonly JoinColumn[], depth: number): JoinTerm[] {
    const count =
        depth === 0
            ? g.random.weighted([
                  [1, 40],
                  [2, 40],
                  [3, 20]
              ] as const)
            : g.random.int(1, 2);
    const terms: JoinTerm[] = [];

    for (let i = 0; i < count; i++) {
        const joiner = i > 0 && g.random.chance(0.3) ? "or" : "and";
        const kind = g.random.weighted([
            ["compare", 45],
            ["null", 20],
            ["in", 15],
            ["group", depth === 0 ? 20 : 0]
        ] as const);

        if (kind === "group") {
            terms.push({ joiner, type: "group", terms: generateJoinTerms(g, columns, depth + 1) });

            continue;
        }

        const nullable = columns.filter((c) => c.form === "null" || c.name.endsWith("country_id"));
        const compared = columns.filter((c) => c.form !== "null");

        if (kind === "null") {
            terms.push({ joiner, type: "null", column: g.random.pick(nullable).name, not: g.random.chance(0.5), asWhere: g.random.chance(0.3) });
        } else if (kind === "in") {
            const col = g.random.pick(compared);

            terms.push({
                joiner,
                type: "in",
                column: col.name,
                values: Array.from({ length: g.random.int(1, 4) }, () => col.sample(g)),
                not: g.random.chance(0.3)
            });
        } else {
            const col = g.random.pick(compared);
            const op: Op = col.form === "ranged" ? g.random.pick(["=", "!=", "<", "<=", ">", ">="] as const) : g.random.pick(["=", "!="] as const);

            terms.push({ joiner, type: "compare", column: col.name, op, value: col.sample(g), short: op === "=" && g.random.chance(0.5) });
        }
    }

    return terms;
}

/**
 * Add a joined write's conditions to a query, each with the method an application would call.
 */
function applyJoinTerms(q: AnyQuery, terms: readonly JoinTerm[]): void {
    for (const term of terms) {
        const name = (base: string) => (term.joiner === "or" ? `or${base.charAt(0).toUpperCase()}${base.slice(1)}` : base);

        switch (term.type) {
            case "compare":
                if (term.short) {
                    q[name("where")](term.column, term.value);
                } else {
                    q[name("where")](term.column, term.op, term.value);
                }

                break;
            case "null":
                if (term.asWhere) {
                    q[name("where")](term.column, term.not ? "!=" : "=", null);
                } else {
                    q[name(term.not ? "whereNotNull" : "whereNull")](term.column);
                }

                break;
            case "in":
                q[name(term.not ? "whereNotIn" : "whereIn")](term.column, term.values);
                break;
            case "group":
                q[name("where")]((inner: AnyQuery) => applyJoinTerms(inner, term.terms));
                break;
        }
    }
}

/**
 * The value a joined condition compares with, as the column reads.
 */
function joinValue(value: unknown): Sortable {
    if (typeof value === "boolean") {
        return value ? 1 : 0;
    }

    if (value instanceof Date) {
        return value.getTime();
    }

    if (typeof value === "string" && /^-?\d+\.\d{2}$/.test(value)) {
        return textToCents(value);
    }

    return value as Sortable;
}

/**
 * The truth of a joined write's conditions for a joined row: runs of AND, joined by OR.
 */
function joinTruth(terms: readonly JoinTerm[], pair: Pair, columns: readonly JoinColumn[]): Truth {
    const runs: JoinTerm[][] = [];

    terms.forEach((term, i) => {
        if (i === 0 || term.joiner === "or") {
            runs.push([]);
        }

        runs[runs.length - 1]!.push(term);
    });

    const read = (name: string): Sortable => {
        const col = columns.find((c) => c.name === name)!;
        const row = col.side === "own" ? pair.own : pair.other;

        return row === null ? null : col.read(row);
    };

    return or(
        runs.map((run) =>
            and(
                run.map((term): Truth => {
                    switch (term.type) {
                        case "compare":
                            return compare(read(term.column), term.op, joinValue(term.value));
                        case "null":
                            return term.not ? read(term.column) !== null : read(term.column) === null;
                        case "in": {
                            const value = read(term.column);
                            const found = term.values.some((item) => joinValue(item) === value);

                            return value === null ? null : term.not ? !found : found;
                        }
                        case "group":
                            return joinTruth(term.terms, pair, columns);
                    }
                })
            )
        )
    );
}

/**
 * A mass write through a join: update, increment or delete, with conditions on both tables, a soft-delete switch on
 * users, and an order (ending with the joined row's key) with a limit now and then.
 */
function joinWrite(g: Gen): Step {
    const shape = pickJoin(g);
    const method = g.random.weighted([
        ["update", 50],
        ["increment", 20],
        ["delete", 30]
    ] as const);
    const trashed = shape.softDeletes ? pickTrashed(g, 0.25) : null;
    const seededPairs = shape.pairs(seededView(g.data)).filter((pair) => !shape.softDeletes || inScope(pair.own as UserRow, trashed));
    let terms: JoinTerm[] = [];

    for (let attempt = 0; attempt < 12; attempt++) {
        terms = generateJoinTerms(g, shape.columns, 0);

        const matched = seededPairs.filter((pair) => joinTruth(terms, pair, shape.columns) === true).length;

        if (matched >= 2 && seededPairs.length - matched >= 2) {
            break;
        }
    }

    const sortable = shape.columns.filter((c) => c.form !== "null");
    const order: OrderKey[] = g.random.chance(0.4)
        ? [
              ...g.random
                  .sample(sortable, g.random.int(1, 2))
                  .map((c) => ({ column: c.name, direction: g.random.pick(["asc", "desc"] as const), form: "orderBy" as const })),
              { column: shape.rowKey, direction: g.random.pick(["asc", "desc"] as const), form: "orderBy" }
          ]
        : [];
    const paging: Paging =
        order.length && g.random.chance(0.7)
            ? { order, limit: g.random.int(1, 6), offset: g.random.chance(0.25) ? g.random.int(1, 3) : null }
            : { order, limit: null, offset: null };
    const args = pickArgs(g, shape.table, method);
    const apply = (q: AnyQuery) => {
        applyTrashed(q, trashed, "start");
        shape.join(q);
        applyJoinTerms(q, terms);
        applyPaging(q, paging);
        applyTrashed(q, trashed, "end");

        return callWrite(q, method, args);
    };

    return {
        code: `await ${chain(shape.start, apply)};`,
        tables: [shape.table],
        run: async () => ({ value: await apply(shape.open()), models: [] }),
        expect: (state, ctx) => {
            let pairs = shape.pairs(state);

            if (shape.softDeletes) {
                const reached = new Set(
                    reachedBy(
                        pairs.map((pair) => pair.own as UserRow),
                        trashed,
                        method
                    )
                );

                pairs = pairs.filter((pair) => reached.has(pair.own as UserRow));
            }

            pairs = pairs.filter((pair) => joinTruth(terms, pair, shape.columns) === true);

            const picked = paged(
                pairs,
                paging,
                (key) => {
                    if (key.column === shape.rowKey) {
                        return shape.rowKeyRead;
                    }

                    const col = shape.columns.find((c) => c.name === key.column)!;

                    return (pair) => {
                        const row = col.side === "own" ? pair.own : pair.other;

                        return row === null ? null : col.read(row);
                    };
                },
                ctx.dialect
            );
            const rows = [...new Set(picked.map((pair) => pair.own))];

            writeRows(state, shape.table, method, args, rows, true);

            const nothing = method === "update" && Object.values(args.values).every((value) => value === undefined);

            return outcome(returns(nothing ? 0 : rows.length));
        }
    };
}

// ------------------------------------------------------------------ inserts and upserts

/**
 * An email no row has.
 */
function newEmail(g: Gen, name: string): string {
    return `${name.toLowerCase()}.${g.unique()}@writes.example`;
}

/**
 * A post title no row has.
 */
function newTitle(g: Gen): string {
    return `Fresh ${g.random.pick(WORDS)} ${g.unique()}`;
}

/**
 * A new order's created_at, which no other order has (new orders are read back by it).
 */
function newOrderTime(g: Gen): Date {
    return new Date(LATE.getTime() + g.unique() * 1000);
}

/**
 * Some of a table's optional values, each now and then.
 */
function someValues(g: Gen, table: keyof typeof VALUES, keys: readonly string[], chance: number): Record<string, unknown> {
    const out: Record<string, unknown> = {};

    for (const key of keys) {
        if (g.random.chance(chance)) {
            out[key] = VALUES[table][key]!(g);
        }
    }

    return out;
}

/**
 * A new user's row as an insert gives it: name, email and the timestamps, and some other columns.
 */
function userInsertRow(g: Gen): Record<string, unknown> {
    const name = g.random.pick(NAMES);
    const created = timeValue(g);

    return {
        name,
        email: newEmail(g, name),
        ...someValues(g, "users", ["country_id", "settings", "is_admin", "votes", "balance", "status", "born_on"], 0.35),
        ...(g.random.chance(0.1) ? { deleted_at: timeValue(g) } : {}),
        created_at: created,
        updated_at: g.random.chance(0.5) ? created : timeValue(g)
    };
}

/**
 * A new post's row as an insert gives it.
 */
function postInsertRow(g: Gen): Record<string, unknown> {
    const created = timeValue(g);

    return {
        user_id: liveUser(g).id,
        title: newTitle(g),
        ...someValues(g, "posts", ["body", "published_at", "votes"], 0.4),
        created_at: created,
        updated_at: created
    };
}

/**
 * A role link no row has yet, as an insert gives it.
 */
function linkInsertRow(g: Gen, taken: Set<string>): Record<string, unknown> {
    for (;;) {
        const user = g.random.pick(g.data.users);
        const role = g.random.pick(g.data.roles);
        const key = `${user.id}:${role.id}`;

        if (taken.has(key) || g.data.rolesOf(user.id).some((item) => item.role.id === role.id)) {
            continue;
        }

        taken.add(key);

        const row: Record<string, unknown> = { user_id: user.id, role_id: role.id };

        if (g.random.chance(0.6)) {
            row.expires_at = g.random.chance(0.3) ? null : g.random.instant(EARLY, new Date("2034-01-01T00:00:00.000Z"));
        }

        return row;
    }
}

/**
 * Insert rows without models: users, posts, orders, countries or role links, in one call; rows that give different
 * columns go in separate statements, and a column a row leaves out gets its default.
 */
function insertWrite(g: Gen): Step {
    const table = g.random.weighted([
        ["users", 35],
        ["posts", 25],
        ["orders", 15],
        ["countries", 10],
        ["role_user", 15]
    ] as const);
    const count = g.random.weighted([
        [1, 30],
        [2, 35],
        [3, 20],
        [4, 15]
    ] as const);
    const taken = new Set<string>();
    const rows: Record<string, unknown>[] = [];

    for (let i = 0; i < count; i++) {
        switch (table) {
            case "users":
                rows.push(userInsertRow(g));
                break;
            case "posts":
                rows.push(postInsertRow(g));
                break;
            case "orders": {
                const created = newOrderTime(g);

                rows.push({ user_id: liveUser(g).id, total: decimalValue(g, 100, 99_999), created_at: created, updated_at: created });
                break;
            }
            case "countries": {
                const n = g.unique();

                rows.push({ name: `Land${n}`, code: `Z${n}` });
                break;
            }
            case "role_user":
                rows.push(linkInsertRow(g, taken));
                break;
        }
    }

    const name = { users: "User", posts: "Post", orders: "Order", countries: "Country", role_user: "RoleUser" }[table];
    const Class = { users: User, posts: Post, orders: Order, countries: Country, role_user: RoleUser }[table] as AnyQuery;
    const single = rows.length === 1 && g.random.chance(0.5);
    const viaQuery = table === "role_user" || g.random.chance(0.4);
    const given = single ? rows[0] : rows;

    return {
        code: `await ${name}${viaQuery ? ".query()" : ""}.insert(${literal(given)});`,
        tables: [table],
        run: async () => ({ value: await (viaQuery ? Class.query() : Class).insert(given), models: [] }),
        expect: (state, ctx) => {
            for (const row of rows) {
                (state[table] as object[]).push(newRow(table, row, SHAPES[table].ids ? ctx.newId() : null));
            }

            return outcome(returns(true));
        }
    };
}

/**
 * Insert rows, skipping those whose unique key is taken (an email or a role link): new rows, rows that repeat an
 * existing key, a soft-deleted user's among them, and rows that repeat each other.
 */
function insertOrIgnoreWrite(g: Gen): Step {
    const links = g.random.chance(0.3);
    const table: Watched = links ? "role_user" : "users";
    const taken = new Set<string>();
    const rows: Record<string, unknown>[] = [];
    const count = g.random.int(1, 4);

    for (let i = 0; i < count; i++) {
        const kind = g.random.weighted([
            ["new", 50],
            ["taken", 30],
            ["repeat", rows.length ? 20 : 0]
        ] as const);

        if (kind === "repeat") {
            rows.push({ ...g.random.pick(rows) });

            continue;
        }

        if (links) {
            const link = g.random.pick(g.data.roleUsers);

            rows.push(kind === "new" ? linkInsertRow(g, taken) : { user_id: link.user_id, role_id: link.role_id, expires_at: null });

            continue;
        }

        const row = userInsertRow(g);

        if (kind === "taken") {
            const owner = g.random.chance(0.3) ? g.random.pick(g.data.users.filter((item) => item.deleted_at !== null)) : g.random.pick(g.data.users);

            row.email = owner.email;
        }

        rows.push(row);
    }

    const name = links ? "RoleUser" : "User";
    const Class = (links ? RoleUser : User) as AnyQuery;
    const given = rows.length === 1 && g.random.chance(0.4) ? rows[0] : rows;

    return {
        code: `await ${name}.query().insertOrIgnore(${literal(given)});`,
        tables: [table],
        run: async () => ({ value: await Class.query().insertOrIgnore(given), models: [] }),
        expect: (state, ctx) => {
            let inserted = 0;

            for (const row of rows) {
                const key = links ? `${row.user_id}:${row.role_id}` : String(row.email);
                const exists = links
                    ? state.role_user.some((link) => `${link.user_id}:${link.role_id}` === key)
                    : state.users.some((user) => user.email === key);

                if (exists) {
                    continue;
                }

                (state[table] as object[]).push(newRow(table, row, links ? null : ctx.newId()));
                inserted++;
            }

            return outcome(returns(inserted));
        }
    };
}

/** An upsert's rows and the columns it updates. */
interface UpsertPlan {
    table: "users" | "role_user" | "posts";
    rows: Record<string, unknown>[];
    unique: string[];
    update: string[] | undefined;
    timestamps: boolean;
}

/**
 * The rows of an upsert into users by email: new emails, taken ones (a soft-deleted user's too), and repeats.
 */
function userUpsertPlan(g: Gen): UpsertPlan {
    const rows: Record<string, unknown>[] = [];
    const count = g.random.int(1, 4);
    const optional = ["votes", "status", "balance", "settings", "country_id", "is_admin"];

    for (let i = 0; i < count; i++) {
        const kind = g.random.weighted([
            ["new", 40],
            ["taken", 45],
            ["repeat", rows.length ? 15 : 0]
        ] as const);
        const name = g.random.pick(NAMES);
        const email =
            kind === "repeat"
                ? (g.random.pick(rows).email as string)
                : kind === "taken"
                  ? (g.random.chance(0.25) ? g.random.pick(g.data.users.filter((item) => item.deleted_at !== null)) : g.random.pick(g.data.users))
                        .email
                  : newEmail(g, name);

        rows.push({ name, email, ...someValues(g, "users", optional, 0.4) });
    }

    const update = g.random.weighted([
        ["all", 30],
        ["some", 55],
        ["none", 15]
    ] as const);

    return {
        table: "users",
        rows,
        unique: ["email"],
        update: update === "all" ? undefined : update === "none" ? [] : g.random.sample(["name", ...optional], g.random.int(1, 3)),
        timestamps: true
    };
}

/**
 * The rows of an upsert into role links by both keys: links that exist get a new expires_at, new ones are made.
 */
function linkUpsertPlan(g: Gen): UpsertPlan {
    const taken = new Set<string>();
    const rows: Record<string, unknown>[] = [];

    for (let i = 0, count = g.random.int(1, 4); i < count; i++) {
        const expires = g.random.chance(0.3) ? null : g.random.instant(EARLY, new Date("2034-01-01T00:00:00.000Z"));

        if (g.random.chance(0.5)) {
            const link = g.random.pick(g.data.roleUsers);

            rows.push({ user_id: link.user_id, role_id: link.role_id, expires_at: expires });
        } else {
            rows.push({ ...linkInsertRow(g, taken), expires_at: expires });
        }
    }

    // updating nothing on a link meets MySQL's keyless-table bug, listed in the test file
    const update = g.random.weighted([
        ["all", 30],
        ["some", 50],
        ["none", 20]
    ] as const);

    return {
        table: "role_user",
        rows,
        unique: ["user_id", "role_id"],
        update: update === "all" ? undefined : update === "none" ? [] : ["expires_at"],
        timestamps: false
    };
}

/**
 * The rows of an upsert into posts by id: posts that exist get a new title and votes, and rows with an id no post has
 * are inserted with it.
 */
function postUpsertPlan(g: Gen): UpsertPlan {
    const rows: Record<string, unknown>[] = [];

    for (let i = 0, count = g.random.int(1, 3); i < count; i++) {
        const id = g.random.chance(0.6) ? g.random.pick(g.data.posts).id : 1_000_000 + g.unique();

        rows.push({ id, user_id: liveUser(g).id, title: newTitle(g), votes: g.random.int(0, 50) });
    }

    return {
        table: "posts",
        rows,
        unique: ["id"],
        update: g.random.chance(0.4) ? undefined : g.random.sample(["title", "votes"], g.random.int(1, 2)),
        timestamps: true
    };
}

/**
 * Insert rows, updating the listed columns of those whose unique key is taken: users by email, role links by both
 * keys, or posts by id.
 */
function upsertWrite(g: Gen): Step {
    const plan = g.random.weighted([
        ["users", 55],
        ["links", 25],
        ["posts", 20]
    ] as const);
    const { table, rows, unique, update, timestamps } =
        plan === "users" ? userUpsertPlan(g) : plan === "links" ? linkUpsertPlan(g) : postUpsertPlan(g);
    const name = { users: "User", role_user: "RoleUser", posts: "Post" }[table];
    const Class = { users: User, role_user: RoleUser, posts: Post }[table] as AnyQuery;
    const viaQuery = table === "role_user" || g.random.chance(0.4);
    const by = unique.length === 1 ? unique[0]! : unique;
    const args = update === undefined ? [rows, by] : [rows, by, update];

    return {
        code: `await ${name}${viaQuery ? ".query()" : ""}.upsert(${args.map(literal).join(", ")});`,
        tables: [table],
        run: async () => ({ value: await (viaQuery ? Class.query() : Class).upsert(...args), models: [] }),
        expect: (state, ctx) => {
            // the same key twice is one row, the last one given, in the place of its last
            const byKey = new Map<string, Record<string, unknown>>();

            for (const row of rows) {
                const key = JSON.stringify(unique.map((column) => row[column] ?? null));

                byKey.delete(key);
                byKey.set(key, row);
            }

            const stamp = new Stamp("upsert");
            const prepared = [...byKey.values()].map((row) => (timestamps ? { ...row, created_at: stamp, updated_at: stamp } : { ...row }));
            let written = 0;
            let batch: Record<string, unknown>[] = [];
            const flush = () => {
                const columns = Object.keys(batch[0]!);
                let changed = update
                    ? update.filter((column) => columns.includes(column))
                    : columns.filter((column) => !unique.includes(column) && column !== "id");

                if (timestamps && !changed.includes("updated_at")) {
                    changed = [...changed, "updated_at"];
                }

                changed = changed.filter((column) => column !== "created_at" || update?.includes(column));

                for (const row of batch) {
                    const existing = (state[table] as object[]).find((item) =>
                        unique.every((column) => (item as Record<string, unknown>)[column] === row[column])
                    );

                    if (existing) {
                        for (const column of changed) {
                            assign(table, existing, column, row[column]);
                        }

                        written += changed.length ? 1 : 0;
                    } else {
                        (state[table] as object[]).push(
                            newRow(table, row, table === "role_user" ? null : table === "posts" ? (row.id as number) : ctx.newId())
                        );
                        written++;
                    }
                }

                batch = [];
            };

            // consecutive rows with the same columns go in one statement
            for (const row of prepared) {
                if (batch.length && Object.keys(row).sort().join() !== Object.keys(batch[0]!).sort().join()) {
                    flush();
                }

                batch.push(row);
            }

            if (batch.length) {
                flush();
            }

            return outcome(returns(written));
        }
    };
}

// ------------------------------------------------------------------ touches

/**
 * A post's touch of its author, as a save makes it: the author's updated_at moves to now. The touch writes the row
 * whatever the global scopes say, a soft-deleted author's too.
 */
function touchAuthor(state: State, post: PostRow, group: string): void {
    const author = userIn(state, post.user_id);

    if (author) {
        author.updated_at = new Stamp(group);
    }
}

// ------------------------------------------------------------------ find or create

/**
 * Whether a row holds the attributes a lookup searches by.
 */
function holds(table: Watched, row: object, attributes: Record<string, unknown>): boolean {
    return Object.entries(attributes).every(([column, value]) => sameValue(table, row, column, value));
}

/**
 * A copy of a row with some values set, and whether any column changed (a save of it is dirty).
 */
function changedBy(table: Watched, row: object, values: Record<string, unknown>): boolean {
    const copy = structuredClone(row);

    for (const [column, value] of Object.entries(values)) {
        assign(table, copy, column, value);
    }

    const before = canonical(table, row);
    const after = canonical(table, copy);

    return Object.keys(after).some((column) => !sameCell(before[column], after[column]));
}

/**
 * The find-or-create methods on users, on a query with conditions (an OR among them now and then) and a soft-delete
 * switch: by an email a live user has, a soft-deleted user's, a new one, or by a name many users share (with an order).
 */
function findOrCreateUser(g: Gen): Step {
    const method = g.random.weighted([
        ["firstOrCreate", 25],
        ["updateOrCreate", 25],
        ["createOrFirst", 15],
        ["incrementOrCreate", 15],
        ["updateOrInsert", 20]
    ] as const);
    const trashed = pickTrashed(g, 0.25);
    const seeded = g.data.users.filter((row) => inScope(row, trashed));
    const terms = pickTerms(g, TABLES.users, seeded, true, true);

    if (terms.length >= 2 && terms[1]!.condition.type !== "scope" && g.random.chance(0.5)) {
        terms[1] = { ...terms[1]!, joiner: "or" };
    }

    const context = { data: g.data, dialect: g.dialect, aggregates: new Map() };
    const matching = seeded.filter((row) => truthOf(terms, row, TABLES.users, context) === true);
    const by = g.random.weighted([
        ["found", matching.length ? 35 : 0],
        ["live", 15],
        ["trashed", 10],
        ["new", 25],
        ["name", method === "incrementOrCreate" ? 0 : 15]
    ] as const);
    const someone =
        by === "found"
            ? g.random.pick(matching)
            : by === "live"
              ? liveUser(g)
              : by === "trashed"
                ? g.random.pick(g.data.users.filter((row) => row.deleted_at !== null))
                : null;
    const name = someone?.name ?? g.random.pick(NAMES);
    // incrementOrCreate makes a new row of the lookup, the counted column and the extra values: it looks up by name too
    const attributes: Record<string, unknown> =
        by === "name"
            ? { name }
            : method === "incrementOrCreate"
              ? { email: someone?.email ?? newEmail(g, name), name }
              : { email: someone?.email ?? newEmail(g, name) };
    const values: Record<string, unknown> = pickValues(g, "users", g.random.int(1, 2), ["name", "settings->languages"]);

    // a new user needs a name and an email, which the lookup gives or the values do
    if (!("email" in attributes)) {
        values.email = newEmail(g, name);
    } else if (!("name" in attributes)) {
        values.name = g.random.pick(NAMES);
    }

    // a column fill() doesn't take is left out of the new row
    if (method !== "updateOrInsert" && g.random.chance(0.08)) {
        values.deleted_at = timeValue(g);
    }

    const order = by === "name" || g.random.chance(0.15) ? pickOrder(g, "users") : [];
    const paging: Paging = { order, limit: null, offset: null };
    const step = g.random.int(1, 5);
    const initial = g.random.int(0, 9);
    const extra = method === "incrementOrCreate" && g.random.chance(0.4) ? pickValues(g, "users", 1, ["votes", "settings->languages"]) : null;
    const stamped = timeValue(g);
    const insertOnly = { created_at: stamped, updated_at: stamped };
    // updateOrInsert writes rows as they are: an insert names the timestamps, given as values or by the callback
    const callback = method === "updateOrInsert" && g.random.chance(0.5);
    const resolve = (exists: boolean) => (method !== "updateOrInsert" ? values : callback && exists ? values : { ...values, ...insertOnly });
    const argsOf = (): unknown[] => {
        switch (method) {
            case "incrementOrCreate":
                return extra ? [attributes, "votes", initial, step, extra] : [attributes, "votes", initial, step];
            case "updateOrInsert":
                return [attributes, callback ? (exists: boolean) => resolve(exists) : resolve(false)];
            default:
                return [attributes, values];
        }
    };
    const apply = (q: AnyQuery) => {
        applyTrashed(q, trashed, "start");
        applyTerms(q, terms);
        applyPaging(q, paging);
        applyTrashed(q, trashed, "end");

        return q[method](...argsOf());
    };
    const printed = chain("User.query()", (q) => {
        applyTrashed(q, trashed, "start");
        applyTerms(q, terms);
        applyPaging(q, paging);
        applyTrashed(q, trashed, "end");
    });
    const written = callback
        ? `${literal(attributes)}, (exists) => (exists ? ${literal(values)} : ${literal({ ...values, ...insertOnly })})`
        : argsOf().map(literal).join(", ");

    return {
        code: `await ${printed}.${method}(${written});`,
        tables: ["users"],
        run: async () => {
            const value = await apply(User.query());

            return { value, models: method === "updateOrInsert" ? [] : [value] };
        },
        expect: (state, ctx) => {
            const scoped = state.users.filter((row) => inScope(row, trashed) && meets(terms, row, TABLES.users, ctx));
            const matches = paged(
                scoped.filter((row) => holds("users", row, attributes)),
                paging,
                (key) => sortValue("users", key.column),
                ctx.dialect
            );
            const found = matches[0] ?? null;
            const complete = ctx.dialect !== "mysql";
            const create = (given: Record<string, unknown>): UserRow | null => {
                const filled = fillable("users", given);

                if (state.users.some((row) => row.email === filled.email)) {
                    return null;
                }

                const stamp = new Stamp("create");
                const row = newRow("users", { ...filled, created_at: stamp, updated_at: stamp }, ctx.newId()) as unknown as UserRow;

                state.users.push(row);

                return row;
            };
            const save = (row: UserRow, given: Record<string, unknown>) => {
                const filled = fillable("users", given);

                if (changedBy("users", row, filled)) {
                    for (const [column, value] of Object.entries(filled)) {
                        assign("users", row, column, value);
                    }

                    row.updated_at = new Stamp("save");
                }
            };
            const model = (row: UserRow, created: boolean): Expectation =>
                outcome(() => undefined, [{ table: "users", row, complete: created ? complete : true, created }]);

            switch (method) {
                case "firstOrCreate": {
                    if (found) {
                        return model(found, false);
                    }

                    const row = create({ ...attributes, ...values });

                    return row ? model(row, true) : failure();
                }
                case "createOrFirst": {
                    const row = create({ ...attributes, ...values });

                    if (row) {
                        return model(row, true);
                    }

                    return found ? model(found, false) : failure();
                }
                case "updateOrCreate": {
                    if (found) {
                        save(found, values);

                        return model(found, false);
                    }

                    const row = create({ ...attributes, ...values });

                    return row ? model(row, true) : failure();
                }
                case "incrementOrCreate": {
                    if (found) {
                        addTo("users", found, "votes", step, 1);

                        for (const [column, value] of Object.entries(extra ?? {})) {
                            assign("users", found, column, value);
                        }

                        found.updated_at = new Stamp("increment");

                        return model(found, false);
                    }

                    const row = create({ ...attributes, votes: initial, ...extra });

                    return row ? model(row, true) : failure();
                }
                case "updateOrInsert": {
                    const given = resolve(found !== null);

                    if (!found) {
                        if (state.users.some((row) => row.email === ({ ...attributes, ...given } as Record<string, unknown>).email)) {
                            return failure();
                        }

                        state.users.push(newRow("users", { ...attributes, ...given }, ctx.newId()) as unknown as UserRow);

                        return outcome(returns(true));
                    }

                    for (const [column, value] of Object.entries(given)) {
                        assign("users", found, column, value);
                    }

                    return outcome(returns(true));
                }
            }
        }
    };
}

/**
 * The find-or-create methods on posts, through a user's posts (the new post gets the user's key) or on the posts'
 * query: by a title the user's post has, another user's post's title, or a new one. A post that saves touches its
 * author.
 */
function findOrCreatePost(g: Gen): Step | null {
    const owners = g.data.users.filter((row) => g.data.postsOf(row.id).length >= 2);

    if (!owners.length) {
        return null;
    }

    const owner = g.random.pick(owners);
    const related = g.random.chance(0.7);
    const method = g.random.weighted([
        ["firstOrCreate", 30],
        ["updateOrCreate", 30],
        ["createOrFirst", 15],
        ["incrementOrCreate", 25]
    ] as const);
    const own = g.data.postsOf(owner.id);
    const terms = related ? pickTerms(g, TABLES.posts, own, true, true) : [];
    const by = g.random.weighted([
        ["own", 50],
        ["other", 15],
        ["new", 35]
    ] as const);
    const others = g.data.posts.filter((row) => row.user_id !== owner.id);
    const title = by === "own" ? g.random.pick(own).title : by === "other" ? g.random.pick(others).title : newTitle(g);
    // on the posts' query, incrementOrCreate makes its row of the lookup, the counted column and the extra values: it looks up by user too
    const attributes: Record<string, unknown> = !related && method === "incrementOrCreate" ? { title, user_id: owner.id } : { title };
    const values: Record<string, unknown> = pickValues(g, "posts", g.random.int(1, 2), ["title", "user_id"]);

    if (!related) {
        values.user_id = owner.id;
    }

    const step = g.random.int(1, 5);
    const args = method === "incrementOrCreate" ? [attributes, "votes", g.random.int(0, 9), step] : [attributes, values];
    const apply = (q: AnyQuery) => {
        applyTerms(q, terms);

        return q[method](...args);
    };
    const setup = related ? `const user = await User.withTrashed().findOrFail(${owner.id});\n` : "";
    const start = related ? `user.related("posts")` : "Post.query()";

    return {
        code: `${setup}await ${chain(start, apply)};`,
        tables: ["posts", "users"],
        run: async () => {
            const q = related ? ((await User.withTrashed().findOrFail(owner.id)) as AnyQuery).related("posts") : Post.query();
            const value = await apply(q);

            return { value, models: [value] };
        },
        expect: (state, ctx) => {
            const reach = related ? state.posts.filter((row) => row.user_id === owner.id) : state.posts;
            const found =
                reach.filter((row) => meets(terms, row, TABLES.posts, ctx) && holds("posts", row, attributes)).sort((a, b) => a.id - b.id)[0] ?? null;
            const complete = ctx.dialect !== "mysql";
            const create = (given: Record<string, unknown>): Expectation => {
                const stamp = new Stamp("create");
                const row = newRow(
                    "posts",
                    { ...fillable("posts", given), ...(related ? { user_id: owner.id } : {}), created_at: stamp, updated_at: stamp },
                    ctx.newId()
                );

                state.posts.push(row as unknown as PostRow);
                touchAuthor(state, row as unknown as PostRow, "touch");

                return outcome(() => undefined, [{ table: "posts", row, complete, created: true }]);
            };
            const model = (row: PostRow): Expectation => outcome(() => undefined, [{ table: "posts", row, complete: true, created: false }]);

            switch (method) {
                case "firstOrCreate":
                    return found ? model(found) : create({ ...attributes, ...values });
                case "createOrFirst":
                    return create({ ...attributes, ...values });
                case "updateOrCreate": {
                    if (!found) {
                        return create({ ...attributes, ...values });
                    }

                    const filled = fillable("posts", values);

                    if (changedBy("posts", found, filled)) {
                        for (const [column, value] of Object.entries(filled)) {
                            assign("posts", found, column, value);
                        }

                        found.updated_at = new Stamp("save");
                        touchAuthor(state, found, "touch");
                    }

                    return model(found);
                }
                case "incrementOrCreate":
                    if (!found) {
                        return create({ ...attributes, votes: args[2] as number });
                    }

                    addTo("posts", found, "votes", step, 1);
                    found.updated_at = new Stamp("increment");

                    return model(found);
            }
        }
    };
}

// ------------------------------------------------------------------ writes through models

/** What a model write does to each model it loaded. */
type ModelAction =
    | "save"
    | "update"
    | "delete"
    | "restore"
    | "forceDelete"
    | "touch"
    | "increment"
    | "decrement"
    | "saveQuietly"
    | "updateQuietly"
    | "deleteQuietly"
    | "destroy";

/**
 * Load some models and write each one: change attributes and save, update, delete, restore, forceDelete, touch,
 * increment or decrement, or destroy by key; now and then without timestamps or without touches.
 */
function modelWrite(g: Gen): Step {
    const table = g.random.weighted([
        ["users", 45],
        ["posts", g.data.posts.length ? 35 : 0],
        ["orders", 20]
    ] as const);
    const name = { users: "User", posts: "Post", orders: "Order" }[table];
    const Class = { users: User, posts: Post, orders: Order }[table] as AnyQuery;
    const variable = { users: "user", posts: "post", orders: "order" }[table];
    const pool: { id: number }[] = table === "users" ? g.data.users : table === "posts" ? g.data.posts : g.data.orders;
    const ids = g.random
        .sample(
            pool,
            g.random.weighted([
                [1, 45],
                [2, 35],
                [3, 20]
            ] as const)
        )
        .map((row) => row.id)
        .sort((a, b) => a - b);
    const action = g.random.weighted<ModelAction>([
        ["save", 22],
        ["update", 16],
        ["delete", 12],
        ["restore", table === "users" ? 10 : 0],
        ["forceDelete", table === "posts" || (table === "users" && g.last) ? 5 : 0],
        ["touch", 8],
        ["increment", 10],
        ["decrement", 5],
        ["saveQuietly", 3],
        ["updateQuietly", 3],
        ["deleteQuietly", 2],
        ["destroy", 5]
    ]);
    const load =
        table === "users"
            ? g.random.weighted([
                  ["with", 60],
                  ["live", 30],
                  ["only", 10]
              ] as const)
            : "live";
    const wrapper = g.random.weighted<string | null>([
        [null, 80],
        [`${name}.withoutTimestamps`, 8],
        ["Model.withoutTouching", table === "posts" ? 6 : 0],
        ["User.withoutTouching", table === "posts" ? 6 : 0]
    ]);
    const untimed = wrapper === `${name}.withoutTimestamps`;
    const untouched = wrapper === "Model.withoutTouching" || wrapper === "User.withoutTouching";
    const leaveOut = ["settings->theme", "settings->notifications", "settings->languages"];
    const assignments = pickValues(
        g,
        table,
        g.random.weighted([
            [1, 50],
            [2, 35],
            [3, 15]
        ] as const),
        leaveOut
    );

    // the email's mutator trims it and makes it lowercase
    if (table === "users" && ids.length === 1 && g.random.chance(0.08)) {
        assignments.email = `  ${newEmail(g, g.random.pick(NAMES)).toUpperCase()} `;
    }

    const updates = pickValues(
        g,
        table,
        g.random.weighted([
            [1, 55],
            [2, 45]
        ] as const)
    );

    // a column fill() doesn't take is left alone
    if (g.random.chance(0.1)) {
        updates[table === "users" ? "deleted_at" : "created_at"] = timeValue(g);
    }

    const column = g.random.pick(STEPPED[table]);
    const amount = amountFor(g, table, column);
    const extra = g.random.chance(0.35) ? pickValues(g, table, 1, [...STEPPED[table], ...leaveOut]) : null;
    const loadCode = `${name}${load === "with" ? ".withTrashed()" : load === "only" ? ".onlyTrashed()" : ".query()"}.whereKey(${literal(ids)}).orderBy("id").get()`;
    const call = (() => {
        switch (action) {
            case "save":
            case "saveQuietly":
                return `${Object.entries(assignments)
                    .map(([key, value]) => `${variable}.${key} = ${literal(value)};`)
                    .join("\n    ")}\n    results.push(await ${variable}.${action}());`;
            case "update":
            case "updateQuietly":
                return `results.push(await ${variable}.${action}(${literal(updates)}));`;
            case "increment":
            case "decrement":
                return `results.push(await ${variable}.${action}(${literal(column)}, ${literal(amount)}${extra ? `, ${literal(extra)}` : ""}));`;
            default:
                return `results.push(await ${variable}.${action}());`;
        }
    })();
    const body =
        action === "destroy"
            ? `results.push(await ${name}.destroy(${literal(ids)}));`
            : `const ${table} = await ${loadCode};\nfor (const ${variable} of ${table}) {\n    ${call}\n}`;
    const act = async (target: AnyQuery): Promise<unknown> => {
        switch (action) {
            case "save":
            case "saveQuietly":
                for (const [key, value] of Object.entries(assignments)) {
                    target[key] = value;
                }

                return target[action]();
            case "update":
            case "updateQuietly":
                return target[action](updates);
            case "increment":
            case "decrement":
                return extra ? target[action](column, amount, extra) : target[action](column, amount);
            default:
                return target[action]();
        }
    };
    const work = async (): Promise<Returned> => {
        if (action === "destroy") {
            return { value: { loaded: [], results: [await Class.destroy(ids)] }, models: [] };
        }

        const start = load === "with" ? Class.withTrashed() : load === "only" ? Class.onlyTrashed() : Class.query();
        const models = [...(await start.whereKey(ids).orderBy("id").get())];
        const results: unknown[] = [];

        for (const target of models) {
            results.push(await act(target));
        }

        return { value: { loaded: models.map((target) => target.id as number), results }, models };
    };
    const Wrapper = wrapper === null ? null : wrapper.startsWith("Model.") ? Model : wrapper.startsWith("User.") ? User : Class;

    return {
        code: `const results = [];\n${wrapped(wrapper, body)}`,
        tables: table === "posts" ? ["posts", "users"] : [table],
        run: async () => {
            if (Wrapper === null) {
                return work();
            }

            return untimed ? Wrapper.withoutTimestamps(work) : Wrapper.withoutTouching(work);
        },
        expect: (state) => {
            const rows = (state[table] as (UserRow | PostRow | OrderRow)[]).filter((row) => ids.includes(row.id));
            const visible = (row: object) =>
                table !== "users" ||
                (load === "with" ? true : load === "only" ? (row as UserRow).deleted_at !== null : (row as UserRow).deleted_at === null);
            const timestamps = !untimed;
            const touch = (row: object, group: string) => {
                if (table === "posts" && !untouched) {
                    touchAuthor(state, row as PostRow, group);
                }
            };
            const remove1 = (row: object) => remove(state, table, [row]);
            const deleteRow = (row: object) => {
                const id = (row as { id: number }).id;

                if (table === "users") {
                    const stamp = new Stamp(`delete ${id}`);

                    (row as UserRow).deleted_at = stamp;

                    if (timestamps) {
                        (row as UserRow).updated_at = stamp;
                    }

                    return;
                }

                touch(row, `touch ${id}`);
                remove1(row);
            };
            const saveRow = (row: object, values: Record<string, unknown>): boolean => {
                const id = (row as { id: number }).id;
                const given = { ...values };

                if (typeof given.email === "string") {
                    given.email = given.email.trim().toLowerCase();
                }

                if (!changedBy(table, row, given)) {
                    return true;
                }

                for (const [key, value] of Object.entries(given)) {
                    assign(table, row, key, value);
                }

                if (timestamps) {
                    (row as { updated_at: Date }).updated_at = new Stamp(`save ${id}`);
                }

                touch(row, `touch ${id}`);

                return true;
            };

            if (action === "destroy") {
                const found = rows.filter((row) => table !== "users" || (row as UserRow).deleted_at === null);

                found.forEach(deleteRow);

                return outcome(returns({ loaded: [], results: [found.length] }));
            }

            const loaded = rows.filter(visible);
            const results: unknown[] = [];
            const kept: ModelCheck[] = [];

            for (const row of loaded) {
                const id = (row as { id: number }).id;

                switch (action) {
                    case "save":
                    case "saveQuietly":
                        results.push(saveRow(row, assignments));
                        break;
                    case "update":
                    case "updateQuietly":
                        results.push(saveRow(row, fillable(table, updates)));
                        break;
                    case "delete":
                    case "deleteQuietly":
                        deleteRow(row);
                        results.push(true);
                        break;
                    case "forceDelete":
                        touch(row, `touch ${id}`);
                        remove1(row);
                        results.push(true);
                        break;
                    case "restore":
                        if ((row as UserRow).deleted_at !== null) {
                            (row as UserRow).deleted_at = null;

                            if (timestamps) {
                                (row as UserRow).updated_at = new Stamp(`restore ${id}`);
                            }
                        }

                        results.push(true);
                        break;
                    case "touch":
                        if (!timestamps) {
                            results.push(false);
                            break;
                        }

                        (row as { updated_at: Date }).updated_at = new Stamp(`touch ${table} ${id}`);
                        touch(row, `touch ${id}`);
                        results.push(true);
                        break;
                    case "increment":
                    case "decrement":
                        addTo(table, row, column, amount, action === "increment" ? 1 : -1);

                        for (const [key, value] of Object.entries(extra ?? {})) {
                            assign(table, row, key, value);
                        }

                        if (timestamps) {
                            (row as { updated_at: Date }).updated_at = new Stamp(`${action} ${id}`);
                        }

                        results.push(1);
                        break;
                }

                const gone = !(state[table] as object[]).includes(row);

                kept.push({ table, row: gone ? null : row, complete: true, created: null });
            }

            return outcome(returns({ loaded: loaded.map((row) => (row as { id: number }).id), results }), kept);
        }
    };
}

// ------------------------------------------------------------------ creates through relations

/**
 * Create or save models through a relation: a user's posts (each post touches its author) or orders, a country's
 * users, or a role's users (each linked with its pivot values), or a role made and linked through a user's roles.
 */
function relationCreate(g: Gen): Step | null {
    const owners = g.data.users;
    const kind = g.random.weighted([
        ["postsMany", owners.length ? 30 : 0],
        ["postsSaveMany", owners.length ? 15 : 0],
        ["postsOne", owners.length ? 10 : 0],
        ["orders", 15],
        ["countryUsers", 15],
        ["roleUsers", 12],
        ["userRole", 8]
    ] as const);
    const complete = g.dialect !== "mysql";
    const count = kind === "postsOne" || kind === "userRole" ? 1 : g.random.int(1, 3);

    switch (kind) {
        case "postsMany":
        case "postsSaveMany":
        case "postsOne": {
            const owner = g.random.pick(owners);
            const records = Array.from({ length: count }, () => ({
                title: newTitle(g),
                ...someValues(g, "posts", ["body", "published_at", "votes"], 0.5),
                ...(g.random.chance(0.08) ? { created_at: timeValue(g) } : {})
            }));
            const setup = `const user = await User.withTrashed().findOrFail(${owner.id});\n`;
            const code =
                kind === "postsMany"
                    ? `await user.related("posts").createMany(${literal(records)});`
                    : kind === "postsSaveMany"
                      ? `await user.related("posts").saveMany([${records.map((record) => `new Post(${literal(record)})`).join(", ")}]);`
                      : `await user.related("posts").create(${literal(records[0])});`;

            return {
                code: `${setup}${code}`,
                tables: ["posts", "users"],
                run: async () => {
                    const posts = ((await User.withTrashed().findOrFail(owner.id)) as AnyQuery).related("posts");
                    const value =
                        kind === "postsMany"
                            ? await posts.createMany(records)
                            : kind === "postsSaveMany"
                              ? await posts.saveMany(records.map((record) => new Post(record as never)))
                              : await posts.create(records[0]);

                    return { value, models: kind === "postsOne" ? [value] : [...value] };
                },
                expect: (state, ctx) => {
                    const made = records.map((record, i) => {
                        const stamp = new Stamp(`create ${i}`);
                        const row = newRow(
                            "posts",
                            { ...fillable("posts", record), user_id: owner.id, created_at: stamp, updated_at: stamp },
                            ctx.newId()
                        );

                        state.posts.push(row as unknown as PostRow);
                        touchAuthor(state, row as unknown as PostRow, `touch ${i}`);

                        return row;
                    });

                    return outcome(
                        kind === "postsOne" ? () => undefined : inOrder,
                        made.map((row) => ({ table: "posts", row, complete, created: true }))
                    );
                }
            };
        }
        case "orders": {
            const owner = g.random.pick(g.data.users);
            const records = Array.from({ length: count }, () => ({ total: decimalValue(g, 100, 99_999), created_at: newOrderTime(g) }));

            return {
                code: `const user = await User.withTrashed().findOrFail(${owner.id});\nawait user.related("orders").createMany(${literal(records)});`,
                tables: ["orders"],
                run: async () => {
                    const value = await ((await User.withTrashed().findOrFail(owner.id)) as AnyQuery).related("orders").createMany(records);

                    return { value, models: [...value] };
                },
                expect: (state, ctx) => {
                    const made = records.map((record, i) => {
                        const row = newRow("orders", { ...record, user_id: owner.id, updated_at: new Stamp(`create ${i}`) }, ctx.newId());

                        state.orders.push(row as unknown as OrderRow);

                        return row;
                    });

                    return outcome(
                        inOrder,
                        made.map((row) => ({ table: "orders", row, complete, created: true }))
                    );
                }
            };
        }
        case "countryUsers":
        case "roleUsers": {
            const records = Array.from({ length: count }, () => {
                const name = g.random.pick(NAMES);

                return { name, email: newEmail(g, name), ...someValues(g, "users", ["votes", "status", "balance"], 0.4) };
            });
            const pivots = records.map(() =>
                g.random.chance(0.5) ? { expires_at: g.random.chance(0.3) ? null : g.random.instant(EARLY, LATE) } : {}
            );
            const country = g.random.pick(g.data.countries);
            const role = g.random.pick(g.data.roles);
            const country1 = kind === "countryUsers";
            const setup = country1
                ? `const country = await Country.findOrFail(${country.id});\n`
                : `const role = await Role.findOrFail(${role.id});\n`;
            const call = country1
                ? `country.related("users").createMany(${literal(records)})`
                : `role.related("users").createMany(${literal(records)}, ${literal(pivots)})`;

            return {
                code: `${setup}await ${call};`,
                tables: country1 ? ["users"] : ["users", "role_user"],
                run: async () => {
                    const relation = country1
                        ? ((await Country.findOrFail(country.id)) as AnyQuery).related("users")
                        : ((await Role.findOrFail(role.id)) as AnyQuery).related("users");
                    const value = country1 ? await relation.createMany(records) : await relation.createMany(records, pivots);

                    return { value, models: [...value] };
                },
                expect: (state, ctx) => {
                    const made = records.map((record, i) => {
                        const stamp = new Stamp(`create ${i}`);
                        const row = newRow(
                            "users",
                            { ...fillable("users", record), ...(country1 ? { country_id: country.id } : {}), created_at: stamp, updated_at: stamp },
                            ctx.newId()
                        );

                        state.users.push(row as unknown as UserRow);

                        if (!country1) {
                            const linked = new Stamp(`link ${i}`);

                            state.role_user.push(linkOf(row, "user_id", { role_id: role.id, ...pivots[i], created_at: linked, updated_at: linked }));
                        }

                        return row;
                    });

                    return outcome(
                        inOrder,
                        made.map((row) => ({ table: "users", row, complete, created: true }))
                    );
                }
            };
        }
        case "userRole": {
            const owner = g.random.pick(g.data.users);
            const record = { name: `${g.random.pick(WORDS)}-${g.unique()}` };
            const pivot = g.random.chance(0.6) ? { expires_at: g.random.chance(0.3) ? null : g.random.instant(EARLY, LATE) } : {};

            return {
                code: `const user = await User.withTrashed().findOrFail(${owner.id});\nawait user.related("roles").create(${literal(record)}, ${literal(pivot)});`,
                tables: ["roles", "role_user"],
                run: async () => {
                    const value = await ((await User.withTrashed().findOrFail(owner.id)) as AnyQuery).related("roles").create(record, pivot);

                    return { value, models: [value] };
                },
                expect: (state, ctx) => {
                    const stamp = new Stamp("create");
                    const row = newRow("roles", { ...record, created_at: stamp, updated_at: stamp }, ctx.newId());
                    const linked = new Stamp("link");

                    state.roles.push(row as unknown as RoleRow);
                    state.role_user.push(linkOf(row, "role_id", { user_id: owner.id, ...pivot, created_at: linked, updated_at: linked }));

                    return outcome(() => undefined, [{ table: "roles", row, complete, created: true }]);
                }
            };
        }
    }
}

/**
 * A role link to a row made in the same step: its key reads the row's id, which is known once the row is read back.
 */
function linkOf(row: Record<string, unknown>, key: "user_id" | "role_id", values: Record<string, unknown>): RoleUserRow {
    const link = newRow("role_user", values, null);

    Object.defineProperty(link, key, { get: () => row.id, enumerable: true, configurable: true });

    return link as unknown as RoleUserRow;
}

/**
 * A check that the models a create returned come in the order of the records, so their new ids count up.
 */
function inOrder(actual: unknown, out: string[]): void {
    const ids = [...((actual as AnyQuery[]) ?? [])].map((item) => item?.id as number);

    if (ids.some((id, i) => i > 0 && id <= ids[i - 1]!)) {
        out.push(`the models came back with ids [${ids.join(", ")}], not counting up in the order of the records`);
    }
}

// ------------------------------------------------------------------ pivot writes

/** A pivot-write method. */
type PivotMethod = "attach" | "detach" | "sync" | "syncWithoutDetaching" | "syncWithPivotValues" | "toggle" | "updateExistingPivot";

/** The side a pivot write starts from: a user's roles, a member's roles through a filtered relation, or a role's users. */
interface PivotParent {
    setup: string;
    start: string;
    open: () => Promise<AnyQuery>;
    parentId: number;
    parentKey: "user_id" | "role_id";
    relatedKey: "role_id" | "user_id";
    /** The relation definition's own filter on a link. */
    definition: (link: RoleUserRow) => boolean;
    /** The value withPivotValue() writes into each link it makes. */
    pivotValue: Date | null;
    /** Whether the relation writes through a pivot class, whose update writes only a changed link. */
    usesModel: boolean;
    /** Whether a write through it touches the related rows (the parent's `touches` names it). */
    touches: boolean;
    /** The related keys to write: linked ones, and some that aren't. */
    ids: number[];
}

/** The relations of Member and the filter each one's definition adds. */
const MEMBER_RELATIONS: Record<string, { definition: (link: RoleUserRow) => boolean; pivotValue: Date | null }> = {
    roles: { definition: () => true, pivotValue: null },
    lastingRoles: { definition: (link) => link.expires_at === null, pivotValue: null },
    expiringRoles: { definition: (link) => link.expires_at !== null && link.expires_at.getTime() > EXPIRY_LINE.getTime(), pivotValue: null },
    expiredRoles: { definition: (link) => link.expires_at !== null && link.expires_at.getTime() <= EXPIRY_LINE.getTime(), pivotValue: null },
    trialRoles: { definition: (link) => link.expires_at !== null && link.expires_at.getTime() === TRIAL_END.getTime(), pivotValue: TRIAL_END }
};

/**
 * The side a pivot write starts from.
 */
function pickPivotParent(g: Gen): PivotParent {
    const kind = g.random.weighted([
        ["user", 35],
        ["member", 40],
        ["role", 25]
    ] as const);
    const roleIds = g.data.roles.map((row) => row.id);

    if (kind === "role") {
        const role = g.random.pick(g.data.roles);
        const linked = g.data.roleUsers.filter((link) => link.role_id === role.id).map((link) => link.user_id);
        const others = g.random.sample(g.data.users, 6).map((row) => row.id);

        return {
            setup: `const role = await Role.findOrFail(${role.id});\n`,
            start: `role.related("users")`,
            open: async () => ((await Role.findOrFail(role.id)) as AnyQuery).related("users"),
            parentId: role.id,
            parentKey: "role_id",
            relatedKey: "user_id",
            definition: () => true,
            pivotValue: null,
            usesModel: false,
            touches: false,
            ids: [...new Set([...g.random.sample(linked, 6), ...others])]
        };
    }

    const user = g.random.pick(g.data.users.filter((row) => g.data.rolesOf(row.id).length >= 1));

    if (kind === "user") {
        return {
            setup: `const user = await User.withTrashed().findOrFail(${user.id});\n`,
            start: `user.related("roles")`,
            open: async () => ((await User.withTrashed().findOrFail(user.id)) as AnyQuery).related("roles"),
            parentId: user.id,
            parentKey: "user_id",
            relatedKey: "role_id",
            definition: () => true,
            pivotValue: null,
            usesModel: true,
            touches: false,
            ids: roleIds
        };
    }

    const relation = g.random.weighted([
        ["roles", 35],
        ["lastingRoles", 20],
        ["expiringRoles", 20],
        ["expiredRoles", 15],
        ["trialRoles", 10]
    ] as const);

    return {
        setup: `const member = await Member.withTrashed().findOrFail(${user.id});\n`,
        start: `member.related("${relation}")`,
        open: async () => ((await Member.withTrashed().findOrFail(user.id)) as AnyQuery).related(relation),
        parentId: user.id,
        parentKey: "user_id",
        relatedKey: "role_id",
        definition: MEMBER_RELATIONS[relation]!.definition,
        pivotValue: MEMBER_RELATIONS[relation]!.pivotValue,
        usesModel: false,
        touches: relation === "roles",
        ids: roleIds
    };
}

/** One id a pivot write gives, with its own pivot attributes. */
interface PivotRecord {
    id: number;
    attributes: Record<string, unknown>;
}

/**
 * The ids a pivot write takes, in the form it takes them: one id, a list, or ids with their pivot attributes, as
 * records in the order the write reads them (the same id twice is the last one given).
 */
function parseIds(ids: unknown): PivotRecord[] {
    if (typeof ids === "number") {
        return [{ id: ids, attributes: {} }];
    }

    if (Array.isArray(ids)) {
        const byId = new Map<number, PivotRecord>();

        for (const id of ids as number[]) {
            byId.delete(id);
            byId.set(id, { id, attributes: {} });
        }

        return [...byId.values()];
    }

    return Object.entries(ids as Record<string, Record<string, unknown>>).map(([id, attributes]) => ({
        id: Number(id),
        attributes: { ...attributes }
    }));
}

/**
 * Pivot attributes: an expires_at, now and then null, or the line roles expire by.
 */
function pivotAttributes(g: Gen): Record<string, unknown> {
    const kind = g.random.weighted([
        ["none", 20],
        ["null", 25],
        ["line", 10],
        ["past", 20],
        ["future", 25]
    ] as const);

    switch (kind) {
        case "none":
            return {};
        case "null":
            return { expires_at: null };
        case "line":
            return { expires_at: EXPIRY_LINE };
        case "past":
            return { expires_at: g.random.instant(EARLY, LATE) };
        case "future":
            return { expires_at: g.random.instant(new Date("2031-01-01T00:00:00.000Z"), new Date("2034-01-01T00:00:00.000Z")) };
    }
}

/**
 * The ids for a pivot write, in one of its forms.
 */
function pivotIds(g: Gen, parent: PivotParent, withAttributes: boolean): unknown {
    const picked = g.random.sample(
        parent.ids,
        g.random.weighted([
            [1, 40],
            [2, 35],
            [3, 25]
        ] as const)
    );

    if (withAttributes) {
        return Object.fromEntries(picked.map((id) => [id, pivotAttributes(g)]));
    }

    if (picked.length === 1 && g.random.chance(0.5)) {
        return picked[0];
    }

    // the same id twice now and then
    return g.random.chance(0.1) ? [...picked, picked[0]] : picked;
}

/**
 * A write to a pivot table through a relation: attach, detach, sync, syncWithoutDetaching, syncWithPivotValues,
 * toggle or updateExistingPivot, with pivot values, through relations whose definitions filter the links and with
 * filters added to the relation query (an orWherePivot among them), or their OrFail forms.
 */
function pivotWrite(g: Gen): Step {
    const parent = pickPivotParent(g);
    const method = g.random.weighted<PivotMethod>([
        ["attach", 20],
        ["detach", 18],
        ["sync", 20],
        ["syncWithoutDetaching", 10],
        ["syncWithPivotValues", 10],
        ["toggle", 12],
        ["updateExistingPivot", 14]
    ]);
    const filters = pickPivotFilters(g, parent.relatedKey, parent.ids);
    // a condition on the related table doesn't reach the pivot writes
    const other = g.random.chance(0.12)
        ? parent.relatedKey === "role_id"
            ? ["roles.name", g.random.pick(g.data.roles).name]
            : ["users.status", "active"]
        : null;
    const orFail = method !== "syncWithPivotValues" && g.random.chance(0.25);
    let args: unknown[];

    switch (method) {
        case "attach": {
            const shared = g.random.chance(0.4) ? pivotAttributes(g) : null;

            args = [pivotIds(g, parent, g.random.chance(0.3)), ...(shared ? [shared] : [])];
            break;
        }
        case "detach":
            args = g.random.chance(0.25) ? [] : [pivotIds(g, parent, false)];
            break;
        case "sync":
        case "syncWithoutDetaching":
            args = [pivotIds(g, parent, g.random.chance(0.4))];

            if (method === "sync" && g.random.chance(0.15)) {
                args.push(false);
            }

            break;
        case "syncWithPivotValues": {
            const ids = pivotIds(g, parent, false);

            args = [ids, { expires_at: pivotAttributes(g).expires_at ?? null }];
            break;
        }
        case "toggle":
            args = [pivotIds(g, parent, g.random.chance(0.3))];
            break;
        case "updateExistingPivot": {
            const attributes = pivotAttributes(g);

            args = [g.random.pick(parent.ids), "expires_at" in attributes ? attributes : { expires_at: null }];
            break;
        }
    }

    const name = orFail ? `${method}OrFail` : method;
    const apply = (q: AnyQuery) => {
        for (const filter of filters) {
            q[filter.method](...filter.args);
        }

        if (other) {
            q.where(...other);
        }

        return q[name](...args);
    };

    return {
        code: `${parent.setup}await ${chain(parent.start, apply)};`,
        tables: parent.touches ? ["role_user", "roles"] : ["role_user"],
        run: async () => ({ value: await apply(await parent.open()), models: [] }),
        expect: (state) => {
            const links = () => state.role_user.filter((link) => link[parent.parentKey] === parent.parentId);
            const visible = (link: RoleUserRow) => parent.definition(link) && pivotTruth(filters, link);
            const current = () => links().filter(visible);
            const linkFor = (id: number) => links().find((link) => link[parent.relatedKey] === id);
            const attach = (records: PivotRecord[], shared: Record<string, unknown>) => {
                for (const record of records) {
                    const stamp = new Stamp(`link ${record.id}`);

                    state.role_user.push(
                        newRow(
                            "role_user",
                            {
                                [parent.parentKey]: parent.parentId,
                                [parent.relatedKey]: record.id,
                                expires_at: parent.pivotValue,
                                created_at: stamp,
                                updated_at: stamp,
                                ...shared,
                                ...record.attributes
                            },
                            null
                        ) as unknown as RoleUserRow
                    );
                }
            };
            const detach = (gone: RoleUserRow[]) => remove(state, "role_user", gone);
            const update = (id: number, attributes: Record<string, unknown>): number => {
                const link = current().find((item) => item[parent.relatedKey] === id);

                if (!link) {
                    return 0;
                }

                if (parent.usesModel && !changedBy("role_user", link, attributes)) {
                    return 0;
                }

                for (const [column, value] of Object.entries(attributes)) {
                    assign("role_user", link, column, value);
                }

                link.updated_at = new Stamp(`update ${id}`);

                return 1;
            };
            const touch = () => {
                if (!parent.touches) {
                    return;
                }

                const stamp = new Stamp("touch roles");

                for (const link of links()) {
                    const role = state.roles.find((row) => row.id === link.role_id);

                    if (role) {
                        role.updated_at = stamp;
                    }
                }
            };
            // an attach of an id that's linked already, seen or not, breaks the pivot's key
            const clashes = (records: PivotRecord[]) => records.some((record) => linkFor(record.id) !== undefined);

            switch (method) {
                case "attach": {
                    const records = parseIds(args[0]);

                    if (clashes(records)) {
                        return failure();
                    }

                    attach(records, (args[1] as Record<string, unknown> | undefined) ?? {});
                    touch();

                    return outcome(returns(undefined));
                }
                case "detach": {
                    const only = args.length ? parseIds(args[0]).map((record) => record.id) : null;
                    const gone = current().filter((link) => only === null || only.includes(link[parent.relatedKey]));

                    detach(gone);
                    touch();

                    return outcome(returns(gone.length));
                }
                case "sync":
                case "syncWithoutDetaching":
                case "syncWithPivotValues": {
                    const records =
                        method === "syncWithPivotValues"
                            ? parseIds(args[0]).map((record) => ({ id: record.id, attributes: { ...(args[1] as Record<string, unknown>) } }))
                            : parseIds(args[0]);
                    const detaching = method !== "syncWithoutDetaching" && args[1] !== false;
                    const seen = current().map((link) => link[parent.relatedKey]);
                    const wanted = new Set(records.map((record) => record.id));
                    const fresh = records.filter((record) => !seen.includes(record.id));

                    if (clashes(fresh)) {
                        return failure();
                    }

                    const result = { attached: [] as number[], detached: [] as number[], updated: [] as number[] };

                    if (detaching) {
                        const gone = current().filter((link) => !wanted.has(link[parent.relatedKey]));

                        detach(gone);
                        result.detached.push(...gone.map((link) => link[parent.relatedKey]));
                    }

                    for (const record of records) {
                        if (!seen.includes(record.id)) {
                            attach([record], {});
                            result.attached.push(record.id);
                        } else if (Object.keys(record.attributes).length && update(record.id, record.attributes)) {
                            result.updated.push(record.id);
                        }
                    }

                    if (result.attached.length || result.detached.length || result.updated.length) {
                        touch();
                    }

                    return outcome((actual, out) => {
                        const got = actual as { attached?: unknown[]; detached?: unknown[]; updated?: unknown[] } | null;
                        const sorted = (list: unknown[] | undefined) => [...(list ?? [])].map(Number).sort((a, b) => a - b);

                        returns(result.attached, "attached")(got?.attached?.map(Number), out);
                        returns(sorted(result.detached), "detached")(sorted(got?.detached), out);
                        returns(result.updated, "updated")(got?.updated?.map(Number), out);
                    });
                }
                case "toggle": {
                    const records = parseIds(args[0]);
                    const seen = current().map((link) => link[parent.relatedKey]);
                    const off = records.filter((record) => seen.includes(record.id));
                    const on = records.filter((record) => !seen.includes(record.id));

                    if (clashes(on)) {
                        return failure();
                    }

                    detach(current().filter((link) => off.some((record) => record.id === link[parent.relatedKey])));
                    attach(on, {});

                    if (off.length || on.length) {
                        touch();
                    }

                    return outcome((actual, out) => {
                        const got = actual as { attached?: unknown[]; detached?: unknown[] } | null;

                        returns(
                            on.map((record) => record.id),
                            "attached"
                        )(got?.attached?.map(Number), out);
                        returns(
                            off.map((record) => record.id),
                            "detached"
                        )(got?.detached?.map(Number), out);
                    });
                }
                case "updateExistingPivot": {
                    const count = update(args[0] as number, args[1] as Record<string, unknown>);

                    if (count) {
                        touch();
                    }

                    return outcome(returns(count));
                }
            }
        }
    };
}

// ------------------------------------------------------------------ cases

/**
 * One random step of a case.
 */
function generateStep(g: Gen): Step {
    for (;;) {
        const kind = g.random.weighted([
            ["query", 30],
            ["join", 8],
            ["insert", 7],
            ["insertOrIgnore", 5],
            ["upsert", 7],
            ["findUser", 8],
            ["findPost", 5],
            ["model", 14],
            ["relationCreate", 8],
            ["pivot", 14]
        ] as const);

        switch (kind) {
            case "query":
                return queryWrite(g);
            case "join":
                return joinWrite(g);
            case "insert":
                return insertWrite(g);
            case "insertOrIgnore":
                return insertOrIgnoreWrite(g);
            case "upsert":
                return upsertWrite(g);
            case "findUser":
                return findOrCreateUser(g);
            case "findPost": {
                const step = findOrCreatePost(g);

                if (step) {
                    return step;
                }

                break;
            }
            case "model":
                return modelWrite(g);
            case "relationCreate": {
                const step = relationCreate(g);

                if (step) {
                    return step;
                }

                break;
            }
            case "pivot":
                return pivotWrite(g);
        }
    }
}

/**
 * One random case: a write, or a run of two or three, each worked out on the rows the ones before it left.
 */
export function generateCase(random: Random, data: ApplicationData, features: Features, dialect: DialectName): WriteCase {
    const count = random.weighted([
        [1, 55],
        [2, 30],
        [3, 15]
    ] as const);
    let n = 0;
    const g: Gen = { random, data, features, dialect, last: false, unique: () => ++n };
    const steps: Step[] = [];

    for (let i = 0; i < count; i++) {
        g.last = i === count - 1;

        const step = generateStep(g);

        steps.push(step);
    }

    return { steps };
}
