import { afterAll, beforeAll } from "vitest";
import { addConnection, closeConnections, connection, Model, Schema, sql } from "folio-orm";
import { connectionConfig, dialect } from "#tests/support/db";
import { createSchema } from "#tests/support/schema";
import { Comment, Country, Order, Post, Role, RoleUser, Tag, User, Video } from "#tests/support/models";

/*
 * The application data set: a fixed, seeded set of countries, users, posts, videos, comments, tags, roles and orders,
 * written through the shared models the way an application writes them, and kept in memory with the ids the database
 * gave them. Tests read the in-memory rows to work out the answer a query should give, and never ask folio for it.
 *
 * Every value is chosen so it compares and sorts the same on the four databases: sort keys are integers, dates,
 * lowercase single words or capitalized single-word names, times are whole seconds, and titles with several words are
 * only for filtering.
 */

/** The seed the data set is made from. Change it and every row changes. */
export const DATA_SEED = 20_261_129;

/** The first instant rows are created at: 2023-01-01, UTC. */
export const FIRST_DAY = new Date("2023-01-01T00:00:00.000Z");

/** The instant rows are created before: 2026-01-01, UTC. */
export const LAST_DAY = new Date("2026-01-01T00:00:00.000Z");

/** Role links that expire before this instant have expired; those after it expire in the future. */
export const EXPIRY_LINE = new Date("2028-01-01T00:00:00.000Z");

/** The countries, as name and code. */
export const COUNTRIES = [
    ["Britain", "GB"],
    ["France", "FR"],
    ["Germany", "DE"],
    ["Ireland", "IE"],
    ["Italy", "IT"],
    ["Norway", "NO"],
    ["Spain", "ES"],
    ["Sweden", "SE"]
] as const;

/** The first names users are given; each is used by several users. */
export const NAMES = [
    "Adam",
    "Alice",
    "Anna",
    "Bella",
    "Ben",
    "Beth",
    "Carl",
    "Chris",
    "Clara",
    "Daniel",
    "David",
    "Dora",
    "Ella",
    "Emma",
    "Eve",
    "Frank",
    "Fred",
    "George",
    "Grace",
    "Hannah",
    "Harry",
    "Ian",
    "Isla",
    "Jack",
    "Jane",
    "Kate",
    "Kevin",
    "Liam",
    "Lucy",
    "Mark",
    "Mia",
    "Nina",
    "Noah",
    "Olivia",
    "Oscar",
    "Paul",
    "Peter",
    "Quinn",
    "Rose",
    "Ruby",
    "Sam",
    "Simon",
    "Tess",
    "Tom",
    "Uma",
    "Vera",
    "Victor",
    "Wendy",
    "Will",
    "Zoe"
] as const;

/** A user's status. */
export const STATUSES = ["active", "inactive", "banned"] as const;

/** The themes in users' settings. */
export const THEMES = ["dark", "light", "system"] as const;

/** The languages in users' settings. */
export const LANGUAGES = ["de", "en", "es", "fr", "it", "pt"] as const;

/** The lowercase words titles and comment bodies are made of. */
export const WORDS = [
    "autumn",
    "bread",
    "bridge",
    "castle",
    "coffee",
    "copper",
    "cotton",
    "country",
    "festival",
    "forest",
    "garden",
    "harbour",
    "harvest",
    "island",
    "journey",
    "kitchen",
    "letters",
    "library",
    "light",
    "london",
    "market",
    "meadow",
    "morning",
    "music",
    "night",
    "orchard",
    "paper",
    "river",
    "roses",
    "school",
    "silver",
    "spring",
    "station",
    "stone",
    "summer",
    "travel",
    "valley",
    "village",
    "window",
    "winter"
] as const;

/** The tag names. */
export const TAG_NAMES = [
    "art",
    "books",
    "coding",
    "cooking",
    "design",
    "family",
    "fashion",
    "film",
    "fitness",
    "food",
    "gaming",
    "garden",
    "health",
    "history",
    "music",
    "nature",
    "news",
    "outdoors",
    "photos",
    "science",
    "sport",
    "style",
    "tech",
    "travel",
    "writing"
] as const;

/** The role names. */
export const ROLE_NAMES = ["admin", "author", "editor", "moderator", "support", "viewer"] as const;

/** A user's settings document. */
export interface UserSettings {
    theme: (typeof THEMES)[number];
    languages: string[];
    notifications: boolean;
}

/** A country, as the database holds it. */
export interface CountryRow {
    id: number;
    name: string;
    code: string;
}

/** A user, with each value as the User model reads it. */
export interface UserRow {
    id: number;
    name: string;
    email: string;
    country_id: number | null;
    settings: UserSettings | null;
    is_admin: boolean;
    votes: number;
    /** Exact decimal text with two places, as the `decimal:2` cast reads it: "-12.50". */
    balance: string;
    status: (typeof STATUSES)[number];
    /** Midnight UTC of the birthday, as the `date` cast reads it. */
    born_on: Date | null;
    deleted_at: Date | null;
    created_at: Date;
    updated_at: Date;
}

/** A post. */
export interface PostRow {
    id: number;
    user_id: number;
    /** Several words and a four-digit number, such as "Garden roses winter 0042". */
    title: string;
    body: string | null;
    published_at: Date | null;
    votes: number;
    created_at: Date;
    updated_at: Date;
}

/** A video. */
export interface VideoRow {
    id: number;
    title: string;
    created_at: Date;
    updated_at: Date;
}

/** A comment on a post or a video, by a user or by nobody. */
export interface CommentRow {
    id: number;
    commentable_type: "post" | "video";
    commentable_id: number;
    user_id: number | null;
    body: string;
    created_at: Date;
    updated_at: Date;
}

/** A tag. */
export interface TagRow {
    id: number;
    name: string;
}

/** A tag on a post or a video. */
export interface TaggableRow {
    tag_id: number;
    taggable_type: "post" | "video";
    taggable_id: number;
}

/** A role. */
export interface RoleRow {
    id: number;
    name: string;
    created_at: Date;
    updated_at: Date;
}

/** A user's role: the role_user row. */
export interface RoleUserRow {
    user_id: number;
    role_id: number;
    /** Null for a link that never expires, before EXPIRY_LINE for one that has, after it for one that will. */
    expires_at: Date | null;
    created_at: Date;
    updated_at: Date;
}

/** An order. */
export interface OrderRow {
    id: number;
    user_id: number;
    /** Exact decimal text with two places, as the `decimal:2` cast reads it: "120.05". */
    total: string;
    created_at: Date;
    updated_at: Date;
}

/** A role a user has, with the link that gives it. */
export interface UserRole {
    role: RoleRow;
    link: RoleUserRow;
}

/**
 * A small seeded random number generator (mulberry32): the same seed gives the same numbers on every run.
 */
export class Random {
    #state: number;

    /**
     * A generator that starts from `seed`.
     */
    constructor(seed: number) {
        this.#state = seed >>> 0;
    }

    /**
     * The next number, at least 0 and below 1.
     */
    next(): number {
        this.#state = (this.#state + 0x6d2b79f5) >>> 0;

        let t = this.#state;

        t = Math.imul(t ^ (t >>> 15), t | 1);
        t ^= t + Math.imul(t ^ (t >>> 7), t | 61);

        return ((t ^ (t >>> 14)) >>> 0) / 4_294_967_296;
    }

    /**
     * A whole number from `min` to `max`, both included.
     */
    int(min: number, max: number): number {
        return min + Math.floor(this.next() * (max - min + 1));
    }

    /**
     * True with the chance `p` (0 to 1).
     */
    chance(p: number): boolean {
        return this.next() < p;
    }

    /**
     * One item of a list that isn't empty.
     */
    pick<T>(list: readonly T[]): T {
        if (!list.length) {
            throw new Error("pick() needs a list with items.");
        }

        return list[Math.floor(this.next() * list.length)]!;
    }

    /**
     * Up to `count` different items of a list, in random order.
     */
    sample<T>(list: readonly T[], count: number): T[] {
        return this.shuffle(list).slice(0, count);
    }

    /**
     * A shuffled copy of a list.
     */
    shuffle<T>(list: readonly T[]): T[] {
        const copy = [...list];

        for (let i = copy.length - 1; i > 0; i--) {
            const j = Math.floor(this.next() * (i + 1));

            [copy[i], copy[j]] = [copy[j]!, copy[i]!];
        }

        return copy;
    }

    /**
     * One of several choices, each as likely as its weight.
     */
    weighted<T>(choices: readonly (readonly [T, number])[]): T {
        const total = choices.reduce((sum, [, weight]) => sum + weight, 0);
        let left = this.next() * total;

        for (const [choice, weight] of choices) {
            left -= weight;

            if (left < 0) {
                return choice;
            }
        }

        return choices[choices.length - 1]![0];
    }

    /**
     * An instant on a whole second, at or after `from` and before `to`.
     */
    instant(from: Date, to: Date): Date {
        const seconds = Math.floor((to.getTime() - from.getTime()) / 1000);

        return new Date(from.getTime() + this.int(0, seconds - 1) * 1000);
    }
}

/** The taggables table, which the shared models reach only through their tag relations: here to write its rows. */
class Taggable extends Model.table("taggables") {
    static override timestamps = false;
}

/** A day in milliseconds. */
const DAY = 86_400_000;

/**
 * Exact decimal text with two places for a number of cents: 1250 is "12.50", -5 is "-0.05".
 */
export function centsToText(cents: number): string {
    const sign = cents < 0 ? "-" : "";
    const whole = Math.floor(Math.abs(cents) / 100);
    const part = String(Math.abs(cents) % 100).padStart(2, "0");

    return `${sign}${whole}.${part}`;
}

/**
 * The number of cents in decimal text or a number: "12.50" and 12.5 are 1250.
 */
export function textToCents(value: string | number): number {
    return Math.round(Number(value) * 100);
}

/**
 * A word with its first letter in capitals.
 */
function capitalized(word: string): string {
    return word.charAt(0).toUpperCase() + word.slice(1);
}

/**
 * A sequence number as four digits: 42 is "0042".
 */
function digits(n: number): string {
    return String(n).padStart(4, "0");
}

/**
 * The application data set: every row with its real id, and lookups between them. useApplicationData() returns one,
 * empty until the data is seeded in beforeAll, so read it inside tests only.
 */
export class ApplicationData {
    readonly countries: CountryRow[] = [];
    /** Every user, soft-deleted ones included (their deleted_at is set). */
    readonly users: UserRow[] = [];
    readonly posts: PostRow[] = [];
    readonly videos: VideoRow[] = [];
    readonly comments: CommentRow[] = [];
    readonly tags: TagRow[] = [];
    readonly taggables: TaggableRow[] = [];
    readonly roles: RoleRow[] = [];
    readonly roleUsers: RoleUserRow[] = [];
    readonly orders: OrderRow[] = [];

    #byId = new Map<string, Map<number, unknown>>();
    #children = new Map<string, Map<string, unknown[]>>();

    /**
     * The country with this id.
     */
    country(id: number): CountryRow {
        return this.#one("countries", id) as CountryRow;
    }

    /**
     * The user with this id, soft-deleted or not.
     */
    user(id: number): UserRow {
        return this.#one("users", id) as UserRow;
    }

    /**
     * The post with this id.
     */
    post(id: number): PostRow {
        return this.#one("posts", id) as PostRow;
    }

    /**
     * The video with this id.
     */
    video(id: number): VideoRow {
        return this.#one("videos", id) as VideoRow;
    }

    /**
     * The role with this id.
     */
    role(id: number): RoleRow {
        return this.#one("roles", id) as RoleRow;
    }

    /**
     * The tag with this id.
     */
    tag(id: number): TagRow {
        return this.#one("tags", id) as TagRow;
    }

    /**
     * The users of a country.
     */
    usersOf(countryId: number): UserRow[] {
        return this.#many("usersOf", String(countryId)) as UserRow[];
    }

    /**
     * A user's posts, in id order.
     */
    postsOf(userId: number): PostRow[] {
        return this.#many("postsOf", String(userId)) as PostRow[];
    }

    /**
     * A user's orders, in id order.
     */
    ordersOf(userId: number): OrderRow[] {
        return this.#many("ordersOf", String(userId)) as OrderRow[];
    }

    /**
     * The comments a user wrote, in id order.
     */
    commentsBy(userId: number): CommentRow[] {
        return this.#many("commentsBy", String(userId)) as CommentRow[];
    }

    /**
     * The comments on a post or a video, in id order.
     */
    commentsOn(type: "post" | "video", id: number): CommentRow[] {
        return this.#many("commentsOn", `${type}:${id}`) as CommentRow[];
    }

    /**
     * The tags of a post or a video, in tag id order.
     */
    tagsOf(type: "post" | "video", id: number): TagRow[] {
        return this.#many("tagsOf", `${type}:${id}`) as TagRow[];
    }

    /**
     * A user's roles with their links, in role id order.
     */
    rolesOf(userId: number): UserRole[] {
        return this.#many("rolesOf", String(userId)) as UserRole[];
    }

    /**
     * The users who aren't soft-deleted.
     */
    liveUsers(): UserRow[] {
        return this.users.filter((user) => user.deleted_at === null);
    }

    /**
     * Build the lookups once every row has its id.
     */
    index(): void {
        this.#byId = new Map();
        this.#children = new Map();

        const tables: [string, readonly { id: number }[]][] = [
            ["countries", this.countries],
            ["users", this.users],
            ["posts", this.posts],
            ["videos", this.videos],
            ["roles", this.roles],
            ["tags", this.tags]
        ];

        for (const [table, rows] of tables) {
            this.#byId.set(table, new Map(rows.map((row) => [row.id, row])));
        }

        const byId = <T extends { id: number }>(rows: readonly T[]) => [...rows].sort((a, b) => a.id - b.id);

        for (const user of byId(this.users)) {
            if (user.country_id !== null) {
                this.#add("usersOf", String(user.country_id), user);
            }
        }

        for (const post of byId(this.posts)) {
            this.#add("postsOf", String(post.user_id), post);
        }

        for (const order of byId(this.orders)) {
            this.#add("ordersOf", String(order.user_id), order);
        }

        for (const comment of byId(this.comments)) {
            if (comment.user_id !== null) {
                this.#add("commentsBy", String(comment.user_id), comment);
            }

            this.#add("commentsOn", `${comment.commentable_type}:${comment.commentable_id}`, comment);
        }

        for (const link of [...this.taggables].sort((a, b) => a.tag_id - b.tag_id)) {
            this.#add("tagsOf", `${link.taggable_type}:${link.taggable_id}`, this.tag(link.tag_id));
        }

        for (const link of [...this.roleUsers].sort((a, b) => a.role_id - b.role_id)) {
            this.#add("rolesOf", String(link.user_id), { role: this.role(link.role_id), link });
        }
    }

    /**
     * One row of a table by its id; a missing one is a mistake in the test.
     */
    #one(table: string, id: number): unknown {
        const row = this.#byId.get(table)?.get(id);

        if (row === undefined) {
            throw new Error(`The data set has no ${table} row with id ${id}.`);
        }

        return row;
    }

    /**
     * The rows a lookup holds under a key, or none.
     */
    #many(lookup: string, key: string): unknown[] {
        return this.#children.get(lookup)?.get(key) ?? [];
    }

    /**
     * Add a row to a lookup under a key.
     */
    #add(lookup: string, key: string, row: unknown): void {
        let map = this.#children.get(lookup);

        if (!map) {
            map = new Map();
            this.#children.set(lookup, map);
        }

        const list = map.get(key);

        if (list) {
            list.push(row);
        } else {
            map.set(key, [row]);
        }
    }
}

/** A row before it has an id; foreign keys still point at the parent's place in its list. */
type Planned<T, Refs extends string> = Omit<T, "id" | Refs> & { [K in Refs]: number | null };

/** The rows to write, in the order they are written, each pointing at its parents by their place in their lists. */
interface Plan {
    users: (Planned<UserRow, "country_id"> & { country: number | null })[];
    posts: (Omit<PostRow, "id" | "user_id"> & { user: number })[];
    videos: Omit<VideoRow, "id">[];
    comments: (Omit<CommentRow, "id" | "commentable_id" | "user_id"> & { target: number; user: number | null })[];
    taggables: { tag: number; taggable_type: "post" | "video"; target: number }[];
    roleUsers: (Omit<RoleUserRow, "user_id" | "role_id"> & { user: number; role: number })[];
    orders: (Omit<OrderRow, "id" | "user_id"> & { user: number })[];
}

/**
 * The rows of the data set, made from DATA_SEED: the same rows every time.
 */
function plan(): Plan {
    const random = new Random(DATA_SEED);
    const users: Plan["users"] = [];

    for (let i = 0; i < 400; i++) {
        const name = random.pick(NAMES);
        const created = users.length && random.chance(0.1) ? new Date(random.pick(users).created_at) : random.instant(FIRST_DAY, LAST_DAY);
        const updated = new Date(created.getTime() + random.int(0, 60 * 86_400) * 1000);
        const settings: UserSettings | null = random.chance(0.2)
            ? null
            : {
                  theme: random.pick(THEMES),
                  languages: random.sample(LANGUAGES, random.int(1, 3)).sort(),
                  notifications: random.chance(0.5)
              };
        const born = random.chance(0.25) ? null : new Date(Date.UTC(1950, 0, 1) + random.int(0, 21_500) * DAY);
        const cents = random.chance(0.03) ? 0 : random.int(-20_000, 500_000);

        users.push({
            name,
            email: `${name.toLowerCase()}${i + 1}@example.com`,
            country: random.chance(0.15) ? null : random.int(0, COUNTRIES.length - 1),
            country_id: null,
            settings,
            is_admin: random.chance(0.05),
            votes: random.int(0, 100),
            balance: centsToText(cents),
            status: random.weighted([
                ["active", 70],
                ["inactive", 20],
                ["banned", 10]
            ] as const),
            born_on: born,
            deleted_at: random.chance(0.1) ? new Date(updated.getTime() + random.int(1, 200 * 86_400) * 1000) : null,
            created_at: created,
            updated_at: updated
        });
    }

    const posts: Plan["posts"] = [];

    for (let i = 0; i < 1500; i++) {
        const created = posts.length && random.chance(0.05) ? new Date(random.pick(posts).created_at) : random.instant(FIRST_DAY, LAST_DAY);
        const words = random.sample(WORDS, 3);

        posts.push({
            user: random.int(0, users.length - 1),
            title: `${capitalized(words[0]!)} ${words[1]} ${words[2]} ${digits(i + 1)}`,
            body: random.chance(0.2) ? null : `About ${random.sample(WORDS, 4).join(" ")}`,
            published_at: random.chance(0.3) ? null : new Date(created.getTime() + random.int(0, 30 * 86_400) * 1000),
            votes: random.int(0, 50),
            created_at: created,
            updated_at: created
        });
    }

    const videos: Plan["videos"] = [];

    for (let i = 0; i < 120; i++) {
        const created = random.instant(FIRST_DAY, LAST_DAY);
        const words = random.sample(WORDS, 2);

        videos.push({ title: `${capitalized(words[0]!)} ${words[1]} ${digits(i + 1)}`, created_at: created, updated_at: created });
    }

    const comments: Plan["comments"] = [];

    for (let i = 0; i < 4000; i++) {
        const onPost = random.chance(0.8);
        const created = random.instant(FIRST_DAY, LAST_DAY);

        comments.push({
            commentable_type: onPost ? "post" : "video",
            target: onPost ? random.int(0, posts.length - 1) : random.int(0, videos.length - 1),
            user: random.chance(0.1) ? null : random.int(0, users.length - 1),
            body: `Comment ${digits(i + 1)} ${random.sample(WORDS, 3).join(" ")}`,
            created_at: created,
            updated_at: created
        });
    }

    const taggables: Plan["taggables"] = [];

    for (const [type, count] of [
        ["post", posts.length],
        ["video", videos.length]
    ] as const) {
        for (let target = 0; target < count; target++) {
            const tags = random.sample(
                TAG_NAMES.map((_, i) => i),
                random.weighted([
                    [0, 10],
                    [1, 25],
                    [2, 30],
                    [3, 25],
                    [4, 10]
                ] as const)
            );

            for (const tag of tags) {
                taggables.push({ tag, taggable_type: type, target });
            }
        }
    }

    const roleUsers: Plan["roleUsers"] = [];

    for (let user = 0; user < users.length; user++) {
        const roles = random.sample(
            ROLE_NAMES.map((_, i) => i),
            random.weighted([
                [0, 15],
                [1, 35],
                [2, 35],
                [3, 15]
            ] as const)
        );

        for (const role of roles) {
            const created = random.instant(FIRST_DAY, LAST_DAY);
            const expires = random.weighted([
                ["never", 40],
                ["past", 30],
                ["future", 30]
            ] as const);

            roleUsers.push({
                user,
                role,
                expires_at:
                    expires === "never"
                        ? null
                        : expires === "past"
                          ? random.instant(FIRST_DAY, LAST_DAY)
                          : random.instant(new Date("2031-01-01T00:00:00.000Z"), new Date("2034-01-01T00:00:00.000Z")),
                created_at: created,
                updated_at: created
            });
        }
    }

    const orders: Plan["orders"] = [];
    const taken = new Set<number>();

    while (orders.length < 1500) {
        const created = random.instant(FIRST_DAY, LAST_DAY);

        // each order's created_at is its own, so its id can be read back by it
        if (taken.has(created.getTime())) {
            continue;
        }

        taken.add(created.getTime());
        orders.push({ user: random.int(0, users.length - 1), total: centsToText(random.int(100, 99_999)), created_at: created, updated_at: created });
    }

    return { users, posts, videos, comments, taggables, roleUsers, orders };
}

/** The most values one insert binds: SQL Server takes 2,100 parameters per statement. */
const MOST_BOUND = 2000;

/**
 * Insert rows through a model's query, in statements that each bind fewer values than SQL Server allows.
 */
async function insertInChunks(model: { query(): { insert(rows: never[]): Promise<boolean> } }, rows: readonly object[]): Promise<void> {
    if (!rows.length) {
        return;
    }

    const size = Math.max(1, Math.floor(MOST_BOUND / Object.keys(rows[0]!).length));

    for (let start = 0; start < rows.length; start += size) {
        await model.query().insert(rows.slice(start, start + size) as never[]);
    }
}

/**
 * The id the database gave each row, read back by a value only that row has.
 */
function idsByValue<T>(rows: readonly T[], ids: Record<string, unknown>, key: (row: T) => string, table: string): number[] {
    if (Object.keys(ids).length !== rows.length) {
        throw new Error(`Expected ${rows.length} ${table} rows, found ${Object.keys(ids).length}.`);
    }

    return rows.map((row) => {
        const id = ids[key(row)];

        if (typeof id !== "number") {
            throw new Error(`No ${table} row was read back for [${key(row)}].`);
        }

        return id;
    });
}

/**
 * Write the data set through the models' queries and fill `data` with the rows and their real ids.
 */
async function seed(data: ApplicationData): Promise<void> {
    const planned = plan();

    // countries
    await insertInChunks(
        Country,
        COUNTRIES.map(([name, code]) => ({ name, code }))
    );

    const countryIds = idsByValue(COUNTRIES, await Country.query().pluck("id", "code"), ([, code]) => code, "countries");

    data.countries.push(...COUNTRIES.map(([name, code], i) => ({ id: countryIds[i]!, name, code })));

    // users
    const users = planned.users.map(({ country, ...user }) => ({ ...user, country_id: country === null ? null : countryIds[country]! }));

    await insertInChunks(
        User,
        users.map((user) => ({ ...user, password: null }))
    );

    const userIds = idsByValue(users, await User.query().withTrashed().pluck("id", "email"), (user) => user.email, "users");

    data.users.push(...users.map((user, i) => ({ id: userIds[i]!, ...user })));

    // posts
    const posts = planned.posts.map(({ user, ...post }) => ({ ...post, user_id: userIds[user]! }));

    await insertInChunks(Post, posts);

    const postIds = idsByValue(posts, await Post.query().pluck("id", "title"), (post) => post.title, "posts");

    data.posts.push(...posts.map((post, i) => ({ id: postIds[i]!, ...post })));

    // videos
    await insertInChunks(Video, planned.videos);

    const videoIds = idsByValue(planned.videos, await Video.query().pluck("id", "title"), (video) => video.title, "videos");

    data.videos.push(...planned.videos.map((video, i) => ({ id: videoIds[i]!, ...video })));

    // comments
    const comments = planned.comments.map(({ target, user, ...comment }) => ({
        ...comment,
        commentable_id: comment.commentable_type === "post" ? postIds[target]! : videoIds[target]!,
        user_id: user === null ? null : userIds[user]!
    }));

    await insertInChunks(Comment, comments);

    const commentIds = idsByValue(comments, await Comment.query().pluck("id", "body"), (comment) => comment.body, "comments");

    data.comments.push(...comments.map((comment, i) => ({ id: commentIds[i]!, ...comment })));

    // tags and their links
    await insertInChunks(
        Tag,
        TAG_NAMES.map((name) => ({ name }))
    );

    const tagIds = idsByValue(TAG_NAMES, await Tag.query().pluck("id", "name"), (name) => name, "tags");

    data.tags.push(...TAG_NAMES.map((name, i) => ({ id: tagIds[i]!, name })));

    const taggables = planned.taggables.map(({ tag, taggable_type, target }) => ({
        tag_id: tagIds[tag]!,
        taggable_type,
        taggable_id: taggable_type === "post" ? postIds[target]! : videoIds[target]!
    }));

    await insertInChunks(Taggable, taggables);
    data.taggables.push(...taggables);

    // roles and their links
    const roles = ROLE_NAMES.map((name) => ({ name, created_at: FIRST_DAY, updated_at: FIRST_DAY }));

    await insertInChunks(Role, roles);

    const roleIds = idsByValue(roles, await Role.query().pluck("id", "name"), (role) => role.name, "roles");

    data.roles.push(...roles.map((role, i) => ({ id: roleIds[i]!, ...role })));

    const roleUsers = planned.roleUsers.map(({ user, role, ...link }) => ({ ...link, user_id: userIds[user]!, role_id: roleIds[role]! }));

    await insertInChunks(RoleUser, roleUsers);
    data.roleUsers.push(...roleUsers);

    // orders
    await insertInChunks(
        Order,
        planned.orders.map(({ user, ...order }) => ({ ...order, user_id: userIds[user]! }))
    );

    const orderIds = new Map((await Order.query().select("id", "created_at").get()).map((order) => [order.created_at.getTime(), order.id]));

    data.orders.push(
        ...planned.orders.map(({ user, ...order }) => {
            const id = orderIds.get(order.created_at.getTime());

            if (id === undefined) {
                throw new Error(`No order was read back for ${order.created_at.toISOString()}.`);
            }

            return { id, user_id: userIds[user]!, ...order };
        })
    );

    data.index();
}

/**
 * Index the foreign keys the relations read by, as an application's migrations would: without them every count and
 * relation filter scans the whole related table once per row.
 */
async function addIndexes(): Promise<void> {
    const conn = connection();
    const schema = new Schema(conn.kysely, conn.grammar.dialect);

    await schema.table("users", (table) => table.index("country_id"));
    await schema.table("posts", (table) => table.index("user_id"));
    await schema.table("orders", (table) => table.index("user_id"));
    await schema.table("role_user", (table) => table.index("role_id"));

    await schema.table("comments", (table) => {
        table.index(["commentable_type", "commentable_id"]);
        table.index("user_id");
    });

    await schema.table("taggables", (table) => {
        table.index(["taggable_type", "taggable_id"]);
        table.index("tag_id");
    });
}

/**
 * Give a test file the application data set: connect, build the shared schema and seed it once, before the file's
 * tests. The tables are not emptied between tests, so the tests must only read. Returns the data, filled in once the
 * seeding is done: read it inside tests, never at the top of the file.
 */
export function useApplicationData(): ApplicationData {
    const data = new ApplicationData();

    beforeAll(async () => {
        addConnection(connectionConfig());
        await createSchema(connection().kysely, dialect);
        await addIndexes();
        await seed(data);

        // A database in use has statistics on its tables; Postgres has none on tables seeded a moment ago, and plans
        // a one-of-many inside an EXISTS as nested loops over the whole table for every row (minutes, where it takes
        // 13 ms with them). Give the data set its statistics, as autovacuum would.
        if (dialect === "postgres") {
            await sql`analyze`.execute(connection().kysely);
        }
    }, 180_000);

    afterAll(async () => {
        await closeConnections();
    });

    return data;
}
