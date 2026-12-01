import { describe, expect, it } from "vitest";
import { ModelNotFoundException, transaction, type QueryOf, type ResultOf, type PivotQuery } from "folio-orm";
import { dialect } from "#tests/support/db";
import { Role, User } from "#tests/support/models";
import { EXPIRY_LINE, useApplicationData, type RoleUserRow, type UserRow } from "#tests/application/support/data";
import { like, sortRows, utcDay, type Direction, type Sortable } from "#tests/application/support/oracle";
import {
    compareIds,
    compareInstant,
    compareValue,
    emailKey,
    expectNoDifferences,
    expectSelective,
    idsOf,
    liveUser,
    orderTotal,
    stillHeld,
    walkCursor,
    walkLengthAware,
    walkSimple
} from "#tests/application/support/screens";

/*
 * The user screens of an admin application, over the application data set:
 * - the user list, with its search, filters, trash switch and sorts, through paginate, simplePaginate and
 *   cursorPaginate, every page walked;
 * - the trash screen, and restoring a user from it inside a transaction that is rolled back;
 * - the user profile endpoint, with its nested eager loads, a limit per parent and the roles' pivot columns;
 * - the role expiry report: the users whose role expires within 30 days of a date, and each role's count of users
 *   who still hold it.
 * Every expected answer is worked out from the in-memory rows.
 */

const data = useApplicationData();

/** A day in milliseconds. */
const DAY = 86_400_000;

/** Which users the list shows: the live ones, the trashed ones too, or only the trashed ones. */
type Trash = "live" | "with" | "only";

/** The user list's filters, as the request gives them. */
interface UserFilters {
    search?: string;
    status?: UserRow["status"];
    /** A country's id, or "none" for the users with no country. */
    country?: number | "none";
    /** Only users who still hold a role. */
    currentRole?: boolean;
    /** Only users who still hold the role with this name. */
    role?: string;
    posts?: "with" | "without";
    minVotes?: number;
    signedUp?: [Date, Date];
    /** The first and last day of signing up, as a date picker gives them (YYYY-MM-DD, UTC). */
    signedUpDays?: [string, string];
    adminsOnly?: boolean;
    trash?: Trash;
}

/** The columns the user list sorts by. */
type UserSortColumn = "name" | "email" | "votes" | "created_at" | "posts_count";

/** The user list's sort. */
interface UserSort {
    column: UserSortColumn;
    direction: Direction;
}

/**
 * Keep the role links that still hold: those that never expire, and those that expire after the expiry line.
 */
function heldRoles(q: QueryOf<typeof Role>) {
    return q.where((links) => links.whereNull("role_user.expires_at").orWhere("role_user.expires_at", ">", EXPIRY_LINE));
}

/**
 * The user list's query, as the admin screen builds it from the request: each row with its country, its count of
 * posts, the sum of its order totals and the roles it still holds, filtered and sorted as asked, the key last.
 */
function userList(filters: UserFilters, sort: UserSort) {
    const query = User.query()
        .with("country")
        .with({ roles: (q) => heldRoles(q).orderBy("name") })
        .withCount("posts")
        .withSum("orders", "total")
        .when(filters.search, (q, search) => q.where((match) => match.whereLike("name", `%${search}%`).orWhereLike("email", `%${search}%`)))
        .when(filters.status, (q, status) => q.where("status", status));

    if (filters.country === "none") {
        query.whereNull("country_id");
    } else if (filters.country !== undefined) {
        query.where("country_id", filters.country);
    }

    if (filters.currentRole) {
        query.whereHas("roles", (q) => heldRoles(q));
    }

    if (filters.role !== undefined) {
        const role = filters.role;

        query.whereHas("roles", (q) => heldRoles(q).where("name", role));
    }

    if (filters.posts === "with") {
        query.has("posts");
    } else if (filters.posts === "without") {
        query.doesntHave("posts");
    }

    if (filters.minVotes !== undefined) {
        query.withVotes(filters.minVotes);
    }

    if (filters.signedUp) {
        query.whereBetween("created_at", filters.signedUp);
    }

    if (filters.signedUpDays) {
        query.whereDate("created_at", ">=", filters.signedUpDays[0]).whereDate("created_at", "<=", filters.signedUpDays[1]);
    }

    if (filters.adminsOnly) {
        query.where("is_admin", true);
    }

    if (filters.trash === "with") {
        query.withTrashed();
    } else if (filters.trash === "only") {
        query.onlyTrashed();
    }

    return query.orderBy(sort.column, sort.direction).orderBy("id");
}

/** A user as the list shows it. */
type ListedUser = ResultOf<ReturnType<typeof userList>>;

/**
 * The users a trash switch starts from.
 */
function trashPool(trash: Trash = "live"): UserRow[] {
    if (trash === "with") {
        return data.users;
    }

    return trash === "only" ? data.users.filter((user) => user.deleted_at !== null) : data.liveUsers();
}

/**
 * Whether a user passes the list's filters, worked out from the rows.
 */
function passes(user: UserRow, filters: UserFilters): boolean {
    if (filters.search !== undefined && !(like(user.name, `%${filters.search}%`) || like(user.email, `%${filters.search}%`))) {
        return false;
    }

    if (filters.status !== undefined && user.status !== filters.status) {
        return false;
    }

    if (filters.country !== undefined && user.country_id !== (filters.country === "none" ? null : filters.country)) {
        return false;
    }

    if (filters.currentRole && !data.rolesOf(user.id).some(({ link }) => stillHeld(link))) {
        return false;
    }

    if (filters.role !== undefined && !data.rolesOf(user.id).some(({ role, link }) => role.name === filters.role && stillHeld(link))) {
        return false;
    }

    if (filters.posts !== undefined && data.postsOf(user.id).length > 0 !== (filters.posts === "with")) {
        return false;
    }

    if (filters.minVotes !== undefined && user.votes < filters.minVotes) {
        return false;
    }

    if (filters.signedUp) {
        const [from, to] = filters.signedUp;

        if (user.created_at < from || user.created_at > to) {
            return false;
        }
    }

    if (filters.signedUpDays) {
        const [first, last] = filters.signedUpDays;
        const day = utcDay(user.created_at);

        if (day < first || day > last) {
            return false;
        }
    }

    return !filters.adminsOnly || user.is_admin;
}

/**
 * A user's value for a sort column, as this database orders it.
 */
function sortValue(column: UserSortColumn): (user: UserRow) => Sortable {
    switch (column) {
        case "name":
            return (user) => user.name;
        case "email":
            return (user) => emailKey(user.email);
        case "votes":
            return (user) => user.votes;
        case "created_at":
            return (user) => user.created_at.getTime();
        case "posts_count":
            return (user) => data.postsOf(user.id).length;
    }
}

/**
 * The users the list should show, in its order.
 */
function expectedUsers(filters: UserFilters, sort: UserSort): UserRow[] {
    const rows = trashPool(filters.trash).filter((user) => passes(user, filters));

    return sortRows(
        rows,
        [
            { value: sortValue(sort.column), direction: sort.direction },
            { value: (user) => user.id, direction: "asc" }
        ],
        dialect
    );
}

/**
 * A user's role links that still hold, in role name order.
 */
function expectedHeldRoles(userId: number): { roleId: number; link: RoleUserRow }[] {
    const held = data.rolesOf(userId).filter(({ link }) => stillHeld(link));

    return sortRows(held, [{ value: ({ role }) => role.name, direction: "asc" }], dialect).map(({ role, link }) => ({ roleId: role.id, link }));
}

/**
 * Check every field a row of the user list shows: the user's columns, the country, the count of posts, the sum of
 * order totals and the roles still held, with each link's expiry.
 */
function checkListedUsers(out: string[], users: readonly ListedUser[], where: string): void {
    for (const user of users) {
        const row = data.user(user.id);
        const at = `${where} user ${user.id}`;
        const country = row.country_id === null ? null : data.country(row.country_id);

        compareValue(out, `${at} name`, user.name, row.name);
        compareValue(out, `${at} email`, user.email, row.email);
        compareValue(out, `${at} status`, user.status, row.status);
        compareValue(out, `${at} votes`, user.votes, row.votes);
        compareValue(out, `${at} is_admin`, user.is_admin, row.is_admin);
        compareValue(out, `${at} created_at`, user.created_at, row.created_at);
        compareValue(out, `${at} deleted_at`, user.deleted_at, row.deleted_at);
        compareValue(out, `${at} country`, user.country ? { id: user.country.id, name: user.country.name, code: user.country.code } : null, country);
        compareValue(out, `${at} posts_count`, user.getAttribute("posts_count"), data.postsOf(row.id).length);
        compareValue(out, `${at} orders_sum_total`, user.getAttribute("orders_sum_total"), orderTotal(data, row.id));

        const roles = [...user.roles];
        const held = expectedHeldRoles(row.id);

        compareIds(
            out,
            `${at} roles`,
            idsOf(roles),
            held.map(({ roleId }) => roleId)
        );

        for (const role of roles) {
            const link = held.find(({ roleId }) => roleId === role.id)?.link;

            if (link) {
                compareInstant(out, `${at} role ${role.id} expires_at`, role.pivot.expires_at, link.expires_at);
            }
        }
    }
}

/** The kinds of page the user list is read through. */
const PAGERS = ["paginate", "simplePaginate", "cursorPaginate"] as const;

/** A kind of page. */
type Pager = (typeof PAGERS)[number];

/**
 * Read the user list through one kind of page, walking every page, and check it against the rows.
 */
async function checkUserList(filters: UserFilters, sort: UserSort, pager: Pager, perPage: number, what: string): Promise<void> {
    const expected = expectedUsers(filters, sort);
    const ids = idsOf(expected);
    const out: string[] = [];

    expectSelective(what, expected.length, data.users.length);

    if (pager === "paginate") {
        await walkLengthAware(out, (page) => userList(filters, sort).paginate(perPage, page), ids, perPage, checkListedUsers);
    } else if (pager === "simplePaginate") {
        await walkSimple(out, (page) => userList(filters, sort).simplePaginate(perPage, page), ids, perPage, checkListedUsers);
    } else {
        await walkCursor(out, (cursor) => userList(filters, sort).cursorPaginate(perPage, cursor), ids, perPage, checkListedUsers, true);
    }

    expectNoDifferences(out, what, () => userList(filters, sort).toSql());
}

/**
 * The users sorted by an instant, and the instant at a share of the way through them.
 */
function signupAt(share: number): Date {
    const times = data
        .liveUsers()
        .map((user) => user.created_at.getTime())
        .sort((a, b) => a - b);

    return new Date(times[Math.floor(times.length * share)]!);
}

/** The user list's filter sets, each named as the screen would show it, its values taken from the data. */
const FILTER_SETS: { name: string; filters: () => UserFilters }[] = [
    { name: "no filters", filters: () => ({}) },
    { name: "search matching names and emails", filters: () => ({ search: "Ann" }) },
    { name: "search matching emails only", filters: () => ({ search: "7@" }) },
    { name: "status banned", filters: () => ({ status: "banned" }) },
    { name: "status inactive", filters: () => ({ status: "inactive" }) },
    { name: "one country", filters: () => ({ country: data.countries[2]!.id }) },
    { name: "no country", filters: () => ({ country: "none" }) },
    { name: "holds a role that hasn't expired", filters: () => ({ currentRole: true }) },
    { name: "has posts", filters: () => ({ posts: "with" }) },
    { name: "has no posts", filters: () => ({ posts: "without" }) },
    { name: "at least 75 votes", filters: () => ({ minVotes: 75 }) },
    { name: "signed up between two instants", filters: () => ({ signedUp: [signupAt(0.3), signupAt(0.55)] }) },
    { name: "signed up between two days", filters: () => ({ signedUpDays: [utcDay(signupAt(0.6)), utcDay(signupAt(0.8))] }) },
    { name: "still holds the editor role", filters: () => ({ role: "editor" }) },
    { name: "admins only", filters: () => ({ adminsOnly: true }) },
    { name: "with trashed", filters: () => ({ trash: "with", minVotes: 60 }) },
    { name: "only trashed", filters: () => ({ trash: "only" }) },
    { name: "only trashed, searching", filters: () => ({ trash: "only", search: "an" }) },
    {
        name: "every filter at once",
        filters: () => ({
            search: "an",
            status: "active",
            country: data.countries[0]!.id,
            currentRole: true,
            posts: "with",
            minVotes: 10,
            signedUp: [signupAt(0.05), signupAt(0.95)],
            trash: "with"
        })
    },
    { name: "no posts, holding a current role", filters: () => ({ posts: "without", currentRole: true }) }
];

/** The sorts the user list offers. */
const SORTS: UserSort[] = (["name", "email", "votes", "created_at", "posts_count"] as const).flatMap((column) =>
    (["asc", "desc"] as const).map((direction) => ({ column, direction }))
);

describe(`the admin user list on ${dialect}`, () => {
    for (const set of FILTER_SETS) {
        for (const pager of PAGERS) {
            it(`filtered by ${set.name}, through ${pager}`, async () => {
                await checkUserList(set.filters(), { column: "name", direction: "asc" }, pager, 20, `user list filtered by ${set.name}, ${pager}`);
            });
        }
    }

    for (const sort of SORTS) {
        for (const pager of PAGERS) {
            it(`sorted by ${sort.column} ${sort.direction}, through ${pager}`, async () => {
                await checkUserList({ minVotes: 40 }, sort, pager, 25, `user list sorted by ${sort.column} ${sort.direction}, ${pager}`);
            });
        }
    }

    it("refuses a page link someone edited by starting at the first page", async () => {
        const sort: UserSort = { column: "votes", direction: "desc" };
        const filters: UserFilters = { minVotes: 40 };
        const out: string[] = [];
        const page = await userList(filters, sort).cursorPaginate(25, "not-a-cursor");

        compareIds(out, "cursorPaginate() with an edited cursor", idsOf([...page.items()]), idsOf(expectedUsers(filters, sort).slice(0, 25)));
        compareValue(out, "cursorPaginate() with an edited cursor onFirstPage", page.onFirstPage(), true);
        expectNoDifferences(out, "user list with an edited cursor", () => userList(filters, sort).toSql());
    });

    it("gives an empty page past the last one, with the list's numbers", async () => {
        const sort: UserSort = { column: "name", direction: "asc" };
        const filters: UserFilters = { status: "banned" };
        const total = expectedUsers(filters, sort).length;
        const out: string[] = [];
        const beyond = Math.ceil(total / 20) + 1;
        const page = await userList(filters, sort).paginate(20, beyond);

        compareIds(out, "paginate() past the last page", idsOf([...page.items()]), []);
        compareValue(out, "paginate() past the last page total", page.total, total);
        compareValue(out, "paginate() past the last page currentPage", page.currentPage, beyond);
        compareValue(out, "paginate() past the last page from", page.firstItem(), null);
        compareValue(out, "paginate() past the last page hasMorePages", page.hasMorePages(), false);
        expectNoDifferences(out, "user list past the last page", () => userList(filters, sort).toSql());
    });

    it("finds users by the start of their name or email in the quick search, through paginate", async () => {
        const term = quickSearchTerm();
        const out: string[] = [];

        await walkLengthAware(
            out,
            (page) => quickSearch(term).paginate(5, page),
            expectedQuickSearch(term),
            5,
            () => undefined
        );
        expectNoDifferences(out, `quick search for ${term}, paginate`, () => quickSearch(term).toSql());
    });

    it("finds users by the start of their name or email in the quick search, through cursorPaginate", async () => {
        const term = quickSearchTerm();
        const out: string[] = [];

        await walkCursor(
            out,
            (cursor) => quickSearch(term).cursorPaginate(5, cursor),
            expectedQuickSearch(term),
            5,
            () => undefined,
            true
        );
        expectNoDifferences(out, `quick search for ${term}, cursorPaginate`, () => quickSearch(term).toSql());
    });
});

/**
 * The admin header's quick search: the users whose name or email starts with what was typed, the two conditions
 * written one after the other, since the soft-delete condition stays apart from them.
 */
function quickSearch(term: string) {
    return User.query().whereLike("name", `${term}%`).orWhereLike("email", `${term}%`).orderBy("name").orderBy("id");
}

/**
 * A quick search term that matches live and trashed users: the first two letters of a trashed user's name.
 */
function quickSearchTerm(): string {
    const term = data.users.find((user) => user.deleted_at !== null)!.name.slice(0, 2);

    expectSelective(
        `trashed users starting with ${term}`,
        trashPool("only").filter((user) => like(user.name, `${term}%`)).length,
        trashPool("only").length
    );

    return term;
}

/**
 * The live users the quick search should find, in name order.
 */
function expectedQuickSearch(term: string): number[] {
    const found = data.liveUsers().filter((user) => like(user.name, `${term}%`) || like(user.email, `${term}%`));

    expectSelective(`the quick search for ${term}`, found.length, data.liveUsers().length);

    return idsOf(
        sortRows(
            found,
            [
                { value: (user) => user.name, direction: "asc" },
                { value: (user) => user.id, direction: "asc" }
            ],
            dialect
        )
    );
}

// ------------------------------------------------------------------ the trash screen

/**
 * The trash screen's query: the trashed users with their count of posts, the latest deleted first, searched by name
 * or email when the request asks.
 */
function trashScreen(search: string | null) {
    return User.onlyTrashed()
        .withCount("posts")
        .when(search, (q, term) => q.where((match) => match.whereLike("name", `%${term}%`).orWhereLike("email", `%${term}%`)))
        .latest("deleted_at")
        .orderByDesc("id");
}

/** A user as the trash screen shows it. */
type TrashedUser = ResultOf<ReturnType<typeof trashScreen>>;

/**
 * The trashed users the trash screen should show, the latest deleted first.
 */
function expectedTrash(search: string | null): UserRow[] {
    const rows = trashPool("only").filter((user) => search === null || like(user.name, `%${search}%`) || like(user.email, `%${search}%`));

    return sortRows(
        rows,
        [
            { value: (user) => user.deleted_at!.getTime(), direction: "desc" },
            { value: (user) => user.id, direction: "desc" }
        ],
        dialect
    );
}

/**
 * Check every field a row of the trash screen shows.
 */
function checkTrashedUsers(out: string[], users: readonly TrashedUser[], where: string): void {
    for (const user of users) {
        const row = data.user(user.id);
        const at = `${where} user ${user.id}`;

        compareValue(out, `${at} name`, user.name, row.name);
        compareValue(out, `${at} email`, user.email, row.email);
        compareValue(out, `${at} deleted_at`, user.deleted_at, row.deleted_at);
        compareValue(out, `${at} trashed()`, user.trashed(), true);
        compareValue(out, `${at} posts_count`, user.getAttribute("posts_count"), data.postsOf(row.id).length);
    }
}

/** Thrown to roll a transaction back. */
class RollBack extends Error {}

describe(`the trash screen on ${dialect}`, () => {
    it("lists every trashed user, the latest deleted first, page by page", async () => {
        const out: string[] = [];
        const expected = idsOf(expectedTrash(null));

        await walkLengthAware(out, (page) => trashScreen(null).paginate(10, page), expected, 10, checkTrashedUsers);
        expectNoDifferences(out, "trash screen", () => trashScreen(null).toSql());
    });

    it("searches the trash by name or email", async () => {
        const out: string[] = [];
        const term = data.users.find((user) => user.deleted_at !== null)!.name.slice(0, 3);
        const expected = idsOf(expectedTrash(term));

        expectSelective(`the trash searched for ${term}`, expected.length, trashPool("only").length);
        await walkLengthAware(out, (page) => trashScreen(term).paginate(10, page), expected, 10, checkTrashedUsers);
        expectNoDifferences(out, `trash screen searched for ${term}`, () => trashScreen(term).toSql());
    });

    it("searches the trash with the name and email conditions written one after the other", async () => {
        const out: string[] = [];
        const term = data.users.find((user) => user.deleted_at !== null)!.name.slice(0, 3);
        const search = () =>
            User.onlyTrashed().whereLike("name", `%${term}%`).orWhereLike("email", `%${term}%`).latest("deleted_at").orderByDesc("id");

        await walkLengthAware(
            out,
            (page) => search().paginate(10, page),
            idsOf(expectedTrash(term)),
            10,
            () => undefined
        );
        expectNoDifferences(out, `trash screen searched for ${term}, the conditions ungrouped`, () => search().toSql());
    });

    it("restores a user inside a transaction, and the rollback puts them back in the trash", async () => {
        const out: string[] = [];
        const trashed = expectedTrash(null);
        const chosen = trashed[3]!;

        await expect(
            transaction(async () => {
                const user = await User.onlyTrashed().findOrFail(chosen.id);

                await user.restore();

                const page = await trashScreen(null).paginate(10, 1);
                const live = await User.find(chosen.id);

                compareValue(out, "trash total after the restore", page.total, trashed.length - 1);
                compareIds(
                    out,
                    "trash first page after the restore",
                    idsOf([...page.items()]),
                    idsOf(trashed.filter((user) => user.id !== chosen.id).slice(0, 10))
                );
                compareValue(out, "the restored user in the live list", live?.id ?? null, chosen.id);
                compareValue(out, "the restored user's deleted_at", live ? live.deleted_at : "missing", null);

                throw new RollBack();
            })
        ).rejects.toBeInstanceOf(RollBack);

        compareValue(out, "trash total after the rollback", await User.onlyTrashed().count(), trashed.length);
        compareValue(out, "the user in the live list after the rollback", await User.find(chosen.id), null);
        expectNoDifferences(out, "restoring from the trash", () => trashScreen(null).toSql());
    });
});

// ------------------------------------------------------------------ the user profile endpoint

/**
 * The profile endpoint's query: the user with their country, their published posts (latest first, each with its tags,
 * its two latest comments and its count of comments), their five latest orders, every role with its link, and the
 * counts and the sum the page header shows.
 */
function profile() {
    return User.query()
        .with("country")
        .with({
            publishedPosts: (q) => q.latest("published_at").orderByDesc("id").withCount("comments"),
            "publishedPosts.tags": (q) => q.orderBy("name"),
            "publishedPosts.comments": (q) => q.latest().orderByDesc("id").limit(2),
            orders: (q) => q.latest().orderByDesc("id").limit(5),
            roles: (q) => q.orderBy("name")
        })
        .withCount("posts", "orders")
        .withSum("orders", "total");
}

/** A user as the profile endpoint gives them. */
type ProfileUser = ResultOf<ReturnType<typeof profile>>;

/**
 * Check everything the profile shows against the user's rows.
 */
function checkProfile(out: string[], user: ProfileUser, row: UserRow): void {
    const at = `profile ${row.id}`;
    const country = row.country_id === null ? null : data.country(row.country_id);

    compareValue(out, `${at} id`, user.id, row.id);
    compareValue(out, `${at} name`, user.name, row.name);
    compareValue(out, `${at} email`, user.email, row.email);
    compareValue(out, `${at} balance`, user.balance, row.balance);
    compareValue(out, `${at} settings`, user.settings, row.settings);
    compareValue(out, `${at} born_on`, user.born_on, row.born_on);
    compareValue(out, `${at} country`, user.country ? { id: user.country.id, name: user.country.name, code: user.country.code } : null, country);
    compareValue(out, `${at} posts_count`, user.getAttribute("posts_count"), data.postsOf(row.id).length);
    compareValue(out, `${at} orders_count`, user.getAttribute("orders_count"), data.ordersOf(row.id).length);
    compareValue(out, `${at} orders_sum_total`, user.getAttribute("orders_sum_total"), orderTotal(data, row.id));

    const published = sortRows(
        data.postsOf(row.id).filter((post) => post.published_at !== null),
        [
            { value: (post) => post.published_at!.getTime(), direction: "desc" },
            { value: (post) => post.id, direction: "desc" }
        ],
        dialect
    );
    const posts = [...user.publishedPosts];

    compareIds(out, `${at} published posts`, idsOf(posts), idsOf(published));

    for (const post of posts) {
        const tags = sortRows(data.tagsOf("post", post.id), [{ value: (tag) => tag.name, direction: "asc" }], dialect);
        const comments = sortRows(
            data.commentsOn("post", post.id),
            [
                { value: (comment) => comment.created_at.getTime(), direction: "desc" },
                { value: (comment) => comment.id, direction: "desc" }
            ],
            dialect
        ).slice(0, 2);
        const commentsCount: unknown = post.getAttribute("comments_count");

        compareValue(out, `${at} post ${post.id} title`, post.title, data.post(post.id).title);
        compareInstant(out, `${at} post ${post.id} published_at`, post.published_at, data.post(post.id).published_at);
        compareValue(out, `${at} post ${post.id} comments_count`, commentsCount, data.commentsOn("post", post.id).length);
        compareIds(out, `${at} post ${post.id} latest comments`, idsOf([...post.comments]), idsOf(comments));
        compareIds(out, `${at} post ${post.id} tags`, idsOf([...post.tags]), idsOf(tags));
        compareValue(
            out,
            `${at} post ${post.id} tag names`,
            [...post.tags].map((tag) => tag.name),
            tags.map((tag) => tag.name)
        );
    }

    const latestOrders = sortRows(
        data.ordersOf(row.id),
        [
            { value: (order) => order.created_at.getTime(), direction: "desc" },
            { value: (order) => order.id, direction: "desc" }
        ],
        dialect
    ).slice(0, 5);
    const orders = [...user.orders];

    compareIds(out, `${at} latest orders`, idsOf(orders), idsOf(latestOrders));

    for (const order of orders) {
        const want = latestOrders.find((candidate) => candidate.id === order.id);

        compareValue(out, `${at} order ${order.id} total`, order.total, want?.total);
        compareValue(out, `${at} order ${order.id} created_at`, order.created_at, want?.created_at);
    }

    const links = sortRows(data.rolesOf(row.id), [{ value: ({ role }) => role.name, direction: "asc" }], dialect);
    const roles = [...user.roles];

    compareIds(
        out,
        `${at} roles`,
        idsOf(roles),
        links.map(({ role }) => role.id)
    );

    for (const role of roles) {
        const link = links.find((candidate) => candidate.role.id === role.id)?.link;

        if (!link) {
            continue;
        }

        compareValue(out, `${at} role ${role.id} name`, role.name, data.role(role.id).name);
        compareValue(out, `${at} role ${role.id} pivot user_id`, role.pivot.user_id, row.id);
        compareInstant(out, `${at} role ${role.id} pivot expires_at`, role.pivot.expires_at, link.expires_at);
        compareInstant(out, `${at} role ${role.id} pivot created_at`, role.pivot.created_at, link.created_at);
        compareInstant(out, `${at} role ${role.id} pivot updated_at`, role.pivot.updated_at, link.updated_at);
    }
}

/**
 * The users whose profiles the tests open: the one with the most published posts, the one with the most orders, one
 * with expired and current roles, and one with no posts and no orders.
 */
function profileUsers(): { why: string; user: UserRow }[] {
    const live = data.liveUsers();
    const most = (score: (user: UserRow) => number) => live.reduce((best, user) => (score(user) > score(best) ? user : best));
    const mixedRoles = live.find((user) => {
        const links = data.rolesOf(user.id);

        return links.some(({ link }) => stillHeld(link)) && links.some(({ link }) => !stillHeld(link));
    });
    const empty = live.find((user) => !data.postsOf(user.id).length && !data.ordersOf(user.id).length);

    return [
        { why: "the most published posts", user: most((user) => data.postsOf(user.id).filter((post) => post.published_at !== null).length) },
        { why: "the most orders", user: most((user) => data.ordersOf(user.id).length) },
        { why: "expired and current roles", user: mixedRoles! },
        { why: "no posts and no orders", user: empty! }
    ];
}

describe(`the user profile endpoint on ${dialect}`, () => {
    for (const [n, why] of ["the most published posts", "the most orders", "expired and current roles", "no posts and no orders"].entries()) {
        it(`shows the profile of the user with ${why}`, async () => {
            const { user: row } = profileUsers()[n]!;
            const out: string[] = [];
            const user = await profile().findOrFail(row.id);

            checkProfile(out, user, row);
            expectNoDifferences(out, `profile of user ${row.id} (${why})`, () => profile().whereKey(row.id).toSql());
        });
    }

    it("answers a missing id with ModelNotFoundException", async () => {
        const missing = Math.max(...data.users.map((user) => user.id)) + 1000;

        await expect(profile().findOrFail(missing)).rejects.toBeInstanceOf(ModelNotFoundException);
        await expect(profile().findOrFail(missing)).rejects.toMatchObject({ model: "User", ids: [missing] });
    });

    it("answers a trashed user's id with ModelNotFoundException, and shows it with withTrashed()", async () => {
        const row = data.users.find((user) => user.deleted_at !== null && data.ordersOf(user.id).length > 0)!;
        const out: string[] = [];

        await expect(profile().findOrFail(row.id)).rejects.toBeInstanceOf(ModelNotFoundException);

        const user = await profile().withTrashed().findOrFail(row.id);

        checkProfile(out, user, row);
        compareValue(out, "the trashed user's deleted_at", user.deleted_at, row.deleted_at);
        expectNoDifferences(out, `profile of trashed user ${row.id}`, () => profile().withTrashed().whereKey(row.id).toSql());
    });

    it("gives each of many users their own three latest orders", async () => {
        const rows = data.liveUsers().filter((_, i) => i % 9 === 0);
        const out: string[] = [];
        const cards = () =>
            User.query()
                .whereKey(idsOf(rows))
                .with({ orders: (q) => q.latest().orderByDesc("id").limit(3) })
                .withCount("orders")
                .orderBy("id");
        const users = [...(await cards().get())];

        compareIds(out, "profile cards", idsOf(users), idsOf(rows));

        for (const user of users) {
            const latest = sortRows(
                data.ordersOf(user.id),
                [
                    { value: (order) => order.created_at.getTime(), direction: "desc" },
                    { value: (order) => order.id, direction: "desc" }
                ],
                dialect
            ).slice(0, 3);

            compareIds(out, `user ${user.id} latest orders`, idsOf([...user.orders]), idsOf(latest));
            compareValue(out, `user ${user.id} orders_count`, user.getAttribute("orders_count"), data.ordersOf(user.id).length);
        }

        expectSelective("users with more than three orders", rows.filter((row) => data.ordersOf(row.id).length > 3).length, rows.length);
        expectNoDifferences(out, "profile cards with three orders each", () => cards().toSql());
    });

    it("sends the profile as JSON without the password, with dates as ISO text", async () => {
        const { user: row } = profileUsers()[2]!;
        const out: string[] = [];
        const json = JSON.parse(JSON.stringify(await profile().findOrFail(row.id))) as Record<string, unknown>;
        const country = row.country_id === null ? null : data.country(row.country_id);

        compareValue(out, "password in the JSON", "password" in json, false);
        compareValue(out, "name", json.name, row.name);
        compareValue(out, "balance", json.balance, row.balance);
        compareValue(out, "is_admin", json.is_admin, row.is_admin);
        compareValue(out, "created_at", json.created_at, row.created_at.toISOString());
        compareValue(out, "settings", json.settings, row.settings);
        compareValue(out, "country", json.country, country);
        compareValue(out, "posts_count", json.posts_count, data.postsOf(row.id).length);

        const roles = json.roles as { id: number; pivot: { expires_at: string | null } }[];
        const links = sortRows(data.rolesOf(row.id), [{ value: ({ role }) => role.name, direction: "asc" }], dialect);

        compareValue(
            out,
            "roles with their links' expiry",
            roles.map((role) => [role.id, role.pivot.expires_at]),
            links.map(({ role, link }) => [role.id, link.expires_at?.toISOString() ?? null])
        );
        expectNoDifferences(out, `profile JSON of user ${row.id}`, () => profile().whereKey(row.id).toSql());
    });
});

// ------------------------------------------------------------------ role expiry

/**
 * The window of the role expiry report: from the expiry of a role link a third of the way through the links that
 * expire after the expiry line, to 30 days later. The window starts on a link's exact expiry, so its first day holds
 * a link.
 */
function expiryWindow(): [Date, Date] {
    const future = data.roleUsers
        .filter((link) => link.expires_at !== null && link.expires_at > EXPIRY_LINE)
        .map((link) => link.expires_at!.getTime())
        .sort((a, b) => a - b);
    const from = future[Math.floor(future.length / 3)]!;

    return [new Date(from), new Date(from + 30 * DAY)];
}

/**
 * Whether a link expires inside a window, both ends included.
 */
function expiresWithin(link: RoleUserRow, [from, to]: [Date, Date]): boolean {
    return link.expires_at !== null && link.expires_at >= from && link.expires_at <= to;
}

/**
 * The live users with a role link that expires inside the window, in name order, each with those links.
 */
function expectedExpiring(window: [Date, Date]): { user: UserRow; links: { roleId: number; link: RoleUserRow }[] }[] {
    const users = data.liveUsers().filter((user) => data.rolesOf(user.id).some(({ link }) => expiresWithin(link, window)));
    const sorted = sortRows(
        users,
        [
            { value: (user) => user.name, direction: "asc" },
            { value: (user) => user.id, direction: "asc" }
        ],
        dialect
    );

    return sorted.map((user) => ({
        user,
        links: sortRows(
            data.rolesOf(user.id).filter(({ link }) => expiresWithin(link, window)),
            [{ value: ({ role }) => role.name, direction: "asc" }],
            dialect
        ).map(({ role, link }) => ({ roleId: role.id, link }))
    }));
}

describe(`the role expiry report on ${dialect}`, () => {
    it("lists the users whose role expires within 30 days, with those roles", async () => {
        const window = expiryWindow();
        const expected = expectedExpiring(window);
        const out: string[] = [];
        const report = () =>
            User.query()
                .withWhereHas("roles", (q) => q.whereBetween("role_user.expires_at", window).orderBy("name"))
                .orderBy("name")
                .orderBy("id");
        const users = [...(await report().get())];

        expectSelective("users with a role expiring in the window", expected.length, data.liveUsers().length);
        compareIds(
            out,
            "expiring users",
            idsOf(users),
            expected.map(({ user }) => user.id)
        );

        for (const user of users) {
            const want = expected.find((entry) => entry.user.id === user.id)?.links ?? [];
            const roles = [...user.roles];

            compareIds(
                out,
                `user ${user.id} expiring roles`,
                idsOf(roles),
                want.map(({ roleId }) => roleId)
            );

            for (const role of roles) {
                const link = want.find(({ roleId }) => roleId === role.id)?.link;

                if (link) {
                    compareInstant(out, `user ${user.id} role ${role.id} expires_at`, role.pivot.expires_at, link.expires_at);
                }
            }
        }

        expectNoDifferences(out, "role expiry report", () => report().toSql());
    });

    it("lists each role's users whose link expires within 30 days, through the role's pivot conditions", async () => {
        const window = expiryWindow();
        const expected = expectedExpiring(window);
        const out: string[] = [];
        const roles = [...(await Role.query().orderBy("name").get())];

        compareValue(
            out,
            "roles",
            roles.map((role) => role.name),
            [...data.roles].map((role) => role.name).sort()
        );

        for (const role of roles) {
            const users = [...(await role.related("users").wherePivotBetween("expires_at", window).orderBy("name").orderBy("id").get())];
            const want = expected.filter(({ links }) => links.some(({ roleId }) => roleId === role.id));

            compareIds(
                out,
                `role ${role.name} expiring users`,
                idsOf(users),
                want.map(({ user }) => user.id)
            );

            for (const user of users) {
                const link = want.find((entry) => entry.user.id === user.id)?.links.find(({ roleId }) => roleId === role.id)?.link ?? null;

                compareInstant(out, `role ${role.name} user ${user.id} pivot expires_at`, user.pivot.expires_at, link?.expires_at ?? null);
            }
        }

        expectNoDifferences(out, "role expiry by role", () => Role.query().toSql());
    });

    it("filters and loads the expiring roles with wherePivotBetween inside whereHas and with", async () => {
        const window = expiryWindow();
        const expected = expectedExpiring(window);
        const out: string[] = [];
        const report = () =>
            User.query()
                .whereHas("roles", (q: PivotQuery) => q.wherePivotBetween("expires_at", window))
                .with({ roles: (q: PivotQuery) => q.wherePivotBetween("expires_at", window).orderBy("name") })
                .orderBy("name")
                .orderBy("id");
        const users = [...(await report().get())];

        compareIds(
            out,
            "expiring users",
            idsOf(users),
            expected.map(({ user }) => user.id)
        );

        for (const user of users) {
            compareIds(
                out,
                `user ${user.id} expiring roles`,
                idsOf([...user.roles]),
                (expected.find((entry) => entry.user.id === user.id)?.links ?? []).map(({ roleId }) => roleId)
            );
        }

        expectNoDifferences(out, "role expiry report through wherePivotBetween", () => report().toSql());
    });

    it("counts each role's users who still hold it", async () => {
        const out: string[] = [];
        const counts = () =>
            Role.query()
                .withCount({
                    "users as holders_count": (q) =>
                        q.where((links) => links.whereNull("role_user.expires_at").orWhere("role_user.expires_at", ">", EXPIRY_LINE))
                })
                .withCount("users")
                .orderBy("name");
        const roles = [...(await counts().get())];
        const expected = sortRows(data.roles, [{ value: (role) => role.name, direction: "asc" }], dialect);

        compareIds(out, "roles", idsOf(roles), idsOf(expected));

        for (const role of roles) {
            const links = data.roleUsers.filter((link) => link.role_id === role.id && liveUser(data, link.user_id) !== null);

            compareValue(out, `role ${role.name} holders_count`, role.getAttribute("holders_count"), links.filter(stillHeld).length);
            compareValue(out, `role ${role.name} users_count`, role.getAttribute("users_count"), links.length);
        }

        expectNoDifferences(out, "role holder counts", () => counts().toSql());
    });

    it("counts each role's current holders with wherePivotNull and orWherePivot inside withCount", async () => {
        const out: string[] = [];
        const counts = () =>
            Role.query()
                .withCount({
                    "users as holders_count": (q: PivotQuery) => q.wherePivotNull("expires_at").orWherePivot("expires_at", ">", EXPIRY_LINE)
                })
                .orderBy("name");
        const roles = [...(await counts().get())];

        for (const role of roles) {
            const links = data.roleUsers.filter((link) => link.role_id === role.id && liveUser(data, link.user_id) !== null);

            compareValue(out, `role ${role.name} holders_count`, role.getAttribute("holders_count"), links.filter(stillHeld).length);
        }

        expectNoDifferences(out, "role holder counts through the pivot filters", () => counts().toSql());
    });
});
