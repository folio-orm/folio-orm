import { type QueryOf } from "folio-orm";
import { describe, expect, it } from "vitest";
import { dialect } from "#tests/support/db";
import { COUNTRIES, LANGUAGES, THEMES, textToCents, useApplicationData, type OrderRow, type UserRow } from "#tests/application/support/data";
import { ascending, compare, datePart, lastPage, not, or, pageOf, utcDay } from "#tests/application/support/oracle";
import { Comment, Country, Order, Post, User } from "#tests/support/models";
import {
    approximately,
    asDate,
    averageOf,
    counted,
    daySql,
    Differences,
    field,
    groupRows,
    latestOf,
    maxText,
    minText,
    monthSql,
    sorted,
    sumText,
    utcMonth,
    yearMonthSql,
    yearSql
} from "#tests/application/support/reports";

/*
 * Reports and dashboards over the application data set, written as an application's reporting code would write them:
 * breakdowns of users per status and per country, monthly and daily time series of signups and orders, revenue per
 * customer and per country, the top customers and the top authors, subqueries (whereIn, whereNotIn, whereExists,
 * selectSub), single values and distinct counts, reports over the users' JSON settings, joins across users, posts,
 * comments and orders, and an admin dashboard's numbers. Each answer is worked out from the in-memory rows.
 */

const data = useApplicationData();

/** The years the data set's rows are created in. */
const YEARS = [2023, 2024, 2025];

/**
 * The name of a user's country, or null for a user without one.
 */
function countryName(user: UserRow): string | null {
    return user.country_id === null ? null : data.country(user.country_id).name;
}

/**
 * The live users, in id order.
 */
function live(): UserRow[] {
    return data.liveUsers().sort((a, b) => a.id - b.id);
}

/**
 * The orders of some users, in id order.
 */
function ordersOfUsers(users: readonly UserRow[]): OrderRow[] {
    return users.flatMap((user) => data.ordersOf(user.id)).sort((a, b) => a.id - b.id);
}

/**
 * The totals of some orders.
 */
function totals(orders: readonly OrderRow[]): string[] {
    return orders.map((order) => order.total);
}

/**
 * The sum of a user's posts' votes.
 */
function votesOf(user: UserRow): number {
    return data.postsOf(user.id).reduce((sum, post) => sum + post.votes, 0);
}

describe("breakdowns", () => {
    it("counts users per status", async () => {
        const query = User.query()
            .select("status")
            .selectRaw("count(*) as total")
            .groupBy("status")
            .orderBy("status")
            .withCasts({ total: "integer" })
            .plain();
        const rows = await query.get();

        const expected = [...groupRows(live(), (user) => user.status)]
            .map(([status, users]) => ({ status, total: users.length }))
            .sort((a, b) => ascending(a.status, b.status, dialect));

        new Differences().rows("statuses", rows, expected, (row) => row.status).check("users per status", query.toSql());
    });

    it("counts users per country by name, with a bucket for the users without one", async () => {
        const query = User.query()
            .leftJoin("countries", "countries.id", "=", "users.country_id")
            .select("countries.name as country")
            .selectRaw("count(*) as total")
            .groupBy("countries.name")
            .orderBy("countries.name")
            .plain();
        const rows = (await query.get()).map((row) => ({ country: field(row, "country"), total: counted(field(row, "total")) }));

        const expected = sorted(
            [...groupRows(live(), countryName)].map(([country, users]) => ({ country, total: users.length })),
            [{ value: (row) => row.country, direction: "asc" }]
        );

        expect(expected.some((row) => row.country === null)).toBe(true);

        new Differences().rows("countries", rows, expected, (row) => row.country).check("users per country", query.toSql());
    });

    it("lists the countries with more users than the median, busiest first (havingRaw)", async () => {
        const perCountry = data.countries.map((country) => ({
            id: country.id,
            name: country.name,
            total: data.usersOf(country.id).filter((user) => user.deleted_at === null).length
        }));
        const median = [...perCountry].sort((a, b) => a.total - b.total)[Math.floor(perCountry.length / 2)]!.total;

        const query = Country.query()
            .join("users", "users.country_id", "=", "countries.id")
            .whereNull("users.deleted_at")
            .select("countries.id", "countries.name")
            .selectRaw("count(*) as total")
            .groupBy("countries.id", "countries.name")
            .havingRaw("count(*) > ?", [median])
            .orderByRaw("count(*) desc")
            .orderBy("countries.id")
            .withCasts({ total: "integer" })
            .plain();
        const rows = await query.get();

        const expected = perCountry.filter((country) => country.total > median).sort((a, b) => b.total - a.total || a.id - b.id);

        expect(expected.length).toBeGreaterThan(0);
        expect(expected.length).toBeLessThan(perCountry.length);

        new Differences().rows("busy countries", rows, expected, (row) => row.name).check(`countries with more than ${median} users`, query.toSql());
    });

    it("counts users per country and status (two groups, with the no-country bucket)", async () => {
        const query = User.query()
            .leftJoin("countries", "countries.id", "=", "users.country_id")
            .select("countries.name as country", "users.status")
            .selectRaw("count(*) as total")
            .groupBy("countries.name", "users.status")
            .orderBy("countries.name")
            .orderBy("users.status")
            .plain();
        const rows = (await query.get()).map((row) => ({ country: field(row, "country"), status: row.status, total: counted(field(row, "total")) }));

        const expected = sorted(
            [...groupRows(live(), (user) => `${countryName(user)}|${user.status}`)].map(([, users]) => ({
                country: countryName(users[0]!),
                status: users[0]!.status,
                total: users.length
            })),
            [
                { value: (row) => row.country, direction: "asc" },
                { value: (row) => row.status, direction: "asc" }
            ]
        );

        new Differences()
            .rows("groups", rows, expected, (row) => `${row.country} ${row.status}`)
            .check("users per country and status", query.toSql());
    });

    it("counts each country's users and active users (withCount), and the users without a country", async () => {
        const query = Country.query()
            .withCount("users")
            .withCount({ "users as active_users_count": (q) => q.where("status", "active") })
            .orderBy("name");
        const countries = await query.get();
        const without = await User.whereNull("country_id").count();

        const rows = countries.map((country) => ({
            id: country.id,
            name: country.name,
            users_count: country.getAttribute("users_count"),
            active_users_count: country.getAttribute("active_users_count")
        }));
        const expected = [...data.countries]
            .sort((a, b) => ascending(a.name, b.name, dialect))
            .map((country) => {
                const users = data.usersOf(country.id).filter((user) => user.deleted_at === null);

                return {
                    id: country.id,
                    name: country.name,
                    users_count: users.length,
                    active_users_count: users.filter((user) => user.status === "active").length
                };
            });

        new Differences()
            .rows("countries", rows, expected, (row) => row.name)
            .value("users without a country", without, live().filter((user) => user.country_id === null).length)
            .check("users per country with withCount", query.toSql());
    });

    it("counts each country's posts through its live users (hasManyThrough withCount)", async () => {
        const query = Country.query().withCount("posts").orderBy("id");
        const countries = await query.get();

        const rows = countries.map((country) => ({ id: country.id, posts_count: country.getAttribute("posts_count") }));
        const expected = [...data.countries]
            .sort((a, b) => a.id - b.id)
            .map((country) => ({
                id: country.id,
                posts_count: data
                    .usersOf(country.id)
                    .filter((user) => user.deleted_at === null)
                    .flatMap((user) => data.postsOf(user.id)).length
            }));

        new Differences().rows("countries", rows, expected, (row) => row.id).check("posts per country", query.toSql());
    });
});

describe("time series", () => {
    for (const year of YEARS) {
        it(`charts the signups of ${year} by month, deleted users included (whereYear)`, async () => {
            const month = monthSql("created_at");
            const query = User.withTrashed()
                .selectRaw(`${month} as month`)
                .selectRaw("count(*) as total")
                .whereYear("created_at", year)
                .groupByRaw(month)
                .orderByRaw(month)
                .withCasts({ month: "integer", total: "integer" })
                .plain();
            const rows = await query.get();

            const signups = data.users.filter((user) => datePart(user.created_at, "year") === year);
            const expected = [...groupRows(signups, (user) => datePart(user.created_at, "month") as number)]
                .map(([month, users]) => ({ month, total: users.length }))
                .sort((a, b) => a.month - b.month);

            new Differences().rows("months", rows, expected, (row) => row.month).check(`signups of ${year}`, query.toSql());
        });

        it(`charts the order revenue of ${year} by month (whereYear)`, async () => {
            const month = monthSql("created_at");
            const query = Order.query()
                .selectRaw(`${month} as month`)
                .selectRaw("count(*) as order_count")
                .selectRaw("sum(total) as revenue")
                .whereYear("created_at", year)
                .groupByRaw(month)
                .orderByRaw(month)
                .withCasts({ month: "integer", order_count: "integer", revenue: "decimal:2" })
                .plain();
            const rows = await query.get();

            const orders = data.orders.filter((order) => datePart(order.created_at, "year") === year);
            const expected = [...groupRows(orders, (order) => datePart(order.created_at, "month") as number)]
                .map(([month, group]) => ({ month, order_count: group.length, revenue: sumText(totals(group)) }))
                .sort((a, b) => a.month - b.month);

            new Differences().rows("months", rows, expected, (row) => row.month).check(`revenue of ${year}`, query.toSql());
        });
    }

    for (const [year, month] of [
        [2023, 1],
        [2024, 2],
        [2025, 12]
    ] as const) {
        it(`charts the orders of ${year}-${String(month).padStart(2, "0")} by day (whereYear and whereMonth)`, async () => {
            const day = daySql("created_at");
            const query = Order.query()
                .selectRaw(`${day} as day`)
                .selectRaw("count(*) as order_count")
                .selectRaw("sum(total) as revenue")
                .whereYear("created_at", year)
                .whereMonth("created_at", month)
                .groupByRaw(day)
                .orderByRaw(day)
                .withCasts({ order_count: "integer", revenue: "decimal:2" })
                .plain();
            const rows = await query.get();

            const orders = data.orders.filter(
                (order) => datePart(order.created_at, "year") === year && datePart(order.created_at, "month") === month
            );
            const expected = [...groupRows(orders, (order) => utcDay(order.created_at))]
                .map(([day, group]) => ({ day, order_count: group.length, revenue: sumText(totals(group)) }))
                .sort((a, b) => (a.day < b.day ? -1 : 1));

            expect(expected.length).toBeGreaterThan(5);

            new Differences().rows("days", rows, expected, (row) => row.day).check(`orders of ${year}-${month} by day`, query.toSql());
        });
    }

    it("charts a twelve-month window of revenue by month (whereDate)", async () => {
        const month = yearMonthSql("created_at");
        const query = Order.query()
            .selectRaw(`${month} as month`)
            .selectRaw("sum(total) as revenue")
            .whereDate("created_at", ">=", "2024-07-01")
            .whereDate("created_at", "<", "2025-07-01")
            .groupByRaw(month)
            .orderByRaw(month)
            .withCasts({ revenue: "decimal:2" })
            .plain();
        const rows = await query.get();

        const window = data.orders.filter((order) => utcDay(order.created_at) >= "2024-07-01" && utcDay(order.created_at) < "2025-07-01");
        const expected = [...groupRows(window, (order) => utcMonth(order.created_at))]
            .map(([month, group]) => ({ month, revenue: sumText(totals(group)) }))
            .sort((a, b) => (a.month < b.month ? -1 : 1));

        expect(expected).toHaveLength(12);

        new Differences().rows("months", rows, expected, (row) => row.month).check("twelve months of revenue", query.toSql());
    });

    it("counts the live users who signed up each year since 2024 (whereYear with an operator)", async () => {
        const year = yearSql("created_at");
        const query = User.query()
            .selectRaw(`${year} as year`)
            .selectRaw("count(*) as total")
            .whereYear("created_at", ">=", 2024)
            .groupByRaw(year)
            .orderByRaw(year)
            .withCasts({ year: "integer", total: "integer" })
            .plain();
        const rows = await query.get();

        const expected = [2024, 2025].map((y) => ({ year: y, total: live().filter((user) => datePart(user.created_at, "year") === y).length }));

        new Differences().rows("years", rows, expected, (row) => row.year).check("signups per year", query.toSql());
    });
});

describe("revenue", () => {
    it("gives each customer's order count, total, average, smallest and largest order (withCount, withSum, withAvg, withMin, withMax)", async () => {
        const query = User.query()
            .has("orders")
            .withCount("orders")
            .withSum("orders", "total")
            .withAvg("orders", "total")
            .withMin("orders", "total")
            .withMax("orders", "total")
            .orderBy("id");
        const users = await query.get();

        const rows = users.map((user) => ({
            id: user.id,
            orders_count: user.getAttribute("orders_count"),
            orders_sum_total: user.getAttribute("orders_sum_total"),
            orders_avg_total: user.getAttribute("orders_avg_total"),
            orders_min_total: user.getAttribute("orders_min_total"),
            orders_max_total: user.getAttribute("orders_max_total")
        }));
        const expected = live()
            .filter((user) => data.ordersOf(user.id).length > 0)
            .map((user) => {
                const values = totals(data.ordersOf(user.id));

                return {
                    id: user.id,
                    orders_count: values.length,
                    orders_sum_total: sumText(values),
                    orders_avg_total: approximately(averageOf(values)),
                    orders_min_total: minText(values),
                    orders_max_total: maxText(values)
                };
            });

        new Differences().rows("customers", rows, expected, (row) => row.id).check("each customer's orders", query.toSql());
    });

    it("gives each customer's order count, revenue, smallest and largest order through groupBy, deleted customers included", async () => {
        const query = Order.query()
            .select("user_id")
            .selectRaw("count(*) as order_count, sum(total) as revenue, min(total) as smallest, max(total) as largest")
            .groupBy("user_id")
            .orderBy("user_id")
            .withCasts({ order_count: "integer", revenue: "decimal:2", smallest: "decimal:2", largest: "decimal:2" })
            .plain();
        const rows = await query.get();

        const expected = [...groupRows(data.orders, (order) => order.user_id)]
            .sort(([a], [b]) => a - b)
            .map(([user_id, orders]) => {
                const values = totals(orders);

                return { user_id, order_count: values.length, revenue: sumText(values), smallest: minText(values), largest: maxText(values) };
            });

        expect(expected.some((row) => data.user(row.user_id).deleted_at !== null)).toBe(true);

        new Differences().rows("customers", rows, expected, (row) => row.user_id).check("revenue per customer", query.toSql());
    });

    for (const [name, code] of COUNTRIES) {
        it(`gives the order count, revenue, average, smallest and largest order of ${name}'s live customers (whereIn a subquery)`, async () => {
            const country = data.countries.find((row) => row.code === code)!;
            const orders = () => Order.query().whereIn("user_id", User.query().select("id").where("country_id", country.id));
            const values = totals(ordersOfUsers(data.usersOf(country.id).filter((user) => user.deleted_at === null)));

            new Differences()
                .value("count()", await orders().count(), values.length)
                .value("sum(total)", await orders().sum("total"), sumText(values))
                .value("avg(total)", await orders().avg("total"), approximately(averageOf(values)))
                .value("min(total)", await orders().min("total"), minText(values))
                .value("max(total)", await orders().max("total"), maxText(values))
                .check(`${name}'s orders`, orders().toSql());
        });
    }

    it("gives the revenue per country by name, live customers only (join, leftJoin and groupBy)", async () => {
        const query = Order.query()
            .join("users", "users.id", "=", "orders.user_id")
            .leftJoin("countries", "countries.id", "=", "users.country_id")
            .whereNull("users.deleted_at")
            .select("countries.name as country")
            .selectRaw("count(*) as order_count, sum(orders.total) as revenue, min(orders.total) as smallest, max(orders.total) as largest")
            .groupBy("countries.name")
            .orderBy("countries.name")
            .withCasts({ order_count: "integer", revenue: "decimal:2", smallest: "decimal:2", largest: "decimal:2" })
            .plain();
        const rows = await query.get();

        const expected = sorted(
            [...groupRows(ordersOfUsers(live()), (order) => countryName(data.user(order.user_id)))].map(([country, orders]) => {
                const values = totals(orders);

                return { country, order_count: values.length, revenue: sumText(values), smallest: minText(values), largest: maxText(values) };
            }),
            [{ value: (row) => row.country, direction: "asc" }]
        );

        new Differences().rows("countries", rows, expected, (row) => row.country).check("revenue per country", query.toSql());
    });

    /**
     * The live customers by revenue, highest first, then by id.
     */
    function leaderboard() {
        return live()
            .filter((user) => data.ordersOf(user.id).length > 0)
            .map((user) => {
                const values = totals(data.ordersOf(user.id));

                return { user, count: values.length, revenue: sumText(values) };
            })
            .sort((a, b) => textToCents(b.revenue) - textToCents(a.revenue) || a.user.id - b.user.id);
    }

    it("lists the top 10 customers by revenue (withSum ordering)", async () => {
        const query = User.query().has("orders").withSum("orders", "total").orderByDesc("orders_sum_total").orderBy("id").limit(10);
        const users = await query.get();

        const expected = leaderboard().slice(0, 10);

        new Differences()
            .rows(
                "customers",
                users.map((user) => ({ id: user.id, orders_sum_total: user.getAttribute("orders_sum_total") })),
                expected.map((row) => ({ id: row.user.id, orders_sum_total: row.revenue })),
                (row) => row.id
            )
            .check("top customers by withSum", query.toSql());
    });

    /**
     * The customer leaderboard as a join with groupBy: each live customer's name, email, order count and revenue,
     * highest revenue first.
     */
    function leaderboardQuery() {
        return User.query()
            .join("orders", "orders.user_id", "=", "users.id")
            .select("users.id", "users.name", "users.email")
            .selectRaw("count(orders.id) as order_count")
            .selectRaw("sum(orders.total) as revenue")
            .groupBy("users.id", "users.name", "users.email")
            .orderByRaw("sum(orders.total) desc")
            .orderBy("users.id")
            .withCasts({ order_count: "integer", revenue: "decimal:2" })
            .plain();
    }

    /**
     * A leaderboard entry as a row of the join query reads.
     */
    function entry(row: ReturnType<typeof leaderboard>[number]) {
        return { id: row.user.id, name: row.user.name, email: row.user.email, order_count: row.count, revenue: row.revenue };
    }

    it("lists the top 10 customers by revenue (join and groupBy)", async () => {
        const query = leaderboardQuery().limit(10);
        const rows = await query.get();

        new Differences()
            .rows("customers", rows, leaderboard().slice(0, 10).map(entry), (row) => row.id)
            .check("top customers by join", query.toSql());
    });

    it("pages the customer leaderboard (join, groupBy and paginate)", async () => {
        const page = await leaderboardQuery().paginate(25, 3);
        const all = leaderboard();

        new Differences()
            .value("total", page.total, all.length)
            .value("lastPage", page.lastPage, lastPage(all.length, 25))
            .value("currentPage", page.currentPage, 3)
            .value("hasMorePages", page.hasMorePages(), all.length > 75)
            .rows("page 3", [...page.items()], pageOf(all, 3, 25).map(entry), (row) => row.id)
            .check("leaderboard page 3", leaderboardQuery().toSql());
    });
});

describe("top authors", () => {
    for (const least of [4, 6, 8]) {
        it(`ranks the authors with at least ${least} posts by their posts' votes (withCount, withSum and having)`, async () => {
            const query = User.query()
                .withCount("posts")
                .withSum("posts", "votes")
                .having("posts_count", ">=", least)
                .orderByDesc("posts_sum_votes")
                .orderBy("id");
            const users = await query.get();

            const expected = live()
                .filter((user) => data.postsOf(user.id).length >= least)
                .map((user) => ({ id: user.id, posts_count: data.postsOf(user.id).length, posts_sum_votes: votesOf(user) }))
                .sort((a, b) => b.posts_sum_votes - a.posts_sum_votes || a.id - b.id);

            expect(expected.length).toBeGreaterThan(0);
            expect(expected.length).toBeLessThan(live().length);

            new Differences()
                .rows(
                    "authors",
                    users.map((user) => ({
                        id: user.id,
                        posts_count: user.getAttribute("posts_count"),
                        posts_sum_votes: user.getAttribute("posts_sum_votes")
                    })),
                    expected,
                    (row) => row.id
                )
                .check(`authors with at least ${least} posts`, query.toSql());
        });
    }

    it("lists the authors with more than 6 posts, most first (where on a counted alias)", async () => {
        const query = User.query().withCount("posts").where("posts_count", ">", 6).orderByDesc("posts_count").orderBy("id");
        const users = await query.get();

        const expected = live()
            .map((user) => ({ id: user.id, posts_count: data.postsOf(user.id).length }))
            .filter((row) => row.posts_count > 6)
            .sort((a, b) => b.posts_count - a.posts_count || a.id - b.id);

        expect(expected.length).toBeGreaterThan(0);

        new Differences()
            .rows(
                "authors",
                users.map((user) => ({ id: user.id, posts_count: user.getAttribute("posts_count") })),
                expected,
                (row) => row.id
            )
            .check("authors with more than 6 posts", query.toSql());
    });

    it("ranks the authors with more than 3 published posts, drafts counted beside them (withCount with conditions)", async () => {
        const query = User.query()
            .withCount({
                "posts as published_count": (q: QueryOf<typeof Post>) => q.published(),
                "posts as drafts_count": (q) => q.whereNull("published_at")
            })
            .having("published_count", ">", 3)
            .orderByDesc("published_count")
            .orderBy("id")
            .limit(20);
        const users = await query.get();

        const expected = live()
            .map((user) => ({
                id: user.id,
                published_count: data.postsOf(user.id).filter((post) => post.published_at !== null).length,
                drafts_count: data.postsOf(user.id).filter((post) => post.published_at === null).length
            }))
            .filter((row) => row.published_count > 3)
            .sort((a, b) => b.published_count - a.published_count || a.id - b.id)
            .slice(0, 20);

        new Differences()
            .rows(
                "authors",
                users.map((user) => ({
                    id: user.id,
                    published_count: user.getAttribute("published_count"),
                    drafts_count: user.getAttribute("drafts_count")
                })),
                expected,
                (row) => row.id
            )
            .check("authors by published posts", query.toSql());
    });

    it("lists the authors whose posts have more than 150 votes in all (having on withSum)", async () => {
        const query = User.query().withSum("posts", "votes").having("posts_sum_votes", ">", 150).orderByDesc("posts_sum_votes").orderBy("id");
        const users = await query.get();

        const expected = live()
            .map((user) => ({ id: user.id, posts_sum_votes: votesOf(user) }))
            .filter((row) => row.posts_sum_votes > 150)
            .sort((a, b) => b.posts_sum_votes - a.posts_sum_votes || a.id - b.id);

        expect(expected.length).toBeGreaterThan(0);

        new Differences()
            .rows(
                "authors",
                users.map((user) => ({ id: user.id, posts_sum_votes: user.getAttribute("posts_sum_votes") })),
                expected,
                (row) => row.id
            )
            .check("authors with more than 150 votes", query.toSql());
    });

    it("lists the prolific or popular authors (counted aliases inside a where group)", async () => {
        const query = User.query()
            .withCount("posts")
            .withSum("posts", "votes")
            .where((q) => q.where("posts_count", ">=", 7).orWhere("posts_sum_votes", ">=", 200))
            .orderBy("id");
        const users = await query.get();

        const expected = live()
            .map((user) => ({
                id: user.id,
                posts_count: data.postsOf(user.id).length,
                posts_sum_votes: data.postsOf(user.id).length ? votesOf(user) : null
            }))
            .filter((row) => row.posts_count >= 7 || (row.posts_sum_votes ?? 0) >= 200);

        new Differences()
            .rows(
                "authors",
                users.map((user) => ({
                    id: user.id,
                    posts_count: user.getAttribute("posts_count"),
                    posts_sum_votes: user.getAttribute("posts_sum_votes")
                })),
                expected,
                (row) => row.id
            )
            .check("prolific or popular authors", query.toSql());
    });

    it("pages the authors list, most posts first (withCount ordering and paginate)", async () => {
        const query = User.query().withCount("posts").orderByDesc("posts_count").orderBy("id");
        const page = await query.paginate(15, 2);

        const all = live()
            .map((user) => ({ id: user.id, posts_count: data.postsOf(user.id).length }))
            .sort((a, b) => b.posts_count - a.posts_count || a.id - b.id);

        new Differences()
            .value("total", page.total, all.length)
            .value("lastPage", page.lastPage, lastPage(all.length, 15))
            .value("hasMorePages", page.hasMorePages(), true)
            .rows(
                "page 2",
                [...page.items()].map((user) => ({ id: user.id, posts_count: user.getAttribute("posts_count") })),
                pageOf(all, 2, 15),
                (row) => row.id
            )
            .check("authors page 2", query.toSql());
    });
});

describe("subqueries", () => {
    for (const year of YEARS) {
        it(`lists the live customers who ordered in ${year} (whereIn a subquery)`, async () => {
            const query = User.whereIn("id", Order.query().select("user_id").whereYear("created_at", year)).orderBy("id");
            const ids = [...(await query.pluck("id"))];

            const expected = live()
                .filter((user) => data.ordersOf(user.id).some((order) => datePart(order.created_at, "year") === year))
                .map((user) => user.id);

            expect(expected.length).toBeLessThan(live().length);

            new Differences().ids("customers", ids, expected).check(`customers of ${year}`, query.toSql());
        });
    }

    it("lists the users who never commented on a video (whereNotIn a subquery without NULLs)", async () => {
        const commenters = Comment.query().select("user_id").where("commentable_type", "video").whereNotNull("user_id");
        const query = User.whereNotIn("id", commenters).orderBy("id");
        const ids = [...(await query.pluck("id"))];

        const expected = live()
            .filter((user) => !data.commentsBy(user.id).some((comment) => comment.commentable_type === "video"))
            .map((user) => user.id);

        expect(expected.length).toBeGreaterThan(0);
        expect(expected.length).toBeLessThan(live().length);

        new Differences().ids("users", ids, expected).check("users who never commented on a video", query.toSql());
    });

    it("finds no user with whereNotIn over a subquery that holds a NULL, as SQL reads NOT IN", async () => {
        const query = User.whereNotIn("id", Comment.query().select("user_id").where("commentable_type", "video"));
        const count = await query.count();

        // NOT IN is unknown for every row once the list holds a NULL, unless the row's own id is in the list
        const authors = data.comments.filter((comment) => comment.commentable_type === "video").map((comment) => comment.user_id);
        const expected = live().filter((user) => not(or(authors.map((id) => compare(user.id, "=", id)))) === true).length;

        expect(authors).toContain(null);

        new Differences().value("count()", count, expected).check("whereNotIn with a NULL", query.toSql());
    });

    it("lists the posts by authors who aren't banned, deleted authors' posts included (whereNotIn a subquery)", async () => {
        const query = Post.whereNotIn("user_id", User.withTrashed().select("id").where("status", "banned")).orderBy("id");
        const ids = [...(await query.pluck("id"))];

        const expected = data.posts
            .filter((post) => data.user(post.user_id).status !== "banned")
            .map((post) => post.id)
            .sort((a, b) => a - b);

        new Differences().ids("posts", ids, expected).check("posts by authors who aren't banned", query.toSql());
    });

    it("shows each user's latest order date and the total of that order (selectSub, addSelect)", async () => {
        const lastDate = Order.query().selectRaw("max(created_at)").whereColumn("orders.user_id", "users.id");
        const lastTotal = Order.query().select("total").whereColumn("orders.user_id", "users.id").latest().limit(1);
        const query = User.query()
            .select("id", "name")
            .addSelect("email")
            .selectSub(lastDate, "last_order_at")
            .selectSub(lastTotal, "last_order_total")
            .withCasts({ last_order_at: "datetime", last_order_total: "decimal:2" })
            .orderBy("id")
            .plain();
        const rows = await query.get();

        const expected = live().map((user) => {
            const orders = data.ordersOf(user.id);
            const last = latestOf(orders.map((order) => order.created_at));

            return {
                id: user.id,
                name: user.name,
                email: user.email,
                last_order_at: last,
                last_order_total: last === null ? null : orders.find((order) => order.created_at.getTime() === last.getTime())!.total
            };
        });

        expect(expected.some((row) => row.last_order_at === null)).toBe(true);

        new Differences().rows("users", rows, expected, (row) => row.id).check("each user's latest order", query.toSql());
    });

    it("shows each user's latest order date as a Date (withMax of a time column)", async () => {
        const query = User.query().withMax("orders", "created_at").orderBy("id");
        const users = await query.get();

        new Differences()
            .rows(
                "users",
                users.map((user) => ({ id: user.id, orders_max_created_at: user.getAttribute("orders_max_created_at") })),
                live().map((user) => ({ id: user.id, orders_max_created_at: latestOf(data.ordersOf(user.id).map((order) => order.created_at)) })),
                (row) => row.id
            )
            .check("latest order dates by withMax", query.toSql());
    });

    it("lists the live customers with an order over 950.00 (whereExists)", async () => {
        const query = User.query()
            .whereExists(Order.query().whereColumn("orders.user_id", "users.id").where("total", ">", "950.00"))
            .orderBy("id");
        const ids = [...(await query.pluck("id"))];

        const expected = live()
            .filter((user) => data.ordersOf(user.id).some((order) => textToCents(order.total) > 95_000))
            .map((user) => user.id);

        expect(expected.length).toBeGreaterThan(0);

        new Differences().ids("customers", ids, expected).check("customers with a big order", query.toSql());
    });

    it("lists the live users with no posts (whereNotExists)", async () => {
        const query = User.query().whereNotExists(Post.query().whereColumn("posts.user_id", "users.id")).orderBy("id");
        const ids = [...(await query.pluck("id"))];

        const expected = live()
            .filter((user) => data.postsOf(user.id).length === 0)
            .map((user) => user.id);

        new Differences().ids("users", ids, expected).check("users with no posts", query.toSql());
    });

    it("lists the users with a post dated before they signed up (whereExists with whereColumn)", async () => {
        const query = User.query()
            .whereExists(Post.query().whereColumn("posts.user_id", "users.id").whereColumn("posts.created_at", "<", "users.created_at"))
            .orderBy("id");
        const ids = [...(await query.pluck("id"))];

        const expected = live()
            .filter((user) => data.postsOf(user.id).some((post) => post.created_at.getTime() < user.created_at.getTime()))
            .map((user) => user.id);

        expect(expected.length).toBeGreaterThan(0);

        new Differences().ids("users", ids, expected).check("posts before signup", query.toSql());
    });

    it("lists the posts with more votes than their live author (join and whereColumn)", async () => {
        const query = Post.query()
            .join("users", "users.id", "=", "posts.user_id")
            .whereNull("users.deleted_at")
            .whereColumn("posts.votes", ">", "users.votes")
            .orderBy("posts.id");
        const ids = [...(await query.pluck("posts.id"))];

        const expected = data.posts
            .filter((post) => data.user(post.user_id).deleted_at === null && post.votes > data.user(post.user_id).votes)
            .map((post) => post.id)
            .sort((a, b) => a - b);

        expect(expected.length).toBeGreaterThan(0);

        new Differences().ids("posts", ids, expected).check("posts that beat their author", query.toSql());
    });
});

describe("single values and distinct", () => {
    it("lists the statuses in use (distinct)", async () => {
        const query = User.query().select("status").distinct().orderBy("status");
        const statuses = [...(await query.pluck("status"))];

        const expected = [...new Set(live().map((user) => user.status))].sort();

        new Differences().value("statuses", statuses, expected).check("statuses in use", query.toSql());
    });

    it("lists the countries of the live authors of published posts (whereHas and distinct)", async () => {
        const query = User.query()
            .whereHas("posts", (q: QueryOf<typeof Post>) => q.published())
            .whereNotNull("country_id")
            .distinct()
            .orderBy("country_id");
        const ids = [...(await query.pluck("country_id"))];

        const authors = live().filter((user) => user.country_id !== null && data.postsOf(user.id).some((post) => post.published_at !== null));
        const expected = [...new Set(authors.map((user) => user.country_id!))].sort((a, b) => a - b);

        new Differences().value("countries", ids, expected).check("countries of published authors", query.toSql());
    });

    it("counts the distinct authors, customers and commenters (distinct count)", async () => {
        const customers = data.orders.filter((order) => datePart(order.created_at, "year") === 2025).map((order) => order.user_id);
        const commenters = data.comments.filter((comment) => comment.user_id !== null).map((comment) => comment.user_id);

        new Differences()
            .value("posts' authors", await Post.query().distinct().count("user_id"), new Set(data.posts.map((post) => post.user_id)).size)
            .value("customers of 2025", await Order.query().whereYear("created_at", 2025).distinct().count("user_id"), new Set(customers).size)
            .value("commenters, anonymous comments left out", await Comment.query().distinct().count("user_id"), new Set(commenters).size)
            .check("distinct counts", Post.query().distinct().toSql());
    });

    it("maps ids to names, emails and titles (pluck with a key)", async () => {
        const banned = live().filter((user) => user.status === "banned");
        const top = data.posts.filter((post) => post.votes === 50);

        expect(top.length).toBeGreaterThan(0);

        new Differences()
            .value(
                "country names",
                await Country.query().pluck("name", "id"),
                Object.fromEntries(data.countries.map((country) => [String(country.id), country.name]))
            )
            .value(
                "banned emails",
                await User.where("status", "banned").pluck("email", "id"),
                Object.fromEntries(banned.map((user) => [String(user.id), user.email]))
            )
            .value(
                "top titles",
                await Post.where("votes", 50).pluck("title", "id"),
                Object.fromEntries(top.map((post) => [String(post.id), post.title]))
            )
            .check("pluck with a key", User.where("status", "banned").toSql());
    });

    it("reads single values (value)", async () => {
        const richest = sorted(live(), [
            { value: (user) => textToCents(user.balance), direction: "desc" },
            { value: (user) => user.id, direction: "asc" }
        ])[0]!;
        const byTime = [...data.orders].sort((a, b) => a.created_at.getTime() - b.created_at.getTime());
        const quiet = data.posts.filter((post) => post.votes === 0).sort((a, b) => a.id - b.id)[0]!;

        new Differences()
            .value("richest user's email", await User.query().orderByDesc("balance").orderBy("id").value("email"), richest.email)
            .value("latest order's total", await Order.query().latest().value("total"), byTime.at(-1)!.total)
            .value("first order's time", await Order.query().oldest().value("created_at"), byTime[0]!.created_at)
            .value("first post with no votes", await Post.where("votes", 0).orderBy("id").value("title"), quiet.title)
            .value("an email nobody has", await User.where("email", "nobody@example.com").value("name"), null)
            .check("single values", User.query().orderByDesc("balance").orderBy("id").toSql());
    });

    it("aggregates filtered queries: sums, averages and extremes of decimals, integers, dates and times", async () => {
        const active = live().filter((user) => user.status === "active");
        const banned = live().filter((user) => user.status === "banned");
        const born = live().filter((user) => user.born_on !== null);
        const withCountry = born.filter((user) => user.country_id !== null);
        const published = data.posts.filter((post) => post.published_at !== null);
        const cheap = data.orders.filter((order) => textToCents(order.total) < 5000);
        const between = data.orders.filter((order) => textToCents(order.total) >= 10_000 && textToCents(order.total) <= 20_000);
        const earliest = (dates: Date[]) => new Date(Math.min(...dates.map((date) => date.getTime())));
        const latest = (dates: Date[]) => new Date(Math.max(...dates.map((date) => date.getTime())));

        expect(active.some((user) => user.balance.startsWith("-"))).toBe(true);
        expect(cheap.length).toBeGreaterThan(1);

        new Differences()
            .value("active users' balance", await User.where("status", "active").sum("balance"), sumText(active.map((user) => user.balance)))
            .value(
                "banned users' average votes",
                await User.where("status", "banned").avg("votes"),
                approximately(banned.reduce((sum, user) => sum + user.votes, 0) / banned.length)
            )
            .value("earliest birthday", await User.query().min("born_on"), earliest(born.map((user) => user.born_on!)))
            .value(
                "latest birthday of users with a country",
                await User.whereNotNull("country_id").max("born_on"),
                latest(withCountry.map((user) => user.born_on!))
            )
            // published_at has no cast, so SQLite gives its stored text: read as an instant
            .value(
                "latest publication",
                asDate(await Post.query().published().max("published_at")),
                latest(published.map((post) => post.published_at!))
            )
            .value(
                "votes on posts with no body",
                await Post.query().whereNull("body").sum("votes"),
                data.posts.filter((post) => post.body === null).reduce((sum, post) => sum + post.votes, 0)
            )
            .value("orders between 100.00 and 200.00", await Order.whereBetween("total", ["100.00", "200.00"]).count(), between.length)
            .value("smallest order under 50.00", await Order.where("total", "<", "50.00").min("total"), minText(totals(cheap)))
            .value("largest order under 50.00", await Order.where("total", "<", "50.00").max("total"), maxText(totals(cheap)))
            .value("sum of orders under 50.00", await Order.where("total", "<", "50.00").sum("total"), sumText(totals(cheap)))
            .check("aggregates of filtered queries");
    });

    it("aggregates joined queries: the orders of active users, deleted ones included, and the votes of one country's posts", async () => {
        const joined = () => Order.query().join("users", "users.id", "=", "orders.user_id").where("users.status", "active");
        const orders = data.orders.filter((order) => data.user(order.user_id).status === "active");
        const values = totals(orders);
        const country = data.countries[2]!;
        const posts = data.posts.filter((post) => data.user(post.user_id).country_id === country.id);

        expect(orders.some((order) => data.user(order.user_id).deleted_at !== null)).toBe(true);

        new Differences()
            .value("count()", await joined().count(), orders.length)
            .value("sum(orders.total)", await joined().sum("orders.total"), sumText(values))
            .value("avg(orders.total)", await joined().avg("orders.total"), approximately(averageOf(values)))
            .value("min(orders.total)", await joined().min("orders.total"), minText(values))
            .value("max(orders.total)", await joined().max("orders.total"), maxText(values))
            .value(
                `avg(posts.votes) in ${country.name}`,
                await Post.query().join("users", "users.id", "=", "posts.user_id").where("users.country_id", country.id).avg("posts.votes"),
                approximately(posts.reduce((sum, post) => sum + post.votes, 0) / posts.length)
            )
            .check("aggregates of joined queries", joined().toSql());
    });
});

describe("JSON reports", () => {
    /**
     * The live users per theme, the users without settings under null, in this database's order.
     */
    function perTheme() {
        return sorted(
            [...groupRows(live(), (user) => user.settings?.theme ?? null)].map(([theme, users]) => ({ theme, total: users.length })),
            [{ value: (row) => row.theme, direction: "asc" }]
        );
    }

    it("counts users per theme (groupBy a JSON path)", async () => {
        const query = User.query()
            .select("settings->theme as theme")
            .selectRaw("count(*) as total")
            .groupBy("settings->theme")
            .orderBy("settings->theme")
            .plain();
        const rows = (await query.get()).map((row) => ({ theme: field(row, "theme"), total: counted(field(row, "total")) }));

        new Differences().rows("themes", rows, perTheme(), (row) => row.theme).check("users per theme", query.toSql());
    });

    it("counts users per theme one theme at a time, and the users with no settings", async () => {
        const differences = new Differences();

        for (const theme of THEMES) {
            differences.value(
                `${theme} theme`,
                await User.where("settings->theme", theme).count(),
                live().filter((user) => user.settings?.theme === theme).length
            );
        }

        const none = live().filter((user) => user.settings === null).length;

        expect(none).toBeGreaterThan(0);

        differences
            .value("whereNull(settings)", await User.query().whereNull("settings").count(), none)
            .value("where(settings->theme, null)", await User.where("settings->theme", null).count(), none)
            .value("whereNotNull(settings)", await User.query().whereNotNull("settings").count(), live().length - none)
            .value(
                "notifications on",
                await User.where("settings->notifications", true).count(),
                live().filter((user) => user.settings?.notifications === true).length
            )
            .check("users per theme, one at a time", User.where("settings->theme", "dark").toSql());
    });

    for (const language of LANGUAGES) {
        it(`lists the users who read ${language}, and counts those with settings who don't (whereJsonContains, whereJsonDoesntContain)`, async () => {
            const query = User.query().whereJsonContains("settings->languages", language).orderBy("id");
            const ids = [...(await query.pluck("id"))];
            const others = await User.query().whereJsonDoesntContain("settings->languages", language).count();

            const readers = live().filter((user) => user.settings?.languages.includes(language));
            const nonReaders = live().filter((user) => user.settings && !user.settings.languages.includes(language));

            expect(readers.length).toBeGreaterThan(0);

            new Differences()
                .ids(
                    "readers",
                    ids,
                    readers.map((user) => user.id)
                )
                .value("users with settings who don't read it", others, nonReaders.length)
                .check(`readers of ${language}`, query.toSql());
        });
    }

    it("counts users by how many languages they read (whereJsonLength)", async () => {
        const differences = new Differences();
        const length = (user: UserRow) => user.settings?.languages.length ?? null;

        for (const n of [1, 2, 3]) {
            differences.value(
                `${n} languages`,
                await User.query().whereJsonLength("settings->languages", n).count(),
                live().filter((user) => length(user) === n).length
            );
        }

        differences
            .value(
                "more than 1",
                await User.query().whereJsonLength("settings->languages", ">", 1).count(),
                live().filter((user) => (length(user) ?? 0) > 1).length
            )
            .check("users by languages read", User.query().whereJsonLength("settings->languages", ">", 1).toSql());
    });
});

describe("joins", () => {
    it("lists the popular posts of live active authors with the author's name and email (join, aliases, conditions on both sides)", async () => {
        const query = Post.query()
            .join("users", "users.id", "=", "posts.user_id")
            .where("users.status", "active")
            .whereNull("users.deleted_at")
            .where("posts.votes", ">=", 45)
            .select("posts.id", "posts.title", "posts.votes", "users.name as author_name", "users.email as author_email")
            .orderByDesc("posts.votes")
            .orderBy("posts.id")
            .plain();
        const rows = await query.get();

        const expected = data.posts
            .filter((post) => {
                const author = data.user(post.user_id);

                return author.status === "active" && author.deleted_at === null && post.votes >= 45;
            })
            .sort((a, b) => b.votes - a.votes || a.id - b.id)
            .map((post) => ({
                id: post.id,
                title: post.title,
                votes: post.votes,
                author_name: data.user(post.user_id).name,
                author_email: data.user(post.user_id).email
            }));

        expect(expected.length).toBeGreaterThan(0);

        new Differences().rows("posts", rows, expected, (row) => row.id).check("popular posts with authors", query.toSql());
    });

    it("lists the anonymous comments on posts (leftJoin and a null check on the joined side)", async () => {
        const query = Comment.query()
            .leftJoin("users", "users.id", "=", "comments.user_id")
            .where("comments.commentable_type", "post")
            .whereNull("users.id")
            .orderBy("comments.id");
        const ids = [...(await query.pluck("comments.id"))];

        const expected = data.comments
            .filter((comment) => comment.commentable_type === "post" && comment.user_id === null)
            .map((comment) => comment.id)
            .sort((a, b) => a - b);

        expect(expected.length).toBeGreaterThan(0);

        new Differences().ids("comments", ids, expected).check("anonymous comments", query.toSql());
    });

    it("lists some posts' comments with the author's name when the author is active (a condition in the left join)", async () => {
        const posts = data.posts.filter((post) => post.votes >= 48).map((post) => post.id);
        const query = Comment.query()
            .leftJoin("users", (join) => join.on("users.id", "=", "comments.user_id").where("users.status", "active"))
            .where("comments.commentable_type", "post")
            .whereIn("comments.commentable_id", posts)
            .select("comments.id", "comments.body", "users.name as author_name")
            .orderBy("comments.id")
            .plain();
        const rows = await query.get();

        const expected = data.comments
            .filter((comment) => comment.commentable_type === "post" && posts.includes(comment.commentable_id))
            .sort((a, b) => a.id - b.id)
            .map((comment) => {
                const author = comment.user_id === null ? null : data.user(comment.user_id);

                return { id: comment.id, body: comment.body, author_name: author?.status === "active" ? author.name : null };
            });

        expect(expected.some((row) => row.author_name === null)).toBe(true);
        expect(expected.some((row) => row.author_name !== null)).toBe(true);

        new Differences().rows("comments", rows, expected, (row) => row.id).check("comments with active authors", query.toSql());
    });

    it("lists the live users with no order over 500.00 (a condition in the left join, a null check on the joined side)", async () => {
        const query = User.query()
            .leftJoin("orders", (join) => join.on("orders.user_id", "=", "users.id").where("orders.total", ">", "500.00"))
            .whereNull("orders.id")
            .orderBy("users.id");
        const ids = [...(await query.pluck("users.id"))];

        const expected = live()
            .filter((user) => !data.ordersOf(user.id).some((order) => textToCents(order.total) > 50_000))
            .map((user) => user.id);

        expect(expected.length).toBeGreaterThan(0);
        expect(expected.length).toBeLessThan(live().length);

        new Differences().ids("users", ids, expected).check("users with no big order", query.toSql());
    });

    it("lists the comments on one country's popular posts with the post's title, its author and the commenter (three joins)", async () => {
        const country = data.countries[0]!;
        const query = Comment.query()
            .join("posts", (join) => join.on("posts.id", "=", "comments.commentable_id").where("comments.commentable_type", "post"))
            .join("users", "users.id", "=", "posts.user_id")
            .leftJoin("users as commenters", "commenters.id", "=", "comments.user_id")
            .where("users.country_id", country.id)
            .where("posts.votes", ">", 30)
            .select("comments.id", "posts.title as post_title", "users.name as post_author")
            .selectRaw("commenters.name as commenter")
            .orderBy("comments.id")
            .plain();
        const rows = await query.get();

        const expected = data.comments
            .filter((comment) => {
                if (comment.commentable_type !== "post") {
                    return false;
                }

                const post = data.post(comment.commentable_id);

                return data.user(post.user_id).country_id === country.id && post.votes > 30;
            })
            .sort((a, b) => a.id - b.id)
            .map((comment) => {
                const post = data.post(comment.commentable_id);

                return {
                    id: comment.id,
                    post_title: post.title,
                    post_author: data.user(post.user_id).name,
                    commenter: comment.user_id === null ? null : data.user(comment.user_id).name
                };
            });

        expect(expected.length).toBeGreaterThan(0);
        expect(expected.some((row) => row.commenter === null)).toBe(true);

        new Differences().rows("comments", rows, expected, (row) => row.id).check(`comments on ${country.name}'s popular posts`, query.toSql());
    });

    it("lists the orders of customers without a country, with the customer's email (join, leftJoin, a null check)", async () => {
        const query = Order.query()
            .join("users", "users.id", "=", "orders.user_id")
            .leftJoin("countries", "countries.id", "=", "users.country_id")
            .whereNull("countries.id")
            .select("orders.id", "orders.total", "users.email")
            .orderBy("orders.id")
            .plain();
        const rows = await query.get();

        const expected = data.orders
            .filter((order) => data.user(order.user_id).country_id === null)
            .sort((a, b) => a.id - b.id)
            .map((order) => ({ id: order.id, total: order.total, email: data.user(order.user_id).email }));

        new Differences().rows("orders", rows, expected, (row) => row.id).check("orders without a country", query.toSql());
    });
});

describe("dashboard", () => {
    it("shows the admin dashboard's numbers", async () => {
        const users = live();
        const days = [...groupRows(data.orders, (order) => utcDay(order.created_at))];
        const [day, dayOrders] = days.sort(([a, x], [b, y]) => y.length - x.length || (a < b ? -1 : 1))[0]!;
        const deletedAuthors = data.posts.some((post) => data.user(post.user_id).deleted_at !== null);

        const numbers = {
            users: await User.count(),
            activeUsers: await User.query().active().count(),
            deletedUsers: await User.onlyTrashed().count(),
            admins: await User.where("is_admin", true).count(),
            posts: await Post.count(),
            published: await Post.query().published().count(),
            averageVotes: await Post.query().avg("votes"),
            orders: await Order.count(),
            revenue: await Order.query().sum("total"),
            averageOrder: await Order.query().avg("total"),
            biggestOrder: await Order.query().max("total"),
            busiestDayOrders: await Order.query().whereDate("created_at", day).count(),
            busiestDayRevenue: await Order.query().whereDate("created_at", day).sum("total"),
            anonymousComments: await Comment.query().whereNull("user_id").count(),
            anyBanned: await User.where("status", "banned").exists(),
            noOrderUnderOne: await Order.where("total", "<", "1.00").doesntExist(),
            anyOrderUnderTwo: await Order.where("total", "<", "2.00").exists(),
            noOrphanPosts: await Post.query().whereDoesntHave("author").doesntExist(),
            anyAdminWithoutPosts: await User.where("is_admin", true).whereDoesntHave("posts").exists()
        };

        const expected = {
            users: users.length,
            activeUsers: users.filter((user) => user.status === "active").length,
            deletedUsers: data.users.length - users.length,
            admins: users.filter((user) => user.is_admin).length,
            posts: data.posts.length,
            published: data.posts.filter((post) => post.published_at !== null).length,
            averageVotes: approximately(data.posts.reduce((sum, post) => sum + post.votes, 0) / data.posts.length),
            orders: data.orders.length,
            revenue: sumText(totals(data.orders)),
            averageOrder: approximately(averageOf(totals(data.orders))),
            biggestOrder: maxText(totals(data.orders)),
            busiestDayOrders: dayOrders.length,
            busiestDayRevenue: sumText(totals(dayOrders)),
            anonymousComments: data.comments.filter((comment) => comment.user_id === null).length,
            anyBanned: users.some((user) => user.status === "banned"),
            noOrderUnderOne: !data.orders.some((order) => textToCents(order.total) < 100),
            anyOrderUnderTwo: data.orders.some((order) => textToCents(order.total) < 200),
            // a post whose author is soft-deleted has no author through the relation
            noOrphanPosts: !deletedAuthors,
            anyAdminWithoutPosts: users.some((user) => user.is_admin && data.postsOf(user.id).length === 0)
        };

        expect(dayOrders.length).toBeGreaterThan(1);

        const differences = new Differences();

        for (const key of Object.keys(expected) as (keyof typeof expected)[]) {
            differences.value(key, numbers[key], expected[key]);
        }

        differences.check("the admin dashboard");
    });

    it("shows the top customers widget: counts over relations with conditions (withCount, withExists)", async () => {
        const top = sorted(live(), [
            { value: (user) => data.ordersOf(user.id).length, direction: "desc" },
            { value: (user) => user.id, direction: "asc" }
        ]).slice(0, 12);
        const query = User.query()
            .whereKey(top.map((user) => user.id))
            .withCount({
                "posts as published_posts_count": (q: QueryOf<typeof Post>) => q.published(),
                "orders as big_orders_count": (q) => q.where("total", ">", "500.00"),
                "orders as orders_2025_count": (q) => q.whereYear("created_at", 2025),
                "comments as video_comments_count": (q) => q.where("commentable_type", "video")
            })
            .withExists("posts")
            .orderBy("id");
        const users = await query.get();

        const rows = users.map((user) => ({
            id: user.id,
            published_posts_count: user.getAttribute("published_posts_count"),
            big_orders_count: user.getAttribute("big_orders_count"),
            orders_2025_count: user.getAttribute("orders_2025_count"),
            video_comments_count: user.getAttribute("video_comments_count"),
            posts_exists: user.getAttribute("posts_exists")
        }));
        const expected = [...top]
            .sort((a, b) => a.id - b.id)
            .map((user) => ({
                id: user.id,
                published_posts_count: data.postsOf(user.id).filter((post) => post.published_at !== null).length,
                big_orders_count: data.ordersOf(user.id).filter((order) => textToCents(order.total) > 50_000).length,
                orders_2025_count: data.ordersOf(user.id).filter((order) => datePart(order.created_at, "year") === 2025).length,
                video_comments_count: data.commentsBy(user.id).filter((comment) => comment.commentable_type === "video").length,
                posts_exists: data.postsOf(user.id).length > 0
            }));

        new Differences().rows("customers", rows, expected, (row) => row.id).check("top customers widget", query.toSql());
    });

    it("shows the country tiles of the countries with the most admins: users who aren't banned, banned users and posts of 2024 (withCount, whereHas with a count)", async () => {
        const perCountry = data.countries.map((country) => ({ country, users: data.usersOf(country.id).filter((user) => user.deleted_at === null) }));
        const admins = perCountry.map(({ users }) => users.filter((user) => user.is_admin).length).sort((a, b) => a - b);
        const least = Math.max(1, admins[Math.floor(admins.length / 2)]!);

        const query = Country.query()
            .withCount({
                users: (q) => q.where("status", "!=", "banned"),
                "users as banned_count": (q) => q.where("status", "banned"),
                "posts as posts_2024_count": (q) => q.whereYear("posts.created_at", 2024)
            })
            .whereHas("users", (q) => q.where("is_admin", true), ">=", least)
            .orderBy("name");
        const countries = await query.get();

        const rows = countries.map((country) => ({
            id: country.id,
            users_count: country.getAttribute("users_count"),
            banned_count: country.getAttribute("banned_count"),
            posts_2024_count: country.getAttribute("posts_2024_count")
        }));
        const expected = sorted(
            perCountry.filter(({ users }) => users.filter((user) => user.is_admin).length >= least),
            [{ value: ({ country }) => country.name, direction: "asc" }]
        ).map(({ country, users }) => ({
            id: country.id,
            users_count: users.filter((user) => user.status !== "banned").length,
            banned_count: users.filter((user) => user.status === "banned").length,
            posts_2024_count: users.flatMap((user) => data.postsOf(user.id)).filter((post) => datePart(post.created_at, "year") === 2024).length
        }));

        expect(expected.length).toBeGreaterThan(0);
        expect(expected.length).toBeLessThan(data.countries.length);

        new Differences().rows("countries", rows, expected, (row) => row.id).check(`country tiles, at least ${least} admins`, query.toSql());
    });
});
